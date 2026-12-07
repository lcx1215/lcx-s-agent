// GATE (memory/finance-system-map.md G2 G3 G5 G9): the one pre-trade gate for every venue and order path.
// Never add a check that can block an exit or cover; never retry a write; every new refusal must be
// a definite no-fill or an unknown that resolveMoomooClaimFromDeals / the Alpaca resolver can clear.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { acquireFileLock } from "../plugin-sdk/file-lock.js";
import {
  ALPACA_SAFETY_ACCOUNT_ARITHMETIC_CONDITIONS,
  isSafeAlpacaQuoteTiming,
  QUOTE_FORWARD_SKEW_TOLERANCE_MS,
  type AlpacaSafetyQuoteTiming,
  ALPACA_SAFETY_DIAGNOSTIC_STAGES,
  ALPACA_SAFETY_FAILURE_CODES,
} from "./finance-alpaca-safety-provider.js";
import type {
  AlpacaSafetyAccountArithmeticDiagnostic,
  AlpacaSafetyFailureCode,
  AlpacaSafetyDiagnosticStage,
} from "./finance-alpaca-safety-provider.js";
import {
  isSafeFinanceReadFailure,
  type FinanceReadFailureDiagnostic,
} from "./finance-alpaca-safety-transport.js";
import type {
  FinanceExecutionReconciliation,
  FinanceQuantityDifferenceIsolation,
} from "./finance-broker-reconciliation.js";
import { financeEtClock } from "./finance-cycle-schedule.js";
import type {
  FinanceExecutionIntent,
  FinanceExecutionFill,
  FinanceExecutionReceipt,
  FinanceOrderSide,
  FinanceRiskBudget,
} from "./finance-execution-adapter.js";
import { FinanceHttpBodyAbortError } from "./finance-http-body.js";
import { financeContractMultiplier } from "./finance-instrument-contract.js";
import {
  FinanceProtectedReductionError,
  type FinanceProtectedReductionDiagnostic,
} from "./finance-protection-coordination.js";
import { stableStringify } from "./stable-stringify.js";

export const FINANCE_EXECUTION_SAFETY_FAILURE_STAGES = [
  "state",
  "lock",
  "journal",
  "facts",
  "reservation",
  "execution",
  "receipt",
] as const;
export const FINANCE_EXECUTION_SAFETY_ATTEMPT_PHASES = [
  "not_started",
  "execute",
  "receipt",
] as const;
export const FINANCE_EXECUTION_SAFETY_ATTEMPT_DISPOSITIONS = [
  "not_started",
  "definite_rejection",
  "outcome_unresolved",
] as const;
export const FINANCE_EXECUTION_SAFETY_CONTROLLER_FAILURE_CATEGORIES = [
  "quote_binding_missing",
  "account_snapshot_unavailable",
  "execution_recovery_incomplete",
  "unresolved_execution_claims",
  "terminal_order_mismatch",
  "broker_reconciliation_blocked",
  "broker_reconciliation_unavailable",
  "positions_changed",
  "cash_changed",
] as const;
export const FINANCE_EXECUTION_SAFETY_FAILURE_CATEGORIES = [
  ...FINANCE_EXECUTION_SAFETY_CONTROLLER_FAILURE_CATEGORIES,
  "unexpected",
  "cancelled_or_expired",
] as const;
export const FINANCE_EXECUTION_SAFETY_FAILURE_OPERATIONS = [
  "create_state_directory",
  "resolve_state_directory",
  "wait_for_account_queue",
  "acquire_account_lock",
  "read_execution_journal",
  "read_account_safety_facts",
  "reserve_execution_claim",
  "execute_order",
  "record_execution_receipt",
] as const;

/**
 * Allowlisted diagnostic codes that cross the persistence boundary. Only fixed identifiers —
 * never a raw error message — are recorded, so an unknown or hostile vendor string cannot be
 * smuggled into the safety journal. `unclassified` is the deliberate catch-all.
 */
export const FINANCE_EXECUTION_SAFETY_ERROR_KINDS = Object.freeze({
  venueIdentityUnobserved: "venue_identity_unobserved",
  dispatch: "dispatch",
  protectedReduction: "protected_reduction",
  unclassified: "unclassified",
} as const);
export type FinanceExecutionSafetyErrorKind =
  (typeof FINANCE_EXECUTION_SAFETY_ERROR_KINDS)[keyof typeof FINANCE_EXECUTION_SAFETY_ERROR_KINDS];

export type FinanceExecutionSafetyAttempt = Readonly<{
  phase: (typeof FINANCE_EXECUTION_SAFETY_ATTEMPT_PHASES)[number];
  disposition: (typeof FINANCE_EXECUTION_SAFETY_ATTEMPT_DISPOSITIONS)[number];
  venueResponse?: Readonly<{ httpStatus?: number; brokerCode?: number }>;
  protectedReduction?: FinanceProtectedReductionDiagnostic;
  /** Allowlisted cause category; never the raw error message. Absent on legacy records. */
  errorKind?: FinanceExecutionSafetyErrorKind;
}>;

/** Typed adapter diagnostic. Only allowlisted numeric fields cross the persistence boundary. */
export class FinanceExecutionSafetyDispatchError extends Error {
  readonly executionStage: "pre_dispatch" | "venue_response" | "unclassified";
  readonly httpStatus?: number;
  readonly brokerCode?: number;

  constructor(params: {
    executionStage: "pre_dispatch" | "venue_response" | "unclassified";
    httpStatus?: number;
    brokerCode?: number;
    cause?: unknown;
  }) {
    if (
      (params.httpStatus !== undefined &&
        (!Number.isInteger(params.httpStatus) ||
          params.httpStatus < 100 ||
          params.httpStatus > 599)) ||
      (params.brokerCode !== undefined &&
        (!Number.isSafeInteger(params.brokerCode) || params.brokerCode < 0)) ||
      (params.executionStage !== "venue_response" &&
        (params.httpStatus !== undefined || params.brokerCode !== undefined)) ||
      (params.executionStage === "venue_response" &&
        (params.httpStatus === undefined ||
          params.httpStatus < 400 ||
          params.httpStatus >= 500 ||
          params.httpStatus === 408 ||
          params.httpStatus === 499))
    ) {
      throw new Error("invalid execution dispatch diagnostic");
    }
    super(
      "execution dispatch failed",
      params.cause === undefined ? undefined : { cause: params.cause },
    );
    this.name = "FinanceExecutionSafetyDispatchError";
    this.executionStage = params.executionStage;
    this.httpStatus = params.httpStatus;
    this.brokerCode = params.brokerCode;
  }
}

export type FinanceExecutionSafetyFailure = Readonly<{
  stage: (typeof FINANCE_EXECUTION_SAFETY_FAILURE_STAGES)[number];
  category: (typeof FINANCE_EXECUTION_SAFETY_FAILURE_CATEGORIES)[number];
  operation: (typeof FINANCE_EXECUTION_SAFETY_FAILURE_OPERATIONS)[number];
  provider?: Readonly<{
    reason: AlpacaSafetyFailureCode;
    stage?: AlpacaSafetyDiagnosticStage;
    accountArithmetic?: AlpacaSafetyAccountArithmeticDiagnostic;
    quoteTiming?: AlpacaSafetyQuoteTiming;
    transport?: FinanceReadFailureDiagnostic;
  }>;
  attempt?: FinanceExecutionSafetyAttempt;
}>;

type FinanceExecutionProtectiveOrderClaim = Readonly<{
  id: string;
  quantity: number;
  stopPrice: number;
  /** Omitted only by legacy stop claims. */
  orderType?: "stop" | "stop_limit";
  limitPrice?: number;
}>;

export type FinanceExecutionSafetyFacts = Readonly<{
  reconciliation?: FinanceExecutionReconciliation;
  accountId: string;
  adapterId: string;
  venue: string;
  instrument: string;
  instrumentEvidence: Readonly<{
    source: string;
    observedAt: string;
    assetType: "spot_equity" | "spot_crypto" | "spot_option";
    fullyPaid: boolean;
    marginEnabled: boolean;
    hedged: boolean;
  }>;
  snapshotId: string;
  source: string;
  observedAt: string;
  expiresAt: string;
  /** Exact latest durable claim included in this fresh account snapshot. */
  reconciledThroughClaimId?: string;
  positionQuantity: number;
  reservedSellQuantity?: number;
  protectiveOrderIds?: readonly string[];
  protectiveOrders?: readonly FinanceExecutionProtectiveOrderClaim[];
  /** Buy-to-cover quantity reserved by a short's protective stop. */
  reservedBuyQuantity?: number;
  protectiveBuyOrderIds?: readonly string[];
  protectiveBuyOrders?: readonly FinanceExecutionProtectiveOrderClaim[];
  /**
   * Working (non-protective) orders for **this intent's instrument**. The gate refuses
   * the order while one is live, because a second order on the same symbol could stack.
   * Scoped to the instrument on purpose: a fact about an AAPL order is not a fact about
   * a MSFT order, and a provider that reports the whole account's ids here silently
   * blocks every order whenever anything is resting.
   */
  openOrderIds: readonly string[];
  unresolvedOrderIds: readonly string[];
  account: Readonly<{
    status: string;
    tradingBlocked: boolean;
    equity: number;
    availableCash: number;
    /** Observed broker buying power; required only by the margin risk model. */
    buyingPower?: number;
    peakEquity: number;
    currency: string;
    grossExposure: number;
  }>;
  quote: Readonly<{
    source: string;
    price: number;
    observedAt: string;
    expiresAt: string;
    currency: string;
  }>;
}>;
export type FinanceExecutionSafetyPolicy = Readonly<{
  quantityDifferenceIsolation?: FinanceQuantityDifferenceIsolation;
  planId: string;
  revision: string;
  /**
   * `fully_funded_unhedged_spot` is the original no-leverage model. `margin_unhedged_spot`
   * is only issued when the local cycle policy carries a durable margin authorization; it
   * swaps the cash funding bound for a policy-bounded share of observed buying power.
   */
  riskModel: "fully_funded_unhedged_spot" | "margin_unhedged_spot";
  /** Fraction of observed buying power deployable; paired with the margin risk model. */
  buyingPowerUtilizationFraction?: number;
  /** Explicit local-policy short authorization; absent keeps the long-only semantics. */
  shortAuthorized?: boolean;
  authorizedSide: FinanceOrderSide;
  authorizedQuantity: number;
  expiresAt: string;
  maxPortfolioDrawdownFraction: number;
  maxGrossExposure: number;
  /** When present, the gross cap is this multiple of live equity instead of the fixed value. */
  maxGrossExposureEquityMultiple?: number;
  maxAccountAgeMs: number;
  maxQuoteAgeMs: number;
  maxInstrumentEvidenceAgeMs: number;
}>;
/** Opaque controller-issued capability; serializing it grants no execution authority. */
export type FinanceExecutionSafetyContext = Readonly<{ kind: "controller_execution_safety" }>;
export type FinanceExecutionSafetyContextInput = Readonly<{
  stateDir: string;
  accountId: string;
  adapterId: string;
  venue: string;
  intent: FinanceExecutionIntent;
  budget: FinanceRiskBudget;
  policy: FinanceExecutionSafetyPolicy;
  /** Called under the account lock; never a model-supplied callback or cached snapshot. */
  readFacts: (signal: AbortSignal) => Promise<FinanceExecutionSafetyFacts | undefined>;
}>;

export type FinanceExecutionSafetyContextFactory = (
  binding: Readonly<{
    intent: FinanceExecutionIntent;
    budget: FinanceRiskBudget;
    adapterId: string;
    venue: string;
  }>,
) => FinanceExecutionSafetyContext;

type Issued = FinanceExecutionSafetyContextInput & { used: boolean };
const issued = new WeakMap<FinanceExecutionSafetyContext, Issued>();
const queues = new Map<string, Promise<void>>();
const accountRoots = new Map<string, string>();
const digest = (value: unknown) =>
  createHash("sha256").update(stableStringify(value)).digest("hex");
const text = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;
/**
 * Freshness gate. `forwardSkewMs` tolerates a source timestamp slightly ahead of our clock;
 * only the venue quote needs it (broker feeds such as IEX run a few seconds fast, which
 * `assertFreshQuote` already accepts via QUOTE_FORWARD_SKEW_TOLERANCE_MS at read time). Account
 * and instrument-evidence timestamps are produced locally under `start`, so they never need it
 * and are deliberately checked with zero skew.
 */
const fresh = (observed: string, expires: string, now: number, forwardSkewMs = 0) =>
  Number.isFinite(Date.parse(observed)) &&
  Date.parse(observed) <= now + forwardSkewMs &&
  Date.parse(expires) > now &&
  Date.parse(expires) > Date.parse(observed);

/**
 * Pre-trade hard limits (2026-11-24), modelled on the SEC 15c3-5 market-access checks: one set of
 * numbers for every venue and every order path, checked under the account lock before dispatch.
 * They catch a broken or runaway system, not a bad idea: none binds a normal day's rebalance.
 *  - collar: a limit more than 3% from the fresh venue quote is an erroneous price.
 *  - daily order count: max(90, 3 x per-run cap) claims in 20 hours (the first-day build is ~50).
 *  - daily turnover: increasing orders may not push 20-hour notional past 2 x equity.
 *  - daily loss: no new exposure once equity is 2% below the first equity the gate saw that
 *    New York trading day. Exits and covers are never blocked by turnover or loss limits.
 */
export const FINANCE_EXECUTION_MAX_LIMIT_DEVIATION = 0.03;
export const FINANCE_EXECUTION_DAILY_WINDOW_MS = 20 * 60 * 60 * 1000;
export const FINANCE_EXECUTION_MIN_DAILY_ORDERS = 90;
export const FINANCE_EXECUTION_DAILY_TURNOVER_EQUITY_MULTIPLE = 2;
export const FINANCE_EXECUTION_DAILY_LOSS_HALT_FRACTION = 0.02;

export function financeExecutionPriceCollarIssue(
  intent: Readonly<{ limitPrice?: number }>,
  quotePrice: number,
): string | undefined {
  if (intent.limitPrice === undefined) {
    return undefined;
  }
  if (!positive(intent.limitPrice) || !positive(quotePrice)) {
    return "execution_safety_limit_price_outside_collar";
  }
  return Math.abs(intent.limitPrice / quotePrice - 1) > FINANCE_EXECUTION_MAX_LIMIT_DEVIATION
    ? "execution_safety_limit_price_outside_collar"
    : undefined;
}

/** First equity observed on a New York trading date; recorded on first sight, under the lock. */
async function readOrMarkDayOpenEquity(
  file: string,
  date: string,
  equity: number,
): Promise<number> {
  try {
    const recorded = JSON.parse(await fs.readFile(file, "utf8")) as {
      date?: unknown;
      equity?: unknown;
    };
    if (recorded.date === date && positive(recorded.equity)) {
      return recorded.equity;
    }
  } catch {
    // absent or unreadable: this observation opens the day
  }
  await fs.writeFile(file, `${JSON.stringify({ date, equity, at: new Date().toISOString() })}\n`, {
    mode: 0o600,
  });
  return equity;
}

/** Controller-only constructor: never expose this factory or its facts in a model tool schema. */
export function createFinanceExecutionSafetyContext(
  input: FinanceExecutionSafetyContextInput,
): FinanceExecutionSafetyContext {
  const token = Object.freeze({ kind: "controller_execution_safety" as const });
  const { readFacts, ...binding } = input;
  issued.set(token, { ...structuredClone(binding), readFacts, used: false });
  return token;
}

/** Fixed controller categories only; never persist raw exception text or credentials. */
export class FinanceExecutionSafetyFactsError extends Error {
  readonly category: (typeof FINANCE_EXECUTION_SAFETY_CONTROLLER_FAILURE_CATEGORIES)[number];
  readonly provider?: Readonly<{
    reason: AlpacaSafetyFailureCode;
    stage?: AlpacaSafetyDiagnosticStage;
    accountArithmetic?: AlpacaSafetyAccountArithmeticDiagnostic;
    quoteTiming?: AlpacaSafetyQuoteTiming;
    transport?: FinanceReadFailureDiagnostic;
  }>;

  constructor(
    category: (typeof FINANCE_EXECUTION_SAFETY_CONTROLLER_FAILURE_CATEGORIES)[number],
    provider?: {
      reason: AlpacaSafetyFailureCode;
      stage?: AlpacaSafetyDiagnosticStage;
      accountArithmetic?: AlpacaSafetyAccountArithmeticDiagnostic;
      quoteTiming?: AlpacaSafetyQuoteTiming;
      transport?: FinanceReadFailureDiagnostic;
    },
  ) {
    if (provider?.quoteTiming !== undefined && !isSafeAlpacaQuoteTiming(provider.quoteTiming)) {
      throw new Error("invalid quote timing diagnostic");
    }
    if (provider?.transport !== undefined && !isSafeFinanceReadFailure(provider.transport)) {
      throw new Error("invalid finance read diagnostic");
    }
    const accountArithmetic = provider?.accountArithmetic;
    const arithmeticValues = accountArithmetic?.values;
    const valuationRetry = accountArithmetic?.valuationRetry;
    const retryNumericKeys = [
      "firstGrossDrift",
      "retryGrossDrift",
      "firstCoherentTolerance",
      "retryCoherentTolerance",
    ] as const;
    const arithmeticKeys = [
      "equity",
      "cash",
      "shortMarketValue",
      "positionGross",
      "longMarketValue",
      "accountGross",
      "grossDrift",
      "grossDriftTolerance",
      "cashEquityResidual",
      "cashEquityTolerance",
      "controllerPeakEquity",
    ] as const;
    if (
      !FINANCE_EXECUTION_SAFETY_CONTROLLER_FAILURE_CATEGORIES.some((item) => item === category) ||
      (provider &&
        (!ALPACA_SAFETY_FAILURE_CODES.some((item) => item === provider.reason) ||
          (provider.stage !== undefined &&
            !ALPACA_SAFETY_DIAGNOSTIC_STAGES.some((item) => item === provider.stage)))) ||
      (accountArithmetic !== undefined &&
        (provider?.reason !== "alpaca_safety_facts_inconsistent" ||
          provider.stage !== "account_arithmetic" ||
          !Array.isArray(accountArithmetic.failedConditions) ||
          accountArithmetic.failedConditions.length === 0 ||
          accountArithmetic.failedConditions.some(
            (item) => !ALPACA_SAFETY_ACCOUNT_ARITHMETIC_CONDITIONS.includes(item),
          ) ||
          typeof accountArithmetic.trackNewHigh !== "boolean" ||
          !arithmeticValues ||
          Object.keys(arithmeticValues).length !== arithmeticKeys.length ||
          arithmeticKeys.some((key) => {
            const value = arithmeticValues[key];
            return value !== null && (typeof value !== "number" || !Number.isFinite(value));
          }) ||
          (valuationRetry !== undefined &&
            (!valuationRetry ||
              typeof valuationRetry !== "object" ||
              Object.keys(valuationRetry).length !== 6 ||
              typeof valuationRetry.cashStable !== "boolean" ||
              typeof valuationRetry.quantitiesStable !== "boolean" ||
              retryNumericKeys.some((key) => {
                const value = valuationRetry[key];
                return (
                  (value === null && key !== "firstGrossDrift" && key !== "retryGrossDrift") ||
                  (value !== null &&
                    (typeof value !== "number" || !Number.isFinite(value) || value < 0))
                );
              })))))
    ) {
      throw new Error("invalid finance execution safety failure classification");
    }
    super(
      provider
        ? `${category}:${provider.reason}${provider.stage ? `:${provider.stage}` : ""}`
        : category,
    );
    this.name = "FinanceExecutionSafetyFactsError";
    this.category = category;
    this.provider = provider
      ? Object.freeze({
          reason: provider.reason,
          ...(provider.transport ? { transport: { ...provider.transport } } : {}),
          ...(provider.quoteTiming ? { quoteTiming: { ...provider.quoteTiming } } : {}),
          ...(provider.stage === undefined ? {} : { stage: provider.stage }),
          ...(accountArithmetic === undefined
            ? {}
            : {
                accountArithmetic: {
                  failedConditions: [...accountArithmetic.failedConditions],
                  values: Object.fromEntries(
                    arithmeticKeys.map((key) => [key, arithmeticValues?.[key] ?? null]),
                  ) as AlpacaSafetyAccountArithmeticDiagnostic["values"],
                  trackNewHigh: accountArithmetic.trackNewHigh,
                  ...(valuationRetry
                    ? {
                        valuationRetry: {
                          firstGrossDrift: valuationRetry.firstGrossDrift,
                          retryGrossDrift: valuationRetry.retryGrossDrift,
                          firstCoherentTolerance: valuationRetry.firstCoherentTolerance,
                          retryCoherentTolerance: valuationRetry.retryCoherentTolerance,
                          cashStable: valuationRetry.cashStable,
                          quantitiesStable: valuationRetry.quantitiesStable,
                        },
                      }
                    : {}),
                },
              }),
        })
      : undefined;
  }
}

/**
 * The venue accepted the dispatch but no terminal order identity was observed, so the outcome
 * cannot be classified. Distinct from a refusal: this is an unresolved real-world outcome.
 */
export class FinanceExecutionSafetyVenueIdentityError extends Error {
  readonly code = "finance_execution_safety_venue_identity_unobserved";
  constructor() {
    super("venue terminal order identity not observed");
    this.name = "FinanceExecutionSafetyVenueIdentityError";
  }
}

export class FinanceExecutionSafetyUncertainError extends Error {
  readonly code = "finance_execution_safety_unknown";
  /**
   * A bounded diagnostic for operator logs ONLY — never persisted to the safety journal
   * (that carries only the allowlisted `errorKind`). Extracts a known error-code token from
   * the cause so an unresolved order shows why dispatch failed instead of a bare
   * "outcome unresolved". Unknown causes yield "" rather than arbitrary vendor text.
   */
  readonly causeDiagnostic: string;
  constructor(
    readonly claimId: string,
    cause: unknown,
    readonly attempt: FinanceExecutionSafetyAttempt = Object.freeze({
      phase: "execute",
      disposition: "outcome_unresolved",
    }),
  ) {
    super("execution outcome unresolved; account safety claim retained until reconciliation", {
      cause,
    });
    this.name = "FinanceExecutionSafetyUncertainError";
    const raw =
      cause instanceof Error
        ? typeof cause.message === "string"
          ? cause.message
          : cause.name
        : typeof cause === "string"
          ? cause
          : "";
    // Only a known error-code token crosses into the operator log; arbitrary vendor prose
    // is dropped. Codes are UPPER_SNAKE (MOOMOO_ORDER_*, ECONNRESET, ETIMEDOUT, ...).
    const code = /\b([A-Z][A-Z0-9_]{3,40})\b/u.exec(raw);
    this.causeDiagnostic = code?.[1] ?? "";
  }
}

/** A typed dispatch failure whose durable terminal claim proves no open outcome remains. */
export class FinanceExecutionSafetyTerminalFailureError extends Error {
  constructor(
    readonly claimId: string,
    readonly status: "not_started" | "rejected",
    readonly attempt: FinanceExecutionSafetyAttempt,
    cause: unknown,
  ) {
    super("execution was not accepted by the venue", { cause });
    this.name = "FinanceExecutionSafetyTerminalFailureError";
  }
}

export type FinanceExecutionSafetyClaim = {
  id: string;
  run: string;
  instrument: string;
  notional: number;
  snapshotId: string;
  at: string;
  status: "reserved" | "confirmed" | "unknown" | "not_started" | "rejected" | "operator_retired";
  operatorRetirement?: Readonly<{
    authorizedBy: "user";
    authorizationRef: string;
    reason: string;
    brokerObservationRef: string;
    retiredAt: string;
    originalStatus: "reserved" | "unknown";
  }>;
  failure?: FinanceExecutionSafetyAttempt;
  binding?: Readonly<{
    accountId: string;
    adapterId: string;
    venue: string;
    intent: FinanceExecutionIntent;
    policy: FinanceExecutionSafetyPolicy;
    budget: FinanceRiskBudget;
    reconciliation?: FinanceExecutionReconciliation;
    protectiveOrders?: readonly FinanceExecutionProtectiveOrderClaim[];
    protectiveBuyOrders?: readonly FinanceExecutionProtectiveOrderClaim[];
    positionQuantity?: number;
  }>;
  fill?: FinanceExecutionFill;
  adapterKind?: "paper" | "venue";
  receipt?: FinanceExecutionReceipt;
  receiptIdentityVersion?: "account-v1";
};
/** Stream one fixed append-only prefix; retain latest claims, including every unresolved id.
 * Bound the I/O buffer and each record, not the lifetime length of the account journal. */
async function readJournal(
  file: string,
  signal?: AbortSignal,
): Promise<FinanceExecutionSafetyClaim[]> {
  signal?.throwIfAborted();
  const handle = await fs.open(file, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  });
  if (!handle) {
    return [];
  }
  try {
    const snapshotSize = (await handle.stat()).size;
    const buffer = Buffer.alloc(64 * 1024);
    const latest = new Map<string, FinanceExecutionSafetyClaim>();
    const maxRecordBytes = 16 * 1024 * 1024;
    let offset = 0;
    let recordBytes = 0;
    let fragments: Buffer[] = [];
    while (offset < snapshotSize) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, snapshotSize - offset),
        offset,
      );
      if (bytesRead === 0) {
        throw new Error("incomplete execution safety journal snapshot");
      }
      offset += bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      let cursor = 0;
      while (cursor < chunk.length) {
        signal?.throwIfAborted();
        const newline = chunk.indexOf(10, cursor);
        const end = newline < 0 ? chunk.length : newline;
        const fragment = chunk.subarray(cursor, end);
        recordBytes += fragment.length;
        if (recordBytes > maxRecordBytes) {
          throw new Error("execution safety journal record too large");
        }
        if (newline < 0) {
          // The reusable I/O buffer must not mutate a pending UTF-8 record.
          fragments.push(Buffer.from(fragment));
        } else {
          const encoded = fragments.length
            ? Buffer.concat([...fragments, fragment], recordBytes)
            : fragment;
          // Decode only complete record bytes, including multibyte characters
          // split across I/O chunks. Never repeatedly concatenate a long line.
          parseJournal(encoded.toString("utf8"), latest);
          fragments = [];
          recordBytes = 0;
        }
        cursor = end + 1;
      }
    }
    signal?.throwIfAborted();
    if (recordBytes !== 0) {
      throw new Error("incomplete execution safety journal snapshot");
    }
    return [...latest.values()];
  } finally {
    await handle.close();
  }
}
function parseJournal(
  raw: string,
  prior = new Map<string, FinanceExecutionSafetyClaim>(),
): FinanceExecutionSafetyClaim[] {
  const rows = raw
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const value = JSON.parse(line) as FinanceExecutionSafetyClaim;
      if (
        !text(value.id) ||
        !text(value.run) ||
        !text(value.instrument) ||
        !positive(value.notional) ||
        !text(value.snapshotId) ||
        !Number.isFinite(Date.parse(value.at)) ||
        ![
          "reserved",
          "confirmed",
          "unknown",
          "not_started",
          "rejected",
          "operator_retired",
        ].includes(value.status) ||
        (value.status === "not_started" &&
          (!value.binding ||
            value.failure?.phase !== "not_started" ||
            value.failure.disposition !== "not_started" ||
            value.failure.venueResponse !== undefined ||
            value.fill !== undefined ||
            value.receipt !== undefined)) ||
        (value.status === "rejected" &&
          (!value.binding ||
            value.failure?.phase !== "execute" ||
            value.failure.disposition !== "definite_rejection" ||
            !Number.isInteger(value.failure.venueResponse?.httpStatus) ||
            value.failure.venueResponse!.httpStatus! < 400 ||
            value.failure.venueResponse!.httpStatus! >= 500 ||
            value.failure.venueResponse!.httpStatus === 408 ||
            value.failure.venueResponse!.httpStatus === 499 ||
            (value.failure.venueResponse!.brokerCode !== undefined &&
              (!Number.isSafeInteger(value.failure.venueResponse!.brokerCode) ||
                value.failure.venueResponse!.brokerCode < 0)) ||
            value.fill !== undefined ||
            value.receipt !== undefined)) ||
        (value.status === "operator_retired" &&
          (!value.binding ||
            // Any simulation venue may carry an operator retirement; a live venue never can,
            // because a real-money outcome stays unknown until the broker proves it.
            !value.binding.venue.endsWith(":paper") ||
            !text(value.binding.accountId) ||
            value.id !==
              digest([
                value.binding.accountId,
                value.binding.venue,
                value.binding.intent.runAuthorizationId,
                value.binding.intent.intentId,
              ]) ||
            !value.operatorRetirement ||
            value.operatorRetirement.authorizedBy !== "user" ||
            !text(value.operatorRetirement.authorizationRef) ||
            value.operatorRetirement.authorizationRef.length > 500 ||
            !text(value.operatorRetirement.reason) ||
            value.operatorRetirement.reason.length > 1000 ||
            !/^(?:sha256:)?[a-f0-9]{64}$/.test(value.operatorRetirement.brokerObservationRef) ||
            !Number.isFinite(Date.parse(value.operatorRetirement.retiredAt)) ||
            !["reserved", "unknown"].includes(value.operatorRetirement.originalStatus) ||
            value.fill !== undefined ||
            value.receipt !== undefined ||
            value.adapterKind !== undefined))
      ) {
        throw new Error("invalid execution safety journal");
      }
      return value;
    });
  for (const row of rows) {
    if (row.status === "operator_retired") {
      const previous = prior.get(row.id);
      if (
        !previous ||
        (previous.status !== "reserved" && previous.status !== "unknown") ||
        row.operatorRetirement?.originalStatus !== previous.status ||
        row.run !== previous.run ||
        row.instrument !== previous.instrument ||
        row.notional !== previous.notional ||
        row.snapshotId !== previous.snapshotId ||
        stableStringify(row.binding) !== stableStringify(previous.binding)
      ) {
        throw new Error("invalid execution safety journal");
      }
    }
    // Ordering follows the last durable append, including across streamed chunks.
    prior.delete(row.id);
    prior.set(row.id, row);
  }
  return rows;
}
async function appendJournal(file: string, claim: FinanceExecutionSafetyClaim): Promise<void> {
  const handle = await fs.open(file, "a", 0o600);
  try {
    await handle.writeFile(JSON.stringify(claim) + "\n");
    await handle.sync();
  } finally {
    await handle.close();
  }
  // Windows fsync uses FlushFileBuffers on the writable file handle above.
  // Opening a directory read-only cannot supply a flushable Windows handle.
  // File flush failures remain fatal on every platform; POSIX also syncs the parent.
  if (process.platform === "win32") {
    return;
  }
  const directory = await fs.open(path.dirname(file), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
function bounded<T>(promise: Promise<T>, signal: AbortSignal, executionCleanupMs = 0): Promise<T> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      signal.removeEventListener("abort", abort);
      if (timer) {
        clearTimeout(timer);
      }
    };
    const abort = () => {
      if (executionCleanupMs > 0) {
        // Keep the account lock while the adapter joins its write/body cleanup.
        // Noncooperative adapters still terminate with an unresolved claim.
        timer = setTimeout(() => {
          finish();
          reject(new FinanceHttpBodyAbortError("unconfirmed"));
        }, executionCleanupMs);
      } else {
        finish();
        reject(signal.reason ?? new Error("execution safety cancelled"));
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      abort();
    }
    promise.then(
      (value) => {
        finish();
        if (executionCleanupMs > 0 && signal.aborted) {
          reject(new FinanceHttpBodyAbortError("unconfirmed"));
        } else {
          resolve(value);
        }
      },
      (error) => {
        finish();
        reject(error);
      },
    );
  });
}

/** Canonical gross-capacity predicate; callers supply already validated notional and reserve. */
export function financeExecutionGrossExposureIssue(params: {
  grossExposure: number;
  maxGrossExposure: number;
  notional: number;
  uncertaintyReserve: number;
  reducing: boolean;
}):
  | "execution_safety_portfolio_exposure_required"
  | "execution_safety_portfolio_exposure_exceeded"
  | null {
  if (
    !Number.isFinite(params.grossExposure) ||
    params.grossExposure < 0 ||
    !positive(params.maxGrossExposure)
  ) {
    return "execution_safety_portfolio_exposure_required";
  }
  if (
    !params.reducing &&
    params.grossExposure + params.notional + params.uncertaintyReserve > params.maxGrossExposure
  ) {
    return "execution_safety_portfolio_exposure_exceeded";
  }
  return null;
}

/** Operator kill switch: a present halt file stops new risk without touching exits. */
export const FINANCE_EXECUTION_HALT_FILE = "execution-halt.json";

/**
 * `clear` only when the halt file is provably absent. Any other read error counts as
 * `unreadable` so a broken filesystem cannot be mistaken for "no halt requested".
 */
export async function financeExecutionHaltState(
  stateDir: string,
): Promise<"clear" | "halted" | "unreadable"> {
  try {
    await fs.access(path.join(stateDir, FINANCE_EXECUTION_HALT_FILE));
    return "halted";
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "clear" : "unreadable";
  }
}

export async function withFinanceExecutionSafety(params: {
  context: FinanceExecutionSafetyContext | undefined;
  intent: FinanceExecutionIntent;
  budget: FinanceRiskBudget;
  adapterId: string;
  venue: string;
  adapterKind: "paper" | "venue";
  supportsProtectedReduction?: boolean;
  signal?: AbortSignal;
  recordedAt?: string;
  buildReceipt: (
    fill: FinanceExecutionFill,
    recordedAt: string,
    accountId: string,
  ) => FinanceExecutionReceipt;
  execute: (
    signal: AbortSignal,
    facts: FinanceExecutionSafetyFacts,
  ) => Promise<FinanceExecutionFill>;
}): Promise<
  | { ok: true; fill: FinanceExecutionFill; receipt: FinanceExecutionReceipt }
  | { ok: false; reasons: string[]; failure?: FinanceExecutionSafetyFailure }
> {
  const refuse = (reason: string, failure?: FinanceExecutionSafetyFailure) => ({
    ok: false as const,
    reasons: [reason],
    ...(failure ? { failure: Object.freeze({ ...failure }) } : {}),
  });
  const binding = params.context && issued.get(params.context);
  if (!binding) {
    return refuse("controller_execution_safety_context_required");
  }
  if (binding.used) {
    return refuse("execution_safety_context_already_consumed");
  }
  const { intent, budget, policy } = binding;
  if (
    digest(intent) !== digest(params.intent) ||
    digest(budget) !== digest(params.budget) ||
    binding.adapterId !== params.adapterId ||
    binding.venue !== params.venue
  ) {
    return refuse("execution_safety_binding_mismatch");
  }
  if (
    !text(binding.stateDir) ||
    !text(binding.accountId) ||
    !text(binding.venue) ||
    !text(policy.planId) ||
    !text(policy.revision) ||
    (policy.riskModel !== "fully_funded_unhedged_spot" &&
      policy.riskModel !== "margin_unhedged_spot")
  ) {
    return refuse("execution_safety_risk_model_or_binding_unsupported");
  }
  if (
    policy.authorizedSide !== intent.side ||
    !positive(policy.authorizedQuantity) ||
    intent.quantity > policy.authorizedQuantity ||
    !Number.isFinite(Date.parse(policy.expiresAt)) ||
    Date.parse(policy.expiresAt) <= Date.now()
  ) {
    return refuse("execution_safety_authorized_plan_exceeded_or_expired");
  }
  binding.used = true;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("execution safety authority expired")),
    Math.min(Date.parse(policy.expiresAt) - Date.now(), 2147483647),
  );
  const signal = params.signal
    ? AbortSignal.any([params.signal, controller.signal])
    : controller.signal;
  let releaseQueue: (() => void) | undefined;
  let key: string | undefined;
  let tail: Promise<void> | undefined;
  let failureStage: (typeof FINANCE_EXECUTION_SAFETY_FAILURE_STAGES)[number] = "state";
  let failureOperation: (typeof FINANCE_EXECUTION_SAFETY_FAILURE_OPERATIONS)[number] =
    "create_state_directory";
  let attemptPhase: FinanceExecutionSafetyAttempt["phase"] = "not_started";
  try {
    signal.throwIfAborted();
    await fs.mkdir(binding.stateDir, { recursive: true, mode: 0o700 });
    failureOperation = "resolve_state_directory";
    const root = await fs.realpath(binding.stateDir);
    const accountKey = digest([binding.venue, binding.accountId]);
    const registeredRoot = accountRoots.get(accountKey);
    if (registeredRoot !== undefined && registeredRoot !== root) {
      return refuse("execution_safety_account_root_conflict");
    }
    accountRoots.set(accountKey, root);
    key = path.join(root, `execution-safety-${digest([binding.venue, binding.accountId])}.jsonl`);
    const prior = queues.get(key) ?? Promise.resolve();
    const own = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    tail = prior.then(() => own);
    queues.set(key, tail);
    // Wait for the prior owner even after cancellation; then refuse before acquiring/dispatching.
    failureOperation = "wait_for_account_queue";
    await bounded(prior, signal);
    signal.throwIfAborted();
    failureStage = "lock";
    failureOperation = "acquire_account_lock";
    const lock = await acquireFileLock(key, {
      stale: Infinity,
      retries: { retries: 20, factor: 1, minTimeout: 25, maxTimeout: 25 },
    });
    try {
      signal.throwIfAborted();
      failureStage = "journal";
      failureOperation = "read_execution_journal";
      const journal = await readJournal(key, signal);
      const latest = new Map(journal.map((claim) => [claim.id, claim]));
      if (
        [...latest.values()].some(
          (claim) => claim.status === "reserved" || claim.status === "unknown",
        )
      ) {
        return refuse("execution_safety_account_requires_reconciliation");
      }
      const id = digest([
        binding.accountId,
        binding.venue,
        intent.runAuthorizationId,
        intent.intentId,
      ]);
      if (latest.has(id)) {
        return refuse("execution_safety_intent_already_claimed");
      }
      failureStage = "facts";
      failureOperation = "read_account_safety_facts";
      const observed = await bounded(
        Promise.resolve().then(() => binding.readFacts(signal)),
        signal,
      );
      const facts = observed === undefined ? undefined : structuredClone(observed);
      const now = Date.now();
      if (
        !facts ||
        !text(facts.snapshotId) ||
        !text(facts.source) ||
        !fresh(facts.observedAt, facts.expiresAt, now) ||
        !fresh(
          facts.quote?.observedAt,
          facts.quote?.expiresAt,
          now,
          QUOTE_FORWARD_SKEW_TOLERANCE_MS,
        ) ||
        !text(facts.quote?.source) ||
        facts.quote.price !== intent.referencePrice ||
        facts.quote.observedAt !== intent.referencePriceAt
      ) {
        return refuse("execution_safety_fresh_account_and_quote_facts_required");
      }
      const ageOkay = (at: string, maxAge: number, checkedAt = now, forwardSkewMs = 0) =>
        Number.isFinite(Date.parse(at)) &&
        positive(maxAge) &&
        checkedAt + forwardSkewMs >= Date.parse(at) &&
        checkedAt - Date.parse(at) <= maxAge;
      const instrumentEvidence = facts.instrumentEvidence;
      if (
        facts.accountId !== binding.accountId ||
        facts.adapterId !== binding.adapterId ||
        facts.venue !== binding.venue ||
        facts.instrument.trim().toUpperCase() !== intent.instrument.trim().toUpperCase() ||
        !instrumentEvidence ||
        !text(instrumentEvidence.source) ||
        !["spot_equity", "spot_crypto", "spot_option"].includes(instrumentEvidence.assetType) ||
        typeof instrumentEvidence.fullyPaid !== "boolean" ||
        !instrumentEvidence.fullyPaid ||
        typeof instrumentEvidence.marginEnabled !== "boolean" ||
        (instrumentEvidence.marginEnabled && policy.riskModel !== "margin_unhedged_spot") ||
        (instrumentEvidence.assetType === "spot_option" &&
          policy.riskModel !== "fully_funded_unhedged_spot") ||
        typeof instrumentEvidence.hedged !== "boolean" ||
        instrumentEvidence.hedged ||
        !ageOkay(instrumentEvidence.observedAt, policy.maxInstrumentEvidenceAgeMs) ||
        !ageOkay(facts.observedAt, policy.maxAccountAgeMs) ||
        !ageOkay(
          facts.quote.observedAt,
          policy.maxQuoteAgeMs,
          now,
          QUOTE_FORWARD_SKEW_TOLERANCE_MS,
        ) ||
        !text(facts.account?.currency) ||
        facts.quote.currency !== facts.account.currency
      ) {
        return refuse("execution_safety_fact_identity_risk_model_currency_or_age_invalid");
      }
      const last = journal.at(-1);
      if (
        last &&
        (facts.reconciledThroughClaimId !== last.id ||
          Date.parse(facts.observedAt) < Date.parse(last.at) ||
          facts.snapshotId === last.snapshotId)
      ) {
        return refuse("execution_safety_snapshot_precedes_last_claim");
      }
      if (
        !Array.isArray(facts.openOrderIds) ||
        !Array.isArray(facts.unresolvedOrderIds) ||
        facts.openOrderIds.length ||
        facts.unresolvedOrderIds.length
      ) {
        return refuse("execution_safety_pending_orders_require_reconciliation");
      }
      if (
        typeof facts.positionQuantity !== "number" ||
        !Number.isFinite(facts.positionQuantity) ||
        (facts.positionQuantity < 0 && policy.shortAuthorized !== true) ||
        facts.account?.status !== "ACTIVE" ||
        typeof facts.account.tradingBlocked !== "boolean" ||
        facts.account.tradingBlocked
      ) {
        return refuse("execution_safety_account_or_position_not_usable");
      }
      const reconciliation = facts.reconciliation;
      const isolation = policy.quantityDifferenceIsolation;
      let uncertaintyReserve = 0;
      if (isolation && !reconciliation) {
        return refuse("execution_safety_reconciliation_scope_required");
      }
      if (reconciliation) {
        if (reconciliation.status === "restricted") {
          if (
            !isolation ||
            reconciliation.historyStatus !== "unresolved" ||
            !Array.isArray(reconciliation.quarantinedInstruments) ||
            !reconciliation.quarantinedInstruments.length ||
            !positive(reconciliation.uncertaintyReserve) ||
            !positive(isolation.maxUnexplainedNotional) ||
            reconciliation.uncertaintyReserve > isolation.maxUnexplainedNotional ||
            !reconciliation.quarantinedInstruments.every((symbol) =>
              isolation.instruments.includes(symbol),
            )
          ) {
            return refuse("execution_safety_reconciliation_scope_invalid");
          }
          if (
            reconciliation.quarantinedInstruments.includes(intent.instrument.trim().toUpperCase())
          ) {
            return refuse("execution_safety_instrument_quarantined");
          }
          uncertaintyReserve = reconciliation.uncertaintyReserve;
        } else if (
          reconciliation.status !== "ready" ||
          reconciliation.historyStatus !== "reconciled" ||
          reconciliation.uncertaintyReserve !== 0 ||
          reconciliation.quarantinedInstruments.length
        ) {
          return refuse("execution_safety_reconciliation_scope_invalid");
        }
      }

      const shortPosition = facts.positionQuantity < 0;
      const positionSize = Math.abs(facts.positionQuantity);
      const reservedSellQuantity = facts.reservedSellQuantity ?? 0;
      const reservedBuyQuantity = facts.reservedBuyQuantity ?? 0;
      const shortOpen =
        intent.side === "sell" &&
        policy.shortAuthorized === true &&
        intent.positionEffect === "open" &&
        facts.positionQuantity <= 0;
      const reducing =
        (intent.side === "sell" &&
          facts.positionQuantity > 0 &&
          intent.quantity <= facts.positionQuantity) ||
        (intent.side === "buy" && shortPosition && intent.quantity <= positionSize);
      // Operator halt: stop new risk on this account, but never trap an exit or cover.
      if (!reducing) {
        const haltState = await financeExecutionHaltState(root);
        if (haltState !== "clear") {
          return refuse(
            haltState === "halted"
              ? "execution_safety_operator_halt_present"
              : "execution_safety_operator_halt_unreadable",
          );
        }
      }
      if (
        intent.positionEffect === "open" &&
        intent.side === "sell" &&
        (policy.shortAuthorized !== true || facts.positionQuantity > 0)
      ) {
        return refuse("execution_safety_short_open_not_authorized");
      }
      if (intent.side === "sell" && !reducing && !shortOpen) {
        return refuse("execution_safety_spot_cannot_open_or_cross_short");
      }
      // A long sell must not exceed held inventory; a short cover must not exceed the
      // short size. Opening a short is exempt from the sell bound.
      const exceedsInventory =
        (intent.side === "sell" &&
          !shortOpen &&
          intent.quantity > facts.positionQuantity - reservedSellQuantity) ||
        (intent.side === "buy" &&
          shortPosition &&
          intent.quantity > positionSize - reservedBuyQuantity);
      // Whole-position coverage may be split across several stops (for example after
      // an add). Every stop must cover the position before a sell may cancel them.
      const wholePositionProtection =
        intent.side === "sell" &&
        facts.protectiveOrders !== undefined &&
        facts.protectiveOrders.length > 0 &&
        facts.protectiveOrders.every(
          (order) =>
            order.id.trim() !== "" && Number.isFinite(order.quantity) && order.quantity > 0,
        ) &&
        new Set(facts.protectiveOrders.map((order) => order.id)).size ===
          facts.protectiveOrders.length &&
        facts.protectiveOrders.reduce((sum, order) => sum + order.quantity, 0) ===
          facts.positionQuantity &&
        reservedSellQuantity === facts.positionQuantity;
      // Covering a short is symmetric: buy-to-cover stops reserve short inventory, and
      // the cover may retire them only when together they cover the whole short.
      const wholePositionBuyProtection =
        intent.side === "buy" &&
        shortPosition &&
        facts.protectiveBuyOrders !== undefined &&
        facts.protectiveBuyOrders.length > 0 &&
        facts.protectiveBuyOrders.every(
          (order) =>
            order.id.trim() !== "" && Number.isFinite(order.quantity) && order.quantity > 0,
        ) &&
        new Set(facts.protectiveBuyOrders.map((order) => order.id)).size ===
          facts.protectiveBuyOrders.length &&
        facts.protectiveBuyOrders.reduce((sum, order) => sum + order.quantity, 0) ===
          positionSize &&
        reservedBuyQuantity === positionSize;
      if (
        !Number.isFinite(reservedSellQuantity) ||
        reservedSellQuantity < 0 ||
        !Number.isFinite(reservedBuyQuantity) ||
        reservedBuyQuantity < 0 ||
        reservedSellQuantity > Math.max(0, facts.positionQuantity) ||
        reservedBuyQuantity > Math.max(0, -facts.positionQuantity) ||
        // The adapter's own declaration is the capability boundary. A venue is not
        // allowed to cancel protective orders merely because its name matches; the
        // reduction must also cover the whole position and re-arm any remainder.
        (exceedsInventory &&
          !(
            params.supportsProtectedReduction === true &&
            (wholePositionProtection || wholePositionBuyProtection)
          ))
      ) {
        return refuse(
          "execution_safety_protection_change_requires_terminal_cancel_and_fresh_position",
        );
      }
      // A listed option contract controls 100 shares. Without the multiplier an option
      // order's notional is understated 100x, so every notional cap (per order, per
      // instrument, gross exposure, daily turnover) would admit 100x the intended size.
      const notional =
        intent.quantity *
        Math.max(intent.referencePrice, intent.limitPrice ?? intent.referencePrice) *
        financeContractMultiplier(intent.instrument);
      const targetAuthorization = intent.targetWeightAuthorization;
      if (targetAuthorization !== undefined) {
        if (
          !Number.isFinite(targetAuthorization.targetWeight) ||
          targetAuthorization.targetWeight < 0 ||
          targetAuthorization.targetWeight > 1 ||
          !Number.isFinite(targetAuthorization.driftBandFraction) ||
          targetAuthorization.driftBandFraction < 0 ||
          targetAuthorization.driftBandFraction > 1 ||
          !Number.isFinite(targetAuthorization.maxOrderNotional) ||
          targetAuthorization.maxOrderNotional < 0 ||
          !positive(facts.account.equity) ||
          !positive(facts.quote.price)
        ) {
          return refuse("execution_safety_target_weight_authorization_invalid");
        }
        const targetValue = targetAuthorization.targetWeight * facts.account.equity;
        const currentValue = facts.positionQuantity * facts.quote.price;
        const signedGap = targetValue - currentValue;
        if (
          !Number.isFinite(targetValue) ||
          !Number.isFinite(currentValue) ||
          !Number.isFinite(signedGap)
        ) {
          return refuse("execution_safety_target_weight_authorization_invalid");
        }
        const expectedSide = signedGap > 0 ? "buy" : signedGap < 0 ? "sell" : undefined;
        // The no-trade band exists to suppress CHURN around a position already held. It must
        // not gate opening or closing one: there is no position to be "near", so the whole gap
        // is new exposure. This mirrors the cycle's `exiting || freshEntry` rule.
        // Measured on 2026-11-11: the paper book had 76 targets, the largest 4.27% of equity,
        // against a 5%-of-equity band, so `outsideBand` was 0 for all 56 buy intents and a
        // diversified book could never open a single position.
        const bandValue =
          currentValue === 0 || targetValue === 0
            ? 0
            : targetAuthorization.driftBandFraction * facts.account.equity;
        const outsideBand = Math.max(0, Math.abs(signedGap) - bandValue);
        const freshNotionalCeiling = Math.min(outsideBand, targetAuthorization.maxOrderNotional);
        if (expectedSide !== intent.side || freshNotionalCeiling <= 0) {
          return refuse("execution_safety_target_weight_drift_no_longer_authorizes_side");
        }
        if (notional > freshNotionalCeiling + 0.01) {
          return refuse("execution_safety_target_weight_drift_authorization_exceeded");
        }
      }
      const exposureIssue = financeExecutionGrossExposureIssue({
        grossExposure: facts.account.grossExposure,
        maxGrossExposure:
          policy.maxGrossExposureEquityMultiple !== undefined
            ? facts.account.equity * policy.maxGrossExposureEquityMultiple
            : policy.maxGrossExposure,
        notional,
        uncertaintyReserve,
        reducing,
      });
      if (exposureIssue) {
        return refuse(exposureIssue);
      }
      if (!reducing) {
        const marginAuthorized = policy.riskModel === "margin_unhedged_spot";
        const utilization = policy.buyingPowerUtilizationFraction;
        // Fully-funded mode keeps the original observed-cash bound. Margin mode swaps it
        // for the policy-bounded share of observed buying power; the gross-exposure cap
        // checked above still bounds total leverage.
        const fundingBudget = marginAuthorized
          ? (facts.account.buyingPower ?? Number.NaN) * (utilization ?? Number.NaN) -
            uncertaintyReserve
          : facts.account.availableCash - uncertaintyReserve;
        if (
          !positive(facts.account.equity - uncertaintyReserve) ||
          !positive(facts.account.peakEquity) ||
          facts.account.peakEquity < facts.account.equity ||
          (marginAuthorized
            ? !Number.isFinite(facts.account.buyingPower) ||
              (facts.account.buyingPower ?? 0) < 0 ||
              !positive(utilization) ||
              (utilization ?? 0) > 1
            : !Number.isFinite(facts.account.availableCash)) ||
          fundingBudget < notional ||
          !positive(policy.maxPortfolioDrawdownFraction) ||
          policy.maxPortfolioDrawdownFraction > 1
        ) {
          return refuse("execution_safety_funding_and_survival_facts_required");
        }
        if (
          (facts.account.peakEquity - facts.account.equity + uncertaintyReserve) /
            facts.account.peakEquity >=
          policy.maxPortfolioDrawdownFraction
        ) {
          return refuse("execution_safety_authorized_drawdown_halt");
        }
        if (
          !positive(budget.maxOrderNotional) ||
          !positive(budget.maxInstrumentNotional) ||
          !Number.isSafeInteger(budget.maxOrdersPerRun) ||
          (budget.maxOrdersPerRun ?? 0) <= 0
        ) {
          return refuse("execution_safety_increase_requires_complete_budget");
        }
      }
      const collarIssue = financeExecutionPriceCollarIssue(intent, facts.quote.price);
      if (collarIssue) {
        return refuse(collarIssue);
      }
      const dayClaims = [...latest.values()].filter(
        (claim) => Date.parse(claim.at) >= now - FINANCE_EXECUTION_DAILY_WINDOW_MS,
      );
      if (
        dayClaims.length + 1 >
        Math.max(FINANCE_EXECUTION_MIN_DAILY_ORDERS, 3 * (budget.maxOrdersPerRun ?? 0))
      ) {
        return refuse("execution_safety_daily_order_count_cap");
      }
      if (!reducing) {
        const dayNotional = dayClaims.reduce(
          (sum, claim) => sum + (Number.isFinite(claim.notional) ? Math.abs(claim.notional) : 0),
          0,
        );
        if (
          dayNotional + notional >
          FINANCE_EXECUTION_DAILY_TURNOVER_EQUITY_MULTIPLE * facts.account.equity
        ) {
          return refuse("execution_safety_daily_turnover_cap");
        }
        const dayOpenEquity = await readOrMarkDayOpenEquity(
          path.join(root, `execution-safety-day-open-${accountKey}.json`),
          financeEtClock(new Date(now)).date,
          facts.account.equity,
        );
        if (
          (dayOpenEquity - facts.account.equity) / dayOpenEquity >=
          FINANCE_EXECUTION_DAILY_LOSS_HALT_FRACTION
        ) {
          return refuse("execution_safety_daily_loss_halt");
        }
      }
      const runClaims = [...latest.values()].filter(
        (claim) => claim.run === intent.runAuthorizationId,
      );
      const instrumentUsed = runClaims
        .filter((claim) => claim.instrument === intent.instrument.trim().toUpperCase())
        .reduce((sum, claim) => sum + claim.notional, 0);
      if (
        (budget.maxOrderNotional !== undefined && notional > budget.maxOrderNotional) ||
        (!reducing &&
          budget.maxInstrumentNotional !== undefined &&
          Math.max(
            instrumentUsed,
            Math.abs(facts.positionQuantity) *
              Math.max(intent.referencePrice, intent.limitPrice ?? intent.referencePrice),
          ) +
            notional >
            budget.maxInstrumentNotional) ||
        (budget.maxOrdersPerRun !== undefined && runClaims.length + 1 > budget.maxOrdersPerRun)
      ) {
        return refuse("execution_safety_durable_budget_exceeded");
      }
      signal.throwIfAborted();
      const claim: FinanceExecutionSafetyClaim = {
        id,
        run: intent.runAuthorizationId,
        instrument: intent.instrument.trim().toUpperCase(),
        notional,
        snapshotId: facts.snapshotId,
        at: new Date().toISOString(),
        status: "reserved",
        binding: {
          accountId: binding.accountId,
          adapterId: binding.adapterId,
          venue: binding.venue,
          intent,
          policy,
          budget,
          ...(facts.reconciliation ? { reconciliation: facts.reconciliation } : {}),
          ...(facts.protectiveOrders
            ? { protectiveOrders: facts.protectiveOrders, positionQuantity: facts.positionQuantity }
            : {}),
          ...(facts.protectiveBuyOrders
            ? {
                protectiveBuyOrders: facts.protectiveBuyOrders,
                positionQuantity: facts.positionQuantity,
              }
            : {}),
        },
      };
      failureStage = "reservation";
      failureOperation = "reserve_execution_claim";
      await appendJournal(key, claim);
      try {
        signal.throwIfAborted();
        const fill = await bounded(
          Promise.resolve().then(() => {
            signal.throwIfAborted();
            const dispatchAt = Date.now();
            if (
              !fresh(facts.observedAt, facts.expiresAt, dispatchAt) ||
              !fresh(
                facts.quote.observedAt,
                facts.quote.expiresAt,
                dispatchAt,
                QUOTE_FORWARD_SKEW_TOLERANCE_MS,
              ) ||
              !ageOkay(facts.observedAt, policy.maxAccountAgeMs, dispatchAt) ||
              !ageOkay(
                facts.quote.observedAt,
                policy.maxQuoteAgeMs,
                dispatchAt,
                QUOTE_FORWARD_SKEW_TOLERANCE_MS,
              ) ||
              !ageOkay(instrumentEvidence.observedAt, policy.maxInstrumentEvidenceAgeMs, dispatchAt)
            ) {
              throw new FinanceExecutionSafetyDispatchError({ executionStage: "pre_dispatch" });
            }
            attemptPhase = "execute";
            failureStage = "execution";
            failureOperation = "execute_order";
            return params.execute(signal, facts);
          }),
          signal,
          // Alpaca joins body cleanup for 1.5s and a noncooperative write for 1.6s.
          1_700,
        );
        if (params.adapterKind === "venue" && !fill.terminalOrderIdentity?.terminal) {
          throw new FinanceExecutionSafetyVenueIdentityError();
        }
        attemptPhase = "receipt";
        failureStage = "receipt";
        failureOperation = "record_execution_receipt";
        const recordedAt = params.recordedAt ?? new Date().toISOString();
        const receipt = structuredClone(params.buildReceipt(fill, recordedAt, binding.accountId));
        await appendJournal(key, {
          ...claim,
          at: new Date().toISOString(),
          status: "confirmed",
          fill,
          adapterKind: params.adapterKind,
          receipt,
          receiptIdentityVersion: "account-v1",
        });
        return { ok: true, fill, receipt };
      } catch (error) {
        const baseAttempt: FinanceExecutionSafetyAttempt =
          attemptPhase !== "receipt" && error instanceof FinanceExecutionSafetyDispatchError
            ? Object.freeze({
                phase: error.executionStage === "pre_dispatch" ? "not_started" : "execute",
                disposition:
                  error.executionStage === "pre_dispatch"
                    ? "not_started"
                    : error.executionStage === "venue_response"
                      ? "definite_rejection"
                      : "outcome_unresolved",
                ...(error.executionStage === "venue_response"
                  ? {
                      venueResponse: Object.freeze({
                        ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
                        ...(error.brokerCode === undefined ? {} : { brokerCode: error.brokerCode }),
                      }),
                    }
                  : {}),
              })
            : Object.freeze({
                phase: attemptPhase,
                disposition: attemptPhase === "not_started" ? "not_started" : "outcome_unresolved",
              });
        const causeKind: FinanceExecutionSafetyErrorKind =
          error instanceof FinanceExecutionSafetyVenueIdentityError
            ? FINANCE_EXECUTION_SAFETY_ERROR_KINDS.venueIdentityUnobserved
            : error instanceof FinanceProtectedReductionError
              ? FINANCE_EXECUTION_SAFETY_ERROR_KINDS.protectedReduction
              : error instanceof FinanceExecutionSafetyDispatchError
                ? FINANCE_EXECUTION_SAFETY_ERROR_KINDS.dispatch
                : FINANCE_EXECUTION_SAFETY_ERROR_KINDS.unclassified;
        const attempt: FinanceExecutionSafetyAttempt = Object.freeze({
          ...baseAttempt,
          errorKind: causeKind,
          ...(error instanceof FinanceProtectedReductionError
            ? { protectedReduction: error.diagnostic }
            : {}),
        });
        failureStage =
          attempt.phase === "not_started"
            ? "reservation"
            : attempt.phase === "receipt"
              ? "receipt"
              : "execution";
        failureOperation =
          attempt.phase === "not_started"
            ? "reserve_execution_claim"
            : attempt.phase === "receipt"
              ? "record_execution_receipt"
              : "execute_order";
        const terminalStatus =
          error instanceof FinanceExecutionSafetyDispatchError &&
          error.executionStage === "pre_dispatch" &&
          attempt.phase === "not_started" &&
          attempt.disposition === "not_started"
            ? "not_started"
            : error instanceof FinanceExecutionSafetyDispatchError &&
                error.executionStage === "venue_response" &&
                attempt.phase === "execute" &&
                attempt.disposition === "definite_rejection"
              ? "rejected"
              : undefined;
        await appendJournal(key, {
          ...claim,
          at: new Date().toISOString(),
          status: terminalStatus ?? "unknown",
          failure: attempt,
        }).catch(() => {
          // The original reservation remains the account-level blocker if this append fails.
          throw new FinanceExecutionSafetyUncertainError(id, error, attempt);
        });
        if (terminalStatus) {
          throw new FinanceExecutionSafetyTerminalFailureError(id, terminalStatus, attempt, error);
        }
        throw new FinanceExecutionSafetyUncertainError(id, error, attempt);
      }
    } finally {
      await lock.release();
    }
  } catch (error) {
    if (error instanceof FinanceExecutionSafetyUncertainError) {
      throw error;
    }
    if (error instanceof FinanceExecutionSafetyTerminalFailureError) {
      throw error;
    }
    if (signal.aborted) {
      return refuse("execution_safety_cancelled_or_expired", {
        stage: failureStage,
        category: "cancelled_or_expired",
        operation: failureOperation,
      });
    }
    if (error instanceof FinanceExecutionSafetyFactsError) {
      return refuse(
        `execution_safety_${error.category}${error.provider ? `:${error.provider.reason}${error.provider.stage ? `:${error.provider.stage}` : ""}` : ""}`,
        {
          stage: failureStage,
          category: error.category,
          operation: failureOperation,
          ...(error.provider ? { provider: { ...error.provider } } : {}),
        },
      );
    }
    return refuse(`execution_safety_${failureStage}_unavailable`, {
      stage: failureStage,
      category: "unexpected",
      operation: failureOperation,
    });
  } finally {
    clearTimeout(timer);
    releaseQueue?.();
    if (key && tail) {
      const queuedKey = key;
      const queuedTail = tail;
      void queuedTail.then(() => {
        if (queues.get(queuedKey) === queuedTail) {
          queues.delete(queuedKey);
        }
      });
    }
  }
}

/** Read one append-only snapshot. A partial record at its captured boundary fails closed.
 * This never edits claims or grants reconciliation authority. */
export async function readFinanceExecutionSafetyClaims(params: {
  stateDir: string;
  accountId: string;
  venue: string;
  signal?: AbortSignal;
}): Promise<readonly FinanceExecutionSafetyClaim[]> {
  params.signal?.throwIfAborted();
  const root = await fs.realpath(params.stateDir);
  const file = path.join(
    root,
    `execution-safety-${digest([params.venue, params.accountId])}.jsonl`,
  );
  return readJournal(file, params.signal);
}

/**
 * Operator-only retirement of one explicitly authorized Paper pending claim.
 * This appends an audit marker; it never represents broker cancellation or fill.
 *
 * `venue` defaults to `alpaca:paper` and must name the claim's own venue. Only a
 * simulation venue can ever be retired here: a real-money claim keeps its unknown
 * outcome until the broker proves it, which is the whole point of the claim.
 */
export async function retireFinancePaperExecutionClaim(params: {
  stateDir: string;
  accountId: string;
  claimId: string;
  authorizationRef: string;
  reason: string;
  brokerObservationRef: string;
  expectedJournalHash: string;
  /** Simulation venue owning the claim. Defaults to `alpaca:paper`. */
  venue?: string;
  signal?: AbortSignal;
}): Promise<Readonly<{ retired: true; alreadyRetired: boolean; journalHash: string }>> {
  if (
    !text(params.accountId) ||
    !text(params.claimId) ||
    !text(params.authorizationRef) ||
    params.authorizationRef.length > 500 ||
    !text(params.reason) ||
    params.reason.length > 1000 ||
    !/^(?:sha256:)?[a-f0-9]{64}$/.test(params.brokerObservationRef) ||
    !/^[a-f0-9]{64}$/.test(params.expectedJournalHash)
  ) {
    throw new Error("invalid Paper execution retirement proof");
  }
  // Retirement is a simulation-only audit marker. A real-money claim must be settled by
  // broker evidence, so a live venue is refused before any journal is read.
  const venue = params.venue ?? "alpaca:paper";
  if (!venue.endsWith(":paper")) {
    throw new Error("only a simulation venue claim can be retired");
  }
  const signal = AbortSignal.any([
    AbortSignal.timeout(30_000),
    ...(params.signal ? [params.signal] : []),
  ]);
  signal.throwIfAborted();
  const root = await fs.realpath(params.stateDir);
  const accountKey = digest([venue, params.accountId]);
  const registeredRoot = accountRoots.get(accountKey);
  if (registeredRoot !== undefined && registeredRoot !== root) {
    throw new Error("execution safety account root conflict");
  }
  accountRoots.set(accountKey, root);
  const file = path.join(root, `execution-safety-${accountKey}.jsonl`);
  const prior = queues.get(file) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const own = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const tail = prior.then(() => own);
  queues.set(file, tail);
  try {
    await bounded(prior, signal);
    signal.throwIfAborted();
    const lock = await acquireFileLock(file, {
      stale: Infinity,
      retries: { retries: 20, factor: 1, minTimeout: 25, maxTimeout: 25 },
    });
    try {
      let raw: string;
      try {
        raw = await fs.readFile(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error("Paper execution retirement claim not found", { cause: error });
        }
        throw new Error("Paper execution retirement journal unavailable", { cause: error });
      }
      const journalHash = createHash("sha256").update(raw).digest("hex");
      if (journalHash !== params.expectedJournalHash) {
        throw new Error("Paper execution retirement journal conflict");
      }
      const journal = parseJournal(raw);
      const latest = new Map<string, FinanceExecutionSafetyClaim>();
      for (const claim of journal) {
        latest.delete(claim.id);
        latest.set(claim.id, claim);
      }
      const claim = latest.get(params.claimId);
      if (!claim?.binding || claim.binding.accountId !== params.accountId) {
        throw new Error("Paper execution retirement claim not found");
      }
      if (claim.status === "operator_retired") {
        const proof = claim.operatorRetirement;
        if (
          proof?.authorizedBy === "user" &&
          proof.authorizationRef === params.authorizationRef &&
          proof.reason === params.reason &&
          proof.brokerObservationRef === params.brokerObservationRef
        ) {
          return { retired: true, alreadyRetired: true, journalHash };
        }
        throw new Error("Paper execution claim already retired under different proof");
      }
      if (
        (claim.status !== "reserved" && claim.status !== "unknown") ||
        claim.adapterKind !== undefined ||
        claim.binding.venue !== venue ||
        claim.id !==
          digest([
            claim.binding.accountId,
            claim.binding.venue,
            claim.binding.intent.runAuthorizationId,
            claim.binding.intent.intentId,
          ])
      ) {
        throw new Error("Paper execution retirement claim is not eligible");
      }
      const { failure: _failure, fill: _fill, receipt: _receipt, ...base } = claim;
      const at = new Date().toISOString();
      const retired: FinanceExecutionSafetyClaim = {
        ...base,
        at,
        status: "operator_retired",
        operatorRetirement: {
          authorizedBy: "user",
          authorizationRef: params.authorizationRef,
          reason: params.reason,
          brokerObservationRef: params.brokerObservationRef,
          retiredAt: at,
          originalStatus: claim.status,
        },
      };
      await appendJournal(file, retired);
      return {
        retired: true,
        alreadyRetired: false,
        journalHash: createHash("sha256")
          .update(await fs.readFile(file))
          .digest("hex"),
      };
    } finally {
      await lock.release();
    }
  } finally {
    releaseQueue();
    void tail.then(() => {
      if (queues.get(file) === tail) {
        queues.delete(file);
      }
    });
  }
}

/** Durable JSON must be checked before any resolver can infer unreserved size. */
function validRecoveryProtection(binding: NonNullable<FinanceExecutionSafetyClaim["binding"]>) {
  const { protectiveOrders, protectiveBuyOrders, positionQuantity, policy } = binding;
  if (
    positionQuantity !== undefined &&
    (!Number.isFinite(positionQuantity) ||
      (positionQuantity < 0 && policy.shortAuthorized !== true))
  ) {
    return false;
  }
  // A long is protected by sell stops; a short by buy-to-cover stops.
  const shortPosition = positionQuantity !== undefined && positionQuantity < 0;
  const orders = shortPosition ? protectiveBuyOrders : protectiveOrders;
  if (orders === undefined) {
    return true;
  }
  if (!Array.isArray(orders)) {
    return false;
  }
  if (!orders.length) {
    return true;
  }
  if (positionQuantity === undefined || positionQuantity === 0) {
    return false;
  }
  if (
    !orders.every((order) => {
      if (!order || typeof order !== "object") {
        return false;
      }
      const type = order.orderType === undefined ? "stop" : order.orderType;
      return (
        text(order.id) &&
        positive(order.quantity) &&
        positive(order.stopPrice) &&
        (type === "stop"
          ? order.limitPrice === undefined
          : type === "stop_limit" &&
            positive(order.limitPrice) &&
            (shortPosition
              ? order.limitPrice >= order.stopPrice
              : order.limitPrice <= order.stopPrice))
      );
    })
  ) {
    return false;
  }
  const size = Math.abs(positionQuantity);
  return (
    new Set(orders.map((order) => order.id)).size === orders.length &&
    orders.reduce((sum, order) => sum + order.quantity, 0) <= size
  );
}

/** Controller-only broker reconciliation under the same lock as order dispatch.
 * No callback result means unresolved, never permission to resend the order. */
export async function reconcileFinanceExecutionClaims(params: {
  stateDir: string;
  accountId: string;
  venue: string;
  signal?: AbortSignal;
  resolve: (
    claim: Readonly<FinanceExecutionSafetyClaim>,
    signal: AbortSignal,
  ) => Promise<FinanceExecutionFill | undefined>;
}) {
  const signal = AbortSignal.any([
    AbortSignal.timeout(30_000),
    ...(params.signal ? [params.signal] : []),
  ]);
  signal.throwIfAborted();
  const root = await fs.realpath(params.stateDir);
  const accountKey = digest([params.venue, params.accountId]);
  const registeredRoot = accountRoots.get(accountKey);
  if (registeredRoot !== undefined && registeredRoot !== root) {
    throw new Error("execution safety account root conflict");
  }
  accountRoots.set(accountKey, root);
  const file = path.join(root, `execution-safety-${accountKey}.jsonl`);
  const prior = queues.get(file) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const own = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const tail = prior.then(() => own);
  queues.set(file, tail);
  try {
    await bounded(prior, signal);
    signal.throwIfAborted();
    const lock = await acquireFileLock(file, {
      stale: Infinity,
      retries: { retries: 20, factor: 1, minTimeout: 25, maxTimeout: 25 },
    });
    const result = { confirmed: [] as string[], unresolved: [] as string[] };
    try {
      const claims = await readFinanceExecutionSafetyClaims(params);
      for (const claim of claims) {
        signal.throwIfAborted();
        if (
          claim.status === "confirmed" ||
          claim.status === "not_started" ||
          claim.status === "rejected" ||
          claim.status === "operator_retired"
        ) {
          continue;
        }
        const binding = claim.binding;
        if (
          !binding ||
          binding.accountId !== params.accountId ||
          binding.venue !== params.venue ||
          !validRecoveryProtection(binding) ||
          claim.id !==
            digest([
              binding.accountId,
              binding.venue,
              binding.intent.runAuthorizationId,
              binding.intent.intentId,
            ])
        ) {
          result.unresolved.push(claim.id);
          continue;
        }
        // Clone before handing a claim to an adapter so it cannot rewrite authority.
        const fill = await bounded(
          Promise.resolve().then(() => params.resolve(structuredClone(claim), signal)),
          signal,
        );
        signal.throwIfAborted();
        if (!fill) {
          result.unresolved.push(claim.id);
          continue;
        }
        if (
          fill.terminalOrderIdentity?.terminal !== true ||
          !text(fill.terminalOrderIdentity.orderId) ||
          !Number.isFinite(fill.filledQuantity) ||
          fill.filledQuantity < 0 ||
          fill.filledQuantity > binding.intent.quantity ||
          !Number.isFinite(fill.fillPrice) ||
          fill.fillPrice < 0 ||
          (fill.filledQuantity > 0 && fill.fillPrice <= 0) ||
          !Number.isFinite(Date.parse(fill.filledAt)) ||
          !text(fill.venueRef)
        ) {
          throw new Error("invalid reconciled terminal fill");
        }
        const { buildFinanceExecutionReceipt } = await import("./finance-execution-adapter.js");
        const at = new Date().toISOString();
        const receipt = buildFinanceExecutionReceipt({
          intent: binding.intent,
          adapter: { id: binding.adapterId, venue: binding.venue, kind: "venue" },
          fill,
          recordedAt: at,
          accountId: binding.accountId,
          identityVersion: "account-v1",
        });
        await appendJournal(file, {
          ...claim,
          at,
          status: "confirmed",
          fill,
          adapterKind: "venue",
          receipt,
          receiptIdentityVersion: "account-v1",
        });
        result.confirmed.push(claim.id);
      }
      return result;
    } finally {
      await lock.release();
    }
  } finally {
    releaseQueue();
    void tail.then(() => {
      if (queues.get(file) === tail) {
        queues.delete(file);
      }
    });
  }
}
