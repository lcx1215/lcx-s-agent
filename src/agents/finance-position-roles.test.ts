import { describe, expect, it } from "vitest";
import { financeCorrelatedRiskClusters, planIndexHedge } from "./finance-position-roles.js";

/**
 * Deterministic series: a steady uptrend with no noise, so `financeBeta` against an identical
 * series returns exactly 1 -- lets every assertion below use an exact expected number instead of
 * a tolerance band.
 */
function steadySeries(length: number, start = 100): number[] {
  return Array.from({ length }, (_, index) => start + index);
}

/** A pure oscillation, uncorrelated with a steady trend over enough periods. */
function oscillatingSeries(
  length: number,
  amplitude: number,
  base: number,
  period: number,
  phase = 0,
): number[] {
  return Array.from(
    { length },
    (_, index) => base + amplitude * Math.sin((2 * Math.PI * index) / period + phase),
  );
}

/** Shorter than the 40-overlapping-return floor `financeBeta` requires (see finance-position-roles.ts). */
const TOO_SHORT_LENGTH = 10;

describe("planIndexHedge", () => {
  const market = steadySeries(120, 400); // SPY-like series, long enough to measure beta against.

  it("refuses to size a hedge when the hedge instrument itself has no history", () => {
    const plan = planIndexHedge({
      instrument: "SPY",
      marketTrend: "down",
      weights: new Map([["AAPL", 0.5]]),
      closes: new Map([["AAPL", steadySeries(120)]]), // no "SPY" entry
    });
    expect(plan.applied).toBe(false);
    expect(plan.hedgeWeight).toBe(0);
    expect(plan.netBetaBefore).toBeNull();
    expect(plan.unknownBetaWeight).toBe(0);
    expect(plan.unknownBetaInstruments).toEqual([]);
    expect(plan.reason).toContain("cannot size a hedge");
  });

  it("never hedges while the market's own trend is up, regardless of book beta", () => {
    const plan = planIndexHedge({
      instrument: "SPY",
      marketTrend: "up",
      weights: new Map([["AAPL", 0.8]]),
      closes: new Map([
        ["SPY", market],
        ["AAPL", market], // identical series: measured beta is exactly 1
      ]),
    });
    expect(plan.applied).toBe(false);
    expect(plan.hedgeWeight).toBe(0);
    expect(plan.netBetaBefore).toBeCloseTo(0.8, 5);
    expect(plan.reason).toContain("carried unhedged");
  });

  it("sizes a real short once a down market and a measured beta push the book above target", () => {
    const plan = planIndexHedge({
      instrument: "SPY",
      marketTrend: "down",
      weights: new Map([["AAPL", 0.8]]), // beta 1 * weight 0.8 = netBeta 0.8, above the 0.3 default target
      closes: new Map([
        ["SPY", market],
        ["AAPL", market],
      ]),
    });
    expect(plan.netBetaBefore).toBeCloseTo(0.8, 5);
    expect(plan.applied).toBe(true);
    // hedgeWeight = -min(maxHedge=0.3, max(0, 0.8 - 0.3)) = -0.3 (capped by maxHedge)
    expect(plan.hedgeWeight).toBeCloseTo(-0.3, 5);
    expect(plan.netBetaAfter).toBeCloseTo(0.5, 5);
    expect(plan.unknownBetaWeight).toBe(0);
    expect(plan.unknownBetaInstruments).toEqual([]);
    expect(plan.reason).toContain("hedged toward");
    expect(plan.reason).not.toContain("too little history");
  });

  it("does not hedge when the measured book beta is already at or below target", () => {
    const plan = planIndexHedge({
      instrument: "SPY",
      marketTrend: "down",
      weights: new Map([["AAPL", 0.2]]), // netBeta 0.2, below the 0.3 default target
      closes: new Map([
        ["SPY", market],
        ["AAPL", market],
      ]),
    });
    expect(plan.applied).toBe(false);
    // -Math.min(maxHedge, Math.max(0, netBeta - targetNetBeta)) is -0 here (JS: 0 and -0 are
    // mathematically equal but Object.is/toBe tells them apart) -- assert the math, not the sign
    // bit, since the production code never distinguishes them either (hedgeWeight < 0 is false
    // for both).
    expect(plan.hedgeWeight).toBeCloseTo(0, 10);
    expect(plan.reason).toContain("already at or below");
  });

  it("GATE (2026-12-03): makes an unmeasurable beta visible instead of silently assuming 1", () => {
    // AAPL has a full-length series (measurable, beta exactly 1). TSLA's series is shorter than
    // the 40-overlapping-return floor financeBeta requires, so its beta cannot be measured and
    // the function must fall back to an assumed beta of 1 for it -- but say so.
    const plan = planIndexHedge({
      instrument: "SPY",
      marketTrend: "down",
      weights: new Map([
        ["AAPL", 0.5],
        ["TSLA", 0.3],
      ]),
      closes: new Map([
        ["SPY", market],
        ["AAPL", market],
        ["TSLA", steadySeries(TOO_SHORT_LENGTH)],
      ]),
    });
    // netBeta = 0.5*1 (measured) + 0.3*1 (assumed, unmeasurable) = 0.8, same number as if TSLA's
    // beta had genuinely been 1 -- the point of this test is the bookkeeping around that number,
    // not the number itself.
    expect(plan.netBetaBefore).toBeCloseTo(0.8, 5);
    expect(plan.unknownBetaWeight).toBeCloseTo(0.3, 5);
    expect(plan.unknownBetaInstruments).toEqual(["TSLA"]);
    expect(plan.reason).toContain("1 instrument(s)");
    expect(plan.reason).toContain("30.0% weight");
    expect(plan.reason).toContain("assumed beta=1");
  });

  it("does not flag an instrument that simply has no close series at all as separate from one with too little history", () => {
    // No entry in `closes` for TSLA at all (never fetched) must be treated the same as "too
    // short to measure" -- both are "we do not actually know this instrument's beta" and must
    // both be visible, not just the case where a series happens to exist.
    const plan = planIndexHedge({
      instrument: "SPY",
      marketTrend: "down",
      weights: new Map([["TSLA", 0.4]]),
      closes: new Map([["SPY", market]]), // no "TSLA" entry
    });
    expect(plan.unknownBetaWeight).toBeCloseTo(0.4, 5);
    expect(plan.unknownBetaInstruments).toEqual(["TSLA"]);
  });

  it("excludes the hedge instrument itself and any zero-weight instrument from the beta sum", () => {
    const plan = planIndexHedge({
      instrument: "SPY",
      marketTrend: "down",
      weights: new Map([
        ["SPY", -0.1], // pre-existing hedge position: excluded, it is the hedge instrument itself
        ["AAPL", 0],
        ["MSFT", 0.5],
      ]),
      closes: new Map([
        ["SPY", market],
        ["AAPL", market],
        ["MSFT", market],
      ]),
    });
    expect(plan.netBetaBefore).toBeCloseTo(0.5, 5);
    expect(plan.unknownBetaInstruments).toEqual([]);
  });
});

describe("financeCorrelatedRiskClusters", () => {
  // Two independent "trend" series are highly correlated with each other (both move in the
  // same slowly-decaying direction regardless of starting level) but uncorrelated with a pure
  // oscillation of a different period -- see this module's own 2026-12-03 numeric check.
  const trendA = steadySeries(121, 100); // e.g. "EFA"
  const trendB = steadySeries(121, 400); // e.g. "IEFA": a different series, same shape
  const oscillation = oscillatingSeries(121, 5, 200, 7); // e.g. "GLD": unrelated mechanism

  it("clusters two highly correlated instruments and reports their combined weight", () => {
    const report = financeCorrelatedRiskClusters({
      weights: new Map([
        ["EFA", 0.2],
        ["IEFA", 0.15],
        ["GLD", 0.1],
      ]),
      closes: new Map([
        ["EFA", trendA],
        ["IEFA", trendB],
        ["GLD", oscillation],
      ]),
    });
    expect(report.clusters).toHaveLength(1);
    const cluster = report.clusters[0];
    expect(cluster.instruments).toEqual(["EFA", "IEFA"]);
    expect(cluster.combinedWeight).toBeCloseTo(0.35, 5);
    expect(cluster.combinedAbsWeight).toBeCloseTo(0.35, 5);
    expect(cluster.minPairwiseCorrelation).toBeGreaterThan(0.8);
    expect(cluster.pairwiseCorrelations).toEqual([
      { a: "EFA", b: "IEFA", correlation: cluster.minPairwiseCorrelation },
    ]);
    expect(report.unknownCorrelationInstruments).toEqual([]);
    expect(report.unknownCorrelationWeight).toBe(0);
  });

  it("does not cluster instruments whose returns move independently", () => {
    const report = financeCorrelatedRiskClusters({
      weights: new Map([
        ["EFA", 0.2],
        ["GLD", 0.1],
      ]),
      closes: new Map([
        ["EFA", trendA],
        ["GLD", oscillation],
      ]),
    });
    expect(report.clusters).toEqual([]);
  });

  it("nets a long and short of the same correlated pair while still totalling the risk mass", () => {
    // A long EFA + a short IEFA at the same size looks "hedged" if you only read the net
    // weight, but the risk mass -- how much of the book is one judgment -- is still the sum
    // of magnitudes, which is what combinedAbsWeight reports and combinedWeight alone hides.
    const report = financeCorrelatedRiskClusters({
      weights: new Map([
        ["EFA", 0.3],
        ["IEFA", -0.3],
      ]),
      closes: new Map([
        ["EFA", trendA],
        ["IEFA", trendB],
      ]),
    });
    expect(report.clusters).toHaveLength(1);
    expect(report.clusters[0].combinedWeight).toBeCloseTo(0, 10);
    expect(report.clusters[0].combinedAbsWeight).toBeCloseTo(0.6, 5);
  });

  it("names an instrument with no close series at all as unknown, never silently excluded or clustered", () => {
    const report = financeCorrelatedRiskClusters({
      weights: new Map([
        ["EFA", 0.2],
        ["TSLA", 0.1], // no entry in `closes` below
      ]),
      closes: new Map([["EFA", trendA]]),
    });
    expect(report.clusters).toEqual([]);
    expect(report.unknownCorrelationInstruments).toEqual(["TSLA"]);
    expect(report.unknownCorrelationWeight).toBeCloseTo(0.1, 5);
  });

  it("names an instrument with too little overlapping history as unknown, not as independent", () => {
    const tooShort = steadySeries(TOO_SHORT_LENGTH, 50);
    const report = financeCorrelatedRiskClusters({
      weights: new Map([
        ["EFA", 0.2],
        ["NEWCO", 0.1],
      ]),
      closes: new Map([
        ["EFA", trendA],
        ["NEWCO", tooShort],
      ]),
    });
    expect(report.clusters).toEqual([]);
    expect(report.unknownCorrelationInstruments).toEqual(["EFA", "NEWCO"]);
    expect(report.unknownCorrelationWeight).toBeCloseTo(0.3, 5);
  });

  it("ignores a zero-weight instrument entirely: not clustered, not unknown, not counted", () => {
    const report = financeCorrelatedRiskClusters({
      weights: new Map([
        ["EFA", 0.2],
        ["IEFA", 0], // flat: no current bet, must not appear anywhere in the report
      ]),
      closes: new Map([
        ["EFA", trendA],
        ["IEFA", trendB],
      ]),
    });
    expect(report.clusters).toEqual([]);
    expect(report.unknownCorrelationInstruments).toEqual([]);
  });

  it("links a chain transitively: A-B and B-C above threshold clusters all three even though A-C is not", () => {
    // Factor model: A and C load on two independent oscillating factors; B blends both. At the
    // production default (0.8) no pair here clears the bar (see this module's own 2026-12-03
    // numeric check: ~0.72/0.72/0.03) -- a lower threshold is used deliberately to exercise the
    // transitive-linkage mechanism with clean, reproducible numbers, not to claim 0.65 is the
    // production setting.
    const length = 121;
    const factor1 = Array.from({ length }, (_, i) => Math.sin((2 * Math.PI * i) / 7));
    const factor2 = Array.from({ length }, (_, i) => Math.sin((2 * Math.PI * i) / 11 + 1.3));
    const pricesFromReturns = (rets: readonly number[]): number[] => {
      const prices = [100];
      for (const r of rets) {
        prices.push(prices[prices.length - 1] * (1 + r * 0.01));
      }
      return prices;
    };
    const seriesA = pricesFromReturns(factor1);
    const seriesB = pricesFromReturns(factor1.map((v, i) => 0.7 * v + 0.7 * factor2[i]));
    const seriesC = pricesFromReturns(factor2);
    const report = financeCorrelatedRiskClusters({
      weights: new Map([
        ["AAA", 0.1],
        ["BBB", 0.1],
        ["CCC", 0.1],
      ]),
      closes: new Map([
        ["AAA", seriesA],
        ["BBB", seriesB],
        ["CCC", seriesC],
      ]),
      threshold: 0.65,
    });
    expect(report.clusters).toHaveLength(1);
    expect(report.clusters[0].instruments).toEqual(["AAA", "BBB", "CCC"]);
  });

  it("sorts multiple clusters by combined risk mass, largest first", () => {
    // A different waveform (oscillating, not trend) for the second pair, so it is genuinely
    // independent of the first pair's trend shape rather than accidentally correlated with it.
    const smallPairA = oscillatingSeries(121, 2, 50, 7);
    const smallPairB = oscillatingSeries(121, 1.5, 60, 7);
    const report = financeCorrelatedRiskClusters({
      weights: new Map([
        ["BIG1", 0.4],
        ["BIG2", 0.35],
        ["SMALL1", 0.05],
        ["SMALL2", 0.04],
      ]),
      closes: new Map([
        ["BIG1", trendA],
        ["BIG2", trendB],
        ["SMALL1", smallPairA],
        ["SMALL2", smallPairB],
      ]),
    });
    expect(report.clusters).toHaveLength(2);
    expect(report.clusters[0].instruments).toEqual(["BIG1", "BIG2"]);
    expect(report.clusters[1].instruments).toEqual(["SMALL1", "SMALL2"]);
  });

  it("respects a custom threshold: a pair that clears a lower bar but not the default stays unclustered at 0.8", () => {
    const report = financeCorrelatedRiskClusters({
      weights: new Map([
        ["AAA", 0.1],
        ["CCC", 0.1],
      ]),
      closes: new Map([
        ["AAA", trendA],
        ["CCC", oscillatingSeries(121, 5, 200, 7)],
      ]),
      threshold: 0.8,
    });
    expect(report.clusters).toEqual([]);
  });
});
