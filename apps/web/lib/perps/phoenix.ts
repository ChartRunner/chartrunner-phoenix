import "server-only";
import { z } from "@/lib/zod";
import { ttlCache } from "@/lib/swap/cache";
import { perpsPacer } from "@/lib/venue/phoenixPacer";
import { beforePaidCall, currentPaidScope, notePaidResponse } from "@/lib/swap/upstream";
import { clearBuilderCache, requireBuilderOnChain, resolveBuilder } from "./builder";
import { crossOrderIx, wrapFlight, type OrderPacketSpec } from "./ix";
import { TRADER_PDA_INDEX } from "./pins";
import { SendRejected } from "./rpc";
import { perpsConfig } from "./server";
import { PerpsError } from "./types";

/**
 * Phoenix public HTTP API client (REST https://perp-api.phoenix.trade, OpenAPI at
 * https://docs.phoenix.trade/openapi/phoenix-public-api.json, index https://docs.phoenix.trade/llms.txt).
 * No SDK: the Rise SDK depends on @solana/kit ^4 and this app runs kit 7.
 *
 * Verified live 2026-10-03:
 * - GET  /v1/view/exchange/keys, /v1/view/exchange/markets, /v1/view/exchange/status, /v1/market/{symbol}/mark-price,
 *   /v1/view/orderbook/{symbol}, /v1/trader/state/{authority}, /v1/invite/check/{wallet}, /v1/candles/{symbol}
 * - POST /v1/ix/place-isolated-market-order-enhanced and /v1/ix/place-isolated-limit-order-enhanced return
 *   INSTRUCTIONS ({programId, keys, data}) plus estimatedLiquidationPriceUsd, not a transaction: this server assembles,
 *   inspects and returns the transaction itself.
 * - POST /v1/exchange/build-register-ixs returns the register instructions; /v1/exchange/send-register-ixs submits the
 *   signed transaction (Phoenix adds its onboarder signature and pays no lamports).
 * There is NO HTTP builder for deposit, withdraw or cancel: those instructions are encoded in ./ix.ts from the SDK's
 * documented layouts.
 */

const PRICE = z.number().finite();
const addr = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);

const keysSchema = z.object({
  globalConfig: addr,
  canonicalMint: addr,
  globalVault: addr,
  perpAssetMap: addr,
  globalTraderIndex: z.array(addr).min(1).max(16),
  activeTraderBuffer: z.array(addr).min(1).max(16),
  withdrawQueue: addr,
});
export type ExchangeKeys = z.infer<typeof keysSchema>;

const riskBps = (max: number) => z.number().int().min(0).max(max).optional().catch(undefined);

const marketSchema = z.object({
  symbol: z.string().regex(/^[A-Za-z0-9]{1,16}$/),
  marketStatus: z.string(),
  marketPubkey: addr,
  splinePubkey: addr,
  tickSize: z.number().int().positive(),
  baseLotsDecimals: z.number().int().min(0).max(12),
  takerFee: z.number().min(0).max(0.05),
  makerFee: z.number().min(-0.05).max(0.05),
  isolatedOnly: z.boolean().optional().default(false),
  // limitOrderRiskFactorBps and riskFactors feed the local cross-margin estimate (./crossMargin.ts). Optional and never fatal (an odd
  // value reads as absent, so the market is not dropped): the estimate then takes the strictest values (100% limit-order factor,
  // maintenance = initial, no positive-uPnL credit).
  leverageTiers: z.array(z.object({ maxLeverage: z.number().positive(), maxSizeBaseLots: z.number(), limitOrderRiskFactorBps: riskBps(1_000_000) })).min(1),
  riskFactors: z.object({ maintenanceBps: riskBps(1_000_000), upnlBps: riskBps(10_000), upnlForWithdrawalsBps: riskBps(10_000) }).nullish().catch(null),
  metadata: z.object({ name: z.string().nullish() }).partial().optional(),
  commodityMetadata: z.object({ status: z.string().nullish() }).partial().nullish(),
});
export type PhoenixMarket = z.infer<typeof marketSchema>;

const statusSchema = z.object({ active: z.boolean(), gated: z.boolean().optional().default(false), runningState: z.string().optional() });
export type ExchangeStatus = z.infer<typeof statusSchema>;

const markSchema = z.object({ symbol: z.string(), markPrice: z.object({ price: PRICE }) });

const ixSchema = z.object({
  programId: addr,
  keys: z.array(z.object({ pubkey: addr, isSigner: z.boolean(), isWritable: z.boolean() })).max(64),
  data: z.array(z.number().int().min(0).max(255)).max(1_232),
});
export type PhoenixIx = z.infer<typeof ixSchema>;

const orderBuildSchema = z.object({ instructions: z.array(ixSchema).min(1).max(12), estimatedLiquidationPriceUsd: z.number().nullish() });
const registerBuildSchema = z.object({
  instructions: z.array(ixSchema).min(1).max(4),
  traderPda: addr,
  traderOnboarder: addr,
  txFeePayer: addr,
  maxPositions: z.number().int(),
  includeRegisterTrader: z.boolean().optional(),
});
export type RegisterBuild = z.infer<typeof registerBuildSchema>;

const stateSchema = z.object({
  snapshot: z.object({
    capabilities: z.object({ state: z.string().optional() }).passthrough().optional(),
    subaccounts: z
      .array(
        z.object({
          subaccountIndex: z.number().int().min(0),
          collateral: z.string().regex(/^-?[0-9]{1,30}$/),
          positions: z
            // unsettledFundingQuoteLots (read by the cross-margin estimate) stays in the passthrough: an odd value there must not
            // make the whole trader state unreadable; the estimate parses it itself and fails closed.
            .array(z.object({ symbol: z.string(), basePositionLots: z.string().regex(/^-?[0-9]{1,30}$/), entryPriceUsd: z.string().optional() }).passthrough())
            .optional()
            .default([]),
          // Resting orders: grouped by market (TraderStateSubaccountSnapshot.orders in the Rise SDK).
          orders: z
            .array(
              z.object({
                symbol: z.string(),
                orders: z.array(z.object({ orderSequenceNumber: z.string(), side: z.string(), priceTicks: z.string(), priceUsd: z.string(), sizeRemainingLots: z.string(), reduceOnly: z.boolean().optional() }).passthrough()),
              }),
            )
            .optional()
            .default([]),
        }),
      )
      .max(128),
  }),
});
export type TraderState = z.infer<typeof stateSchema>["snapshot"];

const inviteSchema = z.object({ whitelisted: z.boolean() });

export class PhoenixHttpError extends Error {
  constructor(
    readonly status: number,
    /** Phoenix's own error text. Used only to classify; never returned to a client. */
    readonly detail: string,
  ) {
    super(`phoenix ${status}`);
  }
}

/**
 * Which perps budget a call counts against: the trader view's background reads run in a "perps-view" paid scope (lib/perps/views.ts) and
 * count there, at low priority in the pacer; everything else is "perps" (a new-risk prepare's scope, or no scope at all).
 */
export const perpsUpstream = (): "perps" | "perps-view" => (currentPaidScope() === "perps-view" ? "perps-view" : "perps");

async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
  const { apiUrl } = perpsConfig();
  const up = perpsUpstream();
  beforePaidCall(up);
  // The instance's pace of Phoenix requests: the real-perps lane, whose share battle traffic can never take
  // (lib/venue/phoenixPacer.ts).
  try {
    await perpsPacer.take(up === "perps-view" ? "low" : "high");
  } catch {
    throw new PerpsError("upstream_error", "Phoenix is busy, try again");
  }
  let res: Response;
  try {
    res = await fetch(`${apiUrl}${path}`, {
      method,
      headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
  } catch {
    throw new PerpsError("upstream_error", "Phoenix did not answer, try again");
  }
  notePaidResponse(up, res);
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    let detail = text.slice(0, 300);
    try {
      const j = JSON.parse(text) as { error?: unknown; message?: unknown };
      detail = String(j.error ?? j.message ?? detail).slice(0, 300);
    } catch {
      // keep the raw slice
    }
    throw new PhoenixHttpError(res.status, detail);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new PerpsError("upstream_error", "Phoenix returned an unreadable answer");
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new PerpsError("upstream_error", `Phoenix returned an unexpected ${what}`);
  return r.data;
}

/** A Phoenix failure the user cannot act on is an opaque upstream_error; the caller classifies the ones they can. */
export function upstream(e: unknown): never {
  if (e instanceof PerpsError) throw e;
  throw new PerpsError("upstream_error", "Phoenix could not process this request, try again");
}

const keysCache = ttlCache<ExchangeKeys>(5 * 60_000, 4);
const marketsCache = ttlCache<PhoenixMarket[]>(60_000, 4);
const statusCache = ttlCache<ExchangeStatus>(15_000, 4);
const markCache = ttlCache<number>(2_000, 200);

export async function exchangeKeys(): Promise<ExchangeKeys> {
  const hit = keysCache.get("k");
  if (hit) return hit;
  const v = parse(keysSchema, await call("GET", "/v1/view/exchange/keys").catch(upstream), "exchange key set");
  keysCache.set("k", v);
  return v;
}

/** Every Phoenix market (the full list is ~200 KB; parsed once a minute). Rows that do not parse are dropped. */
export async function exchangeMarkets(): Promise<PhoenixMarket[]> {
  const hit = marketsCache.get("m");
  if (hit) return hit;
  const raw = await call("GET", "/v1/view/exchange/markets").catch(upstream);
  if (!Array.isArray(raw)) throw new PerpsError("upstream_error", "Phoenix returned an unexpected market list");
  const markets = raw.flatMap((m) => {
    const r = marketSchema.safeParse(m);
    return r.success ? [r.data] : [];
  });
  if (markets.length === 0) throw new PerpsError("upstream_error", "Phoenix returned an empty market list");
  marketsCache.set("m", markets);
  return markets;
}

export async function exchangeStatus(): Promise<ExchangeStatus> {
  const hit = statusCache.get("s");
  if (hit) return hit;
  const v = parse(statusSchema, await call("GET", "/v1/view/exchange/status").catch(upstream), "exchange status");
  statusCache.set("s", v);
  return v;
}

export async function markPrice(symbol: string): Promise<number> {
  const hit = markCache.get(symbol);
  if (hit !== undefined) return hit;
  const v = parse(markSchema, await call("GET", `/v1/market/${encodeURIComponent(symbol)}/mark-price`).catch(upstream), "mark price");
  if (!(v.markPrice.price > 0)) throw new PerpsError("upstream_error", "Phoenix returned an invalid mark price");
  markCache.set(symbol, v.markPrice.price);
  return v.markPrice.price;
}

/** The trader's state, or null when the wallet has no Phoenix trader account. */
export async function traderState(authority: string): Promise<TraderState | null> {
  try {
    const raw = await call("GET", `/v1/trader/state/${encodeURIComponent(authority)}`);
    const snapshot = parse(stateSchema, raw, "trader state").snapshot;
    // Phoenix answers 200 for a wallet that never registered (measured 04.12.2026, slot 477442763): capabilities.state
    // "uninitialized" and no subaccounts, while the trader account does not exist on-chain. That is "no account", not an
    // empty one. With any subaccount present it stays an account, so collateral is never hidden.
    if (snapshot.capabilities?.state === "uninitialized" && snapshot.subaccounts.length === 0) return null;
    return snapshot;
  } catch (e) {
    if (e instanceof PhoenixHttpError && e.status === 404) return null;
    return upstream(e);
  }
}

/** Whether Phoenix has allowlisted the wallet (relevant while the exchange is gated); null when the lookup failed. */
export async function inviteStatus(wallet: string): Promise<boolean | null> {
  try {
    return parse(inviteSchema, await call("GET", `/v1/invite/check/${encodeURIComponent(wallet)}`), "invite status").whitelisted;
  } catch (e) {
    if (e instanceof PerpsError && e.code === "upstream_busy") throw e; // a 429 inside a paid request stops it
    return null;
  }
}

export type OrderBuildRequest = {
  authority: string;
  symbol: string;
  side: "bid" | "ask";
  numBaseLots: number;
  isReduceOnly?: boolean;
  /** USDC (raw, 6 decimals) moved from the cross account into the isolated subaccount. Omitted for reduce-only orders. */
  transferAmount?: number;
  /** Market orders: worst price in ticks. */
  maxPriceInTicks?: number;
  /** Limit orders. */
  priceInTicks?: number;
  isPostOnly?: boolean;
  allowCrossAndIsolatedForAsset?: boolean;
};

/** Order request as sent: the two Flight fields are added by buildOrder from the config, never by a caller. */
type SentOrderRequest = OrderBuildRequest & { flightBuilderAuthority: string; flightFeeCollectorTrader: string };

export type OrderBuild = { instructions: PhoenixIx[]; estimatedLiquidationPriceUsd: number | null };

/** Phoenix's own refusal, classified into the codes the user can act on. Anything else is an opaque upstream_error. */
function classifyOrderError(e: PhoenixHttpError): PerpsError {
  const d = e.detail.toLowerCase();
  if (e.status === 404 && d.includes("trader") && d.includes("not found")) return new PerpsError("not_registered", "register your Phoenix account first");
  if (d.includes("cross margin position already exists")) return new PerpsError("invalid_request", "you already hold a cross-margin position in this market on Phoenix; close it there first");
  if (d.includes("insufficient") || d.includes("not enough")) return new PerpsError("insufficient_funds", "not enough collateral for this order");
  if (d.includes("market") && (d.includes("closed") || d.includes("halt") || d.includes("not active"))) return new PerpsError("market_closed", "this market is closed right now");
  if (e.status >= 400 && e.status < 500) return new PerpsError("invalid_request", "Phoenix refused this order, check the size and price");
  return new PerpsError("upstream_error", "Phoenix could not build this order, try again");
}

export async function buildOrder(type: "market" | "limit", req: OrderBuildRequest): Promise<OrderBuild> {
  const path = type === "market" ? "/v1/ix/place-isolated-market-order-enhanced" : "/v1/ix/place-isolated-limit-order-enhanced";
  try {
    const builder = await resolveBuilder(perpsConfig().builder);
    // The fee shown is the fee charged: the on-chain builder_state must equal the configuration before any order is built.
    await requireBuilderOnChain(builder);
    const sent: SentOrderRequest = { ...req, flightBuilderAuthority: builder.authority, flightFeeCollectorTrader: builder.feeCollector };
    const raw = await call("POST", path, sent);
    const v = parse(orderBuildSchema, raw, "order");
    return { instructions: v.instructions, estimatedLiquidationPriceUsd: v.estimatedLiquidationPriceUsd ?? null };
  } catch (e) {
    if (e instanceof PhoenixHttpError) throw classifyOrderError(e);
    throw e;
  }
}

/**
 * A cross-margin order (trader subaccount 0), built HERE: Phoenix has no HTTP builder for cross orders (OpenAPI: only
 * /v1/ix/place-isolated-*). Encoded by ./ix.ts from the Rise SDK layout and wrapped in the same Flight proxy, after the same on-chain
 * builder_state check as buildOrder. inspect.ts re-decodes the finished transaction independently. No liquidation estimate comes back
 * (Hawkeye supplies one when it answers).
 */
export async function buildCrossOrder(taker: string, market: { marketPubkey: string; splinePubkey: string }, keys: ExchangeKeys, packet: OrderPacketSpec): Promise<PhoenixIx> {
  const builder = await resolveBuilder(perpsConfig().builder);
  await requireBuilderOnChain(builder);
  return wrapFlight(await crossOrderIx(taker, market, keys, packet), builder, taker);
}

export async function buildRegister(authority: string, maxPositions = 128): Promise<RegisterBuild> {
  try {
    const raw = await call("POST", "/v1/exchange/build-register-ixs", { traderAuthority: authority, txFeePayer: authority, maxPositions });
    return parse(registerBuildSchema, raw, "registration");
  } catch (e) {
    if (e instanceof PhoenixHttpError) {
      if (e.status >= 400 && e.status < 500) throw new PerpsError("invalid_request", "Phoenix refused this registration");
      throw new PerpsError("upstream_error", "Phoenix could not build the registration, try again");
    }
    throw e;
  }
}

/**
 * HTTP statuses of send-register-ixs read as "Phoenix refused to co-sign, nothing was sent" (for example a wallet off its list while gated).
 * Phoenix's docs (docs.phoenix.trade/api/exchange/submit-register-trader-transaction) describe validate -> co-sign -> simulate -> submit but
 * document no error statuses, so only the plain refusals count; 408, 429 and every other status stay "outcome unknown" (pending with the
 * signature, settled by blockhash expiry). Applies with or without PERPS_GATED_ONBOARDING.
 */
const REGISTER_REFUSED = new Set([400, 403, 422]);

/**
 * Submit the wallet-signed registration; Phoenix adds its onboarder signature. Returns the transaction signature.
 * A refusal (REGISTER_REFUSED) becomes SendRejected, which /execute records as failed "rejected" (with the signature), never pending.
 */
export async function sendRegister(transaction: string, authority: string, maxPositions = 128): Promise<string> {
  let raw: unknown;
  try {
    raw = await call("POST", "/v1/exchange/send-register-ixs", { transaction, traderAuthority: authority, txFeePayer: authority, maxPositions, traderPdaIndex: TRADER_PDA_INDEX, traderSubaccountIndex: 0 });
  } catch (e) {
    if (e instanceof PhoenixHttpError && REGISTER_REFUSED.has(e.status)) throw new SendRejected(`phoenix refused the registration (${e.status})`);
    throw e;
  }
  const r = z.object({ signature: z.string().min(64).max(100) }).safeParse(raw);
  if (!r.success) throw new PerpsError("upstream_error", "Phoenix returned an unexpected answer");
  return r.data.signature;
}

// ---- market math (all from the market's own parameters) ----

export type Lots = { tickSize: number; baseLotsDecimals: number };

/** USD per base unit of `ticks`: ticks * tickSize (quote lots per base lot) * 10^baseLotsDecimals / 10^6. SOL: 12191 ticks -> $121.91. */
export const ticksToUsd = (m: Lots, ticks: number | bigint): number => (Number(ticks) * m.tickSize * 10 ** m.baseLotsDecimals) / 1e6;
export const usdToTicks = (m: Lots, usd: number, round: "floor" | "ceil"): number => Math[round]((usd * 1e6) / (m.tickSize * 10 ** m.baseLotsDecimals));
/** Base units per lot: 10^-baseLotsDecimals. */
export const lotsToSize = (m: Lots, lots: number | bigint): number => Number(lots) / 10 ** m.baseLotsDecimals;
/**
 * Phoenix's leverage ceiling for a market holding `lots` base lots, as the program computes it (phoenix-rise
 * math/src/leverage_tiers.rs get_leverage_constant): the first tier whose upper bound covers the size; inside a later
 * tier the leverage falls linearly from the previous tier's, truncated; above every tier it is 1x.
 */
export function tierLeverage(m: Pick<PhoenixMarket, "leverageTiers">, lots: bigint): number {
  const tiers = [...m.leverageTiers].sort((a, b) => a.maxSizeBaseLots - b.maxSizeBaseLots);
  const size = Number(lots);
  for (let i = 0; i < tiers.length; i++) {
    const t = tiers[i]!;
    if (lots > BigInt(Math.floor(t.maxSizeBaseLots))) continue;
    if (i === 0) return t.maxLeverage;
    const prev = tiers[i - 1]!;
    if (t.maxSizeBaseLots === prev.maxSizeBaseLots || t.maxLeverage === prev.maxLeverage) return prev.maxLeverage;
    const pct = Math.min(1, Math.max(0, (size - prev.maxSizeBaseLots) / (t.maxSizeBaseLots - prev.maxSizeBaseLots)));
    return Math.trunc(prev.maxLeverage + pct * (t.maxLeverage - prev.maxLeverage));
  }
  return 1;
}

export const sizeToLots = (m: Lots, size: number): number => Math.floor(size * 10 ** m.baseLotsDecimals + 1e-9);

const candleSchema = z.object({ time: PRICE, open: PRICE, high: PRICE, low: PRICE, close: PRICE, volume: z.number().finite().nullish() });
export type PhoenixCandle = { t: number; o: number; h: number; l: number; c: number; v: number };

/**
 * The latest `limit` hourly candles of a Phoenix market, oldest first (REST candle time is in ms). Read for the market
 * picker's Movers ranking (lib/market/moversServer.ts), which caches the figures it derives. A row that does not parse
 * fails the whole answer: a ranking built on a half-read series would be a claim the data does not make.
 */
export async function hourlyCandles(symbol: string, limit: number): Promise<PhoenixCandle[]> {
  if (!/^[A-Za-z0-9]{1,16}$/.test(symbol) || !Number.isInteger(limit) || limit < 1 || limit > 2500) throw new PerpsError("upstream_error", "invalid candle request");
  const raw = await call("GET", `/v1/candles/${encodeURIComponent(symbol)}?timeframe=1h&limit=${limit}`).catch(upstream);
  if (!Array.isArray(raw)) throw new PerpsError("upstream_error", "Phoenix returned an unexpected candle list");
  return raw
    .map((r) => parse(candleSchema, r, "candle"))
    .map((r) => ({ t: r.time, o: r.open, h: r.high, l: r.low, c: r.close, v: r.volume ?? 0 }))
    .sort((a, b) => a.t - b.t);
}

export const clearPhoenixCaches = (): void => {
  clearBuilderCache();
  keysCache.clear();
  marketsCache.clear();
  statusCache.clear();
  markCache.clear();
};
