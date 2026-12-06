import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture } from "./harness";

vi.mock("../server", async (orig) => ({ ...(await orig<typeof import("../server")>()), perpsConfig: () => ({ apiUrl: "https://phoenix.test" }) }));

import { hourlyCandles } from "../phoenix";

// A live answer of GET /v1/candles/SOL?timeframe=1h (recorded 2026-11-08): rows carry the mark candle, volumeQuote and tradeCount too.
const LIVE = fixture("candles_SOL_1h_live") as { time: number; open: number; high: number; low: number; close: number; volume: number }[];

afterEach(() => vi.unstubAllGlobals());
const answer = (body: unknown) => vi.fn(async (..._args: unknown[]) => new Response(JSON.stringify(body), { status: 200 }));

describe("hourlyCandles", () => {
  it("reads the live answer shape into candles, oldest first, time in ms", async () => {
    const f = answer([...LIVE].reverse());
    vi.stubGlobal("fetch", f);
    const out = await hourlyCandles("SOL", 200);
    expect(String(f.mock.calls[0]![0])).toBe("https://phoenix.test/v1/candles/SOL?timeframe=1h&limit=200");
    expect(out).toHaveLength(LIVE.length);
    expect(out[0]).toEqual({ t: LIVE[0]!.time, o: LIVE[0]!.open, h: LIVE[0]!.high, l: LIVE[0]!.low, c: LIVE[0]!.close, v: LIVE[0]!.volume });
    expect(out.map((c) => c.t)).toEqual([...out.map((c) => c.t)].sort((a, b) => a - b));
    expect(out[1]!.t - out[0]!.t).toBe(3_600_000);
  });
  it("a row that does not parse fails the whole answer", async () => {
    vi.stubGlobal("fetch", answer([LIVE[0], { time: 1, open: "x" }]));
    await expect(hourlyCandles("SOL", 10)).rejects.toThrow();
  });
  it("a non-list answer or a bad request is refused", async () => {
    vi.stubGlobal("fetch", answer({ error: "x" }));
    await expect(hourlyCandles("SOL", 10)).rejects.toThrow();
    await expect(hourlyCandles("SO/L", 10)).rejects.toThrow();
    await expect(hourlyCandles("SOL", 0)).rejects.toThrow();
  });
});
