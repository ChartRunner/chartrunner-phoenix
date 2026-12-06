import "server-only";
import { getAddressDecoder } from "@solana/kit";
import { reportAlert } from "@/lib/report";
import { ttlCache } from "@/lib/swap/cache";
import { BUILDER_STATE_DISCRIMINATOR, builderStateOf, FLIGHT_PROGRAM, sameBytes, traderAccount } from "./pins";
import { accountHead } from "./rpc";
import type { BuilderConfig } from "./server";
import { PerpsError } from "./types";

/** The builder code in force: the fee in bps and the two accounts it is routed to (the collector defaults to the authority's trader account 0/0). */
export type ResolvedBuilder = { feeBps: number; authority: string; feeCollector: string };

export async function resolveBuilder(b: BuilderConfig): Promise<ResolvedBuilder> {
  return { feeBps: b.feeBps, authority: b.authority, feeCollector: b.feeCollector ?? (await traderAccount(b.authority, 0, 0)) };
}

/** builder_state account, measured on mainnet 2026-11-02: 216 bytes, owned by Flight. */
export const BUILDER_STATE_SIZE = 216;

const u64At = (d: Uint8Array, at: number): bigint => {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(d[at + i]!);
  return v;
};
const keyAt = (d: Uint8Array, at: number): string => getAddressDecoder().decode(d.slice(at, at + 32));

/**
 * Layout (measured, 144 accounts): [0..8) discriminator sha256("account:builder_state") | [8..40) builder authority |
 * [40..72) fee-collector trader account | [72..80) u64 version = 1 | [80..88) u64 fee bps | rest zero.
 * Throws not_configured unless the on-chain state is exactly the configured builder (so the fee shown is the fee charged).
 */
export async function checkBuilderState(account: { owner: string; data: Uint8Array } | null, expected: ResolvedBuilder): Promise<void> {
  const bad = (why: string): never => {
    throw new PerpsError("not_configured", `perps are unavailable: the on-chain builder fee does not match the configuration (${why})`);
  };
  if (!account) return bad("builder is not registered");
  if (account.owner !== FLIGHT_PROGRAM) return bad("wrong owner");
  const d = account.data;
  if (d.length !== BUILDER_STATE_SIZE) return bad("unexpected size");
  if (!sameBytes(d.subarray(0, 8), BUILDER_STATE_DISCRIMINATOR)) return bad("unexpected account type");
  if (keyAt(d, 8) !== expected.authority) return bad("different authority");
  if (u64At(d, 72) !== 1n) return bad("unknown version");
  if (u64At(d, 80) !== BigInt(expected.feeBps)) return bad("different fee");
  if (keyAt(d, 40) !== expected.feeCollector) return bad("different fee collector");
}

const verified = ttlCache<true>(60_000, 20);

/** Before every order: read builder_state (cached 60 s on success only) and require it to match. RPC and decode failures fail closed. */
export async function requireBuilderOnChain(b: ResolvedBuilder): Promise<void> {
  const key = `${b.authority}:${b.feeCollector}:${b.feeBps}`;
  if (verified.get(key)) return;
  const state = await builderStateOf(b.authority);
  const account = await accountHead(state, BUILDER_STATE_SIZE + 1);
  try {
    await checkBuilderState(account, b);
  } catch (e) {
    if (e instanceof PerpsError) reportAlert("perps-builder-mismatch", `perps alert: on-chain Flight builder_state does not match the configured builder (${e.message})`, "error");
    throw e;
  }
  verified.set(key, true);
}

export const clearBuilderCache = (): void => verified.clear();
