/**
 * Read-only outcome summary for the most recent scheduled cycle.
 *
 * Answers the only question that matters after a run: did it place orders, did it
 * refuse them, and did anything close? It reads the recorded run log
 * (`daily-cycle-runs.jsonl`) and places nothing, writes nothing, and calls no venue.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-cycle-outcome.ts --dir state/finance [--mode day]
 *     [--date 2026-12-07] [--json]
 */

import fs from "node:fs/promises";
import path from "node:path";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index < 0) {
    return undefined;
  }
  const value = process.argv[index + 1];
  return value === undefined || value.startsWith("--") ? undefined : value;
}

const directory = path.resolve(argument("--dir") ?? "state/finance");
const mode = argument("--mode") ?? "day";
const date = argument("--date");
const asJson = process.argv.includes("--json");

type RunRecord = {
  runId?: string;
  firedAt?: string;
  etDate?: string;
  mode?: string;
  status?: string;
  ok?: boolean;
  durationMs?: number;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  execution?: {
    placementEnabled?: boolean;
    outcome?: string;
    reportedPlacements?: number | null;
    tradeIntentCount?: number | null;
    refusalCount?: number | null;
  };
};

const raw = await fs.readFile(path.join(directory, "daily-cycle-runs.jsonl"), "utf8");
const runs: RunRecord[] = [];
for (const line of raw.split("\n")) {
  if (!line.trim()) {
    continue;
  }
  try {
    runs.push(JSON.parse(line) as RunRecord);
  } catch {
    // A torn trailing line is not a run.
  }
}

const matching = runs.filter(
  (run) => run.mode === mode && (date === undefined || run.etDate === date),
);
const run = matching.at(-1);
if (run === undefined) {
  process.stdout.write(`no ${mode} run recorded${date === undefined ? "" : ` for ${date}`}\n`);
  process.exit(1);
}

let stdout: Record<string, unknown> = {};
if (typeof run.stdout === "string" && run.stdout.trim().length > 0) {
  try {
    stdout = JSON.parse(run.stdout) as Record<string, unknown>;
  } catch {
    stdout = {};
  }
}

const drift = Array.isArray(stdout.drift) ? (stdout.drift as Array<Record<string, unknown>>) : [];
const actions = drift.reduce<Record<string, number>>((counts, row) => {
  const action = typeof row.action === "string" ? row.action : "unknown";
  counts[action] = (counts[action] ?? 0) + 1;
  return counts;
}, {});
const actionable = drift
  .filter((row) => row.action === "buy" || row.action === "sell")
  .map((row) => ({
    instrument: String(row.instrument),
    action: String(row.action),
    notional: Number(row.notional ?? 0),
  }));
const refusals = Array.isArray(stdout.refusals) ? (stdout.refusals as string[]) : [];
const placed = Array.isArray(stdout.placed) ? (stdout.placed as unknown[]) : [];

const summary = {
  schemaVersion: "lcx_cycle_outcome_v1",
  boundary: "read_only_recorded_run_no_orders_no_state_change",
  runId: run.runId ?? null,
  etDate: run.etDate ?? null,
  mode: run.mode ?? null,
  firedAt: run.firedAt ?? null,
  status: run.status ?? null,
  ok: run.ok ?? null,
  durationMinutes: run.durationMs === undefined ? null : Math.round(run.durationMs / 6000) / 10,
  execution: run.execution ?? null,
  driftActions: actions,
  actionable: actionable.length,
  actionableNotional: Math.round(actionable.reduce((sum, row) => sum + row.notional, 0)),
  placed: placed.length,
  refusals,
  actionableRows: actionable,
};

if (asJson) {
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
} else {
  process.stdout.write(
    `${summary.etDate} ${summary.mode} ${summary.status} ` +
      `(${summary.durationMinutes ?? "?"} min, exit ${run.exitCode ?? "?"})\n`,
  );
  process.stdout.write(
    `drift: ${JSON.stringify(actions)} | actionable ${summary.actionable} ` +
      `(USD ${summary.actionableNotional.toLocaleString()}) | placed ${summary.placed}\n`,
  );
  for (const row of actionable) {
    process.stdout.write(
      `  ${row.action.toUpperCase().padEnd(4)} ${row.instrument} ${row.notional}\n`,
    );
  }
  if (refusals.length > 0) {
    process.stdout.write(`refusals (${refusals.length}):\n`);
    for (const refusal of refusals) {
      process.stdout.write(`  - ${refusal}\n`);
    }
  }
}
