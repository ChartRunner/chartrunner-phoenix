# ChartRunner × Phoenix: real perps inside a trading game

Source extract for the **Solana Perps and Prediction Markets hackathon** (Dec 1–8, 2026). ChartRunner
([app.chartrunner.xyz](https://app.chartrunner.xyz)) is a gamified trading app on Solana: practice on paper money,
then flip one switch and the same chart and ticket trade **real perps on Phoenix** (Ellipsis Labs), signed by the
trader's own wallet, together with friends in rooms.

This repository contains the Phoenix integration as it lives in our private monorepo (`apps/web/...` paths kept), so
judges can read what was built. It is an extract, not a standalone package: it imports the rest of the app (`@/lib/...`)
and will not build on its own. Shared for review; all rights reserved.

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
| Dec 6 | **Solflare and Phantom**: wallet-added Lighthouse guards accepted through an equivalence check (`inspect.ts` `verifySignedEquivalent`) | #447 |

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

All prepared, inspected and sent by ChartRunner, signed by the trader's wallet:

| UTC | Step | Signature |
|---|---|---|
| Dec 4 18:25 | Register a never-invited wallet (Phoenix onboarder co-signs) | `3PpStaAhXTHaSAhX72HC4qeb8uctVa7kzke5G9B43HfnrBNEgHSjZxviueqYKZyxqW4dreXMBs438VZ6nGH3Sryd` |
| Dec 4 18:37 | Deposit 1 USDC | `5LpicNS8xb6zaqEvK9dAfEish4qeZZDrbZEZ3zSsA5YuwJby99HoVM77DokZnKtviAtCzpbaotmUKtbEsi7me9sD` |
| Dec 4 20:32 | Market short | `WtHYa58FLFaBYZYjWX87KMVGQdw1qASkJepqZwEeWPtDzpTMiSMKHtRCHiveW4Pwe3puz3mtykEM7vaM1foke7g` |
| Dec 4 20:40 | Close | `4ff31sjiEwxQYCKdxgySsKg2TTWrrEHG5Ewj1AZRWkd7jgRNV6kboY6Wv6ceLxQMGdpDyPS3fdxKwSgKsdVxzEFq` |
| Dec 5 22:33 | Market long 0.02 SOL, fill @ 56.87, in the room feed ~14 s later | `PmZA7nhGnAJpiSmVTfeoahHsFa1GX2em5Y7G7LbPS2a8NoLyaxArSUrsDM5WnYHNsPkEBX6f1LW4r1pePuVS66C` |
| Dec 5 22:36 | Close @ 56.60 | `4M1LCJHMuQ61bwvDXQ1CBFaSVwdZSPdEvRbsvjfsH4xYehK16CuoMmgcKRJrPpH9RT5aBS1bzeZuB5dRAqyL3FAC` |

Builder fee collected on-chain by ChartRunner's builder account (authority
`FNPSXjS3WNkaHjwkeKNv3DF9xDbqsYriZJm7XTzbnZf9`): 2,314 raw USDC units (0.002314 USDC) at slot 478218853, from the test
trades above. Real money is capped and kept off for the public until our legal opinion is in; trades above were made on
our hosted preview with a $1 cap.

## Files

- `apps/web/lib/perps/`: the integration (README with every check and every measurement), tests (`__tests__/`)
- `apps/web/lib/swap/resolved.ts`: the resolved-account equivalence shared with swaps (#160)
- `apps/web/lib/region/`: jurisdiction policy (geofencing, allowlist mode)
- `apps/web/components/perps/useTxFlow.ts`: the client's prepare → sign → execute → status loop
- `supabase/migrations/2026120*`: this week's perps migrations
