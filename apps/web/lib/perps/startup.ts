/**
 * Real-money guard for non-production environments. Outside NODE_ENV=production three compliance controls are deliberately
 * relaxed so the flow can be built and tested: an unknown country is allowed (geo fails open without a trusted platform header),
 * wallet screening is skipped when no provider is configured, and the trusted-proxy / client-IP requirements are not enforced.
 * That is fine for tests and a local dev server and never for real funds, so PERPS_ENABLED=true is REFUSED on a non-production
 * NODE_ENV unless PERPS_DEV_ALLOW=true is also set (an explicit "I know this is the dev posture").
 *
 * No imports on purpose: instrumentation.ts runs this at server start, and the routes call it per request as a second line.
 */
export const perpsDevBlocked = (env: NodeJS.ProcessEnv = process.env): boolean => env.PERPS_ENABLED === "true" && env.NODE_ENV !== "production" && env.PERPS_DEV_ALLOW !== "true";

/** Throws at server start when real perps are switched on outside production without PERPS_DEV_ALLOW=true. */
export function assertPerpsStartup(env: NodeJS.ProcessEnv = process.env): void {
  if (perpsDevBlocked(env)) {
    throw new Error("PERPS_ENABLED=true is refused outside NODE_ENV=production: geo and sanctions checks fail open there. Set PERPS_DEV_ALLOW=true to run real perps in development anyway.");
  }
}
