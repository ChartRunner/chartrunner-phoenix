"use client";

import { useEffect } from "react";
import { marketFor } from "@/lib/market/fallback";
import { practice } from "./practice";

/**
 * Settles Phoenix's hourly funding on the practice position of `symbol` while its chart is open on Phoenix's feed
 * (lib/ui/practicePhoenix.ts). Reads Phoenix's own funding stream only ("phoenix-sim": no Binance or OKX fallback, whose
 * rates are per 8 hours): when a message announces the next period, the period that just ended is settled at the rate
 * Phoenix showed for it and the mark of that message. Hours the page was closed are not charged afterwards: there is no
 * rate on record for them, and a guess would be a made-up charge.
 */
export function usePracticeFunding(symbol: string, on: boolean): void {
  useEffect(() => {
    if (!on) return;
    let period: { rate: number; nextAt: number } | null = null;
    return marketFor("phoenix-sim").subscribeFunding(symbol, (f) => {
      if (!Number.isFinite(f.rate) || !Number.isFinite(f.nextAt) || !(f.nextAt > 0)) return;
      if (period && f.nextAt > period.nextAt && Date.now() >= period.nextAt) practice.fund(symbol, period.rate, f.mark, period.nextAt);
      period = { rate: f.rate, nextAt: f.nextAt };
    });
  }, [symbol, on]);
}
