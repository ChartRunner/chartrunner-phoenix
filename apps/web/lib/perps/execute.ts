import "server-only";
import { getBase58Decoder, getTransactionDecoder } from "@solana/kit";
import { z } from "@/lib/zod";
import { quoteIsDead } from "@/lib/swap/expiry";
import { screeningDeps } from "@/lib/swap/sanctions";
import { hasPerpsFootprint } from "./actions";
import { checkCompliance } from "./geo";
import { verifySignedEquivalent } from "./inspect";
import { sendRegister } from "./phoenix";
import { blockHeight, sendRaw, SendRejected, signatureStatus } from "./rpc";
import { perpsConfig, requireVerifiedWallet, type Gate } from "./server";
import { FAILURE_CODES, PerpsError, type ExecuteResponse, type FailureCode, type HistoryItem, type PerpsKind, type StoredFailureCode } from "./types";

export const executeSchema = z.object({
  intentId: z.uuid(),
  // A v0 transaction is at most 1232 bytes (about 1644 base64 characters).
  signedTransaction: z.string().min(1).max(4_000).regex(/^[A-Za-z0-9+/]+={0,2}$/, "not base64"),
  // The unsigned transaction prepare returned, sent back so a wallet's Lighthouse additions can be compared with it
  // (inspect.ts verifySignedEquivalent). Trusted only through message_hash; optional for older clients.
  preparedTransaction: z.string().min(1).max(4_000).regex(/^[A-Za-z0-9+/]+={0,2}$/, "not base64").optional(),
});

type IntentRow = {
  id: string;
  taker: string;
  kind: PerpsKind;
  message_hash: string;
  status: "created" | "executing" | "pending" | "landed" | "failed";
  signature: string | null;
  error: string | null;
  expires_at: string;
  last_valid_block_height: number | string;
};

const COLUMNS = "id,taker,kind,message_hash,status,signature,error,expires_at,last_valid_block_height";

/**
 * The stored failure code as the client reads it. Read as stored, never inferred: "superseded" is stored by
 * perps_create_intent since 20261108600001 (which also backfilled the older rows), so "expired" means only that a sent
 * transaction's blockhash died. Anything unknown reads as tx_failed.
 */
const failureOf = (row: Pick<IntentRow, "error">): FailureCode | null => {
  if (!row.error) return null;
  return (FAILURE_CODES as readonly string[]).includes(row.error) ? (row.error as FailureCode) : "tx_failed";
};

const shape = (row: Pick<IntentRow, "status" | "signature" | "error">): ExecuteResponse => {
  const error = failureOf(row);
  return {
    status: row.status === "landed" || row.status === "failed" ? row.status : "pending",
    ...(row.signature ? { signature: row.signature } : {}),
    ...(error ? { error } : {}),
  };
};

async function loadIntent(gate: Gate, intentId: string): Promise<IntentRow> {
  // The user's own client: row-level security makes someone else's intent read as missing.
  const { data } = await gate.supabase.from("perps_intents").select(COLUMNS).eq("id", intentId).maybeSingle<IntentRow>();
  if (!data) throw new PerpsError("invalid_request", "unknown request");
  return data;
}

/** perps_finish. `error` is narrowed to the codes it stores (StoredFailureCode), so none is silently rewritten to tx_failed. */
const record = async (gate: Gate, intentId: string, status: "pending" | "landed" | "failed", signature?: string, error?: StoredFailureCode) => {
  await gate.service.rpc("perps_finish", { p_intent: intentId, p_user: gate.userId, p_status: status, p_signature: signature ?? null, p_error: error ?? null });
};

/** The transaction's own signature (the taker's), known before anything is sent. */
function signatureOf(signedBase64: string, taker: string): string | null {
  try {
    const tx = getTransactionDecoder().decode(new Uint8Array(Buffer.from(signedBase64, "base64")));
    const sig = (tx.signatures as Record<string, Uint8Array | null>)[taker];
    return sig ? getBase58Decoder().decode(sig) : null;
  } catch {
    return null;
  }
}

/** An order or close that has just been recorded landed: whose wallet, which transaction. */
export type Landed = { taker: string; signature: string };

/**
 * GET /api/perps/status: the stored state; a pending intent is checked against the network, and one whose blockhash
 * has expired without landing is recorded as failed (it can never land). An unsigned order reads as failed only once it can
 * no longer be claimed for execute (lib/swap/expiry.ts quoteIsDead: expiry plus the pre-claim grace, which covers this
 * route's maxDuration of 60 s); until then it is pending.
 */
export async function intentStatus(gate: Gate, intentId: string, now = Date.now(), onLanded?: (landed: Landed) => void): Promise<ExecuteResponse> {
  if (!z.uuid().safeParse(intentId).success) throw new PerpsError("invalid_request", "invalid intentId");
  const row = await loadIntent(gate, intentId);
  if (quoteIsDead(row, now)) return { status: "failed", error: "quote_expired" };
  if (row.status !== "pending" || !row.signature) return shape(row);
  // An order or a close that lands has a fill to read (plan perps-fills S1); deposits, withdrawals and registrations do not.
  // Never at the cost of the answer: the transaction landed, so the client hears "landed" whatever scheduling the read does.
  const landed = (signature: string) => {
    if (!onLanded || (row.kind !== "order" && row.kind !== "close")) return;
    try {
      onLanded({ taker: row.taker, signature });
    } catch {
      /* the cron reads the fill instead */
    }
  };

  const s = await signatureStatus(row.signature);
  if (s.state === "landed") {
    await record(gate, intentId, "landed", row.signature);
    landed(row.signature);
    return { status: "landed", signature: row.signature };
  }
  if (s.state === "failed") {
    await record(gate, intentId, "failed", row.signature, "tx_failed");
    return { status: "failed", signature: row.signature, error: "tx_failed" };
  }
  // Not seen: still in flight until the blockhash dies.
  const height = await blockHeight();
  if (height > BigInt(row.last_valid_block_height)) {
    // Re-check once: the status may have landed between the two reads.
    const again = await signatureStatus(row.signature);
    if (again.state === "landed") {
      await record(gate, intentId, "landed", row.signature);
      landed(row.signature);
      return { status: "landed", signature: row.signature };
    }
    await record(gate, intentId, "failed", row.signature, again.state === "failed" ? "tx_failed" : "expired");
    return { status: "failed", signature: row.signature, error: again.state === "failed" ? "tx_failed" : "expired" };
  }
  // Not seen and the blockhash still lives: send the same signed bytes again (at most every REBROADCAST_GAP, one caller
  // at a time; perps_take_resend is the lock). Measured 04.12.2026: one send with maxRetries 0 can be dropped and expire.
  if (s.state === "unknown") await rebroadcast(gate, intentId);
  return shape(row);
}

/** Minimum time between two sends of the same intent (the RPC nodes' own rebroadcast interval, Solana docs "Retrying Transactions"). */
export const REBROADCAST_GAP = "2 seconds";

async function storeSigned(gate: Gate, intentId: string, signedTransaction: string): Promise<void> {
  try {
    await gate.service.rpc("perps_store_signed", { p_intent: intentId, p_user: gate.userId, p_signed_tx: signedTransaction });
  } catch {
    // Best effort: the transaction is still sent once below.
  }
}

/** Resend the stored signed transaction of a pending intent. Never changes the intent's state: /status decides that. */
async function rebroadcast(gate: Gate, intentId: string): Promise<void> {
  try {
    const { data, error } = await gate.service.rpc("perps_take_resend", { p_intent: intentId, p_user: gate.userId, p_min_gap: REBROADCAST_GAP });
    if (error || typeof data !== "string" || data.length === 0) return;
    await sendRaw(data, { timeoutMs: 3_000 });
  } catch {
    // A refused or failed resend says nothing about the first send: the blockhash expiry settles it.
  }
}

/**
 * POST /api/perps/execute. The signed transaction must carry the message we inspected, exactly or up to what a wallet may
 * add (Lighthouse, compute budget: inspect.ts verifySignedEquivalent). Idempotent: a finished
 * intent returns its stored result, and a DB claim guarantees only one caller forwards the transaction (everyone else
 * sees "pending"). Registration goes through Phoenix (it adds its onboarder signature); everything else is sent to Solana
 * RPC. The result is "pending" with the signature: /status confirms or expires it.
 */
export async function executeIntent(gate: Gate, request: Request, raw: unknown, now = Date.now()): Promise<ExecuteResponse> {
  const parsed = executeSchema.safeParse(raw);
  if (!parsed.success) throw new PerpsError("invalid_request", `invalid request: ${parsed.error.issues[0]?.path.join(".") || "body"}`);
  const { intentId, signedTransaction, preparedTransaction } = parsed.data;

  const row = await loadIntent(gate, intentId);
  // Wallet proof first, THEN the per-wallet limit: an anonymous or unlinked caller never counts against a wallet.
  await requireVerifiedWallet(gate, row.taker);
  await gate.wallet(row.taker);
  if (row.status === "landed" || row.status === "failed") return shape(row);
  // Strict here, no grace: this check comes before perps_claim_execute, which bounds the window intentStatus allows for.
  if (now > Date.parse(row.expires_at) && row.status === "created") throw new PerpsError("quote_expired", "this request expired, review it again");

  // Risk-reducing actions from an account with a perps footprint are never charged (see actions.ts riskReducing).
  const charged = row.kind === "register" || row.kind === "deposit" || row.kind === "order" || !(await hasPerpsFootprint(gate, row.taker));
  await checkCompliance(request.headers, row.taker, screeningDeps(gate.service, row.taker, charged ? () => gate.upstream("sanctions") : null));
  const edits = await verifySignedEquivalent(signedTransaction, row.message_hash, row.taker, preparedTransaction, () => perpsConfig().maxPriorityLamports);
  // What the wallet changed, never an address or an amount (resolved.ts describeDifference): the evidence that Solflare
  // or Phantom signed through the equivalence path.
  if (edits !== null) console.info(`[perps] wallet-edited transaction accepted: kind=${row.kind}; ${edits}`);
  const signature = signatureOf(signedTransaction, row.taker);
  if (!signature) throw new PerpsError("inspection_failed", "transaction rejected: not signed by the taker");

  const { data: claimed, error: claimError } = await gate.service.rpc("perps_claim_execute", { p_intent: intentId, p_user: gate.userId });
  if (claimError) throw new PerpsError("upstream_error", "could not start this, try again");
  // Not claimed: this call sends NOTHING (every send below runs only after a successful claim). Say what the row is now,
  // never "pending" for something no one sent. A newer prepare supersedes an unsigned intent (perps_create_intent marks
  // it failed/superseded), so a lost claim is usually terminal; "executing"/"pending" means another call holds or sent it.
  // Note for any future resolver of "executing" rows without a signature (a stale claim whose send never recorded):
  // such a row may have been sent, so it must NOT be written failed without a signature to look at; resolve it from
  // the chain or leave it pending.
  if (claimed !== true) {
    const current = await loadIntent(gate, intentId);
    if (current.status === "landed" || current.status === "failed") return shape(current);
    if (current.status === "executing" || current.status === "pending") return { status: "pending", ...(current.signature ? { signature: current.signature } : {}) };
    throw new PerpsError("upstream_error", "could not start this, try again");
  }

  // Keep the signed bytes (never for register: Phoenix sends that one with its onboarder signature) so /status can
  // rebroadcast them until they land or the blockhash dies. A failed store only loses the rebroadcast, never the send.
  if (row.kind !== "register") await storeSigned(gate, intentId, signedTransaction);
  try {
    const sent = row.kind === "register" ? await sendRegister(signedTransaction, row.taker, 32) : await sendRaw(signedTransaction);
    // Both return the transaction's first signature; trust ours (derived from the bytes the wallet signed).
    void sent;
    await record(gate, intentId, "pending", signature);
    return { status: "pending", signature };
  } catch (e) {
    // A config error means nothing was sent: never "maybe sent", so never recorded pending.
    if (e instanceof PerpsError && (e.code === "not_configured" || e.code === "not_enabled")) throw e;
    if (e instanceof SendRejected) {
      // A refused registration keeps its signature: Phoenix documents no error statuses (lib/perps/phoenix.ts REGISTER_REFUSED), so if a
      // refusal ever came after its submit, the row can still be matched to the chain.
      await record(gate, intentId, "failed", row.kind === "register" ? signature : undefined, "rejected");
      return { status: "failed", error: "rejected" };
    }
    // Outcome unknown (timeout, network, Phoenix hiccup): the transaction may still land. Keep it pending with its
    // signature: /status settles it by blockhash expiry, and the client may retry the same transaction.
    await record(gate, intentId, "pending", signature);
    return { status: "pending", signature };
  }
}

type HistoryRow = { id: string; created_at: string; kind: PerpsKind; symbol: string | null; side: "long" | "short" | null; notional_usd: string | number | null; status: string; signature: string | null; expires_at: string | null };

/**
 * GET /api/perps/history. Same rule as /api/perps/status (intentStatus): an unsigned intent is pending until it can no
 * longer be claimed (quoteIsDead), then failed, so the two never disagree.
 */
export async function listHistory(gate: Gate, now = Date.now()): Promise<HistoryItem[]> {
  const { data, error } = await gate.supabase
    .from("perps_intents")
    .select("id,created_at,kind,symbol,side,notional_usd,status,signature,expires_at")
    .order("created_at", { ascending: false })
    .limit(50)
    .returns<HistoryRow[]>();
  if (error) throw new PerpsError("upstream_error", "history unavailable");
  return (data ?? []).map((r) => ({
    intentId: r.id,
    createdAt: r.created_at,
    kind: r.kind,
    symbol: r.symbol,
    side: r.side,
    notionalUsd: r.notional_usd === null ? null : Number(r.notional_usd),
    status: r.status === "created" ? (quoteIsDead(r, now) ? "failed" : "pending") : r.status === "executing" ? "pending" : r.status,
    signature: r.signature,
  }));
}
