/**
 * Shared trend-following backtest signals for the live daily rule and its variants.
 *
 * Why shared: two callers need byte-identical signal logic — the standalone
 * `lcx-finance-trend-concentration-backtest.ts` comparison script and the
 * `finance-backtest-lab` research desk. A second implementation would silently
 * drift and make a "same method, different conclusion" comparison meaningless.
 *
 * These are research reconstructions of the production rule's method, NOT the
 * production code path. The exact-replication caveat belongs to every consumer.
 */
import type { FinanceBacktestSignal } from "./finance-backtest-engine.js";
import {
  annualisedVol,
  FINANCE_DAILY_VOLATILITY_LOOKBACK_CLOSES,
} from "./finance-daily-strategy.js";

const LOOKBACK_MONTHS = 12;

function monthKey(date: string): string {
  return date.slice(0, 7);
}

function addMonths(key: string, delta: number): string {
  const [year, month] = key.split("-").map(Number);
  const total = year * 12 + (month - 1) - delta;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
}

type MonthEndBar = Readonly<{ date: string; close: number; index: number }>;

/** One bar per calendar month: the last available (date, close, index) in that month. */
function monthEndBars(dates: readonly string[], closes: readonly number[]): MonthEndBar[] {
  const byMonth = new Map<string, MonthEndBar>();
  for (let index = 0; index < dates.length; index += 1) {
    const key = monthKey(dates[index]);
    const existing = byMonth.get(key);
    if (!existing || dates[index] > existing.date) {
      byMonth.set(key, { date: dates[index], close: closes[index], index });
    }
  }
  return [...byMonth.values()].toSorted((a, b) => a.date.localeCompare(b.date));
}

/**
 * Exact replication of financeMonthlyTrendReturn + lastCompletedMonthEnd for the
 * visible history. Returns undefined when an anchor month is missing — never a
 * nearest-month substitute, matching production's refusal to proxy a missing month.
 */
function monthlyTrendSignal(
  availableDates: readonly string[],
  availableCloses: readonly number[],
  asOfDate: string,
): Readonly<{ totalReturn: number; vol: number }> | undefined {
  const months = monthEndBars(availableDates, availableCloses);
  const asOfMonth = monthKey(asOfDate);
  const anchor = months.toReversed().find((bar) => monthKey(bar.date) < asOfMonth);
  if (!anchor) {
    return undefined;
  }
  const priorMonthKey = addMonths(monthKey(anchor.date), LOOKBACK_MONTHS);
  const prior = months.find((bar) => monthKey(bar.date) === priorMonthKey);
  if (!prior || !(prior.close > 0) || !(anchor.close > 0)) {
    return undefined;
  }
  const totalReturn = anchor.close / prior.close - 1;
  const volWindow = availableCloses.slice(-FINANCE_DAILY_VOLATILITY_LOOKBACK_CLOSES);
  const vol = annualisedVol(volWindow);
  if (!Number.isFinite(vol) || vol <= 0) {
    return undefined;
  }
  return { totalReturn, vol };
}

/**
 * `topN === undefined` replicates the live rule: every positive-signal instrument,
 * inverse-vol weighted. `topN` keeps only the strongest N positive signals.
 * `volTarget` scales a single-name basket to the annualised volatility budget;
 * for N>1 it stays unscaled because basket vol needs correlations this model lacks.
 */
export function makeTrendSignal(
  topN: number | undefined,
  volTarget?: number,
): FinanceBacktestSignal {
  return ({ dates, closesByInstrument, index }) => {
    const asOfDate = dates[index];
    const availableDates = dates.slice(0, index);
    const signals: { instrument: string; totalReturn: number; vol: number }[] = [];
    for (const instrument of closesByInstrument.keys()) {
      const availableCloses = (closesByInstrument.get(instrument) ?? []).slice(0, index);
      const signal = monthlyTrendSignal(availableDates, availableCloses, asOfDate);
      if (signal && signal.totalReturn > 0) {
        signals.push({ instrument, totalReturn: signal.totalReturn, vol: signal.vol });
      }
    }
    const held =
      topN === undefined
        ? signals
        : signals.toSorted((a, b) => b.totalReturn - a.totalReturn).slice(0, topN);
    const inverseSum = held.reduce((sum, row) => sum + 1 / row.vol, 0);
    const exposure =
      volTarget === undefined
        ? 1
        : held.length === 1 && Number.isFinite(held[0].vol) && held[0].vol > 0
          ? Math.min(1, volTarget / held[0].vol)
          : 1;
    const weights = new Map<string, number>();
    for (const row of held) {
      weights.set(row.instrument, inverseSum > 0 ? (1 / row.vol / inverseSum) * exposure : 0);
    }
    return weights;
  };
}

/**
 * Novy-Marx (2012, JFE 103(3)) intermediate-horizon momentum: cumulative return from
 * month t-12 to month t-7, skipping the six most recent months (where short-term reversal
 * dominates). Same topN / vol-target construction as `makeTrendSignal`; a research variant
 * only — it never changes the production rule without passing the backtest activation gate.
 */
export function makeNovyMarx12To7Signal(topN: number, volTarget: number): FinanceBacktestSignal {
  return ({ dates, closesByInstrument, index }) => {
    const asOfMonth = monthKey(dates[index]);
    // addMonths subtracts delta (same convention as monthlyTrendSignal): +7 -> t-7, +12 -> t-12.
    const endMonth = addMonths(asOfMonth, 7);
    const startMonth = addMonths(asOfMonth, 12);
    const availableDates = dates.slice(0, index);
    const signals: { instrument: string; totalReturn: number; vol: number }[] = [];
    for (const instrument of closesByInstrument.keys()) {
      const availableCloses = (closesByInstrument.get(instrument) ?? []).slice(0, index);
      const months = monthEndBars(availableDates, availableCloses);
      const end = months.find((bar) => monthKey(bar.date) === endMonth);
      const start = months.find((bar) => monthKey(bar.date) === startMonth);
      if (!end || !start || !(end.close > 0) || !(start.close > 0)) {
        continue;
      }
      const totalReturn = end.close / start.close - 1;
      const vol = annualisedVol(availableCloses.slice(-FINANCE_DAILY_VOLATILITY_LOOKBACK_CLOSES));
      if (totalReturn > 0 && Number.isFinite(vol) && vol > 0) {
        signals.push({ instrument, totalReturn, vol });
      }
    }
    const held = signals.toSorted((a, b) => b.totalReturn - a.totalReturn).slice(0, topN);
    const inverseSum = held.reduce((sum, row) => sum + 1 / row.vol, 0);
    const exposure =
      held.length === 1 && Number.isFinite(held[0].vol) && held[0].vol > 0
        ? Math.min(1, volTarget / held[0].vol)
        : 1;
    const weights = new Map<string, number>();
    for (const row of held) {
      weights.set(row.instrument, inverseSum > 0 ? (1 / row.vol / inverseSum) * exposure : 0);
    }
    return weights;
  };
}

/** SPY buy-and-hold: the declared buy-and-hold baseline for every window. */
export const spyBuyAndHoldSignal: FinanceBacktestSignal = ({ closesByInstrument }) =>
  new Map(
    [...closesByInstrument.keys()].map((instrument) => [instrument, instrument === "SPY" ? 1 : 0]),
  );

/** Equal-weight buy-and-hold across the declared universe (the full-system verdict baseline). */
export const equalWeightBuyAndHoldSignal: FinanceBacktestSignal = ({ closesByInstrument }) => {
  const names = [...closesByInstrument.keys()];
  const weight = names.length > 0 ? 1 / names.length : 0;
  return new Map(names.map((instrument) => [instrument, weight]));
};

export const TREND_BACKTEST_WARMUP_CLOSES = FINANCE_DAILY_VOLATILITY_LOOKBACK_CLOSES + 260;
