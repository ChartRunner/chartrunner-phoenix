/**
 * A LOCAL, conservative estimate of a Phoenix cross account's margin (subaccount 0), in quote lots (1 quote lot = 0.000001 USD,
 * Phoenix docs native-sol-collateral.md "Margin and quote collateral use quote lots"). It follows the documented formulas
 * (https://docs.phoenix.trade/phoenix/margin-and-risk/margin-math.md, copy in the plan's scratchpad), checked against the worked example
 * there in __tests__/crossMargin.test.ts:
 *
 *   effective collateral = deposited collateral + discounted positive uPnL + negative uPnL + unsettled funding (+ SOL collateral, ignored here)
 *   position margin      = |size| x mark / max leverage for the size (tier of the resulting size), rounded UP to a quote lot
 *   market initial       = position margin + max(dM_bid, dM_ask), dM_side = (M(post-fill) - M(position)) x limit_order_risk_factor
 *   maintenance          = initial x f_maintenance (per market)
 *   free collateral      = effective collateral - total initial margin
 *
 * It is an ESTIMATE and a fail-closed pre-check only. Phoenix's program enforces the real numbers on-chain, and Hawkeye
 * (./hawkeye.ts) is the authoritative read when it is available. What makes it conservative when used with `CONSERVATIVE`:
 * - SOL (spot) collateral is not counted (it only adds collateral);
 * - positive uPnL and positive unsettled funding are not counted (Phoenix may credit them);
 * - a missing risk factor falls back to the strictest value (limit-order factor 100%, maintenance = initial);
 * - every margin is rounded up and every PnL down to a whole quote lot; leverage is truncated to a whole number.
 * Nothing here decides a liquidation price: the UI shows Phoenix's (Hawkeye) estimate or a dash, never a local number.
 */

export type MarginTier = { maxLeverage: number; maxSizeBaseLots: number; limitOrderRiskFactorBps?: number | undefined };
export type MarginRiskFactors = { maintenanceBps?: number | undefined; upnlBps?: number | undefined; upnlForWithdrawalsBps?: number | undefined };
export type MarginMarket = {
  baseLotsDecimals: number;
  leverageTiers: readonly MarginTier[];
  riskFactors?: MarginRiskFactors | null | undefined;
  /** Operator cap (PERPS_MAX_LEVERAGE): margin at min(Phoenix tier leverage, cap). Absent/null = Phoenix's tiers only. */
  leverageCap?: number | null | undefined;
};

/** One market of the cross account. Lots are base lots; `positionLots` is signed (long > 0). */
export type MarginLeg = {
  symbol: string;
  market: MarginMarket;
  markUsd: number;
  positionLots: bigint;
  /** Entry price of the position (USD); required when the position is not flat. */
  entryUsd: number | null;
  /** Signed unsettled funding of the position, quote lots (Phoenix's sign: added to effective collateral). */
  unsettledFundingLots: bigint;
  /** Non-reduce-only resting orders, base lots remaining per side. */
  restingBidLots: bigint;
  restingAskLots: bigint;
};

export type MarginOptions = {
  /** How positive uPnL counts: not at all, with the market's trading factor (upnlBps), or with its withdrawal factor. */
  positiveUpnl: "ignore" | "trading" | "withdrawals";
  /** Whether positive unsettled funding counts (negative always does). */
  positiveFunding: "ignore" | "count";
};

/** What the server uses for admission and the withdraw guard: positive uPnL and positive funding are never credited. */
export const CONSERVATIVE: MarginOptions = { positiveUpnl: "ignore", positiveFunding: "ignore" };

export type MarginEstimate = {
  collateralLots: bigint;
  effectiveCollateralLots: bigint;
  initialMarginLots: bigint;
  maintenanceMarginLots: bigint;
  freeCollateralLots: bigint;
  /** Sum of every leg's uPnL (full, signed), for display. */
  unrealizedPnlLots: bigint;
};

export class MarginInputError extends Error {}

const BPS = 10_000n;
const ceilDiv = (a: bigint, b: bigint): bigint => (a <= 0n ? 0n : (a + b - 1n) / b);
const abs = (n: bigint): bigint => (n < 0n ? -n : n);

/**
 * Phoenix's leverage ceiling for `lots` (same rule as phoenix.ts tierLeverage: the first tier that covers the size; linear between
 * tiers, truncated; 1x above every tier) and the limit-order risk factor of that tier. Kept here so the estimate needs no server code.
 */
export function tierFor(m: MarginMarket, lots: bigint): { leverage: bigint; limitFactorBps: bigint } {
  const t = venueTierFor(m, lots);
  const cap = m.leverageCap;
  if (typeof cap === "number" && Number.isFinite(cap) && cap >= 1) {
    const c = BigInt(Math.trunc(cap));
    if (c < t.leverage) return { ...t, leverage: c };
  }
  return t;
}

function venueTierFor(m: MarginMarket, lots: bigint): { leverage: bigint; limitFactorBps: bigint } {
  const tiers = [...m.leverageTiers].sort((a, b) => a.maxSizeBaseLots - b.maxSizeBaseLots);
  const size = Number(lots);
  const factor = (t: MarginTier | undefined): bigint => {
    const f = t?.limitOrderRiskFactorBps;
    // Unknown factor: the strictest documented one (100%, every resting lot margined as if filled).
    return typeof f === "number" && Number.isInteger(f) && f >= 0 && f <= 1_000_000 ? BigInt(f) : BPS;
  };
  for (let i = 0; i < tiers.length; i++) {
    const t = tiers[i]!;
    if (lots > BigInt(Math.floor(t.maxSizeBaseLots))) continue;
    let lev: number;
    if (i === 0) lev = t.maxLeverage;
    else {
      const prev = tiers[i - 1]!;
      if (t.maxSizeBaseLots === prev.maxSizeBaseLots || t.maxLeverage === prev.maxLeverage) lev = prev.maxLeverage;
      else {
        const pct = Math.min(1, Math.max(0, (size - prev.maxSizeBaseLots) / (t.maxSizeBaseLots - prev.maxSizeBaseLots)));
        lev = prev.maxLeverage + pct * (t.maxLeverage - prev.maxLeverage);
      }
    }
    return { leverage: BigInt(Math.max(1, Math.trunc(lev))), limitFactorBps: factor(t) };
  }
  return { leverage: 1n, limitFactorBps: factor(tiers.at(-1)) };
}

/** |lots| x mark in quote lots, rounded up. */
function notionalLots(m: MarginMarket, absLots: bigint, markUsd: number): bigint {
  const v = (Number(absLots) * markUsd * 1e6) / 10 ** m.baseLotsDecimals;
  if (!Number.isFinite(v) || v < 0) throw new MarginInputError("notional out of range");
  // Float noise (e.g. 0.1 x 3) must not add a lot: an exact integer stays itself.
  const r = Math.round(v);
  return BigInt(Math.abs(v - r) < 1e-6 ? r : Math.ceil(v));
}

/** Initial margin of a position of `absLots` at `markUsd`: notional / tier leverage, rounded up. */
export function positionMarginLots(m: MarginMarket, absLots: bigint, markUsd: number): bigint {
  if (absLots === 0n) return 0n;
  return ceilDiv(notionalLots(m, absLots, markUsd), tierFor(m, absLots).leverage);
}

/** Initial margin of one market: position margin plus the worse side of its risk-increasing resting orders. */
export function marketInitialLots(leg: MarginLeg): bigint {
  const m = leg.market;
  const q = leg.positionLots;
  const base = positionMarginLots(m, abs(q), leg.markUsd);
  const side = (post: bigint): bigint => {
    const after = positionMarginLots(m, abs(post), leg.markUsd);
    if (after <= base) return 0n; // orders that only reduce or close add no margin
    return ceilDiv((after - base) * tierFor(m, abs(post)).limitFactorBps, BPS);
  };
  const bid = leg.restingBidLots > 0n ? side(q + leg.restingBidLots) : 0n;
  const ask = leg.restingAskLots > 0n ? side(q - leg.restingAskLots) : 0n;
  return base + (bid > ask ? bid : ask);
}

/** Signed uPnL of the leg in quote lots, rounded down (towards the loss). */
export function upnlLots(leg: MarginLeg): bigint {
  if (leg.positionLots === 0n) return 0n;
  if (leg.entryUsd === null || !Number.isFinite(leg.entryUsd) || leg.entryUsd <= 0) throw new MarginInputError("position without an entry price");
  const v = (Number(leg.positionLots) * (leg.markUsd - leg.entryUsd) * 1e6) / 10 ** leg.market.baseLotsDecimals;
  if (!Number.isFinite(v)) throw new MarginInputError("pnl out of range");
  const r = Math.round(v);
  return BigInt(Math.abs(v - r) < 1e-6 ? r : Math.floor(v));
}

const bpsOr = (v: number | undefined, fallback: bigint): bigint => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1_000_000 ? BigInt(v) : fallback);

export function estimateCrossMargin(collateralLots: bigint, legs: readonly MarginLeg[], opts: MarginOptions): MarginEstimate {
  let effective = collateralLots;
  let initial = 0n;
  let maintenance = 0n;
  let pnl = 0n;
  for (const leg of legs) {
    if (!(leg.markUsd > 0) || !Number.isFinite(leg.markUsd)) throw new MarginInputError("invalid mark price");
    if (leg.restingBidLots < 0n || leg.restingAskLots < 0n) throw new MarginInputError("negative resting size");
    const u = upnlLots(leg);
    pnl += u;
    if (u < 0n) effective += u;
    else if (u > 0n && opts.positiveUpnl !== "ignore") {
      const rf = leg.market.riskFactors ?? {};
      // An unknown discount credits nothing.
      const w = bpsOr(opts.positiveUpnl === "trading" ? rf.upnlBps : rf.upnlForWithdrawalsBps, 0n);
      effective += (u * (w > BPS ? BPS : w)) / BPS;
    }
    if (leg.unsettledFundingLots < 0n || opts.positiveFunding === "count") effective += leg.unsettledFundingLots;
    const mi = marketInitialLots(leg);
    initial += mi;
    // Unknown maintenance factor: maintenance = initial (the strictest reading).
    const fm = bpsOr(leg.market.riskFactors?.maintenanceBps, BPS);
    maintenance += (mi * (fm > BPS ? BPS : fm)) / BPS;
  }
  return { collateralLots, effectiveCollateralLots: effective, initialMarginLots: initial, maintenanceMarginLots: maintenance, freeCollateralLots: effective - initial, unrealizedPnlLots: pnl };
}
