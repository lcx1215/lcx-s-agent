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
 * far ahead (expect it to give some back). It is one more source for `fuseSignals`, gated by the
 * exact same minSources/agreement/review machinery every other source already goes through -- not
 * a new decision path, and never a standalone activation.
 *
 * Two independent tests must both pass before this is anything other than silence:
 * 1. Correlation (on RETURNS, via `financeCorrelation`) between this instrument and the peer must
 *    clear `correlationThreshold` -- an uncorrelated pair's price gap is not an arbitrage signal,
 *    it is two unrelated prices that happen to have drifted apart.
 * 2. The log-price spread's current z-score (against its own `spreadWindow`-day mean/std) must
 *    clear `entryZ` -- a small, ordinary wobble is noise, not a mispricing worth voting on.
 *
 * Confidence is deliberately capped low (default 0.4, matching the insider signal's "a tilt, not
 * a thesis" precedent): a correlation breaking down is itself sometimes the real news (a merger,
 * an index rebalance, a divergent earnings surprise), and this signal cannot tell that apart from
 * an ordinary, mean-reverting wobble. It only ever adds one vote inside the existing fusion gate;
 * it never sizes or places anything by itself.
 */

import { financeCorrelation } from "./finance-position-roles.js";
import type { FinanceSignal } from "./finance-signal-fusion.js";

export const RELATIVE_VALUE_SOURCE_ID = "relative-value-spread";

export type RelativeValuePeer = Readonly<{
  instrument: string;
  closes: readonly number[];
}>;

export type RelativeValueSignalOptions = Readonly<{
  observedAt: string;
  /** Minimum return correlation (financeCorrelation, 120-day default window) to trust a pair. Default 0.8 -- matches the existing correlated-risk-cluster precedent, not a new bar. */
  correlationThreshold?: number;
  /** Overlapping-return window financeCorrelation uses. Default 120 (its own default). */
  correlationWindow?: number;
  /** Trailing window (trading days) the spread's own mean/std is measured over. Default 60. */
  spreadWindow?: number;
  /** Minimum overlapping spread points required before a z-score is trusted. Default 30. */
  minSpreadPoints?: number;
  /** |z| at or above this is an entry signal; below it is noise. Default 2. */
  entryZ?: number;
  /** Confidence ceiling. Default 0.4: a tilt, never a thesis. */
  baseConfidence?: number;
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

/** Log of each close, so a %-size spread is measured in levels rather than raw price units. */
function logSeries(closes: readonly number[]): number[] {
  return closes.map((close) => Math.log(close));
}

/**
 * Align two series on their shared trailing window: both arrays are assumed ordered oldest-first
 * (the bar-ledger convention this repo's close arrays already use), so the last N entries of each
 * line up date-for-date only when both cover the same trading calendar with no gaps on one side.
 * A caller supplying genuinely misaligned series (one series missing days the other has) will get
 * a spread computed against the wrong dates; this function cannot detect that from closes alone,
 * so it is the caller's job to supply same-calendar series, exactly as `financeCorrelation`
 * already requires of its own callers.
 */
function alignedTail(
  a: readonly number[],
  b: readonly number[],
  window: number,
): { a: readonly number[]; b: readonly number[] } | undefined {
  const n = Math.min(a.length, b.length, window);
  if (n <= 0) {
    return undefined;
  }
  return { a: a.slice(-n), b: b.slice(-n) };
}

function meanAndStd(values: readonly number[]): { mean: number; std: number } {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return { mean, std: Math.sqrt(variance) };
}

/**
 * Score one instrument against the best-correlated of the supplied peers (never averaged across
 * several -- a single well-chosen pair beats a blend of pairs with different reliabilities). The
 * peer list is caller-supplied (typically the current research/portfolio pool) so this never
 * reaches for data on its own; an instrument with no qualifying peer is silence, not a guess.
 */
export function relativeValueSpreadSignal(
  instrument: string,
  instrumentCloses: readonly number[],
  peers: readonly RelativeValuePeer[],
  options: RelativeValueSignalOptions,
): FinanceSignal {
  const sourceId = options.sourceId ?? RELATIVE_VALUE_SOURCE_ID;
  const correlationThreshold = options.correlationThreshold ?? 0.8;
  const correlationWindow = options.correlationWindow ?? 120;
  const spreadWindow = options.spreadWindow ?? 60;
  const minSpreadPoints = options.minSpreadPoints ?? 30;
  const entryZ = options.entryZ ?? 2;
  const baseConfidence = options.baseConfidence ?? 0.4;

  const configCoherent =
    Number.isFinite(correlationThreshold) &&
    correlationThreshold > 0 &&
    correlationThreshold <= 1 &&
    Number.isFinite(entryZ) &&
    entryZ > 0 &&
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
  if (instrumentCloses.length === 0 || instrumentCloses.some((close) => !(close > 0))) {
    return silentSignal(sourceId, options.observedAt, "no usable close history for " + instrument);
  }

  // Rank candidate peers by return correlation; keep only those clearing the trust bar, and
  // remember the best for the tie-break note even when nothing qualifies.
  // Only a POSITIVELY correlated peer is ranked at all: an inverse pair's log-ratio spread is
  // not mean-reverting in the sense this signal relies on, so it is never a candidate "best",
  // not even to report as a near-miss.
  let best: { peer: RelativeValuePeer; correlation: number } | undefined;
  for (const peer of peers) {
    if (peer.instrument === instrument || peer.closes.length === 0) {
      continue;
    }
    const correlation = financeCorrelation(instrumentCloses, peer.closes, correlationWindow);
    if (correlation === null) {
      continue;
    }
    if (correlation <= 0) {
      continue;
    }
    if (!best || correlation > best.correlation) {
      best = { peer, correlation };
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

  const aligned = alignedTail(instrumentCloses, best.peer.closes, spreadWindow);
  if (!aligned || aligned.a.length < minSpreadPoints) {
    return silentSignal(
      sourceId,
      options.observedAt,
      "insufficient overlapping spread history with " + best.peer.instrument,
    );
  }
  const spread = logSeries(aligned.a).map((value, index) => value - logSeries(aligned.b)[index]);
  const { mean, std } = meanAndStd(spread);
  // A peer that is an exact scalar multiple of the instrument (the clearest real-world case:
  // the same feed reported twice, or a currency-converted duplicate) gives a log-ratio spread
  // that is constant in THEORY, but floating-point rounding in `Math.log` leaves a std on the
  // order of 1e-16, not exactly 0. Dividing the (equally tiny) latest deviation by that noise
  // floor does not refuse -- it amplifies rounding error into an arbitrary-looking z-score, which
  // is a worse failure than a clean refusal: a plausible number that means nothing. Any spread
  // this flat is floating-point noise, not a tradeable mispricing, however many sessions real
  // variation would need to shrink a genuine std this far; 1e-9 sits many orders of magnitude
  // above machine epsilon here and many below any real daily log-price spread.
  if (!(std > 1e-9)) {
    return silentSignal(
      sourceId,
      options.observedAt,
      "degenerate spread against " + best.peer.instrument + " (no variation)",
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
      " window=" +
      aligned.a.length +
      "d",
  };
}
