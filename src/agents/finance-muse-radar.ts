/**
 * MUSE-style position-sigma radar (deterministic, zero model calls).
 *
 * Adapted from the MUSE "position σ" rule to intraday bars: measure how far the current
 * price sits from its EMA midline in ATR14 units. A positive position σ means price is
 * below the midline (cheap / mean-reversion buy side); negative means above it (rich).
 * This is a candidate generator only: `executionAuthority` stays with the existing
 * intraday execution + model approval path.
 */

export type MuseBar = Readonly<{ high: number; low: number; close: number }>;

export type MuseRadar = Readonly<{
  midline: number;
  atr: number;
  sigmaPercent: number;
  positionSigma: number;
  trendDown: boolean;
}>;

function ema(values: readonly number[], period: number): number {
  if (values.length === 0) {
    return Number.NaN;
  }
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i += 1) {
    out = values[i] * k + out * (1 - k);
  }
  return out;
}

export function computeMuseRadar(
  bars: readonly MuseBar[],
  options: Readonly<{ fastPeriod?: number; slowPeriod?: number; atrPeriod?: number }> = {},
): MuseRadar | undefined {
  const fastPeriod = options.fastPeriod ?? 5;
  const slowPeriod = options.slowPeriod ?? 20;
  const atrPeriod = options.atrPeriod ?? 14;
  if (bars.length < slowPeriod + 1) {
    return undefined;
  }
  const closes = bars.map((bar) => bar.close);
  const close = closes.at(-1)!;
  const emaFast = ema(closes, fastPeriod);
  const emaSlow = ema(closes, slowPeriod);
  if (!Number.isFinite(close) || close <= 0 || !Number.isFinite(emaSlow) || emaSlow <= 0) {
    return undefined;
  }
  const recent = bars.slice(-atrPeriod);
  let atrSum = 0;
  for (let i = 0; i < recent.length; i += 1) {
    const prev = i === 0 ? recent[0].close : recent[i - 1].close;
    const trueRange = Math.max(
      recent[i].high - recent[i].low,
      Math.abs(recent[i].high - prev),
      Math.abs(recent[i].low - prev),
    );
    atrSum += trueRange;
  }
  const atr = atrSum / recent.length;
  if (!Number.isFinite(atr) || atr <= 0) {
    return undefined;
  }
  const sigmaPercent = (atr / close) * 100;
  const midline = close < emaSlow && emaFast < emaSlow ? emaSlow : emaFast;
  const positionSigma = (midline - close) / (midline * (sigmaPercent / 100));
  if (!Number.isFinite(positionSigma)) {
    return undefined;
  }
  return Object.freeze({
    midline,
    atr,
    sigmaPercent,
    positionSigma,
    trendDown: close < emaSlow && emaFast < emaSlow,
  });
}
