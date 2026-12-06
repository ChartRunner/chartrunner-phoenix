import "server-only";
import { serverEnv } from "@/lib/env.server";
import { checkGeo, requestCountry, screenWallet, type ScreenDeps } from "@/lib/swap/sanctions";
import { wrapped } from "./server";
import { PerpsError } from "./types";

/**
 * Perps compliance, layered on the swap gate (lib/swap/sanctions.ts):
 * 1. checkGeo(headers, "perps_real"): the region policy's perps decision when REGION_POLICY is on, plus comprehensively sanctioned countries, the occupied territories of Ukraine (or UA with no region), any SWAP_BLOCKED_COUNTRIES,
 *    and an UNKNOWN country in production (fail closed). The country comes from the platform header only where the
 *    platform overwrites it (Vercel, or a trusted proxy): a client can never choose its own country.
 * 2. Phoenix's own exclusions, which the research on 2026-10-02 lists as the US, the UK and sanctioned
 *    jurisdictions (https://docs.phoenix.trade, "Excluded: US, UK"). The US list includes its territories; the UK list
 *    includes the Crown Dependencies, the safer reading. Operators add more with PERPS_BLOCKED_COUNTRIES.
 * 3. Wallet screening through the same provider as swaps (SWAP_SANCTIONS_PROVIDER: ofac, trm, chainalysis or a layered list such as ofac,trm); in production with no provider
 *    configured perps answer not_configured (fail closed).
 *
 * This is a conservative BASELINE, not legal advice: counsel must confirm the list against Phoenix's current terms.
 */
export const PERPS_BLOCKED_COUNTRIES: readonly string[] = ["US", "PR", "GU", "VI", "AS", "MP", "UM", "GB", "JE", "GG", "IM"];

export function checkPerpsGeo(headers: Headers): void {
  try {
    checkGeo(headers, "perps_real"); // the region policy's perps column (lib/region/policy.ts), same floor as swaps
  } catch {
    throw new PerpsError("geo_blocked", "perps are not available in your region");
  }
  const country = requestCountry(headers);
  if (!country) return; // unknown: checkGeo already refused it in production
  if (perpsFloorBlocks(country)) throw new PerpsError("geo_blocked", "perps are not available in your region");
}

/**
 * Phoenix's own exclusions plus PERPS_BLOCKED_COUNTRIES, for a known country. Shared by the order routes (above) and
 * /api/availability (lib/region/server.ts), so what the app shows about perps and what the routes refuse cannot drift.
 */
export function perpsFloorBlocks(country: string): boolean {
  const c = country.trim().toUpperCase();
  const extra = (serverEnv().PERPS_BLOCKED_COUNTRIES ?? "").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
  return PERPS_BLOCKED_COUNTRIES.includes(c) || extra.includes(c);
}

/** Geo, then wallet screening: the order every real-money route runs. */
export async function checkCompliance(headers: Headers, wallet: string, screening: ScreenDeps): Promise<void> {
  checkPerpsGeo(headers);
  await wrapped(() => screenWallet(wallet, screening));
}
