import { describe, expect, it } from "vitest";
import { decodeHawkeyeLiquidation, decodeHawkeyeMargin, HAWKEYE_IX, HAWKEYE_PROGRAM, HAWKEYE_RETURN_VERSION, viewLiquidationPriceIx, viewMarginIx } from "../hawkeye";
import { traderAccount } from "../pins";
import { fixture, KEYS, SOL, STRANGER, TAKER } from "./harness";

// hawkeye_sdk.json: what @ellipsis-labs/rise 0.7.9 builds and decodes (record-cross.mjs, offline). These tests pin our encoder and
// decoder to the SDK's; whether the deployed Hawkeye program answers in this layout is the owner's mainnet check (simulate-cross.mjs).
const SDK = fixture("hawkeye_sdk") as {
  program: string;
  returnVersion: number;
  viewMargin: { programId: string; keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: number[] };
  viewLiquidationPriceSol: { programId: string; keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: number[] };
  returns: { hex: string; decoded: Record<string, unknown> & { kind: string } }[];
};
const rd = (hex: string, programId = HAWKEYE_PROGRAM) => ({ programId, data: new Uint8Array(Buffer.from(hex, "hex")) });
const marginVec = SDK.returns.find((r) => r.decoded.kind === "view_margin")!;
const liqVec = SDK.returns.find((r) => r.decoded.kind === "view_liquidation_price")!;
const label = (v: unknown) => (v as { label: string }).label;

describe("Hawkeye pins (Rise SDK 0.7.9 src/hawkeye.ts and its instruction fixtures)", () => {
  it("program id and return version", () => {
    expect(HAWKEYE_PROGRAM).toBe(SDK.program);
    expect(HAWKEYE_RETURN_VERSION).toBe(SDK.returnVersion);
  });

  it("discriminators equal the SDK fixture's discriminatorHex", () => {
    expect(Buffer.from(HAWKEYE_IX.viewMargin).toString("hex")).toBe("b20a7cadecd27506");
    expect(Buffer.from(HAWKEYE_IX.viewLiquidationPrice).toString("hex")).toBe("f9c9bc602c684414");
  });

  it("view_margin and view_liquidation_price instructions equal the SDK's, account for account", async () => {
    const cross = await traderAccount(TAKER, 0, 0);
    expect(viewMarginIx(KEYS, cross)).toEqual(SDK.viewMargin);
    expect(viewLiquidationPriceIx(KEYS, cross, 0)).toEqual(SDK.viewLiquidationPriceSol);
    expect(SOL.symbol).toBe("SOL");
    expect(() => viewLiquidationPriceIx(KEYS, cross, -1)).toThrow();
  });
});

describe("Hawkeye return data", () => {
  it("decodes view_margin exactly as the SDK does", () => {
    const m = decodeHawkeyeMargin(rd(marginVec.hex))!;
    const d = marginVec.decoded;
    expect(m).not.toBeNull();
    expect(m.version).toBe(d.version);
    expect(m.positionCount).toBe(d.positionCount);
    expect(m.riskState).toBe(label(d.riskState));
    expect(m.riskTier).toBe(label(d.riskTier));
    expect(m.isLiquidatable).toBe(d.isLiquidatable);
    expect(m.collateralLots.toString()).toBe(d.collateralQuoteLots);
    expect(m.effectiveCollateralLots.toString()).toBe(d.effectiveCollateralQuoteLots);
    expect(m.freeCollateralLots.toString()).toBe(d.freeCollateralQuoteLots);
    expect(m.withdrawableCollateralLots.toString()).toBe(d.withdrawableCollateralQuoteLots);
    expect(m.initialMarginLots.toString()).toBe(d.initialMarginQuoteLots);
    expect(m.maintenanceMarginLots.toString()).toBe(d.maintenanceMarginQuoteLots);
    expect(m.unrealizedPnlLots.toString()).toBe(d.unrealizedPnlQuoteLots);
  });

  it("decodes view_liquidation_price exactly as the SDK does", () => {
    const l = decodeHawkeyeLiquidation(rd(liqVec.hex))!;
    const d = liqVec.decoded;
    expect(l).toMatchObject({ assetId: d.assetId, version: d.version, status: label(d.status), side: label(d.side) });
    expect(l.liquidationPriceTicks.toString()).toBe(d.liquidationPriceTicks);
    expect(l.markPriceTicks.toString()).toBe(d.markPriceTicks);
  });

  it("trusts nothing that is not exactly a version-1 Hawkeye answer", () => {
    expect(decodeHawkeyeMargin(null)).toBeNull();
    expect(decodeHawkeyeMargin(rd(marginVec.hex, STRANGER))).toBeNull(); // another program set the return data
    expect(decodeHawkeyeMargin(rd(liqVec.hex))).toBeNull(); // the other view's magic
    expect(decodeHawkeyeLiquidation(rd(marginVec.hex))).toBeNull();
    expect(decodeHawkeyeMargin(rd(marginVec.hex + "00"))).toBeNull(); // wrong length
    expect(decodeHawkeyeMargin(rd(marginVec.hex.slice(0, -2)))).toBeNull();
    const b = Buffer.from(marginVec.hex, "hex");
    const v2 = Buffer.from(b);
    v2.writeUInt16LE(2, 8);
    expect(decodeHawkeyeMargin(rd(v2.toString("hex")))).toBeNull(); // a future layout version
    const tier = Buffer.from(b);
    tier[13] = 9;
    expect(decodeHawkeyeMargin(rd(tier.toString("hex")))).toBeNull(); // an unknown risk tier
    const flag = Buffer.from(b);
    flag[14] = 2;
    expect(decodeHawkeyeMargin(rd(flag.toString("hex")))).toBeNull();
  });
});
