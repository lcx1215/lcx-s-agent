/**
 * Deterministic market-regime brief.
 *
 * This is the model-independent market read: it uses only the append-only bar
 * ledger and closed arithmetic. No provider, no LLM, no research plan and no
 * execution authority. It answers "what is the tape doing" with per-instrument
 * trend/volatility/drawdown/MA distance, a rank-only HMM regime for the core,
 * and a breadth cross-section. It never maps a state to a trading stance; the
 * strategy owner remains the only consumer that assigns meaning.
 *
 * Boundaries:
 *  - closes only; adjusted total return, dividends, fees and financing are absent;
 *  - bars must already be observed at or before `asOf`; nothing is extrapolated;
 *  - stale/missing/divergent data is reported, never filled;
 *  - the HMM label is a distribution rank (`lowest`…`highest`), not bull/bear.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { readFinanceBarLedger, type FinanceBar } from "./finance-bar-ledger.js";
import { latestCompletedWeekdaySessionDate } from "./finance-cycle-schedule.js";
import {
  adjustClosesForSplits,
  readFinanceStockSplits,
  type FinanceStockSplit,
} from "./finance-massive-corporate-actions.js";
import {
  detectFinanceMarketRegime,
  type FinanceMarketRegimeReadout,
} from "./finance-regime-detection.js";
import { readFinanceStrategyRuleLedger } from "./finance-strategy-rule-ledger.js";

export const FINANCE_MARKET_REGIME_BRIEF_SCHEMA = "lcx_finance_market_regime_brief_v1" as const;
export const FINANCE_MARKET_REGIME_BRIEF_FILENAME = "market-regime-brief-latest.json" as const;

/** Stable cross-asset core; a missing symbol is reported, never invented. */
export const FINANCE_MARKET_REGIME_CORE_INSTRUMENTS = [
  "SPY",
  "QQQ",
  "IWM",
  "TLT",
  "GLD",
  "DBC",
  "HYG",
  "UUP",
] as const;

export type FinanceMarketRegimeBriefInstrument = Readonly<{
  instrument: string;
  role: "core" | "active_rule" | "core+active_rule";
  observations: number;
  firstDate: string | null;
  lastDate: string | null;
  lastClose: number | null;
  return1m: number | null;
  return3m: number | null;
  return6m: number | null;
  return12m: number | null;
  annualizedVolatility: number | null;
  maxDrawdown1y: number | null;
  ma50DistancePct: number | null;
  ma200DistancePct: number | null;
  regime: FinanceMarketRegimeReadout | null;
}>;

export type FinanceMarketRegimeBrief = Readonly<{
  schemaVersion: typeof FINANCE_MARKET_REGIME_BRIEF_SCHEMA;
  asOf: string;
  generatedAt: string;
  boundary: "deterministic_close_only_market_analysis_no_execution_authority";
  executionAuthority: "none";
  coreInstruments: readonly string[];
  instruments: readonly FinanceMarketRegimeBriefInstrument[];
  breadth: Readonly<{
    /**
     * The session most eligible instruments last observed, capped at the latest completed
     * session. Per-symbol EOD sync lands at different times, and pinning breadth to the
     * wall-clock session drops every lagging name to the handful already updated. The mode is
     * robust to delisted symbols that keep an old final date. `null` when no eligible history.
     */
    asOfDate: string | null;
    instruments: number;
    aboveMa200: number;
    aboveMa200Pct: number | null;
    medianReturn3m: number | null;
    return3mDispersion: number | null;
  }>;
  dataQuality: Readonly<{
    requested: number;
    available: number;
    missing: readonly string[];
    stale: readonly Readonly<{ instrument: string; lastDate: string }>[];
    divergentDates: number;
    barCount: number;
  }>;
  text: string;
}>;

function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function stdev(values: readonly number[]): number | null {
  if (values.length < 2) {
    return null;
  }
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance =
    values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

function pct(value: number | null): string {
  return value === null ? "n/a" : `${round(value * 100, 2)}%`;
}

function number(value: number | null, digits = 2): string {
  return value === null ? "n/a" : String(round(value, digits));
}

/** One close per session; the later record wins and a divergent close is counted. */
function closesByDate(bars: readonly FinanceBar[]): {
  closes: ReadonlyArray<{ date: string; close: number }>;
  divergentDates: Set<string>;
} {
  const byDate = new Map<string, { close: number; divergent: boolean }>();
  for (const bar of bars) {
    const prior = byDate.get(bar.date);
    if (prior && prior.close !== bar.close) {
      byDate.set(bar.date, { close: bar.close, divergent: true });
    } else {
      byDate.set(bar.date, { close: bar.close, divergent: prior?.divergent ?? false });
    }
  }
  const closes = [...byDate.entries()]
    .map(([date, value]) => ({ date, close: value.close }))
    .toSorted((left, right) => left.date.localeCompare(right.date));
  const divergentDates = new Set(
    [...byDate.entries()].filter(([, value]) => value.divergent).map(([date]) => date),
  );
  return { closes, divergentDates };
}

function returnOverSessions(closes: readonly number[], sessions: number): number | null {
  if (closes.length <= sessions) {
    return null;
  }
  const prior = closes[closes.length - 1 - sessions];
  return prior > 0 ? closes[closes.length - 1] / prior - 1 : null;
}

function annualizedVolatility(closes: readonly number[], sessions = 126): number | null {
  const window = closes.slice(-(sessions + 1));
  if (window.length < 21) {
    return null;
  }
  const returns: number[] = [];
  for (let index = 1; index < window.length; index += 1) {
    const prior = window[index - 1];
    const current = window[index];
    if (prior > 0 && current > 0) {
      returns.push(Math.log(current / prior));
    }
  }
  const daily = stdev(returns);
  return daily === null ? null : daily * Math.sqrt(252);
}

function maxDrawdown(closes: readonly number[], sessions = 252): number | null {
  const window = closes.slice(-sessions);
  if (window.length < 21) {
    return null;
  }
  let peak = window[0];
  let worst = 0;
  for (const close of window) {
    peak = Math.max(peak, close);
    worst = Math.min(worst, close / peak - 1);
  }
  return worst;
}

function movingAverageDistance(closes: readonly number[], sessions: number): number | null {
  if (closes.length < sessions) {
    return null;
  }
  const window = closes.slice(-sessions);
  const average = window.reduce((sum, value) => sum + value, 0) / window.length;
  return average > 0 ? closes[closes.length - 1] / average - 1 : null;
}

function instrumentBrief(params: {
  instrument: string;
  role: FinanceMarketRegimeBriefInstrument["role"];
  bars: readonly FinanceBar[];
  /** Splits used to forward-adjust the series so a split is not read as a loss. */
  splits?: readonly FinanceStockSplit[];
}): { brief: FinanceMarketRegimeBriefInstrument; divergentDates: number } {
  const { closes, divergentDates } = closesByDate(params.bars);
  // The ledger stores unadjusted closes; forward-adjust so a 1:4 split (CRWD -74.9%) does not
  // enter returns, volatility or the 200-day average as a crash. Splits at/after the latest
  // date leave the latest close untouched, so `lastClose` still equals the tape.
  const adjustedCloses = adjustClosesForSplits(closes, params.splits ?? []);
  const values = adjustedCloses.map((entry) => entry.close);
  const returns = values
    .slice(-(126 + 1))
    .flatMap((value, index, window) =>
      index === 0 || window[index - 1] <= 0 || value <= 0
        ? []
        : [Math.log(value / window[index - 1])],
    );
  const regime =
    returns.length >= 60
      ? detectFinanceMarketRegime(returns, { states: 3, minObservations: 60 })
      : null;
  const lastDate = closes.at(-1)?.date ?? null;
  const brief: FinanceMarketRegimeBriefInstrument = Object.freeze({
    instrument: params.instrument,
    role: params.role,
    observations: closes.length,
    firstDate: closes[0]?.date ?? null,
    lastDate,
    lastClose: values.at(-1) ?? null,
    return1m: returnOverSessions(values, 21),
    return3m: returnOverSessions(values, 63),
    return6m: returnOverSessions(values, 126),
    return12m: returnOverSessions(values, 252),
    annualizedVolatility: annualizedVolatility(values),
    maxDrawdown1y: maxDrawdown(values),
    ma50DistancePct: movingAverageDistance(values, 50),
    ma200DistancePct: movingAverageDistance(values, 200),
    regime,
  });
  return { brief, divergentDates: divergentDates.size };
}

function renderText(brief: Omit<FinanceMarketRegimeBrief, "text">): string {
  const lines = [
    `market regime brief asOf=${brief.asOf} (deterministic close-only; no LLM; no execution authority)`,
    `breadth asOf=${brief.breadth.asOfDate ?? "n/a"}: above200=${brief.breadth.aboveMa200}/${brief.breadth.instruments} (${pct(brief.breadth.aboveMa200Pct)}) median3m=${pct(brief.breadth.medianReturn3m)} dispersion=${pct(brief.breadth.return3mDispersion)}`,
  ];
  for (const entry of brief.instruments) {
    lines.push(
      `- ${entry.instrument} [${entry.role}] close=${number(entry.lastClose)} 1m=${pct(entry.return1m)} 3m=${pct(entry.return3m)} 12m=${pct(entry.return12m)} vol=${pct(entry.annualizedVolatility)} dd=${pct(entry.maxDrawdown1y)} ma200=${pct(entry.ma200DistancePct)} regime=${entry.regime?.currentLabel ?? entry.regime?.reason ?? "n/a"} post=${number(entry.regime?.currentPosterior ?? null, 3)}`,
    );
  }
  lines.push(
    `data: requested=${brief.dataQuality.requested} available=${brief.dataQuality.available} stale=${brief.dataQuality.stale.length} divergentDates=${brief.dataQuality.divergentDates} bars=${brief.dataQuality.barCount}`,
  );
  return lines.join("\n");
}

export async function buildFinanceMarketRegimeBrief(params: {
  directory: string;
  asOf: string;
  instruments?: readonly string[];
}): Promise<FinanceMarketRegimeBrief> {
  const asOfMs = Date.parse(params.asOf);
  if (!Number.isFinite(asOfMs)) {
    throw new Error("market regime brief asOf must be an ISO datetime");
  }
  const ledger = await readFinanceBarLedger(params.directory, { asOf: params.asOf });
  const ruleRead = await readFinanceStrategyRuleLedger(params.directory, { asOf: params.asOf });
  const activeRuleInstruments = new Set(
    ruleRead.ledger.rules
      .filter((rule) => rule.state === "active" && rule.schedule.kind !== "intraday")
      .flatMap((rule) => rule.instruments),
  );
  const requested = [
    ...new Set([
      ...(params.instruments ?? FINANCE_MARKET_REGIME_CORE_INSTRUMENTS),
      ...activeRuleInstruments,
    ]),
  ].toSorted();
  const core = new Set(params.instruments ?? FINANCE_MARKET_REGIME_CORE_INSTRUMENTS);
  const latestSession = latestCompletedWeekdaySessionDate(params.asOf);
  const staleBefore = latestSession;
  const byInstrument = new Map<string, FinanceBar[]>();
  for (const bar of ledger.bars) {
    const list = byInstrument.get(bar.instrument);
    if (list === undefined) {
      byInstrument.set(bar.instrument, [bar]);
    } else {
      list.push(bar);
    }
  }
  const entries: FinanceMarketRegimeBriefInstrument[] = [];
  const stale: { instrument: string; lastDate: string }[] = [];
  let divergentDates = 0;
  // Only instruments whose recent window contains a >35% one-day move can be a split. Query
  // splits for those alone: the MASSIVE free tier is 5/min, and a full-universe sweep would
  // cost minutes every pass for a handful of real corporate actions.
  const splitSuspects: string[] = [];
  for (const instrument of requested) {
    const bars = byInstrument.get(instrument) ?? [];
    if (bars.length < 2) {
      continue;
    }
    const tail = closesByDate(bars).closes.slice(-128);
    for (let index = 1; index < tail.length; index += 1) {
      const prev = tail[index - 1].close;
      const cur = tail[index].close;
      if (prev > 0 && cur > 0 && Math.abs(cur / prev - 1) > 0.35) {
        splitSuspects.push(instrument);
        break;
      }
    }
  }
  const splitsByInstrument = await readFinanceStockSplits(splitSuspects, {
    directory: params.directory,
  });
  for (const instrument of requested) {
    const bars = byInstrument.get(instrument) ?? [];
    if (bars.length === 0) {
      continue;
    }
    const role = core.has(instrument)
      ? activeRuleInstruments.has(instrument)
        ? ("core+active_rule" as const)
        : ("core" as const)
      : ("active_rule" as const);
    const splits = splitsByInstrument.get(instrument);
    const result = instrumentBrief({
      instrument,
      role,
      ...(splits === undefined ? {} : { splits }),
      bars,
    });
    entries.push(result.brief);
    divergentDates += result.divergentDates;
    if (result.brief.lastDate === null || result.brief.lastDate < staleBefore) {
      stale.push({ instrument, lastDate: result.brief.lastDate ?? "none" });
    }
  }
  const eligibleBreadth = [...byInstrument.entries()]
    .map(([instrument, bars]) => ({
      instrument,
      // Same split adjustment as instrumentBrief: an unadjusted split drags the 200-day
      // average down and miscounts "above200" for a symbol that merely split.
      closes: adjustClosesForSplits(
        closesByDate(bars).closes,
        splitsByInstrument.get(instrument) ?? [],
      ),
    }))
    .filter(({ closes }) => closes.length >= 200);
  const lastDates = new Map<string, number>();
  for (const entry of eligibleBreadth) {
    const lastDate = entry.closes.at(-1)!.date;
    if (lastDate <= latestSession) {
      lastDates.set(lastDate, (lastDates.get(lastDate) ?? 0) + 1);
    }
  }
  const breadthSession =
    [...lastDates.entries()].toSorted(
      (left, right) => right[1] - left[1] || right[0].localeCompare(left[0]),
    )[0]?.[0] ?? null;
  const breadthUniverse = eligibleBreadth.filter(({ closes }) => {
    if (breadthSession === null) {
      return false;
    }
    return closes.at(-1)!.date >= breadthSession;
  });
  const aboveMa200 = breadthUniverse.filter(({ closes }) => {
    const values = closes.map((entry) => entry.close);
    const average = values.slice(-200).reduce((sum, value) => sum + value, 0) / 200;
    return values.at(-1)! > average;
  }).length;
  const breadthReturns = breadthUniverse
    .map(({ closes }) =>
      returnOverSessions(
        closes.map((entry) => entry.close),
        63,
      ),
    )
    .filter((value): value is number => value !== null);
  const breadth = Object.freeze({
    asOfDate: breadthSession,
    instruments: breadthUniverse.length,
    aboveMa200,
    aboveMa200Pct: breadthUniverse.length === 0 ? null : aboveMa200 / breadthUniverse.length,
    medianReturn3m: median(breadthReturns),
    return3mDispersion: stdev(breadthReturns),
  });
  const available = entries.filter((entry) => entry.observations > 0).length;
  const missing = requested.filter((instrument) => !byInstrument.has(instrument));
  const dataQuality = Object.freeze({
    requested: requested.length,
    available,
    missing: Object.freeze(missing),
    stale: Object.freeze(stale.map((item) => Object.freeze(item))),
    divergentDates,
    barCount: ledger.bars.length,
  });
  const withoutText = Object.freeze({
    schemaVersion: FINANCE_MARKET_REGIME_BRIEF_SCHEMA,
    asOf: params.asOf,
    generatedAt: new Date().toISOString(),
    boundary: "deterministic_close_only_market_analysis_no_execution_authority" as const,
    executionAuthority: "none" as const,
    coreInstruments: Object.freeze([...core]),
    instruments: Object.freeze(entries),
    breadth,
    dataQuality,
  });
  return Object.freeze({ ...withoutText, text: renderText(withoutText) });
}

export async function writeFinanceMarketRegimeBrief(
  directory: string,
  brief: FinanceMarketRegimeBrief,
): Promise<string> {
  const filePath = path.join(directory, FINANCE_MARKET_REGIME_BRIEF_FILENAME);
  const temporaryPath = `${filePath}.tmp-${process.pid}`;
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(temporaryPath, `${JSON.stringify(brief, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temporaryPath, filePath);
  return filePath;
}

export async function readFinanceMarketRegimeBriefLatest(
  directory: string,
): Promise<FinanceMarketRegimeBrief | null> {
  try {
    const raw = await fs.readFile(
      path.join(directory, FINANCE_MARKET_REGIME_BRIEF_FILENAME),
      "utf8",
    );
    const value: unknown = JSON.parse(raw);
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      (value as Record<string, unknown>).schemaVersion !== FINANCE_MARKET_REGIME_BRIEF_SCHEMA ||
      !Array.isArray((value as Record<string, unknown>).instruments)
    ) {
      return null;
    }
    return value as FinanceMarketRegimeBrief;
  } catch {
    return null;
  }
}
