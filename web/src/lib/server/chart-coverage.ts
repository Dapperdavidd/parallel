import type { Candle } from "./data";

export interface PriceTick {
  ts: string;
  unitPriceUsd: number | null;
}

/**
 * Fill delayed candle rolls only from measurements we actually stored.
 * A missing hour stays missing; carrying the last close into it would make an
 * unobserved price look like a measured one.
 */
export function mergeRecordedCandles(
  rolled: Candle[],
  ticks: PriceTick[],
  minutes: number,
): Candle[] {
  const step = minutes * 60_000;
  // Supabase can return +00:00 while local files use Z. Normalize keys so
  // the same hour cannot appear twice when a measured bucket replaces a roll.
  const candles = new Map(rolled.map((c) => {
    const openTs = new Date(c.openTs).toISOString();
    return [openTs, { ...c, openTs }] as const;
  }));
  const measured = new Map<string, Candle>();
  for (const tick of ticks) {
    if (tick.unitPriceUsd === null || !Number.isFinite(tick.unitPriceUsd) || tick.unitPriceUsd <= 0) {
      continue;
    }
    const at = Date.parse(tick.ts);
    if (!Number.isFinite(at)) continue;
    const openTs = new Date(Math.floor(at / step) * step).toISOString();
    const price = tick.unitPriceUsd;
    const candle = measured.get(openTs);
    if (candle) {
      candle.high = Math.max(candle.high, price);
      candle.low = Math.min(candle.low, price);
      candle.close = price;
    } else {
      measured.set(openTs, { openTs, open: price, high: price, low: price, close: price });
    }
  }
  for (const [openTs, candle] of measured) candles.set(openTs, candle);
  return [...candles.values()].sort((a, b) => a.openTs.localeCompare(b.openTs));
}
