/**
 * The ticket's margin mode (Isolated | Cross) as this browser remembers it, per market, and the pure rules that decide what the
 * ticket offers. Display and request-shaping only: the server enforces the flag, the mixing rule and the funds (it answers
 * margin_mode_conflict / invalid_request / insufficient_funds), so nothing here is a guard.
 *
 * Stored like the dock's "Current market" filter (cr2.dock.currentMarket): localStorage, with the page's own copy where storage is
 * blocked, read after hydration through useSyncExternalStore. Nothing personal is stored: a market id and an enum.
 */
import { rawToUsd } from "./amount";
import type { MarginMode, TraderResponse } from "./types";

const KEY = (marketId: string) => `cr2.ticket.marginMode.${marketId}`;
/** Set once the player has confirmed the cross warning in this browser. */
export const CROSS_ACK_KEY = "cr2.ticket.crossConfirmed";

const listeners = new Set<() => void>();
const memory = new Map<string, string>();

export const subscribeMarginMode = (cb: () => void) => {
  listeners.add(cb);
  return () => void listeners.delete(cb);
};

function read(key: string): string | null {
  try {
    const v = window.localStorage.getItem(key);
    if (v != null) return v;
  } catch {
    // Storage blocked: the page's own copy.
  }
  return memory.get(key) ?? null;
}

function write(key: string, value: string): void {
  memory.set(key, value);
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Private mode: the choice lasts for this page.
  }
  listeners.forEach((l) => l());
}

/** The remembered mode for a market, or null when the player never chose one here. */
export const readMarginMode = (marketId: string): MarginMode | null => {
  const v = read(KEY(marketId));
  return v === "cross" || v === "isolated" ? v : null;
};
export const writeMarginMode = (marketId: string, mode: MarginMode): void => write(KEY(marketId), mode);
export const readCrossConfirmed = (): boolean => read(CROSS_ACK_KEY) === "1";
export const writeCrossConfirmed = (): void => write(CROSS_ACK_KEY, "1");

/** The picker is offered only with the server's flag on and a market that is not isolated-only. */
export const marginModeOffered = (o: { crossEnabled: boolean | undefined; isolatedOnly: boolean }): boolean => o.crossEnabled === true && !o.isolatedOnly;

/**
 * The mode of what the account already holds in a market: a position or resting order in subaccount 0 is cross, in any other
 * subaccount isolated. Null when it holds nothing there. (Both at once cannot be opened through ChartRunner; if Phoenix itself
 * made it so, cross wins, because the server refuses the other mode too.)
 */
export function heldMarginMode(trader: Pick<TraderResponse, "positions" | "orders"> | null | undefined, symbol: string): MarginMode | null {
  if (!trader) return null;
  const rows = [...trader.positions.filter((x) => x.symbol === symbol && x.size !== 0), ...trader.orders.filter((x) => x.symbol === symbol)];
  if (rows.length === 0) return null;
  return rows.some((x) => x.subaccountIndex === 0) ? "cross" : "isolated";
}

/**
 * What the ticket uses. Not offered: always isolated (absent = isolated on the wire). Offered and the market is already held:
 * locked to the held mode. Otherwise the remembered mode, but cross only once its warning was confirmed in this browser.
 * `needsConfirm`: the mode is cross and the warning was never confirmed in this browser (a held cross position does not skip it:
 * everyone sees the shared-margin warning once); the ticket cannot submit until it is.
 */
export function effectiveMarginMode(o: { offered: boolean; held: MarginMode | null; stored: MarginMode | null; confirmed: boolean }): { mode: MarginMode; locked: boolean; needsConfirm: boolean } {
  if (!o.offered) return { mode: "isolated", locked: false, needsConfirm: false };
  if (o.held) return { mode: o.held, locked: true, needsConfirm: o.held === "cross" && !o.confirmed };
  return { mode: o.stored === "cross" && o.confirmed ? "cross" : "isolated", locked: false, needsConfirm: false };
}

/**
 * A draft typed before connecting carries its mode only where the browser remembers nothing for the market (a free, offered
 * market) and the cross warning was already confirmed; otherwise the effective mode stands.
 */
export function carriedMarginMode(o: { mode: MarginMode; offered: boolean; locked: boolean; stored: MarginMode | null; draft: MarginMode | undefined; confirmed: boolean }): MarginMode {
  return o.offered && !o.locked && o.stored === null && o.draft === "cross" && o.confirmed ? "cross" : o.mode;
}

/**
 * The cross account (subaccount 0) holds a position or a resting order that can add exposure, so its free collateral is not simply
 * its collateral. Mirrors the server's crossInUse (lib/perps/crossAccount.ts): reduce-only orders do not count (the two are asserted
 * to agree in lib/perps/__tests__/routes.test.ts).
 */
export const crossInUse = (trader: Pick<TraderResponse, "positions" | "orders">): boolean =>
  trader.positions.some((x) => x.subaccountIndex === 0 && x.size !== 0) || trader.orders.some((x) => x.subaccountIndex === 0 && x.reduceOnly !== true && x.remaining > 0);

/**
 * Free collateral of the cross account, USD. Phoenix's figure (margin) when the server has one; the whole collateral when the
 * cross account holds nothing; null when it is in use and the server could not estimate (never a guess, so the form fails closed).
 */
export function crossFreeUsd(trader: Pick<TraderResponse, "positions" | "orders" | "margin" | "registered"> & { collateralUsd: number | null }): number | null {
  if (!trader.registered) return null;
  if (trader.margin) return Math.max(0, trader.margin.freeCollateralUsd);
  return crossInUse(trader) ? null : trader.collateralUsd;
}

type Account = Pick<TraderResponse, "registered" | "collateralRaw" | "positions" | "orders" | "margin">;

/**
 * What an ISOLATED order may draw from the cross account (it moves collateral from subaccount 0 to the child), USD. The collateral
 * as is without cross margin in use; capped by Phoenix's free collateral when the server sent it; null (unknown, fail closed) when
 * cross margin is on, the cross account is in use and the server sent no margin block. Never used to gate the ticket's visibility:
 * that stays on the raw collateral, so a fully used cross account still has its form (reduce-only, close).
 */
export function spendableUsd(t: Account | null | undefined, crossEnabled: boolean): number | null {
  if (!t?.registered) return null;
  const collateral = rawToUsd(t.collateralRaw);
  if (!crossEnabled) return collateral;
  if (t.margin) return Math.min(collateral, Math.max(0, t.margin.freeCollateralUsd));
  return crossInUse(t) ? null : collateral;
}

/** What a withdrawal may take now, USD: the server's own withdraw-guard figure when cross margin is in use; unknown (null) without it. */
export function withdrawableUsd(t: Account | null | undefined, crossEnabled: boolean): number | null {
  if (!t?.registered) return null;
  const collateral = rawToUsd(t.collateralRaw);
  // Flag off: the server's withdraw guard still holds back the margin of cross positions opened on phoenix.trade, and the view
  // carries no margin block then. With the cross account in use the figure is unknown (the Withdraw button stays on its fallback).
  if (!crossEnabled) return crossInUse(t) ? null : collateral;
  if (t.margin) return t.margin.withdrawableCollateralUsd === null ? null : Math.min(collateral, Math.max(0, t.margin.withdrawableCollateralUsd));
  return crossInUse(t) ? null : collateral;
}
