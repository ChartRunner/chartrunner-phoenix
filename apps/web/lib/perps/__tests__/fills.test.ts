import { describe, expect, it, vi } from "vitest";
// A REAL answer, byte for byte: GET https://perp-api.phoenix.trade/v1/users/<authority>/trades_v2?trader_pda_index=0&limit=5 for a
// public mainnet trader (not ours), recorded 2026-11-08. Five taker market-order fills.
import fixture from "./fixtures/trades_v2.json";
import {
  fetchFillsPage, importPerpsFills, parseFillsPage, PERPS_FILLS_DEGRADED_ESCALATE_RUNS, PERPS_FILLS_DEGRADED_WALLETS_STOP, PhoenixBadRequest, PhoenixBusy,
} from "../fills";
import { VenueBusy } from "@/lib/venue/errors";
import { createLanes, type Pacer } from "@/lib/venue/pacer";
import { importPacer, PHX_LANES, PHX_CEILING_PER_SEC, PHX_MAX_WAIT_MS } from "@/lib/venue/phoenixPacer";
import { TRADER_PDA_INDEX } from "../pins";

const AUTH = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"; // well-formed address, nobody's wallet
type Row = Record<string, unknown>;
const body = () => JSON.parse(JSON.stringify(fixture)) as { data: Row[]; prevCursor: string; nextCursor: string; hasMore: boolean };
const page = (data: unknown[], extra: Record<string, unknown> = {}) => ({ ...body(), data, ...extra });
const row = (i: number, time: string, extra: Row = {}): Row => ({ ...body().data[0]!, fillId: `00000000-0000-3000-8000-${String(i).padStart(12, "0")}`, timestamp: time, ...extra });
/** A maker fill of a resting limit order: the real row with the limit-order fields changed (no real maker row was recorded). */
const maker = (extra: Row = {}) => ({ ...body().data[0]!, liquidity: "maker", tradeType: "limit", instructionType: "PlaceLimitOrder", orderSequenceNumber: 4711, ...extra });
const b64 = (s: string) => Buffer.from(s, "base64").toString("utf8");

describe("parseFillsPage on the recorded answer", () => {
  it("takes every real row exactly: decimals stay strings, signs stay on the deltas, market orders have no sequence number", () => {
    const p = parseFillsPage(body(), AUTH);
    expect(p).toMatchObject({ dropped: 0, degraded: 0, unknown: [], hasMore: true, nextCursor: fixture.nextCursor, prevCursor: fixture.prevCursor });
    expect(p.fills).toHaveLength(5);
    expect(p.fills[0]).toEqual({
      fill_id: "c2b2db04-e8d6-3ef9-9394-3600b25fe62b", authority: AUTH, trader_pda_index: 0, subaccount_index: 0, market: "kSHIB",
      signature: "57Q2Rq7KXaP7heigB4QiWPZJSEL8pBizjDFKKJCtS1wcuWF2ogq8v1DbrR5ckTE2zL4J95c6WntEHoNDsty5oWpe",
      slot: 466908764, slot_index: 214, event_index: 3, price: "0.004477", base_lots_delta: "400", quote_lots_delta: "-1.7872", fees: "0",
      realized_pnl_usd: "-0.0036", liquidity: "taker", trade_type: "market", instruction_type: "PlaceMarketOrder", order_sequence_number: null,
      time: Date.parse("2026-11-08T12:05:40Z"),
    });
    for (const f of p.fills) expect(f).toMatchObject({ order_sequence_number: null, trade_type: "market", liquidity: "taker" });
  });

  it("units: |quote delta| = |base delta| * price within 0.3 % on every row, so quote is USD notional and base is human units", () => {
    const p = parseFillsPage(body(), AUTH);
    for (const f of p.fills) {
      const quote = Math.abs(Number(f.quote_lots_delta));
      const notional = Math.abs(Number(f.base_lots_delta)) * Number(f.price);
      expect(Math.abs(quote - notional) / notional).toBeLessThan(0.003);
      // and opposite signs: buying base spends quote
      expect(Math.sign(Number(f.base_lots_delta))).toBe(-Math.sign(Number(f.quote_lots_delta)));
    }
  });

  it("cursors: prevCursor points to NEWER fills (at the page's newest), nextCursor to OLDER ones (at its oldest)", () => {
    const p = parseFillsPage(body(), AUTH);
    const prev = b64(p.prevCursor!).split(",");
    const next = b64(p.nextCursor!).split(",");
    expect(prev[0]).toBe("newer");
    expect(next[0]).toBe("older");
    const newest = p.fills.reduce((a, f) => (f.slot > a.slot ? f : a));
    const oldest = p.fills.reduce((a, f) => (f.slot < a.slot ? f : a));
    expect(prev.slice(1).map(Number)).toEqual([newest.time, newest.slot, newest.slot_index, newest.event_index]);
    expect(next.slice(1).map(Number)).toEqual([oldest.time, oldest.slot, oldest.slot_index, oldest.event_index]);
    expect(newest.time).toBeGreaterThan(oldest.time);
  });
});

describe("parseFillsPage refusals", () => {
  it("a maker fill of a limit order keeps its order sequence number (number or decimal string)", () => {
    expect(parseFillsPage(page([maker()]), AUTH).fills[0]).toMatchObject({ liquidity: "maker", trade_type: "limit", order_sequence_number: "4711" });
    expect(parseFillsPage(page([maker({ orderSequenceNumber: "18446744073709551615" })]), AUTH).fills[0]!.order_sequence_number).toBe("18446744073709551615");
  });

  it("counts malformed rows as dropped and accepts exactly what the table accepts", () => {
    const good = body().data[0]!;
    const bad = [
      { ...good, fillId: null },
      { ...good, fillId: "not-a-uuid" },
      { ...good, signature: "0OIl" + "5".repeat(84) }, // not base58
      { ...good, signature: "5".repeat(10) },
      { ...good, signature: undefined }, // the key is always present in a real answer
      { ...good, marketSymbol: "SOL PERP" },
      { ...good, price: "-1" },
      { ...good, price: "1e3" },
      { ...good, price: "1000000000000000000000000" }, // beyond what the table accepts (1e12)
      { ...good, virtualQuoteLotsDelta: "-9999999999999999999999999999" },
      { ...good, baseLotsDelta: 5 },
      { ...good, timestamp: "yesterday" },
      { ...good, slot: -1 },
      { ...good, eventIndex: 1.5 },
      { ...good, orderSequenceNumber: "12a" },
      { ...good, orderSequenceNumber: undefined },
    ];
    expect(parseFillsPage(page(bad), AUTH)).toMatchObject({ fills: [], dropped: bad.length, degraded: 0, unknown: [] });
    // A fill of another trader PDA than the one asked for is not stored under this cursor.
    expect(parseFillsPage(page([{ ...good, traderPdaIndex: 1 }]), AUTH, 0)).toMatchObject({ fills: [], dropped: 1 });
    expect(parseFillsPage(page([{ ...good, traderPdaIndex: 1 }]), AUTH, 1).fills).toHaveLength(1);
  });

  it("an unknown enum value is dropped AND named, never silently skipped", () => {
    const good = body().data[0]!;
    const p = parseFillsPage(page([good, { ...good, tradeType: "twap" }, { ...good, liquidity: "both" }, { ...good, tradeType: "twap" }]), AUTH);
    expect(p).toMatchObject({ dropped: 3, degraded: 0 });
    expect(p.unknown.sort()).toEqual(['liquidity="both"', 'tradeType="twap"']);
  });

  it("a row without slot is Phoenix's degraded answer: dropped and counted as degraded", () => {
    const good = body().data[0]!;
    const { slot: _slot, ...noSlot } = good;
    const p = parseFillsPage(page([good, noSlot, { ...good, slot: null }]), AUTH);
    expect(p).toMatchObject({ dropped: 2, degraded: 2 });
    expect(parseFillsPage(page(["junk", null]), AUTH)).toMatchObject({ dropped: 2, degraded: 2 }); // no slot either
  });

  it("throws on a broken envelope or cursor instead of guessing", () => {
    expect(() => parseFillsPage({}, AUTH)).toThrow();
    expect(() => parseFillsPage({ data: [], hasMore: "yes" }, AUTH)).toThrow();
    expect(() => parseFillsPage({ data: [], hasMore: false, nextCursor: 5 }, AUTH)).toThrow();
    expect(parseFillsPage({ data: [], hasMore: false }, AUTH)).toEqual({ fills: [], dropped: 0, degraded: 0, unknown: [], hasMore: false, nextCursor: null, prevCursor: null });
  });
});

const reply = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const seq = (...answers: Response[]) => {
  let i = 0;
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => answers[i++] ?? reply({ data: [], hasMore: false })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
};

describe("fetchFillsPage", () => {
  it("builds exactly /v1/users/{authority}/trades_v2?trader_pda_index=N&limit=1000[&cursor=], no credentials", async () => {
    // Phoenix answers 400 "trader_pda_index is required for user trades_v2" without the index (verified live 2026-11-08).
    const f = seq(reply(body()), reply(body()));
    await fetchFillsPage("https://phoenix.test", AUTH, 0, null, f);
    await fetchFillsPage("https://phoenix.test", AUTH, 0, "400000001,3", f);
    const [first, init] = f.mock.calls[0]!;
    const url = new URL(String(first));
    expect(`${url.origin}${url.pathname}`).toBe(`https://phoenix.test/v1/users/${AUTH}/trades_v2`);
    expect([...url.searchParams.entries()]).toEqual([["trader_pda_index", "0"], ["limit", "1000"]]);
    expect(String(f.mock.calls[1]![0])).toBe(`https://phoenix.test/v1/users/${AUTH}/trades_v2?trader_pda_index=0&limit=1000&cursor=400000001%2C3`);
    expect(JSON.stringify(init)).not.toMatch(/authorization/i);
  });

  it("the index is the one registration uses (a single shared constant)", async () => {
    expect(TRADER_PDA_INDEX).toBe(0);
    const f = seq(reply(body()));
    await fetchFillsPage("https://phoenix.test", AUTH, TRADER_PDA_INDEX, null, f);
    expect(new URL(String(f.mock.calls[0]![0])).searchParams.get("trader_pda_index")).toBe(String(TRADER_PDA_INDEX));
  });
  it("429 and 5xx are busy; a 4xx is a non-retryable bad request; non-JSON is an error", async () => {
    await expect(fetchFillsPage("https://p.test", AUTH, 0, null, seq(reply({}, 429)))).rejects.toBeInstanceOf(PhoenixBusy);
    await expect(fetchFillsPage("https://p.test", AUTH, 0, null, seq(reply({}, 503)))).rejects.toBeInstanceOf(PhoenixBusy);
    for (const status of [400, 401, 404]) {
      const e = await fetchFillsPage("https://p.test", AUTH, 0, null, seq(reply({ error: "trader_pda_index is required for user trades_v2" }, status))).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(PhoenixBadRequest);
      expect(e).not.toBeInstanceOf(PhoenixBusy);
    }
    await expect(fetchFillsPage("https://p.test", AUTH, 0, null, seq(new Response("<html>", { status: 200 })))).rejects.toThrow();
    const down = (async () => {
      throw new Error("net");
    }) as unknown as typeof fetch;
    await expect(fetchFillsPage("https://p.test", AUTH, 0, null, down)).rejects.toThrow("did not answer");
  });
});

type Q = { authority: string; trader_pda_index: number; user_id: string | null; prev_cursor: string | null; next_cursor: string | null; backfill_done: boolean; floor_at: string };
const queued = (over: Partial<Q> = {}): Q => ({ authority: AUTH, trader_pda_index: 0, user_id: "u1", prev_cursor: null, next_cursor: null, backfill_done: false, floor_at: "2026-11-01T00:00:00Z", ...over });
function fakeService(queue: Q[], importResult: unknown = { inserted: 1, duplicate: 0, rejected: 0 }, degradedRuns: Record<string, number> = {}) {
  const rpc = vi.fn(async (fn: string, args?: Record<string, unknown>) => {
    if (fn === "perps_fill_queue") return { data: queue, error: null };
    if (fn === "perps_fills_import") return { data: importResult, error: null };
    if (fn === "perps_fills_degraded") {
      const a = String(args?.p_authority);
      degradedRuns[a] = (degradedRuns[a] ?? 0) + 1; // the cursor row's consecutive count, as the database keeps it
      return { data: degradedRuns[a], error: null };
    }
    return { data: null, error: null };
  });
  const imports = () => rpc.mock.calls.filter((c) => c[0] === "perps_fills_import").map((c) => c[1] as Record<string, unknown>);
  return { service: { rpc } as never, rpc, imports };
}
const BASE = "https://phoenix.test";
/** The importer with its turn from the pace made instant (the pace itself is tested below against the production lanes on a simulated clock). */
const run = (service: Parameters<typeof importPerpsFills>[0], opts: Parameters<typeof importPerpsFills>[1]) => importPerpsFills(service, { pacer: { take: async () => {} }, ...opts });

/** The production lanes on a simulated clock: a wait moves the clock to its timer, nothing really sleeps. */
function simLanes(start = 1_000_000) {
  const h = { clock: start, timers: [] as { until: number; wake: () => void }[] };
  const lanes = createLanes({ ...PHX_LANES, clock: () => h.clock, sleep: (ms) => new Promise<void>((wake) => h.timers.push({ until: h.clock + ms, wake })) });
  const run = async <T>(p: Promise<T>): Promise<T> => {
    let done = false;
    void p.then(() => (done = true), () => (done = true));
    for (;;) {
      await new Promise<void>((r) => setImmediate(r));
      if (done) return p;
      h.timers.sort((a, b) => a.until - b.until);
      const t = h.timers.shift();
      if (!t) throw new Error("stuck");
      h.clock = Math.max(h.clock, t.until);
      t.wake();
    }
  };
  return { h, lanes, run };
}
const busiest = (sent: readonly number[]) => Math.max(0, ...sent.map((t) => sent.filter((x) => x >= t && x < t + 1_000).length));

describe("importPerpsFills", () => {
  it("backfills newest to older, stops at the floor, and ends the backfill", async () => {
    const { service, imports } = fakeService([queued()]);
    const f = seq(
      reply(page([row(1, "2026-11-06T00:00:00Z")], { hasMore: true, nextCursor: "n1", prevCursor: "p1" })),
      reply(page([row(2, "2026-10-30T00:00:00Z")], { hasMore: true, nextCursor: "n2", prevCursor: "p2" })), // older than the floor
    );
    const out = await run(service, { baseUrl: BASE, fetchImpl: f });
    expect(out).toMatchObject({ wallets: 1, fills: 2, errors: 0, busy: false, more: 0 });
    expect(f.mock.calls[1]![0]).toContain("cursor=n1");
    expect(imports().map((a) => [a.p_mode, a.p_prev, a.p_next, a.p_done])).toEqual([
      ["backfill", "p1", "n1", false],
      ["backfill", "p2", "n2", true],
    ]);
  });

  it("caps the pages per wallet and resumes from the stored cursor next run", async () => {
    const { service } = fakeService([queued({ next_cursor: "resume" })]);
    const f = seq(...[1, 2, 3].map((i) => reply(page([row(i, "2026-11-06T00:00:00Z")], { hasMore: true, nextCursor: `n${i}` }))));
    const out = await run(service, { baseUrl: BASE, fetchImpl: f, maxPages: 2 });
    expect(out.more).toBe(1);
    expect(f).toHaveBeenCalledTimes(2);
    expect(f.mock.calls[0]![0]).toContain("cursor=resume");
  });

  it("poll mode pages only toward NEWER items: from the stored prevCursor, each answer's prevCursor is the next request, stored page by page", async () => {
    const { service, imports } = fakeService([queued({ backfill_done: true, prev_cursor: "old" })]);
    const f = seq(
      reply(page([row(2, "2026-11-06T00:00:00Z")], { hasMore: true, nextCursor: "OLDER-1", prevCursor: "p1" })),
      reply(page([row(3, "2026-11-07T00:00:00Z")], { hasMore: false, nextCursor: "OLDER-2", prevCursor: "p2" })),
    );
    const out = await run(service, { baseUrl: BASE, fetchImpl: f });
    expect(f).toHaveBeenCalledTimes(2);
    const cursors = f.mock.calls.map((c) => new URL(String(c[0])).searchParams.get("cursor"));
    expect(cursors).toEqual(["old", "p1"]); // never an nextCursor (older) in poll mode
    expect(imports().map((a) => [a.p_mode, a.p_prev, a.p_next])).toEqual([["poll", "p1", null], ["poll", "p2", null]]);
    expect(out).toMatchObject({ more: 0, fills: 2 });
  });

  it("poll mode hitting its page cap keeps what it stored: the cursor advanced per page, the next run resumes there", async () => {
    const { service, imports } = fakeService([queued({ backfill_done: true, prev_cursor: "old" })]);
    const g = seq(...[1, 2, 3].map((i) => reply(page([row(i, "2026-11-07T00:00:00Z")], { hasMore: true, nextCursor: `n${i}`, prevCursor: `p${i}` }))));
    const out = await run(service, { baseUrl: BASE, fetchImpl: g, maxPages: 2 });
    expect(out.more).toBe(1);
    expect(g).toHaveBeenCalledTimes(2);
    expect(imports().map((a) => a.p_prev)).toEqual(["p1", "p2"]);
  });

  it("a poll without any cursor reads one page and stops (older items belong to the backfill)", async () => {
    const { service, imports } = fakeService([queued({ backfill_done: true, prev_cursor: null })]);
    const g = seq(reply(page([row(1, "2026-11-07T00:00:00Z")], { hasMore: true, nextCursor: "n1", prevCursor: "p1" })), reply(page([])));
    await run(service, { baseUrl: BASE, fetchImpl: g });
    expect(g).toHaveBeenCalledTimes(1);
    expect(new URL(String(g.mock.calls[0]![0])).searchParams.has("cursor")).toBe(false);
    expect(imports()).toHaveLength(1);
  });

  it("backfill mode with hasMore follows nextCursor (older) from the stored cursor", async () => {
    const { service, imports } = fakeService([queued({ next_cursor: "resume" })]);
    const f = seq(
      reply(page([row(1, "2026-11-06T00:00:00Z")], { hasMore: true, nextCursor: "n1", prevCursor: "NEWER" })),
      reply(page([row(2, "2026-11-05T00:00:00Z")], { hasMore: false, nextCursor: null })),
    );
    await run(service, { baseUrl: BASE, fetchImpl: f });
    expect(f.mock.calls.map((c) => new URL(String(c[0])).searchParams.get("cursor"))).toEqual(["resume", "n1"]);
    expect(imports().map((a) => a.p_mode)).toEqual(["backfill", "backfill"]);
  });

  it("stops starting requests once the time budget is spent, and says so", async () => {
    let now = 0;
    const { service } = fakeService([queued(), queued({ authority: "11111111111111111111111111111112" })]);
    const f = vi.fn(async () => {
      now += 30_000; // each request is slow
      return new Response(JSON.stringify(page([row(1, "2026-11-06T00:00:00Z")], { hasMore: true, nextCursor: "n" })), { status: 200 });
    }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    const out = await run(service, { baseUrl: BASE, fetchImpl: f, budgetMs: 40_000, clock: () => now });
    expect(f).toHaveBeenCalledTimes(2); // at 0 s and at 30 s; the third would start at 60 s
    expect(out).toMatchObject({ outOfTime: true, busy: false, errors: 0 });
  });

  it("takes a turn from the pacer before EVERY request, and a request never starts before its turn", async () => {
    const { h, lanes, run: sim } = simLanes();
    const starts: number[] = [];
    const { service } = fakeService([queued(), queued({ authority: "11111111111111111111111111111112" })]);
    const f = vi.fn(async () => {
      starts.push(h.clock);
      return reply(page([row(starts.length, "2026-11-06T00:00:00Z")], { hasMore: true, nextCursor: `n${starts.length}` }));
    }) as unknown as typeof fetch;
    const takes = vi.spyOn(lanes.import, "take");
    await sim(importPerpsFills(service, { baseUrl: BASE, fetchImpl: f, maxPages: 2, clock: () => h.clock, pacer: lanes.import }));
    expect(starts).toHaveLength(4);
    expect(takes).toHaveBeenCalledTimes(4);
    // The import lane is 1.5/s without burst: the requests are 667 ms apart, no extra spacing of the importer's own.
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeCloseTo(1000 / 1.5, 5);
  });

  it("the importer's requests count toward the shared ceiling: with battles and perps traffic running, no 1 s window holds more than 5", async () => {
    const { h, lanes, run: sim } = simLanes();
    const sent: number[] = [];
    const wallets = Array.from({ length: 8 }, (_, i) => queued({ authority: `1111111111111111111111111111111${i}` }));
    const f = vi.fn(async () => {
      sent.push(h.clock);
      return reply(page([row(sent.length, "2026-11-06T00:00:00Z")], { hasMore: true, nextCursor: `n${sent.length}` }));
    }) as unknown as typeof fetch;
    const t0 = h.clock;
    const other = Array.from({ length: 60 }, (_, i) =>
      new Promise<void>((done) => h.timers.push({ until: t0 + i * 100, wake: () => void (i % 3 === 0 ? lanes.perps : lanes.battles).take().then(() => sent.push(h.clock), () => undefined).finally(done) })),
    );
    const imp = importPerpsFills(fakeService(wallets).service, { baseUrl: BASE, fetchImpl: f, maxPages: 2, clock: () => h.clock, pacer: lanes.import });
    const [out] = await sim(Promise.all([imp, ...other]));
    expect(busiest(sent)).toBeLessThanOrEqual(PHX_CEILING_PER_SEC);
    // Simulated and deterministic. The importer got 2 turns (its fetches are in `sent`, counted with the rest) and then yielded:
    // the ceiling was held by the other lanes, so its next turn was over its 1 s bound (paced, nothing lost). The other lanes sent 35.
    expect(f).toHaveBeenCalledTimes(2);
    expect(out).toMatchObject({ paced: true, outOfTime: false, errors: 0, fills: 2 });
    expect(sent.length).toBe(37);
  });

  it("under load a user-priority request gets its slot first, and the import is the one refused", async () => {
    const { h, lanes, run: sim } = simLanes();
    // The importer alone: its lane never exceeds 3 of the 5 places of a window (two are left for the others).
    const imp: number[] = [];
    await sim(Promise.allSettled(Array.from({ length: 30 }, () => lanes.import.take().then(() => imp.push(h.clock)))));
    expect(busiest(imp)).toBeLessThanOrEqual(PHX_CEILING_PER_SEC - 2);
    // Saturate the instance with import asks AND battle asks at once, then a perps request and a battle fill arrive.
    const flood = Array.from({ length: 40 }, (_, i) => lanes[i % 2 ? "import" : "battles"].take().then(() => "sent", (e: unknown) => (e instanceof VenueBusy ? "busy" : "other")));
    const perps = lanes.perps.take();
    const asked = h.clock;
    await sim(perps);
    expect(h.clock - asked).toBeLessThanOrEqual(400); // served within one lane interval, not queued behind the import
    const results = await sim(Promise.all(flood));
    expect(results.filter((r, i) => i % 2 === 1 && r === "busy").length).toBeGreaterThan(0); // the import is what gives way
  });

  it("the default wiring: without an injected pacer every request takes its turn from the shared importPacer", async () => {
    const take = vi.spyOn(importPacer, "take").mockResolvedValue(undefined);
    const f = vi.fn(async () => reply(page([row(1, "2026-11-06T00:00:00Z")], { hasMore: true, nextCursor: "n" }))) as unknown as typeof fetch;
    await importPerpsFills(fakeService([queued()]).service, { baseUrl: BASE, fetchImpl: f, maxPages: 3 });
    expect(take).toHaveBeenCalledTimes(3);
    expect(f).toHaveBeenCalledTimes(3);
    take.mockRestore();
  });

  it("the import never delays a battle read past its own bound: at full import load a battle read waits under a second and none is refused", async () => {
    const { h, lanes, run: sim } = simLanes();
    const t0 = h.clock;
    const waits: number[] = [];
    let refused = 0;
    const at = (t: number, fn: () => Promise<unknown>) => new Promise<void>((done) => h.timers.push({ until: t, wake: () => void fn().finally(done) }));
    const jobs: Promise<unknown>[] = [];
    for (let i = 0; i < 60; i++) jobs.push(at(t0 + i * 100, () => lanes.import.take().catch(() => undefined))); // the import asks 10 times a second
    for (let i = 0; i < 20; i++) {
      jobs.push(at(t0 + i * 400, async () => {
        const asked = h.clock;
        try { await lanes.battles.take("high"); waits.push(h.clock - asked); } catch { refused++; }
      }));
    }
    await sim(Promise.all(jobs));
    expect(refused).toBe(0);
    expect(waits).toHaveLength(20);
    expect(Math.max(...waits)).toBeLessThan(1_000);
    expect(Math.max(...waits)).toBeLessThanOrEqual(PHX_MAX_WAIT_MS);
  });

  it("a paced stop after earlier pages of the wallet were stored keeps them: the cursor stays at the last stored page", async () => {
    let n = 0;
    const pacer: Pacer = { take: async () => { if (++n > 2) throw new VenueBusy("market data busy (paced)", 1_000); } };
    const f = vi.fn(async () => reply(page([row(n, "2026-11-06T00:00:00Z")], { hasMore: true, nextCursor: `n${n}`, prevCursor: `p${n}` }))) as unknown as typeof fetch;
    const { service, imports } = fakeService([queued(), queued({ authority: W2 })]);
    const out = await importPerpsFills(service, { baseUrl: BASE, fetchImpl: f, pacer });
    expect(f).toHaveBeenCalledTimes(2);
    expect(imports().map((a) => [a.p_next, a.p_prev])).toEqual([["n1", "p1"], ["n2", "p2"]]); // both pages stored, the last cursor is n2
    expect(out).toMatchObject({ paced: true, outOfTime: false, wallets: 1, fills: 2, errors: 0 });
  });

  it("an import turn the pace refuses (user traffic holds the ceiling) stops the run as paced, with nothing sent and nothing lost", async () => {
    const f = vi.fn() as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    const refuse: Pacer = { take: async () => { throw new VenueBusy("market data busy (paced)", 1_000); } };
    const { service, imports } = fakeService([queued(), queued({ authority: W2 })]);
    const out = await importPerpsFills(service, { baseUrl: BASE, fetchImpl: f, pacer: refuse });
    expect(f).not.toHaveBeenCalled();
    expect(imports()).toHaveLength(0);
    expect(out).toMatchObject({ paced: true, outOfTime: false, errors: 0, busy: false });
  });

  it("a turn that ends past the deadline is not used: the budget is checked after the wait too", async () => {
    let now = 0;
    const slowTurn: Pacer = { take: async () => { now += 500; } };
    const f = vi.fn() as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    const out = await importPerpsFills(fakeService([queued()]).service, { baseUrl: BASE, fetchImpl: f, budgetMs: 200, clock: () => now, pacer: slowTurn });
    expect(f).not.toHaveBeenCalled();
    expect(out.outOfTime).toBe(true);
  });

  it("a rate limit stops the run and leaves later wallets alone", async () => {
    const other = "11111111111111111111111111111112";
    const { service } = fakeService([queued(), queued({ authority: other })]);
    const out = await run(service, { baseUrl: BASE, fetchImpl: seq(reply({}, 429)) });
    expect(out).toMatchObject({ busy: true, wallets: 1, errors: 0, outOfTime: false });
  });

  it("a 400 is counted as a bad request in the summary and the next wallet still runs", async () => {
    const other = "11111111111111111111111111111112";
    const { service } = fakeService([queued(), queued({ authority: other })]);
    const f = seq(reply({ error: "trader_pda_index is required for user trades_v2" }, 400), reply(page([], { hasMore: false })));
    const out = await run(service, { baseUrl: BASE, fetchImpl: f });
    expect(out).toMatchObject({ wallets: 2, errors: 1, badRequests: 1, busy: false });
    // every request the importer made carried the index
    for (const call of f.mock.calls) expect(new URL(String(call[0])).searchParams.get("trader_pda_index")).toBe("0");
  });

  it("asks the queue for the shared index and sends it with every write", async () => {
    const { service, rpc, imports } = fakeService([queued()]);
    await run(service, { baseUrl: BASE, fetchImpl: seq(reply(page([row(1, "2026-11-06T00:00:00Z")], { hasMore: false }))) });
    expect(rpc).toHaveBeenCalledWith("perps_fill_queue", { p_limit: 8, p_pda_index: TRADER_PDA_INDEX });
    expect(imports()[0]).toMatchObject({ p_authority: AUTH, p_pda_index: 0 });
  });

  it("an error on one wallet is counted and the next wallet still runs", async () => {
    const other = "11111111111111111111111111111112";
    const { service, imports } = fakeService([queued(), queued({ authority: other })]);
    const out = await run(service, { baseUrl: BASE, fetchImpl: seq(reply({}, 404), reply(page([], { hasMore: false }))) });
    expect(out).toMatchObject({ wallets: 2, errors: 1, badRequests: 1 });
    expect(imports()).toHaveLength(1);
  });

  it("a page the TABLE partly refuses counts as dropped, stops that wallet and reads no further page", async () => {
    const { service, imports } = fakeService([queued()], { inserted: 1, duplicate: 2, rejected: 3 });
    const f = seq(reply(page([row(1, "2026-11-06T00:00:00Z")], { hasMore: true, nextCursor: "n1" })), reply(page([row(2, "2026-11-05T00:00:00Z")])));
    const out = await run(service, { baseUrl: BASE, fetchImpl: f });
    expect(out).toMatchObject({ fills: 1, duplicates: 2, dropped: 3, refusedPages: 1, errors: 0 });
    expect(f).toHaveBeenCalledTimes(1); // the in-memory cursor did not move on
    expect(imports()).toHaveLength(1);
  });

  for (const [name, rows] of [
    ["partly", [row(1, "2026-11-06T00:00:00Z"), { ...row(2, "2026-11-06T00:00:00Z"), tradeType: "twap" }]],
    ["fully", [{ ...row(1, "2026-11-06T00:00:00Z"), tradeType: "twap" }, { ...row(2, "2026-11-06T00:00:00Z"), liquidity: "both" }]],
  ] as const) {
    it(`a ${name} dropped page is not stored, moves no cursor (memory or database), stops only that wallet, and names the values`, async () => {
      const other = "11111111111111111111111111111112";
      const { service, imports } = fakeService([queued({ next_cursor: "resume" }), queued({ authority: other, backfill_done: true, prev_cursor: "p0" })]);
      const f = seq(
        reply(page([...rows], { hasMore: true, nextCursor: "n1", prevCursor: "p1" })),
        reply(page([row(9, "2026-11-07T00:00:00Z")], { hasMore: false, prevCursor: "pOther" })),
      );
      const out = await run(service, { baseUrl: BASE, fetchImpl: f });
      expect(out).toMatchObject({ wallets: 2, dropped: name === "partly" ? 1 : 2, refusedPages: 1, degraded: false, busy: false, errors: 0 });
      expect(out.unknownValues).toContain('tradeType="twap"');
      // wallet 1: one request, nothing written (the database cursor stays at "resume"), no follow-up on nextCursor
      expect(f.mock.calls.map((c) => new URL(String(c[0])).searchParams.get("cursor"))).toEqual(["resume", "p0"]);
      expect(imports().map((a) => a.p_authority)).toEqual([other]);
    });
  }

  const W2 = "11111111111111111111111111111112";
  const W3 = "So11111111111111111111111111111111111111112";
  const noSlot = (i: number) => {
    const { slot: _s, ...r } = row(i, "2026-11-06T00:00:00Z");
    return r;
  };

  it("ONE degraded wallet stops only itself (stores nothing, counted on its cursor row); the wallets after it are still read", async () => {
    // The starvation case: the degraded wallet sorts first in the queue, run after run.
    const { service, imports, rpc } = fakeService([queued({ next_cursor: "resume" }), queued({ authority: W2 }), queued({ authority: W3 })]);
    const f = seq(
      reply(page([noSlot(1), row(2, "2026-11-06T00:00:00Z")], { hasMore: true, nextCursor: "n1" })),
      reply(page([row(3, "2026-11-06T00:00:00Z")], { hasMore: false })),
      reply(page([row(4, "2026-11-06T00:00:00Z")], { hasMore: false })),
    );
    const out = await run(service, { baseUrl: BASE, fetchImpl: f });
    expect(out).toMatchObject({ wallets: 3, degraded: false, degradedWallets: 1, degradedStreakMax: 1, dropped: 1, refusedPages: 1, errors: 0, busy: false });
    expect(f).toHaveBeenCalledTimes(3);
    expect(imports().map((a) => a.p_authority)).toEqual([W2, W3]);
    expect(rpc).toHaveBeenCalledWith("perps_fills_degraded", { p_authority: AUTH, p_pda_index: 0 });
  });

  it("the degraded count is the server's consecutive count, so the cron can escalate a wallet stuck run after run", async () => {
    const runs: Record<string, number> = { [AUTH]: 2 }; // two earlier degraded runs stored on the cursor row
    const { service } = fakeService([queued(), queued({ authority: W2 })], undefined, runs);
    const f = seq(reply(page([noSlot(1)], { hasMore: true, nextCursor: "n1" })), reply(page([row(3, "2026-11-06T00:00:00Z")], { hasMore: false })));
    const out = await run(service, { baseUrl: BASE, fetchImpl: f });
    expect(out).toMatchObject({ degradedWallets: 1, degradedStreakMax: PERPS_FILLS_DEGRADED_ESCALATE_RUNS, degraded: false, wallets: 2 });
  });

  it(`${PERPS_FILLS_DEGRADED_WALLETS_STOP} degraded wallets in one run mean Phoenix is degraded: the run stops like busy`, async () => {
    expect(PERPS_FILLS_DEGRADED_WALLETS_STOP).toBe(2);
    const { service, imports } = fakeService([queued(), queued({ authority: W2 }), queued({ authority: W3 })]);
    const f = seq(reply(page([noSlot(1)], { hasMore: true })), reply(page([noSlot(2)], { hasMore: true })), reply(page([row(3, "2026-11-06T00:00:00Z")], { hasMore: false })));
    const out = await run(service, { baseUrl: BASE, fetchImpl: f });
    expect(out).toMatchObject({ wallets: 2, degraded: true, degradedWallets: 2, dropped: 2, refusedPages: 2, errors: 0 });
    expect(f).toHaveBeenCalledTimes(2);
    expect(imports()).toHaveLength(0);
  });

  it("an empty page that says hasMore is refused (no cursor to store), counted, and that wallet stops; the next one runs", async () => {
    const { service, imports } = fakeService([queued({ next_cursor: "resume" }), queued({ authority: W2, backfill_done: true, prev_cursor: "p0" })]);
    const f = seq(reply(page([], { hasMore: true, nextCursor: "nEmpty", prevCursor: "pEmpty" })), reply(page([row(1, "2026-11-07T00:00:00Z")], { hasMore: true, prevCursor: "p1" })), reply(page([], { hasMore: true, prevCursor: "p2" })));
    const out = await run(service, { baseUrl: BASE, fetchImpl: f });
    expect(out).toMatchObject({ emptyPages: 2, dropped: 0, errors: 0, wallets: 2 });
    // wallet 1: the empty backfill page was not stored and its nextCursor not followed; wallet 2: the page with fills was stored,
    // the empty poll page after it was not.
    expect(f.mock.calls.map((c) => new URL(String(c[0])).searchParams.get("cursor"))).toEqual(["resume", "p0", "p1"]);
    expect(imports().map((a) => [a.p_authority, a.p_prev])).toEqual([[W2, "p1"]]);
  });

  it("an empty page WITHOUT hasMore is the normal end: stored (ends the backfill), not counted", async () => {
    const { service, imports } = fakeService([queued()]);
    const out = await run(service, { baseUrl: BASE, fetchImpl: seq(reply(page([], { hasMore: false, nextCursor: null }))) });
    expect(out.emptyPages).toBe(0);
    expect(imports().map((a) => [a.p_mode, a.p_done])).toEqual([["backfill", true]]);
  });

  it("a database refusal is an error, not a silent skip", async () => {
    const rpc = vi.fn(async (fn: string) => (fn === "perps_fill_queue" ? { data: [queued()], error: null } : fn === "perps_fills_import" ? { data: null, error: { message: "x" } } : { data: null, error: null }));
    const out = await run({ rpc } as never, { baseUrl: BASE, fetchImpl: seq(reply(page([row(1, "2026-11-06T00:00:00Z")]))) });
    expect(out.errors).toBe(1);
  });

  it("an unreadable queue fails the run", async () => {
    const rpc = vi.fn(async () => ({ data: null, error: { message: "x" } }));
    await expect(run({ rpc } as never, { baseUrl: BASE })).rejects.toThrow();
  });
});
