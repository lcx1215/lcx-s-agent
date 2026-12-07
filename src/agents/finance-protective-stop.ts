/**
 * Protective stop distance for a diversified book.
 *
 * `solveInvalidationPrice` sizes a stop from a per-trade risk fraction
 * (`equity * 1% / notional`, clamped to 5%–30%). That is a concentrated-trade
 * formula: measured against the live 46-name book it clamps 41 names to the 30%
 * maximum, so using it for protective stops produces coverage that exists on
 * paper and protects nothing in practice.
 *
 * This module replaces the *distance* rule, not the risk budget. It answers one
 * question — how far below the reference price should the stop sit for this
 * instrument — using either recorded volatility or recorded true range, and it
 * refuses to answer when neither is available. Refusing is deliberate: a stop
 * distance invented from a constant would be indistinguishable from a measured
 * one once it reaches the venue.
 *
 * Pure functions only. Nothing here places, sizes, or authorises an order.
 */

/** Multiple of one trading day's sigma. 2.5 is roughly the 99% one-day move. */
export const FINANCE_PROTECTIVE_STOP_MULTIPLE = 2.5;
/** Multiple of average true range, when true range is available. */
export const FINANCE_PROTECTIVE_STOP_ATR_MULTIPLE = 3;
export const FINANCE_PROTECTIVE_STOP_MIN_FRACTION = 0.04;
export const FINANCE_PROTECTIVE_STOP_MAX_FRACTION = 0.15;
const TRADING_DAYS_PER_YEAR = 252;

export type FinanceProtectiveStopPrice = Readonly<{
  stopPrice: number;
  /** Fraction of the reference price between the stop and the reference. */
  distanceFraction: number;
  basis: "volatility" | "true_range";
}>;

type Common = Readonly<{
  /** Reference price the stop hangs below. Must be finite and positive. */
  referencePrice: number;
  /** Lower clamp on the distance, as a fraction of price. Defaults to 4%. */
  minFraction?: number;
  /** Upper clamp on the distance, as a fraction of price. Defaults to 15%. */
  maxFraction?: number;
}>;

function clampFraction(
  rawFraction: number,
  minFraction: number,
  maxFraction: number,
): number | undefined {
  if (!Number.isFinite(rawFraction) || rawFraction <= 0) {
    return undefined;
  }
  if (!Number.isFinite(minFraction) || !Number.isFinite(maxFraction)) {
    return undefined;
  }
  if (minFraction <= 0 || maxFraction <= minFraction || maxFraction >= 1) {
    return undefined;
  }
  return Math.min(Math.max(rawFraction, minFraction), maxFraction);
}

function build(
  referencePrice: number,
  distanceFraction: number | undefined,
  basis: FinanceProtectiveStopPrice["basis"],
): FinanceProtectiveStopPrice | undefined {
  if (!Number.isFinite(referencePrice) || referencePrice <= 0) {
    return undefined;
  }
  if (distanceFraction === undefined) {
    return undefined;
  }
  const stopPrice = Number((referencePrice * (1 - distanceFraction)).toFixed(2));
  // A stop at or above the reference is not a stop; refuse rather than emit one.
  if (!Number.isFinite(stopPrice) || stopPrice <= 0 || stopPrice >= referencePrice) {
    return undefined;
  }
  return Object.freeze({ stopPrice, distanceFraction, basis });
}

/**
 * Volatility-scaled stop.
 *
 * `annualisedVolatility` is a fraction (0.18 = 18% a year), the same unit the
 * daily strategy already computes for sizing. Daily sigma is annual / sqrt(252),
 * and the distance is `multiple * dailySigma`, clamped. Missing or non-positive
 * volatility returns `undefined` — the caller must then refuse the order rather
 * than fall back to a constant it cannot see.
 */
export function solveVolatilityStopPrice(
  input: Common &
    Readonly<{
      annualisedVolatility?: number;
      multiple?: number;
    }>,
): FinanceProtectiveStopPrice | undefined {
  const volatility = input.annualisedVolatility;
  if (volatility === undefined || !Number.isFinite(volatility) || volatility <= 0) {
    return undefined;
  }
  const multiple = input.multiple ?? FINANCE_PROTECTIVE_STOP_MULTIPLE;
  if (!Number.isFinite(multiple) || multiple <= 0) {
    return undefined;
  }
  const dailySigma = volatility / Math.sqrt(TRADING_DAYS_PER_YEAR);
  const distance = clampFraction(
    multiple * dailySigma,
    input.minFraction ?? FINANCE_PROTECTIVE_STOP_MIN_FRACTION,
    input.maxFraction ?? FINANCE_PROTECTIVE_STOP_MAX_FRACTION,
  );
  return build(input.referencePrice, distance, "volatility");
}

/**
 * Average true range over the trailing `period` bars.
 *
 * Bars whose `sampleCount === 1` carry one point observation: their high equals
 * their low because the range was never observed, not because the instrument did
 * not move. Those bars are skipped. If fewer than two usable bars remain there is
 * no true range, and the answer is `undefined`.
 */
export function averageTrueRange(
  bars: readonly Readonly<{
    high: number;
    low: number;
    close: number;
    sampleCount?: number | null;
  }>[],
  period = 14,
): number | undefined {
  if (!Number.isSafeInteger(period) || period < 2) {
    return undefined;
  }
  const usable = bars.filter(
    (bar) =>
      Number.isFinite(bar.high) &&
      Number.isFinite(bar.low) &&
      Number.isFinite(bar.close) &&
      bar.high >= bar.low &&
      bar.close > 0 &&
      bar.sampleCount !== 1,
  );
  if (usable.length < 2) {
    return undefined;
  }
  const window = usable.slice(-period);
  const ranges: number[] = [];
  for (let index = 1; index < window.length; index += 1) {
    const bar = window[index];
    const previousClose = window[index - 1].close;
    ranges.push(
      Math.max(
        bar.high - bar.low,
        Math.abs(bar.high - previousClose),
        Math.abs(bar.low - previousClose),
      ),
    );
  }
  if (ranges.length === 0) {
    return undefined;
  }
  const atr = ranges.reduce((sum, value) => sum + value, 0) / ranges.length;
  return Number.isFinite(atr) && atr > 0 ? atr : undefined;
}

/**
 * Build the `protectiveStopPrice` lookup the moomoo controller accepts, from a
 * symbol -> annualised volatility map. A symbol missing from the map yields
 * `undefined`, which leaves the controller's own fallback in charge rather than
 * silently substituting a constant.
 */
export function createProtectiveStopPriceLookup(
  volatilityBySymbol: ReadonlyMap<string, number>,
): (input: { instrument: string; quantity: number; markPrice: number }) => number | undefined {
  return (input) => {
    const volatility = volatilityBySymbol.get(input.instrument.trim().toUpperCase());
    const stop = solveVolatilityStopPrice({
      referencePrice: input.markPrice,
      annualisedVolatility: volatility,
    });
    return stop?.stopPrice;
  };
}

/**
 * True-range stop: `atr * multiple` below the reference, clamped to the same
 * fraction band so a single wide bar cannot create an unbounded stop.
 */
export function solveAtrStopPrice(
  input: Common &
    Readonly<{
      atr?: number;
      multiple?: number;
    }>,
): FinanceProtectiveStopPrice | undefined {
  const atr = input.atr;
  if (atr === undefined || !Number.isFinite(atr) || atr <= 0) {
    return undefined;
  }
  if (!Number.isFinite(input.referencePrice) || input.referencePrice <= 0) {
    return undefined;
  }
  const multiple = input.multiple ?? FINANCE_PROTECTIVE_STOP_ATR_MULTIPLE;
  if (!Number.isFinite(multiple) || multiple <= 0) {
    return undefined;
  }
  const distance = clampFraction(
    (multiple * atr) / input.referencePrice,
    input.minFraction ?? FINANCE_PROTECTIVE_STOP_MIN_FRACTION,
    input.maxFraction ?? FINANCE_PROTECTIVE_STOP_MAX_FRACTION,
  );
  return build(input.referencePrice, distance, "true_range");
}
