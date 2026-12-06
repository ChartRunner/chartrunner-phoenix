import "server-only";
import { isAddress } from "@solana/kit";
import { z } from "@/lib/zod";
import { usdcToRaw } from "./amount";
import { checkCompliance, checkPerpsGeo } from "./geo";
import { cancelAllIx, depositIxs, withdrawIxs } from "./ix";
import { inspectUnsigned, type Expect, type Inspected } from "./inspect";
import { buildCrossOrder, buildOrder, buildRegister, exchangeKeys, exchangeMarkets, exchangeStatus, inviteStatus, lotsToSize, markPrice, sizeToLots, ticksToUsd, tierLeverage, traderState, usdToTicks, type ExchangeKeys, type PhoenixIx, type PhoenixMarket, type TraderState } from "./phoenix";
import { decodeTraderCollateral, hasOracle, requireOracleAgreement, verifyMarket } from "./onchain";
import { MARKET_PINS, traderAccount } from "./pins";
import { latestBlockhash, priorityMicroLamports, requirePhoenixOwned, simulate, UNCAPPED, type Simulation } from "./rpc";
import { resolveBuilder } from "./builder";
import { crossCollateralRaw, crossFree, crossInUse, crossLegs, estimateWith, hawkeyeLiquidation, hawkeyeMargin, legFor } from "./crossAccount";
import { CONSERVATIVE, MarginInputError, marketInitialLots, type MarginLeg } from "./crossMargin";
import { perpsConfig, requireVerifiedWallet, type Gate, type PerpsConfig } from "./server";
import { screeningDeps } from "@/lib/swap/sanctions";
import { paidScope } from "@/lib/swap/upstream";
import { assemble, CU_MONEY, CU_ORDER, fitComputeUnits, stripSweeps } from "./tx";
import { TERMS_REQUIRED_MESSAGE, TERMS_UNKNOWN_MESSAGE, termsState } from "@/lib/legal/server";
import { ACK_VERSION, PerpsError, type MarginMode, type PerpsKind, type PerpsSide, type PrepareResponse, type PrepareSummary } from "./types";

/** How long an unsigned transaction stays executable. A "confirmed" blockhash lives about 60 s, so the server stops at 50. */
export const PREPARE_TTL_MS = 50_000;
export const DEFAULT_SLIPPAGE_BPS = 100;
export const MAX_SLIPPAGE_BPS = 300;
/** A limit order further than this from the mark would execute like a market order with no price protection (a typo guard). */
export const MAX_LIMIT_DEVIATION = 0.1;

const addr = z.string().refine((s) => isAddress(s), "invalid address");
const symbolSchema = z.string().regex(/^[A-Za-z0-9]{1,16}$/, "invalid market");
const slippage = z.number().int().min(1).max(MAX_SLIPPAGE_BPS).optional();

export const schemas = {
  register: z.object({ taker: addr }),
  deposit: z.object({ taker: addr, amount: z.string() }),
  withdraw: z.object({ taker: addr, amount: z.string() }),
  order: z.object({
    taker: addr,
    symbol: symbolSchema,
    side: z.enum(["long", "short"]),
    type: z.enum(["market", "limit"]),
    size: z.number().positive().finite(),
    leverage: z.number().min(1).max(100).finite(),
    price: z.number().positive().finite().optional(),
    reduceOnly: z.boolean().optional(),
    slippageBps: slippage,
    /** Absent = isolated. "cross" needs PERPS_CROSS_ENABLED (refused before anything is charged or called otherwise). */
    marginMode: z.enum(["isolated", "cross"]).optional(),
  }),
  close: z.object({ taker: addr, symbol: symbolSchema, slippageBps: slippage }),
  // 0 = the cross account: only with PERPS_CROSS_ENABLED (prepareCancel refuses it otherwise).
  cancel: z.object({ taker: addr, symbol: symbolSchema, subaccountIndex: z.number().int().min(0).max(63) }),
} as const;

export function parse<S extends keyof typeof schemas>(kind: S, raw: unknown): z.infer<(typeof schemas)[S]> {
  const parsed = schemas[kind].safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new PerpsError("invalid_request", `invalid request: ${issue?.path.join(".") || "body"} ${issue?.message ?? ""}`.trim());
  }
  return parsed.data as z.infer<(typeof schemas)[S]>;
}

const usd = (raw: bigint | number): number => Number(raw) / 1e6;

// ---- shared steps ----

type Step = { cfg: PerpsConfig };

/**
 * The gate every real-money route runs after parsing: config, verified wallet, per-wallet limit, geo, then for a `paid`
 * request the perps budget BEFORE the sanctions charge (a refused admit never burns a screening unit), then screening.
 * Paid: every new-risk action (order, deposit, register), and a risk-reducing one (close, cancel, withdraw) from an
 * account without a perps footprint (see riskReducing). Unpaid requests are never charged nor stopped by the breaker.
 */
async function admit(gate: Gate, request: Request, taker: string, paid: boolean, consents?: () => Promise<void>): Promise<Step> {
  const cfg = perpsConfig();
  await requireVerifiedWallet(gate, taker);
  // Only a verified wallet owner reaches the per-wallet limit (anonymous callers were refused above).
  await gate.wallet(taker);
  checkPerpsGeo(request.headers);
  // The account's own consents (terms gate, risk notice): read from our database, BEFORE the paid budget and the sanctions
  // screen, so a refused order costs no budget unit and no screening call.
  if (consents) await consents();
  if (paid) await gate.upstream("perps");
  // Unpaid (risk-reducing): screening misses take the daily budget, never the breaker (lib/swap/sanctions.ts admitRiskReducingScreen).
  await checkCompliance(request.headers, taker, screeningDeps(gate.service, taker, paid ? () => gate.upstream("sanctions") : null));
  return { cfg };
}

const perpsBusy = () => new PerpsError("upstream_busy", "perps are busy right now, try again in a few minutes");
/** A new-risk prepare runs as one paid request: Phoenix/RPC 429s inside it count toward the breaker and stop it. */
type Prepare = (gate: Gate, request: Request, raw: unknown, now?: number) => Promise<PrepareResponse>;
const paid =
  (fn: Prepare): Prepare =>
  (gate, request, raw, now) =>
    paidScope("perps", perpsBusy, () => fn(gate, request, raw, now));

/**
 * A DB-provable perps footprint: a landed deposit or order intent of this user for this taker. Read from our own
 * database only (no upstream call); a lookup error counts as no footprint (the request is then charged).
 */
export async function hasPerpsFootprint(gate: Gate, taker: string): Promise<boolean> {
  const { data, error } = await gate.service
    .from("perps_intents")
    .select("id")
    .eq("user_id", gate.userId)
    .eq("taker", taker)
    .eq("status", "landed")
    .in("kind", ["deposit", "order"])
    .limit(1)
    .maybeSingle();
  return !error && !!data;
}

type RiskReducing = (gate: Gate, request: Request, raw: unknown, now: number | undefined, paid: boolean) => Promise<PrepareResponse>;
/**
 * Close, cancel and withdraw are exempt from the paid-upstream budget and the breaker (a busy upstream must never trap
 * someone in a position) only for an account with a perps footprint. A fresh wallet without one could otherwise use
 * them as an unbudgeted path to the screening provider and Phoenix, so it goes through the paid path like an order.
 */
const riskReducing =
  (kind: "close" | "cancel" | "withdraw", fn: RiskReducing): Prepare =>
  async (gate, request, raw, now) => {
    const { taker } = parse(kind, raw);
    if (await hasPerpsFootprint(gate, taker)) return fn(gate, request, raw, now, false);
    return paidScope("perps", perpsBusy, () => fn(gate, request, raw, now, true));
  };

/**
 * While Phoenix is gated only allowlisted wallets can trade; say so instead of failing on-chain. With gatedOnboarding (PERPS_GATED_ONBOARDING)
 * there is no pre-check: Phoenix decides when its onboarder co-signs the registration (send-register-ixs), and deposit and order still
 * require an existing trader account (checked by their callers). Measured 2026-12-04: build-register-ixs builds for a wallet with
 * whitelisted: false, and the built registration simulates without error (lib/perps/README.md "Onboarding while gated").
 */
async function requireAccess(taker: string, cfg: PerpsConfig): Promise<void> {
  const status = await exchangeStatus();
  if (!status.active) throw new PerpsError("market_closed", "Phoenix is not accepting trades right now");
  if (status.gated && !cfg.gatedOnboarding) {
    // Fail closed: an unknown answer (null: the lookup failed) is not access.
    const invited = await inviteStatus(taker);
    if (invited === null) throw new PerpsError("exchange_gated", "Phoenix access required: we could not confirm this wallet is on Phoenix's access list. Try again, or request access at phoenix.trade");
    if (!invited) throw new PerpsError("exchange_gated", "Phoenix access required: Phoenix is invite-only right now and this wallet is not on its list. Request access at phoenix.trade");
  }
}

/** The terms gate (lib/legal/server.ts): only on orders that can add risk; close, cancel, withdraw and reduce-only are never blocked. */
async function requireTerms(gate: Gate): Promise<void> {
  const terms = await termsState(gate.service, gate.userId);
  if (terms === "unknown") throw new PerpsError("upstream_error", TERMS_UNKNOWN_MESSAGE);
  if (terms === "required") throw new PerpsError("terms_required", TERMS_REQUIRED_MESSAGE);
}

async function requireAck(gate: Gate): Promise<void> {
  const { data, error } = await gate.service.from("perps_acks").select("version").eq("user_id", gate.userId).eq("version", ACK_VERSION).maybeSingle<{ version: string }>();
  if (error) throw new PerpsError("upstream_error", "could not check the risk acknowledgement, try again");
  if (data?.version !== ACK_VERSION) throw new PerpsError("ack_required", "read and accept the risk notice before your first real order");
}

/**
 * The Phoenix market for `symbol`, which must be in the operator allowlist unless `anyListed` (closing and cancelling stay possible).
 * The result is NOT what the API said: accounts come from the pin map and tick size / lot decimals are decoded from the chain (./onchain.ts).
 */
async function marketFor(cfg: PerpsConfig, symbol: string, anyListed = false): Promise<PhoenixMarket> {
  if (!anyListed && !cfg.markets.includes(symbol)) throw new PerpsError("market_not_allowed", "this market is not available for real trading");
  const m = (await exchangeMarkets()).find((x) => x.symbol === symbol);
  if (!m) throw new PerpsError("market_not_allowed", "this market is not listed on Phoenix");
  if (m.marketStatus !== "active") throw new PerpsError("market_closed", "this market is closed right now");
  return verifyMarket(m);
}

/**
 * Phoenix's mark price, checked against Pyth. Opening risk requires the independent price (a market without a feed cannot be opened);
 * a risk-reducing close of a market without a feed goes ahead on the API mark alone (its price limit only bounds slippage).
 */
async function checkedMark(symbol: string, required: boolean): Promise<number> {
  const mark = await markPrice(symbol);
  if (hasOracle(symbol) || required) await requireOracleAgreement(symbol, mark);
  return mark;
}

/** Sum of the signed position lots of `symbol` across all the trader's subaccounts, and where the largest one lives. */
function positionOf(state: TraderState, symbol: string): { lots: bigint; subaccount: number | null } {
  let total = 0n;
  let best: { sub: number; abs: bigint } | null = null;
  for (const s of state.subaccounts) {
    for (const p of s.positions) {
      if (p.symbol !== symbol) continue;
      const l = BigInt(p.basePositionLots);
      total += l;
      const abs = l < 0n ? -l : l;
      if (abs > 0n && (!best || abs > best.abs)) best = { sub: s.subaccountIndex, abs };
    }
  }
  return { lots: total, subaccount: best?.sub ?? null };
}

/** Lots still resting in `symbol` across every subaccount, both sides and any order that could add exposure (reduce-only orders cannot). */
function restingLots(state: TraderState, symbol: string): bigint {
  let total = 0n;
  for (const s of state.subaccounts) {
    for (const g of s.orders) {
      if (g.symbol !== symbol) continue;
      for (const o of g.orders) {
        if (o.reduceOnly === true) continue;
        if (!/^[0-9]{1,30}$/.test(o.sizeRemainingLots)) throw new PerpsError("upstream_error", "Phoenix returned an unexpected order size");
        total += BigInt(o.sizeRemainingLots);
      }
    }
  }
  return total;
}

const crossCollateral = crossCollateralRaw;

/**
 * Withdraw guard (applies with or without PERPS_CROSS_ENABLED). The withdrawal leaves the cross account (subaccount 0), and positions or
 * resting orders there (for example opened on phoenix.trade) use part of its collateral as margin: the amount must fit in the FREE
 * collateral, not the whole balance. Free collateral: Hawkeye's withdrawable collateral when its view agrees with the API, else the
 * conservative local estimate (./crossMargin.ts: no positive uPnL, no SOL collateral, strictest risk factors). When neither can be
 * computed while margin is in use, the withdrawal is refused (fail closed).
 * Phoenix's own health check and the simulation in finish() stay behind it.
 */
async function requireWithdrawable(taker: string, state: TraderState, keys: ExchangeKeys, amountRaw: bigint): Promise<void> {
  if (!crossInUse(state)) return;
  // Hawkeye's withdrawable figure when it answers and agrees with the API's collateral (./crossAccount.ts crossFree), else the local one.
  const est = await crossFree(taker, state, keys, perpsConfig().maxLeverage);
  if (!est) throw new PerpsError("upstream_error", "could not check the margin your cross-margin positions use, so nothing was built. Try again, or withdraw on phoenix.trade");
  if (est.withdrawableUnknown) throw new PerpsError("upstream_error", "Your cross margin can't be checked right now, so withdrawals are paused for a moment. Try again shortly, or withdraw directly on phoenix.trade.");
  const free = est.withdrawableLots < 0n ? 0n : est.withdrawableLots;
  if (amountRaw > free) throw new PerpsError("insufficient_funds", `margin in use: your cross-margin positions and orders need part of your Phoenix balance, so at most about $${usd(free).toFixed(2)} can be withdrawn now`);
}

type Persist = {
  kind: PerpsKind;
  symbol?: string;
  side?: PerpsSide;
  orderType?: "market" | "limit";
  baseLots?: bigint;
  notionalUsd?: number;
  collateralRaw?: bigint;
  leverage?: number;
  /** Opening orders: the least collateral the isolated subaccount may hold after the transaction (simulated), else it is refused. */
  minChildCollateralRaw?: bigint;
  /** Orders, closes and cancels: which account they trade (stored in perps_intents.margin_mode). */
  marginMode?: MarginMode;
  /** Orders: true when the order can add exposure (not reduce-only). Keys the per-market lock (perps_create_intent p_opening). */
  opening?: boolean;
};

/** Assemble, inspect, simulate, persist. `ixs` is whatever the builders returned; nothing past here trusts how it was built. */
async function finish(gate: Gate, cfg: PerpsConfig, taker: string, ixs: PhoenixIx[], expect: Expect, keys: ExchangeKeys, persist: Persist, now: number): Promise<{ response: Omit<PrepareResponse, "summary" | "warnings">; inspected: Inspected }> {
  // The compute budget is the most the transaction may use, and the priority fee is paid on the budget, not on what it used:
  // build with the flow's maximum first (tx.ts CU_ORDER / CU_MONEY), simulate, then rebuild with what the simulation used plus
  // headroom (tx.ts fitComputeUnits) and simulate that too (plan perps-cu-limit). Registration carries no compute-budget
  // instruction: Phoenix builds it.
  const maxCu = persist.kind === "register" ? null : persist.kind === "order" || persist.kind === "close" ? CU_ORDER : CU_MONEY;
  // The price follows the network's load (rpc.ts priorityMicroLamports, never below the configured floor), and is capped per
  // budget: at the price where the whole budget costs PERPS_MAX_PRIORITY_LAMPORTS minus one signature (5 000) and the
  // inspector's round-up (1), so its cap always holds; never below 0. Fetched alongside the blockhash, so the estimate never
  // eats into the blockhash's lifetime.
  const [blockhash, estimate] = await Promise.all([
    latestBlockhash(),
    maxCu === null ? Promise.resolve(cfg.priorityMicroLamports) : priorityMicroLamports(ixs.flatMap((i) => i.keys.filter((k) => k.isWritable).map((k) => k.pubkey)), cfg.priorityMicroLamports, UNCAPPED),
  ]);
  const priceFor = (limit: number | null): bigint => {
    if (limit === null) return estimate;
    const ceiling = ((cfg.maxPriorityLamports - 5_001n) * 1_000_000n) / BigInt(limit);
    const hi = ceiling < 0n ? 0n : ceiling;
    return estimate < hi ? estimate : hi;
  };
  const builder = await resolveBuilder(cfg.builder);
  const prepare = async (limit: number | null) => {
    const built = assemble(taker, ixs, blockhash, priceFor(limit), limit);
    const inspected = await inspectUnsigned(built.base64, { taker, expect, keys, maxPriorityLamports: cfg.maxPriorityLamports, builder, requireOwned: requirePhoenixOwned });
    const watch = persist.minChildCollateralRaw !== undefined && inspected.subaccount !== null ? [await traderAccount(taker, 0, inspected.subaccount)] : [];
    return { built, inspected, watch, sim: await simulate(built.base64, watch) };
  };

  // A doomed transaction would still cost the user a fee: refuse it early, in plain words. An unreachable RPC is not a refusal.
  const refuse = (sim: Simulation & { ok: false }): never => {
    if (sim.reason === "insufficient_funds") throw new PerpsError("insufficient_funds", "not enough balance (or SOL for network fees and account rent) for this");
    throw new PerpsError("simulation_failed", "the network would reject this transaction, nothing was sent");
  };
  let run = await prepare(maxCu);
  if (run.sim && !run.sim.ok) refuse(run.sim);
  // No reading of what the simulation used (RPC unreachable, or no unitsConsumed): the maximum, never a guessed budget.
  const used = run.sim?.ok ? run.sim.unitsConsumed : null;
  if (maxCu !== null && used !== null && used > 0) {
    const fit = fitComputeUnits(used, maxCu);
    if (fit < maxCu) {
      // A 429 here stops the prepare like every other paid call (rpc.ts simulate rethrows upstream_busy).
      const tight = await prepare(fit);
      if (tight.sim?.ok) run = tight;
      // The tighter budget itself was too small: keep the maximum, which passed. Any other refusal is the same as the
      // maximum's would be (the state changed between the two simulations): refuse it now, not after the user signed.
      // Unreachable on the second try: keep the maximum, the only one simulated.
      else if (tight.sim && tight.sim.reason !== "compute_budget") refuse(tight.sim);
    }
  }
  const { built, inspected, watch, sim } = run;

  // The collateral the position keeps must be what the review shows (less the taker fee): a post-open sweep must not have taken it back.
  if (sim?.ok && watch.length > 0 && persist.minChildCollateralRaw !== undefined) {
    const data = sim.accounts[0];
    const left = data ? decodeTraderCollateral(data) : null;
    if (left !== null && left < persist.minChildCollateralRaw) throw new PerpsError("inspection_failed", "transaction rejected: the collateral left in the position would be below the margin shown");
  }

  const expiresAt = now + PREPARE_TTL_MS;
  const { data, error } = await gate.service.rpc("perps_create_intent", {
    p_user: gate.userId,
    p_taker: taker,
    p_kind: persist.kind,
    p_symbol: persist.symbol ?? null,
    p_side: persist.side ?? null,
    p_order_type: persist.orderType ?? null,
    p_base_lots: persist.baseLots?.toString() ?? null,
    p_notional: persist.notionalUsd ?? null,
    p_collateral: persist.collateralRaw?.toString() ?? null,
    p_leverage: persist.leverage ?? null,
    p_message_hash: inspected.messageHash,
    p_blockhash: blockhash.blockhash,
    p_last_valid_height: blockhash.lastValidBlockHeight.toString(),
    p_expires_at: new Date(expiresAt).toISOString(),
    // Deposits: the cap is cumulative over 24 h and enforced inside the database, under a per-user lock.
    p_max_deposit_raw: persist.kind === "deposit" && cfg.maxDepositUsd !== null ? Math.round(cfg.maxDepositUsd * 1e6) : null,
    // The builder fee the order was built with (the database keeps it for order and close only): the base of the fee estimate on the fills.
    p_fee_bps: persist.kind === "order" || persist.kind === "close" ? cfg.builder.feeBps : null,
    // 20261117100001: the lock, order_in_flight and supersede follow p_opening (a cross open moves no collateral). Sent for CROSS intents
    // only: an isolated one is fully described by the old rule (opening = it moves collateral) and the column defaults, so a deploy that
    // lands before the migration still matches the old function for every isolated flow (only a cross request needs the migration).
    ...(persist.marginMode === "cross" ? { p_margin_mode: "cross" } : {}),
    ...(persist.marginMode === "cross" && persist.kind === "order" && persist.opening !== undefined ? { p_opening: persist.opening } : {}),
  });
  if (error?.message?.includes("order_in_flight")) throw new PerpsError("order_in_flight", "you already have an order being placed in this market, wait for it to finish");
  if (error?.message?.includes("deposit_cap")) throw new PerpsError("size_cap", `deposits are capped at $${cfg.maxDepositUsd} in total per 24 hours`);
  if (error || typeof data !== "string") throw new PerpsError("upstream_error", "could not record the request, try again");
  return { response: { intentId: data, transaction: built.base64, expiresAt }, inspected };
}

const summaryBase = (kind: PerpsKind, inspected: Inspected): Pick<PrepareSummary, "kind" | "networkFeeLamports" | "rentCeilingLamports"> => ({ kind, networkFeeLamports: inspected.networkFeeLamports, rentCeilingLamports: inspected.rentCeilingLamports });

// ---- register ----

export const prepareRegister = paid(async function prepareRegister(gate: Gate, request: Request, raw: unknown, now = Date.now()): Promise<PrepareResponse> {
  const req = parse("register", raw);
  const { cfg } = await admit(gate, request, req.taker, true);
  await requireAccess(req.taker, cfg);
  if (await traderState(req.taker)) throw new PerpsError("invalid_request", "this wallet already has a Phoenix account");
  const keys = await exchangeKeys();
  // The smallest account Phoenix allows (32 positions) keeps the one-time rent down.
  const built = await buildRegister(req.taker, 32);
  if (built.txFeePayer !== req.taker) throw new PerpsError("upstream_error", "Phoenix returned an unexpected registration");
  const { response, inspected } = await finish(gate, cfg, req.taker, built.instructions, { kind: "register", onboarder: built.traderOnboarder }, keys, { kind: "register" }, now);
  return { ...response, summary: summaryBase("register", inspected), warnings: [] };
});

// ---- deposit / withdraw ----

export const prepareDeposit = paid(async function prepareDeposit(gate: Gate, request: Request, raw: unknown, now = Date.now()): Promise<PrepareResponse> {
  const req = parse("deposit", raw);
  const { cfg } = await admit(gate, request, req.taker, true);
  const amountRaw = usdcToRaw(req.amount);
  if (cfg.maxDepositUsd !== null && usd(amountRaw) > cfg.maxDepositUsd) throw new PerpsError("size_cap", `deposits are capped at $${cfg.maxDepositUsd} in total per 24 hours`);
  await requireAccess(req.taker, cfg);
  if (!(await traderState(req.taker))) throw new PerpsError("not_registered", "register your Phoenix account first");
  const keys = await exchangeKeys();
  const ixs = await depositIxs(req.taker, amountRaw, keys);
  const { response, inspected } = await finish(gate, cfg, req.taker, ixs, { kind: "deposit", amountRaw }, keys, { kind: "deposit", collateralRaw: amountRaw }, now);
  return { ...response, summary: { ...summaryBase("deposit", inspected), collateralRaw: amountRaw.toString() }, warnings: [] };
});

export const prepareWithdraw = riskReducing("withdraw", async function prepareWithdraw(gate, request, raw, now = Date.now(), charged): Promise<PrepareResponse> {
  const req = parse("withdraw", raw);
  const { cfg } = await admit(gate, request, req.taker, charged);
  const amountRaw = usdcToRaw(req.amount);
  const state = await traderState(req.taker);
  if (!state) throw new PerpsError("not_registered", "register your Phoenix account first");
  if (amountRaw > crossCollateral(state)) throw new PerpsError("insufficient_funds", "that is more than the collateral in your Phoenix account");
  const keys = await exchangeKeys();
  await requireWithdrawable(req.taker, state, keys, amountRaw);
  const ixs = await withdrawIxs(req.taker, amountRaw, keys);
  const { response, inspected } = await finish(gate, cfg, req.taker, ixs, { kind: "withdraw", amountRaw }, keys, { kind: "withdraw", collateralRaw: amountRaw }, now);
  return { ...response, summary: { ...summaryBase("withdraw", inspected), collateralRaw: amountRaw.toString() }, warnings: ["Phoenix may queue withdrawals and checks your account health first."] };
});

// ---- orders ----

const limitFor = (side: PerpsSide, m: PhoenixMarket, mark: number, bps: number): number => {
  // Market orders carry a worst-price limit: mark +/- slippage, rounded AWAY from the mark's favour (bid up, ask down) to whole ticks.
  const factor = side === "long" ? 1 + bps / 10_000 : 1 - bps / 10_000;
  return usdToTicks(m, mark * factor, side === "long" ? "ceil" : "floor");
};

/**
 * Where `symbol` is held: the cross account's position (subaccount 0, signed lots) and whether any isolated subaccount (1..63) holds a
 * position or a resting order in it.
 */
function modesIn(state: TraderState, symbol: string): { crossLots: bigint; crossOrders: boolean; isolated: boolean } {
  let crossLots = 0n;
  let crossOrders = false;
  let isolated = false;
  for (const s of state.subaccounts) {
    const pos = s.positions.filter((p) => p.symbol === symbol && BigInt(p.basePositionLots) !== 0n);
    const orders = s.orders.some((g) => g.symbol === symbol && g.orders.length > 0);
    if (s.subaccountIndex === 0) {
      for (const p of pos) crossLots += BigInt(p.basePositionLots);
      crossOrders ||= orders;
    } else if (pos.length > 0 || orders) isolated = true;
  }
  return { crossLots, crossOrders, isolated };
}

const lotsOfUsd = (v: number): bigint => (v > 0 ? BigInt(Math.ceil(v * 1e6)) : 0n);
const cantCheck = () => new PerpsError("upstream_error", "could not check the free collateral of your cross-margin account, so nothing was built. Try again in a moment");

/**
 * Cross admission: what this order adds to the account must fit in the account's FREE collateral (Hawkeye's when it answers and agrees
 * with the API, else the conservative local estimate; neither = refused). Added = the market's initial margin after minus before (tier of
 * the resulting size; a limit order at its limit-order risk factor) + taker and builder fees + the loss of filling at the worst price
 * instead of the mark. Separately, the leverage the user picked caps it: notional / leverage + fees must fit in the free collateral too.
 * Phoenix's program enforces its own margin on-chain; this refuses early, in plain words, and never more generously than the formulas.
 */
async function crossAdmission(
  taker: string,
  state: TraderState,
  keys: ExchangeKeys,
  m: PhoenixMarket,
  o: { symbol: string; side: PerpsSide; type: "market" | "limit"; lots: bigint; limitUsd: number; mark: number; leverage: number; notional: number; feeUsd: number },
  maxLeverage: number | null,
): Promise<{ marginUsedLots: bigint; free: NonNullable<Awaited<ReturnType<typeof crossFree>>> }> {
  const free = await crossFree(taker, state, keys, maxLeverage);
  if (!free) throw cantCheck();
  // Every leg is margined at min(Phoenix's tier, PERPS_MAX_LEVERAGE) here.
  const leg = legFor(state, o.symbol, m, o.mark, maxLeverage);
  if (!leg) throw cantCheck();
  const signed = o.side === "long" ? o.lots : -o.lots;
  const after = o.type === "market" ? { ...leg, positionLots: leg.positionLots + signed } : o.side === "long" ? { ...leg, restingBidLots: leg.restingBidLots + o.lots } : { ...leg, restingAskLots: leg.restingAskLots + o.lots };
  let marginUsedLots: bigint;
  try {
    marginUsedLots = marketInitialLots(after) - marketInitialLots(leg);
  } catch (e) {
    if (e instanceof MarginInputError) throw cantCheck();
    throw e;
  }
  if (marginUsedLots < 0n) marginUsedLots = 0n;
  const size = lotsToSize(m, o.lots);
  const worstLoss = lotsOfUsd(size * (o.side === "long" ? o.limitUsd - o.mark : o.mark - o.limitUsd));
  const fees = lotsOfUsd(o.feeUsd);
  const freeLots = free.freeLots < 0n ? 0n : free.freeLots;
  const need = marginUsedLots + fees + worstLoss;
  if (need > freeLots) throw new PerpsError("insufficient_funds", `not enough free collateral in your cross-margin account: this needs about $${usd(need).toFixed(2)}, about $${usd(freeLots).toFixed(2)} is free`);
  const atLeverage = lotsOfUsd(o.notional / o.leverage) + fees;
  if (atLeverage > freeLots) throw new PerpsError("insufficient_funds", `not enough free collateral for ${o.leverage}x: this needs about $${usd(atLeverage).toFixed(2)}, about $${usd(freeLots).toFixed(2)} is free`);
  if (maxLeverage !== null) await requireAccountLeverage(state, o, after, fees + worstLoss, maxLeverage);
  return { marginUsedLots, free };
}

/**
 * PERPS_MAX_LEVERAGE bounds the ACCOUNT, not each order (a per-order bound lets repeated orders converge to Phoenix's tier): the cross
 * account's total notional after the order, at the mark (every position plus every risk-increasing resting order, both sides) with the
 * order at its worst price, over its effective collateral without any positive-uPnL credit, must stay <= the cap. Computed from the local
 * legs only (Hawkeye credits uPnL); when they cannot be read, refused.
 */
async function requireAccountLeverage(state: TraderState, o: { symbol: string; lots: bigint; notional: number; mark: number }, afterLeg: MarginLeg, costLots: bigint, maxLeverage: number): Promise<void> {
  const legs = await crossLegs(state, maxLeverage);
  if (!legs) throw cantCheck();
  const others = legs.filter((l) => l.symbol !== o.symbol);
  // Effective collateral now (no positive uPnL credit), less what the order itself costs (fees and the worst-fill loss).
  const est = estimateWith(state, legs, CONSERVATIVE);
  if (!est) throw cantCheck();
  const notionalOf = (l: MarginLeg) => (Number((l.positionLots < 0n ? -l.positionLots : l.positionLots) + l.restingBidLots + l.restingAskLots) * l.markUsd) / 10 ** l.market.baseLotsDecimals;
  // The order itself at its worst price (not the mark), the rest of its market at the mark.
  const orderAtMark = (Number(o.lots) * o.mark) / 10 ** afterLeg.market.baseLotsDecimals;
  const total = others.reduce((a, l) => a + notionalOf(l), 0) + notionalOf(afterLeg) - orderAtMark + o.notional;
  const effective = Number(est.effectiveCollateralLots - costLots) / 1e6;
  if (effective <= 0 || total / effective > maxLeverage)
    throw new PerpsError("leverage_too_high", `cross-margin positions and orders are capped at ${maxLeverage}x your Phoenix balance (this would be about ${effective > 0 ? (total / effective).toFixed(1) : "unbounded"}x)`);
}

/** Open or add: market or limit, isolated (default) or cross margin, leverage inside Phoenix's tier for the size (and any operator caps). */
export const prepareOrder = paid(async function prepareOrder(gate: Gate, request: Request, raw: unknown, now = Date.now()): Promise<PrepareResponse> {
  const req = parse("order", raw);
  const cross = req.marginMode === "cross";
  // With the flag off, cross is not a request this server takes: refused before anything is charged or called.
  if (cross && !perpsConfig().crossEnabled) throw new PerpsError("invalid_request", "cross margin is not available");
  // Order: the free checks, then terms and the risk notice (admit's consents), then the paid upstream and sanctions screen; the cross
  // free-collateral read (crossAdmission) comes later still, so an order without accepted terms never reaches a paid call or a cross read.
  const { cfg } = await admit(gate, request, req.taker, true, async () => {
    if (req.reduceOnly !== true) await requireTerms(gate);
    await requireAck(gate);
  });
  const m = await marketFor(cfg, req.symbol);
  if (cross && m.isolatedOnly) throw new PerpsError("invalid_request", "this market is isolated-margin only on Phoenix");
  await requireAccess(req.taker, cfg);
  const state = await traderState(req.taker);
  if (!state) throw new PerpsError("not_registered", "register your Phoenix account first");
  const keys = await exchangeKeys();

  // One margin mode per market, both directions, decided here (Phoenix's API refuses an isolated order next to a cross position; what
  // its program does with a cross order next to an isolated position is not measured, so ChartRunner never builds one).
  const where = modesIn(state, req.symbol);
  if (cross && where.isolated) throw new PerpsError("margin_mode_conflict", "you hold an isolated position or open orders in this market: close or cancel them before trading it with cross margin");
  if (!cross && (where.crossLots !== 0n || where.crossOrders))
    throw new PerpsError(
      "margin_mode_conflict",
      cfg.crossEnabled ? "you hold a cross-margin position or open orders in this market: trade it with cross margin, or close and cancel them first" : "you hold a cross-margin position or open orders in this market on Phoenix; close or cancel them there first",
    );

  const lots = sizeToLots(m, req.size);
  if (lots < 1) throw new PerpsError("invalid_request", `size is below the minimum of ${lotsToSize(m, 1)}`);
  // Past 2^53 lots a size cannot be represented exactly (and is far beyond any market's depth): refuse it, never a 500.
  if (!Number.isSafeInteger(lots)) throw new PerpsError("invalid_request", "size is too large");
  const lotsB = BigInt(lots);
  const reduceOnly = req.reduceOnly === true;
  const mark = await checkedMark(req.symbol, !reduceOnly);
  const slip = req.slippageBps ?? DEFAULT_SLIPPAGE_BPS;

  let limitTicks: number;
  if (req.type === "limit") {
    if (req.price === undefined) throw new PerpsError("invalid_request", "a limit order needs a price");
    if (Math.abs(req.price - mark) / mark > MAX_LIMIT_DEVIATION) throw new PerpsError("invalid_request", `limit price must be within ${MAX_LIMIT_DEVIATION * 100}% of the market price`);
    limitTicks = usdToTicks(m, req.price, req.side === "long" ? "floor" : "ceil");
    if (limitTicks < 1) throw new PerpsError("invalid_request", "invalid limit price");
  } else limitTicks = limitFor(req.side, m, mark, slip);
  const limitUsd = ticksToUsd(m, limitTicks);

  // Notional at the WORST price the order may execute at, plus the position it adds to.
  const notional = lotsToSize(m, lotsB) * Math.max(limitUsd, mark);
  const held = positionOf(state, req.symbol);
  const heldSize = lotsToSize(m, held.lots < 0n ? -held.lots : held.lots);
  // Resting orders count as if they had filled: the cap is on what the market could hold, not on what it holds this second.
  const restingSize = lotsToSize(m, restingLots(state, req.symbol));
  const resulting = reduceOnly ? 0 : notional + (heldSize + restingSize) * mark;
  if (!reduceOnly && cfg.maxNotionalUsd !== null && resulting > cfg.maxNotionalUsd) throw new PerpsError("size_cap", `real positions and resting orders are capped at $${cfg.maxNotionalUsd} per market (this would be about $${resulting.toFixed(2)})`);
  // Phoenix's tier for the size the market would hold (position + resting orders + this order); reduce-only adds nothing.
  // An operator PERPS_MAX_LEVERAGE, if set, can only lower it.
  const tierLots = reduceOnly ? 0n : (held.lots < 0n ? -held.lots : held.lots) + restingLots(state, req.symbol) + lotsB;
  const venueLev = tierLeverage(m, tierLots);
  const maxLev = cfg.maxLeverage === null ? venueLev : Math.min(cfg.maxLeverage, venueLev);
  if (req.leverage > maxLev) throw new PerpsError("leverage_too_high", `leverage is capped at ${maxLev}x for this position size`);
  if (reduceOnly) {
    // Only reduce what exists, on the opposite side.
    const wantSign = req.side === "long" ? 1n : -1n;
    if (held.lots === 0n || (held.lots > 0n ? 1n : -1n) === wantSign) throw new PerpsError("invalid_request", "there is no open position this order could reduce");
    if (lotsB > (held.lots < 0n ? -held.lots : held.lots)) throw new PerpsError("invalid_request", "a reduce-only order cannot be larger than the open position");
  }

  const builderRate = cfg.builder.feeBps / 10_000;
  const feeBps = Math.round(m.takerFee * 10_000 * 100) / 100;
  const market = { marketPubkey: m.marketPubkey, splinePubkey: m.splinePubkey };
  const warnings: string[] = [];
  if (req.type === "limit") warnings.push("A limit order that crosses the book fills at once and pays the taker fee; otherwise it rests until it fills or you cancel it.");

  if (cross) {
    // The whole cross account is the margin: nothing is moved, the order goes to subaccount 0, built here (Phoenix has no HTTP builder for it).
    const admission = reduceOnly ? null : await crossAdmission(req.taker, state, keys, m, { symbol: req.symbol, side: req.side, type: req.type, lots: lotsB, limitUsd, mark, leverage: req.leverage, notional, feeUsd: notional * (m.takerFee + builderRate) }, cfg.maxLeverage);
    const ix = await buildCrossOrder(req.taker, market, keys, { type: req.type, side: req.side, priceTicks: BigInt(limitTicks), baseLots: lotsB, reduceOnly });
    // After the order, as Phoenix's own view program sees the account (simulation only, never signed). Used only when the pre-trade
    // Hawkeye answer agreed with the API in this request: the account must stay Safe with free collateral >= 0; the liquidation estimate
    // goes to the review. Hawkeye unavailable = the local admission above stands and the review shows no liquidation price.
    let liquidationPrice: number | null = null;
    if (admission?.free.source === "hawkeye") {
      const pin = MARKET_PINS[req.symbol];
      const [after, liq] = await Promise.all([hawkeyeMargin(req.taker, keys, [ix]), pin ? hawkeyeLiquidation(req.taker, keys, pin.assetId, [ix]) : Promise.resolve(null)]);
      if (after && (after.riskTier !== "safe" || after.freeCollateralLots < 0n)) throw new PerpsError("insufficient_funds", "not enough free collateral in your cross-margin account for this order (Phoenix's own margin check would not leave the account safe)");
      if (liq && liq.status === "found" && liq.side !== "flat" && liq.liquidationPriceTicks > 0n) liquidationPrice = ticksToUsd(m, liq.liquidationPriceTicks);
    }
    const expect: Expect = { kind: "order", market, side: req.side, orderType: req.type, baseLots: lotsB, reduceOnly, limitTicks: BigInt(limitTicks), collateralRaw: null, marginMode: "cross" };
    const { response, inspected } = await finish(gate, cfg, req.taker, [ix], expect, keys, { kind: "order", symbol: req.symbol, side: req.side, orderType: req.type, baseLots: lotsB, notionalUsd: notional, leverage: req.leverage, marginMode: "cross", opening: !reduceOnly }, now);
    if (inspected.subaccount !== 0) throw new PerpsError("inspection_failed", "transaction rejected: it does not trade your cross-margin account");
    if (!reduceOnly) warnings.push("Cross margin: this position shares your whole Phoenix balance with your other cross positions; a liquidation can close any of them.");
    return {
      ...response,
      summary: {
        ...summaryBase("order", inspected),
        symbol: req.symbol,
        side: req.side,
        orderType: req.type,
        size: lotsToSize(m, lotsB),
        baseLots: lotsB.toString(),
        price: limitUsd,
        markPrice: mark,
        notionalUsd: notional,
        leverage: req.leverage,
        feeUsd: notional * m.takerFee,
        feeBps,
        builderFeeBps: cfg.builder.feeBps,
        builderFeeUsd: notional * builderRate,
        liquidationPrice,
        reduceOnly,
        marginMode: "cross",
        ...(admission ? { marginUsedUsd: usd(admission.marginUsedLots), freeCollateralUsd: usd(admission.free.freeLots < 0n ? 0n : admission.free.freeLots), marginSource: admission.free.source } : {}),
      },
      warnings,
    };
  }

  // Isolated margin: the leverage you pick decides how much collateral is moved into the position's own subaccount.
  // collateral = notional / leverage, plus the taker and builder fees, rounded up to a whole micro-USDC.
  let collateralRaw: bigint | null = null;
  if (!reduceOnly) {
    // Phoenix's taker fee plus ChartRunner's builder fee, both charged against the isolated collateral.
    const fee = notional * (m.takerFee + builderRate);
    collateralRaw = BigInt(Math.ceil(((notional / req.leverage) + fee) * 1e6));
    if (collateralRaw > crossCollateral(state)) throw new PerpsError("insufficient_funds", `not enough collateral: this needs $${usd(collateralRaw).toFixed(2)} in your Phoenix account`);
  }

  const built = await buildOrder(req.type, {
    authority: req.taker,
    symbol: req.symbol,
    side: req.side === "long" ? "bid" : "ask",
    numBaseLots: lots,
    isReduceOnly: reduceOnly,
    ...(collateralRaw !== null ? { transferAmount: Number(collateralRaw) } : {}),
    ...(req.type === "market" ? { maxPriceInTicks: limitTicks } : { priceInTicks: limitTicks, isPostOnly: false }),
    allowCrossAndIsolatedForAsset: false,
  });
  const expect: Expect = { kind: "order", market, side: req.side, orderType: req.type, baseLots: lotsB, reduceOnly, limitTicks: BigInt(limitTicks), collateralRaw };
  // Phoenix appends sweeps (child -> cross) after an open. Measured against mainnet they moved nothing, but they are not part of
  // what the review shows, and one that took margin back would raise the leverage above the shown cap: an opening order carries none.
  const ixs = reduceOnly ? built.instructions : stripSweeps(built.instructions);
  // The position keeps the collateral shown, less the fees (taker + builder, priced at 1.5x for rounding and the worst fill).
  const minChild = collateralRaw !== null ? collateralRaw - BigInt(Math.ceil(notional * (m.takerFee + builderRate) * 1.5 * 1e6)) - 1_000n : undefined;
  const { response, inspected } = await finish(gate, cfg, req.taker, ixs, expect, keys, { kind: "order", symbol: req.symbol, side: req.side, orderType: req.type, baseLots: lotsB, notionalUsd: notional, ...(collateralRaw !== null ? { collateralRaw } : {}), ...(minChild !== undefined ? { minChildCollateralRaw: minChild } : {}), leverage: req.leverage, marginMode: "isolated", opening: !reduceOnly }, now);

  const liq = built.estimatedLiquidationPriceUsd;
  if (inspected.rentCeilingLamports > 0) warnings.push("A first position in a new isolated account costs a small one-time account rent in SOL.");
  return {
    ...response,
    summary: {
      ...summaryBase("order", inspected),
      symbol: req.symbol,
      side: req.side,
      orderType: req.type,
      size: lotsToSize(m, lotsB),
      baseLots: lotsB.toString(),
      price: limitUsd,
      markPrice: mark,
      notionalUsd: notional,
      leverage: req.leverage,
      ...(collateralRaw !== null ? { collateralRaw: collateralRaw.toString() } : {}),
      feeUsd: notional * m.takerFee,
      feeBps,
      builderFeeBps: cfg.builder.feeBps,
      builderFeeUsd: notional * builderRate,
      liquidationPrice: typeof liq === "number" && liq > 0 ? liq : null,
      reduceOnly,
      marginMode: "isolated",
    },
    warnings,
  };
});

/** Close a whole position with a reduce-only market order on the opposite side (isolated subaccount, or the cross account with the flag on). */
export const prepareClose = riskReducing("close", async function prepareClose(gate, request, raw, now = Date.now(), charged): Promise<PrepareResponse> {
  const req = parse("close", raw);
  const { cfg } = await admit(gate, request, req.taker, charged);
  const m = await marketFor(cfg, req.symbol, true);
  const state = await traderState(req.taker);
  if (!state) throw new PerpsError("not_registered", "register your Phoenix account first");
  const keys = await exchangeKeys();
  const held = positionOf(state, req.symbol);
  if (held.lots === 0n || held.subaccount === null) throw new PerpsError("invalid_request", "there is no open position in this market");
  const isCross = held.subaccount === 0;
  if (isCross && !cfg.crossEnabled) throw new PerpsError("invalid_request", "this position is in your cross-margin account; close it on phoenix.trade");
  // A cross close reduces exactly the cross account's position (never an isolated one in the same market).
  const signedLots = isCross ? modesIn(state, req.symbol).crossLots : held.lots;
  const side: PerpsSide = signedLots > 0n ? "short" : "long";
  const lots = signedLots < 0n ? -signedLots : signedLots;
  const mark = await checkedMark(req.symbol, false);
  const limitTicks = limitFor(side, m, mark, req.slippageBps ?? DEFAULT_SLIPPAGE_BPS);
  const market = { marketPubkey: m.marketPubkey, splinePubkey: m.splinePubkey };
  const ixs = isCross
    ? [await buildCrossOrder(req.taker, market, keys, { type: "market", side, priceTicks: BigInt(limitTicks), baseLots: lots, reduceOnly: true })]
    : (await buildOrder("market", { authority: req.taker, symbol: req.symbol, side: side === "long" ? "bid" : "ask", numBaseLots: Number(lots), isReduceOnly: true, maxPriceInTicks: limitTicks, allowCrossAndIsolatedForAsset: false })).instructions;
  const marginMode: MarginMode = isCross ? "cross" : "isolated";
  const expect: Expect = { kind: "close", market, side, orderType: "market", baseLots: lots, reduceOnly: true, limitTicks: BigInt(limitTicks), collateralRaw: null, marginMode };
  const notional = lotsToSize(m, lots) * mark;
  const { response, inspected } = await finish(gate, cfg, req.taker, ixs, expect, keys, { kind: "close", symbol: req.symbol, side, orderType: "market", baseLots: lots, notionalUsd: notional, marginMode }, now);
  if (inspected.subaccount !== held.subaccount) throw new PerpsError("inspection_failed", "transaction rejected: it closes a different account than the position's");
  return {
    ...response,
    summary: { ...summaryBase("close", inspected), symbol: req.symbol, side, orderType: "market", size: lotsToSize(m, lots), baseLots: lots.toString(), price: ticksToUsd(m, limitTicks), markPrice: mark, notionalUsd: notional, feeUsd: notional * m.takerFee, feeBps: Math.round(m.takerFee * 10_000 * 100) / 100, builderFeeBps: cfg.builder.feeBps, builderFeeUsd: (notional * cfg.builder.feeBps) / 10_000, reduceOnly: true, marginMode },
    warnings: [],
  };
});

/** Cancel every resting order the wallet has in one market of one subaccount (an isolated one, or the cross account 0 with the flag on). */
export const prepareCancel = riskReducing("cancel", async function prepareCancel(gate, request, raw, now = Date.now(), charged): Promise<PrepareResponse> {
  const req = parse("cancel", raw);
  if (req.subaccountIndex === 0 && !perpsConfig().crossEnabled) throw new PerpsError("invalid_request", "orders in your cross-margin account are cancelled on phoenix.trade");
  const { cfg } = await admit(gate, request, req.taker, charged);
  const m = await marketFor(cfg, req.symbol, true);
  const state = await traderState(req.taker);
  if (!state) throw new PerpsError("not_registered", "register your Phoenix account first");
  const sub = state.subaccounts.find((s) => s.subaccountIndex === req.subaccountIndex);
  if (!sub || !sub.orders.some((o) => o.symbol === req.symbol && o.orders.length > 0)) throw new PerpsError("invalid_request", "there are no open orders to cancel here");
  const keys = await exchangeKeys();
  const market = { marketPubkey: m.marketPubkey, splinePubkey: m.splinePubkey };
  const ix = await cancelAllIx(req.taker, req.subaccountIndex, market, keys);
  const { response, inspected } = await finish(gate, cfg, req.taker, [ix], { kind: "cancel", subaccount: req.subaccountIndex, market }, keys, { kind: "cancel", symbol: req.symbol, marginMode: req.subaccountIndex === 0 ? "cross" : "isolated" }, now);
  return { ...response, summary: { ...summaryBase("cancel", inspected), symbol: req.symbol }, warnings: [] };
});
