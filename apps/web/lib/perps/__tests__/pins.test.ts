import { describe, expect, it } from "vitest";
import { usdcToRaw } from "../amount";
import { lotsToSize, sizeToLots, ticksToUsd, tierLeverage, usdToTicks } from "../phoenix";
import { derivedPins, disc, EMBER_STATE, EMBER_VAULT, PHOENIX_CANONICAL_MINT, PHOENIX_GLOBAL_CONFIG, PHOENIX_GLOBAL_VAULT, PHOENIX_IX, PHOENIX_LOG_AUTHORITY, startsWith, traderAccounts } from "../pins";
import { fixture, ixsOf, KEYS, market, SOL, TAKER } from "./harness";

describe("pinned Phoenix constants", () => {
  it("still derive from the pinned program ids, and agree with Phoenix's own exchange keys", async () => {
    const d = await derivedPins();
    expect(d.logAuthority).toBe(PHOENIX_LOG_AUTHORITY);
    expect(d.globalConfig).toBe(PHOENIX_GLOBAL_CONFIG);
    expect(d.globalVault).toBe(PHOENIX_GLOBAL_VAULT);
    expect(d.emberState).toBe(EMBER_STATE);
    expect(d.emberVault).toBe(EMBER_VAULT);
    expect(KEYS.globalConfig).toBe(PHOENIX_GLOBAL_CONFIG);
    expect(KEYS.canonicalMint).toBe(PHOENIX_CANONICAL_MINT);
    expect(KEYS.globalVault).toBe(PHOENIX_GLOBAL_VAULT);
  });

  it("names every instruction Phoenix's builders returned by its Anchor discriminator (sha256 of global:<name>)", () => {
    const known = Object.values(PHOENIX_IX);
    for (const f of ["build_market_open", "build_market_short", "build_limit", "build_close", "build_register"]) {
      for (const ix of ixsOf(f)) expect(known.some((d) => startsWith(ix.data, d)), `${f}: ${ix.data.slice(0, 8)}`).toBe(true);
    }
    // The first bytes the live API returned for a place_market_order on 2026-10-03.
    expect([...disc("place_market_order")]).toEqual([90, 118, 192, 252, 192, 99, 39, 145]);
    expect([...disc("transfer_collateral")]).toEqual([157, 163, 63, 27, 242, 72, 251, 97]);
  });

  it("derives the taker's cross and isolated trader accounts exactly as the recorded accounts are named", async () => {
    const own = await traderAccounts(TAKER);
    expect(own.size).toBe(64);
    for (const f of ["build_market_open", "build_limit", "build_close"]) {
      for (const ix of ixsOf(f)) for (const k of ix.keys) if (own.has(k.pubkey)) expect(own.get(k.pubkey)).toBeLessThan(64);
    }
    const open = ixsOf("build_market_open").flatMap((i) => i.keys.map((k) => k.pubkey)).filter((a) => own.has(a));
    expect(new Set(open.map((a) => own.get(a))).has(0)).toBe(true); // the cross account
    expect(new Set(open.map((a) => own.get(a))).size).toBe(2); // plus exactly one isolated subaccount
  });
});

describe("market math (Phoenix tick and lot units)", () => {
  it("prices: SOL 12191 ticks is $121.91 and SKR 17014 ticks is $0.017014", () => {
    expect(ticksToUsd(SOL, 12_191)).toBeCloseTo(121.91, 10);
    expect(ticksToUsd(market("SKR"), 17_014)).toBeCloseTo(0.017014, 12);
    expect(usdToTicks(SOL, 121.91, "floor")).toBe(12_191);
    expect(usdToTicks(SOL, 121.915, "ceil")).toBe(12_192);
  });

  it("sizes: 10 lots of SOL (2 lot decimals) is 0.1 SOL; BTC has 4", () => {
    expect(lotsToSize(SOL, 10)).toBe(0.1);
    expect(sizeToLots(SOL, 0.1)).toBe(10);
    expect(sizeToLots(SOL, 0.29)).toBe(29); // float noise must not lose a lot
    expect(sizeToLots(market("BTC"), 0.0123)).toBe(123);
  });

  it("the recorded fee schedule is 3.5 bps taker, 0.5 bps maker", () => {
    expect(SOL.takerFee).toBe(0.00035);
    expect(SOL.makerFee).toBe(0.00005);
    expect(fixture("status").gated).toBe(true);
  });
});

describe("tierLeverage", () => {
  const tiers = [{ maxLeverage: 1, maxSizeBaseLots: 300 }, { maxLeverage: 10, maxSizeBaseLots: 100 }, { maxLeverage: 3, maxSizeBaseLots: 200 }];
  it("follows the program: the first tier flat, later tiers interpolated and truncated, 1x above every tier, in any listed order", () => {
    expect(tierLeverage({ leverageTiers: tiers }, 0n)).toBe(10);
    expect(tierLeverage({ leverageTiers: tiers }, 100n)).toBe(10);
    expect(tierLeverage({ leverageTiers: tiers }, 150n)).toBe(6); // 10 + 0.5 x (3 - 10) = 6.5, truncated
    expect(tierLeverage({ leverageTiers: tiers }, 200n)).toBe(3);
    expect(tierLeverage({ leverageTiers: tiers }, 250n)).toBe(2); // 3 + 0.5 x (1 - 3)
    expect(tierLeverage({ leverageTiers: tiers }, 300n)).toBe(1);
    expect(tierLeverage({ leverageTiers: tiers }, 10_000n)).toBe(1);
  });
});

describe("usdcToRaw", () => {
  it("is exact to the micro-USDC and strict about the format", () => {
    expect(usdcToRaw("25.5")).toBe(25_500_000n);
    expect(usdcToRaw("0.000001")).toBe(1n);
    expect(usdcToRaw("100")).toBe(100_000_000n);
    for (const bad of ["0", "0.0", "-1", "1e3", "1.1234567", "", " 1", "1,5", "999999999999"]) expect(() => usdcToRaw(bad)).toThrow();
  });
});
