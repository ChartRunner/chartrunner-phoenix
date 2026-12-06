import "server-only";
import { isAddress } from "@solana/kit";
import { serverEnv } from "@/lib/env.server";
import { mainnetRpcUrl } from "@/lib/sources/helius";
import { readCapped } from "@/lib/runs/body";
import { clientIp } from "@/lib/runs/ratelimit";
import { supabaseServer } from "@/lib/supabase/server";
import { hit, observeGlobal, requireVerifiedWallet as swapRequireVerifiedWallet, serviceClient, trustedPlatform, web3WalletOf, type Gate, type GateOptions } from "@/lib/swap/server";
import { SwapError } from "@/lib/swap/types";
import { SCREENING_UNAVAILABLE, sanctionsPaidDailyCap } from "@/lib/swap/sanctions";
import { admitDaily, admitUpstream, isProvenAccount, type Upstream } from "@/lib/swap/upstream";
import { expectedHost, originAllowed } from "@/lib/wallet/server";
import { perpsDevBlocked } from "./startup";
import { PerpsError, type ErrorCode } from "./types";
import { reportException } from "@/lib/report";
import { classifyAuthError } from "@/lib/auth/authFailure";
import { DECIDED_PERPS_FEE_BPS } from "./feePolicy";

export type { Gate, GateOptions };

/**
 * Server-side master switch, read at RUNTIME from the server-only PERPS_ENABLED (a NEXT_PUBLIC_ variable is inlined
 * at build time and so cannot be a runtime kill switch). NEXT_PUBLIC_PERPS_ENABLED only decides whether the UI
 * renders the REAL mode; both must be "true" for real perps to work end to end. Outside production the switch is also
 * refused unless PERPS_DEV_ALLOW=true (./startup.ts: geo and sanctions fail open there), at startup and here.
 */
export const perpsEnabled = (): boolean => process.env.PERPS_ENABLED === "true" && !perpsDevBlocked();

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export function errorResponse(e: unknown): Response {
  if (e instanceof PerpsError) return json({ error: e.code satisfies ErrorCode, message: e.message }, e.status);
  // Deliberately no details: amounts and wallets never reach logs.
  reportException("perps route", e);
  return json({ error: "upstream_error" satisfies ErrorCode, message: "unexpected error" }, 500);
}

/**
 * The swap helpers (wallet proof, sanctions screening, geo) throw SwapError with swap wording. Perps shows its own
 * fixed message per code, and the code itself keeps its meaning.
 */
export function asPerps(e: unknown): unknown {
  if (!(e instanceof SwapError)) return e;
  switch (e.code) {
    case "wallet_not_verified":
      return new PerpsError("wallet_not_verified", "connect and verify this wallet in your account before trading");
    case "sanctioned":
      return new PerpsError("sanctioned", "this wallet cannot use perps");
    case "geo_blocked":
      return new PerpsError("geo_blocked", "perps are not available in your region");
    case "not_configured":
      return new PerpsError("not_configured", "perps are unavailable right now");
    case "upstream_error":
      return new PerpsError("upstream_error", "could not complete the compliance check, try again");
    case "upstream_busy":
      return new PerpsError("upstream_busy", "perps are busy right now, try again in a few minutes");
    default:
      return new PerpsError("upstream_error", "unexpected error");
  }
}

/** Run swap-owned compliance code and surface its failures as PerpsError. */
export async function wrapped<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw asPerps(e);
  }
}

/** ChartRunner's Flight builder code: the fee in bps (decided 2026-11-02: 5) and the two accounts the fee is routed to. */
export type BuilderConfig = { feeBps: number; authority: string; /** null = the authority's Phoenix trader account 0/0 (resolveBuilder). */ feeCollector: string | null };
/**
 * Ceiling for the configured fee: 10 bps, the highest fee found among the 144 builder_state accounts on mainnet (2026-11-02),
 * and Hyperliquid's perps builder cap. What Flight's program itself allows is unknown; the on-chain value must equal this config anyway.
 */
export const MAX_BUILDER_FEE_BPS = 10;

export type PerpsConfig = {
  builder: BuilderConfig;
  apiUrl: string;
  rpcUrl: string;
  /** Optional operator caps; null (the default) means none from ChartRunner, only Phoenix's own limits apply. */
  maxNotionalUsd: number | null;
  maxLeverage: number | null;
  maxDepositUsd: number | null;
  /** Phoenix symbols, in display order. */
  markets: string[];
  maxPriorityLamports: bigint;
  /** FLOOR of the compute-unit price (micro-lamports per CU); actions.ts finish raises it to the network's estimate (rpc.ts priorityMicroLamports), capped by maxPriorityLamports. */
  priorityMicroLamports: bigint;
  /** PERPS_CROSS_ENABLED === "true" (server, runtime; default off): orders, closes and cancels may use the cross account (subaccount 0). */
  crossEnabled: boolean;
  /**
   * PERPS_GATED_ONBOARDING === "true" (server, runtime; default off): while Phoenix reports gated, ChartRunner does not pre-check the
   * invite list. Registration goes through Phoenix's API (build/send-register-ixs), where Phoenix's onboarder co-signs and so decides;
   * deposit and order still require an existing trader account. A refusal at send-register-ixs is reported as rejected, never pending.
   */
  gatedOnboarding: boolean;
};

export const DEFAULT_MARKETS = ["SOL-PERP", "BTC-PERP", "ETH-PERP"];
export const PHOENIX_API_DEFAULT = "https://perp-api.phoenix.trade";

/** Unset or exactly "none" (any case, surrounding spaces ignored) means no cap; anything else must be a valid number, never a silent default. */
const cap = (raw: string | undefined, ok: (n: number) => boolean, what: string): number | null => {
  if (raw === undefined || raw.trim().toLowerCase() === "none") return null;
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n) || !ok(n)) throw new PerpsError("not_configured", `perps are unavailable: ${what} is invalid`);
  return n;
};

/** "SOL-PERP" and "SOL" both name the Phoenix market SOL. Anything else invalid is dropped. */
export const marketSymbol = (id: string): string => id.trim().replace(/-PERP$/i, "");

/**
 * Perps never run fee-free: the fee in bps and the builder authority must be set and valid (the fee-collector trader account
 * is optional and defaults to the authority's trader account 0/0), else every route answers not_configured. Addresses are never defaulted or hardcoded.
 */
export function builderConfig(bpsRaw: string | undefined, authority: string | undefined, feeCollector: string | undefined): BuilderConfig {
  const bad = (what: string) => new PerpsError("not_configured", `perps are unavailable: ${what}`);
  if (!bpsRaw || !authority) throw bad("the ChartRunner builder fee is not configured");
  if (!/^[0-9]{1,4}$/.test(bpsRaw)) throw bad("PERPS_BUILDER_FEE_BPS is invalid");
  const feeBps = Number(bpsRaw);
  if (feeBps < 1 || feeBps > MAX_BUILDER_FEE_BPS) throw bad("PERPS_BUILDER_FEE_BPS is invalid");
  if (process.env.NODE_ENV === "production" && feeBps !== DECIDED_PERPS_FEE_BPS) throw bad(`PERPS_BUILDER_FEE_BPS must equal the approved ${DECIDED_PERPS_FEE_BPS} bps in production`);
  if (!isAddress(authority)) throw bad("PHOENIX_BUILDER_AUTHORITY is invalid");
  if (feeCollector !== undefined && feeCollector !== "" && !isAddress(feeCollector)) throw bad("PHOENIX_BUILDER_FEE_COLLECTOR is invalid");
  if (authority === feeCollector) throw bad("PHOENIX_BUILDER_FEE_COLLECTOR must be the authority's trader account, not the authority wallet");
  return { feeBps, authority, feeCollector: feeCollector || null };
}

export function perpsConfig(): PerpsConfig {
  const env = serverEnv();
  const builder = builderConfig(env.PERPS_BUILDER_FEE_BPS, env.PHOENIX_BUILDER_AUTHORITY, env.PHOENIX_BUILDER_FEE_COLLECTOR);
  const maxNotionalUsd = cap(env.PERPS_MAX_NOTIONAL_USD, (n) => n > 0, "PERPS_MAX_NOTIONAL_USD");
  const maxLeverage = cap(env.PERPS_MAX_LEVERAGE, (n) => n >= 1 && n <= 100, "PERPS_MAX_LEVERAGE");
  const maxDepositUsd = cap(env.PERPS_MAX_DEPOSIT_USD, (n) => n > 0, "PERPS_MAX_DEPOSIT_USD");
  const marketList = (env.PERPS_MARKETS ?? DEFAULT_MARKETS.join(",")).split(",").map(marketSymbol).filter(Boolean);
  if (marketList.length === 0 || !marketList.every((m) => /^[A-Za-z0-9]{1,16}$/.test(m))) throw new PerpsError("not_configured", "perps are unavailable: PERPS_MARKETS is invalid");
  const prioRaw = env.PERPS_MAX_PRIORITY_LAMPORTS ?? "1000000";
  if (!/^[0-9]{1,15}$/.test(prioRaw) || BigInt(prioRaw) < 5_000n) throw new PerpsError("not_configured", "perps are unavailable: PERPS_MAX_PRIORITY_LAMPORTS is invalid");
  const microRaw = env.PERPS_PRIORITY_MICROLAMPORTS ?? "20000";
  if (!/^[0-9]{1,12}$/.test(microRaw)) throw new PerpsError("not_configured", "perps are unavailable: PERPS_PRIORITY_MICROLAMPORTS is invalid");
  return {
    builder,
    apiUrl: (env.PERPS_API_URL ?? PHOENIX_API_DEFAULT).replace(/\/+$/, ""),
    rpcUrl: mainnetRpcUrl(env.PERPS_RPC_URL ?? env.SWAP_RPC_URL, env),
    maxNotionalUsd,
    maxLeverage,
    maxDepositUsd,
    markets: [...new Set(marketList)],
    maxPriorityLamports: BigInt(prioRaw),
    priorityMicroLamports: BigInt(microRaw),
    crossEnabled: env.PERPS_CROSS_ENABLED === "true",
    gatedOnboarding: env.PERPS_GATED_ONBOARDING === "true",
  };
}

/**
 * Common gate for every perps route, in this order: flag (404), configured (production also needs a trusted
 * platform and a derivable client address), same-origin, session (any Supabase session: guest, email or wallet),
 * then per-user and per-IP rate limits, then the observed (alert-only) global per-scope counter: immediately, or via
 * gate.wallet(taker) together with the per-wallet limit for routes that set walletLimit. Wallet ownership is checked
 * by the building and execute routes (requireVerifiedWallet) BEFORE gate.wallet(). Limits FAIL CLOSED when the
 * rate-limit backend does not answer: this guards a money path.
 * Throws PerpsError; callers answer with errorResponse().
 */
export async function perpsGate(request: Request, o: GateOptions): Promise<Gate> {
  if (!perpsEnabled()) throw new PerpsError("not_enabled", "not found");
  const supabase = await supabaseServer();
  const service = serviceClient();
  const host = expectedHost(request);
  if (!supabase || !service || !host) throw new PerpsError("not_configured", "perps are not configured");
  const production = process.env.NODE_ENV === "production";
  if (production && !trustedPlatform()) throw new PerpsError("not_configured", "perps are not configured");
  if (!originAllowed(request, host)) throw new PerpsError("bad_origin", "cross-origin request refused");
  const { data, error } = await supabase.auth.getUser();
  const authFailed = classifyAuthError(error, Boolean(data.user));
  if (authFailed) {
    console.warn(`perps gate: auth ${authFailed}`);
    throw authFailed === "unavailable" ? new PerpsError("auth_unavailable", "sign-in is unavailable right now, try again") : authFailed === "invalid" ? new PerpsError("session_invalid", "your session ended") : new PerpsError("not_authenticated", "sign in to trade");
  }
  if (!data.user) throw new PerpsError("not_authenticated", "sign in to trade");
  const window = o.windowSeconds ?? 600;
  if (!(await hit(service, `perps:${o.scope}:u:${data.user.id}`, o.userLimit, window))) throw new PerpsError("rate_limited", "too many requests, slow down");
  // Routes that pay an upstream per request (paid), or may (close, cancel, withdraw), bucket IPv6 by /48, not /64.
  const ip = clientIp(request.headers, o.ipv6Prefix ?? (o.paid ? 48 : 64));
  if (!ip && production) throw new PerpsError("not_configured", "perps are not configured");
  if (ip && !(await hit(service, `perps:${o.scope}:ip:${ip}`, o.ipLimit, window))) throw new PerpsError("rate_limited", "too many requests, slow down");
  const limited = () => new PerpsError("rate_limited", "too many requests, slow down");
  const global = () => observeGlobal(service, `perps:${o.scope}:global`, o.globalAlert, window, limited);
  const counted = new Set<string>();
  const wallet = async (taker: string) => {
    if (o.walletLimit === undefined) throw new Error(`perps scope ${o.scope} has no wallet limit`);
    if (counted.has(taker)) return;
    counted.add(taker);
    if (!(await hit(service, `perps:${o.scope}:w:${taker}`, o.walletLimit, window))) throw limited();
    await global();
  };
  if (o.walletLimit === undefined) await global();
  const upstream = async (name: Upstream) => {
    const proven = () => isProvenAccount(service, data.user.id, data.user.created_at);
    if (!(await admitUpstream(service, name, proven))) throw new PerpsError("upstream_busy", "perps are busy right now, try again in a few minutes");
    const cap = name === "sanctions" ? sanctionsPaidDailyCap() : null;
    if (cap !== null && !(await admitDaily(service, name, cap))) throw new PerpsError("upstream_busy", SCREENING_UNAVAILABLE);
  };
  return { supabase, service, userId: data.user.id, user: { anonymous: data.user.is_anonymous === true, web3Wallet: web3WalletOf(data.user) }, wallet, upstream };
}

/** `taker` must be a wallet this session has proven control of (see swap/server requireVerifiedWallet). */
export const requireVerifiedWallet = (gate: Gate, taker: string): Promise<void> => wrapped(() => swapRequireVerifiedWallet(gate, taker));

export const isSolAddress = (s: unknown): s is string => typeof s === "string" && isAddress(s);

/** Parse a capped JSON body. */
export async function readJson(request: Request, maxBytes: number): Promise<unknown> {
  const read = await readCapped(request, maxBytes);
  if (!read.ok) throw new PerpsError("invalid_request", "request body too large");
  try {
    return JSON.parse(read.text);
  } catch {
    throw new PerpsError("invalid_request", "invalid JSON");
  }
}

export const requestBodyLimit = { prepare: 2_048, execute: 8_192 } as const;
