import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectUnsigned, type Expect, type OrderExpect } from "../inspect";
import { BUILDER_STATE_DISCRIMINATOR, builderStateOf, disc, flightGlobalState, FLIGHT_PROGRAM, FLIGHT_PROXY_DISCRIMINATOR, PHOENIX_IX, PHOENIX_PROGRAM, sameBytes } from "../pins";
import { checkBuilderState } from "../builder";
import { builderConfig, MAX_BUILDER_FEE_BPS } from "../server";
import { CU_ORDER, stripSweeps } from "../tx";
import type { PhoenixIx } from "../phoenix";
import { BUILDER, fixture, isOrderIx, MARKET_SOL, mutateTx, REAL_BUILDER, REAL_BUILDER_AUTHORITY, REAL_BUILDER_COLLECTOR, BUILDER_AUTHORITY, builderStateData, BUILDER_COLLECTOR, BUILDER_STATE_OF_TEST_BUILDER, CLOSE_EXPECT_FOR, ctx, edited, flightWrap, flightWrapOrders, indexOfIx, ixsOf, OPEN_EXPECT, rejects, STRANGER, TAKER, txOf } from "./harness";

// Flight (issue #198): every order is wrapped in the proxy with ChartRunner's builder code; the inner Phoenix instruction is inspected as before.
const wrapped = (name: string) => flightWrapOrders(ixsOf(name));
const inspectWrapped = (ixs: Parameters<typeof txOf>[0], e: Expect, c: Parameters<typeof ctx>[1] = {}) => inspectUnsigned(txOf(ixs), ctx(e, c));
const orderAt = (ixs: ReturnType<typeof wrapped>) => ixs.findIndex((i) => i.programId === FLIGHT_PROGRAM);

afterEach(() => vi.unstubAllEnvs());

describe("Flight pins", () => {
  it("proxy_instruction's discriminator is sha256('global:proxy_instruction')[0..8], as documented in the issue", () => {
    expect(Buffer.from(FLIGHT_PROXY_DISCRIMINATOR).toString("hex")).toBe("189a38686a082307");
    expect(sameBytes(FLIGHT_PROXY_DISCRIMINATOR, disc("proxy_instruction"))).toBe(true);
  });

  it("global_state derives to the address measured on mainnet 2026-11-02", async () => {
    expect(await flightGlobalState()).toBe("8nccjm9jfLCCLvwEsuWy9N6Afanv32FkCBSvryuZeQc5");
  });

  it("builder_state's account discriminator is sha256('account:builder_state')[0..8]", () => {
    expect(Buffer.from(BUILDER_STATE_DISCRIMINATOR).toString("hex")).toBe("217fcc71f942377f");
  });

  it("builder_state is a PDA of the Flight program that depends on the authority", async () => {
    const a = await builderStateOf(BUILDER_AUTHORITY);
    expect(a).toBe(BUILDER_STATE_OF_TEST_BUILDER);
    expect(a).not.toBe(await builderStateOf(STRANGER));
    expect(a).not.toBe(BUILDER_AUTHORITY);
  });
});

describe("inspectUnsigned with the builder fee", () => {
  it("accepts wrapped orders with the configured authority, collector and derived builder_state", async () => {
    const r = await inspectWrapped(wrapped("build_market_open"), OPEN_EXPECT);
    expect(r.decoded).toMatchObject({ baseLots: 10n, limitTicks: 12_200n, collateralRaw: 3_000_000n });
    await inspectWrapped(wrapped("build_market_short"), { ...OPEN_EXPECT, side: "short", limitTicks: 11_800n });
    await inspectWrapped(wrapped("build_limit"), { ...OPEN_EXPECT, orderType: "limit", limitTicks: 10_000n });
    await inspectWrapped(flightWrapOrders(ixsOf("build_close")), CLOSE_EXPECT_FOR());
  });

  it("refuses an order that is not wrapped: there is no fee-free order (open, limit, close)", async () => {
    await rejects(inspectWrapped(ixsOf("build_market_open"), OPEN_EXPECT), /without ChartRunner's builder fee/);
    await rejects(inspectWrapped(ixsOf("build_limit"), { ...OPEN_EXPECT, orderType: "limit", limitTicks: 10_000n }), /without ChartRunner's builder fee/);
    await rejects(inspectWrapped(ixsOf("build_close"), CLOSE_EXPECT_FOR()), /without ChartRunner's builder fee/);
  });

  it("refuses a different builder authority, even with its own consistent builder_state", async () => {
    const foreign = flightWrapOrders(ixsOf("build_market_open"), { authority: STRANGER, builderState: await builderStateOf(STRANGER) });
    await rejects(inspectWrapped(foreign, OPEN_EXPECT), /different builder/);
  });

  it("refuses a different fee collector", async () => {
    await rejects(inspectWrapped(flightWrapOrders(ixsOf("build_market_open"), { collector: STRANGER }), OPEN_EXPECT), /routed to a different account/);
  });

  it("refuses a builder_state that is not the configured builder's PDA", async () => {
    await rejects(inspectWrapped(flightWrapOrders(ixsOf("build_market_open"), { builderState: await builderStateOf(STRANGER) }), OPEN_EXPECT), /builder state/);
    await rejects(inspectWrapped(flightWrapOrders(ixsOf("build_market_open"), { builderState: STRANGER }), OPEN_EXPECT), /builder state/);
  });

  it("refuses a proxy for another trader wallet, and any Flight global_state but the derived one", async () => {
    await rejects(inspectWrapped(flightWrapOrders(ixsOf("build_market_open"), { trader: STRANGER }), OPEN_EXPECT), /different trader/);
    await rejects(inspectWrapped(flightWrapOrders(ixsOf("build_market_open"), { globalState: TAKER }), OPEN_EXPECT), /global state/);
    await rejects(inspectWrapped(flightWrapOrders(ixsOf("build_market_open"), { globalState: STRANGER }), OPEN_EXPECT), /global state/);
  });

  it("refuses a Flight instruction that is not proxy_instruction, or that points at another program", async () => {
    const ixs = wrapped("build_market_open");
    const at = orderAt(ixs);
    const other = structuredClone(ixs);
    other[at]!.data[0] = (other[at]!.data[0]! + 1) & 0xff;
    await rejects(inspectWrapped(other, OPEN_EXPECT), /unrecognised Flight/);
    const target = structuredClone(ixs);
    target[at]!.keys[1]!.pubkey = STRANGER;
    await rejects(inspectWrapped(target, OPEN_EXPECT), /different program/);
  });

  it("refuses an extra foreign proxy: a second wrapped order, a proxy around another instruction, or a proxy with only a header", async () => {
    const ixs = wrapped("build_market_open");
    const order = ixs[orderAt(ixs)]!;
    await rejects(inspectWrapped([...ixs, order], OPEN_EXPECT), /exactly one order/);
    const foreignSecond = [...ixs, flightWrap(ixsOf("build_market_open")[indexOfIx(ixsOf("build_market_open"), PHOENIX_IX.placeMarketOrder)]!, { authority: STRANGER, builderState: await builderStateOf(STRANGER) })];
    await rejects(inspectWrapped(foreignSecond, OPEN_EXPECT), /different builder/);
    // Wrapping anything but an order (here the collateral transfer) is refused.
    const raw = ixsOf("build_market_open");
    const t = indexOfIx(raw, PHOENIX_IX.transferCollateral);
    const smuggled = raw.map((i, n) => (n === t ? flightWrap(i) : i));
    await rejects(inspectWrapped(flightWrapOrders(smuggled), OPEN_EXPECT), /order instructions only/);
    const header = structuredClone(ixs);
    header[orderAt(header)]!.keys = header[orderAt(header)]!.keys.slice(0, 6);
    await rejects(inspectWrapped(header, OPEN_EXPECT), /unrecognised Flight/);
  });

  it("inspects the INNER instruction with the existing rules: size, side, market, collateral and accounts cannot be smuggled through the wrapper", async () => {
    const bigger = edited("build_market_open", (l) => {
      l[indexOfIx(l, PHOENIX_IX.placeMarketOrder)]!.data[19] = 20;
    });
    await rejects(inspectWrapped(flightWrapOrders(bigger), OPEN_EXPECT), /size differs/);
    const wrongSide = edited("build_market_open", (l) => {
      l[indexOfIx(l, PHOENIX_IX.placeMarketOrder)]!.data[9] = 1;
    });
    await rejects(inspectWrapped(flightWrapOrders(wrongSide), OPEN_EXPECT), /other side/);
    const foreignAccount = edited("build_market_open", (l) => {
      l[indexOfIx(l, PHOENIX_IX.placeMarketOrder)]!.keys[6]!.pubkey = STRANGER;
    });
    await rejects(inspectWrapped(flightWrapOrders(foreignAccount), OPEN_EXPECT), /not recognised/);
    const drain = edited("build_market_open", (l) => {
      l[indexOfIx(l, PHOENIX_IX.transferCollateral)]!.data[10] = 9;
    });
    await rejects(inspectWrapped(flightWrapOrders(drain), OPEN_EXPECT), /collateral moved differs/);
  });

  it("refuses an order or close when no builder is configured for the inspection", async () => {
    await rejects(inspectUnsigned(txOf(wrapped("build_market_open")), ctx(OPEN_EXPECT, { builder: undefined })), /builder fee is not configured/);
  });

  it("does not allow the Flight program in a non-order flow (cancel, deposit)", async () => {
    const ixs = wrapped("build_market_open");
    const proxy = ixs[orderAt(ixs)]!;
    await rejects(inspectWrapped([proxy], { kind: "cancel", subaccount: 1, market: OPEN_EXPECT.market }), /program not allowed/);
    await rejects(inspectWrapped([proxy], { kind: "deposit", amountRaw: 1n }), /program not allowed/);
    // ...and a bare Phoenix program id stays the Phoenix program: the pin is exact.
    expect(PHOENIX_PROGRAM).not.toBe(FLIGHT_PROGRAM);
  });
});

// Phoenix's REAL answers (record.mjs --flight, 2026-11-04) for ChartRunner's registered builder, requested exactly as phoenix.ts
// buildOrder sends them. Only the trader is scrubbed to TAKER; builder authority, collector and builder_state are as Phoenix returned them.
type Recorded = { request: { side: "bid" | "ask"; numBaseLots: number; isReduceOnly: boolean; transferAmount?: number; maxPriceInTicks?: number; priceInTicks?: number; flightBuilderAuthority: string; flightFeeCollectorTrader: string }; instructions: PhoenixIx[] };
const recorded = (n: "build_flight_market_open" | "build_flight_limit" | "build_flight_close"): Recorded => fixture(n);
const FLIGHT_POSITION: { symbol: string; lots: string; marketPubkey: string; splinePubkey: string } = fixture("flight_position");
/** What the server inspects: the recorded answer, an open without Phoenix's sweeps (stripSweeps, as actions.ts does). */
const realIxs = (n: Parameters<typeof recorded>[0]): PhoenixIx[] => (n === "build_flight_close" ? recorded(n).instructions : stripSweeps(recorded(n).instructions));
/** The expectation the app would hold for the recorded request. */
const expectOf = (n: Parameters<typeof recorded>[0]): OrderExpect => {
  const r = recorded(n).request;
  const close = n === "build_flight_close";
  return {
    kind: close ? "close" : "order",
    market: close ? { marketPubkey: FLIGHT_POSITION.marketPubkey, splinePubkey: FLIGHT_POSITION.splinePubkey } : MARKET_SOL,
    side: r.side === "bid" ? "long" : "short",
    orderType: n === "build_flight_limit" ? "limit" : "market",
    baseLots: BigInt(r.numBaseLots),
    reduceOnly: r.isReduceOnly,
    limitTicks: BigInt(r.maxPriceInTicks ?? r.priceInTicks!),
    collateralRaw: r.transferAmount === undefined ? null : BigInt(r.transferAmount),
  };
};
const REAL = ["build_flight_market_open", "build_flight_limit", "build_flight_close"] as const;
const inspectReal = (ixs: PhoenixIx[], n: Parameters<typeof recorded>[0], c: Parameters<typeof ctx>[1] = {}) => inspectUnsigned(txOf(ixs), ctx(expectOf(n), { builder: REAL_BUILDER, ...c }));
const proxyAt = (ixs: PhoenixIx[]) => ixs.findIndex((i) => i.programId === FLIGHT_PROGRAM);

describe("Phoenix's real Flight answer (recorded 2026-11-04 for ChartRunner's builder)", () => {
  it("was requested with the real builder, and wraps exactly the one order instruction (nothing else)", () => {
    for (const n of REAL) {
      const r = recorded(n);
      expect(r.request).toMatchObject({ flightBuilderAuthority: REAL_BUILDER_AUTHORITY, flightFeeCollectorTrader: REAL_BUILDER_COLLECTOR });
      const proxies = r.instructions.filter((i) => i.programId === FLIGHT_PROGRAM);
      expect(proxies).toHaveLength(1);
      expect(r.instructions.filter(isOrderIx)).toHaveLength(0); // no bare order beside the wrapped one
      expect(r.instructions.every((i) => i.programId === FLIGHT_PROGRAM || i.programId === PHOENIX_PROGRAM)).toBe(true);
    }
  });

  it("has the documented layout and flags: global_state, Phoenix, authority, collector (W), builder_state, trader; data = discriminator + inner", async () => {
    const builderState = await builderStateOf(REAL_BUILDER_AUTHORITY);
    for (const n of REAL) {
      const proxy = recorded(n).instructions[proxyAt(recorded(n).instructions)]!;
      expect(proxy.keys.slice(0, 6)).toEqual([
        { pubkey: await flightGlobalState(), isSigner: false, isWritable: false },
        { pubkey: PHOENIX_PROGRAM, isSigner: false, isWritable: false },
        { pubkey: REAL_BUILDER_AUTHORITY, isSigner: false, isWritable: false },
        { pubkey: REAL_BUILDER_COLLECTOR, isSigner: false, isWritable: true },
        { pubkey: builderState, isSigner: false, isWritable: false },
        { pubkey: TAKER, isSigner: false, isWritable: false },
      ]);
      expect(sameBytes(Uint8Array.from(proxy.data.slice(0, 8)), FLIGHT_PROXY_DISCRIMINATOR)).toBe(true);
      // The inner instruction is a well-formed Phoenix order whose accounts and flags are the unwrapped order's (the stand-in is exact).
      const inner: PhoenixIx = { programId: PHOENIX_PROGRAM, keys: proxy.keys.slice(6), data: proxy.data.slice(8) };
      expect(isOrderIx(inner)).toBe(true);
      expect(flightWrap(inner, { authority: REAL_BUILDER_AUTHORITY, collector: REAL_BUILDER_COLLECTOR, builderState })).toEqual(proxy);
    }
  });

  it("the inspector accepts each real wrapped order (market open, limit open, reduce-only close) with every existing rule", async () => {
    const open = await inspectReal(realIxs("build_flight_market_open"), "build_flight_market_open");
    expect(open.decoded).toMatchObject({ baseLots: 10n, collateralRaw: 3_000_000n, limitTicks: BigInt(recorded("build_flight_market_open").request.maxPriceInTicks!) });
    await inspectReal(realIxs("build_flight_limit"), "build_flight_limit");
    const close = await inspectReal(realIxs("build_flight_close"), "build_flight_close");
    expect(close.decoded.baseLots).toBe(BigInt(FLIGHT_POSITION.lots.replace("-", "")));
  });

  it("refuses the real orders unwrapped (no fee-free order)", async () => {
    const unwrap = (ixs: PhoenixIx[]) => ixs.map((i) => (i.programId === FLIGHT_PROGRAM ? { programId: PHOENIX_PROGRAM, keys: i.keys.slice(6), data: i.data.slice(8) } : i));
    for (const n of REAL) await rejects(inspectReal(unwrap(realIxs(n)), n), /without ChartRunner's builder fee/);
  });

  it("refuses a tampered builder authority, collector or builder_state on the real order", async () => {
    const tamper = (n: Parameters<typeof recorded>[0], slot: number, to: string) => {
      const ixs = structuredClone(realIxs(n));
      ixs[proxyAt(ixs)]!.keys[slot]!.pubkey = to;
      return ixs;
    };
    for (const n of REAL) {
      await rejects(inspectReal(tamper(n, 2, STRANGER), n), /different builder/);
      await rejects(inspectReal(tamper(n, 2, BUILDER_AUTHORITY), n), /different builder/);
      await rejects(inspectReal(tamper(n, 3, STRANGER), n), /routed to a different account/);
      await rejects(inspectReal(tamper(n, 4, await builderStateOf(STRANGER)), n), /builder state/);
    }
    // The real answer under a different configured builder is refused as a whole.
    await rejects(inspectReal(realIxs("build_flight_market_open"), "build_flight_market_open", { builder: BUILDER }), /different builder/);
  });

  it("refuses a fee smuggled into the proxy data, and a fee in builder_state other than the configured 5 bps", async () => {
    // The fee is NOT an instruction argument (data = discriminator + inner); bytes appended to the proxy reach the inner packet decoder.
    const ixs = structuredClone(realIxs("build_flight_market_open"));
    ixs[proxyAt(ixs)]!.data.push(10, 0);
    await rejects(inspectReal(ixs, "build_flight_market_open"), /trailing bytes/);
    const real = { feeBps: 5, authority: REAL_BUILDER_AUTHORITY, feeCollector: REAL_BUILDER_COLLECTOR };
    const state = (feeBps: bigint) => ({ owner: FLIGHT_PROGRAM, data: new Uint8Array(builderStateData({ authority: REAL_BUILDER_AUTHORITY, collector: REAL_BUILDER_COLLECTOR, feeBps })) });
    await checkBuilderState(state(5n), real);
    await expect(checkBuilderState(state(10n), real)).rejects.toThrow(/different fee\)/);
    await expect(checkBuilderState(state(0n), real)).rejects.toThrow(/different fee\)/);
  });

  it("pins the header roles Phoenix returned: a read-only collector, or a writable builder_state / authority / global_state, is refused", async () => {
    const base = txOf(realIxs("build_flight_market_open"));
    const c = ctx(expectOf("build_flight_market_open"), { builder: REAL_BUILDER });
    await inspectUnsigned(base, c);
    // Same message with one account's role flipped: swap it to the boundary between writable and read-only non-signers and move
    // the boundary by one (the header roles are message-level in a compiled v0 transaction).
    const reorder = (target: string, writableEnd: boolean) =>
      mutateTx(base, (m) => {
        const h = (m as unknown as { header: { numSignerAccounts: number; numReadonlyNonSignerAccounts: number } }).header;
        const keys = m.staticAccounts;
        const from = keys.indexOf(target);
        const to = writableEnd ? keys.length - h.numReadonlyNonSignerAccounts - 1 : keys.length - h.numReadonlyNonSignerAccounts;
        const remap = (i: number) => (i === from ? to : i === to ? from : i);
        [keys[from], keys[to]] = [keys[to]!, keys[from]!];
        for (const ix of m.instructions) {
          ix.programAddressIndex = remap(ix.programAddressIndex);
          ix.accountIndices = ix.accountIndices?.map(remap);
        }
        h.numReadonlyNonSignerAccounts += writableEnd ? 1 : -1;
      });
    await rejects(inspectUnsigned(reorder(REAL_BUILDER_COLLECTOR, true), c), /collector is not writable/);
    for (const a of [await builderStateOf(REAL_BUILDER_AUTHORITY), REAL_BUILDER_AUTHORITY, await flightGlobalState(), PHOENIX_PROGRAM]) await rejects(inspectUnsigned(reorder(a, false), c), /read-only account writable/);
  });

  it("CU_ORDER covers the measured Flight-wrapped open with headroom (simulate-flight.mjs, 2026-11-04: at most 842,417 CU)", () => {
    expect(CU_ORDER).toBeGreaterThanOrEqual(Math.ceil(842_417 * 1.4));
  });
});

describe("builderConfig", () => {
  const ok = [String(5), BUILDER_AUTHORITY, BUILDER_COLLECTOR] as const;
  const bad = (...a: Parameters<typeof builderConfig>) => expect(() => builderConfig(...a)).toThrow(/perps are unavailable/);

  it("parses the three values together", () => {
    expect(builderConfig(...ok)).toEqual({ feeBps: 5, authority: BUILDER_AUTHORITY, feeCollector: BUILDER_COLLECTOR });
    expect(builderConfig(String(MAX_BUILDER_FEE_BPS), BUILDER_AUTHORITY, BUILDER_COLLECTOR).feeBps).toBe(MAX_BUILDER_FEE_BPS);
  });

  it("refuses any missing value (perps never run fee-free)", () => {
    bad(undefined, ok[1], ok[2]);
    bad(ok[0], undefined, ok[2]);
    bad("", "", "");
  });

  it("the collector is optional (null = the authority's trader account 0/0)", () => {
    expect(builderConfig("5", BUILDER_AUTHORITY, undefined).feeCollector).toBeNull();
    expect(builderConfig("5", BUILDER_AUTHORITY, "").feeCollector).toBeNull();
  });

  it("refuses a fee that is not a whole number of bps inside 1..10 (the highest on mainnet)", () => {
    for (const v of ["0", "-1", "1.5", "5bps", "11", "1000", "10000", "0x5", " 5", "NaN"]) bad(v, ok[1], ok[2]);
  });

  it("requires the approved 5 bps rate in production while development fixtures may cover the supported range", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(builderConfig("5", ok[1], ok[2]).feeBps).toBe(5);
    expect(() => builderConfig("4", ok[1], ok[2])).toThrow(/must equal the approved 5 bps in production/);

    vi.stubEnv("NODE_ENV", "development");
    expect(builderConfig("4", ok[1], ok[2]).feeBps).toBe(4);
  });

  it("refuses invalid addresses and an authority used as its own collector", () => {
    bad(ok[0], "not-an-address", ok[2]);
    bad(ok[0], ok[1], "short");
    bad(ok[0], ok[1], ok[1]);
  });
});

describe("checkBuilderState (the measured builder_state layout)", () => {
  const want = { feeBps: 5, authority: BUILDER_AUTHORITY, feeCollector: BUILDER_COLLECTOR };
  const acct = (over: Parameters<typeof builderStateData>[0] = {}, owner = FLIGHT_PROGRAM) => ({ owner, data: new Uint8Array(builderStateData(over)) });

  it("accepts exactly the configured builder", async () => {
    await checkBuilderState(acct(), want);
  });

  it("refuses every mismatch", async () => {
    const no = (a: Parameters<typeof checkBuilderState>[0], re: RegExp) => expect(checkBuilderState(a, want)).rejects.toThrow(re);
    await no(null, /not registered/);
    await no(acct({}, STRANGER), /wrong owner/);
    await no(acct({ size: 215 }), /size/);
    await no(acct({ size: 217 }), /size/);
    await no(acct({ disc: new Uint8Array(8) }), /account type/);
    await no(acct({ authority: STRANGER }), /authority/);
    await no(acct({ version: 0n }), /version/);
    await no(acct({ feeBps: 4n }), /different fee\)/);
    await no(acct({ feeBps: 6n }), /different fee\)/);
    await no(acct({ collector: STRANGER }), /collector/);
  });
});
