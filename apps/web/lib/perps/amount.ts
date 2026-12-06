import { PerpsError } from "./types";

export const USDC_DECIMALS = 6;

/** "12.5" -> 12_500_000n. At most 9 whole digits and 6 decimals, strictly positive. Pure: shared by the server and the UI. */
export function usdcToRaw(text: string, what = "amount"): bigint {
  if (!/^[0-9]{1,9}(\.[0-9]{1,6})?$/.test(text)) throw new PerpsError("invalid_request", `invalid ${what}`);
  const [whole = "0", frac = ""] = text.split(".");
  const raw = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(USDC_DECIMALS, "0"));
  if (raw <= 0n) throw new PerpsError("invalid_request", `invalid ${what}`);
  return raw;
}

/** Raw micro-USDC (decimal string or bigint) -> a number of dollars, for display. */
export const rawToUsd = (raw: string | bigint): number => Number(raw) / 10 ** USDC_DECIMALS;
