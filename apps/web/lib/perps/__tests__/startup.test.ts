import { describe, expect, it } from "vitest";
import { assertPerpsStartup, perpsDevBlocked } from "../startup";

const env = (o: Record<string, string>): NodeJS.ProcessEnv => o as unknown as NodeJS.ProcessEnv;

describe("real perps outside production", () => {
  it("are refused at startup unless PERPS_DEV_ALLOW=true", () => {
    expect(() => assertPerpsStartup(env({ PERPS_ENABLED: "true", NODE_ENV: "development" }))).toThrow(/PERPS_DEV_ALLOW/);
    expect(() => assertPerpsStartup(env({ PERPS_ENABLED: "true", NODE_ENV: "test" }))).toThrow();
    expect(() => assertPerpsStartup(env({ PERPS_ENABLED: "true" }))).toThrow();
    expect(() => assertPerpsStartup(env({ PERPS_ENABLED: "true", NODE_ENV: "development", PERPS_DEV_ALLOW: "yes" }))).toThrow();
  });

  it("start in production, with the explicit dev override, or with perps off", () => {
    expect(() => assertPerpsStartup(env({ PERPS_ENABLED: "true", NODE_ENV: "production" }))).not.toThrow();
    expect(() => assertPerpsStartup(env({ PERPS_ENABLED: "true", NODE_ENV: "development", PERPS_DEV_ALLOW: "true" }))).not.toThrow();
    expect(() => assertPerpsStartup(env({ NODE_ENV: "development" }))).not.toThrow();
    expect(perpsDevBlocked(env({ PERPS_ENABLED: "false", NODE_ENV: "development" }))).toBe(false);
  });
});
