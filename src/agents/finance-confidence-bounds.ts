/**
 * One confidence policy for every place where past outcomes change future decisions.
 *
 * Before 2026-11-24 each feedback owner picked its own rule: one standard error on
 * correlated partial-fill lots, a bare win/loss sign count, a point hit rate on five
 * samples. Those rules disagreed about how much evidence a decision needs, and several
 * treated noise as a finding. This module states the policy once:
 *
 * - SHRINK decisions (reduce size, downweight) are cheap to reverse, so they act on a
 *   one-sided ~84% bound (1 standard error).
 * - TERMINAL or PERMISSIVE decisions (block entries, retire a rule, unlock a conviction
 *   floor that lets trades through) act on a one-sided 95% bound (1.645 standard errors).
 *
 * Every bound reports the sample size it rests on, so a reader can see when an interval
 * is too wide to support anything.
 */

/** One-sided ~84%: used for reversible shrink decisions. */
export const SHRINK_Z = 1;
/** One-sided 95%: used for terminal or permissive decisions. */
export const TERMINAL_Z = 1.645;
/** Two-sided 95%: used when a range is shown to a model or a person. */
export const DISPLAY_Z = 1.96;

export type FinanceMeanBound = Readonly<{
  n: number;
  mean: number;
  standardError: number;
  lower: number;
  upper: number;
  z: number;
}>;

/**
 * Mean and its z-bounds. Null below two observations.
 *
 * `intraClassCorrelation` declares that the observations are not independent: closes of one
 * rule over the same period on correlated ETFs move together. The standard error is inflated by
 * the design effect sqrt(1 + (n - 1) * rho) and the degrees of freedom shrink to the effective
 * sample n / (1 + (n - 1) * rho), so ten closes that are one market bet are not read as ten.
 */
export function meanBound(
  values: readonly number[],
  z: number,
  options: Readonly<{ intraClassCorrelation?: number }> = {},
): FinanceMeanBound | null {
  const series = values.filter((value) => Number.isFinite(value));
  const n = series.length;
  if (n < 2) {
    return null;
  }
  const mean = series.reduce((sum, value) => sum + value, 0) / n;
  const variance = series.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1);
  const rho = Math.min(1, Math.max(0, options.intraClassCorrelation ?? 0));
  const designEffect = 1 + (n - 1) * rho;
  const standardError = Math.sqrt((variance / n) * designEffect);
  // The variance is estimated from the same small sample, so the multiplier is Student-t,
  // not normal: at n = 10 a 1.645 z-bound is really ~93% one-sided, not 95%.
  const critical = studentTCritical(z, Math.max(1, n / designEffect - 1));
  return Object.freeze({
    n,
    mean,
    standardError,
    lower: mean - critical * standardError,
    upper: mean + critical * standardError,
    z: critical,
  });
}

/**
 * Student-t critical value with the same tail probability as the normal quantile `z`,
 * via the Cornish-Fisher expansion (accurate to ~1% for df >= 3).
 */
export function studentTCritical(z: number, degreesOfFreedom: number): number {
  const df = degreesOfFreedom;
  if (!Number.isFinite(df) || df <= 0) {
    return z;
  }
  const z3 = z ** 3;
  const z5 = z ** 5;
  const z7 = z ** 7;
  return (
    z +
    (z3 + z) / (4 * df) +
    (5 * z5 + 16 * z3 + 3 * z) / (96 * df ** 2) +
    (3 * z7 + 19 * z5 + 17 * z3 - 15 * z) / (384 * df ** 3)
  );
}

/**
 * Inflate a per-lot standard error for clustering.
 *
 * Matched lots are partial fills of a smaller number of entries; lots of one entry share
 * its outcome, so treating them as independent understates the error by roughly the
 * square root of lots per entry (the design effect with full intra-entry correlation).
 * Using the entry count as the effective sample is the conservative reading.
 */
export function clusteredStandardError(
  perLotStandardError: number,
  lotCount: number,
  entryCount: number,
): number {
  if (!Number.isFinite(perLotStandardError) || perLotStandardError < 0) {
    return perLotStandardError;
  }
  if (!(lotCount > 0) || !(entryCount > 0) || entryCount >= lotCount) {
    return perLotStandardError;
  }
  return perLotStandardError * Math.sqrt(lotCount / entryCount);
}

export type FinanceProportionBound = Readonly<{
  n: number;
  successes: number;
  rate: number;
  lower: number;
  upper: number;
  z: number;
}>;

/**
 * Wilson score interval for a hit rate. Unlike the normal approximation it stays inside
 * [0, 1] and remains honest at small n: three calls with one right gives roughly 6%–79%,
 * which is the correct message ("this says nothing yet").
 */
export function wilsonBound(
  successes: number,
  n: number,
  z: number,
): FinanceProportionBound | null {
  if (!Number.isFinite(successes) || !Number.isFinite(n) || n <= 0 || successes < 0) {
    return null;
  }
  const k = Math.min(successes, n);
  const p = k / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
  return Object.freeze({
    n,
    successes: k,
    rate: p,
    lower: Math.max(0, centre - half),
    upper: Math.min(1, centre + half),
    z,
  });
}

/**
 * Map a fused signal conviction to the probability that its direction is right.
 *
 * `conviction` is mean(strength x confidence) over the agreeing sources: an intensity in
 * [0, 1], not a probability. The direction was already chosen as the winning side, so a
 * call is at worst a coin flip. Reading conviction 0 as 50% and 1 as 100% is the
 * convention used for every Brier score and overconfidence gap; scoring the raw
 * conviction (0.07 read as "7% likely right") made every call look underconfident.
 */
export function convictionToProbability(conviction: number): number {
  if (!Number.isFinite(conviction)) {
    return 0.5;
  }
  return 0.5 + 0.5 * Math.min(1, Math.max(0, conviction));
}

/** Horizon, in calendar days, over which a nightly directional call is scored. */
export const FINANCE_OUTCOME_HORIZON_DAYS = 7;
/**
 * Lowest outcome correlation assumed between calls whose scoring windows overlap. Daily calls on
 * ~20 US ETFs share the same market moves; measured ETF return correlations run 0.3-0.6, so a
 * smaller estimate from a thin record is treated as noise, never as independence.
 */
export const OUTCOME_CORRELATION_FLOOR = 0.3;
/** Assumed when the record is too thin to estimate the correlation itself. */
export const OUTCOME_CORRELATION_DEFAULT = 0.5;
/**
 * Calls judged in excess of SPY have the shared market leg removed; what is left correlates
 * through sectors and near-duplicate funds (EFA/IEFA), not through the market. Floor and prior
 * are lower, and the record's own estimate takes over once it has enough windows.
 */
export const EXCESS_OUTCOME_CORRELATION_FLOOR = 0.1;
export const EXCESS_OUTCOME_CORRELATION_DEFAULT = 0.25;

export type DatedOutcome = Readonly<{
  asOf: string;
  outcome: 0 | 1;
  outcomeBasis?: "excess_vs_benchmark" | "absolute";
}>;

export type FinanceEffectiveOutcomeRecord = Readonly<{
  raw: number;
  rawCorrect: number;
  /** Independent-equivalent sample size: what every Wilson / t bound must use as n. */
  effective: number;
  effectiveCorrect: number;
  /** Non-overlapping scoring windows the record spans. */
  windows: number;
  correlation: number;
  correlationSource: "estimated" | "floor" | "default";
}>;

/**
 * Count how many independent observations a record of overlapping directional calls is worth.
 *
 * Two things make raw counts overstate evidence (2026-11-24 review against the standard
 * overlapping-label literature: Hansen-Hodrick, Boudoukh et al., Lopez de Prado's average
 * uniqueness): every call is scored over the next FINANCE_OUTCOME_HORIZON_DAYS calendar days, so
 * calls made within one horizon share the same market path; and the calls of one night are on
 * correlated ETFs. Calls are grouped into non-overlapping windows of one horizon; inside a window
 * m calls are worth m / (1 + (m - 1) * rho), the design effect of a cluster with intra-class
 * correlation rho. rho is estimated from the record (one-way ANOVA on outcomes) once there are at
 * least 5 multi-call windows, never below the floor; before that the prior is used. A record judged
 * entirely in excess of the benchmark uses the excess floor and prior; any absolute-basis row
 * (or a mix) keeps the market-level ones.
 */
export function effectiveOutcomeRecord(
  rows: readonly DatedOutcome[],
  horizonDays: number = FINANCE_OUTCOME_HORIZON_DAYS,
): FinanceEffectiveOutcomeRecord {
  const windowMs = Math.max(1, horizonDays) * 86_400_000;
  const excessOnly =
    rows.length > 0 && rows.every((row) => row.outcomeBasis === "excess_vs_benchmark");
  const floor = excessOnly ? EXCESS_OUTCOME_CORRELATION_FLOOR : OUTCOME_CORRELATION_FLOOR;
  const prior = excessOnly ? EXCESS_OUTCOME_CORRELATION_DEFAULT : OUTCOME_CORRELATION_DEFAULT;
  const windows = new Map<number, { n: number; k: number }>();
  let raw = 0;
  let rawCorrect = 0;
  for (const row of rows) {
    const at = Date.parse(row.asOf);
    if (!Number.isFinite(at) || (row.outcome !== 0 && row.outcome !== 1)) {
      continue;
    }
    const key = Math.floor(at / windowMs);
    const cell = windows.get(key) ?? { n: 0, k: 0 };
    cell.n += 1;
    cell.k += row.outcome;
    windows.set(key, cell);
    raw += 1;
    rawCorrect += row.outcome;
  }
  const cells = [...windows.values()];
  const clustered = cells.filter((cell) => cell.n >= 2);
  let correlation = prior;
  let correlationSource: FinanceEffectiveOutcomeRecord["correlationSource"] = "default";
  if (clustered.length >= 5 && raw > cells.length) {
    const mean = rawCorrect / raw;
    const groups = cells.length;
    const between = cells.reduce((sum, cell) => sum + cell.n * (cell.k / cell.n - mean) ** 2, 0);
    const within = cells.reduce((sum, cell) => sum + cell.k * (1 - cell.k / cell.n), 0);
    const msb = between / Math.max(1, groups - 1);
    const msw = within / Math.max(1, raw - groups);
    const m0 =
      (raw - cells.reduce((sum, cell) => sum + cell.n ** 2, 0) / raw) / Math.max(1, groups - 1);
    const denominator = msb + (m0 - 1) * msw;
    const estimate = denominator > 0 ? (msb - msw) / denominator : Number.NaN;
    if (Number.isFinite(estimate)) {
      correlation = Math.min(1, Math.max(floor, estimate));
      correlationSource = estimate < floor ? "floor" : "estimated";
    }
  }
  let effective = 0;
  let effectiveCorrect = 0;
  for (const cell of cells) {
    const worth = cell.n / (1 + (cell.n - 1) * correlation);
    effective += worth;
    effectiveCorrect += (cell.k / cell.n) * worth;
  }
  return Object.freeze({
    raw,
    rawCorrect,
    effective,
    effectiveCorrect,
    windows: cells.length,
    correlation,
    correlationSource,
  });
}

/** Standard normal CDF (Abramowitz-Stegun 7.1.26, |error| < 1.5e-7). */
export function normalCdf(x: number): number {
  if (!Number.isFinite(x)) {
    return x > 0 ? 1 : 0;
  }
  const sign = x < 0 ? -1 : 1;
  const a = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * a);
  const poly =
    t *
    (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-a * a);
  return 0.5 * (1 + sign * erf);
}

/** Standard normal quantile (Acklam's rational approximation, relative error < 1.2e-9). */
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) {
    return p <= 0 ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  }
  const a = [
    -39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716,
    2.506628277459239,
  ];
  const b = [
    -54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972,
    -13.28068155288572,
  ];
  const c = [
    -0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const low = 0.02425;
  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (p > 1 - low) {
    return -normalQuantile(1 - p);
  }
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
  );
}

export type FinanceTrackRecordProof = Readonly<{
  observations: number;
  /** Per-period (not annualised) Sharpe ratio. */
  sharpe: number;
  skew: number;
  /** Raw (not excess) kurtosis; 3 for a normal distribution. */
  kurtosis: number;
  /** Probability that the true per-period Sharpe exceeds `benchmarkSharpe`. */
  probabilisticSharpe: number;
  /** Observations needed for `confidence` at the measured Sharpe; Infinity when it is not above the benchmark. */
  minimumTrackRecord: number;
}>;

/**
 * Probabilistic Sharpe ratio and minimum track record length (Bailey & Lopez de Prado). They are
 * the standard answer to "is this record skill or luck": a high Sharpe over a short, fat-tailed
 * record is not evidence, and the formulas say how long the record must run before it is.
 */
export function probabilisticSharpe(
  returns: readonly number[],
  options: Readonly<{ benchmarkSharpe?: number; confidence?: number }> = {},
): FinanceTrackRecordProof | null {
  const series = returns.filter((value) => Number.isFinite(value));
  const n = series.length;
  if (n < 3) {
    return null;
  }
  const mean = series.reduce((sum, value) => sum + value, 0) / n;
  const m2 = series.reduce((sum, value) => sum + (value - mean) ** 2, 0) / n;
  if (!(m2 > 0)) {
    return null;
  }
  const sd = Math.sqrt((m2 * n) / (n - 1));
  const m3 = series.reduce((sum, value) => sum + (value - mean) ** 3, 0) / n;
  const m4 = series.reduce((sum, value) => sum + (value - mean) ** 4, 0) / n;
  const skew = m3 / m2 ** 1.5;
  const kurtosis = m4 / m2 ** 2;
  const sharpe = mean / sd;
  const benchmark = options.benchmarkSharpe ?? 0;
  const shape = Math.max(1e-9, 1 - skew * sharpe + ((kurtosis - 1) / 4) * sharpe ** 2);
  const probability = normalCdf(((sharpe - benchmark) * Math.sqrt(n - 1)) / Math.sqrt(shape));
  const zAlpha = normalQuantile(options.confidence ?? 0.95);
  const minimumTrackRecord =
    sharpe > benchmark
      ? 1 + shape * (zAlpha / (sharpe - benchmark)) ** 2
      : Number.POSITIVE_INFINITY;
  return Object.freeze({
    observations: n,
    sharpe,
    skew,
    kurtosis,
    probabilisticSharpe: probability,
    minimumTrackRecord,
  });
}
