-- Fills in the room feed (plan perps-fills S2, cli plan/plaene/perps-fills.json).
--
-- Until now a perp room only heard "order placed": perps_intent_landed fires when the transaction lands, and a landed
-- transaction is not a fill. Since #428 the server imports the wallet's fills from Phoenix right after landing
-- (lib/perps/fillsAfterLanded.ts), so perps_fills gets the row a few seconds later. This trigger sends that row to the
-- room as a second event on the same channel ('real_trade', kind 'fill'); the client puts "filled @ price" on the order
-- row with the same signature (lib/rooms/realTrades.ts).
--
-- Consent: exactly the rule of perps_intent_landed, applied to the INTENT the fill belongs to (found by signature, as the
-- importer found it for via_chartrunner): sharing armed now, the intent created while the member was sharing in this room,
-- host or player, not banned, open room, the room's market. A fill of an order placed before sharing stays private, even
-- if it fills while sharing is on. Only fills of transactions built by ChartRunner (via_chartrunner) are sent: a maker
-- fill of a resting limit order lands in someone else's transaction and is not ours to attribute (known gap, see README).
--
-- Like perps_intent_landed, the body sits in one block that swallows every error, query_canceled included: the import's
-- insert must never be undone by the room being told.
--
-- Migration zuerst auf chartrunner-dev, nach Produktion nur mit dem Release.

-- Scalar arguments: the trigger reads its rows from a transition table, whose whole-row value is not a perps_fills row.
create or replace function public.room_real_fill_payload(p_fill_id uuid, p_authority text, p_user uuid, p_room_symbol text,
                                                         p_base numeric, p_price numeric, p_signature text, p_at timestamptz) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    -- One fill can appear for both sides (two of our wallets): the row's key is (fill_id, authority), so is the event's id.
    'id', md5(p_fill_id::text || ':' || p_authority)::uuid,
    'u', p_user, 's', p_room_symbol, 'v', 'phoenix', 'k', 'fill',
    'sd', case when p_base > 0 then 'buy' else 'sell' end,
    'q', abs(p_base), 'px', p_price,
    'sig', p_signature, 't', (extract(epoch from p_at) * 1000)::bigint
  )
$$;

-- One run per INSERT statement, not per row: perps_fills_import writes up to a page (1000 fills) in one statement under its
-- cursor lock and avoids per-row subtransactions on purpose; a per-row exception block would add one per fill of ours. Here a
-- whole statement gets ONE block. FOR SHARE OF s waits for a concurrent stop of sharing (room_real_stop deletes the share row),
-- so a fill is never sent after the room was told "off" (perps_intent_landed takes FOR UPDATE for the same reason).
create or replace function public.perps_fill_room() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  rec record;
begin
  begin
    for rec in
      select r.id as room_id,
             public.room_real_fill_payload(f.fill_id, f.authority, f.user_id, r.symbol, f.base_lots_delta, f.price, f.signature, f.filled_at) as payload
      from perps_fill_room_new f
      join public.perps_intents i on i.signature = f.signature and i.user_id = f.user_id and i.kind in ('order', 'close')
      join public.room_real_shares s on s.user_id = i.user_id
      join public.rooms r on r.id = s.room_id
      join public.room_members m on m.room_id = s.room_id and m.user_id = s.user_id
      where f.via_chartrunner and f.user_id is not null and f.signature is not null and f.base_lots_delta <> 0
        and s.until > now()
        and i.created_at >= greatest(s.since, m.joined_at)
        and r.status = 'open' and r.expires_at > now()
        and not m.banned and m.role in ('host', 'player')
        and r.symbol = upper(f.market) || 'USDT'
      order by f.filled_at
      for share of s
    loop
      perform public.room_emit(rec.room_id, 'real_trade', rec.payload);
    end loop;
  exception
    when query_canceled then null;
    when others then null;
  end;
  return null;
end $$;

drop trigger if exists perps_fill_room on public.perps_fills;
create trigger perps_fill_room after insert on public.perps_fills
  referencing new table as perps_fill_room_new
  for each statement execute function public.perps_fill_room();

-- The snapshot a client reads on (re)subscribing: the same rows as before, plus the fills of the shared intents.
create or replace function public.room_real_trades(p_room uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  r public.rooms;
begin
  if uid is null then raise exception 'not_authenticated' using errcode = 'P0001'; end if;
  select * into r from public.rooms where id = p_room;
  if not found or not public.room_member_of(p_room) then raise exception 'forbidden' using errcode = 'P0001'; end if;
  if r.status <> 'open' or r.expires_at <= now() then raise exception 'ended' using errcode = 'P0001'; end if;
  if not public.rate_limit_hit('room_real_read:' || uid::text, 20, 60) then
    raise exception 'rate_limited' using errcode = 'P0001';
  end if;
  return coalesce((
    select jsonb_agg(x.p order by x.at desc)
    from (
      (
        select public.room_real_trade_payload(i, r.symbol, i.created_at) as p, i.created_at as at
        from public.perps_intents i
        join public.room_real_shares s on s.user_id = i.user_id and s.room_id = p_room
        join public.room_members m on m.room_id = p_room and m.user_id = i.user_id
        where s.until > now() and i.created_at >= greatest(s.since, m.joined_at)
          and not m.banned and m.role in ('host', 'player')
          and i.status = 'landed' and i.signature is not null
          and i.kind in ('order', 'close', 'cancel')
          and r.symbol = upper(i.symbol) || 'USDT'
        order by i.created_at desc
        limit 20
      )
      union all
      (
        -- Fills of the intents above (same consent rule, via the intent). Not counted against the 20 trades: a fill only
        -- annotates its order, so it must arrive with it.
        select public.room_real_fill_payload(f.fill_id, f.authority, f.user_id, r.symbol, f.base_lots_delta, f.price, f.signature, f.filled_at) as p,
               f.filled_at as at
        from public.perps_fills f
        join public.perps_intents i on i.signature = f.signature and i.user_id = f.user_id and i.kind in ('order', 'close')
        join public.room_real_shares s on s.user_id = i.user_id and s.room_id = p_room
        join public.room_members m on m.room_id = p_room and m.user_id = i.user_id
        where f.via_chartrunner and f.base_lots_delta <> 0
          and s.until > now() and i.created_at >= greatest(s.since, m.joined_at)
          and not m.banned and m.role in ('host', 'player')
          and r.symbol = upper(f.market) || 'USDT'
        order by f.filled_at desc
        limit 40
      )
      union all
      (
        select public.room_real_swap_payload(w, r.symbol, w.created_at) as p, w.created_at as at
        from public.swap_intents w
        join public.room_real_shares s on s.user_id = w.user_id and s.room_id = p_room
        join public.room_members m on m.room_id = p_room and m.user_id = w.user_id
        where s.until > now() and w.created_at >= greatest(s.since, m.joined_at)
          and not m.banned and m.role in ('host', 'player')
          and w.status = 'landed' and w.signature is not null
          and w.chain_status = 'finalized'
          and r.symbol in ('sol:' || w.output_mint, 'sol:' || w.input_mint)
        order by w.created_at desc
        limit 20
      )
      order by at desc
      limit 60
    ) x
  ), '[]'::jsonb);
end $$;

revoke all on function public.room_real_fill_payload(uuid, text, uuid, text, numeric, numeric, text, timestamptz), public.perps_fill_room(), public.room_real_trades(uuid)
  from public, anon, authenticated;
grant execute on function public.room_real_trades(uuid) to authenticated;

notify pgrst, 'reload schema';
