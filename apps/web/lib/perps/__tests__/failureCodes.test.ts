import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FAILURE_CODES, STORED_FAILURE_CODES } from "../types";

// record() may only pass codes perps_finish stores: a code outside its whitelist would be rewritten to tx_failed by the
// database. The app's list is pinned to the LATEST migration that defines perps_finish and the perps_intents.error CHECK.

const dir = new URL("../../../../../supabase/migrations/", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
const latest = (needle: RegExp) => {
  const hit = [...files].reverse().find((f) => needle.test(readFileSync(new URL(f, dir), "utf8")));
  if (!hit) throw new Error(`no migration matches ${needle}`);
  return { file: hit, text: readFileSync(new URL(hit, dir), "utf8") };
};
const codes = (list: string) => [...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();

describe("perps failure codes", () => {
  it("are exactly perps_finish's whitelist (its latest definition)", () => {
    const { file, text } = latest(/create or replace function public\.perps_finish\(/);
    expect(file).toBe("20261204300001_perps_rebroadcast.sql");
    const fn = text.slice(text.indexOf("create or replace function public.perps_finish("));
    const m = /when p_error in \(([^)]*)\) then p_error/.exec(fn);
    expect(m).not.toBeNull();
    expect(codes(m![1]!)).toEqual([...STORED_FAILURE_CODES].sort());
  });

  it("are exactly the perps_intents.error CHECK (its latest definition)", () => {
    // The latest migration that DEFINES the constraint (a later migration may mention it in a comment).
    const { text } = latest(/add constraint perps_intents_error_check\b/);
    const m = /check \(error is null or error in \(([^)]*)\)\)/.exec(text.slice(text.indexOf("add constraint perps_intents_error_check")));
    expect(m).not.toBeNull();
    expect(codes(m![1]!)).toEqual([...STORED_FAILURE_CODES].sort());
  });

  it("returned codes are the stored ones (none inferred)", () => {
    expect([...FAILURE_CODES]).toEqual([...STORED_FAILURE_CODES]);
    expect(STORED_FAILURE_CODES).toContain("superseded");
  });
});
