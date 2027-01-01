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
 * The resident night stage calls the same `runBacktestLabSweep` owner.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-backtest-lab.ts [--objectives cagr,sharpe,max_drawdown]
 *        [--from-date 2016-02-01] [--to-date YYYY-MM-DD] [--recent-years 3]
 *        [--top-n 1 --vol 0.26 --base-rule-id trend_risk_normalised_v2] [--cost-bps 10]
 *        [--json] [--apply-records]
 */
import {
  BACKTEST_LAB_OBJECTIVES,
  DEFAULT_BACKTEST_PROFILES,
  resolveBacktestLabDefaults,
  runBacktestLabProfiles,
  runBacktestLabSweep,
  type BacktestLabObjective,
  type BacktestLabReport,
  type BacktestProfile,
} from "../../src/agents/finance-backtest-lab.js";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";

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
  const toDate = valueAfter(args, "--to-date");
  const fromDate = valueAfter(args, "--from-date");
  const recentYears = Number(valueAfter(args, "--recent-years") ?? "3");
  const costBps = Number(valueAfter(args, "--cost-bps") ?? "10");
  const json = args.includes("--json");
  const persistRecords = args.includes("--apply-records");
  const { directory } = resolveFinanceStateDir();
  // Centre the grid on the active declared rule instead of a hardcoded snapshot; explicit
  // flags still override.
  const ruleDefaults = await resolveBacktestLabDefaults(directory);
  const topN = Number(valueAfter(args, "--top-n") ?? String(ruleDefaults.topN));
  const volTarget = Number(valueAfter(args, "--vol") ?? String(ruleDefaults.volTarget));
  const baseRuleId = valueAfter(args, "--base-rule-id") ?? ruleDefaults.baseRuleId;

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

  const explicitProfile =
    fromDate !== undefined ||
    toDate !== undefined ||
    args.includes("--cost-bps") ||
    args.includes("--benchmark");
  if (explicitProfile) {
    const benchmarkArg = valueAfter(args, "--benchmark");
    const benchmarkTrialId =
      benchmarkArg === "equal_weight_buy_and_hold"
        ? "equal_weight_buy_and_hold"
        : "spy_buy_and_hold";
    const { bundle, reports, savedRecords, bundlePath } = await runBacktestLabSweep({
      directory,
      objectives,
      ...(fromDate === undefined ? {} : { fromDate }),
      ...(toDate === undefined ? {} : { toDate }),
      recentYears,
      topN,
      volTarget,
      baseRuleId,
      costBps,
      benchmarkTrialId,
      persistRecords,
      writeBundle: true,
    });
    if (json) {
      process.stdout.write(`${JSON.stringify(bundle, null, 2)}\n`);
    } else {
      for (const report of reports) {
        console.log(renderReport(report));
        console.log("");
      }
      console.log(`persisted lab bundle: ${bundlePath}`);
      console.log(`persisted backtest records: ${savedRecords}`);
    }
    return;
  }
  // No explicit profile: report every declared evidence basis side by side rather than
  // silently choosing one hardcoded window/cost/benchmark.
  const profiles: readonly BacktestProfile[] = DEFAULT_BACKTEST_PROFILES;
  const result = await runBacktestLabProfiles({
    directory,
    profiles,
    objectives,
    topN,
    volTarget,
    baseRuleId,
    persistRecords,
    writeBundle: true,
  });
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const item of result.profiles) {
      console.log(
        `=== profile: ${item.profile.profileId} (${item.profile.costBps}bps, ${item.profile.benchmarkTrialId}) ===`,
      );
      for (const report of item.reports) {
        console.log(renderReport(report));
        console.log("");
      }
      console.log(`persisted lab bundle: ${item.bundlePath}`);
    }
    console.log(`persisted backtest records: ${result.totalSavedRecords}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
