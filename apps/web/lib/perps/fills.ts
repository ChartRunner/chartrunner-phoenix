import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { VenueBusy } from "@/lib/venue/errors";
import type { Pacer } from "@/lib/venue/pacer";
import { importPacer } from "@/lib/venue/phoenixPacer";
import { TRADER_PDA_INDEX } from "./pins";

// The Phoenix fills importer behind /api/cron/perps-fills. For each wallet that landed a ChartRunner perps intent it reads
// Phoenix's public trade history (GET /v1/users/{authority}/trades_v2?trader_pda_index=N: the authority is the wallet in
// perps_intents.taker; the API REQUIRES the index, a request without it is a 400, verified live 2026-11-08) and stores the fills
// through perps_fills_import(). The index is TRADER_PDA_INDEX (lib/perps/pins.ts), the one registration uses.
// NOT measured: whether one index returns the fills of ALL its subaccounts (isolated positions carry subaccountIndex); the
// OpenAPI text only says "scope results for a specific trader PDA".
//
// Measured on a real answer (__tests__/fixtures/trades_v2.json, GET .../trades_v2?trader_pda_index=0&limit=5 for a public
// mainnet trader, recorded 2026-11-08):
// - Envelope {data, prevCursor, nextCursor, hasMore}. Row fields as parsed below; timestamp is ISO with second precision; fees
//   and realizedPnl are decimal strings; orderSequenceNumber is null on market orders.
// - Units: the base delta is in human base units. The quote delta is NOT the trade's notional: it is the position's quote booking.
//   On an opening fill |quote| = |base| * price (0.3 %), but a CLOSING fill books the entry value: measured 05.12.2026 on our own
//   test wallet (claude/phoenix-fills-s0.md), close at 61.74 with quote delta 0.6094 = the short's entry at 60.94 (1.3 % off).
//   The trade's USD notional is |base| * price (fillNotional below).
// - Cursors are base64 of "newer,<ms>,<slot>,<slotIndex>,<eventIndex>" (prevCursor, at the page's newest fill) and "older,..."
//   (nextCursor, at its oldest fill): prevCursor points to NEWER fills, nextCursor to older ones.
// - Under bursts of about 6-7 requests/s Phoenix answers 200 with degraded rows that lack `slot`. Such a page is never stored
//   and is read again next run. Every request takes its turn from the instance's shared Phoenix pace (the import lane of lib/venue/phoenixPacer.ts: counted
//   against the same 5/s ceiling as the battles and real-perps traffic; it yields to them, and at full load can delay a
//   battle read by under a second because its sends count toward the battles limit of 4). The pace is PER INSTANCE: N
//   serverless instances add up. One degraded wallet stops only that
//   wallet (a wallet whose page is permanently degraded must not starve the ones queued after it); its consecutive degraded
//   runs are counted on its cursor row (perps_fills_degraded) and the cron escalates from PERPS_FILLS_DEGRADED_ESCALATE_RUNS.
//   PERPS_FILLS_DEGRADED_WALLETS_STOP degraded wallets in one run mean Phoenix itself is degraded: the run stops like a 429.
// - An EMPTY page that says hasMore is refused (the database never stores the cursor of a page without fills: what it points at
//   is not measured), so the wallet would re-read it every run: it is counted (emptyPages) and the cron alerts.
//
// Fail closed: a page with ANY row the parser cannot take (malformed, or an enum value we do not know, e.g. a new tradeType) is
// not stored and moves no cursor, in memory or in the database; that wallet stops for the run, the page is read again next run,
// and the cron route alerts (with the unknown values). The database moves a cursor only when every row of the page was accepted.
//
// Paging: a wallet is first BACKFILLED from the newest fill towards older ones (nextCursor) until the page reaches the wallet's
// floor (its first landed intent, at most 30 days) or the history ends; afterwards each run POLLS towards newer fills from the
// stored prevCursor. Every page is stored and the cursor advanced page by page, so a run that stops on its page cap or its time
// budget resumes exactly there. Storing a fill twice is a no-op (fill_id). NOT measured: that a poll answer with hasMore
// continues through prevCursor (no trader of ours with more than one page of new fills exists yet).
// A wallet is stamped as attempted by perps_fill_queue when it is handed out, so a slow or failing one cannot hold the head of
// the queue; a time budget is checked before every request so the cron ends inside its 60 s.

export const PERPS_FILLS_WALLETS_PER_RUN = 8;
export const PERPS_FILLS_PAGE_LIMIT = 1000; // the API maximum
export const PERPS_FILLS_PAGES_PER_WALLET = 5;
/** Stop starting requests after this long, so the run ends inside the route's maxDuration (60 s) even when Phoenix is slow (one request takes at most 10 s). */
export const PERPS_FILLS_BUDGET_MS = 40_000;
/** This many wallets answered with degraded pages in one run: Phoenix is degraded run-wide, the run stops like on a 429. */
export const PERPS_FILLS_DEGRADED_WALLETS_STOP = 2;
/** A wallet degraded in this many consecutive runs (counted on its cursor row) is alerted as an error, not a warning. */
export const PERPS_FILLS_DEGRADED_ESCALATE_RUNS = 3;
const TIMEOUT_MS = 10_000;

/** Phoenix asked us to wait (429) or failed server side (5xx): the run stops, the wallets rotate on their attempt stamps. */
export class PhoenixBusy extends Error {
  constructor(readonly status: number) {
    super(`phoenix busy ${status}`);
  }
}
/** Phoenix answered 200 with rows that lack `slot` for several wallets of one run: nothing is stored and the run stops, like busy. */
export class PhoenixDegraded extends Error {}
export class PhoenixError extends Error {}
/**
 * The run's time budget is spent: stop cleanly. perps_fill_queue stamped every wallet of this run when it handed them out, so the
 * wallets not reached go to the BACK of the queue with the rest and come round again when the queue cycles; their cursors are
 * untouched, so nothing is skipped, only delayed.
 */
export class BudgetSpent extends Error {}
/** Phoenix refused the request itself (400, 404, ...): retrying the same request cannot pass. Counted and alerted, not hidden. */
export class PhoenixBadRequest extends PhoenixError {
  constructor(readonly status: number) {
    super(`Phoenix answered ${status}`);
  }
}

export type PerpsFill = {
  fill_id: string;
  authority: string;
  trader_pda_index: number;
  subaccount_index: number;
  market: string;
  signature: string | null;
  slot: number;
  slot_index: number;
  event_index: number;
  /** Decimal strings, passed to numeric columns untouched (no float rounding of money). */
  price: string;
  /** Human base units, signed: > 0 is a buy. */
  base_lots_delta: string;
  /** The position's quote booking, signed (NOT the notional on a closing fill: see the header). */
  quote_lots_delta: string;
  fees: string;
  realized_pnl_usd: string;
  liquidity: "maker" | "taker";
  trade_type: "limit" | "market" | "liquidation" | "adl";
  instruction_type: string;
  /** Phoenix's sequence number of the order the fill belongs to, decimal string; null on market orders (measured). Lets a later
   * maker fill of a resting limit order (another trader's signature) be linked to the order placed through ChartRunner. */
  order_sequence_number: string | null;
  /** ms epoch */
  time: number;
};

export type FillsPage = {
  fills: PerpsFill[];
  /** Rows not taken (malformed, degraded or with an unknown enum value). A page with dropped > 0 is never stored. */
  dropped: number;
  /** Of `dropped`: rows without `slot`, Phoenix's degraded answer under load. */
  degraded: number;
  /** Enum values we do not know, as `field=value` (deduplicated), so an alert can name them. */
  unknown: string[];
  hasMore: boolean;
  nextCursor: string | null;
  prevCursor: string | null;
};

// Exactly what perps_fills accepts (CHECK constraints), so a row the parser keeps is a row the table takes.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIG = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const MARKET = /^[A-Za-z0-9-]{1,24}$/;
// At most 12 integer digits: the table refuses more (CHECK |value| <= 1e12), so an absurd value is refused here, never stored.
const DEC = /^-?[0-9]{1,12}(\.[0-9]{1,18})?$/;
const SEQ = /^[0-9]{1,30}$/;
const dec = (v: unknown): string | null => (typeof v === "string" && DEC.test(v) ? v : null);
const idx = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 2_147_483_647 ? v : null);
const TRADE_TYPES = ["limit", "market", "liquidation", "adl"] as const;
const LIQUIDITY = ["maker", "taker"] as const;
/** A value safe to put in an alert: printable, short. */
const shown = (v: unknown): string => (typeof v === "string" ? JSON.stringify(v.replace(/[^\x20-\x7e]/g, "?").slice(0, 32)) : typeof v);

/**
 * Parse one trades_v2 answer. A malformed envelope throws. Rows the parser cannot take are counted (dropped, degraded, unknown),
 * never silently skipped: the importer refuses the whole page when any row was dropped.
 */
export function parseFillsPage(raw: unknown, authority: string, pdaIndex: number = TRADER_PDA_INDEX): FillsPage {
  const o = raw as { data?: unknown; hasMore?: unknown; nextCursor?: unknown; prevCursor?: unknown } | null;
  if (!o || typeof o !== "object" || !Array.isArray(o.data) || typeof o.hasMore !== "boolean") throw new PhoenixError("Phoenix sent an unreadable fills page");
  const cursor = (v: unknown): string | null => {
    if (v === undefined || v === null) return null;
    if (typeof v === "string" && v.length > 0 && v.length <= 200) return v;
    throw new PhoenixError("Phoenix sent an unreadable cursor");
  };
  const fills: PerpsFill[] = [];
  const unknown = new Set<string>();
  let dropped = 0;
  let degraded = 0;
  for (const r of o.data) {
    const f = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
    if (f.slot === undefined || f.slot === null) {
      // Phoenix's degraded answer (seen under bursts): the row is incomplete, the page must be read again.
      dropped++;
      degraded++;
      continue;
    }
    const tradeType = TRADE_TYPES.find((t) => t === f.tradeType);
    const liquidity = LIQUIDITY.find((t) => t === f.liquidity);
    if (!tradeType) unknown.add(`tradeType=${shown(f.tradeType)}`);
    if (!liquidity) unknown.add(`liquidity=${shown(f.liquidity)}`);
    const price = dec(f.price);
    const base = dec(f.baseLotsDelta);
    const quote = dec(f.virtualQuoteLotsDelta);
    const fees = dec(f.fees);
    const pnl = dec(f.realizedPnl);
    const slot = typeof f.slot === "number" && Number.isSafeInteger(f.slot) && f.slot >= 0 ? f.slot : null;
    const slotIndex = idx(f.slotIndex);
    const eventIndex = idx(f.eventIndex);
    const pda = idx(f.traderPdaIndex);
    const sub = idx(f.subaccountIndex);
    const time = typeof f.timestamp === "string" ? Date.parse(f.timestamp) : NaN;
    const instruction = typeof f.instructionType === "string" && f.instructionType.length >= 1 && f.instructionType.length <= 80 ? f.instructionType : null;
    const signature = f.signature === null ? null : typeof f.signature === "string" && SIG.test(f.signature) ? f.signature : undefined;
    // The key is always present in a real answer (null on market orders); a number or a decimal string is accepted.
    const seq =
      f.orderSequenceNumber === null ? null
      : typeof f.orderSequenceNumber === "number" && Number.isSafeInteger(f.orderSequenceNumber) && f.orderSequenceNumber >= 0 ? String(f.orderSequenceNumber)
      : typeof f.orderSequenceNumber === "string" && SEQ.test(f.orderSequenceNumber) ? f.orderSequenceNumber
      : undefined;
    if (
      typeof f.fillId !== "string" || !UUID.test(f.fillId) || signature === undefined || typeof f.marketSymbol !== "string" || !MARKET.test(f.marketSymbol) ||
      price === null || price.startsWith("-") || base === null || quote === null || fees === null || pnl === null || slot === null || slotIndex === null ||
      eventIndex === null || pda === null || pda !== pdaIndex || sub === null || !Number.isFinite(time) || !liquidity || !tradeType || !instruction || seq === undefined
    ) {
      dropped++;
      continue;
    }
    fills.push({
      fill_id: f.fillId.toLowerCase(), authority, trader_pda_index: pda, subaccount_index: sub, market: f.marketSymbol, signature, slot,
      slot_index: slotIndex, event_index: eventIndex, price, base_lots_delta: base, quote_lots_delta: quote, fees, realized_pnl_usd: pnl,
      liquidity, trade_type: tradeType, instruction_type: instruction, order_sequence_number: seq, time,
    });
  }
  return { fills, dropped, degraded, unknown: [...unknown], hasMore: o.hasMore, nextCursor: cursor(o.nextCursor), prevCursor: cursor(o.prevCursor) };
}

export async function fetchFillsPage(baseUrl: string, authority: string, pdaIndex: number, cursor: string | null, fetchImpl: typeof fetch = fetch): Promise<FillsPage> {
  const qs = new URLSearchParams({ trader_pda_index: String(pdaIndex), limit: String(PERPS_FILLS_PAGE_LIMIT) });
  if (cursor) qs.set("cursor", cursor);
  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl}/v1/users/${encodeURIComponent(authority)}/trades_v2?${qs}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: "no-store",
    });
  } catch {
    throw new PhoenixError("Phoenix did not answer");
  }
  if (res.status === 429 || res.status >= 500) throw new PhoenixBusy(res.status);
  if (!res.ok) throw new PhoenixBadRequest(res.status);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new PhoenixError("Phoenix sent no JSON");
  }
  return parseFillsPage(body, authority, pdaIndex);
}

type QueueRow = { authority: string; trader_pda_index: number; user_id: string | null; prev_cursor: string | null; next_cursor: string | null; backfill_done: boolean; floor_at: string };

export type PerpsImportSummary = {
  wallets: number;
  /** Fills stored for the first time. */
  fills: number;
  /** Fills read again that were already stored. */
  duplicates: number;
  /** Rows the parser could not take plus rows the table refused. Any > 0 means a page was refused; the cron route alerts. */
  dropped: number;
  /** Pages refused because of `dropped` rows: not stored, no cursor moved, read again next run. */
  refusedPages: number;
  /** PERPS_FILLS_DEGRADED_WALLETS_STOP wallets got degraded pages (rows without `slot`): the run stopped like on a 429. */
  degraded: boolean;
  /** Wallets whose page was degraded this run (each stopped; the others went on). */
  degradedWallets: number;
  /** The longest run of consecutive degraded runs among those wallets (server-side count); the cron escalates from PERPS_FILLS_DEGRADED_ESCALATE_RUNS. */
  degradedStreakMax: number;
  /** Empty pages that said hasMore: refused (no cursor to store), so that wallet re-reads it every run until Phoenix answers differently. */
  emptyPages: number;
  /** Enum values we do not know (`field=value`), at most 10: the parser must learn them before those pages can be stored. */
  unknownValues: string[];
  /** Wallets whose page cap was reached with more to read. */
  more: number;
  errors: number;
  /** Of `errors`: wallets Phoenix refused with a 4xx (a request bug or a wallet it does not know): reported, the cron route alerts on it. */
  badRequests: number;
  /** Phoenix asked us to wait; the run stopped early. */
  busy: boolean;
  /** The time budget ran out before every queued wallet or page was done. */
  outOfTime: boolean;
  /** The shared Phoenix pace had no turn for the import within its wait bound (user traffic had the ceiling): the run stopped, the wallets rotate. Not an out-of-time stop. */
  paced: boolean;
};

type ImportResult = { inserted?: unknown; duplicate?: unknown; rejected?: unknown };

export async function importPerpsFills(
  service: SupabaseClient,
  opts: {
    baseUrl: string;
    fetchImpl?: typeof fetch;
    maxWallets?: number;
    maxPages?: number;
    budgetMs?: number;
    /** Time source for the budget, injectable like fetchImpl. */
    clock?: () => number;
    /** The turn-taker for every Phoenix request; the default is the import lane of the instance's shared pace. */
    pacer?: Pacer;
    /** Import this one wallet only (perps_fill_queue_one), e.g. right after its order landed (lib/perps/fillsAfterLanded.ts). */
    authority?: string;
  },
): Promise<PerpsImportSummary> {
  const out: PerpsImportSummary = {
    wallets: 0, fills: 0, duplicates: 0, dropped: 0, refusedPages: 0, degraded: false, degradedWallets: 0, degradedStreakMax: 0, emptyPages: 0, unknownValues: [], more: 0,
    errors: 0, badRequests: 0, busy: false, outOfTime: false, paced: false,
  };
  const maxPages = opts.maxPages ?? PERPS_FILLS_PAGES_PER_WALLET;
  const clock = opts.clock ?? Date.now;
  const pacer = opts.pacer ?? importPacer;
  const deadline = clock() + (opts.budgetMs ?? PERPS_FILLS_BUDGET_MS);
  /** Every request goes through here: it takes its turn from the shared pace first, and none starts after the deadline. */
  const read = async (q: QueueRow, cursor: string | null) => {
    if (clock() > deadline) throw new BudgetSpent();
    await pacer.take();
    if (clock() > deadline) throw new BudgetSpent(); // the wait for the turn used the rest of the budget
    return fetchFillsPage(opts.baseUrl, q.authority, q.trader_pda_index, cursor, opts.fetchImpl);
  };
  /**
   * True when the page may be stored. A page with any dropped row is refused whole: counted, its unknown values kept, no cursor
   * moves, the wallet stops. A degraded page is also counted on the wallet's cursor row; the run stops only when several wallets
   * are degraded. An empty page that says hasMore is refused too (there is no cursor to store; see the header).
   */
  const acceptable = async (q: QueueRow, page: FillsPage): Promise<boolean> => {
    if (page.dropped === 0) {
      if (page.fills.length > 0 || !page.hasMore) return true;
      out.emptyPages++;
      return false;
    }
    out.dropped += page.dropped;
    out.refusedPages++;
    for (const u of page.unknown) if (!out.unknownValues.includes(u) && out.unknownValues.length < 10) out.unknownValues.push(u);
    if (page.degraded > 0) {
      out.degradedWallets++;
      const { data: n, error: e } = await service.rpc("perps_fills_degraded", { p_authority: q.authority, p_pda_index: q.trader_pda_index });
      if (e) throw new PhoenixError("perps_fills_degraded refused");
      out.degradedStreakMax = Math.max(out.degradedStreakMax, typeof n === "number" ? n : 0);
      if (out.degradedWallets >= PERPS_FILLS_DEGRADED_WALLETS_STOP) throw new PhoenixDegraded("Phoenix sent degraded rows for several wallets");
    }
    return false;
  };
  const { data, error } = opts.authority
    ? await service.rpc("perps_fill_queue_one", { p_authority: opts.authority, p_pda_index: TRADER_PDA_INDEX })
    : await service.rpc("perps_fill_queue", { p_limit: opts.maxWallets ?? PERPS_FILLS_WALLETS_PER_RUN, p_pda_index: TRADER_PDA_INDEX });
  if (error) throw new Error(opts.authority ? "perps_fill_queue_one unreadable" : "perps_fill_queue unreadable");

  /** Stores a page the parser fully took. False when the table refused any row: the database then moved no cursor either. */
  const store = async (authority: string, pda: number, page: FillsPage, mode: "backfill" | "poll", prev: string | null, next: string | null, done: boolean): Promise<boolean> => {
    const { data: r, error: e } = await service.rpc("perps_fills_import", { p_authority: authority, p_pda_index: pda, p_rows: page.fills, p_mode: mode, p_prev: prev, p_next: next, p_done: done });
    if (e) throw new PhoenixError("perps_fills_import refused");
    const res = (r ?? {}) as ImportResult;
    const rejected = typeof res.rejected === "number" ? res.rejected : 0;
    out.fills += typeof res.inserted === "number" ? res.inserted : 0;
    out.duplicates += typeof res.duplicate === "number" ? res.duplicate : 0;
    if (rejected > 0) {
      out.dropped += rejected;
      out.refusedPages++;
      return false;
    }
    return true;
  };

  for (const q of (data ?? []) as QueueRow[]) {
    out.wallets++;
    const floor = Date.parse(q.floor_at);
    try {
      if (!q.backfill_done) {
        let cursor = q.next_cursor;
        for (let pages = 0; ; pages++) {
          if (pages >= maxPages) {
            out.more++;
            break;
          }
          const page = await read(q, cursor);
          if (!(await acceptable(q, page))) break; // this wallet stops; the same page is read again next run
          const oldest = page.fills.reduce((m, f) => Math.min(m, f.time), Infinity);
          const done = !page.hasMore || page.nextCursor === null || oldest < floor;
          if (!(await store(q.authority, q.trader_pda_index, page, "backfill", page.prevCursor, page.nextCursor, done))) break;
          if (done) break;
          cursor = page.nextCursor;
        }
      } else {
        // Poll toward NEWER items only: from the stored prevCursor, each answer's prevCursor is the next request. Every page is stored
        // and the cursor advanced before the next one is read. Without a cursor (nothing was ever imported) one page is read: older
        // items are the backfill's business, not the poll's.
        let cursor = q.prev_cursor;
        for (let pages = 0; ; pages++) {
          if (pages >= maxPages) {
            out.more++;
            break;
          }
          const page = await read(q, cursor);
          if (!(await acceptable(q, page))) break;
          if (!(await store(q.authority, q.trader_pda_index, page, "poll", page.prevCursor, null, false))) break;
          if (cursor === null || !page.hasMore || page.prevCursor === null) break;
          cursor = page.prevCursor;
        }
      }
    } catch (e) {
      if (e instanceof BudgetSpent) {
        out.outOfTime = true;
        break;
      }
      if (e instanceof VenueBusy) {
        out.paced = true;
        break;
      }
      if (e instanceof PhoenixBusy) {
        out.busy = true;
        break;
      }
      if (e instanceof PhoenixDegraded) {
        out.degraded = true;
        break;
      }
      out.errors++;
      if (e instanceof PhoenixBadRequest) out.badRequests++;
    }
  }
  return out;
}

export { fillNotional } from "./notional";
