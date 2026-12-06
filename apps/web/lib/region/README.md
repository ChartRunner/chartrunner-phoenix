# Region policy

Which real-money features a visitor's jurisdiction gets, and the words they see about it. Plan: "ChartRunner: Swaps
nach Rechtsraum, Perps aus" (2026-11-15), Didier's cards E5, E6, R2, R3, R5, R8; since 2026-12-02 perps are decided
the same way as swaps (owner: Phoenix is the licensed partner for perps, Jupiter for swaps, both geofenced). A technical
baseline, not legal advice. The policy only ever refuses: whether swaps or perps exist at all is still `SWAP_ENABLED` /
`PERPS_ENABLED`, and both stay off until the legal opinion and the owner's yes.

## Switch

| Variable (server, runtime) | Value | Effect |
| --- | --- | --- |
| `REGION_POLICY` | unset (or anything else) | **off**: today's rules (sanctions list + `SWAP_BLOCKED_COUNTRIES`). `/api/availability` still reports the profile that would apply |
| | `blocklist` | Didier's interim route: EU/EEA, UAE, US/GB, the researched list and sanctions are refused; every other country is open |
| | `allowlist` | closed by default: only countries in the `open` profile and `REGION_OPEN_COUNTRIES` are open |
| `REGION_OPEN_COUNTRIES` | comma-separated ISO codes | countries counsel cleared for **swaps** (and limit orders); can never open a closed profile |
| `REGION_OPEN_COUNTRIES_PERPS` | comma-separated ISO codes | countries counsel cleared for **perps**; never opens swaps, and `REGION_OPEN_COUNTRIES` never opens perps |

Swaps and perps follow one rule: a closed profile closes both, the `open` profile opens both (blocklist: every country no
profile names; allowlist: only the cleared countries of that feature). Perps keep their own floor on top
(`lib/perps/geo.ts`: Phoenix's exclusions and `PERPS_BLOCKED_COUNTRIES`).

Flipping either needs a redeploy only to pick up the variable (no rebuild of `NEXT_PUBLIC_*`). Unset both to go back.

## Pieces

- `policy.ts`: the profiles, `POLICY_VERSION`, `resolveProfile()`. The only file that names countries. Pure.
- `copy.ts`: the texts by key (swap panel, Terms clause, the neutral "selected regions" line). No VPN hint, no country
  list, marketing copy never varies by country.
- `server.ts`: `availability()` for `GET /api/availability` (display only, `private, no-store`).
- The refusal is in `checkGeo(headers, feature)` (`lib/swap/sanctions.ts`): swap order/sent and limit orders ask for
  `swap_real`, perps (`lib/perps/geo.ts`) for `perps_real`. The policy can only add refusals; the sanctions floor stays in
  every mode.
- `/api/availability` answers `swap`/`regionAllows` and `perps`/`perpsRegionAllows` the same way (switch AND policy);
  for perps also AND Phoenix's floor (`perpsFloorBlocks`, `lib/perps/geo.ts`), so the answer matches what the order
  routes refuse. `perpsProfile` is the profile perps resolve to (allowlist mode uses each feature's own cleared list).
- Scope: real Phoenix perps only. Hyperliquid (`lib/hl`, develop only, `tradeGate`) does not call `checkGeo` and is not
  under this policy yet.
- UI: `components/region/useAvailability.ts`; `SwapPanel` shows `SwapUnavailable` with the region words instead of the
  order form. A failed read keeps the panel (the route still refuses).

## Spot practice

With `NEXT_PUBLIC_SPOT_PRACTICE_ENABLED=true` a blocked region does not end at "display only": the spot chart gets the
practice ticket (`lib/sim/spotPractice.ts`), paper money in the browser, buy and sell at 1x. Open regions keep the live
swap; Practice mode in the account menu switches them to the paper ticket too. So every region gets a ticket, and real
money only where the profile allows it.

## Changing a list

One PR: edit the profile, keep its `source`, bump `POLICY_VERSION`, Marques approves. No country moves into `open`
without a counsel memo.

## Acceptance (on the hosted domain, after setting `REGION_POLICY=blocklist`)

1. From Germany: `/api/availability` answers `"profile":"eu_eea","swap":false`; a spot chart shows "Real swaps are not
   available in your region"; `POST /api/swap/order` answers 403 `geo_blocked`.
2. Through a non-EU exit (a colleague abroad, not a VPN by us): `"profile":"open","swap":true`.
3. Unset `REGION_POLICY`: the panel is back as before.
4. Perps, only once `PERPS_ENABLED=true` has been decided: from Germany `/api/availability` answers `"perps":false,
   "perpsRegionAllows":false` and `POST /api/perps/order` answers 403 `geo_blocked`; a country in
   `REGION_OPEN_COUNTRIES` but not in `REGION_OPEN_COUNTRIES_PERPS` (allowlist) gets swaps and no perps.
