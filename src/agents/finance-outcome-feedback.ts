/**
 * Actual-outcome feedback for the next trading decision.
 *
 * The system already records realized P&L per instrument from execution receipts. This
 * module turns that record into one bounded, deterministic risk multiplier. It is not a
 * forecast and it grants no execution authority: a losing streak reduces the next buy's
 * risk budget, a recovering record restores it to 1.0.
 *
 * The multiplier never exceeds 1. A pass of wins is not evidence that the next trade is
 * safer, so it cannot widen the risk budget. An unreadable ledger is a diagnostic gap,
 * not a trading halt: the multiplier stays 1.0 and the reason says why.
 *
 * Basis: `realizedPnl` in the position ledger is gross fill-price P&L. Fees, financing
 * and dividends are recorded separately and are not included here. The receipt and the
 * decision-review thesis must keep that boundary visible.
 */
import { z } from "zod";
import type { FinanceExecutionReceipt } from "./finance-execution-adapter.js";
import {
  projectFinancePositions,
  readFinanceAccountPositionLedger,
  readFinancePositionLedger,
  type FinancePosition,
} from "./finance-position-ledger.js";
import { venueBroker } from "./finance-venue.js";

export const FINANCE_OUTCOME_FEEDBACK_SCHEMA = "lcx_finance_outcome_feedback_v1" as const;

/**
 * The thresholds are policy, not code. A deployment can make the response faster or
 * slower without editing the risk engine; the defaults are only the starting point.
 */
export const financeOutcomeFeedbackPolicySchema = z
  .object({
    reduceAfterConsecutiveLosses: z.number().int().min(1).optional(),
    halfAfterConsecutiveLosses: z.number().int().min(1).optional(),
    negativeNetAfterClosedOutcomes: z.number().int().min(1).optional(),
    reducedMultiplier: z.number().gt(0).lte(1).optional(),
    halfMultiplier: z.number().gt(0).lte(1).optional(),
  })
  .strict();
export type FinanceOutcomeFeedbackPolicy = z.infer<typeof financeOutcomeFeedbackPolicySchema>;

// Sized so a break-even book rarely trips them (2026-11-24). With 3 losses a coin-flip book
// was throttled about one close in eight and kept trading at 75% for no measured reason; 5 in
// a row happens to it ~3% of the time, 8 in a row ~0.4%. A net-negative verdict needs ten
// closes, not five: five closes cannot tell a small loser from noise.
const DEFAULT_OUTCOME_FEEDBACK_POLICY = Object.freeze({
  reduceAfterConsecutiveLosses: 5,
  halfAfterConsecutiveLosses: 8,
  negativeNetAfterClosedOutcomes: 10,
  reducedMultiplier: 0.75,
  halfMultiplier: 0.5,
});

function resolvePolicy(policy?: FinanceOutcomeFeedbackPolicy) {
  const resolved = {
    ...DEFAULT_OUTCOME_FEEDBACK_POLICY,
    ...policy,
  };
  if (
    !Number.isSafeInteger(resolved.reduceAfterConsecutiveLosses) ||
    !Number.isSafeInteger(resolved.halfAfterConsecutiveLosses) ||
    !Number.isSafeInteger(resolved.negativeNetAfterClosedOutcomes) ||
    resolved.reduceAfterConsecutiveLosses < 1 ||
    resolved.halfAfterConsecutiveLosses < resolved.reduceAfterConsecutiveLosses ||
    resolved.negativeNetAfterClosedOutcomes < 1 ||
    !Number.isFinite(resolved.reducedMultiplier) ||
    !Number.isFinite(resolved.halfMultiplier) ||
    resolved.reducedMultiplier <= 0 ||
    resolved.reducedMultiplier > 1 ||
    resolved.halfMultiplier <= 0 ||
    resolved.halfMultiplier > 1 ||
    resolved.halfMultiplier > resolved.reducedMultiplier
  ) {
    throw new Error("invalid outcome feedback policy");
  }
  return Object.freeze(resolved);
}

export type FinanceOutcomeFeedbackRecent = Readonly<{
  instrument: string;
  realizedPnl: number;
  closedAt: string;
}>;

export type FinanceOutcomeFeedbackReason =
  | "no_closed_outcomes"
  | "no_reduction"
  | "consecutive_losses_reduced"
  | "consecutive_losses_halved"
  | "negative_net_realized_pnl"
  | "ledger_unavailable";

export type FinanceOutcomeFeedback = Readonly<{
  schemaVersion: typeof FINANCE_OUTCOME_FEEDBACK_SCHEMA;
  status: "read" | "unavailable";
  basis: "gross_fill_price_only";
  closedOutcomeCount: number;
  netRealizedPnl: number;
  winningCount: number;
  losingCount: number;
  /** Consecutive losing closes, newest first. A break-even or winning close resets it. */
  consecutiveLosses: number;
  /** Applied to the next buy's risk fraction; always <= 1. */
  riskMultiplier: number;
  reason: FinanceOutcomeFeedbackReason;
  recent: readonly FinanceOutcomeFeedbackRecent[];
  boundary: "actual_realized_price_pnl_not_fees_or_forward_return";
  executionAuthority: "none";
}>;

function latestFillTimePerInstrument(
  receipts: readonly FinanceExecutionReceipt[],
): ReadonlyMap<string, string> {
  const latest = new Map<string, { at: string; ms: number }>();
  for (const receipt of receipts) {
    const instrument = receipt.instrument.trim().toUpperCase();
    const at = receipt.fill.filledAt;
    const ms = Date.parse(at);
    if (!instrument || !Number.isFinite(ms)) {
      continue;
    }
    const prior = latest.get(instrument);
    if (prior === undefined || ms > prior.ms) {
      latest.set(instrument, { at, ms });
    }
  }
  return new Map([...latest].map(([instrument, value]) => [instrument, value.at]));
}

function unavailable(reason = "ledger_unavailable" as const): FinanceOutcomeFeedback {
  return Object.freeze({
    schemaVersion: FINANCE_OUTCOME_FEEDBACK_SCHEMA,
    status: "unavailable",
    basis: "gross_fill_price_only",
    closedOutcomeCount: 0,
    netRealizedPnl: 0,
    winningCount: 0,
    losingCount: 0,
    consecutiveLosses: 0,
    riskMultiplier: 1,
    reason,
    recent: Object.freeze([]),
    boundary: "actual_realized_price_pnl_not_fees_or_forward_return" as const,
    executionAuthority: "none" as const,
  });
}

/**
 * Pure summarizer. A flat instrument is a closed outcome only when the receipt stream
 * proves when it closed; a position without that provenance is reported as open/unknown
 * and cannot affect the multiplier.
 */
export function summarizeFinanceOutcomeFeedback(params: {
  positions: readonly FinancePosition[];
  receipts: readonly FinanceExecutionReceipt[];
  maxRecent?: number;
  policy?: FinanceOutcomeFeedbackPolicy;
}): FinanceOutcomeFeedback {
  const policy = resolvePolicy(params.policy);
  const maxRecent = params.maxRecent ?? 10;
  if (!Number.isSafeInteger(maxRecent) || maxRecent <= 0) {
    throw new Error("outcome feedback maxRecent must be a positive integer");
  }
  const latestFill = latestFillTimePerInstrument(params.receipts);
  const closed = params.positions
    .flatMap((position) => {
      const instrument = position.instrument.trim().toUpperCase();
      const closedAt = latestFill.get(instrument);
      if (
        position.quantity !== 0 ||
        !Number.isFinite(position.realizedPnl) ||
        closedAt === undefined
      ) {
        return [];
      }
      return [{ instrument, realizedPnl: position.realizedPnl, closedAt }];
    })
    .toSorted((left, right) => Date.parse(right.closedAt) - Date.parse(left.closedAt));
  const recent = Object.freeze(closed.slice(0, maxRecent));
  const netRealizedPnl = closed.reduce((sum, outcome) => sum + outcome.realizedPnl, 0);
  const winningCount = closed.filter((outcome) => outcome.realizedPnl > 0).length;
  const losingCount = closed.filter((outcome) => outcome.realizedPnl < 0).length;
  let consecutiveLosses = 0;
  for (const outcome of recent) {
    if (outcome.realizedPnl >= 0) {
      break;
    }
    consecutiveLosses += 1;
  }

  let riskMultiplier = 1;
  let reason: FinanceOutcomeFeedbackReason =
    closed.length === 0 ? "no_closed_outcomes" : "no_reduction";
  if (consecutiveLosses >= policy.halfAfterConsecutiveLosses) {
    riskMultiplier = policy.halfMultiplier;
    reason = "consecutive_losses_halved";
  } else if (consecutiveLosses >= policy.reduceAfterConsecutiveLosses) {
    riskMultiplier = policy.reducedMultiplier;
    reason = "consecutive_losses_reduced";
  } else if (closed.length >= policy.negativeNetAfterClosedOutcomes && netRealizedPnl < 0) {
    riskMultiplier = policy.reducedMultiplier;
    reason = "negative_net_realized_pnl";
  }

  return Object.freeze({
    schemaVersion: FINANCE_OUTCOME_FEEDBACK_SCHEMA,
    status: "read",
    basis: "gross_fill_price_only" as const,
    closedOutcomeCount: closed.length,
    netRealizedPnl,
    winningCount,
    losingCount,
    consecutiveLosses,
    riskMultiplier,
    reason,
    recent,
    boundary: "actual_realized_price_pnl_not_fees_or_forward_return" as const,
    executionAuthority: "none" as const,
  });
}

function receiptsForBroker(
  receipts: readonly FinanceExecutionReceipt[],
  venue: string,
): readonly FinanceExecutionReceipt[] {
  const broker = venueBroker(venue);
  if (broker === "paper") {
    return receipts.filter((receipt) => receipt.adapterKind === "paper");
  }
  return receipts.filter(
    (receipt) => receipt.adapterKind === "venue" && venueBroker(receipt.venue) === broker,
  );
}

/**
 * Read the account's own receipt book and summarize it. A broker/venue filter is applied
 * so a paper rehearsal can never set the risk multiplier for a venue run (or the reverse).
 */
export async function readFinanceOutcomeFeedback(params: {
  directory: string;
  asOf: string;
  /** Canonical venue scope (`moomoo:paper`, `alpaca:paper`, `paper`). */
  venue: string;
  /** When present, read only this account's receipt book instead of the whole ledger. */
  accountId?: string;
  maxRecent?: number;
  policy?: FinanceOutcomeFeedbackPolicy;
}): Promise<FinanceOutcomeFeedback> {
  try {
    if (params.accountId?.trim()) {
      const accountRead = await readFinanceAccountPositionLedger(
        params.directory,
        { accountId: params.accountId, venue: params.venue },
        { signal: AbortSignal.timeout(120_000) },
      );
      // The account reader has no asOf cutoff (unlike readFinancePositionLedger). Without this
      // filter the account branch would score outcomes using fills AFTER asOf — a look-ahead that
      // leaks future results into the risk multiplier. Apply the same cutoff the non-account
      // branch gets, then re-project positions from the bounded receipts so realizedPnl and
      // open/closed state stay consistent with what was visible at asOf.
      const cutoff = Date.parse(params.asOf);
      if (!Number.isFinite(cutoff)) {
        throw new Error("asOf must be an ISO datetime");
      }
      const receipts = accountRead.receipts.filter(
        (receipt) => Date.parse(receipt.fill.filledAt) <= cutoff,
      );
      const adjustments = accountRead.adjustments.filter(
        (adjustment) => Date.parse(adjustment.recordedAt) <= cutoff,
      );
      const positions = projectFinancePositions({ receipts, adjustments }).positions;
      return summarizeFinanceOutcomeFeedback({
        positions,
        receipts,
        ...(params.maxRecent === undefined ? {} : { maxRecent: params.maxRecent }),
        ...(params.policy === undefined ? {} : { policy: params.policy }),
      });
    }
    const ledger = await readFinancePositionLedger(params.directory, { asOf: params.asOf });
    const receipts = receiptsForBroker(ledger.receipts, params.venue);
    const book = projectFinancePositions({ receipts, marks: ledger.marks });
    return summarizeFinanceOutcomeFeedback({
      positions: book.positions,
      receipts,
      ...(params.maxRecent === undefined ? {} : { maxRecent: params.maxRecent }),
      ...(params.policy === undefined ? {} : { policy: params.policy }),
    });
  } catch {
    return unavailable();
  }
}
