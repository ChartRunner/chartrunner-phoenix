import { isRhSymbol, rhTicker } from "@/lib/market/rhChain";
import { RUN_SYMBOLS } from "@/lib/runs/constants";
import { HL_PREFIX, PHX_PREFIX } from "@/lib/market/symbols";

/**
 * Hyperliquid perps a SIM Arena cup can trade (lib/market/symbols.ts HL_COINS as chart symbols). SIM only: the server
 * validates every fill against Hyperliquid's public 1m candles and best bid / ask (lib/venue/hyperliquid.ts), exactly as
 * it does for the Binance markets. No real Hyperliquid order is ever placed.
 */
export const HL_CUP_MARKETS = ["hl:BTC", "hl:ETH", "hl:SOL", "hl:HYPE", "hl:DOGE"] as const;
/**
 * Markets a cup can trade: the Binance USDT perps (the scored list) and the Hyperliquid perps. Mirrors
 * public.cup_markets_offered() (20261017500001_cups_hyperliquid.sql).
 */
/**
 * Phoenix perps a SIM Arena cup can trade (lib/market/universe.ts PHX_MARKETS as chart symbols), validated like a battle's
 * against Phoenix's candles and book (lib/venue/phoenix.ts). SIM only. Accepted by the database from
 * 20261206200001_cup_phoenix_markets.sql on; offered to new cups while PHOENIX_CUPS_ENABLED (lib/market/flags.ts).
 */
export const PHX_CUP_MARKETS = ["phx:BTC", "phx:ETH", "phx:SOL"] as const;
export const CUP_MARKETS = [...RUN_SYMBOLS, ...HL_CUP_MARKETS, ...PHX_CUP_MARKETS] as const;
export type CupMarket = (typeof CUP_MARKETS)[number];
/** The Binance perps a Phoenix market stands in for in a new cup while Phoenix cups are on. */
const ON_PHOENIX: Readonly<Record<string, CupMarket>> = { BTCUSDT: "phx:BTC", ETHUSDT: "phx:ETH", SOLUSDT: "phx:SOL" };
const BINANCE_DEFAULTS: readonly CupMarket[] = ["BTCUSDT", "ETHUSDT", "SOLUSDT"];
/** A new cup's markets: BTC, ETH, SOL, on Phoenix while Phoenix cups are on. */
export const defaultCupMarkets = (phoenix: boolean): readonly CupMarket[] => (phoenix ? BINANCE_DEFAULTS.map((m) => ON_PHOENIX[m]!) : BINANCE_DEFAULTS);
export const DEFAULT_MARKETS: readonly CupMarket[] = BINANCE_DEFAULTS;

export const isHlCupMarket = (m: string): boolean => (HL_CUP_MARKETS as readonly string[]).includes(m);
export const isPhxCupMarket = (m: string): boolean => (PHX_CUP_MARKETS as readonly string[]).includes(m);
/**
 * The markets a host may pick here: the Binance perps (SOL, BTC and ETH replaced by their Phoenix markets while Phoenix
 * cups are on, Julian 06.12.2026: Phoenix replaces Binance), then the Hyperliquid ones while Hyperliquid is switched on.
 */
export const offeredCupMarkets = (hyperliquid: boolean, phoenix = false): readonly CupMarket[] => [
  ...RUN_SYMBOLS.map((m) => (phoenix ? (ON_PHOENIX[m] ?? m) : m)),
  ...(hyperliquid ? HL_CUP_MARKETS : []),
];

export const DURATION_PRESETS = [
  { label: "15 min", seconds: 900 },
  { label: "1 hour", seconds: 3600 },
  { label: "24 hours", seconds: 86_400 },
] as const;

/** Mirrors the CHECKs and RPC validation in 20261003100001_cups.sql. */
export const LIMITS = {
  /** Markets per cup (the CHECK on cups.markets). */
  maxMarkets: 5,
  minDurationS: 300,
  maxDurationS: 604_800,
  minBalance: 100,
  maxBalance: 1_000_000,
  maxLeverage: 50,
  minParticipants: 2,
  maxParticipants: 64,
  maxScheduleAheadMs: 12 * 3_600_000,
  minScheduleAheadMs: 30_000,
  nameMax: 40,
  prizeMax: 140,
  /** Qualifier + Final: final places (20261005100001_cups_stages.sql). */
  minFinalSize: 2,
  maxFinalSize: 16,
} as const;

/** single: one cup. qualifier: its top N go to a linked final. final: only the qualifier's finalists play. */
export type CupStage = "single" | "qualifier" | "final";
export const DEFAULT_FINAL_SIZE = 4;
export const FINAL_DURATION_PRESETS = [
  { label: "15 min", seconds: 900 },
  { label: "30 min", seconds: 1800 },
  { label: "1 hour", seconds: 3600 },
] as const;

export const DEFAULTS = {
  startBalance: 10_000,
  durationS: 3600,
  maxLeverage: 20,
  maxParticipants: 16,
  visibility: "private",
  entry: "open",
} as const;

export type CupVisibility = "private" | "public";
export type CupEntry = "open" | "invite";
/** lobby and countdown: entries open. live: trading. settling: over, results not frozen yet. */
export type CupPhase = "lobby" | "countdown" | "live" | "settling" | "ended" | "cancelled";

/** Host starts: everyone gets this long to get ready. */
export const COUNTDOWN_S = 15;
/** The server waits this long after the end before it freezes the results (the DB enforces it too). */
export const SETTLE_MARGIN_MS = 6_000;
/** A submitted fill must be this recent, and not in the future by more than the skew. */
export const FILL_STALE_MS = 30_000;
/**
 * The price the client reports must be within this of the venue's latest price (the close of the freshest 1m
 * candle). It is only a sanity check: the fill EXECUTES at the server's price, so a player cannot pick a
 * favourable price inside the candle's range.
 */
export const MARK_TOLERANCE = 0.001;
/** An opening order that exceeds the available balance by up to this much (client and server price a few bps apart) is scaled down to fit. */
export const FIT_TOLERANCE = 0.003;
export const FILL_SKEW_MS = 5_000;
/** Per-entry cap on fills (the DB enforces it too): 800, of which 40 are headroom reserved for server-found liquidations. */
export const MAX_FILLS = 800;
/** Fills a PLAYER may submit. Server-generated liquidations (marks, final sweep) do not count against it. */
export const USER_FILL_CAP = 760;
/** A fill timestamped before the end may reach the server this long after it (it executes at the final mark). */
export const FILL_GRACE_MS = 3_000;
/**
 * Binance's REST klines show a minute's candle a few seconds after the minute starts (measured: up to ~5 s; before that the
 * list simply ends at the previous minute). A fill inside this window may be validated without its own candle: the live book
 * price check (MARK_TOLERANCE) still applies. Past it, a missing candle means the feed is behind and the fill is refused.
 */
export const CANDLE_PUBLISH_LAG_MS = 15_000;

// ---- Registered (resting) orders: lib/cups/orders.ts, 20261010100001_cups_orders.sql ------------------------------
// The caps below are OPEN DECISIONS: nobody decided them. They are the smallest defaults that still let a player hold a
// take-profit and a stop-loss on every market of a 5-market cup, and keep the matching work of a full cup bounded. The
// database enforces the same numbers (cup_place_order), plus a rate limit of 20 placements / cancels per player per 10 s
// (also an open decision; cup_order_gate, checked before any venue request) next to the per-address limit of the routes
// (3000 / 10 min, as for fills).

/** Open (resting) orders one player may hold in one cup. */
export const MAX_OPEN_ORDERS_PER_PLAYER = 10;
/**
 * Open (resting) orders all players together may hold in one cup, per seat (x max_participants). Scaled with the cup: a
 * fixed cup-wide number let a handful of full books lock everyone else out. The per-player cap is the one that binds.
 */
export const MAX_OPEN_ORDERS_PER_SEAT = 10;
/** Sanity bound, not a trading rule: a limit / stop price must lie within this factor of the venue's current price. */
export const ORDER_PRICE_FACTOR = 10;
/** Fills one open order may still produce (a flip is a close plus an open): held against the player's fill cap while it rests. */
export const FILLS_PER_ORDER = 2;
/** The database accepts a placement stamped at most this far from its own clock (the route stamps it, the client never does). */
export const ORDER_CLOCK_SKEW_MS = 5_000;

/**
 * "BTC" for BTCUSDT, "HL:BTC" for hl:BTC, the pool's ticker for a Robinhood Chain pool (`rh:<pool>`, lib/market/rhChain.ts):
 * short, and never the same for a Binance and a Hyperliquid market of one cup. The long form is cupMarketLabel (markets.ts).
 */
export const shortMarket = (s: string): string => (s.startsWith(HL_PREFIX) ? `HL:${s.slice(HL_PREFIX.length)}` : s.startsWith(PHX_PREFIX) ? `PHX:${s.slice(PHX_PREFIX.length)}` : isRhSymbol(s) ? rhTicker(s) : s.replace(/USDT$/, ""));

/** "1 hour", "24 hours", "90 min". */
export function durationLabel(seconds: number): string {
  if (seconds % 86_400 === 0) {
    const d = seconds / 86_400;
    return d === 1 ? "24 hours" : `${d} days`;
  }
  if (seconds % 3600 === 0) {
    const h = seconds / 3600;
    return h === 1 ? "1 hour" : `${h} hours`;
  }
  return `${Math.round(seconds / 60)} min`;
}
