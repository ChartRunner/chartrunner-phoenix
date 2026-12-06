import { afterEach, describe, expect, it, vi } from "vitest";
import { checkPerpsGeo, perpsFloorBlocks } from "../geo";
import { PerpsError } from "../types";

afterEach(() => vi.unstubAllEnvs());

const vercel = (country?: string): Headers => new Headers(country ? { "x-vercel-ip-country": country } : {});
const perps = (country?: string): string => {
  try {
    checkPerpsGeo(vercel(country));
    return "ok";
  } catch (e) {
    return e instanceof PerpsError ? e.code : `raw:${(e as Error).message}`;
  }
};

describe("checkPerpsGeo under REGION_POLICY (the perps column, not the swap column)", () => {
  it("allowlist: a country cleared for swaps only is refused for perps; one cleared for perps passes", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("REGION_POLICY", "allowlist");
    vi.stubEnv("REGION_OPEN_COUNTRIES", "AR");
    vi.stubEnv("REGION_OPEN_COUNTRIES_PERPS", "CL");
    expect(perps("AR")).toBe("geo_blocked");
    expect(perps("CL")).toBe("ok");
  });
  it("blocklist: closed profiles refuse perps, an unnamed country passes", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("REGION_POLICY", "blocklist");
    for (const c of ["DE", "AE", "SG", "IR"]) expect(perps(c)).toBe("geo_blocked");
    expect(perps("AR")).toBe("ok");
  });
  it("Phoenix's floor stays on top in every mode, whatever the perps list says", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("REGION_OPEN_COUNTRIES_PERPS", "US,GB,PR");
    for (const mode of ["", "blocklist", "allowlist"]) {
      vi.stubEnv("REGION_POLICY", mode);
      for (const c of ["US", "GB", "PR"]) expect(perps(c)).toBe("geo_blocked");
    }
  });
  it("PERPS_BLOCKED_COUNTRIES adds to the floor", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("PERPS_BLOCKED_COUNTRIES", "ar");
    expect(perpsFloorBlocks("AR")).toBe(true);
    expect(perps("AR")).toBe("geo_blocked");
    expect(perps("CL")).toBe("ok");
  });
});
