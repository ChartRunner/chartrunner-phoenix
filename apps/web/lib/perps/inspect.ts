import { createHash } from "node:crypto";
import { getCompiledTransactionMessageDecoder, getPublicKeyFromAddress, getTransactionDecoder, verifySignature, type Address, type ReadonlyUint8Array } from "@solana/kit";
import { verifySigned as swapVerifySigned } from "@/lib/swap/inspect";
import { equivalent, fromCompiled } from "@/lib/swap/resolved";
import { SwapError } from "@/lib/swap/types";
import type { ExchangeKeys } from "./phoenix";
import { ata, ATA_PROGRAM, builderStateOf, COMPUTE_BUDGET, EMBER_IX, EMBER_PROGRAM, EMBER_STATE, EMBER_VAULT, flightGlobalState, FLIGHT_HEADER_ACCOUNTS, FLIGHT_PROGRAM, FLIGHT_PROXY_DISCRIMINATOR, PHOENIX_CANONICAL_MINT, PHOENIX_GLOBAL_CONFIG, PHOENIX_GLOBAL_VAULT, PHOENIX_IX, PHOENIX_LOG_AUTHORITY, PHOENIX_PROGRAM, startsWith, SYSTEM_PROGRAM, TOKEN_PROGRAM, traderAccounts, USDC_MINT } from "./pins";
import { PerpsError, type PerpsKind } from "./types";

/**
 * Pre-sign inspection of every transaction this server hands to a wallet. The transaction is assembled by this
 * server from instructions (Phoenix's HTTP builder for orders and registration, ./ix.ts for deposit, withdraw and
 * cancel); this module decodes the FINISHED bytes, the ones the wallet will sign, independently of how they were built.
 * A transaction that fails here is never handed to a wallet. The server only READS transactions: signing is the
 * wallet's job.
 *
 * What is checked (and so what a compromised Phoenix API, or a bug in the builder, cannot get past):
 * - v0, unsigned, NO address lookup tables (so every account is a static key and nothing is resolved from a table).
 * - Fee payer is the taker; the signer set is exactly {taker} (registration: {taker, Phoenix's onboarder}, and the onboarder
 *   may sign only the set_trader_capabilities_delegated instruction).
 * - Compute budget: exactly one unit limit and one unit price, both decoded; the worst-case network fee (priority +
 *   signatures) is capped (PERPS_MAX_PRIORITY_LAMPORTS) and returned. No other compute-budget instruction.
 * - Program allowlist, pinned in ./pins.ts: the Phoenix perps program, Ember (USDC wrapper), compute budget, and, for
 *   deposit/withdraw only, the SPL Token and Associated Token programs. The System program is NEVER allowed: there is no SOL transfer
 *   from the taker. Anything else is rejected.
 * - Per instruction, the 8-byte Anchor discriminator names the instruction, and only the instructions each flow needs are
 *   accepted, in the shapes below. Every account of every instruction must be one of: the taker; the taker's own Phoenix trader
 *   accounts (PDAs derived from the taker, index 0 = cross, 1..63 = isolated); Phoenix's pinned globals; the market and
 *   spline of THE market being traded; the exchange's shared arenas (perp asset map, trader index, active trader buffer,
 *   withdraw queue), each verified on-chain to be owned by the Phoenix program; or the taker's own USDC and canonical-token ATAs.
 *   There is no way to name a foreign wallet or a foreign token account as a destination.
 * - Decoded arguments, compared with what we asked for and showed the user: collateral moved into the isolated
 *   subaccount (transfer_collateral u64), the order packet (side, size in lots, price limit in ticks, reduce-only flag,
 *   no cancel-existing), the deposit/withdraw amounts (Phoenix and Ember agree), and the single SPL Approve of the withdraw
 *   flow (delegate = Ember's state PDA, source = the taker's canonical-token ATA, amount = the withdraw amount).
 * - Builder fee (orders and closes only): every place_market_order / place_limit_order MUST be wrapped in the pinned Flight
 *   proxy (`proxy_instruction`), with builder authority, fee-collector trader account exactly the configured ones, builder_state the
 *   PDA derived from that authority, and the trader wallet the taker. The INNER Phoenix instruction then goes through every
 *   rule below unchanged, so wrapping cannot smuggle anything. A bare order (no fee), a foreign builder, a second proxy, or a
 *   wrapped non-order is rejected. Header roles are pinned too: only the fee collector is writable. The layout is the one
 *   Phoenix's API returned for ChartRunner's real builder (fixtures build_flight_*, recorded 2026-11-04). The fee's bps is not in
 *   the instruction (data = discriminator + inner data): it lives in builder_state, checked on-chain before every order (builder.ts).
 * - No SetAuthority, no Approve outside the withdraw flow, no CloseAccount, no durable-nonce instruction (none of those programs are allowed).
 *
 * What is NOT decoded (and why it is bounded anyway): the lamports Phoenix's program itself moves by CPI. realloc_trader and
 * register_trader make the taker pay account rent; their data carries no amount, so the rent is bounded by instruction COUNT (at most
 * one realloc for an order, one register) and reported as `rentCeilingLamports` to the user. The capabilities payload of
 * set_trader_capabilities_delegated (a capability list the onboarder grants the new trader account) is not decoded; that
 * instruction touches only Phoenix accounts and moves no funds. What Phoenix's on-chain program does with a valid instruction
 * (matching, margin, fees, liquidation) is trusted: that is the exchange itself.
 */

/** Ceiling for the rent of the isolated subaccount a realloc_trader or (first isolated order) register_trader may create (observed on mainnet: 280 bytes = 2_839_680 lamports). */
export const SUBACCOUNT_RENT_LAMPORTS = 4_000_000n;
/** Ceiling for registering the cross account (observed on mainnet: 128 positions = 5360 bytes = 38_196_480 lamports). */
export const REGISTER_RENT_LAMPORTS = 40_000_000n;
/** Ceiling for one associated token account creation. */
export const ATA_RENT_LAMPORTS = 2_500_000n;
export const DEFAULT_MAX_PRIORITY_LAMPORTS = 1_000_000n;
const SIGNATURE_FEE = 5_000n;
const MAX_CU = 1_400_000n;

export type MarketAccounts = { marketPubkey: string; splinePubkey: string };

export type Expect =
  | { kind: "register"; onboarder: string }
  | { kind: "deposit" | "withdraw"; amountRaw: bigint }
  | {
      kind: "order" | "close";
      market: MarketAccounts;
      side: "long" | "short";
      orderType: "market" | "limit";
      baseLots: bigint;
      reduceOnly: boolean;
      /** The exact price limit (ticks) we sent: market = worst price, limit = the limit price. */
      limitTicks: bigint;
      /** Collateral moved from the cross account into the isolated subaccount; null = no transfer is acceptable. */
      collateralRaw: bigint | null;
      /**
       * Which account the order trades: "isolated" (absent = isolated) = one isolated subaccount 1..63; "cross" = the taker's cross
       * account (subaccount 0), and then the transaction must be exactly the one Flight-wrapped order: no realloc, sync, collateral
       * transfer or sweep, and collateralRaw must be null.
       */
      marginMode?: "isolated" | "cross";
    }
  | { kind: "cancel"; subaccount: number; market: MarketAccounts };

export type OrderExpect = Extract<Expect, { kind: "order" | "close" }>;

export type InspectContext = {
  taker: string;
  expect: Expect;
  keys: Pick<ExchangeKeys, "perpAssetMap" | "globalTraderIndex" | "activeTraderBuffer" | "withdrawQueue">;
  maxPriorityLamports?: bigint;
  /** ChartRunner's Flight builder code; required to inspect an order or close. */
  builder?: { authority: string; feeCollector: string };
  /** Throws unless every address is a Phoenix-owned account (production: rpc.requirePhoenixOwned). Injected so unit tests need no network. */
  requireOwned: (addresses: readonly string[]) => Promise<void>;
};

export type Inspected = {
  messageHash: string;
  feePayer: string;
  signers: string[];
  /** Max network fee the taker pays (decoded priority fee + signature fees), lamports. */
  networkFeeLamports: number;
  /** Ceiling of the one-time rent the transaction may charge the taker, lamports. */
  rentCeilingLamports: number;
  /** The subaccount an order/close/cancel touches: 1..63 isolated, 0 for a cross-margin order or a cancel in the cross account. */
  subaccount: number | null;
  /** Decoded numbers, for the tests and the summary. */
  decoded: { collateralRaw?: bigint; amountRaw?: bigint; baseLots?: bigint; limitTicks?: bigint };
};

function fail(why: string): never {
  throw new PerpsError("inspection_failed", `transaction rejected: ${why}`);
}

const isZero = (sig: ReadonlyUint8Array | null | undefined) => !sig || sig.every((b) => b === 0);

function decode(base64: string) {
  try {
    const bytes = new Uint8Array(Buffer.from(base64, "base64"));
    const tx = getTransactionDecoder().decode(bytes);
    const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    return { tx, message };
  } catch {
    return fail("undecodable");
  }
}

export const messageHashOf = (messageBytes: ReadonlyUint8Array): string => createHash("sha256").update(messageBytes as Uint8Array).digest("hex");

/** Little-endian cursor over instruction data. Every read is bounds-checked: a short payload rejects the transaction. */
class Reader {
  at = 0;
  constructor(private readonly d: ArrayLike<number>) {}
  u8(): number {
    if (this.at >= this.d.length) return fail("instruction data too short");
    return this.d[this.at++]!;
  }
  u64(): bigint {
    if (this.at + 8 > this.d.length) return fail("instruction data too short");
    let v = 0n;
    for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(this.d[this.at + i]!);
    this.at += 8;
    return v;
  }
  skip(n: number): void {
    if (this.at + n > this.d.length) fail("instruction data too short");
    this.at += n;
  }
  /** Borsh Option<u64>: 0 = None, 1 = Some(u64). */
  optU64(): bigint | null {
    const tag = this.u8();
    if (tag === 0) return null;
    if (tag !== 1) return fail("malformed option");
    return this.u64();
  }
  get done(): boolean {
    return this.at === this.d.length;
  }
}

const SIDE = { long: 0, short: 1 } as const; // Phoenix Side: Bid = 0, Ask = 1
const FLAG_REDUCE_ONLY = 128;

export type Packet = {
  variant: number;
  side: number;
  priceTicks: bigint | null;
  baseLots: bigint;
  flags: number;
  cancelExisting: boolean;
  /** The remaining fields, for the exact-value check of locally built (cross) orders. Market only: numQuoteLots, minBase, minQuote. */
  numQuoteLots?: bigint | null;
  minBaseLotsToFill?: bigint;
  minQuoteLotsToFill?: bigint;
  selfTradeBehavior: number;
  matchLimit: bigint | null;
  clientOrderId: bigint;
};

/**
 * Order packets (Rise SDK src/primitives/OrderPacket/codec.ts, verified against Phoenix's own builder output):
 *  place_market_order = disc, 2 (ImmediateOrCancel), side u8, price Option<u64>, numBaseLots u64, numQuoteLots Option<u64>,
 *    minBaseLotsToFill u64, minQuoteLotsToFill u64, selfTradeBehavior u8, matchLimit Option<u64>, clientOrderId u128,
 *    lastValidSlot Option<u64>, orderFlags u8, cancelExisting bool
 *  place_limit_order  = disc, 1 (Limit), side u8, price u64, numBaseLots u64, selfTradeBehavior u8, matchLimit Option<u64>,
 *    clientOrderId u128, lastValidSlot Option<u64>, orderFlags u8, cancelExisting bool
 */
export function decodeOrderPacket(data: ArrayLike<number>, type: "market" | "limit"): Packet {
  const r = new Reader(data);
  r.skip(8);
  const variant = r.u8();
  if (variant !== (type === "market" ? 2 : 1)) fail("unexpected order packet kind");
  const side = r.u8();
  let priceTicks: bigint | null;
  let baseLots: bigint;
  const market: Pick<Packet, "numQuoteLots" | "minBaseLotsToFill" | "minQuoteLotsToFill"> = {};
  let selfTradeBehavior: number;
  if (type === "market") {
    priceTicks = r.optU64();
    baseLots = r.u64();
    market.numQuoteLots = r.optU64();
    market.minBaseLotsToFill = r.u64();
    market.minQuoteLotsToFill = r.u64();
    selfTradeBehavior = r.u8();
  } else {
    priceTicks = r.u64();
    baseLots = r.u64();
    selfTradeBehavior = r.u8();
  }
  const matchLimit = r.optU64();
  const lo = r.u64();
  const hi = r.u64();
  const lastValid = r.optU64();
  const flags = r.u8();
  const cancel = r.u8();
  if (!r.done) fail("order data has trailing bytes");
  if (lastValid !== null) fail("order has an expiry slot");
  if (cancel > 1) fail("malformed order data");
  return { variant, side, priceTicks, baseLots, flags, cancelExisting: cancel === 1, ...market, selfTradeBehavior, matchLimit, clientOrderId: (hi << 64n) | lo };
}

type Ix = { programAddressIndex: number; accountIndices?: readonly number[]; data?: ReadonlyUint8Array };

export async function inspectUnsigned(base64: string, ctx: InspectContext): Promise<Inspected> {
  const { tx, message } = decode(base64);
  const { taker, expect } = ctx;
  if (message.version !== 0) return fail("not a v0 transaction");
  if ((message.addressTableLookups ?? []).length > 0) fail("address lookup tables are not accepted");
  for (const sig of Object.values(tx.signatures)) if (!isZero(sig as Uint8Array | null)) fail("already signed");

  const keys = message.staticAccounts as readonly string[];
  const nSigners = message.header.numSignerAccounts;
  const signers = keys.slice(0, nSigners);
  if (signers[0] !== taker) fail("fee payer is not the taker");
  const onboarder = expect.kind === "register" ? expect.onboarder : null;
  if (onboarder) {
    if (signers.length !== 2 || signers[1] !== onboarder || onboarder === taker) fail("unexpected signer");
  } else if (signers.length !== 1) fail("unexpected signer");

  const instructions = message.instructions as readonly Ix[];
  const acct = (ix: Ix, n: number): string | undefined => {
    const i = ix.accountIndices?.[n];
    return i === undefined ? undefined : keys[i];
  };
  // Compiled v0 order: writable signers, read-only signers, writable non-signers, read-only non-signers.
  const writable = (i: number): boolean => (i < nSigners ? i < nSigners - message.header.numReadonlySignerAccounts : i < keys.length - message.header.numReadonlyNonSignerAccounts);
  const accounts = (ix: Ix): string[] => (ix.accountIndices ?? []).map((i) => keys[i] ?? fail("account index out of range"));
  const dataOf = (ix: Ix): ArrayLike<number> => (ix.data ?? new Uint8Array()) as Uint8Array;

  // ---- Compute budget: exactly one limit and one price, decoded and capped.
  let cuLimit: bigint | null = null;
  let cuPrice: bigint | null = null;
  for (const ix of instructions) {
    if (keys[ix.programAddressIndex] !== COMPUTE_BUDGET) continue;
    if (accounts(ix).length !== 0) fail("compute budget instruction with accounts");
    const d = dataOf(ix);
    if (d[0] === 2 && d.length === 5) {
      if (cuLimit !== null) fail("duplicate SetComputeUnitLimit");
      cuLimit = BigInt(d[1]!) | (BigInt(d[2]!) << 8n) | (BigInt(d[3]!) << 16n) | (BigInt(d[4]!) << 24n);
    } else if (d[0] === 3 && d.length === 9) {
      if (cuPrice !== null) fail("duplicate SetComputeUnitPrice");
      cuPrice = new Reader(Array.from(d).slice(1)).u64();
    } else fail("compute budget instruction not allowed");
  }
  // Registration is built exactly as Phoenix's onboarding example does, with no compute-budget instructions (no priority fee);
  // every other flow must carry both.
  if ((cuLimit === null) !== (cuPrice === null)) fail("incomplete compute budget");
  if (cuLimit === null && expect.kind !== "register") fail("missing compute budget");
  if (cuLimit !== null && (cuLimit > MAX_CU || cuLimit === 0n)) fail("compute unit limit out of range");
  const priority = cuLimit === null || cuPrice === null ? 0n : (cuLimit * cuPrice + 999_999n) / 1_000_000n;
  const networkFee = priority + SIGNATURE_FEE * BigInt(nSigners);
  if (networkFee > (ctx.maxPriorityLamports ?? DEFAULT_MAX_PRIORITY_LAMPORTS)) fail("network fee is above the allowed maximum");

  // ---- Accounts this transaction may touch.
  const own = await traderAccounts(taker); // address -> subaccount index
  const cross = [...own.entries()].find(([, i]) => i === 0)![0];
  const canonicalAta = await ata(taker, PHOENIX_CANONICAL_MINT);
  const usdcAta = await ata(taker, USDC_MINT);
  const gti = new Set(ctx.keys.globalTraderIndex);
  const atb = new Set(ctx.keys.activeTraderBuffer);
  const shared = new Set<string>([ctx.keys.perpAssetMap, ctx.keys.withdrawQueue, ...gti, ...atb]);
  const marketAccounts = "market" in expect ? [expect.market.marketPubkey, expect.market.splinePubkey] : [];
  const phoenixGlobals = new Set([PHOENIX_PROGRAM, PHOENIX_LOG_AUTHORITY, PHOENIX_GLOBAL_CONFIG]);

  const allowedPrograms = new Set([PHOENIX_PROGRAM, COMPUTE_BUDGET]);
  const orderFlow = expect.kind === "order" || expect.kind === "close";
  const orderExpect = expect.kind === "order" || expect.kind === "close" ? expect : null;
  const crossOrder = orderExpect?.marginMode === "cross";
  if (orderExpect && orderExpect.marginMode !== undefined && orderExpect.marginMode !== "isolated" && orderExpect.marginMode !== "cross") fail("unknown margin mode");
  if (crossOrder && orderExpect!.collateralRaw !== null) fail("a cross-margin order moves no collateral");
  if (orderFlow) {
    if (!ctx.builder) fail("the builder fee is not configured");
    allowedPrograms.add(FLIGHT_PROGRAM);
  }
  const globalState = orderFlow ? await flightGlobalState() : null;
  const builderState = ctx.builder ? await builderStateOf(ctx.builder.authority) : null;
  /** The inner Phoenix instruction of a Flight proxy, after the six Flight accounts are checked against the config. */
  const unwrapFlight = (outer: Ix): Ix => {
    const fa = accounts(outer);
    const d = dataOf(outer);
    if (!startsWith(d, FLIGHT_PROXY_DISCRIMINATOR) || d.length <= 8 || fa.length <= FLIGHT_HEADER_ACCOUNTS) fail("unrecognised Flight instruction");
    if (fa[1] !== PHOENIX_PROGRAM) fail("Flight proxy targets a different program");
    if (fa[2] !== ctx.builder!.authority) fail("order carries a different builder than ChartRunner's");
    if (fa[3] !== ctx.builder!.feeCollector) fail("builder fee is routed to a different account");
    if (fa[4] !== builderState) fail("builder state is not the configured builder's");
    if (fa[5] !== taker) fail("Flight proxy is for a different trader");
    if (fa[0] !== globalState) fail("Flight global state is not recognised");
    // Message-level roles of the header, as Phoenix's API returns them (recorded 2026-11-04): only the fee collector is writable.
    // The trader slot is the taker (the fee payer, so writable signer at message level); its per-instruction flag is not visible here.
    const ai = outer.accountIndices!;
    for (const n of [0, 1, 2, 4]) if (writable(ai[n]!)) fail("Flight proxy marks a read-only account writable");
    if (!writable(ai[3]!)) fail("Flight fee collector is not writable");
    return { programAddressIndex: outer.accountIndices![1]!, accountIndices: outer.accountIndices!.slice(FLIGHT_HEADER_ACCOUNTS), data: Uint8Array.from(Array.from(d).slice(8)) };
  };
  if (expect.kind === "deposit" || expect.kind === "withdraw") for (const p of [EMBER_PROGRAM, TOKEN_PROGRAM, ATA_PROGRAM]) allowedPrograms.add(p);

  const owned = ctx.requireOwned;
  const sharedUsed = new Set<string>();
  const money = expect.kind === "deposit" || expect.kind === "withdraw";
  const phoenixOnly = (a: string) => a === taker || own.has(a) || phoenixGlobals.has(a) || a === SYSTEM_PROGRAM || shared.has(a) || marketAccounts.includes(a) || a === onboarder || (money && (a === canonicalAta || a === PHOENIX_GLOBAL_VAULT || a === TOKEN_PROGRAM));

  const names: string[] = [];
  let rent = 0n;
  let childIndex: number | null = null;
  const note = (a: string | undefined, why: string): number => {
    const idx = a === undefined ? undefined : own.get(a);
    if (idx === undefined) return fail(why);
    return idx;
  };
  const child = (a: string | undefined): void => {
    const i = note(a, "account is not one of the taker's trader accounts");
    if (i < 1) fail("isolated account expected");
    if (crossOrder) fail("a cross-margin order must not touch an isolated subaccount");
    if (childIndex !== null && childIndex !== i) fail("transaction touches more than one isolated subaccount");
    childIndex = i;
  };
  const headerOk = (ix: Ix, signerAt: number | null) => {
    const a = accounts(ix);
    if (a[0] !== PHOENIX_PROGRAM || a[1] !== PHOENIX_LOG_AUTHORITY || a[2] !== PHOENIX_GLOBAL_CONFIG) fail("unexpected Phoenix accounts");
    for (let n = 0; n < a.length; n++) {
      if (!phoenixOnly(a[n]!)) fail("an account is not recognised");
      if (shared.has(a[n]!)) sharedUsed.add(a[n]!);
    }
    // Message-level signers are fixed above; per instruction the authority slot must be the taker (or the onboarder where allowed).
    if (signerAt !== null && a[signerAt] !== taker) fail("instruction is not authorised by the taker");
  };

  let orderSeen = 0;
  let collateral: bigint | null = null;
  let amount: bigint | null = null;
  let packet: Packet | null = null;
  let approveAmount: bigint | null = null;
  let emberAmount: bigint | null = null;

  for (const outer of instructions) {
    let ix = outer;
    let program = keys[outer.programAddressIndex];
    if (!program || !allowedPrograms.has(program)) return fail(`program not allowed (${program ?? "unknown"})`);
    const viaFlight = program === FLIGHT_PROGRAM;
    if (viaFlight) {
      ix = unwrapFlight(outer);
      program = PHOENIX_PROGRAM;
    }
    const data = dataOf(ix);
    const a = accounts(ix);

    if (program === COMPUTE_BUDGET) continue;

    const isOrder = startsWith(data, PHOENIX_IX.placeMarketOrder) || startsWith(data, PHOENIX_IX.placeLimitOrder);
    if (viaFlight && !isOrder) fail("Flight may wrap order instructions only");
    if (isOrder && !viaFlight && orderFlow) fail("order without ChartRunner's builder fee");

    if (program === PHOENIX_PROGRAM) {
      if (startsWith(data, PHOENIX_IX.reallocTrader)) {
        // [program, log, global, payer(S,W), authority, trader(W), system]: the taker pays the rent of ONE isolated subaccount.
        if (expect.kind !== "order" && expect.kind !== "close") fail("instruction not allowed here");
        if (data.length !== 8 || a.length !== 7) fail("malformed realloc");
        headerOk(ix, 3);
        if (a[4] !== taker || a[6] !== SYSTEM_PROGRAM) fail("malformed realloc");
        child(a[5]);
        rent += SUBACCOUNT_RENT_LAMPORTS;
        names.push("realloc");
      } else if (startsWith(data, PHOENIX_IX.syncParentToChild)) {
        if (expect.kind !== "order" && expect.kind !== "close") fail("instruction not allowed here");
        if (data.length !== 8 || a.length < 6) fail("malformed sync");
        headerOk(ix, null);
        if (a[3] !== taker || a[4] !== cross) fail("malformed sync");
        child(a[5]);
        names.push("sync");
      } else if (startsWith(data, PHOENIX_IX.transferCollateral)) {
        if (expect.kind !== "order") fail("instruction not allowed here");
        if (data.length !== 16 || a.length < 7) fail("malformed collateral transfer");
        headerOk(ix, 3);
        if (a[4] !== cross) fail("collateral does not come from the taker's cross account");
        child(a[5]);
        collateral = new Reader(Array.from(data).slice(8)).u64();
        names.push("transfer");
      } else if (startsWith(data, PHOENIX_IX.transferCollateralChildToParent) || startsWith(data, PHOENIX_IX.transferNativeSolFromChildToParent)) {
        if (expect.kind !== "order" && expect.kind !== "close") fail("instruction not allowed here");
        if (data.length !== 8 || a.length < 7) fail("malformed sweep");
        headerOk(ix, null);
        if (a[3] !== taker || a[5] !== cross) fail("sweep does not return to the taker's cross account");
        child(a[4]);
        names.push(startsWith(data, PHOENIX_IX.transferCollateralChildToParent) ? "sweep" : "sweepSol");
      } else if (isOrder) {
        if (expect.kind !== "order" && expect.kind !== "close") fail("instruction not allowed here");
        const type = startsWith(data, PHOENIX_IX.placeMarketOrder) ? "market" : "limit";
        if (type !== expect.orderType) fail("a different order type than requested");
        if (a.length !== 10) fail("malformed order");
        headerOk(ix, 3);
        if (crossOrder) {
          // Pinned to the taker's OWN cross account (the derived subaccount-0 PDA), never "any own account".
          if (a[4] !== cross) fail("cross-margin order targets a different account than the taker's cross account");
          childIndex = 0;
        } else child(a[4]);
        if (a[5] !== ctx.keys.perpAssetMap) fail("malformed order");
        // The order's arena slots are the exchange's own (Rise SDK PlaceMarketOrder/PlaceLimitOrder: GTI then ATB; Phoenix's isolated builder too).
        if (!gti.has(a[6]!) || !atb.has(a[7]!)) fail("order arena accounts are not the exchange's");
        if (a[8] !== expect.market.marketPubkey || a[9] !== expect.market.splinePubkey) fail("order is for a different market");
        packet = decodeOrderPacket(data, type);
        orderSeen += 1;
        names.push("order");
      } else if (startsWith(data, PHOENIX_IX.cancelAll)) {
        if (expect.kind !== "cancel") fail("instruction not allowed here");
        if (data.length !== 8) fail("malformed cancel");
        headerOk(ix, 3);
        if (a[3] !== taker || a[4] !== (await traderAccountOf(taker, expect.subaccount))) fail("cancel targets a different account");
        if (a.at(-2) !== expect.market.marketPubkey || a.at(-1) !== expect.market.splinePubkey) fail("cancel is for a different market");
        if (a[5] !== ctx.keys.perpAssetMap) fail("malformed cancel");
        childIndex = expect.subaccount;
        names.push("cancel");
      } else if (startsWith(data, PHOENIX_IX.depositFunds)) {
        if (expect.kind !== "deposit") fail("instruction not allowed here");
        if (data.length !== 16 || a.length < 9) fail("malformed deposit");
        headerOk(ix, 3);
        if (a[4] !== canonicalAta || a[5] !== cross || a[6] !== PHOENIX_GLOBAL_VAULT || a[7] !== TOKEN_PROGRAM) fail("deposit accounts are not the expected ones");
        if (a.slice(8).some((x) => !gti.has(x) && !atb.has(x))) fail("deposit accounts are not the expected ones");
        amount = new Reader(Array.from(data).slice(8)).u64();
        names.push("depositFunds");
      } else if (startsWith(data, PHOENIX_IX.withdrawFunds)) {
        if (expect.kind !== "withdraw") fail("instruction not allowed here");
        if (data.length !== 16 || a.length < 10) fail("malformed withdraw");
        headerOk(ix, 3);
        if (a[4] !== cross || a[5] !== ctx.keys.perpAssetMap || a[6] !== PHOENIX_GLOBAL_VAULT || a[7] !== canonicalAta || a[8] !== TOKEN_PROGRAM || a.at(-1) !== ctx.keys.withdrawQueue) fail("withdraw accounts are not the expected ones");
        amount = new Reader(Array.from(data).slice(8)).u64();
        names.push("withdrawFunds");
      } else if (startsWith(data, PHOENIX_IX.registerTrader) && expect.kind === "order" && !expect.reduceOnly) {
        // A trader's FIRST isolated order: Phoenix prepends register_trader for the isolated subaccount the order uses (measured
        // 04.12.2026 on mainnet for a fresh account: maxPositions 1, pdaIndex 0, subaccountIndex 1). Same layout as below; the account
        // must be one of the taker's own isolated subaccounts (index >= 1, the index in the data), paid and authorised by the taker.
        if (data.length !== 18 || a.length !== 7) fail("malformed registration");
        headerOk(ix, 3);
        if (a[4] !== taker || a[6] !== SYSTEM_PROGRAM) fail("registration is not for the taker's isolated subaccount");
        const maxPositions = new Reader(Array.from(data).slice(8)).u64();
        if (maxPositions !== 1n || data[16] !== 0) fail("unexpected subaccount registration parameters");
        const idx = own.get(a[5]!);
        if (idx === undefined || idx < 1 || data[17] !== idx) fail("registration is not for the taker's isolated subaccount");
        child(a[5]);
        rent += SUBACCOUNT_RENT_LAMPORTS;
        names.push("registerSubaccount");
      } else if (startsWith(data, PHOENIX_IX.registerTrader)) {
        if (expect.kind !== "register") fail("instruction not allowed here");
        // [program, log, global, payer(S,W), authority, trader(W), system]; data = disc, maxPositions u64, pdaIndex u8, subaccountIndex u8
        if (data.length !== 18 || a.length !== 7) fail("malformed registration");
        headerOk(ix, 3);
        if (a[4] !== taker || a[5] !== cross || a[6] !== SYSTEM_PROGRAM) fail("registration is not for the taker's cross account");
        const maxPositions = new Reader(Array.from(data).slice(8)).u64();
        if (maxPositions < 32n || maxPositions > 128n || data[16] !== 0 || data[17] !== 0) fail("unexpected registration parameters");
        rent += REGISTER_RENT_LAMPORTS;
        names.push("register");
      } else if (startsWith(data, PHOENIX_IX.setTraderCapabilitiesDelegated)) {
        if (expect.kind !== "register") fail("instruction not allowed here");
        // [program, log, global, onboarder(S), permission(W), trader(W), GTI.., ATB..]; the capability list is not decoded.
        if (a.length < 8) fail("malformed capabilities instruction");
        if (a[3] !== onboarder || a[5] !== cross) fail("capabilities instruction targets a different account");
        for (const x of [a[0]!, a[1]!, a[2]!]) if (!phoenixGlobals.has(x)) fail("unexpected Phoenix accounts");
        if (a.slice(6).some((x) => !gti.has(x) && !atb.has(x))) fail("capabilities instruction accounts are not the expected ones");
        sharedUsed.add(a[4]!); // the permission account: proven Phoenix-owned below
        names.push("capabilities");
      } else fail("Phoenix instruction not allowed");
    } else if (program === ATA_PROGRAM) {
      // CreateIdempotent: [payer(S,W), ata(W), owner, mint, system, token]
      if (data.length !== 1 || data[0] !== 1 || a.length !== 6) fail("associated token instruction not allowed");
      const mint = a[3];
      const want = mint === PHOENIX_CANONICAL_MINT ? canonicalAta : mint === USDC_MINT ? usdcAta : null;
      if (!want || a[0] !== taker || a[1] !== want || a[2] !== taker || a[4] !== SYSTEM_PROGRAM || a[5] !== TOKEN_PROGRAM) fail("associated token account for a foreign owner or mint");
      rent += ATA_RENT_LAMPORTS;
      names.push(mint === USDC_MINT ? "ataUsdc" : "ataCanonical");
    } else if (program === TOKEN_PROGRAM) {
      // The ONLY token instruction: the withdraw flow's Approve of the canonical token to Ember's state, for exactly the withdraw amount.
      if (expect.kind !== "withdraw" || data[0] !== 4 || data.length !== 9 || a.length !== 3) fail("token instruction not allowed");
      if (a[0] !== canonicalAta || a[1] !== EMBER_STATE || a[2] !== taker) fail("Approve is not the Ember withdraw approval");
      approveAmount = new Reader(Array.from(data).slice(1)).u64();
      names.push("approve");
    } else if (program === EMBER_PROGRAM) {
      const dep = startsWith(data, EMBER_IX.deposit);
      const wd = startsWith(data, EMBER_IX.withdraw);
      if (!(dep && expect.kind === "deposit") && !(wd && expect.kind === "withdraw")) fail("Ember instruction not allowed");
      // [owner(S), state, usdc mint, canonical mint(W), usdc ata(W), canonical ata(W), vault(W), token]
      const want = [taker, EMBER_STATE, USDC_MINT, PHOENIX_CANONICAL_MINT, usdcAta, canonicalAta, EMBER_VAULT, TOKEN_PROGRAM];
      if (a.length !== 8 || a.some((x, i) => x !== want[i])) fail("Ember accounts are not the expected ones");
      if (dep) {
        if (data.length !== 16) fail("malformed Ember deposit");
        emberAmount = new Reader(Array.from(data).slice(8)).u64();
        names.push("emberDeposit");
      } else {
        // Borsh Option<u64>::Some: disc, 1, u64.
        if (data.length !== 17 || data[8] !== 1) fail("malformed Ember withdraw");
        emberAmount = new Reader(Array.from(data).slice(9)).u64();
        names.push("emberWithdraw");
      }
    } else fail("program not allowed");
  }

  // ---- Shape of the whole transaction, per flow.
  const shape = names.join(">");
  const decoded: Inspected["decoded"] = {};
  switch (expect.kind) {
    case "register":
      if (shape !== "register>capabilities" && shape !== "capabilities") fail("unexpected instruction sequence");
      break;
    case "deposit":
      if (shape !== "ataCanonical>emberDeposit>depositFunds") fail("unexpected instruction sequence");
      if (amount !== expect.amountRaw || emberAmount !== expect.amountRaw) fail("deposit amount differs from the one shown");
      decoded.amountRaw = amount;
      break;
    case "withdraw":
      if (shape !== "ataCanonical>approve>ataUsdc>withdrawFunds>emberWithdraw") fail("unexpected instruction sequence");
      if (amount !== expect.amountRaw || emberAmount !== expect.amountRaw || approveAmount !== expect.amountRaw) fail("withdraw amount differs from the one shown");
      decoded.amountRaw = amount;
      break;
    case "cancel":
      if (shape !== "cancel") fail("unexpected instruction sequence");
      break;
    case "order":
    case "close": {
      if (orderSeen !== 1 || !packet) return fail("expected exactly one order instruction");
      if (crossOrder ? shape !== "order" : !/^(registerSubaccount>)?(realloc>)?(sync>)?(transfer>)?order(>sweep)?(>sweepSol)?$/.test(shape)) fail("unexpected instruction sequence");
      // An opening order carries no sweep: a child -> cross transfer after the open could take back margin the review showed.
      if (expect.kind === "order" && !expect.reduceOnly && /sweep/.test(shape)) fail("an opening order must not sweep collateral out of the position");
      const p = packet as Packet;
      if (p.side !== SIDE[expect.side]) fail("order is on the other side");
      if (p.baseLots !== expect.baseLots) fail("order size differs from the one shown");
      if (p.priceTicks === null || p.priceTicks !== expect.limitTicks) fail("order price limit differs from the one shown");
      const reduce = (p.flags & FLAG_REDUCE_ONLY) !== 0;
      if (p.flags & ~FLAG_REDUCE_ONLY) fail("unexpected order flags");
      if (reduce !== expect.reduceOnly) fail("reduce-only flag differs from the one shown");
      if (p.cancelExisting) fail("order cancels existing orders");
      // A cross order is built here (ix.ts encodeOrderPacket), so every remaining field must be exactly what we write: market = numQuoteLots
      // None, minBaseLotsToFill = size, minQuoteLotsToFill 1, self-trade Abort (0); limit = self-trade CancelProvide (1); both: no match
      // limit, client order id 0.
      if (crossOrder) {
        if (p.matchLimit !== null || p.clientOrderId !== 0n) fail("cross order carries unexpected order fields");
        if (expect.orderType === "market") {
          if (p.numQuoteLots !== null || p.minBaseLotsToFill !== p.baseLots || p.minQuoteLotsToFill !== 1n || p.selfTradeBehavior !== 0) fail("cross order carries unexpected order fields");
        } else if (p.selfTradeBehavior !== 1) fail("cross order carries unexpected order fields");
      }
      if (expect.collateralRaw === null) {
        if (collateral !== null) fail("unexpected collateral transfer");
      } else {
        if (collateral === null) fail("missing collateral transfer");
        if (collateral !== expect.collateralRaw) fail("collateral moved differs from the one shown");
        decoded.collateralRaw = collateral as bigint;
      }
      decoded.baseLots = p.baseLots;
      decoded.limitTicks = p.priceTicks;
      break;
    }
  }

  // Non-derivable accounts the instructions used must be Phoenix-owned (arenas, withdraw queue, permission) plus the market itself.
  const toCheck = [...sharedUsed, ...("market" in expect ? [expect.market.marketPubkey] : [])];
  await owned(toCheck);

  return {
    messageHash: messageHashOf(tx.messageBytes),
    feePayer: taker,
    signers,
    networkFeeLamports: Number(networkFee),
    rentCeilingLamports: Number(rent),
    subaccount: childIndex,
    decoded,
  };
}

async function traderAccountOf(taker: string, sub: number): Promise<string> {
  const m = await traderAccounts(taker);
  return [...m.entries()].find(([, i]) => i === sub)?.[0] ?? fail("unknown subaccount");
}

/**
 * The wallet-signed transaction must carry exactly the message we inspected, signed by the taker.
 * (The onboarder's slot of a registration stays empty: Phoenix fills it on submit.)
 */
export async function verifySigned(base64: string, expectedHash: string, taker: string): Promise<void> {
  try {
    await swapVerifySigned(base64, expectedHash, taker);
  } catch (e) {
    if (e instanceof SwapError) throw new PerpsError("inspection_failed", e.message);
    throw e;
  }
}

/**
 * What the wallet-signed transaction may differ by from the inspected one (#160 for perps, plan perps-wallet-lighthouse).
 * Phantom and Solflare append Lighthouse assertions and may change the compute budget when they sign on a real HTTPS
 * domain (measured 06.09. legacy, 07.11. production). Bytes equal: the plain path (verifySigned). Bytes different: the
 * transaction the server prepared is sent back by the client, and is trusted only because its message hashes to the
 * stored message_hash (sha256), i.e. it IS the inspected transaction. Both are compared on resolved accounts with the
 * swap's equivalent() (lib/swap/resolved.ts): same fee payer, same signers, same blockhash, every instruction of the
 * inspected transaction unchanged and in order, a compute budget within PERPS_MAX_PRIORITY_LAMPORTS, and Lighthouse
 * (pinned program) naming only accounts the inspected transaction names, with no signer but the taker. Only programs the
 * inspected transaction already runs are allowed for kept instructions. Lookup tables added by the wallet are refused
 * (perps transactions have none, and nothing here resolves one): fail closed. The taker's signature is checked over the
 * SIGNED message. Returns the description of the wallet's changes, or null when the bytes were identical.
 */
export async function verifySignedEquivalent(signedBase64: string, expectedHash: string, taker: string, preparedBase64: string | undefined, maxPriorityLamports: bigint | (() => bigint)): Promise<string | null> {
  const signed = decode(signedBase64);
  if (messageHashOf(signed.tx.messageBytes) === expectedHash) {
    await verifySigned(signedBase64, expectedHash, taker);
    return null;
  }
  // Not the same bytes, and nothing to compare with: today's refusal, with its description of the difference.
  if (preparedBase64 === undefined) {
    await verifySigned(signedBase64, expectedHash, taker);
    return fail("signed message differs from the inspected one");
  }
  const prepared = decode(preparedBase64);
  if (messageHashOf(prepared.tx.messageBytes) !== expectedHash) fail("the prepared transaction sent back is not the inspected one");
  if (prepared.message.version !== 0 || (prepared.message.addressTableLookups ?? []).length > 0) fail("the prepared transaction is not a v0 message without lookup tables");
  if (signed.message.version !== 0) fail(`signed message has version ${String(signed.message.version)}`);
  if ((signed.message.addressTableLookups ?? []).length > 0) fail("the wallet added address lookup tables, which this check does not resolve; sign with Backpack");
  let inspected: ReturnType<typeof fromCompiled>;
  let landed: ReturnType<typeof fromCompiled>;
  try {
    inspected = fromCompiled(prepared.message as never, undefined);
    landed = fromCompiled(signed.message as never, undefined);
  } catch {
    return fail("signed message cannot be read");
  }
  // Kept instructions may only run what the inspected transaction runs (equivalent() sorts Lighthouse out before this).
  const programs = new Set<string>([COMPUTE_BUDGET, ...inspected.ixs.map((ix) => ix.p)]);
  const cap = typeof maxPriorityLamports === "function" ? maxPriorityLamports() : maxPriorityLamports;
  const verdict = equivalent(inspected, landed, { programs, maxPriorityLamports: cap });
  if (!verdict.ok) {
    // What the wallet changed, never an address or an amount (describeDifference): for diagnosing a live refusal.
    console.warn(`[perps] wallet-edited transaction refused: ${verdict.reason}; ${verdict.edits}`);
    fail(`the wallet changed the transaction beyond what is allowed (${verdict.reason})`);
  }
  const sig = (signed.tx.signatures as Record<string, ReadonlyUint8Array | null>)[taker];
  if (isZero(sig)) fail("not signed by the taker");
  const key = await getPublicKeyFromAddress(taker as Address).catch(() => null);
  const ok = key ? await verifySignature(key, sig as never, signed.tx.messageBytes).catch(() => false) : false;
  if (!ok) fail("invalid taker signature");
  return verdict.edits;
}

/** What a UI may show about the kinds of instruction a flow contains. */
export const KIND_PROGRAMS: Record<PerpsKind, readonly string[]> = {
  register: [PHOENIX_PROGRAM],
  deposit: [PHOENIX_PROGRAM, EMBER_PROGRAM, TOKEN_PROGRAM, ATA_PROGRAM],
  withdraw: [PHOENIX_PROGRAM, EMBER_PROGRAM, TOKEN_PROGRAM, ATA_PROGRAM],
  order: [PHOENIX_PROGRAM],
  close: [PHOENIX_PROGRAM],
  cancel: [PHOENIX_PROGRAM],
};
