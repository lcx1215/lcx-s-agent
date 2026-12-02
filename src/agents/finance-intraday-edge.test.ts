import { describe, expect, it } from "vitest";
import {
  conditionFinanceRiskFraction,
  financeEdgeCohortFromMethod,
  shouldBlockFinanceEntry,
  summarizeFinanceEdgeSeries,
  type FinanceEdgeCohort,
} from "./finance-intraday-edge.js";

const cohort = (overrides: Partial<FinanceEdgeCohort> = {}): FinanceEdgeCohort => ({
  matchedLotCount: 40,
  fullyClosedEntryCount: 20,
  netPnlMean: 10,
  netPnlStandardError: 1,
  netPnlWinRate: 0.6,
  costsVerified: true,
  ...overrides,
});

describe("conditional risk fraction from measured net outcomes", () => {
  it("keeps the declared fraction when the sample is too small or costs are unverified", () => {
    expect(conditionFinanceRiskFraction({ cohort: cohort({ matchedLotCount: 29 }) })).toMatchObject(
      {
        multiplier: 1,
        verdict: "insufficient_sample",
      },
    );
    expect(
      conditionFinanceRiskFraction({ cohort: cohort({ fullyClosedEntryCount: 9 }) }),
    ).toMatchObject({ multiplier: 1, verdict: "insufficient_sample" });
    expect(
      conditionFinanceRiskFraction({ cohort: cohort({ costsVerified: false }) }),
    ).toMatchObject({ multiplier: 1, verdict: "unverified_costs" });
    expect(conditionFinanceRiskFraction({ cohort: cohort({ netPnlMean: null }) })).toMatchObject({
      multiplier: 1,
      verdict: "insufficient_sample",
    });
  });
  it("shrinks to the floor when the measured net mean is not positive", () => {
    expect(conditionFinanceRiskFraction({ cohort: cohort({ netPnlMean: 0 }) })).toMatchObject({
      multiplier: 0.5,
      verdict: "non_positive_mean",
    });
    expect(conditionFinanceRiskFraction({ cohort: cohort({ netPnlMean: -3 }) })).toMatchObject({
      multiplier: 0.5,
      verdict: "non_positive_mean",
    });
  });
  // 2026-11-24: a positive mean that is merely noisy keeps the full fraction (owner: run Paper
  // boldly); only a measured non-positive mean shrinks it.
  it("keeps the full fraction when a positive mean's lower bound crosses zero", () => {
    expect(
      conditionFinanceRiskFraction({ cohort: cohort({ netPnlMean: 10, netPnlStandardError: 12 }) }),
    ).toMatchObject({ multiplier: 1, verdict: "weak" });
  });
  it("never widens risk, even for an implausibly strong sample", () => {
    expect(
      conditionFinanceRiskFraction({
        cohort: cohort({ netPnlMean: 1e6, netPnlStandardError: 0.01 }),
      }),
    ).toMatchObject({ multiplier: 1, verdict: "supported" });
  });
  it("treats the per-lot net as usable even when the book-wide net is unallocated", () => {
    expect(
      financeEdgeCohortFromMethod({
        matchedLotCount: 40,
        fullyClosedEntryCount: 20,
        netPnlMean: 10,
        netPnlStandardError: 1,
        netPnlWinRate: 0.6,
        netMatchedPnl: null,
      }),
    ).toMatchObject({ costsVerified: true });
    // Without a per-lot mean there is nothing to judge, even if a book total exists.
    expect(
      financeEdgeCohortFromMethod({
        matchedLotCount: 40,
        fullyClosedEntryCount: 20,
        netPnlMean: null,
        netPnlStandardError: null,
        netPnlWinRate: null,
        netMatchedPnl: 100,
      }),
    ).toMatchObject({ costsVerified: false });
  });
});

describe("negative-edge entry block", () => {
  // 2026-11-24: the block uses the entry-clustered error (40 lots / 20 entries -> x sqrt(2)) at the
  // one-sided 95% band (1.645): upper = -5 + 1.645 * sqrt(2) = -2.674.
  it("blocks only when the optimistic bound is still negative", () => {
    const blocked = shouldBlockFinanceEntry({
      cohort: cohort({ netPnlMean: -5, netPnlStandardError: 1 }),
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.upperBound).toBeCloseTo(-5 + 1.645 * Math.SQRT2, 6);
    expect(
      shouldBlockFinanceEntry({ cohort: cohort({ netPnlMean: -0.5, netPnlStandardError: 1 }) }),
    ).toMatchObject({
      blocked: false,
    });
    expect(
      shouldBlockFinanceEntry({ cohort: cohort({ netPnlMean: 10, netPnlStandardError: 1 }) }),
    ).toMatchObject({
      blocked: false,
    });
  });
  it("never blocks on a sample it cannot trust", () => {
    expect(shouldBlockFinanceEntry({ cohort: cohort({ costsVerified: false }) })).toMatchObject({
      blocked: false,
    });
    expect(shouldBlockFinanceEntry({ cohort: cohort({ matchedLotCount: 29 }) })).toMatchObject({
      blocked: false,
    });
    expect(shouldBlockFinanceEntry({ cohort: cohort({ netPnlMean: null }) })).toMatchObject({
      blocked: false,
    });
  });
});

describe("rolling edge series", () => {
  it("is unknown until both windows exist", () => {
    expect(summarizeFinanceEdgeSeries([1, 2, 3])).toMatchObject({
      trend: "unknown",
      rollingMean: null,
      priorMean: null,
      halfLifeLotsEstimate: null,
    });
    expect(summarizeFinanceEdgeSeries([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toMatchObject({
      trend: "unknown",
      rollingMean: 5.5,
      priorMean: null,
    });
  });
  it("calls a stable window flat and never invents a half-life", () => {
    expect(summarizeFinanceEdgeSeries([...Array(40).fill(10)])).toMatchObject({
      trend: "flat",
      rollingMean: 10,
      priorMean: 10,
      halfLifeLotsEstimate: null,
    });
  });
  it("detects decay and reports a heuristic half-life in lots", () => {
    const series = [...Array(20).fill(10), ...Array(20).fill(4)];
    expect(summarizeFinanceEdgeSeries(series)).toMatchObject({
      trend: "decaying",
      rollingMean: 4,
      priorMean: 10,
      // 20 * ln2 / ln(1/0.4) = 15.1 lots.
      halfLifeLotsEstimate: 15.1,
    });
  });
  it("detects improvement without claiming a half-life", () => {
    expect(summarizeFinanceEdgeSeries([...Array(20).fill(4), ...Array(20).fill(10)])).toMatchObject(
      { trend: "improving", halfLifeLotsEstimate: null },
    );
  });
  it("rejects an unusable window instead of guessing one", () => {
    expect(() => summarizeFinanceEdgeSeries([1, 2], { window: 1 })).toThrow(
      "invalid edge series window",
    );
    expect(() => summarizeFinanceEdgeSeries([1, 2], { window: 5, minWindow: 6 })).toThrow(
      "invalid edge series window",
    );
  });
});
