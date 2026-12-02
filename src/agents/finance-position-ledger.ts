/**
 * Position and gross price-PnL ledger derived from execution receipts.
 *
 * One domain, two halves:
 *
 * 1. `projectFinancePositions` — a pure projection. It reads receipts, it never writes one
 *    and it never places an order. It exists because a receipt stream alone cannot answer
 *    "what am I holding", and because `finance_live_execution_waterflow` ends at
 *    `execution_receipt` with nothing that accumulates across runs.
 * 2. The durable store below — an append-only, hash-chained SQLite ledger of execution
 *    receipts and marks. Positions are deliberately *not* persisted: they are re-derived
 *    from the stored stream on every read, so a stored position can never drift from the
 *    fills that produced it.
 *
 * Two honesty rules are enforced here rather than left to the caller:
 *
 * 1. A mark is required to state unrealized PnL. An instrument with no mark is reported in
 *    `instrumentsWithoutMark` and the total is `null` — never silently treated as zero.
 * 2. A mark without a usable timestamp is rejected into `rejectedMarks`. A price with no
 *    "as of" cannot be called current.
 *
 * Filled quantity and average cost are used, and shorts are handled with the same arithmetic
 * as longs. The price PnL basis is gross fill price only — a receipt carries no fee/commission
 * amount in its price — so `realizedPnl`/`unrealizedPnl` are price-only by design.
 *
 * Non-trade broker cash flows are modeled separately and surfaced beside the price basis, not
 * folded into it: when the caller supplies `cashFlows`, each flow is attributed per instrument
 * (or to the ledger total when it has none) and rolled into `netPnlAfterCashFlows`. The kinds
 * handled are `dividend` (net of withholding → cashIncome), `interest` (positive → cashIncome,
 * negative → financingCost), `financing` (borrow fee → financingCost, the defining short cost),
 * `fee` (commission → tradingCost), and `transfer` (capital, excluded from PnL). A flow with no
 * instrument is never dropped — it stays in the ledger totals — because silencing it is how a
 * dividend becomes unexplained cash drift.
 *
 * The store adds three properties the pure projection cannot have:
 *
 * - **Idempotent append.** Re-appending a receipt or a mark that is already recorded is a
 *   no-op. Double-counting a fill is the single most damaging failure mode for a position
 *   ledger, so the key is the receipt id and the mark's `(instrument, at)`, never a counter.
 * - **Conflict, not overwrite.** The same key with different content is refused instead of
 *   silently replacing the earlier record. An append-only ledger has no update path.
 * - **Tamper evidence.** Every record carries the hash of the previous record, and its own
 *   `ref` is the canonical hash of its content. A read re-verifies both.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import { z } from "zod";
import { applySqliteMigrations, type SqliteMigration } from "../memory/sqlite-migrations.js";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { LCX_ONTOLOGY_FINANCE_EXECUTION_AUTHORITIES } from "../shared/lcx-ontology.js";
import { readAlpacaCashActivity } from "./finance-alpaca-activity-contract.js";
import { caseflowFingerprint } from "./finance-caseflow.js";
import type { FinanceCashFlow } from "./finance-cash-reconciliation.js";
import type { FinanceExecutionReceipt } from "./finance-execution-adapter.js";
import {
  FINANCE_DECISION_REFERENCE_SOURCES,
  FINANCE_EXECUTION_RECEIPT_SCHEMA,
  financeExecutionResearchLineageSchema,
  financeExecutionTargetWeightAuthorizationSchema,
  fingerprintFinanceExecutionReceipts,
} from "./finance-execution-adapter.js";
import { financeContractMultiplier } from "./finance-instrument-contract.js";
import { financePositionLedgerPath } from "./finance-state-dir.js";

export const FINANCE_POSITION_LEDGER_SCHEMA = "lcx_finance_position_ledger_v2" as const;

export type FinancePositionMark = Readonly<{
  instrument: string;
  price: number;
  /** ISO datetime the mark belongs to. Required: an untimed price is not a mark. */
  at: string;
}>;

/**
 * A deliberate replacement for one recorded mark.
 *
 * Marks are keyed by `(instrument, at)`, so two sources disagreeing about the same instant
 * cannot both be stored — the append-only ledger refuses the second one. That refusal is
 * correct (a silent overwrite would erase which price was used), but without a correction
 * record it left a wrong mark with no path forward. This is that path: it names the price it
 * replaces, so a correction can never quietly override a price nobody reviewed.
 */
export type FinancePositionMarkCorrection = Readonly<{
  schemaVersion: "lcx_finance_mark_correction_v1";
  instrument: string;
  /** The mark instant being corrected. */
  at: string;
  /** The price this correction replaces; must be the mark currently in effect. */
  supersedesPrice: number;
  price: number;
  /** Who observed the corrected price (a source id, a venue, an operator). */
  source: string;
  reason: string;
  evidenceRef: string;
  recordedAt: string;
}>;

export type FinancePosition = Readonly<{
  instrument: string;
  /** Signed: positive is long, negative is short. */
  quantity: number;
  /** Volume-weighted average cost of the open quantity; 0 when flat. */
  averageCost: number;
  realizedPnl: number;
  markPrice?: number;
  markPriceAt?: string;
  /** Present only when a mark exists, or when the position is flat (then exactly 0). */
  unrealizedPnl?: number;
  /** Named reason `unrealizedPnl` is absent. Absence is stated, never zeroed. */
  unrealizedUnavailableReason?: string;
  /**
   * Net dividends and interest credited to this instrument, when the caller supplied the
   * broker's non-trade cash flows. Positive is income; a withholding tax reduces it.
   */
  cashIncome?: number;
  /** Borrow fee / margin interest charged for holding this instrument, as a positive cost. */
  financingCost?: number;
  /** Commissions and fees charged on this instrument, as a positive cost. */
  tradingCost?: number;
}>;

export type FinancePositionLedger = Readonly<{
  schemaVersion: typeof FINANCE_POSITION_LEDGER_SCHEMA;
  receiptFingerprint: string;
  receiptCount: number;
  /** Paper and venue fills are counted apart so a simulated ledger is never read as real. */
  paperFillCount: number;
  venueFillCount: number;
  /** Real account-maintenance fills whose historic entry cost is outside this receipt book. */
  unattributedMaintenanceReceiptIds?: readonly string[];
  maintenancePnlStatus?: "unknown_requires_broker_history";
  /**
   * Gross fill-price PnL only. `realizedPnl` and `unrealizedPnl` below are price PnL and never
   * include dividends, financing or commissions; those live in `cashIncome`/`financingCost`/
   * `tradingCost` so a reader can see which basis a number is on.
   */
  pnlBasis: "gross_fill_price_only";
  /** Present only when the caller supplied broker cash flows; states what was modelled. */
  cashFlowBasis?: "broker_activities";
  positions: readonly FinancePosition[];
  /** Instruments holding an open quantity but no usable mark. */
  instrumentsWithoutMark: readonly string[];
  /** Marks discarded for a missing timestamp or a non-positive price. */
  rejectedMarks: readonly string[];
  /** Marks whose recorded price was replaced by a reviewed correction. */
  markCorrections?: readonly {
    instrument: string;
    at: string;
    supersedesPrice: number;
    price: number;
    source: string;
    reason: string;
    evidenceRef: string;
  }[];
  /** Corrections that could not be applied, with the reason, keyed `SYMBOL@ISO:reason`. */
  rejectedMarkCorrections?: readonly string[];
  realizedPnl: number;
  /** `null` when any open position lacks a mark; a partial sum would overstate certainty. */
  unrealizedPnl: number | null;
  /** Ledger-wide net of the cash flows above. Present only with `cashFlowBasis`. */
  cashIncome?: number;
  financingCost?: number;
  tradingCost?: number;
  /** Deposits and withdrawals: capital moved, not performance. */
  capitalTransfers?: number;
  /**
   * Price PnL plus modelled cash flows. `null` when an open position has no mark, because a
   * total that silently omits unrealized PnL is not a net number. Excludes anything the
   * broker did not report as an activity — it is net of *recorded* costs, not of all costs.
   */
  netPnlAfterCashFlows?: number | null;
  /**
   * Realized price PnL plus recorded income minus recorded costs. Present even when open
   * positions have no mark: a closed book has a realized result whether or not anyone priced
   * it today, and forcing `null` there would hide a number that is fully determined.
   */
  realizedNetPnl?: number;
}>;

function normalizeInstrument(instrument: string): string {
  return instrument.trim().toUpperCase();
}

function round6(value: number): number {
  return Number(value.toFixed(6));
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

type MutablePosition = {
  instrument: string;
  quantity: number;
  averageCost: number;
  realizedPnl: number;
};

function applyFill(
  position: MutablePosition,
  signedQuantity: number,
  fillPrice: number,
  multiplier: number,
): void {
  const openQuantity = position.quantity;
  const closing =
    Math.sign(openQuantity) === Math.sign(signedQuantity)
      ? 0
      : Math.min(Math.abs(openQuantity), Math.abs(signedQuantity));

  if (closing > 0) {
    // Long closed by a sell gains when the fill is above cost; a short closed by a buy
    // gains when the fill is below cost. `sign(openQuantity)` carries both cases.
    position.realizedPnl +=
      closing * (fillPrice - position.averageCost) * Math.sign(openQuantity) * multiplier;
  }

  const nextQuantity = openQuantity + signedQuantity;
  const sameSide = Math.sign(nextQuantity) === Math.sign(openQuantity) && openQuantity !== 0;
  if (nextQuantity === 0) {
    position.averageCost = 0;
  } else if (closing > 0 && sameSide) {
    // Partial close: the remainder keeps its original cost basis. Re-weighting here would
    // silently move the cost of the still-open quantity to the closing fill's price.
  } else if (closing === 0 && sameSide) {
    // Genuinely adding to the position, so the average is re-weighted over the whole size.
    position.averageCost =
      (Math.abs(openQuantity) * position.averageCost + Math.abs(signedQuantity) * fillPrice) /
      (Math.abs(openQuantity) + Math.abs(signedQuantity));
  } else {
    // Opened from flat, or flipped sides: the new side starts at this fill's price.
    position.averageCost = fillPrice;
  }
  position.quantity = nextQuantity;
}

/**
 * Project receipts into positions. Ordering is by `recordedAt` then `receiptId`, so a
 * receipt set has exactly one projection regardless of the order it was collected in.
 *
 * `cashFlows` and `markCorrections` are optional so a caller that has neither gets exactly the
 * price-only projection it had before: the extra fields appear only when the extra input was
 * supplied, and an absent field never reads as "zero income".
 */
export function projectFinancePositions(params: {
  receipts: readonly FinanceExecutionReceipt[];
  marks?: readonly FinancePositionMark[];
  adjustments?: readonly FinancePositionAdjustment[];
  cashFlows?: readonly FinanceCashFlow[];
  markCorrections?: readonly FinancePositionMarkCorrection[];
}): FinancePositionLedger {
  const ordered = params.receipts.toSorted((left, right) =>
    left.recordedAt === right.recordedAt
      ? left.receiptId.localeCompare(right.receiptId)
      : left.recordedAt.localeCompare(right.recordedAt),
  );

  // Positions are scoped by account: a reconciliation adjustment for one account must never
  // touch another account's same-instrument position. Without this, an alpaca EFA short and a
  // moomoo EFA long collapse into one bucket and an alpaca "flatten short" adjustment flips the
  // combined quantity from negative to positive — either throwing here or manufacturing a phantom
  // position. Buckets are merged back per instrument only at output time.
  const accountScope = (accountId: string | undefined, venue: string | undefined) =>
    `${accountId ?? ""}|${venue ?? ""}`;
  const byAccountInstrument = new Map<string, MutablePosition>();
  let paperFillCount = 0;
  let venueFillCount = 0;
  const unattributedMaintenanceReceiptIds: string[] = [];

  for (const receipt of ordered) {
    if (receipt.decisionRef?.source === "account_position_maintenance") {
      // Attribution needs a venue adapter and a concrete account; the venue string is
      // not itself a safety property. Pinning it to `alpaca:paper` rejected a
      // `moomoo:live` maintenance sell that closes a pre-existing broker position —
      // exactly the ghost-position case this path exists to absorb. The reconciled
      // broker-history baseline (not the venue name) is what the fill consumes.
      if (
        receipt.side !== "sell" ||
        receipt.adapterKind !== "venue" ||
        !receipt.accountId?.trim()
      ) {
        throw new Error("invalid account position maintenance receipt");
      }
      // This sell consumes a reconciled broker-history baseline, not an LCX entry
      // lot. Count the actual fill without manufacturing a short or entry cost.
      venueFillCount += 1;
      unattributedMaintenanceReceiptIds.push(receipt.receiptId);
      continue;
    }
    const instrument = normalizeInstrument(receipt.instrument);
    const bucketKey = `${accountScope(receipt.accountId, receipt.venue)}|${instrument}`;
    const position = byAccountInstrument.get(bucketKey) ?? {
      instrument,
      quantity: 0,
      averageCost: 0,
      realizedPnl: 0,
    };
    // `quantity` is requested size. Position accounting must use what the adapter
    // actually reported as filled, especially when an order is only partly filled.
    const signedQuantity =
      receipt.side === "buy" ? receipt.fill.filledQuantity : -receipt.fill.filledQuantity;
    applyFill(
      position,
      signedQuantity,
      receipt.fill.fillPrice,
      financeContractMultiplier(instrument),
    );
    byAccountInstrument.set(bucketKey, position);
    if (receipt.adapterKind === "paper") {
      paperFillCount += 1;
    } else {
      venueFillCount += 1;
    }
  }

  // Reconciliation corrections run after every fill, so they describe the final broker-vs-ledger
  // gap rather than an intraday intermediate state. They never invent a price or a fill.
  const orderedAdjustments = (params.adjustments ?? []).toSorted((left, right) =>
    left.recordedAt === right.recordedAt
      ? left.adjustmentId.localeCompare(right.adjustmentId)
      : left.recordedAt.localeCompare(right.recordedAt),
  );
  for (const adjustment of orderedAdjustments) {
    const instrument = normalizeInstrument(adjustment.instrument);
    const bucketKey = `${accountScope(adjustment.accountId, adjustment.venue)}|${instrument}`;
    const position = byAccountInstrument.get(bucketKey) ?? {
      instrument,
      quantity: 0,
      averageCost: 0,
      realizedPnl: 0,
    };
    const next = position.quantity + adjustment.quantityDelta;
    // A correction may flatten a position but must not flip its sign; a sign flip would
    // manufacture the short this ledger explicitly refuses to invent.
    if ((next < 0 && position.quantity >= 0) || (next > 0 && position.quantity <= 0)) {
      throw new Error("position adjustment would flip the position sign");
    }
    position.quantity = Math.abs(next) < 1e-9 ? 0 : next;
    if (position.quantity === 0) {
      position.averageCost = 0;
    }
    byAccountInstrument.set(bucketKey, position);
  }

  // Merge per-account buckets back into one position per instrument. Quantity and realized PnL
  // add; average cost is weighted by absolute quantity (an opposite-side bucket does not get a
  // negative weight). A zero-net bucket is dropped so it cannot flip a survivor's average cost.
  const byInstrument = new Map<string, MutablePosition>();
  for (const bucket of byAccountInstrument.values()) {
    const merged = byInstrument.get(bucket.instrument);
    if (!merged) {
      byInstrument.set(bucket.instrument, { ...bucket });
      continue;
    }
    merged.realizedPnl += bucket.realizedPnl;
    const combined = merged.quantity + bucket.quantity;
    if (combined !== 0 && bucket.quantity !== 0) {
      const w1 = Math.abs(merged.quantity);
      const w2 = Math.abs(bucket.quantity);
      merged.averageCost = (merged.averageCost * w1 + bucket.averageCost * w2) / (w1 + w2);
    }
    merged.quantity = combined;
    if (combined === 0) {
      merged.averageCost = 0;
    }
    byInstrument.set(bucket.instrument, merged);
  }

  const marks = new Map<string, FinancePositionMark>();
  const rejectedMarks: string[] = [];
  for (const mark of params.marks ?? []) {
    const instrument = normalizeInstrument(mark.instrument);
    if (instrument.length === 0 || !isPositiveFinite(mark.price) || mark.at.trim().length === 0) {
      rejectedMarks.push(mark.instrument);
      continue;
    }
    marks.set(instrument, { instrument, price: mark.price, at: mark.at });
  }

  // Corrections run after every mark is in place, in the order they were recorded, so a chain
  // of corrections resolves to its last reviewed price. Each one must name the price it
  // replaces: applying a correction whose `supersedesPrice` is not the price in effect would
  // override a number nobody looked at, which is the failure this record type exists to avoid.
  const appliedCorrections: NonNullable<FinancePositionLedger["markCorrections"]>[number][] = [];
  const rejectedMarkCorrections: string[] = [];
  const orderedCorrections = (params.markCorrections ?? []).toSorted((left, right) =>
    left.recordedAt === right.recordedAt
      ? `${left.instrument}@${left.at}`.localeCompare(`${right.instrument}@${right.at}`)
      : left.recordedAt.localeCompare(right.recordedAt),
  );
  for (const correction of orderedCorrections) {
    const instrument = normalizeInstrument(correction.instrument);
    const key = `${instrument}@${correction.at}`;
    if (!isPositiveFinite(correction.price) || !isPositiveFinite(correction.supersedesPrice)) {
      rejectedMarkCorrections.push(`${key}:non_positive_price`);
      continue;
    }
    const current = marks.get(instrument);
    if (current === undefined || current.at !== correction.at) {
      // The base mark is absent or belongs to a different instant. A correction is not a
      // price observation, so it cannot create the mark it corrects.
      rejectedMarkCorrections.push(`${key}:no_mark_at_that_instant`);
      continue;
    }
    if (Math.abs(current.price - correction.price) < 1e-9) {
      // Already in effect: a replayed correction is a no-op, never a second application.
      continue;
    }
    if (Math.abs(current.price - correction.supersedesPrice) > 1e-9) {
      rejectedMarkCorrections.push(
        `${key}:supersedes_mismatch(current=${current.price},supersedes=${correction.supersedesPrice})`,
      );
      continue;
    }
    marks.set(instrument, { instrument, price: correction.price, at: correction.at });
    appliedCorrections.push({
      instrument,
      at: correction.at,
      supersedesPrice: correction.supersedesPrice,
      price: correction.price,
      source: correction.source,
      reason: correction.reason,
      evidenceRef: correction.evidenceRef,
    });
  }

  // Non-trade cash the broker reported, attributed to the instrument it belongs to. A flow
  // with no instrument (margin interest, an account fee, a transfer) is still counted in the
  // ledger totals, because dropping it is how a dividend becomes an unexplained cash drift.
  type CashTotals = { cashIncome: number; financingCost: number; tradingCost: number };
  const cashByInstrument = new Map<string, CashTotals>();
  const ledgerCash: CashTotals & { capitalTransfers: number } = {
    cashIncome: 0,
    financingCost: 0,
    tradingCost: 0,
    capitalTransfers: 0,
  };
  const cashFlowsProvided = params.cashFlows !== undefined;
  for (const flow of params.cashFlows ?? []) {
    const amount = Number(flow.amount);
    if (!Number.isFinite(amount) || amount === 0) {
      continue;
    }
    const instrument =
      flow.instrument === undefined ? undefined : normalizeInstrument(flow.instrument);
    const totals =
      instrument === undefined
        ? ledgerCash
        : (cashByInstrument.get(instrument) ?? {
            cashIncome: 0,
            financingCost: 0,
            tradingCost: 0,
          });
    switch (flow.kind) {
      case "dividend":
        // Net of withholding: a negative dividend reduces income rather than becoming a cost.
        totals.cashIncome += amount;
        break;
      case "interest":
        // A positive interest credit is income; a negative one is margin interest charged.
        if (amount > 0) {
          totals.cashIncome += amount;
        } else {
          totals.financingCost += -amount;
        }
        break;
      case "financing":
        // Borrow fee / financing charge. A credit (rebate) reduces the cost instead of
        // inflating income, so the two sides cannot be summed into a flattering total.
        totals.financingCost += -amount;
        break;
      case "fee":
        totals.tradingCost += -amount;
        break;
      case "transfer":
        // Capital moved in or out; it is not performance and never touches PnL.
        ledgerCash.capitalTransfers += amount;
        break;
    }
    if (instrument !== undefined) {
      cashByInstrument.set(instrument, totals);
    }
  }

  const positions: FinancePosition[] = [];
  const instrumentsWithoutMark: string[] = [];
  let realizedPnl = 0;
  let unrealizedPnl: number | null = 0;

  for (const position of byInstrument.values()) {
    realizedPnl += position.realizedPnl;
    const mark = marks.get(position.instrument);
    const instrumentCash = cashByInstrument.get(position.instrument);
    const cashFields = instrumentCash
      ? {
          ...(Math.abs(instrumentCash.cashIncome) > 1e-9
            ? { cashIncome: round6(instrumentCash.cashIncome) }
            : {}),
          ...(Math.abs(instrumentCash.financingCost) > 1e-9
            ? { financingCost: round6(instrumentCash.financingCost) }
            : {}),
          ...(Math.abs(instrumentCash.tradingCost) > 1e-9
            ? { tradingCost: round6(instrumentCash.tradingCost) }
            : {}),
        }
      : {};
    if (position.quantity === 0) {
      positions.push({
        instrument: position.instrument,
        quantity: 0,
        averageCost: 0,
        realizedPnl: round6(position.realizedPnl),
        unrealizedPnl: 0,
        ...cashFields,
      });
      continue;
    }
    if (mark === undefined) {
      instrumentsWithoutMark.push(position.instrument);
      unrealizedPnl = null;
      positions.push({
        instrument: position.instrument,
        quantity: round6(position.quantity),
        averageCost: round6(position.averageCost),
        realizedPnl: round6(position.realizedPnl),
        unrealizedUnavailableReason: "mark_required_for_unrealized_pnl",
        ...cashFields,
      });
      continue;
    }
    // Not rejected for predating the fill, and deliberately so: a run that trades at a historical
    // close records `filledAt` as the moment it placed the order, which is later than the close
    // the price belongs to. Rejecting a mark older than the fill would therefore refuse the very
    // price the position was opened at. The live book has both shapes — see the capability map
    // under the 2026-09-21 audit, where the one non-zero unrealized PnL came from a mark written
    // the day before its fill by hand, and the same rule that would have caught it also catches
    // every ordinary mark-to-close.
    const multiplier = financeContractMultiplier(position.instrument);
    const positionUnrealized = (mark.price - position.averageCost) * position.quantity * multiplier;
    if (unrealizedPnl !== null) {
      unrealizedPnl += positionUnrealized;
    }
    positions.push({
      instrument: position.instrument,
      quantity: round6(position.quantity),
      averageCost: round6(position.averageCost),
      realizedPnl: round6(position.realizedPnl),
      markPrice: mark.price,
      markPriceAt: mark.at,
      unrealizedPnl: round6(positionUnrealized),
      ...cashFields,
    });
  }

  // A per-instrument flow can belong to an instrument that never traded in this book (a
  // dividend on inventory held before the receipt window). Reporting the total without the
  // positions would hide it; it stays in the ledger totals, which are not per-position sums.
  const totalCash = {
    cashIncome: round6(
      ledgerCash.cashIncome + [...cashByInstrument.values()].reduce((s, v) => s + v.cashIncome, 0),
    ),
    financingCost: round6(
      ledgerCash.financingCost +
        [...cashByInstrument.values()].reduce((s, v) => s + v.financingCost, 0),
    ),
    tradingCost: round6(
      ledgerCash.tradingCost +
        [...cashByInstrument.values()].reduce((s, v) => s + v.tradingCost, 0),
    ),
  };
  const netPnlAfterCashFlows =
    unrealizedPnl === null
      ? null
      : round6(
          realizedPnl +
            unrealizedPnl +
            totalCash.cashIncome -
            totalCash.financingCost -
            totalCash.tradingCost,
        );
  const realizedNetPnl = round6(
    realizedPnl + totalCash.cashIncome - totalCash.financingCost - totalCash.tradingCost,
  );

  return Object.freeze({
    schemaVersion: FINANCE_POSITION_LEDGER_SCHEMA,
    receiptFingerprint: fingerprintFinanceExecutionReceipts(ordered),
    receiptCount: ordered.length,
    paperFillCount,
    venueFillCount,
    ...(unattributedMaintenanceReceiptIds.length
      ? {
          unattributedMaintenanceReceiptIds: Object.freeze(unattributedMaintenanceReceiptIds),
          maintenancePnlStatus: "unknown_requires_broker_history" as const,
        }
      : {}),
    pnlBasis: "gross_fill_price_only",
    ...(cashFlowsProvided
      ? {
          cashFlowBasis: "broker_activities" as const,
          cashIncome: totalCash.cashIncome,
          financingCost: totalCash.financingCost,
          tradingCost: totalCash.tradingCost,
          capitalTransfers: round6(ledgerCash.capitalTransfers),
          netPnlAfterCashFlows,
          realizedNetPnl,
        }
      : {}),
    positions: Object.freeze(positions),
    instrumentsWithoutMark: Object.freeze(instrumentsWithoutMark),
    rejectedMarks: Object.freeze(rejectedMarks),
    ...(appliedCorrections.length > 0
      ? { markCorrections: Object.freeze(appliedCorrections.map((item) => Object.freeze(item))) }
      : {}),
    ...(rejectedMarkCorrections.length > 0
      ? { rejectedMarkCorrections: Object.freeze(rejectedMarkCorrections) }
      : {}),
    realizedPnl: round6(realizedPnl),
    unrealizedPnl: unrealizedPnl === null ? null : round6(unrealizedPnl),
  });
}

/* -------------------------------------------------------------------------- */
/* Durable store                                                              */
/* -------------------------------------------------------------------------- */

export const FINANCE_POSITION_RECORD_SCHEMA = "lcx_finance_position_record_v1" as const;

const Text = z.string().trim().min(1);
const Hash = z.string().regex(/^[a-f0-9]{64}$/u);

const FinancePositionMarkRecordSchema = z
  .object({
    instrument: Text,
    price: z.number().finite().positive(),
    at: z.string().datetime(),
  })
  .strict();

const FinanceExecutionReceiptRecordSchema = z
  .object({
    schemaVersion: z.literal(FINANCE_EXECUTION_RECEIPT_SCHEMA),
    receiptId: Text,
    accountId: Text.optional(),
    intentId: Text,
    decisionRef: z
      .object({
        source: z.enum(FINANCE_DECISION_REFERENCE_SOURCES),
        id: Text,
      })
      .strict()
      .optional(),
    researchLineage: financeExecutionResearchLineageSchema.optional(),
    targetWeightAuthorization: financeExecutionTargetWeightAuthorizationSchema.optional(),
    runAuthorizationId: z.string(),
    adapterId: Text,
    adapterKind: z.enum(["paper", "venue"]),
    venue: Text,
    instrument: Text,
    side: z.enum(["buy", "sell"]),
    orderType: z.enum(["market", "limit"]),
    quantity: z.number().finite().positive(),
    limitPrice: z.number().finite().positive().optional(),
    referencePrice: z.number().finite().positive(),
    referencePriceAt: z.string().datetime(),
    notional: z.number().finite(),
    fill: z
      .object({
        filledQuantity: z.number().finite().positive(),
        fillPrice: z.number().finite().positive(),
        filledAt: z.string().datetime(),
        venueRef: Text,
        terminalOrderIdentity: z
          .object({ orderId: Text, terminal: z.literal(true) })
          .strict()
          .optional(),
        protectionOrder: z
          .object({
            orderId: Text,
            clientOrderId: Text,
            side: z.literal("sell"),
            orderType: z.enum(["stop", "stop_limit"]),
            quantity: z.number().finite().positive(),
            timeInForce: z.enum(["gtc", "day"]),
            stopPrice: z.number().finite().positive(),
            limitPrice: z.number().finite().positive().optional(),
            status: Text,
            venueRef: Text,
          })
          .strict()
          .optional(),
      })
      .strict(),
    executionAuthority: z.enum([...LCX_ONTOLOGY_FINANCE_EXECUTION_AUTHORITIES]),
    recordedAt: z.string().datetime(),
  })
  .strict();

/**
 * A deliberate, auditable quantity correction when the broker no longer holds inventory the
 * ledger still carries (for example a manual liquidation the system never saw). It records a
 * delta and its evidence, not a fill: no venue reference, no price, no invented realized PnL.
 */
const FinancePositionAdjustmentRecordSchema = z
  .object({
    schemaVersion: z.literal("lcx_finance_position_adjustment_v1"),
    adjustmentId: Text,
    accountId: Text,
    venue: Text,
    instrument: Text,
    quantityDelta: z.number().finite(),
    // Optional cash correction recorded alongside the quantity correction. The ledger's
    // projection is quantity-only, so this is carried for the reconciliation-gap surface
    // (which subtracts it from the unrecorded drift) rather than applied to a cash balance
    // the ledger does not own. A cash-only reconciliation leaves `quantityDelta` at 0 and
    // carries `cashDelta`; a reconciliation must change quantity or record a nonzero cash
    // correction, never both-zero.
    cashDelta: z.number().finite().optional(),
    reason: z.literal("manual_broker_reconciliation"),
    evidenceRef: Text,
    recordedAt: z.string().datetime(),
  })
  .strict()
  .superRefine((record, ctx) => {
    if (record.quantityDelta === 0 && (record.cashDelta === undefined || record.cashDelta === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "adjustment must change quantity or record a nonzero cashDelta",
      });
    }
  });
export type FinancePositionAdjustment = z.infer<typeof FinancePositionAdjustmentRecordSchema>;

/**
 * A recorded replacement for one mark. Keyed by `(instrument, at, supersedesPrice)` rather
 * than by `(instrument, at)`: the same mark instant can be corrected more than once, and each
 * correction supersedes a specific price. Keying only on the instant would make the second
 * correction collide with the first and leave the ledger with no way to move past a wrong
 * correction — the same defect the quantity adjustment id had when it named only its target.
 */
const FinancePositionMarkCorrectionRecordSchema = z
  .object({
    schemaVersion: z.literal("lcx_finance_mark_correction_v1"),
    instrument: Text,
    at: z.string().datetime(),
    supersedesPrice: z.number().finite().positive(),
    price: z.number().finite().positive(),
    source: Text,
    reason: Text,
    evidenceRef: Text,
    recordedAt: z.string().datetime(),
  })
  .strict()
  .superRefine((record, ctx) => {
    if (Math.abs(record.price - record.supersedesPrice) < 1e-9) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "a mark correction must change the price",
      });
    }
  });

/**
 * Guard for a cash reconciliation write. A `cashDelta` on an instrument with real local
 * trading must stay within a multiple of that instrument's traded cash, or it is a number
 * the model cannot have grounded in the book. An instrument with no local trading (an
 * account-level or synthetic correction) has no traded cash to bound against, so it must
 * instead cite a broker cash-flow source in its evidence reference.
 */
export const CASH_DELTA_TOLERANCE = 2;

export type CashReconciliationCheck = { ok: true } | { ok: false; reason: string };

export function checkCashReconciliation(params: {
  tradedCash: number;
  cashDelta: number;
  evidenceRef: string;
}): CashReconciliationCheck {
  const { tradedCash, cashDelta, evidenceRef } = params;
  if (tradedCash > 0 && Math.abs(cashDelta) > tradedCash * CASH_DELTA_TOLERANCE) {
    return {
      ok: false,
      reason:
        `--cash-delta ${cashDelta} exceeds ${CASH_DELTA_TOLERANCE}x the instrument's traded cash ` +
        `${tradedCash.toFixed(2)}; it is not grounded in the book`,
    };
  }
  if (tradedCash === 0) {
    const evidence = evidenceRef.toLowerCase();
    if (!/(broker|cash|alpaca|interactive|ibkr|tda|schwab|snap|moomoo)/.test(evidence)) {
      return {
        ok: false,
        reason:
          "--cash-delta on an instrument with no local trading requires a broker cash-flow evidence-ref",
      };
    }
  }
  return { ok: true };
}

/**
 * The record body. `kind` doubles as the SQL discriminator. Receipts and marks carry what was
 * filled and what it was worth later; an adjustment carries a reconciliation correction.
 */
const FinancePositionRecordBodySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("receipt"), receipt: FinanceExecutionReceiptRecordSchema }).strict(),
  z.object({ kind: z.literal("mark"), mark: FinancePositionMarkRecordSchema }).strict(),
  z
    .object({ kind: z.literal("adjustment"), adjustment: FinancePositionAdjustmentRecordSchema })
    .strict(),
  z
    .object({
      kind: z.literal("mark_correction"),
      markCorrection: FinancePositionMarkCorrectionRecordSchema,
    })
    .strict(),
]);

export type FinancePositionRecordBody = z.infer<typeof FinancePositionRecordBodySchema>;

const StoredRecordSchema = z
  .object({
    schemaVersion: z.literal(FINANCE_POSITION_RECORD_SCHEMA),
    recordKey: Text,
    sequence: z.number().int().positive(),
    previousRef: Hash.nullable(),
    recordedAt: z.string().datetime(),
    body: FinancePositionRecordBodySchema,
  })
  .strict();

export type FinancePositionRecord = z.infer<typeof StoredRecordSchema> & { ref: string };

export type FinancePositionRecordAppend = Readonly<{
  record: FinancePositionRecord;
  /** `false` when an identical record was already present, so a caller can spot a replay. */
  appended: boolean;
}>;

export type FinancePositionRecordsRead = Readonly<{
  records: readonly FinancePositionRecord[];
  receipts: readonly FinanceExecutionReceipt[];
  marks: readonly FinancePositionMark[];
  adjustments: readonly FinancePositionAdjustment[];
  markCorrections: readonly FinancePositionMarkCorrection[];
  /** `ref` of the newest record, i.e. the chain head at read time. `null` for an empty ledger. */
  headRef: string | null;
}>;

export type FinancePositionLedgerRead = Readonly<{
  ledger: FinancePositionLedger;
  /**
   * The exact stream `ledger` was derived from, after the `asOf` filter was applied.
   *
   * A downstream projection (a behaviour profile, a second metric) must describe the same
   * stream the positions beside it came from. Re-deriving the filter at each call site would
   * mean two copies of the `asOf` rule that can drift apart, so the read reports what it used.
   */
  receipts: readonly FinanceExecutionReceipt[];
  marks: readonly FinancePositionMark[];
  adjustments: readonly FinancePositionAdjustment[];
  markCorrections: readonly FinancePositionMarkCorrection[];
  recordCount: number;
  receiptRecordCount: number;
  markRecordCount: number;
  adjustmentRecordCount: number;
  markCorrectionRecordCount: number;
  headRef: string | null;
}>;

/**
 * The ledger file is generation-suffixed (`position-ledger_1.sqlite`). `finance-state-dir.ts`
 * owns that name so the writers and the agent-side readers cannot disagree about it.
 */
const databasePath = financePositionLedgerPath;

const POSITION_LEDGER_MIGRATION_LEDGER = "finance_position_migrations";
const POSITION_LEDGER_MIGRATIONS: readonly SqliteMigration[] = [
  // Raw history has its own chain: old receipt/mark readers remain compatible.

  {
    version: 1,
    description: "append-only execution receipt and mark ledger",
    sql: `
      CREATE TABLE IF NOT EXISTS finance_position_records (
        kind TEXT NOT NULL, record_key TEXT NOT NULL, sequence INTEGER NOT NULL,
        ref TEXT NOT NULL UNIQUE, body TEXT NOT NULL,
        PRIMARY KEY(kind,record_key), UNIQUE(sequence)
      );
      CREATE TRIGGER IF NOT EXISTS finance_position_no_update BEFORE UPDATE ON finance_position_records BEGIN SELECT RAISE(ABORT,'position records are append-only'); END;
      CREATE TRIGGER IF NOT EXISTS finance_position_no_delete BEFORE DELETE ON finance_position_records BEGIN SELECT RAISE(ABORT,'position records are append-only'); END;
    `,
  },
  {
    version: 2,
    description: "projection watermarks",
    sql: `
      CREATE TABLE IF NOT EXISTS finance_position_projection_state (
        projection TEXT PRIMARY KEY, sequence INTEGER NOT NULL,
        ref TEXT, updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 3,
    description: "account scoped raw broker history, separate from position projection",
    sql: `CREATE TABLE IF NOT EXISTS finance_broker_history (
      sequence INTEGER PRIMARY KEY, ref TEXT NOT NULL UNIQUE, body TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS finance_broker_history_no_update BEFORE UPDATE ON finance_broker_history BEGIN SELECT RAISE(ABORT,'broker history is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS finance_broker_history_no_delete BEFORE DELETE ON finance_broker_history BEGIN SELECT RAISE(ABORT,'broker history is append-only'); END;`,
  },
];

type PositionDatabase = InstanceType<ReturnType<typeof requireNodeSqlite>["DatabaseSync"]>;

/**
 * Read every record and re-verify the chain. A row whose stored `ref` no longer matches its
 * body, or whose sequence or back-link is off, is a hard error rather than a silent skip.
 */
function decodePositionRow(row: {
  ref?: unknown;
  body?: unknown;
  sequence?: unknown;
  kind?: unknown;
  record_key?: unknown;
}): FinancePositionRecord {
  if (typeof row.body !== "string" || typeof row.ref !== "string") {
    throw new Error("invalid position record");
  }
  const raw: unknown = JSON.parse(row.body);
  if (caseflowFingerprint(raw) !== row.ref) {
    throw new Error("position record integrity mismatch");
  }
  const record = StoredRecordSchema.parse(raw);
  if (
    record.sequence !== row.sequence ||
    record.body.kind !== row.kind ||
    record.recordKey !== row.record_key
  ) {
    throw new Error("position record index binding mismatch");
  }
  return { ...record, ref: row.ref };
}

function* readVerifiedPositionRecords(db: PositionDatabase) {
  let previousRef: string | null = null;
  let sequence = 0;
  for (const row of db
    .prepare(
      "SELECT ref,body,sequence,kind,record_key FROM finance_position_records ORDER BY sequence",
    )
    .iterate()) {
    const record = decodePositionRow(row);
    if (record.sequence !== ++sequence || record.previousRef !== previousRef) {
      throw new Error("position record chain mismatch");
    }
    previousRef = record.ref;
    yield record;
  }
}

type PositionHead = { sequence: number; ref: string | null };
async function readVerifiedPositionHead(db: PositionDatabase): Promise<PositionHead> {
  let head: PositionHead = { sequence: 0, ref: null };
  if (!hasTable(db, "finance_position_records")) {
    return head;
  }
  for (const record of readVerifiedPositionRecords(db)) {
    head = { sequence: record.sequence, ref: record.ref };
    if (record.sequence % 64 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return head;
}

async function verifyPositionWriterHead(writer: PositionLedgerWriter) {
  const version = writer.db.prepare("PRAGMA data_version").get()?.data_version;
  if (typeof version !== "number") {
    throw new Error("position data version unavailable");
  }
  if (writer.positionHead?.version !== version) {
    writer.positionHead = undefined;
    writer.positionHead = { version, ...(await readVerifiedPositionHead(writer.db)) };
  }
  return writer.positionHead;
}

async function appendRecord(
  directory: string,
  body: FinancePositionRecordBody,
  recordKey: string,
  observedAt: string,
): Promise<FinancePositionRecordAppend> {
  return withPositionDatabaseWriteTurn(directory, (canonical) =>
    appendPositionRecordOnTurn(canonical, body, recordKey, observedAt),
  );
}

/** Broker clocks can run slightly ahead; only an implausible gap is a future record. */
const POSITION_OBSERVATION_FUTURE_TOLERANCE_MS = 5 * 60_000;

async function appendPositionRecordOnTurn(
  directory: string,
  body: FinancePositionRecordBody,
  recordKey: string,
  observedAt: string,
): Promise<FinancePositionRecordAppend> {
  const observed = Date.parse(observedAt);
  if (!Number.isFinite(observed)) {
    throw new Error("position record requires an ISO observation timestamp");
  }
  // A broker timestamp is authoritative but its clock is not this host's clock. A
  // strict `> Date.now()` turns a sub-second skew into a lost fill: the trade did
  // happen, and refusing to record it hides real exposure. Only a timestamp beyond
  // any plausible skew is rejected.
  if (observed > Date.now() + POSITION_OBSERVATION_FUTURE_TOLERANCE_MS) {
    // A fill or a mark dated in the future is not an observation, and admitting one would
    // price today's position with a number from tomorrow.
    throw new Error("position record observation cannot be dated in the future");
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const writer = acquirePositionLedgerWriter(directory);
  const { db } = writer;
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const head = await verifyPositionWriterHead(writer);
      const { version } = head;
      const existingRow = db
        .prepare(
          "SELECT ref,body,sequence,kind,record_key FROM finance_position_records WHERE kind=? AND record_key=?",
        )
        .get(body.kind, recordKey);
      const existing = existingRow ? decodePositionRow(existingRow) : undefined;
      if (existing) {
        const comparable = (value: typeof body) => {
          if (
            value.kind === "receipt" &&
            value.receipt.adapterKind === "venue" &&
            value.receipt.fill.terminalOrderIdentity?.terminal
          ) {
            const { recordedAt: _observedAt, ...economicReceipt } = value.receipt;
            return { ...value, receipt: economicReceipt };
          }
          return value;
        };
        if (
          caseflowFingerprint(comparable(existing.body)) !== caseflowFingerprint(comparable(body))
        ) {
          // Name the price already on file for a mark, so a caller can tell a few cents of
          // vendor-basis noise from a split or a bad tick. The message prefix is unchanged.
          const existingMarkPrice =
            existing.body.kind === "mark"
              ? (existing.body as { mark: { price: number } }).mark.price
              : undefined;
          throw new Error(
            `position record ${recordKey} already recorded with different content; ` +
              "the ledger is append-only and has no correction path" +
              (existingMarkPrice === undefined ? "" : ` (existingPrice=${existingMarkPrice})`),
          );
        }
        db.exec("COMMIT");
        return Object.freeze({ record: existing, appended: false });
      }
      const record = StoredRecordSchema.parse({
        schemaVersion: FINANCE_POSITION_RECORD_SCHEMA,
        recordKey,
        sequence: head.sequence + 1,
        previousRef: head.ref,
        recordedAt: new Date().toISOString(),
        body,
      });
      const ref = caseflowFingerprint(record);
      db.prepare(
        "INSERT INTO finance_position_records(kind,record_key,sequence,ref,body) VALUES (?,?,?,?,?)",
      ).run(body.kind, recordKey, record.sequence, ref, JSON.stringify(record));
      db.exec("COMMIT");
      writer.positionHead = { version, sequence: record.sequence, ref };
      return Object.freeze({ record: Object.freeze({ ...record, ref }), appended: true });
    } catch (error) {
      writer.positionHead = undefined;
      if (db.isTransaction) {
        db.exec("ROLLBACK");
      }
      throw error;
    }
  } finally {
    writer.busy = false;
    if (positionLedgerWriters.get(databasePath(directory)) !== writer) {
      db.close();
    }
  }
}

/**
 * Record one execution receipt. Idempotent on `receiptId`: replaying the same receipt never
 * counts the fill twice, which is the one failure a position ledger cannot recover from.
 */
export async function appendFinanceExecutionReceipt(
  directory: string,
  receipt: FinanceExecutionReceipt,
): Promise<FinancePositionRecordAppend> {
  const parsed = FinanceExecutionReceiptRecordSchema.parse(receipt);
  return appendRecord(
    directory,
    { kind: "receipt", receipt: parsed },
    `receipt:${parsed.receiptId}`,
    parsed.recordedAt,
  );
}

/**
 * Record one mark. Idempotent on `(instrument, at)`; a second, different price for the same
 * instrument at the same instant is a conflict rather than a silent overwrite.
 */
export async function appendFinancePositionMark(
  directory: string,
  mark: FinancePositionMark,
): Promise<FinancePositionRecordAppend> {
  const parsed = FinancePositionMarkRecordSchema.parse(mark);
  const instrument = normalizeInstrument(parsed.instrument);
  return appendRecord(
    directory,
    { kind: "mark", mark: { instrument, price: parsed.price, at: parsed.at } },
    `mark:${instrument}@${parsed.at}`,
    parsed.at,
  );
}

/**
 * Record one reconciliation correction. Idempotent on `adjustmentId`: replaying the same
 * correction never applies the delta twice.
 */
export async function appendFinancePositionAdjustment(
  directory: string,
  adjustment: FinancePositionAdjustment,
): Promise<FinancePositionRecordAppend> {
  const parsed = FinancePositionAdjustmentRecordSchema.parse(adjustment);
  return appendRecord(
    directory,
    { kind: "adjustment", adjustment: parsed },
    `adjustment:${parsed.adjustmentId}`,
    parsed.recordedAt,
  );
}

/**
 * Record one reviewed replacement for a mark.
 *
 * Keyed by the price it supersedes, so correcting the same instant twice is two distinct
 * records rather than a refused write. Re-appending the identical correction is a no-op; a
 * different correction for the same `(instrument, at, supersedesPrice)` is refused, which is
 * the append-only rule doing its job — the earlier correction stays the reviewed one.
 */
export async function appendFinancePositionMarkCorrection(
  directory: string,
  correction: FinancePositionMarkCorrection,
): Promise<FinancePositionRecordAppend> {
  const parsed = FinancePositionMarkCorrectionRecordSchema.parse(correction);
  const instrument = normalizeInstrument(parsed.instrument);
  return appendRecord(
    directory,
    { kind: "mark_correction", markCorrection: { ...parsed, instrument } },
    `mark-correction:${instrument}@${parsed.at}:supersedes:${parsed.supersedesPrice}`,
    parsed.recordedAt,
  );
}

/** Open the ledger read-only, or `null` when no database file exists yet. */
async function openReadOnly(directory: string): Promise<PositionDatabase | null> {
  try {
    await fs.access(databasePath(directory));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  const { DatabaseSync } = requireNodeSqlite();
  return new DatabaseSync(databasePath(directory), { readOnly: true });
}

/**
 * A table can be absent from a database that was written before the migration which adds it, so
 * every optional table is probed explicitly instead of matching a driver error string.
 */
function hasTable(db: PositionDatabase, name: string): boolean {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").all(name).length > 0
  );
}

/** Read the stored stream. An absent database is an empty ledger, not an error. */
export async function readFinancePositionRecords(
  directory: string,
  options: { signal?: AbortSignal } = {},
): Promise<FinancePositionRecordsRead> {
  const read = await reduceVerifiedPositionRecords(
    directory,
    [] as FinancePositionRecord[],
    (records, record) => {
      records.push(record);
      return records;
    },
    options,
  );
  const records = read.value;
  return Object.freeze({
    records: Object.freeze(records),
    receipts: Object.freeze(
      records.flatMap((item) => (item.body.kind === "receipt" ? [item.body.receipt] : [])),
    ),
    marks: Object.freeze(
      records.flatMap((item) => (item.body.kind === "mark" ? [item.body.mark] : [])),
    ),
    adjustments: Object.freeze(
      records.flatMap((item) => (item.body.kind === "adjustment" ? [item.body.adjustment] : [])),
    ),
    markCorrections: Object.freeze(
      records.flatMap((item) =>
        item.body.kind === "mark_correction" ? [item.body.markCorrection] : [],
      ),
    ),
    headRef: read.headRef,
  });
}

async function reduceVerifiedPositionRecords<T>(
  directory: string,
  initial: T,
  reduce: (state: T, record: FinancePositionRecord) => T,
  options: { signal?: AbortSignal } = {},
) {
  options.signal?.throwIfAborted();
  let value = initial;
  let recordCount = 0;
  let receiptRecordCount = 0;
  let markRecordCount = 0;
  let adjustmentRecordCount = 0;
  let markCorrectionRecordCount = 0;
  let headRef: string | null = null;
  const db = await openReadOnly(directory);
  try {
    options.signal?.throwIfAborted();
    if (db && hasTable(db, "finance_position_records")) {
      db.exec("BEGIN");
      let lastYieldAt = performance.now();
      for (const record of readVerifiedPositionRecords(db)) {
        options.signal?.throwIfAborted();
        recordCount += 1;
        if (record.body.kind === "receipt") {
          receiptRecordCount += 1;
        } else if (record.body.kind === "mark") {
          markRecordCount += 1;
        } else if (record.body.kind === "adjustment") {
          adjustmentRecordCount += 1;
        } else {
          markCorrectionRecordCount += 1;
        }
        headRef = record.ref;
        value = reduce(value, record);
        if (record.sequence % 64 === 0 || performance.now() - lastYieldAt >= 8) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          lastYieldAt = performance.now();
          options.signal?.throwIfAborted();
        }
      }
    }
    options.signal?.throwIfAborted();
    return {
      value,
      recordCount,
      receiptRecordCount,
      markRecordCount,
      adjustmentRecordCount,
      markCorrectionRecordCount,
      headRef,
    };
  } finally {
    if (db?.isTransaction) {
      db.exec("ROLLBACK");
    }
    db?.close();
  }
}

/**
 * Re-derive positions and PnL from the stored stream, optionally as of an instant. Fills and
 * marks after `asOf` are excluded, so a historical view is reproducible instead of "latest wins".
 */
export async function readFinancePositionLedger(
  directory: string,
  options: {
    asOf?: string;
    signal?: AbortSignal;
    /** Non-trade broker cash (dividends, interest, financing, fees). Omit for price-only PnL. */
    cashFlows?: readonly FinanceCashFlow[];
  } = {},
): Promise<FinancePositionLedgerRead> {
  const asOf = options.asOf?.trim() ?? "";
  if (asOf.length > 0 && !Number.isFinite(Date.parse(asOf))) {
    throw new Error("asOf must be an ISO datetime");
  }
  const cutoff = asOf.length === 0 ? undefined : Date.parse(asOf);
  const read = await reduceVerifiedPositionRecords(
    directory,
    {
      receipts: [] as FinanceExecutionReceipt[],
      marks: [] as FinancePositionMark[],
      adjustments: [] as FinancePositionAdjustment[],
      markCorrections: [] as FinancePositionMarkCorrection[],
    },
    (state, record) => {
      if (record.body.kind === "receipt") {
        const receipt = record.body.receipt;
        if (cutoff === undefined || Date.parse(receipt.fill.filledAt) <= cutoff) {
          state.receipts.push(receipt);
        }
      } else if (record.body.kind === "mark") {
        const mark = record.body.mark;
        if (cutoff === undefined || Date.parse(mark.at) <= cutoff) {
          state.marks.push(mark);
        }
      } else if (record.body.kind === "adjustment") {
        const adjustment = record.body.adjustment;
        if (cutoff === undefined || Date.parse(adjustment.recordedAt) <= cutoff) {
          state.adjustments.push(adjustment);
        }
      } else {
        const correction = record.body.markCorrection;
        // A correction is scoped by when it was reviewed, not by the instant it corrects: a
        // historical view must not see a price that was only known later.
        if (cutoff === undefined || Date.parse(correction.recordedAt) <= cutoff) {
          state.markCorrections.push(correction);
        }
      }
      return state;
    },
    options,
  );
  const {
    receipts: consideredReceipts,
    marks: consideredMarks,
    adjustments: consideredAdjustments,
    markCorrections: consideredCorrections,
  } = read.value;
  // The projection lets the last mark per instrument win, so sorting by time makes "last"
  // mean "latest"; a stable sort keeps append order as the tie-break.
  const orderedMarks = consideredMarks.toSorted((left, right) => left.at.localeCompare(right.at));
  const orderedCorrections = consideredCorrections.toSorted((left, right) =>
    left.recordedAt.localeCompare(right.recordedAt),
  );
  return Object.freeze({
    ledger: projectFinancePositions({
      receipts: consideredReceipts,
      marks: orderedMarks,
      adjustments: consideredAdjustments,
      markCorrections: orderedCorrections,
      ...(options.cashFlows === undefined ? {} : { cashFlows: options.cashFlows }),
    }),
    receipts: Object.freeze(consideredReceipts),
    marks: Object.freeze(orderedMarks),
    adjustments: Object.freeze(consideredAdjustments),
    markCorrections: Object.freeze(orderedCorrections),
    recordCount: read.recordCount,
    receiptRecordCount: read.receiptRecordCount,
    markRecordCount: read.markRecordCount,
    adjustmentRecordCount: read.adjustmentRecordCount,
    markCorrectionRecordCount: read.markCorrectionRecordCount,
    headRef: read.headRef,
  });
}

/**
 * Projection watermarks.
 *
 * The store above accumulates the record stream; everything read out of it — positions, PnL,
 * the equity curve — is a projection re-derived on demand. That recomputation is what stops a
 * derived number from disagreeing with the fills behind it, but it also means the ledger cannot
 * answer *which stream head a projection was last derived from*, and a consumer that caches
 * anything has no way to tell whether its cache is still current.
 *
 * A watermark answers exactly that and nothing more. It stores the *cursor* — the highest
 * `sequence` and its `ref` — and deliberately stores no derived value, so it can never become a
 * second source of truth. It is advanced only by an explicit `advance…` call: a read must not
 * mutate the file, because the agent-side read tool proves its read-only claim by observing
 * that the database does not change.
 */
export const FINANCE_POSITION_LEDGER_PROJECTION = "position_ledger" as const;

export type FinancePositionProjectionWatermark = Readonly<{
  projection: string;
  /** Highest `sequence` this projection is known to have consumed. `0` when it never ran. */
  sequence: number;
  /** `ref` of that record — the chain head the projection last saw. `null` when it never ran. */
  ref: string | null;
  updatedAt: string | null;
}>;

export type FinancePositionProjectionStatus = FinancePositionProjectionWatermark &
  Readonly<{
    /** Stream head at read time. `0` for an empty ledger. */
    headSequence: number;
    headRef: string | null;
    /** Records the stream holds that the projection has not consumed. `0` when current. */
    recordsSince: number;
    /** `true` when the stream has advanced past the watermark. */
    stale: boolean;
  }>;

const NEVER_PROJECTED: Omit<FinancePositionProjectionWatermark, "projection"> = Object.freeze({
  sequence: 0,
  ref: null,
  updatedAt: null,
});

function readWatermark(
  db: PositionDatabase,
  projection: string,
): FinancePositionProjectionWatermark {
  if (!hasTable(db, "finance_position_projection_state")) {
    return Object.freeze({ projection, ...NEVER_PROJECTED });
  }
  const row = db
    .prepare(
      "SELECT sequence, ref, updated_at FROM finance_position_projection_state WHERE projection=?",
    )
    .get(projection) as { sequence: number; ref: string | null; updated_at: string } | undefined;
  if (!row) {
    return Object.freeze({ projection, ...NEVER_PROJECTED });
  }
  return Object.freeze({
    projection,
    sequence: row.sequence,
    ref: row.ref,
    updatedAt: row.updated_at,
  });
}

/**
 * Sequences are contiguous from 1 — the chain read enforces `sequence === index + 1` — so the
 * gap between the head and the watermark is the exact number of unconsumed records.
 */
function statusOf(
  watermark: FinancePositionProjectionWatermark,
  head: PositionHead | undefined,
): FinancePositionProjectionStatus {
  const headSequence = head?.sequence ?? 0;
  const recordsSince = Math.max(0, headSequence - watermark.sequence);
  return Object.freeze({
    ...watermark,
    headSequence,
    headRef: head?.ref ?? null,
    recordsSince,
    stale: recordsSince > 0,
  });
}

/**
 * Report how far `projection` has consumed the stream. Read-only: the watermark is never
 * advanced here, so a stale projection stays visibly stale.
 */
export async function readFinancePositionProjectionStatus(
  directory: string,
  projection: string = FINANCE_POSITION_LEDGER_PROJECTION,
): Promise<FinancePositionProjectionStatus> {
  const db = await openReadOnly(directory);
  if (!db) {
    return statusOf(Object.freeze({ projection, ...NEVER_PROJECTED }), undefined);
  }
  try {
    // Head and consumed watermark must describe the same committed snapshot.
    db.exec("BEGIN");
    const head = await readVerifiedPositionHead(db);
    return statusOf(readWatermark(db, projection), head);
  } finally {
    if (db.isTransaction) {
      db.exec("ROLLBACK");
    }
    db.close();
  }
}

/**
 * Record that `projection` has consumed the stream up to its current head. The only writer of
 * the watermark table: advancing it from a read would break the read-only guarantee callers
 * rely on. Advancing over an empty ledger is allowed and pins the watermark at `sequence` 0.
 */
export async function advanceFinancePositionProjection(
  directory: string,
  params: { projection?: string } = {},
): Promise<FinancePositionProjectionStatus> {
  return withPositionDatabaseWriteTurn(directory, (canonical) =>
    advancePositionProjectionOnTurn(canonical, params),
  );
}

async function advancePositionProjectionOnTurn(
  directory: string,
  params: { projection?: string },
): Promise<FinancePositionProjectionStatus> {
  const projection = params.projection?.trim() || FINANCE_POSITION_LEDGER_PROJECTION;
  if (projection.length === 0) {
    throw new Error("projection name must not be blank");
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const writer = acquirePositionLedgerWriter(directory);
  const { db } = writer;
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const head = await verifyPositionWriterHead(writer);
      db.prepare(
        "INSERT INTO finance_position_projection_state(projection,sequence,ref,updated_at) " +
          "VALUES (?,?,?,?) ON CONFLICT(projection) DO UPDATE SET " +
          "sequence=excluded.sequence, ref=excluded.ref, updated_at=excluded.updated_at",
      ).run(projection, head?.sequence ?? 0, head?.ref ?? null, new Date().toISOString());
      const status = statusOf(readWatermark(db, projection), head);
      db.exec("COMMIT");
      return status;
    } catch (error) {
      writer.positionHead = undefined;
      if (db.isTransaction) {
        db.exec("ROLLBACK");
      }
      throw error;
    }
  } finally {
    writer.busy = false;
    if (positionLedgerWriters.get(databasePath(directory)) !== writer) {
      db.close();
    }
  }
}

/** Account-scoped execution history only, not broker-current account equity or risk facts.
 * Legacy unassigned receipts are reported, never silently attributed to this account.
 * Unscoped historical marks are deliberately omitted from this projection. */
export async function readFinanceAccountPositionLedger(
  directory: string,
  scope: { accountId: string; venue: string },
  options: {
    signal?: AbortSignal;
    /**
     * Cash flows a caller has already read. Supplying them skips this reader's own history
     * pass, so a caller that reconciles the same account does not pay for the same scan twice.
     */
    cashFlows?: readonly FinanceCashFlow[];
    /**
     * Also project the account's non-trade broker cash (dividends, interest, financing, fees).
     * Off by default because it costs a full broker-history scan; a caller that already reads
     * that history can pass `cashFlows` instead and pay nothing extra.
     */
    includeActivityCashFlows?: boolean;
    /** Sealed activity window for the cash flows; defaults to every recorded activity. */
    cashFlowThrough?: string;
  } = {},
) {
  if (!scope.accountId.trim() || !scope.venue.trim()) {
    throw new Error("explicit account and venue scope required");
  }
  const read = await reduceVerifiedPositionRecords(
    directory,
    {
      receipts: [] as FinanceExecutionReceipt[],
      adjustments: [] as FinancePositionAdjustment[],
      unassignedReceiptCount: 0,
    },
    (state, record) => {
      if (record.body.kind === "receipt") {
        const receipt = record.body.receipt;
        if (receipt.accountId === undefined) {
          state.unassignedReceiptCount += 1;
        }
        if (receipt.accountId === scope.accountId && receipt.venue === scope.venue) {
          state.receipts.push(receipt);
        }
      } else if (
        record.body.kind === "adjustment" &&
        record.body.adjustment.accountId === scope.accountId &&
        record.body.adjustment.venue === scope.venue
      ) {
        state.adjustments.push(record.body.adjustment);
      }
      return state;
    },
    options,
  );
  const { receipts, adjustments, unassignedReceiptCount } = read.value;
  const cashFlowRead =
    options.cashFlows !== undefined
      ? { cashFlows: options.cashFlows, skippedActivityIds: undefined }
      : options.includeActivityCashFlows
        ? await readFinanceAccountCashFlows(
            directory,
            scope,
            options.cashFlowThrough === undefined ? {} : { through: options.cashFlowThrough },
          )
        : undefined;
  return Object.freeze({
    ledger: projectFinancePositions({
      receipts,
      adjustments,
      ...(cashFlowRead === undefined ? {} : { cashFlows: cashFlowRead.cashFlows }),
    }),
    receipts: Object.freeze(receipts),
    adjustments: Object.freeze(adjustments),
    ...(cashFlowRead === undefined
      ? {}
      : {
          cashFlows: cashFlowRead.cashFlows,
          // Absent when the caller supplied the flows: "nothing was skipped" and "nothing was
          // scanned" are different statements and must not look the same.
          ...(cashFlowRead.skippedActivityIds === undefined
            ? {}
            : { skippedCashFlowActivityIds: cashFlowRead.skippedActivityIds }),
        }),
    historyStatus:
      receipts.length === 0 ? ("missing" as const) : ("recorded_history_only" as const),
    excludedReceiptCount: read.receiptRecordCount - receipts.length,
    unassignedReceiptCount,
    headRef: read.headRef,
  });
}

const BrokerHistoryBodySchema = z
  .object({
    kind: z.literal("broker_history"),
    accountId: Text,
    venue: Text,
    query: Text,
    cursor: z.string(),
    payload: z.array(z.record(z.string(), z.unknown())),
  })
  .strict();
type BrokerHistoryBody = z.infer<typeof BrokerHistoryBodySchema>;
const BrokerHistoryRecordSchema = z
  .object({
    sequence: z.number().int().positive(),
    previousRef: Hash.nullable(),
    body: BrokerHistoryBodySchema,
  })
  .strict();
export type BrokerHistoryRecord = z.infer<typeof BrokerHistoryRecordSchema> & { ref: string };

// Byte-identical rows may reuse normalized headers and schema proofs. Payloads are
// never cached: a selected record is decoded afresh, including schema transformations.
const BrokerHistoryHeaderSchema = BrokerHistoryRecordSchema.extend({
  body: BrokerHistoryBodySchema.extend({ payload: z.unknown() }),
});
const BROKER_HISTORY_HASH_PROOF_LIMIT = 100_000;
// The resident history exceeded the old 50k proof cap and repeatedly decoded its tail.
// Keep 100k finite hash proofs and the same 16 MiB header envelope; payloads remain
// uncached and every current byte and full chain are still checked on every read.
const BROKER_HISTORY_HEADER_PROOF_BYTES = 16 * 1024 * 1024;
const BROKER_HISTORY_HEADER_PROOF_MAX_BYTES = 2048;
type BrokerHistoryProofHeader = Readonly<{
  sequence: number;
  previousRef: string | null;
  accountId: string;
  venue: string;
  query: string;
  cursor: string;
  payloadCount: number;
}>;
type BrokerHistoryHashProof = {
  ref: string;
  payloadUnchanged: boolean;
  header?: BrokerHistoryProofHeader;
  bodyFingerprint?: string;
};
const brokerHistoryHashProofs = new Map<string, BrokerHistoryHashProof>();
let brokerHistoryHeaderProofBytes = 0;

// JSON-decoded payload records contain only data properties. The record schema
// copies their top level and preserves unknown values by identity. Compare both
// key order and values: any transformation conservatively retains full parsing.
function brokerPayloadUnchanged(
  parsed: BrokerHistoryBody["payload"],
  raw: BrokerHistoryBody["payload"],
): boolean {
  return (
    parsed.length === raw.length &&
    parsed.every((record, index) => {
      const keys = Object.keys(record);
      const original = raw[index];
      const originalKeys = Object.keys(original);
      return (
        keys.length === originalKeys.length &&
        keys.every(
          (key, keyIndex) =>
            key === originalKeys[keyIndex] && Object.is(record[key], original[key]),
        )
      );
    })
  );
}

/** Hash every current row and verify the global chain before lazily decoding selected payloads. */
function* readVerifiedBrokerHistoryRows(db: PositionDatabase) {
  if (!hasTable(db, "finance_broker_history")) {
    return;
  }
  let previousRef: string | null = null;
  let sequence = 0;
  // CAST returns the database encoding. Keep SQLite's own decoding for legacy UTF-16 stores.
  const utf8 = db.prepare("PRAGMA encoding").get()?.encoding === "UTF-8";
  for (const row of db
    .prepare(
      `SELECT sequence,ref,typeof(body) AS body_type,${utf8 ? "CAST(body AS BLOB)" : "body"} AS body FROM finance_broker_history ORDER BY sequence`,
    )
    .iterate()) {
    if (
      row.body_type !== "text" ||
      !(row.body instanceof Uint8Array || typeof row.body === "string") ||
      typeof row.ref !== "string"
    ) {
      throw new Error("invalid broker history row");
    }
    const storedRef = row.ref;
    const encodedHash = createHash("sha256").update(row.body).digest("hex");
    let proof = brokerHistoryHashProofs.get(encodedHash);
    let raw: unknown;
    let record: z.infer<typeof BrokerHistoryRecordSchema> | undefined;
    const encodedBytes = row.body;
    const readRecord = () => {
      if (!record) {
        // Preserve SQLite text decoding semantics, including Unicode and BOM behavior.
        raw = JSON.parse(
          typeof encodedBytes === "string"
            ? encodedBytes
            : Buffer.from(
                encodedBytes.buffer,
                encodedBytes.byteOffset,
                encodedBytes.byteLength,
              ).toString("utf8"),
        );
        record = (
          proof?.payloadUnchanged
            ? BrokerHistoryHeaderSchema.parse(raw)
            : BrokerHistoryRecordSchema.parse(raw)
        ) as z.infer<typeof BrokerHistoryRecordSchema>;
      }
      return { ...record, ref: storedRef };
    };
    const header =
      proof?.header ??
      (() => {
        const parsed = readRecord();
        return Object.freeze({
          sequence: parsed.sequence,
          previousRef: parsed.previousRef,
          accountId: parsed.body.accountId,
          venue: parsed.body.venue,
          query: parsed.body.query,
          cursor: parsed.body.cursor,
          payloadCount: parsed.body.payload.length,
        });
      })();
    const canonicalRef = proof?.ref ?? caseflowFingerprint(raw);
    if (
      canonicalRef !== row.ref ||
      header.sequence !== row.sequence ||
      header.previousRef !== previousRef ||
      header.sequence !== ++sequence
    ) {
      throw new Error("broker history chain mismatch");
    }
    // Retain the verified prefix at capacity: FIFO eviction would churn the whole
    // cache on every ordered full scan. Uncached tail bytes still receive full checks.
    if (proof === undefined && brokerHistoryHashProofs.size < BROKER_HISTORY_HASH_PROOF_LIMIT) {
      proof = {
        ref: canonicalRef,
        // A transforming schema must still run on later reads (for example __proto__ keys).
        payloadUnchanged: brokerPayloadUnchanged(
          readRecord().body.payload,
          (raw as z.infer<typeof BrokerHistoryRecordSchema>).body.payload,
        ),
      };
      brokerHistoryHashProofs.set(encodedHash, proof);
    }
    if (proof && !proof.header) {
      const bytes = Buffer.byteLength(JSON.stringify(header));
      if (
        bytes <= BROKER_HISTORY_HEADER_PROOF_MAX_BYTES &&
        brokerHistoryHeaderProofBytes + bytes <= BROKER_HISTORY_HEADER_PROOF_BYTES
      ) {
        proof.header = header;
        brokerHistoryHeaderProofBytes += bytes;
      }
    }
    previousRef = row.ref;
    yield { header, ref: row.ref, proof, readRecord };
  }
}

type BrokerReadSnapshot = { filename: string; db: PositionDatabase };
const brokerReadSnapshots = new AsyncLocalStorage<BrokerReadSnapshot>();

/** One verified, repeatable local snapshot for a compound economic projection. */
export async function withFinanceBrokerHistorySnapshot<T>(
  directory: string,
  read: () => Promise<T>,
): Promise<T> {
  const filename = databasePath(directory);
  if (brokerReadSnapshots.getStore()?.filename === filename) {
    return read();
  }
  const db = await openReadOnly(directory);
  if (!db) {
    return read();
  }
  try {
    db.exec("PRAGMA temp_store=FILE; BEGIN");
    db.exec(
      "CREATE TEMP TABLE broker_read_headers (sequence INTEGER PRIMARY KEY, ref TEXT NOT NULL, header TEXT NOT NULL)",
    );
    const insert = db.prepare("INSERT INTO broker_read_headers VALUES (?,?,?)");
    // Complete global verification before exposing the snapshot to concurrent readers.
    for (const row of readVerifiedBrokerHistoryRows(db)) {
      insert.run(row.header.sequence, row.ref, JSON.stringify(row.header));
      if (row.header.sequence % 64 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    return await brokerReadSnapshots.run({ filename, db }, read);
  } finally {
    if (db.isTransaction) {
      db.exec("ROLLBACK");
    }
    db.close();
  }
}

function* readSnapshotBrokerHistoryRows(snapshot: BrokerReadSnapshot) {
  const { db } = snapshot;
  for (const row of db
    .prepare("SELECT sequence,ref,header FROM broker_read_headers ORDER BY sequence")
    .iterate()) {
    const header = JSON.parse(String(row.header)) as BrokerHistoryProofHeader;
    const ref = String(row.ref);
    yield {
      header,
      ref,
      proof: undefined as BrokerHistoryHashProof | undefined,
      readRecord: () => {
        const stored = db
          .prepare("SELECT body FROM finance_broker_history WHERE sequence=?")
          .get(header.sequence);
        if (typeof stored?.body !== "string") {
          throw new Error("broker snapshot record unavailable");
        }
        const raw: unknown = JSON.parse(stored.body);
        const proof = brokerHistoryHashProofs.get(
          createHash("sha256").update(stored.body).digest("hex"),
        );
        const record = (
          proof?.payloadUnchanged
            ? BrokerHistoryHeaderSchema.parse(raw)
            : BrokerHistoryRecordSchema.parse(raw)
        ) as z.infer<typeof BrokerHistoryRecordSchema>;
        if (
          (proof?.ref ?? caseflowFingerprint(raw)) !== ref ||
          record.sequence !== header.sequence
        ) {
          throw new Error("broker snapshot record integrity mismatch");
        }
        return { ...record, ref };
      },
    };
  }
}

/** Additive table in the existing database; never appends to the position chain. */
const positionDatabaseWriteTurns = new Map<string, Promise<void>>();
export async function appendFinanceBrokerHistory(
  directory: string,
  body: BrokerHistoryBody,
  options: { signal?: AbortSignal } = {},
) {
  options.signal?.throwIfAborted();
  return withPositionDatabaseWriteTurn(directory, (canonical) =>
    appendBrokerHistoryOnTurn(canonical, body, options),
  );
}

async function withPositionDatabaseWriteTurn<T>(
  directory: string,
  write: (canonical: string) => Promise<T> | T,
): Promise<T> {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  directory = await fs.realpath(directory);
  const key = databasePath(directory);
  const previous = positionDatabaseWriteTurns.get(key);
  let release = () => {};
  const turn = new Promise<void>((resolve) => {
    release = resolve;
  });
  positionDatabaseWriteTurns.set(key, turn);
  try {
    await previous;
    return await write(directory);
  } finally {
    release();
    if (positionDatabaseWriteTurns.get(key) === turn) {
      positionDatabaseWriteTurns.delete(key);
    }
  }
}

type PositionLedgerWriter = {
  db: PositionDatabase;
  dev: number;
  ino: number;
  busy: boolean;
  head?: { version: number; sequence: number; ref: string | null };
  positionHead?: { version: number; sequence: number; ref: string | null };
};
const positionLedgerWriters = new Map<string, PositionLedgerWriter>();
const MAX_POSITION_LEDGER_WRITERS = 8;

/** Release an idle directory's cached writer before its owner removes or moves the ledger. */
export function closeFinancePositionLedger(directory: string): void {
  let filename: string;
  try {
    // Match fs.promises.realpath used by the writer, including Windows short paths.
    filename = databasePath(realpathSync.native(directory));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  const writer = positionLedgerWriters.get(filename);
  if (!writer) {
    return;
  }
  if (writer.busy || positionDatabaseWriteTurns.has(filename)) {
    throw new Error("position ledger writer still in use");
  }
  writer.db.close();
  positionLedgerWriters.delete(filename);
}

function acquirePositionLedgerWriter(directory: string): PositionLedgerWriter {
  const filename = databasePath(directory);
  const cached = positionLedgerWriters.get(filename);
  const stat = statSync(filename, { throwIfNoEntry: false });
  if (cached && !cached.busy) {
    positionLedgerWriters.delete(filename);
    if (stat && stat.dev === cached.dev && stat.ino === cached.ino) {
      cached.busy = true;
      positionLedgerWriters.set(filename, cached);
      return cached;
    }
    cached.db.close();
  }
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(filename);
  try {
    chmodSync(filename, 0o600);
    // Preserve initialization order: auto_vacuum must precede the first WAL write.
    db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA temp_store=FILE;",
    );
    applySqliteMigrations({
      db,
      ledgerTable: POSITION_LEDGER_MIGRATION_LEDGER,
      migrations: POSITION_LEDGER_MIGRATIONS,
    });
    // Disposable acceleration only: populated from a fully verified canonical chain.
    // SQLite can spill this index to disk; historical payloads never live in JS caches.
    db.exec(
      "CREATE TEMP TABLE broker_append_lookup (fingerprint TEXT PRIMARY KEY, sequence INTEGER NOT NULL)",
    );
    const opened = statSync(filename);
    const writer: PositionLedgerWriter = { db, dev: opened.dev, ino: opened.ino, busy: true };
    if (positionLedgerWriters.size >= MAX_POSITION_LEDGER_WRITERS) {
      const idle = [...positionLedgerWriters].find(([, entry]) => !entry.busy);
      if (idle) {
        positionLedgerWriters.delete(idle[0]);
        idle[1].db.close();
      }
    }
    // Under pressure an active lease is never evicted. Extra writers are ephemeral.
    if (
      !positionLedgerWriters.has(filename) &&
      positionLedgerWriters.size < MAX_POSITION_LEDGER_WRITERS
    ) {
      positionLedgerWriters.set(filename, writer);
    }
    return writer;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Dedupe key for broker-history appends.
 *
 * The fetch window (`query`) is deliberately excluded: the same broker payload
 * re-fetched over a different window carries no new information. Including the
 * window in the key made every sync append a fresh copy of an identical snapshot
 * (measured 99.7% redundancy: 49,342 `activities` rows for 159 distinct
 * payloads), which grew the ledger to gigabytes and forced every read to verify
 * the whole chain.
 *
 * The pagination `cursor` is KEPT: distinct pages are distinct observations and
 * must still append even when their payloads coincide (existing contract, and
 * measured data shows only 162 distinct payload+cursor pairs, so keeping it
 * still removes the redundancy).
 *
 * Only the append *dedupe* key changes here. The row `ref` still hashes the full
 * record (sequence + previousRef + body), so the tamper-evident chain is
 * unchanged.
 */
function brokerHistoryContentFingerprint(body: BrokerHistoryBody): string {
  return caseflowFingerprint({
    kind: body.kind,
    accountId: body.accountId,
    venue: body.venue,
    stream: body.query.split(":", 1)[0],
    cursor: body.cursor,
    payload: body.payload,
  });
}

async function appendBrokerHistoryOnTurn(
  directory: string,
  body: BrokerHistoryBody,
  options: { signal?: AbortSignal },
) {
  options.signal?.throwIfAborted();
  const validated = BrokerHistoryBodySchema.parse(body);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const writer = acquirePositionLedgerWriter(directory);
  const { db } = writer;
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const version = db.prepare("PRAGMA data_version").get()?.data_version;
      if (typeof version !== "number") {
        throw new Error("broker history data version unavailable");
      }
      if (writer.head?.version !== version) {
        writer.head = undefined;
        db.exec("DELETE FROM broker_append_lookup");
        let sequence = 0;
        let ref: string | null = null;
        const index = db.prepare("INSERT OR IGNORE INTO broker_append_lookup VALUES (?,?)");
        for (const row of readVerifiedBrokerHistoryRows(db)) {
          if (row.header.sequence % 64 === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          options.signal?.throwIfAborted();
          const fingerprint =
            row.proof?.bodyFingerprint ?? brokerHistoryContentFingerprint(row.readRecord().body);
          if (row.proof) {
            row.proof.bodyFingerprint = fingerprint;
          }
          index.run(fingerprint, row.header.sequence);
          sequence = row.header.sequence;
          ref = row.ref;
        }
        writer.head = { version, sequence, ref };
      }
      options.signal?.throwIfAborted();
      const fingerprint = brokerHistoryContentFingerprint(validated);
      const match = db
        .prepare("SELECT sequence FROM broker_append_lookup WHERE fingerprint=?")
        .get(fingerprint);
      if (match) {
        const row = db
          .prepare("SELECT ref,body FROM finance_broker_history WHERE sequence=?")
          .get(match.sequence);
        if (!row || typeof row.body !== "string" || typeof row.ref !== "string") {
          throw new Error("broker history duplicate index mismatch");
        }
        const raw: unknown = JSON.parse(row.body);
        const record = BrokerHistoryRecordSchema.parse(raw);
        if (
          record.sequence !== match.sequence ||
          caseflowFingerprint(raw) !== row.ref ||
          brokerHistoryContentFingerprint(record.body) !== fingerprint
        ) {
          throw new Error("broker history duplicate integrity mismatch");
        }
        db.exec("COMMIT");
        return { record: { ...record, ref: row.ref }, appended: false };
      }
      const record = {
        sequence: writer.head.sequence + 1,
        previousRef: writer.head.ref,
        body: validated,
      };
      const ref = caseflowFingerprint(record);
      db.prepare("INSERT INTO finance_broker_history(sequence,ref,body) VALUES (?,?,?)").run(
        record.sequence,
        ref,
        JSON.stringify(record),
      );
      db.prepare("INSERT INTO broker_append_lookup VALUES (?,?)").run(fingerprint, record.sequence);
      db.exec("COMMIT");
      writer.head = { version, sequence: record.sequence, ref };
      return { record: { ...record, ref }, appended: true };
    } catch (error) {
      writer.head = undefined;
      if (db.isTransaction) {
        db.exec("ROLLBACK");
      }
      throw error;
    }
  } finally {
    writer.busy = false;
    if (positionLedgerWriters.get(databasePath(directory)) !== writer) {
      db.close();
    }
  }
}
/** Pure local projection: verify the global chain, retaining only caller-owned state. */
export async function reduceFinanceBrokerHistoryRecords<T>(
  directory: string,
  accountId: string,
  venue: string,
  initial: T,
  reduce: (value: T, record: BrokerHistoryRecord) => T,
  options: { streams?: readonly string[]; signal?: AbortSignal } = {},
) {
  options.signal?.throwIfAborted();
  if (!accountId.trim() || !venue.trim()) {
    throw new Error("broker history requires account and venue");
  }
  const active = brokerReadSnapshots.getStore();
  const snapshot = active?.filename === databasePath(directory) ? active : undefined;
  const db = snapshot?.db ?? (await openReadOnly(directory));
  if (!db) {
    return { value: initial, headRef: null, recordCount: 0 };
  }
  try {
    let value = initial;
    let headRef: string | null = null;
    let recordCount = 0;
    const streams = options.streams ? new Set(options.streams) : undefined;
    for (const row of snapshot
      ? readSnapshotBrokerHistoryRows(snapshot)
      : readVerifiedBrokerHistoryRows(db)) {
      // Keep socket acknowledgements, heartbeat pongs and host deadlines runnable.
      // Shared snapshots were fully verified before use; standalone reads verify here.
      if (row.header.sequence % 64 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      options.signal?.throwIfAborted();
      if (row.header.accountId === accountId && row.header.venue === venue) {
        // Validate the entire current chain; avoid decoding previously verified
        // payloads that this consumer will immediately discard.
        if (!streams || streams.has(row.header.query.split(":", 1)[0])) {
          value = reduce(value, row.readRecord());
        }
        headRef = row.ref;
        recordCount += 1;
      }
    }
    return { value, headRef, recordCount };
  } finally {
    if (!snapshot) {
      db.close();
    }
  }
}

export async function readFinanceBrokerHistoryRecords(
  directory: string,
  accountId: string,
  venue: string,
) {
  const read = await reduceFinanceBrokerHistoryRecords(
    directory,
    accountId,
    venue,
    [] as BrokerHistoryRecord[],
    (records, record) => {
      records.push(record);
      return records;
    },
  );
  return { records: read.value, headRef: read.headRef };
}

/** Economics projection: validate the full chain without retaining repeated source pages. */
export async function readFinanceBrokerHistoryActivities(
  directory: string,
  accountId: string,
  venue: string,
  throughSequence: number,
) {
  if (
    !accountId.trim() ||
    !venue.trim() ||
    !Number.isSafeInteger(throughSequence) ||
    throughSequence < 1
  ) {
    throw new Error("broker activities require account, venue and sealed sequence");
  }
  const active = brokerReadSnapshots.getStore();
  const snapshot = active?.filename === databasePath(directory) ? active : undefined;
  const db = snapshot?.db ?? (await openReadOnly(directory));
  if (!db) {
    return { activities: [], headRef: null };
  }
  try {
    const activities = new Map<string, { fingerprint: string; row: Record<string, unknown> }>();
    let headRef: string | null = null;
    for (const row of snapshot
      ? readSnapshotBrokerHistoryRows(snapshot)
      : readVerifiedBrokerHistoryRows(db)) {
      if (row.header.sequence % 64 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (row.header.accountId !== accountId || row.header.venue !== venue) {
        continue;
      }
      headRef = row.ref;
      if (row.header.sequence > throughSequence || !row.header.query.startsWith("activities:")) {
        continue;
      }
      // The full chain is verified here or by the shared snapshot. Decode only activity payloads
      // inside this account's sealed window; unrelated pages are not decision input.
      const record = row.readRecord();
      for (const row of record.body.payload) {
        if (typeof row.id !== "string" || !row.id) {
          throw new Error("missing activity identity");
        }
        const fingerprint = caseflowFingerprint(row);
        const previous = activities.get(row.id);
        if (previous && previous.fingerprint !== fingerprint) {
          throw new Error("conflicting activity identity");
        }
        activities.set(row.id, { fingerprint, row });
      }
    }
    return { activities: [...activities.values()].map(({ row }) => row), headRef };
  } finally {
    if (!snapshot) {
      db.close();
    }
  }
}

/**
 * Non-trade cash the broker reported, shaped as projection input.
 *
 * The ledger's price PnL cannot see a dividend, a borrow fee or a commission: they are not
 * fills. Reading them from the broker's own activity stream is what turns "cash changed with
 * no trade" into an explained number instead of an unexplained drift, and it is also the only
 * route that works for a real venue, which debits its fees from cash.
 *
 * Fills are deliberately excluded — receipts already carry them, and counting both would
 * double the cash. Activities whose type is not a cash movement are reported as skipped rather
 * than dropped, so an unrecognized type is visible instead of quietly missing from the total.
 */
export async function readFinanceAccountCashFlows(
  directory: string,
  scope: { accountId: string; venue: string },
  options: { through?: string; signal?: AbortSignal } = {},
): Promise<{
  cashFlows: readonly FinanceCashFlow[];
  skippedActivityIds: readonly string[];
  headRef: string | null;
}> {
  if (!scope.accountId.trim() || !scope.venue.trim()) {
    throw new Error("cash flows require an explicit account and venue scope");
  }
  const through = options.through?.trim() ?? "";
  const cutoff = through.length === 0 ? undefined : Date.parse(through);
  if (through.length > 0 && !Number.isFinite(cutoff)) {
    throw new Error("cash-flow cutoff must be an ISO datetime");
  }
  const read = await reduceFinanceBrokerHistoryRecords(
    directory,
    scope.accountId,
    scope.venue,
    {
      byActivityId: new Map<string, FinanceCashFlow>(),
      skipped: new Set<string>(),
    },
    (state, record) => {
      if (!record.body.query.startsWith("activities:")) {
        return state;
      }
      for (const row of record.body.payload) {
        const parsed = readAlpacaCashActivity(row);
        if (!parsed.ok) {
          // A fill, a split or an option lifecycle is not a cash movement, so it is not
          // "skipped" — only a cash-typed row this reader refused belongs in that list, and
          // naming it is what stops a smaller total from looking like a complete one.
          if (parsed.reason !== "not_a_cash_activity") {
            state.skipped.add(typeof row.id === "string" ? row.id : "missing");
          }
          continue;
        }
        const { activity } = parsed;
        if (cutoff !== undefined && Date.parse(activity.occurredAt) > cutoff) {
          continue;
        }
        const previous = state.byActivityId.get(activity.activityId);
        if (previous !== undefined) {
          // The same identity with different content means the history disagrees with itself
          // about this flow. Modelling either number picks a winner silently, so the flow is
          // dropped and reported instead.
          if (previous.amount !== activity.amount || previous.kind !== activity.kind) {
            state.byActivityId.delete(activity.activityId);
            state.skipped.add(activity.activityId);
          }
          continue;
        }
        state.byActivityId.set(activity.activityId, {
          kind: activity.kind,
          amount: activity.amount,
          activityId: activity.activityId,
          ...(activity.instrument === undefined ? {} : { instrument: activity.instrument }),
        });
      }
      return state;
    },
    { streams: ["activities"], ...(options.signal ? { signal: options.signal } : {}) },
  );
  return Object.freeze({
    cashFlows: Object.freeze([...read.value.byActivityId.values()]),
    skippedActivityIds: Object.freeze([...read.value.skipped]),
    headRef: read.headRef,
  });
}

/**
 * The instruments this account currently holds, as its own projection sees them.
 *
 * A mark writer needs this list before it can price anything, and deriving it anywhere else
 * would be a second definition of "open position" that could drift from the one the P&L uses.
 */
export async function readFinanceAccountOpenInstruments(
  directory: string,
  scope: { accountId: string; venue: string },
  options: { signal?: AbortSignal } = {},
): Promise<readonly string[]> {
  const read = await readFinanceAccountPositionLedger(directory, scope, options);
  return Object.freeze(
    read.ledger.positions
      .filter((position) => Math.abs(position.quantity) > 1e-9)
      .map((position) => position.instrument)
      .toSorted(),
  );
}

/**
 * Write marks for this account's open positions from prices the caller already observed.
 *
 * The ledger never invents a price: an instrument with no quote stays in `missingQuote` and
 * keeps its old mark, which the projection reports as an absence rather than as a flat value.
 * Only open positions are marked — a price for something this account does not hold would let
 * a caller grow the book with observations nobody needed.
 */
export async function markFinanceAccountPositions(
  directory: string,
  params: {
    accountId: string;
    venue: string;
    quotes: readonly FinancePositionMark[];
    signal?: AbortSignal;
  },
): Promise<{
  openInstruments: readonly string[];
  marked: readonly { instrument: string; price: number; at: string; appended: boolean }[];
  missingQuote: readonly string[];
  ignoredInstruments: readonly string[];
  rejected: readonly { instrument: string; reason: string }[];
}> {
  params.signal?.throwIfAborted();
  const openInstruments = await readFinanceAccountOpenInstruments(
    directory,
    params,
    params.signal ? { signal: params.signal } : {},
  );
  const open = new Set(openInstruments);
  const quotes = new Map<string, FinancePositionMark>();
  const rejected: { instrument: string; reason: string }[] = [];
  for (const quote of params.quotes) {
    const instrument = normalizeInstrument(quote.instrument);
    if (quotes.has(instrument)) {
      // Two prices for one instrument in a single pass means the caller's source disagrees
      // with itself; picking one would hide that.
      rejected.push({ instrument, reason: "duplicate_quote" });
      continue;
    }
    quotes.set(instrument, { instrument, price: quote.price, at: quote.at });
  }
  const marked: { instrument: string; price: number; at: string; appended: boolean }[] = [];
  const missingQuote: string[] = [];
  for (const instrument of openInstruments) {
    params.signal?.throwIfAborted();
    const quote = quotes.get(instrument);
    if (quote === undefined) {
      missingQuote.push(instrument);
      continue;
    }
    if (!isPositiveFinite(quote.price)) {
      rejected.push({ instrument, reason: "non_positive_price" });
      continue;
    }
    if (quote.at.trim().length === 0 || !Number.isFinite(Date.parse(quote.at))) {
      rejected.push({ instrument, reason: "invalid_timestamp" });
      continue;
    }
    const result = await appendFinancePositionMark(directory, quote);
    marked.push({ instrument, price: quote.price, at: quote.at, appended: result.appended });
  }
  return Object.freeze({
    openInstruments,
    marked: Object.freeze(marked),
    missingQuote: Object.freeze(missingQuote),
    ignoredInstruments: Object.freeze(
      [...quotes.keys()].filter((item) => !open.has(item)).toSorted(),
    ),
    rejected: Object.freeze(rejected),
  });
}

/** Latest reconciliations per book, with chain validation and no migration or writes. */
export async function readFinanceLatestBrokerReconciliations(
  directory: string,
  options: {
    asOf?: string;
    scope?: { accountId: string; venue: string };
    signal?: AbortSignal;
  } = {},
) {
  options.signal?.throwIfAborted();
  if (options.scope && (!options.scope.accountId.trim() || !options.scope.venue.trim())) {
    throw new Error("broker reconciliation scope requires account and venue");
  }
  const cutoff = options.asOf === undefined ? undefined : Date.parse(options.asOf);
  if (cutoff !== undefined && !Number.isFinite(cutoff)) {
    throw new Error("invalid broker reconciliation cutoff");
  }
  const active = brokerReadSnapshots.getStore();
  const snapshot = active?.filename === databasePath(directory) ? active : undefined;
  const db = snapshot?.db ?? (await openReadOnly(directory));
  if (!db) {
    options.signal?.throwIfAborted();
    return { records: [], omittedAccounts: 0 };
  }
  try {
    options.signal?.throwIfAborted();
    const latest = new Map<string, BrokerHistoryRecord>();
    const heads = new Map<string, string>();
    let lastYieldAt = performance.now();
    for (const verified of snapshot
      ? readSnapshotBrokerHistoryRows(snapshot)
      : readVerifiedBrokerHistoryRows(db)) {
      options.signal?.throwIfAborted();
      const header = verified.header;
      // This latest-only projection still audits the whole history. Keep its
      // pinned SQLite iterator responsive just like the other history readers.
      if (header.sequence % 64 === 0 || performance.now() - lastYieldAt >= 8) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        lastYieldAt = performance.now();
        options.signal?.throwIfAborted();
      }
      // Scope retention, not validation: the generator still verifies every tail row.
      if (
        options.scope &&
        (header.accountId !== options.scope.accountId || header.venue !== options.scope.venue)
      ) {
        continue;
      }
      const key = JSON.stringify([header.venue, header.accountId]);
      heads.set(key, verified.ref);
      if (header.query.startsWith("reconciliation:")) {
        const row = verified.readRecord();
        const observedAt = row.body.payload[0]?.observedAt;
        if (
          cutoff !== undefined &&
          typeof observedAt === "string" &&
          Date.parse(observedAt) > cutoff
        ) {
          continue;
        }
        latest.set(key, row);
      }
    }
    options.signal?.throwIfAborted();
    const selected = [...latest.entries()].toSorted((a, b) => b[1].sequence - a[1].sequence);
    return {
      records: selected.slice(0, 3).map(([key, row]) => ({
        ref: row.ref,
        accountId: row.body.accountId,
        sequence: row.sequence,
        venue: row.body.venue,
        // A research cutoff reads the sealed snapshot at that time. Later raw
        // pages do not replace it; current execution readers retain head checks.
        superseded: cutoff === undefined && heads.get(key) !== row.ref,
        snapshot: row.body.payload[0],
      })),
      omittedAccounts: Math.max(0, selected.length - 3),
    };
  } finally {
    if (!snapshot) {
      db.close();
    }
  }
}
