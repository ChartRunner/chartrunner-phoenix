import { describe, expect, it } from "vitest";
import { cancelAllIx, depositIxs, withdrawIxs } from "../ix";
import { decodeOrderPacket, inspectUnsigned, type Expect } from "../inspect";
import { PerpsError } from "../types";
import { ata, EMBER_STATE, PHOENIX_CANONICAL_MINT, traderAccount, USDC_MINT } from "../pins";
import { BUILDER_AUTHORITY, BUILDER_COLLECTOR, BUILDER_STATE_OF_TEST_BUILDER, CLOSE_EXPECT_FOR, ctx, flightWrap, flightWrapOrders, FLIGHT_GLOBAL_STATE, edited, fixture, indexOfIx, IX, ixsOf, KEYS, MARKET_SOL, market, mutateTx, OPEN_EXPECT, POSITION, rawIxsOf, rejects, STRANGER, SYSTEM_PROGRAM, TAKER, TOKEN_PROGRAM, txOf, UNKNOWN_PROGRAM } from "./harness";

// The recorded fixtures are REAL Phoenix builder answers (see fixtures/record.mjs), rewritten to TAKER.
// The server hands the inspector what Phoenix returns when asked for ChartRunner's builder code: every order wrapped in Flight's proxy.
// Instructions that are already Flight-wrapped (or built for a negative case) pass through unchanged.
const inspect = (ixs: Parameters<typeof txOf>[0], e: Expect, over: Parameters<typeof txOf>[1] = {}, c: Parameters<typeof ctx>[1] = {}) => inspectUnsigned(txOf(flightWrapOrders(ixs), over), ctx(e, c));
const inspectRaw = (ixs: Parameters<typeof txOf>[0], e: Expect, over: Parameters<typeof txOf>[1] = {}, c: Parameters<typeof ctx>[1] = {}) => inspectUnsigned(txOf(ixs, over), ctx(e, c));

describe("inspectUnsigned on Phoenix's recorded order builds", () => {
  it("accepts the market open and reports the decoded fee, rent and subaccount", async () => {
    const r = await inspect(ixsOf("build_market_open"), OPEN_EXPECT);
    expect(r.feePayer).toBe(TAKER);
    expect(r.signers).toEqual([TAKER]);
    expect(r.messageHash).toMatch(/^[0-9a-f]{64}$/);
    // 1_400_000 CU x 20_000 micro-lamports / 1e6 = 28_000, plus one signature (5_000).
    expect(r.networkFeeLamports).toBe(33_000);
    expect(r.rentCeilingLamports).toBeGreaterThan(0);
    expect(r.subaccount).toBeGreaterThanOrEqual(1);
    expect(r.decoded).toMatchObject({ collateralRaw: 3_000_000n, baseLots: 10n, limitTicks: 12_200n });
  });

  it("accepts the short, the limit order and the reduce-only close", async () => {
    await inspect(ixsOf("build_market_short"), { ...OPEN_EXPECT, side: "short", limitTicks: 11_800n });
    await inspect(ixsOf("build_limit"), { ...OPEN_EXPECT, orderType: "limit", limitTicks: 10_000n });
    const r = await inspect(ixsOf("build_close"), CLOSE_EXPECT_FOR());
    expect(r.subaccount).toBe(POSITION.subaccountIndex);
    expect(r.decoded.collateralRaw).toBeUndefined();
  });

  it("accepts the recorded registration with Phoenix's onboarder as the only other signer", async () => {
    const built = fixture("build_register");
    const r = await inspect(built.instructions, { kind: "register", onboarder: built.traderOnboarder }, { cu: null });
    expect(r.signers).toEqual([TAKER, built.traderOnboarder]);
    expect(r.rentCeilingLamports).toBeGreaterThanOrEqual(38_196_480);
    expect(r.networkFeeLamports).toBe(2 * 5_000); // no compute budget: signature fees only
  });

  it("decodes the order packet the same way the SDK layout says", () => {
    const ix = ixsOf("build_market_open")[indexOfIx(ixsOf("build_market_open"), IX.placeMarketOrder)]!;
    expect(decodeOrderPacket(ix.data, "market")).toMatchObject({ variant: 2, side: 0, priceTicks: 12_200n, baseLots: 10n, flags: 0, cancelExisting: false });
    const close = ixsOf("build_close")[indexOfIx(ixsOf("build_close"), IX.placeMarketOrder)]!;
    expect(decodeOrderPacket(close.data, "market").flags).toBe(128);
    const lim = ixsOf("build_limit")[indexOfIx(ixsOf("build_limit"), IX.placeLimitOrder)]!;
    expect(decodeOrderPacket(lim.data, "limit")).toMatchObject({ variant: 1, side: 0, priceTicks: 10_000n, baseLots: 10n });
  });
});

describe("a trader's first isolated order (Phoenix prepends register_trader for the subaccount, measured 04.12.2026)", () => {
  // Phoenix's live answer for a fresh account: register_trader(maxPositions 1, pdaIndex 0, subaccount N) before the realloc, same
  // seven accounts as the realloc [program, log, global, payer, authority, trader, system].
  type RawIx = { keys: { pubkey: string }[]; data: number[] };
  const subOf = async (): Promise<number> => (await inspect(ixsOf("build_market_open"), OPEN_EXPECT)).subaccount!;
  const withRegister = (sub: number, f: (ix: RawIx) => void = () => {}) =>
    edited("build_market_open", (l) => {
      const reg = structuredClone(l[indexOfIx(l, IX.reallocTrader)]!) as unknown as RawIx;
      reg.data = [...IX.registerTrader, 1, 0, 0, 0, 0, 0, 0, 0, 0, sub];
      f(reg);
      l.unshift(reg as never);
    });

  it("accepts it for the taker's own isolated subaccount, in front of the order, and counts its rent", async () => {
    const sub = await subOf();
    const base = await inspect(ixsOf("build_market_open"), OPEN_EXPECT);
    const r = await inspect(withRegister(sub), OPEN_EXPECT);
    expect(r.subaccount).toBe(sub);
    expect(r.rentCeilingLamports).toBe(base.rentCeilingLamports + 4_000_000);
  });

  it("rejects a wrong subaccount index, more than one position, the cross account, a foreign authority, or a close", async () => {
    const sub = await subOf();
    await rejects(inspect(withRegister(sub, (r) => (r.data[17] = sub + 1)), OPEN_EXPECT), /isolated subaccount/);
    await rejects(inspect(withRegister(sub, (r) => (r.data[8] = 2)), OPEN_EXPECT), /subaccount registration parameters/);
    await rejects(inspect(withRegister(sub, (r) => (r.data[16] = 1)), OPEN_EXPECT), /subaccount registration parameters/);
    const cross = await traderAccount(TAKER, 0, 0);
    await rejects(
      inspect(
        withRegister(0, (r) => {
          r.keys[5]!.pubkey = cross;
        }),
        OPEN_EXPECT,
      ),
      /isolated subaccount/,
    );
    await rejects(inspect(withRegister(sub, (r) => (r.keys[4]!.pubkey = STRANGER)), OPEN_EXPECT), /an account is not recognised/);
    // A known account in the authority slot (the cross account) passes the header check and is caught by the authority check.
    await rejects(inspect(withRegister(sub, (r) => (r.keys[4]!.pubkey = cross)), OPEN_EXPECT), /isolated subaccount/);
    // Only an opening order may carry it: a close is refused.
    const close = structuredClone(ixsOf("build_close"));
    close.unshift(withRegister(sub)[0]!);
    await rejects(inspect(close, CLOSE_EXPECT_FOR()), /instruction not allowed here/);
    // Nor a reduce-only order.
    await rejects(inspect(withRegister(sub), { ...OPEN_EXPECT, reduceOnly: true }), /instruction not allowed here/);
  });

  it("rejects it twice, after the realloc or at the end", async () => {
    const sub = await subOf();
    const twice = withRegister(sub);
    twice.unshift(structuredClone(twice[0]!));
    await rejects(inspect(twice, OPEN_EXPECT), /unexpected instruction sequence/);
    const after = withRegister(sub);
    const [reg] = after.splice(0, 1);
    after.splice(1, 0, reg!);
    await rejects(inspect(after, OPEN_EXPECT), /unexpected instruction sequence/);
    const last = withRegister(sub);
    last.push(last.shift()!);
    await rejects(inspect(last, OPEN_EXPECT), /unexpected instruction sequence/);
  });
});

describe("the post-open sweep", () => {
  it("an opening order that carries Phoenix's child -> cross sweep is rejected (it could take back margin the review showed), market or limit", async () => {
    await rejects(inspect(rawIxsOf("build_market_open"), OPEN_EXPECT), /must not sweep/);
    await rejects(inspect(rawIxsOf("build_limit"), { ...OPEN_EXPECT, orderType: "limit", limitTicks: 10_000n }), /must not sweep/);
  });

  it("a reduce-only order and a close keep the sweep that returns the freed collateral", async () => {
    expect(rawIxsOf("build_close").some((i) => IX.transferCollateralChildToParent.every((b, n) => i.data[n] === b))).toBe(true);
    await inspect(rawIxsOf("build_close"), CLOSE_EXPECT_FOR());
    await inspect(rawIxsOf("build_close"), { ...CLOSE_EXPECT_FOR(), kind: "order" });
  });
});

describe("inspectUnsigned rejects", () => {
  const open = () => ixsOf("build_market_open");

  it("a foreign fee payer", async () => {
    await rejects(inspect(open(), OPEN_EXPECT, { feePayer: STRANGER }), /fee payer is not the taker/);
  });

  it("an extra signer", async () => {
    const ixs = edited("build_market_open", (l) => {
      const o = l[indexOfIx(l, IX.placeMarketOrder)]!;
      o.keys[5]!.isSigner = true; // the perp asset map, now a signer
    });
    await rejects(inspect(ixs, OPEN_EXPECT), /unexpected signer/);
  });

  it("the Phoenix onboarder as a signer outside a registration", async () => {
    const onboarder = fixture("build_register").traderOnboarder as string;
    const ixs = edited("build_market_open", (l) => {
      l[0]!.keys[5]!.pubkey = onboarder;
      l[0]!.keys[5]!.isSigner = true;
    });
    await rejects(inspect(ixs, OPEN_EXPECT), /unexpected signer/);
  });

  it("an unknown program", async () => {
    const ixs = [...open(), { programId: UNKNOWN_PROGRAM, keys: [{ pubkey: TAKER, isSigner: true, isWritable: true }], data: [1] }];
    await rejects(inspect(ixs, OPEN_EXPECT), /program not allowed/);
  });

  it("a System program transfer (no SOL ever leaves the taker directly)", async () => {
    const data = [2, 0, 0, 0, 0, 202, 154, 59, 0, 0, 0, 0]; // Transfer 1 SOL
    const ixs = [...open(), { programId: SYSTEM_PROGRAM, keys: [{ pubkey: TAKER, isSigner: true, isWritable: true }, { pubkey: STRANGER, isSigner: false, isWritable: true }], data }];
    await rejects(inspect(ixs, OPEN_EXPECT), /program not allowed/);
  });

  it("SPL token instructions outside the withdraw flow (SetAuthority, Approve, CloseAccount)", async () => {
    const acct = await ata(TAKER, USDC_MINT);
    for (const data of [[6, 0, 1], [4, 1, 0, 0, 0, 0, 0, 0, 0], [9]]) {
      const ixs = [...open(), { programId: TOKEN_PROGRAM, keys: [{ pubkey: acct, isSigner: false, isWritable: true }, { pubkey: STRANGER, isSigner: false, isWritable: false }, { pubkey: TAKER, isSigner: true, isWritable: false }], data }];
      await rejects(inspect(ixs, OPEN_EXPECT), /program not allowed/);
    }
  });

  it("an oversized priority fee", async () => {
    await rejects(inspect(open(), OPEN_EXPECT, { micro: 5_000_000n }), /network fee is above the allowed maximum/);
    // The cap is configurable and applied to the DECODED fee.
    await inspect(open(), OPEN_EXPECT, { micro: 5_000_000n }, { maxPriorityLamports: 8_000_000n });
  });

  it("a transaction without a compute budget (outside registration), or with half of one", async () => {
    await rejects(inspect(open(), OPEN_EXPECT, { cu: null }), /missing compute budget/);
    const half = mutateTx(txOf(open()), (m) => {
      m.instructions = m.instructions.filter((_, i) => i !== 1); // drop the unit price, keep the limit
    });
    await rejects(inspectUnsigned(half, ctx(OPEN_EXPECT)), /incomplete compute budget/);
  });

  it("an address lookup table", async () => {
    const tx = mutateTx(txOf(open()), (m) => {
      m.addressTableLookups = [{ lookupTableAddress: STRANGER, writableIndexes: [0], readonlyIndexes: [] }];
    });
    await rejects(inspectUnsigned(tx, ctx(OPEN_EXPECT)), /address lookup tables are not accepted/);
  });

  it("an already-signed transaction and a non-v0 message", async () => {
    const tx = txOf(open());
    // First signature byte set.
    const bytes = Buffer.from(tx, "base64");
    bytes[1] = 1;
    await rejects(inspectUnsigned(bytes.toString("base64"), ctx(OPEN_EXPECT)), /already signed/);
    await rejects(inspectUnsigned("AAAA", ctx(OPEN_EXPECT)), /undecodable/);
  });

  it("an account that is not the taker's, Phoenix's or the market's", async () => {
    const ixs = edited("build_market_open", (l) => {
      l[indexOfIx(l, IX.placeMarketOrder)]!.keys[5]!.pubkey = STRANGER; // perp asset map
    });
    await rejects(inspect(ixs, OPEN_EXPECT), /an account is not recognised/);
  });

  it("collateral that goes to (or comes from) another trader's account", async () => {
    const other = await traderAccount(STRANGER, 0, 10);
    const ixs = edited("build_market_open", (l) => {
      l[indexOfIx(l, IX.transferCollateral)]!.keys[5]!.pubkey = other;
    });
    await rejects(inspect(ixs, OPEN_EXPECT), /an account is not recognised/);
  });

  it("a different collateral amount than the one shown", async () => {
    const ixs = edited("build_market_open", (l) => {
      l[indexOfIx(l, IX.transferCollateral)]!.data[8] = 0xff;
    });
    await rejects(inspect(ixs, OPEN_EXPECT), /collateral moved differs/);
    await rejects(inspect(open(), { ...OPEN_EXPECT, collateralRaw: 2_000_000n }), /collateral moved differs/);
    await rejects(inspect(open(), { ...OPEN_EXPECT, collateralRaw: null }), /unexpected collateral transfer/);
  });

  it("a different size, side, price limit, reduce-only flag or order type than the one shown", async () => {
    await rejects(inspect(open(), { ...OPEN_EXPECT, baseLots: 11n }), /order size differs/);
    await rejects(inspect(open(), { ...OPEN_EXPECT, side: "short" }), /other side/);
    await rejects(inspect(open(), { ...OPEN_EXPECT, limitTicks: 12_300n }), /price limit differs/);
    await rejects(inspect(open(), { ...OPEN_EXPECT, reduceOnly: true }), /reduce-only flag differs/);
    await rejects(inspect(open(), { ...OPEN_EXPECT, orderType: "limit" }), /different order type/);
  });

  it("an order in another market", async () => {
    const btc = market("BTC");
    await rejects(inspect(open(), { ...OPEN_EXPECT, market: { marketPubkey: btc.marketPubkey, splinePubkey: btc.splinePubkey } }), /an account is not recognised|different market/);
  });

  it("an order that cancels existing orders, or carries an expiry", async () => {
    const cancel = edited("build_market_open", (l) => {
      const o = l[indexOfIx(l, IX.placeMarketOrder)]!;
      o.data[o.data.length - 1] = 1;
    });
    await rejects(inspect(cancel, OPEN_EXPECT), /cancels existing orders/);
    const expiry = edited("build_market_open", (l) => {
      const o = l[indexOfIx(l, IX.placeMarketOrder)]!;
      o.data[o.data.length - 3] = 1; // lastValidSlot Some(...) would shift everything: malformed either way
    });
    await rejects(inspect(expiry, OPEN_EXPECT), /./);
  });

  it("a second order instruction, an unknown Phoenix instruction, or a missing order", async () => {
    const twice = [...open(), ...open().filter((i) => indexOfIx([i], IX.placeMarketOrder) === 0)];
    await rejects(inspect(twice, OPEN_EXPECT), /exactly one order|more than one/);
    const unknown = edited("build_market_open", (l) => {
      l[0]!.data[0] = 1;
    });
    await rejects(inspect(unknown, OPEN_EXPECT), /Phoenix instruction not allowed/);
    await rejects(inspect(open().filter((i) => indexOfIx([i], IX.placeMarketOrder) !== 0), OPEN_EXPECT), /expected exactly one order/);
  });

  it("a Phoenix instruction authorised by someone other than the taker", async () => {
    const ixs = edited("build_market_open", (l) => {
      const o = l[indexOfIx(l, IX.placeMarketOrder)]!;
      o.keys[3]!.pubkey = STRANGER;
    });
    // The stranger is not in any allowed set.
    await rejects(inspect(ixs, OPEN_EXPECT), /unexpected signer|an account is not recognised|not authorised/);
  });

  it("a reduce-only close with a collateral transfer smuggled in", async () => {
    const ixs = [...ixsOf("build_market_open")];
    await rejects(inspect(ixs, CLOSE_EXPECT_FOR()), /./);
  });

  it("registration with a different onboarder, or an instruction outside the registration shape", async () => {
    const built = fixture("build_register");
    await rejects(inspect(built.instructions, { kind: "register", onboarder: STRANGER }), /unexpected signer|capabilities instruction/);
    const sub = await traderAccount(TAKER, 0, 3);
    const ixs = edited("build_register", () => undefined);
    ixs[0]!.keys[5]!.pubkey = sub;
    await rejects(inspect(ixs, { kind: "register", onboarder: built.traderOnboarder }), /cross account/);
    await rejects(inspect(ixsOf("build_market_open"), { kind: "register", onboarder: built.traderOnboarder }), /unexpected signer|instruction not allowed/);
  });

  it("a non-Phoenix-owned shared account (the on-chain ownership check)", async () => {
    await rejects(
      inspectUnsigned(txOf(flightWrapOrders(ixsOf("build_market_open"))), ctx(OPEN_EXPECT, { requireOwned: async () => Promise.reject(new PerpsError("inspection_failed", "transaction rejected: an account is not a Phoenix account")) })),
      /not a Phoenix account/,
    );
  });
});

describe("deposit, withdraw and cancel built by ./ix.ts", () => {
  const amount = 25_000_000n;

  it("inspects a deposit and decodes the amount in both programs", async () => {
    const ixs = await depositIxs(TAKER, amount, KEYS);
    const r = await inspect(ixs, { kind: "deposit", amountRaw: amount });
    expect(r.decoded.amountRaw).toBe(amount);
    expect(r.rentCeilingLamports).toBeGreaterThan(0);
  });

  it("rejects a deposit whose amounts disagree, whose destination is another wallet, or whose token account is foreign", async () => {
    const ixs = await depositIxs(TAKER, amount, KEYS);
    await rejects(inspect(ixs, { kind: "deposit", amountRaw: amount + 1n }), /deposit amount differs/);
    const split = structuredClone(ixs);
    split[2]!.data[8] = 0; // Phoenix side deposits a different amount than Ember wraps
    await rejects(inspect(split, { kind: "deposit", amountRaw: amount }), /deposit amount differs/);
    const foreignAta = structuredClone(ixs);
    foreignAta[2]!.keys[4]!.pubkey = await ata(STRANGER, PHOENIX_CANONICAL_MINT);
    await rejects(inspect(foreignAta, { kind: "deposit", amountRaw: amount }), /an account is not recognised|not the expected/);
    const foreignTrader = structuredClone(ixs);
    foreignTrader[2]!.keys[5]!.pubkey = await traderAccount(STRANGER, 0, 0);
    await rejects(inspect(foreignTrader, { kind: "deposit", amountRaw: amount }), /an account is not recognised/);
  });

  it("inspects a withdraw and allows exactly one Approve: Ember's state, the canonical-token account, the same amount", async () => {
    const ixs = await withdrawIxs(TAKER, amount, KEYS);
    const r = await inspect(ixs, { kind: "withdraw", amountRaw: amount });
    expect(r.decoded.amountRaw).toBe(amount);
    const approve = ixs[1]!;
    expect(approve.keys[1]!.pubkey).toBe(EMBER_STATE);

    const wrongDelegate = structuredClone(ixs);
    wrongDelegate[1]!.keys[1]!.pubkey = STRANGER;
    await rejects(inspect(wrongDelegate, { kind: "withdraw", amountRaw: amount }), /Approve is not the Ember withdraw approval/);
    const bigger = structuredClone(ixs);
    bigger[1]!.data[1] = 0xff;
    await rejects(inspect(bigger, { kind: "withdraw", amountRaw: amount }), /withdraw amount differs/);
    const setAuthority = structuredClone(ixs);
    setAuthority[1]!.data = [6, 0, 1];
    await rejects(inspect(setAuthority, { kind: "withdraw", amountRaw: amount }), /token instruction not allowed/);
    const toStranger = structuredClone(ixs);
    toStranger[3]!.keys[7]!.pubkey = await ata(STRANGER, PHOENIX_CANONICAL_MINT);
    await rejects(inspect(toStranger, { kind: "withdraw", amountRaw: amount }), /an account is not recognised|not the expected/);
    // A deposit-shaped transaction is not a withdraw, and the other way round.
    await rejects(inspect(await depositIxs(TAKER, amount, KEYS), { kind: "withdraw", amountRaw: amount }), /instruction not allowed|unexpected instruction sequence/);
  });

  it("inspects cancel-all for the right subaccount and market only", async () => {
    const ix = await cancelAllIx(TAKER, 10, MARKET_SOL, KEYS);
    const r = await inspect([ix], { kind: "cancel", subaccount: 10, market: MARKET_SOL });
    expect(r.subaccount).toBe(10);
    await rejects(inspect([ix], { kind: "cancel", subaccount: 11, market: MARKET_SOL }), /cancel targets a different account/);
    const btc = market("BTC");
    await rejects(inspect([ix], { kind: "cancel", subaccount: 10, market: { marketPubkey: btc.marketPubkey, splinePubkey: btc.splinePubkey } }), /different market|not recognised/);
    const foreign = await cancelAllIx(STRANGER, 10, MARKET_SOL, KEYS);
    await rejects(inspect([foreign], { kind: "cancel", subaccount: 10, market: MARKET_SOL }), /unexpected signer|fee payer|taker/);
  });
});
