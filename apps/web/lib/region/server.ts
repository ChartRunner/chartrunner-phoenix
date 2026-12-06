import "server-only";
import { serverEnv } from "@/lib/env.server";
import { perpsFloorBlocks } from "@/lib/perps/geo";
import { openCountries, requestCountry } from "@/lib/swap/sanctions";
import { copyVariant, parseCountries, parseMode, POLICY_VERSION, regionAllows, resolveProfile, type Profile, type RegionMode } from "./policy";
import { regionCopy, type RegionCopy } from "./copy";

/**
 * Server side of the region policy (lib/region/policy.ts). The refusal itself lives in checkGeo
 * (lib/swap/sanctions.ts), which every real-money route already calls; this file answers what the app SHOWS.
 */

/** REGION_POLICY: off (unset), blocklist or allowlist. Read at runtime, so flipping it needs no rebuild. */
export const regionMode = (): RegionMode => parseMode(serverEnv().REGION_POLICY);

/** REGION_OPEN_COUNTRIES: countries counsel cleared, added to the `open` profile without a code change. */
export const extraOpenCountries = (): string[] => parseCountries(serverEnv().REGION_OPEN_COUNTRIES);

export interface Availability {
  policyVersion: string;
  mode: RegionMode;
  /** The profile that applies, or would apply once REGION_POLICY is on. */
  profile: Profile["id"];
  /** Real swaps for this visitor: the build switch AND (when the policy is on) the profile. */
  swap: boolean;
  /** Whether the REGION lets this visitor swap, whatever the build's switch says. The UI reads this, not `swap`, to tell a
   * blocked region from a build without swaps (that one keeps its own panel and answers not_enabled on its own). */
  regionAllows: boolean;
  /** Real perps for this visitor: the perps switch AND (when the policy is on) the profile, decided like swaps. */
  perps: boolean;
  /** Whether the REGION lets this visitor trade real perps, whatever the build's switch says: the policy's perps column
   * (same rule as regionAllows) AND Phoenix's own exclusions (lib/perps/geo.ts), exactly what the order routes check. */
  perpsRegionAllows: boolean;
  /** The profile perps resolve to (allowlist mode resolves perps with their own cleared list, so it can differ). */
  perpsProfile: Profile["id"];
  copy: RegionCopy;
}

/**
 * What /api/availability answers. `swapOn` is the server's swap switch (swapEnabled()), `perpsOn` the perps switch
 * (perpsEnabled()). Perps are decided exactly like swaps; Phoenix's own exclusions stay on top in the order routes. The country comes from
 * requestCountry(): only the platform's own header (Vercel, or a configured trusted proxy), never one a client sends.
 * Display only: the order routes refuse on their own (checkGeo), whatever a client was shown.
 */
export function availability(headers: Headers, swapOn: boolean, perpsOn = false): Availability {
  const mode = regionMode();
  const country = requestCountry(headers);
  const open = openCountries();
  const profile = resolveProfile(country, mode, open.swap_real);
  const devUnknown = !country && process.env.NODE_ENV !== "production";
  const policySays = mode === "off" || devUnknown ? true : regionAllows(country, mode, "swap_real", open);
  const perpsProfile = resolveProfile(country, mode, open.perps_real);
  const perpsPolicySays = mode === "off" || devUnknown ? true : regionAllows(country, mode, "perps_real", open);
  const perpsRegionAllows = perpsPolicySays && !(country && perpsFloorBlocks(country));
  const swap = swapOn && policySays;
  const variant = !swapOn ? "off" : policySays ? "open" : !country ? "unknown" : copyVariant(profile, "swap.panel");
  return {
    policyVersion: POLICY_VERSION,
    mode,
    profile: profile.id,
    swap,
    regionAllows: policySays,
    perps: perpsOn && perpsRegionAllows,
    perpsRegionAllows,
    perpsProfile: perpsProfile.id,
    copy: regionCopy(variant),
  };
}
