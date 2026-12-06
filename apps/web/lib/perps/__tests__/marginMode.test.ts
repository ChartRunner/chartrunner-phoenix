import { beforeEach, describe, expect, it, vi } from "vitest";
import { carriedMarginMode, crossFreeUsd, crossInUse, effectiveMarginMode, spendableUsd, withdrawableUsd, heldMarginMode, marginModeOffered, readCrossConfirmed, readMarginMode, subscribeMarginMode, writeCrossConfirmed, writeMarginMode } from "../marginMode";
import type { CrossMarginView, OrderView } from "../types";

const pos = (symbol: string, subaccountIndex: number, size = 1) => ({ symbol, subaccountIndex, size, entryPrice: 100, collateralUsd: 10 });
const ord = (symbol: string, subaccountIndex: number): OrderView => ({ symbol, subaccountIndex, side: "long", price: 90, remaining: 1, sequence: "1", priceTicks: 9000 });
const margin = (o: Partial<CrossMarginView> = {}): CrossMarginView => ({ source: "hawkeye", effectiveCollateralUsd: 100, initialMarginUsd: 30, maintenanceMarginUsd: 15, freeCollateralUsd: 70, withdrawableCollateralUsd: 60, riskTier: "safe", ...o });

describe("marginModeOffered", () => {
  it("only with the server flag on and a market that is not isolated-only", () => {
    expect(marginModeOffered({ crossEnabled: true, isolatedOnly: false })).toBe(true);
    expect(marginModeOffered({ crossEnabled: true, isolatedOnly: true })).toBe(false);
    expect(marginModeOffered({ crossEnabled: false, isolatedOnly: false })).toBe(false);
    expect(marginModeOffered({ crossEnabled: undefined, isolatedOnly: false })).toBe(false);
  });
});

describe("heldMarginMode", () => {
  it("nothing held in the market -> null (other markets do not count)", () => {
    expect(heldMarginMode({ positions: [pos("BTC", 0)], orders: [] }, "SOL")).toBeNull();
    expect(heldMarginMode(null, "SOL")).toBeNull();
  });
  it("subaccount 0 is cross, any other isolated; resting orders count", () => {
    expect(heldMarginMode({ positions: [pos("SOL", 0)], orders: [] }, "SOL")).toBe("cross");
    expect(heldMarginMode({ positions: [pos("SOL", 3)], orders: [] }, "SOL")).toBe("isolated");
    expect(heldMarginMode({ positions: [], orders: [ord("SOL", 0)] }, "SOL")).toBe("cross");
    expect(heldMarginMode({ positions: [], orders: [ord("SOL", 2)] }, "SOL")).toBe("isolated");
  });
  it("a flat position (size 0) holds nothing", () => {
    expect(heldMarginMode({ positions: [pos("SOL", 0, 0)], orders: [] }, "SOL")).toBeNull();
  });
});

describe("effectiveMarginMode", () => {
  const base = { offered: true, held: null, stored: null, confirmed: false };
  it("not offered: always isolated, never locked, whatever is stored or held", () => {
    expect(effectiveMarginMode({ ...base, offered: false, stored: "cross", confirmed: true, held: "cross" })).toEqual({ mode: "isolated", locked: false, needsConfirm: false });
  });
  it("default is isolated", () => {
    expect(effectiveMarginMode(base)).toEqual({ mode: "isolated", locked: false, needsConfirm: false });
  });
  it("cross counts only after its warning was confirmed in this browser", () => {
    expect(effectiveMarginMode({ ...base, stored: "cross" })).toEqual({ mode: "isolated", locked: false, needsConfirm: false });
    expect(effectiveMarginMode({ ...base, stored: "cross", confirmed: true })).toEqual({ mode: "cross", locked: false, needsConfirm: false });
  });
  it("locked to the held mode, over the stored choice", () => {
    expect(effectiveMarginMode({ ...base, held: "isolated", stored: "cross", confirmed: true })).toEqual({ mode: "isolated", locked: true, needsConfirm: false });
    expect(effectiveMarginMode({ ...base, held: "cross", confirmed: true })).toEqual({ mode: "cross", locked: true, needsConfirm: false });
  });
});

describe("the cross warning is shown once to everyone", () => {
  it("a held cross position still needs the confirmation before the ticket can submit", () => {
    expect(effectiveMarginMode({ offered: true, held: "cross", stored: null, confirmed: false })).toEqual({ mode: "cross", locked: true, needsConfirm: true });
  });
  it("a held isolated position never needs it", () => {
    expect(effectiveMarginMode({ offered: true, held: "isolated", stored: null, confirmed: false }).needsConfirm).toBe(false);
  });
});

describe("carriedMarginMode (a draft typed before connecting)", () => {
  const base = { mode: "isolated" as const, offered: true, locked: false, stored: null, draft: "cross" as const, confirmed: true };
  it("carries cross where nothing is remembered and the warning was confirmed", () => {
    expect(carriedMarginMode(base)).toBe("cross");
  });
  it("never over a remembered choice, a lock, an unconfirmed warning or a market without the picker", () => {
    expect(carriedMarginMode({ ...base, stored: "isolated" })).toBe("isolated");
    expect(carriedMarginMode({ ...base, locked: true })).toBe("isolated");
    expect(carriedMarginMode({ ...base, confirmed: false })).toBe("isolated");
    expect(carriedMarginMode({ ...base, offered: false })).toBe("isolated");
    expect(carriedMarginMode({ ...base, draft: undefined })).toBe("isolated");
    expect(carriedMarginMode({ ...base, mode: "cross", stored: "cross" })).toBe("cross");
  });
});

describe("spendableUsd / withdrawableUsd (the provider's caps)", () => {
  const t = { registered: true, collateralRaw: "100000000", positions: [] as ReturnType<typeof pos>[], orders: [] as OrderView[], margin: undefined as CrossMarginView | null | undefined };
  it("flag off: spendable is the collateral, whatever the account holds", () => {
    expect(spendableUsd({ ...t, positions: [pos("SOL", 0)] }, false)).toBe(100);
  });
  it("flag off: withdrawable is the collateral only while the cross account holds nothing; in use it is unknown (the guard holds margin back)", () => {
    expect(withdrawableUsd(t, false)).toBe(100);
    expect(withdrawableUsd({ ...t, positions: [pos("SOL", 3)] }, false)).toBe(100);
    expect(withdrawableUsd({ ...t, positions: [pos("SOL", 0)] }, false)).toBeNull();
    expect(withdrawableUsd({ ...t, orders: [ord("SOL", 0)] }, false)).toBeNull();
    expect(withdrawableUsd({ ...t, orders: [{ ...ord("SOL", 0), reduceOnly: true }] }, false)).toBe(100);
  });
  it("crossInUse ignores reduce-only orders, like the server", () => {
    expect(crossInUse({ positions: [], orders: [{ ...ord("SOL", 0), reduceOnly: true }] })).toBe(false);
    expect(crossInUse({ positions: [], orders: [{ ...ord("SOL", 0), reduceOnly: false }] })).toBe(true);
    expect(crossInUse({ positions: [], orders: [ord("SOL", 3)] })).toBe(false);
  });
  it("flag on, margin known: capped by free (isolated draw) and by the server's withdrawable (withdrawal)", () => {
    const u = { ...t, positions: [pos("SOL", 0)], margin: margin({ freeCollateralUsd: 70, withdrawableCollateralUsd: 60 }) };
    expect(spendableUsd(u, true)).toBe(70);
    expect(withdrawableUsd(u, true)).toBe(60);
  });
  it("a margin block without a withdrawable figure (the server could not cap it): unknown, so the button falls back and the server decides", () => {
    const u = { ...t, positions: [pos("SOL", 0)], margin: margin({ freeCollateralUsd: 70, withdrawableCollateralUsd: null }) };
    expect(withdrawableUsd(u, true)).toBeNull();
    expect(spendableUsd(u, true)).toBe(70);
  });
  it("a fully used cross account is 0, not negative and not the collateral", () => {
    const u = { ...t, positions: [pos("SOL", 0)], margin: margin({ freeCollateralUsd: -3, withdrawableCollateralUsd: 0 }) };
    expect(spendableUsd(u, true)).toBe(0);
    expect(withdrawableUsd(u, true)).toBe(0);
  });
  it("never above the collateral", () => {
    const u = { ...t, positions: [pos("SOL", 0)], margin: margin({ freeCollateralUsd: 500, withdrawableCollateralUsd: 500 }) };
    expect(spendableUsd(u, true)).toBe(100);
    expect(withdrawableUsd(u, true)).toBe(100);
  });
  it("flag on, cross in use, no margin block: unknown (fails closed), not the collateral", () => {
    const u = { ...t, positions: [pos("SOL", 0)], margin: null };
    expect(spendableUsd(u, true)).toBeNull();
    expect(withdrawableUsd(u, true)).toBeNull();
    expect(spendableUsd({ ...t, orders: [ord("SOL", 0)] }, true)).toBeNull();
  });
  it("flag on, cross account empty (isolated positions only): the collateral", () => {
    expect(spendableUsd({ ...t, positions: [pos("SOL", 3)] }, true)).toBe(100);
  });
  it("no account: unknown", () => {
    expect(spendableUsd({ ...t, registered: false }, true)).toBeNull();
    expect(withdrawableUsd(null, true)).toBeNull();
  });
});

describe("crossFreeUsd / crossInUse", () => {
  const t = { registered: true, collateralUsd: 100, positions: [], orders: [], margin: undefined as CrossMarginView | null | undefined };
  it("Phoenix's figure wins and never goes below 0", () => {
    expect(crossFreeUsd({ ...t, positions: [pos("SOL", 0)], margin: margin() })).toBe(70);
    expect(crossFreeUsd({ ...t, margin: margin({ freeCollateralUsd: -5 }) })).toBe(0);
  });
  it("an empty cross account: the whole collateral is free", () => {
    expect(crossFreeUsd(t)).toBe(100);
    expect(crossFreeUsd({ ...t, positions: [pos("SOL", 2)] })).toBe(100);
  });
  it("in use and no estimate: unknown (fails closed), not the collateral", () => {
    expect(crossFreeUsd({ ...t, positions: [pos("SOL", 0)] })).toBeNull();
    expect(crossFreeUsd({ ...t, orders: [ord("SOL", 0)], margin: null })).toBeNull();
    expect(crossInUse({ positions: [pos("SOL", 0)], orders: [] })).toBe(true);
  });
  it("no account yet: unknown", () => {
    expect(crossFreeUsd({ ...t, registered: false })).toBeNull();
  });
});

describe("the remembered mode (per browser, per market)", () => {
  const data = new Map<string, string>();
  beforeEach(() => {
    data.clear();
    vi.stubGlobal("window", { localStorage: { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) } });
  });

  it("is stored under cr2.ticket.marginMode.<marketId> and read back; unknown values read as none", () => {
    expect(readMarginMode("SOL-PERP")).toBeNull();
    writeMarginMode("SOL-PERP", "cross");
    expect(data.get("cr2.ticket.marginMode.SOL-PERP")).toBe("cross");
    expect(readMarginMode("SOL-PERP")).toBe("cross");
    expect(readMarginMode("BTC-PERP")).toBeNull();
    data.set("cr2.ticket.marginMode.ETH-PERP", "nonsense");
    expect(readMarginMode("ETH-PERP")).toBeNull();
  });

  it("the cross confirmation is one per browser, and writes notify subscribers", () => {
    const seen = vi.fn();
    const off = subscribeMarginMode(seen);
    expect(readCrossConfirmed()).toBe(false);
    writeCrossConfirmed();
    expect(readCrossConfirmed()).toBe(true);
    expect(seen).toHaveBeenCalledTimes(1);
    off();
    writeMarginMode("SOL-PERP", "isolated");
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("blocked storage: the page keeps its own copy", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: () => {
          throw new Error("blocked");
        },
        setItem: () => {
          throw new Error("blocked");
        },
      },
    });
    writeMarginMode("SOL-PERP", "cross");
    expect(readMarginMode("SOL-PERP")).toBe("cross");
  });
});
