/**
 * Close the forecast-calibration loop: turn a recorded direction claim into a
 * later market-direction observation.
 *
 * The ledger already stores conviction and target at decision time. What it never stored was the
 * result, so directional calibration had nothing to measure. This module supplies that outcome
 * and hands it to `buildReflection`; it does not read execution receipts or calculate trade P&L.
 *
 * One judgement is worth stating because it changes the numbers. Samples whose direction is
 * `none` were REFUSED, not wrong — the gate declined to bet. Counting a declined call as a loss
 * would drag the hit rate down for a reason that has nothing to do with judgement, and a
 * reflection built on that would "correct" a model for being correctly cautious. So refusals are
 * reported separately and never enter `scored`.
 *
 * There is no model call here either. It is arithmetic over prices that already exist.
 */

import { isFinanceUsEquityDailyBarComplete } from "./finance-cycle-schedule.js";
import { createChinaReachableUsEodHistoryCollectionAdapter } from "./finance-free-market-collection-adapters.js";
import type { ScoredSample } from "./finance-reflection.js";

export const DEFAULT_OUTCOME_HORIZON_DAYS = 30;
/** Round-trip cost a directional call must beat to be scored right: 10 bps. */
export const FINANCE_OUTCOME_COST_THRESHOLD = 0.001;
/**
 * Directional calls are judged against the market, not in absolute terms (2026-11-24). On an
 * absolute basis every buy is "right" in a rising week and every call of one night succeeds or
 * fails together with SPY, so the record measured the market, not the judgement, and its
 * outcomes were so correlated that 20 calls were worth about 2. Judging the move in excess of
 * SPY removes the shared market leg: what remains is whether this name beat the market in the
 * called direction, the quantity a second opinion is actually used for.
 */
export const FINANCE_OUTCOME_BENCHMARK = "SPY";

export type ResearchSample = Readonly<{
  asOf: string;
  instrument: string;
  direction: string;
  conviction: number;
  lastPrice: number;
  target?: number;
  horizonDays?: number;
  /** Bar date `lastPrice` belongs to; the benchmark entry is read on the same date. */
  lastPriceDate?: string;
}>;

export type OutcomeBackfillResult = Readonly<{
  /** Closed calls, ready for `buildReflection`. */
  scored: readonly ScoredSample[];
  /** Calls still inside their horizon. */
  pending: readonly { instrument: string; dueAt: string }[];
  /** Refused calls. Reported, never scored: declining is not the same as being wrong. */
  declined: readonly { instrument: string; reason: string }[];
  issues: readonly string[];
}>;

export type Bar = Readonly<{ date: string; close: number }>;

function dayAfter(iso: string, days: number): string {
  const parsed = Date.parse(iso);
  return new Date(parsed + days * 24 * 60 * 60 * 1_000).toISOString();
}

/** First bar at or after `iso`; returns undefined when the horizon is beyond the data. */
function closeAtOrAfter(bars: readonly Bar[], iso: string, cutoffDate: string): Bar | undefined {
  const day = iso.slice(0, 10);
  return bars.find((bar) => bar.date >= day && bar.date <= cutoffDate);
}

export async function backfillOutcomes(params: {
  samples: readonly ResearchSample[];
  asOf: string;
  defaultHorizonDays?: number;
  /**
   * Price series supplier. Injectable so settlement is testable without the network;
   * when omitted the reachable market adapter is used.
   */
  seriesFor?: (instrument: string) => Promise<readonly Bar[]>;
  /**
   * When `seriesFor` is supplied and its bars do not reach the exit day we need, fall back to
   * the remote EOD adapter. Off by default because an injected series is authoritative for its
   * caller (e.g. a test or a deliberately closed book); the night cycle opts in because its
   * refreshed ledger covers active instruments but not necessarily every research sample.
   */
  fallbackSeriesToRemote?: boolean;
  /** Benchmark for excess scoring; `null` scores every call on its absolute move. */
  benchmark?: string | null;
}): Promise<OutcomeBackfillResult> {
  const benchmark =
    params.benchmark === null
      ? null
      : (params.benchmark ?? FINANCE_OUTCOME_BENCHMARK).toUpperCase();
  const horizon = params.defaultHorizonDays ?? DEFAULT_OUTCOME_HORIZON_DAYS;
  const asOfMs = Date.parse(params.asOf);
  const issues: string[] = [];
  const scored: ScoredSample[] = [];
  const pending: { instrument: string; dueAt: string }[] = [];
  const declined: { instrument: string; reason: string }[] = [];

  if (!Number.isFinite(asOfMs)) {
    issues.push(`asOf is not a valid ISO datetime: ${params.asOf}`);
    return Object.freeze({ scored, pending, declined, issues });
  }

  const actionable: ResearchSample[] = [];
  for (const sample of params.samples) {
    const direction = sample.direction.trim().toLowerCase();
    if (direction !== "buy" && direction !== "sell") {
      declined.push({
        instrument: sample.instrument.toUpperCase(),
        reason: `direction="${sample.direction}" is not a bet; excluded from hit rate`,
      });
      continue;
    }
    if (!Number.isFinite(sample.lastPrice) || sample.lastPrice <= 0) {
      issues.push(`${sample.instrument}: lastPrice missing or non-positive`);
      continue;
    }
    actionable.push(sample);
  }

  const due = actionable.map((sample) => ({
    sample,
    dueAt: dayAfter(sample.asOf, sample.horizonDays ?? horizon),
  }));
  const closed = due.filter((entry) => Date.parse(entry.dueAt) <= asOfMs);
  for (const entry of due) {
    if (Date.parse(entry.dueAt) > asOfMs) {
      pending.push({ instrument: entry.sample.instrument.toUpperCase(), dueAt: entry.dueAt });
    }
  }
  if (closed.length === 0) {
    return Object.freeze({ scored, pending, declined, issues });
  }

  // A supplied series source (e.g. the EOD bar ledger just refreshed by the night cycle) is
  // authoritative only when it reaches the day we need to settle against. An instrument outside
  // the refreshed universe can have a stale ledger series, so fall back to the remote adapter
  // instead of deferring that call's settlement forever.
  const requiredThrough = new Map<string, string>();
  for (const entry of closed) {
    const instrument = entry.sample.instrument.toUpperCase();
    const day = entry.dueAt.slice(0, 10);
    const previous = requiredThrough.get(instrument);
    if (previous === undefined || day > previous) {
      requiredThrough.set(instrument, day);
    }
  }
  if (benchmark !== null && requiredThrough.size > 0) {
    const latestDueDay = [...requiredThrough.values()].toSorted().at(-1)!;
    const previous = requiredThrough.get(benchmark);
    if (previous === undefined || latestDueDay > previous) {
      requiredThrough.set(benchmark, latestDueDay);
    }
  }

  const adapter = createChinaReachableUsEodHistoryCollectionAdapter();
  // `readonly` because `seriesFor` supplies an immutable series, and nothing downstream mutates
  // it: settling a sample only reads a bar. Declaring a mutable array here is a lie that turns
  // into a type error the moment an injected series is returned as-is.
  const loadBars = async (instrument: string): Promise<readonly Bar[]> => {
    if (params.seriesFor) {
      const injected = await params.seriesFor(instrument);
      if (!params.fallbackSeriesToRemote) {
        return injected;
      }
      const required = requiredThrough.get(instrument);
      if (
        injected.length > 0 &&
        (required === undefined || injected.some((bar) => bar.date >= required))
      ) {
        return injected;
      }
    }
    const rows = await adapter.collect(
      {
        instrument,
        assetClass: "us_equity",
        collection: "eod_history",
        asOf: params.asOf,
        limit: 8000,
      },
      AbortSignal.timeout(60_000),
    );
    return rows
      .map((row) => ({
        // A non-string date stringified would be "[object Object]", which then fails the filter
        // below and reads as "no price series" — a data problem reported as an absence.
        date: typeof row.data.date === "string" ? row.data.date : "",
        close: Number(row.data.close),
      }))
      .filter(
        (row) =>
          /^\d{4}-\d{2}-\d{2}$/u.test(row.date) && Number.isFinite(row.close) && row.close > 0,
      );
  };

  const barsByInstrument = new Map<string, readonly Bar[]>();
  const needed = new Set(closed.map((entry) => entry.sample.instrument.toUpperCase()));
  if (benchmark !== null) {
    needed.add(benchmark);
  }
  for (const instrument of needed) {
    try {
      const bars = await loadBars(instrument);
      const cutoffDate = new Date(asOfMs).toISOString().slice(0, 10);
      if (bars.some((bar) => bar.date > cutoffDate)) {
        issues.push(
          `${instrument}: price series contains bars after settlement cutoff ${cutoffDate}`,
        );
      }
      barsByInstrument.set(
        instrument,
        bars.toSorted((a, b) => a.date.localeCompare(b.date)),
      );
    } catch (error) {
      issues.push(`${instrument}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (const entry of closed) {
    const instrument = entry.sample.instrument.toUpperCase();
    const bars = barsByInstrument.get(instrument);
    if (!bars || bars.length === 0) {
      issues.push(`${instrument}: no price series to settle against`);
      continue;
    }
    const exitBar = closeAtOrAfter(bars, entry.dueAt, new Date(asOfMs).toISOString().slice(0, 10));
    if (!exitBar) {
      // The horizon is past but the market has not traded since; that is not a settled call.
      pending.push({ instrument, dueAt: entry.dueAt });
      continue;
    }
    const entryPrice = entry.sample.lastPrice;
    const exitPrice = exitBar.close;
    const direction = entry.sample.direction.trim().toLowerCase() === "buy" ? 1 : -1;
    const signed = (direction * (exitPrice - entryPrice)) / entryPrice;
    let excess: number | undefined;
    if (benchmark !== null && instrument !== benchmark) {
      const benchBars = barsByInstrument.get(benchmark) ?? [];
      // Benchmark entry: the bar `lastPrice` belongs to when the sample names it; otherwise the
      // last bar already complete when the call was made. Exit: the instrument's exit bar date.
      const entryDate = entry.sample.lastPriceDate;
      const benchEntry =
        typeof entryDate === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(entryDate)
          ? benchBars.find((bar) => bar.date === entryDate)
          : benchBars.findLast((bar) =>
              isFinanceUsEquityDailyBarComplete(bar.date, entry.sample.asOf),
            );
      const benchExit = benchBars.find((bar) => bar.date === exitBar.date);
      if (benchEntry === undefined || benchExit === undefined) {
        // Never fall back to an absolute score: that would mix two definitions of "right" in one
        // record. The call stays pending and is settled the night the benchmark bars are present.
        issues.push(`${instrument}: ${benchmark} bars missing for excess settlement`);
        pending.push({ instrument, dueAt: entry.dueAt });
        continue;
      }
      excess = signed - (direction * (benchExit.close - benchEntry.close)) / benchEntry.close;
    }
    const judged = excess ?? signed;
    scored.push({
      instrument,
      asOf: entry.sample.asOf,
      direction: direction === 1 ? "buy" : "sell",
      conviction: entry.sample.conviction,
      // Right only if the move pays for the round trip (2026-11-24). A 0.01% drift in the called
      // direction used to count as "right", which inflated the hit rate with calls that lost
      // money after costs and taught calibration that noise was skill.
      outcome: judged > FINANCE_OUTCOME_COST_THRESHOLD ? 1 : 0,
      movePct: Number((signed * 100).toFixed(4)),
      ...(excess === undefined
        ? { outcomeBasis: "absolute" as const }
        : {
            outcomeBasis: "excess_vs_benchmark" as const,
            excessMovePct: Number((excess * 100).toFixed(4)),
            benchmark: benchmark as string,
          }),
    });
  }

  return Object.freeze({ scored, pending, declined, issues });
}
