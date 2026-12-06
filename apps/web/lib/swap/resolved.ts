import { getBase58Encoder } from "@solana/kit";
import { ChainUnavailable } from "./chainError";
import { resolveAccounts } from "./inspect";

/**
 * A transaction as instructions on RESOLVED accounts (#160): every account by its address and its signer / writable role,
 * whether the message names it statically or through a lookup table. Two messages that a wallet compiled differently
 * (rebuilt lookup tables, reordered static keys) but that run the same instructions on the same accounts compare equal
 * here; byte equality of the message does not survive a wallet that appends Lighthouse guards.
 *
 * Pure: no server-only import, no network, no database. Shared by the order route (what was inspected) and the chain read
 * (what landed).
 *
 * The comparison (`equivalent`) is the gate between "the wallet broadcast what we inspected" and "it broadcast something
 * else". It fails closed. What it allows beyond identity:
 *  - Lighthouse instructions (exactly the pinned program LIGHTHOUSE; a look-alike is an unknown program). Phantom and
 *    Solflare append them while signing. Their data is NOT decoded. Trust assumption: the pinned program only asserts
 *    state (it fails the transaction when an assertion does not hold) and moves nothing. Whether its upgrade authority is
 *    frozen is not verified here. To bound it anyway, a Lighthouse instruction may only name accounts the inspected
 *    transaction already names (or the taker), and no signer but the taker.
 *  - Compute budget instructions, changed freely within a bound: at most one SetComputeUnitLimit and one
 *    SetComputeUnitPrice, and a worst-case network fee (the inspector's rule, networkFeeCeiling) within the cap.
 *  - Nothing about the blockhash: a different one is a mismatch (security audit of #160, M2). The server built the
 *    message with its own recent blockhash and stored it; the "never landed" verdict (lib/swap/chain.ts) asks the chain
 *    whether THAT blockhash can still land, which is only sound if a landed transaction must carry it. Evidence: the
 *    production diagnostic of #160 read "blockhash same" for Phantom, and the 06.09. legacy measurement names only
 *    Lighthouse guards (and Solflare's compute budget) as wallet changes. A wallet that rebases changes the message.
 * Everything else must be identical and in order: program, data bytes, account list by address and position, roles.
 */

export const LIGHTHOUSE = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95";
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const SIGNATURE_FEE = 5_000n;
const DEFAULT_CU_PER_IX = 200_000n;
const MAX_CU = 1_400_000n;
/** A transaction has at most 64 instructions here: the column check (resolved_json) and the inspector agree on it. */
export const MAX_IXS = 64;

export type ResolvedAccount = { k: string; s: boolean; w: boolean };
export type ResolvedIx = { p: string; a: ResolvedAccount[]; d: Uint8Array };
/**
 * `shape`: how the message carried the accounts (number of static keys, number of lookup-table accounts). Only for the
 * description of what a wallet changed ("lookups rebuilt"); never part of the comparison.
 */
export type ResolvedTx = { feePayer: string; signers: string[]; blockhash: string; ixs: ResolvedIx[]; shape?: { statics: number; loaded: number } };

type Header = { numSignerAccounts: number; numReadonlySignerAccounts: number; numReadonlyNonSignerAccounts: number };
type CompiledLike = {
  version: "legacy" | 0;
  header: Header;
  staticAccounts: readonly string[];
  lifetimeToken: string;
  addressTableLookups?: readonly { lookupTableAddress: string; writableIndexes: readonly number[]; readonlyIndexes: readonly number[] }[];
  instructions: readonly { programAddressIndex: number; accountIndices?: readonly number[]; data?: Uint8Array | { length: number } }[];
};

/** Roles of every account index of a message: static keys by the header, lookup accounts writable first, then read-only. */
function roles(header: Header, statics: number, loadedWritable: number, total: number): { s: boolean; w: boolean }[] {
  const out: { s: boolean; w: boolean }[] = [];
  for (let i = 0; i < total; i++) {
    if (i >= statics) out.push({ s: false, w: i - statics < loadedWritable });
    else {
      const s = i < header.numSignerAccounts;
      out.push({ s, w: s ? i < header.numSignerAccounts - header.numReadonlySignerAccounts : i < statics - header.numReadonlyNonSignerAccounts });
    }
  }
  return out;
}

/** The compiled message (as @solana/kit decodes it) with its lookup tables resolved. An index no table covers throws. */
export function fromCompiled(message: CompiledLike, lookupTables: Readonly<Record<string, readonly string[]>> | undefined): ResolvedTx {
  const { keys } = resolveAccounts(message as never, lookupTables);
  const statics = message.staticAccounts.length;
  const loadedWritable = (message.version === 0 ? (message.addressTableLookups ?? []) : []).reduce((n, l) => n + l.writableIndexes.length, 0);
  const role = roles(message.header, statics, loadedWritable, keys.length);
  const key = (i: number): string => {
    const k = keys[i];
    if (k === undefined) throw new Error("account index not covered by the lookup tables");
    return k;
  };
  if (message.instructions.length > MAX_IXS) throw new Error("too many instructions");
  const signers = message.staticAccounts.slice(0, message.header.numSignerAccounts) as string[];
  return {
    feePayer: signers[0] ?? "",
    signers,
    blockhash: message.lifetimeToken,
    ixs: message.instructions.map((ix) => ({
      p: key(ix.programAddressIndex),
      a: (ix.accountIndices ?? []).map((i) => ({ k: key(i), ...role[i]! })),
      d: new Uint8Array((ix.data ?? new Uint8Array()) as Uint8Array),
    })),
    shape: { statics, loaded: keys.length - statics },
  };
}

const bad = (what: string): never => {
  throw new ChainUnavailable(`unreadable transaction: ${what}`);
};
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const strings = (v: unknown, what: string): string[] => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : bad(what));
const base58 = getBase58Encoder();

/**
 * A `getTransaction` result (encoding "json", maxSupportedTransactionVersion 0): static keys from the message, the
 * lookup-table accounts from meta.loadedAddresses (writable, then read-only, the order the runtime loaded them).
 * Anything malformed -> ChainUnavailable (never a verdict).
 */
export function fromRpcJson(result: unknown): ResolvedTx {
  if (!result || typeof result !== "object") return bad("result");
  const r = result as { meta?: { loadedAddresses?: { writable?: unknown; readonly?: unknown } } | null; transaction?: { message?: Record<string, unknown> } };
  const m = r.transaction?.message;
  if (!m || typeof m !== "object") return bad("message");
  const statics = strings(m.accountKeys, "accountKeys");
  const h = m.header as Record<string, unknown> | undefined;
  if (!h || !isInt(h.numRequiredSignatures) || !isInt(h.numReadonlySignedAccounts) || !isInt(h.numReadonlyUnsignedAccounts)) return bad("header");
  const header: Header = { numSignerAccounts: h.numRequiredSignatures, numReadonlySignerAccounts: h.numReadonlySignedAccounts, numReadonlyNonSignerAccounts: h.numReadonlyUnsignedAccounts };
  if (header.numSignerAccounts < 1 || header.numSignerAccounts > statics.length || header.numReadonlySignerAccounts > header.numSignerAccounts
    || header.numReadonlyNonSignerAccounts > statics.length - header.numSignerAccounts) return bad("header");
  if (typeof m.recentBlockhash !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m.recentBlockhash)) return bad("blockhash");
  const loaded = r.meta?.loadedAddresses;
  const writable = loaded?.writable === undefined ? [] : strings(loaded.writable, "loadedAddresses");
  const readonly = loaded?.readonly === undefined ? [] : strings(loaded.readonly, "loadedAddresses");
  const keys = [...statics, ...writable, ...readonly];
  const role = roles(header, statics.length, writable.length, keys.length);
  const ixsRaw = m.instructions;
  if (!Array.isArray(ixsRaw) || ixsRaw.length > MAX_IXS) return bad("instructions");
  const key = (i: unknown): string => (isInt(i) && i < keys.length ? keys[i]! : bad("account index"));
  const ixs = ixsRaw.map((raw: unknown): ResolvedIx => {
    const ix = raw as { programIdIndex?: unknown; accounts?: unknown; data?: unknown } | null;
    if (!ix || typeof ix !== "object" || !Array.isArray(ix.accounts) || typeof ix.data !== "string") return bad("instruction");
    let d: Uint8Array;
    try {
      d = new Uint8Array(base58.encode(ix.data));
    } catch {
      return bad("instruction data");
    }
    return { p: key(ix.programIdIndex), a: (ix.accounts as unknown[]).map((i) => ({ k: key(i), ...role[i as number]! })), d };
  });
  return { feePayer: statics[0]!, signers: statics.slice(0, header.numSignerAccounts), blockhash: m.recentBlockhash, ixs, shape: { statics: statics.length, loaded: writable.length + readonly.length } };
}

type Json = { feePayer: string; signers: string[]; blockhash: string; ixs: { p: string; a: ResolvedAccount[]; d: string }[]; shape?: { statics: number; loaded: number } };

/** The stored form (swap_intents.resolved_json): instruction data as hex. */
export function toJson(tx: ResolvedTx): Json {
  return {
    feePayer: tx.feePayer,
    signers: [...tx.signers],
    blockhash: tx.blockhash,
    ixs: tx.ixs.map((ix) => ({ p: ix.p, a: ix.a.map((a) => ({ k: a.k, s: a.s, w: a.w })), d: Buffer.from(ix.d).toString("hex") })),
    ...(tx.shape ? { shape: { ...tx.shape } } : {}),
  };
}

/** Back from the stored form. Anything malformed throws (the caller treats the row as unreadable, never as equivalent). */
export function fromJson(json: unknown): ResolvedTx {
  const j = json as Partial<Json> | null;
  const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  if (!j || typeof j !== "object" || !str(j.feePayer) || !str(j.blockhash) || !Array.isArray(j.signers) || !j.signers.every(str) || !Array.isArray(j.ixs) || j.ixs.length > MAX_IXS) {
    throw new Error("resolved_json malformed");
  }
  const ixs = j.ixs.map((ix) => {
    if (!ix || !str(ix.p) || !Array.isArray(ix.a) || typeof ix.d !== "string" || !/^([0-9a-f]{2})*$/.test(ix.d)) throw new Error("resolved_json malformed");
    const a = ix.a.map((x) => {
      if (!x || !str(x.k) || typeof x.s !== "boolean" || typeof x.w !== "boolean") throw new Error("resolved_json malformed");
      return { k: x.k, s: x.s, w: x.w };
    });
    return { p: ix.p, a, d: new Uint8Array(Buffer.from(ix.d, "hex")) };
  });
  const shape = j.shape && isInt(j.shape.statics) && isInt(j.shape.loaded) ? { statics: j.shape.statics, loaded: j.shape.loaded } : undefined;
  return { feePayer: j.feePayer, signers: [...j.signers], blockhash: j.blockhash, ixs, ...(shape ? { shape } : {}) };
}

export type EquivalencePolicy = {
  /** Programs a kept or budget instruction may run (BASE_PROGRAMS for swaps). Lighthouse is allowed separately, pinned. */
  programs: ReadonlySet<string>;
  /** Worst-case network fee cap, as the inspector applies it (SWAP_MAX_PRIORITY_LAMPORTS). */
  maxPriorityLamports: bigint;
};

export type Equivalence = { ok: true; edits: string } | { ok: false; reason: string; edits: string };

const NAMES: Readonly<Record<string, string>> = {
  [COMPUTE_BUDGET]: "budget",
  "11111111111111111111111111111111": "system",
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: "token",
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: "token2022",
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: "ata",
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: "jupiter",
  REFER4ZgmyYx9c6He5XfaTMiGfdLwRnkV4RPp9t9iF3: "referral",
  [LIGHTHOUSE]: "lighthouse",
};
/** A program by its short name. Anything else is "unknown": an address in a log line could be the wallet itself. */
const name = (p: string): string => NAMES[p] ?? "unknown";

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const u32 = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(1, true);
const u64 = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(1, true);

/** Budget values for the description: "limit N, price N" (CU and micro-lamports per CU; not swap amounts). */
function budgetOf(tx: ResolvedTx): string {
  const parts: string[] = [];
  for (const ix of tx.ixs) {
    if (ix.p !== COMPUTE_BUDGET) continue;
    if (ix.d[0] === 2 && ix.d.length === 5) parts.push(`limit ${u32(ix.d)}`);
    else if (ix.d[0] === 3 && ix.d.length === 9) parts.push(`price ${u64(ix.d)}`);
    else parts.push(`t${ix.d[0] ?? "none"}`);
  }
  return parts.join(", ");
}

const lighthouseLabel = (ix: ResolvedIx) =>
  `lighthouse(d${ix.d[0] ?? "none"},a${ix.a.length},${ix.a.some((a) => a.s) ? "signer" : "nosigner"},${ix.a.some((a) => a.w) ? "rw" : "ro"})`;

/**
 * What a wallet changed, for the landed info line and the mismatch alert: what it added (Lighthouse by discriminator,
 * account count and roles; unknown programs as "unknown"), whether the budget, blockhash and lookup layout changed, and
 * the instruction counts. Never an address, an amount or the wallet. Bounded to about 400 characters.
 */
export function describeDifference(inspected: ResolvedTx, landed: ResolvedTx): string {
  const added = landed.ixs.filter((ix) => ix.p === LIGHTHOUSE).map(lighthouseLabel);
  const unknown = landed.ixs.filter((ix) => ix.p !== LIGHTHOUSE && ix.p !== COMPUTE_BUDGET && !inspected.ixs.some((x) => x.p === ix.p)).map((ix) => name(ix.p));
  const before = budgetOf(inspected);
  const after = budgetOf(landed);
  const lookups = !inspected.shape || !landed.shape ? "unknown" : inspected.shape.statics === landed.shape.statics && inspected.shape.loaded === landed.shape.loaded ? "same" : "rebuilt";
  const text = [
    `added: ${[...added, ...unknown].join(",") || "none"}`,
    `budget ${before === after ? "same" : `changed (${before || "none"} -> ${after || "none"})`}`,
    `blockhash ${inspected.blockhash === landed.blockhash ? "same" : "changed"}`,
    `lookups ${lookups}`,
    `instructions ${inspected.ixs.length} -> ${landed.ixs.length}`,
  ].join("; ");
  return text.length > 400 ? `${text.slice(0, 397)}...` : text;
}

/** The worst-case network fee of the landed budget: the inspector's rule (lib/swap/inspect.ts networkFeeCeiling). */
function budgetVerdict(budget: ResolvedIx[], nonBudget: number, signers: number, cap: bigint): string | null {
  let limit: bigint | null = null;
  let price: bigint | null = null;
  for (const ix of budget) {
    if (ix.a.length !== 0) return "compute budget instruction names accounts";
    const tag = ix.d[0];
    if (tag === 2) {
      if (ix.d.length !== 5) return "malformed SetComputeUnitLimit";
      if (limit !== null) return "duplicate SetComputeUnitLimit";
      limit = BigInt(u32(ix.d));
    } else if (tag === 3) {
      if (ix.d.length !== 9) return "malformed SetComputeUnitPrice";
      if (price !== null) return "duplicate SetComputeUnitPrice";
      price = u64(ix.d);
    } else if (tag === 1 || tag === 4) {
      if (ix.d.length !== 5) return "malformed compute budget instruction";
    } else return "compute budget instruction not allowed";
  }
  const n = BigInt(nonBudget) * DEFAULT_CU_PER_IX;
  const effective = limit ?? (n > MAX_CU ? MAX_CU : n);
  const fee = (effective * (price ?? 0n) + 999_999n) / 1_000_000n + SIGNATURE_FEE * BigInt(signers);
  return fee > cap ? "network fee above the cap" : null;
}

/**
 * Is `landed` the transaction that was inspected, up to what a wallet may add? Rules, fail closed, in this order:
 *  1. fee payer equal; signers equal as a set and in count;
 *  2. instructions split into budget (ComputeBudget), lighthouse (exactly LIGHTHOUSE) and kept (the rest);
 *  3. every kept and budget program is in policy.programs;
 *  4. kept equals the inspected non-budget instructions, in order: program, data, accounts by address and position, roles;
 *  5. budget within bounds (see budgetVerdict);
 *  6. a Lighthouse instruction names only accounts the inspected transaction names (or the fee payer), and no signer but
 *     the fee payer;
 *  7. the blockhash is the inspected one (see the module comment: a rebased transaction is a mismatch).
 * `edits` is always the describeDifference text.
 */
export function equivalent(inspected: ResolvedTx, landed: ResolvedTx, policy: EquivalencePolicy): Equivalence {
  const edits = describeDifference(inspected, landed);
  const no = (reason: string): Equivalence => ({ ok: false, reason, edits });

  if (landed.feePayer !== inspected.feePayer) return no("fee payer differs");
  const want = new Set(inspected.signers);
  if (landed.signers.length !== inspected.signers.length || new Set(landed.signers).size !== landed.signers.length || !landed.signers.every((s) => want.has(s))) {
    return no(landed.signers.length > inspected.signers.length ? "extra signer" : "signers differ");
  }

  const budget = landed.ixs.filter((ix) => ix.p === COMPUTE_BUDGET);
  const lighthouse = landed.ixs.filter((ix) => ix.p === LIGHTHOUSE);
  const kept = landed.ixs.filter((ix) => ix.p !== COMPUTE_BUDGET && ix.p !== LIGHTHOUSE);
  if (!policy.programs.has(COMPUTE_BUDGET) && budget.length > 0) return no(`program not allowed (budget)`);
  const foreign = kept.find((ix) => !policy.programs.has(ix.p));
  if (foreign) return no(`program not allowed (${name(foreign.p)})`);

  const expected = inspected.ixs.filter((ix) => ix.p !== COMPUTE_BUDGET);
  if (kept.length !== expected.length) return no(`instruction count differs (${expected.length} -> ${kept.length})`);
  for (let i = 0; i < kept.length; i++) {
    const a = expected[i]!;
    const b = kept[i]!;
    const n = landed.ixs.indexOf(b);
    if (a.p !== b.p) return no(`instruction #${n} differs (program)`);
    if (!sameBytes(a.d, b.d)) return no(`instruction #${n} differs (data)`);
    if (a.a.length !== b.a.length || a.a.some((x, j) => x.k !== b.a[j]!.k)) return no(`instruction #${n} differs (accounts)`);
    if (a.a.some((x, j) => x.s !== b.a[j]!.s || x.w !== b.a[j]!.w)) return no(`instruction #${n} differs (roles)`);
  }

  const fee = budgetVerdict(budget, landed.ixs.length - budget.length, landed.signers.length, policy.maxPriorityLamports);
  if (fee) return no(fee);

  const named = new Set<string>([inspected.feePayer, ...inspected.ixs.flatMap((ix) => [ix.p, ...ix.a.map((a) => a.k)])]);
  for (const ix of lighthouse) {
    for (const a of ix.a) {
      if (!named.has(a.k)) return no("lighthouse names a foreign account");
      if (a.s && a.k !== inspected.feePayer) return no("lighthouse names a foreign signer");
    }
  }
  if (landed.blockhash !== inspected.blockhash) return no("blockhash differs");
  return { ok: true, edits };
}
