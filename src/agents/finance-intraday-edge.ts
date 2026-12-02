/**
 * Conditional risk sizing from measured, per-rule realized outcomes.
 *
 * The critique this answers: a fixed risk fraction is auditable but static — it keeps
 * risking the same amount after the edge has decayed. This module reads the *measured*
 * net P&L cohort of the exact rule version that produced the candidate and returns a
 * multiplier for the planned risk fraction.
 *
 * Boundaries, deliberately narrow:
 * - It can only shrink the fraction. `multiplier` is in (0, 1]; it never widens risk and
 *   never overrides a cap, a gate, or the declared strategy.
 * - It is inert without a verified net sample. Missing or unverified evidence keeps the
 *   base fraction and says so; a diagnostic gap is not grounds for a trading halt.
 * - Matched lots are partial fills, so the thresholds require both a lot count and a
 *   fully-closed-entry count. Thirty partial lots from one entry is one trade, not thirty.
 * - It is not a significance test. Shrinking acts on one standard error (reversible);
 *   blocking entries acts on 1.645 standard errors (one-sided 95%), because a block is
 *   close to terminal. Both use the entry-clustered error, not the per-lot one: lots of
 *   one entry share its outcome, so the per-lot error understates the uncertainty.
 */
import { SHRINK_Z, TERMINAL_Z, clusteredStandardError } from "./finance-confidence-bounds.js";

export const FINANCE_EDGE_CONDITIONING_POLICY = Object.freeze({
  /** Partial FIFO matches accumulate quickly; require enough before reading a mean. */
  minMatchedLots: 30,
  /** Distinct fully closed entries, so one large trade cannot masquerade as a sample. */
  minClosedEntries: 10,
  /** Shrink bound: mean minus this many (entry-clustered) standard errors. */
  standardErrorBand: SHRINK_Z,
  /** Block bound: mean plus this many (entry-clustered) standard errors must stay below zero. */
  blockStandardErrorBand: TERMINAL_Z,
  /** Never shrink below half of the declared risk fraction. */
  multiplierFloor: 0.5,
  /** Positive mean whose lower bound crosses zero keeps the full fraction (owner: run boldly). */
  weakMultiplier: 1,
});

function cohortStandardError(cohort: {
  netPnlStandardError: number | null;
  matchedLotCount: number;
  fullyClosedEntryCount: number;
}): number {
  return clusteredStandardError(
    cohort.netPnlStandardError as number,
    cohort.matchedLotCount,
    cohort.fullyClosedEntryCount,
  );
}

export type FinanceEdgeCohort = Readonly<{
  matchedLotCount: number;
  fullyClosedEntryCount: number;
  netPnlMean: number | null;
  netPnlStandardError: number | null;
  netPnlWinRate: number | null;
  costsVerified: boolean;
}>;

export type FinanceRiskFractionConditioning = Readonly<{
  multiplier: number;
  verdict: "insufficient_sample" | "unverified_costs" | "non_positive_mean" | "weak" | "supported";
  reasons: readonly string[];
}>;

/** Shape of the per-method cohort produced by broker FIFO attribution. */
export type FinanceEdgeMethodCohort = Readonly<{
  matchedLotCount: number;
  fullyClosedEntryCount: number;
  netPnlMean: number | null;
  netPnlStandardError: number | null;
  netPnlWinRate: number | null;
  netMatchedPnl: number | null;
}>;

export function financeEdgeCohortFromMethod(method: FinanceEdgeMethodCohort): FinanceEdgeCohort {
  return Object.freeze({
    matchedLotCount: method.matchedLotCount,
    fullyClosedEntryCount: method.fullyClosedEntryCount,
    netPnlMean: method.netPnlMean,
    netPnlStandardError: method.netPnlStandardError,
    netPnlWinRate: method.netPnlWinRate,
    // Per-lot net already subtracts allocated cash fees. A book-wide `netMatchedPnl` is
    // null whenever any fee is unallocated, which would make this gate silently inert.
    // Unallocated fees can only make the true net worse, so acting on the allocated-only
    // bound is the conservative direction: it never turns a losing rule into a safe one.
    costsVerified: method.netPnlMean !== null,
  });
}

export type FinanceEdgeSeriesSummary = Readonly<{
  sampleCount: number;
  rollingWindowLots: number;
  rollingMean: number | null;
  priorMean: number | null;
  trend: "unknown" | "flat" | "improving" | "decaying";
  /**
   * Heuristic only: lots until the rolling mean halves, from the ratio between the
   * latest window and the window before it, assuming exponential decay. It is not a
   * fitted decay constant and it is null unless the trend is actually decaying.
   */
  halfLifeLotsEstimate: number | null;
}>;

/**
 * Compare the latest window of realized net P&L with the window before it.
 *
 * This answers "is the edge still there", not "is the edge real". Both questions need
 * different evidence: the second needs a hypothesis test, the first only needs a
 * consistent, auditable comparison over a fixed number of matched lots.
 */
export function summarizeFinanceEdgeSeries(
  values: readonly number[],
  options: { window?: number; minWindow?: number } = {},
): FinanceEdgeSeriesSummary {
  const window = options.window ?? 20;
  const minWindow = options.minWindow ?? 10;
  if (
    !Number.isInteger(window) ||
    window < 2 ||
    !Number.isInteger(minWindow) ||
    minWindow < 2 ||
    minWindow > window
  ) {
    throw new Error("invalid edge series window");
  }
  const series = values.filter((value) => Number.isFinite(value));
  const sampleCount = series.length;
  if (sampleCount < minWindow) {
    return Object.freeze({
      sampleCount,
      rollingWindowLots: sampleCount,
      rollingMean: null,
      priorMean: null,
      trend: "unknown" as const,
      halfLifeLotsEstimate: null,
    });
  }
  const mean = (rows: readonly number[]) => rows.reduce((sum, row) => sum + row, 0) / rows.length;
  const rolling = series.slice(-window);
  const rollingMean = mean(rolling);
  const prior = series.slice(Math.max(0, sampleCount - 2 * window), sampleCount - window);
  if (prior.length < minWindow) {
    return Object.freeze({
      sampleCount,
      rollingWindowLots: rolling.length,
      rollingMean,
      priorMean: null,
      trend: "unknown" as const,
      halfLifeLotsEstimate: null,
    });
  }
  const priorMean = mean(prior);
  const trend =
    priorMean > 0
      ? rollingMean <= priorMean * 0.5
        ? ("decaying" as const)
        : rollingMean >= priorMean * 1.5
          ? ("improving" as const)
          : ("flat" as const)
      : rollingMean > 0
        ? ("improving" as const)
        : ("flat" as const);
  const ratio = priorMean > 0 ? rollingMean / priorMean : null;
  const halfLifeLotsEstimate =
    trend === "decaying" && ratio !== null && ratio > 0 && ratio < 1
      ? Number(((window * Math.LN2) / Math.log(1 / ratio)).toFixed(1))
      : null;
  return Object.freeze({
    sampleCount,
    rollingWindowLots: rolling.length,
    rollingMean,
    priorMean,
    trend,
    halfLifeLotsEstimate,
  });
}

export type FinanceEdgeEntryVerdict = Readonly<{
  blocked: boolean;
  reason: string;
  mean: number | null;
  standardError: number | null;
  /** Mean plus one standard error: the optimistic bound of the measured cohort. */
  upperBound: number | null;
}>;

/**
 * Ruthless, but only where the evidence is one-sided.
 *
 * Shrinking a negative-expectancy rule just loses more slowly. This blocks new entries
 * when the *optimistic* bound of the measured net cohort is still negative — mean plus
 * one standard error below zero. It is deliberately not "the mean is negative": a noisy
 * negative mean is a reason to size down, not to stop trading.
 */
export function shouldBlockFinanceEntry(input: {
  cohort: FinanceEdgeCohort;
  policy?: typeof FINANCE_EDGE_CONDITIONING_POLICY;
}): FinanceEdgeEntryVerdict {
  const policy = input.policy ?? FINANCE_EDGE_CONDITIONING_POLICY;
  const cohort = input.cohort;
  const allow = (reason: string): FinanceEdgeEntryVerdict =>
    Object.freeze({
      blocked: false,
      reason,
      mean: cohort.netPnlMean,
      standardError: cohort.netPnlStandardError,
      upperBound: null,
    });
  if (!cohort.costsVerified) {
    return allow("net P&L is not cost-verified; no measured block");
  }
  if (
    cohort.netPnlMean === null ||
    cohort.netPnlStandardError === null ||
    !Number.isFinite(cohort.netPnlMean) ||
    !Number.isFinite(cohort.netPnlStandardError) ||
    cohort.netPnlStandardError < 0
  ) {
    return allow("net mean or dispersion is unavailable; no measured block");
  }
  if (
    cohort.matchedLotCount < policy.minMatchedLots ||
    cohort.fullyClosedEntryCount < policy.minClosedEntries
  ) {
    return allow(
      `cohort ${cohort.matchedLotCount} lots / ${cohort.fullyClosedEntryCount} closed entries is below the block sample`,
    );
  }
  const clusteredSe = cohortStandardError(cohort);
  const blockBand =
    (policy as { blockStandardErrorBand?: number }).blockStandardErrorBand ?? TERMINAL_Z;
  const upperBound = cohort.netPnlMean + blockBand * clusteredSe;
  if (upperBound >= 0) {
    return Object.freeze({
      blocked: false,
      reason:
        `optimistic bound ${upperBound.toFixed(4)} per matched lot is not negative; ` +
        "a weak mean shrinks size instead of blocking",
      mean: cohort.netPnlMean,
      standardError: clusteredSe,
      upperBound,
    });
  }
  return Object.freeze({
    blocked: true,
    reason:
      `measured net cohort is negative even at its optimistic bound: ` +
      `mean ${cohort.netPnlMean.toFixed(4)} + ${blockBand}se(entry-clustered) ${clusteredSe.toFixed(4)} = ` +
      `${upperBound.toFixed(4)} over ${cohort.matchedLotCount} matched lots / ` +
      `${cohort.fullyClosedEntryCount} closed entries; new entries refused`,
    mean: cohort.netPnlMean,
    standardError: clusteredSe,
    upperBound,
  });
}

export function conditionFinanceRiskFraction(input: {
  cohort: FinanceEdgeCohort;
  policy?: typeof FINANCE_EDGE_CONDITIONING_POLICY;
}): FinanceRiskFractionConditioning {
  const policy = input.policy ?? FINANCE_EDGE_CONDITIONING_POLICY;
  const cohort = input.cohort;
  const retain = (reasons: readonly string[]): FinanceRiskFractionConditioning =>
    Object.freeze({
      multiplier: 1,
      verdict: "insufficient_sample",
      reasons: Object.freeze([...reasons]),
    });

  if (!cohort.costsVerified) {
    return Object.freeze({
      multiplier: 1,
      verdict: "unverified_costs" as const,
      reasons: Object.freeze(["net P&L is not cost-verified; the base risk fraction is retained"]),
    });
  }
  if (
    cohort.netPnlMean === null ||
    cohort.netPnlStandardError === null ||
    !Number.isFinite(cohort.netPnlMean) ||
    !Number.isFinite(cohort.netPnlStandardError) ||
    cohort.netPnlStandardError < 0
  ) {
    return retain([
      "net P&L mean or dispersion is unavailable; the base risk fraction is retained",
    ]);
  }
  if (
    cohort.matchedLotCount < policy.minMatchedLots ||
    cohort.fullyClosedEntryCount < policy.minClosedEntries
  ) {
    return retain([
      `cohort ${cohort.matchedLotCount} matched lots / ${cohort.fullyClosedEntryCount} closed entries ` +
        `is below ${policy.minMatchedLots}/${policy.minClosedEntries}; the base risk fraction is retained`,
    ]);
  }
  const clusteredSe = cohortStandardError(cohort);
  const lowerBound = cohort.netPnlMean - policy.standardErrorBand * clusteredSe;
  if (cohort.netPnlMean <= 0) {
    return Object.freeze({
      multiplier: policy.multiplierFloor,
      verdict: "non_positive_mean" as const,
      reasons: Object.freeze([
        `measured net mean ${cohort.netPnlMean.toFixed(4)} per matched lot is not positive; ` +
          `risk fraction scaled to ${policy.multiplierFloor}`,
      ]),
    });
  }
  if (lowerBound <= 0) {
    return Object.freeze({
      multiplier: policy.weakMultiplier,
      verdict: "weak" as const,
      reasons: Object.freeze([
        `net mean ${cohort.netPnlMean.toFixed(4)} minus one entry-clustered standard error ${clusteredSe.toFixed(4)} ` +
          `does not clear zero; risk fraction scaled to ${policy.weakMultiplier}`,
      ]),
    });
  }
  return Object.freeze({
    multiplier: 1,
    verdict: "supported" as const,
    reasons: Object.freeze([
      `net mean ${cohort.netPnlMean.toFixed(4)} minus one standard error clears zero; ` +
        "the declared risk fraction is retained",
    ]),
  });
}
