/**
 * A Phoenix fill's USD notional: |base| x price. Not the quote delta: a closing fill books the position's entry value there
 * (measured 05.12.2026, lib/perps/fills.ts header). Client-safe (no server imports): the chart markers use it too.
 */
export function fillNotional(f: { price: string | number; base_lots_delta: string | number }): number {
  const p = Number(f.price);
  const b = Number(f.base_lots_delta);
  return Number.isFinite(p) && Number.isFinite(b) ? Math.abs(b) * p : NaN;
}
