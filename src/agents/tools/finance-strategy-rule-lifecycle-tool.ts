import { Type } from "@sinclair/typebox";
import { resolveFinanceStateDir } from "../finance-state-dir.js";
import { activateImplementedFinanceStrategyRule } from "../finance-strategy-implementation.js";
import {
  declareFinanceStrategyRule,
  retireFinanceStrategyRule,
} from "../finance-strategy-rule-ledger.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readStringArrayParam, readStringParam } from "./common.js";

export const FINANCE_STRATEGY_RULE_LIFECYCLE_SCHEMA_VERSION =
  "lcx_finance_strategy_rule_lifecycle_v1" as const;

const NOT_TOUCHED = [
  "no order is placed",
  "no venue is contacted",
  "no credential is read",
  "no policy, provider config or protected memory is modified",
] as const;

const FinanceStrategyRuleLifecycleSchema = Type.Object({
  action: Type.Union([Type.Literal("declare"), Type.Literal("activate"), Type.Literal("retire")]),
  directory: Type.Optional(
    Type.String({ description: "Finance state directory holding the strategy rule ledger." }),
  ),
  ruleId: Type.String({ description: "Rule identity to declare, activate or retire." }),
  form: Type.Optional(
    Type.String({ description: "Declared form. Activation requires an implemented form." }),
  ),
  formVersion: Type.Optional(Type.String({ description: "Declared form version." })),
  displayName: Type.Optional(Type.String()),
  instruments: Type.Optional(
    Type.Array(Type.String(), {
      description: "Instruments the rule may trade. Empty admits none.",
    }),
  ),
  emits: Type.Optional(Type.String({ description: "What the rule produces, e.g. paper_signal." })),
  schedule: Type.Optional(
    Type.Any({ description: "Declared schedule object, e.g. { kind: 'intraday' }." }),
  ),
  body: Type.Optional(
    Type.Any({ description: "Form-specific payload. Validated by the implementing owner." }),
  ),
  provenance: Type.Optional(Type.Any({ description: "Origin, revision and notes." })),
  reason: Type.Optional(Type.String({ description: "Why this lifecycle act is taken." })),
  observedAt: Type.Optional(Type.String({ description: "ISO instant for the record." })),
});

/**
 * Strategy lifecycle authority for the model.
 *
 * This is the narrow, auditable form of "the model may change the strategy": it appends
 * to the append-only rule ledger, and activation still requires an implemented form and a
 * contract the owner's validator accepts. It cannot touch policy, credentials, provider
 * configuration, protected memory, or place an order. Retiring only removes authority.
 */
export function createFinanceStrategyRuleLifecycleTool(): AnyAgentTool {
  return {
    label: "Strategy rule lifecycle",
    name: "finance_strategy_rule_lifecycle",
    description:
      "Declare, activate or retire a strategy rule in the append-only ledger. " +
      "Activation requires an implemented form; an unimplemented form is refused rather than substituted. " +
      "Retiring only removes authority. It never places an order and never edits policy, credentials or provider config.",
    parameters: FinanceStrategyRuleLifecycleSchema,
    execute: async (_toolCallId: string, args: unknown) => {
      const params = args as Record<string, unknown>;
      const action = readStringParam(params, "action", { required: true });
      const ruleId = readStringParam(params, "ruleId", { required: true });
      const directory = readStringParam(params, "directory");
      const observedAt = readStringParam(params, "observedAt") ?? new Date().toISOString();
      const reason = readStringParam(params, "reason");
      const state = resolveFinanceStateDir(directory === undefined ? {} : { directory });
      const base = {
        schemaVersion: FINANCE_STRATEGY_RULE_LIFECYCLE_SCHEMA_VERSION,
        action,
        ruleId,
        ledgerDirectory: state.directory,
        resolvedFrom: state.source,
        observedAt,
        boundary: "strategy_rule_ledger_only_no_policy_or_order_authority",
        notTouched: NOT_TOUCHED,
      };

      try {
        if (action === "declare") {
          const form = readStringParam(params, "form", { required: true });
          const emits = readStringParam(params, "emits", { required: true });
          const instruments = readStringArrayParam(params, "instruments") ?? [];
          const schedule = params.schedule;
          if (typeof schedule !== "object" || schedule === null || Array.isArray(schedule)) {
            return jsonResult({
              ...base,
              ok: false,
              reason: "declare requires a schedule object",
            });
          }
          if (
            typeof params.body !== "object" ||
            params.body === null ||
            Array.isArray(params.body)
          ) {
            return jsonResult({ ...base, ok: false, reason: "declare requires a body object" });
          }
          const append = await declareFinanceStrategyRule(state.directory, {
            kind: "declared",
            ruleId,
            form,
            ...(readStringParam(params, "formVersion") === undefined
              ? {}
              : { formVersion: readStringParam(params, "formVersion") }),
            ...(readStringParam(params, "displayName") === undefined
              ? {}
              : { displayName: readStringParam(params, "displayName") }),
            instruments,
            emits,
            schedule,
            body: params.body,
            ...(params.provenance === undefined ? {} : { provenance: params.provenance }),
            observedAt,
          });
          return jsonResult({
            ...base,
            ok: true,
            appended: append.appended,
            state: "draft",
            next: "A draft is not authorised to run. Activate it separately; activation validates the implemented form.",
          });
        }

        if (action === "activate") {
          const append = await activateImplementedFinanceStrategyRule(state.directory, {
            kind: "activated",
            ruleId,
            ...(reason === undefined ? {} : { reason }),
            observedAt,
          });
          return jsonResult({
            ...base,
            ok: true,
            appended: append.appended,
            state: "active",
            note: "Activation admits the rule to its declared Paper scope; every execution gate still applies.",
          });
        }

        const append = await retireFinanceStrategyRule(state.directory, {
          kind: "retired",
          ruleId,
          ...(reason === undefined ? {} : { reason }),
          observedAt,
        });
        return jsonResult({
          ...base,
          ok: true,
          appended: append.appended,
          state: "retired",
          note: "Retirement removes authority; it does not close an existing position.",
        });
      } catch (error) {
        return jsonResult({
          ...base,
          ok: false,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}
