-- Runs scored on Phoenix candles (plan runs-phoenix in ChartRunner/chartrunner-cli, Julian 06.12.2026). Since practice on
-- BTC/ETH/SOL reads Phoenix (#449), a free-roam run on a Phoenix chart is scored on Phoenix's own published candles:
-- POST /api/runs/ticket picks the window from Phoenix and POST /api/runs re-reads it there (apps/web/lib/runs/phoenixWindow.ts).
--
-- 1. run_tickets.venue: where the ticket's window is verified. 'binance' (default, every existing row, the daily chart,
--    room races) or 'phoenix'. issue_run_ticket is unchanged (its signature is wrapped by 20261110300007_merge_gate_writers);
--    the ticket route stamps 'phoenix' with the service role right after issuing.
-- 2. runs.venue: the same for the stored run (audit; record_run unchanged, stamped by the service role after it).
-- 3. Nothing else changes: anon/authenticated still have no privilege on either table, boards read runs as before.

alter table public.run_tickets add column if not exists venue text not null default 'binance';
alter table public.run_tickets drop constraint if exists run_tickets_venue_check;
alter table public.run_tickets add constraint run_tickets_venue_check check (venue in ('binance', 'phoenix'));

alter table public.runs add column if not exists venue text not null default 'binance';
alter table public.runs drop constraint if exists runs_venue_check;
alter table public.runs add constraint runs_venue_check check (venue in ('binance', 'phoenix'));
