import "server-only";
import { ttlCache } from "@/lib/swap/cache";
import { beforePaidCall, currentPaidScope, notePaidResponse } from "@/lib/swap/upstream";
import { perpsConfig } from "./server";
import { PHOENIX_PROGRAM } from "./pins";
import { PerpsError } from "./types";

/** Solana JSON-RPC over fetch (PERPS_RPC_URL, else SWAP_RPC_URL, else Helius when HELIUS_API_KEY is set, else the public endpoint). Failures are opaque upstream_errors. */
async function rpc<T>(method: string, params: unknown[], timeoutMs = 10_000): Promise<T> {
  // The trader view's Hawkeye simulations count against "perps-view", never the prepares' "perps" budget and breaker.
  const up = currentPaidScope() === "perps-view" ? "perps-view" : "perps";
  beforePaidCall(up);
  // Read config OUTSIDE the try: a PerpsError("not_configured") must propagate as is, not become an upstream_error.
  const { rpcUrl } = perpsConfig();
  let res: Response;
  try {
    res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
  } catch {
    throw new PerpsError("upstream_error", "the Solana network did not answer, try again");
  }
  notePaidResponse(up, res);
  if (!res.ok) throw new PerpsError("upstream_error", "the Solana network did not answer, try again");
  const body = (await res.json().catch(() => null)) as { result?: T; error?: { code?: number; message?: string; data?: unknown } } | null;
  if (!body || body.error || body.result === undefined) {
    const e = new RpcError(body?.error?.code ?? 0, String(body?.error?.message ?? "rpc"), body?.error?.data);
    throw e;
  }
  return body.result;
}

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

const opaque = (e: unknown): never => {
  if (e instanceof PerpsError) throw e;
  throw new PerpsError("upstream_error", "the Solana network could not process this, try again");
};

export type LatestBlockhash = { blockhash: string; lastValidBlockHeight: bigint };

export async function latestBlockhash(): Promise<LatestBlockhash> {
  const r = await rpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [{ commitment: "confirmed" }]).catch(opaque);
  const v = r.value;
  if (!v || typeof v.blockhash !== "string" || !Number.isFinite(v.lastValidBlockHeight)) throw new PerpsError("upstream_error", "the Solana network returned an invalid blockhash");
  return { blockhash: v.blockhash, lastValidBlockHeight: BigInt(v.lastValidBlockHeight) };
}

export type Simulation =
  | {
      ok: true;
      unitsConsumed: number | null;
      /** Post-state data of the requested accounts (same order), null for an account that does not exist. */
      accounts: (Uint8Array | null)[];
      /** The transaction's return data (the last program that set it), as the node reports it; null when none. Read Hawkeye views from it (./hawkeye.ts checks the program id). */
      returnData: { programId: string; data: Uint8Array } | null;
    }
  | { ok: false; reason: "insufficient_funds" | "compute_budget" | "program_error" };

/**
 * Pre-flight simulation of the UNSIGNED transaction (sigVerify off, the transaction's own blockhash). An RPC failure
 * returns null: simulation is a UX guard against paying fees for a doomed transaction, not a security control.
 * `accountAddresses` asks the node to return those accounts as they would be AFTER the transaction.
 */
export async function simulate(base64: string, accountAddresses: readonly string[] = [], opts: { replaceBlockhash?: boolean } = {}): Promise<Simulation | null> {
  try {
    const r = await rpc<{ value: { err: unknown; logs?: string[]; unitsConsumed?: number; accounts?: ({ data?: [string, string] } | null)[] | null; returnData?: { programId?: unknown; data?: unknown } | null } }>(
      "simulateTransaction",
      [base64, { encoding: "base64", sigVerify: false, commitment: "confirmed", ...(opts.replaceBlockhash ? { replaceRecentBlockhash: true } : {}), ...(accountAddresses.length > 0 ? { accounts: { addresses: [...accountAddresses], encoding: "base64" } } : {}) }],
      12_000,
    );
    if (!r.value?.err) {
      const accounts = accountAddresses.map((_, i) => {
        const d = r.value.accounts?.[i]?.data?.[0];
        return typeof d === "string" ? new Uint8Array(Buffer.from(d, "base64")) : null;
      });
      return { ok: true, unitsConsumed: typeof r.value?.unitsConsumed === "number" ? r.value.unitsConsumed : null, accounts, returnData: returnDataOf(r.value.returnData) };
    }
    const text = JSON.stringify(r.value.err) + (r.value.logs ?? []).join(" ");
    // compute_budget: the transaction ran out of its compute-unit limit, not a refusal of the trade itself. Only the runtime's
    // specific signals count: ProgramFailedToComplete alone is also a panic or an access violation, so it counts only with the
    // meter's own log ("exceeded CUs meter", or "consumed N of N compute units"). Checked first: these signals are unambiguous.
    const budget = /ComputationalBudgetExceeded|exceeded CUs meter|consumed (\d+) of \1 compute units/i.test(text);
    const reason = budget ? "compute_budget" : /insufficient|0x1\b|custom program error: 0x1\b|InsufficientFunds/i.test(text) ? "insufficient_funds" : "program_error";
    return { ok: false, reason };
  } catch (e) {
    if (e instanceof PerpsError && e.code === "upstream_busy") throw e; // a 429 inside a paid request stops it
    return null;
  }
}

/** simulateTransaction's returnData: { programId, data: [base64, "base64"] }. Anything else reads as none. */
function returnDataOf(rd: { programId?: unknown; data?: unknown } | null | undefined): { programId: string; data: Uint8Array } | null {
  if (!rd || typeof rd.programId !== "string" || !Array.isArray(rd.data) || typeof rd.data[0] !== "string" || rd.data[1] !== "base64") return null;
  return { programId: rd.programId, data: new Uint8Array(Buffer.from(rd.data[0], "base64")) };
}

/**
 * sendTransaction of a wallet-signed transaction. maxRetries 0: the node does not retry on its own; WE rebroadcast the same
 * bytes from /status (execute.ts rebroadcast, every 2 s while pending and the blockhash lives). Every send, the rebroadcast
 * included, runs the preflight: when the first send timed out, the bytes never passed one, and a doomed transaction must
 * not land just to cost the user its fee. A repeat of an already processed transaction then fails preflight harmlessly.
 * A rebroadcast waits at most `timeoutMs` (short, so /status is not held up).
 */
export async function sendRaw(signedBase64: string, opts: { timeoutMs?: number } = {}): Promise<string> {
  try {
    return await rpc<string>("sendTransaction", [signedBase64, { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 0 }], opts.timeoutMs ?? 15_000);
  } catch (e) {
    if (e instanceof RpcError) throw new SendRejected(e.message);
    throw e;
  }
}

/** The network refused the transaction at preflight (simulation failed, blockhash expired): it will not land. */
export class SendRejected extends Error {}

export type SigStatus = { state: "landed" } | { state: "failed" } | { state: "unknown" };

export async function signatureStatus(signature: string): Promise<SigStatus> {
  const r = await rpc<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>("getSignatureStatuses", [[signature], { searchTransactionHistory: true }]).catch(opaque);
  const s = r.value?.[0];
  if (!s) return { state: "unknown" };
  if (s.err) return { state: "failed" };
  return s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" ? { state: "landed" } : { state: "unknown" };
}

export async function blockHeight(): Promise<bigint> {
  const n = await rpc<number>("getBlockHeight", [{ commitment: "confirmed" }]).catch(opaque);
  return BigInt(n);
}

/** Owner of each account (null when it does not exist). dataSlice 0 keeps the answer tiny. */
async function owners(addresses: readonly string[]): Promise<(string | null)[]> {
  const r = await rpc<{ value: ({ owner: string } | null)[] }>("getMultipleAccounts", [addresses, { encoding: "base64", dataSlice: { offset: 0, length: 0 }, commitment: "confirmed" }]).catch(opaque);
  if (!r.value || r.value.length !== addresses.length) throw new PerpsError("upstream_error", "the Solana network returned an invalid answer");
  return r.value.map((a) => a?.owner ?? null);
}

/** Program ownership never changes for a Phoenix account, so a positive answer is cached for an hour. */
const ownedCache = ttlCache<true>(60 * 60_000, 500);

/** Throws inspection_failed unless every address is an existing account owned by the Phoenix program. */
export async function requirePhoenixOwned(addresses: readonly string[]): Promise<void> {
  const unknown = [...new Set(addresses)].filter((a) => !ownedCache.get(a));
  if (unknown.length === 0) return;
  const result = await owners(unknown);
  unknown.forEach((a, i) => {
    if (result[i] !== PHOENIX_PROGRAM) throw new PerpsError("inspection_failed", "transaction rejected: an account is not a Phoenix account");
    ownedCache.set(a, true);
  });
}

/** The owner and the first `length` bytes of an account (null when it does not exist). Throws upstream_error when the RPC fails. */
export async function accountHead(address: string, length: number): Promise<{ owner: string; data: Uint8Array } | null> {
  const r = await rpc<{ value: { owner: string; data: [string, string] } | null }>("getAccountInfo", [address, { encoding: "base64", dataSlice: { offset: 0, length }, commitment: "confirmed" }]).catch(opaque);
  if (r.value === undefined) throw new PerpsError("upstream_error", "the Solana network returned an invalid answer");
  if (r.value === null) return null;
  const d = r.value.data?.[0];
  if (typeof r.value.owner !== "string" || typeof d !== "string") throw new PerpsError("upstream_error", "the Solana network returned an invalid answer");
  return { owner: r.value.owner, data: new Uint8Array(Buffer.from(d, "base64")) };
}

/** Raw USDC (6 decimals) balance of a token account, "0" when it does not exist; null when the RPC failed. */
export async function tokenBalanceRaw(tokenAccount: string): Promise<string | null> {
  try {
    const r = await rpc<{ value: { amount: string } }>("getTokenAccountBalance", [tokenAccount, { commitment: "confirmed" }]);
    return /^[0-9]{1,20}$/.test(r.value?.amount ?? "") ? r.value.amount : null;
  } catch (e) {
    if (e instanceof PerpsError && e.code === "upstream_busy") throw e; // a 429 inside a paid request stops it
    // -32602 "could not find account": no token account yet, so a zero balance.
    if (e instanceof RpcError && (e.code === -32602 || /could not find account/i.test(e.message))) return "0";
    return null;
  }
}

/** The wallet's SOL balance in lamports (decimal string), null when the RPC failed. Display only: the server never decides on it. */
export async function solBalanceLamports(address: string): Promise<string | null> {
  try {
    const r = await rpc<{ value: number }>("getBalance", [address, { commitment: "confirmed" }]);
    return Number.isSafeInteger(r.value) && r.value >= 0 ? String(r.value) : null;
  } catch (e) {
    if (e instanceof PerpsError && e.code === "upstream_busy") throw e; // a 429 inside a paid request stops it
    return null;
  }
}

/** A ceiling for priorityMicroLamports when the caller caps the price itself (actions.ts finish caps it per compute budget). */
export const UNCAPPED = 2n ** 63n;

/**
 * Compute-unit price for a transaction that writes `accounts`, from the network's current load (plan perps-rebroadcast S4):
 * Helius `getPriorityFeeEstimate` (level "High") when the RPC host is Helius, else the 75th percentile of
 * `getRecentPrioritizationFees` over the same accounts. Clamped to [floor, ceiling]; `ceiling` (UNCAPPED from
 * actions.ts finish, which then caps the price per compute budget under PERPS_MAX_PRIORITY_LAMPORTS) wins over `floor` when they cross, so the fee cap always holds, and
 * neither goes below 0. When no estimate can be read the floor (or the ceiling, if lower) is used: a missing estimate is
 * never replaced by an invented one. A busy or breaker refusal (upstream_busy) stops the prepare, as every other paid call does.
 */
export async function priorityMicroLamports(accounts: readonly string[], floor: bigint, ceiling: bigint): Promise<bigint> {
  const hi = ceiling < 0n ? 0n : ceiling;
  const lo = floor < 0n ? 0n : floor > hi ? hi : floor;
  const clamp = (v: bigint) => (v < lo ? lo : v > hi ? hi : v);
  const keys = [...new Set(accounts)].slice(0, 128);
  try {
    if (isHelius(perpsConfig().rpcUrl)) {
      const r = await rpc<{ priorityFeeEstimate?: number }>("getPriorityFeeEstimate", [{ accountKeys: keys, options: { priorityLevel: "High" } }], 3_000);
      const v = r?.priorityFeeEstimate;
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) return clamp(BigInt(Math.ceil(v)));
      return lo;
    }
    const fees = await rpc<{ prioritizationFee: number }[]>("getRecentPrioritizationFees", [keys], 3_000);
    const list = (Array.isArray(fees) ? fees : []).map((f) => f?.prioritizationFee).filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
    if (list.length === 0) return lo;
    const p75 = list[Math.min(list.length - 1, Math.floor(list.length * 0.75))]!;
    return clamp(BigInt(Math.ceil(p75)));
  } catch (e) {
    if (e instanceof PerpsError && e.code === "upstream_busy") throw e;
    return lo;
  }
}

/** Helius by its host (mainnet.helius-rpc.com and its regional hosts), never by a substring elsewhere in the URL. */
const isHelius = (url: string): boolean => {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "helius-rpc.com" || host.endsWith(".helius-rpc.com");
  } catch {
    return false;
  }
};
