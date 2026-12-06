// Measures the compute units of Flight-wrapped orders (issue #198) against REAL mainnet state.
//
//   node simulate-flight.mjs <authority> [cuLimit=1200000,1400000]
//
// <authority> is any public wallet with a Phoenix trader account, enough cross collateral and an isolated position (the builders answer
// for any registered trader without a signature). The orders are built exactly as lib/perps/phoenix.ts buildOrder sends them, with
// ChartRunner's real Flight builder, then assembled as lib/perps/tx.ts does: v0, fee payer = authority, SetComputeUnitLimit +
// SetComputeUnitPrice (20_000 micro-lamports) first, an opening order WITHOUT Phoenix's child -> cross sweeps (stripSweeps).
// Nothing is signed or sent: simulateTransaction with sigVerify=false and replaceRecentBlockhash=true. Each order is simulated once per
// compute-unit limit, and once unwrapped (no Flight fields) as a baseline on the same state, so a run at the production limit (CU_ORDER) and one at the 1.4M maximum show both the verdict and the real usage.
// The authority and every account derived from it are never printed (logs are scrubbed).
import { createHash } from "node:crypto";
import { AccountRole, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, getAddressEncoder, getBase64EncodedWireTransaction, getProgramDerivedAddress, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash } from "@solana/kit";

const API = "https://perp-api.phoenix.trade";
const RPC = process.env.PERPS_RPC_URL ?? "https://api.mainnet-beta.solana.com";
const PHOENIX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const FLIGHT = "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W";
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const flight = { flightBuilderAuthority: "FNPSXjS3WNkaHjwkeKNv3DF9xDbqsYriZJm7XTzbnZf9", flightFeeCollectorTrader: "A592d9EzqWp8ZU21NkpbjcfGPkK5b1ae8x79hrmHHirc" };
const KEEP = ["SOL", "BTC", "ETH", "HYPE", "SKR"];
const [authority, limitsArg = "1200000,1400000"] = process.argv.slice(2);
if (!authority) throw new Error("usage: node simulate-flight.mjs <authority> [cuLimit,...]");
const limits = limitsArg.split(",").map(Number);

const enc = getAddressEncoder();
const hide = new Map([[authority, "<authority>"]]);
for (let i = 0; i < 64; i++) hide.set((await getProgramDerivedAddress({ programAddress: PHOENIX, seeds: ["trader", enc.encode(authority), new Uint8Array([0]), new Uint8Array([i])] }))[0], `<trader ${i}>`);
const scrub = (t) => [...hide].reduce((s, [a, b]) => s.split(a).join(b), String(t));

const get = async (p) => (await fetch(API + p)).json();
const post = async (p, body) => {
  const r = await fetch(API + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok) throw new Error(scrub(`${p}: ${r.status} ${t}`));
  return JSON.parse(t);
};
const rpc = async (method, params) => {
  const j = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  if (j.error) throw new Error(scrub(`${method}: ${JSON.stringify(j.error)}`));
  return j.result;
};
const disc = (n) => createHash("sha256").update(`global:${n}`).digest().subarray(0, 8).toString("hex");
const SWEEP = new Set([disc("transfer_collateral_child_to_parent"), disc("transfer_native_sol_from_child_to_parent")]);
const hex8 = (d) => Buffer.from(d.slice(0, 8)).toString("hex");

const markets = await get("/v1/view/exchange/markets");
const ticksAt = async (symbol, factor) => {
  const m = markets.find((x) => x.symbol === symbol);
  const mark = (await get(`/v1/market/${symbol}/mark-price`)).markPrice.price;
  return Math.max(1, Math.round((mark * factor * 1e6) / (m.tickSize * 10 ** m.baseLotsDecimals)));
};
// Same request shape as phoenix.ts buildOrder (allowCrossAndIsolatedForAsset=true only when Phoenix refuses false, see record.mjs).
const build = async (type, req, withFlight = true) => {
  const f = withFlight ? flight : {};
  const path = `/v1/ix/place-isolated-${type}-order-enhanced`;
  try {
    return await post(path, { ...req, allowCrossAndIsolatedForAsset: false, ...f });
  } catch (e) {
    if (!/cross margin position already exists/i.test(String(e))) throw e;
    return post(path, { ...req, allowCrossAndIsolatedForAsset: true, ...f });
  }
};

const le = (n, bytes) => Array.from({ length: bytes }, (_, i) => Number((BigInt(n) >> (8n * BigInt(i))) & 0xffn));
const role = (s, w) => (s ? (w ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : w ? AccountRole.WRITABLE : AccountRole.READONLY);
const toIx = (i) => ({ programAddress: i.programId, accounts: i.keys.map((k) => ({ address: k.pubkey, role: role(k.isSigner, k.isWritable) })), data: Uint8Array.from(i.data) });
const bh = (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value;
const txOf = (ixs, cu) => {
  const budget = [
    { programId: COMPUTE_BUDGET, keys: [], data: [2, ...le(cu, 4)] },
    { programId: COMPUTE_BUDGET, keys: [], data: [3, ...le(20_000, 8)] },
  ];
  return getBase64EncodedWireTransaction(
    compileTransaction(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(authority, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: bh.blockhash, lastValidBlockHeight: BigInt(bh.lastValidBlockHeight) }, m),
        (m) => appendTransactionMessageInstructions([...budget, ...ixs].map(toIx), m),
      ),
    ),
  );
};

const run = async (label, built, opening) => {
  const ixs = opening ? built.instructions.filter((i) => !(i.programId === PHOENIX && SWEEP.has(hex8(i.data)))) : built.instructions;
  const wrapped = ixs.filter((i) => i.programId === FLIGHT).length;
  for (const cu of limits) {
    const r = (await rpc("simulateTransaction", [txOf(ixs, cu), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }])).value;
    const flightLine = (r.logs ?? []).find((l) => l.startsWith(`Program ${FLIGHT} consumed`));
    console.log(`${label} (${ixs.length} ix, ${wrapped} Flight-wrapped) limit=${cu}: err=${JSON.stringify(r.err)} unitsConsumed=${r.unitsConsumed}${flightLine ? ` | ${flightLine}` : ""}`);
    if (r.err) console.log(scrub((r.logs ?? []).slice(-8).join("\n")));
  }
};

const sol = { authority, symbol: "SOL", side: "bid", numBaseLots: 10, isReduceOnly: false, transferAmount: 3_000_000 };
const marketReq = { ...sol, maxPriceInTicks: await ticksAt("SOL", 1.01) };
const limitReq = { ...sol, priceInTicks: await ticksAt("SOL", 0.9), isPostOnly: false };
// Baseline: the same orders without the Flight fields (unwrapped), so the proxy's overhead is the difference on the same state.
await run("BASELINE market open 0.10 SOL, unwrapped", await build("market", marketReq, false), true);
await run("market open 0.10 SOL", await build("market", marketReq), true);
await run("BASELINE limit open 0.10 SOL, unwrapped", await build("limit", limitReq, false), true);
await run("limit open 0.10 SOL, 10% under mark", await build("limit", limitReq), true);
const state = await get(`/v1/trader/state/${authority}`);
const iso = state.snapshot.subaccounts.find((s) => s.subaccountIndex > 0 && (s.positions ?? []).some((p) => KEEP.includes(p.symbol)));
if (iso) {
  const pos = iso.positions.find((p) => KEEP.includes(p.symbol));
  const lots = BigInt(pos.basePositionLots);
  const side = lots > 0n ? "ask" : "bid";
  const closeReq = { authority, symbol: pos.symbol, side, numBaseLots: Number(lots < 0n ? -lots : lots), isReduceOnly: true, maxPriceInTicks: await ticksAt(pos.symbol, side === "ask" ? 0.9 : 1.1) };
  await run(`BASELINE close ${pos.symbol}, unwrapped`, await build("market", closeReq, false), false);
  await run(`close ${pos.symbol} (reduce-only, with Phoenix's sweep)`, await build("market", closeReq), false);
}
