import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Type } from "@sinclair/typebox";
import { loadConfig } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/config.js";
import { getAgentRunContext } from "../../infra/agent-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  FINANCE_BRAIN_MODULES,
  financeBrainModuleCatalog,
  parseFinanceModuleSelection,
} from "../finance-brain-orchestration.js";
import {
  FINANCE_DECISION_MODES,
  FINANCE_STRATEGY_STAGES,
  type FinanceDecisionMode,
  type FinanceStrategyStage,
} from "../finance-decision-policy.js";
import {
  createFinanceModelWorkflow,
  type FinanceWorkflowSlotModels,
} from "../finance-model-workflow.js";
import { buildFinanceHistoricalResearchFeedback } from "../finance-research-evidence.js";
import { runFinanceResearchRun } from "../finance-research-runner.js";
import { resolveWorkspaceRoot } from "../workspace-dir.js";
import { jsonResult, readStringParam, ToolInputError, type AnyAgentTool } from "./common.js";

const targetCollectionSchema = Type.Object({
  collection: Type.String({ minLength: 1, maxLength: 64 }),
  seriesId: Type.Optional(Type.String({ maxLength: 256 })),
  fromDate: Type.Optional(Type.String({ maxLength: 32 })),
  toDate: Type.Optional(Type.String({ maxLength: 32 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 250 })),
  freshnessMaxMinutes: Type.Number({ minimum: 1, maximum: 60 * 24 * 366 }),
});

const targetSchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 128 }),
  sourceAdapterIds: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 32 }),
  ),
  instrument: Type.String({ minLength: 1, maxLength: 64 }),
  assetClass: Type.String({ minLength: 1, maxLength: 64 }),
  realtime: Type.Optional(
    Type.Union([
      Type.Literal(false),
      Type.Partial(
        Type.Object({
          freshnessMaxMinutes: Type.Number({ minimum: 1, maximum: 60 * 24 * 366 }),
          crossSourceSkewMaxMinutes: Type.Number({ minimum: 0, maximum: 60 * 24 * 366 }),
          requireOfficialReference: Type.Boolean(),
        }),
      ),
    ]),
  ),
  collections: Type.Optional(Type.Array(targetCollectionSchema, { maxItems: 16 })),
});

const moduleCompositionSchema = Type.Object(
  {
    nodes: Type.Array(
      Type.Object(
        {
          id: Type.String({ minLength: 1, maxLength: 64, pattern: "^[a-z][a-z0-9_-]*$" }),
          moduleId: Type.Union(FINANCE_BRAIN_MODULES.map(({ id }) => Type.Literal(id))),
          dependsOn: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 24 }),
          // Optional quant_lab computation for the quant_math module. Declared on the internal
          // plan type but rejected here by additionalProperties:false, which is why an action
          // chosen by the model never survived the tool's own input schema.
          action: Type.Optional(Type.String({ minLength: 1, maxLength: 96 })),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 24 },
    ),
    maxReplans: Type.Optional(Type.Integer({ minimum: 0, maximum: 2 })),
  },
  {
    additionalProperties: false,
    description:
      "Finite analytical module DAG. It cannot grant tools, provider access, memory writes, or execution authority.",
  },
);

const schema = Type.Object({
  ask: Type.String({ minLength: 1, maxLength: 12_000 }),
  asOf: Type.String({ description: "Explicit ISO timestamp for the research evidence window" }),
  /**
   * Data-time boundary. Default historical: asOf is a knowledge cutoff. Use
   * live_now only when asOf is the actual capture time; sources without a
   * point-in-time snapshot (e.g. public index constituents) require it.
   */
  asOfMode: Type.Optional(Type.Union([Type.Literal("historical"), Type.Literal("live_now")])),
  targets: Type.Optional(Type.Array(targetSchema, { maxItems: 64 })),
  /**
   * Answer-authority mode. `research_only` stays the compatibility default; the
   * candidate modes only widen what the frozen decision packet may contain and
   * never grant broker, wallet, or execution authority.
   */
  decisionMode: Type.Optional(Type.Union(FINANCE_DECISION_MODES.map((mode) => Type.Literal(mode)))),
  /**
   * Declared research maturity stage. When present it binds the mode: a method that has only
   * reached `paper_candidate` may not be written up as `conditional_trade_candidate`.
   */
  strategyStage: Type.Optional(
    Type.Union(FINANCE_STRATEGY_STAGES.map((stage) => Type.Literal(stage))),
  ),
  moduleSelection: Type.Optional(
    Type.Object(
      {
        moduleIds: Type.Array(Type.Union(FINANCE_BRAIN_MODULES.map(({ id }) => Type.Literal(id))), {
          minItems: 1,
          maxItems: FINANCE_BRAIN_MODULES.length,
          uniqueItems: true,
        }),
        rationale: Type.String({ minLength: 1, maxLength: 2000 }),
        composition: Type.Optional(moduleCompositionSchema),
      },
      {
        additionalProperties: false,
        description:
          "Optional analytical module composition in preferred order, replacing rule-suggested domain lenses. Required risk, evidence and review gates remain. Use feedback from a previous run to revise the composition; this does not dispatch module tools, change data targets or authorize execution. Supply targets separately when different evidence is needed.",
      },
    ),
  ),
  live: Type.Optional(Type.Boolean({ default: false })),
  fullReview: Type.Optional(
    Type.Boolean({
      default: false,
      description:
        "Opt into the full multi-stage review DAG. By default the LLM research draft is returned directly as the answer; gates are retained as diagnostics. No execution authority is granted either way.",
    }),
  ),
  executeModules: Type.Optional(
    Type.Boolean({
      default: false,
      description:
        "When true, dispatch the bounded module DAG against the fetched evidence and attach per-node receipts. This remains research-only and does not grant execution authority.",
    }),
  ),
  maxModelCalls: Type.Optional(Type.Integer({ minimum: 1, maximum: 48, default: 24 })),
  maxApiCalls: Type.Optional(Type.Integer({ minimum: 1, maximum: 64, default: 32 })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 1_200_000, default: 600_000 })),
});

function boundedInteger(
  params: Record<string, unknown>,
  key: string,
  fallback: number,
  max: number,
  min = 1,
): number {
  const value = params[key] ?? fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ToolInputError(`${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/** All channel plugins use the same agent tool; transport never owns research or model selection. */
export function createFinanceResearchRunTool(options?: {
  workspaceDir?: string;
  /** Trusted host context, excluded from the model-visible schema. */
  agentDir?: string;
  config?: OpenClawConfig;
  slotModels?: FinanceWorkflowSlotModels;
  executeResearch?: typeof runFinanceResearchRun;
  /** Independently supplied host context, not part of the model-visible schema. */
  agentRunId?: string;
  agentSessionKey?: string;
}): AnyAgentTool {
  const workspace = resolveWorkspaceRoot(options?.workspaceDir);
  const hostRunId = options?.agentRunId;
  const hostSessionKey = options?.agentSessionKey;
  const safeIdentity = (value: unknown): value is string =>
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    value.trim() === value &&
    Array.from(value).every(
      (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
    );
  return {
    name: "finance_research_run",
    label: "Finance Research Workflow",
    description:
      "Plan or explicitly execute the canonical finance research workflow with configured models, independent review and finding closure. Works through any channel's normal agent tool dispatch. Planning is the default; live=true permits bounded source/model calls. decisionMode selects the answer authority (research_only by default; the candidate modes may produce a reviewable strategy or conditional buy/sell candidate) and never grants broker, wallet, or execution authority. strategyStage declares how far a method has been verified (method_only / research_candidate / paper_candidate / conditional_trade_candidate) and binds which decisionMode it may be written up in. moduleSelection composes registered analytical modules while required risk/math/review lanes remain; executeModules explicitly dispatches their existing bounded tools against fetched evidence and returns per-node receipts. The bounded reviewFeedback preserves original Quality and module diagnostic gaps with exact receipt pointers and SHA. Consume decision-dependent gaps in the next moduleSelection or targets, or stop; it does not trigger retries, expand budgets or prove adoption. Partial or conflicted sources may support conditional research candidates while original quality flags remain visible; candidate status is not verified data or execution readiness. An already-authorized automatic controller may consume the candidate and execute after its separate order checks pass; this research tool itself does not place orders, and auxiliary uncertainty is not a permanent system-wide trading veto. When quoting observed numbers from this receipt, optionally append a figures JSON fence and a finance_evidence JSON fence {toolCallId,receiptSha256,snapshotPointer,instrument,asOf,accountId?}; snapshotPointer must name the exact /batch/jobs/N/receipt/snapshot inspected, and accountId must come from its original portfolioContext when applicable. This explicit reference lets the reply host check the declared figures; a receipt hash is content identity, not source truth. Unreferenced text is not counted as evidence adoption. Returns a local receipt, never sends a platform message or claims model learning or external delivery.",
    parameters: schema,
    execute: async (toolCallId, args, callerSignal) => {
      callerSignal?.throwIfAborted();
      // Copy the session string: getAgentRunContext returns a mutable map entry.
      const registeredOnEntry = safeIdentity(hostRunId)
        ? getAgentRunContext(hostRunId)?.sessionKey
        : undefined;
      const params = args as Record<string, unknown>;
      const ask = readStringParam(params, "ask", { required: true });
      const asOf = readStringParam(params, "asOf", { required: true });
      if (ask.length > 12_000 || !Number.isFinite(Date.parse(asOf))) {
        throw new ToolInputError("ask must be bounded and asOf must be a valid timestamp");
      }
      if (
        (params.live !== undefined && typeof params.live !== "boolean") ||
        (params.executeModules !== undefined && typeof params.executeModules !== "boolean")
      ) {
        throw new ToolInputError("live and executeModules must be booleans");
      }
      if (
        params.asOfMode !== undefined &&
        params.asOfMode !== "historical" &&
        params.asOfMode !== "live_now"
      ) {
        throw new ToolInputError("asOfMode must be historical or live_now");
      }
      if (params.executeModules === true && params.live !== true) {
        throw new ToolInputError(
          "executeModules requires live=true so module tools receive fetched evidence",
        );
      }
      const rawDecisionMode = params.decisionMode;
      if (
        rawDecisionMode !== undefined &&
        !FINANCE_DECISION_MODES.includes(rawDecisionMode as FinanceDecisionMode)
      ) {
        throw new ToolInputError(
          `decisionMode must be one of ${FINANCE_DECISION_MODES.join(", ")}`,
        );
      }
      const decisionMode = rawDecisionMode as FinanceDecisionMode | undefined;
      const rawStrategyStage = params.strategyStage;
      if (
        rawStrategyStage !== undefined &&
        !FINANCE_STRATEGY_STAGES.includes(rawStrategyStage as FinanceStrategyStage)
      ) {
        throw new ToolInputError(
          `strategyStage must be one of ${FINANCE_STRATEGY_STAGES.join(", ")}`,
        );
      }
      const strategyStage = rawStrategyStage as FinanceStrategyStage | undefined;
      const moduleSelection = parseFinanceModuleSelection(params.moduleSelection);
      const maxModelCalls = boundedInteger(params, "maxModelCalls", 24, 48);
      const maxApiCalls = boundedInteger(params, "maxApiCalls", 32, 64);
      const timeoutMs = boundedInteger(params, "timeoutMs", 600_000, 1_200_000, 1_000);
      const targets = params.targets as Parameters<
        typeof runFinanceResearchRun
      >[0]["input"]["targets"];
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error("finance workflow deadline exceeded")),
        timeoutMs,
      );
      const signal = callerSignal
        ? AbortSignal.any([callerSignal, controller.signal])
        : controller.signal;
      const callKey = createHash("sha256").update(toolCallId).digest("hex").slice(0, 16);
      const receiptPath = path.join(
        workspace,
        "state",
        "finance-research-runs",
        `${callKey}-${randomUUID()}.json`,
      );
      try {
        const executeResearch = options?.executeResearch ?? runFinanceResearchRun;
        const workflow =
          params.live === true
            ? createFinanceModelWorkflow(options?.config ?? loadConfig(), {
                agentDir: options?.agentDir,
                slotModels: options?.slotModels,
                maxCalls: maxModelCalls,
                maxTokens: 8_192,
              })
            : undefined;
        const receipt = await executeResearch({
          input: {
            ask,
            asOf,
            ...(params.asOfMode !== undefined ? { asOfMode: params.asOfMode } : {}),
            ...(targets ? { targets } : {}),
            ...(decisionMode ? { decisionMode } : {}),
            ...(strategyStage ? { strategyStage } : {}),
            // Pass the caller's raw selection, not the object normalized above: the runner parses
            // it again, and re-parsing an already-normalized composition (which carries topology
            // fields) trips the authority-field guard. The runner is the single parse owner.
            ...(moduleSelection ? { moduleSelection } : {}),

            ...(params.executeModules === true ? { executeModules: true } : {}),
          },
          workspaceDir: workspace,
          signal,
          liveFetch: params.live === true,
          allowProviderCalls: params.live === true,
          // Same direct-answer default as the operator CLI. The full review DAG is an
          // explicit opt-in elsewhere; here the tool's job is to return research text.
          directAnswer: params.fullReview !== true,
          batchOptions: { maxApiCalls, retry: { attempts: 1 } },
          ...(workflow
            ? { modelRouting: workflow.routing, qualityModelRouting: workflow.routing }
            : {}),
        });
        signal.throwIfAborted();
        await fs.mkdir(path.dirname(receiptPath), { recursive: true });
        signal.throwIfAborted();
        const originalPayloadBytes = `${JSON.stringify(receipt, null, 2)}\n`;
        const currentRegisteredSession = safeIdentity(hostRunId)
          ? getAgentRunContext(hostRunId)?.sessionKey
          : undefined;
        const identityGap =
          !safeIdentity(hostRunId) || !safeIdentity(hostSessionKey) || !safeIdentity(toolCallId)
            ? "host_identity_missing_or_invalid"
            : registeredOnEntry === undefined
              ? "host_context_missing_on_entry"
              : registeredOnEntry !== hostSessionKey
                ? "host_context_session_conflict_on_entry"
                : currentRegisteredSession === undefined
                  ? "host_context_disappeared"
                  : currentRegisteredSession !== registeredOnEntry
                    ? "host_context_session_changed"
                    : undefined;
        const custodyBoundary =
          "host_tool_invocation_custody_only_not_business_or_account_identity";
        const toolInvocation = identityGap
          ? {
              schemaVersion: "finance_research_tool_invocation_v1",
              status: "not_observed" as const,
              boundary: custodyBoundary,
              reason: identityGap,
            }
          : {
              schemaVersion: "finance_research_tool_invocation_v1",
              status: "observed" as const,
              boundary: custodyBoundary,
              caller: { runId: hostRunId, sessionKey: hostSessionKey, toolCallId },
              native: {
                batchCorrelationId: receipt.batch?.correlationId,
                qualityRunId: receipt.quality?.runId,
              },
              contextValidation: "matched_on_entry_and_before_receipt_publication",
              payloadSha256: createHash("sha256").update(originalPayloadBytes).digest("hex"),
              payloadHashBoundary: "native_receipt_json_without_toolInvocation_plus_final_newline",
            };
        // Legacy/unknown callers keep the original payload. Only checked host custody is persisted.
        const receiptBytes =
          toolInvocation.status === "observed"
            ? `${JSON.stringify({ ...receipt, toolInvocation }, null, 2)}\n`
            : originalPayloadBytes;
        const receiptSha256 = createHash("sha256").update(receiptBytes).digest("hex");
        await fs.writeFile(receiptPath, receiptBytes, {
          mode: 0o600,
          flag: "wx",
        });
        signal.throwIfAborted();
        return jsonResult({
          receiptPath,
          receiptSha256,
          financeEvidenceReferenceContract: {
            optional: true,
            fence: "finance_evidence",
            fields: [
              "toolCallId",
              "receiptSha256",
              "snapshotPointer",
              "instrument",
              "asOf",
              "accountId?",
            ],
            snapshotPointer: "/batch/jobs/N/receipt/snapshot",
            figuresFence: "figures",
            scope:
              "actual current tool call; hash binds content, not source truth or execution authority",
          },
          status: "status" in receipt ? receipt.status : "unknown",
          reviewFeedback: buildFinanceHistoricalResearchFeedback({
            receipt,
            sourceRef: receiptPath,
            sourceSha256: receiptSha256,
          }),
          toolInvocation,
          // Keep actionable composition feedback ahead of large sections so the
          // central harness's bounded receipt can inform the next proposal.
          composition: {
            selectionSource: receipt.plan.orchestration.selectionTrace.selectionSource,
            primaryModules: receipt.plan.orchestration.primaryModules.slice(0, 4),
            omittedPrimaryModules: Math.max(
              0,
              receipt.plan.orchestration.primaryModules.length - 4,
            ),
            moduleToolsDispatched: receipt.moduleExecution?.moduleToolsDispatched ?? false,
            requiredEvidenceReady: receipt.moduleExecution?.requiredEvidenceReady ?? false,
            allNodesSucceeded: receipt.moduleExecution?.allNodesSucceeded ?? false,
            replanStatus: receipt.moduleExecution?.replanFeedback.status ?? "not_requested",
            nextAction: receipt.moduleExecution?.replanFeedback.nextAction ?? "none",
            hardFailureCount: receipt.moduleExecution?.replanFeedback.hardFailures.length ?? 0,
            softFailureCount: receipt.moduleExecution?.replanFeedback.softFailures.length ?? 0,
            remainingSoftReplans: receipt.moduleExecution?.replanFeedback.remainingSoftReplans ?? 0,
          },
          gates: "gates" in receipt ? receipt.gates : [],
          missingEvidence: "missingEvidence" in receipt ? receipt.missingEvidence : [],
          orchestration: receipt.plan.orchestration,
          plannedTargets: receipt.plan.targets,
          moduleCatalog: financeBrainModuleCatalog(),
          sourceRecovery: receipt.sourceRecovery,
          moduleToolsDispatched: receipt.moduleExecution?.moduleToolsDispatched ?? false,
          moduleExecution: receipt.moduleExecution,
          answerDecision: receipt.answerDecision,
          // The research draft is the LLM's answer. It used to be discarded here unless
          // every review gate had passed, so a completed run returned only a failure
          // reason. Gates remain in `gates` / `gateDiagnostics` as diagnostics; this field
          // carries text only and grants no adoption or execution authority.
          directAnswer: receipt.directAnswer,
          artifact:
            receipt.directAnswer?.artifact ??
            (receipt.status === "candidate" && receipt.quality?.status === "verified"
              ? receipt.quality.finalArtifact
              : undefined),
          externalChannelApplied: false,
          modelWeightAbsorbed: false,
        });
      } catch (error) {
        // `reason` stays a stable machine-readable class so existing consumers keep working.
        // The underlying exception used to be discarded here, collapsing an unfunded-model
        // 402, a bad payload and a timeout into the same opaque "workflow_failed" — a receipt
        // that reported failure without a cause. `error` carries the real message (bounded so
        // a model/provider response cannot blow up the journal); abort reasons stay noise-free.
        const aborted = controller.signal.aborted || callerSignal?.aborted || signal.aborted;
        const failureReason = controller.signal.aborted
          ? "total_deadline_exceeded"
          : callerSignal?.aborted || signal.aborted
            ? "caller_cancelled"
            : "workflow_failed";
        await fs
          .mkdir(path.dirname(receiptPath), { recursive: true })
          .then(() =>
            fs.writeFile(
              receiptPath,
              `${JSON.stringify(
                {
                  boundary: "finance_research_tool_execution_only",
                  status: signal.aborted ? "cancelled" : "failed",
                  reason: failureReason,
                  // Deliberately absent on abort: "cancelled" is a decision, not a fault.
                  ...(aborted ? {} : { error: formatErrorMessage(error).slice(0, 2000) }),
                  callKey,
                  externalChannelApplied: false,
                  modelWeightAbsorbed: false,
                },
                null,
                2,
              )}\n`,
              { mode: 0o600, flag: "wx" },
            ),
          )
          .catch(() => undefined);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
