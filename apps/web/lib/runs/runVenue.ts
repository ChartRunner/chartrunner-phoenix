import type { Timeframe } from "@/lib/market/types";

/**
 * Where a scored free-roam run's window comes from (plan runs-phoenix, chartrunner-cli, Julian 2026-12-06). Binance is
 * the default and the only venue of the daily chart and of room races. A run on a Phoenix chart (practice on Phoenix,
 * #449) is scored on Phoenix's own candles: the server picks the window from Phoenix, the browser plays exactly those,
 * and POST /api/runs verifies against Phoenix again. Stored on run_tickets.venue and runs.venue
 * (20261207200001_run_venue.sql).
 */
export type RunVenue = "binance" | "phoenix";

/** The perps Phoenix lists that a run may be scored on. */
export const PHX_RUN_SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT"] as const;

/**
 * Timeframes Phoenix serves itself (GET /v1/candles/{symbol}?timeframe=...). 12H, 3D, 1W and 1M are built in the
 * browser from a finer one (lib/market/phoenix.ts AGGREGATE); the server does not rebuild them, so there a run stays
 * practice.
 */
export const PHX_RUN_TF: Partial<Record<Timeframe, string>> = { "1m": "1m", "5m": "5m", "15m": "15m", "1H": "1h", "4H": "4h", "1D": "1d" };

/** Whether a run on this market and timeframe can be scored on Phoenix candles. */
export function phoenixScoreable(symbol: string, tf: Timeframe): boolean {
  return (PHX_RUN_SYMBOLS as readonly string[]).includes(symbol) && PHX_RUN_TF[tf] !== undefined;
}
