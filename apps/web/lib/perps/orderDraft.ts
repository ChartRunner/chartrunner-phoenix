/**
 * What a player types into the real perps order form before connecting a wallet, per market, so it is still there once
 * the wallet (and the onboarding steps between) have mounted the live form. Only the disconnected form writes it. Every
 * live form reads it (a phone mounts the desktop drawer and the sheet, so there can be two); it is dropped when an order
 * for that market is sent and cleared on disconnect, so nothing carries past an order or into another wallet. In memory
 * only: nothing is persisted and nothing here can send anything.
 */

import type { MarginMode } from "./types";

export type OrderDraft = {
  side: "long" | "short";
  type: "market" | "limit";
  sizeInput: string;
  priceInput: string;
  leverage: number;
  reduceOnly: boolean;
  /** Absent = the browser's remembered mode (lib/perps/marginMode.ts), isolated when it has none. */
  marginMode?: MarginMode;
};

export const EMPTY_DRAFT: OrderDraft = { side: "long", type: "market", sizeInput: "", priceInput: "", leverage: 1, reduceOnly: false };

const drafts = new Map<string, OrderDraft>();

export const orderDraftStore = {
  get: (marketId: string): OrderDraft => drafts.get(marketId) ?? EMPTY_DRAFT,
  set: (marketId: string, d: OrderDraft) => void drafts.set(marketId, d),
  /** An order for this market was sent: the next form starts empty. */
  drop: (marketId: string) => void drafts.delete(marketId),
  clear: () => drafts.clear(),
};

/**
 * What the form's primary button does. Without a wallet it can only open the connect flow; "review" (which builds a
 * transaction for the wallet to sign) is reachable only with a connected signer. The one place that decides it.
 */
export function orderAction(o: { connected: boolean; hasTrader: boolean }): "connect" | "review" {
  return o.connected && o.hasTrader ? "review" : "connect";
}
