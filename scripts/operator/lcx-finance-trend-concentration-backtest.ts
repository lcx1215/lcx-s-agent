#!/usr/bin/env node
/**
 * Research-only comparison: the live trend rule's own method (`trend_risk_normalised_v1`,
 * 8-instrument universe SPY/QQQ/IWM/EFA/EEM/TLT/GLD/DBC) replicated exactly against a
 * concentrated top-N variant, on the SAME data, SAME cost assumption, SAME statistical judge.
 *
 * Why this exists (2026-12-04): a prior backtest note (2026-11-24, 72-name universe) found the
 * long-only trend sleeve barely beat SPY buy-and-hold (10.9% vs 10.15% CAGR). That number was
 * NEVER about the rule that is actually live -- the live rule trades only 8 asset-class ETFs,
 * not 72 names. This script is the first apples-to-apples test: the live rule's exact signal
 * (12-month total return at the last completed month end, inverse-vol weighting among positive
 * signals, weights constant for the whole month) against variants that additionally rank by
 * signal strength and hold only the top N, which is a well-established frontier technique for
 * a SMALL cross-asset universe (e.g. Antonacci's dual-momentum GEM model holds only the single
 * best of a few candidates; this is not "stock-picking a scattered 70-name universe").
 *
 * Signal replication is deliberately exact, reusing the live rule's own functions
 * (`annualisedVol`, `FINANCE_DAILY_VOLATILITY_LOOKBACK_CLOSES` from finance-daily-strategy.ts)
 * rather than reimplementing them, so a mismatch cannot hide inside a second computation of
 * the same math. Month-end anchoring mirrors `lastCompletedMonthEnd`/`monthEnds` in
 * finance-daily-cycle.ts exactly: on any day, the signal uses only the month whose month-key is
 * strictly before the current day's month-key, never the current, still-forming month.
 *
 * Boundary: research only. No order, no account, no activation. Prints a persisted record path
 * and a human-readable summary table; does not change anything in the live rule.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-finance-trend-concentration-backtest.ts \
 *     [--from-date YYYY-MM-DD] [--to-date YYYY-MM-DD] [--cost-bps N] [--top N,N,...]
 */
import {
  alignFinanceBacktestCloses,
  collectFinanceBacktestCloses,
  runFinanceBacktestTrials,
  appendFinanceBacktestRecord,
  type FinanceBacktestSignal,
} from "../../src/agents/finance-backtest-engine.js";
import {
  annualisedVol,
  FINANCE_DAILY_VOLATILITY_LOOKBACK_CLOSES,
} from "../../src/agents/finance-daily-strategy.js";
import { createChinaReachableUsEodHistoryCollectionAdapter } from "../../src/agents/finance-free-market-collection-adapters.js";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";

const LIVE_UNIVERSE = ["SPY", "QQQ", "IWM", "EFA", "EEM", "TLT", "GLD", "DBC"] as const;
const LOOKBACK_MONTHS = 12;

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function monthKey(date: string): string {
  return date.slice(0, 7);
}

function addMonths(key: string, delta: number): string {
  const [year, month] = key.split("-").map(Number);
  const total = year * 12 + (month - 1) - delta;
  const newYear = Math.floor(total / 12);
  const newMonth = (total % 12) + 1;
  return `${newYear}-${String(newMonth).padStart(2, "0")}`;
}

type MonthEndBar = Readonly<{ date: string; close: number; index: number }>;

/** One bar per calendar month: the last available (date, close, index) pair in that month. */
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
 * Exact replication of `financeMonthlyTrendReturn` + `lastCompletedMonthEnd` for one
 * instrument's available history (already sliced to the signal's visibility boundary by the
 * caller). Returns undefined when either anchor month is missing -- never a nearest-month
 * substitute, matching production's refusal to fill a missing calendar month with a proxy.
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
 * `topN === undefined` replicates the live rule exactly: every instrument with a positive
 * signal holds, weighted by inverse volatility. `topN` ranks positive-signal instruments by
 * total-return strength and keeps only the strongest `topN`, still inverse-vol weighted among
 * those kept -- the concentrated variant under test.
 */
function makeTrendSignal(topN: number | undefined): FinanceBacktestSignal {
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
    const weights = new Map<string, number>();
    for (const row of held) {
      weights.set(row.instrument, inverseSum > 0 ? 1 / row.vol / inverseSum : 0);
    }
    return weights;
  };
}

/** SPY buy-and-hold: the same honest baseline the 2026-11-24 note compared against. */
const spyBuyAndHoldSignal: FinanceBacktestSignal = ({ closesByInstrument }) =>
  new Map(
    [...closesByInstrument.keys()].map((instrument) => [instrument, instrument === "SPY" ? 1 : 0]),
  );

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const toDate = valueAfter(args, "--to-date") ?? new Date().toISOString().slice(0, 10);
  const fromDate = valueAfter(args, "--from-date") ?? "2010-01-01";
  const costBps = Number(valueAfter(args, "--cost-bps") ?? "10");
  const topNs = (valueAfter(args, "--top") ?? "1,2,3,4")
    .split(",")
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isInteger(value) && value > 0);

  const adapters = [createChinaReachableUsEodHistoryCollectionAdapter()];
  const asOf = new Date().toISOString();
  console.log(`collecting ${LIVE_UNIVERSE.length} instruments from ${fromDate} to ${toDate}...`);
  const perInstrument = new Map<string, readonly { date: string; close: number }[]>();
  for (const instrument of LIVE_UNIVERSE) {
    const rows = await collectFinanceBacktestCloses({
      instrument,
      fromDate,
      toDate,
      asOf,
      adapters,
      maxSources: 1,
    });
    console.log(`  ${instrument}: ${rows.length} daily closes`);
    perInstrument.set(instrument, rows);
  }
  const { dates, closes } = alignFinanceBacktestCloses(perInstrument);
  console.log(`aligned trading days: ${dates.length} (${dates[0]} .. ${dates.at(-1)})`);
  // The monthly signal needs a real 253-close vol window plus 12 months of month-end history
  // before it can say anything; start evaluating only once that warm-up has passed.
  const evaluationStartIndex = Math.min(
    dates.length - 1,
    FINANCE_DAILY_VOLATILITY_LOOKBACK_CLOSES + 260,
  );

  const trials = [
    { trialId: "live_rule_replica_all_positive_invvol", signal: makeTrendSignal(undefined) },
    { trialId: "spy_buy_and_hold", signal: spyBuyAndHoldSignal },
    ...topNs.map((n) => ({ trialId: `concentrated_top_${n}`, signal: makeTrendSignal(n) })),
  ];

  const record = await runFinanceBacktestTrials({
    question:
      "Does concentrating the live trend rule's 8-instrument universe on its strongest N signals " +
      "beat the rule's own actual method (hold everything with a positive 12-month trend, " +
      "inverse-vol weighted)?",
    ruleId: "trend_risk_normalised_v1",
    dates,
    closesByInstrument: closes,
    trials,
    costModel: { turnoverCostBps: costBps, shortBorrowAnnualBps: 0 },
    evaluationStartIndex,
    caveats: [
      "Live-rule replica uses the rule's own annualisedVol/FINANCE_DAILY_VOLATILITY_LOOKBACK_CLOSES, " +
        "but is NOT the production code path; a divergence from live behavior is possible if " +
        "production has changed since this script was written (2026-12-04).",
      "8-instrument universe; small-N concentration variance is real and should not be read as " +
        "precise outperformance without the DSR/PBO verdict below.",
      "No dividends, financing, or borrow modeled beyond the declared turnover cost.",
      `costBps=${costBps} one-way turnover, matching the 2026-11-24 backtest note's assumption.`,
    ],
  });

  console.log("\n=== per-trial metrics ===");
  for (const trial of record.trials) {
    const m = trial.metric;
    console.log(
      `${trial.trialId.padEnd(36)} CAGR ${(m.cagr * 100).toFixed(2)}%  vol ${(m.volatility * 100).toFixed(2)}%  ` +
        `Sharpe ${m.sharpe.toFixed(2)}  maxDD ${(m.maxDrawdown * 100).toFixed(2)}%  turnover ${m.turnover.toFixed(1)}`,
    );
  }
  if (record.verdict) {
    console.log("\n=== multiple-testing verdict (across all trials above) ===");
    console.log(JSON.stringify(record.verdict, null, 2));
  }

  const directory = resolveFinanceStateDir().directory;
  const path = await appendFinanceBacktestRecord(directory, record);
  console.log(`\npersisted record: ${path}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
