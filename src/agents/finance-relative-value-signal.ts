/**
 * Relative-value (statistical-arbitrage) signal: does this instrument's price stand abnormally
 * far from its most tightly correlated peer, in a way that past co-movement says should close?
 *
 * This is the single-instrument-compatible shape of a pairs trade. The system's research and
 * decision layers (`fuseSignals`, the daily/intraday cycles, the trade-decision reviewer) all
 * score and act on ONE instrument at a time; there is no dual-leg "buy A, sell B as one unit"
 * order primitive anywhere downstream. So instead of inventing a parallel two-leg execution
 * path, this reports what a pairs trade would say about ONE leg: pick this instrument's most
 * reliably correlated peer from the supplied candidates, measure how far the log-price spread
 * between them has drifted from its own recent history, and vote `buy` when this instrument has
 * fallen unusually far behind that peer (expect it to catch up) or `sell` when it has run unusually
 * far ahead (expect it to give some back). It is one more reading from the SAME price source as
 * chart structure -- never a second independent source for `fuseSignals`' two-source gate (see
 * the `sourceId` note below), and never a standalone activation.
 *
 * Three independent tests must all pass before this is anything other than silence:
 * 1. Correlation (on RETURNS, via `financeCorrelation`) over the shared trading dates between
 *    this instrument and the peer must clear `correlationThreshold`. Series are aligned by SESSION
 *    DATE, never by array position: a live `eod_history` that includes the just-closed session and
 *    a peer read from the persisted bar ledger before its EOD refresh have different row counts,
 *    and positionally pairing them would match one instrument's latest close to the peer's previous
 *    session. Only dates present in BOTH series enter the calculation.
 * 2. The spread must be MEAN-REVERTING, not merely correlated. Two trending prices can have near-1
 *    return correlation while their ratio drifts monotonically; a z-score on such a spread emits a
 *    reversion vote with no evidence the spread should ever close. An Augmented-Dickey-Fuller-style
 *    t-statistic on the spread's HISTORY (excluding the latest deviation, so the entry itself cannot
 *    make the process look non-stationary) must reject a unit root at `stationarityT`.
 * 3. The log-price spread's current z-score (against its own `spreadWindow`-day mean/std over the
 *    shared dates) must clear `entryZ` -- a small, ordinary wobble is noise, not a mispricing.
 *
 * Confidence is deliberately capped low (default 0.4, matching the insider signal's "a tilt, not
 * a thesis" precedent): a correlation breaking down is itself sometimes the real news (a merger,
 * an index rebalance, a divergent earnings surprise), and this signal cannot tell that apart from
 * an ordinary, mean-reverting wobble.
 *
 * PROVENANCE: `fuseSignals` counts distinct `sourceId`s toward its two-source gate. Both chart
 * structure and this signal are transformations of the SAME price bars, so the caller MUST pass
 * the price leg's own `sourceId` here (the batch passes `priceSourceId`) to keep them one source.
 * A fixed, independent `sourceId` would let two transformations of one feed satisfy the gate
 * without any independent confirmation. `RELATIVE_VALUE_SOURCE_ID` is only a fallback for direct
 * callers that have no price-provenance id to bind.
 */

import { financeCorrelation } from "./finance-position-roles.js";
import type { FinanceSignal } from "./finance-signal-fusion.js";

export const RELATIVE_VALUE_SOURCE_ID = "relative-value-spread";

/** A dated close, so two series can be aligned by session date rather than array position. */
export type RelativeValueBar = Readonly<{ date: string; close: number }>;

export type RelativeValuePeer = Readonly<{
  instrument: string;
  bars: readonly RelativeValueBar[];
}>;

export type RelativeValueSignalOptions = Readonly<{
  observedAt: string;
  /** Minimum return correlation (financeCorrelation, 120-day default window) to trust a pair. Default 0.8 -- matches the existing correlated-risk-cluster precedent, not a new bar. */
  correlationThreshold?: number;
  /** Overlapping-return window financeCorrelation uses. Default 120 (its own default). */
  correlationWindow?: number;
  /** Trailing window (shared trading days) the spread's own mean/std is measured over. Default 60. */
  spreadWindow?: number;
  /** Minimum overlapping spread points required before a z-score is trusted. Default 30. */
  minSpreadPoints?: number;
  /** |z| at or above this is an entry signal; below it is noise. Default 2. */
  entryZ?: number;
  /** ADF t-statistic ceiling for rejecting a unit root on the spread's history. Default -2.89 (~5% intercept-only DF critical value for n=60, not the ~10% -2.58). */
  stationarityT?: number;
  /** Confidence ceiling. Default 0.4: a tilt, never a thesis. */
  baseConfidence?: number;
  /** Price leg's provenance id, so `fuseSignals` does not count this as an independent source. */
  sourceId?: string;
}>;

function silentSignal(sourceId: string, observedAt: string, ref: string): FinanceSignal {
  return {
    sourceId,
    kind: "technical",
    direction: "hold",
    strength: 0,
    confidence: 0,
    observedAt,
    ref,
  };
}

/**
 * Sample-size-appropriate 5% intercept-only Dickey-Fuller critical value: -2.86 asymptotic,
 * ~-2.89 at n=60, ~-2.93 at n=50. -2.58 is the ~10% cutoff and would admit a unit root.
 */
export function dfCriticalValue(dfObservations: number): number {
  return dfObservations >= 100 ? -2.87 : dfObservations >= 60 ? -2.89 : -2.93;
}

/** Log of each close, so a %-size spread is measured in levels rather than raw price units. */
export function logSeries(closes: readonly number[]): number[] {
  return closes.map((close) => Math.log(close));
}

/**
 * Align two dated close series on their shared session dates, oldest-first, taking the trailing
 * `window` common dates. Correlation and spread are computed on the SAME dates on both sides, so
 * a fresher live-EOD series for one instrument can never be paired with a stale bar-ledger series
 * for its peer. Duplicate dates within one series keep the last close.
 */
export function alignByDate(
  a: readonly RelativeValueBar[],
  b: readonly RelativeValueBar[],
  window: number,
): { a: number[]; b: number[]; dates: string[] } | undefined {
  const mapA = new Map<string, number>();
  for (const bar of a) {
    mapA.set(bar.date, bar.close);
  }
  const mapB = new Map<string, number>();
  for (const bar of b) {
    mapB.set(bar.date, bar.close);
  }
  const common = [...mapA.keys()].filter((date) => mapB.has(date)).toSorted();
  const tail = common.slice(-window);
  if (tail.length === 0) {
    return undefined;
  }
  return {
    a: tail.map((date) => mapA.get(date)!),
    b: tail.map((date) => mapB.get(date)!),
    dates: tail,
  };
}

export function meanAndStd(values: readonly number[]): { mean: number; std: number } {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return { mean, std: Math.sqrt(variance) };
}

/**
 * Augmented-Dickey-Fuller(0) with constant: regress Δs_t = α + β·s_{t-1} + ε_t and return the
 * t-statistic of β. A stationary, mean-reverting spread has β < 0 with a sufficiently negative t;
 * a random-walk / trending spread does not. Returns undefined when too few points remain or the
 * regressor has no variation.
 */
export function adfTStatistic(series: readonly number[]): number | undefined {
  const n = series.length - 1;
  if (n < 12) {
    return undefined;
  }
  const x: number[] = [];
  const y: number[] = [];
  for (let i = 1; i < series.length; i += 1) {
    x.push(series[i - 1]);
    y.push(series[i] - series[i - 1]);
  }
  const mx = x.reduce((sum, value) => sum + value, 0) / n;
  const my = y.reduce((sum, value) => sum + value, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i += 1) {
    sxx += (x[i] - mx) ** 2;
    sxy += (x[i] - mx) * (y[i] - my);
  }
  if (!(sxx > 0)) {
    return undefined;
  }
  const beta = sxy / sxx;
  const alpha = my - beta * mx;
  let rss = 0;
  for (let i = 0; i < n; i += 1) {
    rss += (y[i] - alpha - beta * x[i]) ** 2;
  }
  const sigma2 = rss / (n - 2);
  const se = Math.sqrt(sigma2 / sxx);
  return se > 0 ? beta / se : undefined;
}

/**
 * Score one instrument against the best-correlated of the supplied peers (never averaged across
 * several -- a single well-chosen pair beats a blend of pairs with different reliabilities). The
 * peer list is caller-supplied (typically the current research/portfolio pool) so this never
 * reaches for data on its own; an instrument with no qualifying peer is silence, not a guess.
 */
export function relativeValueSpreadSignal(
  instrument: string,
  instrumentBars: readonly RelativeValueBar[],
  peers: readonly RelativeValuePeer[],
  options: RelativeValueSignalOptions,
): FinanceSignal {
  const sourceId = options.sourceId ?? RELATIVE_VALUE_SOURCE_ID;
  const correlationThreshold = options.correlationThreshold ?? 0.8;
  const correlationWindow = options.correlationWindow ?? 120;
  const spreadWindow = options.spreadWindow ?? 60;
  const minSpreadPoints = options.minSpreadPoints ?? 30;
  const entryZ = options.entryZ ?? 2;
  // Sample-size-appropriate 5% intercept-only Dickey-Fuller critical value. The asymptotic 5%
  // value is ~-2.86, rising to ~-2.89 at n=60 and ~-2.93 at n=50; -2.58 is the ~10% cutoff and
  // would let a non-stationary spread vote. Resolved once the aligned history length is known.
  const baseConfidence = options.baseConfidence ?? 0.4;

  const configCoherent =
    Number.isFinite(correlationThreshold) &&
    correlationThreshold > 0 &&
    correlationThreshold <= 1 &&
    Number.isFinite(entryZ) &&
    entryZ > 0 &&
    (options.stationarityT === undefined ||
      (Number.isFinite(options.stationarityT) && options.stationarityT < 0)) &&
    Number.isFinite(baseConfidence) &&
    baseConfidence >= 0 &&
    baseConfidence <= 1 &&
    Number.isInteger(spreadWindow) &&
    spreadWindow > 1 &&
    Number.isInteger(minSpreadPoints) &&
    minSpreadPoints > 1;
  if (!configCoherent) {
    return silentSignal(sourceId, options.observedAt, "incoherent configuration");
  }
  if (
    instrumentBars.length === 0 ||
    instrumentBars.some((bar) => !(bar.close > 0) || typeof bar.date !== "string")
  ) {
    return silentSignal(sourceId, options.observedAt, "no usable close history for " + instrument);
  }

  // Rank candidate peers by return correlation on SHARED trading dates; keep only those clearing
  // the trust bar. Only a POSITIVELY correlated peer is ranked at all: an inverse pair's log-ratio
  // spread is not mean-reverting in the sense this signal relies on, so it is never a candidate
  // "best", not even to report as a near-miss.
  let best:
    | { peer: RelativeValuePeer; correlation: number; aligned: { a: number[]; b: number[] } }
    | undefined;
  for (const peer of peers) {
    if (peer.instrument === instrument || peer.bars.length === 0) {
      continue;
    }
    const aligned = alignByDate(instrumentBars, peer.bars, correlationWindow);
    if (!aligned) {
      continue;
    }
    const correlation = financeCorrelation(aligned.a, aligned.b, correlationWindow);
    if (correlation === null || correlation <= 0) {
      continue;
    }
    if (!best || correlation > best.correlation) {
      best = { peer, correlation, aligned };
    }
  }
  if (!best || best.correlation < correlationThreshold) {
    return silentSignal(
      sourceId,
      options.observedAt,
      best
        ? "best peer " +
            best.peer.instrument +
            " correlation=" +
            best.correlation.toFixed(3) +
            " below threshold=" +
            correlationThreshold
        : "no peer with enough overlapping history to correlate against " + instrument,
    );
  }

  // Spread on the trailing shared dates, aligned by date (never by array position).
  const aligned = alignByDate(instrumentBars, best.peer.bars, spreadWindow);
  if (!aligned || aligned.a.length < minSpreadPoints) {
    return silentSignal(
      sourceId,
      options.observedAt,
      "insufficient overlapping spread history with " + best.peer.instrument,
    );
  }
  const spread = logSeries(aligned.a).map((value, index) => value - logSeries(aligned.b)[index]);
  // Unadjusted split guard: the bar ledger stores UNADJUSTED closes, so a corporate action on
  // one leg (e.g. a 2:1 split halves its price, jumping the log ratio by ~0.69) creates a huge
  // apparent spread deviation that is not a mispricing. The stationarity gate looks at history
  // excluding the latest point, so it can pass on the pre-split series while the latest jump
  // produces a large z-score and a false vote. Refuse any single-session log-ratio discontinuity
  // larger than a split-sized move (0.35 = ~42% in one day, far beyond normal daily drift).
  const maxDailySpreadJump = Math.max(
    ...spread.slice(1).map((value, index) => Math.abs(value - spread[index])),
  );
  if (maxDailySpreadJump > 0.35) {
    return silentSignal(
      sourceId,
      options.observedAt,
      "split-sized spread jump against " +
        best.peer.instrument +
        " (max daily " +
        maxDailySpreadJump.toFixed(2) +
        ")",
    );
  }
  // A peer that is an exact scalar multiple of the instrument (the clearest real-world case:
  // the same feed reported twice, or a currency-converted duplicate) gives a log-ratio spread
  // that is constant in THEORY, but floating-point rounding in `Math.log` leaves a std on the
  // order of 1e-16, not exactly 0. Dividing the (equally tiny) latest deviation by that noise
  // floor does not refuse -- it amplifies rounding error into an arbitrary-looking z-score, which
  // is a worse failure than a clean refusal: a plausible number that means nothing. Any spread
  // this flat is floating-point noise, not a tradeable mispricing, however many sessions real
  // variation would need to shrink a genuine std this far; 1e-9 sits many orders of magnitude
  // above machine epsilon here and many below any real daily log-price spread.
  const { mean, std } = meanAndStd(spread);
  if (!(std > 1e-9)) {
    return silentSignal(
      sourceId,
      options.observedAt,
      "degenerate spread against " + best.peer.instrument + " (no variation)",
    );
  }

  // Mean-reversion gate: a high correlation alone does not make a spread stationary. Test the
  // spread's history EXCLUDING the latest point (so the entry deviation itself cannot make the
  // process look non-stationary) for a unit root. A trending ratio stays silent.
  const adfHistory = spread.slice(0, -1);
  const dfObservations = adfHistory.length - 1;
  const effectiveStationarityT = options.stationarityT ?? dfCriticalValue(dfObservations);
  const adfT = adfTStatistic(adfHistory);
  if (adfT === undefined || adfT > effectiveStationarityT) {
    return silentSignal(
      sourceId,
      options.observedAt,
      "non-stationary spread against " +
        best.peer.instrument +
        (adfT === undefined ? " (insufficient history)" : " (adf t=" + adfT.toFixed(2) + ")"),
    );
  }

  const latest = spread.at(-1)!;
  const z = (latest - mean) / std;
  if (Math.abs(z) < entryZ) {
    return silentSignal(
      sourceId,
      options.observedAt,
      "spread z=" + z.toFixed(2) + " against " + best.peer.instrument + " inside the entry band",
    );
  }
  // z > 0: instrument has run ahead of its peer in log-ratio terms (relatively expensive) --
  // mean reversion expects it to give some ground back, i.e. sell. z < 0: the mirror case, buy.
  const direction: FinanceSignal["direction"] = z > 0 ? "sell" : "buy";
  const strength = Math.min(1, Math.abs(z) / (entryZ * 2));
  return {
    sourceId,
    kind: "technical",
    direction,
    strength,
    confidence: baseConfidence,
    observedAt: options.observedAt,
    ref:
      "vs " +
      best.peer.instrument +
      " corr=" +
      best.correlation.toFixed(3) +
      " z=" +
      z.toFixed(2) +
      " adf=" +
      adfT.toFixed(2) +
      " dates=" +
      aligned.dates[0] +
      ".." +
      aligned.dates.at(-1) +
      " (" +
      aligned.a.length +
      "d)",
  };
}
