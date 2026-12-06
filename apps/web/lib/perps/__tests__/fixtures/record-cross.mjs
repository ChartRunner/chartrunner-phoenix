// Records what the Rise SDK itself builds for CROSS-margin orders and the Hawkeye views, as fixtures that lib/perps tests compare
// ChartRunner's own encoder (ix.ts crossOrderIx + phoenix.ts wrapFlight, hawkeye.ts) against byte for byte. OFFLINE: no network,
// no RPC, no wallet, nothing signed or sent. Phoenix has no HTTP builder for cross orders, so the SDK is the primary source.
//
//   1. Install the SDK in a THROWAWAY directory outside the repo (never a dependency of the app; lifecycle scripts off):
//        mkdir -p /tmp/rise-sdk && cd /tmp/rise-sdk && echo '{"private":true,"type":"module"}' > package.json \
//          && npm install --ignore-scripts --no-audit --no-fund @ellipsis-labs/rise@0.7.9
//   2. From apps/web:  node lib/perps/__tests__/fixtures/record-cross.mjs /tmp/rise-sdk/node_modules/@ellipsis-labs/rise
//
// Writes build_cross_market_open.json, build_cross_limit.json, build_cross_close.json (the Flight-wrapped order instruction for
// the test taker's cross account, subaccount 0) and hawkeye_sdk.json (the SDK's view_margin / view_liquidation_price
// instructions and its decoding of synthetic return-data vectors). Accounts: the test taker (TEST_TAKER, never a real user),
// the recorded exchange keys (keys.json) and SOL market (markets.json), ChartRunner's real Flight builder (public addresses).
// The order packets carry the values Phoenix's own HTTP builder puts in isolated orders (build_flight_* fixtures, compared field by
// field): market = IOC with minBaseLotsToFill = size, minQuoteLotsToFill 1, self-trade Abort; limit = self-trade CancelProvide; no
// expiry, no cancel-existing, client order id 0, no match limit. (These are also the SDK's own defaults in src/orderPackets.ts; they
// are passed explicitly so the fixture does not move if those defaults do.)
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";

const sdkDir = process.argv[2];
if (!sdkDir) throw new Error("usage: node record-cross.mjs <path to node_modules/@ellipsis-labs/rise>");
const pkg = JSON.parse(readFileSync(join(sdkDir, "package.json"), "utf8"));
const sdk = await import(pathToFileURL(join(sdkDir, "dist/index.js")).href);

const here = new URL(".", import.meta.url);
const fx = (n) => JSON.parse(readFileSync(new URL(`${n}.json`, here), "utf8"));
const PHOENIX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const TEST_TAKER = "95or1bw4mkCnTx3QRnFXg6crAC958SQpexdGNzWR84Fr";
const BUILDER = "2vFtRdBS66cxpHFokBj48iQvSFZAZqnYwhioC3PFru6t";
const COLLECTOR = "BUqkPUR9XpeWjPtZ6KBQG5nQ7P4LU4xrMXwJpDXWTGyq";
const keys = fx("keys");
const sol = fx("markets").find((m) => m.symbol === "SOL");
const enc = getAddressEncoder();
const cross = (await getProgramDerivedAddress({ programAddress: PHOENIX, seeds: ["trader", enc.encode(TEST_TAKER), new Uint8Array([0]), new Uint8Array([0])] }))[0];

const plain = (ix) => ({
  programId: ix.programAddress,
  keys: ix.accounts.map((a) => ({ pubkey: a.address, isSigner: a.role === 2 || a.role === 3, isWritable: a.role === 1 || a.role === 3 })),
  data: Array.from(ix.data),
});
const accounts = { trader: TEST_TAKER, traderAccount: cross, perpAssetMap: keys.perpAssetMap, orderbook: sol.marketPubkey, splineCollection: sol.splinePubkey, activeTraderBuffer: keys.activeTraderBuffer, globalTraderIndex: keys.globalTraderIndex };
const wrap = (inner) => sdk.flight.buildProxyInstructionIx({ builderAuthority: BUILDER, builderTraderAccount: COLLECTOR, traderWallet: TEST_TAKER, innerInstruction: inner });
const recordedWith = `${pkg.name} ${pkg.version}`;

const market = async (name, request) => {
  const inner = sdk.buildPlaceMarketOrderIx({
    ...accounts,
    orderPacket: { side: request.side === "bid" ? 0 : 1, priceInTicks: BigInt(request.maxPriceInTicks), numBaseLots: BigInt(request.numBaseLots), numQuoteLots: null, minBaseLotsToFill: BigInt(request.numBaseLots), minQuoteLotsToFill: 1n, selfTradeBehavior: 0, matchLimit: null, clientOrderId: 0n, lastValidSlot: null, orderFlags: request.isReduceOnly ? 128 : 0, cancelExisting: false },
  });
  writeFileSync(new URL(`${name}.json`, here), JSON.stringify({ recordedWith, request, instructions: [plain(await wrap(inner))] }, null, 1) + "\n");
};
const limit = async (name, request) => {
  const inner = sdk.buildPlaceLimitOrderIx({
    ...accounts,
    orderPacket: { side: request.side === "bid" ? 0 : 1, priceInTicks: BigInt(request.priceInTicks), numBaseLots: BigInt(request.numBaseLots), selfTradeBehavior: 1, matchLimit: null, clientOrderId: 0n, lastValidSlot: null, orderFlags: 0, cancelExisting: false },
  });
  writeFileSync(new URL(`${name}.json`, here), JSON.stringify({ recordedWith, request, instructions: [plain(await wrap(inner))] }, null, 1) + "\n");
};

await market("build_cross_market_open", { symbol: "SOL", side: "bid", numBaseLots: 10, maxPriceInTicks: 12200, isReduceOnly: false });
await limit("build_cross_limit", { symbol: "SOL", side: "bid", numBaseLots: 10, priceInTicks: 10000 });
await market("build_cross_close", { symbol: "SOL", side: "ask", numBaseLots: 10, maxPriceInTicks: 11800, isReduceOnly: true });

// ---- Hawkeye ----
const base = { phoenixProgramAddress: PHOENIX, globalConfigurationAddress: keys.globalConfig, globalTraderIndex: keys.globalTraderIndex, activeTraderBuffer: keys.activeTraderBuffer, perpAssetMap: keys.perpAssetMap, traderAccount: cross };
const magic = (label) => createHash("sha256").update(`return:${label}`).digest().subarray(0, 8);
// Synthetic return data: every field a distinct value, so a decoder reading the wrong offset or width disagrees with the SDK's.
const marginBytes = () => {
  const b = Buffer.alloc(112);
  magic("phoenix_hawkeye_margin").copy(b, 0);
  b.writeUInt16LE(1, 8);
  b.writeUInt16LE(3, 10);
  b[12] = 1;
  b[13] = 2;
  b[14] = 0;
  const i64 = [16, 24, 32];
  [2_982_521_147n, 2_901_000_001n, 2_400_000_002n].forEach((v, n) => b.writeBigInt64LE(v, i64[n]));
  [2_300_000_003n, 501_000_004n, 250_500_005n, 375_750_006n, 100_200_007n, 50_100_008n].forEach((v, n) => b.writeBigUInt64LE(v, 40 + 8 * n));
  [-81_521_146n, -81_521_147n, -12_345n].forEach((v, n) => b.writeBigInt64LE(v, 88 + 8 * n));
  return b;
};
const liqBytes = () => {
  const b = Buffer.alloc(56);
  magic("phoenix_hawkeye_liquidation_price").copy(b, 0);
  b.writeUInt32LE(2, 8);
  b.writeUInt16LE(1, 12);
  b[14] = 1;
  b[15] = 1;
  [9_123n, 11_952n, 11_000n].forEach((v, n) => b.writeBigUInt64LE(v, 16 + 8 * n));
  b.writeBigInt64LE(2_901_000_001n, 40);
  b.writeBigUInt64LE(250_500_005n, 48);
  return b;
};
const jsonSafe = (o) => JSON.parse(JSON.stringify(o, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
const returns = [marginBytes(), liqBytes()].map((b) => ({ hex: b.toString("hex"), decoded: jsonSafe(sdk.decodeHawkeyeReturnData(new Uint8Array(b))) }));
writeFileSync(
  new URL("hawkeye_sdk.json", here),
  JSON.stringify(
    {
      recordedWith,
      program: sdk.HAWKEYE_PROGRAM_ADDRESS,
      returnVersion: sdk.HAWKEYE_RETURN_VERSION,
      viewMargin: plain(sdk.buildHawkeyeViewMarginIx(base)),
      viewLiquidationPriceSol: plain(sdk.buildHawkeyeViewLiquidationPriceIx({ ...base, assetId: sol.assetId })),
      returns,
    },
    null,
    1,
  ) + "\n",
);
console.log(`recorded with ${recordedWith}: build_cross_market_open, build_cross_limit, build_cross_close, hawkeye_sdk`);
