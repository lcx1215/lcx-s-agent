#!/usr/bin/env node
import { collectFinanceBacktestCloses } from "../../src/agents/finance-backtest-engine.js";
/**
 * Diagnostic (2026-12-04): root-cause the CAGR mismatch between the 2026-12-03 concentration
 * backtest (live_rule_replica_all_positive_invvol: CAGR 4.88%) and the 2026-11-24 backtest note
 * (state/finance/backtest-2026-11-24-hedge-vs-shorts.json: long-only CAGR 10.87%) on what should
 * be nearly the same 8-instrument universe and method.
 *
 * This isolates DATA from STRATEGY LOGIC: for each instrument, compute the raw price total
 * return over the overlapping date range from TWO sources —
 *   (a) the existing local bar ledger, origin="sina-us-eod-history" (what the 2026-11-24 note
 *       says it used, straight from state/finance/bar-ledger_1.sqlite)
 *   (b) a fresh pull via createChinaReachableUsEodHistoryCollectionAdapter (what the 2026-12-03
 *       concentration backtest script used)
 * No strategy, no weighting, no cost model — just "what did $1 of this instrument turn into"
 * over the identical window for each source. If the two sources agree closely, the mismatch is
 * in the backtest logic, not the data; if they disagree, the mismatch is in the data/adjustment.
 *
 * Boundary: read-only diagnostic. No order, no account, no activation, no file written outside
 * the printed console report.
 */
import { readFinanceBarLedger } from "../../src/agents/finance-bar-ledger.js";
import { createChinaReachableUsEodHistoryCollectionAdapter } from "../../src/agents/finance-free-market-collection-adapters.js";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";

const UNIVERSE = ["SPY", "QQQ", "IWM", "EFA", "EEM", "TLT", "GLD", "DBC"] as const;
const SINA_ORIGIN = "sina-us-eod-history";

function totalReturn(first: number, last: number): number {
  return last / first - 1;
}

async function main(): Promise<void> {
  const directory = resolveFinanceStateDir().directory;
  const ledger = await readFinanceBarLedger(directory, {
    instruments: [...UNIVERSE],
    source: { origin: SINA_ORIGIN },
  });
  console.log(
    `local bar ledger: ${ledger.recordCount} records, ${ledger.bars.length} bars matching origin=${SINA_ORIGIN}`,
  );
  const byInstrumentLocal = new Map<string, { date: string; close: number }[]>();
  for (const bar of ledger.bars) {
    const list = byInstrumentLocal.get(bar.instrument) ?? [];
    list.push({ date: bar.date, close: bar.close });
    byInstrumentLocal.set(bar.instrument, list);
  }
  for (const list of byInstrumentLocal.values()) {
    list.sort((a, b) => a.date.localeCompare(b.date));
  }

  const adapters = [createChinaReachableUsEodHistoryCollectionAdapter()];
  const asOf = new Date().toISOString();
  const fromDate = "2016-02-01";
  const toDate = "2026-12-02";

  console.log(
    `\n${"instrument".padEnd(10)} ${"local(sina) range".padEnd(24)} ${"local TR".padEnd(10)} ` +
      `${"fresh(china-reachable) range".padEnd(30)} ${"fresh TR".padEnd(10)} agree?`,
  );
  for (const instrument of UNIVERSE) {
    const local = (byInstrumentLocal.get(instrument) ?? []).filter(
      (row) => row.date >= fromDate && row.date <= toDate,
    );
    const fresh = await collectFinanceBacktestCloses({
      instrument,
      fromDate,
      toDate,
      asOf,
      adapters,
      maxSources: 1,
    });
    const localTr = local.length >= 2 ? totalReturn(local[0].close, local.at(-1)!.close) : NaN;
    const freshTr = fresh.length >= 2 ? totalReturn(fresh[0].close, fresh.at(-1)!.close) : NaN;
    const localRange = local.length
      ? `${local[0].date}..${local.at(-1)!.date} (n=${local.length})`
      : "NO LOCAL DATA";
    const freshRange = fresh.length
      ? `${fresh[0].date}..${fresh.at(-1)!.date} (n=${fresh.length})`
      : "NO FRESH DATA";
    const agree =
      Number.isFinite(localTr) && Number.isFinite(freshTr)
        ? Math.abs(localTr - freshTr) < 0.05
          ? "yes"
          : `NO (diff ${((localTr - freshTr) * 100).toFixed(1)}pp)`
        : "n/a";
    console.log(
      `${instrument.padEnd(10)} ${localRange.padEnd(24)} ${Number.isFinite(localTr) ? (localTr * 100).toFixed(1) + "%" : "n/a"}`.padEnd(
        46,
      ) +
        ` ${freshRange.padEnd(30)} ${Number.isFinite(freshTr) ? (freshTr * 100).toFixed(1) + "%" : "n/a"} ${agree}`,
    );
    // Spot-check the first and last 3 overlapping dates so a close-value mismatch is visible
    // directly, not just inferred from the total-return gap.
    const freshByDate = new Map(fresh.map((row) => [row.date, row.close]));
    const overlapDates = local.map((row) => row.date).filter((date) => freshByDate.has(date));
    if (overlapDates.length > 0) {
      const sampleDates = [...overlapDates.slice(0, 2), ...overlapDates.slice(-2)];
      for (const date of sampleDates) {
        const localClose = local.find((row) => row.date === date)?.close;
        const freshClose = freshByDate.get(date);
        console.log(
          `    ${date}  local=${localClose?.toFixed(2)}  fresh=${freshClose?.toFixed(2)}  ` +
            `ratio=${localClose && freshClose ? (freshClose / localClose).toFixed(4) : "n/a"}`,
        );
      }
    } else {
      console.log("    (no overlapping dates between the two sources to spot-check)");
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
