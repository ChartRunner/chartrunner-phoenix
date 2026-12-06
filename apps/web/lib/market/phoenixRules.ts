import { phxCoin, venueOfSymbol } from "./symbols";

/**
 * What a perp on Phoenix costs and allows, for the SIM (practice, rooms, cups, battles): a practice trade on a market that
 * trades for real on Phoenix is charged and capped the way the real trade would be (plan practice-wie-phoenix, Julian
 * 06.12.2026: fee including ChartRunner's builder fee).
 *
 * Pinned, not read live: the SIM runs in the browser and in settlement, and must charge the same everywhere. Source:
 * Phoenix GET /v1/view/exchange/markets, takerFee / makerFee and leverageTiers[0].maxLeverage, read 06.12.2026 16:00
 * (SOL 0.00035 / 0.00005 / 25x, ETH 0.00035 / 0.00005 / 25x, BTC 0.00035 / 0.00005 / 40x). The recorded answer in
 * lib/perps/__tests__/fixtures/markets.json is checked against these in the test, so a new recording shows any drift.
 */
export const PHOENIX_SIM_MARKETS = {
  SOL: { takerFee: 0.00035, makerFee: 0.00005, maxLeverage: 25 },
  BTC: { takerFee: 0.00035, makerFee: 0.00005, maxLeverage: 40 },
  ETH: { takerFee: 0.00035, makerFee: 0.00005, maxLeverage: 25 },
} as const;

/** ChartRunner's Phoenix builder fee (5 bps, in force since 03.12.2026, #412), charged on every real order on top of Phoenix's. */
export const CHARTRUNNER_BUILDER_FEE = 0.0005;

export type PhoenixSimRules = { takerFee: number; makerFee: number; maxLeverage: number };

/**
 * The Phoenix rules for a chart symbol whose real market is on Phoenix: the Binance-style perp (SOLUSDT, the practice
 * chart) and the battle's phx: market (phx:SOL). Fees include the builder fee. Anything else (hl:, sol:, evm:, rh:, and
 * perps ChartRunner does not trade on Phoenix) is null: the SIM's own defaults apply.
 */
export function phoenixSimRules(symbol: string): PhoenixSimRules | null {
  const coin = phxCoin(symbol) ?? (venueOfSymbol(symbol) == null && symbol.endsWith("USDT") ? symbol.slice(0, -4) : null);
  const m = coin ? (PHOENIX_SIM_MARKETS as Record<string, (typeof PHOENIX_SIM_MARKETS)[keyof typeof PHOENIX_SIM_MARKETS]>)[coin] : undefined;
  if (!m) return null;
  return { takerFee: m.takerFee + CHARTRUNNER_BUILDER_FEE, makerFee: m.makerFee + CHARTRUNNER_BUILDER_FEE, maxLeverage: m.maxLeverage };
}
