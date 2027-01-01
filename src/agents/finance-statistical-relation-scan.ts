/**
 * Active statistical relation discovery: organise the data, search for regressions, and ask
 * questions that no preset topic, sector, or pair list would have surfaced.
 *
 * The repository already has a substantial quantitative library -- `olsFit`, `regressionDiagnostics`,
 * `correlationTest`, `spuriousRegressionCheck`, `leadLagCorrelation`, `grangerCausality`,
 * `adjustPValues`, `moments`, `autocorrelationFunction`, `adfTest` -- but every one of them is
 * exposed only through `quant-lab-tool.ts`, waiting for a model to name the exact two series and
 * the exact test. Nothing in the production path systematically profiles the tradeable universe
 * or searches for relationships across it. That is a capability sitting idle.
 *
 * This module is the active counterpart. It does two things over a caller-supplied pool:
 *  1. Data profile: per-instrument return moments (volatility, skew, excess kurtosis), short-lag
 *     autocorrelation, and a unit-root verdict on price levels -- the facts a human analyst would
 *     write down before trusting any regression.
 *  2. Relation search: screen all date-aligned pairs, then run the full statistical battery on the
 *     strongest candidates (correlation test, levels-vs-differences spurious check, return
 *     regression diagnostics, lead-lag correlation, Granger predictive precedence), and apply
 *     Benjamini-Hochberg family-wise correction to the whole tested family.
 *
 * Output is OPEN QUESTIONS, never buy/sell directions. A statistically significant relationship is
 * a hypothesis to investigate, not an edge: confounding, regime change, and data artefacts are
 * invisible to every test here. Granger "causality" is named `predictivePrecedence` for that reason.
 * Boundary: `opportunity_candidates_not_orders`, `executionAuthority: "none"`.
 */

import { alignByDate, type RelativeValueBar } from "./finance-relative-value-signal.js";
import { moments, autocorrelationFunction } from "./quant-math-advanced.js";
import { adfTest, adjustPValues, grangerCausality, olsFit } from "./quant-math-foundations.js";
import {
  correlationTest,
  leadLagCorrelation,
  regressionDiagnostics,
  spuriousRegressionCheck,
} from "./quant-math-inference.js";

export const STATISTICAL_RELATION_BOUNDARY = "opportunity_candidates_not_orders" as const;

export type StatisticalFindingKind = "data_profile" | "concurrent_relation" | "lead_lag_relation";

export type StatisticalFinding = Readonly<{
  id: string;
  kind: StatisticalFindingKind;
  instruments: readonly string[];
  label: string;
  evidence: readonly string[];
  falsifier: string;
  nextCheck: string;
  boundary: typeof STATISTICAL_RELATION_BOUNDARY;
  executionAuthority: "none";
}>;

export type StatisticalRelationScanOptions = Readonly<{
  observedAt: string;
  /** Trailing shared sessions. Default 120. */
  historyWindow?: number;
  /** Correlation screen threshold on returns before running the full battery. Default 0.45. */
  screenCorrelation?: number;
  /** Max findings emitted. Default 8. */
  maxItems?: number;
  /** FDR alpha. Default 0.05. */
  alpha?: number;
  /** Max lead/lag in sessions for leadLagCorrelation and Granger. Default 3. */
  maxLag?: number;
  /** Maximum age in days of the last shared session relative to observedAt. Default 5. */
  maxStalenessDays?: number;
}>;

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    // Degenerate inputs (constant series, too few observations, collinearity) are refused,
    // never replaced with zero or a plausible-looking number.
    return undefined;
  }
}

function returns(closes: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < closes.length; i += 1) {
    if (closes[i - 1] > 0 && closes[i] > 0) {
      out.push(closes[i] / closes[i - 1] - 1);
    }
  }
  return out;
}

function fmt(value: number, digits = 3): string {
  return Number.isFinite(value) ? value.toFixed(digits) : "n/a";
}

function fresh(observedAt: string, lastDate: string, maxStalenessDays: number): boolean {
  const observedMs = Date.parse(observedAt);
  const lastMs = Date.parse(lastDate + "T00:00:00.000Z");
  if (!Number.isFinite(observedMs) || !Number.isFinite(lastMs)) {
    return false;
  }
  const age = (observedMs - lastMs) / 86_400_000;
  return age >= -1 && age <= maxStalenessDays;
}

/** Remove a common market factor (SPY) with the existing OLS implementation. */
function residualize(
  dependent: readonly number[],
  factor: readonly number[],
): number[] | undefined {
  if (dependent.length !== factor.length || dependent.length <= 2) {
    return undefined;
  }
  try {
    const fit = olsFit([...dependent], [[...factor]]);
    const beta = fit.coefficients[0];
    return dependent.map((value, index) => value - beta * factor[index]);
  } catch {
    return undefined;
  }
}

/** Market-neutral lead/lag check: a bivariate lead can be a shared beta in disguise. */
function marketNeutralLeadLag(
  retsA: readonly number[],
  retsB: readonly number[],
  marketRets: readonly number[],
  maxLag: number,
): { bestLag: number; bestCorrelation: number } | undefined {
  const resA = residualize(retsA, marketRets);
  const resB = residualize(retsB, marketRets);
  if (!resA || !resB) {
    return undefined;
  }
  try {
    const neutral = leadLagCorrelation(resA, resB, maxLag);
    return { bestLag: neutral.bestLag, bestCorrelation: neutral.bestCorrelation };
  } catch {
    return undefined;
  }
}

type Candidate = {
  a: string;
  b: string;
  aligned: { a: number[]; b: number[]; dates: string[] };
  retsA: number[];
  retsB: number[];
  absCorr: number;
  corrPValue: number;
};

/**
 * Profile the data and actively search for statistical relations across the whole pool.
 * Pure, deterministic, no I/O; the caller owns the pool and its provenance.
 */
export function scanStatisticalRelations(
  pool: ReadonlyMap<string, readonly RelativeValueBar[]>,
  options: StatisticalRelationScanOptions,
): readonly StatisticalFinding[] {
  const cfg = {
    observedAt: options.observedAt,
    historyWindow: options.historyWindow ?? 120,
    screenCorrelation: options.screenCorrelation ?? 0.45,
    maxItems: options.maxItems ?? 8,
    alpha: options.alpha ?? 0.05,
    maxLag: options.maxLag ?? 3,
    maxStalenessDays: options.maxStalenessDays ?? 5,
  };
  const coherent =
    Number.isInteger(cfg.historyWindow) &&
    cfg.historyWindow >= 40 &&
    Number.isFinite(cfg.screenCorrelation) &&
    cfg.screenCorrelation > 0 &&
    cfg.screenCorrelation < 1 &&
    Number.isInteger(cfg.maxItems) &&
    cfg.maxItems >= 0 &&
    Number.isFinite(cfg.alpha) &&
    cfg.alpha > 0 &&
    cfg.alpha < 1 &&
    Number.isInteger(cfg.maxLag) &&
    cfg.maxLag >= 1 &&
    Number.isFinite(cfg.maxStalenessDays) &&
    cfg.maxStalenessDays >= 0;
  if (!coherent) {
    return [];
  }

  const prepared = new Map<
    string,
    { bars: readonly RelativeValueBar[]; closes: number[]; rets: number[]; lastDate: string }
  >();
  for (const [instrument, bars] of pool) {
    const sorted = [...bars]
      .filter((bar) => typeof bar.date === "string" && Number(bar.close) > 0)
      .toSorted((a, b) => a.date.localeCompare(b.date))
      .slice(-cfg.historyWindow);
    if (sorted.length < 40) {
      continue;
    }
    const lastDate = sorted.at(-1)!.date;
    if (!fresh(cfg.observedAt, lastDate, cfg.maxStalenessDays)) {
      continue;
    }
    const closes = sorted.map((bar) => bar.close);
    prepared.set(instrument, { bars: sorted, closes, rets: returns(closes), lastDate });
  }
  const names = [...prepared.keys()].toSorted();
  if (names.length === 0) {
    return [];
  }

  const findings: { finding: StatisticalFinding; score: number }[] = [];

  // ---------------------------------------------------------------------------
  // (1) Univariate data profile: know the shape of each series before relating it.
  // ---------------------------------------------------------------------------
  for (const name of names) {
    const p = prepared.get(name)!;
    const m = safe(() => moments(p.rets));
    const acf = safe(() =>
      autocorrelationFunction({ values: p.rets, maxLag: Math.min(5, cfg.maxLag + 2) }),
    );
    const adf = safe(() => adfTest({ values: p.closes, regression: "drift" }));
    if (m && m.excessKurtosis >= 3) {
      // Compress the tail score logarithmically: an excess kurtosis of 97 is a data-shape
      // observation, not 97x more important than a FDR-significant regression, and letting it
      // dominate the ranking would crowd every relationship out of the output.
      findings.push({
        score: Math.log1p(m.excessKurtosis),
        finding: {
          id: `profile:tail:${name}:${p.lastDate}`,
          kind: "data_profile",
          instruments: [name],
          label: `${name} return distribution has excess kurtosis ${fmt(m.excessKurtosis, 2)} (fat tails)`,
          evidence: [
            `${name} ${p.rets.length} daily returns through ${p.lastDate}: vol=${fmt(m.stdDev * 100, 2)}% skew=${fmt(m.skewness, 2)} excess kurtosis=${fmt(m.excessKurtosis, 2)}`,
            `lag-1 ACF=${acf ? fmt(acf.lags[0] ?? Number.NaN) : "n/a"}; price level ADF=${adf?.verdict ?? "n/a"}`,
          ],
          falsifier:
            "one outlier session or a bad print can manufacture excess kurtosis; a longer or cleaned sample may show a normal tail",
          nextCheck:
            "identify the extreme sessions and check for dated events or data errors before treating tail risk as an opportunity",
          boundary: STATISTICAL_RELATION_BOUNDARY,
          executionAuthority: "none",
        },
      });
    }
    if (acf && acf.lags.length > 0 && acf.significant[0]) {
      findings.push({
        score: Math.abs(acf.lags[0]),
        finding: {
          id: `profile:acf:${name}:${p.lastDate}`,
          kind: "data_profile",
          instruments: [name],
          label: `${name} daily returns show significant lag-1 autocorrelation ${fmt(acf.lags[0])}`,
          evidence: [
            `${name} ${p.rets.length} daily returns through ${p.lastDate}: lag-1 ACF=${fmt(acf.lags[0])} (significance band ${fmt(acf.significanceBand)})`,
            `excess kurtosis=${m ? fmt(m.excessKurtosis, 2) : "n/a"}; price level ADF=${adf?.verdict ?? "n/a"}`,
          ],
          falsifier:
            "a stale bar, non-synchronous closes, or a short sample can produce serial correlation without any tradeable persistence",
          nextCheck:
            "check whether the persistence survives a lag-2 test and whether the print timestamps are synchronous",
          boundary: STATISTICAL_RELATION_BOUNDARY,
          executionAuthority: "none",
        },
      });
    }
  }

  // ---------------------------------------------------------------------------
  // (2) Screen all date-aligned pairs cheaply, then run the full battery on top K.
  // ---------------------------------------------------------------------------
  const candidates: Candidate[] = [];
  // Every date-aligned pair's correlation p-value belongs to the correction family, including
  // pairs below the screening threshold. Screening on |r| and then correcting only survivors is
  // selection-before-correction and understates the family size.
  const screenedCorrPValues: { key: string; pValue: number }[] = [];
  for (let i = 0; i < names.length; i += 1) {
    for (let j = i + 1; j < names.length; j += 1) {
      const a = names[i];
      const b = names[j];
      const aligned = alignByDate(prepared.get(a)!.bars, prepared.get(b)!.bars, cfg.historyWindow);
      if (!aligned || aligned.a.length < 40) {
        continue;
      }
      if (!fresh(cfg.observedAt, aligned.dates.at(-1)!, cfg.maxStalenessDays)) {
        continue;
      }
      const retsA = returns(aligned.a);
      const retsB = returns(aligned.b);
      const test = safe(() => correlationTest(retsA, retsB));
      if (!test) {
        continue;
      }
      screenedCorrPValues.push({ key: `${a}|${b}`, pValue: test.pValue });
      if (Math.abs(test.pearson) < cfg.screenCorrelation) {
        continue;
      }
      candidates.push({
        a,
        b,
        aligned,
        retsA,
        retsB,
        absCorr: Math.abs(test.pearson),
        corrPValue: test.pValue,
      });
    }
  }
  candidates.sort(
    (x, y) => y.absCorr - x.absCorr || x.a.localeCompare(y.a) || x.b.localeCompare(y.b),
  );
  // Do NOT cut down to a top-K shortlist by |r|: selection on the correlation statistic
  // followed by FDR correction on only the selected pairs understates the false-discovery
  // rate for concurrent, lead-lag and Granger tests alike. Evaluate every screened pair.

  type Evaluated = {
    candidate: Candidate;
    corr: NonNullable<ReturnType<typeof correlationTest>>;
    regress: NonNullable<ReturnType<typeof regressionDiagnostics>>;
    spurious: NonNullable<ReturnType<typeof spuriousRegressionCheck>>;
    leadLag: NonNullable<ReturnType<typeof leadLagCorrelation>>;
    grangerAB: NonNullable<ReturnType<typeof grangerCausality>>;
    grangerBA: NonNullable<ReturnType<typeof grangerCausality>>;
    pValues: number[];
  };
  const evaluated: Evaluated[] = [];
  for (const candidate of candidates) {
    const corr = safe(() => correlationTest(candidate.retsA, candidate.retsB));
    const regress = safe(() => regressionDiagnostics(candidate.retsA, candidate.retsB));
    const spurious = safe(() => spuriousRegressionCheck(candidate.aligned.a, candidate.aligned.b));
    const leadLag = safe(() => leadLagCorrelation(candidate.retsA, candidate.retsB, cfg.maxLag));
    const grangerAB = safe(() =>
      grangerCausality({ y: candidate.retsA, x: candidate.retsB, lags: cfg.maxLag }),
    );
    const grangerBA = safe(() =>
      grangerCausality({ y: candidate.retsB, x: candidate.retsA, lags: cfg.maxLag }),
    );
    if (!corr || !regress || !spurious || !leadLag || !grangerAB || !grangerBA) {
      continue;
    }
    // Correct every per-lag test that `leadLagCorrelation` searched, not just the selected
    // peak: with maxLag=3 it checks 7 lags, so adjusting only bestPValue understates the
    // within-pair search family and lets a lucky lag look FDR-significant.
    const pValues = [
      regress.slopePValue,
      ...leadLag.byLag.map((entry) => entry.pValue),
      grangerAB.pValue,
      grangerBA.pValue,
    ];
    evaluated.push({
      candidate,
      corr,
      regress,
      spurious,
      leadLag,
      grangerAB,
      grangerBA,
      pValues,
    });
  }
  // Correct every p-value from the search across the complete screened-pair family: the
  // correlation screen, OLS slope, every searched lead/lag, and both Granger directions. No
  // top-K shortlist is cut by |r| before correction, and nothing is corrected per pair or per
  // lag alone. No relation findings are emitted if either BH family fails.
  const corrFdr =
    screenedCorrPValues.length > 0
      ? safe(() =>
          adjustPValues({
            pValues: screenedCorrPValues.map((item) => item.pValue),
            method: "benjamini_hochberg",
            alpha: cfg.alpha,
          }),
        )
      : undefined;
  const corrQByPair = new Map<string, number>();
  if (corrFdr) {
    screenedCorrPValues.forEach((item, index) => {
      corrQByPair.set(item.key, corrFdr.adjusted[index]);
    });
  }
  const corrQByCandidate = new Map<Candidate, number>();
  for (const candidate of candidates) {
    const q = corrQByPair.get(`${candidate.a}|${candidate.b}`);
    if (q !== undefined) {
      corrQByCandidate.set(candidate, q);
    }
  }
  const confirmatoryAllP = evaluated.flatMap((e) => e.pValues);
  const fdr =
    evaluated.length > 0
      ? safe(() =>
          adjustPValues({
            pValues: confirmatoryAllP,
            method: "benjamini_hochberg",
            alpha: cfg.alpha,
          }),
        )
      : undefined;
  const spyClosesByDate = new Map(
    (prepared.get("SPY")?.bars ?? []).map((bar) => [bar.date, bar.close]),
  );
  let offset = 0;
  for (const e of fdr && corrFdr ? evaluated : []) {
    const q = fdr!.adjusted.slice(offset, offset + e.pValues.length);
    const qSlope = q[0];
    const qLeadLag = q[1 + e.leadLag.byLag.findIndex((entry) => entry.lag === e.leadLag.bestLag)];
    const qGrangerAB = q[q.length - 2];
    const qGrangerBA = q[q.length - 1];
    const qCorr = corrQByCandidate.get(e.candidate) ?? 1;
    offset += e.pValues.length;
    const { a, b, aligned } = e.candidate;
    const lastDate = aligned.dates.at(-1)!;
    const firstDate = aligned.dates[0];
    const shared = `${a}/${b} aligned on ${aligned.a.length} sessions (${firstDate}..${lastDate})`;
    const notSpurious = e.spurious.verdict !== "likely_spurious";

    if (qCorr <= cfg.alpha && qSlope <= cfg.alpha && notSpurious) {
      // A near-identical return series (r>=0.995, R²>=0.99) is usually the same underlying
      // asset via two listings or tracking vehicles (SPY/VOO, EFA/IEFA, GOOG/GOOGL). It is a
      // genuinely significant regression but NOT an opportunity -- reporting it as one would
      // both waste the budget and risk double-counting one economic exposure as two signals.
      const structurallyEquivalent = e.corr.pearson >= 0.995 && e.regress.rSquared >= 0.99;
      findings.push({
        score: structurallyEquivalent ? 0.01 : e.corr.pearson * e.corr.pearson,
        finding: {
          id: structurallyEquivalent
            ? `profile:equivalent:${a}:${b}:${lastDate}`
            : `relation:${a}:${b}:${lastDate}`,
          kind: structurallyEquivalent ? "data_profile" : "concurrent_relation",
          instruments: [a, b],
          label: structurallyEquivalent
            ? `${a}/${b} are statistically indistinguishable exposures (r=${fmt(e.corr.pearson)}, R²=${fmt(e.regress.rSquared)}) -- treat as one, not two signals`
            : `${a}/${b} return regression survives FDR (Pearson r=${fmt(e.corr.pearson)}, R²=${fmt(e.regress.rSquared)}, slope=${fmt(e.regress.slope)})`,
          evidence: [
            shared,
            `Pearson r=${fmt(e.corr.pearson)} (Spearman ${fmt(e.corr.spearman)}, Kendall ${fmt(e.corr.kendallTau)}), raw p=${fmt(e.corr.pValue, 5)}, FDR q=${fmt(qCorr, 5)}`,
            `OLS slope=${fmt(e.regress.slope)} R²=${fmt(e.regress.rSquared)} raw p=${fmt(e.regress.slopePValue, 5)} FDR q=${fmt(qSlope, 5)} Durbin-Watson=${fmt(e.regress.durbinWatson, 2)}`,
            `levels-vs-differences check: ${e.spurious.verdict}, R² drop=${fmt(e.spurious.rSquaredDrop)} (${e.spurious.explanation})`,
          ],
          falsifier:
            "a shared market beta, an unmodelled third factor, or a regime change can produce a significant in-sample regression with no predictive edge",
          nextCheck:
            "test the relationship out of sample and check whether the slope is stable across sub-periods before treating it as an opportunity",
          boundary: STATISTICAL_RELATION_BOUNDARY,
          executionAuthority: "none",
        },
      });
    }

    // Predictive precedence (NOT causation): one series' lagged returns add F-test explanatory
    // power for the other beyond its own history, and the lead-lag peak survives FDR.
    // grangerCausality({ y, x }) tests whether lagged x helps predict y, so grangerBA (y=B, x=A)
    // is A -> B precedence and grangerAB (y=A, x=B) is B -> A. leadLagCorrelation(a, b) pairs
    // a[i] with b[i+lag], so bestLag > 0 means A leads B and bestLag < 0 means B leads A.
    // Require both to name the SAME driver before reporting a direction.
    const leaderAB =
      qLeadLag <= cfg.alpha &&
      e.leadLag.bestLag > 0 &&
      qGrangerBA <= cfg.alpha &&
      e.grangerBA.predictivePrecedence;
    const leaderBA =
      qLeadLag <= cfg.alpha &&
      e.leadLag.bestLag < 0 &&
      qGrangerAB <= cfg.alpha &&
      e.grangerAB.predictivePrecedence;
    const alignedSpyCloses = e.candidate.aligned.dates.map((date) => spyClosesByDate.get(date));
    const spyRets =
      alignedSpyCloses.length > 3 &&
      alignedSpyCloses.every((close) => typeof close === "number" && close > 0)
        ? returns(alignedSpyCloses as number[])
        : undefined;
    // Confounding by a common market factor is the main bivariate Granger false positive. When
    // SPY is in the pool, require the SPY-residualised lead-lag to agree in lag and sign.
    const neutral =
      spyRets !== undefined
        ? safe(() =>
            marketNeutralLeadLag(e.candidate.retsA, e.candidate.retsB, spyRets, cfg.maxLag),
          )
        : undefined;
    const neutralAgrees =
      neutral === undefined
        ? undefined
        : neutral.bestLag === e.leadLag.bestLag &&
          Math.sign(neutral.bestCorrelation) === Math.sign(e.leadLag.bestCorrelation);
    if ((leaderAB || leaderBA) && neutralAgrees !== false) {
      const leader = leaderAB ? a : b;
      const follower = leaderAB ? b : a;
      const granger = leaderAB ? e.grangerBA : e.grangerAB;
      const qGranger = leaderAB ? qGrangerBA : qGrangerAB;
      const leaderLag = leaderAB ? e.leadLag.bestLag : -e.leadLag.bestLag;
      findings.push({
        score: Math.abs(e.leadLag.bestCorrelation),
        finding: {
          id: `leadlag:${leader}:${follower}:${lastDate}`,
          kind: "lead_lag_relation",
          instruments: [a, b],
          label: `${leader} shows statistical predictive precedence over ${follower} (leader leads by ${leaderLag} session(s), r=${fmt(e.leadLag.bestCorrelation)}, Granger F=${fmt(granger.fStatistic, 2)})`,
          evidence: [
            shared,
            `${leader} leads ${follower} by ${leaderLag} session(s) (pair bestLag=${e.leadLag.bestLag}) r=${fmt(e.leadLag.bestCorrelation)} raw p=${fmt(e.leadLag.bestPValue, 5)} FDR q=${fmt(qLeadLag, 5)}`,
            `Granger predictive precedence ${leader} -> ${follower}: F=${fmt(granger.fStatistic, 2)} raw p=${fmt(granger.pValue, 5)} FDR q=${fmt(qGranger, 5)}; predictive precedence is not causation`,
            neutral
              ? `SPY-residualised lead/lag control: bestLag=${neutral.bestLag}, r=${fmt(neutral.bestCorrelation)} (${neutralAgrees ? "agrees" : "not computed"}).`
              : "SPY-residualised control unavailable (SPY absent from pool); bivariate precedence not market-neutralised.",
            "Exact date alignment enforced; intraday close timestamps are not present in daily bars.",
          ],
          falsifier:
            "a common hidden factor, stale quotes, or asynchronous closes can make one series appear to lead without any genuine information flow",
          nextCheck:
            "verify synchronous timestamps and check whether the precedence holds in a later window before acting on it",
          boundary: STATISTICAL_RELATION_BOUNDARY,
          executionAuthority: "none",
        },
      });
    }
  }

  // Emit relationships before data profiles: a tail profile scores log(4) ~= 1.386, above any
  // concurrent relation's r^2 <= 1, so a single sort would let profiles claim both instruments
  // of a significant pair and crowd out the relationship. Profiles are context, not the point.
  const profileBudget = Math.min(2, Math.floor(cfg.maxItems / 3));
  findings.sort((x, y) => y.score - x.score || x.finding.id.localeCompare(y.finding.id));
  const used = new Set<string>();
  const emitted: StatisticalFinding[] = [];
  const emit = (entries: readonly (typeof findings)[number][]) => {
    for (const entry of entries) {
      if (emitted.length >= cfg.maxItems) {
        return;
      }
      if (entry.finding.instruments.some((name) => used.has(name))) {
        continue;
      }
      for (const name of entry.finding.instruments) {
        used.add(name);
      }
      emitted.push(entry.finding);
    }
  };
  emit(findings.filter((entry) => entry.finding.kind !== "data_profile"));
  emit(findings.filter((entry) => entry.finding.kind === "data_profile").slice(0, profileBudget));
  return emitted;
}
