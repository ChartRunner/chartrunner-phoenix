/**
 * The words a region profile shows. Keys, not inline strings, so a profile can switch variants without touching a
 * component (lib/region/policy.ts). Rules (plan 2026-11-15): plain and factual, no hint at getting around a block
 * (no VPN, no other provider), no fee or gain in a blocked region, marketing copy never varies by country.
 */
import type { CopyVariant } from "./policy";

export interface RegionCopy {
  /** The swap panel's heading and line where real swaps are not offered to this visitor. Null where the panel trades. */
  swapPanel: { title: string; text: string } | null;
}

const BLOCKED = {
  title: "Real swaps are not available in your region",
  text: "Charts, runs, rooms, practice and SIM cups work everywhere. Real token swaps are offered only in supported regions.",
} as const;

const UNKNOWN = {
  title: "Real swaps are not available right now",
  text: "We could not confirm your region, so real swaps stay off. Charts, runs, rooms, practice and SIM cups work as usual.",
} as const;

/** `off`: the build has swaps switched off altogether (SwapUnavailable keeps its own words for that). */
export function regionCopy(variant: CopyVariant | "off"): RegionCopy {
  if (variant === "blocked") return { swapPanel: BLOCKED };
  if (variant === "unknown") return { swapPanel: UNKNOWN };
  return { swapPanel: null };
}

/** The Terms clause on regions, shown whenever real swaps exist in the build. */
export const TERMS_REGION_CLAUSE =
  "Real swaps are offered only in supported regions, and we decide which regions those are. Do not use a VPN, a proxy or any other means to get around a regional restriction. We may refuse, limit or close access that does.";

/** The neutral line for marketing and docs: the same everywhere, no list of countries, no call to trade. */
export const SELECTED_REGIONS_LINE = "Real spot swaps from your own wallet in selected regions.";
