import { describe, expect, it } from "vitest";
import { backFromSearch, currentPage, fundingHref, safeBack, wantsPhoenixFund } from "../fundingLink";

describe("safeBack", () => {
  it("keeps terminal and room pages", () => {
    expect(safeBack("/terminal?s=SOLUSDT&mode=real")).toBe("/terminal?s=SOLUSDT&mode=real");
    expect(safeBack("/terminal")).toBe("/terminal");
    expect(safeBack("/r/abc123")).toBe("/r/abc123");
  });
  it("drops anything else", () => {
    for (const bad of ["", null, undefined, "https://evil.example/terminal", "//evil.example", "/\\evil.example", "/terminalx", "/portfolio", "javascript:alert(1)", "/terminal\n/x", `/terminal?${"a".repeat(700)}`]) expect(safeBack(bad as string)).toBeNull();
  });
});

describe("fundingHref", () => {
  it("links to the funding hub, with the way back encoded", () => {
    expect(fundingHref()).toBe("/portfolio?fund=phoenix");
    expect(fundingHref("/terminal?s=SOLUSDT&mode=real")).toBe("/portfolio?fund=phoenix&back=%2Fterminal%3Fs%3DSOLUSDT%26mode%3Dreal");
  });
  it("never carries an unsafe back", () => {
    expect(fundingHref("https://evil.example")).toBe("/portfolio?fund=phoenix");
  });
  it("round-trips through the page's query", () => {
    const href = fundingHref("/terminal?s=SOLUSDT&mode=real");
    expect(backFromSearch(href.slice(href.indexOf("?")))).toBe("/terminal?s=SOLUSDT&mode=real");
  });
});

describe("currentPage", () => {
  it("joins path and query", () => {
    expect(currentPage("/terminal", "s=SOLUSDT&mode=real")).toBe("/terminal?s=SOLUSDT&mode=real");
    expect(currentPage("/terminal", "?mode=real")).toBe("/terminal?mode=real");
    expect(currentPage("/terminal", "")).toBe("/terminal");
    expect(currentPage("/terminal", "?")).toBe("/terminal");
  });
  it("is null off the trading pages or without a path", () => {
    expect(currentPage("/profile", "")).toBeNull();
    expect(currentPage(null, "")).toBeNull();
  });
});

describe("wantsPhoenixFund", () => {
  it("opens for ?fund=phoenix or #phoenix only", () => {
    expect(wantsPhoenixFund("?fund=phoenix", "")).toBe(true);
    expect(wantsPhoenixFund("", "#phoenix")).toBe(true);
    expect(wantsPhoenixFund("?fund=other", "#wallet")).toBe(false);
    expect(wantsPhoenixFund("", "")).toBe(false);
  });
});
