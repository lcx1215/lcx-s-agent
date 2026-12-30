import { readFinanceAccountEconomicFeedback } from "./finance-account-economic-feedback.js";
import { financeAlpacaMarketSessionIssue } from "./finance-alpaca-market-calendar.js";
import {
  compileFinanceAlpacaOrderIntent,
  runFinanceAlpacaOrder,
  type FinanceAlpacaRunRequest,
  type FinanceAlpacaRunResult,
} from "./finance-alpaca-run.js";
import { AlpacaSafetyQuoteReadError } from "./finance-alpaca-safety-provider.js";
import { FinanceAccountReadError } from "./finance-alpaca-safety-transport.js";
import {
  readFinanceBrokerExitFeedback,
  readFinanceBrokerProfitFeedback,
} from "./finance-broker-profit-feedback.js";
import { caseflowFingerprint } from "./finance-caseflow.js";
import {
  executionQuoteIssue,
  recordCycleFill,
  type FinanceDailyCycleParams,
  type FinanceDailyCycleExecutionQuote,
} from "./finance-daily-cycle.js";
import { readFinanceDailyDecisionHistory } from "./finance-daily-decision-history.js";
import { hasEarningsWithin, readFinanceEarningsCalendar } from "./finance-earnings-calendar.js";
import {
  accountCeilingCaps,
  capacityFundingBudget,
  freshExecutionCapacity,
} from "./finance-execution-capacity.js";
import {
  financeExecutionGrossExposureIssue,
  FinanceExecutionSafetyFactsError,
  FinanceExecutionSafetyTerminalFailureError,
  FinanceExecutionSafetyUncertainError,
  readFinanceExecutionSafetyClaims,
} from "./finance-execution-safety.js";
import {
  appendFinanceIntradayOutcome,
  FinanceIntradayDecisionReviewReceiptSchema,
  readFinanceIntradayOutcome,
  readFinanceIntradayDecisions,
  readFinanceIntradayStrategyFeedback,
  type FinanceIntradayDecisionRecord,
  type FinanceIntradayDecisionReviewReceipt,
  type FinanceIntradayOutcomeInput,
} from "./finance-intraday-control-ledger.js";
import {
  conditionFinanceRiskFraction,
  financeEdgeCohortFromMethod,
  shouldBlockFinanceEntry,
} from "./finance-intraday-edge.js";
import {
  FINANCE_INTRADAY_RULE_FORMS,
  type FinanceIntradayActiveRuleContract,
  resolveFinanceIntradayActiveRuleContract,
  summarizeFinanceIntradayRule,
} from "./finance-intraday-paper.js";
import {
  readFinanceIntradayOwnedPositions,
  receiptsForIntradayStrategy,
} from "./finance-intraday-position.js";
import { DEFAULT_FINANCE_CLASS_RULES } from "./finance-mandate.js";
import {
  compileFinanceMoomooOrderIntent,
  runFinanceMoomooOrder,
  type FinanceMoomooRunResult,
} from "./finance-moomoo-run.js";
import {
  discoveryContextForInstrument,
  readOpportunityDiscovery,
} from "./finance-opportunity-discovery.js";
import {
  readFinanceResearchPortfolioPlan,
  financeStrategyCapitalBudget,
  validateFinancePortfolioPlan,
  type FinanceStrategyCapitalBudget,
} from "./finance-portfolio-composition.js";
import { readFinancePositionRecords } from "./finance-position-ledger.js";
import {
  readLatestFinanceReflection,
  renderFinanceTrackRecord,
} from "./finance-reflection-cycle.js";
import { readFinanceResearchEquityUniverseSnapshot } from "./finance-research-runner.js";
import { readFinanceStrategyRuleLedger } from "./finance-strategy-rule-ledger.js";
import { buildFinanceThesisDecisionContext } from "./finance-thesis-decision-context.js";
import {
  FINANCE_INTRADAY_TRADE_DECISION_REVIEW_SCHEMA,
  FINANCE_INTRADAY_QUOTE_APPROVAL_POLICY,
  FINANCE_TRADE_DECISION_REVIEW_TIMEOUT_MS,
  isValidFinanceTradeDecisionReviewResult,
  type FinanceIntradayTradeDecisionReviewRequest,
  type FinanceTradeDecisionReviewResult,
  type FinanceTradeDecisionReviewer,
} from "./finance-trade-decision-review.js";
import {
  FINANCE_TRADE_REVIEW_INITIAL_MODEL_CALLS,
  FINANCE_TRADE_REVIEW_MAX_MODEL_CALLS,
} from "./finance-trade-review-evidence.js";
import { venueBroker } from "./finance-venue.js";
import { buildFinanceWorldOpportunityContext } from "./finance-world-opportunity-context.js";

type Controller = Required<
  Pick<
    FinanceDailyCycleParams,
    "accountId" | "accountBookProvider" | "executionQuoteProvider" | "createSafetyContext"
  >
> & {
  venue?: string;
  prepareExecutionQuote?: Controller["executionQuoteProvider"];
};

// Race only preparation reads, never a venue dispatch or its durable receipt.
// Providers that ignore cancellation may finish later; their result cannot resume execution.
class PreparationDeadlineError extends Error {
  constructor(
    readonly cleanupStatus?: "confirmed" | "unconfirmed",
    readonly account?: FinanceAccountReadError["diagnostic"],
  ) {
    super("intraday preparation deadline exceeded");
  }
}

function waitForPreparation<T>(
  caller: AbortSignal,
  read: (signal: AbortSignal) => Promise<T>,
  timeoutMs = 120_000,
  confirmAccountCleanup = false,
): Promise<T> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([caller, deadline]);
  return new Promise<T>((resolve, reject) => {
    let pending: Promise<T> | undefined;
    let aborting = false;
    const onAbort = () => {
      if (aborting) {
        return;
      }
      aborting = true;
      signal.removeEventListener("abort", onAbort);
      if (!confirmAccountCleanup) {
        reject(
          caller.aborted
            ? new Error("intraday preparation cancelled")
            : new PreparationDeadlineError(),
        );
        return;
      }
      // The execution deadline is unchanged. Only local cleanup is observed here;
      // a late account result can never resume the candidate.
      void (async () => {
        await Promise.resolve();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const failure = await Promise.race([
            pending?.then(
              () => undefined,
              (error: unknown) => error,
            ) ?? Promise.resolve(undefined),
            new Promise<undefined>((resolve) => {
              timer = setTimeout(() => resolve(undefined), 2000);
            }),
          ]);
          const account =
            failure instanceof FinanceAccountReadError ? failure.diagnostic : undefined;
          const cleanupStatus =
            account?.cleanupStatus ??
            (failure instanceof FinanceExecutionSafetyFactsError
              ? failure.provider?.transport?.cleanupStatus
              : undefined) ??
            "unconfirmed";
          reject(new PreparationDeadlineError(cleanupStatus, account));
        } finally {
          if (timer) {
            clearTimeout(timer);
          }
        }
      })();
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      pending = read(signal);
      void pending.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted) {
            onAbort();
          } else {
            resolve(value);
          }
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted) {
            onAbort();
          } else {
            reject(error);
          }
        },
      );
    } catch (error) {
      signal.removeEventListener("abort", onAbort);
      reject(error);
    }
  });
}

/**
 * How far a refreshed buy may drift in notional before it counts as a different
 * decision. A buy's share count is derived from the notional cap, so a price move
 * changes the count while leaving the approved notional intact — requiring the exact
 * reviewed share count refused every approve the moment the price ticked. 2% keeps
 * the approved economics while letting the count follow the price. A sell tranche is
 * an owned-quantity decision and is never widened by this.
 */
const FINANCE_INTRADAY_QUOTE_RESIZE_TOLERANCE = 0.02;

/**
 * Slippage allowance on the one side of the book the order actually trades against: a buy
 * pays the ask, a sell receives the bid. 2 bps absorbs sub-cent clock drift; a larger move
 * on that side still forces a re-review. The other side is never compared (see
 * reviewedQuoteComparison) — it does not price the order.
 */
const FINANCE_INTRADAY_QUOTE_PRICE_BAND = 0.0002;

/**
 * Whether a refreshed quote resized the reviewed intent beyond what the review covers.
 * An exact share count always passes. A buy may change its count with the price as long
 * as the executed notional stays within the reviewed notional plus tolerance; a sell
 * tranche is an owned-quantity decision, so any change is a resize.
 */
export function resizedReviewedIntent(params: {
  reviewedQuantity: number;
  reviewedNotional: number;
  nextQuantity: number;
  nextPrice: number;
  side: string;
  /** True only when the review itself carried a smaller size proposal. */
  allowShrink?: boolean;
}): boolean {
  if (params.nextQuantity === params.reviewedQuantity) {
    return false;
  }
  if (params.allowShrink === true && params.nextQuantity < params.reviewedQuantity) {
    return false;
  }
  if (params.side !== "buy") {
    return true;
  }
  return (
    params.nextQuantity * params.nextPrice >
    params.reviewedNotional * (1 + FINANCE_INTRADAY_QUOTE_RESIZE_TOLERANCE) + 1e-6
  );
}

function reviewedQuoteComparison(
  review: FinanceIntradayDecisionReviewReceipt,
  quote: FinanceDailyCycleExecutionQuote,
): { status: "unchanged" | "inside_reviewed_bid_ask" } | { status: "refused"; reason: string } {
  const reviewed = review.request.candidates[0].executionQuote;
  if (
    quote.sourceUrlOrArtifact !== reviewed.sourceUrlOrArtifact ||
    quote.feed !== reviewed.feed ||
    quote.priceBasis !== reviewed.priceBasis ||
    quote.maxAgeMs !== reviewed.maxAgeMs ||
    Date.parse(quote.referencePriceAt) < Date.parse(reviewed.referencePriceAt)
  ) {
    return {
      status: "refused",
      reason: "intraday reviewed quote provenance or age policy changed",
    };
  }
  if (quote.bidPrice === reviewed.bidPrice && quote.askPrice === reviewed.askPrice) {
    return { status: "unchanged" };
  }
  // Only a reviewer that declared this scope can approve an improved refresh.
  // No price tolerance or authority is inferred for legacy review receipts.
  // A buy pays the ask and a sell receives the bid: the other side of the book does not
  // price the order. Requiring both sides no-worse refused every buy whose bid ticked down
  // while its ask actually improved — the live case was a 6.3 bps ask drop voided by a
  // bid drop. Compare only the side the order trades against, within the slippage band.
  const buy = review.request.candidates[0].side === "buy";
  if (
    review.quoteApprovalPolicy === FINANCE_INTRADAY_QUOTE_APPROVAL_POLICY &&
    reviewed.bidPrice !== undefined &&
    reviewed.askPrice !== undefined &&
    quote.bidPrice !== undefined &&
    quote.askPrice !== undefined &&
    (buy
      ? quote.askPrice <= reviewed.askPrice * (1 + FINANCE_INTRADAY_QUOTE_PRICE_BAND)
      : quote.bidPrice >= reviewed.bidPrice * (1 - FINANCE_INTRADAY_QUOTE_PRICE_BAND))
  ) {
    return { status: "inside_reviewed_bid_ask" };
  }
  return {
    status: "refused",
    reason: "intraday reviewed execution prices changed; a new model review is required",
  };
}

function reviewQuoteSnapshot(quote: FinanceDailyCycleExecutionQuote, asOfMs: number) {
  return {
    referencePrice: quote.referencePrice,
    referencePriceAt: quote.referencePriceAt,
    ...(quote.bidPrice === undefined ? {} : { bidPrice: quote.bidPrice }),
    ...(quote.askPrice === undefined ? {} : { askPrice: quote.askPrice }),
    ...(quote.feed === undefined ? {} : { feed: quote.feed }),
    ...(quote.priceBasis === undefined ? {} : { priceBasis: quote.priceBasis }),
    sourceUrlOrArtifact: quote.sourceUrlOrArtifact,
    // A broker quote timestamp can sit a few ms ahead of the local clock (IEX skew), which
    // made ageMs negative and tripped the receipt schema (`expected number to be >=0`).
    // Clamp the skew to 0; freshness is still judged against the real quote elsewhere.
    ageMs: Math.max(0, asOfMs - Date.parse(quote.referencePriceAt)),
    maxAgeMs: quote.maxAgeMs,
  };
}

async function managedDynamicExitProofIssue(
  directory: string,
  decision: FinanceIntradayDecisionRecord,
  accountId: string,
  contract: FinanceIntradayActiveRuleContract,
  venue: string,
): Promise<string | null> {
  const binding = decision.input.strategyBinding;
  const proof = binding?.managedExitProof;
  if (!proof) {
    return "dynamic-universe exit is missing its managed-position proof";
  }
  const expectedExitAction = proof.positionQuantity > 0 ? "sell" : "buy";
  const expectedEntryAction = proof.positionQuantity > 0 ? "buy" : "sell";
  if (
    contract.paperUniverseScope !== "fresh_us_equity_selection_v1" ||
    decision.input.action !== expectedExitAction ||
    !["opening_range_stop", "reward_target", "pre_close", "opening_range_flip_exit"].includes(
      decision.input.reason,
    ) ||
    proof.accountId !== accountId ||
    proof.positionQuantity === 0
  ) {
    return "dynamic-universe exit proof is outside the opted-in Paper exit contract";
  }
  const decisions = await readFinanceIntradayDecisions(directory, {
    instrument: decision.input.instrument,
  });
  const entry = decisions.find((record) => record.ref === proof.entryDecisionRef);
  if (
    !entry ||
    entry.input.action !== expectedEntryAction ||
    entry.input.instrument !== decision.input.instrument ||
    entry.input.strategyRule !== contract.ruleId ||
    entry.input.strategyBinding?.scope !== "system_universe" ||
    entry.input.strategyBinding.declarationRef !== contract.declarationRef ||
    entry.input.strategyBinding.activationRef !== contract.activationRef
  ) {
    return "dynamic-universe exit entry decision is not bound to the active strategy activation";
  }
  const positionRecords = await readFinancePositionRecords(directory);
  const entryReceipt = positionRecords.receipts.find(
    (receipt) => receipt.receiptId === proof.entryReceiptId,
  );
  if (
    !entryReceipt ||
    entryReceipt.adapterKind !== "venue" ||
    entryReceipt.venue !== venue ||
    entryReceipt.accountId !== accountId ||
    entryReceipt.instrument !== decision.input.instrument ||
    entryReceipt.intentId !== `intent:${entry.input.signalId}` ||
    entryReceipt.side !== expectedEntryAction ||
    entryReceipt.fill.filledQuantity <= 0 ||
    entryReceipt.fill.terminalOrderIdentity?.terminal !== true ||
    !entryReceipt.fill.terminalOrderIdentity.orderId.trim()
  ) {
    return "dynamic-universe exit lacks its same-account terminal Paper entry receipt";
  }
  const ownedActions = new Map(
    decisions
      .filter(
        (record) =>
          record.input.strategyRule === contract.ruleId &&
          record.input.strategyBinding?.declarationRef === contract.declarationRef &&
          record.input.strategyBinding?.activationRef === contract.activationRef,
      )
      .map((record) => [record.input.signalId, record.input.action] as const),
  );
  const boundReceipts = positionRecords.receipts.filter(
    (receipt) =>
      receipt.adapterKind === "venue" &&
      receipt.venue === venue &&
      receipt.accountId === accountId &&
      receipt.instrument === decision.input.instrument &&
      receipt.intentId.startsWith("intent:") &&
      receipt.fill.filledQuantity > 0 &&
      receipt.fill.terminalOrderIdentity?.terminal === true &&
      ownedActions.get(receipt.intentId.slice("intent:".length)) === receipt.side,
  );
  const book = await readFinanceIntradayOwnedPositions({
    directory,
    accountId,
    venue,
    receipts: boundReceipts,
  });
  const currentQuantity =
    book.positions.find((position) => position.instrument === decision.input.instrument)
      ?.quantity ?? 0;
  if (
    !Number.isFinite(currentQuantity) ||
    currentQuantity === 0 ||
    Math.abs(currentQuantity - proof.positionQuantity) > 1e-6
  ) {
    return "dynamic-universe exit proof does not match the canonical current owned quantity";
  }
  return null;
}

async function strategyBindingIssue(
  directory: string,
  decision: FinanceIntradayDecisionRecord,
  asOf: string,
  accountId: string,
  venue: string,
): Promise<string | FinanceIntradayActiveRuleContract> {
  const binding = decision.input.strategyBinding;
  if (!binding) {
    return "legacy intraday decision has no active-strategy provenance";
  }
  if (binding.scope === "explicit_diagnostic") {
    return "diagnostic ticker override cannot authorize Paper placement";
  }
  if (
    binding.scope === "managed_position_exit" &&
    (binding.managedExitProof === undefined ||
      decision.input.action !== (binding.managedExitProof.positionQuantity > 0 ? "sell" : "buy"))
  ) {
    return "managed-position scope only authorizes a proven existing-position exit";
  }
  const marketSession = binding.marketSession;
  if (!marketSession || marketSession.date !== decision.input.sessionDate) {
    return "intraday decision is missing its bound market-calendar session";
  }
  const marketSessionIssue = financeAlpacaMarketSessionIssue(marketSession, {
    asOf,
    maxObservedAgeMs: 5 * 60_000,
  });
  if (
    marketSessionIssue !== null ||
    Date.parse(asOf) < Date.parse(marketSession.openAt) ||
    Date.parse(asOf) >= Date.parse(marketSession.closeAt) ||
    Date.parse(decision.input.referencePriceAt) < Date.parse(marketSession.openAt) ||
    Date.parse(decision.input.referencePriceAt) >= Date.parse(marketSession.closeAt)
  ) {
    return marketSessionIssue ?? "intraday decision is outside its bound market-calendar session";
  }
  const { ledger } = await readFinanceStrategyRuleLedger(directory);
  const protectiveExitDecision =
    (decision.input.action === "sell" && decision.input.positionEffect !== "open") ||
    (decision.input.action === "buy" && decision.input.positionEffect === "close");
  const retiredExit =
    protectiveExitDecision &&
    ["opening_range_stop", "reward_target", "pre_close", "opening_range_flip_exit"].includes(
      decision.input.reason,
    ) &&
    ledger.rules.some(
      (rule) => rule.ruleId === decision.input.strategyRule && rule.state === "retired",
    );
  // The decision names its own rule and activation; the tick may run several rules over
  // one instrument, so "exactly one active rule" is no longer the binding identity.
  const matching = ledger.rules.filter(
    (rule) =>
      FINANCE_INTRADAY_RULE_FORMS.includes(
        rule.form as (typeof FINANCE_INTRADAY_RULE_FORMS)[number],
      ) &&
      rule.ruleId === decision.input.strategyRule &&
      (retiredExit ? rule.state === "retired" : rule.state === "active"),
  );
  if (matching.length !== 1) {
    return "intraday strategy is missing, ambiguous, or no longer active";
  }
  let contract;
  try {
    contract = resolveFinanceIntradayActiveRuleContract(matching[0], {
      allowRetiredExit: retiredExit,
    });
  } catch (error) {
    return error instanceof Error ? error.message : "intraday strategy contract is incompatible";
  }
  if (
    binding.declarationRef !== contract.declarationRef ||
    binding.activationRef !== contract.activationRef ||
    JSON.stringify([...binding.declaredInstruments].toSorted()) !==
      JSON.stringify([...contract.instruments].toSorted()) ||
    binding.parameters.openingRangeBars !== contract.openingRangeBars ||
    binding.parameters.rewardRisk !== contract.rewardRisk ||
    binding.parameters.intervalSeconds !== contract.intervalSeconds ||
    binding.parameters.feed !== contract.feed
  ) {
    return "intraday signal provenance does not match the currently active strategy contract";
  }
  if (!contract.eligibility.automatedPaperPlacementAllowed) {
    return `intraday strategy eligibility blocks Paper placement: ${contract.eligibility.status}`;
  }
  const managedDynamicExit = binding.managedExitProof !== undefined;
  const dynamicSystemScope =
    binding.scope === "system_universe" &&
    contract.paperUniverseScope === "fresh_us_equity_selection_v1";
  if (
    contract.paperUniverseScope === "fresh_us_equity_selection_v1" &&
    !dynamicSystemScope &&
    !managedDynamicExit
  ) {
    return "dynamic-universe placement requires a fresh selected scope or a proven managed exit";
  }
  if (
    !contract.instruments.includes(decision.input.instrument.toUpperCase()) &&
    !managedDynamicExit &&
    !dynamicSystemScope
  ) {
    return "intraday signal instrument is outside the active strategy execution scope";
  }
  if (managedDynamicExit) {
    if (retiredExit && contract.paperUniverseScope !== "fresh_us_equity_selection_v1") {
      return "retired exits use the existing retired-strategy proof path";
    }
    const issue = await managedDynamicExitProofIssue(
      directory,
      decision,
      accountId,
      contract,
      venue,
    );
    if (issue) {
      return issue;
    }
  }
  if (retiredExit) {
    const records = await readFinancePositionRecords(directory);
    const decisions = await readFinanceIntradayDecisions(directory, {
      instrument: decision.input.instrument,
    });
    const receipts = receiptsForIntradayStrategy(records.receipts, accountId, venue).filter(
      (receipt) => receipt.instrument === decision.input.instrument,
    );
    const boundReceipts = receipts.filter((receipt) =>
      decisions.some(
        (record) =>
          `intent:${record.input.signalId}` === receipt.intentId &&
          record.input.action === receipt.side &&
          record.input.strategyRule === decision.input.strategyRule &&
          record.input.strategyBinding?.declarationRef === binding.declarationRef &&
          record.input.strategyBinding?.activationRef === binding.activationRef &&
          record.input.strategyBinding?.scope !== "explicit_diagnostic",
      ),
    );
    const net = async (items: typeof receipts) =>
      (
        await readFinanceIntradayOwnedPositions({ directory, accountId, venue, receipts: items })
      ).positions.find((position) => position.instrument === decision.input.instrument)?.quantity ??
      0;
    const owned = await net(boundReceipts);
    if (owned === 0 || owned !== (await net(receipts))) {
      return "retired strategy exit lacks unambiguous account-bound entry ownership";
    }
    if (decision.input.action !== (owned > 0 ? "sell" : "buy")) {
      return "retired strategy exit action does not retire the owned position";
    }
    // Retirement removes entry authority, not the obligation to close proven inventory.
    // The original declaration, session, quote, broker holding and execution gates still apply.
    return contract;
  }
  if (binding.scope === "strategy_universe" && binding.universeSnapshotRef !== undefined) {
    return "strategy-universe decision unexpectedly carries a system snapshot reference";
  }
  if (binding.scope === "system_universe" && !binding.universeSnapshotRef) {
    return "system-universe decision is missing its validated snapshot reference";
  }
  if (binding.scope === "system_universe") {
    try {
      const snapshot = readFinanceResearchEquityUniverseSnapshot(directory, asOf);
      if (
        caseflowFingerprint(snapshot) !== binding.universeSnapshotRef ||
        (!snapshot.selected.includes(decision.input.instrument.toUpperCase()) &&
          !managedDynamicExit)
      ) {
        return "system-universe signal no longer matches the current validated snapshot";
      }
    } catch {
      return "system-universe snapshot is missing, stale, or invalid";
    }
  }
  return contract;
}

type MeasuredEdgeMethod = Readonly<{
  ruleId: string;
  declarationRef: string;
  activationRef: string;
  matchedLotCount: number;
  fullyClosedEntryCount: number;
  netPnlMean: number | null;
  netPnlStandardError: number | null;
  netPnlWinRate: number | null;
  netMatchedPnl: number | null;
  edgeTrend?: string;
}>;
type MeasuredEdgeReader = (
  directory: string,
  asOf: string,
) => Promise<
  Readonly<{
    status: string;
    accounts?: readonly Readonly<{
      accountId?: string;
      venue?: string;
      methodPerformance?: Readonly<{ methods: readonly MeasuredEdgeMethod[] }>;
    }>[];
  }>
>;

const readMeasuredEdge: MeasuredEdgeReader = async (directory, asOf) => {
  const feedback = await readFinanceBrokerProfitFeedback(directory, asOf);
  if (feedback.status !== "present" || !Array.isArray(feedback.accounts)) {
    return { status: feedback.status };
  }
  return {
    status: feedback.status,
    accounts: feedback.accounts.flatMap((account) =>
      "methodPerformance" in account
        ? [
            {
              accountId: account.accountId,
              venue: account.venue,
              methodPerformance: { methods: account.methodPerformance.methods },
            },
          ]
        : [],
    ),
  };
};

/**
 * The host's measured-edge judgement for this exact rule version.
 *
 * Returns undefined when there is nothing trustworthy to condition on. A missing broker
 * read is a diagnostic gap, never a trading halt. The reviewer receives the same
 * verdict and trend, so the thinking chain and the sizing chain judge one number set.
 */
export type MeasuredEdge = Readonly<{
  multiplier: number;
  verdict: string;
  trend: string;
  /** True when the optimistic bound of the measured cohort is still negative. */
  blocked: boolean;
  blockReason: string;
}>;

export async function measureEdge(
  directory: string,
  input: FinanceIntradayDecisionRecord["input"],
  read: MeasuredEdgeReader = readMeasuredEdge,
  scope?: Readonly<{ venue?: string; accountId?: string }>,
): Promise<MeasuredEdge | undefined> {
  const binding = input.strategyBinding;
  if (!binding) {
    return undefined;
  }
  try {
    const feedback = await read(directory, new Date().toISOString());
    if (feedback.status !== "present") {
      return undefined;
    }
    // Method cohorts are venue/account-specific: never resize or block an entry on one venue
    // with closed lots measured on another venue's account.
    const accounts = (feedback.accounts ?? []).filter((account) => {
      if (scope?.venue !== undefined && account.venue !== scope.venue) {
        return false;
      }
      if (scope?.accountId !== undefined && account.accountId !== scope.accountId) {
        return false;
      }
      return true;
    });
    const methods = accounts.flatMap((account) => account.methodPerformance?.methods ?? []);
    const method = methods.find(
      (candidate) =>
        candidate.ruleId === input.strategyRule &&
        candidate.declarationRef === binding.declarationRef &&
        candidate.activationRef === binding.activationRef,
    );
    if (!method) {
      return undefined;
    }
    const conditioned = conditionFinanceRiskFraction({
      cohort: financeEdgeCohortFromMethod(method),
    });
    const entryVerdict = shouldBlockFinanceEntry({
      cohort: financeEdgeCohortFromMethod(method),
    });
    if (conditioned.multiplier < 1 || entryVerdict.blocked) {
      process.stderr.write(
        `intraday edge conditioning: ${conditioned.verdict} x${conditioned.multiplier} ` +
          `for ${input.strategyRule}: ${conditioned.reasons.join("; ")}` +
          `${entryVerdict.blocked ? ` | ${entryVerdict.reason}` : ""}\n`,
      );
    }
    return Object.freeze({
      multiplier: conditioned.multiplier,
      verdict: conditioned.verdict,
      trend: method.edgeTrend ?? "unknown",
      blocked: entryVerdict.blocked,
      blockReason: entryVerdict.reason,
    });
  } catch {
    return undefined;
  }
}

/** Backwards-compatible scalar view: only a shrinking multiplier, never a widening one. */
export async function measuredEdgeRiskFraction(
  directory: string,
  input: FinanceIntradayDecisionRecord["input"],
  read: MeasuredEdgeReader = readMeasuredEdge,
): Promise<number | undefined> {
  const measured = await measureEdge(directory, input, read);
  return measured && measured.multiplier < 1 ? measured.multiplier : undefined;
}

/**
 * Refuse a *new* position when the instrument reports inside the window. Closes and legacy
 * reduce-only sells are never gated. A provider failure returns undefined (allow) so a data
 * outage cannot freeze the book.
 */
async function earningsWindowRefusal(params: {
  directory: string;
  instrument: string;
  positionEffect?: "open" | "close";
  asOf: string;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  if (params.positionEffect !== "open") {
    return undefined;
  }
  const asOfMs = Date.parse(params.asOf);
  if (!Number.isFinite(asOfMs)) {
    return undefined;
  }
  try {
    const calendar = await readFinanceEarningsCalendar({
      directory: params.directory,
      from: params.asOf,
      to: new Date(asOfMs + 7 * 86_400_000).toISOString(),
      symbols: [params.instrument],
      ...(params.signal ? { signal: params.signal } : {}),
    });
    const hit = hasEarningsWithin(calendar.get(params.instrument) ?? [], params.asOf, 2);
    return hit === undefined ? undefined : `earnings_window:${hit.date}`;
  } catch {
    return undefined;
  }
}

export async function executeFinanceIntradayDecision(params: {
  directory: string;
  decision: FinanceIntradayDecisionRecord;
  controller: Controller;
  caps: {
    maxOrderNotional: number;
    maxInstrumentNotional: number;
    maxOrdersPerRun: number;
  };
  /** Derive the per-order ceiling from account equity instead of the declared caps. */
  capsFromEquity?: boolean;
  /** Shares of equity for the derived ceilings; omitted keeps the whole-equity ceiling. */
  capFractions?: { order?: number; instrument?: number };
  tradeDecisionReviewer?: FinanceTradeDecisionReviewer;
  signal?: AbortSignal;
  now?: () => number;
  /**
   * Venue-agnostic order dispatch. Defaults to the controller's own venue (Alpaca or moomoo,
   * selected by `venueBrokerName` below); tests inject either shape via `as never`.
   */
  runOrder?: (
    request: FinanceAlpacaRunRequest,
  ) => Promise<FinanceAlpacaRunResult | FinanceMoomooRunResult>;
  recordFill?: typeof recordCycleFill;
}) {
  const prior = await readFinanceIntradayOutcome(params.directory, params.decision.input.signalId);
  if (prior) {
    return Object.freeze({ status: "already_terminal" as const, outcome: prior });
  }
  const venue = params.controller.venue ?? "alpaca:paper";
  // Derive and validate once: every downstream site that used to assume the literal
  // "alpaca" now reads this instead, so a non-Alpaca venue fails loudly here rather
  // than silently keeping an Alpaca-only assumption.
  const venueBrokerName = venueBroker(venue);
  if (venueBrokerName !== "paper" && venueBrokerName !== "alpaca" && venueBrokerName !== "moomoo") {
    throw new Error(`intraday execution does not recognize venue broker ${venueBrokerName}`);
  }
  // Milestone B (2026-12-04) of the Alpaca->moomoo intraday migration: the request built by
  // `orderRequest` below is structurally a superset of `FinanceMoomooRunRequest` (both compile
  // through the same `compileExecutionIntent`; moomoo's extra readiness/bridge/marketableLimitBps
  // fields are all optional and simply absent here), so one request object can be compiled and
  // dispatched through whichever venue's own compiler/runner this controller actually uses.
  // Alpaca stays the default -- this changes nothing for the venue every live decision has used
  // so far, and only takes the moomoo branch once a moomoo-venue controller actually calls in.
  const compileOrderIntent = (request: FinanceAlpacaRunRequest) =>
    venueBrokerName === "moomoo"
      ? compileFinanceMoomooOrderIntent(request)
      : compileFinanceAlpacaOrderIntent(request);
  const dispatchOrder = async (
    request: FinanceAlpacaRunRequest,
  ): Promise<FinanceAlpacaRunResult | FinanceMoomooRunResult> =>
    (
      params.runOrder ??
      (venueBrokerName === "moomoo" ? runFinanceMoomooOrder : runFinanceAlpacaOrder)
    )(request);
  const appendOutcome = (outcome: FinanceIntradayOutcomeInput) =>
    appendFinanceIntradayOutcome(params.directory, {
      ...outcome,
      executionScope: { accountId: params.controller.accountId, venue },
    });
  const input = params.decision.input;
  // A supplied caller owns the total budget. Only the legacy default is a total deadline.
  const signal = params.signal ?? AbortSignal.timeout(120_000);
  // A new position opened across an earnings release carries a gap risk the price rules cannot
  // see, so refuse fresh exposure inside the window. Only `positionEffect:"open"` is gated:
  // closing an existing position must stay possible right up to the report. A calendar that
  // cannot be read is not evidence of no earnings, so this fails open (allow) rather than
  // freezing the book on a data outage.
  const earningsRefusal = await earningsWindowRefusal({
    directory: params.directory,
    instrument: input.instrument,
    positionEffect: input.positionEffect,
    asOf: params.decision.recordedAt,
    signal,
  });
  if (earningsRefusal !== undefined) {
    const refused = await appendOutcome({
      signalId: input.signalId,
      status: "refused",
      reasons: [earningsRefusal],
    });
    return Object.freeze({ status: "refused" as const, outcome: refused.input });
  }
  const startedAt = performance.now();
  let stage: NonNullable<FinanceIntradayOutcomeInput["executionFailure"]>["stage"] =
    "position_receipts";
  let stageStartedAt = startedAt;
  const setStage = (
    next: NonNullable<FinanceIntradayOutcomeInput["executionFailure"]>["stage"],
  ) => {
    stage = next;
    stageStartedAt = performance.now();
  };
  const executionFailure = (
    error?: unknown,
  ): NonNullable<FinanceIntradayOutcomeInput["executionFailure"]> => {
    const observedAt = performance.now();
    return {
      stage,
      category: params.signal?.aborted
        ? "cancelled"
        : signal.aborted || error instanceof PreparationDeadlineError
          ? "deadline_exceeded"
          : "unexpected",
      ...(stage === "account_book" && error instanceof FinanceAccountReadError
        ? { account: error.diagnostic }
        : stage === "account_book" && error instanceof PreparationDeadlineError && error.account
          ? { account: error.account }
          : {}),
      ...(error instanceof PreparationDeadlineError && error.cleanupStatus
        ? { cleanupStatus: error.cleanupStatus }
        : {}),
      elapsedMs: Math.max(0, Math.round(observedAt - startedAt)),
      stageElapsedMs: Math.max(0, Math.round(observedAt - stageStartedAt)),
      ...(!signal.aborted &&
      !(error instanceof PreparationDeadlineError) &&
      (stage === "initial_quote" || stage === "refresh_quote") &&
      error instanceof AlpacaSafetyQuoteReadError
        ? { quote: { reason: error.reason, ...error.diagnostic } }
        : {}),
    };
  };
  const now = params.now ?? Date.now;
  let tradeDecisionReview: FinanceIntradayDecisionReviewReceipt | undefined;
  let tradeDecisionReviewHistory: FinanceIntradayDecisionReviewReceipt[] | undefined;
  let reviewDeadlineAt = 0;
  let performReview:
    | ((
        quote: FinanceDailyCycleExecutionQuote,
        checkedAt: number,
        maxModelCalls: 1 | 2 | 3 | 4,
      ) => Promise<boolean>)
    | undefined;
  const reviewHistory = () => (tradeDecisionReviewHistory ? { tradeDecisionReviewHistory } : {});
  try {
    // Recovery takes precedence over cancellation: never hide a durable placed receipt.
    const positionRecords = await readFinancePositionRecords(params.directory);
    const recoveredReceipt = positionRecords.receipts.find(
      (receipt) =>
        receipt.intentId === `intent:${input.signalId}` &&
        receipt.adapterKind === "venue" &&
        receipt.venue === venue &&
        receipt.accountId === params.controller.accountId,
    );
    if (recoveredReceipt) {
      const outcome = await appendOutcome({
        signalId: input.signalId,
        status: "placed",
        receiptId: recoveredReceipt.receiptId,
        reasons: ["recovered from durable execution receipt"],
      });
      return Object.freeze({
        status: "recovered_placed" as const,
        outcome: outcome.input,
        receipt: recoveredReceipt,
      });
    }
    setStage("safety_claims");
    const safetyClaims = await waitForPreparation(signal, (signal) =>
      readFinanceExecutionSafetyClaims({
        stateDir: params.directory,
        accountId: params.controller.accountId,
        venue,
        signal,
      }),
    );
    if (safetyClaims.some((claim) => claim.status === "reserved" || claim.status === "unknown")) {
      const outcome = await appendOutcome({
        signalId: input.signalId,
        status: "refused",
        reasons: ["account_execution_safety_claim_pending_before_model_review"],
      });
      return Object.freeze({ status: "refused" as const, outcome: outcome.input });
    }
    setStage("strategy_binding");
    const strategyIssue = await waitForPreparation(signal, () =>
      strategyBindingIssue(
        params.directory,
        params.decision,
        new Date(now()).toISOString(),
        params.controller.accountId,
        venue,
      ),
    );
    if (typeof strategyIssue === "string") {
      const outcome = await appendOutcome({
        signalId: input.signalId,
        status: "refused",
        reasons: [strategyIssue],
      });
      return Object.freeze({ status: "refused" as const, outcome: outcome.input });
    }
    setStage("account_book");
    const account = await waitForPreparation(
      signal,
      (signal) =>
        params.controller.accountBookProvider(signal, {
          instrument: input.instrument,
          side: input.action,
        }),
      120_000,
      true,
    );
    const reconciliation = account.reconciliation;
    if (
      reconciliation?.status === "blocked" ||
      (reconciliation?.status === "restricted" &&
        reconciliation.quarantinedInstruments.includes(input.instrument.toUpperCase()))
    ) {
      const outcome = await appendOutcome({
        signalId: input.signalId,
        status: "refused",
        reasons: [
          reconciliation.status === "blocked"
            ? "broker reconciliation blocked before model review"
            : "instrument is quarantined by broker reconciliation before model review",
        ],
      });
      return Object.freeze({ status: "refused" as const, outcome: outcome.input });
    }
    const brokerHeld =
      account.positions.find((position) => position.instrument === input.instrument)?.quantity ?? 0;
    setStage("owned_positions");
    const ownedBook = await waitForPreparation(signal, () =>
      readFinanceIntradayOwnedPositions({
        directory: params.directory,
        accountId: params.controller.accountId,
        venue,
        instrument: input.instrument,
        receipts: positionRecords.receipts,
      }),
    );
    const owned =
      ownedBook.positions.find((position) => position.instrument === input.instrument)?.quantity ??
      0;
    const shortOpen = input.action === "sell" && input.positionEffect === "open";
    const shortCover = input.action === "buy" && input.positionEffect === "close";
    const shortQuantity = Math.abs(Math.min(0, brokerHeld));
    // A short entry is a new position from flat; a cover retires an observed short.
    // Long exits keep the existing owned-tranche quantity.
    const requestedSellQuantity = shortCover
      ? shortQuantity
      : (input.strategyBinding?.managedExitProof?.positionQuantity ?? owned);
    // A long exit may sell at most what the broker actually holds. When a stale
    // cross-lane ownership book claims more than the broker (observed 2026-12-29:
    // intraday-owned 3492 vs broker 276), refusing the whole sell looped 56+ times
    // a day without ever reducing risk. Capping to the broker total stays strictly
    // inside the no-oversell boundary while allowing the feasible exit.
    const sellQuantity = shortCover
      ? requestedSellQuantity
      : Math.min(requestedSellQuantity, Math.max(0, brokerHeld));
    const positionRefused = shortOpen
      ? owned !== 0 || brokerHeld !== 0 || input.stopPrice === undefined
      : shortCover
        ? owned >= 0 || brokerHeld >= 0 || shortQuantity <= 0 || shortQuantity > Math.abs(owned)
        : (input.action === "buy" && owned !== 0) ||
          (input.action === "sell" && (sellQuantity <= 0 || sellQuantity > owned));
    if (positionRefused) {
      const outcome = await appendOutcome({
        signalId: input.signalId,
        status: "refused",
        reasons: shortOpen
          ? [
              `position gate refused short open: intraday-owned ${owned}, broker ${brokerHeld}; ` +
                "a short entry requires a flat book and a declared stop",
            ]
          : shortCover
            ? [
                `position gate refused short cover: broker short ${brokerHeld}, ` +
                  `intraday-owned ${owned}; a cover retires only the owned short`,
              ]
            : [
                `position gate refused ${input.action}: intraday-owned quantity ${owned}, ` +
                  `broker-total quantity ${brokerHeld}`,
              ],
      });
      return Object.freeze({ status: "refused" as const, outcome: outcome.input });
    }
    // Only strategy-bound, owned-position reductions bypass discretionary model review.
    // A cover retires risk and needs the same treatment as a protective long exit.
    const protectiveExit =
      shortCover ||
      (input.action === "sell" &&
        [
          "opening_range_stop",
          "reward_target",
          "pre_close",
          "opening_range_flip_exit",
          "muse_position_sigma",
        ].includes(input.reason));
    let capitalBudget: FinanceStrategyCapitalBudget | undefined;
    let portfolioPlanRef: string | undefined;
    let capitalBudgetFailure = "plan_read";
    if (input.action === "buy" && !shortCover) {
      try {
        const plan = await waitForPreparation(signal, () =>
          readFinanceResearchPortfolioPlan(params.directory),
        );
        if (plan) {
          capitalBudgetFailure = "open_lot_attribution";
          const decisions = await waitForPreparation(signal, () =>
            readFinanceIntradayDecisions(params.directory),
          );
          // The allocation is for the whole strategy, not a fresh allowance per symbol.
          // Keep the instrument-scoped ownedBook above for exits and duplicate-position checks.
          const capitalBook = await waitForPreparation(signal, () =>
            readFinanceIntradayOwnedPositions({
              directory: params.directory,
              accountId: params.controller.accountId,
              venue,
              receipts: positionRecords.receipts,
            }),
          );
          let committedNotional = 0;
          for (const lot of capitalBook.openLots) {
            const entry = decisions.find(
              (d) =>
                `intent:${d.input.signalId}` === lot.intentId &&
                d.input.action === "buy" &&
                d.input.instrument === lot.instrument,
            );
            if (!entry) {
              throw new Error("open strategy lot attribution unavailable");
            }
            if (entry.input.strategyRule !== input.strategyRule) {
              continue;
            }
            const holding = account.positions.find((p) => p.instrument === lot.instrument);
            if (
              !holding ||
              holding.quantity < lot.quantity ||
              holding.quantity <= 0 ||
              !Number.isFinite(holding.marketValue)
            ) {
              throw new Error("open strategy lot broker valuation unavailable");
            }
            committedNotional += lot.quantity * Math.abs(holding.marketValue / holding.quantity);
          }
          capitalBudgetFailure = "allocation_validation";
          capitalBudget = financeStrategyCapitalBudget({
            plan,
            asOf: new Date(now()).toISOString(),
            accountId: params.controller.accountId,
            venue: venueBrokerName,
            strategyId: input.strategyRule,
            equity: account.equity,
            committedNotional,
          });
          portfolioPlanRef = capitalBudget.planRef;
          if (capitalBudget.availableNotional <= 0) {
            const outcome = await appendOutcome({
              signalId: input.signalId,
              status: "refused",
              reasons: ["strategy_capital_budget_exhausted", `planRef=${capitalBudget.planRef}`],
            });
            return Object.freeze({ status: "refused" as const, outcome: outcome.input });
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof PreparationDeadlineError) {
          throw error;
        }
        const outcome = await appendOutcome({
          signalId: input.signalId,
          status: "refused",
          reasons: ["strategy_capital_budget_unavailable", capitalBudgetFailure],
        });
        return Object.freeze({ status: "refused" as const, outcome: outcome.input });
      }
    }
    const brokerExitFeedback =
      !protectiveExit && input.strategyBinding
        ? await waitForPreparation(signal, () =>
            readFinanceBrokerExitFeedback(params.directory, {
              accountId: params.controller.accountId,
              instrument: input.instrument,
              ruleId: input.strategyRule,
              activationRef: input.strategyBinding!.activationRef,
              asOf: new Date(now()).toISOString(),
            }),
          )
        : undefined;
    // Economic history is read before obtaining the live quote, preserving its original lease.
    const accountEconomics = !protectiveExit
      ? await waitForPreparation(signal, () =>
          readFinanceAccountEconomicFeedback(
            params.directory,
            params.controller.accountId,
            new Date(now()).toISOString(),
          ),
        )
      : undefined;
    const decisionHistory = !protectiveExit
      ? readFinanceDailyDecisionHistory({
          directory: params.directory,
          accountId: params.controller.accountId,
          instruments: [input.instrument],
          asOf: new Date(now()).toISOString(),
          maximumEntries: 4,
        })
      : undefined;
    setStage("initial_quote");
    let quote = {
      ...(await waitForPreparation(signal, (signal) =>
        params.controller.executionQuoteProvider(
          { instrument: input.instrument, assetClass: "us_equity", side: input.action },
          signal,
        ),
      )),
    };
    let referencePrice = input.action === "buy" ? quote.askPrice : quote.bidPrice;
    if (referencePrice === undefined || !Number.isFinite(referencePrice) || referencePrice <= 0) {
      throw new Error("intraday execution requires a side-specific live quote");
    }
    const observedAtMs = now();
    const quoteIssue = executionQuoteIssue(quote, observedAtMs);
    if (quoteIssue !== null) {
      const outcome = await appendOutcome({
        signalId: input.signalId,
        status: "refused",
        reasons: [`execution quote gate refused model review: ${quoteIssue}`],
      });
      return Object.freeze({ status: "refused" as const, outcome: outcome.input });
    }
    const capacity =
      (input.action === "buy" && !shortCover) || shortOpen
        ? freshExecutionCapacity(account, params.controller.accountId, now())
        : undefined;
    const fundingBudget = capacity ? capacityFundingBudget(capacity) : undefined;
    const entryHeadroom = capacity
      ? Math.max(
          0,
          Math.min(
            capacity.maxGrossExposure - capacity.grossExposure - capacity.uncertaintyReserve,
            fundingBudget === undefined
              ? Number.POSITIVE_INFINITY
              : fundingBudget - capacity.uncertaintyReserve,
          ),
        )
      : undefined;
    // Size before review from trusted remaining funds. The final locked gate still
    // rereads broker facts; a reviewed discretionary candidate is not resized.
    // Production opts into deriving the per-order ceiling from the account instead of a
    // frozen startup constant; callers that declare explicit caps keep them.
    const caps =
      params.capsFromEquity === true
        ? accountCeilingCaps(params.caps, account.equity, params.capFractions)
        : params.caps;
    const orderCaps = {
      ...caps,
      maxOrderNotional: Math.min(
        caps.maxOrderNotional,
        entryHeadroom !== undefined && entryHeadroom > 0 ? entryHeadroom : Number.POSITIVE_INFINITY,
        capitalBudget?.availableNotional ?? Number.POSITIVE_INFINITY,
      ),
    };
    const exitNotionalCap = Math.min(orderCaps.maxOrderNotional, orderCaps.maxInstrumentNotional);
    const boundedExitQuantity = (price: number): number => {
      if (
        !Number.isFinite(exitNotionalCap) ||
        exitNotionalCap <= 0 ||
        sellQuantity * price <= exitNotionalCap
      ) {
        return sellQuantity;
      }
      let quantity = Math.min(sellQuantity, Math.floor(exitNotionalCap / price));
      if (quantity * price > exitNotionalCap) {
        quantity--;
      }
      return Math.max(0, quantity);
    };
    // Appreciated inventory can exceed the entry-sized per-order cap. Reduce only
    // an owned tranche; original fill/protection owners retain the remainder.
    // A refreshed quote may shrink this tranche but cannot enlarge it.
    const initialSellQuantity = boundedExitQuantity(referencePrice);
    // A short entry is a new position, so it cannot reuse the owned-tranche quantity.
    // The compiler sizes it from the declared stop; this controller bound then keeps
    // that size inside the unchanged order notional caps before the model reviews it.
    let shortOpenQuantity: number | undefined;
    // Filled below for entries only, from this exact rule version's measured net
    // cohort. Undefined keeps the declared fraction.
    let riskFractionMultiplier: number | undefined;
    /** Shared with the review packet so the thinking chain sees the same judgement. */
    let measuredEdge: MeasuredEdge | undefined;
    // Model-proposed fraction of equity, set only after an approving review. It
    // applies to buy entries and short opens; exits and covers stay quantity-bound.
    let riskFractionOverride: number | undefined;
    /** The reviewed proposal, so a smaller sell tranche is not mistaken for a resize. */
    let reviewedRiskFraction: number | undefined;
    // Observed broker cash from the account book read above (moomoo reports it; venues
    // that do not keep the previous sizing). A buy larger than this is refused by the
    // execution safety gate after the model review, so bound the entry here.
    const observedCash =
      typeof account.availableCash === "number" &&
      Number.isFinite(account.availableCash) &&
      account.availableCash >= 0
        ? account.availableCash
        : undefined;
    const orderRequest = (price: number): FinanceAlpacaRunRequest => ({
      credentialStateDirectory: params.directory,
      createSafetyContext: params.controller.createSafetyContext,
      conclusion: {
        conclusionId: input.signalId,
        decisionRef: { source: "intraday_signal", id: input.signalId },
        instrument: input.instrument,
        direction: input.action,
        conviction: 1,
        assetClass: "us_equity",
        horizonDays: 1,
        thesis: `${input.strategyRule}: ${input.reason}; dataset ${input.datasetHeadRef}`,
        ...(input.action === "buy" && !shortCover && input.stopPrice !== undefined
          ? {
              invalidationPrice: input.stopPrice,
              targetPrice: input.targetPrice,
              ...(input.strategyBinding?.priceNormalization
                ? { priceNormalization: input.strategyBinding.priceNormalization }
                : {}),
            }
          : shortOpen && input.stopPrice !== undefined
            ? { invalidationPrice: input.stopPrice, targetPrice: input.targetPrice }
            : {}),
      },
      market: { referencePrice: price, referencePriceAt: quote.referencePriceAt },
      equity: account.equity,
      ...(input.action === "buy" && !shortCover
        ? (() => {
            const committed = Math.max(
              Math.abs(
                account.positions.find((position) => position.instrument === input.instrument)
                  ?.marketValue ?? 0,
              ),
              Math.abs(brokerHeld * price),
            );
            // The moomoo compiler has no paper-entry clamp of its own (the Alpaca compiler
            // sizes a paper buy inside min(orderCap, instrumentCap - committed)). Bound the
            // entry to the same headroom plus observed cash: an intraday entry sized only
            // from the 1% risk fraction landed at ~2.5x the order cap and was refused by
            // the execution budget after review (924 of 1005 outcomes, 2026-12-21..24).
            const maxEntryNotional = Math.max(
              0,
              Math.min(
                orderCaps.maxOrderNotional,
                orderCaps.maxInstrumentNotional - committed,
                observedCash ?? Number.POSITIVE_INFINITY,
              ),
            );
            return { committedInstrumentNotional: committed, maxEntryNotional };
          })()
        : {}),
      runAuthorizationId: `intraday-paper:${input.sessionDate}:${input.signalId}`,
      ...(capitalBudget === undefined
        ? {}
        : {
            researchLineage: {
              portfolioPlan: {
                asOf: capitalBudget.asOf,
                validUntil: capitalBudget.validUntil,
                accountId: params.controller.accountId,
                venue: venueBrokerName,
                ...(capitalBudget.allocationPolicy === undefined
                  ? {}
                  : { allocationPolicy: capitalBudget.allocationPolicy }),
              },
              targetWeight: capitalBudget.budgetFraction,
              contributions: [
                {
                  strategyId: capitalBudget.strategyId,
                  evidenceReceiptId: capitalBudget.planRef,
                  stance: input.action === "buy" ? ("accumulate" as const) : ("reduce" as const),
                  sleeveWeight: capitalBudget.budgetFraction,
                  accountWeight: capitalBudget.budgetFraction,
                  ...(input.datasetHeadRef ? { evidenceIds: [input.datasetHeadRef] } : {}),
                },
              ],
            },
          }),
      budget: {
        automation: "unattended",
        allowedInstruments: [input.instrument],
        ...orderCaps,
      },
      instruments: [input.instrument],
      strategyClass: "A",
      ...(shortOpen
        ? { positionEffect: "open" as const }
        : shortCover
          ? { positionEffect: "close" as const }
          : {}),
      ...(shortOpen
        ? shortOpenQuantity === undefined
          ? {}
          : { quantityOverride: shortOpenQuantity }
        : input.action === "sell" || shortCover
          ? { quantityOverride: Math.min(initialSellQuantity, boundedExitQuantity(price)) }
          : {}),
      ...(riskFractionMultiplier === undefined ? {} : { riskFractionMultiplier }),
      ...(riskFractionOverride === undefined ? {} : { riskFractionOverride }),
      mode: "paper",
      signal,
    });
    // Conditional sizing applies to new entries only; exits and covers are bound to the
    // owned quantity. A missing cohort leaves the declared fraction untouched.
    if ((input.action === "buy" && !shortCover) || shortOpen) {
      measuredEdge = await measureEdge(params.directory, input, readMeasuredEdge, {
        venue,
        accountId: params.controller.accountId,
      });
      riskFractionMultiplier =
        measuredEdge !== undefined && measuredEdge.multiplier < 1
          ? measuredEdge.multiplier
          : undefined;
      // Ruthless only where the evidence is one-sided: a rule whose optimistic bound is
      // still negative does not get a smaller order, it gets no new order. Exits and
      // covers are untouched, so an open position can still be retired.
      if (measuredEdge?.blocked) {
        const outcome = await appendOutcome({
          signalId: input.signalId,
          status: "refused",
          reasons: [`measured_negative_expectancy: ${measuredEdge.blockReason}`],
          ...reviewHistory(),
        });
        return Object.freeze({
          status: "refused" as const,
          outcome: outcome.input,
          ...reviewHistory(),
        });
      }
    }
    // Reject known sizing/price contradictions before spending on discretionary review.
    // The venue path recompiles with the final quote and still owns all safety reservations.
    let preflight = compileOrderIntent(orderRequest(referencePrice));
    if (preflight.ok && shortOpen) {
      const shortQuantityCap = Math.floor(exitNotionalCap / referencePrice);
      // A short is a new position, so the compiler sizes it from its stop and does not
      // apply the paper notional caps; this controller bound is the only one. When the
      // cap cannot fund a single share, clamping to zero would surface as the compiler's
      // "quantity override must be positive and finite" and hide the real cause.
      if (shortQuantityCap < 1) {
        const outcome = await appendOutcome({
          signalId: input.signalId,
          status: "refused",
          reasons: [
            "account_capacity_precheck_before_model_review",
            `short entry size reduced from ${preflight.intent.quantity} to 0 within supplied` +
              ` notional headroom ${exitNotionalCap} at price ${referencePrice}`,
          ],
        });
        return Object.freeze({ status: "refused" as const, outcome: outcome.input });
      }
      if (preflight.intent.quantity > shortQuantityCap) {
        shortOpenQuantity = shortQuantityCap;
        preflight = compileOrderIntent(orderRequest(referencePrice));
      }
    }
    // The notional the reviewer approves. A buy's share count may follow the price, but
    // the executed notional must not exceed this by more than the resize tolerance.
    const reviewedNotional = preflight.ok ? preflight.intent.quantity * referencePrice : 0;
    if (!preflight.ok) {
      const outcome = await appendOutcome({
        signalId: input.signalId,
        status: "refused",
        reasons: [
          ...preflight.refusals,
          // Put the last sizing bound first so the existing two-reason recall retains it.
          ...(preflight.notes ?? []).toReversed(),
        ],
      });
      return Object.freeze({ status: "refused" as const, outcome: outcome.input });
    }
    if ((input.action === "buy" && !shortCover) || shortOpen) {
      if (capacity) {
        const intent = preflight.intent;
        const notional =
          intent.quantity *
          Math.max(intent.referencePrice, intent.limitPrice ?? intent.referencePrice);
        const issue = financeExecutionGrossExposureIssue({
          grossExposure: capacity.grossExposure,
          maxGrossExposure: capacity.maxGrossExposure,
          notional,
          uncertaintyReserve: capacity.uncertaintyReserve,
          reducing: false,
        });
        const fundingIssue =
          fundingBudget !== undefined && fundingBudget - capacity.uncertaintyReserve < notional
            ? "execution_safety_funding_and_survival_facts_required"
            : undefined;
        const capacityIssue = issue ?? fundingIssue;
        if (capacityIssue) {
          const outcome = await appendOutcome({
            signalId: input.signalId,
            status: "refused",
            reasons: [
              "account_capacity_precheck_before_model_review",
              capacityIssue,
              `observedAt=${capacity.observedAt};expiresAt=${capacity.expiresAt};` +
                `gross=${capacity.grossExposure};notional=${notional};reserve=${capacity.uncertaintyReserve};limit=${capacity.maxGrossExposure}`,
            ],
          });
          return Object.freeze({ status: "refused" as const, outcome: outcome.input });
        }
      }
    }
    if (!protectiveExit) {
      const reconciliation = account.reconciliation;
      setStage("decision_context");
      const decisionContext = await waitForPreparation(signal, () =>
        buildFinanceThesisDecisionContext({
          directory: params.directory,
          asOf: new Date(observedAtMs).toISOString(),
          instruments: [input.instrument],
          horizon: "intraday",
        }),
      );
      const strategyFeedback = input.strategyBinding
        ? await waitForPreparation(signal, () =>
            readFinanceIntradayStrategyFeedback(params.directory, {
              accountId: params.controller.accountId,
              instrument: input.instrument,
              ruleId: input.strategyRule,
              activationRef: input.strategyBinding!.activationRef,
              asOf: new Date(observedAtMs).toISOString(),
              excludeSignalId: input.signalId,
            }),
          )
        : undefined;
      // The night review's reflection, read back from the evidence ledger: the reviewer
      // sees its own past forecast record before judging this candidate. Every read
      // state renders honestly, so a missing or unreadable record is a stated gap, not a
      // halt — a diagnostic gap must not block an otherwise supported review.
      const trackRecord = renderFinanceTrackRecord(readLatestFinanceReflection(params.directory));
      // Local evidence reads also consume the quote lease. Reuse the original
      // freshness gate before spending model budget, and report the actual age.
      const reviewAtMs = now();
      // Context only: the world scan informs the reviewer and grants it nothing. The
      // builder returns undefined when no scan exists, so a first run adds no section.
      const worldContext = buildFinanceWorldOpportunityContext({
        directory: params.directory,
        instruments: [input.instrument],
        asOf: new Date(reviewAtMs).toISOString(),
      });
      // Active discovery context on every intraday review, scoped to this instrument. One
      // artifact, one freshness rule. Context only: hypotheses with falsifiers, never a second
      // source, conviction raise, or authority.
      const discovery = readOpportunityDiscovery({
        directory: params.directory,
        at: new Date(reviewAtMs).toISOString(),
      });
      const discoveryContext = discovery
        ? discoveryContextForInstrument(discovery, input.instrument)
        : undefined;
      const reviewQuoteIssue = executionQuoteIssue(quote, reviewAtMs);
      if (reviewQuoteIssue !== null) {
        const outcome = await appendOutcome({
          signalId: input.signalId,
          status: "refused",
          reasons: [
            `execution quote gate refused model review after context preparation: ${reviewQuoteIssue}`,
            JSON.stringify({
              phase: "quote_before_model_review_after_context",
              quoteAtMs: Date.parse(quote.referencePriceAt),
              checkedAtMs: Number.isFinite(reviewAtMs) ? reviewAtMs : null,
              ageMs: Number.isFinite(reviewAtMs)
                ? reviewAtMs - Date.parse(quote.referencePriceAt)
                : null,
              maxAgeMs: quote.maxAgeMs,
            }),
          ],
        });
        return Object.freeze({ status: "refused" as const, outcome: outcome.input });
      }
      const reviewRequest: FinanceIntradayTradeDecisionReviewRequest = {
        schemaVersion: FINANCE_INTRADAY_TRADE_DECISION_REVIEW_SCHEMA,
        venue,
        accountId: params.controller.accountId,
        ...(strategyFeedback ? { strategyFeedback } : {}),
        ...(brokerExitFeedback ? { brokerExitFeedback } : {}),
        ...(accountEconomics ? { accountEconomics } : {}),
        ...(decisionHistory ? { decisionHistory } : {}),
        trackRecord,
        ...(worldContext ? { worldContext } : {}),
        ...(discoveryContext ? { discoveryContext } : {}),
        asOf: new Date(reviewAtMs).toISOString(),
        signalAnchor: input.signalId,
        ruleIds: [input.strategyRule],
        equity: account.equity,
        caps,
        positionBookObservedAt: account.observedAt,
        reconciliation: {
          status: reconciliation?.status ?? "unverified",
          ...(reconciliation
            ? {
                historyStatus: reconciliation.historyStatus,
                uncertaintyReserve: reconciliation.uncertaintyReserve,
                quarantinedInstruments: reconciliation.quarantinedInstruments,
              }
            : {}),
        },
        positions: account.positions,
        decisionContext,
        candidates: [
          {
            candidateId: input.signalId,
            instrument: input.instrument,
            side: input.action,
            strategyRule: input.strategyRule,
            signalReason: input.reason,
            signalReferencePrice: input.referencePrice,
            signalReferencePriceAt: input.referencePriceAt,
            ...(input.stopPrice === undefined ? {} : { stopPrice: input.stopPrice }),
            ...(input.targetPrice === undefined ? {} : { targetPrice: input.targetPrice }),
            datasetHeadRef: input.datasetHeadRef,
            marketSession: input.strategyBinding!.marketSession!,
            ...(capitalBudget ? { capitalBudget } : {}),
            ruleContract: summarizeFinanceIntradayRule(
              strategyIssue,
              input.strategyBinding!.marketSession!,
            ),
            intradayOwnedQuantity: owned,
            brokerPositionQuantity: brokerHeld,
            plannedQuantity: preflight.intent.quantity,
            plannedNotional: preflight.intent.quantity * referencePrice,
            // Only a new entry can honour a model-proposed fraction: an exit or a
            // cover is bound to the owned quantity and must not be resized.
            ...((input.action === "buy" && !shortCover) || shortOpen
              ? {
                  riskFractionRange: {
                    min: 0,
                    max: DEFAULT_FINANCE_CLASS_RULES.A.maxRiskPerTradeFraction,
                  },
                }
              : {}),
            // The same measured-edge judgement that already shrank the plan, disclosed
            // so the reviewer reasons about the number set it is choosing inside.
            ...(measuredEdge
              ? {
                  measuredEdge: {
                    multiplier: measuredEdge.multiplier,
                    verdict: measuredEdge.verdict,
                    trend: measuredEdge.trend,
                  },
                }
              : {}),
            executionQuote: reviewQuoteSnapshot(quote, reviewAtMs),
          },
        ],
      };
      const baseReviewRequest = reviewRequest;
      reviewDeadlineAt = now() + FINANCE_TRADE_DECISION_REVIEW_TIMEOUT_MS;
      performReview = async (nextQuote, checkedAt, maxModelCalls) => {
        const reviewStartedAt = now();
        const remainingMs = reviewDeadlineAt - reviewStartedAt;
        if (remainingMs <= 0) {
          throw new PreparationDeadlineError();
        }
        const reviewRequest: FinanceIntradayTradeDecisionReviewRequest = {
          ...baseReviewRequest,
          asOf: new Date(checkedAt).toISOString(),
          candidates: [
            {
              ...baseReviewRequest.candidates[0],
              plannedNotional:
                preflight.intent.quantity *
                (input.action === "buy" ? nextQuote.askPrice! : nextQuote.bidPrice!),
              executionQuote: reviewQuoteSnapshot(nextQuote, checkedAt),
            },
          ],
        };
        const failedReview = (
          failureCode:
            | "reviewer_unavailable"
            | "output_invalid"
            | "runtime_timeout"
            | "process_error",
          attempted: boolean,
        ): FinanceTradeDecisionReviewResult => ({
          status: "failed" as const,
          attempted,
          provider: "unavailable",
          modelId: "unavailable",
          latencyMs: attempted ? Math.max(0, now() - reviewStartedAt) : 0,
          providerCallObserved: false,
          adapterAttested: false,
          failureCode,
        });
        setStage("model_review");
        let rawReview: unknown;
        if (!params.tradeDecisionReviewer) {
          rawReview = failedReview("reviewer_unavailable", false);
        } else {
          try {
            rawReview = await waitForPreparation(
              signal,
              (reviewSignal) =>
                params.tradeDecisionReviewer!(
                  reviewRequest,
                  AbortSignal.any([reviewSignal, AbortSignal.timeout(remainingMs)]),
                  { maxModelCalls },
                ),
              remainingMs + 5_000,
            );
          } catch (error) {
            rawReview = failedReview(
              error instanceof PreparationDeadlineError ||
                signal.aborted ||
                (error instanceof Error && error.message === "timeout")
                ? "runtime_timeout"
                : "process_error",
              true,
            );
          }
        }
        let reviewContractAnomaly = false;
        let reviewResult: FinanceTradeDecisionReviewResult;
        if (
          isValidFinanceTradeDecisionReviewResult(rawReview, reviewRequest) &&
          (rawReview.modelCalls ?? (rawReview.attempted ? 1 : 0)) <= maxModelCalls
        ) {
          reviewResult = rawReview;
        } else {
          reviewContractAnomaly =
            rawReview !== null &&
            typeof rawReview === "object" &&
            "status" in rawReview &&
            rawReview.status === "completed";
          reviewResult = failedReview("output_invalid", true);
        }
        const reviewedDecision =
          reviewResult.status === "completed" ? reviewResult.decisions?.[0] : undefined;
        tradeDecisionReview = FinanceIntradayDecisionReviewReceiptSchema.parse({
          request: reviewRequest,
          status: reviewResult.status,
          attempted: reviewResult.attempted,
          modelCalls: reviewResult.modelCalls ?? (reviewResult.attempted ? 1 : 0),
          provider: reviewResult.provider,
          modelId: reviewResult.modelId,
          latencyMs: reviewResult.latencyMs,
          ...(reviewResult.transport ? { transport: reviewResult.transport } : {}),
          providerCallObserved: reviewResult.providerCallObserved,
          adapterAttested: reviewResult.adapterAttested,
          ...(reviewResult.quoteApprovalPolicy
            ? { quoteApprovalPolicy: reviewResult.quoteApprovalPolicy }
            : {}),
          ...(reviewResult.requestIdSha256
            ? { requestIdSha256: reviewResult.requestIdSha256 }
            : {}),
          ...(reviewResult.toolEvidence ? { toolEvidence: reviewResult.toolEvidence } : {}),
          ...(reviewResult.outputContractStage
            ? { outputContractStage: reviewResult.outputContractStage }
            : {}),
          ...(reviewResult.modelCallEvidence
            ? { modelCallEvidence: reviewResult.modelCallEvidence }
            : {}),
          ...(reviewResult.taskObjectiveSha256
            ? { taskObjectiveSha256: reviewResult.taskObjectiveSha256 }
            : {}),
          ...(reviewedDecision ? { decision: reviewedDecision } : {}),
          ...(reviewResult.status === "failed"
            ? { failureCode: reviewResult.failureCode ?? "output_invalid" }
            : {}),
        });
        return reviewContractAnomaly;
      };
      const reviewContractAnomaly = await performReview(
        quote,
        reviewAtMs,
        FINANCE_TRADE_REVIEW_INITIAL_MODEL_CALLS,
      );
      const reviewResult = tradeDecisionReview!;
      const reviewedDecision = reviewResult.decision;
      if ((strategyFeedback || brokerExitFeedback) && reviewResult.status === "failed") {
        const outcome = await appendOutcome({
          signalId: input.signalId,
          status: "refused",
          reasons: [
            brokerExitFeedback
              ? "broker_exit_feedback_review_unavailable"
              : "strategy_applicability_recheck_unavailable",
            ...(strategyFeedback ? [`priorSignalId=${strategyFeedback.signalId}`] : []),
          ],
          tradeDecisionReview,
          ...reviewHistory(),
        });
        return Object.freeze({
          status: "refused" as const,
          outcome: outcome.input,
          tradeDecisionReview,
          ...reviewHistory(),
        });
      }
      if (
        reviewContractAnomaly ||
        (reviewResult.status === "completed" && !reviewedDecision) ||
        signal.aborted
      ) {
        const outcome = await appendOutcome({
          signalId: input.signalId,
          status: "refused",
          reasons: [
            reviewContractAnomaly || (reviewResult.status === "completed" && !reviewedDecision)
              ? "completed intraday model review violated candidate binding; refusing paper placement"
              : "intraday decision was cancelled before execution",
          ],
          tradeDecisionReview,
          ...reviewHistory(),
          ...(signal.aborted ? { executionFailure: executionFailure() } : {}),
        });
        return Object.freeze({
          status: "refused" as const,
          outcome: outcome.input,
          tradeDecisionReview,
          ...reviewHistory(),
        });
      }
      if (reviewedDecision?.decision === "veto") {
        const outcome = await appendOutcome({
          signalId: input.signalId,
          status: "refused",
          reasons: [`intraday model veto: ${reviewedDecision.rationale}`],
          tradeDecisionReview,
          ...reviewHistory(),
        });
        return Object.freeze({
          status: "refused" as const,
          outcome: outcome.input,
          tradeDecisionReview,
          ...reviewHistory(),
        });
      }
      // The model's proposed fraction applies to a new entry: buy or short open. The
      // review validator already bounded it, and the compiler clamps it again to the
      // class maximum before the edge multiplier shrinks it.
      if (
        reviewedDecision?.decision === "approve" &&
        reviewedDecision.riskFraction !== undefined &&
        ((input.action === "buy" && !shortCover) || shortOpen)
      ) {
        riskFractionOverride = reviewedDecision.riskFraction;
        reviewedRiskFraction = reviewedDecision.riskFraction;
      }
    }
    if (signal.aborted) {
      throw new Error("intraday decision was cancelled before execution");
    }
    const reviewedQuote = quote;
    // Model review and ledger reads can outlive the quote; refresh once, then fail closed.
    if (params.controller.prepareExecutionQuote || executionQuoteIssue(quote, now()) !== null) {
      setStage("refresh_quote");
      const remainingReviewMs =
        tradeDecisionReview?.status === "completed" &&
        tradeDecisionReview.quoteApprovalPolicy === FINANCE_INTRADAY_QUOTE_APPROVAL_POLICY
          ? reviewDeadlineAt - now()
          : undefined;
      if (remainingReviewMs !== undefined && remainingReviewMs <= 0) {
        throw new PreparationDeadlineError();
      }
      quote = {
        ...(await waitForPreparation(
          signal,
          (signal) =>
            (params.controller.prepareExecutionQuote ?? params.controller.executionQuoteProvider)(
              { instrument: input.instrument, assetClass: "us_equity", side: input.action },
              signal,
            ),
          remainingReviewMs,
        )),
      };
      if (remainingReviewMs !== undefined && now() >= reviewDeadlineAt) {
        throw new PreparationDeadlineError();
      }
    }
    const checkedAtMs = now();
    const finalQuoteIssue = executionQuoteIssue(quote, checkedAtMs);
    referencePrice = input.action === "buy" ? quote.askPrice : quote.bidPrice;
    if (
      finalQuoteIssue !== null ||
      referencePrice === undefined ||
      !Number.isFinite(referencePrice) ||
      referencePrice <= 0
    ) {
      const outcome = await appendOutcome({
        signalId: input.signalId,
        status: "refused",
        reasons: [`intraday execution quote refused: ${finalQuoteIssue ?? "missing side price"}`],
        ...(tradeDecisionReview ? { tradeDecisionReview } : {}),
        ...reviewHistory(),
      });
      return Object.freeze({
        status: "refused" as const,
        outcome: outcome.input,
        ...(tradeDecisionReview ? { tradeDecisionReview } : {}),
        ...reviewHistory(),
      });
    }
    if (!protectiveExit && tradeDecisionReview?.status === "completed") {
      // The range used to judge a refreshed quote. A re-review that produced no
      // approval must not widen it, while the failed re-review is still recorded.
      let comparisonReview = tradeDecisionReview;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const comparison = reviewedQuoteComparison(comparisonReview, quote);
        tradeDecisionReview = FinanceIntradayDecisionReviewReceiptSchema.parse({
          ...tradeDecisionReview,
          executionQuoteValidation: {
            policy: tradeDecisionReview.quoteApprovalPolicy ?? "exact",
            checkedAt: new Date(now()).toISOString(),
            ...comparison,
            quote: reviewQuoteSnapshot(quote, now()),
          },
        });
        if (comparison.status !== "refused") {
          break;
        }
        const canReReview =
          attempt === 0 &&
          performReview &&
          tradeDecisionReview.quoteApprovalPolicy === FINANCE_INTRADAY_QUOTE_APPROVAL_POLICY &&
          comparison.reason ===
            "intraday reviewed execution prices changed; a new model review is required" &&
          Math.max(1, tradeDecisionReview.modelCalls ?? 1) < FINANCE_TRADE_REVIEW_MAX_MODEL_CALLS &&
          now() < reviewDeadlineAt;
        let refusal = comparison.reason;
        if (
          attempt === 0 &&
          tradeDecisionReview.quoteApprovalPolicy === FINANCE_INTRADAY_QUOTE_APPROVAL_POLICY &&
          comparison.reason ===
            "intraday reviewed execution prices changed; a new model review is required" &&
          Math.max(1, tradeDecisionReview.modelCalls ?? 1) >= FINANCE_TRADE_REVIEW_MAX_MODEL_CALLS
        ) {
          refusal =
            "intraday quote re-review refused: original candidate model-call budget exhausted";
        }
        if (canReReview) {
          const refreshedPreflight = compileOrderIntent(orderRequest(referencePrice));
          if (!refreshedPreflight.ok) {
            refusal = refreshedPreflight.refusals.join("; ");
          } else if (
            resizedReviewedIntent({
              reviewedQuantity: preflight.intent.quantity,
              reviewedNotional,
              nextQuantity: refreshedPreflight.intent.quantity,
              nextPrice: referencePrice,
              side: input.action,
              allowShrink: reviewedRiskFraction !== undefined,
            })
          ) {
            refusal =
              "intraday quote refresh would resize reviewed intent; a new candidate is required";
          } else {
            tradeDecisionReviewHistory = [tradeDecisionReview];
            // The first review must not consume the re-review's budget: with one
            // shared deadline a slow provider makes the second review impossible
            // by construction, and a legitimate refresh is refused for lack of time.
            const firstReview = tradeDecisionReview;
            reviewDeadlineAt = now() + FINANCE_TRADE_DECISION_REVIEW_TIMEOUT_MS;
            const anomaly = await performReview!(quote, now(), 1);
            const nextReview = tradeDecisionReview;
            const completedWithoutDecision =
              nextReview.status === "completed" && nextReview.decision === undefined;
            if (
              anomaly ||
              signal.aborted ||
              completedWithoutDecision ||
              nextReview.decision?.decision === "veto"
            ) {
              refusal = anomaly
                ? "intraday quote re-review violated its output contract"
                : nextReview.decision?.decision === "veto"
                  ? `intraday model veto on re-review: ${nextReview.decision.rationale}`
                  : completedWithoutDecision
                    ? "intraday quote re-review completed without a bound decision"
                    : "intraday decision was cancelled during quote re-review";
            } else {
              // A completed approval widens the range to the refreshed quote; an
              // unavailable re-review keeps the first review's range on record.
              comparisonReview = nextReview.status !== "completed" ? firstReview : nextReview;
              setStage("refresh_quote");
              quote = {
                ...(await waitForPreparation(
                  signal,
                  (refreshSignal) =>
                    (
                      params.controller.prepareExecutionQuote ??
                      params.controller.executionQuoteProvider
                    )(
                      { instrument: input.instrument, assetClass: "us_equity", side: input.action },
                      refreshSignal,
                    ),
                  Math.max(1, reviewDeadlineAt - now()),
                )),
              };
              const issue = executionQuoteIssue(quote, now());
              referencePrice = input.action === "buy" ? quote.askPrice : quote.bidPrice;
              if (
                issue ||
                referencePrice === undefined ||
                !Number.isFinite(referencePrice) ||
                referencePrice <= 0
              ) {
                refusal = `intraday execution quote refused after re-review: ${issue ?? "missing side price"}`;
              } else {
                continue;
              }
            }
          }
        }
        const outcome = await appendOutcome({
          signalId: input.signalId,
          status: "refused",
          reasons: [refusal],
          tradeDecisionReview,
          ...reviewHistory(),
        });
        return Object.freeze({
          status: "refused" as const,
          outcome: outcome.input,
          tradeDecisionReview,
          ...reviewHistory(),
        });
      }
    }
    if (
      referencePrice !== (input.action === "buy" ? reviewedQuote.askPrice : reviewedQuote.bidPrice)
    ) {
      const finalPreflight = compileOrderIntent(orderRequest(referencePrice));
      if (
        !finalPreflight.ok ||
        (!protectiveExit &&
          resizedReviewedIntent({
            reviewedQuantity: preflight.intent.quantity,
            reviewedNotional,
            nextQuantity: finalPreflight.intent.quantity,
            nextPrice: referencePrice,
            side: input.action,
            allowShrink: reviewedRiskFraction !== undefined,
          }))
      ) {
        const outcome = await appendOutcome({
          signalId: input.signalId,
          status: "refused",
          reasons: finalPreflight.ok
            ? ["intraday quote refresh would resize reviewed intent; a new candidate is required"]
            : [...finalPreflight.refusals],
          tradeDecisionReview,
          ...reviewHistory(),
        });
        return Object.freeze({
          status: "refused" as const,
          outcome: outcome.input,
          tradeDecisionReview,
          ...reviewHistory(),
        });
      }
    }
    setStage("final_strategy_binding");
    // The final local binding read shares the first review's deadline as well
    // as a re-review's; legacy and unavailable reviews keep their original path.
    const remainingReviewMs =
      tradeDecisionReview?.status === "completed" &&
      tradeDecisionReview.quoteApprovalPolicy === FINANCE_INTRADAY_QUOTE_APPROVAL_POLICY
        ? reviewDeadlineAt - now()
        : undefined;
    if (remainingReviewMs !== undefined && remainingReviewMs <= 0) {
      throw new PreparationDeadlineError();
    }
    const finalCalendarIssue = await waitForPreparation(
      signal,
      () =>
        strategyBindingIssue(
          params.directory,
          params.decision,
          new Date(now()).toISOString(),
          params.controller.accountId,
          venue,
        ),
      remainingReviewMs,
    );
    if (typeof finalCalendarIssue === "string") {
      const outcome = await appendOutcome({
        signalId: input.signalId,
        status: "refused",
        reasons: [finalCalendarIssue],
        tradeDecisionReview,
        ...reviewHistory(),
      });
      return Object.freeze({
        status: "refused" as const,
        outcome: outcome.input,
        tradeDecisionReview,
        ...reviewHistory(),
      });
    }
    signal.throwIfAborted();
    if (remainingReviewMs !== undefined && now() >= reviewDeadlineAt) {
      throw new PreparationDeadlineError();
    }
    if (input.action === "buy" && !shortCover) {
      let planIssue = false;
      try {
        const plan = await waitForPreparation(
          signal,
          () => readFinanceResearchPortfolioPlan(params.directory),
          remainingReviewMs,
        );
        if (plan) {
          validateFinancePortfolioPlan(plan, new Date(now()).toISOString(), venueBrokerName);
        }
        planIssue = (plan ? caseflowFingerprint(plan) : undefined) !== portfolioPlanRef;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof PreparationDeadlineError) {
          throw error;
        }
        planIssue = true;
      }
      if (planIssue) {
        const outcome = await appendOutcome({
          signalId: input.signalId,
          status: "refused",
          reasons: ["strategy_capital_budget_changed_or_unavailable"],
          tradeDecisionReview,
          ...reviewHistory(),
        });
        return Object.freeze({
          status: "refused" as const,
          outcome: outcome.input,
          tradeDecisionReview,
          ...reviewHistory(),
        });
      }
    }
    setStage("order_dispatch");
    const result = await dispatchOrder(orderRequest(referencePrice));
    if (!result.ok) {
      const outcome = await appendOutcome({
        signalId: input.signalId,
        status: "refused",
        reasons: [...result.refusals],
        // `safetyFailure` only exists on the Alpaca result shape; the moomoo result shape has
        // no such field. `in` keeps this safe across the unioned result type.
        ...("safetyFailure" in result && result.safetyFailure
          ? { executionSafetyFailure: result.safetyFailure }
          : {}),
        tradeDecisionReview,
        ...reviewHistory(),
      });
      return Object.freeze({
        status: "refused" as const,
        outcome: outcome.input,
        tradeDecisionReview,
        ...reviewHistory(),
      });
    }
    setStage("fill_projection");
    const recorded = await (params.recordFill ?? recordCycleFill)({
      directory: params.directory,
      receipt: result.receipt,
    });
    if (!recorded.recorded || !recorded.marked || recorded.refusal) {
      const outcome = await appendOutcome({
        signalId: input.signalId,
        status: "uncertain",
        reasons: [recorded.refusal ?? "fill did not reach a complete local ledger projection"],
        tradeDecisionReview,
        ...reviewHistory(),
      });
      return Object.freeze({
        status: "uncertain" as const,
        outcome: outcome.input,
        tradeDecisionReview,
        ...reviewHistory(),
      });
    }
    const outcome = await appendOutcome({
      signalId: input.signalId,
      status: "placed",
      receiptId: result.receipt.receiptId,
      reasons: protectiveExit
        ? [
            "strategy-owned protective exit; discretionary model review bypassed",
            ...(Math.min(initialSellQuantity, boundedExitQuantity(referencePrice)) < sellQuantity
              ? ["owned exit tranche sized within unchanged notional caps"]
              : []),
          ]
        : [],
      tradeDecisionReview,
      ...reviewHistory(),
    });
    return Object.freeze({
      status: "placed" as const,
      outcome: outcome.input,
      receipt: result.receipt,
      ledger: recorded,
      tradeDecisionReview,
      ...reviewHistory(),
    });
  } catch (error) {
    // An unexpected throw used to be recorded as a bare `intraday_execution_unexpected_error`
    // with the stage and nothing else — 650 such refusals accumulated since 2026-10-01 with no
    // way to see what actually threw. Surface the message once, without changing the outcome.
    if (
      !(error instanceof FinanceExecutionSafetyUncertainError) &&
      !(error instanceof FinanceExecutionSafetyTerminalFailureError) &&
      !(error instanceof FinanceExecutionSafetyFactsError) &&
      !(error instanceof PreparationDeadlineError) &&
      !(error instanceof AlpacaSafetyQuoteReadError) &&
      !(error instanceof FinanceAccountReadError) &&
      !signal.aborted
    ) {
      process.stderr.write(
        `[intraday-execution] unexpected error at stage=${stage}: ${
          error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        }\n`,
      );
    }
    const uncertain = error instanceof FinanceExecutionSafetyUncertainError;
    const terminalFailure = error instanceof FinanceExecutionSafetyTerminalFailureError;
    const attempt = uncertain || terminalFailure ? error.attempt : undefined;
    const factsFailure =
      error instanceof FinanceExecutionSafetyFactsError
        ? {
            stage: "facts" as const,
            category: error.category,
            operation: "read_account_safety_facts" as const,
            ...(error.provider ? { provider: { ...error.provider } } : {}),
          }
        : undefined;
    const preparationFailure = !factsFailure && !attempt ? executionFailure(error) : undefined;
    const quoteFailure = preparationFailure?.quote;
    const outcome = await appendOutcome({
      signalId: input.signalId,
      status: uncertain ? "uncertain" : "refused",
      reasons: [
        attempt
          ? attempt.disposition === "not_started"
            ? "execution_dispatch_not_started"
            : attempt.disposition === "definite_rejection"
              ? "execution_venue_rejected"
              : "execution_outcome_unresolved"
          : factsFailure
            ? `execution_safety_${factsFailure.category}`
            : quoteFailure
              ? `intraday_execution_quote_unavailable:${quoteFailure.reason}${quoteFailure.stage ? `:${quoteFailure.stage}` : ""}`
              : "intraday_execution_unexpected_error",
      ],
      ...(preparationFailure ? { executionFailure: preparationFailure } : {}),
      ...(factsFailure ? { executionSafetyFailure: factsFailure } : {}),
      ...(attempt
        ? {
            executionSafetyFailure: {
              stage:
                attempt.phase === "not_started"
                  ? ("reservation" as const)
                  : attempt.phase === "receipt"
                    ? ("receipt" as const)
                    : ("execution" as const),
              category: "unexpected" as const,
              operation:
                attempt.phase === "not_started"
                  ? ("reserve_execution_claim" as const)
                  : attempt.phase === "receipt"
                    ? ("record_execution_receipt" as const)
                    : ("execute_order" as const),
              attempt,
            },
          }
        : {}),
      ...(tradeDecisionReview ? { tradeDecisionReview } : {}),
      ...reviewHistory(),
    });
    return Object.freeze({
      status: uncertain ? ("uncertain" as const) : ("refused" as const),
      outcome: outcome.input,
      ...(tradeDecisionReview ? { tradeDecisionReview } : {}),
      ...reviewHistory(),
    });
  }
}
