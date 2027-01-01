// GATE (memory/finance-system-map.md G4 G5 G6): the single place where evidence becomes target weights.
// New capabilities change `targets` here and nowhere else, and are registered in lcx-flow-graph.ts
// financeAutomaticLifecycleAudit with a reverse test. Entries may wait or shrink; exits never wait.
import fs from "node:fs";
import path from "node:path";
import { withTimeout } from "../utils/with-timeout.js";
import { readFinanceAccountEconomicFeedback } from "./finance-account-economic-feedback.js";
import { isAlpacaOrderUncertain } from "./finance-alpaca-execution-adapter.js";
import { AlpacaExecutionQuoteError } from "./finance-alpaca-execution-quote.js";
import {
  fetchAlpacaVenueState,
  runFinanceAlpacaOrder,
  type AlpacaVenueState,
} from "./finance-alpaca-run.js";
import {
  isAlpacaSafetyFailureCode,
  QUOTE_FORWARD_SKEW_TOLERANCE_MS,
} from "./finance-alpaca-safety-provider.js";
import { appendFinanceBars } from "./finance-bar-ledger.js";
/**
 * The daytime cycle computes strategy targets deterministically. For an authorized placement
 * on any venue that supplies a fresh executable quote (Alpaca or moomoo), a configured model
 * can veto exact candidates; approval only lets TypeScript's reconciliation, risk,
 * deduplication, and execution gates continue.
 *
 * Two properties are load-bearing here, and both exist because the naive version is wrong:
 *
 * 1. The signal is anchored to the last COMPLETED month end, never to "today". Recomputing a
 *    rolling 12-month return against today's price every day makes the sign flip mid-month on
 *    noise, which turns a monthly rule into a daily one and destroys the measured ~0.77
 *    direction changes per year. Anchoring keeps the signal constant for the whole month, so
 *    the only thing that moves day to day is price drift — which is a legitimate reason to
 *    rebalance, and not a new bet.
 *
 * 2. Drift, not signal, is what triggers daytime trades. Weights are risk-normalised
 *    (inverse volatility), and a position is only touched when it drifts outside a declared
 *    band. "Daytime must do work" is satisfied by checking every day; it is not satisfied by
 *    inventing a fresh signal every day.
 *
 * Model review is bounded to one call per eligible placement run on any review-capable venue.
 * Placement without a reviewer, empty-candidate, and blocked-readiness runs do not call a model.
 * A valid model veto or a completed response that breaks exact-candidate binding blocks the
 * affected order. An unavailable/failed advisory review is recorded but does not itself approve
 * or veto a deterministic candidate; the shared TypeScript execution gates remain authoritative.
 *
 * One side effect is not about trading: every run files the OHLC bars it already fetched into the
 * bar book. The cycle needs closes to trade; range measures (readiness, true drawdown, ATR) need
 * the high/low of the same bars and have no other supply, so discarding them after one use makes
 * those measures permanently unavailable for rules nobody backfilled by hand.
 */
import type { FinanceExecutionReconciliation } from "./finance-broker-reconciliation.js";
import { financeUsEquityRegularCloseInstant } from "./finance-cycle-schedule.js";
import { readFinanceDailyDecisionHistory } from "./finance-daily-decision-history.js";
import {
  annualisedVol,
  FINANCE_DAILY_VOLATILITY_LOOKBACK_CLOSES,
  financeLeadLagFollowDecision,
  financeMonthlyTrendReturn,
} from "./finance-daily-strategy.js";
import {
  accountCeilingCaps,
  capacityFundingBudget,
  freshExecutionCapacity,
} from "./finance-execution-capacity.js";
import { financeContractMultiplier, financeSignedNotional } from "./finance-instrument-contract.js";
export { annualisedVol } from "./finance-daily-strategy.js";
import {
  arbitrateEntry,
  latestOpinions,
  opinionReliability,
  tiltTargetsByOpinion,
  type OpinionReliability,
  type SecondOpinion,
} from "./finance-evidence-arbiter.js";
import {
  financeExecutionResearchLineageSchema,
  financeExecutionTargetWeightAuthorizationSchema,
  type FinanceExecutionResearchLineage,
} from "./finance-execution-adapter.js";
import type {
  FinanceExecutionIntent,
  FinanceExecutionReceipt,
} from "./finance-execution-adapter.js";
import {
  FinanceExecutionSafetyUncertainError,
  type FinanceExecutionSafetyFailure,
  type FinanceExecutionSafetyContextFactory,
} from "./finance-execution-safety.js";
import { createChinaReachableUsEodHistoryCollectionAdapter } from "./finance-free-market-collection-adapters.js";
import { readFinanceIntradayOwnedPositions } from "./finance-intraday-position.js";
import {
  createFinanceMarketCollectionRegistry,
  resolveFinanceMarketCollectionRegistryOptionsFromEnv,
  type FinanceMarketCollectionAdapter,
  type FinanceMarketCollectionItem,
} from "./finance-market-collection-registry.js";
import type { MoomooReadinessConfig } from "./finance-moomoo-readiness.js";
import { runFinanceMoomooOrder } from "./finance-moomoo-run.js";
import {
  readFinanceOutcomeFeedback,
  summarizeFinanceOutcomeFeedback,
  type FinanceOutcomeFeedback,
  type FinanceOutcomeFeedbackPolicy,
} from "./finance-outcome-feedback.js";
import { runFinancePaperOrder } from "./finance-paper-run.js";
import {
  composeFinancePortfolioTargets,
  validateFinancePortfolioPlan,
  type FinancePortfolioPlan,
  type FinancePortfolioCandidate,
} from "./finance-portfolio-composition.js";
import type { FinancePosition } from "./finance-position-ledger.js";
import {
  appendFinanceExecutionReceipt,
  appendFinancePositionMark,
  projectFinancePositions,
  readFinanceAccountPositionLedger,
  readFinancePositionLedger,
  readFinancePositionRecords,
} from "./finance-position-ledger.js";
import {
  assignFinancePositionRoles,
  financeCorrelatedRiskClusters,
  financeFamilyBookStats,
  persistFinancePositionRoles,
  readFinanceUnmanagedInstruments,
  planIndexHedge,
  summarizeFinancePositionRoles,
  type FinanceIndexHedgePlan,
} from "./finance-position-roles.js";
import { filterResearchCandidatesForVenue } from "./finance-research-candidate-filter.js";
import {
  financeBasketAnnualisedVol,
  financeRiskBudgetExposure,
  financeRiskBudgetedWeights,
  selectFinanceTopN,
  type FinanceRiskBudgetDeclaration,
  type FinanceSelectionDeclaration,
} from "./finance-risk-budget.js";
import { resolveFinanceStateDir, FINANCE_THESIS_LEDGER_FILENAME } from "./finance-state-dir.js";
import {
  applyFinanceRulePerformanceToAllocations,
  type FinanceRulePerformanceAction,
  type FinanceStrategyRulePerformance,
} from "./finance-strategy-rule-performance.js";
import { buildFinanceThesisDecisionContext } from "./finance-thesis-decision-context.js";
import {
  FINANCE_TRADE_DECISION_REVIEW_SCHEMA,
  FINANCE_TRADE_DECISION_REVIEW_TIMEOUT_MS,
  isValidFinanceTradeDecisionReviewResult,
  type FinanceTradeDecisionCandidate,
  type FinanceTradeDecisionReviewReceipt,
  type FinanceTradeDecisionReviewResult,
  type FinanceTradeDecisionReviewer,
} from "./finance-trade-decision-review.js";
import {
  compactFinanceTradeFeedback,
  type FinanceTradeExpectation,
} from "./finance-trade-feedback.js";
import {
  appendFinanceTradeJournal,
  FINANCE_TRADE_JOURNAL_FILENAME,
  readFinanceTradeJournal,
  type FinanceTradeJournalEntry,
} from "./finance-trade-journal.js";
import { financeCycleVenueScope, venueBroker } from "./finance-venue.js";

export const FINANCE_DAILY_CYCLE_SCHEMA = "lcx_finance_daily_cycle_v1" as const;

/** Venues the daily cycle can dispatch to. Anything else is refused, never downgraded to paper. */
export type FinanceDailyCycleVenue = "paper" | "alpaca" | "moomoo";

type CycleVenueKind = "paper" | "alpaca" | "moomoo" | "unknown";

/** Classify a venue by its broker segment; unknown brokers stay unknown rather than becoming paper. */
function cycleVenueKind(venue: string): CycleVenueKind {
  const broker = venueBroker(venue);
  if (broker === "paper" || broker === "alpaca" || broker === "moomoo") {
    return broker;
  }
  return "unknown";
}

/**
 * Both order paths return the same shape, so the cycle can treat them identically and a
 * per-instrument failure becomes a refusal instead of an aborted run.
 */
type FinanceCycleOrderOutcome =
  | Awaited<ReturnType<typeof runFinanceAlpacaOrder>>
  | Awaited<ReturnType<typeof runFinanceMoomooOrder>>
  | Awaited<ReturnType<typeof runFinancePaperOrder>>
  | Readonly<{ ok: false; stage: "place"; refusals: readonly string[]; uncertain: true }>;

export type FinanceDailyCycleCaps = Readonly<{
  maxOrderNotional: number;
  maxInstrumentNotional: number;
  maxOrdersPerRun: number;
}>;

/**
 * moomoo orders are marketable limits this many bps through the touch: they fill like market orders
 * in a normal market and refuse a gap or bad print instead of chasing it.
 */
export const FINANCE_MOOMOO_MARKETABLE_LIMIT_BPS = 20;

/**
 * Post-trade cost record (implementation shortfall). One row per attempted venue order so the
 * real cost of trading is measured rather than assumed: decision price (the signal's close),
 * arrival quote, fill, and a conservative shadow fill (buy at ask + 1 bp, sell at bid - 1 bp)
 * because paper fills are systematically kinder than live ones. Signed so positive is a cost.
 */
export type FinanceExecutionQualityRow = Readonly<{
  at: string;
  runAuthorizationId: string;
  instrument: string;
  side: "buy" | "sell";
  status: "filled" | "unfilled";
  decisionPrice: number;
  decisionAt: string;
  arrivalBid?: number;
  arrivalAsk?: number;
  arrivalMid: number;
  arrivalAt: string;
  limitPrice?: number;
  fillPrice?: number;
  filledQuantity: number;
  notional: number;
  delayBps: number;
  halfSpreadBps?: number;
  executionBps?: number;
  shadowFillPrice: number;
  /** Shadow minus actual, signed as a cost: how much kinder the venue fill was than a live one. */
  shadowGapBps?: number;
}>;

const bps = (value: number) => Number((value * 10_000).toFixed(2));

export function financeExecutionQualityRow(input: {
  at: string;
  runAuthorizationId: string;
  instrument: string;
  side: "buy" | "sell";
  decisionPrice: number;
  decisionAt: string;
  quote: FinanceDailyCycleExecutionQuote;
  limitPrice?: number;
  fillPrice?: number;
  filledQuantity: number;
  notional: number;
}): FinanceExecutionQualityRow | undefined {
  const direction = input.side === "buy" ? 1 : -1;
  const bid = input.quote.bidPrice;
  const ask = input.quote.askPrice;
  const mid =
    bid !== undefined && ask !== undefined && bid > 0 && ask >= bid
      ? (bid + ask) / 2
      : input.quote.referencePrice;
  if (!(mid > 0) || !(input.decisionPrice > 0)) {
    return undefined;
  }
  const touch =
    input.side === "buy"
      ? (ask ?? input.quote.referencePrice)
      : (bid ?? input.quote.referencePrice);
  const shadowFillPrice = Number((touch * (1 + direction * 0.0001)).toFixed(6));
  const filled = input.fillPrice !== undefined && input.fillPrice > 0 && input.filledQuantity > 0;
  return Object.freeze({
    at: input.at,
    runAuthorizationId: input.runAuthorizationId,
    instrument: input.instrument,
    side: input.side,
    status: filled ? "filled" : "unfilled",
    decisionPrice: input.decisionPrice,
    decisionAt: input.decisionAt,
    ...(bid === undefined ? {} : { arrivalBid: bid }),
    ...(ask === undefined ? {} : { arrivalAsk: ask }),
    arrivalMid: Number(mid.toFixed(6)),
    arrivalAt: input.quote.referencePriceAt,
    ...(input.limitPrice === undefined ? {} : { limitPrice: input.limitPrice }),
    ...(filled ? { fillPrice: input.fillPrice } : {}),
    filledQuantity: filled ? input.filledQuantity : 0,
    notional: input.notional,
    delayBps: bps(direction * (mid / input.decisionPrice - 1)),
    ...(bid !== undefined && ask !== undefined && ask >= bid
      ? { halfSpreadBps: bps((ask - bid) / 2 / mid) }
      : {}),
    ...(filled ? { executionBps: bps(direction * ((input.fillPrice as number) / mid - 1)) } : {}),
    shadowFillPrice,
    ...(filled
      ? { shadowGapBps: bps(direction * (shadowFillPrice / (input.fillPrice as number) - 1)) }
      : {}),
  });
}

export async function appendFinanceExecutionQuality(
  directory: string,
  row: FinanceExecutionQualityRow,
): Promise<void> {
  await fs.promises.mkdir(directory, { recursive: true });
  await fs.promises.appendFile(
    path.join(directory, "execution-quality.jsonl"),
    `${JSON.stringify(row)}\n`,
    "utf8",
  );
}

export function summarizeFinanceExecutionQuality(rows: readonly FinanceExecutionQualityRow[]) {
  const mean = (values: number[]) =>
    values.length === 0
      ? null
      : Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2));
  const filled = rows.filter((row) => row.status === "filled");
  const pick = (key: "delayBps" | "halfSpreadBps" | "executionBps" | "shadowGapBps") =>
    filled.flatMap((row) => (typeof row[key] === "number" ? [row[key]] : []));
  return Object.freeze({
    orders: rows.length,
    filled: filled.length,
    unfilled: rows.length - filled.length,
    meanDelayBps: mean(pick("delayBps")),
    meanHalfSpreadBps: mean(pick("halfSpreadBps")),
    meanExecutionBps: mean(pick("executionBps")),
    meanShadowGapBps: mean(pick("shadowGapBps")),
  });
}

/** A trusted caller supplies an execution quote independently of research history. */
export type FinanceDailyCycleExecutionQuote = Readonly<
  Pick<FinanceExecutionIntent, "referencePrice" | "referencePriceAt"> & {
    sourceUrlOrArtifact: string;
    bidPrice?: number;
    askPrice?: number;
    feed?: string;
    /** Risk reference only; neither bid nor ask guarantees an eventual market fill. */
    priceBasis?: "bid" | "ask" | "reference";
    /** Maximum age authorized by the caller for this quote, not a universal market policy. */
    maxAgeMs: number;
  }
>;

export type FinanceDailyCycleExecutionQuoteProvider = (
  request: { instrument: string; assetClass: string; side: "buy" | "sell" },
  signal: AbortSignal,
) => Promise<FinanceDailyCycleExecutionQuote>;

export function executionQuoteIssue(
  quote: FinanceDailyCycleExecutionQuote | undefined,
  nowMs: number,
): string | null {
  if (!quote) {
    return "no execution quote; research EOD bars cannot authorize venue placement";
  }
  if (quote.bidPrice !== undefined || quote.askPrice !== undefined) {
    if (
      typeof quote.bidPrice !== "number" ||
      !Number.isFinite(quote.bidPrice) ||
      quote.bidPrice <= 0 ||
      typeof quote.askPrice !== "number" ||
      !Number.isFinite(quote.askPrice) ||
      quote.askPrice < quote.bidPrice
    ) {
      return "execution quote requires valid noncrossed bid/ask";
    }
  }
  const timestamp = Date.parse(quote.referencePriceAt);
  if (
    !Number.isFinite(quote.referencePrice) ||
    quote.referencePrice <= 0 ||
    !quote.sourceUrlOrArtifact.trim() ||
    !Number.isFinite(timestamp) ||
    !Number.isFinite(quote.maxAgeMs) ||
    quote.maxAgeMs < 0 ||
    !Number.isFinite(nowMs)
  ) {
    return "execution quote has invalid price, source, timestamp or age policy";
  }
  // A broker quote timestamp may sit slightly ahead of our clock (the IEX feed measured ~1.5s
  // fast on 2026-10-22). The source gate (assertFreshQuote) already tolerates
  // QUOTE_FORWARD_SKEW_TOLERANCE_MS, so this gate must apply the same tolerance or a quote
  // accepted upstream is refused here as "in the future" — which is exactly how a whole session
  // of intraday breakouts got refused. A quote genuinely dated beyond the tolerance is still
  // refused; only the clock-skew window is forgiven.
  if (timestamp > nowMs + QUOTE_FORWARD_SKEW_TOLERANCE_MS) {
    return "execution quote is in the future";
  }
  if (nowMs - timestamp > quote.maxAgeMs) {
    return "execution quote is stale";
  }
  return null;
}

/** A pending agent decision older than one full cycle is stale and must be re-proposed. */
export const FINANCE_AGENT_DECISION_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * The One Decision Loop selector.
 *
 * The journal is append-only, so a status update is a later entry with the same
 * entryId. Take the latest entry per id, then keep only `proposed` decisions that
 * are still fresh, belong to the cycle's instrument scope and carry a real size.
 * A buy without a protective stop is not executable: sizing from a stop and
 * placing none is worse than not proposing the order.
 */
export function selectPendingAgentDecision(params: {
  entries: readonly FinanceTradeJournalEntry[];
  asOf: string;
  instruments: readonly string[];
  maxAgeMs?: number;
}): FinanceTradeJournalEntry | undefined {
  const asOfMs = Date.parse(params.asOf);
  if (!Number.isFinite(asOfMs)) {
    return undefined;
  }
  const allowed = new Set(params.instruments.map((instrument) => instrument.trim().toUpperCase()));
  const latest = new Map<string, FinanceTradeJournalEntry>();
  for (const entry of params.entries) {
    const atMs = Date.parse(entry.at);
    if (!Number.isFinite(atMs) || atMs > asOfMs) {
      continue;
    }
    const current = latest.get(entry.entryId);
    if (current === undefined || Date.parse(current.at) < atMs) {
      latest.set(entry.entryId, entry);
    }
  }
  const maxAgeMs = params.maxAgeMs ?? FINANCE_AGENT_DECISION_MAX_AGE_MS;
  return [...latest.values()]
    .filter((entry) => {
      if (entry.status !== "proposed" || !allowed.has(entry.instrument)) {
        return false;
      }
      if (asOfMs - Date.parse(entry.at) > maxAgeMs) {
        return false;
      }
      if (entry.quantity === undefined || entry.quantity <= 0) {
        return false;
      }
      return entry.side !== "buy" || (entry.stopPrice !== undefined && entry.stopPrice > 0);
    })
    .toSorted((left, right) => Date.parse(right.at) - Date.parse(left.at))[0];
}

function executionQuoteProviderFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (message === "timeout") {
    return "execution quote timeout";
  }
  if (error instanceof AlpacaExecutionQuoteError) {
    const status = error.httpStatus === undefined ? "" : `_http_${error.httpStatus}`;
    return `execution quote unavailable (${error.failureCode}${status})`;
  }
  if (isAlpacaSafetyFailureCode(message)) {
    return `execution quote unavailable (${message})`;
  }
  return "execution quote unavailable";
}

export type FinanceDailyAccountBook = Readonly<{
  reconciliation?: FinanceExecutionReconciliation;
  accountId: string;
  /** Broker-level venue of the account that produced this book (`moomoo:paper`, `alpaca:paper`, …). */
  venue: string;
  observedAt: string;
  expiresAt: string;
  equity: number;
  /**
   * Observed broker cash from the same book read. Optional: a venue whose book cannot
   * report cash keeps the previous behaviour. The intraday entry path bounds a buy to
   * this when present, because a size that exceeds available cash is refused by the
   * execution safety gate after the model review (moomoo paper, 2026-12-21..24).
   */
  availableCash?: number;
  positions: readonly { instrument: string; quantity: number; marketValue: number }[];
  /** Read-only early screening evidence, never execution authority or a reserved claim. */
  executionCapacity?: Readonly<{
    source: "controller_account_safety_facts";
    accountId: string;
    venue: string;
    observedAt: string;
    expiresAt: string;
    policyPlanId: string;
    policyRevision: string;
    grossExposure: number;
    maxGrossExposure: number;
    uncertaintyReserve: number;
    /** Fresh fully-funded cash; omitted only by legacy read-only callers. */
    availableCash?: number;
    /** Observed broker buying power; present only when the policy authorizes margin. */
    buyingPower?: number;
    /** Policy fraction of buying power deployable; paired with buyingPower. */
    buyingPowerUtilizationFraction?: number;
  }>;
}>;

export type FinanceDailyCycleParams = Readonly<{
  createSafetyContext?: FinanceExecutionSafetyContextFactory;
  accountId?: string;
  accountBookProvider?: (
    signal: AbortSignal,
    candidate?: { instrument: string; side: "buy" | "sell" },
  ) => Promise<FinanceDailyAccountBook>;
  /** Exact book to re-price when no broker accountBook is supplied (a preview run). */
  positionAccountScope?: Readonly<{ accountId: string; venue: string }>;
  instruments: readonly string[];
  /**
   * Held instruments outside today's strategy universe. They are priced and admitted for exits
   * only: the strategy still emits targets for its own universe, and a held name with no target
   * receives the existing zero-target exit. Without this, a position that leaves the universe
   * can be refused by the execution adapter's instrument allowlist and stay on the book.
   */
  exitOnlyInstruments?: readonly string[];
  equity: number;
  asOf: string;
  caps: FinanceDailyCycleCaps;
  /** Derive the per-order ceiling from account equity instead of the declared caps. */
  capsFromEquity?: boolean;
  /**
   * Shares of equity the derived ceilings should use (`0 < f <= 1`).
   *
   * Without these the derived ceiling is the whole equity, which means a 1M book has a 1M
   * per-order limit and the declared dollar caps are silently ignored. With them the same
   * policy scales from the paper book to a live account of any size.
   */
  capFractions?: { order?: number; instrument?: number };
  /**
   * Long/short trend book (2026-11-24): maximum short sleeve as a fraction of equity. Absent
   * keeps the long-only book. Shorting also needs the venue policy's short authorization; the
   * execution gate still owns that decision.
   */
  shortSleeveMax?: number;
  /** Short the market index against the book's beta while the market trend is down. */
  indexHedge?: boolean;
  runAuthorizationId: string;
  /** Absolute weight difference that must be exceeded before a position is touched. */
  rebalanceBand?: number;
  /**
   * Tolerance as a fraction of the target weight, capped by `rebalanceBand`.
   *
   * An absolute band cannot work on a diversified book: with 46 names at 0.8%–3.9% each, a
   * 5% band is larger than every position's whole weight, so `|delta| - band` is zero for
   * every held name and no position can ever be trimmed. Proportional tolerance makes the
   * band meaningful at small weights while keeping the wide room for concentrated ones.
   */
  rebalanceBandFraction?: number;
  /**
   * Share of the book a single cycle may liquidate before the plan is refused.
   *
   * A different rule selection turns every held name it does not target into a zero-target
   * sell: on 2026-12-07 the v1 retirement and v2 activation planned 42 sells (~87% of the
   * book) into six ETFs, all legal reducing orders. That switch is intended, so this limit is
   * opt-in and unset by default; set it for unattended runs where a wrong rule must not
   * liquidate the book.
   */
  maxBulkLiquidationFraction?: number;
  /** Explicit override for an intended strategy switch. */
  allowBulkLiquidation?: boolean;
  /**
   * How far the execution quote may move from the reviewed quote and still execute.
   *
   * Defaults to 0.002 (20 bps). An exact-match rule refused every order as soon as the
   * market ticked between review and dispatch.
   */
  reviewQuoteToleranceFraction?: number;
  /** Account peak equity; with `drawdownHaltFraction`, scales order ceilings continuously. */
  peakEquity?: number;
  /** Drawdown at which the gate halts. Scaling approaches it instead of stepping over it. */
  drawdownHaltFraction?: number;
  /** Equity at the session open; with `dailyLossHaltFraction`, scales ceilings intraday. */
  dayOpenEquity?: number;
  /** Session loss at which the gate halts. Scaling approaches it instead of stepping over it. */
  dailyLossHaltFraction?: number;
  /** Signal horizon from the bound strategy; direct legacy callers retain 12 months. */
  lookbackMonths?: number;
  /** Fraction kept in the inverse-volatility core sleeve; the remainder is tactical trend. */
  coreWeightFraction?: number;
  /**
   * Controller-owned capital ramp in (0, 1]: every target weight is scaled by it before drift.
   * Scaling the weights (not the sizing equity) keeps current weights, the drift and the execution
   * gate's target-weight check on the same real-equity basis, so a ramp can trim as well as add.
   */
  exposureScale?: number;
  /** Controller-declared account budgets and reviewed research targets. Never model authority. */
  portfolioPlan?: FinancePortfolioPlan;
  trendStrategies?: readonly (
    | {
        form?: "cross_asset_trend";
        ruleId: string;
        lookbackMonths: number;
        instruments: readonly string[];
        /** Optional ranking; absent keeps "every instrument with a positive trend". */
        selection?: FinanceSelectionDeclaration;
        /** Optional absolute exposure budget; absent keeps the fully-invested core/tactical split. */
        riskBudget?: FinanceRiskBudgetDeclaration;
      }
    | {
        form: "relation_lead_lag_follow";
        ruleId: string;
        leader: string;
        follower: string;
        lagSessions: number;
        instruments: readonly string[];
      }
  )[];
  /**
   * Controller-reviewed portfolio candidates emitted by a non-trend research strategy
   * (pair/stat-arb, options, cross-asset, …). They are composed into the same
   * budget-controlled portfolio as the trend sleeve: every candidate's `strategyId` must
   * already carry a budget allocation in `portfolioPlan`, so a research brain can never
   * spend equity it was not budgeted for. The trend sleeve stays the default; this only
   * opens the plug-in the daily-trend path hardcoded shut.
   */
  researchCandidates?: readonly FinancePortfolioCandidate[];
  /**
   * Actually place orders. Off by default: a plan is not an order.
   *
   * `paper` is the local simulator: no venue, no credential, fills labelled `paper:`.
   * `alpaca` reaches Alpaca's paper host with the configured `PK…` key; live has to be
   * asked for separately and is never the default here.
   * `moomoo` reaches the moomoo OpenAPI bridge through a readiness gate; `moomoo:paper`
   * and `moomoo:live` select the mode explicitly. Any other venue is refused, never
   * silently downgraded to the paper simulator.
   */
  place?: boolean;
  venue?: FinanceDailyCycleVenue;
  /** Moomoo execution mode; `"live"` (real money, arm-switch gated) unless explicitly `"paper"`. */
  moomooMode?: "paper" | "live";
  /** Readiness probes for a moomoo run; injectable so tests need no real OpenD/SDK. */
  moomooReadiness?: MoomooReadinessConfig;
  /** Policy-owned thresholds for the realized-outcome risk multiplier. */
  outcomeFeedbackPolicy?: FinanceOutcomeFeedbackPolicy;
  directory?: string;
  slippageBps?: number;
  /** Internal caller seam; no default feed and no promotion of EOD data to an execution quote. */
  executionQuotes?: ReadonlyMap<string, FinanceDailyCycleExecutionQuote>;
  executionQuoteProvider?: FinanceDailyCycleExecutionQuoteProvider;
  /** Configured-model veto review for exact candidates on any review-capable venue; never creates orders. */
  tradeDecisionReviewer?: FinanceTradeDecisionReviewer;
  /** Trusted control-layer clock; never use the strategy's historical asOf for live quote age. */
  executionNow?: () => number;
  /**
   * Latest realised-outcome performance review for each declared rule. When supplied (or read
   * from the state directory), the run multiplies each allocation's `budgetFraction` by the
   * rule's `suggestedWeightMultiplier` so a losing or unproven rule is downweighted and a
   * retired-eligible rule is withheld — without ever widening an allocation or deleting a rule.
   * It is a read-only proposal applied to the next allocation; retirement still requires the
   * strategy lifecycle owner.
   */
  rulePerformance?: FinanceStrategyRulePerformance;
}>;

export type FinanceDailyCycleTarget = Readonly<{
  instrument: string;
  /** Tactical trend state; `cash` leaves the core sleeve intact; `short` is the signed sleeve. */
  signal: "hold" | "cash" | "short";
  weight: number;
  annualisedVol: number;
  lastBarDate: string;
  close: number;
}>;

export type FinanceDailyCycleDrift = Readonly<{
  instrument: string;
  target: number;
  current: number;
  delta: number;
  action: "buy" | "sell" | "none";
  notional: number;
  /** `open` on a sell opens/adds a short; `close` on a buy covers one. Absent = long-only. */
  positionEffect?: "open" | "close";
}>;

export type FinanceDailyCycleReport = Readonly<{
  schemaVersion: typeof FINANCE_DAILY_CYCLE_SCHEMA;
  ok: boolean;
  asOf: string;
  /** Month end the signal was computed from. Constant within a calendar month. */
  signalAnchor: string;
  /** Configured buy-and-hold core fraction; zero lets the declared strategy set full target weights. */
  coreWeightFraction: number;
  /** Count of bounded model reviews; approval alone never authorizes an order. */
  modelCalls: number;
  tradeDecisionReview: FinanceTradeDecisionReviewReceipt;
  positionBook?: {
    source: "controller_account" | "receipt_ledger";
    accountId?: string;
    observedAt?: string;
    sizingEquity: number;
    reconciliation?: FinanceExecutionReconciliation;
  };
  /**
   * Actual realized outcomes from this account's receipt book and the bounded risk
   * multiplier this run applied to new buys. A losing streak reduces size; a winning
   * close restores it. The multiplier never exceeds 1.
   */
  outcomeFeedback?: FinanceOutcomeFeedback;
  portfolio?: ReturnType<typeof composeFinancePortfolioTargets>;
  targets: readonly FinanceDailyCycleTarget[];
  drift: readonly FinanceDailyCycleDrift[];
  dataIssues: readonly string[];
  placed: readonly { instrument: string; quantity: number; notional: number }[];
  refusals: readonly string[];
  /** Signed (long/short) trend book status for this run. */
  signedBook?: Readonly<{
    enabled: boolean;
    reason: string;
    longGross: number;
    shortGross: number;
  }>;
  /** Implementation shortfall of this run's venue orders (see FinanceExecutionQualityRow). */
  executionQuality?: ReturnType<typeof summarizeFinanceExecutionQuality>;
  /** The roster: every instrument's job (trend long/short, hedge, watch, exit, unmanaged). */
  positionRoles?: Readonly<{
    summary: ReturnType<typeof summarizeFinancePositionRoles>;
    families: ReturnType<typeof financeFamilyBookStats>;
    hedge: FinanceIndexHedgePlan | null;
    persistError?: string;
    entries: ReturnType<typeof assignFinancePositionRoles>;
  }>;
  /** How second opinions and overnight gaps changed entries this run. */
  secondOpinionArbitration?: readonly Readonly<{
    instrument: string;
    verdict: string;
    reason: string;
    side?: "buy" | "sell";
  }>[];
  /**
   * One Decision Loop outcomes for the agent's own proposed decisions. A refusal is a
   * judgement about that decision, recorded here, and never turns the whole day red.
   */
  agentDecisions: readonly {
    entryId: string;
    instrument: string;
    status: "placed" | "refused";
    reason?: string;
  }[];
  /** Which single decision source the cycle acted on; the other lane is the fallback. */
  decisionSource: "agent_decision" | "rule_drift" | "preview";
  /** Non-fatal: research candidates dropped because their instrument class has no execution adapter. */
  researchCandidateWarnings: readonly string[];
  /**
   * Budget adjustments applied from the realised-outcome performance review. Each entry names
   * the rule, the action and the before/after `budgetFraction`, so the run's own record shows
   * why a strategy was downweighted or withheld. Empty when no adjustment was warranted.
   */
  rulePerformanceApplied: readonly {
    ruleId: string;
    action: FinanceRulePerformanceAction;
    fromBudgetFraction: number;
    toBudgetFraction: number;
  }[];
  /** Research candidates that survived the venue-support gate and reached compose. */
  researchCandidateCount: number;
  executionFailures: readonly {
    instrument: string;
    orderStage: "readiness" | "compile" | "place";
    refusalReasons: readonly string[];
    safetyFailure?: FinanceExecutionSafetyFailure;
  }[];
  /**
   * What this run filed into the bar book.
   *
   * `appended: false` is the normal steady state, not a failure: an unchanged day re-appends an
   * identical batch and the book deduplicates it by content. So "nothing was filed today" and
   * "the history is already there" are different things, and the count says which.
   */
  barsFiled: readonly {
    instrument: string;
    /** Bars this run collected, repeats included. */
    barCount: number;
    /** Of those, how many were new to the book — the rest were exact replays, not re-filed. */
    newBarCount: number;
    appended: boolean;
  }[];
  /**
   * What this run re-priced in the position book.
   *
   * A position is valued with the mark the book holds for it, and a cycle that never trades leaves
   * that mark untouched — so the price a position was bought at stays the price it is valued at,
   * unrealized PnL reads zero, and the weights a rebalance is decided from come from cost rather
   * than from value. Priced here from the bars this run just filed, so the book the cycle trades
   * against is priced with the same day it just measured.
   */
  marksFiled: readonly {
    instrument: string;
    price: number;
    at: string;
    /** `false` means a mark for this instant was already on file: a re-run, or a closed market. */
    appended: boolean;
  }[];
  /**
   * Held positions this run could not price, because it collected no bars for them.
   *
   * Kept out of `dataIssues` on purpose. `ok` means "this run went through"; a position held
   * outside every rule is a standing fact about the book, not a fault of this run, and putting
   * it in `dataIssues` makes `ok` false every single day for as long as that position exists —
   * which is indistinguishable from a run that genuinely failed. Reported here, and red-flagged
   * by the link health check, where a standing fact belongs.
   */
  unpricedHoldings: readonly string[];
}>;

type Bar = Readonly<{ date: string; close: number }>;

/**
 * The instant a bar's close is true of, as a mark timestamp.
 *
 * A US cash session closes at 16:00 New York (20:00 UTC in daylight time, 21:00 UTC in standard
 * time). A bar whose close is still in the future is not a completed EOD observation, so it has
 * no valid mark instant yet. Relabelling it with the run time would create false source chronology.
 */
export function markInstantForBarDate(date: string, asOf: string): string | undefined {
  const close = financeUsEquityRegularCloseInstant(date);
  const closeMs = close === undefined ? Number.NaN : Date.parse(close);
  const asOfMs = Date.parse(asOf);
  if (!Number.isFinite(closeMs) || !Number.isFinite(asOfMs)) {
    return undefined;
  }
  if (closeMs > asOfMs) {
    return undefined;
  }
  return close;
}

/**
 * A position mark used for EOD portfolio sizing must describe the same observation as the
 * newest completed bar. A later fill/quote mark may be real, but mixing it with an older bar
 * silently changes the denominator of the strategy, so venue execution must wait for a
 * same-source refresh instead of treating the two clocks as interchangeable.
 */
export function markBarConsistencyIssue(
  mark: Readonly<{ price: number; at: string }> | undefined,
  bar: Bar | undefined,
  asOf: string,
): string | null {
  if (!mark || !bar) {
    return null;
  }
  const expectedAt = markInstantForBarDate(bar.date, asOf);
  if (expectedAt === undefined) {
    return `latest EOD bar ${bar.date} is not closed at ${asOf}`;
  }
  if (mark.at !== expectedAt) {
    return `latest position mark ${mark.at} does not match latest EOD bar close ${expectedAt}`;
  }
  if (Math.abs(mark.price - bar.close) > 1e-9) {
    return `latest position mark price ${mark.price} does not match latest EOD bar close ${bar.close}`;
  }
  return null;
}

/** The last month end whose month is strictly before `asOf`'s month. */
export function lastCompletedMonthEnd(months: readonly Bar[], asOf: string): Bar | undefined {
  const asOfMonth = asOf.slice(0, 7);
  for (let index = months.length - 1; index >= 0; index -= 1) {
    const candidate = months[index];
    if (candidate && candidate.date.slice(0, 7) < asOfMonth) {
      return candidate;
    }
  }
  return undefined;
}

function monthEnds(series: readonly Bar[]): Bar[] {
  const byMonth = new Map<string, Bar>();
  for (const row of series) {
    const key = row.date.slice(0, 7);
    const previous = byMonth.get(key);
    if (!previous || row.date > previous.date) {
      byMonth.set(key, row);
    }
  }
  return [...byMonth.values()].toSorted((a, b) => a.date.localeCompare(b.date));
}

/**
 * Reverse-solve the stop distance so the compiler's risk sizing lands on the intended notional.
 *
 * The compiler sizes as `equity * maxRiskPerTradeFraction / stopDistance`. Feeding it a fixed
 * 15% stop gives every instrument the same ~6.5k regardless of its target weight, which quietly
 * flattens the inverse-volatility allocation the whole strategy exists to express: SPY wanted
 * 21k and GLD 9k, and both got ~6k. Solving `stopDistance = equity * f / notional` instead makes
 * the risk budget carry the allocation.
 *
 * The clamp is not decoration. A tiny notional solves to a very wide stop and a large one to a
 * stop so tight that ordinary noise would trigger it, so the answer is bounded to a range a
 * trend strategy can actually survive. Inside the band the sizing is exact; outside it the cap
 * still binds and the residual is carried to the next session.
 */
const FINANCE_SPLIT_RATIOS = [2, 3, 4, 5, 6, 7, 8, 10, 15, 20, 25, 30, 40, 50] as const;

/**
 * Split-adjust a daily close series. A one-day ratio within 5% of 1/n (forward split) or n
 * (reverse split) for a common split ratio n is treated as a split and every earlier close is
 * scaled by it. A genuine one-day halving of a liquid name is rarer than a 2:1 split; the price
 * a trade is placed at is the live quote, never this adjusted history.
 */
export function adjustFinanceSplits<T extends { date: string; close: number }>(
  series: readonly T[],
): { series: T[]; splits: { date: string; ratio: string }[] } {
  const factors = Array.from({ length: series.length }, () => 1);
  const splits: { date: string; ratio: string }[] = [];
  for (let index = 1; index < series.length; index += 1) {
    const ratio = series[index].close / series[index - 1].close;
    if (!Number.isFinite(ratio) || (ratio > 0.6 && ratio < 1.7)) {
      continue;
    }
    for (const n of FINANCE_SPLIT_RATIOS) {
      const forward = Math.abs(ratio * n - 1) < 0.05;
      const reverse = Math.abs(ratio / n - 1) < 0.05;
      if (forward || reverse) {
        const scale = forward ? 1 / n : n;
        for (let earlier = 0; earlier < index; earlier += 1) {
          factors[earlier] *= scale;
        }
        splits.push({ date: series[index].date, ratio: forward ? `${n}:1` : `1:${n}` });
        break;
      }
    }
  }
  if (splits.length === 0) {
    return { series: [...series], splits };
  }
  return {
    series: series.map((row, index) => ({ ...row, close: row.close * factors[index] })),
    splits,
  };
}

export function solveInvalidationPrice(
  close: number,
  notional: number,
  equity: number,
  side: "buy" | "sell" = "buy",
): number {
  const RISK_FRACTION = 0.01;
  const MIN_STOP = 0.05;
  const MAX_STOP = 0.3;
  const raw = notional > 0 && equity > 0 ? (equity * RISK_FRACTION) / notional : MAX_STOP;
  const stop = Math.min(Math.max(raw, MIN_STOP), MAX_STOP);
  return Number((close * (side === "buy" ? 1 - stop : 1 + stop)).toFixed(2));
}

/**
 * Share of the book a cycle would liquidate: reducing orders whose target is exactly zero.
 *
 * Zero-target sells are how a strategy leaves a position, so they are individually correct.
 * In bulk they are also what a wrong rule selection looks like, which is why the caller
 * compares this fraction against a declared limit instead of trusting the target list.
 */
export function financeBulkLiquidationFraction(
  drift: readonly { action: string; target: number; notional: number }[],
  bookNotional: number,
): number {
  if (!Number.isFinite(bookNotional) || bookNotional <= 0) {
    return 0;
  }
  const liquidation = drift.reduce((sum, row) => {
    if (row.action !== "sell" || row.target !== 0) {
      return sum;
    }
    return sum + (Number.isFinite(row.notional) ? Math.max(0, row.notional) : 0);
  }, 0);
  return Number.isFinite(liquidation) ? liquidation / bookNotional : 0;
}

/**
 * Whether a held instrument that has no target this cycle should receive an explicit zero
 * target so the drift path plans its exit.
 *
 * Two kinds of orphan need one: a position whose rule was withheld or retired, and a position
 * the operator declares exit-only because it left the strategy universe. Without the zero
 * target such a name is priced, admitted for trading, and then never planned for sale — the
 * book keeps it indefinitely, which is exactly how a position becomes uncloseable.
 */
export function financeShouldEmitExitTarget(params: {
  weight: number;
  targeted: boolean;
  withheld: boolean;
  exitOnly: boolean;
  /**
   * Whether the instrument has a usable close this cycle. An unpriced holding is a data gap,
   * not a decision to leave: without this guard a name whose bars failed to load would be
   * absent from `targets` and then sold at market.
   */
  priced: boolean;
}): boolean {
  if (!params.priced) {
    return false;
  }
  if (!Number.isFinite(params.weight) || Math.abs(params.weight) === 0) {
    return false;
  }
  if (params.targeted) {
    return false;
  }
  return params.withheld || params.exitOnly;
}

/**
 * The band actually applied to a held position: the absolute band capped at a share of
 * the target weight. Shared by the excess calculation and the execution authorization so
 * the order the cycle plans is the order the safety gate permits. The two ends must use the
 * identical value; passing the raw absolute band downstream made proportional rebalances
 * (commit 0fac762491) get refused again at the safety gate.
 *
 * An absolute band alone cannot work on a diversified book: 46 names at 0.8%–3.9% against a
 * 5% band made `|delta| - band` zero for every held name, so no position could be trimmed.
 */
export function financeRebalanceEffectiveBand(params: {
  goal: number;
  band: number;
  bandFraction?: number;
}): number {
  const fraction = params.bandFraction;
  return fraction !== undefined && fraction > 0 && Math.abs(params.goal) > 0
    ? Math.min(params.band, Math.abs(params.goal) * fraction)
    : params.band;
}

/** Weight difference a rebalance is allowed to act on, using the shared effective band. */
export function financeRebalanceExcess(params: {
  delta: number;
  goal: number;
  band: number;
  bandFraction?: number;
  /** Exits and fresh entries act on the whole delta: there is no position to sit near. */
  bypass: boolean;
}): number {
  const magnitude = Math.abs(params.delta);
  if (!Number.isFinite(magnitude) || magnitude === 0) {
    return 0;
  }
  if (params.bypass) {
    return magnitude;
  }
  return Math.max(0, magnitude - financeRebalanceEffectiveBand(params));
}

/**
 * Turn ledger positions into current weights.
 *
 * A held position whose price cannot be read is NOT a flat book, and it is not returned as a
 * zero weight either — it is returned in `unpriced` so the caller can say so. Handing back a
 * silent zero is the whole duplicate-order failure: the cycle then computes current = 0 for
 * something it already owns and buys it again.
 *
 * Flat positions (`quantity === 0`) are neither weighted nor unpriced: there is nothing to
 * price and nothing to protect.
 */
export function currentWeightsFromPositions(
  positions: readonly FinancePosition[],
  equity: number,
): { weights: ReadonlyMap<string, number>; unpriced: readonly string[] } {
  const weights = new Map<string, number>();
  const unpriced = new Set<string>();
  for (const position of positions) {
    const symbol = position.instrument.toUpperCase();
    if (position.quantity === 0) {
      continue;
    }
    const price = position.markPrice;
    if (price === undefined || !Number.isFinite(price) || price <= 0) {
      unpriced.add(symbol);
      continue;
    }
    if (equity <= 0) {
      continue;
    }
    weights.set(symbol, (position.quantity * price) / equity);
  }
  return { weights, unpriced: [...unpriced].toSorted() };
}

/**
 * Check one instrument against the venue before trading it, or return why not.
 *
 * The venue is the authoritative book, so "did the last order fill?" is answered by asking it
 * rather than by remembering it. Two things stop a trade, and both are about buying the same
 * thing twice:
 *
 * 1. An order is still open there — placing another is a duplicate by construction.
 * 2. The venue holds a quantity the local ledger does not know about — the ledger missed a
 *    fill, and sizing from it would buy into a position that is already bigger than it thinks.
 *
 * `null` means "nothing to report, trade it".
 */
export function venueReconciliationIssue(params: {
  instrument: string;
  openOrders: number;
  /** Signed quantity the venue reports. `undefined` is "unknown", which is not the same as 0. */
  venueQuantity?: number;
  ledgerQuantity: number;
}): string | null {
  if (params.openOrders > 0) {
    return (
      `venue already has ${params.openOrders} open order(s) for this instrument; ` +
      `refusing to place another`
    );
  }
  if (params.venueQuantity === undefined) {
    return null;
  }
  if (Math.abs(params.venueQuantity - params.ledgerQuantity) > 1e-6) {
    return (
      `out of sync with the venue: it holds ${params.venueQuantity}, the ledger says ` +
      `${params.ledgerQuantity}; refusing to size from a book that disagrees`
    );
  }
  return null;
}

/**
 * The receipts that belong to the book this run is actually trading.
 *
 * The ledger keeps simulated and venue fills in one append-only stream, and it counts them
 * apart precisely so a simulated book is never read as a real one. Reading the whole stream
 * here undoes that: a `--venue paper` fill will never appear at the venue, so carrying it into
 * an alpaca run makes `venueReconciliationIssue` disagree on every instrument, forever, with
 * no way to recover — one rehearsal would permanently brick the live path.
 */
export function receiptsForVenue(
  receipts: readonly FinanceExecutionReceipt[],
  venue: FinanceDailyCycleVenue,
): readonly FinanceExecutionReceipt[] {
  const broker = venueBroker(venue);
  if (broker === "paper") {
    return receipts.filter((receipt) => receipt.adapterKind === "paper");
  }
  // A venue book only carries fills placed at that same broker. Mixing an alpaca receipt into a
  // moomoo run (or the reverse) would make venue reconciliation disagree on every instrument.
  return receipts.filter(
    (receipt) => receipt.adapterKind === "venue" && venueBroker(receipt.venue) === broker,
  );
}

export type FinanceCycleFillRecord = Readonly<{
  /** Whether the ledger now knows about this fill. */
  recorded: boolean;
  /**
   * Whether the position can be priced. The next cycle reads current weights from the mark, so
   * a fill without one is a position that will be mistaken for an empty book tomorrow.
   */
  marked: boolean;
  /** Filled quantity. Zero when the venue reported no fill. */
  quantity: number;
  /** What the fill actually cost: filled quantity times the price the venue reports. */
  notional: number;
  /** Notional committed to this instrument after this fill, including what came before. */
  committedNotional: number;
  /** Non-null whenever the operator has to look at this by hand. */
  refusal: string | null;
}>;

/**
 * Remember a fill, or say why it could not be remembered.
 *
 * The ledger is the only memory the next cycle has: reading it is how `current` weights are
 * computed. Skipping this write means tomorrow reads a flat book, recomputes the same drift and
 * buys the same thing again — the duplicate-order failure, one layer above the one the fill
 * poll addresses.
 *
 * A fill that cannot be written is still committed money, so it counts toward the instrument
 * cap whether or not the write succeeded; the refusal is what tells the operator it happened.
 */
export async function recordCycleFill(params: {
  directory: string;
  receipt: FinanceExecutionReceipt;
  committedNotional?: number;
}): Promise<FinanceCycleFillRecord> {
  const { receipt } = params;
  const previous = params.committedNotional ?? 0;
  const quantity = receipt.fill.filledQuantity;
  const notional = Number((quantity * receipt.fill.fillPrice).toFixed(2));

  if (quantity <= 0) {
    return Object.freeze({
      recorded: false,
      marked: false,
      quantity: 0,
      notional: 0,
      committedNotional: previous,
      refusal: `order accepted but the venue reported no fill (${receipt.fill.venueRef})`,
    });
  }

  try {
    await appendFinanceExecutionReceipt(params.directory, receipt);
  } catch (error) {
    return Object.freeze({
      recorded: false,
      marked: false,
      quantity,
      notional,
      committedNotional: previous + receipt.notional,
      refusal:
        `filled ${quantity} but the ledger write failed — ` +
        (error instanceof Error ? error.message : String(error)),
    });
  }

  // The mark is what the next cycle prices this position with. Without it the position exists
  // but has no weight, which reads exactly like an empty book — and buys it again.
  try {
    await appendFinancePositionMark(params.directory, {
      instrument: receipt.instrument,
      price: receipt.fill.fillPrice,
      at: receipt.fill.filledAt,
    });
  } catch (error) {
    return Object.freeze({
      recorded: true,
      marked: false,
      quantity,
      notional,
      committedNotional: previous + receipt.notional,
      refusal:
        `filled ${quantity} and recorded, but the mark write failed — ` +
        (error instanceof Error ? error.message : String(error)),
    });
  }

  return Object.freeze({
    recorded: true,
    marked: true,
    quantity,
    notional,
    committedNotional: previous + receipt.notional,
    refusal: null,
  });
}

/**
 * One instrument's order attempt, with the failure contained to that instrument.
 *
 * The order path throws for reasons that say nothing about the rest of the book: a symbol the
 * venue will not accept. An uncertain submitted order is different: it may already consume
 * exposure, so the caller must stop the remaining book until reconciliation.
 */
export async function attemptCycleOrder(
  attempt: () => Promise<FinanceCycleOrderOutcome>,
): Promise<FinanceCycleOrderOutcome> {
  try {
    return await attempt();
  } catch (error) {
    return Object.freeze({
      ok: false as const,
      stage: "place" as const,
      ...(isAlpacaOrderUncertain(error) || error instanceof FinanceExecutionSafetyUncertainError
        ? { uncertain: true as const }
        : {}),
      refusals: Object.freeze([
        `order path threw — ${error instanceof Error ? error.message : String(error)}` +
          (error instanceof FinanceExecutionSafetyUncertainError && error.causeDiagnostic
            ? ` (cause=${error.causeDiagnostic})`
            : error instanceof Error && error.cause instanceof Error
              ? // A dispatch error carries the venue's own reason in `cause`. Dropping it left
                // the 2026-12-04 ADI rejection undiagnosable: the record said only "execution
                // was not accepted by the venue".
                ` (cause=${error.cause.message})`
              : ""),
      ]),
    });
  }
}

/**
 * Turn collected items into the bar book's `ohlcv` batch shape.
 *
 * Only rows that state all four prices are filed. A row missing `high`/`low` is not "a bar whose
 * range is unknown" — it is a quote — and filing it under `ohlcv` would hand range measures
 * numbers nobody observed, which is precisely what the `point_derived` shape exists to prevent.
 * Rows whose four prices contradict each other (`low` above the open/close, `high` below it) are
 * dropped for the same reason.
 */
function toOhlcvBatch(rows: readonly FinanceMarketCollectionItem[]): {
  bars: {
    date: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume?: number;
  }[];
  observedAt: string;
  providerName: string;
  sourceUrlOrArtifact: string;
} | null {
  const bars: {
    date: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume?: number;
  }[] = [];
  const acceptedRows: FinanceMarketCollectionItem[] = [];
  for (const row of rows) {
    const date = typeof row.data.date === "string" ? row.data.date.slice(0, 10) : "";
    const open = Number(row.data.open);
    const high = Number(row.data.high);
    const low = Number(row.data.low);
    const close = Number(row.data.close);
    const volume = Number(row.data.volume);
    if (
      !/^\d{4}-\d{2}-\d{2}$/u.test(date) ||
      !Number.isFinite(Date.parse(row.sourceTimestamp)) ||
      !Number.isFinite(Date.parse(row.observedAt))
    ) {
      continue;
    }
    if (![open, high, low, close].every((value) => Number.isFinite(value) && value > 0)) {
      continue;
    }
    if (low > Math.min(open, close) || high < Math.max(open, close)) {
      continue;
    }
    bars.push({
      date,
      open,
      high,
      low,
      close,
      ...(Number.isFinite(volume) && volume >= 0 ? { volume } : {}),
    });
    acceptedRows.push(row);
  }
  if (bars.length === 0) {
    return null;
  }
  bars.sort((left, right) => left.date.localeCompare(right.date));
  // Preserve when the source was actually observed. Alpaca timestamps label the New York session
  // date rather than the close instant, so using sourceTimestamp here would backdate a completed
  // bar to midnight and let an earlier as-of read see data that had not yet been collected.
  const observedAt = acceptedRows.reduce(
    (latest, row) => (row.observedAt > latest ? row.observedAt : latest),
    acceptedRows[0]?.observedAt ?? "",
  );
  return {
    bars,
    observedAt,
    providerName: acceptedRows[0]?.providerName ?? "unknown",
    sourceUrlOrArtifact: acceptedRows[0]?.sourceUrlOrArtifact ?? "",
  };
}

export async function runFinanceDailyCycle(
  params: FinanceDailyCycleParams,
): Promise<FinanceDailyCycleReport> {
  const asOf = params.asOf;
  // Production opts into deriving the per-order ceiling from the account instead of a
  // frozen startup constant; callers that declare explicit caps keep them.
  let caps =
    params.capsFromEquity === true
      ? accountCeilingCaps(params.caps, params.equity, params.capFractions)
      : params.caps;
  // Continuous drawdown response: at half the declared halt the ceilings are half, and the
  // scale never drops below 20% so a losing book keeps trading small instead of freezing.
  let drawdownNote: string | undefined;
  const continuousScale = (lossFraction: number, haltFraction: number): number => {
    if (
      !Number.isFinite(lossFraction) ||
      !Number.isFinite(haltFraction) ||
      haltFraction <= 0 ||
      haltFraction >= 1
    ) {
      return 1;
    }
    return Math.max(0.2, Math.min(1, 1 - Math.max(0, lossFraction) / haltFraction));
  };
  let exposureScale = 1;
  if (params.peakEquity !== undefined && params.drawdownHaltFraction !== undefined) {
    const peak = params.peakEquity;
    if (Number.isFinite(peak) && peak > 0) {
      const drawdown = Math.max(0, (peak - params.equity) / peak);
      const scale = continuousScale(drawdown, params.drawdownHaltFraction);
      if (scale < exposureScale) {
        exposureScale = scale;
        drawdownNote =
          `drawdown ${(drawdown * 100).toFixed(2)}% of peak: order ceilings scaled to ` +
          `${(scale * 100).toFixed(0)}%`;
      }
    }
  }
  if (params.dayOpenEquity !== undefined && params.dailyLossHaltFraction !== undefined) {
    const open = params.dayOpenEquity;
    if (Number.isFinite(open) && open > 0) {
      const loss = Math.max(0, (open - params.equity) / open);
      const scale = continuousScale(loss, params.dailyLossHaltFraction);
      if (scale < exposureScale) {
        exposureScale = scale;
        drawdownNote =
          `session loss ${(loss * 100).toFixed(2)}% from open: order ceilings scaled to ` +
          `${(scale * 100).toFixed(0)}%`;
      }
    }
  }
  if (exposureScale < 1) {
    caps = {
      ...caps,
      maxOrderNotional: caps.maxOrderNotional * exposureScale,
      maxInstrumentNotional: caps.maxInstrumentNotional * exposureScale,
    };
  }
  if (params.trendStrategies && !params.portfolioPlan) {
    throw new Error("multiple strategy inputs require an explicit portfolio budget");
  }

  const lookbackMonths = params.lookbackMonths ?? 12;
  if (!Number.isSafeInteger(lookbackMonths) || lookbackMonths < 1 || lookbackMonths > 120) {
    throw new Error("invalid monthly trend lookback");
  }
  const coreWeightFraction = params.coreWeightFraction ?? 0;
  if (!Number.isFinite(coreWeightFraction) || coreWeightFraction < 0 || coreWeightFraction > 1) {
    throw new Error("coreWeightFraction must be between 0 and 1");
  }
  if (params.portfolioPlan) {
    validateFinancePortfolioPlan(params.portfolioPlan, asOf, params.venue ?? "paper");
    // The existing live account seam does not yet carry a controller-bound portfolio account.
    if (
      params.place &&
      (params.venue === "alpaca" || params.venue === "moomoo") &&
      (!params.accountId || !params.accountBookProvider || !params.createSafetyContext)
    ) {
      throw new Error(
        "portfolio venue placement requires account-bound controller integration; preview only",
      );
    }
    if (
      params.place &&
      (params.venue === "alpaca" || params.venue === "moomoo") &&
      params.portfolioPlan.accountId !== params.accountId
    ) {
      throw new Error("portfolio plan account does not match the execution account");
    }
  }
  const band = params.rebalanceBand ?? 0.05;
  if (!Number.isFinite(band) || band < 0 || band > 1) {
    throw new Error("rebalanceBand must be between 0 and 1");
  }
  const bandFraction = params.rebalanceBandFraction;
  if (
    bandFraction !== undefined &&
    (!Number.isFinite(bandFraction) || bandFraction <= 0 || bandFraction > 1)
  ) {
    throw new Error("rebalanceBandFraction must be a fraction in (0, 1]");
  }
  const instruments = params.instruments.map((item) => item.toUpperCase());
  const dataIssues: string[] = [];
  if (drawdownNote !== undefined) {
    dataIssues.push(drawdownNote);
  }
  const researchCandidateWarnings: string[] = [];
  const refusals: string[] = [];
  const executionFailures: FinanceDailyCycleReport["executionFailures"][number][] = [];
  let modelVetoCount = 0;
  const placed: { instrument: string; quantity: number; notional: number }[] = [];
  const executionQualityRows: FinanceExecutionQualityRow[] = [];
  const recordExecutionQuality = async (row: FinanceExecutionQualityRow | undefined) => {
    if (row === undefined) {
      return;
    }
    executionQualityRows.push(row);
    // A diagnostic write never fails an order the venue already handled.
    await appendFinanceExecutionQuality(directory, row).catch(() => undefined);
  };
  const agentDecisions: {
    entryId: string;
    instrument: string;
    status: "placed" | "refused";
    reason?: string;
  }[] = [];

  const adapter = createChinaReachableUsEodHistoryCollectionAdapter();
  const monthSeries = new Map<string, Bar[]>();
  const closes = new Map<string, number[]>();
  const lastBar = new Map<string, Bar>();
  // Resolved once, so the bars this run reads are filed into the same book the run then trades
  // against — a supply written to a second directory is invisible to every read that matters.
  const directory = params.directory ?? resolveFinanceStateDir().directory;
  // Positions yesterday's roster found with no owning strategy are priced and exited today;
  // only the trend sleeve's execution budget admits them, and only to close them.
  const orphanInstruments = readFinanceUnmanagedInstruments(directory).filter(
    (instrument) => !instruments.includes(instrument),
  );
  const exitOnlyInstruments = (params.exitOnlyInstruments ?? [])
    .map((instrument) => instrument.trim().toUpperCase())
    .filter((instrument) => instrument.length > 0);
  const collectionInstruments = [
    ...new Set([...instruments, ...orphanInstruments, ...exitOnlyInstruments]),
  ];
  // OCC targets are execution-only: they have no bar series and must not enter collection.
  // They are added to the execution allowlist after the portfolio is composed.
  let executionInstruments: string[] = [...collectionInstruments];
  const barsFiled: {
    instrument: string;
    barCount: number;
    newBarCount: number;
    appended: boolean;
  }[] = [];

  for (const instrument of collectionInstruments) {
    try {
      const rows = await adapter.collect(
        {
          instrument,
          assetClass: "us_equity",
          collection: "eod_history",
          asOf,
          limit: 8000,
        },
        AbortSignal.timeout(60_000),
      );
      const series = rows
        .map((row) => ({
          // A non-string date stringified would be "[object Object]", which then fails the
          // filter below and reads as "no data". Asking the type is cheaper than debugging that.
          date: typeof row.data.date === "string" ? row.data.date : "",
          close: Number(row.data.close),
        }))
        .filter(
          (row) =>
            /^\d{4}-\d{2}-\d{2}$/u.test(row.date) && Number.isFinite(row.close) && row.close > 0,
        )
        .toSorted((a, b) => a.date.localeCompare(b.date));
      // The China-reachable EOD source is not split-adjusted (AAPL 2020-08-31 reads -74%,
      // BRK.B 2010 -98%). A split inside the 12-month lookback or the 253-close volatility
      // window flips the trend signal and inflates volatility, so the prices used for the
      // signal are split-adjusted here. Filed bars below stay exactly as observed.
      const adjusted = adjustFinanceSplits(series);
      if (adjusted.splits.length > 0) {
        dataIssues.push(
          `${instrument}: split-adjusted for signal (${adjusted.splits.map((s) => `${s.date} ${s.ratio}`).join(", ")})`,
        );
      }
      const signalSeries = adjusted.series;

      // Supply: this run already paid for these bars, so file them where every later read looks.
      // Range measures have no other source of history, and a book that is only ever filled by
      // hand is a book that goes stale without saying so. Filed before the 400-bar signal
      // threshold on purpose: the threshold is about the signal, not about what is worth keeping.
      try {
        const batch = toOhlcvBatch(rows);
        if (batch === null) {
          dataIssues.push(`${instrument}: no complete OHLC row to file in the bar book`);
        } else {
          const result = await appendFinanceBars(directory, {
            instrument,
            derivation: "ohlcv",
            provenance: {
              origin: batch.providerName,
              sourceUrlOrArtifact: batch.sourceUrlOrArtifact,
              note:
                `${String(batch.bars.length)} daily bars collected by the unattended daytime ` +
                "cycle; end-of-day, research-only, not execution-grade; bars already in the " +
                "book are not filed again, so a record holds only the days that were new",
            },
            observedAt: batch.observedAt,
            bars: batch.bars,
          });
          barsFiled.push({
            instrument,
            barCount: batch.bars.length,
            newBarCount: batch.bars.length - result.repeatsSkipped,
            appended: result.appended,
          });
        }
      } catch (error) {
        // A bar book that cannot be written must not abort the run it was a side effect of:
        // the cycle's job is the book it trades, and a missing measurement supply is a reported
        // degradation, not a reason to stop trading.
        dataIssues.push(
          `${instrument}: bar book write failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      if (signalSeries.length < 400) {
        dataIssues.push(`${instrument}: only ${signalSeries.length} bars, need >= 400`);
        continue;
      }
      monthSeries.set(instrument, monthEnds(signalSeries));
      closes.set(
        instrument,
        signalSeries.slice(-FINANCE_DAILY_VOLATILITY_LOOKBACK_CLOSES).map((row) => row.close),
      );
      // The last bar is unaffected by adjustment (factors only scale earlier prices).
      lastBar.set(instrument, signalSeries[signalSeries.length - 1]);
    } catch (error) {
      dataIssues.push(`${instrument}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  let equity = params.equity;
  let accountBook: FinanceDailyAccountBook | undefined;
  if (params.accountBookProvider) {
    accountBook = await withTimeout(
      params.accountBookProvider(AbortSignal.timeout(120000)),
      120000,
    );
    const now = (params.executionNow ?? Date.now)();
    const symbols = new Set<string>();
    if (
      !params.accountId ||
      accountBook.accountId !== params.accountId ||
      venueBroker(accountBook.venue) !== venueBroker(params.venue ?? "paper") ||
      !Number.isFinite(accountBook.equity) ||
      // Zero equity is a funding fact, not a broken snapshot. Treating it as invalid used to
      // abort the whole cycle on an unfunded live account, which stopped research, drift and
      // the agent decision lane together. A negative book still means the snapshot is wrong.
      accountBook.equity < 0 ||
      !Number.isFinite(Date.parse(accountBook.observedAt)) ||
      Date.parse(accountBook.observedAt) > now ||
      !(Date.parse(accountBook.expiresAt) > now)
    ) {
      throw new Error("account-bound position snapshot invalid or expired");
    }
    for (const position of accountBook.positions) {
      if (
        !position.instrument ||
        position.instrument !== position.instrument.toUpperCase() ||
        symbols.has(position.instrument) ||
        !Number.isFinite(position.quantity) ||
        position.quantity === 0 ||
        !Number.isFinite(position.marketValue) ||
        // Signed book: a short carries a non-positive value, a long a non-negative one.
        (position.quantity > 0 ? position.marketValue < 0 : position.marketValue > 0)
      ) {
        throw new Error("invalid account-bound position");
      }
      symbols.add(position.instrument);
    }
    const reserve = accountBook.reconciliation?.uncertaintyReserve ?? 0;
    if (
      accountBook.reconciliation?.status === "blocked" ||
      !Number.isFinite(reserve) ||
      reserve < 0
    ) {
      throw new Error("account reconciliation cannot support execution sizing");
    }
    // An empty account is not a broken account. "No room to size" is a fact about this run's
    // orders, never a reason to stop thinking: targets, drift and the agent decision lane
    // still run, and the execution gate refuses each order against real buying power.
    // Throwing here used to abort the whole cycle on a zero-equity (live, unfunded) account,
    // which is the one case where the brain must keep working while the hands stay still.
    if (reserve >= accountBook.equity) {
      dataIssues.push(
        `account equity ${accountBook.equity} cannot cover the ${reserve} uncertainty reserve; sizing room is zero`,
      );
      equity = 0;
    } else {
      equity = Math.min(equity, accountBook.equity - reserve);
    }
  }

  // Marks: price the book with the bars this run just measured.
  //
  // The only writer of a mark used to be a fill, so a position that was never traded again kept
  // the price it was bought at. Measured on the live book: every mark an unattended run had
  // written carried the same instant and the same price as the fill immediately before it, so
  // unrealized PnL read zero and the weights a rebalance is decided from came from cost rather
  // than from value. Priced here so the book the cycle trades against is priced with the same day
  // it just measured. The mark store is idempotent on (instrument, at), so a re-run adds nothing
  // and a closed market adds nothing either.
  const marksFiled: { instrument: string; price: number; at: string; appended: boolean }[] = [];
  const unpricedHoldings: string[] = [];
  try {
    const held = accountBook
      ? { ledger: { positions: [] } }
      : params.positionAccountScope
        ? await readFinanceAccountPositionLedger(directory, params.positionAccountScope)
        : await readFinancePositionLedger(directory);
    for (const position of held.ledger.positions) {
      if (position.quantity === 0) {
        continue;
      }
      const bar = lastBar.get(position.instrument);
      if (bar === undefined) {
        // Held outside the instruments this run collected, so it has no price here and keeps the
        // one it has. Named rather than filed as a data issue: see `unpricedHoldings` in the
        // report, and the link health check, which flags it as an error in its own right.
        unpricedHoldings.push(position.instrument);
        continue;
      }
      const at = markInstantForBarDate(bar.date, asOf);
      if (at === undefined) {
        dataIssues.push(
          `${position.instrument}: latest EOD bar ${bar.date} has not closed; mark not filed`,
        );
        continue;
      }
      try {
        const result = await appendFinancePositionMark(directory, {
          instrument: position.instrument,
          price: bar.close,
          at,
        });
        marksFiled.push({
          instrument: position.instrument,
          price: bar.close,
          at,
          appended: result.appended,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // The ledger is append-only and the first close filed for an instant wins. A second
        // EOD source disagreeing by cents on the same 21:00 close is not a data defect: the
        // instant is already marked, so record it as filed-by-another-writer, not an issue.
        const existingPrice = Number(/existingPrice=([0-9.]+)/u.exec(message)?.[1]);
        const relativeGap =
          Number.isFinite(existingPrice) && existingPrice > 0
            ? Math.abs(bar.close - existingPrice) / existingPrice
            : Number.NaN;
        // Vendor-basis noise was measured at <= 0.42% (bar-ledger note). Anything wider is a
        // split, an adjustment mismatch or a bad tick, and must stay a reported issue.
        if (
          message.includes("already recorded with different content") &&
          Number.isFinite(relativeGap) &&
          relativeGap <= 0.01
        ) {
          marksFiled.push({
            instrument: position.instrument,
            price: bar.close,
            at,
            appended: false,
          });
        } else {
          dataIssues.push(`${position.instrument}: mark write failed: ` + message);
        }
      }
    }
  } catch (error) {
    if (params.place === true || params.portfolioPlan) {
      throw new Error(
        "position ledger unreadable; unknown holdings cannot be treated as flat for execution",
        { cause: error },
      );
    }
    // Research previews may retain partial data; execution requires a readable book.
    dataIssues.push(
      `position book unreadable, nothing was re-priced: ` +
        (error instanceof Error ? error.message : String(error)),
    );
  }

  // Signal: anchored to the last completed month end, constant for the whole month.
  const anchorMonthEnds = new Map<string, Bar>();
  const anchors = new Set<string>();
  for (const [instrument, months] of monthSeries) {
    const anchor = lastCompletedMonthEnd(months, asOf);
    if (anchor) {
      anchorMonthEnds.set(instrument, anchor);
      anchors.add(anchor.date);
    }
  }
  if (anchors.size === 0) {
    dataIssues.push("no completed month end available for any instrument");
  }
  const signalAnchor = [...anchors].toSorted().at(-1) ?? "";

  const strategyDefinitions = params.trendStrategies ?? [
    { ruleId: "daily-trend", lookbackMonths, instruments },
  ];
  const candidates: FinancePortfolioCandidate[] = [];
  const metadata = new Map<string, FinanceDailyCycleTarget>();
  for (const strategy of strategyDefinitions) {
    if (
      params.portfolioPlan?.allocations.some(
        (allocation) =>
          allocation.strategyId === strategy.ruleId && allocation.budgetFraction === 0,
      )
    ) {
      continue;
    }
    if (strategy.form === "relation_lead_lag_follow") {
      const leaderCloses = closes.get(strategy.leader);
      const followerCloses = closes.get(strategy.follower);
      if (!leaderCloses || !followerCloses) {
        throw new Error(
          `strategy ${strategy.ruleId}: missing completed bars for ${strategy.leader}/${strategy.follower}`,
        );
      }
      const decision = financeLeadLagFollowDecision({
        leaderCloses,
        lagSessions: strategy.lagSessions,
      });
      const vol = annualisedVol(followerCloses);
      if (!Number.isFinite(vol) || vol <= 0) {
        throw new Error(`strategy ${strategy.ruleId}: invalid volatility for ${strategy.follower}`);
      }
      const followerTargets: FinanceDailyCycleTarget[] = strategy.instruments.map((instrument) => ({
        instrument,
        signal: instrument === strategy.follower && decision.holdFollower ? "hold" : "cash",
        weight: instrument === strategy.follower && decision.holdFollower ? 1 : 0,
        annualisedVol: instrument === strategy.follower ? vol : Number.NaN,
        lastBarDate: lastBar.get(instrument)?.date ?? "",
        close: lastBar.get(instrument)?.close ?? Number.NaN,
      }));
      for (const target of followerTargets) {
        metadata.set(target.instrument, target);
      }
      candidates.push({
        strategyId: strategy.ruleId,
        basis: "price_strategy",
        evidenceReceiptId: `relation_follow:${strategy.ruleId}:${lastBar.get(strategy.leader)?.date ?? ""}:${strategy.lagSessions}`,
        targets: followerTargets.map((target) => ({
          instrument: target.instrument,
          weight: target.weight,
          stance: target.signal === "hold" ? "accumulate" : "reduce",
        })),
      });
      continue;
    }
    const raw: {
      instrument: string;
      signal: "hold" | "cash";
      inverseVol: number;
      vol: number;
      totalReturn: number;
    }[] = [];
    for (const instrument of strategy.instruments) {
      const months = monthSeries.get(instrument);
      const anchor = anchorMonthEnds.get(instrument);
      const priceSeries = closes.get(instrument);
      if (!months || !anchor || !priceSeries) {
        continue;
      }
      const totalReturn = financeMonthlyTrendReturn(months, anchor, strategy.lookbackMonths);
      const vol = annualisedVol(priceSeries);
      if (totalReturn === undefined || !Number.isFinite(vol) || vol <= 0) {
        dataIssues.push(
          `${strategy.ruleId}/${instrument}: missing calendar lookback or volatility`,
        );
        continue;
      }
      raw.push({
        instrument,
        signal: totalReturn > 0 ? "hold" : "cash",
        inverseVol: 1 / vol,
        vol,
        totalReturn,
      });
    }
    // Two target computations, selected by the declaration itself:
    //  - no selection/riskBudget: the historical core/tactical split, whose weights sum to 1
    //    and therefore can never reduce total exposure;
    //  - selection and/or riskBudget: an absolute exposure that may leave cash uninvested, so
    //    the rule can honour a drawdown budget. Both are declared in `frozenRule`, validated by
    //    `validateFinanceDailyStrategyDeclaration`, and absent from the live trend declaration.
    let targets: FinanceDailyCycleTarget[];
    let evidenceSuffix = "";
    if (strategy.selection !== undefined || strategy.riskBudget !== undefined) {
      const declared = strategy.instruments;
      const declaredIndex = new Map(declared.map((instrument, index) => [instrument, index]));
      const byInstrument = new Map(raw.map((row) => [row.instrument, row]));
      const ranked = declared
        .map((instrument, index) => ({
          index,
          score: byInstrument.get(instrument)?.totalReturn ?? Number.NaN,
        }))
        .filter((candidate) => Number.isFinite(candidate.score));
      const chosen =
        strategy.selection !== undefined
          ? selectFinanceTopN({ candidates: ranked, selection: strategy.selection })
          : ranked.filter((candidate) => candidate.score > 0);
      let exposure = 1;
      if (strategy.riskBudget !== undefined) {
        const basket = chosen
          .map((candidate) => closes.get(declared[candidate.index]))
          .filter((closes): closes is number[] => closes !== undefined);
        exposure = financeRiskBudgetExposure({
          basketAnnualisedVol: financeBasketAnnualisedVol(basket),
          budget: strategy.riskBudget,
        });
      }
      const weights = financeRiskBudgetedWeights({
        selectedIndexes: chosen.map((candidate) => candidate.index),
        instrumentCount: declared.length,
        exposure,
      });
      targets = raw.map((row): FinanceDailyCycleTarget => {
        const weight = weights[declaredIndex.get(row.instrument) ?? -1] ?? 0;
        return {
          instrument: row.instrument,
          signal: weight > 0 ? "hold" : "cash",
          weight,
          annualisedVol: row.vol,
          lastBarDate: lastBar.get(row.instrument)?.date ?? "",
          close: lastBar.get(row.instrument)?.close ?? Number.NaN,
        };
      });
      evidenceSuffix =
        `:top${strategy.selection?.topN ?? "all"}` +
        `:vol${strategy.riskBudget === undefined ? "none" : strategy.riskBudget.annualisedVolTarget.toFixed(4)}` +
        `:exposure${exposure.toFixed(4)}`;
    } else {
      const inverseSum = raw
        .filter((r) => r.signal === "hold")
        .reduce((sum, r) => sum + r.inverseVol, 0);
      const coreInverseSum = raw.reduce((sum, r) => sum + r.inverseVol, 0);
      targets = raw.map(
        (row): FinanceDailyCycleTarget => ({
          instrument: row.instrument,
          signal: row.signal,
          // The trend signal controls only the tactical sleeve. The core sleeve is a
          // buy-and-hold baseline, so a negative trend no longer liquidates the whole name.
          weight:
            (coreInverseSum > 0 ? (coreWeightFraction * row.inverseVol) / coreInverseSum : 0) +
            (row.signal === "hold" && inverseSum > 0
              ? ((1 - coreWeightFraction) * row.inverseVol) / inverseSum
              : 0),
          annualisedVol: row.vol,
          lastBarDate: lastBar.get(row.instrument)?.date ?? "",
          close: lastBar.get(row.instrument)?.close ?? Number.NaN,
        }),
      );
    }
    for (const target of targets) {
      metadata.set(target.instrument, target);
    }
    if (params.portfolioPlan && targets.length !== strategy.instruments.length) {
      throw new Error(
        `strategy ${strategy.ruleId}: incomplete evidence cannot redistribute its budget`,
      );
    }
    candidates.push({
      strategyId: strategy.ruleId,
      basis: "price_strategy",
      evidenceReceiptId: `trend:${strategy.ruleId}:${signalAnchor}:${strategy.lookbackMonths}${evidenceSuffix}`,
      targets: targets.map((t) => ({
        instrument: t.instrument,
        weight: t.weight,
        stance: t.signal === "hold" ? "accumulate" : "reduce",
      })),
    });
  }
  // Single venue-support gate for research candidates: the operator and direct callers hand over
  // the raw ledger rows, and this is the one place that decides which are placeable. An unsupported
  // instrument (OCC/crypto/forex/unknown) can never reach compose. Warnings are surfaced non-fatally
  // in `researchCandidateWarnings`.
  const researchFilter = filterResearchCandidatesForVenue(params.researchCandidates ?? [], {
    venue: params.venue ?? "paper",
  });
  researchCandidateWarnings.push(...researchFilter.warnings);
  // "The choice is free; the budget is not": a research sleeve that the plan did not allocate
  // cannot reach compose. Enforce that here instead of letting compose throw — an unallocated
  // `option-SPY` candidate used to take the whole day down with it, including the trend orders.
  // A zero-budget allocation already skips in compose; an absent one is dropped with a warning.
  const allocatedStrategyIds = new Set(
    (params.portfolioPlan?.allocations ?? []).map((allocation) => allocation.strategyId),
  );
  const budgetedResearchCandidates =
    params.portfolioPlan === undefined
      ? researchFilter.candidates
      : researchFilter.candidates.filter((candidate) => {
          if (allocatedStrategyIds.has(candidate.strategyId)) {
            return true;
          }
          researchCandidateWarnings.push(
            `candidate ${candidate.strategyId} dropped: no budget allocation in the portfolio plan`,
          );
          return false;
        });
  const researchCandidateCount = budgetedResearchCandidates.length;
  // A funded sleeve whose only candidate was dropped must not kill the whole run: compose refuses a
  // positive budget with no candidate. Withhold that budget to cash (never redistribute it to other
  // sleeves) and say so, instead of throwing away the day's trend orders too.
  const keptStrategyIds = new Set(
    researchFilter.candidates.map((candidate) => candidate.strategyId),
  );
  const droppedStrategyIds = new Set(
    (params.researchCandidates ?? [])
      .filter((candidate) => !keptStrategyIds.has(candidate.strategyId))
      .map((candidate) => candidate.strategyId),
  );
  // The realised-outcome performance review is what lets the loop learn: a rule that has lost
  // money across enough closed outcomes is downweighted, a rule eligible for retirement is
  // withheld (budget → cash), and an unproven rule is left at its authorised weight. The review
  // is a read-only proposal supplied by the caller (the operator reads it from the state
  // directory); it never widens an allocation or deletes a rule, and it is ignored when its
  // evidence is insufficient (the module returns multiplier 1 then).
  const rulePerformance = params.rulePerformance;
  const rulePerformanceAdjustment = applyFinanceRulePerformanceToAllocations({
    allocations: params.portfolioPlan?.allocations ?? [],
    rules: rulePerformance?.rules ?? [],
    droppedStrategyIds,
  });
  const rulePerformanceApplied = rulePerformanceAdjustment.applied;
  const planForCompose = params.portfolioPlan
    ? {
        ...params.portfolioPlan,
        allocations: rulePerformanceAdjustment.allocations,
      }
    : undefined;
  if (params.portfolioPlan) {
    for (const allocation of params.portfolioPlan.allocations) {
      if (droppedStrategyIds.has(allocation.strategyId) && allocation.budgetFraction > 0) {
        researchCandidateWarnings.push(
          `strategy ${allocation.strategyId} budget withheld (${allocation.budgetFraction} → cash): every candidate was dropped by venue ${params.venue ?? "paper"} support filter`,
        );
      }
    }
    for (const applied of rulePerformanceApplied) {
      researchCandidateWarnings.push(
        `rule ${applied.ruleId} budget ${applied.action} (${applied.fromBudgetFraction} → ${applied.toBudgetFraction}): realised-outcome performance review`,
      );
    }
  }
  const portfolio = planForCompose
    ? composeFinancePortfolioTargets(planForCompose, [
        ...candidates,
        ...planForCompose.candidates,
        ...budgetedResearchCandidates,
      ])
    : undefined;
  const optionTargetInstruments = (portfolio?.targets ?? [])
    .map((target) => target.instrument)
    .filter((instrument) => financeContractMultiplier(instrument) === 100);
  if (optionTargetInstruments.length > 0) {
    executionInstruments = [...new Set([...executionInstruments, ...optionTargetInstruments])];
  }
  let targets: FinanceDailyCycleTarget[] = portfolio
    ? portfolio.targets.map((t) => {
        // A listed option has no bar series: its price is the contract's own executable
        // quote, not the underlying's close. The caller supplies that quote; without it the
        // target stays unpriced and cannot size, which is the honest refusal.
        const optionQuote = params.executionQuotes?.get(t.instrument);
        const isOption = financeContractMultiplier(t.instrument) === 100;
        return {
          instrument: t.instrument,
          weight: t.weight,
          signal: t.weight > 0 ? "hold" : "cash",
          annualisedVol:
            metadata.get(t.instrument)?.annualisedVol ??
            (isOption ? 0.3 : annualisedVol(closes.get(t.instrument) ?? [])),
          lastBarDate: lastBar.get(t.instrument)?.date ?? (isOption ? asOf.slice(0, 10) : ""),
          close:
            lastBar.get(t.instrument)?.close ??
            (isOption ? (optionQuote?.referencePrice ?? Number.NaN) : Number.NaN),
        };
      })
    : [...metadata.values()];
  const blockedInstruments = new Set(
    portfolio?.targets.filter((t) => t.blocked).map((t) => t.instrument),
  );
  for (const instrument of blockedInstruments) {
    refusals.push(`${instrument}: conflicting strategy intentions require controller resolution`);
  }

  for (const instrument of accountBook?.reconciliation?.quarantinedInstruments ?? []) {
    if (targets.some((target) => target.instrument === instrument)) {
      blockedInstruments.add(instrument);
      refusals.push(`${instrument}: historical quantity difference quarantined; no order proposed`);
    }
  }

  // Current weights from the actual ledger, not from an assumed book.
  let currentWeight: ReadonlyMap<string, number> = new Map();
  const unpricedPositions = new Set<string>();
  const inconsistentMarkBars = new Map<string, string>();
  const ledgerQuantity = new Map<string, number>();
  let outcomeLedger:
    | {
        positions: readonly FinancePosition[];
        receipts: readonly FinanceExecutionReceipt[];
      }
    | undefined;
  try {
    if (accountBook) {
      currentWeight = new Map(
        accountBook.positions.map((p) => [p.instrument, p.marketValue / equity]),
      );
      for (const position of accountBook.positions) {
        ledgerQuantity.set(position.instrument, position.quantity);
      }
    } else {
      const ledger = await readFinancePositionLedger(directory, { asOf });
      // Sizing and reconciliation both have to see the book this run trades, not every fill the
      // ledger has ever seen. See `receiptsForVenue`.
      const venueReceipts = receiptsForVenue(ledger.receipts, params.venue ?? "paper");
      const book = projectFinancePositions({
        receipts: venueReceipts,
        marks: ledger.marks,
      });
      outcomeLedger = { positions: book.positions, receipts: venueReceipts };
      const derived = currentWeightsFromPositions(book.positions, equity);
      currentWeight = derived.weights;
      for (const symbol of derived.unpriced) {
        unpricedPositions.add(symbol);
      }
      for (const position of book.positions) {
        const instrument = position.instrument.toUpperCase();
        ledgerQuantity.set(instrument, position.quantity);
        if (position.quantity !== 0) {
          const latestMark = ledger.marks
            .filter((mark) => mark.instrument.toUpperCase() === instrument)
            .at(-1);
          const issue = markBarConsistencyIssue(latestMark, lastBar.get(instrument), asOf);
          if (issue !== null) {
            inconsistentMarkBars.set(instrument, issue);
          }
        }
      }
    }
  } catch {
    if (portfolio || params.place === true) {
      throw new Error(
        "position ledger unreadable; unknown holdings cannot be treated as flat for execution",
      );
    }
    dataIssues.push("position ledger unreadable; treating book as flat");
  }
  if (unpricedPositions.size > 0) {
    dataIssues.push(`held but unpriced (no mark): ${[...unpricedPositions].toSorted().join(", ")}`);
  }
  for (const [instrument, issue] of inconsistentMarkBars) {
    dataIssues.push(`${instrument}: ${issue}`);
  }

  // Cross-lane ownership boundary: the intraday overlay tracks its own lots by
  // `intent:intraday-` receipts while the daily cycle sees only broker totals. Without
  // reserving those lots a daily rebalance can sell intraday-owned shares (observed
  // 2026-12-29: 3217 EEM sold out of 3492 intraday-owned, leaving the intraday lane
  // refusing its own exits 56 times/day against a 276-share broker book).
  let intradayOwnedQuantity: Map<string, number> | undefined;
  if (accountBook && params.accountId && (params.venue === "moomoo" || params.venue === "alpaca")) {
    try {
      const records = await readFinancePositionRecords(directory);
      const owned = await readFinanceIntradayOwnedPositions({
        directory,
        accountId: params.accountId,
        venue: financeCycleVenueScope(params.venue, params.moomooMode),
        receipts: records.receipts,
      });
      intradayOwnedQuantity = new Map(
        owned.positions.map((position) => [position.instrument, position.quantity]),
      );
    } catch (error) {
      dataIssues.push(
        `intraday-owned positions unreadable: ${error instanceof Error ? error.message : String(error)}; refusing daily sells`,
      );
      intradayOwnedQuantity = new Map();
    }
  }

  // A rule whose budget was withheld (retire proposal) or whose ledger record is retired stops
  // emitting a target, so its held instruments would silently drop out of `targets`. They would
  // then be counted as unmanaged exposure: the book keeps the position forever, and the funding
  // check below either strands that capital or refuses the whole day. Give every held instrument
  // of a withheld rule an explicit zero target so the normal drift path exits it.
  const withheldInstruments = new Set<string>();
  for (const entry of params.rulePerformance?.rules ?? []) {
    const withheld =
      entry.state === "retired" ||
      rulePerformanceApplied.some(
        (applied) => applied.ruleId === entry.ruleId && applied.toBudgetFraction === 0,
      );
    if (!withheld) {
      continue;
    }
    for (const instrument of entry.instruments) {
      withheldInstruments.add(instrument.trim().toUpperCase());
    }
  }
  const targetedInstruments = new Set(
    targets.map((target) => target.instrument.trim().toUpperCase()),
  );
  for (const [instrument, weight] of currentWeight) {
    const key = instrument.trim().toUpperCase();
    if (Math.abs(weight) === 0 || targetedInstruments.has(key)) {
      continue;
    }
    if (
      !financeShouldEmitExitTarget({
        weight,
        targeted: targetedInstruments.has(key),
        withheld: withheldInstruments.has(key),
        exitOnly: exitOnlyInstruments.includes(key),
        priced: Number.isFinite(lastBar.get(key)?.close),
      })
    ) {
      continue;
    }
    // Keep the ledger's own spelling as the key: the drift step looks `currentWeight` up by
    // `target.instrument`, and an uppercased key would miss a lower-case book entry and silently
    // plan no exit.
    const bar = lastBar.get(key);
    targets.push({
      instrument,
      weight: 0,
      signal: "cash",
      annualisedVol: annualisedVol(closes.get(key) ?? []),
      lastBarDate: bar?.date ?? "",
      close: bar?.close ?? Number.NaN,
    });
    targetedInstruments.add(key);
  }

  // Actual outcomes are read once per cycle, before any proposed order. The multiplier
  // changes the next buy's risk budget only; it never blocks a supported trade, never
  // widens it, and never reduces an exit. When the book was already read above, reuse
  // those positions/receipts instead of reading the same ledger a second time.
  const scopeVenue = financeCycleVenueScope(params.venue ?? "paper", params.moomooMode);
  const outcomeFeedback = outcomeLedger
    ? summarizeFinanceOutcomeFeedback({
        positions: outcomeLedger.positions,
        receipts: outcomeLedger.receipts,
        ...(params.outcomeFeedbackPolicy === undefined
          ? {}
          : { policy: params.outcomeFeedbackPolicy }),
      })
    : await readFinanceOutcomeFeedback({
        directory,
        asOf,
        venue: scopeVenue,
        ...(params.accountId === undefined ? {} : { accountId: params.accountId }),
        ...(params.outcomeFeedbackPolicy === undefined
          ? {}
          : { policy: params.outcomeFeedbackPolicy }),
      });
  // One bounded prior-decision read for the whole cycle, not one file read per order.
  const priorJournal =
    params.accountId === undefined ||
    !fs.existsSync(path.join(directory, FINANCE_TRADE_JOURNAL_FILENAME))
      ? []
      : await readFinanceTradeJournal(directory, {
          asOf,
          // 50, the reader's maximum: a Paper run now places up to 30 orders and records its
          // refusals, so a 20-entry tail would push out pending proposals and prior theses.
          limit: 50,
          accountId: params.accountId,
          venue: scopeVenue,
        }).catch(() => []);
  // Open forward theses are the agent's prior predictions. Read them once, bounded, and
  // attach the matching one to each order so a decision can see what it expected.
  const expectationByInstrument = new Map<string, FinanceTradeExpectation>();
  /** Active, unexpired theses that take a side; used to arbitrate entries against the trend. */
  const thesisStanceByInstrument = new Map<
    string,
    {
      thesisId: string;
      direction: "long" | "short";
      invalidationPrice?: number;
      validUntil: string;
    }
  >();
  const thesisLedgerPath = path.join(directory, FINANCE_THESIS_LEDGER_FILENAME);
  if (fs.existsSync(thesisLedgerPath)) {
    try {
      const thesisContext = await buildFinanceThesisDecisionContext({
        directory,
        asOf,
        instruments: [],
      });
      for (const thesis of thesisContext.theses) {
        const stance = thesis.applicability;
        if (stance?.direction !== undefined && Date.parse(stance.validUntil) > Date.parse(asOf)) {
          thesisStanceByInstrument.set(thesis.instrument.trim().toUpperCase(), {
            thesisId: thesis.thesisId,
            direction: stance.direction,
            ...(stance.invalidationPrice === undefined
              ? {}
              : { invalidationPrice: stance.invalidationPrice }),
            validUntil: stance.validUntil,
          });
        }
      }
      for (const thesis of thesisContext.theses.slice(0, 5)) {
        expectationByInstrument.set(thesis.instrument.trim().toUpperCase(), {
          instrument: thesis.instrument,
          claim: thesis.claim,
          ...(thesis.expectationGap?.variantView === null ||
          thesis.expectationGap?.variantView === undefined
            ? {}
            : { variantView: thesis.expectationGap.variantView }),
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
      }
    } catch {
      // A missing thesis ledger is an absent prediction, not a trading halt.
    }
  }

  if (portfolio) {
    const managed = new Set(targets.map((t) => t.instrument));
    const retainedExposure = [...currentWeight]
      .filter(([symbol]) => !managed.has(symbol))
      .reduce((sum, [, weight]) => sum + Math.abs(weight), 0);
    const effectiveTarget = targets.reduce(
      (sum, target) =>
        sum +
        (blockedInstruments.has(target.instrument)
          ? Math.abs(currentWeight.get(target.instrument) ?? 0)
          : target.weight),
      0,
    );
    if (
      unpricedPositions.size ||
      [...currentWeight.values()].some((w) => w < 0) ||
      retainedExposure + effectiveTarget > 1 + 1e-12
    ) {
      throw new Error("portfolio cannot fund targets alongside retained/unknown/short positions");
    }
  }

  const heldInstrumentNotional = (instrument: string, price: number) =>
    Math.max(
      0,
      (currentWeight.get(instrument) ?? 0) * equity,
      // The ledger stores contract counts; a listed option's cash value is quantity × price × 100.
      Number.isFinite(price) && price > 0
        ? financeSignedNotional(instrument, ledgerQuantity.get(instrument) ?? 0, price)
        : 0,
    );

  // Only the part OUTSIDE the band is traded, and never more than the declared cap.
  //
  // Trading the full delta would make a first build concentrate the whole book into one day and
  // blow the per-order cap (SPY alone wants ~21k of a 100k book). Trading the excess instead
  // means the book converges over a few sessions, which is both cap-safe and honest: a target
  // weight is a destination, not a single order.
  // Unmanaged holdings: held, priced, but owned by no strategy. Give them a zero target so the
  // drift closes them instead of leaving capital in positions nothing will ever manage.
  if (!portfolio) {
    for (const [instrument, weight] of currentWeight) {
      if (weight === 0 || targets.some((target) => target.instrument === instrument)) {
        continue;
      }
      const bar = lastBar.get(instrument);
      if (bar === undefined) {
        continue;
      }
      targets = [
        ...targets,
        {
          instrument,
          weight: 0,
          signal: "cash",
          annualisedVol: annualisedVol(closes.get(instrument) ?? []),
          lastBarDate: bar.date,
          close: bar.close,
        },
      ];
    }
  }

  // Long/short trend book (2026-11-24). Down-trending names are shorted at inverse-vol risk,
  // sized by their share of the universe's risk but capped (SHORT_SLEEVE per name, and
  // params.shortSleeveMax in total) so low-volatility bond funds cannot dominate the short side.
  // The long sleeve keeps its own trend weights, scaled by (1 - short gross), so the whole book
  // stays fully funded: shorts are collateralised by cash under the current execution model.
  // It turns itself off for this run when the venue recently rejected a short open, so a
  // cash-only account is not left under-invested chasing shorts it cannot hold.
  const SHORT_NAME_CAP = 0.03;
  const signedBook: { enabled: boolean; reason: string; longGross: number; shortGross: number } = {
    enabled: false,
    reason: "not requested",
    longGross: 0,
    shortGross: 0,
  };
  if (params.shortSleeveMax !== undefined && params.shortSleeveMax > 0 && !portfolio) {
    try {
      const asOfMs = Date.parse(asOf);
      const shortRejected = priorJournal.find(
        (entry) =>
          entry.status === "refused" &&
          entry.thesis.startsWith("ShortOpen ") &&
          /reject|422|short|margin|borrow|融券|卖空|不支持/iu.test(entry.thesis) &&
          asOfMs - Date.parse(entry.at) <= 5 * 86_400_000,
      );
      if (shortRejected !== undefined) {
        signedBook.reason = `venue rejected a short open on ${shortRejected.instrument} at ${shortRejected.at}; long-only this run`;
      } else {
        const usable = (target: FinanceDailyCycleTarget) =>
          Number.isFinite(target.annualisedVol) &&
          target.annualisedVol > 0 &&
          Number.isFinite(target.close) &&
          target.close > 0 &&
          !blockedInstruments.has(target.instrument);
        const rows = targets.filter(usable);
        const downTrend = (instrument: string) => metadata.get(instrument)?.signal === "cash";
        const shortRows = rows.filter((row) => downTrend(row.instrument));
        const allInverse = rows.reduce((sum, row) => sum + 1 / row.annualisedVol, 0);
        const shortInverse = shortRows.reduce((sum, row) => sum + 1 / row.annualisedVol, 0);
        if (allInverse > 0 && shortInverse > 0) {
          const sleeve = Math.min(params.shortSleeveMax, shortInverse / allInverse);
          const shortWeights = new Map(
            shortRows.map((row) => [
              row.instrument,
              -Math.min(SHORT_NAME_CAP, (sleeve * (1 / row.annualisedVol)) / shortInverse),
            ]),
          );
          const shortGross = -[...shortWeights.values()].reduce((a, b) => a + b, 0);
          const longScale = 1 - shortGross;
          targets = targets.map((target) => {
            const shortWeight = shortWeights.get(target.instrument);
            if (shortWeight !== undefined) {
              return { ...target, weight: shortWeight, signal: "short" as const };
            }
            return target.weight > 0 ? { ...target, weight: target.weight * longScale } : target;
          });
          signedBook.enabled = true;
          signedBook.shortGross = shortGross;
          signedBook.longGross = targets.reduce((sum, row) => sum + Math.max(0, row.weight), 0);
          signedBook.reason =
            `long/short trend book: long ${signedBook.longGross.toFixed(3)} / short ` +
            `${shortGross.toFixed(3)} of equity across ${shortRows.length} down-trend names`;
        } else {
          signedBook.reason = "no down-trend names to short; long-only this run";
        }
      }
    } catch (error) {
      signedBook.reason = `long/short book skipped: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  // Index hedge (2026-11-24): a separate capability from a trend short, sized from the book's
  // measured beta and present only while the market's own trend is down (~20% of months since
  // 2007). Backtest 2007-2026 on this universe, net of costs: long-only CAGR 10.9% / max DD -31%;
  // with this hedge CAGR 10.3% / max DD -19% / 2008 -9% instead of -22%. The hedge is funded
  // from the long sleeve (longs scaled by 1 - hedge), so it needs no margin.
  const HEDGE_INSTRUMENT = "SPY";
  let hedgePlan: FinanceIndexHedgePlan | null = null;
  if (
    params.indexHedge === true &&
    !portfolio &&
    targets.some((target) => target.instrument === HEDGE_INSTRUMENT)
  ) {
    try {
      hedgePlan = planIndexHedge({
        instrument: HEDGE_INSTRUMENT,
        marketTrend: metadata.get(HEDGE_INSTRUMENT)?.signal === "hold" ? "up" : "down",
        weights: new Map(targets.map((target) => [target.instrument, target.weight])),
        closes,
      });
      if (hedgePlan.applied) {
        const plan = hedgePlan;
        const existingShort = Math.max(
          0,
          -(targets.find((target) => target.instrument === HEDGE_INSTRUMENT)?.weight ?? 0),
        );
        const added = Math.max(0, -plan.hedgeWeight - existingShort);
        targets = targets.map((target) =>
          target.instrument === HEDGE_INSTRUMENT
            ? { ...target, weight: plan.hedgeWeight, signal: "short" as const }
            : target.weight > 0
              ? { ...target, weight: target.weight * (1 - added) }
              : target,
        );
      }
    } catch (error) {
      dataIssues.push(
        `index hedge skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // Second opinions (2026-11-24): one rule for every independent opinion. It earns weight only
  // through its own scored record (finance-evidence-arbiter); earned influence resizes positions
  // the strategy already holds in both directions - adds where it agrees, trims where it does
  // not - inside the same gross. Unproven, it is recorded and changes nothing.
  const arbitration: {
    instrument: string;
    verdict: string;
    reason: string;
    side?: "buy" | "sell";
  }[] = [];
  const readStateLines = (name: string): string[] => {
    const file = path.join(directory, name);
    return fs.existsSync(file)
      ? fs
          .readFileSync(file, "utf8")
          .split("\n")
          .filter((line) => line.trim().length > 0)
      : [];
  };
  let secondOpinions: ReadonlyMap<string, SecondOpinion> = new Map();
  let secondOpinionReliability: OpinionReliability = { scored: 0, correct: 0 };
  try {
    secondOpinions = latestOpinions(readStateLines("research-samples.jsonl"));
    secondOpinionReliability = opinionReliability(readStateLines("research-scored.jsonl"));
    const tilt = tiltTargetsByOpinion({
      targets,
      opinions: secondOpinions,
      reliability: secondOpinionReliability,
      asOf,
      exclude: new Set([
        ...blockedInstruments,
        ...(hedgePlan?.applied ? [hedgePlan.instrument] : []),
      ]),
    });
    if (tilt.changes.length > 0) {
      targets = targets.map((target) => {
        const weight = tilt.weights.get(target.instrument);
        return weight === undefined ? target : { ...target, weight };
      });
      for (const change of tilt.changes) {
        arbitration.push({
          instrument: change.instrument,
          verdict: change.multiplier > 1 ? "opinion_added" : "opinion_trimmed",
          reason: change.reason,
        });
      }
    }
  } catch (error) {
    // Opinions are advisory evidence. A failure to read them leaves the trend's targets intact.
    dataIssues.push(
      `second-opinion sizing skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (
    params.exposureScale !== undefined &&
    Number.isFinite(params.exposureScale) &&
    params.exposureScale > 0 &&
    params.exposureScale < 1
  ) {
    const scale = params.exposureScale;
    targets = targets.map((target) => ({ ...target, weight: target.weight * scale }));
  }

  let drift: FinanceDailyCycleDrift[] = targets.map((target) => {
    const current = currentWeight.get(target.instrument) ?? 0;
    // Never cross zero in one order (the execution gate refuses it): a long that must become a
    // short is closed this cycle and shorted the next; a short that must become a long is covered first.
    const crossing = (current > 0 && target.weight < 0) || (current < 0 && target.weight > 0);
    const goal = crossing ? 0 : target.weight;
    const delta = goal - current;
    // A zero target is an exit, not a destination inside a no-trade band. Applying the band here
    // would leave its residue behind forever, so a withheld or retired rule's capital could never
    // leave the book.
    const exiting = goal === 0 && Math.abs(delta) > 0;
    // The band is a rebalance tolerance: it suppresses churn around a position that is
    // already held. With no position there is nothing to be near — the whole target is
    // the entry. Applying the band here made a diversified target unbuildable: on
    // 2026-11-06 the 70-name inverse-vol target carried a 4.4% largest weight against a
    // 5% band, so every row read `none` and the book could never be assembled from cash.
    const freshEntry = current === 0 && delta > 0;
    const freshShort = current === 0 && goal < 0;
    const excess = blockedInstruments.has(target.instrument)
      ? 0
      : financeRebalanceExcess({
          delta,
          goal,
          band,
          bandFraction,
          bypass: exiting || freshEntry || freshShort,
        });
    const desiredNotional = excess * equity;
    // Decide action at the same currency precision sent downstream. Floating
    // point residue at the band must not create repeated zero-notional reviews.
    // The durable gate also counts existing holdings. Plan the feasible remainder
    // rather than repeatedly proposing an order that exceeds the position cap.
    const headroom =
      delta > 0
        ? Math.max(
            0,
            Math.floor(
              (caps.maxInstrumentNotional -
                heldInstrumentNotional(target.instrument, target.close)) *
                100,
            ) / 100,
          )
        : goal < 0
          ? Math.max(
              0,
              Math.floor((caps.maxInstrumentNotional - Math.abs(current) * equity) * 100) / 100,
            )
          : Number.POSITIVE_INFINITY;
    let notional = Number(Math.min(desiredNotional, caps.maxOrderNotional, headroom).toFixed(2));
    if (delta > 0 && desiredNotional >= 0.01 && headroom < 0.01) {
      refusals.push(
        `${target.instrument}: instrument exposure at declared cap; target remains unmet`,
      );
    }
    if (
      notional > 0 &&
      delta < 0 &&
      (currentWeight.get(target.instrument) ?? 0) > 0 &&
      intradayOwnedQuantity !== undefined
    ) {
      const held = ledgerQuantity.get(target.instrument) ?? 0;
      const reserved = intradayOwnedQuantity.get(target.instrument) ?? 0;
      if (reserved > 0 && held > 0) {
        const free = Math.max(0, held - reserved);
        const freeWeight = (currentWeight.get(target.instrument) ?? 0) * (free / held);
        const cap = Number((freeWeight * equity).toFixed(2));
        // A normal protective cap: the reduced notional (or `action: "none"`) is
        // visible in the drift row. Do not mark the whole cycle as failed for it.
        notional = Math.min(notional, cap);
      }
    }
    const action = notional <= 0 ? "none" : delta > 0 ? "buy" : "sell";
    const positionEffect =
      action === "sell" && goal < 0
        ? ("open" as const)
        : action === "buy" && current < 0
          ? ("close" as const)
          : undefined;
    return {
      instrument: target.instrument,
      target: Number(target.weight.toFixed(4)),
      current: Number(current.toFixed(4)),
      delta: Number(delta.toFixed(4)),
      action,
      notional,
      ...(positionEffect === undefined ? {} : { positionEffect }),
    };
  });

  // A wrong rule selection shows up as a bulk zero-target liquidation, and every one of those
  // orders is individually a legal reducing order. Refuse the plan unless the switch is explicit.
  // Opt-in only. A retired rule's book liquidating into the newly activated rule is the
  // intended strategy switch (v1 retired -> v2 activated on 2026-12-06 planned 42 sells,
  // 87% of the book), and it is indistinguishable from a wrong rule selection by fraction
  // alone. Blocking by default would freeze the migration the owner asked for.
  const liquidationLimit = params.maxBulkLiquidationFraction;
  if (
    liquidationLimit !== undefined &&
    (!Number.isFinite(liquidationLimit) || liquidationLimit <= 0 || liquidationLimit > 1)
  ) {
    throw new Error("maxBulkLiquidationFraction must be a fraction in (0, 1]");
  }
  const bookNotional =
    [...currentWeight.values()].reduce((sum, weight) => sum + Math.abs(weight), 0) * equity;
  const liquidationFraction = financeBulkLiquidationFraction(drift, bookNotional);
  if (
    liquidationLimit !== undefined &&
    params.allowBulkLiquidation !== true &&
    liquidationFraction > liquidationLimit
  ) {
    refusals.push(
      `bulk liquidation blocked: ${(liquidationFraction * 100).toFixed(1)}% of the book has a ` +
        `zero target (limit ${(liquidationLimit * 100).toFixed(0)}%); a deliberate strategy ` +
        `switch must pass allowBulkLiquidation`,
    );
    // Refuse the whole plan, not just its sells: the buys belong to the same wrong allocation,
    // and leaving them to be rejected later for funding is an accident, not a decision.
    drift = drift.map((row) => ({ ...row, action: "none" as const, notional: 0 }));
  }

  // Entry timing: a proven, strong disagreement makes an entry wait a cycle (at most twice).
  try {
    const deferralsOf = (instrument: string): number => {
      let count = 0;
      for (const entry of priorJournal) {
        if (entry.instrument !== instrument) {
          continue;
        }
        if (entry.status === "refused" && entry.thesis.startsWith("Deferred:")) {
          count += 1;
          continue;
        }
        break;
      }
      return count;
    };
    drift = drift.map((item) => {
      const decision = arbitrateEntry({
        action: item.action,
        ...(item.positionEffect === undefined ? {} : { positionEffect: item.positionEffect }),
        opinion: secondOpinions.get(item.instrument.toUpperCase()),
        reliability: secondOpinionReliability,
        priorConsecutiveDeferrals: deferralsOf(item.instrument),
        asOf,
      });
      if (decision.verdict !== "not_an_entry" && decision.verdict !== "no_opinion") {
        arbitration.push({
          instrument: item.instrument,
          verdict: decision.verdict,
          reason: decision.reason,
          side: item.action === "sell" ? "sell" : "buy",
        });
      }
      if (decision.defer) {
        refusals.push(`${item.instrument}: deferred one cycle — ${decision.reason}`);
        return { ...item, action: "none" as const, notional: 0 };
      }
      let adjusted = item;
      // Thesis vs trend (2026-11-24). A live research thesis that takes the other side of an
      // entry halves it: research is evidence the trend has not seen, but an unscored thesis
      // never vetoes the trend outright. A thesis whose own invalidation price has been crossed
      // is dead and says nothing. Exits and covers never wait on a thesis.
      const entrySide =
        adjusted.action === "buy" && adjusted.positionEffect !== "close"
          ? "long"
          : adjusted.action === "sell" && adjusted.positionEffect === "open"
            ? "short"
            : null;
      const thesis = thesisStanceByInstrument.get(adjusted.instrument.toUpperCase());
      if (entrySide !== null && thesis !== undefined && thesis.direction !== entrySide) {
        const price = targets.find((target) => target.instrument === adjusted.instrument)?.close;
        const invalidated =
          thesis.invalidationPrice !== undefined &&
          price !== undefined &&
          (thesis.direction === "long"
            ? price < thesis.invalidationPrice
            : price > thesis.invalidationPrice);
        if (invalidated) {
          arbitration.push({
            instrument: adjusted.instrument,
            verdict: "thesis_invalidated",
            reason: `thesis ${thesis.thesisId} (${thesis.direction}) is past its invalidation price ${thesis.invalidationPrice}; ignored`,
          });
        } else {
          adjusted = { ...adjusted, notional: Number((adjusted.notional * 0.5).toFixed(2)) };
          arbitration.push({
            instrument: adjusted.instrument,
            verdict: "thesis_conflict_half",
            reason: `research thesis ${thesis.thesisId} is ${thesis.direction} against a ${entrySide} entry (valid until ${thesis.validUntil}); entry halved`,
            side: adjusted.action === "sell" ? "sell" : "buy",
          });
        }
      }
      return adjusted;
    });
    if (params.accountId !== undefined) {
      for (const entry of arbitration) {
        if (entry.verdict !== "deferred") {
          continue;
        }
        await appendFinanceTradeJournal(directory, {
          entryId: `deferred:${params.runAuthorizationId}:${entry.instrument}`,
          at: asOf,
          accountId: params.accountId,
          venue: scopeVenue,
          instrument: entry.instrument,
          side: entry.side ?? "buy",
          status: "refused",
          thesis: `Deferred: ${entry.reason}`,
        }).catch(() => undefined);
      }
    }
  } catch (error) {
    // Arbitration is advisory evidence. A failure to read it leaves the plan as the trend set it.
    dataIssues.push(
      `second-opinion arbitration skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Converge toward the approved allocation with scarce order slots: reduce
  // overweights before adding exposure, then address the largest target gap.
  // This is execution priority, not a new investment score. Every order still
  // passes the original review, fresh account/quote, and execution gates.
  const reducesRisk = (item: FinanceDailyCycleDrift) =>
    (item.action === "sell" && item.positionEffect !== "open") ||
    (item.action === "buy" && item.positionEffect === "close");
  let executionDrift = drift.toSorted(
    (a, b) =>
      Number(reducesRisk(b)) - Number(reducesRisk(a)) ||
      Math.abs(b.delta) - Math.abs(a.delta) ||
      a.instrument.localeCompare(b.instrument),
  );

  // Notional already committed to each instrument *in this run*. Without it every order looks
  // like the first one of the run and both declared caps (`maxOrdersPerRun`,
  // `maxInstrumentNotional`) silently stop being enforced.
  const committedNotional = new Map<string, number>();

  // Ask the venue what it holds before trading, once per run. It is the authoritative book:
  // a fill the local ledger missed shows up here and nowhere else.
  let venueState: AlpacaVenueState | null = null;
  let venueUnverified: string | null = null;
  if (params.place === true && params.venue === "alpaca" && !accountBook) {
    const read = await fetchAlpacaVenueState();
    if (read.ok) {
      venueState = read.state;
    } else {
      venueUnverified = read.reason;
      dataIssues.push(`venue state unreadable: ${read.reason}`);
    }
  }

  const reviewCandidateId = (item: FinanceDailyCycleDrift) =>
    [params.runAuthorizationId, signalAnchor, item.instrument, item.action].join(":");
  // Review is a venue-agnostic veto capability, not an Alpaca privilege. Any placement
  // venue that can supply a fresh executable quote can be reviewed (Alpaca and moomoo both
  // do). Whether a reviewer is actually configured is handled below as an advisory failure,
  // exactly as it was for Alpaca, so this change does not alter Alpaca's no-reviewer path.
  // `venueUnverified` is only ever set by the Alpaca venue-state read, so it stays a real
  // safety gate for that path and is inert elsewhere.
  const reviewCapable =
    params.place === true && (params.venue === "alpaca" || params.venue === "moomoo");
  const potentialReviewCandidates = reviewCapable
    ? drift.flatMap((item) => {
        if (
          item.action === "none" ||
          venueUnverified !== null ||
          unpricedPositions.has(item.instrument) ||
          inconsistentMarkBars.has(item.instrument)
        ) {
          return [];
        }
        const target = targets.find((row) => row.instrument === item.instrument);
        if (!target || !Number.isFinite(target.close) || target.close <= 0) {
          return [];
        }
        if (
          venueState !== null &&
          venueReconciliationIssue({
            instrument: item.instrument,
            openOrders: venueState.openOrders.get(item.instrument) ?? 0,
            venueQuantity: venueState.positions.get(item.instrument) ?? 0,
            ledgerQuantity: ledgerQuantity.get(item.instrument) ?? 0,
          }) !== null
        ) {
          return [];
        }
        return [
          {
            candidateId: reviewCandidateId(item),
            instrument: item.instrument,
            side: item.action,
            targetWeight: item.target,
            currentWeight: item.current,
            weightDelta: item.delta,
            notional: item.notional,
            // The review contract predates the short sleeve; a short target is "no long".
            strategySignal: target.signal === "short" ? "cash" : target.signal,
            annualisedVol: target.annualisedVol,
            researchClose: target.close,
            lastBarDate: target.lastBarDate,
          },
        ];
      })
    : [];
  const accountEconomics =
    params.accountId && params.venue === "alpaca" && potentialReviewCandidates.length > 0
      ? await readFinanceAccountEconomicFeedback(directory, params.accountId, asOf)
      : undefined;
  // Account economic feedback is Alpaca-scoped data; moomoo review proceeds without it
  // rather than being blocked by a feed that does not exist on that venue.
  const executionQuotesByInstrument = new Map<
    string,
    FinanceDailyCycleExecutionQuote | undefined
  >();
  const executionQuoteErrors = new Map<string, string>();
  const reviewCandidates: FinanceTradeDecisionCandidate[] = [];
  const reviewedExecutionQuotes = new Map<string, FinanceDailyCycleExecutionQuote>();
  const readExecutionQuote = async (candidate: {
    instrument: string;
    side: "buy" | "sell";
  }): Promise<FinanceDailyCycleExecutionQuote | undefined> => {
    let executionQuote = params.executionQuotes?.get(candidate.instrument);
    executionQuoteErrors.delete(candidate.instrument);
    if (params.executionQuoteProvider) {
      try {
        executionQuote = await withTimeout(
          params.executionQuoteProvider(
            {
              instrument: candidate.instrument,
              assetClass:
                financeContractMultiplier(candidate.instrument) === 100 ? "us_option" : "us_equity",
              side: candidate.side,
            },
            AbortSignal.timeout(20_000),
          ),
          20_000,
        );
        if (executionQuote.bidPrice === undefined || executionQuote.askPrice === undefined) {
          executionQuoteErrors.set(
            candidate.instrument,
            "execution quote unavailable: provider must supply bid and ask",
          );
          executionQuote = undefined;
        } else {
          executionQuote = {
            ...executionQuote,
            referencePrice:
              candidate.side === "buy" ? executionQuote.askPrice : executionQuote.bidPrice,
            priceBasis: candidate.side === "buy" ? "ask" : "bid",
          };
        }
      } catch (error) {
        executionQuoteErrors.set(candidate.instrument, executionQuoteProviderFailure(error));
        executionQuote = undefined;
      }
    }
    executionQuotesByInstrument.set(candidate.instrument, executionQuote);
    return executionQuote;
  };
  for (const candidate of potentialReviewCandidates) {
    const executionQuote = await readExecutionQuote(candidate);
    const quoteObservedAt = (params.executionNow ?? Date.now)();
    if (executionQuoteIssue(executionQuote, quoteObservedAt) !== null || !executionQuote) {
      continue;
    }
    reviewedExecutionQuotes.set(candidate.candidateId, { ...executionQuote });
    reviewCandidates.push({
      ...candidate,
      executionQuote: {
        referencePrice: executionQuote.referencePrice,
        referencePriceAt: executionQuote.referencePriceAt,
        ...(executionQuote.bidPrice !== undefined ? { bidPrice: executionQuote.bidPrice } : {}),
        ...(executionQuote.askPrice !== undefined ? { askPrice: executionQuote.askPrice } : {}),
        ...(executionQuote.feed !== undefined ? { feed: executionQuote.feed } : {}),
        ...(executionQuote.priceBasis !== undefined
          ? { priceBasis: executionQuote.priceBasis }
          : {}),
        ageMs: Math.max(0, quoteObservedAt - Date.parse(executionQuote.referencePriceAt)),
        maxAgeMs: executionQuote.maxAgeMs,
      },
    });
  }
  const capacity =
    accountBook && params.accountId
      ? freshExecutionCapacity(accountBook, params.accountId, (params.executionNow ?? Date.now)())
      : undefined;
  if (capacity) {
    const eligible = new Set(reviewCandidates.map((candidate) => candidate.instrument));
    // Margin mode uses the policy-bounded share of observed buying power as the cash
    // equivalent; fully-funded mode keeps the stricter observed-cash bound.
    const cashBudget = capacityFundingBudget(capacity);
    let remaining = Math.max(
      0,
      Math.min(
        capacity.maxGrossExposure - capacity.grossExposure - capacity.uncertaintyReserve,
        cashBudget === undefined
          ? Number.POSITIVE_INFINITY
          : cashBudget - capacity.uncertaintyReserve,
      ),
    );
    // Allocate the observed funds in the same priority as execution, before review.
    // Unfilled sales and vetoed orders do not authorize reallocating reviewed amounts.
    executionDrift = executionDrift.map((item) => {
      if (
        item.action !== "buy" ||
        (params.place === true && params.venue === "alpaca" && !eligible.has(item.instrument)) ||
        unpricedPositions.has(item.instrument) ||
        inconsistentMarkBars.has(item.instrument)
      ) {
        return item;
      }
      let notional = Math.max(0, Math.min(item.notional, Math.floor(remaining * 100) / 100));
      const quote = reviewedExecutionQuotes.get(reviewCandidateId(item));
      // The Alpaca compiler requires whole shares. An unfundable share must not
      // reserve cash ahead of another eligible candidate before review.
      if (quote && notional > 0 && notional < quote.referencePrice) {
        refusals.push(
          `${item.instrument}: available buy budget cannot fund one whole share; target remains unmet`,
        );
        return { ...item, notional: 0, action: "none" };
      }
      if (quote) {
        // Reserve only whole shares executable at the reviewed price. Otherwise
        // an unusable fractional-share remainder starves later candidates. Round
        // the reservation up to cents so floating-point sizing cannot lose a share.
        notional = Math.min(
          notional,
          Math.ceil(Math.floor(notional / quote.referencePrice) * quote.referencePrice * 100) / 100,
        );
      }
      remaining = Math.max(0, remaining - notional);
      if (notional === 0) {
        refusals.push(
          `${item.instrument}: buy bounded by observed account funding; target remains unmet`,
        );
      }
      return { ...item, notional, action: notional > 0 ? "buy" : "none" };
    });
    const funded = new Map(executionDrift.map((item) => [item.instrument, item]));
    drift = drift.map((item) => funded.get(item.instrument) ?? item);
    const fundedCandidates = reviewCandidates.flatMap((candidate) => {
      const item = funded.get(candidate.instrument);
      return item && item.notional > 0 ? [{ ...candidate, notional: item.notional }] : [];
    });
    reviewCandidates.splice(0, reviewCandidates.length, ...fundedCandidates);
  }

  const reviewCandidateById = new Map(
    reviewCandidates.map((candidate) => [candidate.candidateId, candidate]),
  );
  let tradeDecisionReview: FinanceTradeDecisionReviewReceipt = {
    status: "not_needed",
    candidateCount: 0,
    modelCalls: 0,
    reasonCode: !reviewCapable ? "review_unavailable" : "no_executable_candidates",
  };
  const tradeDecisions = new Map<
    string,
    { candidateId: string; decision: "approve" | "veto"; rationale: string }
  >();
  let reviewContractAnomaly = false;
  if (reviewCandidates.length > 0) {
    const reconciliation = accountBook?.reconciliation;
    const decisionContext = await buildFinanceThesisDecisionContext({
      directory,
      asOf,
      instruments: reviewCandidates.map((candidate) => candidate.instrument),
    });
    const decisionHistory = readFinanceDailyDecisionHistory({
      directory,
      accountId: accountBook?.accountId,
      asOf,
      instruments: executionDrift
        .filter((item) =>
          reviewCandidates.some((candidate) => candidate.instrument === item.instrument),
        )
        .map((item) => item.instrument),
    });
    const reviewRequest = {
      decisionHistory,
      schemaVersion: FINANCE_TRADE_DECISION_REVIEW_SCHEMA,
      ...(accountEconomics ? { accountEconomics } : {}),
      // The review protocol records a fully-qualified venue name (broker:mode), matching
      // the intraday path. Previously this was hard-coded `alpaca:paper` even when the
      // caller ran a different venue; now it reflects the actual placement venue.
      venue:
        params.venue === "moomoo"
          ? `moomoo:${params.moomooMode ?? "paper"}`
          : params.venue === "alpaca"
            ? "alpaca:paper"
            : (params.venue ?? "paper"),
      asOf,
      signalAnchor,
      ruleIds: strategyDefinitions.map((strategy) => strategy.ruleId),
      equity,
      rebalanceBand: band,
      caps,
      ...(accountBook ? { positionBookObservedAt: accountBook.observedAt } : {}),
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
      positions: [...currentWeight].map(([instrument, weight]) => ({
        instrument,
        quantity: ledgerQuantity.get(instrument) ?? 0,
        marketValue: Number((weight * equity).toFixed(2)),
      })),
      decisionContext,
      candidates: reviewCandidates,
    } as const;
    const failedReview = (
      failureCode: "reviewer_unavailable" | "output_invalid" | "runtime_timeout" | "process_error",
      attempted: boolean,
    ) => ({
      status: "failed" as const,
      attempted,
      provider: "unavailable",
      modelId: "unavailable",
      latencyMs: 0,
      providerCallObserved: false,
      adapterAttested: false,
      failureCode,
    });
    let rawReview: unknown;
    if (!params.tradeDecisionReviewer) {
      rawReview = failedReview("reviewer_unavailable", false);
    } else {
      try {
        rawReview = await withTimeout(
          params.tradeDecisionReviewer(
            reviewRequest,
            AbortSignal.timeout(FINANCE_TRADE_DECISION_REVIEW_TIMEOUT_MS),
          ),
          FINANCE_TRADE_DECISION_REVIEW_TIMEOUT_MS + 5_000,
        );
      } catch (error) {
        rawReview = failedReview(
          error instanceof Error && error.message === "timeout"
            ? "runtime_timeout"
            : "process_error",
          true,
        );
      }
    }
    let result: FinanceTradeDecisionReviewResult;
    if (isValidFinanceTradeDecisionReviewResult(rawReview, reviewRequest)) {
      result = rawReview;
    } else {
      reviewContractAnomaly =
        rawReview !== null &&
        typeof rawReview === "object" &&
        "status" in rawReview &&
        rawReview.status === "completed";
      result = failedReview("output_invalid", true);
    }
    tradeDecisionReview = {
      status: result.status,
      candidateCount: reviewCandidates.length,
      modelCalls: result.modelCalls ?? (result.attempted ? 1 : 0),
      candidateInputs: reviewCandidates,
      decisionHistory,
      decisionContext,
      ...(accountEconomics ? { accountEconomics } : {}),
      ...(result.status === "failed" ? { failureCode: result.failureCode } : {}),
      provider: result.provider,
      modelId: result.modelId,
      latencyMs: result.latencyMs,
      providerCallObserved: result.providerCallObserved,
      adapterAttested: result.adapterAttested,
      ...(result.requestIdSha256 ? { requestIdSha256: result.requestIdSha256 } : {}),
      ...(result.toolEvidence ? { toolEvidence: result.toolEvidence } : {}),
      ...(result.modelCallEvidence ? { modelCallEvidence: result.modelCallEvidence } : {}),
      ...(result.outputContractStage ? { outputContractStage: result.outputContractStage } : {}),
      ...(result.transport ? { transport: result.transport } : {}),
      ...(result.taskObjectiveSha256 ? { taskObjectiveSha256: result.taskObjectiveSha256 } : {}),
      ...(result.status === "completed" ? { decisions: result.decisions } : {}),
    };
    if (result.status === "completed") {
      for (const decision of result.decisions ?? []) {
        tradeDecisions.set(decision.candidateId, decision);
      }
    }
  }

  // Unified lane: the agent decision, when it actually places, is the day's decision;
  // otherwise the deterministic rule drift runs as the fallback.
  const agentDecisionPlaced = await executeAgentDecisionLane();

  if (params.place === true && !agentDecisionPlaced) {
    // A stopped account run also explains why later approved candidates did not
    // execute. Keep that cause in their original per-instrument feedback so the
    // next judgment does not see an unexplained approve-without-placement.
    const recordUnattempted = (from: number, reason: string) => {
      for (const remaining of executionDrift.slice(from)) {
        if (remaining.action !== "none") {
          refusals.push(`${remaining.instrument}: not attempted ${reason}`);
        }
      }
    };
    for (const [executionIndex, plannedItem] of executionDrift.entries()) {
      if (plannedItem.action === "none") {
        continue;
      }
      // Declared with the narrowed action so a later size-only reassignment keeps it narrowed.
      let item: FinanceDailyCycleDrift & { readonly action: "buy" | "sell" } = {
        ...plannedItem,
        action: plannedItem.action,
      };
      const target = targets.find((row) => row.instrument === item.instrument);
      // An exit needs a price, not a research bar: on a venue that supplies a live execution
      // quote, a held name with no bar in the book (IEFA on 2026-11-23, outside the universe)
      // is still closed at that quote. Entries keep requiring the bar, which sizes and checks them.
      const exitOrder =
        (item.action === "sell" && item.positionEffect !== "open") ||
        (item.action === "buy" && item.positionEffect === "close");
      const liveQuotedVenue = params.venue === "alpaca" || params.venue === "moomoo";
      if (
        !target ||
        ((!Number.isFinite(target.close) || target.close <= 0) && !(exitOrder && liveQuotedVenue))
      ) {
        refusals.push(`${item.instrument}: no usable reference price`);
        continue;
      }
      if (venueUnverified !== null) {
        refusals.push(
          `${item.instrument}: venue state unreadable (${venueUnverified}); ` +
            `refusing to trade against a book that cannot be verified`,
        );
        continue;
      }
      if (venueState !== null) {
        const issue = venueReconciliationIssue({
          instrument: item.instrument,
          openOrders: venueState.openOrders.get(item.instrument) ?? 0,
          venueQuantity: venueState.positions.get(item.instrument) ?? 0,
          ledgerQuantity: ledgerQuantity.get(item.instrument) ?? 0,
        });
        if (issue !== null) {
          refusals.push(`${item.instrument}: ${issue}`);
          continue;
        }
      }
      if (unpricedPositions.has(item.instrument)) {
        // Sizing against a book whose current weight is unknown is how the same position gets
        // bought twice. Everything this run can still do correctly, it does — just not here.
        refusals.push(
          `${item.instrument}: held but the ledger has no mark price; refusing to size against an unknown book`,
        );
        continue;
      }
      const markBarIssue = inconsistentMarkBars.get(item.instrument);
      if (markBarIssue !== undefined) {
        refusals.push(
          `${item.instrument}: mark/bar consistency gate failed (${markBarIssue}); refusing venue execution`,
        );
        continue;
      }
      // Venue execution always needs a fresh quote; the paper simulator does not.
      const requiresExecutionQuote = params.venue === "alpaca" || params.venue === "moomoo";
      let executionQuote =
        executionQuotesByInstrument.get(item.instrument) ??
        params.executionQuotes?.get(item.instrument);
      if (requiresExecutionQuote) {
        let quoteError = executionQuoteErrors.get(item.instrument);
        let issue = executionQuoteIssue(executionQuote, (params.executionNow ?? Date.now)());
        if ((quoteError || issue !== null) && params.executionQuoteProvider) {
          executionQuote = await readExecutionQuote({
            instrument: item.instrument,
            side: item.action,
          });
          quoteError = executionQuoteErrors.get(item.instrument);
          issue = executionQuoteIssue(executionQuote, (params.executionNow ?? Date.now)());
        }
        if (quoteError) {
          refusals.push(`${item.instrument}: ${quoteError}`);
          continue;
        }
        if (issue !== null) {
          refusals.push(`${item.instrument}: ${issue}`);
          continue;
        }
      }
      // Veto enforcement applies to every review-capable venue, not just Alpaca. Without
      // this, a moomoo review could veto a candidate but the order would still dispatch.
      if (params.venue === "alpaca" || params.venue === "moomoo") {
        // Paper treats model review as advisory (f4176d2bb4); real money does not. The
        // model is the approval brain: without a completed review there is no authority
        // to place live orders, even when the deterministic rule lane produced the plan.
        if (params.moomooMode === "live" && tradeDecisionReview.status !== "completed") {
          refusals.push(
            item.instrument + ": model review unavailable; refusing live venue placement",
          );
          continue;
        }
        const candidateId = reviewCandidateId(item);
        if (tradeDecisionReview.status === "completed" && !reviewCandidateById.has(candidateId)) {
          refusals.push(
            item.instrument +
              ": candidate was not eligible for model review; refusing venue placement",
          );
          continue;
        }
        if (reviewContractAnomaly) {
          refusals.push(
            item.instrument +
              ": completed model review violated candidate binding; refusing venue placement",
          );
          continue;
        }
        if (tradeDecisionReview.status === "completed") {
          const decision = tradeDecisions.get(candidateId);
          if (!decision) {
            refusals.push(
              item.instrument + ": model review omitted this candidate; refusing venue placement",
            );
            continue;
          }
          if (decision.decision === "veto") {
            modelVetoCount += 1;
            refusals.push(
              item.instrument + ": model vetoed the proposed candidate: " + decision.rationale,
            );
            continue;
          }
          const reviewedQuote = reviewedExecutionQuotes.get(candidateId);
          // Refreshing a timestamp does not authorize changing the terms approved
          // by the reviewer. Keep deterministic fallback separate from a completed
          // decision, and let the next natural cycle review changed terms.
          // Identity (feed, basis, source, age policy) must match exactly; the price only has
          // to stay inside the declared slippage the reviewer implicitly accepted. Requiring
          // an identical price refused every order whenever the market ticked between review
          // and dispatch, which is every order in a moving market.
          const tolerance = params.reviewQuoteToleranceFraction ?? 0.002;
          const withinTolerance = (next: number | undefined, approved: number | undefined) => {
            if (next === undefined || approved === undefined) {
              return next === approved;
            }
            if (!Number.isFinite(next) || !Number.isFinite(approved) || approved <= 0) {
              return false;
            }
            return Math.abs(next - approved) / approved <= tolerance;
          };
          if (
            !reviewedQuote ||
            !executionQuote ||
            !withinTolerance(executionQuote.referencePrice, reviewedQuote.referencePrice) ||
            !withinTolerance(executionQuote.bidPrice, reviewedQuote.bidPrice) ||
            !withinTolerance(executionQuote.askPrice, reviewedQuote.askPrice) ||
            executionQuote.sourceUrlOrArtifact !== reviewedQuote.sourceUrlOrArtifact ||
            executionQuote.feed !== reviewedQuote.feed ||
            executionQuote.priceBasis !== reviewedQuote.priceBasis ||
            executionQuote.maxAgeMs !== reviewedQuote.maxAgeMs ||
            Date.parse(executionQuote.referencePriceAt) < Date.parse(reviewedQuote.referencePriceAt)
          ) {
            refusals.push(
              `${item.instrument}: execution quote changed since model review; requires a new decision`,
            );
            continue;
          }
        }
      }
      const referencePrice =
        requiresExecutionQuote && executionQuote ? executionQuote.referencePrice : target.close;
      const referencePriceAt =
        requiresExecutionQuote && executionQuote
          ? executionQuote.referencePriceAt
          : `${target.lastBarDate}T20:00:00.000Z`;
      // Overnight-gap judgement (2026-11-24), entries only; exits never wait. A move from the
      // last close beyond 3 sigma of the instrument's own volatility (scaled by the sessions in
      // between) is news the trend has not seen: take half now, the drift buys the rest next cycle.
      // A move beyond 20% is far more likely a split or a bad print than a market: skip the entry.
      const isEntry =
        (item.action === "buy" && item.positionEffect !== "close") ||
        (item.action === "sell" && item.positionEffect === "open");
      const gapElapsedMs =
        Date.parse(referencePriceAt) - Date.parse(`${target.lastBarDate}T21:00:00.000Z`);
      const sessions = Number.isFinite(gapElapsedMs)
        ? Math.max(1, Math.round(((gapElapsedMs / 86_400_000) * 5) / 7))
        : Number.POSITIVE_INFINITY;
      // Only an overnight move is a gap. Against a close older than a week the comparison says
      // nothing about today's news, so it is not judged (stale bars are a data issue elsewhere).
      if (isEntry && requiresExecutionQuote && target.annualisedVol > 0 && sessions <= 5) {
        const gap = referencePrice / target.close - 1;
        const sigma = (target.annualisedVol / Math.sqrt(252)) * Math.sqrt(sessions);
        if (Math.abs(gap) > 0.2) {
          refusals.push(
            `${item.instrument}: quote ${referencePrice} is ${(gap * 100).toFixed(1)}% from the last close ${target.close}; likely a split or bad print, entry skipped until bars catch up`,
          );
          continue;
        }
        if (sigma > 0 && Math.abs(gap) / sigma > 3) {
          item = { ...item, notional: Number((item.notional * 0.5).toFixed(2)) };
          arbitration.push({
            instrument: item.instrument,
            verdict: "gap_half_entry",
            reason: `overnight move ${(gap * 100).toFixed(2)}% is ${(Math.abs(gap) / sigma).toFixed(1)} sigma over ${sessions} session(s); half the entry now, rest next cycle`,
          });
        }
      }
      if (!params.createSafetyContext) {
        refusals.push(
          // The sole trigger is an absent controller factory on the cycle params — a wiring
          // fact, not a claim that controller facts are missing or untrustworthy.
          `${item.instrument}: execution_safety_context_required: caller did not provide a controller safety-context factory`,
        );
        continue;
      }
      const portfolioTarget = portfolio?.targets.find(
        (portfolioCandidate) => portfolioCandidate.instrument === item.instrument,
      );
      const researchLineage: FinanceExecutionResearchLineage | undefined =
        portfolio && portfolioTarget
          ? financeExecutionResearchLineageSchema.parse({
              portfolioPlan: {
                asOf: portfolio.asOf,
                validUntil: portfolio.validUntil,
                ...(portfolio.allocationPolicy
                  ? { allocationPolicy: portfolio.allocationPolicy }
                  : {}),
                accountId: portfolio.accountId,
                venue: portfolio.venue,
                ...(portfolio.provenance === undefined ? {} : { provenance: portfolio.provenance }),
              },
              targetWeight: portfolioTarget.weight,
              contributions: portfolioTarget.contributions.map((contribution) => ({
                strategyId: contribution.strategyId,
                evidenceReceiptId: contribution.evidenceReceiptId,
                stance: contribution.stance,
                sleeveWeight: contribution.sleeveWeight,
                accountWeight: contribution.accountWeight,
                ...(contribution.evidenceIds === undefined
                  ? {}
                  : { evidenceIds: contribution.evidenceIds }),
              })),
            })
          : undefined;
      // Use the same effective band the excess calculation used, otherwise the safety gate
      // subtracts a wider absolute band and refuses the very order this cycle just planned
      // (the proportional-band fix at 0fac762491 was cancelled here). Exits and fresh entries
      // still bypass the band on the safety side via its currentValue/targetValue === 0 rule.
      const authorizationBand = financeRebalanceEffectiveBand({
        goal: target.weight,
        band,
        bandFraction,
      });
      const targetWeightAuthorization = financeExecutionTargetWeightAuthorizationSchema.parse({
        targetWeight: target.weight,
        driftBandFraction: authorizationBand,
        maxOrderNotional: item.notional,
      });
      const baseThesis =
        `Daily drift rebalance against frozen monthly target (anchor ${signalAnchor}). ` +
        `target=${item.target} current=${item.current} band=${band}.` +
        (requiresExecutionQuote && executionQuote
          ? ` Execution quote source: ${executionQuote.sourceUrlOrArtifact}; feed=${executionQuote.feed ?? "caller-supplied"}; basis=${executionQuote.priceBasis ?? "reference"}; bid=${executionQuote.bidPrice ?? "unknown"}; ask=${executionQuote.askPrice ?? "unknown"}; risk reference, not a guaranteed fill.`
          : "");
      const priorThought =
        priorJournal.find((entry) => entry.instrument === item.instrument) ?? null;
      const tradeFeedback = compactFinanceTradeFeedback({
        asOf,
        outcome: outcomeFeedback,
        instrument: item.instrument,
        priorThought,
        expectation: expectationByInstrument.get(item.instrument.toUpperCase()) ?? null,
        maxChars: 360,
      });
      const shared = {
        credentialStateDirectory: directory,
        createSafetyContext: params.createSafetyContext,
        conclusion: {
          conclusionId: `daily_cycle:${signalAnchor}:${item.instrument}`,
          decisionRef: {
            source: "daily_cycle_candidate",
            id: [params.runAuthorizationId, signalAnchor, item.instrument, item.action].join(":"),
          },
          instrument: item.instrument,
          direction: item.action,
          conviction: 1,
          assetClass:
            financeContractMultiplier(item.instrument) === 100 ? "us_option" : "us_equity",
          horizonDays: 30,
          invalidationPrice: solveInvalidationPrice(
            referencePrice,
            item.notional,
            equity,
            item.action,
          ),
          thesis: `${baseThesis} Prior feedback: ${tradeFeedback.text}.`,
          invalidationCondition: "monthly signal flips to cash, or drift returns inside band",
        },
        market: {
          referencePrice,
          referencePriceAt,
        },
        equity,
        runAuthorizationId: params.runAuthorizationId,
        riskFractionMultiplier: isEntry ? outcomeFeedback.riskMultiplier : 1,
        ...(item.positionEffect === undefined ? {} : { positionEffect: item.positionEffect }),
        ...(researchLineage === undefined ? {} : { researchLineage }),
        targetWeightAuthorization,
        budget: {
          automation: "unattended",
          allowedInstruments: executionInstruments,
          maxOrderNotional: caps.maxOrderNotional,
          maxInstrumentNotional: caps.maxInstrumentNotional,
          maxOrdersPerRun: caps.maxOrdersPerRun,
        },
        instruments: executionInstruments,
        ordersPlacedThisRun: placed.length,
        committedInstrumentNotional:
          item.action === "buy"
            ? Math.max(
                committedNotional.get(item.instrument) ?? 0,
                heldInstrumentNotional(item.instrument, referencePrice),
              )
            : (committedNotional.get(item.instrument) ?? 0),
      } as const;
      // Slippage is a modelling assumption the local simulator needs and the venue does not:
      // an Alpaca fill reports the price it actually got, so passing a modelled one would
      // silently overwrite a real observation with a guess.
      //
      if ((params.venue === "alpaca" || params.venue === "moomoo") && params.portfolioPlan) {
        try {
          // Collection, review and earlier orders can outlive the plan lease.
          // Reuse its owner validation at dispatch time, not the cycle's frozen asOf.
          validateFinancePortfolioPlan(
            params.portfolioPlan,
            new Date((params.executionNow ?? Date.now)()).toISOString(),
            params.venue,
          );
        } catch {
          refusals.push("portfolio plan no longer valid at execution; stopped remaining orders");
          recordUnattempted(
            executionIndex,
            "because portfolio plan was no longer valid before dispatch",
          );
          break;
        }
      }
      const result = await attemptCycleOrder(async () => {
        switch (cycleVenueKind(params.venue ?? "paper")) {
          case "alpaca":
            return runFinanceAlpacaOrder(shared);
          case "moomoo":
            return runFinanceMoomooOrder({
              ...shared,
              // Entries are capped; exits and covers never wait on their own price cap.
              ...(isEntry ? { marketableLimitBps: FINANCE_MOOMOO_MARKETABLE_LIMIT_BPS } : {}),
              mode: params.moomooMode ?? "live",
              ...(params.moomooReadiness === undefined
                ? {}
                : { readiness: params.moomooReadiness }),
            });
          case "paper":
            return runFinancePaperOrder({
              ...shared,
              ...(params.slippageBps === undefined ? {} : { slippageBps: params.slippageBps }),
            });
          default:
            // An unknown venue must not silently become the paper simulator: a mis-typed
            // `--venue` would otherwise report a simulated fill as if the real venue had traded.
            return {
              ok: false as const,
              stage: "place" as const,
              refusals: Object.freeze([
                `venue ${params.venue ?? "paper"} is not wired to an execution adapter; refusing instead of falling back to paper`,
              ]),
            };
        }
      });
      if (!result.ok) {
        refusals.push(`${item.instrument}: ${result.refusals.join("; ")}`);
        // The next cycle reads this back through `priorJournal`, so a refused rebalance is
        // remembered with its reason instead of being retried blind. Account-wide blocks are
        // skipped: they say nothing about this instrument and would crowd fills out of the tail.
        const refusalText = result.refusals.join("; ");
        if (/NO_FILL/u.test(refusalText) && requiresExecutionQuote && executionQuote) {
          await recordExecutionQuality(
            financeExecutionQualityRow({
              at: asOf,
              runAuthorizationId: params.runAuthorizationId,
              instrument: item.instrument,
              side: item.action === "buy" ? "buy" : "sell",
              decisionPrice: target.close,
              decisionAt: target.lastBarDate,
              quote: executionQuote,
              filledQuantity: 0,
              notional: item.notional,
            }),
          );
        }
        if (
          params.accountId !== undefined &&
          (item.action === "buy" || item.action === "sell") &&
          !/account_requires_reconciliation|not attempted after/u.test(refusalText)
        ) {
          await appendFinanceTradeJournal(directory, {
            entryId: `refused:${params.runAuthorizationId}:${item.instrument}:${item.action}`,
            at: asOf,
            accountId: params.accountId,
            venue: scopeVenue,
            instrument: item.instrument,
            side: item.action,
            status: "refused",
            thesis: `${item.positionEffect === "open" ? "ShortOpen " : ""}${baseThesis} Refused: ${refusalText}`,
          }).catch(() => undefined);
        }
        executionFailures.push({
          instrument: item.instrument,
          orderStage: result.stage,
          refusalReasons: [...result.refusals],
          ...("safetyFailure" in result && result.safetyFailure
            ? { safetyFailure: result.safetyFailure }
            : {}),
        });
        if ("uncertain" in result && result.uncertain) {
          recordUnattempted(
            executionIndex + 1,
            `after ${item.instrument} execution outcome became uncertain; pending reconciliation`,
          );
          dataIssues.push(
            "execution outcome uncertain; stopped remaining orders pending reconciliation",
          );
          break;
        }
        continue;
      }
      const record = await recordCycleFill({
        directory,
        receipt: result.receipt,
        committedNotional: committedNotional.get(item.instrument) ?? 0,
      });
      committedNotional.set(item.instrument, record.committedNotional);
      if (record.refusal !== null) {
        refusals.push(`${item.instrument}: ${record.refusal}`);
      }
      if (record.recorded) {
        placed.push({
          instrument: item.instrument,
          quantity: record.quantity,
          notional: record.notional,
        });
        if (requiresExecutionQuote && executionQuote) {
          await recordExecutionQuality(
            financeExecutionQualityRow({
              at: result.receipt.recordedAt,
              runAuthorizationId: params.runAuthorizationId,
              instrument: item.instrument,
              side: item.action === "buy" ? "buy" : "sell",
              decisionPrice: target.close,
              decisionAt: target.lastBarDate,
              quote: executionQuote,
              ...(result.receipt.limitPrice === undefined
                ? {}
                : { limitPrice: result.receipt.limitPrice }),
              fillPrice: result.receipt.fill.fillPrice,
              filledQuantity: result.receipt.fill.filledQuantity,
              notional: result.receipt.notional,
            }),
          );
        }
        // The next decision reads this line back. A journal write failure is a
        // diagnostic gap, never a reason to fail a fill that the venue already executed.
        const journalAccountId = result.receipt.accountId ?? params.accountId;
        if (journalAccountId !== undefined) {
          await appendFinanceTradeJournal(directory, {
            entryId: `fill:${result.receipt.receiptId}`,
            at: result.receipt.recordedAt,
            accountId: journalAccountId,
            venue: result.receipt.venue ?? scopeVenue,
            instrument: result.receipt.instrument,
            side: result.receipt.side,
            status: "filled",
            thesis: baseThesis,
            intentId: result.receipt.intentId,
            quantity: result.receipt.fill.filledQuantity,
            price: result.receipt.fill.fillPrice,
            notional: result.receipt.notional,
            riskMultiplier: item.action === "buy" ? outcomeFeedback.riskMultiplier : 1,
          }).catch(() => undefined);
        }
      }
      if (!record.recorded || !record.marked) {
        recordUnattempted(
          executionIndex + 1,
          `after ${item.instrument} accepted execution projection incomplete; pending reconciliation`,
        );
        // Acceptance/fill already consumed execution authority. A failed projection
        // must not turn it into an unused order slot or a trustworthy empty book.
        // The original confirmed-execution recovery owns replaying receipts/marks,
        // never another venue order. Keep its exact identity in the cycle report.
        dataIssues.push(
          `${item.instrument}: accepted execution projection incomplete; stopped remaining orders pending reconciliation; receiptId=${result.receipt.receiptId}; venueRef=${result.receipt.fill.venueRef}`,
        );
        break;
      }
    }
  }

  // One Decision Loop: one decision source per cycle. The agent's proposed decision, when
  // present and placed, is the day's decision and the deterministic drift lane is skipped.
  // If there is no pending decision or its attempt is refused, the rule lane runs as the
  // fallback. Both paths use the same compiler, safety context and placeFinanceOrder gate;
  // neither widens a cap nor bypasses a refusal.
  async function executeAgentDecisionLane(): Promise<boolean> {
    if (params.place !== true || params.accountId === undefined || !params.createSafetyContext) {
      return false;
    }
    const pending = selectPendingAgentDecision({ entries: priorJournal, asOf, instruments });
    if (!pending) {
      return false;
    }
    let placedByAgent = false;
    {
      let agentFailure: string | undefined;
      try {
        let quote = params.executionQuotes?.get(pending.instrument);
        if (quote === undefined && params.executionQuoteProvider) {
          quote = await withTimeout(
            params.executionQuoteProvider(
              { instrument: pending.instrument, assetClass: "us_equity", side: pending.side },
              AbortSignal.timeout(20_000),
            ),
            20_000,
          );
          if (quote.bidPrice !== undefined && quote.askPrice !== undefined) {
            quote = {
              ...quote,
              referencePrice: pending.side === "buy" ? quote.askPrice : quote.bidPrice,
              priceBasis: pending.side === "buy" ? "ask" : "bid",
            };
          }
        }
        const quoteIssue = executionQuoteIssue(quote, (params.executionNow ?? Date.now)());
        if (quoteIssue !== null || quote === undefined) {
          agentFailure = quoteIssue ?? "no execution quote";
        } else {
          const budget = {
            automation: "unattended",
            allowedInstruments: instruments,
            maxOrderNotional: caps.maxOrderNotional,
            maxInstrumentNotional: caps.maxInstrumentNotional,
            maxOrdersPerRun: caps.maxOrdersPerRun,
          } as const;
          const riskMultiplier = pending.riskMultiplier ?? 1;
          const shared = {
            credentialStateDirectory: directory,
            createSafetyContext: params.createSafetyContext,
            conclusion: {
              conclusionId: `agent_journal:${pending.entryId}`,
              decisionRef: {
                source: "daily_cycle_candidate" as const,
                id: `agent_journal:${pending.entryId}`,
              },
              instrument: pending.instrument,
              direction: pending.side,
              conviction: 1,
              assetClass: "us_equity",
              horizonDays: 30,
              ...(pending.stopPrice === undefined ? {} : { invalidationPrice: pending.stopPrice }),
              thesis: pending.thesis,
              invalidationCondition:
                pending.invalidation ?? "agent decision invalidated by the next read",
            },
            market: {
              referencePrice: quote.referencePrice,
              referencePriceAt: quote.referencePriceAt,
            },
            equity,
            runAuthorizationId: `agent-journal:${pending.entryId}`,
            riskFractionMultiplier: riskMultiplier,
            budget,
            instruments,
            ordersPlacedThisRun: placed.length,
            committedInstrumentNotional:
              pending.side === "buy"
                ? Math.max(
                    committedNotional.get(pending.instrument) ?? 0,
                    heldInstrumentNotional(pending.instrument, quote.referencePrice),
                  )
                : (committedNotional.get(pending.instrument) ?? 0),
          } as const;
          const result = await (cycleVenueKind(params.venue ?? "paper") === "alpaca"
            ? runFinanceAlpacaOrder(shared)
            : cycleVenueKind(params.venue ?? "paper") === "moomoo"
              ? runFinanceMoomooOrder({
                  ...shared,
                  mode: params.moomooMode ?? "live",
                  ...(params.moomooReadiness === undefined
                    ? {}
                    : { readiness: params.moomooReadiness }),
                })
              : cycleVenueKind(params.venue ?? "paper") === "paper"
                ? runFinancePaperOrder({
                    ...shared,
                    ...(params.slippageBps === undefined
                      ? {}
                      : { slippageBps: params.slippageBps }),
                  })
                : {
                    ok: false as const,
                    stage: "place" as const,
                    refusals: Object.freeze([
                      `venue ${params.venue ?? "paper"} is not wired to an execution adapter; refusing instead of falling back to paper`,
                    ]),
                  });
          if (!result.ok) {
            agentFailure = result.refusals.join("; ");
          } else {
            const record = await recordCycleFill({
              directory,
              receipt: result.receipt,
              committedNotional: committedNotional.get(pending.instrument) ?? 0,
            });
            committedNotional.set(pending.instrument, record.committedNotional);
            if (record.refusal !== null) {
              agentFailure = record.refusal;
            } else if (record.recorded) {
              placedByAgent = true;
              placed.push({
                instrument: pending.instrument,
                quantity: record.quantity,
                notional: record.notional,
              });
              agentDecisions.push({
                entryId: pending.entryId,
                instrument: pending.instrument,
                status: "placed",
              });
              const journalAccountId = result.receipt.accountId ?? params.accountId;
              await appendFinanceTradeJournal(directory, {
                entryId: pending.entryId,
                at: result.receipt.recordedAt,
                accountId: journalAccountId,
                venue: result.receipt.venue ?? scopeVenue,
                instrument: pending.instrument,
                side: pending.side,
                status: "filled",
                thesis: pending.thesis,
                intentId: result.receipt.intentId,
                quantity: result.receipt.fill.filledQuantity,
                price: result.receipt.fill.fillPrice,
                notional: result.receipt.notional,
                riskMultiplier,
              }).catch(() => undefined);
            }
          }
        }
      } catch (error) {
        agentFailure = error instanceof Error ? error.message : "agent decision execution failed";
      }
      if (agentFailure !== undefined) {
        agentDecisions.push({
          entryId: pending.entryId,
          instrument: pending.instrument,
          status: "refused",
          reason: agentFailure,
        });
        executionFailures.push({
          instrument: pending.instrument,
          orderStage: "place",
          refusalReasons: [agentFailure],
        });
        // Record the refusal so the same stale proposal is not replayed every cycle.
        await appendFinanceTradeJournal(directory, {
          entryId: pending.entryId,
          at: asOf,
          accountId: params.accountId,
          venue: scopeVenue,
          instrument: pending.instrument,
          side: pending.side,
          status: "refused",
          thesis: pending.thesis,
          ...(pending.quantity === undefined ? {} : { quantity: pending.quantity }),
          ...(pending.stopPrice === undefined ? {} : { stopPrice: pending.stopPrice }),
        }).catch(() => undefined);
      }
    }
    return placedByAgent;
  }

  return Object.freeze({
    schemaVersion: FINANCE_DAILY_CYCLE_SCHEMA,
    ok: dataIssues.length === 0 && (refusals.length === 0 || refusals.length === modelVetoCount),
    asOf,
    signalAnchor,
    coreWeightFraction,
    modelCalls: tradeDecisionReview.modelCalls,
    tradeDecisionReview,
    positionBook: {
      source: accountBook ? ("controller_account" as const) : ("receipt_ledger" as const),
      ...(accountBook
        ? { accountId: accountBook.accountId, observedAt: accountBook.observedAt }
        : {}),
      sizingEquity: equity,
      ...(accountBook?.reconciliation ? { reconciliation: accountBook.reconciliation } : {}),
    },
    outcomeFeedback,
    ...(portfolio ? { portfolio } : {}),
    targets,
    drift,
    dataIssues,
    placed,
    refusals,
    signedBook,
    secondOpinionArbitration: arbitration,
    ...(executionQualityRows.length === 0
      ? {}
      : { executionQuality: summarizeFinanceExecutionQuality(executionQualityRows) }),
    positionRoles: (() => {
      const entries = assignFinancePositionRoles({
        directory,
        asOf,
        targets,
        current: currentWeight,
        hedge: hedgePlan,
        waiting: new Set(
          arbitration.filter((a) => a.verdict === "deferred").map((a) => a.instrument),
        ),
        building: new Set(
          arbitration.filter((a) => a.verdict === "gap_half_entry").map((a) => a.instrument),
        ),
        blocked: blockedInstruments,
        lookbackMonths,
        bandFraction: band,
        owned: new Set([
          ...instruments,
          ...(portfolio?.targets.map((target) => target.instrument) ?? []),
        ]),
        ownership: {
          // Who owns each instrument: the largest research/strategy contribution when a portfolio
          // plan composed the book, otherwise the single trend rule that produced the targets.
          owner: new Map(
            targets.map((target) => {
              const contributions =
                portfolio?.targets.find((row) => row.instrument === target.instrument)
                  ?.contributions ?? [];
              const top = contributions
                .toSorted((a, b) => Math.abs(b.accountWeight) - Math.abs(a.accountWeight))
                .at(0);
              return [
                target.instrument,
                top?.strategyId ?? strategyDefinitions[0]?.ruleId ?? "daily-trend",
              ] as const;
            }),
          ),
          forms: new Map(
            (params.rulePerformance?.rules ?? []).map((rule) => [rule.ruleId, rule.form] as const),
          ),
        },
        closes,
        marketInstrument: "SPY",
      });
      const families = financeFamilyBookStats({
        entries,
        closes,
        rulePerformance: params.rulePerformance?.rules ?? [],
      });
      // 2026-12-03 (pending decision from Summary #2, the EFA/IEFA case): report, never
      // silently resize, when two or more currently-weighted instruments move together above
      // the threshold -- that is one judgment wearing several tickers, not independent
      // diversification. Read-only transparency alongside the existing hedge/family stats;
      // it does not change any target weight.
      const correlatedRiskClusters = financeCorrelatedRiskClusters({
        weights: new Map(targets.map((target) => [target.instrument, target.weight])),
        closes,
      });
      const persistError =
        params.accountId !== undefined
          ? persistFinancePositionRoles(directory, asOf, entries, families)
          : null;
      return {
        summary: summarizeFinancePositionRoles(entries),
        families,
        correlatedRiskClusters,
        hedge: hedgePlan,
        ...(persistError === null ? {} : { persistError }),
        entries,
      };
    })(),
    agentDecisions,
    decisionSource: agentDecisionPlaced
      ? "agent_decision"
      : params.place === true
        ? "rule_drift"
        : "preview",
    researchCandidateWarnings,
    rulePerformanceApplied: Object.freeze(rulePerformanceApplied),
    researchCandidateCount,
    executionFailures,
    barsFiled,
    marksFiled,
    unpricedHoldings,
  });
}

export type FinanceEodRefreshResult = Readonly<{
  barsFiled: readonly {
    instrument: string;
    marketDate: string;
    providerName: string;
    sourceObservedAt: string;
    barCount: number;
    newBarCount: number;
    appended: boolean;
  }[];
  marksFiled: readonly { instrument: string; price: number; at: string; appended: boolean }[];
  unpricedHoldings: readonly string[];
  dataIssues: readonly string[];
}>;

/**
 * Refresh the latest completed daily bars and marks before readiness or settlement decisions.
 *
 * The day slot runs inside the cash session, so its refresh can only reach the previous completed
 * session. The night slot repeats the same bounded collection after the close to pick up the
 * current session. `markInstantForBarDate` prevents an in-progress bar from being filed as a close.
 *
 * Fail-open by design: a data source that returns nothing must not stop settlement or a research
 * cycle, so collection errors are reported in `dataIssues` instead of being thrown, each with its
 * per-adapter reason. Deliberately NOT done: substituting the newest bar already in the ledger.
 * An earlier session's close is not this session's close, and filing it as a fresh mark would
 * price the book with a number nobody observed today. A failed instrument gets no fresh mark and
 * is named in `unpricedHoldings`; settlement reads the ledger on its own path.
 */
export async function refreshFinanceEodBarsAndMarks(params: {
  directory: string;
  asOf: string;
  instruments: readonly string[];
  /**
   * Exact book to re-price. Omitted keeps the legacy all-account ledger; a venue-scoped
   * cycle passes its own account so a quarantined Alpaca book is never marked by moomoo.
   */
  accountScope?: Readonly<{ accountId: string; venue: string }>;
}): Promise<FinanceEodRefreshResult> {
  const directory = params.directory;
  const collectionAdapters = createFinanceMarketCollectionRegistry(
    resolveFinanceMarketCollectionRegistryOptionsFromEnv(),
  );
  const eodAdapters: FinanceMarketCollectionAdapter[] = [
    "alpaca_daily_history",
    "china_reachable_us_eod_history",
  ].flatMap((id) => {
    const adapter = collectionAdapters.find((candidate) => candidate.id === id);
    return adapter ? [adapter] : [];
  });
  const barsFiled: {
    instrument: string;
    barCount: number;
    newBarCount: number;
    appended: boolean;
    marketDate: string;
    providerName: string;
    sourceObservedAt: string;
  }[] = [];
  const dataIssues: string[] = [];
  const lastBar = new Map<string, Bar>();
  for (const instrument of params.instruments) {
    try {
      const request = {
        instrument,
        assetClass: "us_equity",
        collection: "eod_history",
        asOf: params.asOf,
        // This post-close pass only needs the newest completed session to refresh open marks.
        // Historical bars are owned by the daytime research cycle; refetching thousands here
        // needlessly imports cross-provider revisions when the adapter has to use its fallback.
        limit: 1,
      } as const;
      let batch: ReturnType<typeof toOhlcvBatch> = null;
      const collectionFailures: string[] = [];
      for (const adapter of eodAdapters) {
        try {
          const rows = await adapter.collect(request, AbortSignal.timeout(60_000));
          const candidate = toOhlcvBatch(rows);
          if (candidate !== null) {
            batch = candidate;
            break;
          }
          collectionFailures.push(
            `${adapter.id}: returned ${rows.length} row(s), none usable as a complete OHLCV bar`,
          );
        } catch (error) {
          // Try the next source, never the silent catch. On 2026-11-13 the night cycle
          // emitted 81 identical "no complete OHLC row" issues: a provider outage, a
          // credential failure and a row rejected by the OHLC invariant were all reported
          // as the same sentence, so the run could not be attributed at all. Bound the
          // reason because a fetch error may carry a whole response body into the receipt.
          const reason = (error instanceof Error ? error.message : String(error)).slice(0, 240);
          collectionFailures.push(`${adapter.id}: ${reason}`);
        }
      }
      if (batch === null) {
        dataIssues.push(
          `${instrument}: no complete OHLC row from configured EOD sources (` +
            (collectionFailures.length === 0
              ? "no EOD adapter is registered"
              : collectionFailures.join("; ")) +
            ")",
        );
        continue;
      }
      const latest = batch.bars.at(-1);
      if (latest === undefined) {
        dataIssues.push(`${instrument}: no complete OHLC row to file in the bar book`);
        continue;
      }
      const result = await appendFinanceBars(directory, {
        instrument,
        derivation: "ohlcv",
        provenance: {
          origin: batch.providerName,
          sourceUrlOrArtifact: batch.sourceUrlOrArtifact,
          note: "latest completed daily bar collected after the cash close; end-of-day, research-only, not execution-grade",
        },
        observedAt: batch.observedAt,
        bars: [latest],
      });
      barsFiled.push({
        instrument,
        marketDate: latest.date,
        providerName: batch.providerName,
        sourceObservedAt: batch.observedAt,
        barCount: 1,
        newBarCount: 1 - result.repeatsSkipped,
        appended: result.appended,
      });
      lastBar.set(instrument, latest);
    } catch (error) {
      dataIssues.push(`${instrument}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const marksFiled: { instrument: string; price: number; at: string; appended: boolean }[] = [];
  const unpricedHoldings: string[] = [];
  try {
    const book = params.accountScope
      ? await readFinanceAccountPositionLedger(directory, params.accountScope)
      : await readFinancePositionLedger(directory);
    for (const position of book.ledger.positions) {
      if (position.quantity === 0) {
        continue;
      }
      const bar = lastBar.get(position.instrument);
      if (bar === undefined) {
        unpricedHoldings.push(position.instrument);
        continue;
      }
      const at = markInstantForBarDate(bar.date, params.asOf);
      if (at === undefined) {
        dataIssues.push(
          `${position.instrument}: latest EOD bar ${bar.date} has not closed; mark not filed`,
        );
        continue;
      }
      try {
        const result = await appendFinancePositionMark(directory, {
          instrument: position.instrument,
          price: bar.close,
          at,
        });
        marksFiled.push({
          instrument: position.instrument,
          price: bar.close,
          at,
          appended: result.appended,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // The ledger is append-only and the first close filed for an instant wins. A second
        // EOD source disagreeing by cents on the same 21:00 close is not a data defect: the
        // instant is already marked, so record it as filed-by-another-writer, not an issue.
        const existingPrice = Number(/existingPrice=([0-9.]+)/u.exec(message)?.[1]);
        const relativeGap =
          Number.isFinite(existingPrice) && existingPrice > 0
            ? Math.abs(bar.close - existingPrice) / existingPrice
            : Number.NaN;
        // Vendor-basis noise was measured at <= 0.42% (bar-ledger note). Anything wider is a
        // split, an adjustment mismatch or a bad tick, and must stay a reported issue.
        if (
          message.includes("already recorded with different content") &&
          Number.isFinite(relativeGap) &&
          relativeGap <= 0.01
        ) {
          marksFiled.push({
            instrument: position.instrument,
            price: bar.close,
            at,
            appended: false,
          });
        } else {
          dataIssues.push(`${position.instrument}: mark write failed: ` + message);
        }
      }
    }
  } catch (error) {
    dataIssues.push(
      `position book unreadable, nothing was re-priced: ` +
        (error instanceof Error ? error.message : String(error)),
    );
  }

  return Object.freeze({
    barsFiled: Object.freeze(barsFiled),
    marksFiled: Object.freeze(marksFiled),
    unpricedHoldings: Object.freeze(unpricedHoldings),
    dataIssues: Object.freeze(dataIssues),
  });
}
