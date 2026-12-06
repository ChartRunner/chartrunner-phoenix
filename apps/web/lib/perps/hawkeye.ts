import { createHash } from "node:crypto";
import type { ExchangeKeys, PhoenixIx } from "./phoenix";
import { disc, PHOENIX_GLOBAL_CONFIG, PHOENIX_PROGRAM, sameBytes } from "./pins";

/**
 * Hawkeye: Phoenix's read-only view program (margin, liquidation price). It is only ever invoked in a SIMULATION
 * (simulateTransaction, sigVerify off) and its answer is read from the simulation's returnData; it is never part of a transaction
 * a wallet signs (inspect.ts does not allow the program).
 *
 * Pinned from primary sources, NOT yet observed on mainnet by us (lib/perps/README.md "Cross margin", UNVERIFIED list):
 * - Program id RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj: docs.phoenix.trade/sdk/on-chain-programs.md ("Hawkeye Views") and
 *   @ellipsis-labs/rise 0.7.9 src/hawkeye.ts HAWKEYE_PROGRAM_ADDRESS (npm tarball, gitHead f4195f45, published 2026-11-05).
 * - Instruction discriminators sha256("global:view_margin")[0..8] = b20a7cadecd27506 and sha256("global:view_liquidation_price")[0..8]
 *   = f9c9bc602c684414: rise 0.7.9 src/hawkeye.ts HAWKEYE_DISCRIMINANTS, and test-fixtures/sdk-instruction-fixtures.json
 *   (program "phoenix-hawkeye", discriminatorHex) of the same tarball.
 * - Accounts (all read-only): Phoenix program, global config, every global-trader-index arena, every active-trader-buffer arena,
 *   perp asset map, trader account (rise src/hawkeye.ts buildBaseAccounts + buildTraderViewIx; same order as the Rust CPI helper
 *   ix::cpi::hawkeye::ViewMargin in on-chain-programs.md).
 * - Data: discriminator (8); view_liquidation_price adds the asset id as u32 LE at 8, zero padded to 16 bytes (buildHawkeyeInstructionData).
 * - Return data: 8-byte magic sha256("return:phoenix_hawkeye_<kind>")[0..8], then the fixed little-endian layouts of decodeMargin
 *   (112 bytes) and decodeLiquidation (56 bytes) in rise src/hawkeye.ts, copied field by field below; HAWKEYE_RETURN_VERSION = 1.
 * - Quote lots: 1 quote lot = 0.000001 USD (docs native-sol-collateral.md).
 * - The return data is trusted only when its programId is this program (the docs' own guard, on-chain-programs.md) AND the magic,
 *   exact length and version match. Anything else is "Hawkeye unavailable", never a number.
 */
export const HAWKEYE_PROGRAM = "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj";
export const HAWKEYE_RETURN_VERSION = 1;
export const HAWKEYE_IX = { viewMargin: disc("view_margin"), viewLiquidationPrice: disc("view_liquidation_price") } as const;

const magic = (label: string): Uint8Array => new Uint8Array(createHash("sha256").update(`return:${label}`).digest().subarray(0, 8));
export const HAWKEYE_RETURN_MAGIC = { margin: magic("phoenix_hawkeye_margin"), liquidation: magic("phoenix_hawkeye_liquidation_price") } as const;

const RISK_STATES = ["healthy", "unhealthy", "underwater", "zero_collateral_no_positions"] as const;
export const RISK_TIERS = ["safe", "at_risk", "cancellable", "liquidatable", "backstop_liquidatable", "high_risk"] as const;
const LIQUIDATION_STATUSES = ["no_position", "found", "already_liquidatable", "no_price_in_bounds"] as const;
const SIDES = ["flat", "long", "short"] as const;
export type RiskTier = (typeof RISK_TIERS)[number];

export type HawkeyeMargin = {
  version: number;
  positionCount: number;
  riskState: (typeof RISK_STATES)[number];
  riskTier: RiskTier;
  isLiquidatable: boolean;
  collateralLots: bigint;
  effectiveCollateralLots: bigint;
  freeCollateralLots: bigint;
  withdrawableCollateralLots: bigint;
  initialMarginLots: bigint;
  maintenanceMarginLots: bigint;
  unrealizedPnlLots: bigint;
};

export type HawkeyeLiquidation = {
  assetId: number;
  version: number;
  status: (typeof LIQUIDATION_STATUSES)[number];
  side: (typeof SIDES)[number];
  liquidationPriceTicks: bigint;
  markPriceTicks: bigint;
};

const ro = (pubkey: string) => ({ pubkey, isSigner: false, isWritable: false });
const base = (keys: Pick<ExchangeKeys, "globalTraderIndex" | "activeTraderBuffer" | "perpAssetMap">) => [ro(PHOENIX_PROGRAM), ro(PHOENIX_GLOBAL_CONFIG), ...keys.globalTraderIndex.map(ro), ...keys.activeTraderBuffer.map(ro), ro(keys.perpAssetMap)];

/** view_margin of one trader account (simulation only). */
export function viewMarginIx(keys: Pick<ExchangeKeys, "globalTraderIndex" | "activeTraderBuffer" | "perpAssetMap">, trader: string): PhoenixIx {
  return { programId: HAWKEYE_PROGRAM, keys: [...base(keys), ro(trader)], data: [...HAWKEYE_IX.viewMargin] };
}

/** view_liquidation_price of one trader account in one asset (simulation only). */
export function viewLiquidationPriceIx(keys: Pick<ExchangeKeys, "globalTraderIndex" | "activeTraderBuffer" | "perpAssetMap">, trader: string, assetId: number): PhoenixIx {
  if (!Number.isInteger(assetId) || assetId < 0 || assetId > 0xffff_ffff) throw new Error("asset id out of range");
  const data = new Uint8Array(16);
  data.set(HAWKEYE_IX.viewLiquidationPrice, 0);
  new DataView(data.buffer).setUint32(8, assetId, true);
  return { programId: HAWKEYE_PROGRAM, keys: [...base(keys), ro(trader)], data: [...data] };
}

const label = <T extends readonly string[]>(labels: T, code: number): T[number] | null => (code < labels.length ? labels[code]! : null);

/** The raw return data of a simulation: trusted only when it came from Hawkeye. */
export type ReturnData = { programId: string; data: Uint8Array };

function view(rd: ReturnData | null | undefined, kind: keyof typeof HAWKEYE_RETURN_MAGIC, length: number): DataView | null {
  if (!rd || rd.programId !== HAWKEYE_PROGRAM) return null;
  const b = rd.data;
  if (b.byteLength !== length || !sameBytes(b.subarray(0, 8), HAWKEYE_RETURN_MAGIC[kind])) return null;
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

/** rise 0.7.9 src/hawkeye.ts decodeMargin (112 bytes), or null when the bytes are not a version-1 Hawkeye margin answer. */
export function decodeHawkeyeMargin(rd: ReturnData | null | undefined): HawkeyeMargin | null {
  const v = view(rd, "margin", 112);
  if (!v) return null;
  const version = v.getUint16(8, true);
  if (version !== HAWKEYE_RETURN_VERSION) return null;
  const riskState = label(RISK_STATES, v.getUint8(12));
  const riskTier = label(RISK_TIERS, v.getUint8(13));
  const liq = v.getUint8(14);
  if (riskState === null || riskTier === null || liq > 1) return null;
  return {
    version,
    positionCount: v.getUint16(10, true),
    riskState,
    riskTier,
    isLiquidatable: liq === 1,
    collateralLots: v.getBigInt64(16, true),
    effectiveCollateralLots: v.getBigInt64(24, true),
    freeCollateralLots: v.getBigInt64(32, true),
    withdrawableCollateralLots: v.getBigUint64(40, true),
    initialMarginLots: v.getBigUint64(48, true),
    maintenanceMarginLots: v.getBigUint64(56, true),
    // 64 cancel, 72 backstop, 80 high-risk margin: not used here.
    unrealizedPnlLots: v.getBigInt64(88, true),
    // 96 discounted uPnL, 104 unsettled funding: not used here.
  };
}

/** rise 0.7.9 src/hawkeye.ts decodeLiquidation (56 bytes), or null. */
export function decodeHawkeyeLiquidation(rd: ReturnData | null | undefined): HawkeyeLiquidation | null {
  const v = view(rd, "liquidation", 56);
  if (!v) return null;
  const version = v.getUint16(12, true);
  if (version !== HAWKEYE_RETURN_VERSION) return null;
  const status = label(LIQUIDATION_STATUSES, v.getUint8(14));
  const side = label(SIDES, v.getUint8(15));
  if (status === null || side === null) return null;
  return { assetId: v.getUint32(8, true), version, status, side, liquidationPriceTicks: v.getBigUint64(16, true), markPriceTicks: v.getBigUint64(24, true) };
}
