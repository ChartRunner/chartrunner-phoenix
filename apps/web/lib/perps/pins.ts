import { getAddressEncoder, getProgramDerivedAddress, type Address, type ReadonlyUint8Array } from "@solana/kit";
import { createHash } from "node:crypto";

/**
 * Everything the perps inspector trusts WITHOUT asking Phoenix's API, pinned in code.
 *
 * Sources (verified 2026-10-03):
 * - Program ids: the Rise SDK constants (@ellipsis-labs/rise 0.5.38, src/core/constants.ts). Phoenix, Ember and Flicker
 *   were each read from mainnet with getAccountInfo: executable, owned by BPFLoaderUpgradeab1e.
 *   The Phoenix global config (2zskx...) and log authority are PDAs of the Phoenix program and match
 *   GET https://perp-api.phoenix.trade/v1/view/exchange/keys.
 * - Ember (the USDC <-> Phoenix canonical token wrapper): https://docs.phoenix.trade/sdk/collateral.md
 *   (deposit = create ATA, Ember deposit, Phoenix deposit_funds; withdraw = create ATA, approve, create ATA, Phoenix
 *   withdraw_funds, Ember withdraw).
 * - Instruction discriminators are Anchor-style sha256("global:<name>")[0..8] (SDK src/core/discriminants.ts); the
 *   names below were matched against the instructions Phoenix's own builder returned (see __tests__/fixtures).
 */
export const PHOENIX_PROGRAM = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
export const PHOENIX_LOG_AUTHORITY = "GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS";
export const PHOENIX_GLOBAL_CONFIG = "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ";
export const EMBER_PROGRAM = "EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy";
export const EMBER_STATE = "6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz";
export const EMBER_VAULT = "FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq";
/** Phoenix's wrapped collateral token ("PhUSD"), what deposit_funds actually moves. */
export const PHOENIX_CANONICAL_MINT = "PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A";
export const PHOENIX_GLOBAL_VAULT = "csZXgw2G58hbiWc9ndxaxrQVYVvqdXgQzYLuznEzHJu";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/**
 * Phoenix Flight, the builder-code proxy (issue #198; layout from the Rise SDK source, rise-public 483471d, CONFIRMED by Phoenix's
 * API answer for ChartRunner's registered builder, recorded 2026-11-04 in fixtures/build_flight_*). `proxy_instruction` wraps one
 * Phoenix order instruction: accounts 0 global_state, 1 Phoenix program, 2 builder authority, 3 fee-collector trader account (W),
 * 4 builder_state, 5 trader wallet (none signer, only 3 writable), 6.. the inner Phoenix instruction's accounts and flags
 * unchanged; data = discriminator + inner data.
 * The discriminator below equals sha256("global:proxy_instruction")[0..8] (checked in __tests__/pins.test.ts).
 */
export const FLIGHT_PROGRAM = "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W";
/** Anchor account discriminator: sha256("account:<name>")[0..8]. */
const accountDisc = (name: string): Uint8Array => new Uint8Array(createHash("sha256").update(`account:${name}`).digest().subarray(0, 8));
export const BUILDER_STATE_DISCRIMINATOR = accountDisc("builder_state");
export const FLIGHT_PROXY_DISCRIMINATOR = new Uint8Array([0x18, 0x9a, 0x38, 0x68, 0x6a, 0x08, 0x23, 0x07]);
/** Number of leading Flight accounts before the inner Phoenix instruction's own accounts. */
export const FLIGHT_HEADER_ACCOUNTS = 6;

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

/** Highest isolated subaccount index the inspector will recognise as one of the taker's own accounts. */
export const MAX_SUBACCOUNT = 63;

/** Anchor instruction discriminator: sha256("global:<name>")[0..8]. */
export const disc = (name: string): Uint8Array => new Uint8Array(createHash("sha256").update(`global:${name}`).digest().subarray(0, 8));

export const PHOENIX_IX = {
  registerTrader: disc("register_trader"),
  setTraderCapabilitiesDelegated: disc("set_trader_capabilities_delegated"),
  reallocTrader: disc("realloc_trader"),
  syncParentToChild: disc("sync_parent_to_child"),
  transferCollateral: disc("transfer_collateral"),
  transferCollateralChildToParent: disc("transfer_collateral_child_to_parent"),
  transferNativeSolFromChildToParent: disc("transfer_native_sol_from_child_to_parent"),
  placeMarketOrder: disc("place_market_order"),
  placeLimitOrder: disc("place_limit_order"),
  cancelAll: disc("cancel_all"),
  depositFunds: disc("deposit_funds"),
  withdrawFunds: disc("withdraw_funds"),
} as const;
export const EMBER_IX = { deposit: disc("deposit"), withdraw: disc("withdraw") } as const;

export const sameBytes = (a: ArrayLike<number>, b: ArrayLike<number>): boolean => a.length === b.length && Array.from(a).every((v, i) => v === b[i]);
/** True when `data` starts with the 8-byte discriminator `d`. */
export const startsWith = (data: ArrayLike<number>, d: Uint8Array): boolean => data.length >= d.length && sameBytes(Array.from(data).slice(0, d.length), d);

const enc = getAddressEncoder();
const cache = new Map<string, string>();

async function pda(program: string, seeds: (string | ReadonlyUint8Array)[], key: string): Promise<string> {
  const hit = cache.get(key);
  if (hit) return hit;
  const [addr] = await getProgramDerivedAddress({ programAddress: program as Address, seeds });
  if (cache.size > 5_000) cache.clear();
  cache.set(key, addr);
  return addr;
}

/**
 * The trader PDA index ChartRunner registers (send-register-ixs `traderPdaIndex`) and reads fills for (trades_v2 requires it:
 * 400 "trader_pda_index is required for user trades_v2" without it, verified live 2026-11-08). One constant for both, so a
 * second index later is a data change (perps_fill_cursors is keyed by (authority, index)), not a hunt for a magic 0.
 */
export const TRADER_PDA_INDEX = 0;

/** Phoenix trader account of `authority`: seeds ["trader", authority, pdaIndex u8, subaccountIndex u8]. Subaccount 0 is the cross account. */
export const traderAccount = (authority: string, pdaIndex = TRADER_PDA_INDEX, subaccount = 0): Promise<string> =>
  pda(PHOENIX_PROGRAM, ["trader", enc.encode(authority as Address), new Uint8Array([pdaIndex]), new Uint8Array([subaccount])], `t:${authority}:${pdaIndex}:${subaccount}`);

/** The cross account and every isolated subaccount address of `authority`, keyed by address. */
export async function traderAccounts(authority: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const all = await Promise.all(Array.from({ length: MAX_SUBACCOUNT + 1 }, (_, i) => traderAccount(authority, TRADER_PDA_INDEX, i)));
  all.forEach((a, i) => out.set(a, i));
  return out;
}

/** Flight global_state: seeds [Phoenix program, "global_state"] under Flight (phoenix-rise-ix 0.9.0; mainnet 8nccjm9jfLCCLvwEsuWy9N6Afanv32FkCBSvryuZeQc5, measured 2026-11-02). */
export const flightGlobalState = (): Promise<string> => pda(FLIGHT_PROGRAM, [enc.encode(PHOENIX_PROGRAM as Address), "global_state"], "fgs");

/** Flight builder_state of `authority`: seeds [Phoenix program, authority, "builder_state"] under the Flight program (confirmed against the SDK and mainnet 2026-11-02). */
export const builderStateOf = (authority: string): Promise<string> => pda(FLIGHT_PROGRAM, [enc.encode(PHOENIX_PROGRAM as Address), enc.encode(authority as Address), "builder_state"], `b:${authority}`);

/** Associated token account of `owner` for `mint` (SPL Token program). */
export const ata = (owner: string, mint: string): Promise<string> => pda(ATA_PROGRAM, [enc.encode(owner as Address), enc.encode(TOKEN_PROGRAM as Address), enc.encode(mint as Address)], `a:${owner}:${mint}`);

/** Phoenix spline collection of a market: seeds ["spline", market]. */
export const splineOf = (market: string): Promise<string> => pda(PHOENIX_PROGRAM, ["spline", enc.encode(market as Address)], `s:${market}`);

/** Self-check used by tests and the config route: the pinned PDAs still derive from the pinned program ids. */
export async function derivedPins(): Promise<Record<string, string>> {
  return {
    logAuthority: await pda(PHOENIX_PROGRAM, ["log"], "log"),
    globalConfig: await pda(PHOENIX_PROGRAM, ["global"], "global"),
    globalVault: await pda(PHOENIX_PROGRAM, ["vault", enc.encode(PHOENIX_CANONICAL_MINT as Address)], "vault"),
    emberState: await pda(EMBER_PROGRAM, [enc.encode(PHOENIX_PROGRAM as Address), "state"], "es"),
    emberVault: await pda(EMBER_PROGRAM, [enc.encode(PHOENIX_PROGRAM as Address), "vault"], "ev"),
  };
}

/**
 * Market pins: the symbol -> Phoenix market account map the server trusts WITHOUT Phoenix's API. Verified once on mainnet
 * on 2026-10-03 with getAccountInfo: each account is owned by the Phoenix program, starts with the market discriminator
 * below, and carries the symbol (16 bytes at offset 40, zero padded), the asset id (u64 at 32), the tick size (u64 at 56)
 * and the base-lots decimals (u8 at 9) listed here; the spline PDA of each equals the splinePubkey the API returns. The
 * header layout was read off these three accounts (it is not published as an IDL), so `decodeMarketHeader` in ./onchain.ts
 * rejects a wrong discriminator or symbol, and the API's values must equal what is decoded. Only these markets can be
 * traded for real; a new market is added here after the same check.
 */
export const MARKET_DISCRIMINATOR = new Uint8Array([0x41, 0x01, 0x28, 0xf1, 0xa6, 0x0e, 0x56, 0xbc]);
export const MARKET_PINS: Readonly<Record<string, { market: string; assetId: number; tickSize: number; baseLotsDecimals: number }>> = {
  SOL: { market: "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2", assetId: 0, tickSize: 100, baseLotsDecimals: 2 },
  BTC: { market: "AXFz1MuzMUBHi5UKJuK3FDCQ73o3rSzubGU2mPr4LLU7", assetId: 1, tickSize: 100, baseLotsDecimals: 4 },
  ETH: { market: "9u7aqptdRFbsnnoHtjK13E5JkeM14EW5fAKTRPidVF88", assetId: 2, tickSize: 100, baseLotsDecimals: 3 },
  // Pinned so a position here can be closed or its orders cancelled; they have no oracle feed below, so they cannot be opened.
  HYPE: { market: "CEx9Mgz5cAmWwy6D5H2xGrhmwKeC5L7KtYhFhVGtiBaZ", assetId: 4, tickSize: 10, baseLotsDecimals: 2 },
  SKR: { market: "HnKUNWrcrpYqK5Uworv2wH6Ki3ciDVDDYqicE5SRAAWs", assetId: 5, tickSize: 1, baseLotsDecimals: 0 },
};

/**
 * Independent price oracle for the mark check: Pyth. Hermes (the HTTP API) answered 401 without a key on 2026-10-03, so the
 * check reads the Pyth price-feed accounts on Solana instead (the RPC the server already uses):
 * - Pyth push-oracle program pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT, shard 0: the account of a feed is the PDA
 *   [shard u16 LE, feed id]; its owner is the Pyth Solana Receiver program rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ
 *   (PriceUpdateV2: disc 8, write authority 32, verification level (1 = Full), feed id 32, price i64, conf u64, exponent i32, publish time i64).
 * - Feed ids (listed by Hermes /v2/price_feeds, https://pyth.network/developers/price-feed-ids): Crypto.SOL/USD, Crypto.BTC/USD, Crypto.ETH/USD.
 * SOL/USD was read on 2026-10-03 at account 7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE: 119.405 against Phoenix's 119.46.
 */
export const PYTH_PUSH_PROGRAM = "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT";
export const PYTH_RECEIVER_PROGRAM = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";
export const PYTH_FEEDS: Readonly<Record<string, string>> = {
  SOL: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
  BTC: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  ETH: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
};
/** Phoenix's mark may differ from Pyth by at most this fraction before a trade is refused. */
export const MAX_ORACLE_DEVIATION = 0.01;
/** A Pyth price older than this is not an independent check. */
export const MAX_ORACLE_AGE_SECONDS = 90;
/**
 * A Pyth price whose confidence interval is wider than this fraction of the price is not an independent check either
 * (Pyth itself is unsure). Mainnet on 2026-11-03, sampled 3 times over 60 s: SOL about 0.05%, USDC/USDT about 0.01%.
 */
export const MAX_ORACLE_CONF_RATIO = 0.02;
/** A publish time further ahead of our clock than this is not trusted (clock skew or a forged account). */
export const MAX_ORACLE_FUTURE_SECONDS = 30;

/** Pyth push-oracle price account of a feed: seeds [shard u16 LE = 0, feed id (32 bytes)]. */
export const pythAccountOf = (feedIdHex: string): Promise<string> => pda(PYTH_PUSH_PROGRAM, [new Uint8Array([0, 0]), Uint8Array.from(Buffer.from(feedIdHex, "hex"))], `p:${feedIdHex}`);
