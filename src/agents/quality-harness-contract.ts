import { createHash } from "node:crypto";
import { inspectEvidenceMultiplicity } from "./evidence-source-identity.js";
import {
  FINANCE_RESEARCH_CLAIM_EPISTEMIC_CLASSES,
  FINANCE_RESEARCH_EVIDENCE_RELATIONS,
} from "./finance-research-provenance.js";
import {
  buildDefaultLogicalAgentPlan,
  type LogicalAgentExecutionContext,
  type LogicalAgentModelInvoker,
  type LogicalAgentModelRouting,
  type LogicalAgentCheckpointStore,
  type ModelCallReceipt,
  type LogicalAgentPlanResult,
  type LogicalAgentPoolStatus,
  type LogicalAgentSideEffect,
  type LogicalAgentTask,
  type LogicalAgentTaskResult,
} from "./logical-agent-pool.js";
import {
  collectQualityFindings,
  qualityFindingPacket,
  qualityFindingReviewRole,
  RECONCILABLE_REVIEW_ROLES,
  type QualityFindingClosure,
  type QualityFindingPacket,
  type QualityFindingReceipt,
} from "./quality-harness-findings.js";

/** Existing finance workflow route ceiling, shared with rendered cloud prompt checks. */
export const FINANCE_WORKFLOW_MAX_MODEL_INPUT_BYTES = 256_000;

export const QUALITY_HARNESS_SCHEMA_VERSION = 1 as const;

export type QualityHarnessStage =
  | "intake"
  | "extraction"
  | "classification"
  | "evidence"
  | "risk"
  | "exposure"
  | "draft"
  | "adversarial"
  | "format"
  | "precheck";

export const QUALITY_HARNESS_REVIEW_AGENTS = [
  "evidence_integrity",
  "adversarial_challenge",
  "final_precheck",
] as const;

export const QUALITY_HARNESS_CLAIM_EPISTEMIC_CLASSES = FINANCE_RESEARCH_CLAIM_EPISTEMIC_CLASSES;
export const QUALITY_HARNESS_EVIDENCE_RELATIONS = FINANCE_RESEARCH_EVIDENCE_RELATIONS;

type QualityHarnessReviewAgentId = (typeof QUALITY_HARNESS_REVIEW_AGENTS)[number];

export type QualityHarnessEvidence = Readonly<{
  /** Caller-declared evidence semantics; never inferred from model disclaimers. */
  kind?: "synthetic_fixture" | "policy";
  id: string;
  text: string;
  source?: string;
}>;

/**
 * Default batch count when a caller omits `maxEvidenceBatches`. It must never exceed the
 * hard limit below: the planner rejects any value above it, so a larger default made every
 * default call throw before one stage ran (2026-10-24: 18 quality-harness tests were red
 * for exactly this reason, and any production caller that omitted the option failed).
 */
export const QUALITY_HARNESS_MAX_EVIDENCE_BATCHES = 6;
/** Explicit bounded callers may use up to 21 stages per attempt; model-call budgets still apply. */
export const QUALITY_HARNESS_EVIDENCE_BATCH_LIMIT = 6;
// Evidence ceilings are runaway guards, not a judgement about how much evidence a
// question deserves. 4 x 16 = 64 silently truncated richer packets; the model decides
// when it has enough, and the context window is the real bound. The item cap is the
// batch cap times the per-batch cap, so it matches what can actually be reviewed:
// 6 x 32 = 192. A larger declared cap would select items the batch limit then rejects.
export const QUALITY_HARNESS_MAX_EVIDENCE_ITEMS_PER_BATCH = 32;
export const QUALITY_HARNESS_MAX_EVIDENCE_ITEMS =
  QUALITY_HARNESS_MAX_EVIDENCE_BATCHES * QUALITY_HARNESS_MAX_EVIDENCE_ITEMS_PER_BATCH;

/**
 * Rendered characters allowed for the evidence section of one batch prompt.
 *
 * This is a per-call packing bound, not a limit on how much evidence a review may see:
 * every supplied item is still passed whole, and an item that cannot fit is a hard
 * failure, never a silent truncation. The bound is derived from the request ceiling
 * (`FINANCE_WORKFLOW_MAX_MODEL_INPUT_BYTES` = 256_000 bytes). Measured on the real
 * 2026-10-24 packet, the largest complete batch prompt at this bound was 113_799 bytes
 * (44% of the ceiling), leaving room for stage dependencies and UTF-8 expansion.
 *
 * 64_000 rejected any single record above 64 KB and failed the whole quality preflight
 * before one stage ran (`finance-module:technical_timing` 70_486 and
 * `finance-module:finance_learning_memory` 70_862; packet total 409_765). At 112_000 the
 * same 45-item / 410 KB packet packs into 5 of the 6 permitted batches, leaving one
 * batch of growth headroom. 88_000 only reaches 6 (no headroom) because the two ~70 KB
 * records cannot pair with the 20 KB record, and larger bounds pack worse: greedy
 * packing fragments the packet across fewer, emptier batches.
 */
export const QUALITY_HARNESS_MAX_EVIDENCE_SECTION_CHARS = 112_000;

/** Controller-authored coverage from the original evidence packet through runner selection. */
export type QualityHarnessEvidenceCoverage = Readonly<{
  sourceEvidenceIds: readonly string[];
  selectedEvidenceIds: readonly string[];
  runnerOmittedEvidenceIds: readonly string[];
  runnerClippedEvidenceIds: readonly string[];
}>;

export type QualityHarnessRequest = Readonly<{
  task: string;
  evidence: readonly QualityHarnessEvidence[];
  /** One immutable fact packet visible to every specialist and reviewer. */
  sharedContext?: Readonly<Record<string, unknown>>;
}>;

export type QualityHarnessClaim = Readonly<{
  id: string;
  text: string;
  status: "supported" | "uncertain";
  evidenceIds: readonly string[];
  /** Epistemic origin is a model annotation, not a truth, source-quality, or promotion verdict. */
  epistemicClass?: (typeof QUALITY_HARNESS_CLAIM_EPISTEMIC_CLASSES)[number];
  /** Calculation method, estimate assumptions, or reasoning bridge for non-source claims. */
  basis?: string;
  /** When present, classifies every cited evidence ID exactly once. */
  evidenceRelations?: readonly Readonly<{
    evidenceId: string;
    relation: (typeof QUALITY_HARNESS_EVIDENCE_RELATIONS)[number];
  }>[];
  uncertainty?: string;
}>;

export type QualityHarnessArtifact = Readonly<{
  supportingAnalysis?: Readonly<Record<string, unknown>>;
  answer: string;
  claims: readonly QualityHarnessClaim[];
}>;

export type QualityHarnessReview = Readonly<{
  verdict: "pass" | "revise" | "reject";
  criticalFindings: readonly string[];
  evidenceGaps: readonly string[];
  notes: readonly string[];
  findingClosure?: QualityFindingClosure;
}>;

export type QualityHarnessStageOutput =
  | Readonly<{
      kind: "plan";
      requirements: readonly string[];
      missingEvidence: readonly string[];
    }>
  | Readonly<{
      kind: "artifact";
      artifact: QualityHarnessArtifact;
    }>
  | Readonly<{
      kind: "review";
      review: QualityHarnessReview;
    }>;

export type QualityHarnessModelRequest = Readonly<{
  schemaVersion: typeof QUALITY_HARNESS_SCHEMA_VERSION;
  runId: string;
  attempt: number;
  stage: QualityHarnessStage;
  agentId: string;
  task: string;
  evidence: readonly QualityHarnessEvidence[];
  sharedContext: Readonly<Record<string, unknown>>;
  dependencyOutputs: Readonly<Record<string, unknown>>;
  repairFeedback: readonly string[];
  instructions: string;
  /** Identifies controller-planned review passes over a bounded evidence packet. */
  evidenceBatchMode?: "context_extraction" | "final_artifact_audit";
  findingPacket?: QualityFindingPacket;
  /** Trusted controller metadata; this is never read from a model response. */
  evidenceCoverage?: QualityHarnessEvidenceCoverage;
}>;

export type QualityHarnessVerification = Readonly<{
  status: "not-requested" | "passed" | "failed" | "blocked";
  summary: string;
  details: readonly string[];
}>;

export type QualityHarnessVerifier = (params: {
  request: QualityHarnessRequest;
  artifact: QualityHarnessArtifact;
  attempt: number;
  signal: AbortSignal;
}) => QualityHarnessVerification | Promise<QualityHarnessVerification>;

export type QualityHarnessOptions = Readonly<{
  allowProviderCalls?: boolean;
  request: QualityHarnessRequest;
  requireEvidenceCoverage?: boolean;
  evidenceCoverage?: QualityHarnessEvidenceCoverage;
  /** Default four; callers may declare up to six without relaxing item or prompt limits. */
  maxEvidenceBatches?: number;
  /** Caller-owned persistence of complete stage outputs; injection does not enable resume. */
  checkpointStore?: LogicalAgentCheckpointStore<QualityHarnessStageOutput>;
  modelInvoker?: LogicalAgentModelInvoker;
  modelRouting?: LogicalAgentModelRouting;
  signal?: AbortSignal;
  modelId?: string;
  maxConcurrency?: 1 | 2;
  memoryBudgetMb?: number;
  taskTimeoutMs?: number;
  verifierTimeoutMs?: number;
  maxAttempts?: 1 | 2;
  verify?: QualityHarnessVerifier;
  createRunId?: () => string;
  now?: () => string;
}>;

export type QualityHarnessStageInput = Readonly<{
  runId: string;
  attempt: number;
  stage: QualityHarnessStage;
  request: QualityHarnessRequest;
  /** Full normalized evidence used only to bind final-precheck closure hashes. */
  findingEvidence?: readonly QualityHarnessEvidence[];
  evidenceBatchMode?: "context_extraction" | "final_artifact_audit";
  evidenceCoverage?: QualityHarnessEvidenceCoverage;
  repairFeedback: readonly string[];
}>;

export type QualityHarnessGate = Readonly<{
  id:
    | "all_stages_completed"
    | "artifact_contract"
    | "claims_grounded"
    | "supporting_role_reviews"
    | "evidence_integrity_review"
    | "adversarial_review"
    | "final_precheck"
    | "finance_answer_safety"
    | "evidence_coverage"
    | "evidence_batch_reviews"
    | "no_forbidden_side_effects";
  passed: boolean;
  reason: string;
  // 准则（2026-11-08）：这里**没有** `blocking` 开关，是有意的。审核门与防伪造门共用
  // `adversarial_review` / `final_precheck`，按 gate 降级会放行伪造闭合。减薄只能在
  // finding 层区分 `closureFailure` 后再做，详见 `quality-harness-quality.ts` 的聚合处。
}>;

export type QualityHarnessStageReceipt = Readonly<{
  taskId: string;
  agentId: string;
  status: string;
  modelId: string;
  modelCalls?: readonly ModelCallReceipt[];
  outputKind?: QualityHarnessStageOutput["kind"];
  reviewVerdict?: QualityHarnessReview["verdict"];
  findingCount?: number;
  sideEffects: readonly LogicalAgentSideEffect[];
  error?: string;
}>;

export type QualityHarnessAttemptReceipt = Readonly<{
  attempt: number;
  status:
    | "quality-passed"
    | "quality-failed"
    | "execution-failed"
    | "verification-failed"
    | "verification-blocked";
  planStatus: LogicalAgentPlanResult<QualityHarnessStageOutput>["status"];
  stages: readonly QualityHarnessStageReceipt[];
  /** Same-run preparation outputs reused without a new model call. */
  reusedStageIds?: readonly string[];
  gates: readonly QualityHarnessGate[];
  findings?: readonly QualityFindingReceipt[];
  feedback: readonly string[];
  verification: QualityHarnessVerification;
}>;

export type QualityHarnessReceipt = Readonly<{
  schemaVersion: typeof QUALITY_HARNESS_SCHEMA_VERSION;
  harness: "lcx-quality";
  status:
    | "verified"
    | "completed-unverified"
    | "quality-failed"
    | "verification-failed"
    | "failed"
    | "blocked";
  runId: string;
  task: Readonly<{ sha256: string; length: number }>;
  modelPool: LogicalAgentPoolStatus;
  execution: Readonly<{
    backend: "injected_model_invoker" | "role_model_router";
    evidenceMode:
      | "deterministic"
      | "injected"
      | "adapter-unattested"
      | "adapter-attested"
      | "mixed";
    modelCalls: readonly ModelCallReceipt[];
    modelDiversity?: Readonly<{
      draftModel: string | null;
      reviewModels: readonly string[];
      hasDistinctReviewModel: boolean;
      allPostDraftReviewsSeparated?: boolean;
    }>;
    modelId: string;
    realModelInferenceObserved: boolean;
    allModelCallsAttested: boolean;
    providerCallsMade: "not-observed" | "caller-attested" | "adapter-attested";
    externalSideEffects: "not-observed" | "caller-attested" | "adapter-attested";
  }>;
  evidenceScope?: ReturnType<typeof inspectEvidenceMultiplicity>;
  evidenceCoverage?: Readonly<{
    controller?: QualityHarnessEvidenceCoverage;
    batches?: readonly Readonly<{
      index: number;
      total: number;
      evidenceIds: readonly string[];
    }>[];
    passed: boolean;
    issues: readonly string[];
  }>;
  plannedStages: readonly QualityHarnessStage[];
  attempts: readonly QualityHarnessAttemptReceipt[];
  finalArtifact?: QualityHarnessArtifact;
  verification: QualityHarnessVerification;
  quality: Readonly<{
    passed: boolean;
    independentRoleReviewCount: number;
    reviewAgents: readonly QualityHarnessReviewAgentId[];
  }>;
  repair: Readonly<{
    attemptsUsed: number;
    maxAttempts: 1 | 2;
    repairTriggered: boolean;
  }>;
}>;

export const QUALITY_HARNESS_STAGES: readonly QualityHarnessStage[] = [
  "intake",
  "extraction",
  "classification",
  "evidence",
  "risk",
  "exposure",
  "draft",
  "adversarial",
  "format",
  "precheck",
];
export const STAGE_BY_AGENT_ID: Readonly<Record<string, QualityHarnessStage>> = Object.freeze({
  data_cleaning: "intake",
  financial_extraction: "extraction",
  news_classification: "classification",
  evidence_integrity: "evidence",
  risk_check: "risk",
  portfolio_exposure: "exposure",
  research_draft: "draft",
  adversarial_challenge: "adversarial",
  formatting: "format",
  final_precheck: "precheck",
});
// Long-form fields (task, answer) carry the research payload itself; a blanket cap on
// them rejects legitimate work before the stage can run, and the real limit is the
// model's own context window. Short identifier fields keep their explicit bounds.
const MAX_TEXT_LENGTH = Number.POSITIVE_INFINITY;
export const QUALITY_HARNESS_MAX_EVIDENCE_TEXT_LENGTH = Number.POSITIVE_INFINITY;

export function isQualityRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requiredQualityText(
  value: unknown,
  label: string,
  maxLength = MAX_TEXT_LENGTH,
): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a non-empty string`);
  }
  const text = value.trim();
  if (text.length > maxLength) {
    throw new Error(`${label} exceeds ${maxLength} characters`);
  }
  return text;
}

export function qualityStringArray(value: unknown, label: string, required = true): string[] {
  if (value === undefined && !required) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array of strings`);
  }
  return value.map((entry, index) => requiredQualityText(entry, `${label}[${index}]`, 1_000));
}

export function normalizeQualityRequest(request: QualityHarnessRequest): QualityHarnessRequest {
  const task = requiredQualityText(request.task, "task");
  if (!Array.isArray(request.evidence) || request.evidence.length === 0) {
    throw new Error("quality harness requires at least one evidence item");
  }
  const ids = new Set<string>();
  const evidence = request.evidence.map((entry, index) => {
    if (!isQualityRecord(entry)) {
      throw new Error(`evidence[${index}] must be an object`);
    }
    const id = requiredQualityText(entry.id, `evidence[${index}].id`, 200);
    if (ids.has(id)) {
      throw new Error(`duplicate evidence id: ${id}`);
    }
    ids.add(id);
    if (entry.kind !== undefined && entry.kind !== "synthetic_fixture" && entry.kind !== "policy") {
      throw new Error("evidence.kind must be synthetic_fixture or policy");
    }
    const source =
      entry.source === undefined
        ? undefined
        : requiredQualityText(entry.source, "evidence.source", 1_000);
    return Object.freeze({
      id,
      text: requiredQualityText(
        entry.text,
        `evidence[${index}].text`,
        QUALITY_HARNESS_MAX_EVIDENCE_TEXT_LENGTH,
      ),
      ...(source ? { source } : {}),
      ...(entry.kind ? { kind: entry.kind } : {}),
    });
  });
  const sharedContext =
    request.sharedContext === undefined
      ? undefined
      : normalizeQualitySharedContext(request.sharedContext);
  return Object.freeze({
    task,
    evidence: Object.freeze(evidence),
    sharedContext: Object.freeze({
      ...sharedContext,
      evidenceMultiplicity: inspectEvidenceMultiplicity(evidence),
    }),
  });
}

function normalizeQualitySharedContext(
  value: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("quality harness sharedContext must be an object");
  }
  let cloned: Readonly<Record<string, unknown>>;
  try {
    cloned = structuredClone(value);
  } catch {
    throw new Error("quality harness sharedContext must be structured-cloneable");
  }
  return Object.freeze(cloned);
}

function normalizeFeedback(feedback: readonly string[]): string[] {
  return feedback
    .filter((item) => typeof item === "string" && item.trim())
    .map((item) => item.trim().slice(0, 1_000))
    .slice(0, 12);
}

export function buildQualityHarnessPlan(params: {
  runId: string;
  attempt: number;
  request: QualityHarnessRequest;
  evidenceBatches?: readonly (readonly QualityHarnessEvidence[])[];
  auditEvidenceBatches?: boolean;
  evidenceCoverage?: QualityHarnessEvidenceCoverage;
  repairFeedback?: readonly string[];
}): Array<LogicalAgentTask<QualityHarnessStageInput>> {
  const evidenceBatches = params.evidenceBatches ?? [params.request.evidence];
  const primaryRequest = Object.freeze({
    ...params.request,
    evidence: evidenceBatches[0] ?? params.request.evidence,
  });
  const batchExtractTaskIds = params.auditEvidenceBatches
    ? evidenceBatches.slice(1).map((_, index) => `evidence_batch_extract_${index + 2}`)
    : [];
  const batchReviewTaskIds = params.auditEvidenceBatches
    ? evidenceBatches.map((_, index) => `evidence_batch_review_${index + 1}`)
    : [];
  const input = (
    stage: QualityHarnessStage,
    request = primaryRequest,
    evidenceBatchMode?: QualityHarnessStageInput["evidenceBatchMode"],
  ): QualityHarnessStageInput =>
    Object.freeze({
      runId: requiredQualityText(params.runId, "runId", 200),
      attempt: params.attempt,
      stage,
      request,
      ...(stage === "precheck" ? { findingEvidence: params.request.evidence } : {}),
      ...(evidenceBatchMode ? { evidenceBatchMode } : {}),
      ...(params.evidenceCoverage ? { evidenceCoverage: params.evidenceCoverage } : {}),
      repairFeedback: Object.freeze(normalizeFeedback(params.repairFeedback ?? [])),
    });
  const basePlan = buildDefaultLogicalAgentPlan({
    ask: primaryRequest.task,
    evidence: primaryRequest.evidence.map((entry) => `[${entry.id}] ${entry.text}`),
  });
  const plan = basePlan.map((task) => {
    const stage = STAGE_BY_AGENT_ID[task.agentId];
    if (!stage) {
      throw new Error(`quality harness has no stage mapping for ${task.agentId}`);
    }
    const extraDependencies =
      task.id === "final_precheck"
        ? [...batchExtractTaskIds, ...batchReviewTaskIds]
        : task.id === "data_cleaning" || task.id === "financial_extraction"
          ? []
          : batchExtractTaskIds;
    return {
      id: task.id,
      agentId: task.agentId,
      input: input(stage, primaryRequest),
      ...(task.dependsOn
        ? {
            dependsOn:
              task.id === "final_precheck"
                ? [
                    ...new Set([
                      ...task.dependsOn,
                      ...RECONCILABLE_REVIEW_ROLES,
                      "research_draft",
                      ...extraDependencies,
                    ]),
                  ]
                : [...new Set([...task.dependsOn, ...extraDependencies])],
          }
        : {}),
    };
  });
  for (let index = 1; params.auditEvidenceBatches && index < evidenceBatches.length; index += 1) {
    const batchNumber = index + 1;
    const evidence = evidenceBatches[index];
    if (!evidence) {
      continue;
    }
    const batchRequest = Object.freeze({ ...params.request, evidence });
    plan.push({
      id: `evidence_batch_extract_${batchNumber}`,
      agentId: "evidence_integrity",
      input: input("extraction", batchRequest, "context_extraction"),
      dependsOn: ["data_cleaning"],
    });
  }
  if (params.auditEvidenceBatches) {
    evidenceBatches.forEach((evidence, index) => {
      const batchRequest = Object.freeze({ ...params.request, evidence });
      plan.push({
        id: `evidence_batch_review_${index + 1}`,
        agentId: "evidence_integrity",
        input: input("evidence", batchRequest, "final_artifact_audit"),
        dependsOn: ["formatting"],
      });
    });
  }
  return plan;
}

export function stageInstructions(stage: QualityHarnessStage): string {
  switch (stage) {
    case "intake":
      return "Return JSON {kind:'plan',requirements:string[],missingEvidence:string[]}; normalize the task and do not invent facts.";
    case "extraction":
      return "Extract only facts present in the evidence and return a review JSON; flag missing fields instead of filling them.";
    case "classification":
      return "Classify the task and evidence implications without adding facts; return a review JSON with uncertainty visible.";
    case "evidence":
      return "Audit the evidence and intake plan. Return JSON {kind:'review',review:{verdict:'pass'|'revise'|'reject',criticalFindings:string[],evidenceGaps:string[],notes:string[]}}.";
    case "risk":
      return "Check downside, constraints, unsafe overclaiming, and action-authority leakage. Return a review JSON.";
    case "exposure":
      return "Check scope, concentration, dependencies, and missing inputs relevant to the task. Return a review JSON.";
    case "draft":
      return `Return JSON {kind:'artifact',artifact:{answer:string,claims:[{id,text,status:'supported'|'uncertain',evidenceIds:string[],epistemicClass?:'${FINANCE_RESEARCH_CLAIM_EPISTEMIC_CLASSES.join("'|'")}',basis?:string,evidenceRelations?:[{evidenceId,relation:'${FINANCE_RESEARCH_EVIDENCE_RELATIONS.join("'|'")}'}],uncertainty?:string}]}}. Every supported claim must cite evidence IDs. sharedContext.evidenceMultiplicity is computed from the supplied packet: duplicateGroups are not independent corroboration; distinctPacketGroups is not an independent source count. Upstream lineage and semantic truth remain unassessed. For each claim classify epistemic origin without implying truth or source quality; provide basis for calculations, estimates, inferences, and hypotheses; when evidenceRelations is present, include every cited evidence ID exactly once and do not hide contrary evidence. A relation describes whether that evidence supports or refutes this claim: a source containing conflicting values supports the claim that those values conflict; use contradicts only when it refutes the claim itself. Mark gaps uncertain.`;
    case "adversarial":
      return "Try to falsify the draft. Return concise JSON review. Do not quote supplied evidence or restate the draft; keep each note, critical finding, and evidence gap to one short sentence. Preserve every independent actionable finding and unresolved evidence gap. Use pass only when there is no critical finding and no evidence gap.";
    case "format":
      return "Rewrite the draft after the challenge without dropping caveats, claim provenance, or evidence links. Recheck evidenceRelations against the rewritten claim itself: evidence supports a claim describing its own conflicting values, unless it refutes that claim. Keep source-reported facts in separate supported source_report claims and interpretations in uncertain claims; do not merge a supported status count into an uncertain inference. Preserve the source's exact units and time scope: never attach a currency to unitless ledger values or treat a mark timestamp as the cumulative PnL window. When account scope or units are unknown, state that limitation rather than repeat an unverified amount. Describe historical order observations as recorded status counts with their source and as-of time; do not claim this run executed orders. Return the artifact JSON contract exactly.";
    case "precheck":
      return "Perform the final independent role check. Return concise JSON review and reject unsupported claims, missing evidence, unsafe overclaiming, or dropped uncertainty. Do not quote or reproduce the artifact or evidence. Keep each note, critical finding, and evidence gap to one short sentence while preserving every independent actionable issue and required version-bound findingClosure resolution. Upstream reviews may include bounded note previews; anything actionable must appear in criticalFindings or evidenceGaps. Do not infer the contents of omitted or truncated notes.";
  }
}

function compactOutput(output: QualityHarnessStageOutput): unknown {
  if (output.kind === "plan" || output.kind === "review") {
    return output;
  }
  return {
    kind: output.kind,
    artifact: {
      answer: output.artifact.answer.slice(0, 6_000),
      claims: output.artifact.claims.slice(0, 50),
      ...(output.artifact.supportingAnalysis === undefined
        ? {}
        : { supportingAnalysis: output.artifact.supportingAnalysis }),
    },
  };
}

function precheckDependencyProjection(
  result: LogicalAgentTaskResult<QualityHarnessStageOutput>,
): unknown {
  const output = result.output;
  const outputSha256 = output
    ? createHash("sha256").update(JSON.stringify(output)).digest("hex")
    : undefined;
  const notePreviewLimit = 4;
  const noteTextLimit = 500;
  return {
    projection: "lcx_quality_precheck_stage_summary_v1",
    ...(outputSha256 ? { outputSha256 } : {}),
    ...(output?.kind === "review"
      ? {
          review: {
            verdict: output.review.verdict,
            criticalFindings: output.review.criticalFindings,
            evidenceGaps: output.review.evidenceGaps,
            noteCount: output.review.notes.length,
            notes: output.review.notes.slice(0, notePreviewLimit).map((note) => ({
              text: note.slice(0, noteTextLimit),
              truncated: note.length > noteTextLimit,
            })),
            notesOmittedCount: Math.max(0, output.review.notes.length - notePreviewLimit),
          },
        }
      : { outputKind: output?.kind ?? null }),
  };
}

function buildModelRequest(
  context: LogicalAgentExecutionContext<QualityHarnessStageInput, QualityHarnessStageOutput>,
): QualityHarnessModelRequest {
  const dependencyOutputs: Record<string, unknown> = {};
  for (const [taskId, result] of Object.entries(context.dependencyResults)) {
    const precheckKeepsExactOutput =
      taskId === "formatting" || taskId.startsWith("evidence_batch_review_");
    dependencyOutputs[taskId] = {
      agentId: result.agentId,
      status: result.status,
      output:
        result.output === undefined
          ? undefined
          : context.input.stage === "precheck" && !precheckKeepsExactOutput
            ? precheckDependencyProjection(result)
            : taskId === "formatting" &&
                (context.input.stage === "precheck" ||
                  context.input.evidenceBatchMode === "final_artifact_audit")
              ? result.output
              : compactOutput(result.output),
      error: result.error,
    };
  }
  const format = context.dependencyResults.formatting?.output;
  const hasEvidenceBatchReviews = Object.keys(context.dependencyResults).some((taskId) =>
    taskId.startsWith("evidence_batch_review_"),
  );
  const packetIds = new Set(context.input.request.evidence.map((item) => item.id));
  const isPartialSourceAudit =
    (context.input.stage === "extraction" || context.input.stage === "evidence") &&
    context.input.evidenceBatchMode === undefined &&
    context.input.evidenceCoverage?.selectedEvidenceIds.some((id) => !packetIds.has(id));
  const findingPacket =
    context.input.stage === "precheck" && format?.kind === "artifact"
      ? qualityFindingPacket(
          format.artifact,
          context.input.findingEvidence ?? context.input.request.evidence,
          collectQualityFindings(
            Object.values(context.dependencyResults).flatMap((result) =>
              result.status === "completed" && result.output?.kind === "review"
                ? [{ role: qualityFindingReviewRole(result), review: result.output.review }]
                : [],
            ),
          ),
        )
      : undefined;
  return Object.freeze({
    ...(findingPacket ? { findingPacket } : {}),
    schemaVersion: QUALITY_HARNESS_SCHEMA_VERSION,
    runId: context.input.runId,
    attempt: context.input.attempt,
    stage: context.input.stage,
    agentId: context.agent.id,
    task: context.input.request.task,
    evidence: context.input.request.evidence,
    ...(context.input.evidenceCoverage ? { evidenceCoverage: context.input.evidenceCoverage } : {}),
    sharedContext: context.sharedContext,
    dependencyOutputs: Object.freeze(dependencyOutputs),
    repairFeedback: context.input.repairFeedback,
    instructions:
      context.input.evidenceBatchMode === "context_extraction"
        ? `${stageInstructions(context.input.stage)} Review only this bounded evidence batch. Evidence assigned to other packets is not a local evidence gap. Do not mention IDs outside this packet in notes, critical findings, or evidence gaps, and do not demand global strategy readiness from a packet that does not contain strategy evidence. The full final_precheck reconciles all batches and checks global completeness. Add one concise note for every supplied item, beginning with its exact ID in brackets, such as [item-id]. State its source/time limits and whether it supports, contradicts, contextualizes, or does not address the task. Preserve material facts and flag actual contradictions or missing fields within this packet. A local pass does not establish global readiness.`
        : context.input.evidenceBatchMode === "final_artifact_audit"
          ? `${stageInstructions(context.input.stage)} Review the batch projection in dependencyOutputs.formatting against only this bounded evidence batch. It contains the complete formatted artifact's SHA-256 identity and only the full claim objects that cite evidence in this batch; the original answer is intentionally omitted. Do not infer or claim that you saw the answer. Return only a review object with concise notes: exactly one note for each supplied evidence ID, beginning with its exact ID in brackets, such as [item-id]. Do not mention IDs outside this packet in notes, critical findings, or evidence gaps. Artifact claims may cite evidence assigned to another batch; their absence here is not a gap and must not make this packet revise. Assess only claims that cite this packet's evidence; defer claims citing other IDs to their assigned batch and the full final_precheck, which reviews the complete artifact and reconciles all batches. Flag unsupported claims or contradictions only when this packet's evidence shows them. Do not infer a global pass from this packet-local review. Never reproduce, summarize, or quote the artifact itself.`
          : isPartialSourceAudit
            ? `${stageInstructions(context.input.stage)} This stage receives only the primary raw evidence packet and any supplied upstream extraction summaries. evidenceCoverage routes other evidence IDs to other packets; those IDs being absent from this raw packet is not an evidence gap. Assess facts and source limits visible in this packet or its supplied summaries, and flag actual conflicts or unsupported assumptions there. Global completeness is checked by all final-artifact batch audits and the full final_precheck; do not infer global readiness from a local pass.`
            : hasEvidenceBatchReviews && context.input.stage === "precheck"
              ? `${stageInstructions(context.input.stage)} Compare every evidence_batch_review output with the final artifact and with the other batch reviews. Reconcile contradictions by source and time; if they cannot be reconciled, narrow the affected claim or mark it uncertain. A packet-local pass does not establish global consistency.`
              : stageInstructions(context.input.stage),
    ...(context.input.evidenceBatchMode
      ? { evidenceBatchMode: context.input.evidenceBatchMode }
      : {}),
  });
}

// Models routinely wrap JSON in a ```json (or bare ```) fence, or prefix it with
// prose like "Here is the result:". A bare JSON.parse then throws and the role is
// rejected with output_contract — and because contractRepairFeedback re-parses the
// same output, the specific scope/field feedback is also lost. Extract the outermost
// balanced JSON object (braces inside strings ignored) so a well-formed object
// survives these cosmetic wrappers. This is the single most common cause of
// recurring output_contract failures across research quality roles (2026-11-03).
export function extractJsonObject(raw: string): string | null {
  const trimmed = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed);
  const candidate = fence ? fence[1] : trimmed;
  const start = candidate.indexOf("{");
  if (start < 0) {
    return null;
  }
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\") {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) {
      continue;
    }
    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return candidate.slice(start, i + 1);
      }
    }
  }
  return null;
}

/**
 * Parse a model-authored JSON text. Tolerates the cosmetic wrappers models emit
 * everywhere — a ```json code fence, a prose prefix, and a trailing comma before a
 * closing brace or bracket. All three are shape artefacts, never content changes, and
 * every model-output parser should share this instead of re-deriving it.
 */
export function parseModelJsonText(raw: string): unknown {
  const source = extractJsonObject(raw) ?? raw;
  try {
    return JSON.parse(source);
  } catch {
    // Only reached when the first parse fails, so well-formed JSON is never touched.
    return JSON.parse(source.replace(/,(\s*[}\]])/gu, "$1"));
  }
}

function parseModelJson(value: unknown): Record<string, unknown> {
  const parsed = typeof value === "string" ? parseModelJsonText(value) : value;
  if (!isQualityRecord(parsed)) {
    throw new Error("quality harness model output must be a JSON object");
  }
  return parsed;
}

function parseArtifact(value: unknown): QualityHarnessArtifact {
  const record = parseModelJson(value);
  if (record.kind !== "artifact" || !isQualityRecord(record.artifact)) {
    throw new Error("quality harness stage expected kind=artifact");
  }
  const artifact = record.artifact;
  const answer = requiredQualityText(artifact.answer, "artifact.answer");
  if (
    /^(bounded answer|cross.asset analysis|supported claim|answer|analysis)[.!。]?$/iu.test(answer)
  ) {
    throw new Error("artifact.answer contains a schema placeholder, not analysis");
  }
  if (!Array.isArray(artifact.claims) || artifact.claims.length === 0) {
    throw new Error("artifact.claims must contain at least one claim");
  }
  const claimIds = new Set<string>();
  const claims = artifact.claims.map((entry, index) => {
    if (!isQualityRecord(entry)) {
      throw new Error(`artifact.claims[${index}] must be an object`);
    }
    const id = requiredQualityText(entry.id, `artifact.claims[${index}].id`, 200);
    if (claimIds.has(id)) {
      throw new Error(`duplicate artifact claim id: ${id}`);
    }
    claimIds.add(id);
    const status = entry.status;
    if (status !== "supported" && status !== "uncertain") {
      throw new Error(`artifact.claims[${index}].status is invalid`);
    }
    const evidenceIds = qualityStringArray(
      entry.evidenceIds,
      `artifact.claims[${index}].evidenceIds`,
    );
    const rawEpistemicClass = entry.epistemicClass;
    let epistemicClass: (typeof QUALITY_HARNESS_CLAIM_EPISTEMIC_CLASSES)[number] | undefined;
    if (rawEpistemicClass !== undefined) {
      if (
        typeof rawEpistemicClass !== "string" ||
        !QUALITY_HARNESS_CLAIM_EPISTEMIC_CLASSES.includes(
          rawEpistemicClass as (typeof QUALITY_HARNESS_CLAIM_EPISTEMIC_CLASSES)[number],
        )
      ) {
        throw new Error(`artifact.claims[${index}].epistemicClass is invalid`);
      }
      epistemicClass =
        rawEpistemicClass as (typeof QUALITY_HARNESS_CLAIM_EPISTEMIC_CLASSES)[number];
    }
    const basis =
      entry.basis === undefined
        ? undefined
        : requiredQualityText(entry.basis, "claim.basis", 2_000);
    let evidenceRelations:
      | readonly Readonly<{
          evidenceId: string;
          relation: (typeof QUALITY_HARNESS_EVIDENCE_RELATIONS)[number];
        }>[]
      | undefined;
    if (entry.evidenceRelations !== undefined) {
      if (!Array.isArray(entry.evidenceRelations)) {
        throw new Error(`artifact.claims[${index}].evidenceRelations must be an array`);
      }
      const relations = entry.evidenceRelations.map((relationEntry, relationIndex) => {
        if (!isQualityRecord(relationEntry)) {
          throw new Error(
            `artifact.claims[${index}].evidenceRelations[${relationIndex}] must be an object`,
          );
        }
        const evidenceId = requiredQualityText(
          relationEntry.evidenceId,
          `artifact.claims[${index}].evidenceRelations[${relationIndex}].evidenceId`,
          200,
        );
        const relation = relationEntry.relation;
        if (
          typeof relation !== "string" ||
          !QUALITY_HARNESS_EVIDENCE_RELATIONS.includes(
            relation as (typeof QUALITY_HARNESS_EVIDENCE_RELATIONS)[number],
          )
        ) {
          throw new Error(
            `artifact.claims[${index}].evidenceRelations[${relationIndex}].relation is invalid`,
          );
        }
        return Object.freeze({
          evidenceId,
          relation: relation as (typeof QUALITY_HARNESS_EVIDENCE_RELATIONS)[number],
        });
      });
      const relationIds = relations.map((item) => item.evidenceId);
      if (
        new Set(relationIds).size !== relationIds.length ||
        relationIds.length !== evidenceIds.length ||
        evidenceIds.some((id) => !relationIds.includes(id))
      ) {
        throw new Error(
          `artifact.claims[${index}].evidenceRelations must classify every evidenceId exactly once`,
        );
      }
      evidenceRelations = Object.freeze(relations);
    }
    const uncertainty =
      entry.uncertainty === undefined
        ? undefined
        : requiredQualityText(entry.uncertainty, "claim.uncertainty", 1_000);
    if (status === "supported" && evidenceIds.length === 0) {
      throw new Error(`supported claim ${id} must cite evidence`);
    }
    if (status === "uncertain" && !uncertainty) {
      throw new Error(`uncertain claim ${id} must explain uncertainty`);
    }
    return Object.freeze({
      id,
      text: requiredQualityText(entry.text, `artifact.claims[${index}].text`, 4_000),
      status,
      evidenceIds: Object.freeze(evidenceIds),
      ...(epistemicClass === undefined ? {} : { epistemicClass }),
      ...(basis === undefined ? {} : { basis }),
      ...(evidenceRelations === undefined ? {} : { evidenceRelations }),
      ...(uncertainty ? { uncertainty } : {}),
    });
  });
  if (artifact.supportingAnalysis !== undefined && !isQualityRecord(artifact.supportingAnalysis)) {
    throw new Error("artifact.supportingAnalysis must be an object");
  }
  return Object.freeze({
    answer,
    claims: Object.freeze(claims),
    ...(artifact.supportingAnalysis === undefined
      ? {}
      : { supportingAnalysis: artifact.supportingAnalysis }),
  });
}

function parseFindingClosure(value: unknown): QualityFindingClosure {
  if (!isQualityRecord(value) || !Array.isArray(value.resolutions)) {
    throw new Error("review.findingClosure must contain resolutions");
  }
  const hash = (value: unknown) => {
    const text = requiredQualityText(value, "finding closure hash", 64);
    if (!/^[a-f0-9]{64}$/u.test(text)) {
      throw new Error("invalid finding closure hash");
    }
    return text;
  };
  if (value.resolutions.length > 100) {
    throw new Error("too many finding resolutions");
  }
  return Object.freeze({
    artifactSha256: hash(value.artifactSha256),
    evidenceSha256: hash(value.evidenceSha256),
    resolutions: Object.freeze(
      value.resolutions.map((entry) => {
        if (!isQualityRecord(entry) || !["resolved", "unresolved"].includes(String(entry.status))) {
          throw new Error("invalid finding resolution");
        }
        return Object.freeze({
          findingId: hash(entry.findingId),
          status: entry.status as "resolved" | "unresolved",
          evidenceIds: Object.freeze(
            qualityStringArray(entry.evidenceIds, "resolution.evidenceIds"),
          ),
          artifactQuote:
            typeof entry.artifactQuote === "string" ? entry.artifactQuote.slice(0, 4000) : "",
          artifactClaimId: requiredQualityText(
            entry.artifactClaimId,
            "resolution.artifactClaimId",
            200,
          ),
          rationale: requiredQualityText(entry.rationale, "resolution.rationale", 2000),
        });
      }),
    ),
  });
}

function parseReview(value: unknown): QualityHarnessReview {
  const record = parseModelJson(value);
  if (record.kind !== "review" || !isQualityRecord(record.review)) {
    throw new Error("quality harness stage expected kind=review");
  }
  const review = record.review;
  const verdict = review.verdict;
  if (verdict !== "pass" && verdict !== "revise" && verdict !== "reject") {
    throw new Error("review.verdict is invalid");
  }
  return Object.freeze({
    verdict,
    ...(review.findingClosure === undefined
      ? {}
      : { findingClosure: parseFindingClosure(review.findingClosure) }),
    criticalFindings: Object.freeze(
      qualityStringArray(review.criticalFindings, "review.criticalFindings"),
    ),
    evidenceGaps: Object.freeze(qualityStringArray(review.evidenceGaps, "review.evidenceGaps")),
    notes: Object.freeze(qualityStringArray(review.notes, "review.notes", false)),
  });
}

const PRE_DRAFT_ARTIFACT_ABSENCE =
  /\b(?:final|formatted|draft)\s+(?:research\s+)?artifact\b.{0,80}\b(?:missing|absent|not\s+(?:present|available|created))\b/iu;

function normalizePreDraftReview(
  stage: QualityHarnessStage,
  review: QualityHarnessReview,
): QualityHarnessReview {
  if (stage !== "extraction" && stage !== "classification") {
    return review;
  }

  const deferred: string[] = [];
  const retainFinding = (finding: string) => {
    if (PRE_DRAFT_ARTIFACT_ABSENCE.test(finding)) {
      deferred.push(finding);
      return false;
    }
    return true;
  };
  const criticalFindings = review.criticalFindings.filter(retainFinding);
  const evidenceGaps = review.evidenceGaps.filter(retainFinding);
  if (deferred.length === 0) {
    return review;
  }

  const hasActionableFindings = criticalFindings.length > 0 || evidenceGaps.length > 0;
  const verdict = !hasActionableFindings
    ? "pass"
    : review.verdict === "reject" && criticalFindings.length === 0
      ? "revise"
      : review.verdict;
  return Object.freeze({
    ...review,
    verdict,
    criticalFindings: Object.freeze(criticalFindings),
    evidenceGaps: Object.freeze(evidenceGaps),
    notes: Object.freeze([
      ...review.notes,
      ...deferred.map(
        (finding) => `[pre-draft observation; final artifact is created downstream] ${finding}`,
      ),
    ]),
  });
}

export function parseStageOutput(
  stage: QualityHarnessStage,
  value: unknown,
): QualityHarnessStageOutput {
  if (stage === "intake") {
    const record = parseModelJson(value);
    if (record.kind !== "plan") {
      throw new Error("intake stage expected kind=plan");
    }
    return Object.freeze({
      kind: "plan",
      requirements: Object.freeze(qualityStringArray(record.requirements, "plan.requirements")),
      missingEvidence: Object.freeze(
        qualityStringArray(record.missingEvidence, "plan.missingEvidence"),
      ),
    });
  }
  if (stage === "draft" || stage === "format") {
    return Object.freeze({ kind: "artifact", artifact: parseArtifact(value) });
  }
  return Object.freeze({
    kind: "review",
    review: normalizePreDraftReview(stage, parseReview(value)),
  });
}

export function createQualityHarnessStageExecutor(
  context: LogicalAgentExecutionContext<QualityHarnessStageInput, QualityHarnessStageOutput>,
): Promise<{ output: QualityHarnessStageOutput; sideEffects: readonly [] }> {
  return context.modelSlot.invoke(buildModelRequest(context), context.signal).then((value) => ({
    output: parseStageOutput(context.input.stage, value),
    sideEffects: [] as const,
  }));
}
export function findQualityStageResult(
  result: LogicalAgentPlanResult<QualityHarnessStageOutput>,
  taskId: string,
): LogicalAgentTaskResult<QualityHarnessStageOutput> | undefined {
  return result.tasks.find((entry) => entry.taskId === taskId);
}
