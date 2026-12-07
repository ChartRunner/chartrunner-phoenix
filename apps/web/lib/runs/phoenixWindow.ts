import "server-only";
import type { Candle } from "@chartrunner/game";
import type { Timeframe } from "@/lib/market/types";
import { phoenixSymbol } from "@/lib/market/phoenix";
import { UpstreamError } from "@/lib/venue/errors";
import { PHX_CANDLE_LIMIT, createPhoenixVenue, type PhoenixVenue } from "@/lib/venue/phoenix";
import { phoenixPacer } from "@/lib/venue/phoenixPacer";
import { MIN_CANDLES, TF_MS } from "./constants";
import { PHX_RUN_TF } from "./runVenue";
import { checkWindow, type VenueWindow, type WindowQuery } from "./window";

/**
 * Scored runs on Phoenix candles (plan runs-phoenix): the Phoenix counterpart of fetchLatestWindow / fetchVerifiedWindow
 * in ./window.ts. Only PUBLISHED candles of Phoenix's own timeframe, never minutes built from fills.
 *
 * Settling. Measured 2026-12-06 22:20 UTC (perp-api.phoenix.trade, SOL): the newest 1m candle the endpoint answered had
 * closed 31 s earlier and did not change in the next 25 s; a past 15m window read twice was identical. Phoenix publishes a
 * candle after its close, so the newest one answered may still be fresh: the latest window drops the newest candle
 * always and every candle that closed less than PHX_SETTLE_MS ago. The verification re-reads the same edges and checks
 * them like Binance's (count, first and last open time, increasing, settled).
 */
export const PHX_SETTLE_MS = 60_000;

let venue: PhoenixVenue | null = null;
const phoenix = (): PhoenixVenue => (venue ??= createPhoenixVenue({ pacer: phoenixPacer }));

function asWindow(candles: Candle[], tf: Timeframe): VenueWindow {
  const closeTimes = candles.map((c) => c.t + TF_MS[tf]);
  return { candles, lastCloseTime: closeTimes[closeTimes.length - 1] ?? 0, closeTimes };
}

function phxTf(tf: Timeframe): string {
  const t = PHX_RUN_TF[tf];
  if (!t) throw new UpstreamError("Phoenix does not serve this timeframe");
  return t;
}

/** The latest `count` (at least `min`) settled Phoenix candles of `symbol` and `tf`, for a run ticket. */
export async function fetchLatestPhoenixWindow(symbol: string, tf: Timeframe, count: number, now: number = Date.now(), min: number = count, fetchImpl: typeof fetch = fetch, source: PhoenixVenue = phoenix()): Promise<VenueWindow> {
  const limit = Math.min(PHX_CANDLE_LIMIT, count + 2);
  const raw = await source.fetchTimeframeCandles(phoenixSymbol(symbol), phxTf(tf), { limit }, fetchImpl, now);
  // The newest answered candle may still be revised: never part of a window.
  let candles = raw.slice(0, -1);
  while (candles.length > 0 && candles[candles.length - 1]!.t + TF_MS[tf] + PHX_SETTLE_MS > now) candles = candles.slice(0, -1);
  candles = candles.slice(-count);
  if (candles.length < Math.min(count, Math.max(MIN_CANDLES, min))) throw new UpstreamError("Phoenix returned too few candles");
  return asWindow(candles, tf);
}

const latest = new Map<string, Promise<VenueWindow>>();

/** fetchLatestPhoenixWindow, shared per market/timeframe/size until the next candle settles (like latestWindowCached). */
export function latestPhoenixWindowCached(symbol: string, tf: Timeframe, count: number, now: number = Date.now(), min: number = count): Promise<VenueWindow> {
  const key = `${symbol}|${tf}|${count}|${min}`;
  const fresh = (): Promise<VenueWindow> => {
    const p = fetchLatestPhoenixWindow(symbol, tf, count, now, min);
    latest.set(key, p);
    p.catch(() => latest.get(key) === p && latest.delete(key));
    return p;
  };
  const hit = latest.get(key);
  if (!hit) return fresh();
  // A newer candle settles one timeframe after the window's last close (plus the settle wait and one dropped candle).
  return hit.then((w) => (now < w.lastCloseTime + 2 * TF_MS[tf] + PHX_SETTLE_MS ? w : fresh()));
}

const verified = new Map<string, VenueWindow>();
const VERIFIED_MAX = 64;

/** Re-read the exact window a Phoenix ticket names and check it against the claim (checkWindow, as for Binance). */
export async function fetchVerifiedPhoenixWindow(q: WindowQuery, now: number = Date.now(), fetchImpl: typeof fetch = fetch, source: PhoenixVenue = phoenix()): Promise<VenueWindow> {
  const key = `${q.symbol}|${q.tf}|${q.windowStart}|${q.windowEnd}|${q.candleCount}`;
  const hit = verified.get(key);
  if (hit) {
    checkWindow(q, hit, now);
    return hit;
  }
  if (q.candleCount > PHX_CANDLE_LIMIT) throw new UpstreamError("Phoenix candle window too large");
  const candles = await source.fetchTimeframeCandles(phoenixSymbol(q.symbol), phxTf(q.tf), { limit: q.candleCount, startMs: q.windowStart, endMs: q.windowEnd }, fetchImpl, now);
  const w = asWindow(candles, q.tf);
  checkWindow(q, w, now);
  verified.set(key, w);
  if (verified.size > VERIFIED_MAX) verified.delete(verified.keys().next().value!);
  return w;
}

/** Test hook. */
export function resetPhoenixWindows(): void {
  latest.clear();
  verified.clear();
  venue = null;
}
