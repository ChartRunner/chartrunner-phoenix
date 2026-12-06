// Records REAL Phoenix API responses as test fixtures (https://perp-api.phoenix.trade, public endpoints, no key).
//
//   node record.mjs <authority>            every fixture
//   node record.mjs <authority> --flight   only the build_flight_* fixtures (orders as the app sends them, with ChartRunner's
//                                          real Flight builder; the other fixtures, recorded for an earlier trader, stay as they are)
//
// <authority> is any wallet that already has a Phoenix trader account with a position in an isolated subaccount; the
// builders answer for any registered trader without a signature, and nothing is sent anywhere. The authority is NEVER
// written to disk: every occurrence of it, and of every trader-account address derived from it (the cross account and
// isolated subaccounts 1..63), is rewritten to TEST_TAKER and the same accounts derived for TEST_TAKER, so the
// instruction/account structure stays exactly what Phoenix returned. Re-run it to refresh the fixtures.
import { writeFileSync } from "node:fs";
import { getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";

const API = "https://perp-api.phoenix.trade";
const PROGRAM = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const TEST_TAKER = "95or1bw4mkCnTx3QRnFXg6crAC958SQpexdGNzWR84Fr";
const KEEP = ["SOL", "BTC", "ETH", "HYPE", "SKR"];
const here = new URL(".", import.meta.url);
const real = process.argv[2];
const flightOnly = process.argv.includes("--flight");
if (!real) throw new Error("usage: node record.mjs <authority> [--flight]");
// ChartRunner's Flight builder (owner decision 2026-12-03: FNPSXj, 5 bps, onboarding allowance 10,000; replaces 2vFt.. registered
// 2026-11-04, which the committed build_flight_* fixtures still carry until re-recorded). Public addresses, pinned on purpose: NOT scrubbed. The collector is
// the default, the authority's Phoenix trader account 0/0; builder_state is the PDA [Phoenix, authority, "builder_state"] under Flight.
const FLIGHT_BUILDER = "FNPSXjS3WNkaHjwkeKNv3DF9xDbqsYriZJm7XTzbnZf9";
const FLIGHT_COLLECTOR = "A592d9EzqWp8ZU21NkpbjcfGPkK5b1ae8x79hrmHHirc";

const enc = getAddressEncoder();
const trader = async (auth, sub) => (await getProgramDerivedAddress({ programAddress: PROGRAM, seeds: ["trader", enc.encode(auth), new Uint8Array([0]), new Uint8Array([sub])] }))[0];
const map = new Map([[real, TEST_TAKER]]);
for (let i = 0; i < 64; i++) map.set(await trader(real, i), await trader(TEST_TAKER, i));
const scrub = (v) => {
  let t = JSON.stringify(v);
  for (const [a, b] of map) t = t.split(a).join(b);
  return JSON.parse(t);
};

const get = async (p) => {
  const r = await fetch(API + p);
  if (!r.ok) throw new Error(`${p.split(real).join("<authority>")}: ${r.status}`);
  return r.json();
};
const post = async (p, body) => {
  const r = await fetch(API + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  // Phoenix's error text may quote the authority: it is scrubbed before it can reach a terminal or a log.
  if (!r.ok) throw new Error(`${p}: ${r.status} ${(await r.text()).split(real).join("<authority>")}`);
  return r.json();
};
const save = (name, v) => writeFileSync(new URL(`${name}.json`, here), JSON.stringify(scrub(v), null, 1) + "\n");

if (flightOnly) {
  await recordFlight();
  process.exit(0);
}

const markets = (await get("/v1/view/exchange/markets")).filter((m) => KEEP.includes(m.symbol)).map((m) => ({ ...m, metadata: { name: m.metadata?.name ?? null }, commodityMetadata: undefined }));
save("keys", await get("/v1/view/exchange/keys"));
save("status", await get("/v1/view/exchange/status"));
save("markets", markets);
save("mark_SOL", await get("/v1/market/SOL/mark-price"));
const book = await get("/v1/view/orderbook/SOL");
save("book_SOL", { ...book, bids: book.bids.slice(0, 12), asks: book.asks.slice(0, 12) });
save("candles_SOL_1h", (await get("/v1/candles/SOL?timeframe=1h&limit=6")).map(({ markOpen, markHigh, markLow, markClose, ...c }) => c));

const state = await get(`/v1/trader/state/${real}`);
const iso = state.snapshot.subaccounts.find((s) => s.subaccountIndex > 0 && (s.positions ?? []).length > 0);
if (!iso) throw new Error("the authority needs a position in an isolated subaccount");
const pos = iso.positions[0];
state.snapshot.subaccounts = [{ ...state.snapshot.subaccounts.find((s) => s.subaccountIndex === 0), positions: [] }, iso];
save("state", state);
save("position", { symbol: pos.symbol, subaccountIndex: iso.subaccountIndex, lots: pos.basePositionLots });

const sol = { authority: real, symbol: "SOL", allowCrossAndIsolatedForAsset: true };
save("build_market_open", await post("/v1/ix/place-isolated-market-order-enhanced", { ...sol, side: "bid", numBaseLots: 10, transferAmount: 3_000_000, maxPriceInTicks: 12_200 }));
save("build_market_short", await post("/v1/ix/place-isolated-market-order-enhanced", { ...sol, side: "ask", numBaseLots: 10, transferAmount: 3_000_000, maxPriceInTicks: 11_800 }));
save("build_limit", await post("/v1/ix/place-isolated-limit-order-enhanced", { ...sol, side: "bid", numBaseLots: 10, transferAmount: 3_000_000, priceInTicks: 10_000, isPostOnly: false }));
const closeSide = BigInt(pos.basePositionLots) > 0n ? "ask" : "bid";
const abs = String(BigInt(pos.basePositionLots) < 0n ? -BigInt(pos.basePositionLots) : BigInt(pos.basePositionLots));
save("build_close", await post("/v1/ix/place-isolated-market-order-enhanced", { authority: real, symbol: pos.symbol, side: closeSide, numBaseLots: Number(abs), isReduceOnly: true, maxPriceInTicks: 100_000, allowCrossAndIsolatedForAsset: false }));
// Registration needs no existing account: it is recorded for TEST_TAKER itself.
save("build_register", await post("/v1/exchange/build-register-ixs", { traderAuthority: TEST_TAKER, txFeePayer: TEST_TAKER, maxPositions: 32 }));
console.log("recorded", { closeSide, closeSymbol: pos.symbol, closeLots: abs, closeSub: iso.subaccountIndex });
await recordFlight();

/**
 * The order builds exactly as lib/perps/phoenix.ts buildOrder sends them (lib/perps/actions.ts fills the request), with the two Flight
 * fields. Each fixture keeps the request it answers (`request`, scrubbed like the answer), so the tests derive their expectations from it.
 * Prices come from the live mark so the same build can be simulated (simulate-flight.mjs). The app sends
 * allowCrossAndIsolatedForAsset=false; Phoenix refuses that when the trader holds a cross position in the asset, and only then is the
 * request repeated with true (the field is a server-side guard, it changes no instruction) and recorded as sent.
 */
async function recordFlight() {
  const flight = { flightBuilderAuthority: FLIGHT_BUILDER, flightFeeCollectorTrader: FLIGHT_COLLECTOR };
  const allMarkets = await get("/v1/view/exchange/markets");
  const ticksAt = async (symbol, factor) => {
    const m = allMarkets.find((x) => x.symbol === symbol);
    const mark = (await get(`/v1/market/${symbol}/mark-price`)).markPrice.price;
    return Math.max(1, Math.round((mark * factor * 1e6) / (m.tickSize * 10 ** m.baseLotsDecimals)));
  };
  const build = async (name, type, req) => {
    let sent = { ...req, allowCrossAndIsolatedForAsset: false, ...flight };
    const path = `/v1/ix/place-isolated-${type}-order-enhanced`;
    let answer;
    try {
      answer = await post(path, sent);
    } catch (e) {
      if (!/cross margin position already exists/i.test(String(e))) throw e;
      sent = { ...sent, allowCrossAndIsolatedForAsset: true };
      answer = await post(path, sent);
    }
    save(name, { request: sent, ...answer });
  };
  const sol = { authority: real, symbol: "SOL", side: "bid", numBaseLots: 10, isReduceOnly: false, transferAmount: 3_000_000 };
  // Market: worst price 1% over the mark (it fills). Limit: 10% under the mark (it rests).
  await build("build_flight_market_open", "market", { ...sol, maxPriceInTicks: await ticksAt("SOL", 1.01) });
  await build("build_flight_limit", "limit", { ...sol, priceInTicks: await ticksAt("SOL", 0.9), isPostOnly: false });
  // Close: the app's reduce-only market order for the trader's isolated position (actions.ts closePosition).
  const state = await get(`/v1/trader/state/${real}`);
  const iso = state.snapshot.subaccounts.find((s) => s.subaccountIndex > 0 && (s.positions ?? []).some((p) => KEEP.includes(p.symbol)));
  if (!iso) throw new Error("the authority needs a position in an isolated subaccount of a pinned market");
  const pos = iso.positions.find((p) => KEEP.includes(p.symbol));
  const lots = BigInt(pos.basePositionLots);
  const side = lots > 0n ? "ask" : "bid";
  const abs = lots < 0n ? -lots : lots;
  await build("build_flight_close", "market", { authority: real, symbol: pos.symbol, side, numBaseLots: Number(abs), isReduceOnly: true, maxPriceInTicks: await ticksAt(pos.symbol, side === "ask" ? 0.9 : 1.1) });
  const m = allMarkets.find((x) => x.symbol === pos.symbol);
  save("flight_position", { symbol: pos.symbol, subaccountIndex: iso.subaccountIndex, lots: pos.basePositionLots, marketPubkey: m.marketPubkey, splinePubkey: m.splinePubkey });
  console.log("recorded flight", { closeSymbol: pos.symbol, closeSide: side, closeLots: String(abs), closeSub: iso.subaccountIndex });
}
