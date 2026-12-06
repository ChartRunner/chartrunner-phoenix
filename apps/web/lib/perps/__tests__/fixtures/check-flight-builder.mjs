// Read-only check of a Phoenix Flight builder registration (issue #198), run after the owner registers on
// flight.phoenix.trade and before PERPS_ENABLED is switched on. It reads the builder_state account the app checks
// before every order (lib/perps/builder.ts) and prints whether it matches the planned configuration.
//
//   node lib/perps/__tests__/fixtures/check-flight-builder.mjs <builder-authority> [fee-bps=5] [rpc-url]
//   node lib/perps/__tests__/fixtures/check-flight-builder.mjs --list [rpc-url]   (a few registered builders, for a dry run)
//
// Layout and seeds as measured 2026-11-02 (lib/perps/README.md "Builder fee"): builder_state = PDA under Flight of
// [Phoenix program, authority, "builder_state"], 216 bytes, [disc 8 | authority 32 | fee-collector trader 32 | u64 version
// = 1 | u64 fee bps | zeros]; the default collector is the authority's Phoenix trader account (index 0/0).
import { createHash } from "node:crypto";
import { address, getAddressEncoder, getBase58Decoder, getProgramDerivedAddress } from "@solana/kit";

const PHOENIX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const FLIGHT = "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W";
const enc = getAddressEncoder();
const b58 = getBase58Decoder();
const disc = createHash("sha256").update("account:builder_state").digest().subarray(0, 8);

async function rpc(url, method, params) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error).slice(0, 200)}`);
  return j.result;
}

const builderStateOf = async (authority) => (await getProgramDerivedAddress({ programAddress: address(FLIGHT), seeds: [enc.encode(address(PHOENIX)), enc.encode(address(authority)), "builder_state"] }))[0];
const traderAccount = async (authority) => (await getProgramDerivedAddress({ programAddress: address(PHOENIX), seeds: ["trader", enc.encode(address(authority)), new Uint8Array([0]), new Uint8Array([0])] }))[0];

const args = process.argv.slice(2);
if (args[0] === "--list") {
  const url = args[1] ?? "https://api.mainnet-beta.solana.com";
  const res = await rpc(url, "getProgramAccounts", [FLIGHT, { encoding: "base64", dataSlice: { offset: 8, length: 32 }, filters: [{ dataSize: 216 }] }]);
  console.log(`${res.length} builder_state accounts on Flight`);
  for (const a of res.slice(0, 5)) console.log(`authority ${b58.decode(Buffer.from(a.account.data[0], "base64"))}`);
  process.exit(0);
}

const [authority, feeArg = "5", url = "https://api.mainnet-beta.solana.com"] = args;
if (!authority) {
  console.error("usage: check-flight-builder.mjs <builder-authority> [fee-bps=5] [rpc-url]");
  process.exit(2);
}
const wantFee = BigInt(feeArg);
const state = await builderStateOf(authority);
const collector = await traderAccount(authority);
const info = await rpc(url, "getAccountInfo", [state, { encoding: "base64", commitment: "finalized" }]);
const checks = [];
const check = (ok, what) => checks.push([ok, what]);
if (!info?.value) {
  check(false, `builder_state ${state} exists (not registered yet?)`);
} else {
  const d = Buffer.from(info.value.data[0], "base64");
  check(info.value.owner === FLIGHT, `owned by Flight (${info.value.owner})`);
  check(d.length === 216, `216 bytes (${d.length})`);
  check(d.subarray(0, 8).equals(disc), "builder_state discriminator");
  check(b58.decode(d.subarray(8, 40)) === authority, "authority matches");
  const coll = b58.decode(d.subarray(40, 72));
  check(coll === collector, `fee collector = authority's trader account 0/0 (${coll === collector ? "default" : `${coll}: set PHOENIX_BUILDER_FEE_COLLECTOR to this`})`);
  check(d.readBigUInt64LE(72) === 1n, `version 1 (${d.readBigUInt64LE(72)})`);
  const fee = d.readBigUInt64LE(80);
  check(fee === wantFee, `fee ${fee} bps = PERPS_BUILDER_FEE_BPS ${wantFee}`);
}
const trader = await rpc(url, "getAccountInfo", [collector, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
check(Boolean(trader?.value), `Phoenix trader account 0/0 ${collector} exists (the fee collector)`);
for (const [ok, what] of checks) console.log(`${ok ? "ok  " : "FAIL"}  ${what}`);
const failed = checks.filter(([ok]) => !ok).length;
console.log(failed ? `\n${failed} check(s) failed: do not enable perps yet.` : `\nAll checks pass. Set PHOENIX_BUILDER_AUTHORITY=${authority} and PERPS_BUILDER_FEE_BPS=${wantFee}.`);
process.exit(failed ? 1 : 0);
