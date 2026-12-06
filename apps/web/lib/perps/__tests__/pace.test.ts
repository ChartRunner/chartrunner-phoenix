import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Pacer, createLanes } from "@/lib/venue/pacer";

// The real-perps client takes its turn from its OWN lane of the instance's Phoenix pace (lib/venue/phoenixPacer.ts), under
// the one ceiling it shares with the battles' market data. With the production numbers on a simulated clock: real perps
// requests go through, at once, while battle traffic saturates its lane; a refused turn never reaches Phoenix.

const h = vi.hoisted(() => ({
  clock: 0,
  timers: [] as { until: number; wake: () => void }[],
  lanes: null as null | { perps: Pacer; battles: Pacer },
  taken: 0,
  refuse: false,
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/venue/phoenixPacer", async () => {
  const real = await vi.importActual<typeof import("@/lib/venue/phoenixPacer")>("@/lib/venue/phoenixPacer");
  return {
    ...real,
    perpsPacer: {
      take: async () => {
        h.taken++;
        if (h.refuse) throw new Error("market data busy (paced)");
        return h.lanes!.perps.take();
      },
    },
    phoenixPacer: { take: (p?: "high" | "low") => h.lanes!.battles.take(p) },
  };
});
vi.mock("../server", async () => ({ ...(await vi.importActual<object>("../server")), perpsConfig: () => ({ apiUrl: "https://perp-api.phoenix.trade" }) }));

import { PHX_LANES } from "@/lib/venue/phoenixPacer";
import { exchangeKeys } from "../phoenix";
import { PerpsError } from "../types";

/** Run until `p` settles, moving the simulated clock to each queued wait in order. */
async function run<T>(p: Promise<T>): Promise<T> {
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
}

beforeEach(() => {
  h.clock = 1_000_000;
  h.timers = [];
  h.taken = 0;
  h.refuse = false;
  h.lanes = createLanes({ ...PHX_LANES, clock: () => h.clock, sleep: (ms) => new Promise<void>((wake) => h.timers.push({ until: h.clock + ms, wake })) });
});
afterEach(() => vi.unstubAllGlobals());

describe("the perps client's Phoenix requests", () => {
  it("a refused turn never reaches Phoenix", async () => {
    const fn = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", fn);
    h.refuse = true;
    const err = await exchangeKeys().catch((e) => e);
    expect(err).toBeInstanceOf(PerpsError);
    expect(err).toMatchObject({ code: "upstream_error" });
    expect(fn).not.toHaveBeenCalled();
  });

  it("go through, at once, while battle traffic saturates its lane, and the two together stay under the ceiling", async () => {
    const sent: { at: number; who: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async () => {
      sent.push({ at: h.clock, who: "perps" });
      return new Response("{}", { status: 500 });
    }));
    // Battles: 20 fills' reads at once every 500 ms for 10 s (far more than the lane takes), plus low reads (marks).
    const battle = async () => {
      for (let i = 0; i < 20; i++) {
        h.clock = Math.max(h.clock, 1_000_000 + i * 500);
        const asks = Array.from({ length: 20 }, (_, k) => h.lanes!.battles.take(k % 4 === 0 ? "low" : "high").then(() => sent.push({ at: h.clock, who: "battle" })));
        await run(Promise.allSettled(asks));
        // A real-perps request in the middle of each wave of battle reads.
        const before = h.clock;
        const r = await run(exchangeKeys().then(() => "ok", (e: unknown) => (e instanceof PerpsError ? e.code : "other")));
        // upstream_error here is Phoenix's 500 from the fake, not a refusal: every request reached Phoenix (counted below).
        expect(r).toBe("upstream_error");
        expect(h.clock - before).toBeLessThanOrEqual(300);
      }
    };
    await battle();
    const perps = sent.filter((x) => x.who === "perps");
    expect(perps).toHaveLength(20);
    expect(sent.filter((x) => x.who === "battle").length).toBeGreaterThan(0);
    const busiest = Math.max(...sent.map((x) => sent.filter((y) => y.at >= x.at && y.at < x.at + 1_000).length));
    expect(busiest).toBeLessThanOrEqual(5);
  });

  it("saturated battle traffic, guaranteed low reads included, never pushes a perps request past its 3 s bound", async () => {
    const t0 = h.clock;
    const perpsWaits: number[] = [];
    let perpsRefused = 0;
    let battleSent = 0;
    const at = (t: number, fn: () => Promise<unknown>) => new Promise<void>((done) => h.timers.push({ until: t, wake: () => void fn().finally(done) }));
    const jobs: Promise<void>[] = [];
    // 20 s: every 100 ms, three battle reads (one high, two low on rotating markets: the low ones become guaranteed every
    // 10 s per market and may book turns seconds ahead), far past the battles lane's pace; every second, one perps take.
    for (let i = 0; i < 200; i++) {
      const key = ["SOL", "BTC", "ETH"][i % 3]!;
      for (const p of ["high", "low", "low"] as const) jobs.push(at(t0 + i * 100, () => h.lanes!.battles.take(p, key).then(() => battleSent++, () => undefined)));
      if (i % 10 === 0) {
        jobs.push(
          at(t0 + i * 100, async () => {
            const asked = h.clock;
            try {
              await h.lanes!.perps.take();
              perpsWaits.push(h.clock - asked);
            } catch {
              perpsRefused++;
            }
          }),
        );
      }
    }
    await run(Promise.all(jobs));
    expect(perpsRefused).toBe(0);
    expect(perpsWaits).toHaveLength(20);
    expect(Math.max(...perpsWaits)).toBeLessThanOrEqual(3_000);
    expect(battleSent).toBeGreaterThan(20);
  });
});
