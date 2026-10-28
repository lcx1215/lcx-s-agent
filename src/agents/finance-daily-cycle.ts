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
 * The daytime cycle computes strategy targets deterministically. For an authorized Alpaca Paper
 * placement, a configured model can veto exact candidates; approval only lets TypeScript's
 * reconciliation, risk, deduplication, and execution gates continue.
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
 * Model review is bounded to one call per eligible placement run. Preview, non-Alpaca placement,
 * empty-candidate, and blocked-readiness runs do not call a model. A valid model veto or a
 * completed response that breaks exact-candidate binding blocks the affected order. An
 * unavailable/failed advisory review is recorded but does not itself approve or veto a
 * deterministic candidate; the shared TypeScript execution gates remain authoritative.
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
  financeMonthlyTrendReturn,
} from "./finance-daily-strategy.js";
import {
  accountCeilingCaps,
  capacityFundingBudget,
  freshExecutionCapacity,
} from "./finance-execution-capacity.js";
export { annualisedVol } from "./finance-daily-strategy.js";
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
import {
  createFinanceMarketCollectionRegistry,
  resolveFinanceMarketCollectionRegistryOptionsFromEnv,
  type FinanceMarketCollectionAdapter,
  type FinanceMarketCollectionItem,
} from "./finance-market-collection-registry.js";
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
  readFinancePositionLedger,
} from "./finance-position-ledger.js";
import { resolveFinanceStateDir } from "./finance-state-dir.js";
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

export const FINANCE_DAILY_CYCLE_SCHEMA = "lcx_finance_daily_cycle_v1" as const;

/**
 * Both order paths return the same shape, so the cycle can treat them identically and a
 * per-instrument failure becomes a refusal instead of an aborted run.
 */
type FinanceCycleOrderOutcome =
  | Awaited<ReturnType<typeof runFinanceAlpacaOrder>>
  | Awaited<ReturnType<typeof runFinancePaperOrder>>
  | Readonly<{ ok: false; stage: "place"; refusals: readonly string[]; uncertain: true }>;

export type FinanceDailyCycleCaps = Readonly<{
  maxOrderNotional: number;
  maxInstrumentNotional: number;
  maxOrdersPerRun: number;
}>;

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
  venue: "alpaca:paper";
  observedAt: string;
  expiresAt: string;
  equity: number;
  positions: readonly { instrument: string; quantity: number; marketValue: number }[];
  /** Read-only early screening evidence, never execution authority or a reserved claim. */
  executionCapacity?: Readonly<{
    source: "controller_account_safety_facts";
    accountId: string;
    venue: "alpaca:paper";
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
  instruments: readonly string[];
  equity: number;
  asOf: string;
  caps: FinanceDailyCycleCaps;
  /** Derive the per-order ceiling from account equity instead of the declared caps. */
  capsFromEquity?: boolean;
  runAuthorizationId: string;
  /** Absolute weight difference that must be exceeded before a position is touched. */
  rebalanceBand?: number;
  /** Signal horizon from the bound strategy; direct legacy callers retain 12 months. */
  lookbackMonths?: number;
  /** Fraction kept in the inverse-volatility core sleeve; the remainder is tactical trend. */
  coreWeightFraction?: number;
  /** Controller-declared account budgets and reviewed research targets. Never model authority. */
  portfolioPlan?: FinancePortfolioPlan;
  trendStrategies?: readonly {
    ruleId: string;
    lookbackMonths: number;
    instruments: readonly string[];
  }[];
  /**
   * Actually place orders. Off by default: a plan is not an order.
   *
   * `paper` is the local simulator: no venue, no credential, fills labelled `paper:`.
   * `alpaca` reaches Alpaca's paper host with the configured `PK…` key; live has to be
   * asked for separately and is never the default here.
   */
  place?: boolean;
  venue?: "paper" | "alpaca";
  directory?: string;
  slippageBps?: number;
  /** Internal caller seam; no default feed and no promotion of EOD data to an execution quote. */
  executionQuotes?: ReadonlyMap<string, FinanceDailyCycleExecutionQuote>;
  executionQuoteProvider?: FinanceDailyCycleExecutionQuoteProvider;
  /** Configured-model veto review for exact Alpaca Paper candidates; never creates orders. */
  tradeDecisionReviewer?: FinanceTradeDecisionReviewer;
  /** Trusted control-layer clock; never use the strategy's historical asOf for live quote age. */
  executionNow?: () => number;
}>;

export type FinanceDailyCycleTarget = Readonly<{
  instrument: string;
  /** Tactical trend state; `cash` leaves the core sleeve intact. */
  signal: "hold" | "cash";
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
  portfolio?: ReturnType<typeof composeFinancePortfolioTargets>;
  targets: readonly FinanceDailyCycleTarget[];
  drift: readonly FinanceDailyCycleDrift[];
  dataIssues: readonly string[];
  placed: readonly { instrument: string; quantity: number; notional: number }[];
  refusals: readonly string[];
  executionFailures: readonly {
    instrument: string;
    orderStage: "compile" | "place";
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
  venue: "paper" | "alpaca",
): readonly FinanceExecutionReceipt[] {
  if (venue === "paper") {
    return receipts.filter((receipt) => receipt.adapterKind === "paper");
  }
  return receipts.filter(
    (receipt) => receipt.adapterKind === "venue" && receipt.venue.startsWith("alpaca"),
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
        `order path threw — ${error instanceof Error ? error.message : String(error)}`,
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
  const caps =
    params.capsFromEquity === true ? accountCeilingCaps(params.caps, params.equity) : params.caps;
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
      params.venue === "alpaca" &&
      (!params.accountId || !params.accountBookProvider || !params.createSafetyContext)
    ) {
      throw new Error(
        "portfolio Alpaca placement requires account-bound controller integration; preview only",
      );
    }
    if (
      params.place &&
      params.venue === "alpaca" &&
      params.portfolioPlan.accountId !== params.accountId
    ) {
      throw new Error("portfolio plan account does not match Alpaca execution account");
    }
  }
  const band = params.rebalanceBand ?? 0.05;
  if (!Number.isFinite(band) || band < 0 || band > 1) {
    throw new Error("rebalanceBand must be between 0 and 1");
  }
  const instruments = params.instruments.map((item) => item.toUpperCase());
  const dataIssues: string[] = [];
  const refusals: string[] = [];
  const executionFailures: FinanceDailyCycleReport["executionFailures"][number][] = [];
  let modelVetoCount = 0;
  const placed: { instrument: string; quantity: number; notional: number }[] = [];

  const adapter = createChinaReachableUsEodHistoryCollectionAdapter();
  const monthSeries = new Map<string, Bar[]>();
  const closes = new Map<string, number[]>();
  const lastBar = new Map<string, Bar>();
  // Resolved once, so the bars this run reads are filed into the same book the run then trades
  // against — a supply written to a second directory is invisible to every read that matters.
  const directory = params.directory ?? resolveFinanceStateDir().directory;
  const barsFiled: {
    instrument: string;
    barCount: number;
    newBarCount: number;
    appended: boolean;
  }[] = [];

  for (const instrument of instruments) {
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

      if (series.length < 400) {
        dataIssues.push(`${instrument}: only ${series.length} bars, need >= 400`);
        continue;
      }
      monthSeries.set(instrument, monthEnds(series));
      closes.set(
        instrument,
        series.slice(-FINANCE_DAILY_VOLATILITY_LOOKBACK_CLOSES).map((row) => row.close),
      );
      lastBar.set(instrument, series[series.length - 1]);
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
      params.venue !== "alpaca" ||
      !params.accountId ||
      accountBook.accountId !== params.accountId ||
      accountBook.venue !== "alpaca:paper" ||
      !Number.isFinite(accountBook.equity) ||
      accountBook.equity <= 0 ||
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
        position.quantity <= 0 ||
        !Number.isFinite(position.marketValue) ||
        position.marketValue < 0
      ) {
        throw new Error("invalid account-bound position");
      }
      symbols.add(position.instrument);
    }
    const reserve = accountBook.reconciliation?.uncertaintyReserve ?? 0;
    if (
      accountBook.reconciliation?.status === "blocked" ||
      !Number.isFinite(reserve) ||
      reserve < 0 ||
      reserve >= accountBook.equity
    ) {
      throw new Error("account reconciliation cannot support execution sizing");
    }
    equity = Math.min(equity, accountBook.equity - reserve);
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
        dataIssues.push(
          `${position.instrument}: mark write failed: ` +
            (error instanceof Error ? error.message : String(error)),
        );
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
    const raw: { instrument: string; signal: "hold" | "cash"; inverseVol: number; vol: number }[] =
      [];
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
      raw.push({ instrument, signal: totalReturn > 0 ? "hold" : "cash", inverseVol: 1 / vol, vol });
    }
    const inverseSum = raw
      .filter((r) => r.signal === "hold")
      .reduce((sum, r) => sum + r.inverseVol, 0);
    const coreInverseSum = raw.reduce((sum, r) => sum + r.inverseVol, 0);
    const targets = raw.map(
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
      evidenceReceiptId: `trend:${strategy.ruleId}:${signalAnchor}:${strategy.lookbackMonths}`,
      targets: targets.map((t) => ({
        instrument: t.instrument,
        weight: t.weight,
        stance: t.signal === "hold" ? "accumulate" : "reduce",
      })),
    });
  }
  const portfolio = params.portfolioPlan
    ? composeFinancePortfolioTargets(params.portfolioPlan, [
        ...candidates,
        ...params.portfolioPlan.candidates,
      ])
    : undefined;
  const targets: FinanceDailyCycleTarget[] = portfolio
    ? portfolio.targets.map((t) => ({
        instrument: t.instrument,
        weight: t.weight,
        signal: t.weight > 0 ? "hold" : "cash",
        annualisedVol:
          metadata.get(t.instrument)?.annualisedVol ??
          annualisedVol(closes.get(t.instrument) ?? []),
        lastBarDate: lastBar.get(t.instrument)?.date ?? "",
        close: lastBar.get(t.instrument)?.close ?? Number.NaN,
      }))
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
      const book = projectFinancePositions({
        receipts: receiptsForVenue(ledger.receipts, params.venue ?? "paper"),
        marks: ledger.marks,
      });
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
      Number.isFinite(price) && price > 0 ? (ledgerQuantity.get(instrument) ?? 0) * price : 0,
    );

  // Only the part OUTSIDE the band is traded, and never more than the declared cap.
  //
  // Trading the full delta would make a first build concentrate the whole book into one day and
  // blow the per-order cap (SPY alone wants ~21k of a 100k book). Trading the excess instead
  // means the book converges over a few sessions, which is both cap-safe and honest: a target
  // weight is a destination, not a single order.
  let drift: FinanceDailyCycleDrift[] = targets.map((target) => {
    const current = currentWeight.get(target.instrument) ?? 0;
    const delta = target.weight - current;
    const excess = blockedInstruments.has(target.instrument)
      ? 0
      : Math.max(0, Math.abs(delta) - band);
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
        : Number.POSITIVE_INFINITY;
    const notional = Number(Math.min(desiredNotional, caps.maxOrderNotional, headroom).toFixed(2));
    if (delta > 0 && desiredNotional >= 0.01 && headroom < 0.01) {
      refusals.push(
        `${target.instrument}: instrument exposure at declared cap; target remains unmet`,
      );
    }
    const action = notional <= 0 ? "none" : delta > 0 ? "buy" : "sell";
    return {
      instrument: target.instrument,
      target: Number(target.weight.toFixed(4)),
      current: Number(current.toFixed(4)),
      delta: Number(delta.toFixed(4)),
      action,
      notional,
    };
  });

  // Converge toward the approved allocation with scarce order slots: reduce
  // overweights before adding exposure, then address the largest target gap.
  // This is execution priority, not a new investment score. Every order still
  // passes the original review, fresh account/quote, and execution gates.
  let executionDrift = drift.toSorted(
    (a, b) =>
      Number(b.action === "sell") - Number(a.action === "sell") ||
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
  const potentialReviewCandidates =
    params.place === true && params.venue === "alpaca"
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
              strategySignal: target.signal,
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
            { instrument: candidate.instrument, assetClass: "us_equity", side: candidate.side },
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
    reasonCode:
      params.place === true && params.venue === "alpaca"
        ? "no_executable_candidates"
        : "not_alpaca_paper_placement",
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
      venue: "alpaca:paper",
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

  if (params.place === true) {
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
    for (const [executionIndex, item] of executionDrift.entries()) {
      if (item.action === "none") {
        continue;
      }
      const target = targets.find((row) => row.instrument === item.instrument);
      if (!target || !Number.isFinite(target.close) || target.close <= 0) {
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
      let executionQuote =
        params.venue === "alpaca"
          ? executionQuotesByInstrument.get(item.instrument)
          : params.executionQuotes?.get(item.instrument);
      if (params.venue === "alpaca") {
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
          if (
            !reviewedQuote ||
            !executionQuote ||
            executionQuote.referencePrice !== reviewedQuote.referencePrice ||
            executionQuote.bidPrice !== reviewedQuote.bidPrice ||
            executionQuote.askPrice !== reviewedQuote.askPrice ||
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
        params.venue === "alpaca" && executionQuote ? executionQuote.referencePrice : target.close;
      const referencePriceAt =
        params.venue === "alpaca" && executionQuote
          ? executionQuote.referencePriceAt
          : `${target.lastBarDate}T20:00:00.000Z`;
      if (!params.createSafetyContext) {
        refusals.push(
          `${item.instrument}: execution_safety_context_required: trusted controller facts unavailable`,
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
      const targetWeightAuthorization = financeExecutionTargetWeightAuthorizationSchema.parse({
        targetWeight: target.weight,
        driftBandFraction: band,
        maxOrderNotional: item.notional,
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
          assetClass: "us_equity",
          horizonDays: 30,
          invalidationPrice: solveInvalidationPrice(
            referencePrice,
            item.notional,
            equity,
            item.action,
          ),
          thesis:
            `Daily drift rebalance against frozen monthly target (anchor ${signalAnchor}). ` +
            `target=${item.target} current=${item.current} band=${band}.` +
            (params.venue === "alpaca" && executionQuote
              ? ` Execution quote source: ${executionQuote.sourceUrlOrArtifact}; feed=${executionQuote.feed ?? "caller-supplied"}; basis=${executionQuote.priceBasis ?? "reference"}; bid=${executionQuote.bidPrice ?? "unknown"}; ask=${executionQuote.askPrice ?? "unknown"}; risk reference, not a guaranteed fill.`
              : ""),
          invalidationCondition: "monthly signal flips to cash, or drift returns inside band",
        },
        market: {
          referencePrice,
          referencePriceAt,
        },
        equity,
        runAuthorizationId: params.runAuthorizationId,
        ...(researchLineage === undefined ? {} : { researchLineage }),
        targetWeightAuthorization,
        budget: {
          automation: "unattended",
          allowedInstruments: instruments,
          maxOrderNotional: caps.maxOrderNotional,
          maxInstrumentNotional: caps.maxInstrumentNotional,
          maxOrdersPerRun: caps.maxOrdersPerRun,
        },
        instruments,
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
      if (params.venue === "alpaca" && params.portfolioPlan) {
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
      const result = await attemptCycleOrder(() =>
        params.venue === "alpaca"
          ? runFinanceAlpacaOrder(shared)
          : runFinancePaperOrder({
              ...shared,
              ...(params.slippageBps === undefined ? {} : { slippageBps: params.slippageBps }),
            }),
      );
      if (!result.ok) {
        refusals.push(`${item.instrument}: ${result.refusals.join("; ")}`);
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
    ...(portfolio ? { portfolio } : {}),
    targets,
    drift,
    dataIssues,
    placed,
    refusals,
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
 * cycle, so collection errors are reported in `dataIssues` instead of being thrown.
 */
export async function refreshFinanceEodBarsAndMarks(params: {
  directory: string;
  asOf: string;
  instruments: readonly string[];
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
      for (const adapter of eodAdapters) {
        try {
          const rows = await adapter.collect(request, AbortSignal.timeout(60_000));
          const candidate = toOhlcvBatch(rows);
          if (candidate !== null) {
            batch = candidate;
            break;
          }
        } catch {
          // Try the existing regional source when the configured broker history feed is unavailable.
        }
      }
      if (batch === null) {
        dataIssues.push(`${instrument}: no complete OHLC row from configured EOD sources`);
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
    const book = await readFinancePositionLedger(directory);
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
        dataIssues.push(
          `${position.instrument}: mark write failed: ` +
            (error instanceof Error ? error.message : String(error)),
        );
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
