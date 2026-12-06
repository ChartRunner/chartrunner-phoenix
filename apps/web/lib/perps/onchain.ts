import "server-only";
import { ttlCache } from "@/lib/swap/cache";
import type { PhoenixMarket } from "./phoenix";
import { MARKET_DISCRIMINATOR, MARKET_PINS, MAX_ORACLE_AGE_SECONDS, MAX_ORACLE_CONF_RATIO, MAX_ORACLE_DEVIATION, MAX_ORACLE_FUTURE_SECONDS, PHOENIX_PROGRAM, PYTH_FEEDS, PYTH_RECEIVER_PROGRAM, pythAccountOf, sameBytes, splineOf } from "./pins";
import { accountHead } from "./rpc";
import { PerpsError } from "./types";

/**
 * Market data the server does NOT take from Phoenix's HTTP API. The API still names the markets and supplies prices and
 * fee rates, but everything that decides what an order means is checked against the chain and an independent oracle:
 * - the market and spline accounts come from the pinned map (./pins.ts), the spline must equal the PDA of the market,
 * - the tick size, base-lot decimals and symbol are DECODED from the market account (owned by the Phoenix program) and must
 *   equal both the pins and what the API says,
 * - the mark price used for limits and caps must be within MAX_ORACLE_DEVIATION of Pyth's price for the same asset.
 * Any disagreement refuses the request with the fixed code market_unverified; nothing is built from unverified numbers.
 */

const unverified = (why: string): never => {
  throw new PerpsError("market_unverified", `this market could not be verified (${why}), nothing was built`);
};

export type MarketHeader = { assetId: bigint; symbol: string; tickSize: bigint; baseLotsDecimals: number };

const u64At = (d: Uint8Array, at: number): bigint => {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(d[at + i]!);
  return v;
};

/** Phoenix market account header: disc(8) | bump? (1) | base-lots decimals u8 (at 9) | ... | asset id u64 (32) | symbol 16 bytes (40) | tick size u64 (56). */
export function decodeMarketHeader(data: Uint8Array): MarketHeader {
  if (data.length < 64) return unverified("short market account");
  if (!sameBytes(data.subarray(0, 8), MARKET_DISCRIMINATOR)) return unverified("not a market account");
  const raw = data.subarray(40, 56);
  const end = raw.indexOf(0);
  const symbol = new TextDecoder().decode(end === -1 ? raw : raw.subarray(0, end));
  return { assetId: u64At(data, 32), symbol, tickSize: u64At(data, 56), baseLotsDecimals: data[9]! };
}

const headerCache = ttlCache<MarketHeader>(10 * 60_000, 32);

async function readHeader(symbol: string, marketPubkey: string): Promise<MarketHeader> {
  const hit = headerCache.get(marketPubkey);
  if (hit) return hit;
  const acc = await accountHead(marketPubkey, 64);
  if (!acc) return unverified("market account missing");
  if (acc.owner !== PHOENIX_PROGRAM) return unverified("market account is not owned by Phoenix");
  const h = decodeMarketHeader(acc.data);
  if (h.symbol !== symbol) return unverified("market account is for another symbol");
  headerCache.set(marketPubkey, h);
  return h;
}

/**
 * `api` as Phoenix's API described it -> the same market with the pinned accounts and the on-chain tick size and lot decimals.
 * A market outside the pin map cannot be traded (market_not_allowed); one that disagrees with the pins or the chain is refused.
 */
export async function verifyMarket(api: PhoenixMarket): Promise<PhoenixMarket> {
  const pin = MARKET_PINS[api.symbol];
  if (!pin) throw new PerpsError("market_not_allowed", "this market is not available for real trading");
  if (api.marketPubkey !== pin.market) return unverified("market account differs from the pinned one");
  const spline = await splineOf(pin.market);
  if (api.splinePubkey !== spline) return unverified("spline account is not the market's");
  const h = await readHeader(api.symbol, pin.market);
  if (h.assetId !== BigInt(pin.assetId) || h.tickSize !== BigInt(pin.tickSize) || h.baseLotsDecimals !== pin.baseLotsDecimals) return unverified("market parameters differ from the pinned ones");
  if (api.tickSize !== Number(h.tickSize) || api.baseLotsDecimals !== h.baseLotsDecimals) return unverified("Phoenix's market parameters differ from the chain");
  return { ...api, marketPubkey: pin.market, splinePubkey: spline, tickSize: Number(h.tickSize), baseLotsDecimals: h.baseLotsDecimals };
}

export type OraclePrice = { price: number; publishTime: number };

/** Pyth PriceUpdateV2: disc(8) | write authority(32) | verification level u8 (1 = Full) | feed id(32) | price i64 | conf u64 | exponent i32 | publish time i64. */
export function decodePythPrice(data: Uint8Array, feedIdHex: string): OraclePrice {
  if (data.length < 93) return unverified("short oracle account");
  if (data[40] !== 1) return unverified("oracle price is not fully verified");
  if (Buffer.from(data.subarray(41, 73)).toString("hex") !== feedIdHex) return unverified("oracle account is for another feed");
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const price = Number(dv.getBigInt64(73, true));
  const conf = Number(dv.getBigUint64(81, true));
  const exponent = dv.getInt32(89, true);
  const publishTime = Number(dv.getBigInt64(93, true));
  if (!(price > 0) || exponent > 0 || exponent < -20) return unverified("oracle price is invalid");
  // Same exponent for both, so the ratio needs no scaling. Shared with the swap size cap (lib/swap/oracle.ts).
  if (conf / price > MAX_ORACLE_CONF_RATIO) return unverified("oracle price is too uncertain");
  return { price: price * 10 ** exponent, publishTime };
}

/** Why a decoded Pyth price cannot be used at `nowMs` (too old, or published in the future), or null when it can. Shared with swaps. */
export function oracleTimeProblem(publishTime: number, nowMs: number): string | null {
  const age = nowMs / 1000 - publishTime;
  if (age > MAX_ORACLE_AGE_SECONDS) return "the independent price is stale";
  if (age < -MAX_ORACLE_FUTURE_SECONDS) return "the independent price is from the future";
  return null;
}

/** Whether `symbol` has an oracle feed (markets without one cannot be opened). */
export const hasOracle = (symbol: string): boolean => Object.hasOwn(PYTH_FEEDS, symbol);

/** Pyth's price for `symbol` from the chain (a 15 s cache keeps request bursts off the RPC). */
const oracleCache = ttlCache<OraclePrice>(15_000, 16);
export async function oraclePrice(symbol: string): Promise<OraclePrice> {
  const feed = PYTH_FEEDS[symbol];
  if (!feed) return unverified("no independent price for this market");
  const hit = oracleCache.get(symbol);
  if (hit) return hit;
  const acc = await accountHead(await pythAccountOf(feed), 101);
  if (!acc) return unverified("oracle account missing");
  if (acc.owner !== PYTH_RECEIVER_PROGRAM) return unverified("oracle account is not Pyth's");
  const p = decodePythPrice(acc.data, feed);
  oracleCache.set(symbol, p);
  return p;
}

/**
 * Refuses unless Phoenix's `mark` is within MAX_ORACLE_DEVIATION of Pyth's (fresh) price for the same asset.
 * `nowMs` is injectable for tests.
 */
export async function requireOracleAgreement(symbol: string, mark: number, nowMs = Date.now()): Promise<void> {
  const o = await oraclePrice(symbol);
  const late = oracleTimeProblem(o.publishTime, nowMs);
  if (late) return unverified(late);
  if (Math.abs(mark - o.price) / o.price > MAX_ORACLE_DEVIATION) return unverified("Phoenix's price disagrees with the independent price");
}

/**
 * Collateral of a Phoenix trader account (USDC, 6 decimals): i64 at byte 88. Read off mainnet accounts on 2026-10-03: the cross
 * account of a wallet held exactly the API's `collateral` at that offset, and a simulated isolated subaccount showed the transferred
 * collateral less the taker fee there. null when the data is too short.
 */
export const TRADER_COLLATERAL_OFFSET = 88;
export function decodeTraderCollateral(data: Uint8Array): bigint | null {
  if (data.length < TRADER_COLLATERAL_OFFSET + 8) return null;
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigInt64(TRADER_COLLATERAL_OFFSET, true);
}
