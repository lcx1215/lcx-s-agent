#!/usr/bin/env node
/**
 * Backtest research desk CLI — run an objective x window x candidate search over LOCAL
 * bar-ledger data and persist a shortlist with full statistical verdicts.
 *
 * Why local data: the research desk must run with zero model balance and zero API quota.
 * The sina-us-eod-history origin already covers the 8-class ETF universe back to 2001/2016,
 * and is the same basis the daily rule's readiness uses. No network, no model call.
 *
 * The shortlist is a RECOMMENDATION with attached backtest records tagged by ruleId — it
 * does not declare or activate anything. The strategy-iteration gate consumes those records.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-backtest-lab.ts [--objectives cagr,sharpe,max_drawdown]
 *        [--from-date 2016-02-01] [--to-date YYYY-MM-DD] [--recent-years 3]
 *        [--top-n 1 --vol 0.26 --base-rule-id trend_risk_normalised_v2] [--cost-bps 10]
 *        [--json] [--apply-records]
 */
import fs from "node:fs/promises";
import path from "node:path";
import {
  alignFinanceBacktestCloses,
  appendFinanceBacktestRecord,
} from "../../src/agents/finance-backtest-engine.js";
import {
  BACKTEST_LAB_OBJECTIVES,
  planBacktestLabGrid,
  planDefaultWindows,
  runBacktestLab,
  type BacktestLabObjective,
  type BacktestLabReport,
} from "../../src/agents/finance-backtest-lab.js";
import { readFinanceBarLedger } from "../../src/agents/finance-bar-ledger.js";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";
import { TREND_BACKTEST_WARMUP_CLOSES } from "../../src/agents/finance-trend-backtest-signal.js";

const UNIVERSE = ["SPY", "QQQ", "IWM", "EFA", "EEM", "TLT", "GLD", "DBC"] as const;
const BAR_ORIGIN = "sina-us-eod-history";
const REPORTS_DIR = "backtest-lab";

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function parseObjectives(raw: string | undefined): readonly BacktestLabObjective[] {
  if (raw === undefined) {
    return BACKTEST_LAB_OBJECTIVES;
  }
  const valid = new Set<string>(BACKTEST_LAB_OBJECTIVES);
  const parsed = raw.split(",").map((value) => value.trim());
  if (parsed.length === 0 || parsed.some((value) => !valid.has(value))) {
    throw new Error(`--objectives must be a subset of ${BACKTEST_LAB_OBJECTIVES.join(",")}`);
  }
  return parsed as readonly BacktestLabObjective[];
}

function renderReport(report: BacktestLabReport): string {
  const lines = [
    `objective: ${report.objective}`,
    `windows: ${report.windows.map((window) => `${window.windowId}[${window.fromDate}..${window.toDate}]`).join(" ")}`,
    `data fingerprint: ${report.dataFingerprint.slice(0, 80)}...`,
    "",
    "candidate ranking (wins, mean objective, benchmark-beat windows, stat-clean):",
  ];
  const byId = new Map(report.candidates.map((candidate) => [candidate.candidateId, candidate]));
  for (const candidateId of report.ranked) {
    const candidate = byId.get(candidateId);
    if (!candidate) {
      continue;
    }
    const wins = candidate.perWindow.filter((cell) => cell.beatsBenchmark).length;
    const meanCagr =
      candidate.perWindow.reduce((sum, cell) => sum + cell.metric.cagr, 0) /
      Math.max(1, candidate.perWindow.length);
    lines.push(
      `  ${candidateId.padEnd(18)} robustBest=${candidate.robustBest} ` +
        `beatBench=${wins}/${candidate.perWindow.length} clean=${candidate.statisticallyClean} ` +
        `meanCAGR=${(meanCagr * 100).toFixed(2)}%`,
    );
  }
  lines.push(
    "",
    `shortlist: ${report.shortlist.length ? report.shortlist.join(", ") : "(none — no robust+clean candidate)"}`,
  );
  return lines.join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const objectives = parseObjectives(valueAfter(args, "--objectives"));
  const toDate = valueAfter(args, "--to-date") ?? new Date().toISOString().slice(0, 10);
  const fromDate = valueAfter(args, "--from-date") ?? "2016-02-01";
  const recentYears = Number(valueAfter(args, "--recent-years") ?? "3");
  const topN = Number(valueAfter(args, "--top-n") ?? "1");
  const volTarget = Number(valueAfter(args, "--vol") ?? "0.26");
  const baseRuleId = valueAfter(args, "--base-rule-id") ?? "trend_risk_normalised_v2";
  const costBps = Number(valueAfter(args, "--cost-bps") ?? "10");
  const json = args.includes("--json");
  const persistRecords = args.includes("--apply-records");

  if (
    !Number.isInteger(topN) ||
    topN < 1 ||
    !Number.isFinite(volTarget) ||
    volTarget <= 0 ||
    !Number.isFinite(costBps) ||
    costBps < 0
  ) {
    throw new Error("invalid --top-n / --vol / --cost-bps");
  }

  const { directory } = resolveFinanceStateDir();
  const ledger = await readFinanceBarLedger(directory, {
    instruments: [...UNIVERSE],
    source: { origin: BAR_ORIGIN },
  });
  const byInstrument = new Map<string, { date: string; close: number }[]>();
  // source filter above already restricts to BAR_ORIGIN; the parser rejects other bases.
  for (const bar of ledger.bars) {
    const list = byInstrument.get(bar.instrument) ?? [];
    list.push({ date: bar.date, close: bar.close });
    byInstrument.set(bar.instrument, list);
  }
  for (const instrument of UNIVERSE) {
    if (!byInstrument.has(instrument)) {
      throw new Error(`no ${BAR_ORIGIN} bars for ${instrument}`);
    }
  }
  const { dates, closes } = alignFinanceBacktestCloses(byInstrument);
  if (dates.length < TREND_BACKTEST_WARMUP_CLOSES + 60) {
    throw new Error(`insufficient aligned history: ${dates.length} bars`);
  }
  const windows = planDefaultWindows({ fromDate, toDate, recentYears });
  const grid = planBacktestLabGrid({
    currentTopN: topN,
    currentVolTarget: volTarget,
    baseRuleId,
    windows,
    objectives,
  });

  const reports: BacktestLabReport[] = [];
  let savedRecords = 0;
  for (const objective of objectives) {
    const { report, records } = await runBacktestLab({
      objective,
      grid,
      dates,
      closesByInstrument: closes,
      costModel: { turnoverCostBps: costBps, shortBorrowAnnualBps: 0 },
      evaluationStartIndex: Math.min(
        dates.length - 1,
        Math.max(
          TREND_BACKTEST_WARMUP_CLOSES,
          dates.findIndex((date) => date >= fromDate),
        ),
      ),
    });
    reports.push(report);
    if (persistRecords) {
      for (const record of records) {
        // Tag each candidate's record with its own ruleId so the activation gate can find it.
        for (const candidate of grid.candidates) {
          const tagged = record.trials.some((trial) => trial.trialId === candidate.candidateId);
          if (tagged) {
            // Each candidate needs its own recordId — otherwise repeated appends of one
            // recordId overwrite the same file and only the last ruleId survives.
            await appendFinanceBacktestRecord(directory, {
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
  }

  const bundle = {
    schemaVersion: "lcx_finance_backtest_lab_bundle_v1",
    generatedAt: new Date().toISOString(),
    universe: [...UNIVERSE],
    objectives,
    fromDate,
    toDate,
    costBps,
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
  const outDir = path.join(directory, REPORTS_DIR);
  await fs.mkdir(outDir, { recursive: true });
  const outPath = path.join(outDir, `lab-${new Date().toISOString().replace(/[:.]/gu, "-")}.json`);
  await fs.writeFile(outPath, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");

  if (json) {
    process.stdout.write(`${JSON.stringify(bundle, null, 2)}\n`);
  } else {
    for (const report of reports) {
      console.log(renderReport(report));
      console.log("");
    }
    console.log(`persisted lab bundle: ${outPath}`);
    console.log(`persisted backtest records: ${savedRecords}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
