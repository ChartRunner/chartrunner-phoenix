import { PHOENIX_PRACTICE_ENABLED } from "@/lib/market/flags";
import { PHX_MARKETS } from "@/lib/market/universe";

/**
 * Whether Practice on this chart reads Phoenix's prices (Julian 06.12.2026: Practice like Phoenix). On the personal
 * terminal and in rooms, never inside a cup or battle (their markets and fills are the server's), only in Practice (REAL already reads Phoenix), and only on a market Phoenix lists, charted
 * under its plain symbol (SOLUSDT, BTCUSDT, ETHUSDT): hl:, sol:, rh: and spot charts keep their own venue.
 */
export function practiceOnPhoenix(o: { enabled: boolean; practiceOn: boolean; realMode: boolean; notCup: boolean; ownVenue: boolean; spot: boolean; rh: boolean; symbol: string }): boolean {
  if (!o.enabled || !o.practiceOn || o.realMode || !o.notCup || o.ownVenue || o.spot || o.rh) return false;
  return isPhoenixChartSymbol(o.symbol);
}

/** Whether `symbol` is a market Phoenix lists, under its plain chart symbol (SOLUSDT, BTCUSDT, ETHUSDT). */
export const isPhoenixChartSymbol = (symbol: string): boolean => PHX_MARKETS.some((m) => `${m.symbol}USDT` === symbol);

/**
 * The venue the top bar's strip quotes `symbol` from: Phoenix for Phoenix's markets while Practice reads Phoenix (the
 * strip then shows the price the chart and the ticket use), else the symbol's own (undefined: Binance for plain symbols).
 */
export const stripVenueOf = (symbol: string, enabled: boolean = PHOENIX_PRACTICE_ENABLED): "phoenix" | undefined => (enabled && isPhoenixChartSymbol(symbol) ? "phoenix" : undefined);
