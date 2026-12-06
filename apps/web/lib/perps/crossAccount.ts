import "server-only";
import { CONSERVATIVE, estimateCrossMargin, MarginInputError, type MarginEstimate, type MarginLeg, type MarginOptions } from "./crossMargin";
import { decodeHawkeyeLiquidation, decodeHawkeyeMargin, viewLiquidationPriceIx, viewMarginIx, type HawkeyeLiquidation, type HawkeyeMargin } from "./hawkeye";
import { exchangeMarkets, markPrice, type ExchangeKeys, type PhoenixIx, type PhoenixMarket, type TraderState } from "./phoenix";
import { traderAccount } from "./pins";
import { simulate } from "./rpc";
import { assemble } from "./tx";
import { PerpsError } from "./types";

/**
 * The cross account (subaccount 0) as the local margin estimate sees it (./crossMargin.ts). Read from Phoenix's trader state and
 * its API marks; any value that cannot be read makes the whole estimate unavailable (null), never a guess.
 */

type Sub = TraderState["subaccounts"][number];

export const crossSub = (state: TraderState): Sub | undefined => state.subaccounts.find((s) => s.subaccountIndex === 0);

const INT = /^-?[0-9]{1,30}$/;
const isBid = (side: string): boolean | null => (/^(bid|buy|long)$/i.test(side) ? true : /^(ask|sell|short)$/i.test(side) ? false : null);

/** Raw USDC collateral of the cross account (never negative). */
export const crossCollateralRaw = (state: TraderState): bigint => {
  const c = crossSub(state)?.collateral;
  return c && BigInt(c) > 0n ? BigInt(c) : 0n;
};

/** True when the cross account holds a position or a resting order that can add exposure: then part of its collateral is margin. */
export function crossInUse(state: TraderState): boolean {
  const s = crossSub(state);
  if (!s) return false;
  if (s.positions.some((p) => BigInt(p.basePositionLots) !== 0n)) return true;
  return s.orders.some((g) => g.orders.some((o) => o.reduceOnly !== true && /^[0-9]{1,30}$/.test(o.sizeRemainingLots) && BigInt(o.sizeRemainingLots) > 0n));
}

/** Symbols the cross account has a position or a resting order in. */
export function crossSymbols(state: TraderState): string[] {
  const s = crossSub(state);
  if (!s) return [];
  return [...new Set([...s.positions.filter((p) => BigInt(p.basePositionLots) !== 0n).map((p) => p.symbol), ...s.orders.filter((g) => g.orders.length > 0).map((g) => g.symbol)])];
}

/** One leg per market of the cross account, or null when anything needed is missing or unreadable. */
export async function crossLegs(state: TraderState, leverageCap: number | null = null, marks: (symbol: string) => Promise<number> = markPrice): Promise<MarginLeg[] | null> {
  const s = crossSub(state);
  if (!s) return [];
  const symbols = crossSymbols(state);
  if (symbols.length === 0) return [];
  const markets = new Map((await exchangeMarkets()).map((m) => [m.symbol, m] as [string, PhoenixMarket]));
  const legs: MarginLeg[] = [];
  for (const symbol of symbols) {
    const market = markets.get(symbol);
    if (!market) return null;
    let markUsd: number;
    try {
      markUsd = await marks(symbol);
    } catch (e) {
      if (e instanceof PerpsError && e.code === "upstream_error") return null;
      throw e; // a 429 inside a paid request (upstream_busy) and configuration errors stop the request as they are
    }
    const leg = legFor(state, symbol, market, markUsd, leverageCap);
    if (!leg) return null;
    legs.push(leg);
  }
  return legs;
}

/** The cross account's leg in one market at `markUsd` (a flat, order-less market is a zero leg), or null when a value is unreadable. */
export function legFor(state: TraderState, symbol: string, market: Pick<PhoenixMarket, "baseLotsDecimals" | "leverageTiers" | "riskFactors">, markUsd: number, leverageCap: number | null = null): MarginLeg | null {
  const s = crossSub(state);
  let positionLots = 0n;
  let entryUsd: number | null = null;
  let funding = 0n;
  for (const p of (s?.positions ?? []).filter((x) => x.symbol === symbol)) {
    const lots = BigInt(p.basePositionLots);
    if (lots === 0n) continue;
    if (positionLots !== 0n) return null; // one position per market and account: two rows is not a shape we know
    positionLots = lots;
    const e = Number(p.entryPriceUsd);
    if (p.entryPriceUsd === undefined || !Number.isFinite(e) || e <= 0) return null;
    entryUsd = e;
    // Unknown funding is not zero funding: a non-flat position without a readable unsettledFundingQuoteLots fails the estimate.
    // (Field name from Phoenix's trader state, fixtures/state.json; simulate-cross.mjs prints the position fields for the owner to confirm.)
    const f = (p as Record<string, unknown>).unsettledFundingQuoteLots;
    if (typeof f !== "string" || !INT.test(f)) return null;
    funding = BigInt(f);
  }
  let bid = 0n;
  let ask = 0n;
  for (const g of (s?.orders ?? []).filter((x) => x.symbol === symbol)) {
    for (const o of g.orders) {
      if (o.reduceOnly === true) continue;
      if (!/^[0-9]{1,30}$/.test(o.sizeRemainingLots)) return null;
      const side = isBid(o.side);
      if (side === null) return null;
      if (side) bid += BigInt(o.sizeRemainingLots);
      else ask += BigInt(o.sizeRemainingLots);
    }
  }
  return { symbol, market: { baseLotsDecimals: market.baseLotsDecimals, leverageTiers: market.leverageTiers, riskFactors: market.riskFactors ?? null, leverageCap }, markUsd, positionLots, entryUsd, unsettledFundingLots: funding, restingBidLots: bid, restingAskLots: ask };
}

/** The local estimate of the cross account, or null when it cannot be computed. */
export async function localCrossEstimate(state: TraderState, opts: MarginOptions = CONSERVATIVE, leverageCap: number | null = null): Promise<MarginEstimate | null> {
  const legs = await crossLegs(state, leverageCap);
  if (legs === null) return null;
  return estimateWith(state, legs, opts);
}

/** The estimate over given legs (e.g. with the order being prepared added), or null when an input is unusable. */
export function estimateWith(state: TraderState, legs: MarginLeg[], opts: MarginOptions = CONSERVATIVE): MarginEstimate | null {
  try {
    return estimateCrossMargin(crossCollateralRaw(state), legs, opts);
  } catch (e) {
    if (e instanceof MarginInputError) return null;
    throw e;
  }
}

// ---- Hawkeye (Phoenix's view program), simulation only ----

/** Hawkeye views can need the full budget (the SDK simulates them at 1.4M CU, rise src/hawkeye.ts HAWKEYE_SIMULATION_COMPUTE_UNIT_LIMIT). */
const VIEW_CU = 1_400_000;
/** Any well-formed blockhash: view simulations ask the node to replace it (replaceRecentBlockhash). */
const VIEW_BLOCKHASH = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0n };

async function view(taker: string, ixs: PhoenixIx[]) {
  // Fee payer = the taker (a funded account); no priority fee. Never signed, never sent.
  const tx = assemble(taker, ixs, VIEW_BLOCKHASH, 0n, VIEW_CU);
  const sim = await simulate(tx.base64, [], { replaceBlockhash: true });
  return sim?.ok ? sim.returnData : null;
}

/**
 * Hawkeye view_margin of the taker's cross account, after `pre` (e.g. the order being prepared) when given; null when the simulation
 * fails, the RPC is down, or the answer is not exactly a version-1 Hawkeye margin from the pinned program (./hawkeye.ts).
 */
export async function hawkeyeMargin(taker: string, keys: Pick<ExchangeKeys, "globalTraderIndex" | "activeTraderBuffer" | "perpAssetMap">, pre: PhoenixIx[] = []): Promise<HawkeyeMargin | null> {
  return decodeHawkeyeMargin(await view(taker, [...pre, viewMarginIx(keys, await traderAccount(taker, 0, 0))]));
}

/** Hawkeye view_liquidation_price of the cross account in one asset, after `pre`; null as above, or when it is for another asset. */
export async function hawkeyeLiquidation(taker: string, keys: Pick<ExchangeKeys, "globalTraderIndex" | "activeTraderBuffer" | "perpAssetMap">, assetId: number, pre: PhoenixIx[] = []): Promise<HawkeyeLiquidation | null> {
  const l = decodeHawkeyeLiquidation(await view(taker, [...pre, viewLiquidationPriceIx(keys, await traderAccount(taker, 0, 0), assetId)]));
  return l && l.assetId === assetId ? l : null;
}

/**
 * Hawkeye's collateral must equal the API's cross collateral (within $1 or 1%, the two reads are moments apart) before any of its
 * numbers are used: a cheap end-to-end check that the pinned layout still reads the right bytes.
 */
export function hawkeyeAgrees(h: HawkeyeMargin, state: TraderState): boolean {
  const api = crossCollateralRaw(state);
  const d = h.collateralLots - api;
  const tol = api / 100n > 1_000_000n ? api / 100n : 1_000_000n;
  return (d < 0n ? -d : d) <= tol;
}

/**
 * The capped withdrawable figure from Hawkeye's and the API's numbers alone: effective collateral (the lower of Hawkeye's and the API's
 * collateral: no positive uPnL is credited) less the cross account's total notional at the mark over the cap, floored at 0. Notional =
 * every position plus every resting order that can add exposure (side not needed), from the API's sizes and marks. Null when a market, a
 * mark or a size cannot be read, so the cap cannot be applied.
 */
export async function hawkeyeCappedLots(state: TraderState, h: Pick<HawkeyeMargin, "effectiveCollateralLots">, leverageCap: number, marks: (symbol: string) => Promise<number> = markPrice): Promise<bigint | null> {
  const s = crossSub(state);
  if (!s) return 0n;
  const symbols = crossSymbols(state);
  const markets = symbols.length > 0 ? new Map((await exchangeMarkets()).map((m) => [m.symbol, m] as [string, PhoenixMarket])) : new Map<string, PhoenixMarket>();
  let notional = 0;
  for (const symbol of symbols) {
    const market = markets.get(symbol);
    if (!market) return null;
    let lots = 0n;
    for (const p of s.positions.filter((x) => x.symbol === symbol)) {
      const l = BigInt(p.basePositionLots);
      lots += l < 0n ? -l : l;
    }
    for (const g of s.orders.filter((x) => x.symbol === symbol)) {
      for (const o of g.orders) {
        if (o.reduceOnly === true) continue;
        if (!/^[0-9]{1,30}$/.test(o.sizeRemainingLots)) return null;
        lots += BigInt(o.sizeRemainingLots);
      }
    }
    let mark: number;
    try {
      mark = await marks(symbol);
    } catch (e) {
      if (e instanceof PerpsError && e.code === "upstream_error") return null;
      throw e;
    }
    if (!Number.isFinite(mark) || mark <= 0) return null;
    notional += (Number(lots) * mark) / 10 ** market.baseLotsDecimals;
  }
  const api = crossCollateralRaw(state);
  const effective = h.effectiveCollateralLots < api ? h.effectiveCollateralLots : api;
  const capped = effective - BigInt(Math.ceil((notional / leverageCap) * 1e6));
  return capped < 0n ? 0n : capped;
}

export type FreeCollateral = { source: "hawkeye" | "local"; freeLots: bigint; withdrawableLots: bigint; /** True when an operator cap applies but the capped figure could not be read: withdrawableLots is then 0 and the guard refuses as "cannot check". */ withdrawableUnknown?: boolean; margin: HawkeyeMargin | null; local: MarginEstimate | null };

/**
 * The cross account's free collateral: Hawkeye's when it answers and agrees with the API, else the conservative local estimate, else null
 * (the caller refuses). Withdrawable: Hawkeye's withdrawable figure, or the local free collateral (no positive uPnL is ever credited locally).
 */
export async function crossFree(taker: string, state: TraderState, keys: Pick<ExchangeKeys, "globalTraderIndex" | "activeTraderBuffer" | "perpAssetMap">, leverageCap: number | null = null): Promise<FreeCollateral | null> {
  const h = await hawkeyeMargin(taker, keys);
  if (h && hawkeyeAgrees(h, state)) {
    // Hawkeye's withdrawable figure is at Phoenix's own tier. With an operator cap (PERPS_MAX_LEVERAGE) it is held to the capped local
    // figure too (effective collateral without uPnL credit less the margin at the cap), so which source answered never changes the cap.
    // The cap cannot be applied when the local estimate cannot be read: nothing is then withdrawable.
    let withdrawableLots = h.withdrawableCollateralLots;
    let withdrawableUnknown = false;
    if (leverageCap !== null && crossInUse(state)) {
      const capped = await localCrossEstimate(state, CONSERVATIVE, leverageCap);
      // The local estimate can stay unreadable for long (an unknown field, a delisted market): then the capped figure comes from
      // Hawkeye's effective collateral and the API's positions and marks, so a withdrawal is not blocked for as long.
      const cappedLots = capped ? (capped.freeCollateralLots < 0n ? 0n : capped.freeCollateralLots) : await hawkeyeCappedLots(state, h, leverageCap);
      if (cappedLots === null) {
        withdrawableLots = 0n;
        withdrawableUnknown = true;
      } else if (cappedLots < withdrawableLots) withdrawableLots = cappedLots;
    }
    return { source: "hawkeye", freeLots: h.freeCollateralLots, withdrawableLots, ...(withdrawableUnknown ? { withdrawableUnknown } : {}), margin: h, local: null };
  }
  const local = await localCrossEstimate(state, CONSERVATIVE, leverageCap);
  if (!local) return null;
  return { source: "local", freeLots: local.freeCollateralLots, withdrawableLots: local.freeCollateralLots, margin: null, local };
}
