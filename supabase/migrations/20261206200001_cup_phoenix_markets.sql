-- SIM Arena cups on Phoenix's perps (Julian 06.12.2026: Practice and Arena like Phoenix). A cup market may now be a
-- Phoenix perp, `phx:<SYMBOL>` (apps/web/lib/market/symbols.ts PHX_PREFIX), the same shape battles take since
-- 20261110200001_battle_phoenix_symbols.sql. Which Phoenix markets are on offer is the app's list
-- (lib/cups/rules.ts PHX_CUP_MARKETS, behind NEXT_PUBLIC_PHOENIX_CUPS_ENABLED), checked by the Next server before the
-- service-role create_cup_for, exactly like hl: coins and rh: pools (20261017800001_cup_venue_markets.sql).
--
-- 1. cup_symbol_ok accepts the phx: shape next to the offered list, hl: and rh:. cup_markets_ok and the CHECKs on
--    cups.markets, cup_fills, cup_orders and cup_copy_outcomes use it unchanged, so they follow.
-- 2. cup_room_symbol: phx:<COIN> gives <COIN>USDT for the cup's room (Binance-style, what rooms.symbol takes), as hl:
--    does. rooms.symbol is NOT widened.
-- 3. Unchanged: cup_markets_offered (the ten fixed entries), create_cup_for, runs, races, battles.

create or replace function public.cup_symbol_ok(p_symbol text) returns boolean
language sql immutable set search_path = '' as $$
  select p_symbol is not null
     and (p_symbol = any (public.cup_markets_offered())
          or p_symbol ~ '^hl:[A-Z0-9]{1,20}$'
          or p_symbol ~ '^rh:0x[0-9a-f]{40}$'
          or p_symbol ~ '^phx:[A-Z0-9]{2,16}$')
$$;

create or replace function public.cup_room_symbol(p_market text) returns text
language sql immutable set search_path = '' as $$
  select case when p_market ~ '^[A-Z0-9]{3,20}$' then p_market
              when p_market ~ '^hl:[A-Z0-9]{1,16}$' then substr(p_market, 4) || 'USDT'
              when p_market ~ '^phx:[A-Z0-9]{2,16}$' then substr(p_market, 5) || 'USDT' end
$$;
revoke all on function public.cup_room_symbol(text) from public, anon, authenticated;
grant execute on function public.cup_room_symbol(text) to service_role;
