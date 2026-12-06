/**
 * Per-rule x per-instrument realized P&L, built by joining execution receipts to the
 * intraday decision that produced them.
 *
 * The nightly reflection and the edge cohort are per-rule. With the capacity ceiling
 * raised, selection/rotation quality is the binding lever, which needs the finer
 * per-instrument view: under a given rule, which instrument actually made or lost money.
 * This operator only reads the position ledger and the intraday control ledger. It never
 * trades, never mutates a ledger, and writes only its own observable latest surface.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-finance-per-instrument-pnl.ts --json [--dir PATH]
 */

import fs from "node:fs";
import path from "node:path";
import {
  FINANCE_INTRADAY_CONTROL_LEDGER_FILENAME,
  financePositionLedgerPath,
} from "../../src/agents/finance-state-dir.js";
import { requireNodeSqlite } from "../../src/memory/sqlite.js";

const USAGE =
  "Usage: node --import tsx scripts/operator/lcx-finance-per-instrument-pnl.ts [--json] [--dir PATH]";
const LATEST_BASENAME = "per-instrument-pnl-latest.json";

/**
 * The ledger holds every venue's receipts in one table. This projection used to
 * read all of them, so an alpaca paper fill was attributed to the moomoo book's
 * per-instrument P&L (measured 2026-12-06: 203 receipts = 154 alpaca + 49 moomoo).
 * Default matches the active paper venue; callers may select another explicitly.
 */
export const PER_INSTRUMENT_PNL_DEFAULT_VENUE = "moomoo:paper";

type Options = Readonly<{ directory: string; json: boolean; help: boolean }>;

function parseArgs(argv: readonly string[]): Options {
  let directory = path.resolve(process.cwd(), "state", "finance");
  let json = false;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dir") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--dir requires a path");
      }
      directory = path.resolve(value);
      index += 1;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { directory, json, help };
}

type Decision = Readonly<{ signalId: string; rule: string | null; instrument: string | null }>;

function readDecisions(dbPath: string): Map<string, Decision> {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT body FROM finance_intraday_decisions ORDER BY sequence")
      .all() as Array<{ body: string }>;
    const decisions = new Map<string, Decision>();
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.body);
      } catch {
        continue;
      }
      const input = (parsed as { input?: Record<string, unknown> })?.input;
      const signalId = typeof input?.signalId === "string" ? input.signalId : undefined;
      if (!signalId) {
        continue;
      }
      decisions.set(signalId, {
        signalId,
        rule: typeof input?.strategyRule === "string" ? input.strategyRule : null,
        instrument: typeof input?.instrument === "string" ? input.instrument : null,
      });
    }
    return decisions;
  } finally {
    db.close();
  }
}

type Fill = Readonly<{
  rule: string;
  instrument: string;
  side: "buy" | "sell";
  quantity: number;
  price: number;
}>;

export function readFills(
  dbPath: string,
  decisions: Map<string, Decision>,
  venue: string = PER_INSTRUMENT_PNL_DEFAULT_VENUE,
): readonly Fill[] {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT body FROM finance_position_records WHERE kind = 'receipt' ORDER BY sequence")
      .all() as Array<{ body: string }>;
    const fills: Fill[] = [];
    for (const row of rows) {
      let record: unknown;
      try {
        record = JSON.parse(row.body);
      } catch {
        continue;
      }
      const receipt = (record as { body?: { receipt?: Record<string, unknown> } })?.body?.receipt;
      if (!receipt || receipt.venue !== venue) {
        continue;
      }
      const instrument = typeof receipt.instrument === "string" ? receipt.instrument : undefined;
      const side = receipt.side === "buy" || receipt.side === "sell" ? receipt.side : undefined;
      const fill = receipt.fill as { filledQuantity?: unknown; fillPrice?: unknown } | undefined;
      const quantity = Number(fill?.filledQuantity ?? receipt.quantity);
      const price = Number(fill?.fillPrice ?? receipt.referencePrice);
      if (!instrument || !side || !Number.isFinite(quantity) || !Number.isFinite(price)) {
        continue;
      }
      const decisionRef = receipt.decisionRef as { id?: unknown } | undefined;
      const signalId = typeof decisionRef?.id === "string" ? decisionRef.id : undefined;
      const rule = (signalId ? decisions.get(signalId)?.rule : null) ?? "unattributed";
      fills.push({ rule, instrument, side, quantity, price });
    }
    return fills;
  } finally {
    db.close();
  }
}

type Adjustment = Readonly<{ instrument: string; delta: number }>;

/**
 * Manual broker reconciliations move the book without a trade. They must be applied to
 * the net quantity, otherwise a position that was reconciled back to zero keeps reading
 * as a live orphan forever.
 */
export function readAdjustments(
  dbPath: string,
  venue: string = PER_INSTRUMENT_PNL_DEFAULT_VENUE,
): readonly Adjustment[] {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT body FROM finance_position_records WHERE kind = 'adjustment' ORDER BY sequence",
      )
      .all() as Array<{ body: string }>;
    const adjustments: Adjustment[] = [];
    for (const row of rows) {
      let record: unknown;
      try {
        record = JSON.parse(row.body);
      } catch {
        continue;
      }
      const adjustment = (record as { body?: { adjustment?: Record<string, unknown> } })?.body
        ?.adjustment;
      if (!adjustment || adjustment.venue !== venue) {
        continue;
      }
      const instrument =
        typeof adjustment.instrument === "string" ? adjustment.instrument : undefined;
      const delta = Number(adjustment.quantityDelta);
      if (!instrument || !Number.isFinite(delta)) {
        continue;
      }
      adjustments.push({ instrument, delta });
    }
    return adjustments;
  } finally {
    db.close();
  }
}

type Aggregate = {
  rule: string;
  instrument: string;
  fills: number;
  buyQty: number;
  sellQty: number;
  buyCash: number;
  sellCash: number;
};

function aggregate(fills: readonly Fill[]): Aggregate[] {
  const byKey = new Map<string, Aggregate>();
  for (const fill of fills) {
    const key = `${fill.rule}::${fill.instrument}`;
    const entry =
      byKey.get(key) ??
      ({
        rule: fill.rule,
        instrument: fill.instrument,
        fills: 0,
        buyQty: 0,
        sellQty: 0,
        buyCash: 0,
        sellCash: 0,
      } satisfies Aggregate);
    const cash = fill.quantity * fill.price;
    if (fill.side === "buy") {
      entry.buyQty += fill.quantity;
      entry.buyCash += cash;
    } else {
      entry.sellQty += fill.quantity;
      entry.sellCash += cash;
    }
    entry.fills += 1;
    byKey.set(key, entry);
  }
  return [...byKey.values()];
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const positionPath = financePositionLedgerPath(options.directory);
  const controlPath = path.join(options.directory, FINANCE_INTRADAY_CONTROL_LEDGER_FILENAME);
  if (!fs.existsSync(positionPath) || !fs.existsSync(controlPath)) {
    const receipt = {
      ok: false,
      boundary: "research_only",
      error: "ledger_missing",
      positionLedger: positionPath,
      intradayControlLedger: controlPath,
    };
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
    process.exitCode = 1;
    return;
  }

  const decisions = readDecisions(controlPath);
  const fills = readFills(positionPath, decisions);
  const adjustments = readAdjustments(positionPath);
  const rows = [
    ...aggregate(fills).map((entry) => {
      const netQty = entry.buyQty - entry.sellQty;
      const netCash = entry.sellCash - entry.buyCash;
      return {
        rule: entry.rule,
        instrument: entry.instrument,
        fills: entry.fills,
        netQty: round(netQty, 4),
        netCash: round(netCash, 2),
        closed: Math.abs(netQty) < 1e-6,
      };
    }),
    // Reconciliations carry no cash; they only move the quantity, so they cannot change
    // realized P&L, but they must appear in the net quantity the alignment surface reads.
    ...adjustments.map((adjustment) => ({
      rule: "manual_reconciliation",
      instrument: adjustment.instrument,
      fills: 0,
      netQty: round(adjustment.delta, 4),
      netCash: 0,
      closed: false,
    })),
  ];
  rows.sort((a, b) => a.netCash - b.netCash);

  const closed = rows.filter((row) => row.closed);
  const open = rows.filter((row) => !row.closed);
  const sum = (values: readonly number[]): number =>
    values.reduce((total, value) => total + value, 0);
  const attributed = fills.filter((fill) => fill.rule !== "unattributed").length;
  const receipt = {
    ok: true,
    boundary: "research_only",
    // Scope is part of the measurement, not metadata: the ledger holds every
    // venue's receipts, so a consumer must be able to tell which book these
    // numbers describe without inspecting the source code.
    venue: PER_INSTRUMENT_PNL_DEFAULT_VENUE,
    directory: options.directory,
    positionLedger: positionPath,
    intradayControlLedger: controlPath,
    receipts: fills.length,
    decisions: decisions.size,
    attributed,
    unattributed: fills.length - attributed,
    closedCount: closed.length,
    closedRealizedPnl: round(sum(closed.map((row) => row.netCash)), 2),
    openCount: open.length,
    rows,
    // Explicitly not a trading authority: this surface only reports what already settled.
    liveTouched: false,
    providerConfigTouched: false,
    protectedMemoryTouched: false,
  };

  const latestPath = path.join(options.directory, LATEST_BASENAME);
  try {
    fs.writeFileSync(latestPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  } catch (error) {
    // The stdout receipt is the primary surface; a failed latest write is named, not fatal.
    (receipt as { latestWriteError?: string }).latestWriteError = String(error).slice(0, 300);
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
    return;
  }
  process.stdout.write(
    `per-instrument P&L: ${rows.length} rule×instrument rows, ${closed.length} closed, ` +
      `realized ${receipt.closedRealizedPnl}, ${open.length} open\n`,
  );
  for (const row of rows.slice(0, 12)) {
    process.stdout.write(
      `${row.rule} ${row.instrument} fills=${row.fills} netQty=${row.netQty} netCash=${row.netCash}${row.closed ? " (closed)" : " (open)"}\n`,
    );
  }
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`per-instrument P&L failed: ${message}\n`);
  process.stdout.write(
    `${JSON.stringify({ ok: false, boundary: "research_only", error: message })}\n`,
  );
  process.exitCode = 1;
}
