# Real perps via Phoenix (ships dark)

Real Solana perpetual futures on [Phoenix](https://docs.phoenix.trade) (Ellipsis Labs), mainnet, non-custodial. The server
builds and **inspects** every transaction; the user's wallet signs; the server forwards and tracks it. Mirrors `lib/swap`.

## Switches (both required)

| Env | Where | Meaning |
| --- | --- | --- |
| `PERPS_ENABLED=true` | server, read at runtime | master switch; anything else = every `/api/perps/*` answers 404 `not_enabled` |
| `NEXT_PUBLIC_PERPS_ENABLED=true` | build time | shows the SIM \| REAL toggle in the terminal; off = SIM only, unchanged |
| `PERPS_DEV_ALLOW` | server | `true` lets `PERPS_ENABLED=true` run on a non-production `NODE_ENV` (see "Dev posture"); without it the server refuses to start and every route answers 404 |
| `PERPS_MAX_NOTIONAL_USD` (unset: no cap) | server | optional operator cap: max position value per market, including what the order adds to AND the orders resting in that market. `none` also means no cap |
| `PERPS_MAX_LEVERAGE` (unset: no cap) | server | optional operator cap; it can only lower Phoenix's own tier leverage |
| `PERPS_MAX_DEPOSIT_USD` (unset: no cap) | server | optional operator cap, **cumulative per user over a rolling 24 h** (every deposit not failed), enforced in the database |
| `PERPS_MARKETS` (`SOL-PERP,BTC-PERP,ETH-PERP`) | server | allowlist; closing and cancelling work in any listed market. Must also be in the pin map (`pins.ts`: SOL, BTC, ETH to open; HYPE, SKR to close/cancel only) |
| `PERPS_RPC_URL` | server | else `SWAP_RPC_URL`, else Helius when `HELIUS_API_KEY` is set, else the public mainnet endpoint. Use a paid RPC for real traffic |
| `PERPS_MAX_PRIORITY_LAMPORTS` (1_000_000), `PERPS_PRIORITY_MICROLAMPORTS` (20_000) | server | cap on the decoded network fee; the FLOOR of the unit price. The price put in the transaction follows the network load (Helius `getPriorityFeeEstimate` "High" when the RPC host is `*.helius-rpc.com`, else p75 of `getRecentPrioritizationFees` on the writable accounts), clamped so the whole compute budget stays under the cap (the cap wins when it is below the floor; never below 0); no estimate → the floor. The compute budget itself comes from the simulation: built and simulated with the flow's maximum (`tx.ts` `CU_ORDER` 1.4M, `CU_MONEY` 500k), then rebuilt with what it used × 1.2 (at least +50k, `fitComputeUnits`) and simulated again; the tighter one is used when that simulation passes; if it runs out of compute units the maximum stays, any other refusal refuses the prepare as on the first simulation, and no reading of the units used keeps the maximum (plan `perps-cu-limit`; measured 2026-12-04: a 0.01 SOL open used 257,700 CU of 1.4M) |
| `PERPS_BLOCKED_COUNTRIES` | server | extra ISO countries on top of US/PR/GU/VI/AS/MP/UM/GB/JE/GG/IM and the swap list |
| `PERPS_API_URL` | server | override of `https://perp-api.phoenix.trade`. Also the host Arena battles read Phoenix candles and the order book from (`lib/venue/phoenix.ts`), which needs neither `PERPS_ENABLED` nor a key |
| `PERPS_BUILDER_FEE_BPS` | server | ChartRunner's Flight builder fee, whole bps 1..10 (10 = the highest of the 144 builder_state accounts on mainnet, 2026-11-02; also Hyperliquid's perps cap). Owner decision 2026-11-02: 5. **Required**: with `PERPS_ENABLED=true` and the fee or the authority missing/invalid, every route answers 503 `not_configured`; perps never run fee-free. Before every order the on-chain `builder_state` must equal this value (see below) |
| `PHOENIX_BUILDER_AUTHORITY` | server | the owner's builder wallet registered on flight.phoenix.trade. Never hardcoded; no default |
| `PERPS_CROSS_ENABLED` | server, runtime | exactly `true` lets orders, closes and cancels use the cross account (subaccount 0), see "Cross margin". Default off: a cross order is `invalid_request`, cross positions stay closable on phoenix.trade. The withdraw guard and the margin-mode conflict check apply either way |
| `PERPS_GATED_ONBOARDING` | server, runtime | exactly `true`: while Phoenix reports `gated`, ChartRunner does not pre-check Phoenix's invite list (`requireAccess`, panel and Phoenix card). Registration still goes through Phoenix's API, whose onboarder co-signs and decides; deposit and order still need an existing account. See "Onboarding while gated". Default off: today's `exchange_gated` |
| `PHOENIX_BUILDER_FEE_COLLECTOR` | server | optional; default = the authority's Phoenix trader account (index 0/0). Whichever is used must equal the fee collector stored in `builder_state` |

Compliance reuses the swap gate: session, same-origin, per-user/IP/wallet limits, an alert-only global counter, and a paid-upstream budget and 429 breaker for new-risk prepares only (close, cancel and withdraw are exempt for accounts with a landed perps deposit or order; lib/swap/upstream.ts; all fail closed), verified wallet ownership, wallet screening
(`SWAP_SANCTIONS_*`, required in production; `SWAP_SANCTIONS_PROVIDER=trm` works keyless with a 90/day cap, see the root README), geo from the platform header only (Vercel, or `SWAP_TRUSTED_PROXY`), unknown country blocked in production.
A risk acknowledgement (`perps_acks`) is required before the first order.

## What was verified against the live API (2026-10-03)

REST `https://perp-api.phoenix.trade`, OpenAPI `https://docs.phoenix.trade/openapi/phoenix-public-api.json`, WS `wss://perp-api.phoenix.trade/v1/ws`.
Used: `/v1/view/exchange/{keys,markets,status}`, `/v1/market/{symbol}/mark-price`, `/v1/trader/state/{authority}`, `/v1/invite/check/{wallet}`,
`/v1/candles/{symbol}`, `POST /v1/ix/place-isolated-{market,limit}-order-enhanced` (returns **instructions** + liquidation estimate, not a transaction),
`POST /v1/exchange/{build,send}-register-ixs`. There is **no HTTP builder for deposit, withdraw or cancel**: those are encoded in `ix.ts` from the Rise SDK layouts.
`/v1/trader/state` answers **200** for a wallet that never registered (measured 04.12.2026): `capabilities.state: "uninitialized"`, `subaccounts: []`, no account on-chain. `traderState()` reads that as "no account" (`null`), the same as a 404; with any subaccount present it stays an account.
`exchange/status` reports `gated: true` today: only allowlisted wallets can trade (the UI says so).

Pinned program ids (`pins.ts`; each read from mainnet: executable, BPF upgradeable loader): Phoenix `EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih`,
Ember (USDC wrapper) `EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy`. Source: Rise SDK `src/core/constants.ts`; the global config, vault, log authority and Ember
state are PDAs that `pins.test.ts` re-derives and compares with Phoenix's own keys.

Simulated against mainnet state (no signature needed, nothing sent): market open (789k CU), limit open (819k CU), close (164k CU), withdraw (303k CU), cancel-all,
and the deposit's Ember leg (reached Ember's balance check). The compute limits in `tx.ts` come from these runs: a first version asked for 600k CU and the opens failed.

## Market data is not taken from Phoenix's API (`onchain.ts`, `pins.ts`)

Phoenix's HTTP API still names the markets and supplies the mark and fee rates, but nothing that decides what an order means is believed on its word:

- **Pinned map** (`MARKET_PINS`): symbol -> market account. A different `marketPubkey` from the API is refused. The spline must equal `splineOf(market)` (the PDA `["spline", market]`).
- **On-chain decode**: the market account (1.18 MB; only the first 64 bytes are read, cached 10 min) must be owned by the Phoenix program, start with the market discriminator `410128f1a60e56bc`, and carry the symbol (16 bytes at 40), asset id (u64 at 32), tick size (u64 at 56) and base-lot decimals (u8 at 9). Those equal the pins and the API, and the order is sized with the decoded values. Layout read off five mainnet accounts (SOL, BTC, ETH, HYPE, SKR) on 2026-10-03; it is not a published IDL, so a Phoenix upgrade that moves it makes every order fail closed (`market_unverified`), never wrong.
- **Oracle**: the mark must be within 1% of Pyth for the same asset. Pyth Hermes answered `401 unauthorized` without a key on 2026-10-03, so the server reads the Pyth push-oracle price accounts on Solana instead (`pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT`, shard 0, PDA `[0u16, feed id]`, owner `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`, verification level Full, at most 90 s old). Feed ids: SOL/USD `ef0d8b6f...b56d`, BTC/USD `e62df6c8...5b43`, ETH/USD `ff61491a...0ace` (full ids in `pins.ts`). SOL/USD read 119.405 against Phoenix's 119.46 at recording time.
- Any disagreement answers `502 market_unverified` and nothing is built. Opening needs a feed (HYPE and SKR have none, so they cannot be opened); closing a feed-less market goes ahead on the API mark, since a reduce-only close only bounds slippage with it.
- Leverage: Phoenix's tier for the size the market would hold (position + resting orders + the order) sets the ceiling, computed as the program does (`tierLeverage`: linear between tiers, truncated; 1x above the last tier). `PERPS_MAX_LEVERAGE`, if set, can only lower it. ChartRunner sets no size, leverage or deposit cap by default. A notional cap, if set, uses the decoded lots and the oracle-checked mark.
- Not yet pinned independently: taker fee rates (they only size the collateral, and the inspector compares against what was shown) and leverage tiers beyond the first.

## Caps that cannot be raced

- The notional cap counts the held position AND every resting non-reduce-only order in that market (both sides, conservative).
- `perps_create_intent` takes a per-user advisory lock. An opening order **supersedes** the user's earlier unsigned (`created`) opening intents in that market (they can no longer be executed) and is refused with `409 order_in_flight` while an earlier one is `executing` or `pending` (3 min), so two parallel prepares cannot both be executed and add to the cap twice.
- Deposits are capped cumulatively over 24 h in the same function (`deposit_cap` -> `422 size_cap`). Tests: `supabase/tests/perps.test.sql` (run with `scripts/test-sql-throwaway.sh`).

## Onboarding while gated (`PERPS_GATED_ONBOARDING`, server, default off)

Phoenix reports `gated: true` (issue #280). Phoenix's builder docs (docs.phoenix.trade/builder-codes) list two ways for a builder to onboard
users without a referral code: API onboarding (`build-register-ixs` / `send-register-ixs`, Phoenix's onboarder co-signs; this module's
existing register flow) and Flight onboarding (the builder's own onboarding key co-signs). This module uses the API way, so the server
still never signs (`nosigning.test.ts`). Phoenix (Ellipsis Labs) confirmed on 2026-12-03 that the builder may onboard users either way.

Measured 2026-12-04 (Projekt Phoenix, `claude/phoenix-probe-ergebnisse.md`, nothing signed or sent): for a wallet with
`/v1/invite/check` = `whitelisted: false`, `build-register-ixs` answered 200 (register_trader signed by the wallet, the capabilities
instruction by Phoenix's onboarder `EzkM8Yb…`), and the built transaction simulated without error (slot 477342071, 551 bytes, 24,599 CU;
the wallet paid 8,381,840 lamports rent and fees at 32 positions, the onboarder 0). Whether `send-register-ixs` co-signs for such a
wallet is checked off-chain by Phoenix and is only measurable with one real registration.

With the switch on: no invite lookup at register, deposit or order. Independent of the switch: a 400, 403 or 422 from
`send-register-ixs` (Phoenix refusing to co-sign; its docs describe validate, co-sign, simulate, submit, but list no error statuses) is
recorded as `failed` / `rejected` with the signature kept, never `pending`, and the panel says Phoenix did not accept the account
(`register_refused`); 408, 429, any other status, a 5xx or a timeout stay `pending` with the signature as before. If Phoenix later refuses
orders of such an account, the order fails at preflight and is recorded `rejected`.

## Cross margin (ships dark: `PERPS_CROSS_ENABLED`, server, default off)

Phoenix's cross account is trader subaccount 0 (seeds `["trader", authority, 0, 0]`): one margin pool for every position in it.
Phoenix has NO HTTP builder for cross orders (the OpenAPI only has `/v1/ix/place-isolated-*`), so a cross order is encoded here
(`ix.ts crossOrderIx` + `phoenix.ts wrapFlight`) and the inspector checks it like everything else.

Pinned from primary sources (each cited in the code):

| What | Source | Status |
| --- | --- | --- |
| Cross order = `place_market_order` / `place_limit_order` with trader = subaccount 0, 10 accounts `[Phoenix, log authority, global config (W), authority (S), trader (W), perp asset map (W), GTI.. (W), ATB.. (W), market (W), spline (W)]`, same order packet as isolated | `@ellipsis-labs/rise` 0.7.9 (npm tarball, gitHead f4195f45) `src/core/ixBuilders/PlaceMarketOrder/ix.ts`, `PlaceLimitOrder`, `src/primitives/OrderPacket/codec.ts` | bytes equal the SDK's (`fixtures/build_cross_*.json`, recorded OFFLINE by `record-cross.mjs`; `__tests__/cross.test.ts`). Packet values equal Phoenix's own isolated builder output field by field (market: IOC, min base = size, min quote 1, self-trade Abort; limit: CancelProvide) |
| Flight wrap of a cross order | rise 0.7.9 `src/flight/core/ixBuilders/ProxyInstruction/ix.ts` | equals the SDK's bytes and the layout Phoenix's API returned for isolated orders (`build_flight_*`) |
| Hawkeye program `RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj`, `view_margin` (`b20a7cadecd27506`), `view_liquidation_price` (`f9c9bc602c684414`, + asset id u32 LE, 16 bytes), read-only accounts `[Phoenix, global config, GTI.., ATB.., perp asset map, trader]` | docs `sdk/on-chain-programs.md` "Hawkeye Views"; rise 0.7.9 `src/hawkeye.ts`; `test-fixtures/sdk-instruction-fixtures.json` | instructions equal the SDK's (`fixtures/hawkeye_sdk.json`, `__tests__/hawkeye.test.ts`) |
| Hawkeye return data: magic `sha256("return:phoenix_hawkeye_margin")[0..8]` + 112-byte margin layout; `..._liquidation_price` + 56 bytes; version 1; quote lot = 0.000001 USD | rise 0.7.9 `src/hawkeye.ts` decodeMargin / decodeLiquidation; docs `native-sol-collateral.md` | our decoder equals the SDK's on synthetic vectors (every field distinct). Trusted only when the simulation's `returnData.programId` is Hawkeye, the magic, exact length and version match, and (margin) the collateral equals the API's cross collateral |

**UNVERIFIED (not yet observed on mainnet; the owner checklist below proves them, read-only):**

1. Flight's `proxy_instruction` accepts a SUBACCOUNT-0 trader (only isolated children have been observed through it).
2. The deployed Hawkeye program answers in the SDK 0.7.9 layout (program id, discriminators, return magic/length/version), and its
   collateral equals the API's.
3. Compute: cross open / limit / close under `CU_ORDER` (1.4M), and whether `[order, Hawkeye view]` fits in 1.4M for the post-trade
   check (if not, the post-trade check reads as unavailable and the server falls back to the local estimate).
4. What Phoenix's program does with a cross order in an asset where the account holds an isolated position (ChartRunner refuses mixing
   per asset server-side, both directions, `margin_mode_conflict`).
5. `GET /v1/view/trader/{pda}` without a bearer token (not used by the server; display only if it works).
6. `trades_v2?trader_pda_index=0` returns subaccount-0 fills (the fills importer is unchanged).

Where Hawkeye is unavailable or its answer fails a check, the server uses the conservative local estimate (`crossMargin.ts`), and
refuses when that cannot be computed either. A liquidation price is only ever Phoenix's (Hawkeye); there is no local number.

What the server does (flag on; `actions.ts`, `crossAccount.ts`):

- `POST /order` with `marginMode: "cross"`: every common check of an isolated order (ack, allowlist, Phoenix access, mark vs Pyth, lots,
  limit deviation, notional cap incl. resting orders, Phoenix tier leverage and `PERPS_MAX_LEVERAGE`). Then admission: the margin the order
  adds (the market's initial margin after minus before, at min(tier of the resulting size, `PERPS_MAX_LEVERAGE`); a limit order at its tier's limit-order risk factor) +
  taker and builder fees + the loss of filling at the worst price must fit in the FREE collateral, and so must notional / chosen leverage +
  fees. Free collateral = Hawkeye `view_margin` when it agrees with the API's collateral, else the local estimate, else `upstream_error`.
  The order is built locally, inspected (`marginMode: "cross"`), simulated, and stored with `p_margin_mode = cross`, `p_opening = true`
  (the per-market lock, `order_in_flight` and supersede apply as for isolated opens, migration 20261117100001). When Hawkeye was trusted,
  `[order, view_margin]` is simulated too and must leave the account `safe` with free collateral >= 0, and
  `[order, view_liquidation_price]` gives the review's liquidation estimate; otherwise the review shows none.
- One margin mode per market, both directions: a cross order next to an isolated position or resting order, or an isolated order next to a
  cross position, is `422 margin_mode_conflict` (the isolated direction also with the flag off).
- `POST /close` of a cross position: a local reduce-only market order for exactly the cross lots. `POST /cancel` with `subaccountIndex: 0`.
- `GET /trader`: `margin` (source, effective collateral, initial and maintenance margin, free collateral, risk tier when Hawkeye) while the
  cross account holds a position or order, and `liquidationPrice` per cross position from Hawkeye (null otherwise).
- `GET /markets`: `crossEnabled`.

- `PERPS_MAX_LEVERAGE` bounds the ACCOUNT, not each order: every cross leg is margined at min(Phoenix tier, cap) in the local estimate and the
  admission, and the cross account's total notional after the order (every position plus every risk-increasing resting order, both sides,
  at the mark; the order at its worst price) over its effective collateral (no positive-uPnL credit, less the order's fees and worst-fill
  loss) must stay <= the cap, else `422 leverage_too_high`. A per-order bound would let repeated orders converge to Phoenix's tier.
- One margin mode per market includes resting orders: an isolated order is refused next to a cross position OR cross resting orders.
- The local estimate treats a missing or non-integer `unsettledFundingQuoteLots` on a non-flat position as unknown and fails closed
  (`simulate-cross.mjs` prints the field for the owner to confirm the name).
- `GET /trader`'s margin block has its OWN paid-upstream budget and breaker, `perps-view` (lib/swap/upstream.ts), separate from the
  `perps` budget and breaker of new-risk prepares, so polling wallets cannot spend or trip them. Its Phoenix calls are "low" in the
  real-perps pacer lane (lib/venue/phoenixPacer.ts: never the lane's last burst token, never queued); order prepares stay "high". It is
  cached per wallet for 5 s, and any failure (budget refused, 429, RPC, pacer refusal) gives `margin: null` without failing the request.

**Release notes:** apply migration `20261117100001_perps_cross_intents.sql` BEFORE deploying this code. Isolated intents send neither
`p_margin_mode` nor `p_opening`, so isolated flows keep working against the old function if the order is ever reversed by accident; a
cross request (flag on) needs the migration.

Not in this change (Slice 2/3): the UI (picker, review and dock copy, account panel), the contagion disclosure and any `ACK_VERSION` bump
(owner/legal decision), the analytics enum for the order mode.

**Owner checklist (mainnet, no devnet):** install the SDK in a throwaway directory (see `record-cross.mjs`), then from `apps/web`:
`node lib/perps/__tests__/fixtures/record-cross.mjs <sdkDir>` must leave `git diff` empty (our bytes = SDK bytes); then
`node lib/perps/__tests__/fixtures/simulate-cross.mjs <sdkDir> <allowlisted authority>` must show for the cross market open, limit
open and close `err=null` under 1.4M CU, Hawkeye return data from the pinned program (112 / 56 bytes, collateral = API collateral),
a liquidation price on the correct side of the mark, the keyless `/v1/view/trader` status and the trades_v2 subaccount indexes.
Before turning `PERPS_CROSS_ENABLED` on, confirm the field name `unsettledFundingQuoteLots` against live trader state (`simulate-cross.mjs`
prints the position fields): the local margin estimate fails closed without it. With `PERPS_MAX_LEVERAGE` set, withdrawals then fall back
to a figure derived from Hawkeye's collateral and the API's positions and marks, and are refused as "cannot check" only when neither
can be produced.
Then one tiny signed cross order (0.10 SOL long, `PERPS_MAX_NOTIONAL_USD` about 15) on an allowlisted wallet: dock, fills import,
Close, a withdrawal above the free collateral refused; with the flag off again the position must stay closable.

## Withdraw guard: margin in use (applies regardless of `PERPS_CROSS_ENABLED`)

A withdrawal leaves the cross account (subaccount 0). Positions or resting orders there (opened on phoenix.trade, or through cross
margin) use part of that balance as margin, so "amount <= collateral" was the wrong guard. `prepareWithdraw` now also requires
amount <= free collateral whenever the cross account has a position or a risk-increasing resting order. Free collateral is the
conservative local estimate (`crossMargin.ts`, checked against the worked example of Phoenix's margin-math page in
`__tests__/crossMargin.test.ts`): collateral + negative uPnL + negative unsettled funding - initial margin (positions at Phoenix's
tier leverage for the size, plus the worse side of resting orders at the tier's limit-order risk factor). Positive uPnL, positive
funding and SOL collateral are NOT credited, and a missing risk factor takes the strictest value, so it can refuse a withdrawal
Phoenix would allow, never the reverse of what the formulas say. If the estimate cannot be computed (unknown market, missing entry
price, unreadable order, mark unavailable) while margin is in use, the withdrawal is refused (`upstream_error`). Phoenix's own health
check and the pre-flight simulation remain behind it. A flat cross account behaves as before (no extra calls).

## The post-open sweep (simulated 2026-10-03)

Phoenix's builder appends `transfer_collateral_child_to_parent` and `transfer_native_sol_from_child_to_parent` after an open. The inspector used to accept them, so a sweep that took margin back would have raised the effective leverage above what the review shows. `fixtures/simulate-sweep.mjs` simulates the builder's answer for a real mainnet trader with `simulateTransaction` (sigVerify off, `accounts` asking for the child and cross accounts after the transaction) once as built (A) and once without the two sweeps (B). Results, all `err: null`, collateral read at byte 88 of the trader account (the cross account held the API's collateral there):

| Open | transferred | child collateral after, A (with sweep) | B (without) |
| --- | --- | --- | --- |
| market long 0.10 SOL ($11.95, ~4.8x) | 2,500,000 | 2,495,818 | 2,495,818 |
| resting limit bid 0.10 SOL, 10% under the mark | 2,500,000 | 2,500,000 | 2,500,000 |
| market long 1.00 SOL ($119, ~24x) | 5,000,000 | 4,958,196 | 4,958,196 |

The sweep moved nothing in any of them (CU 789k with it, 679k without): it appears to act only on a flat, empty subaccount, which is what a close frees. Because that is observed behaviour of an upgradeable program, not a guarantee, an opening order now carries **no** sweep: `stripSweeps` removes them before the transaction is assembled, `inspect.ts` rejects an opening order that has one, and `finish` simulates the final transaction asking for the child account and refuses (`inspection_failed`) when the collateral left is below the margin shown less 1.5x the taker fee. Closes and reduce-only orders keep Phoenix's sweep (it returns the freed collateral). The simulation is skipped when the RPC fails (a UX guard, like the doomed-transaction check).

## Dev posture

Outside `NODE_ENV=production` three controls are deliberately relaxed so the flow can be built and tested: an unknown country is allowed (geo is read only from a platform header, so locally there is none), wallet screening is skipped when no provider is configured, and the trusted-proxy / client-IP requirement is not enforced. `PERPS_ENABLED=true` is therefore refused there: `instrumentation.ts` throws at server start and `perpsEnabled()` stays false (every route 404s) unless `PERPS_DEV_ALLOW=true` is set. `sendTransaction` uses `maxRetries: 0`; the rebroadcast is ours (see "Landing: rebroadcast"). An unknown invite status while Phoenix is gated is refused with `exchange_gated` ("Phoenix access required").

## Landing: rebroadcast

Measured 04.12.2026 (develop live test): a wallet-signed order sent once with `maxRetries: 0` never reached the chain and expired after ~60 s ("not confirmed in time"); the second try landed. The Solana docs ("Retrying Transactions") say RPC nodes rebroadcast every 2 s until finalized or the blockhash expires, and that apps should rebroadcast themselves under load. So: `/execute` stores the signed bytes (`perps_store_signed`, never for `register`, which Phoenix sends with its onboarder signature) before the first send; every `/status` call (the client polls every 1.5 s) for an intent that is pending, unseen on chain and still inside its blockhash lifetime takes the bytes through `perps_take_resend` (at most every 2 s, one caller at a time; the update is the lock) and sends the SAME bytes again (with preflight: when the first send timed out the bytes never passed one, and a doomed transaction must not land only to cost its fee; a repeat of an already processed one fails preflight harmlessly; at most 3 s per resend, so /status is not held up). Same signature, so it can land only once. A failed resend changes nothing; the blockhash expiry still settles a transaction that never lands. `perps_finish` drops the bytes once an intent is landed or failed.

## Inspection (`inspect.ts`)

Decoded from the finished bytes the wallet signs: v0, no lookup tables, unsigned, fee payer = taker, exact signer set (registration adds Phoenix's onboarder, for its own
instruction only), one decoded compute-unit limit and price with a capped worst-case fee, program allowlist (Phoenix, Ember, compute budget; Token and ATA only for
deposit/withdraw; never System), instruction names from Anchor discriminators, every account either the taker, its own trader PDAs, a pinned Phoenix global, the market
being traded, a shared arena verified on-chain to be Phoenix-owned, or the taker's own ATAs. An opening order must not carry a child -> cross sweep. Decoded arguments must equal what was shown: collateral moved,
order side/size/price limit/reduce-only, deposit and withdraw amounts, and the single SPL Approve of the withdraw flow.

Not decoded: lamports Phoenix moves by CPI (realloc and register pay rent: bounded by instruction count and shown as a ceiling), the capability list in
`set_trader_capabilities_delegated` (no funds move), and everything Phoenix's program does with a valid instruction (that is the exchange).

## Wallets that edit the transaction (Solflare, Phantom; plan perps-wallet-lighthouse)

On a real HTTPS domain Phantom and Solflare append Lighthouse assertions and may change the compute budget when they
sign (CLAUDE.md, measured 06.09. legacy, 07.11. production); Backpack changes nothing. `/execute` used to demand the
inspected bytes exactly, so every Solflare/Phantom action failed with `inspection_failed`.

`verifySignedEquivalent` (`inspect.ts`) keeps the byte-equal path and adds one more: the client sends back the unsigned
transaction prepare returned (`preparedTransaction`); it is trusted only because its message hashes (sha256) to the
intent's stored `message_hash`, so no new column is needed. The signed message is compared with it on resolved
accounts by the swap's `equivalent()` (`lib/swap/resolved.ts`, #160): same fee payer, signers and blockhash; every
inspected non-budget instruction unchanged and in order; only programs the inspected transaction runs, plus the compute
budget within `PERPS_MAX_PRIORITY_LAMPORTS`; Lighthouse (pinned program) naming only accounts the inspected transaction
names and no signer but the taker. Lookup tables added by the wallet are refused (nothing here resolves one). The
taker's signature is checked over the signed message, and those signed bytes are what is sent and rebroadcast. An
accepted edit logs `[perps] wallet-edited transaction accepted: kind=…; <describeDifference>` (no address, no amount).

A refused edit logs `[perps] wallet-edited transaction refused: <reason>; <describeDifference>` (no address, no amount).

Lighthouse (`L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95`) is immutable: its program-data account
`CJ5WEjifs4d77pEA9DpewppByFjHcAkNv3YYSuSoDk7c` has no upgrade authority (read 06.12.2026 from api.mainnet-beta, slot
478217044; last deployed at slot 294179293). Its instructions are not decoded; they may only name accounts the
inspected transaction names, and no signer but the taker.

Looser than the inspector, on purpose: the wallet's compute budget is only checked against the fee cap
(`budgetVerdict` in `lib/swap/resolved.ts`), so a wallet may drop, add (also to a registration) or reshape it; the taker
pays, and at worst the transaction fails on chain or Phoenix refuses a registration.

Not covered:
- whether Phoenix co-signs a registration whose message Solflare edited (`send-register-ixs`); only a live try shows it;
- a wallet that adds lookup tables (Phantom is known to rebuild existing ones; perps transactions have none): refused;
- a user who signs two different valid variants and sends one elsewhere: the order can land twice; only the user is hurt,
  and `/status` follows our signature.

Done only with a live action signed by Solflare on the hosted domain.

## Fixtures

`__tests__/fixtures/*.json` are real answers from `record.mjs`, rewritten to a throwaway wallet (the recorded trader's address and every account derived from it are replaced,
so the instruction structure is exactly Phoenix's). Re-run `node record.mjs <authority-with-an-isolated-position>` to refresh, or add `--flight` to refresh only the `build_flight_*` fixtures (ChartRunner's builder addresses are not scrubbed).

## Builder fee (Phoenix Flight, issue #198)

Built (dark, `PERPS_ENABLED` stays off until the owner registers the builder):

- `server.ts builderConfig`: fee + authority (+ optional collector) are parsed together; any missing/invalid one is `not_configured`.
- `phoenix.ts buildOrder` adds `flightBuilderAuthority` and `flightFeeCollectorTrader` (from config, never from the caller) to `/v1/ix/place-isolated-{market,limit}-order-enhanced`.
- `pins.ts`: Flight program `F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W`, `proxy_instruction` discriminator (verified equal to sha256("global:proxy_instruction")[0..8]), `builderStateOf` PDA.
- `inspect.ts`: every `place_market_order`/`place_limit_order` must be wrapped in the proxy; builder authority, fee collector and builder_state (derived PDA) must equal the config, the trader wallet must be the taker; the INNER Phoenix instruction goes through all existing rules. Unwrapped order, foreign builder, second proxy, wrapped non-order, Flight in a non-order flow: rejected.
- Collateral math includes the builder fee; the review (`PerpsReview`) shows "ChartRunner fee (N bps, estimate)" and `GET /markets` returns `builderFeeBps`; `app/legal/facts.ts` names `DECIDED_PERPS_FEE_BPS` (5) in terms and risk pages.

On-chain checks (`builder.ts`), before every order, cached 60 s on success only, any RPC/decode failure fails closed, a mismatch answers 503 `not_configured` and raises a `reportAlert`: `builder_state` must be owned by Flight, 216 bytes, discriminator `sha256("account:builder_state")[0..8]`, authority@8 = configured, collector@40 = configured/derived, version@72 = 1, fee@80 = `PERPS_BUILDER_FEE_BPS`. So the fee shown is the fee charged. The inspector additionally pins proxy account 0 to the derived `global_state`.

Measured 2026-11-02 (mainnet `getProgramAccounts` on Flight, 144 builder_state accounts, cross-checked with phoenix-rise-ix 0.9.0 `src/flight/constants.rs`):

- builder_state layout `[disc 8 | authority 32 | fee-collector trader 32 | u64 version = 1 | u64 fee bps | zeros]`, 216 bytes, owner Flight; observed fees 0..10 bps.
- builder_state PDA seeds `[Phoenix program, authority, "builder_state"]` under Flight; global_state seeds `[Phoenix program, "global_state"]` = `8nccjm9jfLCCLvwEsuWy9N6Afanv32FkCBSvryuZeQc5`.
- The collector equals Phoenix `traderAccount(authority, 0, 0)` for 137 of 144 builders (hence the default).

Check a registration (read-only) before switching perps on: `node lib/perps/__tests__/fixtures/check-flight-builder.mjs <builder-authority> 5` (from `apps/web`). It reads the same builder_state the app checks before every order and fails unless owner, size, discriminator, authority, fee collector (default: the authority's trader account 0/0), version and fee all match; `--list` prints a few registered builders for a dry run.

Trust assumption: Flight is an upgradeable program. Whoever holds its upgrade authority can change what the proxy does with the fee or the wrapped instruction; the inspector pins the program id and the layout, not the program code.

### Builder in force (owner decision 2026-12-03)

ChartRunner's builder is `FNPSXjS3WNkaHjwkeKNv3DF9xDbqsYriZJm7XTzbnZf9` (5 bps). It replaces `2vFtRdBS66cxpHFokBj48iQvSFZAZqnYwhioC3PFru6t`
from 2026-11-04; both are registered on Flight, only FNPSXj is configured.

- Vercel Production `PHOENIX_BUILDER_AUTHORITY` = FNPSXj (set 2026-12-03, takes effect with the next deploy; `PERPS_ENABLED` stays false).
  `PERPS_BUILDER_FEE_BPS` stays 5; `PHOENIX_BUILDER_FEE_COLLECTOR` stays unset (default collector).
- Read on mainnet 2026-12-03 (slot 477107094, getAccountInfo): builder_state `CBjviVDsYg6HmnUc8mBDqr4xJn1guepKDhyw61ydMnyu` (= the derived PDA),
  owner Flight, 216 bytes, version 1, fee 5 bps, authority FNPSXj, collector `A592d9EzqWp8ZU21NkpbjcfGPkK5b1ae8x79hrmHHirc`
  (= `traderAccount(FNPSXj, 0, 0)`, so the default). Every check in `builder.ts` passes for it.
- Flight dashboard (flight.phoenix.trade, 2026-12-03): onboarding allowance 10,000 users, 0 used, onboarding key not set. Phoenix
  (Ellipsis Labs) confirmed that with this allowance the builder can onboard traders itself through the Flight program while the
  exchange is gated (`gated: true` on 2026-12-03), and register plus trade in one transaction. Not built yet; see issue #280.
- `record.mjs`, `simulate-flight.mjs` and `simulate-cross.mjs` now use FNPSXj. The committed `build_flight_*` and `build_cross_*`
  fixtures, `record-cross.mjs` and `harness.ts REAL_BUILDER_*` still carry 2vFt.. until they are re-recorded (the offline cross check
  must keep reproducing the committed bytes until then).

Measured 2026-11-04 (ChartRunner's former builder `2vFtRdBS66cxpHFokBj48iQvSFZAZqnYwhioC3PFru6t`, 5 bps, collector = its trader account 0/0 `BUqkPUR9XpeWjPtZ6KBQG5nQ7P4LU4xrMXwJpDXWTGyq`, builder_state `CJSGF3EqYfqkSwEo2bEgV6gusqgWdMywjPUxCy7E354N` = the derived PDA):

- **A trader's first isolated order also registers its subaccount** (measured 04.12.2026, live, fresh account after Weg-A registration): Phoenix prepends `register_trader` (maxPositions 1, pdaIndex 0, subaccountIndex N) before the realloc. The inspector allows it only in an opening order, only for the taker's own isolated subaccount N (the one the order uses), and adds its rent to the ceiling (`SUBACCOUNT_RENT_LAMPORTS`). The recorded fixtures come from a wallet that already had a subaccount, which is why this was not seen before.
- **Phoenix's API returns Flight-wrapped orders.** `record.mjs <authority> --flight` sends the order builds exactly as `buildOrder` does, with the two Flight fields, for a public mainnet trader (scrubbed to TEST_TAKER as usual; the builder addresses are kept). Fixtures `build_flight_market_open.json`, `build_flight_limit.json`, `build_flight_close.json` (+ `flight_position.json`), each with the `request` it answers. In all three the ONLY change is the order instruction, wrapped in `proxy_instruction`; realloc, sync, transfer and the sweeps stay bare Phoenix instructions.
- **Layout = the documented one, flags included.** Accounts 0 global_state `8nccjm9...`, 1 Phoenix, 2 builder authority, 3 fee collector, 4 builder_state, 5 trader wallet, then the inner order's accounts with the same flags as the unwrapped order; no header account is a signer, only the collector is writable (the trader slot is a non-signer: the inner order carries the signer). Data = `189a38686a082307` + the inner order data (73 bytes for a market order, 55 for a limit); no fee argument (the fee is in builder_state). The stand-in in `harness.ts flightWrap` reproduces the real proxy byte for byte (`flight.test.ts` checks it), so the older negative tests built on it stay valid. The inspector now also pins the message-level roles: collector writable, global_state, builder authority and builder_state read-only.
- **Compute.** `simulate-flight.mjs <authority>` builds each order as the app does (with and without the Flight fields, same trader and state), assembles it as `tx.ts` does (CU limit + 20k micro-lamport price, opens without the sweeps) and simulates it (sigVerify off, replaceRecentBlockhash; nothing signed or sent). All `err: null` at the 1.2M limit:

| Order | unwrapped | Flight-wrapped | Flight program (incl. the Phoenix CPI) |
| --- | --- | --- | --- |
| market open 0.10 SOL (new isolated subaccount) | 769,024 | 842,417 | 272,033 |
| limit open 0.10 SOL, 10% under the mark | 771,874 | 823,657 | 250,282 |
| reduce-only close (SKR, with Phoenix's sweep) | 172,781 | 231,109 | 116,673 |

  The proxy adds ~52-73k CU; CU_ORDER was raised to the 1.4M maximum (about 1.66x the largest wrapped open), because only small orders were measured and large taker orders cross more book levels. A first run on the same trader measured 827,707 / 840,377 / 233,410 (the matching path varies with the book).
- The open was recorded with `allowCrossAndIsolatedForAsset: true`: the sampled trader holds a cross SOL position, and Phoenix refuses `false` in that case (a server-side guard; the app sends `false`). The recorder retries with `true` only on that refusal and records the request as sent.

Still documented, NOT measured:

- Post-only orders are not offered; the fee applies to fills that take liquidity only (Phoenix docs). The fee estimate in the review is the full notional times bps (an upper bound for limit orders). No order was signed or sent, so no fee transfer to the collector has been observed on chain.

## Fills import (`perps_fills`, migration 20261109200001)

**Measured 05.12.2026** (test wallet, `trades_v2?trader_pda_index=0`, project doc `claude/phoenix-fills-s0.md`): isolated positions (subaccountIndex 1) are listed under PDA index 0; every fill carried the signature of one of our intents; a fill is listed 5-10 s after the intent. The quote delta is the position's booking, not the trade's notional: a closing fill books the entry value (close at 61.74, quote delta 0.6094 = the entry at 60.94). The notional is `|base| × price` (`fillNotional`). **Known gap:** `metrics_rollup_day` and `admin_rollup_day` (20261109200003) still sum `abs(quote_lots_delta)` as volume and fee base; that is wrong for closing fills and needs its own migration.

**Right after landing (plan perps-fills S1):** `/api/perps/status` records an order or close as landed and schedules `importLandedFills` with `after()`: the one wallet (`perps_fill_queue_one`, 20261205200001), one page, at once and again after 5 s and 25 s until a fill with that signature is stored. The cron stays the net; on develop (no Production crons) this is the only import. **Own markers (S3):** a Phoenix chart reads the player's own `perps_fills` rows (RLS owner) for its market and draws them as REAL markers at the fill price (`perpsFillEvents`), switch "My real trades". **Room feed (S2):** a trigger on `perps_fills` (20261205400001) sends each fill of a ChartRunner transaction to the rooms where the ORDER was shared; the feed then says "filled @ price" instead of "placed" (`docs/rooms.md`, Real trades).

`perps_intents.status = 'landed'` only says a transaction confirmed. What filled, at what price and with what PnL comes from Phoenix's public trade history, imported by `lib/perps/fills.ts` through `/api/cron/perps-fills` (every 5 minutes, `CRON_SECRET` like the other crons, `PERPS_API_URL` like the rest of perps; no new variable, read-only towards Phoenix, independent of `PERPS_ENABLED`).

- Endpoint: `GET /v1/users/{authority}/trades_v2?trader_pda_index=0&limit=1000[&cursor=]` (OpenAPI read 2026-11-07). The authority is `perps_intents.taker`, the wallet. `trader_pda_index` is REQUIRED (a 400 without it); the one constant `TRADER_PDA_INDEX = 0` in `pins.ts` is what registration uses and what the importer sends, and the cursor row is keyed by (authority, index). INFERRED, not measured: index 0 answers for every subaccount of that PDA (each fill carries `traderPdaIndex` and `subaccountIndex`); the spec only says the parameter scopes results to a trader PDA. A 4xx is never retried: the cron answer counts it in `badRequests` and the route raises an alert. The spec lists bearer auth on every path but the calls the app already makes work without it; a 401/403 would show as import errors in the cron answer.
- Storage: one row per (fill id, authority); Phoenix's deterministic `fillId` makes re-reading a no-op, and a trade between two of our wallets stores each side under its own wallet. Signed decimals kept as Phoenix states them, each bounded to 1e12 by a CHECK (a value beyond it is refused at import and counted as rejected); `metrics_daily` money columns are unbounded `numeric`, so a sum can never overflow. `via_chartrunner` is true when the signature is one of our order/close intents, which went through the pinned Flight proxy; other fills of the same wallet are stored with `via_chartrunner = false`. `perps_intents.fee_bps` (written at prepare from the resolved builder) is copied to the fill as `builder_fee_bps`; intents from before it have none and their fee base stays unknown.
- Queue: `perps_fill_queue` stamps `attempted_at` when it hands a wallet out (`for update skip locked`), so a slow or failing wallet goes to the back at once and two overlapping runs never take the same wallet. The importer stops starting wallets after a 40 s budget (`outOfTime` in the answer, with an alert).
- Paging: backfill follows `nextCursor` from the newest fill towards older until the wallet's floor (first landed intent, at most 30 days). Poll starts from the stored `prevCursor` and pages ONLY towards newer items (`prevCursor`, stored page by page), or reads one page when it has none. MEASURED 2026-11-08: the cursors are base64 of `newer,<ms>,<slot>,<slotIndex>,<eventIndex>` (prevCursor, at the page's newest fill) and `older,...` (nextCursor, at its oldest). NOT measured: a poll with `hasMore` across several pages of new fills; a poll that cannot reach the end within its page cap keeps its progress and the cron answer reports `more`.
- Fail closed: a page with ANY row the parser cannot take (malformed, or an unknown `tradeType` / `liquidity` value) or the table refuses is not stored and moves no cursor, neither in memory nor in the database (`perps_fills_import` moves a cursor only when every row was accepted). That wallet stops for the run and the page is read again next run; the cron answer counts `dropped`, `refusedPages` and `unknownValues`, and the route alerts.
- Pacing: Phoenix answers 200 with rows that lack `slot` under bursts of about 6-7 requests/s (observed). Every request takes its turn from the import lane of the instance's shared Phoenix pace (`lib/venue/phoenixPacer.ts`: 1.5/s, no burst, counted against the 5/s ceiling, kept off the last two places of every 1 s window; it never starves or refuses battles or real perps, but its sends count toward the battles limit of 4, so at full load a battle read can wait under a second longer; a turn refused after 1 s stops the run as `paced` with its own alert, the wallets rotate). The pace is per instance: N serverless instances add up, inside the 40 s budget, and a page with such rows is treated as degraded: nothing stored, no cursor moved, and only THAT wallet stops, so a wallet whose page is permanently degraded cannot starve the wallets queued after it (the queue order within a batch is deterministic). Its consecutive degraded runs are counted on its cursor row (`perps_fill_cursors.degraded_runs`, `perps_fills_degraded`, reset by its next fully accepted page); the cron warns, and from 3 consecutive runs (`PERPS_FILLS_DEGRADED_ESCALATE_RUNS`) raises an error. Two degraded wallets in one run (`PERPS_FILLS_DEGRADED_WALLETS_STOP`) mean Phoenix itself is degraded: the run stops like on a 429 (`degraded` in the answer).
- Empty pages: a page without fills that says `hasMore` (with a cursor) is refused and counted (`emptyPages`, error alert), not followed. Choice: the database never stores the cursor of an empty page, because the cursors carry the position of the page's newest / oldest fill (measured) and what an empty page's cursor points at is not measured; storing it could skip fills. Such a wallet re-reads the same cursor every run until Phoenix answers differently, and the alert says so. An empty page WITHOUT `hasMore` is the normal end (it ends the backfill).
- Units (MEASURED 2026-11-08 on 5 real rows): `|virtualQuoteLotsDelta| = |baseLotsDelta| * price` within 0.3 %, so the quote delta is the USD notional and the base delta is in human base units despite the "lots" names.
- Attribution of limit orders: maker fills of a resting ChartRunner limit order carry another trader's signature. They are linked by (wallet, market, `orderSequenceNumber`) to a fill of the same order under our signature. `perps_intents` does not store the sequence number, so a limit order that rested without any fill at placement is not linked: ChartRunner perps volume is a LOWER BOUND. `orderSequenceNumber` is null on market orders (measured); that it is the trader's own order number on maker fills is inferred.
- Builder fee: NOT in the fill and NOT yet read from the chain (the collector is a Phoenix trader account, so token balance deltas do not show it, and no fee transfer has been observed on a real ChartRunner transaction). Reports derive an ESTIMATE, `|quote| * builder_fee_bps / 1e4` over taking fills of ChartRunner orders, and label it estimated. A verifier needs one real signed order to learn the on-chain fee representation.
- Privacy and retention: wallets, signatures and PnL stay in this table (service-role writes, select-own RLS); `/admin` sees aggregates only; nothing goes to `analytics_events`. After an account is deleted `user_id` becomes null but the row stays, wallet, signature and PnL included, so volume history remains complete (like `hl_fills`). The data is public on-chain; it is not erased with the account. The privacy page does not yet say so (it mentions neither `hl_fills` nor perps): update it before perps goes live.
- Fixture `__tests__/fixtures/trades_v2.json` is a REAL answer, byte for byte: `GET https://perp-api.phoenix.trade/v1/users/<authority>/trades_v2?trader_pda_index=0&limit=5` for a public mainnet trader (not ours), recorded 2026-11-08. Five taker market-order fills; no maker or limit fill is in it, so those rows in the tests are the real row with fields changed.
