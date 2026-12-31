/**
 * Finance backtest engine — a reusable, long/short-capable backtest over any pluggable
 * market-data source, with a statistically-honest verdict attached.
 *
 * Why this file exists (2026-12-03): the system had three separate, narrower
 * implementations that never talked to each other —
 *   - scripts/operator/finance-strategy-method-benchmark.ts: TypeScript, long-only,
 *     one hardcoded strategy shape (trend+breadth), one hardcoded data source (Yahoo).
 *   - scripts/operator/lcx-backtest-integrity-audit.py +
 *     scripts/operator/lcx-backtest-diagnostics.py: Python, more strategy variants,
 *     but wired to one hardcoded symbol/date window and a direct sqlite read.
 *   - An ad hoc one-off script (2026-11-24, hedge-vs-shorts) whose code was never kept;
 *     only its result note survives at state/finance/backtest-2026-11-24-hedge-vs-shorts.json.
 * None of the three could answer a question the others could, and none was wired to
 * strategy activation — a strategy's own benchmark could read all-negative (as the
 * 2026-09-10 all-methods receipt did for M02/M03/M05/M06/M08) and the rule still got
 * activated and ran live for two months, because activation never read any backtest
 * record. See finance-strategy-implementation.ts's activation gate; this module is the
 * record that gate is meant to require going forward.
 *
 * `financeBacktestActivationIssue` + `readLatestFinanceBacktestRecordForRule` close that
 * exact loophole: a rule tagged with `ruleId` whose latest backtest record is a measured
 * loser, or whose multiple-testing verdict says the apparent edge is noise, blocks
 * activation until an explicit override reason is given. A rule with NO backtest record at
 * all is not blocked — untested ideas keep running boldly on Paper; only an idea the system
 * already measured and found wanting is stopped from running anyway with nobody having said so.
 *
 * Design:
 *  - The data layer takes any `FinanceMarketCollectionAdapter[]` — the full registry
 *    (Yahoo, Binance, FRED, SEC, GDELT, ...) already built for the research path, not
 *    a second hardcoded source. A caller free to try a new idea on a new asset class
 *    supplies different adapters; the signal/cost/judging code never changes.
 *  - A signal is a pure function from price history up to (and not including) a bar to a
 *    target weight per instrument. A negative weight is a short — this engine is not
 *    long-only. A signal is not limited to price closes either: when adapters are supplied,
 *    every decision gets an optional `fetch` that reaches the same registry for ANY of its
 *    ~19 collection kinds (news, macro_series, sec_filings, dividends, options_chain, ...),
 *    bound to that exact bar's date as `asOf` — the registry's own existing point-in-time
 *    guard then still rejects anything timestamped after it, so flexibility never becomes
 *    lookahead. Weights are not renormalized or clamped here; that is the signal's job,
 *    so a caller who wants net exposure above 1 (leverage) or a net-short book can have
 *    it, and a mistaken gross position is visible in the output's `grossExposure`, not
 *    silently fixed.
 *  - Costs: turnover (bps per unit of |weight change|, charged on both entry and exit)
 *    and an annualized short-borrow carry on short exposure. Both are explicit inputs;
 *    neither defaults to zero without the caller saying so.
 *  - When two or more trials are run together, the engine automatically attaches the
 *    multiple-testing verdict from quant-math-foundations.ts (deflatedSharpe,
 *    backtestOverfitProbability) — the same functions the quant_lab tool exposes to the
 *    model, so a human reading this file's output and a model calling quant_lab arrive
 *    at numbers computed by one shared implementation, not two that could silently drift.
 *  - Every run can be persisted as one JSON record via `appendFinanceBacktestRecord`,
 *    under state/finance/backtest-records/ — not printed to a console and discarded.
 *    That record is the artifact a future activation gate is meant to require.
 *
 * What this module does NOT do: it does not place an order, does not read an account,
 * does not claim a historical result predicts a future one, and does not pick a winner
 * for the caller — `verdict` names what the statistics show and nothing more.
 */

import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  FinanceMarketCollectionAdapter,
  FinanceMarketCollectionItem,
  FinanceMarketCollectionKind,
} from "./finance-market-collection-registry.js";
import { runFinanceMarketCollectionRefresh } from "./finance-market-collection-registry.js";
import { backtestOverfitProbability, deflatedSharpe } from "./quant-math-foundations.js";

export const FINANCE_BACKTEST_RECORD_SCHEMA = "lcx_finance_backtest_engine_v1" as const;

export type FinanceBacktestPriceRow = Readonly<{ date: string; close: number }>;

/** Any other registered collection kind a signal wants beyond price closes. */
export type FinanceBacktestDataRequest = Readonly<{
  instrument: string;
  collection: FinanceMarketCollectionKind;
  assetClass?: string;
  seriesId?: string;
  fromDate?: string;
  toDate?: string;
  limit?: number;
}>;

export type FinanceBacktestDataFetcher = (
  request: FinanceBacktestDataRequest,
) => Promise<readonly FinanceMarketCollectionItem[]>;

/**
 * A signal decides the target weight per instrument using only history up to (and not
 * including) `index`. The engine enforces this by never passing a later index; a signal
 * that reaches outside `closesByInstrument[*].slice(0, index)` on its own is the one way
 * to introduce lookahead bias this module cannot catch for the caller.
 *
 * `fetch`, when the caller supplied adapters, reaches the SAME market-collection registry
 * the research path uses — any of its ~19 kinds (news, macro_series, sec_filings, dividends,
 * options_chain, earnings, ...), not just price closes. It is not a second, looser data path:
 * the engine binds every call's `asOf` to `dates[index]` in historical mode, which is the
 * registry's own existing point-in-time guard (a record timestamped after `asOf` is rejected
 * by the registry itself, in finance-market-collection-registry.ts). A signal can therefore
 * reach for whatever it needs without a new data source being wired in for it ahead of time,
 * and without being able to see anything that had not actually happened yet by that bar.
 */
export type FinanceBacktestSignal = (params: {
  dates: readonly string[];
  closesByInstrument: ReadonlyMap<string, readonly number[]>;
  index: number;
  fetch?: FinanceBacktestDataFetcher;
}) => ReadonlyMap<string, number> | Promise<ReadonlyMap<string, number>>;

export type FinanceBacktestCostModel = Readonly<{
  /** One-way cost in basis points per unit of |weight change|, charged on every rebalance. */
  turnoverCostBps: number;
  /** Annualized carry in basis points on short exposure (sum of |negative weight|). */
  shortBorrowAnnualBps: number;
}>;

export type FinanceBacktestTrial = Readonly<{
  trialId: string;
  signal: FinanceBacktestSignal;
}>;

export type FinanceBacktestMetric = Readonly<{
  totalReturn: number;
  cagr: number;
  volatility: number;
  maxDrawdown: number;
  sharpe: number;
  turnover: number;
  grossExposureMean: number;
  netExposureMean: number;
  worstDailyReturn: number;
  observations: number;
}>;

export type FinanceBacktestTrialResult = Readonly<{
  trialId: string;
  dailyReturns: readonly number[];
  metric: FinanceBacktestMetric;
}>;

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function stdev(values: readonly number[]): number {
  if (values.length < 2) {
    return 0;
  }
  const average = mean(values);
  return Math.sqrt(mean(values.map((value) => (value - average) ** 2)));
}

/** Pure metric summary; no side effects, so tests can probe it directly. */
export function summarizeFinanceBacktest(
  dailyReturns: readonly number[],
  grossExposures: readonly number[],
  netExposures: readonly number[],
  turnoverSum: number,
): FinanceBacktestMetric {
  let equity = 1;
  let peak = 1;
  let maxDrawdown = 0;
  for (const dailyReturn of dailyReturns) {
    equity *= 1 + dailyReturn;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.min(maxDrawdown, equity / peak - 1);
  }
  const years = dailyReturns.length / 252;
  const volatility = stdev(dailyReturns) * Math.sqrt(252);
  const meanDaily = mean(dailyReturns);
  const sharpe = volatility > 0 ? (meanDaily * Math.sqrt(252)) / volatility : 0;
  return Object.freeze({
    totalReturn: equity - 1,
    cagr: years > 0 && equity > 0 ? equity ** (1 / years) - 1 : -1,
    volatility,
    maxDrawdown,
    sharpe,
    turnover: turnoverSum,
    grossExposureMean: mean(grossExposures),
    netExposureMean: mean(netExposures),
    worstDailyReturn: dailyReturns.length ? Math.min(...dailyReturns) : 0,
    observations: dailyReturns.length,
  });
}

/**
 * Evaluate one signal over aligned close series. A weight decided from the bar at
 * `index` is applied to the return realized over [index+1, index+2] — the earliest a
 * decision made at one close can be acted on with only close-to-close data. Long and
 * short both pay the same turnover cost on a weight change; short additionally accrues
 * the borrow carry on its exposure every calendar day it is held.
 */
export async function evaluateFinanceBacktestTrial(
  closesByInstrument: ReadonlyMap<string, readonly number[]>,
  dates: readonly string[],
  signal: FinanceBacktestSignal,
  costModel: FinanceBacktestCostModel,
  evaluationStartIndex = 0,
  adapters?: readonly FinanceMarketCollectionAdapter[],
): Promise<
  Readonly<{
    dailyReturns: readonly number[];
    grossExposures: readonly number[];
    netExposures: readonly number[];
    metric: FinanceBacktestMetric;
  }>
> {
  const instruments = [...closesByInstrument.keys()];
  if (instruments.length === 0) {
    throw new Error("backtest requires at least one instrument");
  }
  const length = dates.length;
  for (const instrument of instruments) {
    if ((closesByInstrument.get(instrument)?.length ?? 0) !== length) {
      throw new Error(`aligned closes missing for ${instrument}`);
    }
  }
  const turnoverRate = costModel.turnoverCostBps / 10_000;
  const borrowDailyRate = costModel.shortBorrowAnnualBps / 10_000 / 365;
  let previousWeights = new Map<string, number>(instruments.map((item) => [item, 0]));
  const dailyReturns: number[] = [];
  const grossExposures: number[] = [];
  const netExposures: number[] = [];
  let turnoverSum = 0;
  for (let index = Math.max(1, evaluationStartIndex + 1); index < length; index += 1) {
    const decisionIndex = index - 1;
    // Bound to this exact bar's date so a fetched news item, filing or macro print can never
    // be dated later than the information this decision is allowed to see — the registry's
    // own historical asOfMode then rejects anything it is given that is timestamped after it.
    const decisionAsOf = `${dates[decisionIndex]}T23:59:59.999Z`;
    const fetch: FinanceBacktestDataFetcher | undefined = adapters
      ? async (request) => {
          const receipt = await runFinanceMarketCollectionRefresh({
            request: {
              instrument: request.instrument,
              assetClass: request.assetClass ?? "us_equity",
              collection: request.collection,
              asOf: decisionAsOf,
              asOfMode: "historical",
              ...(request.seriesId ? { seriesId: request.seriesId } : {}),
              ...(request.fromDate ? { fromDate: request.fromDate } : {}),
              ...(request.toDate ? { toDate: request.toDate } : { toDate: dates[decisionIndex] }),
              ...(request.limit ? { limit: request.limit } : {}),
            },
            adapters,
            timeoutMs: 30_000,
          });
          return receipt.records;
        }
      : undefined;
    const weights =
      decisionIndex >= 0
        ? await signal({
            dates,
            closesByInstrument,
            index: decisionIndex,
            ...(fetch ? { fetch } : {}),
          })
        : new Map<string, number>();
    let grossReturn = 0;
    let gross = 0;
    let net = 0;
    let turnover = 0;
    for (const instrument of instruments) {
      const closes = closesByInstrument.get(instrument) ?? [];
      const weight = weights.get(instrument) ?? 0;
      const previousWeight = previousWeights.get(instrument) ?? 0;
      const assetReturn = closes[index] / closes[index - 1] - 1;
      grossReturn += previousWeight * assetReturn;
      gross += Math.abs(weight);
      net += weight;
      turnover += Math.abs(weight - previousWeight);
    }
    const shortExposure = [...weights.values()].reduce(
      (sum, weight) => sum + Math.max(0, -weight),
      0,
    );
    const transactionCost = turnover * turnoverRate;
    const carryCost = shortExposure * borrowDailyRate;
    dailyReturns.push(grossReturn - transactionCost - carryCost);
    grossExposures.push(gross);
    netExposures.push(net);
    turnoverSum += turnover;
    previousWeights = new Map(weights);
  }
  // Unwind whatever is still open at the end: it is a real cost a live book would pay.
  const finalTurnover = [...previousWeights.values()].reduce(
    (sum, weight) => sum + Math.abs(weight),
    0,
  );
  if (finalTurnover > 0 && dailyReturns.length > 0) {
    dailyReturns[dailyReturns.length - 1] =
      (dailyReturns.at(-1) ?? 0) - finalTurnover * turnoverRate;
    turnoverSum += finalTurnover;
  }
  return Object.freeze({
    dailyReturns: Object.freeze(dailyReturns),
    grossExposures: Object.freeze(grossExposures),
    netExposures: Object.freeze(netExposures),
    metric: summarizeFinanceBacktest(dailyReturns, grossExposures, netExposures, turnoverSum),
  });
}

export type FinanceBacktestVerdict = Readonly<{
  winnerTrialId: string;
  trials: number;
  years: number;
  expectedMaxSharpe: number;
  winnerSharpe: number;
  beatsExpectedMaxSharpe: boolean;
  deflatedSharpeRatio: number;
  probabilityOfBacktestOverfitting: number;
  selectionLikelyNoise: boolean;
  note: string;
}>;

/**
 * Attach the multiple-testing verdict using the SAME functions quant_lab exposes to the
 * model (quant-math-foundations.ts), so there is exactly one implementation of "is this
 * apparent edge real or the best of many tries" in the whole system.
 */
export function judgeFinanceBacktestTrials(
  results: readonly FinanceBacktestTrialResult[],
  options?: { cumulativeTrials?: number },
): FinanceBacktestVerdict {
  if (results.length < 2) {
    throw new Error("judging multiple-testing bias requires at least two trials");
  }
  const winner = results.reduce((best, item) =>
    item.metric.sharpe > best.metric.sharpe ? item : best,
  );
  const years = winner.dailyReturns.length / 252;
  // Harvey & Liu (2015): the haircut depends on the number of tests conducted across the
  // whole research effort, not merely the candidates inside one record. Persisted records
  // are the durable log; unrecorded manual trials remain outside it and are caveated.
  const cumulativeTrials = Math.max(
    results.length,
    Math.floor(options?.cumulativeTrials ?? results.length),
  );
  const dsr = deflatedSharpe({
    returns: [...winner.dailyReturns],
    trials: cumulativeTrials,
    years,
  });
  const pbo = backtestOverfitProbability({
    series: results.map((item) => [...item.dailyReturns]),
  });
  const selectionLikelyNoise = pbo.pbo >= 0.5;
  return Object.freeze({
    winnerTrialId: winner.trialId,
    trials: cumulativeTrials,
    years,
    expectedMaxSharpe: dsr.expectedMaxSharpe,
    winnerSharpe: winner.metric.sharpe,
    beatsExpectedMaxSharpe: winner.metric.sharpe > dsr.expectedMaxSharpe,
    deflatedSharpeRatio: dsr.dsr,
    probabilityOfBacktestOverfitting: pbo.pbo,
    selectionLikelyNoise,
    note: selectionLikelyNoise
      ? "PBO >= 0.5: picking this winner from these trials is indistinguishable from noise, even if the family has edge."
      : dsr.dsr < 0.95
        ? "DSR < 0.95: the winner's Sharpe is not established as real after correcting for how many trials were tried."
        : "winner clears both the deflated-Sharpe and overfitting-probability bars; still not a guarantee out of sample.",
  });
}

function numberField(item: FinanceMarketCollectionItem, field: string): number | undefined {
  const value = item.data[field];
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function rowsFromItems(items: readonly FinanceMarketCollectionItem[]): FinanceBacktestPriceRow[] {
  return items
    .map((item) => {
      const date =
        typeof item.data.date === "string" ? item.data.date : item.sourceTimestamp.slice(0, 10);
      const close = numberField(item, "close");
      return close === undefined ? null : { date, close };
    })
    .filter((row): row is FinanceBacktestPriceRow => row !== null)
    .toSorted((left, right) => left.date.localeCompare(right.date));
}

/**
 * Collect aligned daily closes for one instrument from ANY supplied adapter set — the
 * full market-collection registry (Yahoo, Binance, FRED public index history, ...), not
 * one hardcoded provider. Paged in <=250-row chunks because the collection contract caps
 * one request at that; each chunk is checked for truncation rather than silently dropped.
 */
export async function collectFinanceBacktestCloses(params: {
  instrument: string;
  fromDate: string;
  toDate: string;
  asOf: string;
  adapters: readonly FinanceMarketCollectionAdapter[];
  assetClass?: string;
  maxSources?: number;
}): Promise<readonly FinanceBacktestPriceRow[]> {
  const chunkCalendarDays = 300;
  const start = new Date(params.fromDate);
  let end = new Date(params.toDate);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) {
    throw new Error("backtest data collection requires an ordered fromDate/toDate");
  }
  const seenDates = new Set<string>();
  const records: FinanceMarketCollectionItem[] = [];
  while (end >= start) {
    const chunkStart = new Date(
      Math.max(start.getTime(), end.getTime() - chunkCalendarDays * 86_400_000),
    );
    const receipt = await runFinanceMarketCollectionRefresh({
      request: {
        instrument: params.instrument,
        assetClass: params.assetClass ?? "us_equity",
        collection: "eod_history",
        asOf: params.asOf,
        fromDate: chunkStart.toISOString().slice(0, 10),
        toDate: end.toISOString().slice(0, 10),
        limit: 250,
      },
      adapters: params.adapters,
      maxSources: params.maxSources ?? 1,
      timeoutMs: 30_000,
    });
    if (receipt.records.length >= 250) {
      throw new Error(
        `${params.instrument} source chunk reached the provider row cap; refusing incomplete historical coverage`,
      );
    }
    for (const record of receipt.records) {
      const date = typeof record.data.date === "string" ? record.data.date : record.itemId;
      if (!seenDates.has(date)) {
        seenDates.add(date);
        records.push(record);
      }
    }
    end = new Date(chunkStart.getTime() - 86_400_000);
  }
  return rowsFromItems(records);
}

/** Align several instruments' closes onto their common dates; drops any date missing from one. */
export function alignFinanceBacktestCloses(
  closesByInstrument: ReadonlyMap<string, readonly FinanceBacktestPriceRow[]>,
): Readonly<{ dates: readonly string[]; closes: ReadonlyMap<string, readonly number[]> }> {
  const instruments = [...closesByInstrument.keys()];
  const dateSets = instruments.map(
    (instrument) => new Set((closesByInstrument.get(instrument) ?? []).map((row) => row.date)),
  );
  const first = closesByInstrument.get(instruments[0]) ?? [];
  const dates = first
    .map((row) => row.date)
    .filter((date) => dateSets.every((set) => set.has(date)));
  const closes = new Map<string, readonly number[]>();
  for (const instrument of instruments) {
    const byDate = new Map(
      (closesByInstrument.get(instrument) ?? []).map((row) => [row.date, row.close]),
    );
    closes.set(
      instrument,
      dates.map((date) => {
        const close = byDate.get(date);
        if (close === undefined) {
          throw new Error(`alignment lost ${instrument} at ${date}`);
        }
        return close;
      }),
    );
  }
  return Object.freeze({ dates: Object.freeze(dates), closes });
}

export type FinanceBacktestRecord = Readonly<{
  schemaVersion: typeof FINANCE_BACKTEST_RECORD_SCHEMA;
  recordId: string;
  recordedAt: string;
  /** Links this record to a strategy-rule-ledger ruleId; absent for an exploratory/ad hoc run. */
  ruleId?: string;
  /**
   * The trial that represents the declared rule itself. Without it, the gate can only judge the
   * family winner — which is how a rule that lost to its own baseline slipped through: the
   * winner was SPY buy-and-hold, so the gate checked SPY's metrics and passed the rule.
   */
  ruleTrialId?: string;
  /** The same-run baseline the rule's question is measured against. */
  benchmarkTrialId?: string;
  question: string;
  instruments: readonly string[];
  fromDate: string;
  toDate: string;
  costModel: FinanceBacktestCostModel;
  dataFingerprint: string;
  trials: readonly Readonly<{ trialId: string; metric: FinanceBacktestMetric }>[];
  verdict?: FinanceBacktestVerdict;
  caveats: readonly string[];
}>;

function fingerprintCloses(
  dates: readonly string[],
  closesByInstrument: ReadonlyMap<string, readonly number[]>,
): string {
  const instruments = [...closesByInstrument.keys()].toSorted();
  const payload = JSON.stringify({
    dates,
    instruments,
    closes: instruments.map((instrument) => closesByInstrument.get(instrument)),
  });
  return createHash("sha256").update(payload).digest("hex");
}

/**
 * Run every trial over the same aligned data and cost model, judge them together when
 * there are at least two, and return the record this engine's output always is: a
 * structured document, never a console line that disappears when the shell closes.
 */
export async function runFinanceBacktestTrials(params: {
  question: string;
  /** Tag this record to a strategy-rule-ledger ruleId so activation can find it later. */
  ruleId?: string;
  /** Name the trial that is the rule itself; the gate judges this trial, not the family winner. */
  ruleTrialId?: string;
  /** Name the same-run baseline trial the rule must beat on risk-adjusted return. */
  benchmarkTrialId?: string;
  dates: readonly string[];
  closesByInstrument: ReadonlyMap<string, readonly number[]>;
  trials: readonly FinanceBacktestTrial[];
  costModel: FinanceBacktestCostModel;
  evaluationStartIndex?: number;
  /** When supplied, every signal's optional `fetch` can reach any registered collection kind. */
  adapters?: readonly FinanceMarketCollectionAdapter[];
  caveats?: readonly string[];
  /** Total candidate trials in the durable search log including this run (for DSR). */
  cumulativeTrials?: number;
  now?: () => Date;
}): Promise<FinanceBacktestRecord> {
  if (params.trials.length === 0) {
    throw new Error("backtest requires at least one trial");
  }
  const trialIds = new Set(params.trials.map((trial) => trial.trialId));
  if (trialIds.size !== params.trials.length) {
    throw new Error("trial ids must be unique within one backtest run");
  }
  if (params.ruleTrialId !== undefined && !trialIds.has(params.ruleTrialId)) {
    throw new Error(`ruleTrialId ${params.ruleTrialId} is not one of the declared trials`);
  }
  if (params.benchmarkTrialId !== undefined && !trialIds.has(params.benchmarkTrialId)) {
    throw new Error(
      `benchmarkTrialId ${params.benchmarkTrialId} is not one of the declared trials`,
    );
  }
  const results: FinanceBacktestTrialResult[] = [];
  // Sequential, not Promise.all: trials may share rate-limited external adapters via `fetch`,
  // and nothing here depends on running them concurrently.
  for (const trial of params.trials) {
    const evaluated = await evaluateFinanceBacktestTrial(
      params.closesByInstrument,
      params.dates,
      trial.signal,
      params.costModel,
      params.evaluationStartIndex ?? 0,
      params.adapters,
    );
    results.push({
      trialId: trial.trialId,
      dailyReturns: evaluated.dailyReturns,
      metric: evaluated.metric,
    });
  }
  const verdict =
    results.length >= 2
      ? judgeFinanceBacktestTrials(results, { cumulativeTrials: params.cumulativeTrials })
      : undefined;
  const now = (params.now ?? (() => new Date()))();
  return Object.freeze({
    schemaVersion: FINANCE_BACKTEST_RECORD_SCHEMA,
    recordId: randomUUID(),
    recordedAt: now.toISOString(),
    ...(params.ruleId ? { ruleId: params.ruleId } : {}),
    ...(params.ruleTrialId ? { ruleTrialId: params.ruleTrialId } : {}),
    ...(params.benchmarkTrialId ? { benchmarkTrialId: params.benchmarkTrialId } : {}),
    question: params.question,
    instruments: Object.freeze([...params.closesByInstrument.keys()]),
    fromDate: params.dates[0] ?? "",
    toDate: params.dates.at(-1) ?? "",
    costModel: params.costModel,
    dataFingerprint: fingerprintCloses(params.dates, params.closesByInstrument),
    trials: Object.freeze(results.map((item) => ({ trialId: item.trialId, metric: item.metric }))),
    ...(verdict ? { verdict } : {}),
    caveats: Object.freeze([...(params.caveats ?? [])]),
  });
}

const BACKTEST_RECORDS_SUBDIR = "backtest-records";
const BACKTEST_TRIAL_LOG = "backtest-trial-log.jsonl";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Persist one record under state/finance/backtest-records/; never overwrites a prior record. */
export async function appendFinanceBacktestRecord(
  directory: string,
  record: FinanceBacktestRecord,
): Promise<string> {
  const dir = join(directory, BACKTEST_RECORDS_SUBDIR);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${record.recordedAt.replace(/[:.]/gu, "-")}-${record.recordId}.json`);
  await writeFile(path, JSON.stringify(record, null, 2), "utf8");
  return path;
}

/**
 * Count candidate trials already recorded in the durable backtest log (excluding each record's
 * benchmark), keyed by (trialId, window) so re-running an unchanged grid does NOT inflate N.
 *
 * Naively summing every persisted record makes N grow by one full grid every night until no
 * candidate can ever clear the deflated-Sharpe bar — a slow-motion research deadlock, not
 * multiple-testing control. Harvey & Liu (2015) require a judgment on how many distinct tests
 * were conducted; re-measuring the same candidate on the same window is not a new test.
 */
export async function readPersistedBacktestTrialKeys(directory: string): Promise<Set<string>> {
  const dir = join(directory, BACKTEST_RECORDS_SUBDIR);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return new Set<string>();
  }
  const keys = new Set<string>();
  for (const entry of entries) {
    if (!entry.endsWith(".json")) {
      continue;
    }
    try {
      const parsed = JSON.parse(await readFile(join(dir, entry), "utf8")) as FinanceBacktestRecord;
      if (
        parsed.schemaVersion !== FINANCE_BACKTEST_RECORD_SCHEMA ||
        !Array.isArray(parsed.trials)
      ) {
        continue;
      }
      for (const trial of parsed.trials) {
        if (trial.trialId === parsed.benchmarkTrialId) {
          continue;
        }
        keys.add(`${trial.trialId}|${parsed.fromDate}|${parsed.toDate}`);
      }
    } catch {
      // One malformed file must not erase the rest of the search log.
    }
  }
  // Include exploratory sweeps that did not persist full records, so unlogged manual trials
  // cannot quietly deflate N (Harvey & Liu 2015).
  let logRaw: string;
  try {
    logRaw = await readFile(join(directory, BACKTEST_TRIAL_LOG), "utf8");
  } catch {
    logRaw = "";
  }
  for (const line of logRaw.split("\n").filter((item) => item.trim().length > 0)) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed) && Array.isArray(parsed.trialKeys)) {
        for (const key of parsed.trialKeys) {
          if (typeof key === "string") {
            keys.add(key);
          }
        }
      }
    } catch {
      // One malformed line must not erase the rest of the trial log.
    }
  }
  return keys;
}

/** Log distinct trials from an exploratory sweep without persisting full backtest records. */
export async function appendExploratoryTrialKeys(
  directory: string,
  trialKeys: readonly string[],
  recordedAt = new Date().toISOString(),
): Promise<void> {
  if (trialKeys.length === 0) {
    return;
  }
  await mkdir(directory, { recursive: true });
  await appendFile(
    join(directory, BACKTEST_TRIAL_LOG),
    `${JSON.stringify({ recordedAt, trialKeys: [...new Set(trialKeys)].toSorted() })}\n`,
    "utf8",
  );
}

/** Number of distinct candidate × window trials in the durable backtest log. */
export async function countPersistedBacktestTrials(directory: string): Promise<number> {
  return (await readPersistedBacktestTrialKeys(directory)).size;
}

/** Read every persisted record tagged with `ruleId`, most recent first by `recordedAt`. */
export async function readFinanceBacktestRecordsForRule(
  directory: string,
  ruleId: string,
): Promise<readonly FinanceBacktestRecord[]> {
  const dir = join(directory, BACKTEST_RECORDS_SUBDIR);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const records: FinanceBacktestRecord[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) {
      continue;
    }
    try {
      const parsed = JSON.parse(await readFile(join(dir, entry), "utf8")) as FinanceBacktestRecord;
      if (parsed.schemaVersion === FINANCE_BACKTEST_RECORD_SCHEMA && parsed.ruleId === ruleId) {
        records.push(parsed);
      }
    } catch {
      // A malformed or concurrently-written file is skipped, never treated as a match.
    }
  }
  return records.toSorted((left, right) => right.recordedAt.localeCompare(left.recordedAt));
}

/** The single most recent record tagged with `ruleId`, or undefined if none exists. */
export async function readLatestFinanceBacktestRecordForRule(
  directory: string,
  ruleId: string,
): Promise<FinanceBacktestRecord | undefined> {
  const records = await readFinanceBacktestRecordsForRule(directory, ruleId);
  return records[0];
}

/**
 * Pure gate logic: does this record's own numbers show a measured loser?
 *
 * It judges the trial the record names as the rule itself (`ruleTrialId`), not the family
 * winner. The old winner-first fallback hid a real failure: on 2026-12-03 the rule's own
 * trial returned 4.88% CAGR against SPY's 11.99%, but SPY was the verdict winner, so the gate
 * checked SPY's numbers and returned null. A multi-trial record must name its rule trial; a
 * record that names one but no benchmark is refused when that trial is not the winner, because
 * nothing in the record shows the rule beat its own baseline. A single-trial record still falls
 * back to that trial, so old, unambiguous records remain readable.
 */
export function financeBacktestActivationIssue(record: FinanceBacktestRecord): string | null {
  // A multi-trial record must say which trial is the rule. Without that, the gate can only
  // judge the family winner, which is exactly how a rule that lost to its baseline passed.
  if (record.trials.length > 1 && record.ruleTrialId === undefined) {
    return (
      `backtest record ${record.recordId} has ${record.trials.length} trials but does not ` +
      `name ruleTrialId; the gate cannot tell which trial is the rule`
    );
  }
  const judgedTrialId =
    record.ruleTrialId ?? record.verdict?.winnerTrialId ?? record.trials[0]?.trialId;
  const trial = record.trials.find((item) => item.trialId === judgedTrialId);
  if (!trial) {
    return record.ruleTrialId
      ? `backtest record ${record.recordId} names ruleTrialId ${record.ruleTrialId}, but that trial is absent`
      : null;
  }
  if (trial.metric.cagr <= 0) {
    return (
      `backtest record ${record.recordId} measured a non-positive CAGR ` +
      `(${(trial.metric.cagr * 100).toFixed(2)}%) for trial ${trial.trialId}`
    );
  }
  if (record.benchmarkTrialId !== undefined) {
    const benchmark = record.trials.find((item) => item.trialId === record.benchmarkTrialId);
    if (!benchmark) {
      return (
        `backtest record ${record.recordId} names benchmarkTrialId ` +
        `${record.benchmarkTrialId}, but that trial is absent`
      );
    }
    if (trial.metric.sharpe < benchmark.metric.sharpe) {
      return (
        `backtest record ${record.recordId}: the rule trial ${trial.trialId} has Sharpe ` +
        `${trial.metric.sharpe.toFixed(3)} below its declared benchmark ${benchmark.trialId} ` +
        `(${benchmark.metric.sharpe.toFixed(3)}); the rule did not beat its own baseline`
      );
    }
  }
  if (record.verdict?.selectionLikelyNoise) {
    return (
      `backtest record ${record.recordId}: probability of backtest overfitting is ` +
      `${(record.verdict.probabilityOfBacktestOverfitting * 100).toFixed(0)}%, so picking ` +
      `this winner among ${record.verdict.trials} trials is indistinguishable from noise`
    );
  }
  if (
    record.ruleTrialId !== undefined &&
    record.benchmarkTrialId === undefined &&
    record.ruleTrialId !== record.verdict?.winnerTrialId
  ) {
    return (
      `backtest record ${record.recordId}: rule trial ${record.ruleTrialId} is not the verdict ` +
      `winner (${record.verdict?.winnerTrialId ?? "none"}) and no benchmark trial is declared; ` +
      `the record does not show the rule beats its own baseline`
    );
  }
  // Selection bias applies to the whole search, not only to whichever trial happened to win.
  // A rule trial that beats the benchmark but is not the family winner must still clear the
  // same null barrier E[max SR | N] that the deflated Sharpe uses; otherwise the activation
  // gate can be satisfied by a trial the DSR verdict never tested.
  if (record.verdict && record.verdict.trials >= 2) {
    if (trial.metric.sharpe <= record.verdict.expectedMaxSharpe) {
      return (
        `backtest record ${record.recordId}: rule trial ${trial.trialId} Sharpe ` +
        `${trial.metric.sharpe.toFixed(3)} does not clear the selection-bias barrier ` +
        `${record.verdict.expectedMaxSharpe.toFixed(3)} for ${record.verdict.trials} trials`
      );
    }
    if (
      judgedTrialId === record.verdict.winnerTrialId &&
      record.verdict.deflatedSharpeRatio < 0.95
    ) {
      return (
        `backtest record ${record.recordId}: deflated Sharpe ratio ` +
        `${(record.verdict.deflatedSharpeRatio * 100).toFixed(1)}% is below the 95% bar after ` +
        `correcting for ${record.verdict.trials} trials tried`
      );
    }
  }
  return null;
}
