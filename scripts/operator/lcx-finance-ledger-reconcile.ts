/**
 * Ledger reconcile (gated write): append one `manual_broker_reconciliation` adjustment.
 *
 * This is the deliberate write capability the resident harness may use to align the local
 * book with the broker. It is append-only (the ledger refuses update/delete), it only
 * accepts the `manual_broker_reconciliation` reason, it requires an evidence reference,
 * and it refuses any delta above `--max-delta` so a model cannot flatten an arbitrary
 * position in one call. It never places an order and never touches cash.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-finance-ledger-reconcile.ts --json \
 *     --instrument SYMBOL --delta N --evidence-ref REF --account-id ID \
 *     [--venue alpaca:paper] [--max-delta 1000] [--dir PATH]
 */

import path from "node:path";
import {
  appendFinancePositionAdjustment,
  checkCashReconciliation,
  readFinancePositionLedger,
} from "../../src/agents/finance-position-ledger.js";

const USAGE =
  "Usage: node --import tsx scripts/operator/lcx-finance-ledger-reconcile.ts --json " +
  "--instrument SYMBOL --delta N --evidence-ref REF --account-id ID " +
  "[--venue alpaca:paper] [--max-delta 1000] [--dir PATH]";

type Options = Readonly<{
  directory: string;
  json: boolean;
  help: boolean;
  instrument?: string;
  delta?: number;
  cashDelta?: number;
  evidenceRef?: string;
  accountId?: string;
  venue: string;
  maxDelta: number;
}>;

function parseArgs(argv: readonly string[]): Options {
  let directory = path.resolve(process.cwd(), "state", "finance");
  let json = false;
  let help = false;
  let instrument: string | undefined;
  let delta: number | undefined;
  let cashDelta: number | undefined;
  let evidenceRef: string | undefined;
  let accountId: string | undefined;
  let venue = "alpaca:paper";
  let maxDelta = 1000;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];
    if (arg === "--dir") {
      if (!value) {
        throw new Error("--dir requires a path");
      }
      directory = path.resolve(value);
      index += 1;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--instrument") {
      instrument = value;
      index += 1;
    } else if (arg === "--delta") {
      delta = Number(value);
      index += 1;
    } else if (arg === "--cash-delta") {
      cashDelta = Number(value);
      index += 1;
    } else if (arg === "--evidence-ref") {
      evidenceRef = value;
      index += 1;
    } else if (arg === "--account-id") {
      accountId = value;
      index += 1;
    } else if (arg === "--venue") {
      if (value) {
        venue = value;
      }
      index += 1;
    } else if (arg === "--max-delta") {
      maxDelta = Number(value);
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return {
    directory,
    json,
    help,
    instrument,
    delta,
    cashDelta,
    evidenceRef,
    accountId,
    venue,
    maxDelta,
  };
}

function fail(message: string, json: boolean): void {
  const receipt = { ok: false, boundary: "ledger_write", error: message };
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
  if (!json) {
    process.stderr.write(`ledger reconcile refused: ${message}\n`);
  }
  process.exitCode = 1;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const instrument = options.instrument?.trim().toUpperCase();
  if (!instrument) {
    fail("--instrument is required", options.json);
    return;
  }
  // Narrow once: `Number.isFinite` on a `number | undefined` proves nothing to the compiler,
  // so the guards below would leave every later use of the delta as possibly-undefined.
  const delta = options.delta;
  const maxDelta = options.maxDelta;
  if (
    delta === undefined ||
    !Number.isFinite(delta) ||
    (delta === 0 && options.cashDelta === undefined)
  ) {
    fail("--delta must be a nonzero finite number, or 0 only with --cash-delta", options.json);
    return;
  }
  if (maxDelta === undefined || !Number.isFinite(maxDelta) || maxDelta <= 0) {
    fail("--max-delta must be a positive finite number", options.json);
    return;
  }
  if (Math.abs(delta) > maxDelta) {
    fail(`|delta| ${Math.abs(delta)} exceeds --max-delta ${maxDelta}`, options.json);
    return;
  }
  const evidenceRef = options.evidenceRef?.trim();
  if (!evidenceRef) {
    fail("--evidence-ref is required", options.json);
    return;
  }
  const accountId = options.accountId?.trim();
  if (!accountId) {
    fail("--account-id is required", options.json);
    return;
  }

  // Cash reconciliation gate: a cashDelta must be grounded in the book's traded cash for this
  // instrument, or cite a broker cash-flow source when the instrument was never traded locally.
  // This is the write-side guard that stops a model from inventing a cash correction larger
  // than the instrument it is attached to.
  if (options.cashDelta !== undefined) {
    const ledger = await readFinancePositionLedger(options.directory);
    const tradedCash = ledger.receipts.reduce((sum, receipt) => {
      if (String(receipt.instrument).toUpperCase() !== instrument) {
        return sum;
      }
      const filled = Number(receipt.fill?.filledQuantity ?? 0);
      const price = Number(receipt.fill?.fillPrice ?? 0);
      if (!Number.isFinite(filled) || !Number.isFinite(price)) {
        return sum;
      }
      return sum + Math.abs(filled * price);
    }, 0);
    const check = checkCashReconciliation({
      tradedCash,
      cashDelta: options.cashDelta,
      evidenceRef,
    });
    if (!check.ok) {
      fail(check.reason, options.json);
      return;
    }
  }

  const recordedAt = new Date().toISOString();
  const adjustmentId = `manual-broker-reconciliation:${accountId}:${instrument}:${recordedAt}`;
  const append = await appendFinancePositionAdjustment(options.directory, {
    schemaVersion: "lcx_finance_position_adjustment_v1",
    adjustmentId,
    accountId,
    venue: options.venue,
    instrument,
    quantityDelta: delta,
    ...(options.cashDelta === undefined ? {} : { cashDelta: options.cashDelta }),
    reason: "manual_broker_reconciliation",
    evidenceRef,
    recordedAt,
  });

  const receipt = {
    ok: true,
    boundary: "ledger_write",
    directory: options.directory,
    appended: append.appended,
    adjustment: {
      adjustmentId,
      instrument,
      quantityDelta: delta,
      reason: "manual_broker_reconciliation",
      evidenceRef,
      recordedAt,
    },
    // Explicitly not a trading authority: this only corrects the local book's quantity.
    liveTouched: false,
    providerConfigTouched: false,
    protectedMemoryTouched: false,
  };
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`ledger reconcile failed: ${message}\n`);
  process.stdout.write(
    `${JSON.stringify({ ok: false, boundary: "ledger_write", error: message })}\n`,
  );
  process.exitCode = 1;
}
