# ChartRunner × Phoenix: real perps inside a trading game

Source extract for the **Solana Perps and Prediction Markets hackathon** (Dec 1–8, 2026). ChartRunner
([app.chartrunner.xyz](https://app.chartrunner.xyz)) is a gamified trading app on Solana: practice on paper money,
then flip one switch and the same chart and ticket trade **real perps on Phoenix** (Ellipsis Labs), signed by the
trader's own wallet, together with friends in rooms.

This repository contains the Phoenix integration as it lives in our private monorepo (`apps/web/...` paths kept), so
judges can read what was built. It is an extract, not a standalone package: it imports the rest of the app (`@/lib/...`)
and will not build on its own. Shared for review; all rights reserved.

## At a glance

| | |
|---|---|
| **Try it** | [app.chartrunner.xyz/terminal?s=SOLUSDT](https://app.chartrunner.xyz/terminal?s=SOLUSDT): practice on Phoenix prices, fees and leverage (real money is off for the public) |
| **Latest proof** | Dec 8, Solflare on mainnet: [deposit](https://explorer.solana.com/tx/5y1M3gMJQYLx7TWipDWSDXzZGuXbmTWJTqaAsxmHozr2kw4r9eRUr7mX3ppVybbVV6ALFnEnkW8Dd9SKAMBr8DsV) → [market long 0.04 SOL, 3×](https://explorer.solana.com/tx/3nsQTwHpVN7wxBqjJkBbnsnfBaoMM5hEEsAus9hWehce3d22p8h23bUTPTgN7v3aBFQHtNHSNDheDUiGFuabyU8a) → [close](https://explorer.solana.com/tx/4sr72bSKcmLC6F2g8pmQ5pxPMcGTVqrHSLfycd5dUGVkDbX3Aiy4rmZSemL2WW7TTB69Ki4jExcG6awxQLoELXqc), all finalized |
| **Wallets tested** | **Backpack** (Dec 4–5), **Phantom** (Dec 6), **Solflare** (Dec 6, Dec 8), all on mainnet with real Phoenix orders. Backpack signs exactly what we prepared; Phantom and Solflare add Lighthouse guards, which our equivalence check accepts |
| **The core check** | [`inspect.ts`](apps/web/lib/perps/inspect.ts): every transaction is decoded before a wallet sees it; wallet edits (Lighthouse) are accepted only if the meaning is unchanged |
| **Server never signs** | [`nosigning.test.ts`](apps/web/lib/perps/__tests__/nosigning.test.ts) |
| **Module docs** | [`lib/perps/README.md`](apps/web/lib/perps/README.md): every check and every measurement |
| **Judges** | message @ssjjul3 and we open a real-money test window on the hosted preview |

## Built during the hackathon (Dec 1–8)

ChartRunner existed before (practice game, rooms, charts, a first Phoenix order path). New this week, merged in our
private repo (pull request numbers are ours):

| Date | What | PR |
|---|---|---|
| Dec 3 | Perps follow the same jurisdiction policy as swaps; allowlist mode per feature (`lib/region`) | #399 |
| Dec 3 | ChartRunner's Phoenix builder code in force (5 bps), checked on-chain before every order (`builder.ts`) | #412 |
| Dec 4 | New wallets register while Phoenix is invite-gated, through Phoenix's onboarder co-signature | #415, #417 |
| Dec 4 | A trader's first isolated order may create its own sub-account in the same transaction (inspector rule) | #418 |
| Dec 5 | Resend the signed transaction until it lands or its blockhash expires (`execute.ts`, migration `…perps_rebroadcast`) | #420 |
| Dec 5 | Priority fee from network load, capped; compute budget from simulation (`actions.ts`, `rpc.ts`, `tx.ts`) | #421, #422 |
| Dec 5 | Read the fill right after an order lands; real fills as chart markers (`fillsAfterLanded.ts`, `fills.ts`) | #426, #428 |
| Dec 5 | Fills in the room feed: "filled @ price" (migration `…perps_fill_room`) | #433 |
| Dec 5 | Volume and fee metrics from fills (migration `…perps_volume_notional`) | #435 |
| Dec 6 | **Solflare and Phantom**: wallet-added Lighthouse guards accepted through an equivalence check (`inspect.ts` `verifySignedEquivalent`); proven live with both wallets (below) | #447 |
| Dec 6 | **Practice = Phoenix**: paper trading charges Phoenix's taker/maker fee plus our builder fee (0.085% taker) and caps leverage per Phoenix market (SOL 25x, ETH 25x, BTC 40x), in practice, battles, cups and copy trading (`lib/market/phoenixRules.ts`) | #448 |
| Dec 6 | Practice charts SOL, BTC and ETH on Phoenix's own feed (mark, oracle, funding rate), in the terminal and in rooms (`lib/ui/practicePhoenix.ts`) | #449 |
| Dec 6 | Arena cups on Phoenix markets (`phx:SOL`, `phx:BTC`, `phx:ETH`), migration `…cup_phoenix_markets` | #451 |
| Dec 6 | One market name everywhere, Phoenix's own (`SOL-PERP`) | #439 |
| Dec 7 | Practice positions on Phoenix pay or receive Phoenix's hourly funding (`lib/sim/usePracticeFunding.ts`) | #454 |
| Dec 7 | Arena offers live SIM cups on the Phoenix perps again, with "Host a cup" (`lib/cups/rules.ts` `PHX_CUP_MARKETS`) | #455, #459 |
| Dec 7 | Runner runs on a Phoenix chart are scored on Phoenix's own published candles (`lib/runs/runVenue.ts`, `lib/runs/phoenixWindow.ts`, migration `…run_venue`) | #456 |
| Dec 7 | Market picker: Favorites / Perps / Spot tabs, each row names the venue whose price it shows (Phoenix for perps) | #458 |
| Dec 7 | **Released to production** (app.chartrunner.xyz, main `e0deb1bd`): practice, cups, battles and scored runs on Phoenix | #452 |
| Dec 8 | Live trade recorded for the technical video: Solflare deposit, market long, close, fills shown on the chart (signatures below) | – |

## How an order flows

```
wallet ──(1) prepare──▶ ChartRunner server ──▶ Phoenix API (builds instructions)
                         │  assemble v0 tx (no lookup tables)
                         │  inspectUnsigned: program allowlist, exact accounts, amounts,
                         │  builder fee, fee cap → message_hash stored
                         │  simulate (twice: max budget, then fitted budget)
wallet ◀─────────────────┘  unsigned tx
wallet ──(2) sign (Backpack: unchanged · Solflare/Phantom: + Lighthouse)
wallet ──(3) execute──▶ server: verifySignedEquivalent (hash-bound, resolved-account comparison)
                         └─▶ Solana RPC (registration: Phoenix adds its onboarder signature)
                         (4) status: rebroadcast until landed or expired → fill read → room feed
```

The server never signs (`__tests__/nosigning.test.ts`). Everything it hands to a wallet is decoded and checked first
(`inspect.ts`, see `lib/perps/README.md`, section "Inspection").

## On-chain proof (Solana mainnet, Phoenix perps, via ChartRunner)

All prepared, inspected and sent by ChartRunner, signed by the trader's wallet. Every signature links to Solana Explorer; all are finalized with no error (checked Dec 8):

| UTC | Step | Signature |
|---|---|---|
| Dec 4 18:25 | **Backpack**: register a never-invited wallet (Phoenix onboarder co-signs) | [`3PpStaAh…H3Sryd`](https://explorer.solana.com/tx/3PpStaAhXTHaSAhX72HC4qeb8uctVa7kzke5G9B43HfnrBNEgHSjZxviueqYKZyxqW4dreXMBs438VZ6nGH3Sryd) |
| Dec 4 18:37 | Backpack: deposit 1 USDC | [`5LpicNS8…7me9sD`](https://explorer.solana.com/tx/5LpicNS8xb6zaqEvK9dAfEish4qeZZDrbZEZ3zSsA5YuwJby99HoVM77DokZnKtviAtCzpbaotmUKtbEsi7me9sD) |
| Dec 4 20:32 | Backpack: market short | [`WtHYa58F…foke7g`](https://explorer.solana.com/tx/WtHYa58FLFaBYZYjWX87KMVGQdw1qASkJepqZwEeWPtDzpTMiSMKHtRCHiveW4Pwe3puz3mtykEM7vaM1foke7g) |
| Dec 4 20:40 | Backpack: close | [`4ff31sji…VxzEFq`](https://explorer.solana.com/tx/4ff31sjiEwxQYCKdxgySsKg2TTWrrEHG5Ewj1AZRWkd7jgRNV6kboY6Wv6ceLxQMGdpDyPS3fdxKwSgKsdVxzEFq) |
| Dec 5 22:33 | Backpack: market long 0.02 SOL, fill @ 56.87, in the room feed ~14 s later | [`PmZA7nhG…uVS66C`](https://explorer.solana.com/tx/PmZA7nhGnAJpiSmVTfeoahHsFa1GX2em5Y7G7LbPS2a8NoLyaxArSUrsDM5WnYHNsPkEBX6f1LW4r1pePuVS66C) |
| Dec 5 22:36 | Backpack: close @ 56.60 | [`4M1LCJHM…yL3FAC`](https://explorer.solana.com/tx/4M1LCJHMuQ61bwvDXQ1CBFaSVwdZSPdEvRbsvjfsH4xYehK16CuoMmgcKRJrPpH9RT5aBS1bzeZuB5dRAqyL3FAC) |
| Dec 6 19:41 | **Phantom**: register a new wallet. Phantom added 5 Lighthouse instructions and its own compute budget (2 → 9 instructions); accepted as equivalent, Phoenix onboarder still co-signed | [`28TpVcQR…d1c8zd`](https://explorer.solana.com/tx/28TpVcQR8iRXzUHnPjQWw5PArMy8117DN2h3qkBBpG9a8fG3tF7zLWoqeCRsRKh9TcQnCksqJdn5apVhcod1c8zd) |
| Dec 6 19:41 | Phantom: deposit | [`39XPCdXE…WU6Kmt`](https://explorer.solana.com/tx/39XPCdXEQBCv1eXuwTQwgLe4W1pNzyJXGqX5AU4LUNDK3mmaUapDLTyeftNT73LNXfLf96AEx6jvQ6firzWU6Kmt) |
| Dec 6 19:42 | Phantom: market long | [`dmUrVnQj…b9mxZr`](https://explorer.solana.com/tx/dmUrVnQj2onfoxUMfVMxPBXAkC48G9tKPK7152FQd8c1PRf66ED2ZytdjVYGMdR74tKP4PQD9834JMFEkb9mxZr) |
| Dec 6 19:43 | Phantom: close | [`c1yCtD8B…xMyMtB`](https://explorer.solana.com/tx/c1yCtD8B1bxYdt4rfxboJou1Nb4wxz4U51aBAAQwynFj5vqFKqJxtu5PUHwsjuew4shaEhoo1E76VDujJxMyMtB) |
| Dec 6 20:29 | **Solflare**: market long (Lighthouse added, budget raised, lookups rebuilt; accepted) | [`5NkWuhQ8…tofCsu`](https://explorer.solana.com/tx/5NkWuhQ8N5svvvhRMFddk5Hx78NXDvLs3pA1DRjmwiPD4ScoD2wyULMjFJAeUKFWK2EJfm35o8Krq5pcDStofCsu) |
| Dec 6 20:29 | Solflare: close | [`4C1v2Jts…ELQAbk`](https://explorer.solana.com/tx/4C1v2JtsJzfBZ2ZgHvffRwGtLbCN51N1xYy9DTC24oFgEiUfDobEkpvhJR3H5A5t5UFoePv6zargQsuLzsELQAbk) |
| Dec 6 20:30 | Solflare: deposit | [`5sHHt8WH…UGvQGJ`](https://explorer.solana.com/tx/5sHHt8WHJbna6So4PftgzYWnPwvdTrWmvmxKFRxDwQH2W6RmrcezUN2zjVGVUui6FrkFqqdfb6xHSPrk6LUGvQGJ) |
| Dec 6 20:30 | Solflare: withdraw | [`4y3Zv6j9…4aKkzP`](https://explorer.solana.com/tx/4y3Zv6j9pwQ6xKBxWC1qMUACSt52f8ZuJK6kBVRF7QPdD8CysDDCaSzvcT8s3WFddd8E27xocm8JmDH4c84aKkzP) |
| Dec 8 11:24 | **Solflare**: deposit (recorded for the technical video) | [`5y1M3gMJ…Br8DsV`](https://explorer.solana.com/tx/5y1M3gMJQYLx7TWipDWSDXzZGuXbmTWJTqaAsxmHozr2kw4r9eRUr7mX3ppVybbVV6ALFnEnkW8Dd9SKAMBr8DsV) |
| Dec 8 11:25 | Solflare: market long 0.04 SOL, 3×, isolated | [`3nsQTwHp…abyU8a`](https://explorer.solana.com/tx/3nsQTwHpVN7wxBqjJkBbnsnfBaoMM5hEEsAus9hWehce3d22p8h23bUTPTgN7v3aBFQHtNHSNDheDUiGFuabyU8a) |
| Dec 8 11:28 | Solflare: close | [`4sr72bSK…oELXqc`](https://explorer.solana.com/tx/4sr72bSKcmLC6F2g8pmQ5pxPMcGTVqrHSLfycd5dUGVkDbX3Aiy4rmZSemL2WW7TTB69Ki4jExcG6awxQLoELXqc) |

Every wallet-edited transaction is logged on our server with what the wallet changed, e.g.
`[perps] wallet-edited transaction accepted: kind=order; added: lighthouse(d6,a1,signer,rw); budget changed (limit
294792, price 58519 -> limit 314792, price 100000); blockhash same; lookups rebuilt; instructions 6 -> 7`.

Builder fee collected on-chain by ChartRunner's builder account (authority
`FNPSXjS3WNkaHjwkeKNv3DF9xDbqsYriZJm7XTzbnZf9`): 2,314 raw USDC units (0.002314 USDC) at slot 478218853, from the test
trades above. Real money stays off for the public in production until geofencing and an allowlist are switched on; trades above were
made on our hosted preview with a $1–10 cap. Judges who want to test the real path: message @ssjjul3 and we open a
test window on the hosted preview.

## Files

- `apps/web/lib/perps/`: the integration (README with every check and every measurement), tests (`__tests__/`)
- `apps/web/lib/swap/resolved.ts`: the resolved-account equivalence shared with swaps (#160)
- `apps/web/lib/region/`: jurisdiction policy (geofencing, allowlist mode)
- `apps/web/lib/market/phoenixRules.ts`: Phoenix's fee and leverage per market, used by every paper engine
- `apps/web/lib/ui/practicePhoenix.ts`: which practice charts read Phoenix's feed
- `apps/web/components/perps/useTxFlow.ts`: the client's prepare → sign → execute → status loop
- `supabase/migrations/2026120*`: this week's perps and cup migrations
