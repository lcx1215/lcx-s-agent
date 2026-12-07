// GATE (memory/finance-system-map.md section 7): read-only. Prints whether the resident
// scheduler's day/night cycles are actually succeeding, not just running. See
// finance-scheduler-health.ts for what counts as stale and why this script exists instead of a
// self-scheduled watchdog.
//
// Usage: node --import tsx scripts/operator/lcx-finance-health.ts --dir <state/finance>
// Exit code 0 = healthy, 1 = stale (print explains which mode and since when).
import fs from "node:fs";
import path from "node:path";
import { evaluateFinanceSchedulerHealth } from "../../src/agents/finance-scheduler-health.js";
import { readFinanceSchedulerState } from "../../src/agents/finance-scheduler-state.js";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";

type RunRecord = {
  etDate?: string;
  mode?: string;
  researchFailure?: { failureClass?: string; enteredStage?: string };
};

/**
 * Research health is separate from trading health on purpose: a cycle can trade
 * successfully through the rule fallback while its research stage fails every day, and
 * "ok: true" then hides a dead half of the system. This reports the failure without
 * changing the trading verdict.
 */
function readResearchHealth(directory: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(directory, "daily-cycle-runs.jsonl"), "utf8");
  } catch {
    return { status: "unknown", reason: "run log unreadable" };
  }
  const days: RunRecord[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    try {
      const record = JSON.parse(line) as RunRecord;
      if (record.mode === "day") {
        days.push(record);
      }
    } catch {
      // A torn line is not a run.
    }
  }
  const recent = days.slice(-20);
  let consecutiveFailures = 0;
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    if (recent[index]?.researchFailure === undefined) {
      break;
    }
    consecutiveFailures += 1;
  }
  const latest = [...recent].toReversed().find((record) => record.researchFailure !== undefined);
  if (latest?.researchFailure === undefined) {
    return { status: "passing", consecutiveFailures: 0 };
  }
  return {
    status: "failing",
    consecutiveFailures,
    last: {
      etDate: latest.etDate ?? null,
      failureClass: latest.researchFailure.failureClass ?? null,
      enteredStage: latest.researchFailure.enteredStage ?? null,
    },
  };
}

function main(): void {
  const argv = process.argv.slice(2);
  const dirIndex = argv.indexOf("--dir");
  const directory = resolveFinanceStateDir({
    directory: dirIndex < 0 ? undefined : argv[dirIndex + 1],
  }).directory;
  const state = readFinanceSchedulerState(directory);
  const status = evaluateFinanceSchedulerHealth({ lastSucceeded: state.lastSucceeded });
  const research = readResearchHealth(directory);
  process.stdout.write(`${JSON.stringify({ ...status, research }, null, 2)}\n`);
  process.exitCode = status.ok ? 0 : 1;
}

main();
