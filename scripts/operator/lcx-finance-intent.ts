#!/usr/bin/env node --import tsx
/**
 * Queue an on-demand finance intent for the resident scheduler.
 *
 *   node --import tsx scripts/operator/lcx-finance-intent.ts \
 *     --dir state/finance --kind rebalance --reason "owner asked for the book to be back on target"
 *
 * The resident consumes it on its next tick (~60s), runs the deterministic drift lane with the
 * shared execution gate, and moves the file to `intents/consumed/` with the outcome. This is a
 * *request*, not an order: nothing here authorises a trade, and the gate still decides.
 */
import fs from "node:fs";
import path from "node:path";
import {
  enqueueFinanceIntent,
  readPendingFinanceIntent,
} from "../../src/agents/finance-intent-queue.js";

const USAGE =
  "Usage: node --import tsx scripts/operator/lcx-finance-intent.ts [--dir PATH] [--kind rebalance] " +
  "[--reason TEXT] [--by NAME] [--attempt N] [--list] [--json]";

function value(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index < 0 ? undefined : argv[index + 1];
}

const argv = process.argv.slice(2);
if (argv.includes("--help")) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}
const directory = path.resolve(
  value(argv, "--dir") ?? process.env.LCX_FINANCE_STATE_DIR ?? "state/finance",
);
const json = argv.includes("--json");

if (argv.includes("--list")) {
  const pending = readPendingFinanceIntent(directory);
  process.stdout.write(
    `${JSON.stringify(pending === undefined ? null : pending.intent, null, 2)}\n`,
  );
  process.exit(0);
}

const kind = value(argv, "--kind") ?? "rebalance";
if (kind !== "rebalance") {
  process.stderr.write(`unknown intent kind: ${kind}\n${USAGE}\n`);
  process.exit(2);
}
const attempt = Number(value(argv, "--attempt") ?? "2");
if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > 5) {
  process.stderr.write("--attempt must be an integer in [1,5]\n");
  process.exit(2);
}
if (!fs.existsSync(directory)) {
  process.stderr.write(`finance state directory not found: ${directory}\n`);
  process.exit(1);
}
const record = enqueueFinanceIntent(directory, {
  kind,
  reason: value(argv, "--reason") ?? "on-demand rebalance requested by the operator",
  requestedBy: value(argv, "--by") ?? "operator",
  authorizationAttempt: attempt,
});
process.stdout.write(
  json
    ? `${JSON.stringify(record, null, 2)}\n`
    : `queued finance intent ${record.intentId} (${record.kind})\n`,
);
