import { createHash } from "node:crypto";
import { runFinanceAlpacaOrder, type FinanceAlpacaRunRequest } from "./finance-alpaca-run.js";
import { parseResearchConclusion } from "./finance-conclusion-intake.js";
import {
  evaluateConclusionToMandate,
  type FinanceConclusionRiskContext,
} from "./finance-conclusion-to-mandate.js";
import { recoverConfirmedFinanceExecutions } from "./finance-execution-recovery.js";
import { FinanceExecutionSafetyTerminalFailureError } from "./finance-execution-safety.js";
import type { FinanceRegime } from "./finance-mandate.js";
import { appendFinanceExecutionReceipt } from "./finance-position-ledger.js";
import { extractFinanceConclusionJson } from "./finance-research-conclusion-prompt.js";
import {
  isReadyFinanceValueAssessment,
  type FinanceValueAssessment,
} from "./finance-value-assessment.js";
import {
  calculateReturnsFromLevels,
  calculateRollingVolatility,
  calculateMaxDrawdown,
} from "./tools/quant-math-tool.js";

export type FinanceResearchEvidence = Readonly<{
  sourceId: string;
  description: string;
  detail: string;
  sourceUrlOrArtifact: string;
  /** Native source time when known; collection time never substitutes for a price observation. */
  sourceTimestamp?: string;
  /** Multiple statements from one issuer/report are not independent corroboration. */
  independenceKey?: string;
  computation?: Readonly<{
    calculationId: string;
    module: string;
    inputSourceIds: readonly string[];
    inputHash?: string;
  }>;
}>;
export type FinanceResearchDailyBars = Readonly<{
  sourceId: string;
  sourceUrlOrArtifact: string;
  rows: readonly Readonly<{ date: string; close: number }>[];
  periodsPerYear: number;
}>;

/** Reuse the existing quantitative functions on qualified native daily bars, not price guesses. */
export function buildFinanceResearchMathEvidence(
  input: FinanceResearchDailyBars,
): readonly FinanceResearchEvidence[] {
  if (
    input.rows.length < 21 ||
    !input.sourceId.trim() ||
    !input.sourceUrlOrArtifact.trim() ||
    !Number.isFinite(input.periodsPerYear) ||
    input.periodsPerYear <= 0 ||
    input.rows.some(
      (row, index) =>
        !/^\d{4}-\d{2}-\d{2}$/u.test(row.date) ||
        !Number.isFinite(Date.parse(row.date)) ||
        !Number.isFinite(row.close) ||
        row.close <= 0 ||
        (index > 0 && row.date <= input.rows[index - 1].date),
    )
  ) {
    return [];
  }
  const levels = input.rows.map((row) => row.close);
  const returns = calculateReturnsFromLevels(levels);
  const volatility = calculateRollingVolatility({
    series: returns.returns,
    window: 20,
    periodsPerYear: input.periodsPerYear,
  });
  const drawdown = calculateMaxDrawdown(levels, "levels");
  const raw = JSON.stringify(input.rows);
  const inputHash = hash(
    JSON.stringify({ rows: input.rows, window: 20, periodsPerYear: input.periodsPerYear }),
  );
  const sourceTimestamp = input.rows.at(-1)!.date;
  const results = [
    {
      module: "calculateReturnsFromLevels",
      result: returns,
      summary: { observations: returns.observations, latestReturn: returns.returns.at(-1) },
    },
    {
      module: "calculateRollingVolatility",
      result: volatility,
      summary: {
        window: 20,
        periodsPerYear: input.periodsPerYear,
        latest: volatility.values.at(-1),
      },
    },
    { module: "calculateMaxDrawdown", result: drawdown, summary: drawdown },
  ];
  return [
    {
      sourceId: input.sourceId,
      sourceUrlOrArtifact: input.sourceUrlOrArtifact,
      sourceTimestamp,
      description: "native historical daily closes, not an execution quote",
      detail: raw,
    },
    ...results.map(({ module, result, summary }) => {
      const calculationId = hash(JSON.stringify({ inputHash, module, result }));
      return {
        sourceId: `${input.sourceId}:${module}`,
        sourceUrlOrArtifact: `calculation:quant_math:${calculationId}`,
        sourceTimestamp,
        description: `computed historical price statistic via quant_math.${module}; not account risk state`,
        detail: JSON.stringify({ ...summary, calculationId, inputHash }),
        computation: {
          calculationId,
          module: `quant_math.${module}`,
          inputHash,
          inputSourceIds: [input.sourceId],
        },
      };
    }),
  ];
}

/**
 * The single venue-agnostic hand-off after the mandate has passed judgement. Both the Alpaca
 * and Moomoo run functions already produce this shape, so the decisive model->mandate logic
 * above stays shared and only the final dispatch is pluggable. Callers own the venue choice;
 * the model never does.
 */
export type FinanceResearchPlacementResult = Readonly<
  | {
      ok: true;
      receipt: import("./finance-execution-adapter.js").FinanceExecutionReceipt;
      notes: readonly string[];
    }
  | {
      ok: false;
      stage: "readiness" | "compile" | "place";
      refusals: readonly string[];
    }
>;
export type FinanceResearchPlacementExecutor = (
  request: Omit<FinanceAlpacaRunRequest, "strategyClass" | "minConviction" | "mode"> & {
    strategyClass?: FinanceAlpacaRunRequest["strategyClass"];
  },
) => Promise<FinanceResearchPlacementResult>;

export type FinanceResearchExecutionControl = Readonly<{
  mode?: "shadow" | "alpaca_paper" | "paper";
  /** Canonical controller-owned finance database root, never from model JSON. */
  stateDirectory?: string;
  recovery?: Readonly<
    Omit<Parameters<typeof recoverConfirmedFinanceExecutions>[0], "ledgerDir" | "signal">
  >;
  riskContext?: FinanceConclusionRiskContext;
  /** Controller-only input. Never populated from model JSON or CLI flags. */
  execution?: Omit<
    FinanceAlpacaRunRequest,
    "conclusion" | "strategyClass" | "minConviction" | "mode"
  >;
  /**
   * Controller-injected final dispatcher. Omitted keeps the legacy Alpaca behaviour, so
   * existing research-turn callers are unchanged. The venue is a controller decision;
   * model output can never select or widen it.
   */
  placementExecutor?: FinanceResearchPlacementExecutor;
  /**
   * Venue-specific resolver for unresolved safety claims during recovery (query the broker for
   * the terminal order). The local receipt replay is venue-agnostic either way. Omitted keeps
   * the legacy Alpaca resolver for backwards compatibility.
   */
  recoveryResolver?: (
    claim: import("./finance-execution-safety.js").FinanceExecutionSafetyClaim,
    signal: AbortSignal,
  ) => Promise<import("./finance-execution-adapter.js").FinanceExecutionFill | undefined>;
}>;
export type FinanceResearchBridgeInput = Readonly<{
  instrument: string;
  assetClass: "us_equity" | "crypto";
  modelText: string;
  researchBasis?: "business_value" | "market_structure";
  valueAssessment?: FinanceValueAssessment;
  evidence: readonly FinanceResearchEvidence[];
  market: { referencePrice: number; referencePriceAt: string };
  equity: number;
  runAuthorizationId: string;
  regime?: FinanceRegime;
}>;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export function matchesFinanceResearchRecoveryProtection(input: {
  instrument: string;
  protection: {
    id: string;
    quantity: number;
    stopPrice: number;
    orderType?: "stop" | "stop_limit";
    limitPrice?: number;
  };
  brokerOrder: Record<string, unknown>;
}): boolean {
  const { protection, brokerOrder } = input;
  const orderType = protection.orderType ?? "stop";
  if (
    ![brokerOrder.qty, brokerOrder.stop_price, brokerOrder.filled_qty].every(
      (value) =>
        (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) &&
        Number.isFinite(Number(value)),
    ) ||
    !protection.id.trim() ||
    (orderType !== "stop" && orderType !== "stop_limit") ||
    !Number.isFinite(protection.quantity) ||
    protection.quantity <= 0 ||
    !Number.isFinite(protection.stopPrice) ||
    protection.stopPrice <= 0 ||
    (orderType === "stop" && protection.limitPrice !== undefined) ||
    (orderType === "stop_limit" &&
      (!Number.isFinite(protection.limitPrice) ||
        protection.limitPrice! <= 0 ||
        protection.limitPrice! > protection.stopPrice))
  ) {
    return false;
  }
  const rawLimitPrice = brokerOrder.limit_price;
  const validRawLimitPrice =
    typeof rawLimitPrice === "number" ||
    (typeof rawLimitPrice === "string" && rawLimitPrice.trim() !== "");
  const limitMatches =
    orderType === "stop_limit"
      ? validRawLimitPrice &&
        Number.isFinite(Number(rawLimitPrice)) &&
        Number(rawLimitPrice) === protection.limitPrice
      : rawLimitPrice === undefined || rawLimitPrice === null;
  return (
    brokerOrder.id === protection.id &&
    brokerOrder.symbol === input.instrument &&
    brokerOrder.side === "sell" &&
    brokerOrder.type === orderType &&
    brokerOrder.time_in_force === "gtc" &&
    Number(brokerOrder.qty) === protection.quantity &&
    Number(brokerOrder.stop_price) === protection.stopPrice &&
    limitMatches &&
    brokerOrder.status === "canceled" &&
    Number(brokerOrder.filled_qty) === 0
  );
}

function parseObservation(raw: unknown): ReturnType<typeof parseResearchConclusion> {
  if (
    typeof raw !== "object" ||
    raw === null ||
    !("direction" in raw) ||
    (raw.direction !== "hold" && raw.direction !== "avoid")
  ) {
    return parseResearchConclusion(raw);
  }
  if (
    !("instrument" in raw) ||
    typeof raw.instrument !== "string" ||
    !("assetClass" in raw) ||
    typeof raw.assetClass !== "string" ||
    !("thesis" in raw) ||
    typeof raw.thesis !== "string" ||
    !raw.thesis.trim() ||
    !("conviction" in raw) ||
    typeof raw.conviction !== "number" ||
    !Number.isFinite(raw.conviction) ||
    raw.conviction < 0 ||
    raw.conviction > 1 ||
    !("evidence" in raw) ||
    !Array.isArray(raw.evidence)
  ) {
    return { ok: false, refusals: ["non-trade research observation is incomplete"] };
  }
  const evidence = raw.evidence.flatMap((ref: unknown) =>
    typeof ref === "object" &&
    ref !== null &&
    "sourceId" in ref &&
    typeof ref.sourceId === "string" &&
    ref.sourceId.trim()
      ? [{ sourceId: ref.sourceId }]
      : [],
  );
  if (evidence.length !== raw.evidence.length || evidence.length < 1) {
    return { ok: false, refusals: ["non-trade research requires source evidence"] };
  }
  return {
    ok: true,
    notes: [],
    conclusion: {
      conclusionId: "non-trade-observation",
      instrument: raw.instrument,
      assetClass: raw.assetClass,
      direction: raw.direction,
      conviction: raw.conviction,
      thesis: raw.thesis,
      evidence,
    },
  };
}

export async function recoverFinanceResearchHistory(control: FinanceResearchExecutionControl) {
  // The recovery binding is venue-agnostic: any declared account/venue pair may recover its
  // own locally-confirmed receipts. Only the broker query for unresolved claims is venue-
  // specific, and that is supplied by `recoveryResolver` (or the legacy Alpaca default).
  if (
    !control.stateDirectory ||
    !control.recovery ||
    !control.recovery.accountId?.trim() ||
    !control.recovery.venue?.trim()
  ) {
    return { ok: false as const, reason: "controller account recovery binding required" };
  }
  const venue = control.recovery.venue;
  const recovery = await recoverConfirmedFinanceExecutions({
    ...control.recovery,
    ledgerDir: control.stateDirectory,
    signal: control.execution?.signal,
    resolvePending:
      control.recovery.resolvePending ??
      control.recoveryResolver ??
      (async (claim, signal) => {
        if (venue !== "alpaca:paper") {
          return undefined;
        }
        if (
          !claim.binding ||
          claim.binding.accountId !== control.recovery?.accountId ||
          claim.binding.venue !== "alpaca:paper" ||
          claim.binding.adapterId !== "alpaca-venue"
        ) {
          return undefined;
        }
        const { resolveFinanceCredentialEnv } = await import("./finance-credential-env.js");
        const { readAlpacaPaperTerminalOrder, recoverAlpacaPaperProtectedReduction } =
          await import("./finance-alpaca-execution-adapter.js");
        const { createFinanceUncachedFetch } = await import("./finance-write-transport.js");
        const env = resolveFinanceCredentialEnv({
          ...process.env,
          LCX_FINANCE_STATE_DIR: control.stateDirectory,
        });
        if (!env.ALPACA_API_KEY_ID || !env.ALPACA_API_SECRET_KEY) {
          return undefined;
        }
        const intent = claim.binding.intent;
        const read = createFinanceUncachedFetch({ directory: control.stateDirectory });
        const shortPosition =
          claim.binding.positionQuantity !== undefined && claim.binding.positionQuantity < 0;
        const protection = shortPosition
          ? claim.binding.protectiveBuyOrders
          : claim.binding.protectiveOrders;
        const originalQuantity =
          claim.binding.positionQuantity === undefined
            ? undefined
            : Math.abs(claim.binding.positionQuantity);
        if (
          (shortPosition ? intent.side === "buy" : intent.side === "sell") &&
          protection?.length &&
          (originalQuantity === undefined ||
            intent.quantity >
              originalQuantity - protection.reduce((sum, order) => sum + order.quantity, 0))
        ) {
          if (
            originalQuantity === undefined ||
            protection.reduce((sum, order) => sum + order.quantity, 0) !== originalQuantity
          ) {
            return undefined;
          }
          // Research history has read authority only. Protection restoration
          // remains with the controller's explicitly supplied recovery resolver.
          return recoverAlpacaPaperProtectedReduction({
            accountId: claim.binding.accountId,
            intent,
            positionQuantity: originalQuantity,
            protections: protection,
            credentials: { keyId: env.ALPACA_API_KEY_ID, secret: env.ALPACA_API_SECRET_KEY },
            read,
            signal,
            allowProtectionRestore: false,
            postJson: () => {
              throw new Error("research history recovery write authority unavailable");
            },
          });
        }
        return readAlpacaPaperTerminalOrder({
          accountId: claim.binding.accountId,
          intent,
          credentials: { keyId: env.ALPACA_API_KEY_ID, secret: env.ALPACA_API_SECRET_KEY },
          read,
          signal,
        });
      }),
  });
  return {
    ok:
      recovery.pendingReconciliation.length === 0 &&
      recovery.legacyUnsupported.length === 0 &&
      recovery.failures.length === 0,
    recovery,
  };
}

/** Existing research/mandate and venue seams, joined only by controller-owned authority. */
export async function runFinanceResearchExecutionBridge(
  input: FinanceResearchBridgeInput,
  control: FinanceResearchExecutionControl = {},
) {
  const evidenceReceipt = input.evidence.map((item) => ({
    sourceId: item.sourceId,
    sourceUrlOrArtifact: item.sourceUrlOrArtifact,
    sourceTimestamp: item.sourceTimestamp,
    independenceKey: item.independenceKey,
    detailHash: hash(item.detail),
    computation: item.computation,
  }));
  const receipt = {
    modelOutputHash: hash(input.modelText),
    evidence: evidenceReceipt,
    researchBasis: input.researchBasis,
    valueAssessment: input.valueAssessment,
  };
  const extracted = extractFinanceConclusionJson(input.modelText);
  const intake = parseObservation(extracted);
  if (!intake.ok) {
    return { status: "refused" as const, receipt, refusals: intake.refusals };
  }
  const conclusion = intake.conclusion;
  if (conclusion.instrument !== input.instrument || conclusion.assetClass !== input.assetClass) {
    return {
      status: "refused" as const,
      receipt,
      refusals: ["model conclusion changed the authorized instrument or asset class"],
    };
  }
  const available = new Map(input.evidence.map((item) => [item.sourceId, item]));
  if (
    available.size !== input.evidence.length ||
    conclusion.evidence.some((ref) => {
      const item = available.get(ref.sourceId);
      return !item || !item.detail.trim() || !item.sourceUrlOrArtifact.trim();
    })
  ) {
    return {
      status: "refused" as const,
      receipt,
      refusals: [
        "model citations must resolve to actual collected evidence with source provenance",
      ],
    };
  }
  const rawEvidence =
    typeof extracted === "object" &&
    extracted !== null &&
    "evidence" in extracted &&
    Array.isArray(extracted.evidence)
      ? extracted.evidence
      : [];
  const invalidCalculation = rawEvidence.some((ref: unknown) => {
    if (typeof ref !== "object" || ref === null || !("calculationId" in ref)) {
      return false;
    }
    const sourceId = "sourceId" in ref && typeof ref.sourceId === "string" ? ref.sourceId : "";
    const calculation = available.get(sourceId)?.computation;
    return (
      !calculation ||
      ref.calculationId !== calculation.calculationId ||
      !calculation.module.trim() ||
      calculation.inputSourceIds.length === 0 ||
      calculation.inputSourceIds.some((id) => id === sourceId || !available.has(id))
    );
  });
  if (invalidCalculation) {
    return {
      status: "refused" as const,
      receipt,
      refusals: [
        "claimed calculation must match a collected calculation receipt and its input evidence",
      ],
    };
  }

  // Derived calculations retain their parents: two IDs over the same bars are one source.
  const roots = (id: string, visiting: ReadonlySet<string> = new Set()): readonly string[] => {
    if (visiting.has(id)) {
      throw new Error("cyclic evidence lineage");
    }
    const item = available.get(id);
    if (!item) {
      throw new Error("missing evidence parent");
    }
    const parents = item.computation?.inputSourceIds;
    if (!parents) {
      return [item.independenceKey ?? item.sourceUrlOrArtifact];
    }
    if (parents.length === 0) {
      throw new Error("calculation has no input evidence");
    }
    const next = new Set([...visiting, id]);
    return parents.flatMap((parent) => roots(parent, next));
  };
  try {
    const independentSources = new Set(conclusion.evidence.flatMap((ref) => roots(ref.sourceId)));
    if (
      independentSources.size < 2 &&
      conclusion.direction !== "hold" &&
      conclusion.direction !== "avoid"
    ) {
      return {
        status: "refused" as const,
        receipt,
        refusals: [
          "fewer than two independent evidence roots; derived calculations do not create new market corroboration",
        ],
      };
    }
  } catch (error) {
    return {
      status: "refused" as const,
      receipt,
      refusals: [error instanceof Error ? error.message : "invalid evidence lineage"],
    };
  }
  if (conclusion.direction === "hold" || conclusion.direction === "avoid") {
    return { status: "shadow" as const, disposition: "no_trade" as const, receipt, conclusion };
  }

  if (
    input.researchBasis === "business_value" &&
    (!isReadyFinanceValueAssessment(input.valueAssessment) ||
      input.valueAssessment.instrument !== input.instrument ||
      input.valueAssessment.referencePrice !== input.market.referencePrice)
  ) {
    return {
      status: "refused" as const,
      receipt,
      refusals: [
        "business-value trade requires sourced operating facts, computed scenarios and passing opposing review",
      ],
    };
  }

  if (
    input.researchBasis === "business_value" &&
    (!extracted ||
      typeof extracted !== "object" ||
      !("valueAssessmentId" in extracted) ||
      extracted.valueAssessmentId !== input.valueAssessment?.receiptId ||
      !conclusion.evidence.some((ref) =>
        input.valueAssessment?.facts?.sourceIds.includes(ref.sourceId),
      ))
  ) {
    return {
      status: "refused" as const,
      receipt,
      refusals: [
        "value conclusion must consume the current valuation receipt and cite operating evidence",
      ],
    };
  }

  // Execution is triggered by a declared mode, never by model JSON. `alpaca_paper` is the
  // legacy mode; `paper` requires a controller-injected executor so the venue is an explicit
  // controller choice. `shadow` and absent never place.
  const execute =
    control.mode === "alpaca_paper" ||
    (control.mode === "paper" && control.placementExecutor !== undefined);
  if (
    execute &&
    (!control.execution?.createSafetyContext || !control.stateDirectory || !control.recovery)
  ) {
    return {
      status: "blocked" as const,
      receipt,
      refusals: [
        "trusted execution controller unavailable; model JSON and CLI labels cannot authorize placement",
      ],
    };
  }
  if (execute) {
    const recovery = await recoverFinanceResearchHistory(control);
    if (!recovery.ok) {
      return {
        status: "blocked" as const,
        receipt,
        recovery,
        refusals: [
          "stored execution claims require reconciliation or receipt recovery before another dispatch",
        ],
      };
    }
  }
  const execution = execute ? control.execution : undefined;
  const decision = evaluateConclusionToMandate({
    raw: extracted,
    referencePrice: execution?.market.referencePrice ?? input.market.referencePrice,
    referencePriceAt: execution?.market.referencePriceAt ?? input.market.referencePriceAt,
    equity: execution?.equity ?? input.equity,
    runAuthorizationId: execution?.runAuthorizationId ?? input.runAuthorizationId,
    ...(execution?.quantityOverride === undefined
      ? {}
      : { quantityOverride: execution.quantityOverride }),
    riskContext: control.riskContext,
    ...(input.regime === undefined ? {} : { regime: input.regime }),
  });
  if (!decision.ok || !decision.passed) {
    return {
      status: "refused" as const,
      receipt,
      decision,
      refusals: decision.ok ? decision.mandate.reasons : decision.refusals,
    };
  }
  if (!execution) {
    return { status: "shadow" as const, receipt, decision };
  }
  try {
    const placementRequest = {
      ...execution,
      conclusion: decision.conclusion,
      ...(decision.strategyClass === "unknown" ? {} : { strategyClass: decision.strategyClass }),
    };
    const placement = control.placementExecutor
      ? await control.placementExecutor(placementRequest)
      : await runFinanceAlpacaOrder({ ...placementRequest, mode: "paper" });
    if (placement.ok) {
      try {
        const persisted = await appendFinanceExecutionReceipt(
          control.stateDirectory!,
          placement.receipt,
        );
        return { status: "placed" as const, receipt, decision, placement, persistence: persisted };
      } catch (error) {
        return {
          status: "executed_persistence_pending" as const,
          receipt,
          decision,
          placement,
          recovery: {
            stateDirectory: control.stateDirectory,
            receiptId: placement.receipt.receiptId,
            action: "append existing receipt only; do not redispatch",
          },
          persistenceError: error instanceof Error ? error.message : String(error),
        };
      }
    }
    return {
      status: placement.ok ? ("placed" as const) : ("refused" as const),
      receipt,
      decision,
      placement,
    };
  } catch (error) {
    if (error instanceof FinanceExecutionSafetyTerminalFailureError) {
      return {
        status: "refused" as const,
        receipt,
        decision,
        refusals: [error.status === "rejected" ? "venue_rejected_order" : "dispatch_not_started"],
      };
    }
    return {
      status: "unknown" as const,
      receipt,
      decision,
      refusals: [error instanceof Error ? error.message : String(error)],
    };
  }
}
