import type { RealPerpTrade } from "@/lib/rooms/realTrades";

/**
 * "Copy" on a room member's real Phoenix trade (components/rooms/RoomRealTradeFeed.tsx): it PREFILLS the viewer's own
 * REAL order form with the same market, side, order type and leverage, and a size worth the same USD notional at the
 * viewer's own mark. It never submits, never signs, never skips a gate: the form still needs the viewer's wallet,
 * verification, risk notice, account and collateral, then "Review", then the wallet's signature.
 *
 * What it cannot copy: the fill and, for a limit order, the price (the room's wire carries neither, docs/rooms.md),
 * so a copied limit order arrives with an empty price for the viewer to set. Reduce-only orders, closes and cancels are
 * not copyable: they act on the member's own position, which the viewer does not hold.
 *
 * Client-side only: a module store the feed writes and the order form reads (both live on the room page). A prefill is
 * taken once and goes stale after PREFILL_TTL_MS, so an old click never fills a form opened much later.
 */
export type PerpsPrefill = {
  /** Increases on every request, so a second click on the same row applies again. */
  n: number;
  /** The chart symbol of the market (the room's, e.g. SOLUSDT). */
  chartSymbol: string;
  side: "long" | "short";
  type: "market" | "limit";
  /** USD notional the member's order asked for, at their reviewed price. */
  notionalUsd: number | null;
  leverage: number | null;
  /** Whose trade it was, for the note on the form. */
  from: string;
  at: number;
};

export const PREFILL_TTL_MS = 2 * 60_000;

/** Whether a room feed row can be copied into a REAL order form at all (opening orders with a side only). */
export const copyablePerp = (t: Pick<RealPerpTrade, "k" | "sd" | "ro" | "ty">): boolean => t.k === "order" && (t.sd === "long" || t.sd === "short") && !t.ro && (t.ty === "market" || t.ty === "limit");

/** The prefill for a copyable row, or null. */
export function prefillFrom(t: RealPerpTrade, from: string, n: number, now: number): PerpsPrefill | null {
  if (!copyablePerp(t)) return null;
  return {
    n,
    chartSymbol: t.s,
    side: t.sd!,
    type: t.ty!,
    notionalUsd: typeof t.n === "number" && Number.isFinite(t.n) && t.n > 0 ? t.n : null,
    leverage: typeof t.lv === "number" && Number.isFinite(t.lv) && t.lv >= 1 ? t.lv : null,
    from,
    at: now,
  };
}

/** The base size worth `notionalUsd` at `mark`, rounded DOWN to whole lots; null when it cannot be priced or is under one lot. */
export function prefillSize(notionalUsd: number | null, mark: number | null, baseLotsDecimals: number): number | null {
  if (notionalUsd == null || mark == null || !(mark > 0) || !(notionalUsd > 0)) return null;
  const lots = Math.floor((notionalUsd / mark) * 10 ** baseLotsDecimals + 1e-9);
  return lots >= 1 ? lots / 10 ** baseLotsDecimals : null;
}

/**
 * A copy never brings in more than this leverage on its own (security audit 2026-11-06): a member's 20× arrives as 5×,
 * and the viewer raises it deliberately if they mean to. The viewer's market and operator caps lower it further.
 */
export const COPY_LEVERAGE_CAP = 5;

/** The leverage the form starts at: min(COPY_LEVERAGE_CAP, the member's, the viewer's market max), as the nearest option at or below. */
export function prefillLeverage(wanted: number | null, options: readonly number[]): number | null {
  if (wanted == null || options.length === 0) return null;
  const target = Math.min(wanted, COPY_LEVERAGE_CAP);
  const fit = options.filter((l) => l <= target);
  return fit.length ? fit[fit.length - 1]! : options[0]!;
}

/** What the copy note says about leverage, or null when it was copied as is. */
export function copyLeverageNote(wanted: number | null, set: number, marketMax: number): string | null {
  if (wanted == null || wanted === set) return null;
  if (wanted > COPY_LEVERAGE_CAP && set <= COPY_LEVERAGE_CAP && marketMax > set) return `Copied ${wanted}×, set to ${set}×. Raise it yourself if you mean to.`;
  return `Copied ${wanted}×, set to ${set}×, the most this market allows you.`;
}

let current: PerpsPrefill | null = null;
let taken = 0;
let seq = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

export const perpsPrefillStore = {
  /** Ask for a prefill (a copy click). Returns false for a row that cannot be copied. */
  request(t: RealPerpTrade, from: string, now = Date.now()): boolean {
    const p = prefillFrom(t, from, ++seq, now);
    if (!p) return false;
    current = p;
    emit();
    return true;
  },
  subscribe(fn: () => void) {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  get: (): PerpsPrefill | null => current,
  /** The prefill a form on `chartSymbol` should apply now: fresh, for its market, not taken yet. */
  pending(chartSymbol: string, now = Date.now()): PerpsPrefill | null {
    const p = current;
    return p && p.n > taken && p.chartSymbol === chartSymbol && now - p.at <= PREFILL_TTL_MS ? p : null;
  },
  /** The form applied it: never again (also not after a remount). */
  take(n: number) {
    if (n <= taken) return;
    taken = n;
    emit();
  },
  /** Tests only. */
  reset() {
    current = null;
    taken = 0;
    seq = 0;
    emit();
  },
};
