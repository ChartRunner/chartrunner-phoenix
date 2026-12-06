// Measures what Phoenix's post-open "sweep" does to the isolated subaccount's collateral, against REAL mainnet state.
//
//   node simulate-sweep.mjs <authority> [lots=10] [transferUsdc=2.5] [symbol=SOL]
//
// <authority> is any wallet with a Phoenix trader account and enough cross collateral (public data; the builders answer for any
// registered trader without a signature). Nothing is signed or sent: two transactions are simulated with sigVerify=false and
// replaceRecentBlockhash, asking the RPC to return the post-state of the isolated subaccount ("child") and the cross account:
//   A = exactly what Phoenix's builder returned (realloc, sync, transfer, order, sweep, sweepSol)
//   B = the same without the two sweep instructions
// The authority is printed truncated and never written to disk.
import { AccountRole, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, getBase64EncodedWireTransaction, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash } from "@solana/kit";

const API = "https://perp-api.phoenix.trade";
const RPC = process.env.PERPS_RPC_URL ?? "https://api.mainnet-beta.solana.com";
const [authority, lotsArg = "10", usdcArg = "2.5", symbol = "SOL"] = process.argv.slice(2);
if (!authority) throw new Error("usage: node simulate-sweep.mjs <authority> [lots] [transferUsdc] [symbol]");
const lots = Number(lotsArg);
const transfer = Math.round(Number(usdcArg) * 1e6);

const get = async (p) => (await fetch(API + p)).json();
const rpc = async (method, params) => {
  const j = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
};
const disc = (d) => Array.from(d.slice(0, 8)).map((b) => b.toString(16).padStart(2, "0")).join("");
const SWEEP = new Set(["transfer_collateral_child_to_parent", "transfer_native_sol_from_child_to_parent"]);
const { createHash } = await import("node:crypto");
const names = new Map(["transfer_collateral_child_to_parent", "transfer_native_sol_from_child_to_parent", "transfer_collateral", "sync_parent_to_child", "realloc_trader", "place_market_order", "place_limit_order"].map((n) => [disc(createHash("sha256").update(`global:${n}`).digest()), n]));

const market = (await get("/v1/view/exchange/markets")).find((m) => m.symbol === symbol);
const mark = (await get(`/v1/market/${symbol}/mark-price`)).markPrice.price;
// KIND=limit RESTING=1 places a bid 10% under the mark (it rests, nothing fills); KIND=limit alone crosses the book.
const kind = process.env.KIND === "limit" ? "limit" : "market";
const factor = kind === "limit" && process.env.RESTING ? 0.9 : 1.01;
const ticks = Math.ceil((mark * factor * 1e6) / (market.tickSize * 10 ** market.baseLotsDecimals));
const body = { authority, symbol, side: "bid", numBaseLots: lots, transferAmount: transfer, allowCrossAndIsolatedForAsset: true, ...(kind === "market" ? { maxPriceInTicks: ticks } : { priceInTicks: ticks, isPostOnly: false }) };
const built = await (await fetch(`${API}/v1/ix/place-isolated-${kind}-order-enhanced`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
if (!built.instructions) throw new Error(`builder refused: ${JSON.stringify(built).slice(0, 300)}`);
const ixs = built.instructions;
console.log("authority", `${authority.slice(0, 4)}...`, "instructions:", ixs.map((i) => names.get(disc(i.data)) ?? disc(i.data)).join(" > "));
const orderIx = ixs.find((i) => ["place_market_order", "place_limit_order"].includes(names.get(disc(i.data))));
const child = orderIx.keys[4].pubkey;
const crossIx = ixs.find((i) => names.get(disc(i.data)) === "transfer_collateral");
const cross = crossIx.keys[4].pubkey;

const role = (s, w) => (s ? (w ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : w ? AccountRole.WRITABLE : AccountRole.READONLY);
const toIx = (i) => ({ programAddress: i.programId, accounts: i.keys.map((k) => ({ address: k.pubkey, role: role(k.isSigner, k.isWritable) })), data: Uint8Array.from(i.data) });
const budget = [
  { programId: "ComputeBudget111111111111111111111111111111", keys: [], data: [2, ...new Uint8Array(new Uint32Array([1_400_000]).buffer)] },
  { programId: "ComputeBudget111111111111111111111111111111", keys: [], data: [3, 0, 0, 0, 0, 0, 0, 0, 0] },
];
const txOf = (list, bh) =>
  getBase64EncodedWireTransaction(
    compileTransaction(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(authority, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: bh.blockhash, lastValidBlockHeight: BigInt(bh.lastValidBlockHeight) }, m),
        (m) => appendTransactionMessageInstructions([...budget, ...list].map(toIx), m),
      ),
    ),
  );

const bh = (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value;
const sim = async (label, list) => {
  const r = (await rpc("simulateTransaction", [txOf(list, bh), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { addresses: [child, cross], encoding: "base64" } }])).value;
  console.log(`\n${label}: err=${JSON.stringify(r.err)} units=${r.unitsConsumed}`);
  if (r.err) console.log((r.logs ?? []).slice(-6).join("\n"));
  return r.accounts?.map((a) => (a ? Buffer.from(a.data[0], "base64") : null)) ?? [null, null];
};
const after = {
  A: await sim("A with sweep", ixs),
  B: await sim("B without sweep", ixs.filter((i) => !SWEEP.has(names.get(disc(i.data)) ?? ""))),
};
const pre = (await rpc("getAccountInfo", [cross, { encoding: "base64", commitment: "confirmed" }])).value;
const preCross = Buffer.from(pre.data[0], "base64");
const state = await get(`/v1/trader/state/${authority}`);
const crossCollateral = BigInt(state.snapshot.subaccounts.find((s) => s.subaccountIndex === 0).collateral);

// Locate the collateral field: the offset at which the cross account holds exactly the API's collateral (6 decimals).
const find = (buf, v) => {
  const hits = [];
  for (let o = 0; o + 8 <= buf.length; o++) if (buf.readBigInt64LE(o) === v) hits.push(o);
  return hits;
};
const offsets = find(preCross, crossCollateral);
console.log("\ncross collateral (API)", crossCollateral.toString(), "found at byte offsets", offsets.join(",") || "none");
for (const o of offsets.slice(0, 4)) {
  const row = (label, bufs) => console.log(label.padEnd(26), "cross", bufs[1]?.readBigInt64LE(o)?.toString(), "child", bufs[0]?.readBigInt64LE(o)?.toString());
  row(`pre @${o}`, [null, preCross]);
  row("A with sweep", after.A);
  row("B without sweep", after.B);
}
console.log("\nrequested transfer", transfer, "notional ~", ((lots / 10 ** market.baseLotsDecimals) * mark).toFixed(2), "USD", "child account bytes", after.A[0]?.length);
