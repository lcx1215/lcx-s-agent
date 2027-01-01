/**
 * Active pair-opportunity discovery: scan the WHOLE candidate pool for two-leg relative-value
 * opportunities, rather than scoring one instrument against its single best peer at a time.
 *
 * Why this exists: `finance-relative-value-signal.ts` is deliberately single-leg (the research and
 * execution layers have no "buy A, sell B as one unit" order primitive), and
 * `quant-math-pair-spread.ts` is explicitly `signalProduced: false / executionAuthority: none` --
 * it diagnoses a pair someone else already named. Nothing in the system actively searched the
 * universe for pairs whose spread has dislocated. This module fills that gap as a RESEARCH
 * candidate generator: it reports what a market-neutral pair trade would look like, with the
 * evidence and the falsifier, and never creates an order.
 *
 * Every statistical gate is shared with `finance-relative-value-signal.ts` (same date alignment,
 * same return correlation, same 5% ADF critical value, same split-jump and degenerate-spread
 * guards, same entry z band, same confidence ceiling). No gate is weakened here. Two extra
 * constraints make the output actionable rather than a bag of overlapping bets:
 *  - each instrument appears in at most one emitted pair (greedy by |z| * correlation), so the
 *    scanner never proposes contradictory or double-counted legs;
 *  - each pair carries an explicit falsifier and `executionAuthority: "none"`, matching the
 *    `world-opportunities` boundary (`opportunity_candidates_not_orders`).
 */

import { financeCorrelation } from "./finance-position-roles.js";
import {
  adfTStatistic,
  alignByDate,
  dfCriticalValue,
  logSeries,
  meanAndStd,
  type RelativeValueBar,
} from "./finance-relative-value-signal.js";

export const PAIR_OPPORTUNITY_BOUNDARY = "opportunity_candidates_not_orders" as const;

export type PairOpportunity = Readonly<{
  id: string;
  /** Leg expected to outperform as the spread reverts (bought leg). */
  longLeg: string;
  /** Leg expected to underperform as the spread reverts (sold leg). */
  shortLeg: string;
  correlation: number;
  zScore: number;
  adfT: number;
  spreadWindowDays: number;
  firstDate: string;
  lastDate: string;
  /** Capped at 0.4: a tilt, never a thesis. */
  confidence: number;
  evidence: readonly string[];
  falsifier: string;
  boundary: typeof PAIR_OPPORTUNITY_BOUNDARY;
  executionAuthority: "none";
}>;

export type PairOpportunityScanOptions = Readonly<{
  observedAt: string;
  /** Minimum return correlation. Default 0.8, same as the correlated-risk-cluster bar. */
  correlationThreshold?: number;
  /** Overlapping-return window for financeCorrelation. Default 120. */
  correlationWindow?: number;
  /** Trailing shared trading days for the spread's mean/std. Default 60. */
  spreadWindow?: number;
  /** Minimum overlapping spread points before a z-score is trusted. Default 30. */
  minSpreadPoints?: number;
  /** |z| at or above this is a dislocation. Default 2. */
  entryZ?: number;
  /** Confidence ceiling. Default 0.4. */
  baseConfidence?: number;
  /** Maximum pairs to emit. Default 5. */
  maxPairs?: number;
  /**
   * Maximum age in days of the last SHARED session date relative to `observedAt`. Default 5
   * calendar days (a weekend plus a holiday buffer). A pair whose two legs stopped trading
   * together months ago has a frozen spread, not a live dislocation -- emitting it as a current
   * opportunity would launder stale data as a present signal.
   */
  maxStalenessDays?: number;
}>;

/** Reject any single-session log-ratio discontinuity larger than a split-sized move (~42%). */
const MAX_SPLIT_SIZED_JUMP = 0.35;
/** Spread std below this is floating-point noise, not a tradeable mispricing. */
const MIN_SPREAD_STD = 1e-9;

type PairEvaluation = PairOpportunity & { rank: number };

function evaluatePair(
  a: string,
  b: string,
  barsA: readonly RelativeValueBar[],
  barsB: readonly RelativeValueBar[],
  options: Required<PairOpportunityScanOptions>,
): PairEvaluation | undefined {
  const alignedCorrelation = alignByDate(barsA, barsB, options.correlationWindow);
  if (!alignedCorrelation) {
    return undefined;
  }
  const correlation = financeCorrelation(
    alignedCorrelation.a,
    alignedCorrelation.b,
    options.correlationWindow,
  );
  if (
    correlation === null ||
    !Number.isFinite(correlation) ||
    correlation < options.correlationThreshold
  ) {
    return undefined;
  }

  const aligned = alignByDate(barsA, barsB, options.spreadWindow);
  if (!aligned || aligned.a.length < options.minSpreadPoints) {
    return undefined;
  }
  const logA = logSeries(aligned.a);
  const logB = logSeries(aligned.b);
  const spread = logA.map((value, index) => value - logB[index]);

  const maxDailyJump = Math.max(
    ...spread.slice(1).map((value, index) => Math.abs(value - spread[index])),
  );
  if (maxDailyJump > MAX_SPLIT_SIZED_JUMP) {
    return undefined;
  }
  const { mean, std } = meanAndStd(spread);
  if (!(std > MIN_SPREAD_STD)) {
    return undefined;
  }
  const adfHistory = spread.slice(0, -1);
  const adfT = adfTStatistic(adfHistory);
  const cutoff = dfCriticalValue(adfHistory.length - 1);
  if (adfT === undefined || adfT > cutoff) {
    return undefined;
  }
  // Freshness gate: the last SHARED session date must be close to observedAt. A pair with a
  // stale last common date has a frozen spread; its z-score is a historical fact, not a live
  // dislocation.
  const lastDate = aligned.dates.at(-1)!;
  const observedMs = Date.parse(options.observedAt);
  const lastDateMs = Date.parse(lastDate + "T00:00:00.000Z");
  const stalenessDays =
    Number.isFinite(observedMs) && Number.isFinite(lastDateMs)
      ? (observedMs - lastDateMs) / 86_400_000
      : Number.NaN;
  if (!(stalenessDays >= -1 && stalenessDays <= options.maxStalenessDays)) {
    return undefined;
  }

  const latest = spread.at(-1)!;
  const z = (latest - mean) / std;
  if (Math.abs(z) < options.entryZ) {
    return undefined;
  }

  // log(A) - log(B) high => A ran ahead of B => sell A / buy B.
  const longLeg = z < 0 ? a : b;
  const shortLeg = z < 0 ? b : a;
  const firstDate = aligned.dates[0];
  return {
    id: `${longLeg}+${shortLeg}:${lastDate}`,
    longLeg,
    shortLeg,
    correlation,
    zScore: z,
    adfT,
    spreadWindowDays: aligned.a.length,
    firstDate,
    lastDate,
    confidence: options.baseConfidence,
    evidence: [
      `${longLeg}/${shortLeg} return correlation=${correlation.toFixed(3)} (>= ${options.correlationThreshold})`,
      `log-spread z=${z.toFixed(2)} over ${aligned.a.length} shared sessions (${firstDate}..${lastDate})`,
      `ADF t=${adfT.toFixed(2)} <= 5% cutoff ${cutoff.toFixed(2)} (mean-reverting, not drifting)`,
      `max single-session log-ratio jump=${maxDailyJump.toFixed(3)} (no unadjusted split discontinuity)`,
    ],
    falsifier:
      "a correlation breakdown (earnings surprise, merger, index rebalance) or a regime shift in the spread invalidates the reversion assumption; this is a research hypothesis, not an executable pair order",
    boundary: PAIR_OPPORTUNITY_BOUNDARY,
    executionAuthority: "none",
    rank: Math.abs(z) * correlation,
  };
}

/**
 * Scan every unordered pair in `pool`, returning the strongest non-overlapping dislocations.
 * Caller supplies the dated close history (typically the persisted bar ledger) so this function
 * performs no I/O and is deterministic under tests.
 */
export function scanPairOpportunities(
  pool: ReadonlyMap<string, readonly RelativeValueBar[]>,
  options: PairOpportunityScanOptions,
): readonly PairOpportunity[] {
  const cfg = {
    observedAt: options.observedAt,
    correlationThreshold: options.correlationThreshold ?? 0.8,
    correlationWindow: options.correlationWindow ?? 120,
    spreadWindow: options.spreadWindow ?? 60,
    minSpreadPoints: options.minSpreadPoints ?? 30,
    entryZ: options.entryZ ?? 2,
    baseConfidence: options.baseConfidence ?? 0.4,
    maxPairs: options.maxPairs ?? 5,
    maxStalenessDays: options.maxStalenessDays ?? 5,
  };
  const coherent =
    Number.isFinite(cfg.correlationThreshold) &&
    cfg.correlationThreshold > 0 &&
    cfg.correlationThreshold <= 1 &&
    Number.isInteger(cfg.correlationWindow) &&
    cfg.correlationWindow > 1 &&
    Number.isInteger(cfg.spreadWindow) &&
    cfg.spreadWindow > 1 &&
    Number.isInteger(cfg.minSpreadPoints) &&
    cfg.minSpreadPoints > 1 &&
    Number.isFinite(cfg.entryZ) &&
    cfg.entryZ > 0 &&
    Number.isFinite(cfg.baseConfidence) &&
    cfg.baseConfidence >= 0 &&
    cfg.baseConfidence <= 1 &&
    Number.isInteger(cfg.maxPairs) &&
    cfg.maxPairs >= 0 &&
    Number.isFinite(cfg.maxStalenessDays) &&
    cfg.maxStalenessDays >= 0;
  if (!coherent) {
    return [];
  }

  const instruments = [...pool.keys()].toSorted();
  const candidates: PairEvaluation[] = [];
  for (let i = 0; i < instruments.length; i += 1) {
    for (let j = i + 1; j < instruments.length; j += 1) {
      const a = instruments[i];
      const b = instruments[j];
      const barsA = pool.get(a);
      const barsB = pool.get(b);
      if (!barsA?.length || !barsB?.length) {
        continue;
      }
      const evaluated = evaluatePair(a, b, barsA, barsB, cfg);
      if (evaluated) {
        candidates.push(evaluated);
      }
    }
  }
  candidates.sort((x, y) => y.rank - x.rank || x.id.localeCompare(y.id));

  const used = new Set<string>();
  const emitted: PairOpportunity[] = [];
  for (const candidate of candidates) {
    if (emitted.length >= cfg.maxPairs) {
      break;
    }
    if (used.has(candidate.longLeg) || used.has(candidate.shortLeg)) {
      continue;
    }
    used.add(candidate.longLeg);
    used.add(candidate.shortLeg);
    const { rank: _rank, ...opportunity } = candidate;
    emitted.push(opportunity);
  }
  return emitted;
}
