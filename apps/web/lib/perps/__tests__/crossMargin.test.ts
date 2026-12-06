import { describe, expect, it } from "vitest";
import { CONSERVATIVE, estimateCrossMargin, MarginInputError, marketInitialLots, positionMarginLots, tierFor, type MarginLeg, type MarginMarket } from "../crossMargin";

const usd = (n: number) => BigInt(Math.round(n * 1e6));

// Phoenix docs, margin-math.md "Example portfolio": fallback parameters, first tier only. BTC 20x (4 lot decimals), SOL 15x (2), ETH 20x (3),
// limit-order risk factor 100%, positive uPnL credited 100% for trading, maintenance 50%.
const tierOnly = (lev: number): MarginMarket["leverageTiers"] => [{ maxLeverage: lev, maxSizeBaseLots: 1e12, limitOrderRiskFactorBps: 10_000 }];
const rf = { maintenanceBps: 5_000, upnlBps: 10_000, upnlForWithdrawalsBps: 7_000 };
const BTC: MarginMarket = { baseLotsDecimals: 4, leverageTiers: tierOnly(20), riskFactors: rf };
const SOL: MarginMarket = { baseLotsDecimals: 2, leverageTiers: tierOnly(15), riskFactors: rf };
const ETH: MarginMarket = { baseLotsDecimals: 3, leverageTiers: tierOnly(20), riskFactors: rf };
const leg = (o: Partial<MarginLeg> & Pick<MarginLeg, "symbol" | "market" | "markUsd">): MarginLeg => ({ positionLots: 0n, entryUsd: null, unsettledFundingLots: 0n, restingBidLots: 0n, restingAskLots: 0n, ...o });

const EXAMPLE: MarginLeg[] = [
  leg({ symbol: "BTC", market: BTC, markUsd: 62_000, positionLots: 1_000n, entryUsd: 60_000 }), // long 0.10 BTC
  leg({ symbol: "SOL", market: SOL, markUsd: 140, positionLots: -10_000n, entryUsd: 150, unsettledFundingLots: usd(-50), restingBidLots: 5_000n, restingAskLots: 2_500n }), // short 100 SOL, bid 50, ask 25
  leg({ symbol: "ETH", market: ETH, markUsd: 3_000, restingBidLots: 2_000n, restingAskLots: 1_000n }), // no position, bid 2, ask 1
];

describe("cross margin estimate: the worked example of Phoenix's margin-math.md", () => {
  it("position margins round up to a quote lot like the Rise calculator (BTC 310.000000, SOL 933.333334)", () => {
    expect(positionMarginLots(BTC, 1_000n, 62_000)).toBe(usd(310));
    expect(positionMarginLots(SOL, 10_000n, 140)).toBe(933_333_334n);
  });

  it("market initial margin takes the worse side of the resting orders (ETH 300, SOL 1,166.666667)", () => {
    expect(marketInitialLots(EXAMPLE[2]!)).toBe(usd(300));
    expect(marketInitialLots(EXAMPLE[1]!)).toBe(1_166_666_667n);
  });

  it("effective collateral 13,150, total initial margin 1,776.666667, maintenance 888.333333", () => {
    const e = estimateCrossMargin(usd(12_000), EXAMPLE, { positiveUpnl: "trading", positiveFunding: "count" });
    expect(e.effectiveCollateralLots).toBe(usd(13_150));
    expect(e.initialMarginLots).toBe(1_776_666_667n);
    expect(e.maintenanceMarginLots).toBe(888_333_333n);
    expect(e.freeCollateralLots).toBe(usd(13_150) - 1_776_666_667n);
    expect(e.unrealizedPnlLots).toBe(usd(1_200));
  });

  it("the conservative reading credits no positive uPnL and no positive funding, but every loss", () => {
    const e = estimateCrossMargin(usd(12_000), EXAMPLE, CONSERVATIVE);
    expect(e.effectiveCollateralLots).toBe(usd(12_000 - 50));
    expect(e.initialMarginLots).toBe(1_776_666_667n);
    const losing = estimateCrossMargin(usd(1_000), [leg({ symbol: "SOL", market: SOL, markUsd: 140, positionLots: 1_000n, entryUsd: 150, unsettledFundingLots: usd(3) })], CONSERVATIVE);
    expect(losing.effectiveCollateralLots).toBe(usd(1_000 - 100)); // long 10 SOL from 150 to 140; +3 funding not credited
    const withdrawals = estimateCrossMargin(usd(12_000), EXAMPLE, { positiveUpnl: "withdrawals", positiveFunding: "count" });
    expect(withdrawals.effectiveCollateralLots).toBe(usd(12_000 + 1_200 * 0.7 - 50));
  });
});

describe("cross margin estimate: fail closed and strict defaults", () => {
  it("a position without an entry price, or a bad mark, cannot be estimated", () => {
    expect(() => estimateCrossMargin(usd(10), [leg({ symbol: "SOL", market: SOL, markUsd: 140, positionLots: 10n })], CONSERVATIVE)).toThrow(MarginInputError);
    expect(() => estimateCrossMargin(usd(10), [leg({ symbol: "SOL", market: SOL, markUsd: 0, positionLots: 10n, entryUsd: 1 })], CONSERVATIVE)).toThrow(MarginInputError);
    expect(() => estimateCrossMargin(usd(10), [leg({ symbol: "SOL", market: SOL, markUsd: Number.NaN })], CONSERVATIVE)).toThrow(MarginInputError);
  });

  it("missing risk factors: limit orders margined at 100%, maintenance = initial, positive uPnL credited nothing", () => {
    const bare: MarginMarket = { baseLotsDecimals: 2, leverageTiers: [{ maxLeverage: 10, maxSizeBaseLots: 1e12 }] };
    const e = estimateCrossMargin(usd(1_000), [leg({ symbol: "SOL", market: bare, markUsd: 100, positionLots: 100n, entryUsd: 50, restingAskLots: 300n })], { positiveUpnl: "trading", positiveFunding: "count" });
    // long 1 SOL (margin 10); ask 3 flips to short 2 (margin 20): +10 at 100%.
    expect(e.initialMarginLots).toBe(usd(20));
    expect(e.maintenanceMarginLots).toBe(usd(20));
    expect(e.effectiveCollateralLots).toBe(usd(1_000));
  });

  it("uses the tier of the resulting size, truncated, and 1x beyond the last tier", () => {
    const tiered: MarginMarket = { baseLotsDecimals: 0, leverageTiers: [{ maxLeverage: 20, maxSizeBaseLots: 100 }, { maxLeverage: 10, maxSizeBaseLots: 200 }] };
    expect(tierFor(tiered, 100n).leverage).toBe(20n);
    expect(tierFor(tiered, 150n).leverage).toBe(15n);
    expect(tierFor(tiered, 151n).leverage).toBe(14n); // 14.9 truncated
    expect(tierFor(tiered, 201n).leverage).toBe(1n);
    expect(positionMarginLots(tiered, 201n, 1)).toBe(usd(201));
  });
});
