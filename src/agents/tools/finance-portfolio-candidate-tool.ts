/**
 * The model's arbitrary position-target lever.
 *
 * This is the consumer-facing half of "the model may emit any position it wants". The model calls
 * it to record a `FinancePortfolioCandidate` — an instrument, a weight and a stance inside a
 * budgeted strategy sleeve, citing the evidence it reasoned from. It is deliberately generic: it
 * names no strategy, no instrument class, no regime. Pair trades, option structures, cross-asset
 * tilts, single-name punts — all are just "a sleeve, some targets, some evidence" and this tool
 * treats them identically. The system decides nothing about *what* to hold; it only enforces the
 * *envelope*: the sleeve must be budgeted, the evidence must be real, and risk gates still apply.
 *
 * The tool writes to the append-only candidate ledger and returns the recorded ref. It does not
 * place an order, does not edit the plan's budget, does not touch policy, credentials or provider
 * configuration, and confers no execution authority. Capital is actually allocated only later, when
 * the daily cycle composes the candidate against the controller-owned plan.
 */

import { Type } from "@sinclair/typebox";
import {
  appendFinancePortfolioCandidate,
  FINANCE_PORTFOLIO_CANDIDATE_RECORD_SCHEMA,
} from "../finance-portfolio-candidate-ledger.js";
import { resolveFinanceStateDir } from "../finance-state-dir.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readStringParam } from "./common.js";

const NOT_TOUCHED = [
  "no order is placed",
  "no venue is contacted",
  "no credential is read",
  "no policy, provider config or protected memory is modified",
  "no budget allocation is created or changed",
] as const;

const FinancePortfolioCandidateToolSchema = Type.Object({
  /** Budgeted sleeve the candidate belongs to. Composition refuses it unless the active plan allocates positive capital to this id. */
  strategyId: Type.String({ minLength: 1, description: "Budgeted strategy sleeve id." }),
  basis: Type.Union([Type.Literal("business_value"), Type.Literal("price_strategy")], {
    description: "Why this target is sized: a reviewed business valuation or a price/quant signal.",
  }),
  /** Receipt id of the real evidence this candidate cites. Composition requires it to be a supported claim. */
  evidenceReceiptId: Type.String({
    minLength: 1,
    description: "Evidence receipt id the target cites.",
  }),
  targets: Type.Array(
    Type.Object({
      instrument: Type.String({ pattern: "^[A-Z][A-Z0-9.-]{0,20}$" }),
      weight: Type.Number({ minimum: 0, maximum: 1 }),
      stance: Type.Union([
        Type.Literal("accumulate"),
        Type.Literal("reduce"),
        Type.Literal("neutral"),
      ]),
    }),
    { minItems: 1, maxItems: 100 },
  ),
  /** Required when basis is business_value: a reviewed FinanceValueAssessment receipt for the named instrument. */
  valueAssessment: Type.Optional(
    Type.Any({ description: "Reviewed valuation receipt. Required for basis=business_value." }),
  ),
  rationale: Type.Optional(
    Type.String({ maxLength: 2000, description: "Free-text reasoning attached to the emission." }),
  ),
  /** ISO expiry; defaults to observedAt + 24h. null means sticky until replaced. */
  validUntil: Type.Optional(Type.String({ description: "ISO expiry timestamp." })),
  observedAt: Type.Optional(
    Type.String({ description: "ISO observation instant; defaults to now." }),
  ),
  directory: Type.Optional(Type.String({ description: "Finance state directory." })),
});

export function createFinancePortfolioCandidateTool(): AnyAgentTool {
  return {
    label: "Portfolio candidate emission",
    name: "finance_portfolio_candidate",
    description:
      "Emit an arbitrary portfolio candidate for a budgeted strategy sleeve: freely choose instruments, weights and stances and cite the evidence you reasoned from. Persisted to the append-only candidate ledger; budget, evidence and risk gates are enforced when the daily cycle composes the portfolio. Never places an order or edits policy, credentials, budget or provider config.",
    parameters: FinancePortfolioCandidateToolSchema,
    execute: async (_toolCallId: string, args: unknown) => {
      const params = args as Record<string, unknown>;
      const strategyId = readStringParam(params, "strategyId", { required: true });
      const basis = readStringParam(params, "basis", { required: true });
      const evidenceReceiptId = readStringParam(params, "evidenceReceiptId", { required: true });
      const rationale = readStringParam(params, "rationale");
      const directory = readStringParam(params, "directory");
      const observedAt = readStringParam(params, "observedAt") ?? new Date().toISOString();
      const validUntilInput = readStringParam(params, "validUntil");

      if (basis !== "business_value" && basis !== "price_strategy") {
        return jsonResult({
          ok: false,
          reason: "basis must be business_value or price_strategy",
          boundary: "portfolio_candidate_ledger_only_no_execution_or_budget_authority",
          notTouched: NOT_TOUCHED,
        });
      }

      const targets = params.targets;
      if (
        !Array.isArray(targets) ||
        targets.length === 0 ||
        !targets.every(
          (target) =>
            target !== null &&
            typeof target === "object" &&
            typeof (target as Record<string, unknown>).instrument === "string" &&
            typeof (target as Record<string, unknown>).weight === "number" &&
            typeof (target as Record<string, unknown>).stance === "string",
        )
      ) {
        return jsonResult({
          ok: false,
          reason: "targets must be a non-empty array of { instrument, weight, stance }",
          boundary: "portfolio_candidate_ledger_only_no_execution_or_budget_authority",
          notTouched: NOT_TOUCHED,
        });
      }

      const valueAssessment = params.valueAssessment;
      if (basis === "business_value" && valueAssessment === undefined) {
        return jsonResult({
          ok: false,
          reason:
            "basis=business_value requires a reviewed valueAssessment (a matching, recent valuation receipt)",
          boundary: "portfolio_candidate_ledger_only_no_execution_or_budget_authority",
          notTouched: NOT_TOUCHED,
        });
      }

      const validUntil =
        validUntilInput ?? new Date(Date.parse(observedAt) + 24 * 60 * 60 * 1000).toISOString();

      const candidate = {
        strategyId,
        basis,
        evidenceReceiptId,
        targets: targets as Array<{
          instrument: string;
          weight: number;
          stance: "accumulate" | "reduce" | "neutral";
        }>,
        ...(valueAssessment === undefined ? {} : { valueAssessment }),
      };

      const state = resolveFinanceStateDir(directory === undefined ? {} : { directory });
      try {
        const append = await appendFinancePortfolioCandidate(state.directory, {
          kind: "candidate",
          observedAt,
          validUntil,
          ...(rationale === undefined ? {} : { rationale }),
          candidate,
        });
        return jsonResult({
          ok: true,
          appended: append.appended,
          schemaVersion: FINANCE_PORTFOLIO_CANDIDATE_RECORD_SCHEMA,
          ref: append.record.ref,
          sequence: append.record.sequence,
          ledgerDirectory: state.directory,
          resolvedFrom: state.source,
          strategyId,
          basis,
          targetCount: candidate.targets.length,
          validUntil,
          boundary: "portfolio_candidate_ledger_only_no_execution_or_budget_authority",
          notTouched: NOT_TOUCHED,
          note: "Recorded, not executed. Budget gating happens at portfolio composition: strategyId must carry a positive allocation in the active plan, and business_value candidates require a matching recent reviewed valuation. Risk gates still apply before any order.",
        });
      } catch (error) {
        return jsonResult({
          ok: false,
          reason: error instanceof Error ? error.message : String(error),
          boundary: "portfolio_candidate_ledger_only_no_execution_or_budget_authority",
          notTouched: NOT_TOUCHED,
        });
      }
    },
  };
}
