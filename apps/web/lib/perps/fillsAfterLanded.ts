import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { importPerpsFills } from "./fills";

/**
 * Read the fill of an order that just landed (plan perps-fills S1). Phoenix listed our fills 5-10 s after the intent was created
 * (measured 05.12.2026, claude/phoenix-fills-s0.md), so the wallet is imported at once and again after each wait in `waits` until a
 * fill with this signature is stored. One wallet, one page per attempt, through the shared Phoenix pace; the 5-minute cron stays the
 * net for anything missed. Read-only towards Phoenix. Never throws: a failed read only delays the fill to the next cron run.
 */
export const LANDED_FILL_WAITS_MS = [0, 5_000, 15_000] as const;
/** No attempt starts after this long from the call, so all of it ends inside the status route's maxDuration (60 s). */
export const LANDED_FILL_DEADLINE_MS = 40_000;

export async function importLandedFills(
  service: SupabaseClient,
  o: {
    authority: string;
    signature: string;
    baseUrl: string;
    waits?: readonly number[];
    sleep?: (ms: number) => Promise<void>;
    importer?: typeof importPerpsFills;
    clock?: () => number;
  },
): Promise<{ found: boolean; attempts: number }> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const importer = o.importer ?? importPerpsFills;
  const clock = o.clock ?? Date.now;
  const deadline = clock() + LANDED_FILL_DEADLINE_MS;
  let attempts = 0;
  for (const wait of o.waits ?? LANDED_FILL_WAITS_MS) {
    if (wait > 0) await sleep(wait);
    const left = deadline - clock();
    if (left <= 1_000) break;
    attempts++;
    try {
      await importer(service, { baseUrl: o.baseUrl, authority: o.authority, maxWallets: 1, maxPages: 1, budgetMs: Math.min(12_000, left), clock });
      const { data } = await service.from("perps_fills").select("fill_id").eq("signature", o.signature).limit(1);
      if (Array.isArray(data) && data.length > 0) return { found: true, attempts };
      // Known gap: a wallet whose backfill is unfinished (more than one page of history in its window) reads its next OLDER
      // page here, not the newest; its new fill then comes with the cron's poll after the backfill.
    } catch {
      /* the next attempt, or the cron, reads it again */
    }
  }
  return { found: false, attempts };
}
