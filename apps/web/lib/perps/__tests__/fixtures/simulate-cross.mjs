// Read-only mainnet proof for CROSS margin (lib/perps/README.md "Cross margin", owner checklist). Nothing is signed or sent:
// simulateTransaction with sigVerify=false and replaceRecentBlockhash=true, Phoenix public GETs, no key, no wallet. Run by the owner,
// never in CI. Phoenix has no devnet, so this is the only way to see the deployed programs answer before a signed order.
//
//   SDK: install @ellipsis-labs/rise@0.7.9 in a throwaway directory as record-cross.mjs describes.
//   From apps/web:  node lib/perps/__tests__/fixtures/simulate-cross.mjs <sdkDir> <authority> [--lots 10]
//
// <authority> is any public wallet with a registered Phoenix trader account and some cross collateral (an allowlisted wallet of the
// owner is the natural choice). The authority and every account derived from it are scrubbed from the output.
// What it prints, one line per check (the README's owner checklist names them):
//  (b) cross market open / limit open, built EXACTLY as the app builds them (SDK place_market_order / place_limit_order for trader
//      subaccount 0, wrapped in Flight's proxy_instruction with ChartRunner's builder): err, unitsConsumed, Flight CU line;
//  (c) Hawkeye: view_margin before and after the open, view_liquidation_price(SOL) after it; the return data's programId, byte length,
//      the SDK's decoding, and whether the collateral Hawkeye reports equals the API's cross collateral;
//  (d) GET /v1/view/trader/{cross PDA} without a bearer token: HTTP status only;
//  (e) mixing: whether the authority holds an isolated SOL position, so (b)'s verdict shows what the program does with both;
//  (f) the CU of each simulation against the 1.4M limit (CU_ORDER), also with Hawkeye appended (the app's post-trade check);
//  (g) trades_v2?trader_pda_index=0: which subaccountIndex values the latest fills carry (no amounts);
//  (h) the field names of each cross position, and the type of unsettledFundingQuoteLots (the local estimate fails closed without it).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AccountRole, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, getAddressEncoder, getBase64EncodedWireTransaction, getProgramDerivedAddress, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash } from "@solana/kit";

const [sdkDir, authority] = process.argv.slice(2);
if (!sdkDir || !authority) throw new Error("usage: node simulate-cross.mjs <path to node_modules/@ellipsis-labs/rise> <authority> [--lots 10]");
const lotsArg = process.argv.indexOf("--lots");
const LOTS = lotsArg > 0 ? Number(process.argv[lotsArg + 1]) : 10;
const sdk = await import(pathToFileURL(join(sdkDir, "dist/index.js")).href);
const pkg = JSON.parse(readFileSync(join(sdkDir, "package.json"), "utf8"));

const API = process.env.PERPS_API_URL ?? "https://perp-api.phoenix.trade";
const RPC = process.env.PERPS_RPC_URL ?? "https://api.mainnet-beta.solana.com";
const PHOENIX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const FLIGHT = "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W";
const HAWKEYE = "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj";
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const BUILDER = "FNPSXjS3WNkaHjwkeKNv3DF9xDbqsYriZJm7XTzbnZf9";
const COLLECTOR = "A592d9EzqWp8ZU21NkpbjcfGPkK5b1ae8x79hrmHHirc";
const CU = 1_400_000;

const enc = getAddressEncoder();
const traderPda = async (sub) => (await getProgramDerivedAddress({ programAddress: PHOENIX, seeds: ["trader", enc.encode(authority), new Uint8Array([0]), new Uint8Array([sub])] }))[0];
const cross = await traderPda(0);
const hide = new Map([[authority, "<authority>"]]);
for (let i = 0; i < 64; i++) hide.set(await traderPda(i), `<trader ${i}>`);
const scrub = (t) => [...hide].reduce((s, [a, b]) => s.split(a).join(b), String(t));
const say = (t) => console.log(scrub(t));

const get = async (p, headers = {}) => fetch(API + p, { headers: { accept: "application/json", ...headers } });
const getJson = async (p) => {
  const r = await get(p);
  if (!r.ok) throw new Error(scrub(`${p}: ${r.status}`));
  return r.json();
};
const rpc = async (method, params) => {
  const j = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  if (j.error) throw new Error(scrub(`${method}: ${JSON.stringify(j.error)}`));
  return j.result;
};

const keys = await getJson("/v1/view/exchange/keys");
const markets = await getJson("/v1/view/exchange/markets");
const sol = markets.find((m) => m.symbol === "SOL");
const mark = (await getJson("/v1/market/SOL/mark-price")).markPrice.price;
const state = (await getJson(`/v1/trader/state/${authority}`)).snapshot;
const sub0 = state.subaccounts.find((s) => s.subaccountIndex === 0);
const ticks = (usd) => Math.max(1, Math.round((usd * 1e6) / (sol.tickSize * 10 ** sol.baseLotsDecimals)));
say(`SDK ${pkg.name} ${pkg.version}; SOL mark ${mark}; cross collateral (API) ${sub0?.collateral ?? "none"}; ${LOTS} lots`);
// The local estimate reads unsettledFundingQuoteLots from every non-flat cross position and FAILS CLOSED without it (crossAccount.ts
// legFor): confirm the field name and type here (field names and the funding value only; no sizes or prices).
say("\n(h) cross position fields (the local estimate needs unsettledFundingQuoteLots as an integer string):");
for (const p of (sub0?.positions ?? []).filter((x) => BigInt(x.basePositionLots) !== 0n))
  say(`  ${p.symbol}: fields=${JSON.stringify(Object.keys(p))} unsettledFundingQuoteLots=${JSON.stringify(p.unsettledFundingQuoteLots)} (${typeof p.unsettledFundingQuoteLots})`);
if (!(sub0?.positions ?? []).some((x) => BigInt(x.basePositionLots) !== 0n)) say("  no cross position: re-run after the tiny signed order");

// ---- instructions, as the app builds them (ix.ts crossOrderIx + phoenix.ts wrapFlight; the fixtures prove our bytes equal these) ----
const accounts = { trader: authority, traderAccount: cross, perpAssetMap: keys.perpAssetMap, orderbook: sol.marketPubkey, splineCollection: sol.splinePubkey, activeTraderBuffer: keys.activeTraderBuffer, globalTraderIndex: keys.globalTraderIndex };
const wrap = (inner) => sdk.flight.buildProxyInstructionIx({ builderAuthority: BUILDER, builderTraderAccount: COLLECTOR, traderWallet: authority, innerInstruction: inner });
const marketOrder = (side, priceTicks, lots, reduceOnly) =>
  wrap(sdk.buildPlaceMarketOrderIx({ ...accounts, orderPacket: { side, priceInTicks: BigInt(priceTicks), numBaseLots: BigInt(lots), numQuoteLots: null, minBaseLotsToFill: BigInt(lots), minQuoteLotsToFill: 1n, selfTradeBehavior: 0, matchLimit: null, clientOrderId: 0n, lastValidSlot: null, orderFlags: reduceOnly ? 128 : 0, cancelExisting: false } }));
const limitOrder = (side, priceTicks, lots) => wrap(sdk.buildPlaceLimitOrderIx({ ...accounts, orderPacket: { side, priceInTicks: BigInt(priceTicks), numBaseLots: BigInt(lots), selfTradeBehavior: 1, matchLimit: null, clientOrderId: 0n, lastValidSlot: null, orderFlags: 0, cancelExisting: false } }));
const base = { phoenixProgramAddress: PHOENIX, globalConfigurationAddress: keys.globalConfig, globalTraderIndex: keys.globalTraderIndex, activeTraderBuffer: keys.activeTraderBuffer, perpAssetMap: keys.perpAssetMap, traderAccount: cross };
const viewMargin = sdk.buildHawkeyeViewMarginIx(base);
const viewLiq = sdk.buildHawkeyeViewLiquidationPriceIx({ ...base, assetId: sol.assetId });

const le = (n, bytes) => Array.from({ length: bytes }, (_, i) => Number((BigInt(n) >> (8n * BigInt(i))) & 0xffn));
const budget = [
  { programAddress: COMPUTE_BUDGET, accounts: [], data: Uint8Array.from([2, ...le(CU, 4)]) },
  { programAddress: COMPUTE_BUDGET, accounts: [], data: Uint8Array.from([3, ...le(20_000, 8)]) },
];
const bh = (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value;
const txOf = (ixs) =>
  getBase64EncodedWireTransaction(
    compileTransaction(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(authority, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: bh.blockhash, lastValidBlockHeight: BigInt(bh.lastValidBlockHeight) }, m),
        (m) => appendTransactionMessageInstructions([...budget, ...ixs], m),
      ),
    ),
  );
const jsonSafe = (o) => JSON.stringify(o, (_, v) => (typeof v === "bigint" ? v.toString() : v));

const sim = async (label, ixs) => {
  const r = (await rpc("simulateTransaction", [txOf(ixs), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }])).value;
  const flightLine = (r.logs ?? []).find((l) => l.startsWith(`Program ${FLIGHT} consumed`));
  say(`${label}: err=${JSON.stringify(r.err)} unitsConsumed=${r.unitsConsumed} (limit ${CU})${flightLine ? ` | ${flightLine}` : ""}`);
  if (r.err) say((r.logs ?? []).slice(-10).join("\n"));
  const rd = r.returnData;
  if (rd) {
    const bytes = Buffer.from(rd.data[0], "base64");
    let decoded = "undecodable";
    try {
      decoded = jsonSafe(sdk.decodeHawkeyeReturnData(new Uint8Array(bytes)));
    } catch (e) {
      decoded = `undecodable: ${e.message}`;
    }
    say(`  returnData programId=${rd.programId === HAWKEYE ? "Hawkeye (pinned id)" : rd.programId} bytes=${bytes.length} decoded=${decoded}`);
  } else say("  returnData: none");
  return r;
};

say("\n(e) mixing: isolated SOL positions in subaccounts 1..63: " + state.subaccounts.filter((s) => s.subaccountIndex > 0 && (s.positions ?? []).some((p) => p.symbol === "SOL" && BigInt(p.basePositionLots) !== 0n)).length);
say("\n(c) Hawkeye view_margin, cross account as it is now (expect 112 bytes, collateralQuoteLots == API cross collateral):");
await sim("view_margin", [viewMargin]);

say("\n(b)+(f) cross market open, long, worst price mark +1%:");
await sim("market open", [await marketOrder(0, ticks(mark * 1.01), LOTS, false)]);
await sim("market open + view_margin (the app's post-trade check)", [await marketOrder(0, ticks(mark * 1.01), LOTS, false), viewMargin]);
await sim("market open + view_liquidation_price(SOL) (expect side long, price below the mark)", [await marketOrder(0, ticks(mark * 1.01), LOTS, false), viewLiq]);

say("\n(b) cross limit open, bid 10% under the mark (rests):");
await sim("limit open", [await limitOrder(0, ticks(mark * 0.9), LOTS)]);

const held = (sub0?.positions ?? []).find((p) => p.symbol === "SOL" && BigInt(p.basePositionLots) !== 0n);
if (held) {
  const lots = BigInt(held.basePositionLots);
  const side = lots > 0n ? 1 : 0;
  say("\n(b) reduce-only close of the existing cross SOL position:");
  await sim("close", [await marketOrder(side, ticks(mark * (side === 1 ? 0.99 : 1.01)), lots < 0n ? -lots : lots, true)]);
} else say("\n(b) close: no cross SOL position to close (open one with the tiny signed order first, then re-run)");

say("\n(d) GET /v1/view/trader/{cross PDA} without a bearer token:");
const tv = await get(`/v1/view/trader/${cross}`);
say(`  HTTP ${tv.status}`);

say("\n(g) trades_v2?trader_pda_index=0, subaccountIndex of the latest fills:");
const tr = await get(`/v1/users/${authority}/trades_v2?trader_pda_index=0&limit=20`);
if (tr.ok) {
  const j = await tr.json();
  const rows = j.data ?? j.trades ?? j.items ?? [];
  say(`  HTTP 200, ${rows.length} fills, subaccountIndex values: ${JSON.stringify([...new Set(rows.map((x) => x.subaccountIndex))])}`);
} else say(`  HTTP ${tr.status}`);
