import { ata, ATA_PROGRAM, builderStateOf, EMBER_IX, EMBER_PROGRAM, EMBER_STATE, EMBER_VAULT, flightGlobalState, FLIGHT_PROGRAM, FLIGHT_PROXY_DISCRIMINATOR, PHOENIX_CANONICAL_MINT, PHOENIX_GLOBAL_CONFIG, PHOENIX_GLOBAL_VAULT, PHOENIX_IX, PHOENIX_LOG_AUTHORITY, PHOENIX_PROGRAM, SYSTEM_PROGRAM, TOKEN_PROGRAM, traderAccount, USDC_MINT } from "./pins";
import type { ExchangeKeys, PhoenixIx } from "./phoenix";

/**
 * Instructions Phoenix does not build over HTTP (deposit, withdraw, cancel, cross-margin orders), encoded here from the layouts in the Rise SDK
 * (https://docs.phoenix.trade/sdk/collateral.md and /sdk/orders.md; @ellipsis-labs/rise 0.5.38 src/core/ixBuilders/*).
 * Each is a plain data structure: ./inspect.ts re-decodes the finished transaction independently, so a mistake here is
 * caught before a wallet ever sees the transaction.
 */

const k = (pubkey: string, isSigner: boolean, isWritable: boolean) => ({ pubkey, isSigner, isWritable });
const u64 = (n: bigint): number[] => {
  const out: number[] = [];
  for (let i = 0n; i < 8n; i++) out.push(Number((n >> (8n * i)) & 0xffn));
  return out;
};
const U64_MAX = 18446744073709551615n;
const need = (n: bigint) => {
  if (n <= 0n || n > U64_MAX) throw new Error("amount out of range");
};

/** Create the associated token account of `owner` for `mint` if it does not exist yet (ATA program, CreateIdempotent = [1]). */
export async function createAtaIdempotent(payer: string, owner: string, mint: string): Promise<PhoenixIx> {
  return { programId: ATA_PROGRAM, keys: [k(payer, true, true), k(await ata(owner, mint), false, true), k(owner, false, false), k(mint, false, false), k(SYSTEM_PROGRAM, false, false), k(TOKEN_PROGRAM, false, false)], data: [1] };
}

/** USDC (wallet) -> Phoenix canonical token via Ember, then Phoenix deposit_funds into the cross account (trader index 0/0). */
export async function depositIxs(taker: string, amountRaw: bigint, keys: ExchangeKeys): Promise<PhoenixIx[]> {
  need(amountRaw);
  const phoenixAta = await ata(taker, PHOENIX_CANONICAL_MINT);
  const usdcAta = await ata(taker, USDC_MINT);
  const trader = await traderAccount(taker, 0, 0);
  const emberDeposit: PhoenixIx = {
    programId: EMBER_PROGRAM,
    keys: [k(taker, true, false), k(EMBER_STATE, false, false), k(USDC_MINT, false, false), k(PHOENIX_CANONICAL_MINT, false, true), k(usdcAta, false, true), k(phoenixAta, false, true), k(EMBER_VAULT, false, true), k(TOKEN_PROGRAM, false, false)],
    data: [...EMBER_IX.deposit, ...u64(amountRaw)],
  };
  const depositFunds: PhoenixIx = {
    programId: PHOENIX_PROGRAM,
    keys: [
      k(PHOENIX_PROGRAM, false, false),
      k(PHOENIX_LOG_AUTHORITY, false, false),
      k(PHOENIX_GLOBAL_CONFIG, false, true),
      k(taker, true, false),
      k(phoenixAta, false, true),
      k(trader, false, true),
      k(PHOENIX_GLOBAL_VAULT, false, true),
      k(TOKEN_PROGRAM, false, false),
      ...keys.globalTraderIndex.map((a) => k(a, false, true)),
      ...keys.activeTraderBuffer.map((a) => k(a, false, true)),
    ],
    data: [...PHOENIX_IX.depositFunds, ...u64(amountRaw)],
  };
  return [await createAtaIdempotent(taker, taker, PHOENIX_CANONICAL_MINT), emberDeposit, depositFunds];
}

/**
 * Phoenix withdraw_funds into the taker's canonical-token account, then Ember converts it back to wallet USDC. The
 * SDK approves Ember's state PDA as delegate for exactly `amountRaw` first; the inspector allows that one Approve and nothing else.
 */
export async function withdrawIxs(taker: string, amountRaw: bigint, keys: ExchangeKeys): Promise<PhoenixIx[]> {
  need(amountRaw);
  const phoenixAta = await ata(taker, PHOENIX_CANONICAL_MINT);
  const usdcAta = await ata(taker, USDC_MINT);
  const trader = await traderAccount(taker, 0, 0);
  const approve: PhoenixIx = { programId: TOKEN_PROGRAM, keys: [k(phoenixAta, false, true), k(EMBER_STATE, false, false), k(taker, true, false)], data: [4, ...u64(amountRaw)] };
  const withdrawFunds: PhoenixIx = {
    programId: PHOENIX_PROGRAM,
    keys: [
      k(PHOENIX_PROGRAM, false, false),
      k(PHOENIX_LOG_AUTHORITY, false, false),
      k(PHOENIX_GLOBAL_CONFIG, false, true),
      k(taker, true, false),
      k(trader, false, true),
      k(keys.perpAssetMap, false, true),
      k(PHOENIX_GLOBAL_VAULT, false, true),
      k(phoenixAta, false, true),
      k(TOKEN_PROGRAM, false, false),
      ...keys.globalTraderIndex.map((a) => k(a, false, true)),
      ...keys.activeTraderBuffer.map((a) => k(a, false, true)),
      k(keys.withdrawQueue, false, true),
    ],
    data: [...PHOENIX_IX.withdrawFunds, ...u64(amountRaw)],
  };
  // Borsh Option<u64>::Some(amount): [disc, 1, u64].
  const emberWithdraw: PhoenixIx = {
    programId: EMBER_PROGRAM,
    keys: [k(taker, true, false), k(EMBER_STATE, false, false), k(USDC_MINT, false, false), k(PHOENIX_CANONICAL_MINT, false, true), k(usdcAta, false, true), k(phoenixAta, false, true), k(EMBER_VAULT, false, true), k(TOKEN_PROGRAM, false, false)],
    data: [...EMBER_IX.withdraw, 1, ...u64(amountRaw)],
  };
  return [await createAtaIdempotent(taker, taker, PHOENIX_CANONICAL_MINT), approve, await createAtaIdempotent(taker, taker, USDC_MINT), withdrawFunds, emberWithdraw];
}

/** Cancel every resting order of one subaccount in one market (Phoenix cancel_all). */
export async function cancelAllIx(taker: string, subaccount: number, market: { marketPubkey: string; splinePubkey: string }, keys: ExchangeKeys): Promise<PhoenixIx> {
  return {
    programId: PHOENIX_PROGRAM,
    keys: [
      k(PHOENIX_PROGRAM, false, false),
      k(PHOENIX_LOG_AUTHORITY, false, false),
      k(PHOENIX_GLOBAL_CONFIG, false, true),
      k(taker, true, false),
      k(await traderAccount(taker, 0, subaccount), false, true),
      k(keys.perpAssetMap, false, true),
      ...keys.globalTraderIndex.map((a) => k(a, false, true)),
      ...keys.activeTraderBuffer.map((a) => k(a, false, true)),
      k(market.marketPubkey, false, true),
      k(market.splinePubkey, false, true),
    ],
    data: [...PHOENIX_IX.cancelAll],
  };
}

// ---- cross-margin orders (Phoenix has no HTTP builder for them) ----

export type OrderPacketSpec = { type: "market" | "limit"; side: "long" | "short"; priceTicks: bigint; baseLots: bigint; reduceOnly: boolean };

const FLAG_REDUCE_ONLY = 128;
const u64Checked = (n: bigint, what: string): number[] => {
  if (n <= 0n || n > U64_MAX) throw new Error(`${what} out of range`);
  return u64(n);
};

/**
 * place_market_order / place_limit_order data: discriminator + order packet, the inverse of inspect.ts decodeOrderPacket. Layout:
 * @ellipsis-labs/rise 0.7.9 src/primitives/OrderPacket/codec.ts (ImmediateOrCancel / Limit) and src/core/ixBuilders/PlaceMarketOrder
 * (prefix discriminator + variant 2) / PlaceLimitOrder (variant 1). Values are the ones Phoenix's own HTTP builder writes into isolated
 * orders (fixtures build_flight_*, compared field by field) and the SDK's defaults (src/orderPackets.ts):
 *   market: IOC, price limit Some(ticks), numQuoteLots None, minBaseLotsToFill = size (fill completely or not at all), minQuoteLotsToFill 1,
 *           self-trade Abort (0), match limit None, client order id 0, no expiry, flags (128 = reduce-only), cancelExisting false;
 *   limit:  price, size, self-trade CancelProvide (1), match limit None, client order id 0, no expiry, flags, cancelExisting false.
 */
export function encodeOrderPacket(p: OrderPacketSpec): number[] {
  const side = p.side === "long" ? 0 : 1; // Phoenix Side: Bid = 0, Ask = 1
  const flags = p.reduceOnly ? FLAG_REDUCE_ONLY : 0;
  const price = u64Checked(p.priceTicks, "price");
  const lots = u64Checked(p.baseLots, "size");
  const tail = [0, ...new Array<number>(16).fill(0), 0, flags, 0]; // match limit None, client order id 0, last valid slot None, flags, cancelExisting false
  if (p.type === "market") return [...PHOENIX_IX.placeMarketOrder, 2, side, 1, ...price, ...lots, 0, ...lots, ...u64(1n), 0, ...tail];
  return [...PHOENIX_IX.placeLimitOrder, 1, side, ...price, ...lots, 1, ...tail];
}

/**
 * A cross-margin order: the trader account is the taker's subaccount 0. Accounts as rise 0.7.9 buildPlaceMarketOrderIx /
 * buildPlaceLimitOrderIx: [Phoenix, log authority, global config (W), authority (S), trader (W), perp asset map (W), GTI.. (W), ATB.. (W),
 * market (W), spline (W)]. No realloc, sync, collateral transfer or sweep: the whole cross account is the margin.
 */
export async function crossOrderIx(taker: string, market: { marketPubkey: string; splinePubkey: string }, keys: Pick<ExchangeKeys, "perpAssetMap" | "globalTraderIndex" | "activeTraderBuffer">, packet: OrderPacketSpec): Promise<PhoenixIx> {
  return {
    programId: PHOENIX_PROGRAM,
    keys: [
      k(PHOENIX_PROGRAM, false, false),
      k(PHOENIX_LOG_AUTHORITY, false, false),
      k(PHOENIX_GLOBAL_CONFIG, false, true),
      k(taker, true, false),
      k(await traderAccount(taker, 0, 0), false, true),
      k(keys.perpAssetMap, false, true),
      ...keys.globalTraderIndex.map((a) => k(a, false, true)),
      ...keys.activeTraderBuffer.map((a) => k(a, false, true)),
      k(market.marketPubkey, false, true),
      k(market.splinePubkey, false, true),
    ],
    data: encodeOrderPacket(packet),
  };
}

/**
 * Flight's proxy_instruction around one Phoenix order (rise 0.7.9 src/flight/core/ixBuilders/ProxyInstruction/ix.ts, owner-signed: no
 * collateral-transfer tail, no fee override): accounts 0 global_state, 1 Phoenix, 2 builder authority, 3 fee-collector trader account (W),
 * 4 builder_state, 5 trader wallet (the order's signer), then the inner accounts unchanged; data = discriminator + inner data. The same
 * layout Phoenix's API returns for isolated orders (fixtures build_flight_*); inspect.ts checks it independently.
 */
export async function wrapFlight(inner: PhoenixIx, builder: { authority: string; feeCollector: string }, trader: string): Promise<PhoenixIx> {
  return {
    programId: FLIGHT_PROGRAM,
    keys: [
      k(await flightGlobalState(), false, false),
      k(PHOENIX_PROGRAM, false, false),
      k(builder.authority, false, false),
      k(builder.feeCollector, false, true),
      k(await builderStateOf(builder.authority), false, false),
      k(trader, false, false),
      ...inner.keys,
    ],
    data: [...FLIGHT_PROXY_DISCRIMINATOR, ...inner.data],
  };
}
