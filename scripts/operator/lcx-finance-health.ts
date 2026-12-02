// GATE (memory/finance-system-map.md section 7): read-only. Prints whether the resident
// scheduler's day/night cycles are actually succeeding, not just running. See
// finance-scheduler-health.ts for what counts as stale and why this script exists instead of a
// self-scheduled watchdog.
//
// Usage: node --import tsx scripts/operator/lcx-finance-health.ts --dir <state/finance>
// Exit code 0 = healthy, 1 = stale (print explains which mode and since when).
import { evaluateFinanceSchedulerHealth } from "../../src/agents/finance-scheduler-health.js";
import { readFinanceSchedulerState } from "../../src/agents/finance-scheduler-state.js";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";

function main(): void {
  const argv = process.argv.slice(2);
  const dirIndex = argv.indexOf("--dir");
  const directory = resolveFinanceStateDir({
    directory: dirIndex < 0 ? undefined : argv[dirIndex + 1],
  }).directory;
  const state = readFinanceSchedulerState(directory);
  const status = evaluateFinanceSchedulerHealth({ lastSucceeded: state.lastSucceeded });
  process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
  process.exitCode = status.ok ? 0 : 1;
}

main();
