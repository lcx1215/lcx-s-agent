/**
 * One order per instrument per day, enforced outside any single code path.
 *
 * Two schedulers running the same day is not a hypothetical here: this repo had
 * two daily cycles under construction at once, and if both had been scheduled
 * the same instrument would have been bought twice through two different routes
 * that each believed it was the only one. Neither would have seen the other's
 * order, and each would have reported success.
 *
 * So the guard lives outside both. It records what has been placed for an
 * instrument on a given UTC day, and refuses a second one. Any placement path
 * can call it; none is trusted to remember on its own.
 *
 * It is a guard, not a gate on correctness: it does not decide whether a trade
 * is wise, only whether this instrument has already been acted on today. And it
 * is deliberately dumb - append and read - so that a failure to record is
 * visible as a missing line rather than as a silent success.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { readFinancePositionLedger } from "./finance-position-ledger.js";
import { resolveFinanceStateDir } from "./finance-state-dir.js";

const PLACED_FILENAME = "placed-orders.jsonl";

export type PlacedRecord = Readonly<{
  instrument: string;
  day: string;
  receiptId: string;
  venue: string;
  placedAt: string;
  route: string;
}>;

/**
 * Resolved from the finance plane, not from the workspace default.
 *
 * This file used to be `<workspace>/state/finance/placed-orders.jsonl`, which is the same
 * path only while `LCX_FINANCE_STATE_DIR` is unset. The scheduler exports that variable
 * for every child, so a configured run recorded receipts under the configured root while
 * this guard read the workspace root — found nothing, and authorised a second order for
 * the same instrument and day. A guard that reads the wrong book is worse than no guard.
 */
async function placedFile(workspaceDir?: string): Promise<string> {
  return path.join(resolveFinanceStateDir({ workspaceDir }).directory, PLACED_FILENAME);
}

/**
 * Read the day guard's own record. It fails closed on purpose.
 *
 * A missing file is a fact ("nothing placed yet") and returns empty. Any other failure —
 * permissions, I/O, a corrupt line — means the guard cannot prove that nothing was
 * placed, and an empty list would read as permission to place a second order. The old
 * version swallowed every error into `[]`, so a transient read fault silently disabled
 * the duplicate-order guard for that call.
 */
export async function readPlaced(workspaceDir?: string): Promise<PlacedRecord[]> {
  let raw: string;
  try {
    raw = await fs.readFile(await placedFile(workspaceDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line, index) => {
      let row: PlacedRecord;
      try {
        row = JSON.parse(line) as PlacedRecord;
      } catch {
        throw new Error(
          `placed-order record ${index + 1} is not valid JSON; refusing to read the day guard as empty`,
        );
      }
      if (typeof row?.instrument !== "string" || typeof row.day !== "string") {
        throw new Error(`placed-order record ${index + 1} is not a usable record`);
      }
      return row;
    });
}

export async function placedToday(
  instrument: string,
  day: string,
  workspaceDir?: string,
): Promise<PlacedRecord | null> {
  const symbol = instrument.trim().toUpperCase();
  const all = await readPlaced(workspaceDir);
  return all.find((row) => row.instrument === symbol && row.day === day) ?? null;
}

/**
 * Refuse a second order for the same instrument on the same day.
 *
 * Returns ok:false with the existing record so the caller can say what it found
 * rather than just declining - "already placed by another route" is actionable,
 * "no" is not.
 */
export async function assertNotPlacedToday(params: {
  instrument: string;
  day: string;
  workspaceDir?: string;
  /**
   * The finance state directory, when the caller can prove the earlier order's outcome.
   *
   * The guard exists so a *possible* venue action is never replayed. That reason disappears
   * once the earlier order is proven terminal and fully filled: the book moved, and the
   * remaining distance to the declared target is a new decision about a new quantity, not a
   * replay of the old one. Without this, a deterministic rebalance could trade each symbol at
   * most once per day (2026-12-08: an on-demand rebalance was refused for SPY, QQQ, EEM, EFA
   * and IWM purely because the morning cycle had already touched each of them), which makes
   * "act at any time" mean "act once at 10:00".
   *
   * A partial fill, an open order, an unknown status or an unreadable receipt keeps the
   * refusal: replaying those is exactly what the guard is for.
   */
  settlementDirectory?: string;
}): Promise<{ ok: true } | { ok: false; existing: PlacedRecord }> {
  const existing = await placedToday(params.instrument, params.day, params.workspaceDir);
  if (!existing) {
    return { ok: true };
  }
  if (params.settlementDirectory !== undefined) {
    const settled = await priorPlacementIsTerminalFill(
      params.settlementDirectory,
      existing.receiptId,
    );
    if (settled) {
      return { ok: true };
    }
  }
  return { ok: false, existing };
}

/**
 * Whether a recorded receipt is a complete, terminal fill.
 *
 * Deliberately strict: the receipt must name the order, the fill must cover the ordered
 * quantity exactly, and the venue must have reported the order terminal. Anything else
 * (no receipt, partial, unknown) returns false so the guard keeps its refusal.
 */
export async function priorPlacementIsTerminalFill(
  directory: string,
  receiptId: string,
): Promise<boolean> {
  try {
    const { receipts } = await readFinancePositionLedger(directory);
    const receipt = receipts.find((row) => row.receiptId === receiptId);
    if (receipt === undefined) {
      return false;
    }
    const fill = receipt.fill;
    return (
      fill !== undefined &&
      fill.terminalOrderIdentity?.terminal === true &&
      fill.filledQuantity === receipt.quantity
    );
  } catch {
    return false;
  }
}

export async function markPlaced(params: {
  instrument: string;
  day: string;
  receiptId: string;
  venue: string;
  route: string;
  workspaceDir?: string;
}): Promise<PlacedRecord> {
  const record: PlacedRecord = {
    instrument: params.instrument.trim().toUpperCase(),
    day: params.day,
    receiptId: params.receiptId,
    venue: params.venue,
    route: params.route,
    placedAt: new Date().toISOString(),
  };
  const file = await placedFile(params.workspaceDir);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, JSON.stringify(record) + "\n");
  return record;
}
