import "server-only";
import { ttlCache } from "@/lib/swap/cache";
import { paidScope } from "@/lib/swap/upstream";
import { crossFree, crossInUse, hawkeyeLiquidation } from "./crossAccount";
import { exchangeKeys, exchangeMarkets, exchangeStatus, inviteStatus, lotsToSize, ticksToUsd, traderState, type PhoenixMarket, type TraderState } from "./phoenix";
import { ata, MARKET_PINS, USDC_MINT } from "./pins";
import { solBalanceLamports, tokenBalanceRaw } from "./rpc";
import { perpsConfig, requireVerifiedWallet, type Gate } from "./server";
import { termsState } from "@/lib/legal/server";
import { ACK_VERSION, PerpsError, type ConfigResponse, type CrossMarginView, type MarketInfo, type OrderView, type PositionView, type TraderResponse } from "./types";

/** Chart symbols the terminal offers (components/terminal/ChartToolbar.tsx SYMBOLS), by Phoenix symbol. */
const CHART: Record<string, string> = { BTC: "BTCUSDT", ETH: "ETHUSDT", SOL: "SOLUSDT", HYPE: "HYPEUSDT", DOGE: "DOGEUSDT" };

export const marketInfo = (m: PhoenixMarket): MarketInfo => ({
  id: `${m.symbol}-PERP`,
  symbol: m.symbol,
  chartSymbol: CHART[m.symbol] ?? null,
  name: m.metadata?.name ?? m.symbol,
  status: m.marketStatus,
  tickSize: m.tickSize,
  baseLotsDecimals: m.baseLotsDecimals,
  takerFee: m.takerFee,
  makerFee: m.makerFee,
  maxLeverage: m.leverageTiers[0]?.maxLeverage ?? 1,
  isolatedOnly: m.isolatedOnly,
});

/** GET /api/perps/markets: the operator's allowlist as listed by Phoenix, the caps, and the account's acknowledgement state. */
export async function configView(gate: Gate): Promise<ConfigResponse> {
  const cfg = perpsConfig();
  const [markets, status, ack, terms] = await Promise.all([
    exchangeMarkets(),
    exchangeStatus(),
    gate.service.from("perps_acks").select("version").eq("user_id", gate.userId).eq("version", ACK_VERSION).maybeSingle<{ version: string }>(),
    termsState(gate.service, gate.userId),
  ]);
  if (ack.error) throw new PerpsError("upstream_error", "could not read your acknowledgement, try again");
  const listed = cfg.markets.flatMap((s) => {
    const m = markets.find((x) => x.symbol === s);
    return m && m.marketStatus === "active" ? [marketInfo(m)] : [];
  });
  return {
    enabled: true,
    maxNotionalUsd: cfg.maxNotionalUsd,
    maxLeverage: cfg.maxLeverage,
    maxDepositUsd: cfg.maxDepositUsd,
    builderFeeBps: cfg.builder.feeBps,
    crossEnabled: cfg.crossEnabled,
    gatedOnboarding: cfg.gatedOnboarding,
    ackVersion: ACK_VERSION,
    acknowledged: ack.data?.version === ACK_VERSION,
    // Only a confirmed acceptance counts: an unanswered lookup asks (the dialog; accepting again is idempotent), and the
    // order route keeps refusing it on its own. The panel itself never fails because of the terms lookup.
    termsAccepted: terms === "accepted",
    exchange: { active: status.active, gated: status.gated },
    markets: listed,
  };
}

/** POST /api/perps/ack: store that this user accepted the risk notice (idempotent). */
export async function ack(gate: Gate, raw: unknown): Promise<{ acknowledged: true }> {
  const version = (raw as { version?: unknown } | null)?.version;
  if (version !== ACK_VERSION) throw new PerpsError("invalid_request", "invalid notice version");
  const { error } = await gate.service.rpc("perps_ack", { p_user: gate.userId, p_version: ACK_VERSION });
  if (error) throw new PerpsError("upstream_error", "could not record your acknowledgement, try again");
  return { acknowledged: true };
}

/** GET /api/perps/trader: the wallet's Phoenix account (collateral, positions, resting orders) and wallet USDC. */
export async function traderView(gate: Gate, taker: string): Promise<TraderResponse> {
  await requireVerifiedWallet(gate, taker);
  const [state, markets, usdcRaw] = await Promise.all([traderState(taker), exchangeMarkets(), ata(taker, USDC_MINT).then(tokenBalanceRaw)]);
  if (!state) {
    // The wallet's SOL is read only before the account exists: "Create account" needs up to ~0.04 SOL (fees and rent),
    // and the panel shows it before that step. Registered accounts skip the extra RPC call on every poll.
    const [whitelisted, solLamports] = await Promise.all([inviteStatus(taker), solBalanceLamports(taker)]);
    return { registered: false, whitelisted, collateralRaw: "0", positions: [], orders: [], walletUsdcRaw: usdcRaw, walletSolLamports: solLamports };
  }
  const bySymbol = new Map(markets.map((m) => [m.symbol, m]));
  const positions: PositionView[] = [];
  const orders: OrderView[] = [];
  for (const s of state.subaccounts) {
    for (const p of s.positions) {
      const m = bySymbol.get(p.symbol);
      const lots = BigInt(p.basePositionLots);
      if (!m || lots === 0n) continue;
      positions.push({ symbol: p.symbol, subaccountIndex: s.subaccountIndex, size: lotsToSize(m, lots), entryPrice: p.entryPriceUsd !== undefined && Number.isFinite(Number(p.entryPriceUsd)) ? Number(p.entryPriceUsd) : null, collateralUsd: Number(BigInt(s.collateral)) / 1e6 });
    }
    for (const group of s.orders) {
      const m = bySymbol.get(group.symbol);
      if (!m) continue;
      for (const o of group.orders) {
        const rem = BigInt(o.sizeRemainingLots);
        if (rem <= 0n) continue;
        const ticks = Number(o.priceTicks);
        orders.push({
          symbol: group.symbol,
          subaccountIndex: s.subaccountIndex,
          side: /^(bid|buy|long)$/i.test(o.side) ? "long" : "short",
          price: Number.isFinite(Number(o.priceUsd)) ? Number(o.priceUsd) : ticksToUsd(m, ticks),
          remaining: lotsToSize(m, rem),
          sequence: o.orderSequenceNumber,
          priceTicks: Number.isFinite(ticks) ? ticks : null,
          ...(o.reduceOnly === true ? { reduceOnly: true } : {}),
        });
      }
    }
  }
  const cross = state.subaccounts.find((s) => s.subaccountIndex === 0)?.collateral ?? "0";
  const margin = perpsConfig().crossEnabled ? await crossMarginSafe(gate, taker, state, positions, bySymbol) : undefined;
  return { registered: true, whitelisted: null, collateralRaw: BigInt(cross) > 0n ? cross : "0", positions, orders, walletUsdcRaw: usdcRaw, walletSolLamports: null, ...(margin !== undefined ? { margin } : {}) };
}

const usdOf = (lots: bigint): number => Number(lots) / 1e6;

/** A successful margin read per wallet, for a few seconds: GET /trader is polled, and each read can cost Hawkeye simulations. */
const MARGIN_TTL_MS = 5_000;
type MarginRead = { margin: CrossMarginView | null; liquidation: Record<string, number | null> };
const marginCache = ttlCache<MarginRead>(MARGIN_TTL_MS, 2_000);
const busy = () => new PerpsError("upstream_busy", "perps are busy right now");
/** The view's own upstream (lib/swap/upstream.ts): its budget and breaker are separate from the order prepares' "perps". */
const VIEW_UPSTREAM = "perps-view" as const;

/**
 * The cross margin block of GET /trader, never fatal: a flat account is null without any call; otherwise the read is admitted against the
 * "perps-view" paid-upstream budget (gate.upstream; its own budget and breaker, never the order prepares' "perps") and runs in its paid
 * scope, so its simulations and Phoenix calls are counted there, its Phoenix calls go at low priority in the pacer, and a 429 stops it. A refused budget, a busy upstream or any failure gives margin null (and no
 * liquidation price): the rest of the trader view is still served. Successful reads are cached per wallet for MARGIN_TTL_MS.
 */
async function crossMarginSafe(gate: Gate, taker: string, state: TraderState, positions: PositionView[], bySymbol: Map<string, PhoenixMarket>): Promise<CrossMarginView | null> {
  if (!crossInUse(state)) return null;
  const apply = (r: MarginRead) => {
    for (const p of positions) if (p.subaccountIndex === 0) p.liquidationPrice = r.liquidation[p.symbol] ?? null;
    return r.margin;
  };
  const hit = marginCache.get(taker);
  if (hit) return apply(hit);
  try {
    await gate.upstream(VIEW_UPSTREAM);
    const read = await paidScope(VIEW_UPSTREAM, busy, () => crossMarginView(taker, state, positions, bySymbol));
    marginCache.set(taker, read);
    return apply(read);
  } catch {
    // Deliberately no details: amounts and wallets never reach logs; the view simply has no margin block this time.
    return apply({ margin: null, liquidation: {} });
  }
}

/**
 * The cross account's margin, only while it holds a position or a resting order (a flat account costs no extra call). Hawkeye when it
 * answers and agrees with the API's collateral (then also a liquidation estimate per cross position in a pinned market), else the local
 * conservative estimate without a risk tier or liquidation price, else null. Display only: every decision is re-made at prepare time.
 */
async function crossMarginView(taker: string, state: TraderState, positions: PositionView[], bySymbol: Map<string, PhoenixMarket>): Promise<MarginRead> {
  const keys = await exchangeKeys();
  // The same operator leverage cap as the withdraw guard (actions.ts requireWithdrawable), so the view never shows more than the guard allows.
  const free = await crossFree(taker, state, keys, perpsConfig().maxLeverage);
  if (!free) return { margin: null, liquidation: {} };
  if (free.margin) {
    const h = free.margin;
    const liquidation: Record<string, number | null> = {};
    const symbols = [...new Set(positions.filter((p) => p.subaccountIndex === 0).map((p) => p.symbol))];
    await Promise.all(
      symbols.map(async (symbol) => {
        const pin = MARKET_PINS[symbol];
        const m = bySymbol.get(symbol);
        const l = pin && m ? await hawkeyeLiquidation(taker, keys, pin.assetId) : null;
        liquidation[symbol] = l && m && l.status === "found" && l.side !== "flat" && l.liquidationPriceTicks > 0n ? ticksToUsd(m, l.liquidationPriceTicks) : null;
      }),
    );
    return { margin: { source: "hawkeye", effectiveCollateralUsd: usdOf(h.effectiveCollateralLots), initialMarginUsd: usdOf(h.initialMarginLots), maintenanceMarginUsd: usdOf(h.maintenanceMarginLots), freeCollateralUsd: usdOf(h.freeCollateralLots), withdrawableCollateralUsd: free.withdrawableUnknown ? null : usdOf(free.withdrawableLots < 0n ? 0n : free.withdrawableLots), riskTier: h.riskTier }, liquidation };
  }
  const l = free.local!;
  return { margin: { source: "local", effectiveCollateralUsd: usdOf(l.effectiveCollateralLots), initialMarginUsd: usdOf(l.initialMarginLots), maintenanceMarginUsd: usdOf(l.maintenanceMarginLots), freeCollateralUsd: usdOf(l.freeCollateralLots), withdrawableCollateralUsd: usdOf(free.withdrawableLots < 0n ? 0n : free.withdrawableLots), riskTier: null }, liquidation: {} };
}
