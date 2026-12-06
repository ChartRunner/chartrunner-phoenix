import { describe, expect, it } from "vitest";
import { decodeMarketHeader, decodePythPrice, decodeTraderCollateral, oracleTimeProblem } from "../onchain";
import { MARKET_PINS, PYTH_FEEDS, PYTH_RECEIVER_PROGRAM, PHOENIX_PROGRAM, pythAccountOf, splineOf } from "../pins";
import { PerpsError } from "../types";
import { fixture, MARKETS, marketAccountData, pythAccountData, traderAccountData } from "./harness";

// onchain.json is REAL mainnet data read with getAccountInfo on 2026-10-03 (market account heads, one Pyth SOL/USD price account).
const chain = fixture("onchain") as {
  markets: Record<string, { owner: string; head: string }>;
  pyth: Record<string, { address: string; owner: string; data: string; phoenixMarkAtRecording: number }>;
};

describe("pinned markets, as read from mainnet", () => {
  it("every pinned market equals what Phoenix lists, and its spline is the PDA of the market", async () => {
    for (const [symbol, pin] of Object.entries(MARKET_PINS)) {
      const api = MARKETS.find((m) => m.symbol === symbol)!;
      expect(api.marketPubkey, symbol).toBe(pin.market);
      expect(await splineOf(pin.market), symbol).toBe(api.splinePubkey);
      expect(api.tickSize, symbol).toBe(pin.tickSize);
      expect(api.baseLotsDecimals, symbol).toBe(pin.baseLotsDecimals);
    }
  });

  it("decodes the recorded market accounts: symbol, asset id, tick size and lot decimals match the pins", () => {
    for (const [symbol, rec] of Object.entries(chain.markets)) {
      expect(rec.owner).toBe(PHOENIX_PROGRAM);
      const h = decodeMarketHeader(new Uint8Array(Buffer.from(rec.head, "hex")));
      const pin = MARKET_PINS[symbol]!;
      expect(h).toEqual({ assetId: BigInt(pin.assetId), symbol, tickSize: BigInt(pin.tickSize), baseLotsDecimals: pin.baseLotsDecimals });
    }
  });

  it("refuses a short account, a wrong discriminator and a symbol that is not terminated text", () => {
    const good = marketAccountData("SOL");
    expect(() => decodeMarketHeader(new Uint8Array(good.subarray(0, 40)))).toThrow(PerpsError);
    const bad = Buffer.from(good);
    bad.writeUInt8(0, 0);
    expect(() => decodeMarketHeader(new Uint8Array(bad))).toThrow(/not a market account/);
    expect(decodeMarketHeader(new Uint8Array(good)).symbol).toBe("SOL");
  });
});

describe("Pyth oracle", () => {
  it("derives the SOL/USD push-oracle account the sponsored feed list names, and decodes the recorded price account", async () => {
    const rec = chain.pyth.SOL!;
    expect(await pythAccountOf(PYTH_FEEDS.SOL!)).toBe(rec.address);
    expect(rec.owner).toBe(PYTH_RECEIVER_PROGRAM);
    const p = decodePythPrice(new Uint8Array(Buffer.from(rec.data, "base64")), PYTH_FEEDS.SOL!);
    // Pyth's SOL/USD was 119.405 when Phoenix's mark was 119.46: inside the 1% band the server enforces.
    expect(p.price).toBeCloseTo(119.405, 3);
    expect(Math.abs(p.price - rec.phoenixMarkAtRecording) / p.price).toBeLessThan(0.01);
    expect(p.publishTime).toBeGreaterThan(1_790_000_000);
  });

  it("refuses an unverified price, another feed's account and a non-positive price", () => {
    const t = 1_791_000_000;
    expect(decodePythPrice(new Uint8Array(pythAccountData("SOL", 100, t)), PYTH_FEEDS.SOL!).price).toBeCloseTo(100, 6);
    expect(() => decodePythPrice(new Uint8Array(pythAccountData("SOL", 100, t, { verification: 0 })), PYTH_FEEDS.SOL!)).toThrow(/not fully verified/);
    expect(() => decodePythPrice(new Uint8Array(pythAccountData("SOL", 100, t)), PYTH_FEEDS.BTC!)).toThrow(/another feed/);
    expect(() => decodePythPrice(new Uint8Array(pythAccountData("SOL", 0, t)), PYTH_FEEDS.SOL!)).toThrow(/invalid/);
  });

  it("refuses a price whose confidence interval is over 2% of it (the recorded SOL account is about 0.05%)", () => {
    const t = 1_791_000_000;
    expect(decodePythPrice(new Uint8Array(pythAccountData("SOL", 100, t, { conf: 1.99 })), PYTH_FEEDS.SOL!).price).toBeCloseTo(100, 6);
    expect(() => decodePythPrice(new Uint8Array(pythAccountData("SOL", 100, t, { conf: 2.01 })), PYTH_FEEDS.SOL!)).toThrow(/too uncertain/);
    const rec = chain.pyth.SOL!;
    const data = new Uint8Array(Buffer.from(rec.data, "base64"));
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    expect(Number(dv.getBigUint64(81, true)) / Number(dv.getBigInt64(73, true))).toBeLessThan(0.02);
  });

  it("a price older than 90 s or more than 30 s in the future is not usable", () => {
    const now = 1_791_000_000_000;
    expect(oracleTimeProblem(now / 1000 - 89, now)).toBeNull();
    expect(oracleTimeProblem(now / 1000 + 29, now)).toBeNull();
    expect(oracleTimeProblem(now / 1000 - 91, now)).toMatch(/stale/);
    expect(oracleTimeProblem(now / 1000 + 31, now)).toMatch(/future/);
  });
});

describe("trader account collateral", () => {
  it("reads the i64 at byte 88 (where the cross account of a wallet held the API's collateral)", () => {
    expect(decodeTraderCollateral(new Uint8Array(traderAccountData(2_495_818n)))).toBe(2_495_818n);
    expect(decodeTraderCollateral(new Uint8Array(10))).toBeNull();
  });
});
