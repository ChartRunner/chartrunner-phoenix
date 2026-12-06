import { readFileSync } from "node:fs";
import { getAddressDecoder, getAddressEncoder, getBase58Decoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder, getTransactionDecoder, getTransactionEncoder } from "@solana/kit";
import { expect } from "vitest";
import { PerpsError } from "../types";
import { createHash, createPrivateKey, generateKeyPairSync, sign as nodeSign, type KeyObject } from "node:crypto";
import { builderStateOf, BUILDER_STATE_DISCRIMINATOR, flightGlobalState, traderAccount, FLIGHT_PROGRAM, FLIGHT_PROXY_DISCRIMINATOR, MARKET_DISCRIMINATOR, MARKET_PINS, PHOENIX_IX, PHOENIX_PROGRAM, PYTH_FEEDS, pythAccountOf, SYSTEM_PROGRAM, TOKEN_PROGRAM } from "../pins";
import type { Expect, InspectContext, OrderExpect } from "../inspect";
import type { ExchangeKeys, PhoenixIx, PhoenixMarket } from "../phoenix";
import { assemble, CU_MONEY, CU_ORDER, stripSweeps } from "../tx";

export const fixture = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}.json`, import.meta.url), "utf8"));

/** The wallet every recorded fixture was rewritten to (a fresh address whose private key was never stored). */
export const TAKER = "95or1bw4mkCnTx3QRnFXg6crAC958SQpexdGNzWR84Fr";
export const STRANGER = "8SvyzCcEmKAL8xKRCD5vYVPEj9crn9pTcTzjCPixnG6x";
export const USER_ID = "aaaaaaaa-0000-4000-8000-000000000001";
export const UNKNOWN_PROGRAM = "Stake11111111111111111111111111111111111111";
export const BLOCKHASH = "4NCYB3kRT8sCNodPNuCZo8VUh4xqpxfkuq5xV4tvSGWb";

export const KEYS: ExchangeKeys = fixture("keys");
export const MARKETS: PhoenixMarket[] = fixture("markets");
export const market = (symbol: string) => MARKETS.find((m) => m.symbol === symbol)!;
export const SOL = market("SOL");
export const POSITION: { symbol: string; subaccountIndex: number; lots: string } = fixture("position");

/** Phoenix's builder answer exactly as recorded (opens carry the child -> cross sweeps). */
export const rawIxsOf = (name: string): PhoenixIx[] => fixture(name).instructions;
const OPENS = new Set(["build_market_open", "build_market_short", "build_limit"]);
/** What the server hands to the inspector: the recorded answer, with the sweeps an opening order must not carry removed. */
export const ixsOf = (name: string): PhoenixIx[] => (OPENS.has(name) ? stripSweeps(rawIxsOf(name)) : rawIxsOf(name));

/** Build an unsigned transaction from instructions the way the server does. */
export function txOf(ixs: PhoenixIx[], over: { feePayer?: string; micro?: bigint; cu?: number | null } = {}): string {
  return assemble(over.feePayer ?? TAKER, ixs, { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000n }, over.micro ?? 20_000n, over.cu === undefined ? CU_ORDER : over.cu).base64;
}

export const MARKET_SOL = { marketPubkey: SOL.marketPubkey, splinePubkey: SOL.splinePubkey };

/** Expectations that match the recorded SOL market-open fixture. */
export const OPEN_EXPECT: OrderExpect = {
  kind: "order",
  market: MARKET_SOL,
  side: "long",
  orderType: "market",
  baseLots: 10n,
  reduceOnly: false,
  limitTicks: 12_200n,
  collateralRaw: 3_000_000n,
};

/** Expectations matching the recorded reduce-only close of the recorded isolated position. */
export const CLOSE_EXPECT_FOR = (): OrderExpect => {
  const m = market(POSITION.symbol);
  const lots = BigInt(POSITION.lots);
  return { kind: "close", market: { marketPubkey: m.marketPubkey, splinePubkey: m.splinePubkey }, side: lots > 0n ? "short" : "long", orderType: "market", baseLots: lots < 0n ? -lots : lots, reduceOnly: true, limitTicks: 100_000n, collateralRaw: null };
};

/** Test-only builder code (never a real address): what the server would read from PHOENIX_BUILDER_AUTHORITY / _FEE_COLLECTOR. */
export const BUILDER_AUTHORITY = "6Qv3pUq5mF3rXoG4tXk8mG1b2c7Yw9JrZ4eH5nT8aLdP";
export const BUILDER_COLLECTOR = await traderAccount(BUILDER_AUTHORITY, 0, 0); // the default when PHOENIX_BUILDER_FEE_COLLECTOR is unset
export const BUILDER_FEE_BPS = 5;
export const FLIGHT_GLOBAL_STATE = await flightGlobalState();
export const BUILDER = { authority: BUILDER_AUTHORITY, feeCollector: BUILDER_COLLECTOR };
export const BUILDER_ENV = { PERPS_BUILDER_FEE_BPS: String(BUILDER_FEE_BPS), PHOENIX_BUILDER_AUTHORITY: BUILDER_AUTHORITY, PHOENIX_BUILDER_FEE_COLLECTOR: BUILDER_COLLECTOR } as const;

/** A builder_state account as measured on mainnet 2026-11-02 (216 bytes): disc | authority | collector | version 1 | fee bps | zeros. Synthetic values. */
export function builderStateData(over: { authority?: string; collector?: string; version?: bigint; feeBps?: bigint; size?: number; disc?: Uint8Array } = {}): Buffer {
  const b = Buffer.alloc(over.size ?? 216);
  Buffer.from(over.disc ?? BUILDER_STATE_DISCRIMINATOR).copy(b, 0);
  Buffer.from(getAddressEncoder().encode((over.authority ?? BUILDER_AUTHORITY) as never)).copy(b, 8);
  Buffer.from(getAddressEncoder().encode((over.collector ?? BUILDER_COLLECTOR) as never)).copy(b, 40);
  b.writeBigUInt64LE(over.version ?? 1n, 72);
  b.writeBigUInt64LE(over.feeBps ?? BigInt(BUILDER_FEE_BPS), 80);
  return b;
}
export const BUILDER_STATE_OF_TEST_BUILDER = await builderStateOf(BUILDER_AUTHORITY);

/**
 * ChartRunner's FORMER Flight builder (registered 2026-11-04, 5 bps; public addresses). Since 2026-12-03 the configured builder is
 * FNPSXjS3WNkaHjwkeKNv3DF9xDbqsYriZJm7XTzbnZf9 (README "Builder in force"); these constants stay until the fixtures are re-recorded. The build_flight_* fixtures are Phoenix's answers
 * for it, recorded by record.mjs --flight; only the trader is scrubbed to TAKER, these three are kept as Phoenix returned them.
 */
export const REAL_BUILDER_AUTHORITY = "2vFtRdBS66cxpHFokBj48iQvSFZAZqnYwhioC3PFru6t";
export const REAL_BUILDER_COLLECTOR = "BUqkPUR9XpeWjPtZ6KBQG5nQ7P4LU4xrMXwJpDXWTGyq";
export const REAL_BUILDER = { authority: REAL_BUILDER_AUTHORITY, feeCollector: REAL_BUILDER_COLLECTOR };

export const isOrderIx = (i: PhoenixIx) => i.programId === PHOENIX_PROGRAM && (PHOENIX_IX.placeMarketOrder.every((b, n) => i.data[n] === b) || PHOENIX_IX.placeLimitOrder.every((b, n) => i.data[n] === b));

/**
 * What Flight's proxy_instruction does to an order (issue #198, Rise SDK layout): accounts 0 global_state, 1 Phoenix program,
 * 2 builder authority, 3 fee collector (W), 4 builder_state, 5 trader wallet, 6.. the inner accounts; data = discriminator + inner data.
 */
export function flightWrap(ix: PhoenixIx, over: { authority?: string; collector?: string; builderState?: string; trader?: string; globalState?: string } = {}): PhoenixIx {
  return {
    programId: FLIGHT_PROGRAM,
    keys: [
      { pubkey: over.globalState ?? FLIGHT_GLOBAL_STATE, isSigner: false, isWritable: false },
      { pubkey: PHOENIX_PROGRAM, isSigner: false, isWritable: false },
      { pubkey: over.authority ?? BUILDER_AUTHORITY, isSigner: false, isWritable: false },
      { pubkey: over.collector ?? BUILDER_COLLECTOR, isSigner: false, isWritable: true },
      { pubkey: over.builderState ?? BUILDER_STATE_OF_TEST_BUILDER, isSigner: false, isWritable: false },
      { pubkey: over.trader ?? ix.keys[3]!.pubkey, isSigner: false, isWritable: false },
      ...ix.keys,
    ],
    data: [...FLIGHT_PROXY_DISCRIMINATOR, ...ix.data],
  };
}

/** `ixs` with every order instruction wrapped in the Flight proxy, as Phoenix's API answers when the two flight fields are sent. */
export const flightWrapOrders = (ixs: PhoenixIx[], over: Parameters<typeof flightWrap>[1] = {}): PhoenixIx[] => ixs.map((i) => (isOrderIx(i) ? flightWrap(i, over) : i));

export const ctx = (expect: Expect, over: Partial<InspectContext> = {}): InspectContext => ({
  taker: TAKER,
  expect,
  builder: BUILDER,
  keys: KEYS,
  requireOwned: async () => undefined,
  ...over,
});

/** Run `p` and expect a PerpsError (default inspection_failed) whose message matches. */
export async function rejects(p: Promise<unknown>, re: RegExp, code = "inspection_failed"): Promise<void> {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(PerpsError);
  expect((e as PerpsError).code).toBe(code);
  expect((e as PerpsError).message).toMatch(re);
}

/** Decode a base64 transaction, let `fn` edit the compiled message, re-encode it (unsigned). */
type Editable = { instructions: { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[]; staticAccounts: string[]; addressTableLookups?: unknown[]; version: number };
export function mutateTx(base64: string, fn: (m: Editable) => void): string {
  const tx = getTransactionDecoder().decode(new Uint8Array(Buffer.from(base64, "base64")));
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as never as Editable & { header: { numSignerAccounts: number } };
  const copy = { ...message, instructions: message.instructions.map((i) => ({ ...i })), staticAccounts: [...message.staticAccounts] } as Editable & { header: { numSignerAccounts: number } };
  fn(copy);
  const messageBytes = new Uint8Array(getCompiledTransactionMessageEncoder().encode(copy as never));
  const signatures: Record<string, Uint8Array | null> = {};
  for (const k of copy.staticAccounts.slice(0, copy.header.numSignerAccounts)) signatures[k] = null;
  return Buffer.from(getTransactionEncoder().encode({ messageBytes, signatures } as never)).toString("base64");
}

/** Edit one recorded instruction (by index) before assembling. */
export const edited = (name: string, fn: (ixs: PhoenixIx[]) => void): PhoenixIx[] => {
  const ixs = structuredClone(ixsOf(name));
  fn(ixs);
  return ixs;
};

export const indexOfIx = (ixs: PhoenixIx[], disc: Uint8Array) => ixs.findIndex((i) => disc.every((b, n) => i.data[n] === b));
export const IX = PHOENIX_IX;
export { CU_MONEY, CU_ORDER };
export { SYSTEM_PROGRAM, TOKEN_PROGRAM };

export const sha256Hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** Test-only ed25519 identity (a stand-in for the user's wallet). */
export function testWallet(): { address: string; privateKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x as string;
  const address = getAddressDecoder().decode(new Uint8Array(Buffer.from(x, "base64url")));
  return { address, privateKey: createPrivateKey(privateKey.export({ format: "pem", type: "pkcs8" }) as string) };
}
export const walletSign = (w: { privateKey: KeyObject }, message: Uint8Array) => new Uint8Array(nodeSign(null, message, w.privateKey));

export const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

// ---- Phoenix builder stand-in: the recorded answers, rewritten to what the request asked for ----

const setU64 = (data: number[], at: number, v: bigint) => {
  for (let i = 0; i < 8; i++) data[at + i] = Number((v >> BigInt(8 * i)) & 0xffn);
};

export type BuilderRequest = { authority: string; symbol: string; side: "bid" | "ask"; numBaseLots: number; isReduceOnly?: boolean; transferAmount?: number; maxPriceInTicks?: number; priceInTicks?: number; flightBuilderAuthority?: string; flightFeeCollectorTrader?: string };

/**
 * What Phoenix's builder would answer for `req`: the recorded SOL instructions (market or limit), or the recorded close of the
 * recorded position, with the side, size, price limit, reduce-only flag and collateral transfer rewritten. The
 * instruction/account structure is untouched.
 */
export function builderAnswer(type: "market" | "limit", req: BuilderRequest): { instructions: PhoenixIx[]; estimatedLiquidationPriceUsd: number } {
  // Phoenix wraps the order in Flight's proxy only when both flight fields are present (issue #198; not yet measured against the live API).
  const answer = plainAnswer(type, req);
  if (!req.flightBuilderAuthority) return answer;
  return { ...answer, instructions: flightWrapOrders(answer.instructions, { authority: req.flightBuilderAuthority, collector: req.flightFeeCollectorTrader, builderState: req.flightBuilderAuthority === BUILDER_AUTHORITY ? BUILDER_STATE_OF_TEST_BUILDER : undefined }) };
}

function plainAnswer(type: "market" | "limit", req: BuilderRequest): { instructions: PhoenixIx[]; estimatedLiquidationPriceUsd: number } {
  const src = req.symbol === POSITION.symbol && req.isReduceOnly ? "build_close" : type === "market" ? "build_market_open" : "build_limit";
  let ixs = structuredClone(rawIxsOf(src));
  const order = ixs.find((i) => IX.placeMarketOrder.every((b, n) => i.data[n] === b) || IX.placeLimitOrder.every((b, n) => i.data[n] === b))!;
  const isMarket = order.data[8] === 2;
  order.data[9] = req.side === "bid" ? 0 : 1;
  const price = BigInt(req.maxPriceInTicks ?? req.priceInTicks ?? 0);
  if (isMarket) {
    setU64(order.data, 11, price);
    setU64(order.data, 19, BigInt(req.numBaseLots));
    setU64(order.data, 28, BigInt(req.numBaseLots));
  } else {
    setU64(order.data, 10, price);
    setU64(order.data, 18, BigInt(req.numBaseLots));
  }
  order.data[order.data.length - 2] = req.isReduceOnly ? 128 : 0;
  const transfer = ixs.findIndex((i) => IX.transferCollateral.every((b, n) => i.data[n] === b));
  if (transfer >= 0) {
    if (req.transferAmount === undefined) ixs = ixs.filter((_, n) => n !== transfer);
    else setU64(ixs[transfer]!.data, 8, BigInt(req.transferAmount));
  }
  return { instructions: ixs, estimatedLiquidationPriceUsd: 93.5 };
}

/** An unsigned and a wallet-signed transaction for `wallet` (it is the fee payer), plus its message hash and signature. */
export async function signedTx(wallet: { address: string; privateKey: KeyObject }, ixs: PhoenixIx[]): Promise<{ unsigned: string; signed: string; hash: string; signature: string }> {
  const unsigned = assemble(wallet.address, ixs, { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000n }, 20_000n, CU_MONEY).base64;
  const tx = getTransactionDecoder().decode(new Uint8Array(Buffer.from(unsigned, "base64")));
  const sig = walletSign(wallet, tx.messageBytes as unknown as Uint8Array);
  const signed = Buffer.from(getTransactionEncoder().encode({ messageBytes: tx.messageBytes, signatures: { [wallet.address]: sig } } as never)).toString("base64");
  return { unsigned, signed, hash: sha256Hex(tx.messageBytes as unknown as Uint8Array), signature: getBase58Decoder().decode(sig) };
}

// ---- on-chain account stand-ins (layouts as read from mainnet, see pins.ts / onchain.ts) ----

/** The first 64 bytes of a Phoenix market account: discriminator, decimals at 9, asset id at 32, symbol at 40, tick size at 56. */
export function marketAccountData(symbol: string, over: { symbol?: string; tickSize?: number; decimals?: number } = {}): Buffer {
  const pin = MARKET_PINS[symbol]!;
  const b = Buffer.alloc(64);
  Buffer.from(MARKET_DISCRIMINATOR).copy(b, 0);
  b[8] = 1;
  b[9] = over.decimals ?? pin.baseLotsDecimals;
  b.writeBigUInt64LE(BigInt(pin.assetId), 32);
  b.write(over.symbol ?? symbol, 40, "ascii");
  b.writeBigUInt64LE(BigInt(over.tickSize ?? pin.tickSize), 56);
  return b;
}

/** A Pyth PriceUpdateV2 account (price in USD, exponent -8). */
export function pythAccountData(symbol: string, price: number, publishTime: number, over: { verification?: number; feed?: string; conf?: number } = {}): Buffer {
  const b = Buffer.alloc(134);
  b[40] = over.verification ?? 1;
  Buffer.from(over.feed ?? PYTH_FEEDS[symbol]!, "hex").copy(b, 41);
  b.writeBigInt64LE(BigInt(Math.round(price * 1e8)), 73);
  b.writeBigUInt64LE(over.conf === undefined ? 1_000_000n : BigInt(Math.round(over.conf * 1e8)), 81);
  b.writeInt32LE(-8, 89);
  b.writeBigInt64LE(BigInt(publishTime), 93);
  return b;
}

/** Trader account stand-in: collateral (i64) at byte 88 of a 320-byte account. */
export function traderAccountData(collateralRaw: bigint): Buffer {
  const b = Buffer.alloc(320);
  b.writeBigInt64LE(collateralRaw, 88);
  return b;
}

export const MARKET_SYMBOL_BY_ADDRESS = new Map(Object.entries(MARKET_PINS).map(([symbol, p]) => [p.market, symbol]));
export const PYTH_SYMBOL_BY_ADDRESS = new Map<string, string>(await Promise.all(Object.entries(PYTH_FEEDS).map(async ([symbol, feed]) => [await pythAccountOf(feed), symbol] as [string, string])));

// ---- Hawkeye return data stand-ins (layout: rise 0.7.9 src/hawkeye.ts, pinned in ../hawkeye.ts and checked against the SDK in hawkeye.test.ts) ----

const returnMagic = (label: string) => createHash("sha256").update(`return:${label}`).digest().subarray(0, 8);
const TIERS = ["safe", "at_risk", "cancellable", "liquidatable", "backstop_liquidatable", "high_risk"];

/** A version-1 view_margin answer (112 bytes); amounts in quote lots (micro-USD). */
export function hawkeyeMarginData(o: { collateral: bigint; free: bigint; withdrawable?: bigint; effective?: bigint; initial?: bigint; maintenance?: bigint; tier?: string; upnl?: bigint }): Buffer {
  const b = Buffer.alloc(112);
  returnMagic("phoenix_hawkeye_margin").copy(b, 0);
  b.writeUInt16LE(1, 8);
  b.writeUInt16LE(1, 10);
  b[12] = 0;
  b[13] = TIERS.indexOf(o.tier ?? "safe");
  b.writeBigInt64LE(o.collateral, 16);
  b.writeBigInt64LE(o.effective ?? o.collateral, 24);
  b.writeBigInt64LE(o.free, 32);
  b.writeBigUInt64LE(o.withdrawable ?? (o.free > 0n ? o.free : 0n), 40);
  b.writeBigUInt64LE(o.initial ?? 0n, 48);
  b.writeBigUInt64LE(o.maintenance ?? 0n, 56);
  b.writeBigInt64LE(o.upnl ?? 0n, 88);
  return b;
}

/** A version-1 view_liquidation_price answer (56 bytes). */
export function hawkeyeLiquidationData(o: { assetId: number; priceTicks: bigint; side?: "long" | "short" | "flat"; status?: "found" | "no_position" }): Buffer {
  const b = Buffer.alloc(56);
  returnMagic("phoenix_hawkeye_liquidation_price").copy(b, 0);
  b.writeUInt32LE(o.assetId, 8);
  b.writeUInt16LE(1, 12);
  b[14] = ["no_position", "found"].indexOf(o.status ?? "found");
  b[15] = ["flat", "long", "short"].indexOf(o.side ?? "long");
  b.writeBigUInt64LE(o.priceTicks, 16);
  return b;
}
