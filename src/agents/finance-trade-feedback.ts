/**
 * One bounded feedback card for the next trade.
 *
 * It answers two questions only: what did the last decisions actually earn or lose, and
 * what did this book previously think about this instrument? The card is deterministic,
 * capped at a few hundred characters, and contains no forecast or chain of thought. A
 * larger reflection would cost prompt budget on every trade without making an
 * unpredictable market more predictable.
 */
import type {
  FinanceOutcomeFeedback,
  FinanceOutcomeFeedbackPolicy,
  FinanceOutcomeFeedbackRecent,
} from "./finance-outcome-feedback.js";
import { readFinanceOutcomeFeedback } from "./finance-outcome-feedback.js";
import { buildFinanceThesisDecisionContext } from "./finance-thesis-decision-context.js";
import { readFinanceTradeJournal, type FinanceTradeJournalEntry } from "./finance-trade-journal.js";

export const FINANCE_TRADE_FEEDBACK_SCHEMA = "lcx_finance_trade_feedback_v1" as const;

export type FinanceTradeExpectation = Readonly<{
  instrument: string;
  claim: string;
  variantView?: string;
  catalyst?: string;
  invalidation?: string;
  horizon?: string;
  validUntil?: string;
}>;

export type FinanceTradeFeedback = Readonly<{
  schemaVersion: typeof FINANCE_TRADE_FEEDBACK_SCHEMA;
  asOf: string;
  status: "read" | "unavailable";
  outcome: FinanceOutcomeFeedback;
  /** The latest prior decision for this instrument, when one was journaled. */
  priorThought: FinanceTradeJournalEntry | null;
  /** The latest realized close for this instrument, when the ledger proves one. */
  priorOutcome: FinanceOutcomeFeedbackRecent | null;
  /** The active forward expectation for this instrument, when one is open. */
  expectation: FinanceTradeExpectation | null;
  /** One deterministic lesson from the prior decision's actual result, when both exist. */
  lesson: string | null;
  /** Settlement-lite: did the prior direction hit, miss, or remain open? */
  predictionResult: "hit" | "miss" | "flat" | "pending" | null;
  text: string;
  boundary: "actual_outcomes_and_one_prior_thesis_not_a_forecast";
  executionAuthority: "none";
}>;

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

function shortDate(value: string): string {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : value;
}

/**
 * A fixed three-question reflection, reduced to one deterministic sentence:
 * did the prior direction make or lose money, and what should the next decision
 * demand? It never invents a lesson when the outcome is unknown.
 */
function deriveLesson(
  priorThought: FinanceTradeJournalEntry | null,
  priorOutcome: FinanceOutcomeFeedbackRecent | null,
): string | null {
  if (priorThought === null || priorOutcome === null) {
    return null;
  }
  const pnl = priorOutcome.realizedPnl;
  if (priorThought.side === "buy") {
    return pnl < 0
      ? `prior buy lost ${Math.abs(pnl).toFixed(2)}; demand fresh evidence before repeating`
      : pnl > 0
        ? `prior buy earned ${pnl.toFixed(2)}; keep the same invalidation discipline`
        : null;
  }
  return `prior exit realized ${pnl.toFixed(2)}; check whether the exit thesis was right`;
}

function derivePredictionResult(
  priorThought: FinanceTradeJournalEntry | null,
  priorOutcome: FinanceOutcomeFeedbackRecent | null,
): FinanceTradeFeedback["predictionResult"] {
  if (priorThought === null || priorThought.side === "sell") {
    return null;
  }
  if (priorOutcome === null) {
    return "pending";
  }
  return priorOutcome.realizedPnl > 0 ? "hit" : priorOutcome.realizedPnl < 0 ? "miss" : "flat";
}

export function compactFinanceTradeFeedback(params: {
  asOf: string;
  outcome: FinanceOutcomeFeedback;
  instrument?: string;
  priorThought?: FinanceTradeJournalEntry | null;
  expectation?: FinanceTradeExpectation | null;
  maxChars?: number;
}): FinanceTradeFeedback {
  const maxChars = Math.min(800, Math.max(160, params.maxChars ?? 420));
  const instrument = params.instrument?.trim().toUpperCase();
  const priorOutcome =
    instrument === undefined
      ? null
      : (params.outcome.recent.find((entry) => entry.instrument === instrument) ?? null);
  const priorThought =
    params.priorThought !== null && params.priorThought !== undefined ? params.priorThought : null;
  const expectation =
    params.expectation !== null && params.expectation !== undefined ? params.expectation : null;
  const lesson = deriveLesson(priorThought, priorOutcome);
  const predictionResult = derivePredictionResult(priorThought, priorOutcome);
  const hasHistory = params.outcome.closedOutcomeCount > 0 || priorThought !== null;
  const base = hasHistory
    ? `closed=${params.outcome.closedOutcomeCount} net=${params.outcome.netRealizedPnl.toFixed(2)} ` +
      `lossStreak=${params.outcome.consecutiveLosses} risk=${params.outcome.riskMultiplier} ` +
      `(${params.outcome.reason})`
    : "no prior trade feedback";
  const lines = [base];
  if (priorOutcome !== null) {
    lines.push(
      `lastClose=${priorOutcome.instrument} ${priorOutcome.realizedPnl.toFixed(2)} at ${shortDate(priorOutcome.closedAt)}`,
    );
  }
  if (priorThought !== null) {
    lines.push(
      `prior=${priorThought.status} ${priorThought.side} ${shortDate(priorThought.at)} "${priorThought.thesis}"` +
        (priorThought.targetPrice === undefined ? "" : ` target=${priorThought.targetPrice}`) +
        (priorThought.targetProbability === undefined
          ? ""
          : ` p=${priorThought.targetProbability}`),
    );
  }
  if (expectation !== null) {
    lines.push(
      `expectation="${expectation.claim}"` +
        (expectation.variantView === undefined ? "" : ` variant="${expectation.variantView}"`) +
        (expectation.invalidation === undefined
          ? ""
          : ` invalidates="${expectation.invalidation}"`),
    );
  }
  if (lesson !== null) {
    lines.push(`lesson="${lesson}"`);
  }
  if (predictionResult !== null) {
    lines.push(`prediction=${predictionResult}`);
  }
  const text = truncate(lines.join("; "), maxChars);
  return Object.freeze({
    schemaVersion: FINANCE_TRADE_FEEDBACK_SCHEMA,
    asOf: params.asOf,
    status:
      params.outcome.status === "read" || priorThought !== null || expectation !== null
        ? ("read" as const)
        : ("unavailable" as const),
    outcome: params.outcome,
    priorThought,
    priorOutcome,
    expectation,
    lesson,
    predictionResult,
    text,
    boundary: "actual_outcomes_and_one_prior_thesis_not_a_forecast" as const,
    executionAuthority: "none" as const,
  });
}

export async function readFinanceTradeFeedback(params: {
  directory: string;
  asOf: string;
  venue: string;
  accountId?: string;
  instrument?: string;
  expectation?: FinanceTradeExpectation;
  policy?: FinanceOutcomeFeedbackPolicy;
  maxChars?: number;
}): Promise<FinanceTradeFeedback> {
  const instrument = params.instrument?.trim().toUpperCase();
  const [outcome, journal, expectationContext] = await Promise.all([
    readFinanceOutcomeFeedback({
      directory: params.directory,
      asOf: params.asOf,
      venue: params.venue,
      ...(params.accountId === undefined ? {} : { accountId: params.accountId }),
      ...(params.policy === undefined ? {} : { policy: params.policy }),
    }),
    readFinanceTradeJournal(params.directory, {
      asOf: params.asOf,
      limit: 1,
      ...(params.accountId === undefined ? {} : { accountId: params.accountId }),
      venue: params.venue,
      ...(instrument === undefined ? {} : { instrument }),
    }),
    instrument === undefined
      ? Promise.resolve(undefined)
      : buildFinanceThesisDecisionContext({
          directory: params.directory,
          asOf: params.asOf,
          instruments: [instrument],
        }).catch(() => undefined),
  ]);
  const thesis = expectationContext?.theses.find(
    (entry) => entry.instrument.trim().toUpperCase() === instrument,
  );
  const expectation =
    params.expectation ??
    (thesis === undefined
      ? null
      : {
          instrument: thesis.instrument,
          claim: thesis.claim,
          ...(thesis.expectationGap?.variantView === null ||
          thesis.expectationGap?.variantView === undefined
            ? {}
            : { variantView: thesis.expectationGap.variantView }),
          ...(thesis.expectationGap?.catalyst === null ||
          thesis.expectationGap?.catalyst === undefined
            ? {}
            : { catalyst: thesis.expectationGap.catalyst }),
          ...(thesis.expectationGap?.invalidation === null ||
          thesis.expectationGap?.invalidation === undefined
            ? {}
            : { invalidation: thesis.expectationGap.invalidation }),
          ...(thesis.applicability === undefined
            ? {}
            : {
                horizon: thesis.applicability.horizon,
                validUntil: thesis.applicability.validUntil,
              }),
        });
  return compactFinanceTradeFeedback({
    asOf: params.asOf,
    outcome,
    ...(instrument === undefined ? {} : { instrument }),
    priorThought: journal[0] ?? null,
    expectation,
    ...(params.maxChars === undefined ? {} : { maxChars: params.maxChars }),
  });
}
