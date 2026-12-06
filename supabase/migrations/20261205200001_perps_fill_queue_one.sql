-- Perps fills right after a landed order (plan perps-fills S1, Julian 05.12.2026).
--
-- Measured 05.12.2026 (claude/phoenix-fills-s0.md): Phoenix lists a fill 5-10 s after our intent was created, under trader PDA
-- index 0 also for isolated positions (subaccountIndex 1); every fill of the test wallet carried the signature of one of our
-- perps_intents. The 5-minute cron (/api/cron/perps-fills) runs only on Production deployments, so develop never imported anything
-- (chartrunner-dev: 12 landed intents, 0 fills). /api/perps/status now imports the ONE wallet whose order just landed.
--
-- perps_fill_queue_one hands out that wallet's cursor exactly like perps_fill_queue does for a batch: it creates the cursor when the
-- wallet has a landed intent (same floor rule) and stamps attempted_at. The row lock (skip locked) lasts only for this call, so the
-- cron and this import CAN read the same wallet at the same time; that is harmless: fills are stored by fill id (a second insert is a
-- no-op) and a cursor written by the older run is at worst behind, which means a page read again, never one skipped.
-- A wallet without a landed intent gets no row: nothing to import.
set local lock_timeout = '3s';

create or replace function public.perps_fill_queue_one(p_authority text, p_pda_index int)
returns table (authority text, trader_pda_index int, user_id uuid, prev_cursor text, next_cursor text, backfill_done boolean, floor_at timestamptz)
language plpgsql security definer set search_path = '' as $$
begin
  if p_authority is null or p_authority !~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' or p_pda_index is null or p_pda_index < 0 then
    raise exception 'bad_input' using errcode = 'P0001';
  end if;
  insert into public.perps_fill_cursors (authority, trader_pda_index, user_id, floor_at)
  select i.taker, p_pda_index, (array_agg(i.user_id order by i.created_at))[1], greatest(now() - interval '30 days', min(i.created_at) - interval '1 hour')
    from public.perps_intents i
   where i.status = 'landed' and i.taker = p_authority
   group by i.taker
  on conflict on constraint perps_fill_cursors_pkey do nothing;
  return query
    with picked as (
      select c.authority as a, c.trader_pda_index as i
        from public.perps_fill_cursors c
       where c.authority = p_authority and c.trader_pda_index = p_pda_index
       for update skip locked
    ), taken as (
      update public.perps_fill_cursors u set attempted_at = now()
        from picked p where u.authority = p.a and u.trader_pda_index = p.i
      returning u.authority, u.trader_pda_index, u.user_id, u.prev_cursor, u.next_cursor, u.backfill_done, u.floor_at
    )
    select t.authority, t.trader_pda_index, t.user_id, t.prev_cursor, t.next_cursor, t.backfill_done, t.floor_at from taken t;
end $$;
revoke all on function public.perps_fill_queue_one(text, int) from public, anon, authenticated;
grant execute on function public.perps_fill_queue_one(text, int) to service_role;
