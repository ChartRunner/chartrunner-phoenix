import { AccountRole, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, getBase64EncodedWireTransaction, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, type Address, type Blockhash, type Instruction } from "@solana/kit";
import { COMPUTE_BUDGET, PHOENIX_IX, PHOENIX_PROGRAM, startsWith } from "./pins";
import type { PhoenixIx } from "./phoenix";

/**
 * The most compute units each flow may ask for: the transaction is built and simulated with this first, then rebuilt with what
 * the simulation used plus headroom (fitComputeUnits, plan perps-cu-limit), because the priority fee is limit x price and is
 * paid on the limit, not on what was used. From simulateTransaction against mainnet state (2026-10-03): an isolated market open
 * that creates its subaccount used 789k CU, a limit open 819k, a close 164k, a withdraw 303k; with the Flight builder proxy
 * (issue #198; fixtures/simulate-flight.mjs, 2026-11-04): market open 769k -> 842k, limit open 772k -> 824k, close 173k -> 231k.
 * Landed on mainnet 2026-12-04 (getTransaction, wallet Cobg…): a 0.01 SOL isolated open with its subaccount 257,700 CU, its
 * close 242,988, deposits 27,810 and 36,887, withdraws 46,755 — while the budget was the 1.4M / 500k below. Matching cost grows
 * with the book levels a large taker order crosses, so orders may still ask for the 1.4M maximum (inspect.ts MAX_CU).
 */
export const CU_ORDER = 1_400_000;
export const CU_MONEY = 500_000;

/** Headroom over what the simulation used: the book can move between simulation and landing (more levels crossed, more CU). */
export const CU_HEADROOM_MIN = 50_000;

/**
 * The compute budget for a transaction whose simulation used `consumed` units: 20% and at least 50k above it, never above `max`.
 * Anything that is not a positive finite count of units keeps `max` (no budget from a reading that is not one).
 */
export function fitComputeUnits(consumed: number, max: number): number {
  if (!Number.isFinite(consumed) || consumed <= 0) return max;
  const units = Math.ceil(consumed);
  return Math.min(max, Math.max(Math.ceil((units * 6) / 5), units + CU_HEADROOM_MIN)); // x 1.2 in integers: 257_700 -> 309_240
}

const le = (n: bigint, bytes: number): number[] => Array.from({ length: bytes }, (_, i) => Number((n >> (8n * BigInt(i))) & 0xffn));

const role = (isSigner: boolean, isWritable: boolean): AccountRole => (isSigner ? (isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : isWritable ? AccountRole.WRITABLE : AccountRole.READONLY);

const toInstruction = (ix: PhoenixIx): Instruction => ({
  programAddress: ix.programId as Address,
  accounts: ix.keys.map((a) => ({ address: a.pubkey as Address, role: role(a.isSigner, a.isWritable) })),
  data: Uint8Array.from(ix.data),
});

export type BuiltTx = { base64: string };

/**
 * One v0 transaction, no address lookup tables, fee payer = `feePayer`, compute budget first, then `ixs` in order.
 * The result is what the inspector decodes and what the wallet signs: it is assembled HERE, so there is no
 * foreign transaction to trust, only foreign instructions (which ./inspect.ts then checks one by one).
 */
export function assemble(feePayer: string, ixs: readonly PhoenixIx[], blockhash: { blockhash: string; lastValidBlockHeight: bigint }, priorityMicroLamports: bigint, computeUnitLimit: number | null): BuiltTx {
  // null = no compute-budget instructions (registration, exactly the shape Phoenix's own onboarding example builds).
  const budget: PhoenixIx[] =
    computeUnitLimit === null
      ? []
      : [
    { programId: COMPUTE_BUDGET, keys: [], data: [2, ...le(BigInt(computeUnitLimit), 4)] },
    { programId: COMPUTE_BUDGET, keys: [], data: [3, ...le(priorityMicroLamports, 8)] },
  ];
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(feePayer as Address, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash.blockhash as Blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions([...budget, ...ixs].map(toInstruction), m),
  );
  return { base64: getBase64EncodedWireTransaction(compileTransaction(message)) };
}

/** `ixs` without Phoenix's child -> cross sweeps (collateral and native SOL). */
export const stripSweeps = (ixs: readonly PhoenixIx[]): PhoenixIx[] =>
  ixs.filter((i) => !(i.programId === PHOENIX_PROGRAM && (startsWith(i.data, PHOENIX_IX.transferCollateralChildToParent) || startsWith(i.data, PHOENIX_IX.transferNativeSolFromChildToParent))));
