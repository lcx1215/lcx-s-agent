/**
 * Finance research run.
 *
 * Operator script. Read the source for its side effects; the central harness only
 * invokes the read-only owner subset declared in tool-registry.ts.
 *
 * 模型出口准则（2026-11-08）：本地模型出口已整体删除 —— `--adapter` / `--model` /
 * `--python` / `--allow-model-network` 与本地 committee routing 一并移除，现在传入它们
 * 会报 `unknown argument`。研究/审核只能走 `--live --workflow-models --write` 授权的
 * configured workflow models。本地 Qwen 不参与研究链路；理由与将来重开的条件见
 * `src/agents/local-text-model-adapter.ts` 的 `createLocalQualityHarnessAdapter` 准则块。
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  createApiSourceGovernanceRegistry,
  ApiCallError,
  type ApiCallReceipt,
} from "../../src/agents/api-call-contract.ts";
import { createConfiguredFinanceModelAdapter } from "../../src/agents/configured-finance-model-adapter.ts";
import type { FinanceDecisionMode } from "../../src/agents/finance-decision-policy.ts";
import {
  createFinanceMarketCollectionRegistry,
  resolveFinanceMarketCollectionRegistryOptionsFromEnv,
  type FinanceMarketCollectionAdapter,
  type FinanceMarketCollectionRequest,
} from "../../src/agents/finance-market-collection-registry.ts";
import { readFinanceMarketRegimeBriefLatest } from "../../src/agents/finance-market-regime-brief.ts";
import { createFinanceModelWorkflow } from "../../src/agents/finance-model-workflow.ts";
import { readLatestNewsHighlights } from "../../src/agents/finance-news-annotation-context.ts";
import {
  parseControllerResearchScope,
  readFinanceActiveStrategyResearchScope,
  readFinanceNightReviewResearchScope,
  type FinanceNightResearchInstrument,
} from "../../src/agents/finance-night-review-context.ts";
import type { FinancePortfolioPlanVenue } from "../../src/agents/finance-portfolio-composition.ts";
import {
  createFinanceRealtimeSourceRegistry,
  resolveFinanceRealtimeSourceRegistryOptionsFromEnv,
  type FinanceRealtimeSourceAdapter,
  type FinanceRealtimeSourceRequest,
} from "../../src/agents/finance-realtime-source-registry.ts";
import {
  financeScheduledResearchHandoffSchema,
  financeResearchAllocationLifetime,
  type FinanceResearchControllerHandoff,
  assertFinanceResearchRuleUse,
  financeResearchPortfolioAbstentionSchema,
  type FinanceResearchControllerRuleUse,
} from "../../src/agents/finance-research-portfolio-plan.js";
import {
  buildDefaultFinanceResearchTargets,
  financeResearchPortfolioContextSchema,
  runFinanceResearchRun,
  readFinanceResearchEquityUniverseSnapshot,
  type FinanceResearchRunInput,
  type FinanceResearchRunReceipt,
} from "../../src/agents/finance-research-runner.ts";
import {
  persistFinanceResearchStrategyLearning,
  type FinanceResearchStrategyLearningResult,
} from "../../src/agents/finance-research-strategy-learning.js";
import {
  persistFinanceResearchThesisLearning,
  validateFinanceResearchThesisProposals,
  type FinanceResearchThesisLearningResult,
} from "../../src/agents/finance-research-thesis-learning.ts";
import { buildFinanceResearchToolBelt } from "../../src/agents/finance-research-tool-belt.ts";
import {
  recordFinanceResearchResult,
  type FinanceResultRecordingHost,
} from "../../src/agents/finance-result-recording.ts";
import { READINESS_BAR_ORIGIN } from "../../src/agents/finance-rule-readiness-state.ts";
import { isFinanceSourceAccessScope } from "../../src/agents/finance-source-heartbeat-state.ts";
import {
  readFinanceSourceHeartbeat,
  type FinanceSourceHeartbeatRecord,
} from "../../src/agents/finance-source-heartbeat.ts";
import { withFinanceQuotaStateDir } from "../../src/agents/finance-source-quota.ts";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.ts";
import { appendFinanceTradeJournal } from "../../src/agents/finance-trade-journal.ts";
import { createCanonicalStateRootLogicalAgentCheckpointStore } from "../../src/agents/logical-agent-pool-checkpoint-store.ts";
import { QUALITY_HARNESS_MAX_EVIDENCE_ITEMS } from "../../src/agents/quality-harness-contract.ts";
import { loadConfig } from "../../src/config/config.ts";
import {
  FinanceResearchRunFailure,
  runCheckpointedFinanceResearch,
} from "./lcx-finance-research-checkpoint-run.ts";
import { DEFAULT_WORKSPACE_DIR } from "./lcx-local-paths.ts";

const WORKSPACE_DIR = () => process.env.OPENCLAW_WORKSPACE_DIR?.trim() || DEFAULT_WORKSPACE_DIR;

const DEFAULT_ASK =
  "分析过去六个月加密货币和美股的市场情绪、最近美股上涨的驱动，以及美国中期选举后可能发生什么。";
const MAX_HORIZON_MONTHS = 120;
const MAX_RESEARCH_ASK_BYTES = 32_768;
const MAX_MODEL_TOKENS = Number.MAX_SAFE_INTEGER;
const MAX_MODEL_TIMEOUT_MS = 2_147_483_647;
const FINANCE_SOURCE_HEALTH_MAX_AGE_MS = 24 * 60 * 60 * 1_000;

type Options = {
  ask: string;
  asOf?: string;
  horizonMonths: number;
  decisionMode: FinanceDecisionMode;
  live: boolean;
  workflowModels: boolean;
  nativeTools: boolean;
  executeModules: boolean;
  quality: boolean;
  /** Default on: deliver the LLM research draft as the answer without the review DAG. */
  directAnswer: boolean;
  write: boolean;
  persistTheses: boolean;
  financeStateDir?: string;
  maxTokens?: number;
  timeoutMs: number;
  runTimeoutMs: number;
  /** Explicit checkpoint resume: reuse this runId's completed stages instead of starting fresh. */
  resumeRunId?: string;
  maxModelCalls: number;
  maxModelConcurrency: 1 | 2;
  maxApiCalls: number;
  maxConcurrency: number;
  maxSourcesPerJob: number;
  sourceTimeoutMs: number;
  totalTimeoutMs: number;
  retryAttempts: number;
  includeYahooPublicSources: boolean;
  portfolioContextPath?: string;
  portfolioPlanOut?: string;
  controllerEvidencePath?: string;
  /** Questions handed over by the overnight world scan, as a JSON file. */
  openQuestionsPath?: string;
  controllerHandoffPath?: string;
  controllerHandoffSha256?: string;
  controllerResearchScope: boolean;
  controllerVenue?: string;
  controllerAccountId?: string;
  json: boolean;
  schedulerSummary?: boolean;
};

class HelpRequestedError extends Error {
  constructor() {
    super("help requested");
    this.name = "HelpRequestedError";
  }
}

function usage(): string {
  return [
    "Usage: node --import tsx scripts/operator/lcx-finance-research-run.ts [options]",
    "",
    "Runs the bounded finance research waterflow: source batch -> committee -> quality -> quarterly output.",
    "Dry plan is the default and never fetches sources or resolves a model adapter.",
    "",
    "Options:",
    `  --ask TEXT                         natural-language research question (max ${MAX_RESEARCH_ASK_BYTES} UTF-8 bytes)`,
    `  --open-questions PATH              overnight questions to test, as JSON {openQuestions:[{label,falsifier}]} (max 3)`,
    "  --as-of ISO                        observation cutoff (default: now)",
    `  --horizon-months N                 horizon for the research plan (default: 6, max: ${MAX_HORIZON_MONTHS})`,
    "  --decision-mode MODE               research_only|strategy_candidate|conditional_trade_candidate",
    "  --live                              fetch bounded public/provider sources and run the model DAG",
    "  --workflow-models                  authorize configured workflow models for research and review",
    "  --execute-modules                  execute the selected finance-module DAG with producer receipts",
    "  --skip-quality                     do not run the quality harness (live only)",
    "  --full-review                      run the full multi-stage review DAG (opt out of direct answer)",
    `  --max-tokens N                     explicit workflow output tokens (default: declared model capacity)`,
    `  --timeout-ms N                     bounded workflow model timeout (max: ${MAX_MODEL_TIMEOUT_MS})`,
    "  --run-timeout-ms N                 source + model cancellation deadline (default: 840000)",
    "  --resume-run-id ID                 resume an interrupted run's completed stages (same question required)",
    "  --max-model-concurrency N          model DAG slots, 1 or 2 (default: 2)",
    "  --max-model-calls N                whole-run model attempt budget (default: 48)",
    "  --max-api-calls N                  hard source-attempt budget (default: 48, max: 10000)",
    "  --max-concurrency N                batch concurrency (default: 3)",
    "  --max-sources-per-job N            source adapters per job (default: 2)",
    `  --source-timeout-ms N              per-source timeout (default: 30000, max: ${MAX_MODEL_TIMEOUT_MS})`,
    `  --total-timeout-ms N               whole batch timeout (default: 180000, max: ${MAX_MODEL_TIMEOUT_MS})`,
    "  --retry-attempts N                 attempts per adapter (default: 1)",
    "  --include-yahoo-public-sources     explicitly opt in to Yahoo public adapters",
    "  --portfolio-context FILE           controller-owned active-strategy/account envelope",
    "  --portfolio-plan-out FILE          atomically write a verified portfolio plan",
    "  --controller-evidence FILE         timestamped controller-owned local evidence packet",
    "  --controller-handoff FILE          original scheduler input provenance receipt",
    "  --controller-handoff-sha256 SHA     exact scheduler-written provenance bytes",
    "  --controller-research-scope        target only the unique typed night scope in controller evidence (research_only)",
    "  --controller-venue VENUE           exact venue the controller built the night scope for (required with --controller-research-scope)",
    "  --controller-account-id ID         exact account the controller built the night scope for (optional)",
    "  --persist-theses                   store only fully gated, source-linked research thesis candidates",
    "  --finance-state-dir DIR            exact existing finance state root (required with --persist-theses)",
    "  --write                            write the full receipt to workspace state",
    "  --json                             emit a JSON summary",
    "  --scheduler-summary                emit compact status and persisted receipt paths",
  ].join("\n");
}

function readValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function positiveInteger(value: string, flag: string, max?: number): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || (max !== undefined && parsed > max)) {
    throw new Error(`${flag} must be a positive integer${max === undefined ? "" : ` <= ${max}`}`);
  }
  return parsed;
}

function decisionMode(value: string): FinanceDecisionMode {
  if (
    value === "research_only" ||
    value === "strategy_candidate" ||
    value === "conditional_trade_candidate"
  ) {
    return value;
  }
  throw new Error(
    "--decision-mode must be research_only, strategy_candidate, or conditional_trade_candidate",
  );
}

export function parseArgs(args: readonly string[]): Options {
  const options: Options = {
    ask: DEFAULT_ASK,
    horizonMonths: 6,
    decisionMode: "research_only",
    live: false,
    workflowModels: false,
    nativeTools: false,
    executeModules: false,
    quality: true,
    directAnswer: true,
    write: false,
    persistTheses: false,
    controllerResearchScope: false,
    timeoutMs: 120_000,
    runTimeoutMs: 840_000,
    resumeRunId: undefined as string | undefined,
    maxModelCalls: 48,
    maxModelConcurrency: 2,
    // A broad US-equity ask discovers up to the capped universe and costs roughly
    // 60 collection jobs; at concurrency 3 and a 30s per-source ceiling the worst case
    // is ~600s, so the 900s total budget leaves headroom instead of cutting collection
    // off mid-stream (the source gate would otherwise report timed_out/partial). API
    // calls are unmetered public data, so the ceiling only guards runaway loops.
    maxApiCalls: 256,
    maxConcurrency: 3,
    maxSourcesPerJob: 2,
    sourceTimeoutMs: 30_000,
    totalTimeoutMs: 900_000,
    retryAttempts: 1,
    includeYahooPublicSources: false,
    json: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--ask") {
      options.ask = readValue(args, index, arg);
      index += 1;
    } else if (arg === "--open-questions") {
      options.openQuestionsPath = readValue(args, index, arg);
      index += 1;
    } else if (arg === "--as-of") {
      options.asOf = readValue(args, index, arg);
      index += 1;
    } else if (arg === "--horizon-months") {
      options.horizonMonths = positiveInteger(readValue(args, index, arg), arg, MAX_HORIZON_MONTHS);
      index += 1;
    } else if (arg === "--decision-mode") {
      options.decisionMode = decisionMode(readValue(args, index, arg));
      index += 1;
    } else if (arg === "--live") {
      options.live = true;
    } else if (arg === "--workflow-models") {
      options.workflowModels = true;
    } else if (arg === "--native-tools") {
      options.nativeTools = true;
    } else if (arg === "--execute-modules") {
      options.executeModules = true;
    } else if (arg === "--skip-quality") {
      options.quality = false;
    } else if (arg === "--full-review") {
      // Opt back into the multi-stage review DAG. Direct answer stays the default.
      options.directAnswer = false;
      options.quality = true;
    } else if (arg === "--max-tokens") {
      options.maxTokens = positiveInteger(readValue(args, index, arg), arg, MAX_MODEL_TOKENS);
      index += 1;
    } else if (arg === "--timeout-ms") {
      options.timeoutMs = positiveInteger(readValue(args, index, arg), arg, MAX_MODEL_TIMEOUT_MS);
      index += 1;
    } else if (arg === "--run-timeout-ms") {
      options.runTimeoutMs = positiveInteger(
        readValue(args, index, arg),
        arg,
        MAX_MODEL_TIMEOUT_MS,
      );
      index += 1;
    } else if (arg === "--resume-run-id") {
      options.resumeRunId = readValue(args, index, arg);
      index += 1;
    } else if (arg === "--max-model-concurrency") {
      options.maxModelConcurrency = positiveInteger(readValue(args, index, arg), arg, 2) as 1 | 2;
      index += 1;
    } else if (arg === "--max-model-calls") {
      options.maxModelCalls = positiveInteger(readValue(args, index, arg), arg, 10_000);
      index += 1;
    } else if (arg === "--max-api-calls") {
      options.maxApiCalls = positiveInteger(readValue(args, index, arg), arg, 10_000);
      index += 1;
    } else if (arg === "--max-concurrency") {
      options.maxConcurrency = positiveInteger(readValue(args, index, arg), arg);
      index += 1;
    } else if (arg === "--max-sources-per-job") {
      options.maxSourcesPerJob = positiveInteger(readValue(args, index, arg), arg);
      index += 1;
    } else if (arg === "--source-timeout-ms") {
      options.sourceTimeoutMs = positiveInteger(
        readValue(args, index, arg),
        arg,
        MAX_MODEL_TIMEOUT_MS,
      );
      index += 1;
    } else if (arg === "--total-timeout-ms") {
      options.totalTimeoutMs = positiveInteger(
        readValue(args, index, arg),
        arg,
        MAX_MODEL_TIMEOUT_MS,
      );
      index += 1;
    } else if (arg === "--retry-attempts") {
      options.retryAttempts = positiveInteger(readValue(args, index, arg), arg, 3);
      index += 1;
    } else if (arg === "--include-yahoo-public-sources") {
      options.includeYahooPublicSources = true;
    } else if (arg === "--portfolio-context") {
      options.portfolioContextPath = path.resolve(readValue(args, index, arg));
      index += 1;
    } else if (arg === "--portfolio-plan-out") {
      options.portfolioPlanOut = path.resolve(readValue(args, index, arg));
      index += 1;
    } else if (arg === "--controller-evidence") {
      options.controllerEvidencePath = path.resolve(readValue(args, index, arg));
      index += 1;
    } else if (arg === "--controller-research-scope") {
      options.controllerResearchScope = true;
    } else if (arg === "--controller-venue") {
      options.controllerVenue = readValue(args, index, arg);
      index += 1;
    } else if (arg === "--controller-account-id") {
      options.controllerAccountId = readValue(args, index, arg);
      index += 1;
    } else if (arg === "--controller-handoff") {
      options.controllerHandoffPath = path.resolve(readValue(args, index, arg));
      index += 1;
    } else if (arg === "--controller-handoff-sha256") {
      options.controllerHandoffSha256 = readValue(args, index, arg);
      index += 1;
    } else if (arg === "--persist-theses") {
      options.persistTheses = true;
    } else if (arg === "--finance-state-dir") {
      options.financeStateDir = path.resolve(readValue(args, index, arg));
      index += 1;
    } else if (arg === "--write") {
      options.write = true;
    } else if (arg === "--scheduler-summary") {
      options.schedulerSummary = true;
      options.json = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--help" || arg === "-h") {
      throw new HelpRequestedError();
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.portfolioPlanOut && !options.portfolioContextPath) {
    throw new Error("--portfolio-plan-out requires --portfolio-context");
  }
  if (options.controllerHandoffPath || options.controllerHandoffSha256) {
    if (
      !options.controllerHandoffPath ||
      !options.controllerHandoffSha256 ||
      !/^[a-f0-9]{64}$/u.test(options.controllerHandoffSha256) ||
      !options.controllerEvidencePath ||
      !options.portfolioContextPath
    ) {
      throw new Error(
        "--controller-handoff requires --controller-handoff-sha256, --controller-evidence and --portfolio-context",
      );
    }
  }
  if (
    options.portfolioContextPath &&
    (!options.live || !options.workflowModels || !options.write)
  ) {
    throw new Error(
      "--portfolio-context requires --live --workflow-models --write so an allocation proposal has source, model and quality receipts",
    );
  }
  if (options.portfolioContextPath && options.decisionMode !== "strategy_candidate") {
    throw new Error("--portfolio-context requires --decision-mode strategy_candidate");
  }
  if (options.executeModules && (!options.live || !options.workflowModels || !options.write)) {
    throw new Error("--execute-modules requires --live --workflow-models --write");
  }
  if (
    options.controllerEvidencePath &&
    (!options.live || !options.workflowModels || !options.write)
  ) {
    throw new Error("--controller-evidence requires --live --workflow-models --write");
  }
  if (options.controllerResearchScope && !options.controllerEvidencePath) {
    throw new Error("--controller-research-scope requires --controller-evidence");
  }
  if (options.controllerResearchScope && !options.financeStateDir) {
    throw new Error("--controller-research-scope requires --finance-state-dir");
  }
  if (options.controllerResearchScope && options.decisionMode !== "research_only") {
    throw new Error("--controller-research-scope requires --decision-mode research_only");
  }
  if (options.controllerResearchScope && options.portfolioContextPath) {
    throw new Error("--controller-research-scope cannot be combined with --portfolio-context");
  }
  if (options.controllerResearchScope && !options.controllerVenue?.trim()) {
    throw new Error("--controller-research-scope requires --controller-venue");
  }
  if (
    !options.controllerResearchScope &&
    (options.controllerVenue !== undefined || options.controllerAccountId !== undefined)
  ) {
    throw new Error(
      "--controller-venue and --controller-account-id require --controller-research-scope",
    );
  }
  if (
    options.persistTheses &&
    (!options.live || !options.workflowModels || !options.write || !options.quality)
  ) {
    throw new Error(
      "--persist-theses requires --live --workflow-models --write with quality enabled",
    );
  }
  if (options.persistTheses && !options.financeStateDir) {
    throw new Error("--persist-theses requires an exact --finance-state-dir");
  }
  return options;
}

export function assertResearchAsk(value: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error("--ask is required");
  }
  if (Buffer.byteLength(normalized, "utf8") > MAX_RESEARCH_ASK_BYTES) {
    throw new Error(`--ask must be <= ${MAX_RESEARCH_ASK_BYTES} UTF-8 bytes`);
  }
  return normalized;
}

export { parseControllerResearchScope } from "../../src/agents/finance-night-review-context.ts";

export function buildControllerNightResearchTargets(params: {
  ask: string;
  asOf: string;
  horizonMonths: number;
  instruments: readonly FinanceNightResearchInstrument[];
}) {
  return buildDefaultFinanceResearchTargets(
    params.ask,
    params.horizonMonths,
    params.asOf,
    undefined,
    undefined,
    params.instruments,
    // Equity night review consumes the controller's closed-session evidence;
    // it does not need live execution quotes. Crypto keeps its 24-hour refresh.
    [],
  );
}

const ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:?\d{2})$/u;

export function assertIsoTimestamp(value: string): string {
  const match = ISO_TIMESTAMP_PATTERN.exec(value);
  const year = match ? Number(match[1]) : Number.NaN;
  const month = match ? Number(match[2]) : Number.NaN;
  const day = match ? Number(match[3]) : Number.NaN;
  const daysInMonth =
    month === 2
      ? 28 + Number(year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0))
      : [4, 6, 9, 11].includes(month)
        ? 30
        : 31;
  if (
    !match ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new Error("--as-of must be an ISO timestamp");
  }
  return new Date(value).toISOString();
}

function compactApiCall(call: ApiCallReceipt) {
  return {
    provider: call.provider,
    source: call.source,
    operation: call.operation,
    status: call.status,
    httpStatus: call.httpStatus,
    transportError: call.transportError,
    attempt: call.attempt,
    latencyMs: call.latencyMs,
    circuitState: call.circuitState,
    authScopeLabel: call.authScopeLabel,
    idempotencyKeyPresent: call.idempotencyKey !== undefined,
  };
}

/**
 * Classify a quality failure so the operator can tell a model-compliance gap from a
 * data-integrity failure. A single `finance_answer_safety` rejection means the model
 * stated a computed value without declaring `derived_measure` + basis: the gate is
 * correct, and the lever is the instruction/retry, not a wider gate. Any other failing
 * gate is treated as substantive.
 */
function classifyQualityFailure(quality: unknown): "model_compliance" | "substantive" | undefined {
  const attempts = (
    quality as { attempts?: Array<{ gates?: Array<{ id: string; passed: boolean }> }> } | undefined
  )?.attempts;
  const gates = attempts?.at(-1)?.gates;
  if (!gates) {
    return undefined;
  }
  const failed = gates.filter((gate) => !gate.passed).map((gate) => gate.id);
  if (failed.length === 0) {
    return undefined;
  }
  return failed.length === 1 && failed[0] === "finance_answer_safety"
    ? "model_compliance"
    : "substantive";
}

function summarizeReceipt(receipt: FinanceResearchRunReceipt, options: Options) {
  const batch = receipt.batch;
  return {
    schemaVersion: "lcx_finance_research_operator_v1",
    boundary: "local_finance_research_run_only",
    request: {
      ask: receipt.plan.ask,
      asOf: receipt.plan.asOf,
      horizonMonths: receipt.plan.horizonMonths,
      decisionMode: receipt.plan.decisionMode,
      liveFetch: options.live,
      qualityRequested: options.quality,
      persistTheses: options.persistTheses,
    },
    status: receipt.status,
    answerDecision: receipt.answerDecision,
    // Diagnostics only: make "spent model work but produced no answer" visible in the
    // operator/scheduler output instead of looking like a quiet no-op. Deliberately NOT a
    // total of every model call in the process — `committeeModelCallCount` covers the
    // committee (the two producer lanes on the default path) and the optional review DAG
    // reports its own `qualityAttempts`. Neither number feeds a gate or changes adoption.
    usage: {
      committeeModelCallCount: receipt.committee?.model.modelCallCount ?? 0,
      qualityAttempts: receipt.quality?.attempts.length ?? 0,
      llmAnswerDelivered: receipt.directAnswer !== undefined,
    },
    // The LLM research result, independent of review gates. Kept in the summary so the
    // operator and scheduler can read the answer instead of only a failure reason.
    ...(receipt.directAnswer
      ? {
          directAnswer: {
            boundary: receipt.directAnswer.boundary,
            answer: receipt.directAnswer.answer,
            source: receipt.directAnswer.source,
            review: receipt.directAnswer.review,
            gateDiagnostics: receipt.directAnswer.gateDiagnostics,
          },
        }
      : {}),
    ...(classifyQualityFailure(receipt.quality)
      ? { qualityFailureClass: classifyQualityFailure(receipt.quality) }
      : {}),
    ...(receipt.controllerHandoff ? { controllerHandoff: receipt.controllerHandoff } : {}),
    ...(receipt.controllerRuleUse ? { controllerRuleUse: receipt.controllerRuleUse } : {}),
    ...(receipt.portfolioAbstention ? { portfolioAbstention: receipt.portfolioAbstention } : {}),
    ...(receipt.intradayFeedbackReview
      ? { intradayFeedbackReview: receipt.intradayFeedbackReview }
      : {}),
    plan: {
      asOf: receipt.plan.asOf,
      expectedJobCount: receipt.plan.expectedJobCount,
      targetIds: receipt.plan.targets.map((target) => target.id),
      orchestration: receipt.plan.orchestration,
      sourceInspectionCount: receipt.plan.sourceInspections.length,
      sourceInspections: receipt.plan.sourceInspections,
      boundaries: receipt.plan.boundaries,
    },
    batch: batch
      ? {
          schemaVersion: batch.schemaVersion,
          status: batch.status,
          correlationId: batch.correlationId,
          budget: batch.budget,
          jobs: batch.jobs.map((job) => ({
            jobId: job.jobId,
            targetId: job.targetId,
            kind: job.kind,
            request: job.request,
            status: job.status,
            missingEvidence: job.missingEvidence,
            freshnessWarnings: job.freshnessWarnings,
            conflicts: job.conflicts,
            error: job.error,
            sourceAttempts: job.receipt?.sourceAttempts?.map((attempt) => ({
              adapterId: attempt.adapterId,
              providerName: attempt.providerName,
              status: attempt.status,
              // Only the market-collection attempt carries a record count; a realtime refresh
              // attempt has none. Reading it off that branch is `undefined` either way, and
              // `JSON.stringify` drops undefined, so the emitted summary is unchanged.
              recordCount: "recordCount" in attempt ? attempt.recordCount : undefined,
              latencyMs: attempt.latencyMs,
              error: attempt.error,
              apiCalls: attempt.apiCalls?.map(compactApiCall),
            })),
            apiCalls: job.apiCalls.map(compactApiCall),
          })),
          committeeEvidenceCount: batch.committeeEvidence.length,
        }
      : undefined,
    committee: receipt.committee
      ? {
          coverage: receipt.committee.coverage,
          model: {
            ...receipt.committee.model,
            roleStatuses: receipt.committee.model.roleStatuses.map((role) => ({
              taskId: role.taskId,
              agentId: role.agentId,
              status: role.status,
              error: role.error,
            })),
          },
        }
      : undefined,
    quality: receipt.quality
      ? {
          status: receipt.quality.status,
          quality: receipt.quality.quality,
          verification: receipt.quality.verification,
          execution: {
            backend: receipt.quality.execution.backend,
            evidenceMode: receipt.quality.execution.evidenceMode,
            modelId: receipt.quality.execution.modelId,
            modelCallCount: receipt.quality.execution.modelCalls.length,
            realModelInferenceObserved: receipt.quality.execution.realModelInferenceObserved,
            allModelCallsAttested: receipt.quality.execution.allModelCallsAttested,
            providerCallsMade: receipt.quality.execution.providerCallsMade,
          },
          attempts: receipt.quality.attempts.map((attempt) => ({
            attempt: attempt.attempt,
            status: attempt.status,
            planStatus: attempt.planStatus,
            gates: attempt.gates,
            verification: attempt.verification,
            stages: attempt.stages.map((stage) => ({
              taskId: stage.taskId,
              agentId: stage.agentId,
              status: stage.status,
              outputKind: stage.outputKind,
              error: stage.error,
              modelCalls: stage.modelCalls?.map((call) => ({
                outcome: call.outcome,
                reason: call.reason,
                evidence: call.evidence,
                realModelInferenceObserved: call.realModelInferenceObserved,
              })),
            })),
          })),
          repair: receipt.quality.repair,
          finalArtifact: receipt.quality.finalArtifact,
        }
      : undefined,
    quarterlyOutput: receipt.quarterlyOutput,
    gates: receipt.gates,
    missingEvidence: receipt.missingEvidence,
    notTouched: receipt.notTouched,
  };
}

async function writePrivateReceipt(filePath: string, serialized: string): Promise<void> {
  const temporary = path.join(path.dirname(filePath), `.lcx-receipt-${randomUUID()}.tmp`);
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(serialized, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Replace the path itself, never truncate/chmod a pre-existing link target.
    await fs.rename(temporary, filePath);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}

async function probePrivateReceiptPath(filePath: string): Promise<void> {
  const handle = await fs.open(filePath, "wx", 0o600);
  try {
    await handle.writeFile("");
  } finally {
    await handle.close();
  }
}

export async function preflightFinanceResearchReceiptDestination(
  asOf: string,
  root = WORKSPACE_DIR(),
): Promise<void> {
  const normalizedAsOf = assertIsoTimestamp(asOf);
  const stateDir = path.join(root, "state");
  const runDir = path.join(root, "state", "finance-research-runs", normalizedAsOf.slice(0, 10));
  const latestPath = path.join(stateDir, "lcx-finance-research-run-latest.json");
  await fs.mkdir(runDir, { recursive: true });
  await fs.mkdir(stateDir, { recursive: true });
  try {
    const stat = await fs.lstat(latestPath);
    if (!stat.isFile() && !stat.isSymbolicLink()) {
      throw new Error("research receipt destination is not a replaceable file");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const probes = [
    path.join(runDir, `.lcx-finance-research-${randomUUID()}.tmp`),
    path.join(stateDir, `.lcx-finance-research-${randomUUID()}.tmp`),
  ];
  try {
    for (const probe of probes) {
      await probePrivateReceiptPath(probe);
    }
  } finally {
    await Promise.all(probes.map((probe) => fs.rm(probe, { force: true })));
  }
}

export async function writeReceipt(
  receipt: FinanceResearchRunReceipt,
  asOf: string,
  host?: FinanceResultRecordingHost,
) {
  const root = host?.workspaceDir ?? WORKSPACE_DIR();
  const stateDir = path.join(root, "state");
  // `state/` is git-ignored and is where the agent-side research tool writes its own runs;
  // `memory/` is tracked, so a run archive dropped there becomes repository content.
  const runDir = path.join(root, "state", "finance-research-runs", asOf.slice(0, 10));
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  const datedPath = path.join(runDir, `${stamp}__${randomUUID()}__finance-research-run.json`);
  const latestPath = path.join(stateDir, "lcx-finance-research-run-latest.json");
  await fs.mkdir(runDir, { recursive: true });
  await fs.mkdir(stateDir, { recursive: true });
  const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
  await writePrivateReceipt(datedPath, serialized);
  await writePrivateReceipt(latestPath, serialized);
  const sha256 = createHash("sha256").update(serialized, "utf8").digest("hex");
  const artifactEvidence = await recordFinanceResearchResult({
    workspaceDir: root,
    receipt,
    datedPath,
    sourceSha256: sha256,
    host,
  });
  return { datedPath, latestPath, sha256, artifactEvidence };
}

export function buildFinanceResearchRegistryOptions(
  includeYahooPublicSources: boolean,
  env: NodeJS.ProcessEnv = process.env,
) {
  const realtimeRegistryOptions = resolveFinanceRealtimeSourceRegistryOptionsFromEnv(env);
  const collectionRegistryOptions = resolveFinanceMarketCollectionRegistryOptionsFromEnv(env);
  return {
    realtimeRegistryOptions: {
      ...realtimeRegistryOptions,
      ...(includeYahooPublicSources ? { includeYahooPublicSource: true } : {}),
    },
    collectionRegistryOptions: {
      ...collectionRegistryOptions,
      ...(includeYahooPublicSources ? { includeYahooPublicSources: true } : {}),
    },
  } as const;
}

/** Rank healthy providers first without allowing health to override evidence roles. */
export function prioritizeFinanceResearchAdaptersByHeartbeat<
  T extends { id: string; priority: number; providerRole: string },
>(
  adapters: readonly T[],
  endpointRecords: Readonly<
    Record<string, Pick<FinanceSourceHeartbeatRecord, "checkedAt" | "status">>
  >,
  observedAt: string,
): T[] {
  const observedAtMs = Date.parse(observedAt);
  const healthRank = (adapterId: string) => {
    const record = endpointRecords[adapterId];
    const checkedAtMs = record ? Date.parse(record.checkedAt) : Number.NaN;
    const ageMs = observedAtMs - checkedAtMs;
    if (
      !record ||
      !Number.isFinite(ageMs) ||
      ageMs < 0 ||
      ageMs > FINANCE_SOURCE_HEALTH_MAX_AGE_MS
    ) {
      return 1;
    }
    if (record.status === "healthy") {
      return 0;
    }
    return record.status === "unknown" ? 1 : 2;
  };
  const roleRank = (role: string) =>
    role === "primary_market_data" ? 0 : role === "cross_check_market_data" ? 1 : 2;
  const orderedIds = adapters
    .toSorted(
      (left, right) =>
        roleRank(left.providerRole) - roleRank(right.providerRole) ||
        healthRank(left.id) - healthRank(right.id) ||
        left.priority - right.priority ||
        left.id.localeCompare(right.id),
    )
    .map((adapter) => adapter.id);
  const priorityById = new Map(orderedIds.map((id, index) => [id, index]));
  return adapters.map((adapter) => ({
    ...adapter,
    priority: priorityById.get(adapter.id) ?? adapter.priority,
  }));
}

export async function financeResearchAdaptersWithFreshHealth(params: {
  includeYahooPublicSources: boolean;
  financeStateDir?: string;
  workspaceDir: string;
  observedAt: string;
  registryOptions?: ReturnType<typeof buildFinanceResearchRegistryOptions>;
}): Promise<{
  realtimeAdapters: FinanceRealtimeSourceAdapter[];
  collectionAdapters: FinanceMarketCollectionAdapter[];
}> {
  const { realtimeRegistryOptions, collectionRegistryOptions } =
    params.registryOptions ?? buildFinanceResearchRegistryOptions(params.includeYahooPublicSources);
  const stateDirectory = resolveFinanceStateDir({
    ...(params.financeStateDir ? { directory: params.financeStateDir } : {}),
    workspaceDir: params.workspaceDir,
  }).directory;
  let endpointRecords: Readonly<Record<string, FinanceSourceHeartbeatRecord>> = {};
  try {
    const heartbeat = await readFinanceSourceHeartbeat({ directory: stateDirectory });
    endpointRecords = heartbeat.endpointRecords ?? {};
  } catch {
    // Unavailable health history preserves the configured source priority.
  }
  const checkAccess = (adapterId: string, scope: () => string | undefined) => {
    const record = endpointRecords[adapterId];
    const now = Date.now();
    if (
      !record ||
      record.adapterId !== adapterId ||
      !["degraded", "unhealthy"].includes(record.status) ||
      !["http_error", "forbidden"].includes(record.reason) ||
      ![401, 402, 403].includes(record.httpStatus ?? 0) ||
      record.attempts < 1 ||
      !isFinanceSourceAccessScope(record.accessScope)
    ) {
      return;
    }
    const checkedAt = Date.parse(record.checkedAt);
    const nextCheckAt = Date.parse(record.nextCheckAt);
    if (
      !Number.isFinite(checkedAt) ||
      !Number.isFinite(nextCheckAt) ||
      checkedAt > now ||
      now - checkedAt > FINANCE_SOURCE_HEALTH_MAX_AGE_MS ||
      nextCheckAt <= now
    ) {
      return;
    }
    let fingerprint: string | undefined;
    try {
      fingerprint = scope();
    } catch {
      return;
    }
    if (fingerprint === record.accessScope.fingerprint) {
      // The original collect owner records this failure without reserving or dispatching HTTP.
      return new ApiCallError(
        record.httpStatus === 403 ? "forbidden" : "http_error",
        record.httpStatus,
        nextCheckAt - now,
      );
    }
  };
  return {
    realtimeAdapters: prioritizeFinanceResearchAdaptersByHeartbeat(
      createFinanceRealtimeSourceRegistry(realtimeRegistryOptions),
      endpointRecords,
      params.observedAt,
    ).map((adapter) => ({
      ...adapter,
      unavailableForRequest: async (request: FinanceRealtimeSourceRequest, signal: AbortSignal) =>
        (await adapter.unavailableForRequest?.(request, signal)) ??
        checkAccess(adapter.id, () => adapter.accessScopeForRequest?.(request)),
      collect: (request: FinanceRealtimeSourceRequest, signal: AbortSignal) => {
        const error = checkAccess(adapter.id, () => adapter.accessScopeForRequest?.(request));
        if (error) {
          throw error;
        }
        return withFinanceQuotaStateDir(stateDirectory, () => adapter.collect(request, signal));
      },
    })),
    collectionAdapters: prioritizeFinanceResearchAdaptersByHeartbeat(
      createFinanceMarketCollectionRegistry(collectionRegistryOptions),
      endpointRecords,
      params.observedAt,
    ).map((adapter) => ({
      ...adapter,
      unavailableForRequest: async (request: FinanceMarketCollectionRequest, signal: AbortSignal) =>
        (await adapter.unavailableForRequest?.(request, signal)) ??
        checkAccess(adapter.id, () => adapter.accessScopeForRequest?.(request)),
      collect: (request: FinanceMarketCollectionRequest, signal: AbortSignal) => {
        const error = checkAccess(adapter.id, () => adapter.accessScopeForRequest?.(request));
        if (error) {
          throw error;
        }
        return withFinanceQuotaStateDir(stateDirectory, () => adapter.collect(request, signal));
      },
    })),
  };
}

export type FinancePortfolioPlanWrite = Readonly<{
  path: string;
  sha256: string;
  asOf: string;
  accountId: string;
  venue: FinancePortfolioPlanVenue;
}>;

async function writeVerifiedPortfolioPlan(
  filePath: string,
  plan: unknown,
): Promise<FinancePortfolioPlanWrite> {
  const { financePortfolioPlanSchema } =
    await import("../../src/agents/finance-portfolio-composition.ts");
  const parsed = financePortfolioPlanSchema.parse(plan);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const serialized = `${JSON.stringify(parsed, null, 2)}\n`;
  await writePrivateReceipt(temporary, serialized);
  await fs.rename(temporary, filePath);
  return {
    path: filePath,
    sha256: createHash("sha256").update(serialized).digest("hex"),
    asOf: parsed.asOf,
    accountId: parsed.accountId,
    venue: parsed.venue,
  };
}

/** Publish a reviewed abstention through the same capital-plan owner as positive allocations.
 * Zero budgets withhold new entries; they do not liquidate owned positions. */
export async function writeResearchCapitalDecision(
  filePath: string,
  params: {
    asOf: string;
    context: NonNullable<FinanceResearchRunInput["portfolioContext"]>;
    researchReceiptId: string;
    abstention: NonNullable<FinanceResearchRunReceipt["portfolioAbstention"]>;
  },
): Promise<FinancePortfolioPlanWrite> {
  const context = financeResearchPortfolioContextSchema.parse(params.context);
  const abstention = financeResearchPortfolioAbstentionSchema.parse(params.abstention);
  return writeVerifiedPortfolioPlan(filePath, {
    asOf: params.asOf,
    ...financeResearchAllocationLifetime(context, params.asOf),
    accountId: context.accountId,
    venue: context.venue,
    conflictPolicy: context.conflictPolicy,
    allocations: context.activeStrategyIds.map((strategyId) => ({
      strategyId,
      budgetFraction: 0,
      evidenceIds: abstention.evidenceIds,
    })),
    candidates: [],
    provenance: {
      kind: "finance_research_allocation",
      receiptId: params.researchReceiptId,
      evidenceIds: abstention.evidenceIds,
    },
  });
}

/** The original operator publishes only quality-accepted capital decisions. */
export async function publishResearchCapitalOutcome(
  filePath: string,
  receipt: FinanceResearchRunReceipt,
): Promise<FinancePortfolioPlanWrite | undefined> {
  if (
    receipt.status !== "candidate" ||
    !receipt.gates.every((gate) => gate.passed) ||
    receipt.quality?.status !== "verified" ||
    !receipt.quality.quality.passed
  ) {
    return undefined;
  }
  if (receipt.portfolioPlan && receipt.portfolioAbstention) {
    throw new Error("conflicting research capital outcomes");
  }
  if (receipt.portfolioPlan) {
    return writeVerifiedPortfolioPlan(filePath, receipt.portfolioPlan);
  }
  if (receipt.portfolioAbstention && receipt.plan.portfolioContext) {
    return writeResearchCapitalDecision(filePath, {
      asOf: receipt.plan.asOf,
      context: receipt.plan.portfolioContext,
      researchReceiptId: `quality:${receipt.quality.runId}`,
      abstention: receipt.portfolioAbstention,
    });
  }
  return undefined;
}

export type AgentTradeDecisionReceipt = {
  /** Run outcome, used only to name why no decision was published. */
  status?: string;
  plan: {
    asOf: string;
    targets: readonly { instrument: string }[];
    portfolioContext?: { accountId: string; venue: string };
  };
  directAnswer?: { artifact?: { supportingAnalysis?: Record<string, unknown> } };
  quality?: { finalArtifact?: { supportingAnalysis?: Record<string, unknown> } };
};

/**
 * Publish the model's own trade decisions into the append-only journal.
 *
 * This is the producer half of the One Decision Loop: the research model writes a
 * bounded proposal (instrument, side, quantity, protective stop, thesis), and the
 * deterministic daily cycle executes it through the same compiler and shared gate
 * as every other order. A proposal is not an order and carries no execution authority.
 */
export async function publishAgentTradeDecisions(params: {
  directory: string;
  receipt: AgentTradeDecisionReceipt;
}): Promise<{ written: readonly string[]; skipped: readonly string[] }> {
  const context = params.receipt.plan.portfolioContext;
  const raw =
    params.receipt.directAnswer?.artifact?.supportingAnalysis?.agentTradeDecisions ??
    params.receipt.quality?.finalArtifact?.supportingAnalysis?.agentTradeDecisions;
  // Two different "nothing happened" states used to collapse into one empty result, so a
  // decision lane that never ran looked exactly like a model that chose not to propose. Across
  // 86 recorded receipts (2026-09 → 2026-11) that silence hid the fact that the lane had never
  // produced a single decision: 84 runs ended `needs_review`, only 6 carried any artifact, and
  // 0 carried `agentTradeDecisions`. Name the state instead of returning nothing.
  if (context === undefined) {
    return {
      written: [],
      skipped: [
        "agentTradeDecisions: the plan carries no portfolioContext, so a proposal could not be attributed to an account and venue; the decision lane did not run",
      ],
    };
  }
  if (!Array.isArray(raw)) {
    const hasArtifact =
      params.receipt.directAnswer?.artifact !== undefined ||
      params.receipt.quality?.finalArtifact !== undefined;
    return {
      written: [],
      skipped: [
        hasArtifact
          ? "agentTradeDecisions: the receipt has an artifact but no decisions array; the model proposed nothing"
          : `agentTradeDecisions: the receipt has no artifact (status=${params.receipt.status ?? "unknown"}); the draft never completed, so the model was never asked for a decision`,
      ],
    };
  }
  const allowed = new Set(
    params.receipt.plan.targets.map((target) => target.instrument.trim().toUpperCase()),
  );
  const written: string[] = [];
  const skipped: string[] = [];
  if (raw.length > 2) {
    skipped.push(`agentTradeDecisions: only the first 2 of ${raw.length} were read`);
  }
  for (const [index, value] of raw.slice(0, 2).entries()) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      skipped.push(`agentTradeDecisions[${index}]: not an object`);
      continue;
    }
    const row = value as Record<string, unknown>;
    const instrument =
      typeof row.instrument === "string" ? row.instrument.trim().toUpperCase() : "";
    const side = row.side === "buy" || row.side === "sell" ? row.side : undefined;
    const thesis = typeof row.thesis === "string" ? row.thesis.trim().slice(0, 240) : "";
    const quantity =
      typeof row.quantity === "number" && Number.isFinite(row.quantity) && row.quantity > 0
        ? Math.floor(row.quantity)
        : undefined;
    const stopPrice =
      typeof row.stopPrice === "number" && Number.isFinite(row.stopPrice) && row.stopPrice > 0
        ? row.stopPrice
        : undefined;
    if (!instrument || !allowed.has(instrument)) {
      skipped.push(`agentTradeDecisions[${index}]: instrument outside the research universe`);
      continue;
    }
    if (side === undefined || quantity === undefined || thesis.length === 0) {
      skipped.push(
        `agentTradeDecisions[${index}]: side, positive quantity and thesis are required`,
      );
      continue;
    }
    if (side === "buy" && stopPrice === undefined) {
      skipped.push(`agentTradeDecisions[${index}]: a buy requires a protective stopPrice`);
      continue;
    }
    const entryId = `research-decision:${params.receipt.plan.asOf}:${instrument}:${side}`;
    // A model-stated distribution is recorded so later closes can score it. Missing or
    // malformed probabilities are dropped, never replaced by an invented guess.
    const distribution = (() => {
      const value = row.outcomeDistribution;
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return undefined;
      }
      const { up, flat, down } = value as Record<string, unknown>;
      const parts = [up, flat, down].map((part) =>
        typeof part === "number" && Number.isFinite(part) && part >= 0 && part <= 1
          ? part
          : undefined,
      );
      if (parts.some((part) => part === undefined)) {
        return undefined;
      }
      return Math.abs(parts[0]! + parts[1]! + parts[2]! - 1) <= 0.02
        ? { up: parts[0]!, flat: parts[1]!, down: parts[2]! }
        : undefined;
    })();
    try {
      await appendFinanceTradeJournal(params.directory, {
        entryId,
        at: params.receipt.plan.asOf,
        accountId: context.accountId,
        venue: context.venue,
        instrument,
        side,
        status: "proposed",
        thesis,
        quantity,
        ...(stopPrice === undefined ? {} : { stopPrice }),
        ...(distribution === undefined ? {} : { outcomeDistribution: distribution }),
        ...(typeof row.invalidationCondition === "string" && row.invalidationCondition.trim()
          ? { invalidation: row.invalidationCondition.trim().slice(0, 120) }
          : {}),
        ...(typeof row.riskMultiplier === "number" &&
        Number.isFinite(row.riskMultiplier) &&
        row.riskMultiplier > 0 &&
        row.riskMultiplier <= 1
          ? { riskMultiplier: row.riskMultiplier }
          : {}),
      });
      written.push(entryId);
    } catch (error) {
      // One unwritable proposal must neither abort the remaining ones nor disappear:
      // the caller reports `skipped`, and the next run can see why the journal is empty.
      skipped.push(
        `agentTradeDecisions[${index}]: journal write failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { written, skipped };
}

/**
 * Read the questions the overnight scan handed to this run.
 *
 * A malformed file throws instead of returning an empty list: a silently dropped hand-off
 * would look exactly like a scan that found nothing, which is the one failure this bridge
 * exists to prevent. Each question is bounded, and its falsifier travels with it, because
 * a question without its own killer is an assertion in disguise.
 */
export async function readOpenQuestions(filePath: string): Promise<readonly string[]> {
  const parsed: unknown = JSON.parse(await fs.readFile(filePath, "utf8"));
  const entries = Array.isArray(parsed)
    ? parsed
    : (() => {
        const record = parsed as { openQuestions?: unknown } | null;
        return record !== null && Array.isArray(record?.openQuestions)
          ? (record.openQuestions as unknown[])
          : null;
      })();
  if (entries === null) {
    throw new Error("open questions file needs an array or { openQuestions: [...] }");
  }
  const questions: string[] = [];
  for (const entry of entries.slice(0, 3)) {
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (trimmed.length > 0) {
        questions.push(trimmed.slice(0, 240));
      }
      continue;
    }
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const record = entry as { label?: unknown; falsifier?: unknown };
    const label = typeof record.label === "string" ? record.label.trim() : "";
    if (label.length === 0) {
      continue;
    }
    const falsifier = typeof record.falsifier === "string" ? record.falsifier.trim() : "";
    questions.push(
      falsifier.length > 0
        ? `${label.slice(0, 160)} Falsifier: ${falsifier.slice(0, 120)}`
        : label.slice(0, 200),
    );
  }
  return questions;
}

/** Read once, bind original bytes, then reuse the parsed controller inputs. */
export async function readControllerResearchInput(
  options: Pick<
    Options,
    | "controllerEvidencePath"
    | "portfolioContextPath"
    | "controllerHandoffPath"
    | "controllerHandoffSha256"
  >,
  asOf: string,
): Promise<{
  controllerEvidence: NonNullable<FinanceResearchRunInput["controllerEvidence"]>;
  portfolioContext?: FinanceResearchRunInput["portfolioContext"];
  controllerHandoff?: FinanceResearchControllerHandoff;
}> {
  const [evidenceBytes, contextBytes, handoffBytes] = await Promise.all([
    options.controllerEvidencePath ? fs.readFile(options.controllerEvidencePath) : undefined,
    options.portfolioContextPath ? fs.readFile(options.portfolioContextPath) : undefined,
    options.controllerHandoffPath ? fs.readFile(options.controllerHandoffPath) : undefined,
  ]);
  const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  let controllerHandoff: FinanceResearchControllerHandoff | undefined;
  if (options.controllerHandoffPath || options.controllerHandoffSha256) {
    if (!handoffBytes || sha256(handoffBytes) !== options.controllerHandoffSha256) {
      throw new Error("controller handoff producer hash mismatch");
    }
    const handoff = financeScheduledResearchHandoffSchema.parse(
      JSON.parse(handoffBytes.toString("utf8")),
    );
    for (const [name, filename, bytes] of [
      ["controllerEvidence", options.controllerEvidencePath, evidenceBytes],
      ["portfolioContext", options.portfolioContextPath, contextBytes],
    ] as const) {
      const pin = handoff.inputs[name];
      if (
        !filename ||
        path.resolve(pin.path) !== path.resolve(filename) ||
        !bytes ||
        pin.bytes !== bytes.length ||
        pin.sha256 !== sha256(bytes)
      ) {
        throw new Error(`controller handoff ${name} path or bytes mismatch`);
      }
    }
    if (Date.parse(handoff.sourceScope.asOf) !== Date.parse(asOf)) {
      throw new Error("controller handoff asOf mismatch");
    }
    controllerHandoff = {
      ...handoff,
      producer: {
        path: options.controllerHandoffPath!,
        sha256: sha256(handoffBytes),
        bytes: handoffBytes.length,
      },
    };
  }
  const controllerEvidence: NonNullable<FinanceResearchRunInput["controllerEvidence"]> =
    evidenceBytes ? JSON.parse(evidenceBytes.toString("utf8")) : [];
  const portfolioContext = contextBytes
    ? financeResearchPortfolioContextSchema.parse(JSON.parse(contextBytes.toString("utf8")))
    : undefined;
  if (
    controllerHandoff &&
    (!portfolioContext ||
      controllerHandoff.sourceScope.accountId !== portfolioContext.accountId ||
      controllerHandoff.sourceScope.venue !== portfolioContext.venue)
  ) {
    throw new Error("controller handoff account or venue mismatch");
  }
  return {
    controllerEvidence,
    portfolioContext,
    ...(controllerHandoff ? { controllerHandoff } : {}),
  };
}

export async function run(options: Options): Promise<{
  receipt: FinanceResearchRunReceipt;
  written?: unknown;
  portfolioPlanWritten?: string;
  portfolioPlanWrite?: FinancePortfolioPlanWrite;
  thesisLearning?: FinanceResearchThesisLearningResult;
  strategyLearning?: FinanceResearchStrategyLearningResult;
}> {
  const ask = assertResearchAsk(options.ask);
  const asOf = assertIsoTimestamp(options.asOf ?? new Date().toISOString());
  const asOfMode = options.live && options.asOf === undefined ? ("live_now" as const) : undefined;
  if (options.live && !options.write) {
    throw new Error("--write is required with --live to persist the full research receipt");
  }
  if (options.live && !options.workflowModels) {
    throw new Error(
      "local research/review roles retired: use --live --workflow-models --write to authorize the configured finance workflow; omit --live for a plan",
    );
  }
  if (options.live) {
    await preflightFinanceResearchReceiptDestination(asOf);
  }
  if (options.financeStateDir) {
    const stateDirectory = await fs.stat(options.financeStateDir).catch(() => undefined);
    if (!stateDirectory?.isDirectory()) {
      throw new Error("--finance-state-dir must name an existing finance state directory");
    }
  }
  const {
    controllerEvidence: suppliedControllerEvidence,
    portfolioContext,
    controllerHandoff,
  } = await readControllerResearchInput(options, asOf);
  const controllerResearchScope = options.controllerResearchScope
    ? parseControllerResearchScope(suppliedControllerEvidence, asOf)
    : undefined;
  if (controllerResearchScope) {
    const ledgerScope = await readFinanceNightReviewResearchScope({
      directory: resolveFinanceStateDir({ directory: options.financeStateDir }).directory,
      asOf,
      // Reconstruct the ledger scope on the same venue/account the controller built the
      // evidence scope for. Unscoped, the ledger read totals every venue's holdings
      // (measured 2026-12-21: 90 instruments) while the controller scope is one account
      // (moomoo:paper/2942168, 78 total / 14 selected); the mismatch failed night review
      // on 15 recorded nights since 2026-11-02, including every night since 2026-12-09.
      venue: options.controllerVenue,
      ...(options.controllerAccountId ? { accountId: options.controllerAccountId } : {}),
    });
    if (JSON.stringify(ledgerScope) !== JSON.stringify(controllerResearchScope)) {
      throw new Error(
        "controller night research scope does not match the finance ledgers at --as-of",
      );
    }
  }

  const strategyScope =
    options.portfolioContextPath && portfolioContext
      ? await readFinanceActiveStrategyResearchScope({
          directory: resolveFinanceStateDir({ directory: options.financeStateDir }).directory,
          asOf,
          strategyIds: portfolioContext.activeStrategyIds,
          // Same declared adjustment basis the readiness gate uses: the ledger holds both
          // Sina's series and Eastmoney's forward-adjusted series, and Eastmoney's fqt=1
          // history is revised on later dividends (observed 2026-11-09: SPY 2025-11-03 moved
          // 683.34 -> 676.047). Mixing bases makes the 12-month month-end signal ambiguous
          // and the 2026-12-15 quality review failed on exactly that conflict. All-source
          // divergence is still counted in sourceSelection.allSourcesDivergentDateCount.
          barSource: { origin: READINESS_BAR_ORIGIN },
        })
      : undefined;
  const controllerPortfolioContext =
    portfolioContext && strategyScope
      ? financeResearchPortfolioContextSchema.parse({
          ...portfolioContext,
          requiredInstruments: strategyScope.instruments,
        })
      : portfolioContext;
  const ruleEvidence = strategyScope?.evidence.find(
    (item) => item.id === "finance-controller:active-strategies",
  );
  const controllerRuleUse =
    strategyScope && portfolioContext && ruleEvidence
      ? assertFinanceResearchRuleUse(
          {
            source: strategyScope.source,
            accountScope: {
              accountId: portfolioContext.accountId,
              venue: portfolioContext.venue,
              asOf,
            },
            evidence: {
              id: ruleEvidence.id,
              sha256: createHash("sha256").update(ruleEvidence.text, "utf8").digest("hex"),
            },
            ...(controllerHandoff ? { parentRunId: controllerHandoff.sourceScope.runId } : {}),
          },
          strategyScope.evidence,
          portfolioContext,
          asOf,
        )
      : undefined;
  let equityUniverseSnapshot: FinanceResearchRunInput["equityUniverseSnapshot"];
  if (options.financeStateDir) {
    try {
      equityUniverseSnapshot = readFinanceResearchEquityUniverseSnapshot(
        options.financeStateDir,
        asOf,
      );
    } catch {
      // Preserve the planner's explicit missing-universe limitation; never substitute tickers.
      process.stderr.write(
        "controller equity universe unavailable or invalid; broad research remains scope-limited\n",
      );
    }
  }
  // The overnight questions are questions, not findings: they cannot select instruments,
  // and targets still come from the ask or the controller scope above.
  const openQuestions = options.openQuestionsPath
    ? await readOpenQuestions(options.openQuestionsPath)
    : [];
  // The annotation pass has to be read to matter. The state directory is the agreed
  // hand-off: the freshness window lives in the reader, so a weekend headline cannot
  // look like today's news, and a run without a state directory simply gets no block.
  const newsHighlights = options.financeStateDir
    ? readLatestNewsHighlights({
        directory: resolveFinanceStateDir({ directory: options.financeStateDir }).directory,
        asOf,
      })
    : [];
  const input: FinanceResearchRunInput = {
    ask,
    asOf,
    horizonMonths: options.horizonMonths,
    decisionMode: options.decisionMode,
    ...(options.executeModules ? { executeModules: true } : {}),
    controllerEvidence: [...(strategyScope?.evidence ?? []), ...suppliedControllerEvidence],
    ...(controllerHandoff ? { controllerHandoff } : {}),
    ...(controllerRuleUse ? { controllerRuleUse } : {}),
    ...(openQuestions.length > 0 ? { openQuestions } : {}),
    ...(newsHighlights.length > 0 ? { newsHighlights } : {}),
    ...(strategyScope
      ? {
          targets: buildDefaultFinanceResearchTargets(
            ask,
            options.horizonMonths,
            asOf,
            equityUniverseSnapshot,
            strategyScope.instruments,
            undefined,
            strategyScope.intradayInstruments,
            strategyScope.historyMonths,
          ),
        }
      : {}),
    ...(controllerResearchScope
      ? {
          controllerNightResearchScope: controllerResearchScope,
          targets: buildControllerNightResearchTargets({
            ask,
            horizonMonths: options.horizonMonths,
            asOf,
            instruments: controllerResearchScope.instruments,
          }),
        }
      : {}),
    ...(equityUniverseSnapshot ? { equityUniverseSnapshot } : {}),
    ...(asOfMode === undefined ? {} : { asOfMode }),
    ...(controllerPortfolioContext
      ? {
          portfolioContext: controllerPortfolioContext,
          strategyStage: "research_candidate" as const,
        }
      : {}),
  };
  const { realtimeRegistryOptions, collectionRegistryOptions } =
    buildFinanceResearchRegistryOptions(options.includeYahooPublicSources);
  const healthPrioritizedAdapters = options.live
    ? await financeResearchAdaptersWithFreshHealth({
        includeYahooPublicSources: options.includeYahooPublicSources,
        ...(options.financeStateDir ? { financeStateDir: options.financeStateDir } : {}),
        workspaceDir: WORKSPACE_DIR(),
        observedAt: new Date().toISOString(),
        registryOptions: { realtimeRegistryOptions, collectionRegistryOptions },
      })
    : undefined;
  const batchOptions = {
    maxApiCalls: options.maxApiCalls,
    maxConcurrency: options.maxConcurrency,
    maxSourcesPerJob: options.maxSourcesPerJob,
    sourceTimeoutMs: options.sourceTimeoutMs,
    totalTimeoutMs: options.totalTimeoutMs,
    retry: { attempts: options.retryAttempts },
    realtimeRegistryOptions,
    collectionRegistryOptions,
    ...healthPrioritizedAdapters,
    ...(options.live && options.write && options.financeStateDir
      ? {
          macroSnapshotDirectory: resolveFinanceStateDir({
            directory: options.financeStateDir,
          }).directory,
        }
      : {}),
  } as const;
  if (!options.live) {
    const receipt = await runFinanceResearchRun({
      input,
      workspaceDir: WORKSPACE_DIR(),
      ...(options.financeStateDir
        ? {
            financeStateDir: resolveFinanceStateDir({ directory: options.financeStateDir })
              .directory,
          }
        : {}),
      liveFetch: false,
      batchOptions,
    });
    const written = options.write ? await writeReceipt(receipt, asOf) : undefined;
    return { receipt, ...(written === undefined ? {} : { written }) };
  }
  const nativeTools = options.nativeTools
    ? buildFinanceResearchToolBelt({
        directory: options.financeStateDir
          ? resolveFinanceStateDir({ directory: options.financeStateDir }).directory
          : undefined,
      })
    : undefined;
  const workflow = createFinanceModelWorkflow(loadConfig(), {
    maxCalls: options.maxModelCalls,
    maxTokens: options.maxTokens,
    timeoutMs: options.timeoutMs,
    // Opt-in: every workflow adapter gets the read-only realtime/news tool belt.
    ...(nativeTools
      ? {
          adapterFactory: (cfg, adapterOptions) =>
            createConfiguredFinanceModelAdapter(cfg, { ...adapterOptions, ...nativeTools }),
        }
      : {}),
  });
  const governance = createApiSourceGovernanceRegistry({
    minIntervalMs: 250,
    maxConcurrent: 1,
    maxQueue: 64,
    failureThreshold: 3,
    resetAfterMs: 30_000,
  });
  const receipt = await runCheckpointedFinanceResearch(
    {
      input,
      workspaceDir: WORKSPACE_DIR(),
      ...(options.financeStateDir
        ? {
            financeStateDir: resolveFinanceStateDir({ directory: options.financeStateDir })
              .directory,
          }
        : {}),
      liveFetch: true,
      qualityEnabled: options.quality,
      directAnswer: options.directAnswer,
      allowProviderCalls: true,
      maxModelConcurrency: options.maxModelConcurrency,
      modelRouting: workflow.routing,
      ...(options.quality ? { qualityModelRouting: workflow.routing } : {}),
      ...(options.write && options.quality
        ? { qualityCheckpointStore: createCanonicalStateRootLogicalAgentCheckpointStore() }
        : {}),
      sourceGovernance: governance,
      batchOptions,
    },
    {
      directory: path.join(WORKSPACE_DIR(), "state", "finance-research-checkpoints"),
      runTimeoutMs: options.runTimeoutMs,
      maxModelCalls: options.maxModelCalls,
      ...(options.resumeRunId ? { resumeRunId: options.resumeRunId } : {}),
    },
  );
  const written = options.write ? await writeReceipt(receipt, asOf) : undefined;
  let thesisLearning: FinanceResearchThesisLearningResult | undefined;
  let strategyLearning: FinanceResearchStrategyLearningResult | undefined;
  if (options.persistTheses && written && options.financeStateDir) {
    const state = resolveFinanceStateDir({ directory: options.financeStateDir });
    const artifact = receipt.quality?.finalArtifact;
    try {
      const proposals = validateFinanceResearchThesisProposals({
        value: artifact?.supportingAnalysis?.financeThesisProposals,
        claims: artifact?.claims ?? [],
        evidence: (receipt.batch?.committeeEvidence ?? []).slice(
          0,
          QUALITY_HARNESS_MAX_EVIDENCE_ITEMS,
        ),
        instruments: receipt.plan.targets.map((target) => target.instrument),
        asOf,
        receiptReference: written.datedPath,
        runId: receipt.quality?.runId ?? "",
      });
      thesisLearning = await persistFinanceResearchThesisLearning({
        directory: state.directory,
        eligible:
          receipt.status === "candidate" &&
          receipt.gates.every((gate) => gate.passed) &&
          receipt.quality?.status === "verified" &&
          receipt.quality.quality.passed,
        proposals,
        observedAt: new Date().toISOString(),
      });
    } catch (error) {
      thesisLearning = Object.freeze({
        status: "refused",
        reason: error instanceof Error ? error.message : String(error),
        results: Object.freeze([]),
      });
    }
  }
  if (options.persistTheses && written && options.financeStateDir) {
    const artifact = receipt.quality?.finalArtifact;
    let stage: "proposal_validation" | "draft_persistence" = "proposal_validation";
    try {
      strategyLearning = await persistFinanceResearchStrategyLearning({
        onStage: (next) => {
          stage = next;
        },
        directory: resolveFinanceStateDir({ directory: options.financeStateDir }).directory,
        eligible:
          receipt.status === "candidate" &&
          receipt.gates.every((gate) => gate.passed) &&
          receipt.quality?.status === "verified" &&
          receipt.quality.quality.passed,
        value: artifact?.supportingAnalysis?.financeStrategyRuleProposals,
        claims: artifact?.claims ?? [],
        evidence: (receipt.batch?.committeeEvidence ?? []).slice(
          0,
          QUALITY_HARNESS_MAX_EVIDENCE_ITEMS,
        ),
        instruments: receipt.plan.targets.map((target) => target.instrument),
        asOf,
        observedAt: new Date().toISOString(),
        receiptReference: written.datedPath,
        runId: receipt.quality?.runId ?? "",
      });
    } catch {
      strategyLearning = {
        status: "refused",
        stage,
        reason:
          stage === "proposal_validation"
            ? "method_draft_source_or_schema_invalid"
            : "method_draft_ledger_failed",
        results: [],
      };
    }
  }
  const portfolioPlanWrite = options.portfolioPlanOut
    ? await publishResearchCapitalOutcome(options.portfolioPlanOut, receipt)
    : undefined;
  const agentDecisions = await publishAgentTradeDecisions({
    directory: resolveFinanceStateDir(
      options.financeStateDir ? { directory: path.resolve(options.financeStateDir) } : {},
    ).directory,
    receipt,
  }).catch((error: unknown) => ({
    written: [],
    // A silent empty result used to look exactly like "the model proposed nothing", so a
    // broken journal hid the whole decision lane for months. Name the failure instead.
    skipped: [
      `agentTradeDecisions: journal publish failed: ${error instanceof Error ? error.message : String(error)}`,
    ],
  }));
  return {
    receipt,
    ...(written === undefined ? {} : { written }),
    ...(portfolioPlanWrite === undefined
      ? {}
      : { portfolioPlanWritten: portfolioPlanWrite.path, portfolioPlanWrite }),
    ...(agentDecisions.written.length === 0
      ? {}
      : { agentDecisionsWritten: agentDecisions.written }),
    ...(agentDecisions.skipped.length === 0
      ? {}
      : { agentDecisionsSkipped: agentDecisions.skipped }),
    ...(thesisLearning === undefined ? {} : { thesisLearning }),
    ...(strategyLearning === undefined ? {} : { strategyLearning }),
  };
}

/** Machine protocol stays small; full evidence remains in the written receipt. */
export function compactFinanceResearchSummary(
  summary: Pick<
    ReturnType<typeof summarizeReceipt>,
    "schemaVersion" | "boundary" | "status" | "answerDecision" | "gates" | "directAnswer"
  > & {
    plan: { asOf: string };
    // Optional so callers/tests that build a compact summary by hand stay valid. `main()`
    // always supplies `usage` from `summarizeReceipt` and adds `deterministicBrief` when the
    // provider produced no LLM answer. Both are diagnostics: neither changes the exit code,
    // `status`, gates or execution authority.
    usage?: Readonly<{
      committeeModelCallCount: number;
      qualityAttempts: number;
      llmAnswerDelivered: boolean;
    }>;
    deterministicBrief?: Readonly<{
      boundary: string;
      executionAuthority: string;
      asOf: string;
      text: string;
      breadth: unknown;
      dataQuality: unknown;
    }>;
    written?: unknown;
    portfolioPlanWritten?: string;
    portfolioPlanWrite?: FinancePortfolioPlanWrite;
    portfolioAbstention?: FinanceResearchRunReceipt["portfolioAbstention"];
    /**
     * Committee role errors are the only evidence that classifies a provider stop when
     * the run has no top-level `failure` block. The scheduler reads
     * `committee.model.roleStatuses` to tell "the provider refused us" apart from
     * "the research reached a verdict"; dropping it here made the deterministic rule
     * lane unavailable for a whole session on 2026-11-09. Bounded on purpose.
     */
    committee?: Readonly<{
      model: Readonly<{
        status: string;
        roleStatuses: readonly Readonly<{
          taskId: string;
          status: string;
          error?: string;
        }>[];
      }>;
    }>;
    controllerHandoff?: FinanceResearchControllerHandoff;
    controllerRuleUse?: FinanceResearchControllerRuleUse;
    intradayFeedbackReview?: FinanceResearchRunReceipt["intradayFeedbackReview"];
    thesisLearning?: FinanceResearchThesisLearningResult;
    strategyLearning?: FinanceResearchStrategyLearningResult;
  },
) {
  return {
    schemaVersion: summary.schemaVersion,
    boundary: summary.boundary,
    status: summary.status,
    answerDecision: summary.answerDecision,
    plan: { asOf: summary.plan.asOf },
    ...(summary.usage ? { usage: summary.usage } : {}),
    // Read-only fallback: a deterministic market read is NOT an LLM research answer. It
    // carries its own no-authority boundary so no downstream reader can mistake it for an
    // adopted or reviewed conclusion.
    ...(summary.deterministicBrief ? { deterministicBrief: summary.deterministicBrief } : {}),
    ...(summary.directAnswer
      ? {
          directAnswer: {
            boundary: summary.directAnswer.boundary,
            answer: summary.directAnswer.answer,
            source: summary.directAnswer.source,
            review: summary.directAnswer.review,
            // Wiring 2026-11-08: the full summary and the agent tool both carry
            // gateDiagnostics, but compact dropped it — and the existing tests hand-built
            // inputs that *did* include it, so production could lose the field unnoticed.
            // Keep it bounded (8 gates, 400-char reasons). Deliberately NOT copying the
            // full artifact: that stays in the written receipt to respect the 2 MB ceiling.
            ...(Array.isArray(summary.directAnswer.gateDiagnostics)
              ? {
                  gateDiagnostics: summary.directAnswer.gateDiagnostics.slice(0, 8).map((gate) => ({
                    id: gate.id,
                    passed: gate.passed,
                    reason: gate.reason.slice(0, 400),
                  })),
                }
              : {}),
          },
        }
      : {}),
    // Wiring 2026-11-07: the compact summary dropped `reason`, so every downstream log could
    // only say `gate_not_passed:<id>` — a review skipped by design and a real failure were
    // indistinguishable. Keep a bounded reason; the whole summary has a 2 MB ceiling.
    gates: summary.gates.map((gate) => ({
      id: gate.id,
      passed: gate.passed,
      ...(gate.reason ? { reason: gate.reason.slice(0, 400) } : {}),
    })),
    written: summary.written,
    portfolioPlanWritten: summary.portfolioPlanWritten,
    portfolioPlanWrite: summary.portfolioPlanWrite,
    ...(summary.thesisLearning
      ? {
          thesisLearning: {
            status: summary.thesisLearning.status,
            reason: summary.thesisLearning.reason?.slice(0, 240),
            headRef: summary.thesisLearning.headRef,
            recordCount: summary.thesisLearning.recordCount,
            resultCount: summary.thesisLearning.results.length,
            results: summary.thesisLearning.results.slice(0, 8).map((entry) => ({
              thesisId: entry.thesisId,
              action: entry.action,
              recordRef: entry.recordRef,
              reason: entry.reason?.slice(0, 160),
            })),
            omittedResultCount: Math.max(0, summary.thesisLearning.results.length - 8),
          },
        }
      : {}),
    ...(summary.strategyLearning
      ? {
          strategyLearning: {
            status: summary.strategyLearning.status,
            resultCount: summary.strategyLearning.results.length,
          },
        }
      : {}),
    ...(summary.portfolioAbstention ? { portfolioAbstention: summary.portfolioAbstention } : {}),
    ...(summary.committee
      ? {
          committee: {
            model: {
              status: summary.committee.model.status,
              roleStatuses: summary.committee.model.roleStatuses.slice(0, 4).map((role) => ({
                taskId: role.taskId,
                status: role.status,
                ...(role.error === undefined ? {} : { error: role.error.slice(0, 240) }),
              })),
            },
          },
        }
      : {}),
    ...(summary.controllerHandoff ? { controllerHandoff: summary.controllerHandoff } : {}),
    ...(summary.controllerRuleUse ? { controllerRuleUse: summary.controllerRuleUse } : {}),
    ...(summary.intradayFeedbackReview
      ? {
          intradayFeedbackReview: {
            boundary: summary.intradayFeedbackReview.boundary,
            inputCount: summary.intradayFeedbackReview.inputCount,
            respondedCount: summary.intradayFeedbackReview.respondedCount,
            unaddressedCount:
              summary.intradayFeedbackReview.inputCount -
              summary.intradayFeedbackReview.respondedCount,
            researchAccepted: summary.intradayFeedbackReview.researchAccepted,
            gapCount: summary.intradayFeedbackReview.gaps.length,
            details: "original_written_research_receipt",
          },
        }
      : {}),
  };
}

export function compactFinanceResearchFailure(error: FinanceResearchRunFailure) {
  return {
    schemaVersion: "lcx_finance_research_operator_v1",
    boundary: "local_finance_research_run_only",
    status: "failed",
    answerDecision: "return_failed_reason",
    failure: {
      reason: error.reason,
      failureClass: error.failureClass,
      ...(error.enteredStage ? { enteredStage: error.enteredStage } : {}),
      runId: error.runId,
      checkpointPath: error.checkpointPath,
      startedAt: error.startedAt,
    },
    gates: [],
  };
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const result = await run(options);
  const summary = {
    ...summarizeReceipt(result.receipt, options),
    ...(result.written === undefined ? {} : { written: result.written }),
    ...(result.portfolioPlanWritten === undefined
      ? {}
      : {
          portfolioPlanWritten: result.portfolioPlanWritten,
          portfolioPlanWrite: result.portfolioPlanWrite,
        }),
    ...(result.thesisLearning === undefined ? {} : { thesisLearning: result.thesisLearning }),
    ...(result.strategyLearning === undefined ? {} : { strategyLearning: result.strategyLearning }),
  };
  // Wiring 2026-11-08: when the provider produced no LLM answer (billing/quota/outage),
  // the compact stdout used to carry only four gates — no market read, no call count. Surface
  // the deterministic close-only brief that already exists on disk so the cycle still has a
  // judgement to read. Strictly read-only: its own no-authority boundary, no adoption, no
  // gate changes, and deliberately NOT a reason to change the exit code below.
  const fallbackBrief =
    summary.directAnswer === undefined
      ? await readFinanceMarketRegimeBriefLatest(
          resolveFinanceStateDir({ directory: options.financeStateDir }).directory,
        ).catch(() => null)
      : null;
  const output = {
    ...summary,
    ...(fallbackBrief
      ? {
          deterministicBrief: {
            boundary: fallbackBrief.boundary,
            executionAuthority: fallbackBrief.executionAuthority,
            asOf: fallbackBrief.asOf,
            text: fallbackBrief.text.slice(0, 1_600),
            breadth: fallbackBrief.breadth,
            dataQuality: fallbackBrief.dataQuality,
          },
        }
      : {}),
  };
  if (options.json) {
    process.stdout.write(
      `${JSON.stringify(options.schedulerSummary ? compactFinanceResearchSummary(output) : output, null, 2)}\n`,
    );
  } else {
    process.stdout.write(
      [
        `finance_research_run=${output.status}`,
        `answer_decision=${output.answerDecision}`,
        ...(output.directAnswer ? [`answer=${output.directAnswer.answer}`] : []),
        ...(output.deterministicBrief
          ? [
              `deterministic_brief=${output.deterministicBrief.asOf}:${output.deterministicBrief.boundary}`,
            ]
          : []),
        `committee_model_calls=${output.usage.committeeModelCallCount}`,
        `expected_jobs=${output.plan.expectedJobCount}`,
        `gates=${output.gates.map((gate) => `${gate.id}:${gate.passed ? "pass" : "fail"}`).join(",")}`,
        ...(result.thesisLearning ? [`thesis_learning=${result.thesisLearning.status}`] : []),
        `not_touched=${output.notTouched.join(",")}`,
      ].join("\n") + "\n",
    );
  }
  // Exit status answers "did this run deliver a research answer?", not "was the answer
  // adopted?". A direct answer is a delivered result even though `status` still reports
  // the unreviewed gates; adoption stays a separate, downstream decision.
  return summary.status === "candidate" ||
    summary.status === "planned" ||
    summary.directAnswer !== undefined
    ? 0
    : 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main();
  } catch (error) {
    if (error instanceof HelpRequestedError) {
      process.stdout.write(`${usage()}\n`);
      process.exitCode = 0;
    } else {
      if (
        error instanceof FinanceResearchRunFailure &&
        (process.argv.includes("--scheduler-summary") || process.argv.includes("--json"))
      ) {
        process.stdout.write(`${JSON.stringify(compactFinanceResearchFailure(error))}\n`);
      }
      process.stderr.write(
        `lcx finance research run failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 2;
    }
  }
}
