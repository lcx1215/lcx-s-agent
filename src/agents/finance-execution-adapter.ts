import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
/**
 * Declared execution adapter seam for `finance_live_execution_waterflow`.
 *
 * The canonical ontology already declares this chain:
 *
 *   execution_intent -> explicit_run_authorization -> declared_execution_adapter
 *                    -> order_placement -> execution_receipt
 *
 * with the filters `explicit_run_authorization_required`,
 * `declared_execution_adapter_required`, `risk_budget_required` and
 * `execution_receipt_required` (`lcx-flow-graph.ts`). This module implements the last
 * three nodes; `finance-decision-policy.ts` owns the mode/authority decision that
 * precedes them.
 *
 * Three boundaries hold by construction:
 *
 * 1. This module never reads a credential, a key, a wallet, or an account balance, and
 *    never opens a network connection. Credentials, funding and account binding stay a
 *    separate authority owned by the caller's adapter.
 * 2. It never invents a price. `referencePrice` must carry its own timestamp, and a paper
 *    fill is reported as a stated assumption (`venueRef: "paper"`), not as an observation.
 * 3. An empty risk-budget allowlist allows nothing, so the default budget fails closed.
 *
 * A real venue adapter implements the same `FinanceExecutionAdapter` contract. This module
 * deliberately ships only the paper adapter so that "capability exists" is never claimed
 * from "a seam exists".
 */
import type { LcxOntologyFinanceExecutionAuthority } from "../shared/lcx-ontology.js";
import type { FinanceDecisionMode } from "./finance-decision-policy.js";
import {
  withFinanceExecutionSafety,
  type FinanceExecutionSafetyContext,
  type FinanceExecutionSafetyFailure,
  type FinanceExecutionSafetyFacts,
} from "./finance-execution-safety.js";
import { latestFinancePaperEconomicsPromotion } from "./finance-paper-promotion.js";
import {
  financeAllocationLifetimeFields,
  refineFinanceAllocationLifetime,
} from "./finance-portfolio-composition.js";
import { resolveFinanceStateDir } from "./finance-state-dir.js";
import type { UsEquityPriceNormalizationProvenance } from "./finance-us-equity-price-normalization.js";
import { isLiveVenue, venueBroker } from "./finance-venue.js";

export { isLiveVenue };

export const FINANCE_EXECUTION_RECEIPT_SCHEMA = "lcx_finance_execution_receipt_v1" as const;

export type FinanceOrderSide = "buy" | "sell";
export type FinanceOrderType = "market" | "limit";

export const FINANCE_DECISION_REFERENCE_SOURCES = [
  "daily_cycle_candidate",
  "intraday_signal",
  "research_receipt",
  "account_position_maintenance",
  /**
   * A decision the agent reached outside the named pipelines. The list had no value for
   * this case, so an agent-originated order could only be filed under a source it did not
   * come from, or drop its lineage entirely. A wrong label is worse than an honest one.
   */
  "agent_discretion",
] as const;

/** A durable pointer back to the decision evidence that originated an order. */
export type FinanceDecisionReference = Readonly<{
  source: (typeof FINANCE_DECISION_REFERENCE_SOURCES)[number];
  id: string;
}>;

/** Audit-only lineage from a research allocation to the target that produced this order. */
export const financeExecutionResearchLineageSchema = z
  .object({
    portfolioPlan: z
      .object({
        asOf: z.string().datetime(),
        ...financeAllocationLifetimeFields,
        accountId: z.string().min(1),
        venue: z.enum(["paper", "alpaca", "moomoo"]),
        provenance: z
          .object({
            kind: z.literal("finance_research_allocation"),
            receiptId: z.string().min(1),
            evidenceIds: z.array(z.string().min(1)).min(1),
          })
          .strict()
          .optional(),
      })
      .strict()
      .superRefine(refineFinanceAllocationLifetime),
    targetWeight: z.number().finite().min(0).max(1),
    contributions: z
      .array(
        z
          .object({
            strategyId: z.string().min(1),
            evidenceReceiptId: z.string().min(1),
            stance: z.enum(["accumulate", "reduce", "neutral"]),
            sleeveWeight: z.number().finite().min(0).max(1),
            accountWeight: z.number().finite().min(0).max(1),
            evidenceIds: z.array(z.string().min(1)).min(1).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();
export type FinanceExecutionResearchLineage = z.infer<typeof financeExecutionResearchLineageSchema>;

/** Controller-issued rebalance boundary, rechecked against fresh locked account facts. */
export const financeExecutionTargetWeightAuthorizationSchema = z
  .object({
    targetWeight: z.number().finite().min(0).max(1),
    driftBandFraction: z.number().finite().min(0).max(1),
    maxOrderNotional: z.number().finite().nonnegative(),
  })
  .strict();
export type FinanceExecutionTargetWeightAuthorization = z.infer<
  typeof financeExecutionTargetWeightAuthorizationSchema
>;

/** The `execution_intent` node. Every field is required: an order path is never inferred. */
/** US trading session a moomoo order is allowed to fill in (moomoo OpenAPI `Session`). */
export type MoomooTradingSession = "rth" | "eth" | "overnight" | "all";

export type FinanceExecutionIntent = Readonly<{
  intentId: string;
  /** Points to the upstream candidate/signal record; it is not a strategy-performance claim. */
  decisionRef?: FinanceDecisionReference;
  /** Non-authorizing provenance only; the controller supplies it, never model JSON. */
  researchLineage?: FinanceExecutionResearchLineage;
  /** Controller-only capital boundary; never supplied by model output. */
  targetWeightAuthorization?: FinanceExecutionTargetWeightAuthorization;
  instrument: string;
  /** Explicit US trading session for 23/5 orders; absent keeps RTH-only venue behavior. */
  session?: MoomooTradingSession;
  side: FinanceOrderSide;
  /**
   * Explicit open/close intent. Absent keeps the legacy long-only semantics: a sell
   * reduces a long and may not cross zero. `"open"` on a sell is the only way to open a
   * short, and `"close"` on a buy is the only way to cover one.
   */
  positionEffect?: "open" | "close";
  orderType: FinanceOrderType;
  quantity: number;
  /** Required by `limit` and rejected by `market`; a silent default would change the order. */
  limitPrice?: number;
  /**
   * Protective stop to attach at the venue.
   *
   * Without it, a position sized from a stop distance has no protection: the
   * stop exists only as a number used for arithmetic and as a boolean that
   * satisfies the mandate gate. Sizing from a stop and then placing an order
   * with none is worse than not asking for one, because it looks controlled.
   */
  stopPrice?: number;
  /** Deterministic, non-authorizing source/normalized price provenance. */
  priceNormalization?: UsEquityPriceNormalizationProvenance;
  /**
   * Explicit limit price for a crypto stop-limit protection order.
   *
   * Alpaca crypto has no OTO order class. A protected crypto entry therefore submits a
   * separate sell `stop_limit` after the entry is confirmed filled; this field is required
   * for that path so the adapter never invents a slippage boundary.
   */
  protectionLimitPrice?: number;
  /** Last observed price used for the notional checks. */
  referencePrice: number;
  /** ISO datetime the reference price belongs to. "Now" is never assumed. */
  referencePriceAt: string;
  /** The explicit run authorization that admitted this run. Empty means unauthorized. */
  runAuthorizationId: string;
  rationale: string;
}>;

/**
 * The explicit "any instrument" token for an instrument allowlist.
 *
 * An allowlist stays an allowlist and both checks below stay in force; this token only says
 * the list does not narrow by instrument. Naming it is deliberate: an **empty** list still
 * refuses everything, so a budget that is misconfigured to empty can never widen itself into
 * "allow all". Openness has to be written down, which is the opposite of an implicit default.
 */
export const FINANCE_RISK_BUDGET_ANY_INSTRUMENT = "*" as const;

/**
 * Whether a human is watching the run.
 *
 * This is the one fact about a run that only the caller can know and the ledger cannot infer.
 * It decides whether the caps below are optional or mandatory, so it is a required field: a
 * caller that forgets to say gets a compile error, not a silent run with no ceiling.
 *
 * - `attended` — someone is watching and can stop it. The caps stay opt-in narrowing.
 * - `unattended` — a scheduled or autonomous run with nobody to intervene. **Every cap must be
 *   declared.** See `missingUnattendedCaps`.
 */
export const FINANCE_RISK_AUTOMATIONS = ["attended", "unattended"] as const;

export type FinanceRiskAutomation = (typeof FINANCE_RISK_AUTOMATIONS)[number];

/** The caps an `unattended` budget must declare, in the order they are reported. */
export const FINANCE_RISK_UNATTENDED_REQUIRED_CAPS = [
  "maxOrderNotional",
  "maxInstrumentNotional",
  "maxOrdersPerRun",
] as const;

export type FinanceRiskCapKey = (typeof FINANCE_RISK_UNATTENDED_REQUIRED_CAPS)[number];

/**
 * Refusal code per missing cap. A literal map rather than a runtime transformation of the key:
 * the codes are part of the contract a caller asserts on, so they must be greppable.
 */
export const UNATTENDED_CAP_REFUSAL_CODES: Record<FinanceRiskCapKey, string> = {
  maxOrderNotional: "risk_budget_unattended_requires_max_order_notional",
  maxInstrumentNotional: "risk_budget_unattended_requires_max_instrument_notional",
  maxOrdersPerRun: "risk_budget_unattended_requires_max_orders_per_run",
};

export type FinanceRiskBudget = Readonly<{
  /** Required: only the caller knows whether anyone is watching. See `FinanceRiskAutomation`. */
  automation: FinanceRiskAutomation;
  /**
   * Optional caps. Omitting one leaves that dimension uncapped; declare it to narrow. Each cap
   * is still enforced whenever it is present, so a run that states a limit cannot exceed it.
   *
   * These were previously required fields carrying defaults, which meant every run was bounded
   * by a number the caller never chose and could only discover by reading this file. The caps
   * are now opt-in narrowing rather than imposed defaults: declaring one is what creates the
   * boundary. Nothing else about the checks changed.
   *
   * The one exception is `automation: "unattended"`, where an undeclared cap is refused. That
   * is not an imposed default — it is the caller's own choice to run unattended, and choosing
   * to run unattended while declining to name a boundary is declining to have one.
   */
  maxOrderNotional?: number;
  maxInstrumentNotional?: number;
  maxOrdersPerRun?: number;
  /**
   * Instruments this budget admits. The default is open via
   * `FINANCE_RISK_BUDGET_ANY_INSTRUMENT`; pass an explicit list to narrow. An empty list
   * still admits nothing.
   */
  allowedInstruments: readonly string[];
}>;

/**
 * The default budget is for an **attended** run: someone is watching, so the caps stay opt-in.
 *
 * An unattended run must not reuse this object. It has to be built explicitly with
 * `automation: "unattended"` and every cap, which is deliberate friction — going unattended
 * should be an act someone performs on purpose, not a default they inherit.
 */
export const DEFAULT_FINANCE_RISK_BUDGET: FinanceRiskBudget = Object.freeze({
  automation: "attended",
  allowedInstruments: Object.freeze([FINANCE_RISK_BUDGET_ANY_INSTRUMENT] as const),
});

export type FinanceExecutionFill = Readonly<{
  filledQuantity: number;
  fillPrice: number;
  filledAt: string;
  /** Adapter-declared provenance. A paper fill must never read as a market observation. */
  venueRef: string;
  /** Explicit stable venue identity, only after terminal status is observed. */
  terminalOrderIdentity?: Readonly<{ orderId: string; terminal: true }>;
  /** Venue identity for an independently submitted protective order, when one was requested. */
  protectionOrder?: FinanceExecutionProtection;
}>;

export type FinanceExecutionProtection = Readonly<{
  orderId: string;
  clientOrderId: string;
  side: "sell";
  orderType: "stop" | "stop_limit";
  quantity: number;
  /**
   * `gtc` is the overnight default. `day` is what a venue that refuses multi-day validity
   * (moomoo simulation) actually accepted; the next cycle re-arms it rather than pretending
   * the position is protected overnight.
   */
  timeInForce: "gtc" | "day";
  stopPrice: number;
  /** Required for a stop-limit; a stop-market order has no limit price. */
  limitPrice?: number;
  status: string;
  venueRef: string;
}>;

export type FinanceExecutionAdapter = Readonly<{
  id: string;
  venue: string;
  /** Honest declaration of the order path. `paper` touches no venue and no credential. */
  kind: "paper" | "venue";
  /** Order types this adapter actually accepts. Declared, never inferred from the intent. */
  orderTypes: readonly FinanceOrderType[];
  /** Instruments this adapter accepts. Empty accepts nothing. */
  instruments: readonly string[];
  /** Credentials, funding and account binding are a separate authority, never read here. */
  credentialsAuthority: "external";
  supportsProtectedReduction?: boolean;
  execute: (
    intent: FinanceExecutionIntent,
    signal: AbortSignal,
    facts?: FinanceExecutionSafetyFacts,
  ) => Promise<FinanceExecutionFill>;
}>;

export type FinanceExecutionReceipt = Readonly<{
  schemaVersion: typeof FINANCE_EXECUTION_RECEIPT_SCHEMA;
  receiptId: string;
  /** Absent only on legacy receipts; never infer account membership from venue alone. */
  accountId?: string;
  intentId: string;
  /** Optional for legacy/manual intents; never infer missing decision lineage from an instrument. */
  decisionRef?: FinanceDecisionReference;
  /** Optional for legacy receipts; records research ancestry without granting order authority. */
  researchLineage?: FinanceExecutionResearchLineage;
  /** Present on controller target-rebalance orders and persisted for audit. */
  targetWeightAuthorization?: FinanceExecutionTargetWeightAuthorization;
  runAuthorizationId: string;
  adapterId: string;
  adapterKind: FinanceExecutionAdapter["kind"];
  venue: string;
  instrument: string;
  side: FinanceOrderSide;
  orderType: FinanceOrderType;
  quantity: number;
  limitPrice?: number;
  referencePrice: number;
  referencePriceAt: string;
  /** Computed from the reference price, never from the fill price. */
  notional: number;
  fill: FinanceExecutionFill;
  /** Naming the adapter is what authorized the path; the mode alone grants nothing. */
  executionAuthority: LcxOntologyFinanceExecutionAuthority;
  recordedAt: string;
}>;

export type FinanceOrderPlacementRequest = Readonly<{
  /** Controller-issued only. Missing context always refuses, including internal paper. */
  safetyContext?: FinanceExecutionSafetyContext;
  /** Must be `live_execution`; every other mode is refused before any adapter is called. */
  mode: FinanceDecisionMode;
  intent: FinanceExecutionIntent;
  budget: FinanceRiskBudget;
  adapters: readonly FinanceExecutionAdapter[];
  executionAdapterId: string;
  /** Notional already committed to this instrument in the current run. */
  committedInstrumentNotional: number;
  ordersPlacedThisRun: number;
  recordedAt?: string;
  signal?: AbortSignal;
}>;

export type FinanceOrderPlacementResult = Readonly<{
  status: "placed" | "refused";
  refusalReasons: readonly string[];
  safetyFailure?: FinanceExecutionSafetyFailure;
  receipt?: FinanceExecutionReceipt;
}>;

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function normalizeInstrument(instrument: string): string {
  return instrument.trim().toUpperCase();
}

function isFinanceDecisionReference(value: unknown): value is FinanceDecisionReference {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const reference = value as Record<string, unknown>;
  return (
    Object.keys(reference).toSorted().join(",") === "id,source" &&
    typeof reference.id === "string" &&
    reference.id.trim().length > 0 &&
    typeof reference.source === "string" &&
    FINANCE_DECISION_REFERENCE_SOURCES.some((source) => source === reference.source)
  );
}

/**
 * An allowlist admits an instrument when it names it, or when it names the explicit
 * any-instrument token. An empty list admits nothing: the narrowing path is never a widening.
 */
function admitsInstrument(allowlist: readonly string[], instrument: string): boolean {
  const declared = new Set(allowlist.map(normalizeInstrument));
  return (
    declared.has(FINANCE_RISK_BUDGET_ANY_INSTRUMENT) ||
    declared.has(normalizeInstrument(instrument))
  );
}

/**
 * Which caps an `unattended` budget still owes, in declaration order.
 *
 * Pure and separately exported so an operator entry can say *which* number is missing instead
 * of making the caller read the refusal code backward. An `attended` budget owes nothing: the
 * caps are opt-in narrowing there, and imposing them would be refusing a run over a limit
 * nobody asked for.
 */
export function missingUnattendedCaps(budget: FinanceRiskBudget): readonly FinanceRiskCapKey[] {
  if (budget.automation !== "unattended") {
    return [];
  }
  const present: Record<FinanceRiskCapKey, boolean> = {
    maxOrderNotional: isPositiveFinite(budget.maxOrderNotional),
    maxInstrumentNotional: isPositiveFinite(budget.maxInstrumentNotional),
    maxOrdersPerRun: isPositiveFinite(budget.maxOrdersPerRun),
  };
  return FINANCE_RISK_UNATTENDED_REQUIRED_CAPS.filter((key) => !present[key]);
}

/**
 * `isLiveVenue` is defined once in `finance-venue.ts` and re-exported here so the
 * execution gate and every other venue-aware layer share one classification. A
 * paper venue (`paper`, `alpaca:paper`, `moomoo:paper`, …) is never gated by the
 * live-execution arm switch; only real-money venues are.
 */

/**
 * Refusals are named codes and the list is ordered, so a caller can assert on the first
 * cause instead of parsing prose. Nothing is executed until every check has passed.
 */
function collectRefusalReasons(request: FinanceOrderPlacementRequest): string[] {
  const reasons: string[] = [];
  const { intent, budget } = request;

  if (request.mode !== "live_execution") {
    reasons.push("finance_execution_requires_live_execution_mode");
  }
  if (intent.side !== "buy" && intent.side !== "sell") {
    reasons.push("execution_intent_side_invalid");
  }
  if (intent.orderType !== "market" && intent.orderType !== "limit") {
    reasons.push("execution_intent_order_type_invalid");
  }
  if (budget.automation !== "attended" && budget.automation !== "unattended") {
    reasons.push("risk_budget_automation_invalid");
  }
  for (const [key, code] of [
    ["maxOrderNotional", "risk_budget_max_order_notional_invalid"],
    ["maxInstrumentNotional", "risk_budget_max_instrument_notional_invalid"],
    ["maxOrdersPerRun", "risk_budget_max_orders_per_run_invalid"],
  ] as const) {
    const cap = budget[key];
    if (
      cap !== undefined &&
      (!isPositiveFinite(cap) || (key === "maxOrdersPerRun" && !Number.isSafeInteger(cap)))
    ) {
      reasons.push(code);
    }
  }
  if (intent.runAuthorizationId.trim().length === 0) {
    reasons.push("explicit_run_authorization_required");
  }

  const adapter = request.adapters.find((item) => item.id === request.executionAdapterId);
  if (adapter === undefined) {
    reasons.push("declared_execution_adapter_required");
  }

  // T3 — environment-level arming gate for real-money venues. No live (real-money) venue may
  // execute unless the deployment has explicitly set LCX_FINANCE_LIVE_EXECUTION=1. Paper trading
  // is untouched, so the existing alpaca:paper simulation path keeps working. This is the single
  // hard switch that must exist before any live venue (e.g. moomoo:live) can be registered.
  const liveExecutionArmed = process.env.LCX_FINANCE_LIVE_EXECUTION === "1";
  if (adapter !== undefined && isLiveVenue(adapter.venue)) {
    if (!liveExecutionArmed) {
      reasons.push("live_execution_disabled_arm_first");
    }
    // T4 — evidence gate. The arm switch alone used to be enough to reach real
    // money: an operator could arm a venue that had never traded a single paper
    // session. A live venue now also needs a recorded trade-economics promotion
    // (paper earned money after costs, over enough sessions, inside drawdown).
    // Legacy forecast-direction records are `executionEligible: false` and are
    // deliberately not consulted here.
    const promotion = latestFinancePaperEconomicsPromotion(resolveFinanceStateDir().directory);
    // The promotion carries a venue: it must be the *same broker's* paper book.
    // Without this check any paper promotion (e.g. alpaca:paper) admitted any
    // live venue (e.g. moomoo:live) — a cross-broker privilege escalation.
    if (promotion === null || venueBroker(promotion.venue) !== venueBroker(adapter.venue)) {
      reasons.push("live_execution_requires_paper_economics_promotion");
    }
  }

  if (intent.intentId.trim().length === 0) {
    reasons.push("execution_intent_id_required");
  }
  if (intent.decisionRef !== undefined && !isFinanceDecisionReference(intent.decisionRef)) {
    reasons.push("execution_intent_decision_reference_invalid");
  }
  const researchLineage =
    intent.researchLineage === undefined
      ? undefined
      : financeExecutionResearchLineageSchema.safeParse(intent.researchLineage);
  if (researchLineage !== undefined && !researchLineage.success) {
    reasons.push("execution_intent_research_lineage_invalid");
  }
  const targetWeightAuthorization =
    intent.targetWeightAuthorization === undefined
      ? undefined
      : financeExecutionTargetWeightAuthorizationSchema.safeParse(intent.targetWeightAuthorization);
  if (targetWeightAuthorization !== undefined && !targetWeightAuthorization.success) {
    reasons.push("execution_intent_target_weight_authorization_invalid");
  }
  if (
    researchLineage?.success &&
    targetWeightAuthorization?.success &&
    researchLineage.data.targetWeight !== targetWeightAuthorization.data.targetWeight
  ) {
    reasons.push("execution_intent_target_weight_lineage_mismatch");
  }
  if (intent.rationale.trim().length === 0) {
    reasons.push("execution_intent_rationale_required");
  }
  if (normalizeInstrument(intent.instrument).length === 0) {
    reasons.push("execution_intent_instrument_required");
  }

  // Narrow, precise guard: a listed OCC option has no execution adapter wired anywhere in the
  // system, so no adapter (including a paper adapter declaring `["*"]`) may place it. This is the
  // one instrument class that is unconditionally unplaceable. Broader class checks are deliberately
  // avoided here: the paper adapter declares `["*"]` and the paper path intentionally places
  // crypto/forex symbols (BTC/USD, EUR/USD), so refusing by instrument class would break legitimate
  // paper orders. The research-candidate path is guarded separately by
  // `filterResearchCandidatesForVenue`, which the daily cycle re-runs internally (defense-in-depth)
  // before compose.
  if (/^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(normalizeInstrument(intent.instrument))) {
    reasons.push("execution_instrument_occ_option_unsupported");
  }
  if (!isPositiveFinite(intent.quantity)) {
    reasons.push("execution_intent_quantity_must_be_positive");
  }
  if (!isPositiveFinite(intent.referencePrice)) {
    reasons.push("execution_intent_reference_price_required");
  }
  if (intent.referencePriceAt.trim().length === 0) {
    reasons.push("execution_intent_reference_price_timestamp_required");
  }
  if (intent.orderType === "limit" && !isPositiveFinite(intent.limitPrice)) {
    reasons.push("execution_intent_limit_price_required");
  }
  if (intent.orderType === "market" && intent.limitPrice !== undefined) {
    reasons.push("execution_intent_limit_price_forbidden_for_market_order");
  }

  // `stopPrice` was the one number on the intent this boundary never looked at, even though the
  // intent type documents why it matters: "Sizing from a stop and then placing an order with none is
  // worse than not asking for one, because it looks controlled." Measured at a reference price of
  // 100, a buy whose stop sat at 120, at 100, at 0 and at NaN all placed. `placeFinanceOrder` is
  // exported and takes a plain object, so this is reachable without `compileExecutionIntent`, which
  // is the only other place that knows what a stop is for.
  if (intent.stopPrice !== undefined) {
    if (!isPositiveFinite(intent.stopPrice)) {
      reasons.push("execution_intent_stop_price_must_be_positive");
    } else if (
      isPositiveFinite(intent.referencePrice) &&
      (intent.side === "buy"
        ? intent.stopPrice >= intent.referencePrice
        : intent.stopPrice <= intent.referencePrice)
    ) {
      reasons.push("execution_intent_stop_price_on_wrong_side");
    }
  }

  if (intent.protectionLimitPrice !== undefined) {
    if (!isPositiveFinite(intent.protectionLimitPrice)) {
      reasons.push("execution_intent_protection_limit_price_must_be_positive");
    }
    if (intent.stopPrice === undefined) {
      reasons.push("execution_intent_protection_limit_requires_stop_price");
    } else if (
      isPositiveFinite(intent.stopPrice) &&
      isPositiveFinite(intent.protectionLimitPrice) &&
      intent.protectionLimitPrice > intent.stopPrice
    ) {
      reasons.push("execution_intent_protection_limit_price_above_stop");
    }
    if (intent.side !== "buy") {
      reasons.push("execution_intent_protection_limit_forbidden_for_sell");
    }
  }

  if (adapter !== undefined) {
    if (!adapter.orderTypes.includes(intent.orderType)) {
      reasons.push("declared_adapter_order_type_unsupported");
    }
    if (!admitsInstrument(adapter.instruments, intent.instrument)) {
      reasons.push("declared_adapter_instrument_unsupported");
    }
  }

  // The risk budget is checked even when earlier checks failed, so one run reports every
  // boundary it would have crossed rather than only the first.
  //
  // An undeclared cap is not a boundary. The three comparisons below are guarded by
  // `isPositiveFinite`, so a cap that is absent imposes nothing while a declared one is still
  // enforced in full. The former "cap must be declared" checks are deliberately gone: they
  // refused a run over a limit the caller never asked for, which is the opposite of a risk
  // control — a control has to be something someone chose.
  // An unattended run owes a declared ceiling on every dimension. Reported per cap rather than
  // as one code so a caller can fix all of them in one pass instead of playing whack-a-mole.
  for (const cap of missingUnattendedCaps(budget)) {
    reasons.push(UNATTENDED_CAP_REFUSAL_CODES[cap]);
  }

  // The caps are guarded by `isPositiveFinite`, so an absent one imposes nothing. The two counters
  // that *feed* them were not guarded at all, and a negative counter widens the cap it is meant to
  // consume. Measured with a 1000 cap and a 500 order: `committedInstrumentNotional: 900` was
  // refused as `risk_budget_instrument_notional_exceeded` while `-1e9` placed, and
  // `ordersPlacedThisRun: 1` was refused as `risk_budget_order_count_exceeded` while `-100` placed.
  // A counter comes from the caller, so a buggy one (uninitialised, or derived by subtraction) is
  // the realistic path, and "the narrowing path is never a widening" has to hold for it too.
  if (
    !Number.isFinite(request.committedInstrumentNotional) ||
    request.committedInstrumentNotional < 0
  ) {
    reasons.push("committed_instrument_notional_must_be_non_negative");
  }
  if (!Number.isFinite(request.ordersPlacedThisRun) || request.ordersPlacedThisRun < 0) {
    reasons.push("orders_placed_this_run_must_be_non_negative");
  }

  if (!admitsInstrument(budget.allowedInstruments, intent.instrument)) {
    reasons.push("risk_budget_instrument_not_allowed");
  }
  if (
    isPositiveFinite(intent.referencePrice) &&
    isPositiveFinite(intent.quantity) &&
    isPositiveFinite(budget.maxOrderNotional) &&
    intent.referencePrice * intent.quantity > budget.maxOrderNotional
  ) {
    reasons.push("risk_budget_order_notional_exceeded");
  }
  if (
    isPositiveFinite(intent.referencePrice) &&
    isPositiveFinite(intent.quantity) &&
    isPositiveFinite(budget.maxInstrumentNotional) &&
    request.committedInstrumentNotional + intent.referencePrice * intent.quantity >
      budget.maxInstrumentNotional
  ) {
    reasons.push("risk_budget_instrument_notional_exceeded");
  }
  if (
    isPositiveFinite(budget.maxOrdersPerRun) &&
    request.ordersPlacedThisRun + 1 > budget.maxOrdersPerRun
  ) {
    reasons.push("risk_budget_order_count_exceeded");
  }

  return reasons;
}

/** One deterministic constructor for normal completion and durable confirmed-claim recovery. */
export function buildFinanceExecutionReceipt(params: {
  intent: FinanceExecutionIntent;
  adapter: Pick<FinanceExecutionAdapter, "id" | "venue" | "kind">;
  fill: FinanceExecutionFill;
  recordedAt: string;
  accountId?: string;
  /** Recovery of already persisted receipts only; never selected by placement. */
  identityVersion?: "legacy" | "account-v1";
}): FinanceExecutionReceipt {
  const { intent, adapter, fill, recordedAt: recordedAtInput, accountId } = params;
  const notional = intent.referencePrice * intent.quantity;
  const recordedAt = recordedAtInput;
  const legacyIdentity = accountId === undefined || params.identityVersion === "legacy";
  const receiptId = `exec-${createHash("sha256")
    .update(
      !legacyIdentity
        ? JSON.stringify(
            adapter.kind === "venue" && fill.terminalOrderIdentity?.terminal
              ? [accountId, adapter.id, adapter.venue, fill.terminalOrderIdentity.orderId]
              : [
                  accountId,
                  adapter.id,
                  adapter.venue,
                  intent.runAuthorizationId,
                  intent.intentId,
                  intent.instrument,
                  intent.side,
                  intent.quantity,
                  recordedAt,
                ],
          )
        : adapter.kind === "venue" && fill.terminalOrderIdentity?.terminal === true
          ? JSON.stringify([adapter.id, adapter.venue, fill.terminalOrderIdentity.orderId])
          : [
              intent.intentId,
              intent.instrument,
              intent.side,
              String(intent.quantity),
              recordedAt,
            ].join("|"),
    )
    .digest("hex")
    .slice(0, 24)}`;

  return Object.freeze({
    schemaVersion: FINANCE_EXECUTION_RECEIPT_SCHEMA,
    receiptId,
    ...(accountId === undefined ? {} : { accountId }),
    intentId: intent.intentId,
    ...(intent.decisionRef === undefined ? {} : { decisionRef: intent.decisionRef }),
    ...(intent.researchLineage === undefined ? {} : { researchLineage: intent.researchLineage }),
    ...(intent.targetWeightAuthorization === undefined
      ? {}
      : { targetWeightAuthorization: intent.targetWeightAuthorization }),
    runAuthorizationId: intent.runAuthorizationId,
    adapterId: adapter.id,
    adapterKind: adapter.kind,
    venue: adapter.venue,
    instrument: normalizeInstrument(intent.instrument),
    side: intent.side,
    orderType: intent.orderType,
    quantity: intent.quantity,
    ...(intent.limitPrice === undefined ? {} : { limitPrice: intent.limitPrice }),
    referencePrice: intent.referencePrice,
    referencePriceAt: intent.referencePriceAt,
    notional,
    fill,
    executionAuthority: "declared_execution_adapter_required",
    recordedAt,
  });
}

/** Detached diagnostic observations of original handoffs; never dispatch or execution authority. */
export type FinanceExecutionObservation = Readonly<{
  node:
    | "execution_intent"
    | "explicit_run_authorization"
    | "declared_execution_adapter"
    | "order_placement"
    | "execution_receipt"
    | "position_ledger";
  input?: unknown;
  output?: unknown;
  status?: "refused";
  reason?: string;
}>;
export type FinanceExecutionObserver = (observation: FinanceExecutionObservation) => void;

export function observeFinanceExecution(
  observer: FinanceExecutionObserver | undefined,
  observation: FinanceExecutionObservation,
): void {
  if (!observer) {
    return;
  }
  try {
    observer(structuredClone(observation));
  } catch {
    // A diagnostic sink cannot change the native gate, settlement, or ledger result.
  }
}

/**
 * Place one order through a declared adapter, or refuse with named reasons.
 *
 * The adapter is resolved from the caller's own list, so this module never hardcodes an
 * order path and a venue adapter can replace the paper one without touching this code.
 */
export async function placeFinanceOrder(
  request: FinanceOrderPlacementRequest,
  observer?: FinanceExecutionObserver,
): Promise<FinanceOrderPlacementResult> {
  // Keep the capability object identity, but snapshot all model/caller mutable trade data
  // before any await; checks, execution and receipt must describe one intent.
  request = {
    ...request,
    intent: Object.freeze(structuredClone(request.intent)),
    budget: Object.freeze(structuredClone(request.budget)),
    adapters: request.adapters.map((adapter) => {
      const snapshot = {
        ...adapter,
        instruments: Object.freeze([...adapter.instruments]),
        orderTypes: Object.freeze([...adapter.orderTypes]),
      };
      snapshot.execute = adapter.execute.bind(snapshot);
      return Object.freeze(snapshot);
    }),
  };
  observeFinanceExecution(observer, { node: "execution_intent", output: request.intent });
  const refusalReasons = collectRefusalReasons(request);
  observeFinanceExecution(observer, {
    node: "explicit_run_authorization",
    input: request.intent,
    ...(refusalReasons.length
      ? { status: "refused", reason: refusalReasons.join("; ") }
      : { output: request.intent }),
  });
  if (refusalReasons.length > 0) {
    return Object.freeze({
      status: "refused" as const,
      refusalReasons: Object.freeze(refusalReasons),
    });
  }

  const adapter = request.adapters.find((item) => item.id === request.executionAdapterId);
  if (adapter === undefined) {
    // Unreachable: the check above already pushed a refusal. Kept so the type narrows.
    return Object.freeze({
      status: "refused" as const,
      refusalReasons: Object.freeze(["declared_execution_adapter_required"]),
    });
  }

  const { intent } = request;
  observeFinanceExecution(observer, {
    node: "declared_execution_adapter",
    input: intent,
    output: intent,
  });
  let receiptInput: FinanceExecutionFill | undefined;
  let settled = false;
  const safety = await withFinanceExecutionSafety({
    context: request.safetyContext,
    intent,
    budget: request.budget,
    adapterId: adapter.id,
    venue: adapter.venue,
    adapterKind: adapter.kind,
    supportsProtectedReduction: adapter.supportsProtectedReduction,
    signal: request.signal,
    recordedAt: request.recordedAt,
    buildReceipt: (fill, recordedAt, accountId) => {
      if (observer) {
        receiptInput = structuredClone(fill);
      }
      return buildFinanceExecutionReceipt({ intent, adapter, fill, recordedAt, accountId });
    },
    execute: observer
      ? async (signal, facts) => {
          observeFinanceExecution(observer, { node: "order_placement", input: intent });
          const fill = await adapter.execute(intent, signal, facts);
          if (!settled && !signal.aborted) {
            observeFinanceExecution(observer, { node: "order_placement", output: fill });
          }
          return fill;
        }
      : (signal, facts) => adapter.execute(intent, signal, facts),
  });
  settled = true;
  if (!safety.ok) {
    observeFinanceExecution(observer, {
      node: receiptInput === undefined ? "order_placement" : "execution_receipt",
      input: receiptInput ?? intent,
      status: "refused",
      reason: safety.reasons.join("; "),
    });
    return Object.freeze({
      status: "refused" as const,
      refusalReasons: Object.freeze(safety.reasons),
      ...(safety.failure ? { safetyFailure: safety.failure } : {}),
    });
  }
  observeFinanceExecution(observer, {
    node: "execution_receipt",
    input: receiptInput,
    output: safety.receipt,
  });
  return Object.freeze({
    status: "placed" as const,
    refusalReasons: Object.freeze([] as const),
    receipt: safety.receipt,
  });
}

/**
 * The only adapter shipped here. It records a simulated fill at the intent's own reference
 * price plus a declared slippage, and labels it `venueRef: "paper"` so no downstream
 * consumer can mistake it for a market observation.
 */
export function createPaperExecutionAdapter(options: {
  id?: string;
  instruments: readonly string[];
  orderTypes?: readonly FinanceOrderType[];
  /** Declared assumption, in basis points. 0 means "assume a perfect fill". */
  slippageBps?: number;
}): FinanceExecutionAdapter {
  const id = options.id?.trim() || "paper";
  const slippageBps = options.slippageBps ?? 0;
  const orderTypes = options.orderTypes ?? (["market", "limit"] as const);
  return Object.freeze({
    id,
    venue: "paper",
    kind: "paper" as const,
    orderTypes: Object.freeze([...orderTypes]),
    instruments: Object.freeze(options.instruments.map(normalizeInstrument)),
    credentialsAuthority: "external" as const,
    execute: async (intent: FinanceExecutionIntent): Promise<FinanceExecutionFill> => {
      const slippage = intent.referencePrice * (slippageBps / 10_000);
      const direction = intent.side === "buy" ? 1 : -1;
      let fillPrice = intent.referencePrice + direction * slippage;
      if (intent.orderType === "limit" && intent.limitPrice !== undefined) {
        // A limit order never fills worse than its limit, in either direction.
        fillPrice =
          intent.side === "buy"
            ? Math.min(fillPrice, intent.limitPrice)
            : Math.max(fillPrice, intent.limitPrice);
      }
      return Object.freeze({
        filledQuantity: intent.quantity,
        fillPrice: Number(fillPrice.toFixed(6)),
        filledAt: new Date().toISOString(),
        venueRef: `paper:${id}:slippageBps=${slippageBps}`,
      });
    },
  });
}

/** Stable identity for a receipt set, so a ledger can state what it was derived from. */
export function fingerprintFinanceExecutionReceipts(
  receipts: readonly FinanceExecutionReceipt[],
): string {
  return createHash("sha256")
    .update(receipts.map((receipt) => receipt.receiptId).join("|"))
    .digest("hex");
}

/** Convenience for callers that need a fresh, collision-free intent id. */
export function createFinanceExecutionIntentId(): string {
  return `intent-${randomUUID()}`;
}
