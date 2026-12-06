import { createHash } from "node:crypto";
import { getAddressDecoder, getBase58Decoder, getAddressEncoder, getCompiledTransactionMessageDecoder, getProgramDerivedAddress, getPublicKeyFromAddress, getTransactionDecoder, verifySignature, type Address, type ReadonlyUint8Array } from "@solana/kit";
import { decodeJupiterRoute, isSetTokenLedger } from "./jupiterIx";
import { MINT_SOL } from "./jupiter";
import { SwapError } from "./types";

/**
 * Pre-sign inspection of the unsigned transaction Jupiter returned, ported from the v1 tx worker
 * (rules, not code). A transaction that fails here is never handed to a wallet. The server only
 * READS transactions: signing is the wallet's job.
 *
 * What is checked: unsigned, fee payer, exact signer set, program allowlist, the compute budget (decoded
 * priority fee is capped and returned), every SOL transfer (destination and one lamport budget), the token
 * instructions that could move the user's authority, and the Jupiter route instruction itself (decoded
 * per the Jupiter v6 IDL: source account and mint, destination account and mint, quoted out, slippage, min-out,
 * platform fee). The inner CPI
 * calls a DEX program makes are not visible in the transaction and are NOT verified here; the user's bound
 * is the decoded route instruction (min out) and the SOL moved from the taker, both capped below.
 */

const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const SYSTEM = "11111111111111111111111111111111";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const JUPITER_V6 = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
/** Jupiter Referral program: referral token accounts are PDAs ["referral_ata", referralAccount, mint]. */
const REFERRAL_PROGRAM = "REFER4ZgmyYx9c6He5XfaTMiGfdLwRnkV4RPp9t9iF3";
/**
 * Lighthouse, the assertion program wallets (Phantom, Solflare) append guard instructions for. NOT in BASE_PROGRAMS: it is
 * only named here so a rejection can say what a wallet added. Address as listed in the x402 SVM spec
 * (specs/schemes/exact/scheme_exact_svm.md) and the Lighthouse repo (Jac0xb/lighthouse); the swap equivalence pins the
 * same address (lib/swap/resolved.ts).
 */
const LIGHTHOUSE = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95";

/** The only programs that may appear. No operator extension point: an unreviewed program must never get signer privilege. */
export const BASE_PROGRAMS: ReadonlySet<string> = new Set([COMPUTE_BUDGET, SYSTEM, TOKEN, TOKEN_2022, ATA, JUPITER_V6]);

/** SOL (lamports) the taker may spend beyond the swap input on account rent (about two token accounts). */
export const RENT_ALLOWANCE_LAMPORTS = 5_000_000n;
/** Ceiling for the rent an ATA creation funded by the taker may cost (a token-2022 account with extensions is a bit above 2_039_280). */
export const ATA_RENT_LAMPORTS = 2_500_000n;
export const DEFAULT_MAX_PRIORITY_LAMPORTS = 5_000_000n;
/** Base signature fee per signature. */
const SIGNATURE_FEE = 5_000n;
const DEFAULT_CU_PER_IX = 200_000n;
const MAX_CU = 1_400_000n;
/**
 * Jupiter's own platform fee when no referral fee is configured. Jupiter's fee table (dev.jup.ag Swap V2 "Order &
 * Execute" > Fees): 0 bps (Jupiter-token buys, pegged pairs), 2 (SOL-stable), 5 (LST-stable), 10 (everything
 * else), 50 (tokens younger than 24 h). Observed live 2026-10-02: 2 bps on SOL<->USDC, charged as the
 * instruction's platform_fee_bps to the ATA (in feeMint) of a Jupiter-owned wallet. We accept up to 10 bps and
 * so refuse the 50 bps new-token tier. With a referral fee Jupiter takes its share out of OURS ("no separate
 * platform fee when referral is active"), so the decoded bps must then equal the configured bps exactly.
 */
export const JUPITER_FEE_ALLOWANCE_BPS = 10;

export type InspectContext = {
  taker: string;
  inputMint: string;
  outputMint: string;
  inAmountRaw: bigint;
  /** Contents of the address lookup tables the message references, keyed by table address (see lookupTableAddresses). */
  lookupTables?: Readonly<Record<string, readonly string[]>>;
  /** What the server already checked and will show the user; the decoded instruction must agree. */
  quote: { outAmountRaw: bigint; minOutRaw: bigint; slippageBps: number; feeBps: number; feeMint?: string };
  config: {
    feeBps: number;
    referralAccount: string | null;
    maxPriorityLamports?: bigint;
    /** Wallets that own Jupiter's own platform-fee token accounts (pinned by the operator, SWAP_JUPITER_FEE_OWNERS). Empty: any Jupiter fee is refused. */
    jupiterFeeOwners?: readonly string[];
    /** Operator attestation that in the *_v2 route instructions the platform fee account is the first account after the named ones (SWAP_ALLOW_V2_FEE). */
    allowV2Fee?: boolean;
  };
};

export type Inspected = {
  messageHash: string;
  feePayer: string;
  signers: string[];
  /** Max network fee the taker pays (base signature fees + decoded priority fee); 0 when a sponsor pays. */
  networkFeeLamports: number;
  /** platform_fee_bps decoded from the Jupiter route instruction: the fee actually charged. */
  platformFeeBps: number;
  /** The token account the fee goes to and the mint it is taken in, as validated above; null when no fee is charged. */
  platformFeeAccount: string | null;
  platformFeeMint: string | null;
  /**
   * sha256 of the accounts the lookup tables resolved to, as the inspector checked them (loadedAddressesHash). The
   * post-land chain check compares it with the landed transaction's meta.loadedAddresses (lib/swap/chain.ts).
   */
  loadedHash: string;
};

/**
 * One hash for the accounts a v0 message loads from its lookup tables: writable first, then readonly, each in the
 * order of the message's table lookups (the order the runtime reports in meta.loadedAddresses). An index the tables
 * did not cover hashes as "", so it can never match a real address.
 */
export const loadedAddressesHash = (writable: readonly (string | undefined)[], readonly: readonly (string | undefined)[]): string =>
  createHash("sha256").update(JSON.stringify({ w: writable.map((a) => a ?? ""), r: readonly.map((a) => a ?? "") })).digest("hex");

const MAX_REASON = 1_000;
const fail = (why: string): never => {
  throw new SwapError("inspection_failed", `transaction rejected: ${why}`);
};

const isZero = (sig: ReadonlyUint8Array | null | undefined) => !sig || sig.every((b) => b === 0);
const view = (d: ReadonlyUint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);
const u32 = (d: ReadonlyUint8Array, at = 0) => (d.length >= at + 4 ? view(d).getUint32(at, true) : -1);
const u64 = (d: ReadonlyUint8Array, at: number) => (d.length >= at + 8 ? view(d).getBigUint64(at, true) : -1n);

/** Decode a base64 transaction and its compiled message (legacy or v0). Undecodable -> inspection_failed. */
export function decode(base64: string) {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(Buffer.from(base64, "base64"));
    const tx = getTransactionDecoder().decode(bytes);
    const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    return { tx, message };
  } catch {
    return fail("undecodable");
  }
}

/** A legacy or v0 message (the only versions an inspector accepts; callers narrow on `version` first). */
type Message = Extract<ReturnType<typeof decode>["message"], { version: "legacy" | 0 }>;

/**
 * Every account an instruction can name: the static keys, then the lookup-table accounts (writable first, then
 * readonly, each in the order of the message's table lookups), plus their loadedAddressesHash. An index a table did not
 * cover resolves to undefined (never a real address). Shared by the swap and the limit-order inspectors (lib/trigger).
 */
export function resolveAccounts(message: Message, lookupTables: Readonly<Record<string, readonly string[]>> | undefined): { keys: (string | undefined)[]; loadedHash: string } {
  const keys: (string | undefined)[] = [...(message.staticAccounts as readonly string[])];
  const lookups = message.version === 0 ? (message.addressTableLookups ?? []) : [];
  const resolved = (pick: "writableIndexes" | "readonlyIndexes"): (string | undefined)[] => {
    const out: (string | undefined)[] = [];
    for (const l of lookups) {
      const table = lookupTables?.[l.lookupTableAddress as string];
      for (const i of l[pick]) out.push(table?.[i]);
    }
    keys.push(...out);
    return out;
  };
  const loadedHash = loadedAddressesHash(resolved("writableIndexes"), resolved("readonlyIndexes"));
  return { keys, loadedHash };
}

/**
 * The compute budget decoded and priced at its worst case: priority fee (limit x price, rounded up; without a limit
 * 200k CU per non-budget instruction, at most 1.4M) plus the base fee of every signature. Duplicate or malformed budget
 * instructions and anything above `maxPriority` -> inspection_failed. Shared by the swap and limit-order inspectors.
 */
export function networkFeeCeiling(message: Message, maxPriority: bigint): bigint {
  const staticKeys = message.staticAccounts as readonly string[];
  let cuLimit: bigint | null = null;
  let cuPriceMicro: bigint | null = null;
  let nonBudget = 0n;
  for (const ix of message.instructions) {
    const program = staticKeys[ix.programAddressIndex];
    if (program !== COMPUTE_BUDGET) {
      nonBudget += 1n;
      continue;
    }
    const data = (ix.data ?? new Uint8Array()) as Uint8Array;
    const tag = data[0];
    if (tag === 2) {
      if (data.length !== 5) fail("malformed SetComputeUnitLimit");
      if (cuLimit !== null) fail("duplicate SetComputeUnitLimit");
      cuLimit = BigInt(u32(data, 1));
    } else if (tag === 3) {
      if (data.length !== 9) fail("malformed SetComputeUnitPrice");
      if (cuPriceMicro !== null) fail("duplicate SetComputeUnitPrice");
      cuPriceMicro = u64(data, 1);
    } else if (tag === 1 || tag === 4) {
      if (data.length !== 5) fail("malformed compute budget instruction");
    } else fail("unknown compute budget instruction");
  }
  const effectiveLimit = cuLimit ?? (nonBudget * DEFAULT_CU_PER_IX > MAX_CU ? MAX_CU : nonBudget * DEFAULT_CU_PER_IX);
  const priorityFee = (effectiveLimit * (cuPriceMicro ?? 0n) + 999_999n) / 1_000_000n;
  const maxFee = priorityFee + SIGNATURE_FEE * BigInt(message.header.numSignerAccounts);
  if (maxFee > maxPriority) fail("network fee is above the allowed maximum");
  return maxFee;
}

export const messageHashOf = (messageBytes: ReadonlyUint8Array): string => createHash("sha256").update(messageBytes as Uint8Array).digest("hex");

/** Address lookup tables a transaction references (so the caller can fetch them before inspecting). Empty when undecodable. */
export function lookupTableAddresses(base64: string): string[] {
  try {
    const { message } = decode(base64);
    return message.version !== 0 ? [] : (message.addressTableLookups ?? []).map((l) => l.lookupTableAddress as string);
  } catch {
    return [];
  }
}

const enc = getAddressEncoder();
/** Associated token account of `owner` for `mint` under `tokenProgram`. */
export async function ataAddress(owner: string, mint: string, tokenProgram: string = TOKEN): Promise<string> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: ATA as Address,
    seeds: [enc.encode(owner as Address), enc.encode(tokenProgram as Address), enc.encode(mint as Address)],
  });
  return pda;
}

/**
 * Token accounts that may receive our referral fee for `mint`. Source: TeamRaccoons/referral SDK
 * (packages/sdk/src/referral.ts): the v1 account is the PDA ["referral_ata", referralAccount, mint] under the
 * referral program; the v2 account is the plain associated token account of the referral account (either token program).
 */
export async function referralFeeAccounts(referralAccount: string, mint: string): Promise<string[]> {
  return [await referralTokenAccount(referralAccount, mint), await ataAddress(referralAccount, mint, TOKEN), await ataAddress(referralAccount, mint, TOKEN_2022)];
}

/** Referral program v1 token account for a fee taken in `mint` (seeds "referral_ata"). */
export async function referralTokenAccount(referralAccount: string, mint: string): Promise<string> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: REFERRAL_PROGRAM as Address,
    seeds: [new TextEncoder().encode("referral_ata"), enc.encode(referralAccount as Address), enc.encode(mint as Address)],
  });
  return pda;
}

/** min out the router enforces: floor(quotedOut * (10000 - slippageBps) / 10000). */
export const minOutOf = (quotedOut: bigint, slippageBps: number): bigint => (quotedOut * BigInt(10_000 - slippageBps)) / 10_000n;

export async function inspectUnsigned(base64: string, ctx: InspectContext): Promise<Inspected> {
  const { tx, message } = decode(base64);
  if (message.version !== 0) return fail("not a v0 transaction");

  // Unsigned: any signature byte means someone already signed something we have not seen.
  for (const sig of Object.values(tx.signatures)) if (!isZero(sig as Uint8Array | null)) fail("already signed");

  const staticKeys = message.staticAccounts as readonly string[];
  const signers = staticKeys.slice(0, message.header.numSignerAccounts);
  const feePayer = signers[0];
  if (!feePayer || !signers.includes(ctx.taker)) return fail("taker is not a signer");

  // Gasless (sponsored) orders are not supported: the taker pays the fee and is the only signer.
  if (feePayer !== ctx.taker) fail("fee payer is not the taker");
  if (signers.length !== 1) fail("unexpected signer");
  const allowedSigners = new Set(signers);

  // Full account list: static keys, then the lookup-table accounts (writable first, then readonly).
  const { keys, loadedHash } = resolveAccounts(message, ctx.lookupTables);

  const instructions = message.instructions;
  const accountOf = (ix: (typeof instructions)[number], n: number): string | undefined => {
    const i = ix.accountIndices?.[n];
    return i === undefined ? undefined : keys[i];
  };

  // ---- Compute budget: decode, reject duplicates, price the worst case.
  const maxFee = networkFeeCeiling(message, ctx.config.maxPriorityLamports ?? DEFAULT_MAX_PRIORITY_LAMPORTS);
  const takerFee = feePayer === ctx.taker ? maxFee : 0n;

  // ---- Accounts the taker legitimately funds or pays into.
  const wsolAta = await ataAddress(ctx.taker, MINT_SOL, TOKEN);
  const createdAccounts = new Set<string>();
  for (const ix of instructions) {
    if (staticKeys[ix.programAddressIndex] !== ATA) continue;
    const created = accountOf(ix, 1);
    if (created) createdAccounts.add(created);
  }

  // ---- One lamport budget for everything that leaves the taker: transfers + account rent + network fee.
  const solInput = ctx.inputMint === MINT_SOL ? ctx.inAmountRaw : 0n;
  // The decoded network fee is part of what leaves the taker, so it sits on both sides: a fee never widens
  // the room for transfers or rent, and transfers or rent never hide behind the fee ceiling.
  const solCap = solInput + RENT_ALLOWANCE_LAMPORTS + takerFee;
  let spent = takerFee;
  const spend = (lamports: bigint, why: string) => {
    spent += lamports;
    if (spent > solCap) fail(why);
  };

  let routes = 0;
  let fee: RouteFee = { bps: 0, account: null, mint: null };
  for (const ix of instructions) {
    const program = staticKeys[ix.programAddressIndex];
    if (!program || !BASE_PROGRAMS.has(program)) return fail(`program not allowed (${program ?? "unknown"})`);
    const data = (ix.data ?? new Uint8Array()) as Uint8Array;
    const acct = (n: number): string | undefined => accountOf(ix, n);

    if (program === COMPUTE_BUDGET) {
      // decoded above
    } else if (program === SYSTEM) {
      // Only Transfer. Assign/Allocate/CreateAccount/nonce/withdraw instructions are never expected.
      if (u32(data) !== 2 || data.length !== 12) fail("system instruction not allowed");
      const from = acct(0);
      if (!from || !allowedSigners.has(from)) fail("SOL transfer from a foreign account");
      if (from === ctx.taker) {
        const to = acct(1);
        if (!to || (to !== wsolAta && !createdAccounts.has(to))) fail("SOL transfer to an account that is not the taker's wrapped SOL account");
        spend(u64(data, 4), "SOL transfers exceed the swap input");
      }
    } else if (program === TOKEN || program === TOKEN_2022) {
      const tag = data[0];
      if (tag === 6) fail("SetAuthority");
      else if (tag === 4 || tag === 13) fail("Approve");
      else if (tag === 9) {
        // CloseAccount returns rent and any wSOL to the taker: both destination and authority must be the taker.
        if (acct(1) !== ctx.taker || acct(2) !== ctx.taker) fail("CloseAccount to or by a foreign account");
      } else if (tag === 17 || tag === 22) {
        // SyncNative / InitializeImmutableOwner: no authority or funds change.
      } else if (tag === 18 || tag === 16) {
        // InitializeAccount3/2: the new token account's owner must be the taker.
        const owner = data.length >= 33 ? getAddressDecoder().decode(data.subarray(1, 33)) : null;
        if (owner !== ctx.taker) fail("token account for a foreign owner");
      } else fail("token instruction not allowed");
    } else if (program === ATA) {
      // Create (0/empty) or CreateIdempotent (1): accounts are [funder, ata, owner, mint, system, token].
      if (data.length > 0 && data[0] !== 0 && data[0] !== 1) fail("associated token instruction not allowed");
      if (acct(2) !== ctx.taker) fail("associated token account for a foreign owner");
      const funder = acct(0);
      if (!funder || !allowedSigners.has(funder)) fail("associated token account funded by a foreign account");
      if (funder === ctx.taker) spend(ATA_RENT_LAMPORTS, "account rent exceeds the budget");
    } else if (program === JUPITER_V6) {
      if (isSetTokenLedger(data)) fail("token ledger instructions are not accepted");
      routes += 1;
      fee = await inspectRoute(ix, data, ctx, keys);
    }
  }
  if (routes !== 1) fail("expected exactly one Jupiter route instruction");

  return { messageHash: messageHashOf(tx.messageBytes), feePayer, signers, networkFeeLamports: Number(takerFee), platformFeeBps: fee.bps, platformFeeAccount: fee.account, platformFeeMint: fee.mint, loadedHash };
}

type RouteFee = { bps: number; account: string | null; mint: string | null };

/** Rules for the single Jupiter route instruction. */
async function inspectRoute(
  ix: { accountIndices?: readonly number[] },
  data: Uint8Array,
  ctx: InspectContext,
  keys: readonly (string | undefined)[],
): Promise<RouteFee> {
  const accounts = (ix.accountIndices ?? []).map((i) => keys[i]);
  const route = decodeJupiterRoute(data, accounts);
  if (!route) return fail("undecodable Jupiter instruction");
  const { def, args } = route;
  if (def.exactOut) fail("exact-out Jupiter route is not accepted");
  if (!def.hasInAmount) fail("Jupiter token-ledger route is not accepted (its input amount is not bound)");
  const acc = (n: string): string => route.account(n) ?? fail(`Jupiter instruction misses ${n}`);

  if (acc("user_transfer_authority") !== ctx.taker) fail("Jupiter route is not authorised by the taker");

  // Input must come from the taker's own account for the input mint: its ATA (either token program; for SOL input
  // the wrapped SOL ATA), and the named mints must be the requested pair. Otherwise a route could keep in_amount
  // but debit another, more valuable token account the taker's authority also controls.
  const source = route.def.accounts.includes("user_source_token_account") ? acc("user_source_token_account") : acc("source_token_account");
  const sources = new Set<string>([await ataAddress(ctx.taker, ctx.inputMint, TOKEN), await ataAddress(ctx.taker, ctx.inputMint, TOKEN_2022)]);
  if (!sources.has(source)) fail("Jupiter input comes from an account that is not the taker's account for the input token");
  if (route.def.accounts.includes("source_mint") && acc("source_mint") !== ctx.inputMint) fail("Jupiter instruction swaps from a different token");
  if (route.def.accounts.includes("destination_mint") && acc("destination_mint") !== ctx.outputMint) fail("Jupiter instruction swaps to a different token");

  // Output must land in the taker's own account: its ATA for the output mint (either token program), or the taker
  // itself for native SOL output.
  const expected = new Set<string>([await ataAddress(ctx.taker, ctx.outputMint, TOKEN), await ataAddress(ctx.taker, ctx.outputMint, TOKEN_2022)]);
  if (ctx.outputMint === MINT_SOL) expected.add(ctx.taker);
  const isAbsent = (a: string) => a === JUPITER_V6;
  if (route.def.accounts.includes("user_destination_token_account")) {
    if (!expected.has(acc("user_destination_token_account"))) fail("Jupiter output goes to an account that is not the taker's");
    const alt = acc("destination_token_account");
    if (!isAbsent(alt) && !expected.has(alt)) fail("Jupiter output goes to an account that is not the taker's");
  } else if (!expected.has(acc("destination_token_account"))) fail("Jupiter output goes to an account that is not the taker's");

  // Amounts: what we checked and show must be what the instruction enforces.
  if (args.in_amount !== ctx.inAmountRaw) fail("Jupiter instruction swaps a different amount");
  if (args.quoted_out_amount !== ctx.quote.outAmountRaw) fail("Jupiter instruction quotes a different output");
  const slippage = Number(args.slippage_bps);
  if (slippage !== ctx.quote.slippageBps) fail("Jupiter instruction applies a different slippage");
  // Jupiter's displayed threshold may round by one unit.
  const diff = minOutOf(args.quoted_out_amount!, slippage) - ctx.quote.minOutRaw;
  if (diff > 1n || diff < -1n) fail("Jupiter instruction minimum output differs from the one shown");
  if (def.v2 && args.positive_slippage_bps !== 0n) fail("Jupiter instruction shares positive slippage");

  // Platform fee. What is decoded here is what is charged; it must equal the quoted fee, and:
  // - with a referral fee configured: exactly the configured bps, to the account derived from our referral account;
  // - otherwise: 0, or Jupiter's own small fee (<= JUPITER_FEE_ALLOWANCE_BPS) to a pinned Jupiter fee wallet's ATA.
  const feeBps = Number(args.platform_fee_bps);
  if (feeBps !== ctx.quote.feeBps) fail("Jupiter instruction charges a different platform fee");
  if (ctx.config.feeBps > 0) {
    if (feeBps !== ctx.config.feeBps) fail("Jupiter platform fee is not the configured fee");
  } else if (feeBps > JUPITER_FEE_ALLOWANCE_BPS) fail("Jupiter platform fee is outside the configured range");

  const feeAccount = def.v2 ? route.remaining[0] : acc("platform_fee_account");
  if (feeBps === 0) {
    if (!def.v2 && feeAccount !== undefined && !isAbsent(feeAccount)) fail("Jupiter names a fee account but no fee applies");
    return { bps: 0, account: null, mint: null };
  }
  // The *_v2 IDL does not name the fee account; its position (first account after the named ones) is observed, not
  // published, so a fee in a *_v2 instruction is refused unless the operator attests to it.
  if (def.v2 && !ctx.config.allowV2Fee) throw new SwapError("route_unsupported", "this swap route is not supported yet, try again");
  const feeMint = ctx.quote.feeMint;
  if (!feeMint || (feeMint !== ctx.inputMint && feeMint !== ctx.outputMint)) fail("Jupiter fee is taken in an unexpected token");
  let wanted: string[];
  if (ctx.config.feeBps > 0 && ctx.config.referralAccount) wanted = await referralFeeAccounts(ctx.config.referralAccount, feeMint!);
  else {
    const owners = ctx.config.jupiterFeeOwners ?? [];
    if (owners.length === 0) return fail("Jupiter charges a platform fee but no Jupiter fee owner is pinned");
    wanted = await Promise.all(owners.flatMap((o) => [ataAddress(o, feeMint!, TOKEN), ataAddress(o, feeMint!, TOKEN_2022)]));
  }
  if (!feeAccount || !wanted.includes(feeAccount)) fail("Jupiter fee account is not the expected fee account");
  return { bps: feeBps, account: feeAccount!, mint: feeMint! };
}

const PROGRAM_NAMES: Readonly<Record<string, string>> = {
  [COMPUTE_BUDGET]: "budget", [SYSTEM]: "system", [TOKEN]: "token", [TOKEN_2022]: "token2022", [ATA]: "ata",
  [JUPITER_V6]: "jupiter", [REFERRAL_PROGRAM]: "referral", [LIGHTHOUSE]: "lighthouse",
};

/** A program by its short name; anything not in PROGRAM_NAMES is "unknown" (an index of 0 would otherwise print the wallet). */
const programName = (program: string): string => PROGRAM_NAMES[program] ?? "unknown";

/**
 * The signed side of a refused message, for the rejection log: the program of every instruction in order (short names,
 * anything else "unknown") and the compute budget values. No accounts, amounts or wallet addresses.
 */
function messageShape(message: ReturnType<typeof decode>["message"]): string {
  if (message.version !== 0) return `signed: version ${message.version}`;
  const keys = message.staticAccounts as readonly string[];
  const budget: string[] = [];
  const programs = message.instructions.map((ix) => {
    const program = keys[ix.programAddressIndex] ?? "unknown";
    const data = (ix.data ?? new Uint8Array()) as Uint8Array;
    if (program === COMPUTE_BUDGET && data[0] === 2) budget.push(`limit ${u32(data, 1)}`);
    if (program === COMPUTE_BUDGET && data[0] === 3) budget.push(`price ${u64(data, 1)}`);
    return programName(program);
  });
  return `signed: ${programs.join(",")}${budget.length ? `; ${budget.join(", ")}` : ""}; signers ${message.header.numSignerAccounts}`;
}

/**
 * The wallet-signed transaction must carry exactly the message we inspected, signed by the taker. Used by the limit-order
 * and perps execute routes, which forward a signed transaction. Spot swaps no longer do (#160): the wallet sends them,
 * and the landed transaction is compared on resolved accounts instead (lib/swap/resolved.ts).
 */
export async function verifySigned(base64: string, expectedHash: string, taker: string): Promise<void> {
  const { tx, message } = decode(base64);
  // Bounded: the shape is built from a client-supplied message and goes to logs and the response.
  if (messageHashOf(tx.messageBytes) !== expectedHash) fail(`signed message differs from the inspected one (${messageShape(message)})`.slice(0, MAX_REASON));
  const sig = (tx.signatures as Record<string, Uint8Array | null>)[taker];
  if (isZero(sig)) return fail("not signed by the taker");
  const key = await getPublicKeyFromAddress(taker as Address).catch(() => null);
  const ok = key ? await verifySignature(key, sig as never, tx.messageBytes).catch(() => false) : false;
  if (!ok) fail("invalid taker signature");
}

/**
 * The transaction's id, derived from the signed bytes themselves: the base58 of its FIRST signature. The order-time
 * inspection makes the taker the fee payer and the only signer, so that is the taker's signature. Call it after
 * verifySigned (same message, taker signature valid); it re-checks the shape instead of trusting that.
 * This, never the signature Jupiter's /execute reports, is what identifies the swap on chain.
 */
export function takerSignature(base64: string, taker: string): string {
  const { tx, message } = decode(base64);
  const signers = (message.staticAccounts as readonly string[]).slice(0, message.header.numSignerAccounts);
  if (signers.length !== 1 || signers[0] !== taker) return fail("taker is not the only signer");
  const first = Object.entries(tx.signatures as Record<string, Uint8Array | null>)[0];
  if (!first || first[0] !== taker || isZero(first[1])) return fail("not signed by the taker");
  return getBase58Decoder().decode(first[1]!);
}
