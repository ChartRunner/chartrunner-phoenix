import { describe, expect, it } from "vitest";
import { decodeOrderPacket, inspectUnsigned, type OrderExpect } from "../inspect";
import { crossOrderIx, encodeOrderPacket, wrapFlight } from "../ix";
import type { PhoenixIx } from "../phoenix";
import { FLIGHT_PROGRAM, PHOENIX_IX, traderAccount } from "../pins";
import { ctx, fixture, flightWrapOrders, IX, indexOfIx, ixsOf, KEYS, MARKET_SOL, REAL_BUILDER, rejects, STRANGER, TAKER, txOf } from "./harness";

// fixtures/build_cross_*.json: the Rise SDK's own instructions (record-cross.mjs, offline, @ellipsis-labs/rise 0.7.9) for the test taker's
// cross account, wrapped in Flight with ChartRunner's real builder. Phoenix has no HTTP builder for cross orders; these are the reference.
const sdkIx = (name: string): PhoenixIx => (fixture(name) as { instructions: PhoenixIx[] }).instructions[0]!;
const OPEN: Parameters<typeof crossOrderIx>[3] = { type: "market", side: "long", priceTicks: 12_200n, baseLots: 10n, reduceOnly: false };
const LIMIT: Parameters<typeof crossOrderIx>[3] = { type: "limit", side: "long", priceTicks: 10_000n, baseLots: 10n, reduceOnly: false };
const CLOSE: Parameters<typeof crossOrderIx>[3] = { type: "market", side: "short", priceTicks: 11_800n, baseLots: 10n, reduceOnly: true };
const ours = async (p: Parameters<typeof crossOrderIx>[3], taker = TAKER) => wrapFlight(await crossOrderIx(taker, MARKET_SOL, KEYS, p), REAL_BUILDER, taker);

const CROSS_OPEN: OrderExpect = { kind: "order", market: MARKET_SOL, side: "long", orderType: "market", baseLots: 10n, reduceOnly: false, limitTicks: 12_200n, collateralRaw: null, marginMode: "cross" };
const CROSS_LIMIT: OrderExpect = { ...CROSS_OPEN, orderType: "limit", limitTicks: 10_000n };
const CROSS_CLOSE: OrderExpect = { kind: "close", market: MARKET_SOL, side: "short", orderType: "market", baseLots: 10n, reduceOnly: true, limitTicks: 11_800n, collateralRaw: null, marginMode: "cross" };
const inspect = (ixs: PhoenixIx[], e: OrderExpect) => inspectUnsigned(txOf(ixs), ctx(e, { builder: REAL_BUILDER }));

describe("order packet encoder", () => {
  it("round-trips through the inspector's decoder: both types, both sides, reduce-only", () => {
    for (const type of ["market", "limit"] as const)
      for (const side of ["long", "short"] as const)
        for (const reduceOnly of [false, true]) {
          const p = decodeOrderPacket(encodeOrderPacket({ type, side, priceTicks: 123_456n, baseLots: 789n, reduceOnly }), type);
          expect(p).toMatchObject({ variant: type === "market" ? 2 : 1, side: side === "long" ? 0 : 1, priceTicks: 123_456n, baseLots: 789n, flags: reduceOnly ? 128 : 0, cancelExisting: false, matchLimit: null, clientOrderId: 0n, selfTradeBehavior: type === "market" ? 0 : 1 });
          if (type === "market") expect(p).toMatchObject({ numQuoteLots: null, minBaseLotsToFill: 789n, minQuoteLotsToFill: 1n });
        }
  });

  it("writes the same packet Phoenix's own HTTP builder writes for an isolated order (build_flight_market_open, build_flight_limit)", () => {
    const inner = (name: string) => fixture(name).instructions.find((i: PhoenixIx) => i.programId === FLIGHT_PROGRAM).data.slice(8) as number[];
    const m = inner("build_flight_market_open");
    const mp = decodeOrderPacket(m, "market");
    expect(encodeOrderPacket({ type: "market", side: "long", priceTicks: mp.priceTicks!, baseLots: mp.baseLots, reduceOnly: false })).toEqual(m);
    const l = inner("build_flight_limit");
    const lp = decodeOrderPacket(l, "limit");
    expect(encodeOrderPacket({ type: "limit", side: "long", priceTicks: lp.priceTicks!, baseLots: lp.baseLots, reduceOnly: false })).toEqual(l);
    const c = inner("build_flight_close");
    const cp = decodeOrderPacket(c, "market");
    expect(encodeOrderPacket({ type: "market", side: cp.side === 0 ? "long" : "short", priceTicks: cp.priceTicks!, baseLots: cp.baseLots, reduceOnly: true })).toEqual(c);
  });

  it("refuses a zero or out-of-range price or size", () => {
    expect(() => encodeOrderPacket({ ...OPEN, baseLots: 0n })).toThrow();
    expect(() => encodeOrderPacket({ ...OPEN, priceTicks: 0n })).toThrow();
    expect(() => encodeOrderPacket({ ...OPEN, baseLots: 1n << 64n })).toThrow();
  });
});

describe("cross order instructions equal the Rise SDK's, byte for byte (record-cross.mjs)", () => {
  it("market open, limit open, reduce-only close", async () => {
    expect(await ours(OPEN)).toEqual(sdkIx("build_cross_market_open"));
    expect(await ours(LIMIT)).toEqual(sdkIx("build_cross_limit"));
    expect(await ours(CLOSE)).toEqual(sdkIx("build_cross_close"));
  });

  it("the trader account is the taker's subaccount 0; the wrapper matches the harness stand-in proven against Phoenix's API", async () => {
    const ix = await crossOrderIx(TAKER, MARKET_SOL, KEYS, OPEN);
    expect(ix.keys[4]!.pubkey).toBe(await traderAccount(TAKER, 0, 0));
    expect(await wrapFlight(ix, REAL_BUILDER, TAKER)).toEqual(flightWrapOrders([ix], { authority: REAL_BUILDER.authority, collector: REAL_BUILDER.feeCollector, builderState: (await wrapFlight(ix, REAL_BUILDER, TAKER)).keys[4]!.pubkey })[0]);
  });
});

describe("inspectUnsigned: cross-margin orders", () => {
  it("accepts the SDK's cross market open, limit open and reduce-only close; reports subaccount 0", async () => {
    const r = await inspect([sdkIx("build_cross_market_open")], CROSS_OPEN);
    expect(r.subaccount).toBe(0);
    expect(r.rentCeilingLamports).toBe(0);
    expect(r.decoded).toEqual({ baseLots: 10n, limitTicks: 12_200n });
    expect((await inspect([sdkIx("build_cross_limit")], CROSS_LIMIT)).subaccount).toBe(0);
    expect((await inspect([sdkIx("build_cross_close")], CROSS_CLOSE)).subaccount).toBe(0);
  });

  it("refuses a cross-labelled transaction that carries a collateral transfer, realloc, sync or sweep (the isolated shape)", async () => {
    // Phoenix's isolated open (realloc > sync > transfer > order), Flight-wrapped: every non-order instruction is foreign to a cross order.
    await rejects(inspect(flightWrapOrders(ixsOf("build_market_open"), { authority: REAL_BUILDER.authority, collector: REAL_BUILDER.feeCollector, builderState: (await ours(OPEN)).keys[4]!.pubkey }), CROSS_OPEN), /must not touch an isolated subaccount/);
    // Only the transfer, in front of a genuine cross order.
    const transfer = ixsOf("build_market_open")[indexOfIx(ixsOf("build_market_open"), IX.transferCollateral)]!;
    await rejects(inspect([transfer, await ours(OPEN)], CROSS_OPEN), /isolated subaccount|unexpected/);
    // A sweep after a cross close.
    const close = ixsOf("build_close");
    const sweep = close[indexOfIx(close, IX.transferCollateralChildToParent)]!;
    await rejects(inspect([await ours(CLOSE), sweep], CROSS_CLOSE), /isolated subaccount|unexpected/);
  });

  it("refuses a cross-labelled order that trades an isolated subaccount or a foreign account", async () => {
    const toChild = await crossOrderIx(TAKER, MARKET_SOL, KEYS, OPEN);
    toChild.keys[4] = { ...toChild.keys[4]!, pubkey: await traderAccount(TAKER, 0, 3) };
    await rejects(inspect([await wrapFlight(toChild, REAL_BUILDER, TAKER)], CROSS_OPEN), /different account than the taker's cross account/);
    const foreign = await crossOrderIx(TAKER, MARKET_SOL, KEYS, OPEN);
    foreign.keys[4] = { ...foreign.keys[4]!, pubkey: await traderAccount(STRANGER, 0, 0) };
    await rejects(inspect([await wrapFlight(foreign, REAL_BUILDER, TAKER)], CROSS_OPEN), /not recognised|different account/);
  });

  it("refuses an isolated-labelled transaction that targets the cross account", async () => {
    await rejects(inspect([sdkIx("build_cross_market_open")], { ...CROSS_OPEN, marginMode: "isolated" }), /isolated account expected/);
    await rejects(inspect([sdkIx("build_cross_market_open")], { ...CROSS_OPEN, marginMode: undefined }), /isolated account expected/);
  });

  it("refuses a cross expectation that moves collateral, an unwrapped cross order, and a second order", async () => {
    await rejects(inspect([sdkIx("build_cross_market_open")], { ...CROSS_OPEN, collateralRaw: 1n }), /moves no collateral/);
    await rejects(inspect([await crossOrderIx(TAKER, MARKET_SOL, KEYS, OPEN)], CROSS_OPEN), /without ChartRunner's builder fee/);
    await rejects(inspect([sdkIx("build_cross_market_open"), sdkIx("build_cross_market_open")], CROSS_OPEN), /exactly one order/);
  });

  it("still checks the packet: side, size, price, reduce-only flag, cancel-existing", async () => {
    await rejects(inspect([sdkIx("build_cross_market_open")], { ...CROSS_OPEN, side: "short" }), /other side/);
    await rejects(inspect([sdkIx("build_cross_market_open")], { ...CROSS_OPEN, baseLots: 11n }), /size differs/);
    await rejects(inspect([sdkIx("build_cross_market_open")], { ...CROSS_OPEN, limitTicks: 12_201n }), /price limit differs/);
    await rejects(inspect([sdkIx("build_cross_close")], { ...CROSS_CLOSE, reduceOnly: false, kind: "order" }), /reduce-only flag differs/);
    const cancelling = structuredClone(sdkIx("build_cross_market_open"));
    cancelling.data[cancelling.data.length - 1] = 1;
    await rejects(inspect([cancelling], CROSS_OPEN), /cancels existing orders/);
    expect(PHOENIX_IX.placeMarketOrder.every((b, n) => sdkIx("build_cross_market_open").data[8 + n] === b)).toBe(true);
  });
});

describe("inspectUnsigned: exact packet values for cross orders, arena slots for both modes", () => {
  // Offsets in the Flight-wrapped data: 8 (proxy discriminator) + the inner layout (inspect.ts decodeOrderPacket).
  const F = 8;
  const MARKET = { minBase: F + 28, minQuote: F + 36, selfTrade: F + 44, numQuoteTag: F + 27, matchTag: F + 45, clientOrderId: F + 46 };
  const LIMIT = { selfTrade: F + 26, matchTag: F + 27, clientOrderId: F + 28 };
  const edit = (name: string, fn: (d: number[]) => void): PhoenixIx => {
    const ix = structuredClone(sdkIx(name));
    fn(ix.data);
    return ix;
  };
  const some = (at: number, v = 5) => (d: number[]) => d.splice(at, 1, 1, v, 0, 0, 0, 0, 0, 0, 0); // Option None -> Some(v)

  it("market: numQuoteLots Some, minBase != size, minQuote != 1, self-trade != Abort are refused", async () => {
    for (const bad of [
      edit("build_cross_market_open", some(MARKET.numQuoteTag)),
      edit("build_cross_market_open", (d) => (d[MARKET.minBase] = 9)),
      edit("build_cross_market_open", (d) => (d[MARKET.minQuote] = 0)),
      edit("build_cross_market_open", (d) => (d[MARKET.selfTrade] = 1)),
    ])
      await rejects(inspect([bad], CROSS_OPEN), /unexpected order fields/);
  });

  it("limit: self-trade != CancelProvide is refused", async () => {
    await rejects(inspect([edit("build_cross_limit", (d) => (d[LIMIT.selfTrade] = 0))], CROSS_LIMIT), /unexpected order fields/);
  });

  it("both types: a match limit or a client order id is refused", async () => {
    await rejects(inspect([edit("build_cross_market_open", some(MARKET.matchTag))], CROSS_OPEN), /unexpected order fields/);
    await rejects(inspect([edit("build_cross_market_open", (d) => (d[MARKET.clientOrderId] = 1))], CROSS_OPEN), /unexpected order fields/);
    await rejects(inspect([edit("build_cross_limit", some(LIMIT.matchTag))], CROSS_LIMIT), /unexpected order fields/);
    await rejects(inspect([edit("build_cross_limit", (d) => (d[LIMIT.clientOrderId + 15] = 1))], CROSS_LIMIT), /unexpected order fields/);
  });

  it("the order's arena slots must be the exchange's GTI then ATB (cross and isolated)", async () => {
    const swap = (ix: PhoenixIx): PhoenixIx => {
      const out = structuredClone(ix);
      const at = out.programId === FLIGHT_PROGRAM ? 6 : 0;
      [out.keys[at + 6], out.keys[at + 7]] = [out.keys[at + 7]!, out.keys[at + 6]!];
      return out;
    };
    await rejects(inspect([swap(sdkIx("build_cross_market_open"))], CROSS_OPEN), /arena accounts/);
    const iso = flightWrapOrders(ixsOf("build_close"), { authority: REAL_BUILDER.authority, collector: REAL_BUILDER.feeCollector, builderState: (await ours(OPEN)).keys[4]!.pubkey });
    const isoExpect: OrderExpect = { kind: "close", market: { marketPubkey: fixture("markets").find((m: { symbol: string }) => m.symbol === fixture("position").symbol).marketPubkey, splinePubkey: fixture("markets").find((m: { symbol: string }) => m.symbol === fixture("position").symbol).splinePubkey }, side: BigInt(fixture("position").lots) > 0n ? "short" : "long", orderType: "market", baseLots: BigInt(fixture("position").lots) < 0n ? -BigInt(fixture("position").lots) : BigInt(fixture("position").lots), reduceOnly: true, limitTicks: 0n, collateralRaw: null };
    // The recorded isolated close passes the slot rule (it fails later only on the price we did not match here) ...
    await rejects(inspect(iso, isoExpect), /price limit differs/);
    // ... and with GTI and ATB swapped it is refused for the slots.
    await rejects(inspect(iso.map((i) => (i.programId === FLIGHT_PROGRAM ? swap(i) : i)), isoExpect), /arena accounts/);
  });

  it("isolated orders keep Phoenix's own packet values (no exact-value rule beyond the existing ones)", async () => {
    // Every recorded isolated build_flight_* order already passes the Flight tests; the exact-value rule is for locally built cross orders only.
    expect(decodeOrderPacket(fixture("build_flight_market_open").instructions.find((i: PhoenixIx) => i.programId === FLIGHT_PROGRAM).data.slice(8), "market")).toMatchObject({ numQuoteLots: null, minQuoteLotsToFill: 1n, selfTradeBehavior: 0, matchLimit: null, clientOrderId: 0n });
  });
});
