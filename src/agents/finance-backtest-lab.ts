/**
 * Backtest research desk: turn "which parameters / objective / window wins" from an
 * unbounded guess into a bounded, auditable search whose verdict is ONE shared
 * statistical implementation.
 *
 * The problem it answers (owner, 2026-12-13): a backtest's conclusion depends on the
 * objective (CAGR? Sharpe? max drawdown?) and the time window, so the combinations are
 * endless. Left to an ad-hoc script, the winner is whichever trial the caller happened
 * to try last — the exact selection bias that DSR/PBO exist to catch. This desk makes the
 * search space explicit, runs every (objective x window x candidate) over the SAME aligned
 * data and cost model, and requires a candidate to be robust ACROSS WINDOWS before it is
 * recommended. Model hypotheses can be injected via the `candidates` argument; when the
 * model is unavailable (unpaid provider), `planBacktestLabGrid` supplies a rule-based grid
 * so the loop still closes without inventing a number.
 *
 * Boundaries: research only. No order, no account, no activation. Every statistic comes
 * from quant-math-foundations.ts via the backtest engine — there is no second
 * implementation of "is this edge real" here.
 */
import fs from "node:fs/promises";
import path from "node:path";
import {
  alignFinanceBacktestCloses,
  appendExploratoryTrialKeys,
  appendFinanceBacktestRecord,
  readPersistedBacktestTrialKeys,
  runFinanceBacktestTrials,
  type FinanceBacktestMetric,
  type FinanceBacktestRecord,
  type FinanceBacktestSignal,
} from "./finance-backtest-engine.js";
import { readFinanceBarLedger } from "./finance-bar-ledger.js";
import { readFinanceStrategyRuleLedger } from "./finance-strategy-rule-ledger.js";
import {
  equalWeightBuyAndHoldSignal,
  makeNovyMarx12To7Signal,
  makeTrendSignal,
  spyBuyAndHoldSignal,
  TREND_BACKTEST_WARMUP_CLOSES,
} from "./finance-trend-backtest-signal.js";

/**
 * Resolve the lab's centre point (topN / vol target / base ruleId) from the active declared
 * cross-asset-trend rule rather than hardcoding a snapshot of it. Falls back explicitly when
 * the ledger is empty, and says which source was used so staleness is visible.
 */
export async function resolveBacktestLabDefaults(directory: string): Promise<{
  topN: number;
  volTarget: number;
  baseRuleId: string;
  source: "active_rule" | "fallback";
}> {
  const fallback = {
    topN: 1,
    volTarget: 0.26,
    baseRuleId: "trend_risk_normalised_v2",
    source: "fallback" as const,
  };
  try {
    const read = await readFinanceStrategyRuleLedger(directory);
    const active = read.ledger.rules.find(
      (rule) => rule.state === "active" && rule.form === "cross_asset_trend",
    );
    if (!active) {
      return fallback;
    }
    const body = active.body as unknown;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return fallback;
    }
    const frozen = (body as Record<string, unknown>).frozenRule;
    if (typeof frozen !== "object" || frozen === null || Array.isArray(frozen)) {
      return fallback;
    }
    const selection = (frozen as Record<string, unknown>).selection;
    const riskBudget = (frozen as Record<string, unknown>).riskBudget;
    const topN =
      typeof selection === "object" && selection !== null
        ? Number((selection as Record<string, unknown>).topN)
        : Number.NaN;
    const volTarget =
      typeof riskBudget === "object" && riskBudget !== null
        ? Number((riskBudget as Record<string, unknown>).annualisedVolTarget)
        : Number.NaN;
    if (!Number.isInteger(topN) || topN < 1 || !Number.isFinite(volTarget) || volTarget <= 0) {
      return fallback;
    }
    return { topN, volTarget, baseRuleId: active.ruleId, source: "active_rule" };
  } catch {
    return fallback;
  }
}

/** Declared evidence bases; callers may supply their own, so no single window/cost/benchmark is written in stone. */
export type BacktestProfile = Readonly<{
  profileId: string;
  fromDate: string;
  toDate?: string;
  recentYears?: number;
  costBps: number;
  benchmarkTrialId: "spy_buy_and_hold" | "equal_weight_buy_and_hold";
}>;

export const DEFAULT_BACKTEST_PROFILES: readonly BacktestProfile[] = Object.freeze([
  {
    profileId: "declared_verdict_window",
    fromDate: "2017-03-01",
    toDate: "2026-11-30",
    recentYears: 3,
    costBps: 5,
    benchmarkTrialId: "equal_weight_buy_and_hold",
  },
  {
    profileId: "current_local_basis",
    fromDate: "2016-02-01",
    recentYears: 3,
    costBps: 10,
    benchmarkTrialId: "spy_buy_and_hold",
  },
]);

/** Default sina basis: same source the daily rule's readiness uses, no network/model needed. */
export const DEFAULT_LAB_BAR_ORIGIN = "sina-us-eod-history";
export const DEFAULT_LAB_UNIVERSE = Object.freeze([
  "SPY",
  "QQQ",
  "IWM",
  "EFA",
  "EEM",
  "TLT",
  "GLD",
  "DBC",
] as const);

/** Load aligned local closes for a backtest run — pure local read, no API or model. */
export async function loadLocalBacktestCloses(params: {
  directory: string;
  instruments?: readonly string[];
  origin?: string;
}): Promise<{
  dates: readonly string[];
  closesByInstrument: ReadonlyMap<string, readonly number[]>;
  dataFingerprint: string;
}> {
  const instruments = params.instruments ?? DEFAULT_LAB_UNIVERSE;
  const origin = params.origin ?? DEFAULT_LAB_BAR_ORIGIN;
  const ledger = await readFinanceBarLedger(params.directory, {
    instruments: [...instruments],
    source: { origin },
  });
  const byInstrument = new Map<string, { date: string; close: number }[]>();
  for (const bar of ledger.bars) {
    const list = byInstrument.get(bar.instrument) ?? [];
    list.push({ date: bar.date, close: bar.close });
    byInstrument.set(bar.instrument, list);
  }
  for (const instrument of instruments) {
    if (!byInstrument.has(instrument)) {
      throw new Error(`no ${origin} bars for ${instrument}`);
    }
  }
  const { dates, closes } = alignFinanceBacktestCloses(byInstrument);
  return {
    dates,
    closesByInstrument: closes,
    dataFingerprint: `${dates[0]}..${dates.at(-1)}:${dates.length}:${[...instruments].toSorted().join(",")}`,
  };
}

/** The objectives a researcher may rank candidates by. All are engine-computed metrics. */
export const BACKTEST_LAB_OBJECTIVES = Object.freeze(["cagr", "sharpe", "max_drawdown"] as const);
export type BacktestLabObjective = (typeof BACKTEST_LAB_OBJECTIVES)[number];

export type BacktestLabCandidate = Readonly<{
  candidateId: string;
  /** Ledger ruleId this candidate would activate, if adopted. */
  ruleId: string;
  topN: number;
  volTarget: number;
  signal: FinanceBacktestSignal;
}>;

export type BacktestLabWindow = Readonly<{
  windowId: string;
  fromDate: string;
  toDate: string;
}>;

export type BacktestLabGrid = Readonly<{
  objectives: readonly BacktestLabObjective[];
  windows: readonly BacktestLabWindow[];
  candidates: readonly BacktestLabCandidate[];
  benchmarkTrialId: string;
}>;

/**
 * Rule-based candidate grid centered on the currently active parameters. No model call:
 * the neighborhood of the live rule (concentration ladder + vol ladder) is a defensible
 * default search set, and every candidate carries the ruleId it maps to.
 */
export function planBacktestLabGrid(params: {
  currentTopN: number;
  currentVolTarget: number;
  baseRuleId: string;
  windows: readonly BacktestLabWindow[];
  objectives?: readonly BacktestLabObjective[];
  maxTopN?: number;
  volStep?: number;
  minVolTarget?: number;
  maxVolTarget?: number;
}): BacktestLabGrid {
  const maxTopN = params.maxTopN ?? 5;
  const volStep = params.volStep ?? 0.08;
  const minVol = params.minVolTarget ?? 0.08;
  const maxVol = params.maxVolTarget ?? 0.35;
  const base = params.baseRuleId.replace(/_top\d+_vol\d+$/u, "");
  const candidates = new Map<string, BacktestLabCandidate>();

  const add = (topN: number, volTarget: number) => {
    if (
      !Number.isInteger(topN) ||
      topN < 1 ||
      topN > maxTopN ||
      !Number.isFinite(volTarget) ||
      volTarget < minVol ||
      volTarget > maxVol
    ) {
      return;
    }
    const rounded = Math.round(volTarget * 100) / 100;
    const candidateId = `top${topN}_vol${Math.round(rounded * 100)}`;
    if (candidates.has(candidateId)) {
      return;
    }
    candidates.set(
      candidateId,
      Object.freeze({
        candidateId,
        ruleId: `${base}_${candidateId}`,
        topN,
        volTarget: rounded,
        signal: makeTrendSignal(topN, rounded),
      }),
    );
  };

  // Current rule, a concentration ladder at the current vol, and a vol ladder at the
  // current concentration. Deliberately small and explainable: the desk bounds the
  // search; it does not try to exhaust an infinite space.
  add(params.currentTopN, params.currentVolTarget);
  for (let topN = 1; topN <= maxTopN; topN += 1) {
    add(topN, params.currentVolTarget);
  }
  for (const delta of [-2, -1, 1, 2]) {
    add(params.currentTopN, params.currentVolTarget + delta * volStep);
  }
  // Novy-Marx (2012) intermediate-horizon control: 12-to-7 month formation on the same
  // concentration/vol basis, so recent-month reversal cannot be mistaken for momentum edge.
  const nmVol = Math.round(params.currentVolTarget * 100) / 100;
  const nmId = `top${params.currentTopN}_vol${Math.round(nmVol * 100)}_nm12to7`;
  if (Number.isInteger(params.currentTopN) && params.currentTopN >= 1 && !candidates.has(nmId)) {
    candidates.set(
      nmId,
      Object.freeze({
        candidateId: nmId,
        ruleId: `${base}_${nmId}`,
        topN: params.currentTopN,
        volTarget: nmVol,
        signal: makeNovyMarx12To7Signal(params.currentTopN, nmVol),
      }),
    );
  }

  return Object.freeze({
    objectives: Object.freeze([...(params.objectives ?? BACKTEST_LAB_OBJECTIVES)]),
    windows: Object.freeze(params.windows),
    candidates: Object.freeze([...candidates.values()]),
    benchmarkTrialId: "spy_buy_and_hold",
  });
}

/**
 * Default windows: full history plus a recent era, so a conclusion that only held in
 * one era is visible rather than hidden by averaging.
 */
export function planDefaultWindows(params: {
  fromDate: string;
  toDate: string;
  recentYears?: number;
}): readonly BacktestLabWindow[] {
  const recentYears = params.recentYears ?? 3;
  const to = new Date(params.toDate);
  const recentFrom = new Date(to);
  recentFrom.setUTCFullYear(recentFrom.getUTCFullYear() - recentYears);
  const recentFromDate = recentFrom.toISOString().slice(0, 10);
  return [
    { windowId: "full", fromDate: params.fromDate, toDate: params.toDate },
    ...(recentFromDate > params.fromDate
      ? [{ windowId: `recent_${recentYears}y`, fromDate: recentFromDate, toDate: params.toDate }]
      : []),
  ];
}

export type BacktestLabCell = Readonly<{
  windowId: string;
  candidateId: string;
  ruleId: string;
  metric: FinanceBacktestMetric;
  benchmarkMetric: FinanceBacktestMetric;
  /** Candidate beat the benchmark on Sharpe in this window. */
  beatsBenchmark: boolean;
  /** DSR/PBO verdict attached to this candidate's ruleId in this window's run. */
  selectionLikelyNoise: boolean | null;
  deflatedSharpeRatio: number | null;
}>;

export type BacktestLabCandidateReport = Readonly<{
  candidateId: string;
  ruleId: string;
  topN: number;
  volTarget: number;
  perWindow: readonly BacktestLabCell[];
  /** Won the objective in every measured window. */
  robustBest: boolean;
  /** Beat the benchmark on Sharpe in every measured window. */
  beatsBenchmarkEverywhere: boolean;
  /** Engine's multiple-testing verdict never flagged noise in any window. */
  statisticallyClean: boolean;
  windowsMeasured: number;
}>;

export type BacktestLabReport = Readonly<{
  schemaVersion: "lcx_finance_backtest_lab_v1";
  generatedAt: string;
  objective: BacktestLabObjective;
  dataFingerprint: string;
  windows: readonly BacktestLabWindow[];
  candidates: readonly BacktestLabCandidateReport[];
  /** candidateId ranked by window wins, then by summed objective score. */
  ranked: readonly string[];
  /** Robust AND benchmark-beating AND statistically clean in every window. */
  shortlist: readonly string[];
  caveats: readonly string[];
}>;

/**
 * Validate one candidate rule against the benchmark over the full available history and
 * persist a ruleId-tagged backtest record. This is the bridge to the activation gate:
 * `activateImplementedFinanceStrategyRule` reads the latest record for the ruleId and
 * refuses a measured loser. Iteration runs this before it declares a successor, so a
 * parameter change is always backed by a fresh backtest on the same data basis.
 */
export async function validateCandidateForActivation(params: {
  directory: string;
  ruleId: string;
  candidateId: string;
  topN: number;
  volTarget: number;
  costBps?: number;
  now?: () => Date;
}): Promise<{ record: FinanceBacktestRecord; path: string }> {
  const costBps = params.costBps ?? 10;
  const { dates, closesByInstrument } = await loadLocalBacktestCloses({
    directory: params.directory,
  });
  const warmup = Math.min(dates.length - 1, Math.max(1, TREND_BACKTEST_WARMUP_CLOSES));
  // A 2-trial validation record must NOT imply "only 2 trials were tried". Derive the search
  // family from the lab's declared grid/windows and the durable distinct-trial log so the
  // activation gate is deflated by the same N as the research desk (no hardcoded constant).
  const declaredWindows = planDefaultWindows({
    fromDate: dates[0],
    toDate: dates.at(-1) ?? dates[0],
  });
  const declaredGrid = planBacktestLabGrid({
    currentTopN: params.topN,
    currentVolTarget: params.volTarget,
    baseRuleId: params.ruleId,
    windows: declaredWindows,
  });
  const persistedKeys = await readPersistedBacktestTrialKeys(params.directory);
  const cumulativeTrials = Math.max(
    declaredGrid.candidates.length * declaredWindows.length,
    persistedKeys.size,
  );
  const record = await runFinanceBacktestTrials({
    question: `Activation validation for ${params.ruleId}: does top${params.topN} vol${params.volTarget} beat SPY buy-and-hold on the full declared ETF universe?`,
    ruleId: params.ruleId,
    ruleTrialId: params.candidateId,
    benchmarkTrialId: "spy_buy_and_hold",
    dates,
    closesByInstrument,
    trials: [
      { trialId: "spy_buy_and_hold", signal: spyBuyAndHoldSignal },
      { trialId: params.candidateId, signal: makeTrendSignal(params.topN, params.volTarget) },
    ],
    costModel: { turnoverCostBps: costBps, shortBorrowAnnualBps: 0 },
    evaluationStartIndex: warmup,
    cumulativeTrials,
    caveats: [
      "Research reconstruction of the live rule, not the production code path.",
      "Activation check over full local sina history; a single objective (Sharpe-based gate).",
      `DSR deflated over ${cumulativeTrials} distinct declared/persisted candidate×window trials, not the two trials in this record.`,
    ],
    now: params.now,
  });
  // Persist under a fresh recordId so repeated validations never overwrite each other.
  const tagged = { ...record, recordId: `${record.recordId}-${params.candidateId}` };
  const path = await appendFinanceBacktestRecord(params.directory, tagged);
  return { record: tagged, path };
}

function objectiveScore(metric: FinanceBacktestMetric, objective: BacktestLabObjective): number {
  if (objective === "max_drawdown") {
    // Less negative drawdown is better; negate so higher is better.
    return -metric.maxDrawdown;
  }
  return metric[objective];
}

/**
 * Run ONE objective across all windows and candidates over the same aligned data.
 * The caller runs this once per objective; each run returns persisted-ready records
 * (already tagged with each candidate's ruleId) plus a report. Cross-window robustness
 * is computed from metrics in the same run — no second statistics implementation.
 */
export async function runBacktestLab(params: {
  objective: BacktestLabObjective;
  grid: BacktestLabGrid;
  dates: readonly string[];
  closesByInstrument: ReadonlyMap<string, readonly number[]>;
  costModel: { turnoverCostBps: number; shortBorrowAnnualBps: number };
  evaluationStartIndex: number;
  /** Cumulative candidate trials across the durable search log, for DSR deflation. */
  cumulativeTrials?: number;
  now?: () => Date;
}): Promise<{
  report: BacktestLabReport;
  records: readonly FinanceBacktestRecord[];
}> {
  const now = (params.now ?? (() => new Date()))();
  const { grid } = params;
  const instruments = [...params.closesByInstrument.keys()].toSorted();
  const dataFingerprint = `${params.dates[0]}..${params.dates.at(-1)}:${params.dates.length}:${instruments.join(",")}`;

  const records: FinanceBacktestRecord[] = [];
  const cells: BacktestLabCell[] = [];
  const winsByCandidate = new Map<string, number>();
  const scoreSumByCandidate = new Map<string, number>();
  let measuredWindowCount = 0;

  for (const window of grid.windows) {
    // Window bounds are calendar dates and may fall on weekends/holidays. Snap them to
    // the first/last actual trading bar inside the requested range instead of requiring
    // an exact date match — otherwise a single non-trading boundary silently drops a
    // whole window and cross-window robustness degrades to a one-window check.
    const fromIdx = params.dates.findIndex((date) => date >= window.fromDate);
    let toIdx = -1;
    for (let index = params.dates.length - 1; index >= 0; index -= 1) {
      if (params.dates[index] <= window.toDate) {
        toIdx = index;
        break;
      }
    }
    if (fromIdx < 0 || toIdx < 0 || toIdx <= fromIdx) {
      continue;
    }
    measuredWindowCount += 1;
    const dates = params.dates.slice(fromIdx, toIdx + 1);
    const closes = new Map<string, readonly number[]>();
    for (const [instrument, allCloses] of params.closesByInstrument) {
      closes.set(instrument, allCloses.slice(fromIdx, toIdx + 1));
    }
    // Re-base warm-up to the sliced window so the first months do not evaluate with
    // an empty vol lookback and manufacture signals from nothing.
    const warmup = Math.max(1, params.evaluationStartIndex - fromIdx);

    const benchmarkSignal =
      grid.benchmarkTrialId === "equal_weight_buy_and_hold"
        ? equalWeightBuyAndHoldSignal
        : spyBuyAndHoldSignal;
    const trials = [
      { trialId: grid.benchmarkTrialId, signal: benchmarkSignal },
      ...grid.candidates.map((candidate) => ({
        trialId: candidate.candidateId,
        signal: candidate.signal,
      })),
    ];
    const record = await runFinanceBacktestTrials({
      question: `Backtest lab objective=${params.objective} window=${window.windowId}: does any candidate beat ${grid.benchmarkTrialId} robustly?`,
      dates,
      closesByInstrument: closes,
      trials,
      costModel: params.costModel,
      evaluationStartIndex: warmup,
      benchmarkTrialId: grid.benchmarkTrialId,
      ...(params.cumulativeTrials === undefined
        ? {}
        : { cumulativeTrials: params.cumulativeTrials }),
      caveats: [
        "Research reconstruction of the live rule, not the production code path.",
        `Objective=${params.objective} only; a winner here may lose under another objective.`,
        "A candidate must win across multiple windows to be shortlisted.",
        ...(params.cumulativeTrials === undefined
          ? []
          : [
              `DSR deflated over ${params.cumulativeTrials} distinct recorded candidate×window trials; repeat evaluations of the same grid do not inflate N, and unrecorded manual trials are outside N.`,
            ]),
      ],
      now: () => now,
    });
    records.push(record);

    const metricById = new Map(record.trials.map((trial) => [trial.trialId, trial.metric]));
    const benchmark = metricById.get(grid.benchmarkTrialId);
    if (!benchmark) {
      throw new Error(`benchmark trial ${grid.benchmarkTrialId} missing from backtest result`);
    }
    let bestCandidateId: string | undefined;
    let bestScore = -Infinity;
    for (const candidate of grid.candidates) {
      const metric = metricById.get(candidate.candidateId);
      if (!metric) {
        continue;
      }
      const score = objectiveScore(metric, params.objective);
      scoreSumByCandidate.set(
        candidate.candidateId,
        (scoreSumByCandidate.get(candidate.candidateId) ?? 0) + score,
      );
      if (score > bestScore) {
        bestScore = score;
        bestCandidateId = candidate.candidateId;
      }
      cells.push(
        Object.freeze({
          windowId: window.windowId,
          candidateId: candidate.candidateId,
          ruleId: candidate.ruleId,
          metric,
          benchmarkMetric: benchmark,
          beatsBenchmark: metric.sharpe > benchmark.sharpe,
          selectionLikelyNoise: record.verdict?.selectionLikelyNoise ?? null,
          deflatedSharpeRatio: record.verdict?.deflatedSharpeRatio ?? null,
        }),
      );
    }
    if (bestCandidateId !== undefined) {
      winsByCandidate.set(bestCandidateId, (winsByCandidate.get(bestCandidateId) ?? 0) + 1);
    }
  }

  const candidateReports: BacktestLabCandidateReport[] = grid.candidates.map((candidate) => {
    const ownCells = cells.filter((cell) => cell.candidateId === candidate.candidateId);
    const wins = winsByCandidate.get(candidate.candidateId) ?? 0;
    return Object.freeze({
      candidateId: candidate.candidateId,
      ruleId: candidate.ruleId,
      topN: candidate.topN,
      volTarget: candidate.volTarget,
      perWindow: Object.freeze(ownCells),
      windowsMeasured: ownCells.length,
      robustBest: measuredWindowCount > 0 && wins === measuredWindowCount,
      beatsBenchmarkEverywhere:
        ownCells.length > 0 && ownCells.every((cell) => cell.beatsBenchmark),
      statisticallyClean:
        ownCells.length > 0 &&
        ownCells.every(
          (cell) => cell.selectionLikelyNoise === false && (cell.deflatedSharpeRatio ?? 0) >= 0.95,
        ),
    });
  });

  const ranked = [...candidateReports]
    .toSorted((left, right) => {
      const winDiff =
        (winsByCandidate.get(right.candidateId) ?? 0) -
        (winsByCandidate.get(left.candidateId) ?? 0);
      if (winDiff !== 0) {
        return winDiff;
      }
      return (
        (scoreSumByCandidate.get(right.candidateId) ?? 0) -
        (scoreSumByCandidate.get(left.candidateId) ?? 0)
      );
    })
    .map((report) => report.candidateId);

  const shortlist = candidateReports
    .filter(
      (report) => report.robustBest && report.beatsBenchmarkEverywhere && report.statisticallyClean,
    )
    .map((report) => report.candidateId);

  const report: BacktestLabReport = Object.freeze({
    schemaVersion: "lcx_finance_backtest_lab_v1",
    generatedAt: now.toISOString(),
    objective: params.objective,
    dataFingerprint,
    windows: Object.freeze(grid.windows),
    candidates: Object.freeze(candidateReports),
    ranked: Object.freeze(ranked),
    shortlist: Object.freeze(shortlist),
    caveats: Object.freeze([
      "All trials share one data fingerprint and cost model; comparison is apples-to-apples.",
      "Shortlist requires winning the objective AND beating the benchmark AND a clean DSR/PBO verdict in EVERY window.",
      "Statistics are the engine's single DSR/PBO implementation; see each persisted record's verdict.",
      "This desk recommends; it never declares or activates a rule.",
    ]),
  });

  return { report, records };
}

/**
 * One shared sweep owner for both the manual CLI and the resident night stage.
 *
 * Runs every (objective x window x candidate) over the same aligned local closes and cost
 * model, optionally persists ruleId-tagged backtest records for the activation gate, and
 * returns the shortlist as a recommendation only. Zero model calls, zero network.
 */
export async function runBacktestLabSweep(params: {
  directory: string;
  objectives?: readonly BacktestLabObjective[];
  fromDate?: string;
  toDate?: string;
  recentYears?: number;
  topN?: number;
  volTarget?: number;
  baseRuleId?: string;
  costBps?: number;
  benchmarkTrialId?: "spy_buy_and_hold" | "equal_weight_buy_and_hold";
  persistRecords?: boolean;
  writeBundle?: boolean;
  now?: () => Date;
}): Promise<{
  bundle: {
    schemaVersion: "lcx_finance_backtest_lab_bundle_v1";
    profileId?: string;
    generatedAt: string;
    universe: readonly string[];
    objectives: readonly BacktestLabObjective[];
    fromDate: string;
    toDate: string;
    costBps: number;
    benchmarkTrialId: string;
    cumulativeTrials: number;
    priorTrials: number;
    grid: {
      windows: readonly BacktestLabWindow[];
      candidates: readonly {
        candidateId: string;
        ruleId: string;
        topN: number;
        volTarget: number;
      }[];
    };
    reports: readonly BacktestLabReport[];
  };
  reports: readonly BacktestLabReport[];
  savedRecords: number;
  bundlePath?: string;
}> {
  const now = (params.now ?? (() => new Date()))();
  const toDate = params.toDate ?? now.toISOString().slice(0, 10);
  const fromDate = params.fromDate ?? "2016-02-01";
  const recentYears = params.recentYears ?? 3;
  const topN = params.topN ?? 1;
  const volTarget = params.volTarget ?? 0.26;
  const baseRuleId = params.baseRuleId ?? "trend_risk_normalised_v2";
  const costBps = params.costBps ?? 10;
  const objectives = params.objectives ?? BACKTEST_LAB_OBJECTIVES;
  const { dates, closesByInstrument } = await loadLocalBacktestCloses({
    directory: params.directory,
  });
  if (dates.length < TREND_BACKTEST_WARMUP_CLOSES + 60) {
    throw new Error(`insufficient aligned history: ${dates.length} bars`);
  }
  const windows = planDefaultWindows({ fromDate, toDate, recentYears });
  const grid = {
    ...planBacktestLabGrid({
      currentTopN: topN,
      currentVolTarget: volTarget,
      baseRuleId,
      windows,
      objectives,
    }),
    ...(params.benchmarkTrialId ? { benchmarkTrialId: params.benchmarkTrialId } : {}),
  };
  const trialKeys = await readPersistedBacktestTrialKeys(params.directory);
  const priorTrials = trialKeys.size;
  for (const window of windows) {
    for (const candidate of grid.candidates) {
      trialKeys.add(`${candidate.candidateId}|${window.fromDate}|${window.toDate}`);
    }
  }
  const cumulativeTrials = trialKeys.size;
  // Log the sweep's trial keys even without --apply-records: union semantics make repeated
  // logging idempotent, and unrecorded exploratory work can no longer shrink N.
  const sweepKeys: string[] = [];
  for (const window of windows) {
    for (const candidate of grid.candidates) {
      sweepKeys.push(`${candidate.candidateId}|${window.fromDate}|${window.toDate}`);
    }
  }
  await appendExploratoryTrialKeys(params.directory, sweepKeys, now.toISOString());
  const reports: BacktestLabReport[] = [];
  let savedRecords = 0;
  for (const objective of objectives) {
    const { report, records } = await runBacktestLab({
      objective,
      grid,
      dates,
      closesByInstrument,
      costModel: { turnoverCostBps: costBps, shortBorrowAnnualBps: 0 },
      evaluationStartIndex: Math.min(
        dates.length - 1,
        Math.max(
          TREND_BACKTEST_WARMUP_CLOSES,
          dates.findIndex((date) => date >= fromDate),
        ),
      ),
      cumulativeTrials,
      now: () => now,
    });
    reports.push(report);
    if (params.persistRecords) {
      for (const record of records) {
        for (const candidate of grid.candidates) {
          if (!record.trials.some((trial) => trial.trialId === candidate.candidateId)) {
            continue;
          }
          await appendFinanceBacktestRecord(params.directory, {
            ...record,
            recordId: `${record.recordId}-${candidate.candidateId}`,
            ruleId: candidate.ruleId,
            ruleTrialId: candidate.candidateId,
          });
          savedRecords += 1;
        }
      }
    }
  }
  const bundle = {
    schemaVersion: "lcx_finance_backtest_lab_bundle_v1" as const,
    generatedAt: now.toISOString(),
    universe: DEFAULT_LAB_UNIVERSE,
    objectives,
    fromDate,
    toDate,
    costBps,
    benchmarkTrialId: grid.benchmarkTrialId,
    cumulativeTrials,
    priorTrials,
    grid: {
      windows,
      candidates: grid.candidates.map((candidate) => ({
        candidateId: candidate.candidateId,
        ruleId: candidate.ruleId,
        topN: candidate.topN,
        volTarget: candidate.volTarget,
      })),
    },
    reports,
  };
  let bundlePath: string | undefined;
  if (params.writeBundle) {
    const outDir = path.join(params.directory, "backtest-lab");
    await fs.mkdir(outDir, { recursive: true });
    const profileTag =
      "profileId" in bundle && typeof bundle.profileId === "string" ? `-${bundle.profileId}` : "";
    bundlePath = path.join(
      outDir,
      `lab-${now.toISOString().replace(/[:.]/gu, "-")}${profileTag}.json`,
    );
    await fs.writeFile(bundlePath, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
  }
  return { bundle, reports, savedRecords, ...(bundlePath ? { bundlePath } : {}) };
}

/**
 * Run every declared evidence basis side by side instead of picking one hardcoded window,
 * cost and benchmark. Callers may pass their own profiles; the default set carries the
 * full-system verdict basis alongside the current local bar basis.
 */
export async function runBacktestLabProfiles(params: {
  directory: string;
  profiles?: readonly BacktestProfile[];
  objectives?: readonly BacktestLabObjective[];
  topN?: number;
  volTarget?: number;
  baseRuleId?: string;
  persistRecords?: boolean;
  writeBundle?: boolean;
  now?: () => Date;
}): Promise<{
  profiles: readonly {
    profile: BacktestProfile;
    bundle: Awaited<ReturnType<typeof runBacktestLabSweep>>["bundle"];
    reports: Awaited<ReturnType<typeof runBacktestLabSweep>>["reports"];
    savedRecords: number;
    bundlePath?: string;
  }[];
  totalSavedRecords: number;
}> {
  const now = (params.now ?? (() => new Date()))();
  const profiles = params.profiles ?? DEFAULT_BACKTEST_PROFILES;
  const resolved =
    params.topN === undefined || params.volTarget === undefined || params.baseRuleId === undefined
      ? await resolveBacktestLabDefaults(params.directory)
      : undefined;
  const topN = params.topN ?? resolved?.topN;
  const volTarget = params.volTarget ?? resolved?.volTarget;
  const baseRuleId = params.baseRuleId ?? resolved?.baseRuleId;
  const results: {
    profile: BacktestProfile;
    bundle: Awaited<ReturnType<typeof runBacktestLabSweep>>["bundle"];
    reports: Awaited<ReturnType<typeof runBacktestLabSweep>>["reports"];
    savedRecords: number;
    bundlePath?: string;
  }[] = [];
  for (const profile of profiles) {
    const result = await runBacktestLabSweep({
      directory: params.directory,
      objectives: params.objectives,
      fromDate: profile.fromDate,
      toDate: profile.toDate ?? now.toISOString().slice(0, 10),
      recentYears: profile.recentYears,
      ...(topN === undefined ? {} : { topN }),
      ...(volTarget === undefined ? {} : { volTarget }),
      ...(baseRuleId === undefined ? {} : { baseRuleId }),
      costBps: profile.costBps,
      benchmarkTrialId: profile.benchmarkTrialId,
      persistRecords: params.persistRecords,
      writeBundle: params.writeBundle,
      now: () => now,
    });
    results.push({
      profile,
      bundle: { ...result.bundle, profileId: profile.profileId },
      reports: result.reports,
      savedRecords: result.savedRecords,
      ...(result.bundlePath ? { bundlePath: result.bundlePath } : {}),
    });
  }
  return {
    profiles: results,
    totalSavedRecords: results.reduce((sum, item) => sum + item.savedRecords, 0),
  };
}
