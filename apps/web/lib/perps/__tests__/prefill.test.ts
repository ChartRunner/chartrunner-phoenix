import { afterEach, describe, expect, it } from "vitest";
import type { RealPerpTrade } from "@/lib/rooms/realTrades";
import { COPY_LEVERAGE_CAP, PREFILL_TTL_MS, copyLeverageNote, copyablePerp, perpsPrefillStore, prefillFrom, prefillLeverage, prefillSize } from "../prefill";

// "Copy" on a room member's real trade prefills the viewer's own REAL form (R2, 2026-11-05). These tests hold that it
// only ever prefills: no request leaves, nothing submits, and closes, cancels and reduce-only orders are not copyable.

const order: RealPerpTrade = { id: "00000000-0000-4000-8000-000000000001", u: "00000000-0000-4000-8000-000000000002", s: "SOLUSDT", v: "phoenix", k: "order", sd: "long", ty: "market", n: 500, lv: 3, sig: "5".repeat(88), t: 1 };

afterEach(() => perpsPrefillStore.reset());

describe("what can be copied", () => {
  it("opening market and limit orders with a side", () => {
    expect(copyablePerp(order)).toBe(true);
    expect(copyablePerp({ ...order, ty: "limit" })).toBe(true);
  });
  it("never a close, a cancel, a reduce-only order, or a row without a side", () => {
    expect(copyablePerp({ ...order, k: "close" })).toBe(false);
    expect(copyablePerp({ ...order, k: "cancel" })).toBe(false);
    expect(copyablePerp({ ...order, ro: 1 })).toBe(false);
    expect(copyablePerp({ ...order, sd: undefined })).toBe(false);
    expect(copyablePerp({ ...order, ty: undefined })).toBe(false);
  });
});

describe("prefill contents", () => {
  it("carries market, side, type, notional and leverage, and whose trade it was", () => {
    expect(prefillFrom(order, "Ana", 1, 1000)).toEqual({ n: 1, chartSymbol: "SOLUSDT", side: "long", type: "market", notionalUsd: 500, leverage: 3, from: "Ana", at: 1000 });
  });
  it("drops a missing or nonsense notional or leverage instead of guessing", () => {
    const p = prefillFrom({ ...order, n: undefined, lv: 0 }, "Ana", 1, 0)!;
    expect(p.notionalUsd).toBeNull();
    expect(p.leverage).toBeNull();
  });
  it("sizes by the same USD at the viewer's own mark, rounded DOWN to whole lots", () => {
    expect(prefillSize(500, 119.42, 2)).toBe(4.18);
    expect(prefillSize(500, null, 2)).toBeNull();
    expect(prefillSize(null, 120, 2)).toBeNull();
    // Under one lot: no size, the viewer sets their own.
    expect(prefillSize(0.5, 120, 2)).toBeNull();
  });
  it("starts at min(5, the member's, the viewer's market max): high leverage is never copied in by default", () => {
    expect(COPY_LEVERAGE_CAP).toBe(5);
    expect(prefillLeverage(3, [1, 2, 3, 5, 10, 20])).toBe(3);
    expect(prefillLeverage(20, [1, 2, 3, 5, 10, 20])).toBe(5);
    expect(prefillLeverage(10, [1, 2, 3])).toBe(3);
    expect(prefillLeverage(4, [1, 2, 3, 5])).toBe(3);
    expect(prefillLeverage(null, [1, 2])).toBeNull();
  });
  it("says when it lowered the leverage, and asks for a deliberate raise when only the copy cap did", () => {
    expect(copyLeverageNote(20, 5, 25)).toBe("Copied 20×, set to 5×. Raise it yourself if you mean to.");
    expect(copyLeverageNote(10, 3, 3)).toBe("Copied 10×, set to 3×, the most this market allows you.");
    expect(copyLeverageNote(3, 3, 25)).toBeNull();
    expect(copyLeverageNote(null, 1, 25)).toBeNull();
  });
});

describe("the store: used once, for its market, while fresh", () => {
  it("a copy is pending only on its own market", () => {
    expect(perpsPrefillStore.request(order, "Ana", 0)).toBe(true);
    expect(perpsPrefillStore.pending("SOLUSDT", 10)?.side).toBe("long");
    expect(perpsPrefillStore.pending("BTCUSDT", 10)).toBeNull();
  });
  it("refuses an uncopyable row and keeps nothing", () => {
    expect(perpsPrefillStore.request({ ...order, k: "close" }, "Ana", 0)).toBe(false);
    expect(perpsPrefillStore.pending("SOLUSDT", 0)).toBeNull();
  });
  it("goes stale after the TTL, so an old click never fills a form opened later", () => {
    perpsPrefillStore.request(order, "Ana", 0);
    expect(perpsPrefillStore.pending("SOLUSDT", PREFILL_TTL_MS)).not.toBeNull();
    expect(perpsPrefillStore.pending("SOLUSDT", PREFILL_TTL_MS + 1)).toBeNull();
  });
  it("once taken it never applies again (also after a remount); a new click applies again", () => {
    perpsPrefillStore.request(order, "Ana", 0);
    const n = perpsPrefillStore.pending("SOLUSDT", 0)!.n;
    perpsPrefillStore.take(n);
    expect(perpsPrefillStore.pending("SOLUSDT", 0)).toBeNull();
    perpsPrefillStore.request(order, "Ana", 0);
    expect(perpsPrefillStore.pending("SOLUSDT", 0)!.n).toBeGreaterThan(n);
  });
  it("tells subscribers about a request and a take", () => {
    let calls = 0;
    const off = perpsPrefillStore.subscribe(() => calls++);
    perpsPrefillStore.request(order, "Ana", 0);
    perpsPrefillStore.take(perpsPrefillStore.get()!.n);
    off();
    expect(calls).toBe(2);
  });
});
