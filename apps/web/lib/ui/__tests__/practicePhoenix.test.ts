import { describe, expect, it } from "vitest";
import { practiceOnPhoenix, stripVenueOf } from "../practicePhoenix";

const base = { enabled: true, practiceOn: true, realMode: false, notCup: true, ownVenue: false, spot: false, rh: false, symbol: "SOLUSDT" };

describe("practiceOnPhoenix", () => {
  it("Practice on SOL, BTC and ETH reads Phoenix", () => {
    for (const symbol of ["SOLUSDT", "BTCUSDT", "ETHUSDT"]) expect(practiceOnPhoenix({ ...base, symbol })).toBe(true);
  });
  it("a market Phoenix does not list stays on its venue", () => {
    expect(practiceOnPhoenix({ ...base, symbol: "DOGEUSDT" })).toBe(false);
    expect(practiceOnPhoenix({ ...base, symbol: "HYPEUSDT" })).toBe(false);
  });
  it("off by switch, outside Practice, in REAL, in cups and battles, on hl:/sol:/rh: and spot charts", () => {
    expect(practiceOnPhoenix({ ...base, enabled: false })).toBe(false);
    expect(practiceOnPhoenix({ ...base, practiceOn: false })).toBe(false);
    expect(practiceOnPhoenix({ ...base, realMode: true })).toBe(false);
    expect(practiceOnPhoenix({ ...base, notCup: false })).toBe(false);
    expect(practiceOnPhoenix({ ...base, ownVenue: true })).toBe(false);
    expect(practiceOnPhoenix({ ...base, spot: true })).toBe(false);
    expect(practiceOnPhoenix({ ...base, rh: true })).toBe(false);
  });
});

describe("stripVenueOf", () => {
  it("quotes Phoenix's markets from Phoenix while the switch is on, everything else from its own venue", () => {
    expect(stripVenueOf("BTCUSDT", true)).toBe("phoenix");
    expect(stripVenueOf("SOLUSDT", true)).toBe("phoenix");
    expect(stripVenueOf("DOGEUSDT", true)).toBeUndefined();
    expect(stripVenueOf("hl:BTC", true)).toBeUndefined();
    expect(stripVenueOf("BTCUSDT", false)).toBeUndefined();
  });
});
