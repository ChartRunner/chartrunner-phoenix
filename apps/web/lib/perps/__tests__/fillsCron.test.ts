import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ rpc: vi.fn(), configured: true, alert: vi.fn() }));
vi.mock("@/app/api/runs/service", () => ({ serviceClient: () => (h.configured ? { rpc: h.rpc } : null) }));
vi.mock("@/lib/report", () => ({ reportAlert: h.alert, reportException: vi.fn() }));
vi.mock("@/lib/env", () => ({ supabaseConfigured: () => h.configured, publicEnv: {} }));

import { VenueBusy } from "@/lib/venue/errors";
import { importPacer } from "@/lib/venue/phoenixPacer";
import { GET, POST } from "@/app/api/cron/perps-fills/route";
// The real recorded answer (lib/perps/__tests__/fixtures/trades_v2.json, 2026-11-08).
import fixture from "./fixtures/trades_v2.json";

const SECRET = "cron-secret-for-tests-only";
const call = (headers: Record<string, string> = { authorization: `Bearer ${SECRET}` }) => GET(new Request("https://app.example/api/cron/perps-fills", { headers }));

beforeEach(() => {
  vi.stubEnv("CRON_SECRET", SECRET);
  h.configured = true;
  h.rpc.mockReset();
  h.alert.mockReset();
  h.rpc.mockResolvedValue({ data: [], error: null });
});
afterEach(() => vi.unstubAllEnvs());

describe("GET /api/cron/perps-fills", () => {
  it("is 503 without a configured secret and 401 without the right one, and calls nothing", async () => {
    vi.stubEnv("CRON_SECRET", "");
    expect((await call()).status).toBe(503);
    vi.stubEnv("CRON_SECRET", SECRET);
    expect((await call({})).status).toBe(401);
    expect((await call({ authorization: "Bearer wrong-secret-of-same-length!!" })).status).toBe(401);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it("is 503 without a database", async () => {
    h.configured = false;
    expect((await call()).status).toBe(503);
  });

  it("with nothing queued it answers an empty summary and makes no Phoenix call", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ wallets: 0, fills: 0, duplicates: 0, dropped: 0, refusedPages: 0, degraded: false, degradedWallets: 0, degradedStreakMax: 0, emptyPages: 0, unknownValues: [], more: 0, errors: 0, badRequests: 0, busy: false, outOfTime: false, paced: false });
    expect(h.rpc).toHaveBeenCalledWith("perps_fill_queue", { p_limit: 8, p_pda_index: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("an unreadable queue is a 500 without details, and POST is accepted too", async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: "secret detail" } });
    const res = await POST(new Request("https://app.example/api/cron/perps-fills", { method: "POST", headers: { authorization: `Bearer ${SECRET}` } }));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("secret detail");
  });

  it("a paced stop has its own quiet alert, not the out-of-time one", async () => {
    const take = vi.spyOn(importPacer, "take").mockRejectedValue(new VenueBusy("market data busy (paced)", 1_000));
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    h.rpc.mockImplementation(async (fn: string) => (fn === "perps_fill_queue" ? { data: [{ authority: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", trader_pda_index: 0, user_id: null, prev_cursor: "p0", next_cursor: null, backfill_done: true, floor_at: "2026-11-01T00:00:00Z" }], error: null } : { data: null, error: null }));
    const body = await (await call()).json();
    expect(body).toMatchObject({ paced: true, outOfTime: false, errors: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
    const keys = h.alert.mock.calls.map((c) => c[0]);
    expect(keys).toEqual(["perps-fills-paced"]);
    expect(h.alert.mock.calls[0]![1]).toContain("yielded Phoenix turns to user traffic");
    expect(h.alert.mock.calls[0]![2]).toBe("warning");
    take.mockRestore();
    fetchSpy.mockRestore();
  });

  describe("refused pages alert, and move no cursor", () => {
    const AUTH = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
    const queue = [{ authority: AUTH, trader_pda_index: 0, user_id: null, prev_cursor: "p0", next_cursor: null, backfill_done: true, floor_at: "2026-11-01T00:00:00Z" }];
    const answer = (data: unknown[]) => vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ...fixture, data }), { status: 200 }));
    const imports = () => h.rpc.mock.calls.filter((c) => c[0] === "perps_fills_import");
    let streak = 0; // the cursor row's degraded_runs, as perps_fills_degraded returns it
    beforeEach(() => {
      streak = 0;
      h.rpc.mockImplementation(async (fn: string) =>
        fn === "perps_fill_queue" ? { data: queue, error: null } : fn === "perps_fills_degraded" ? { data: ++streak, error: null } : { data: { inserted: 5, duplicate: 0, rejected: 0 }, error: null });
    });
    afterEach(() => vi.restoreAllMocks());

    for (const [name, data] of [
      ["partly", [fixture.data[0], { ...fixture.data[1], tradeType: "twap" }]],
      ["fully", fixture.data.map((r) => ({ ...r, tradeType: "twap" }))],
    ] as const) {
      it(`a ${name} dropped page: nothing written, the dropped rows and the unknown value are alerted`, async () => {
        answer([...data]);
        const res = await call();
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ dropped: name === "partly" ? 1 : 5, refusedPages: 1, unknownValues: ['tradeType="twap"'] });
        expect(imports()).toHaveLength(0);
        const keys = h.alert.mock.calls.map((c) => c[0]);
        expect(keys).toEqual(expect.arrayContaining(["perps-fills-dropped", "perps-fills-unknown-value"]));
        expect(h.alert.mock.calls.find((c) => c[0] === "perps-fills-unknown-value")![1]).toContain('tradeType="twap"');
        expect(h.alert.mock.calls.find((c) => c[0] === "perps-fills-dropped")![2]).toBe("error");
      });
    }

    it("a degraded page (no slot) is a warning at first and an error from the third consecutive run of that wallet", async () => {
      const degradedPage = fixture.data.map(({ slot: _s, ...r }) => r);
      for (const runNo of [1, 2, 3]) {
        h.alert.mockReset();
        answer(degradedPage);
        const body = await (await call()).json();
        expect(body).toMatchObject({ degraded: false, degradedWallets: 1, degradedStreakMax: runNo, dropped: 5, refusedPages: 1 });
        expect(imports()).toHaveLength(0);
        const dropped = h.alert.mock.calls.find((c) => c[0] === "perps-fills-dropped")!;
        expect(dropped[1]).toContain("degraded");
        expect(dropped[2]).toBe("warning");
        const persistent = h.alert.mock.calls.find((c) => c[0] === "perps-fills-degraded-persistent");
        if (runNo < 3) expect(persistent).toBeUndefined();
        else {
          expect(persistent![2]).toBe("error");
          expect(persistent![1]).not.toContain(AUTH); // no wallet in an alert
        }
      }
    });

    it("an empty page that says hasMore is alerted as an error and nothing is written", async () => {
      answer([]);
      const body = await (await call()).json();
      expect(body).toMatchObject({ emptyPages: 1, dropped: 0 });
      expect(imports()).toHaveLength(0);
      expect(h.alert.mock.calls.find((c) => c[0] === "perps-fills-empty-page")![2]).toBe("error");
    });

    it("a clean real page is stored and raises no alert", async () => {
      answer(fixture.data);
      const body = await (await call()).json();
      expect(body).toMatchObject({ dropped: 0, fills: 5 });
      expect(imports()).toHaveLength(1);
      expect(h.alert).not.toHaveBeenCalled();
    });
  });
});
