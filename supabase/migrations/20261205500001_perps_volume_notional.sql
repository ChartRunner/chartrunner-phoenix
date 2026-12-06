-- Perps volume and builder-fee estimate from the trade's notional (|base| x price), not from the quote delta.
--
-- Measured 05.12.2026 on the test wallet (project doc claude/phoenix-fills-s0.md, lib/perps/README.md "Fills import"): Phoenix's
-- quoteLotsDelta is the position's booking. On a closing fill it carries the ENTRY value (close at 61.74, quote delta 0.6094 =
-- the entry at 60.94), so summing abs(quote_lots_delta) mis-states volume and the fee base for every close. The client already
-- uses |base| x price (fillNotional, lib/perps/notional.ts). Only the two expressions change; both functions are otherwise the
-- 20261109200003 definitions, word for word.
--
-- Past days keep their old figures until they are rolled up again (the nightly cron rolls up yesterday; older days need a
-- manual ?days= run of /api/cron/metrics, Julian's call). Migration zuerst auf chartrunner-dev, nach Produktion nur mit dem Release.

create or replace function public.metrics_rollup_day(p_day date) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_from timestamptz;
  v_to timestamptz;
  v_usdc constant text := 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  v_usdt constant text := 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
begin
  if p_day is null then
    raise exception 'invalid_day' using errcode = 'P0001';
  end if;
  v_from := p_day::timestamp at time zone 'UTC';
  v_to := (p_day + 1)::timestamp at time zone 'UTC';
  -- Delete-then-insert: two concurrent runs for the same day (the nightly cron and a manual ?days= backfill) would otherwise
  -- both delete, then both insert, and the second insert fails on the primary key. Serialize per day; other days run in parallel.
  perform pg_advisory_xact_lock(hashtextextended('metrics_rollup_day:' || p_day::text, 0));
  delete from public.metrics_daily where day = p_day;

  -- Jupiter spot. The fee USD of a confirmed fee is the one of revenue.swap_fee_confirmed_usd_est (20261105300001): priced at the
  -- swap's own order-time value, never a live price.
  insert into public.metrics_daily (day, venue, kind, real, volume_usd, fees_usd_verified, fees_usd_estimated, trades, traders)
  select p_day, 'jupiter', 'spot', true,
         round(coalesce(sum(q.in_usd) filter (where q.in_usd is not null), 0), 4),
         round(coalesce(sum(q.fee_usd) filter (where q.fee_confirmed and q.fee_usd is not null), 0), 4),
         round(coalesce(sum(q.in_usd * q.fee_bps / 10000.0) filter (where q.in_usd is not null and not (q.fee_confirmed and q.fee_usd is not null)), 0), 4),
         count(*), count(distinct q.user_id)
    from (
      select s.user_id, s.in_usd, s.fee_bps,
             s.fee_status = 'confirmed' and s.fee_chain_raw is not null as fee_confirmed,
             case
               when s.fee_chain_raw is null or s.fee_mint is null then null
               when s.fee_mint in (v_usdc, v_usdt) then s.fee_chain_raw / 1000000.0
               when s.in_usd is null then null
               when s.fee_mint = s.input_mint and s.in_amount_raw > 0 then s.fee_chain_raw * s.in_usd / s.in_amount_raw
               when s.fee_mint = s.output_mint and s.out_amount_raw > 0 then s.fee_chain_raw * s.in_usd / s.out_amount_raw
             end as fee_usd
        from public.swap_intents s
       where s.created_at >= v_from and s.created_at < v_to and s.status = 'landed' and s.chain_status in ('confirmed', 'finalized')
    ) q
  having count(*) > 0;

  -- Phoenix perps, through ChartRunner or not. Volume and fee base are |base| x price (the trade's notional): the quote delta
  -- is the position's booking and carries the ENTRY value on a closing fill (measured 05.12.2026, lib/perps/README.md).
  insert into public.metrics_daily (day, venue, kind, real, volume_usd, fees_usd_verified, fees_usd_estimated, trades, traders)
  select p_day, 'phoenix', case when f.via_chartrunner then 'perps' else 'perps_external' end, true,
         round(coalesce(sum((abs(f.base_lots_delta) * f.price)), 0), 4),
         0,
         round(coalesce(sum((abs(f.base_lots_delta) * f.price) * f.builder_fee_bps / 10000.0)
                        filter (where f.via_chartrunner and f.liquidity = 'taker' and f.builder_fee_bps is not null), 0), 4),
         count(*), count(distinct coalesce(f.user_id::text, f.authority))
    from public.perps_fills f
   where f.filled_at >= v_from and f.filled_at < v_to
   group by f.via_chartrunner;

  -- Hyperliquid. Spot pairs show as '@<index>' or 'BASE/QUOTE' in fills (inferred from the info API's coin naming).
  insert into public.metrics_daily (day, venue, kind, real, volume_usd, fees_usd_verified, fees_usd_estimated, trades, traders)
  select p_day, 'hyperliquid',
         case when f.coin ~ '^@' or f.coin like '%/%' then 'spot' else 'perps' end || case when f.ours then '' else '_external' end, true,
         round(coalesce(sum(f.px * f.sz), 0), 4),
         round(case when f.ours then coalesce(sum(f.builder_fee), 0) else 0 end, 4),
         0,
         count(*), count(distinct coalesce(f.user_id::text, f.address))
    from public.hl_fills_attributed f
   where f.filled_at >= v_from and f.filled_at < v_to
   group by 3, f.ours; -- position 3 = the kind expression

  -- SIM trades and cup fills: not money.
  insert into public.metrics_daily (day, venue, kind, real, volume_usd, trades, traders)
  select p_day, 'sim', 'sim', false, round(coalesce(sum(t.qty * t.entry_price), 0), 4), count(*), count(distinct t.user_id)
    from public.sim_trades t
   where t.created_at >= v_from and t.created_at < v_to
  having count(*) > 0;

  insert into public.metrics_daily (day, venue, kind, real, volume_usd, trades, traders)
  select p_day, 'cup', 'cup', false, round(coalesce(sum(c.qty * c.price), 0), 4), count(*), count(distinct c.user_id)
    from public.cup_fills c
   where c.created_at >= v_from and c.created_at < v_to
  having count(*) > 0;
end $$;
revoke all on function public.metrics_rollup_day(date) from public, anon, authenticated;
grant execute on function public.metrics_rollup_day(date) to service_role;


create or replace function public.admin_rollup_day(p_day date) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_from timestamptz;
  v_to timestamptz;
  v_m jsonb;
  v_venues jsonb;
  v_perps jsonb;
  v_perps_fee numeric;
  v_ret jsonb;
  v_rooms jsonb;
  v_pots jsonb;
  v_refs jsonb;
  v_access jsonb;
  v_asof date := (now() at time zone 'UTC')::date - 1;
begin
  v_m := public.admin_rollup_day_pre_v3(p_day); -- validates p_day, writes the row
  v_from := p_day::timestamp at time zone 'UTC';
  v_to := (p_day + 1)::timestamp at time zone 'UTC';

  perform public.metrics_rollup_day(p_day);

  select coalesce(jsonb_object_agg(g.venue, g.kinds), '{}'::jsonb) into v_venues
    from (
      select m.venue, jsonb_object_agg(m.kind, jsonb_build_object(
               'real', m.real, 'volume_usd', m.volume_usd, 'fees_usd_verified', m.fees_usd_verified,
               'fees_usd_estimated', m.fees_usd_estimated, 'trades', m.trades, 'traders', m.traders)) as kinds
        from public.metrics_daily m where m.day = p_day group by m.venue
    ) g;

  select jsonb_build_object(
           'fills', count(*),
           'fills_via_chartrunner', count(*) filter (where f.via_chartrunner),
           'fills_fee_base_unknown', count(*) filter (where f.via_chartrunner and f.liquidity = 'taker' and f.builder_fee_bps is null),
           'realized_pnl_usd', round(coalesce(sum(f.realized_pnl_usd), 0), 4),
           'traders', count(distinct coalesce(f.user_id::text, f.authority))),
         case when count(*) filter (where f.via_chartrunner) = 0 then null else
           round(coalesce(sum((abs(f.base_lots_delta) * f.price) * f.builder_fee_bps / 10000.0)
                          filter (where f.via_chartrunner and f.liquidity = 'taker' and f.builder_fee_bps is not null), 0), 4) end
    into v_perps, v_perps_fee
    from public.perps_fills f where f.filled_at >= v_from and f.filled_at < v_to;

  -- The accounts whose first activity was this day, and how many came back exactly 1 / 7 / 30 days later.
  select to_jsonb(r) into v_ret from public.admin_stats_retention(p_day, p_day, v_asof) r; -- no row when nobody was first active that day

  select jsonb_build_object(
           'chat_messages', (select count(*) from public.room_chat_log c where c.created_at >= v_from and c.created_at < v_to),
           'copies', (select count(*) from public.copy_applies a where a.applied_at >= v_from and a.applied_at < v_to),
           'position_shares', (select count(*) from public.room_position_shares s where s.updated_at >= v_from and s.updated_at < v_to))
    into v_rooms;

  select coalesce(jsonb_object_agg(q.pot, q.pts), '{}'::jsonb) into v_pots
    from (select coalesce(public.bucket_of(e.kind), 'other') as pot, sum(e.amount) as pts
            from public.chart_events e where e.created_at >= v_from and e.created_at < v_to group by 1) q;

  select jsonb_build_object(
           'rewards', count(*), 'points', coalesce(sum(w.amount), 0),
           'first_trade', count(*) filter (where w.milestone = 'first_trade'),
           'active_days', count(*) filter (where w.milestone = 'active_days'))
    into v_refs
    from public.referral_rewards w where w.created_at >= v_from and w.created_at < v_to;

  select jsonb_build_object(
           'features_granted', coalesce(sum(q.n), 0),
           'by_source', coalesce(jsonb_object_agg(q.source, q.n), '{}'::jsonb))
    into v_access
    from (select u.source, count(*) as n from public.user_features u where u.granted_at >= v_from and u.granted_at < v_to group by 1) q;

  -- New top-level objects only: the v2 objects (users, rooms, perps, ...) keep exactly their v2 keys.
  v_m := jsonb_set(v_m, '{revenue}', coalesce(v_m -> 'revenue', '{}'::jsonb) || jsonb_build_object('perps_builder_fee_usd_est', v_perps_fee));
  v_m := v_m || jsonb_build_object('v', 3, 'venues', v_venues, 'perps_fills', v_perps,
                                   'cohort', jsonb_build_object('size', coalesce((v_ret ->> 'size')::int, 0), 'd1', v_ret -> 'd1', 'd7', v_ret -> 'd7', 'd30', v_ret -> 'd30'),
                                   'room_activity', v_rooms, 'chart_pots', v_pots, 'referrals', v_refs, 'access', v_access);
  update public.admin_daily set metrics = v_m where day = p_day;
  return v_m;
end $$;

revoke all on function public.metrics_rollup_day(date), public.admin_rollup_day(date) from public, anon, authenticated;
grant execute on function public.metrics_rollup_day(date), public.admin_rollup_day(date) to service_role;
