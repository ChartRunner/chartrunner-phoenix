import { afterEach, describe, expect, it, vi } from "vitest";
import { checkGeo } from "@/lib/swap/sanctions";
import { SwapError } from "@/lib/swap/types";
import { availability } from "../server";
import { EEA_ONLY, EU, parseCountries, parseMode, PROFILES, regionAllows, resolveProfile } from "../policy";

afterEach(() => vi.unstubAllEnvs());

const vercel = (country?: string): Headers => new Headers(country ? { "x-vercel-ip-country": country } : {});
const geo = (country?: string, feature: "swap_real" | "perps_real" = "swap_real"): string => {
  try {
    checkGeo(vercel(country), feature);
    return "ok";
  } catch (e) {
    return e instanceof SwapError ? e.code : `raw:${(e as Error).message}`;
  }
};

describe("profiles", () => {
  it("name every country at most once", () => {
    const all = PROFILES.flatMap((p) => p.countries);
    expect(new Set(all).size).toBe(all.length);
  });
  it("decide swaps and perps the same way: every closed profile closes both, only `open` opens both", () => {
    for (const p of PROFILES) expect(p.features.perps_real).toBe(p.features.swap_real);
    expect(PROFILES.filter((p) => p.features.perps_real).map((p) => p.id)).toEqual(["open"]);
  });
  it("cover the 27 EU states and IS, LI, NO in eu_eea", () => {
    expect(EU).toHaveLength(27);
    const eu = PROFILES.find((p) => p.id === "eu_eea")!;
    for (const c of [...EU, ...EEA_ONLY]) expect(eu.countries).toContain(c);
  });
  it("carry a source each", () => {
    expect(PROFILES.every((p) => p.source.length > 0)).toBe(true);
  });
});

describe("resolveProfile", () => {
  it("blocklist: listed profiles close, everything else is open", () => {
    expect(resolveProfile("DE", "blocklist").id).toBe("eu_eea");
    expect(resolveProfile("ae", "blocklist").id).toBe("uae");
    expect(resolveProfile("GB", "blocklist").id).toBe("us_gb");
    expect(resolveProfile("SG", "blocklist").id).toBe("restricted_researched");
    expect(resolveProfile("IR", "blocklist").id).toBe("sanctioned");
    expect(resolveProfile("AR", "blocklist").id).toBe("open");
  });
  it("allowlist: closed unless counsel opened the country", () => {
    expect(resolveProfile("AR", "allowlist").id).toBe("restricted");
    expect(resolveProfile("AR", "allowlist", ["AR"]).id).toBe("open");
  });
  it("an env entry never opens a closed profile", () => {
    expect(resolveProfile("DE", "allowlist", ["DE"]).id).toBe("eu_eea");
    expect(resolveProfile("KP", "blocklist", ["KP"]).id).toBe("sanctioned");
  });
  it("an unknown country is restricted", () => {
    expect(resolveProfile(null, "blocklist").id).toBe("restricted");
  });
});

describe("parsing", () => {
  it("reads only the two mode names", () => {
    expect(parseMode("blocklist")).toBe("blocklist");
    expect(parseMode(" Allowlist ")).toBe("allowlist");
    expect(parseMode("true")).toBe("off");
    expect(parseMode(undefined)).toBe("off");
  });
  it("keeps only two-letter codes", () => {
    expect(parseCountries(" ar, cl ,x, CHE,")).toEqual(["AR", "CL"]);
  });
});

describe("checkGeo with REGION_POLICY", () => {
  it("off (unset): today's rules only, DE passes", () => {
    vi.stubEnv("VERCEL", "1");
    expect(geo("DE")).toBe("ok");
    expect(geo("IR")).toBe("geo_blocked");
  });
  it("blocklist: EU, UAE, US/GB and the researched list are refused; others pass", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("REGION_POLICY", "blocklist");
    for (const c of ["DE", "NO", "AE", "US", "GB", "JP", "BR"]) expect(geo(c)).toBe("geo_blocked");
    expect(geo("AR")).toBe("ok");
  });
  it("allowlist: only REGION_OPEN_COUNTRIES pass", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("REGION_POLICY", "allowlist");
    vi.stubEnv("REGION_OPEN_COUNTRIES", "AR");
    expect(geo("AR")).toBe("ok");
    expect(geo("CL")).toBe("geo_blocked");
    expect(geo("DE")).toBe("geo_blocked");
  });
  it("a missing country still fails closed in production", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("REGION_POLICY", "blocklist");
    expect(geo()).toBe("geo_blocked");
  });
});

describe("availability", () => {
  it("swaps off in the build: no region words, swap false", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("REGION_POLICY", "blocklist");
    const a = availability(vercel("DE"), false);
    expect(a).toMatchObject({ swap: false, regionAllows: false, perps: false, profile: "eu_eea", copy: { swapPanel: null } });
  });
  it("policy off: swap follows the build, the would-be profile is reported", () => {
    vi.stubEnv("VERCEL", "1");
    const a = availability(vercel("DE"), true);
    expect(a).toMatchObject({ mode: "off", swap: true, regionAllows: true, profile: "eu_eea", copy: { swapPanel: null } });
  });
  it("the server switch off is not a blocked region (no practice takeover, no region words)", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("REGION_POLICY", "blocklist");
    expect(availability(vercel("AR"), false)).toMatchObject({ swap: false, regionAllows: true, copy: { swapPanel: null } });
  });
  it("blocklist: a blocked region gets the region words", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("REGION_POLICY", "blocklist");
    const a = availability(vercel("DE"), true);
    expect(a.swap).toBe(false);
    expect(a.copy.swapPanel?.title).toMatch(/not available in your region/);
    expect(JSON.stringify(a.copy)).not.toMatch(/vpn|proxy/i);
    expect(availability(vercel("AR"), true)).toMatchObject({ swap: true, profile: "open", copy: { swapPanel: null } });
  });
  it("an unknown country in production gets the unknown words", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("REGION_POLICY", "blocklist");
    const a = availability(vercel(), true);
    expect(a.swap).toBe(false);
    expect(a.copy.swapPanel?.title).toMatch(/right now/);
  });
});

describe("perps under REGION_POLICY (same rule as swaps, own cleared list)", () => {
  const none = { swap_real: [], perps_real: [] };
  it("blocklist: closed profiles refuse perps, unnamed countries pass", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("REGION_POLICY", "blocklist");
    for (const c of ["DE", "NO", "AE", "US", "GB", "JP", "BR", "IR"]) expect(geo(c, "perps_real")).toBe("geo_blocked");
    expect(geo("AR", "perps_real")).toBe("ok");
  });
  it("allowlist: a country cleared for swaps only stays closed for perps, and the reverse", () => {
    expect(regionAllows("AR", "allowlist", "swap_real", { swap_real: ["AR"], perps_real: [] })).toBe(true);
    expect(regionAllows("AR", "allowlist", "perps_real", { swap_real: ["AR"], perps_real: [] })).toBe(false);
    expect(regionAllows("CL", "allowlist", "perps_real", { swap_real: [], perps_real: ["CL"] })).toBe(true);
    expect(regionAllows("CL", "allowlist", "swap_real", { swap_real: [], perps_real: ["CL"] })).toBe(false);
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("REGION_POLICY", "allowlist");
    vi.stubEnv("REGION_OPEN_COUNTRIES", "AR");
    vi.stubEnv("REGION_OPEN_COUNTRIES_PERPS", "CL");
    expect(geo("AR", "swap_real")).toBe("ok");
    expect(geo("AR", "perps_real")).toBe("geo_blocked");
    expect(geo("CL", "perps_real")).toBe("ok");
    expect(geo("CL", "swap_real")).toBe("geo_blocked");
  });
  it("the perps list can never open a closed profile", () => {
    expect(regionAllows("DE", "allowlist", "perps_real", { ...none, perps_real: ["DE"] })).toBe(false);
    expect(regionAllows("US", "blocklist", "perps_real", { ...none, perps_real: ["US"] })).toBe(false);
  });
  it("policy off: perps keep today's floor only", () => {
    vi.stubEnv("VERCEL", "1");
    expect(geo("DE", "perps_real")).toBe("ok");
    expect(geo("KP", "perps_real")).toBe("geo_blocked");
  });
  it("availability reports perps like swaps, and only with the perps switch on", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("REGION_POLICY", "blocklist");
    expect(availability(vercel("AR"), false, false)).toMatchObject({ perps: false, perpsRegionAllows: true });
    expect(availability(vercel("AR"), false, true)).toMatchObject({ perps: true, perpsRegionAllows: true });
    expect(availability(vercel("DE"), true, true)).toMatchObject({ perps: false, perpsRegionAllows: false, swap: false });
  });
  it("availability applies Phoenix's floor like the order routes (policy off, GB)", () => {
    vi.stubEnv("VERCEL", "1");
    expect(availability(vercel("GB"), true, true)).toMatchObject({ swap: true, perps: false, perpsRegionAllows: false });
    vi.stubEnv("PERPS_BLOCKED_COUNTRIES", "AR");
    expect(availability(vercel("AR"), true, true)).toMatchObject({ swap: true, perps: false, perpsRegionAllows: false });
  });
  it("allowlist with a perps-only clearance reports each feature's own profile", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("REGION_POLICY", "allowlist");
    vi.stubEnv("REGION_OPEN_COUNTRIES_PERPS", "CL");
    expect(availability(vercel("CL"), true, true)).toMatchObject({
      swap: false,
      profile: "restricted",
      perps: true,
      perpsRegionAllows: true,
      perpsProfile: "open",
    });
  });
});
