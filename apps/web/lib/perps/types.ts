/** Public contract of /api/perps/*. The UI builds against exactly these shapes. */

export const ERROR_CODES = [
  "not_enabled",
  "not_configured",
  "not_authenticated",
  "session_invalid",
  "auth_unavailable",
  "wallet_not_verified",
  "bad_origin",
  "invalid_request",
  "rate_limited",
  "sanctioned",
  "geo_blocked",
  "ack_required",
  /** The terms gate (TERMS_GATE_ENABLED): agree to the current Terms and Privacy versions first (POST /api/legal/accept). */
  "terms_required",
  "market_not_allowed",
  "market_closed",
  "size_cap",
  "leverage_too_high",
  "not_registered",
  "insufficient_funds",
  "exchange_gated",
  "quote_expired",
  "simulation_failed",
  "inspection_failed",
  "market_unverified",
  "order_in_flight",
  "margin_mode_conflict",
  "upstream_error",
  "upstream_busy",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

const STATUS: Record<ErrorCode, number> = {
  not_enabled: 404,
  not_configured: 503,
  not_authenticated: 401,
  session_invalid: 401,
  auth_unavailable: 503,
  wallet_not_verified: 403,
  bad_origin: 403,
  invalid_request: 400,
  rate_limited: 429,
  sanctioned: 403,
  geo_blocked: 403,
  ack_required: 403,
  terms_required: 403,
  market_not_allowed: 422,
  market_closed: 422,
  size_cap: 422,
  leverage_too_high: 422,
  not_registered: 409,
  insufficient_funds: 422,
  exchange_gated: 403,
  quote_expired: 410,
  simulation_failed: 422,
  inspection_failed: 502,
  market_unverified: 502,
  order_in_flight: 409,
  margin_mode_conflict: 422,
  upstream_error: 502,
  upstream_busy: 503,
};

/** A failure that maps 1:1 onto a documented error code and an HTTP status. */
export class PerpsError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "PerpsError";
    this.code = code;
    this.status = STATUS[code];
  }
}

export type PerpsKind = "register" | "deposit" | "withdraw" | "order" | "close" | "cancel";
export type MarginMode = "isolated" | "cross";
export type PerpsSide = "long" | "short";
export type OrderType = "market" | "limit";

/**
 * The failure codes perps_finish stores, exactly its whitelist and the perps_intents.error CHECK (latest:
 * 20261108600001_perps_superseded.sql; pinned by lib/perps/__tests__/failureCodes.test.ts). A code outside this list
 * would be rewritten to tx_failed by the database, so record() only takes these.
 *   expired: a SENT transaction's blockhash died before it landed (always stored with its signature).
 *   superseded: a newer prepare replaced this unsigned intent (perps_create_intent); it was never sent.
 */
export const STORED_FAILURE_CODES = ["quote_expired", "expired", "rejected", "send_failed", "tx_failed", "superseded"] as const;
export type StoredFailureCode = (typeof STORED_FAILURE_CODES)[number];

/** Fixed failure codes returned for a failed transaction: the stored ones, never inferred. Raw upstream text never leaves the server. */
export const FAILURE_CODES = STORED_FAILURE_CODES;
export type FailureCode = StoredFailureCode;

export type MarketInfo = {
  /** Our id, e.g. "SOL-PERP". */
  id: string;
  /** Phoenix symbol, e.g. "SOL". */
  symbol: string;
  /** Matching chart symbol (Binance style) when the chart has one, e.g. "SOLUSDT". */
  chartSymbol: string | null;
  name: string;
  status: string;
  tickSize: number;
  baseLotsDecimals: number;
  takerFee: number;
  makerFee: number;
  /** Highest leverage Phoenix allows (its first tier); an operator cap (maxLeverage), if set, is applied on top. */
  maxLeverage: number;
  isolatedOnly: boolean;
};

export type ConfigResponse = {
  enabled: true;
  /** Operator caps; null = none from ChartRunner (the default), only Phoenix's own limits apply. */
  maxNotionalUsd: number | null;
  maxLeverage: number | null;
  maxDepositUsd: number | null;
  /** ChartRunner's builder fee on top of Phoenix's, in bps; shown before any order. */
  builderFeeBps: number;
  /** Cross margin is offered (server PERPS_CROSS_ENABLED); markets with isolatedOnly never offer it. */
  crossEnabled: boolean;
  /** Server PERPS_GATED_ONBOARDING: while Phoenix is gated, registration is offered without ChartRunner's invite pre-check (Phoenix decides). */
  gatedOnboarding?: boolean;
  ackVersion: string;
  acknowledged: boolean;
  /** The current Terms and Privacy versions are accepted (always true while the terms gate is off). The terms come before the risk notice. */
  termsAccepted: boolean;
  exchange: { active: boolean; gated: boolean };
  markets: MarketInfo[];
};

export type PositionView = {
  symbol: string;
  subaccountIndex: number;
  /** Signed base size: positive long, negative short. */
  size: number;
  entryPrice: number | null;
  /** Collateral held in this position's subaccount (isolated margin), USDC. For a cross position (subaccount 0) it is the whole cross balance. */
  collateralUsd: number;
  /** Cross positions only, with PERPS_CROSS_ENABLED: Phoenix's liquidation estimate (Hawkeye), null when unavailable. Never a local number. */
  liquidationPrice?: number | null;
};

/** The cross account's margin (subaccount 0), shown when it holds a position or a resting order. USD. */
export type CrossMarginView = {
  /** "hawkeye" = Phoenix's view program (simulated, checked against the API's collateral); "local" = ChartRunner's conservative estimate. */
  source: "hawkeye" | "local";
  effectiveCollateralUsd: number;
  initialMarginUsd: number;
  maintenanceMarginUsd: number;
  freeCollateralUsd: number;
  /** What a withdrawal may take now: the figure the withdraw guard itself uses (Hawkeye's withdrawable collateral, or the local free collateral). Never above what the guard allows. */
  /** What a withdrawal may take now; null when the server could not produce a capped figure (the server then decides at prepare time). */
  withdrawableCollateralUsd: number | null;
  /** Phoenix's risk tier; null for the local estimate (it does not claim one). */
  riskTier: "safe" | "at_risk" | "cancellable" | "liquidatable" | "backstop_liquidatable" | "high_risk" | null;
};

export type OrderView = {
  symbol: string;
  subaccountIndex: number;
  side: "long" | "short";
  price: number;
  remaining: number;
  sequence: string;
  priceTicks: number | null;
  /** True for a reduce-only order (it cannot add exposure, so it holds no margin). Absent = false. */
  reduceOnly?: boolean;
};

export type TraderResponse = {
  /** False until the wallet has registered a Phoenix trader account. */
  registered: boolean;
  /** Phoenix only lets allowlisted wallets in while the exchange is gated. */
  whitelisted: boolean | null;
  /** Cross account USDC collateral (6 decimals, as a decimal string). */
  collateralRaw: string;
  positions: PositionView[];
  orders: OrderView[];
  /** Wallet USDC balance (decimal string raw, 6 decimals), null when the RPC could not be read. */
  walletUsdcRaw: string | null;
  /** Wallet SOL balance in lamports (decimal string), null when the RPC could not be read. Display only (network fees, account rent). */
  walletSolLamports?: string | null;
  /** With PERPS_CROSS_ENABLED: the cross account's margin when it is in use; null when it is not in use or could not be estimated. */
  margin?: CrossMarginView | null;
};

export type PrepareSummary = {
  kind: PerpsKind;
  symbol?: string;
  side?: PerpsSide;
  orderType?: OrderType;
  /** Base size as a decimal number and in lots. */
  size?: number;
  baseLots?: string;
  /** Worst-case execution price in USD (market: the price limit sent on-chain; limit: the limit). */
  price?: number;
  markPrice?: number;
  notionalUsd?: number;
  leverage?: number;
  /** USDC (raw, 6 decimals) moved between the user's own Phoenix accounts or wallet. */
  collateralRaw?: string;
  /** Estimated fee in USD. */
  feeUsd?: number;
  feeBps?: number;
  /** ChartRunner's Flight builder fee on this order: the configured bps and the estimate in USD (on top of Phoenix's fee). */
  builderFeeBps?: number;
  builderFeeUsd?: number;
  liquidationPrice?: number | null;
  reduceOnly?: boolean;
  /** Orders and closes: which account the order trades (absent on older answers = isolated). */
  marginMode?: MarginMode;
  /**
   * Cross orders: margin this order adds to the account (initial margin at Phoenix's tier, USD, estimate), the account's free collateral
   * before it, and where that number came from: "hawkeye" (Phoenix's view program, simulated) or "local" (ChartRunner's conservative estimate).
   */
  marginUsedUsd?: number;
  freeCollateralUsd?: number;
  marginSource?: "hawkeye" | "local";
  /** Max network fee the wallet pays (signature + decoded priority fee), lamports. */
  networkFeeLamports: number;
  /** One-time account rent the transaction may add (new trader / isolated subaccount), a ceiling in lamports. */
  rentCeilingLamports: number;
};

export type PrepareResponse = {
  intentId: string;
  /** Base64 unsigned v0 transaction. */
  transaction: string;
  /** Epoch ms after which /execute refuses the intent. */
  expiresAt: number;
  summary: PrepareSummary;
  warnings: string[];
};

export type ExecuteStatus = "landed" | "failed" | "pending";
export type ExecuteResponse = { status: ExecuteStatus; signature?: string; error?: FailureCode };

export type HistoryItem = {
  intentId: string;
  createdAt: string;
  kind: PerpsKind;
  symbol: string | null;
  side: PerpsSide | null;
  notionalUsd: number | null;
  status: string;
  signature: string | null;
};

export const ACK_VERSION = "1";
