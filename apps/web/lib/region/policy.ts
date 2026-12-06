/**
 * Region policy: which real-money features a visitor's jurisdiction gets, and which words they see about it.
 *
 * The ONE place that knows countries. Every other module asks `resolveProfile()` and reads the profile's features
 * and copy keys, so the server's refusal (lib/swap/sanctions.ts checkGeo) and what the app shows
 * (/api/availability, the swap panel) come from the same answer and cannot drift apart.
 *
 * Pure: no env, no headers, no server-only import. The switch and the trusted country live in lib/region/server.ts.
 *
 * Plan and sources: "ChartRunner: Swaps nach Rechtsraum, Perps aus" (2026-11-15), Didier's action plan cards
 * E5, E6, R2, R3, R8. This is a technical baseline, not legal advice: counsel (R6) confirms every list before an
 * allowlist profile is filled.
 *
 * Modes (REGION_POLICY, server-only, read at runtime):
 * - off (unset or any other value): today's behaviour, only the sanctions list and SWAP_BLOCKED_COUNTRIES.
 * - blocklist: Didier's interim route. Listed profiles are closed; every country no profile names is open.
 * - allowlist: closed by default. Only countries in the `open` profile (plus REGION_OPEN_COUNTRIES) are open.
 *
 * Swaps and perps are decided the same way (owner decision 2026-12-02: Phoenix counts as the licensed partner for perps,
 * Jupiter for swaps, both behind this geofence). A closed profile closes both; the `open` profile opens both. The
 * countries counsel clears are kept apart per feature (REGION_OPEN_COUNTRIES for swaps, REGION_OPEN_COUNTRIES_PERPS for
 * perps), so clearing a country for swaps never opens perps there. Nothing here switches a feature on: the build and
 * server switches (SWAP_ENABLED, PERPS_ENABLED) still decide whether it exists at all, and both stay off until the
 * owner says yes after the legal opinion. Perps keep their own floor on top (lib/perps/geo.ts: Phoenix's exclusions).
 */

/** Bump on every change to a list, a feature or a copy text: it is logged with each swap and refusal. */
export const POLICY_VERSION = "2026-12-02.1";

export type RegionMode = "off" | "blocklist" | "allowlist";

export type Feature = "swap_real" | "perps_real";

export type ProfileId = "sanctioned" | "eu_eea" | "uae" | "us_gb" | "restricted_researched" | "open" | "restricted";

export interface Profile {
  id: ProfileId;
  /** ISO 3166-1 alpha-2, upper case. Empty for the default profiles. */
  countries: readonly string[];
  features: Readonly<Record<Feature, boolean>>;
  /** Copy keys this profile overrides (lib/region/copy.ts); everything else uses the neutral base text. */
  copy: Readonly<Partial<Record<CopyKey, CopyVariant>>>;
  /** Why the profile exists: a card, a law, a counsel memo. No country moves into `open` without one. */
  source: string;
}

export type CopyKey = "swap.panel" | "terms.region";
export type CopyVariant = "open" | "blocked" | "unknown";

/** The 27 EU member states. */
export const EU = ["AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE"] as const;
/** EEA members outside the EU. */
export const EEA_ONLY = ["IS", "LI", "NO"] as const;

const closed = { swap_real: false, perps_real: false } as const;
const both = { swap_real: true, perps_real: true } as const;

/**
 * Order matters only for readability: a country may appear in one profile only (a test checks it).
 * `sanctioned` mirrors BLOCKED_COUNTRIES in lib/swap/sanctions.ts, which stays the hard floor in every mode
 * (the occupied regions of Ukraine are checked there, by region header).
 */
export const PROFILES: readonly Profile[] = [
  { id: "sanctioned", countries: ["CU", "IR", "KP", "SY"], features: closed, copy: { "swap.panel": "blocked" }, source: "comprehensive sanctions, lib/swap/sanctions.ts" },
  { id: "eu_eea", countries: [...EU, ...EEA_ONLY], features: closed, copy: { "swap.panel": "blocked" }, source: "Didier R2 / E6 (MiCA, KMAG § 46), until counsel (R6/R7)" },
  { id: "uae", countries: ["AE"], features: closed, copy: { "swap.panel": "blocked" }, source: "Didier R2 / R8 (VARA), until R8 is decided" },
  {
    id: "us_gb",
    countries: ["US", "PR", "GU", "VI", "AS", "MP", "UM", "GB", "JE", "GG", "IM"],
    features: closed,
    copy: { "swap.panel": "blocked" },
    source: "precaution 2026-11-15 (FCA promotions regime, SEC/CFTC open); perps already exclude these (lib/perps/geo.ts)",
  },
  {
    id: "restricted_researched",
    countries: ["SG", "HK", "JP", "CA", "BR"],
    features: closed,
    copy: { "swap.panel": "blocked" },
    source: "research 2026-11-15: licence or local registration required for serving residents (MAS, SFC, FSA, CSA, BCB)",
  },
  // Filled only after counsel names a country (R6/R7). REGION_OPEN_COUNTRIES adds to it without a code change.
  { id: "open", countries: [], features: both, copy: { "swap.panel": "open" }, source: "counsel memo (pending)" },
  // Allowlist mode: every country no profile names, and an unknown country in production.
  { id: "restricted", countries: [], features: closed, copy: { "swap.panel": "blocked" }, source: "default: not reviewed" },
] as const;

const byId = (id: ProfileId): Profile => PROFILES.find((p) => p.id === id) as Profile;

/** Parses a comma-separated ISO list (REGION_OPEN_COUNTRIES); drops anything that is not two letters. */
export function parseCountries(raw: string | undefined | null): string[] {
  return (raw ?? "")
    .split(",")
    .map((c) => c.trim().toUpperCase())
    .filter((c) => /^[A-Z]{2}$/.test(c));
}

/**
 * The profile for a visitor's country. `country` is the platform's header, already trusted (lib/region/server.ts);
 * null means unknown. `extraOpen` = REGION_OPEN_COUNTRIES. Closed profiles always win over `extraOpen`, so an env
 * entry can never open a sanctioned or EU country.
 *
 * In `off` mode the policy does not decide: callers keep today's rules. It still answers, so /api/availability can say
 * what WOULD apply before the switch is flipped.
 */
export function resolveProfile(country: string | null, mode: RegionMode, extraOpen: readonly string[] = []): Profile {
  const c = country?.trim().toUpperCase() || null;
  if (!c) return byId("restricted");
  const named = PROFILES.find((p) => p.id !== "open" && p.countries.includes(c));
  if (named) return named;
  if (byId("open").countries.includes(c) || extraOpen.includes(c)) return byId("open");
  return mode === "allowlist" ? byId("restricted") : byId("open");
}

/** Whether the profile gets a feature. */
export const allows = (p: Profile, f: Feature): boolean => p.features[f];

/** Countries counsel cleared, per feature (REGION_OPEN_COUNTRIES, REGION_OPEN_COUNTRIES_PERPS). */
export type OpenCountries = Readonly<Record<Feature, readonly string[]>>;

/**
 * Whether a visitor's country gets a feature under the policy: the profile resolved with THAT feature's cleared
 * countries. In allowlist mode a country cleared only for swaps resolves to `restricted` for perps, and the reverse.
 */
export function regionAllows(country: string | null, mode: RegionMode, feature: Feature, open: OpenCountries): boolean {
  return allows(resolveProfile(country, mode, open[feature]), feature);
}

/** The copy variant a profile uses for a key (the neutral base when it does not override it). */
export function copyVariant(p: Profile, key: CopyKey): CopyVariant {
  return p.copy[key] ?? (p.features.swap_real ? "open" : "blocked");
}

/** REGION_POLICY's value, read strictly: anything but the two names is off. */
export function parseMode(raw: string | undefined | null): RegionMode {
  const v = raw?.trim().toLowerCase();
  return v === "blocklist" || v === "allowlist" ? v : "off";
}
