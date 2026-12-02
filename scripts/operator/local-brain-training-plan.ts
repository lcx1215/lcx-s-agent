/**
 * Local-brain training plan: what to train next, from the current record.
 *
 * Read-only operator surface invoked by the central harness; it carries no execution
 * authority and writes only its own observable surface.
 */
import { execFile, type ExecFileOptions } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import JSON5 from "json5";
import { resolveFinanceWorkflowSlotModels } from "../../src/agents/finance-model-workflow.ts";
import { splitTrailingAuthProfile } from "../../src/agents/model-ref-profile.ts";
import {
  buildModelAliasIndex,
  findNormalizedProviderValue,
  resolveModelRefFromString,
} from "../../src/agents/model-selection.ts";
import { createModuleLearningPipelineReviewTool } from "../../src/agents/tools/module-learning-pipeline-review-tool.ts";
import { resolveLcxIdentityMigrationPlan } from "../../src/config/paths.ts";
import type { OpenClawConfig } from "../../src/config/types.ts";
import type { TrainingRepairPlanContext } from "./lcx-automation-repair-lock.js";
import { buildLearningSedimentationBridge } from "./lcx-learning-sedimentation-bridge.ts";
import {
  DEFAULT_GUARD_LOG_PATH,
  DEFAULT_WORKSPACE_DIR,
  DEFAULT_WORKSPACE_LOG_DIR,
} from "./lcx-local-paths.ts";

type CliOptions = {
  guardLogPath: string;
  quotaLogPath?: string;
  worktree?: string;
  workspaceDir?: string;
  json: boolean;
  processCheck: boolean;
  acceptanceFeedbackReceipt?: string;
  acceptanceFeedbackSha256?: string;
  acceptanceFeedbackCurrentRunId?: string;
};

type JsonRecord = Record<string, unknown>;

type EvalSnapshot = {
  at: string;
  event: string;
  name: string;
  adapterPath?: string;
  passed: number;
  total: number;
  passRate: number;
  promotionReady: boolean;
  trainingSliceRef?: string;
  failedCaseIds: string[];
  parseErrorCaseIds: string[];
  parseRecoveredCaseIds: string[];
  parseErrorSamples: string[];
  capabilitySuites?: unknown;
};

type EvalTimeoutSnapshot = {
  at: string;
  name: string;
  adapterPath?: string;
  timeoutReason?: string;
  timeoutMs?: number;
  durationMs?: number;
  failedCaseIds: string[];
};

type QwenCapabilityConsolidationSnapshot = {
  boundary: "local_qwen_capability_consolidation_only";
  runtimeAdapterPolicy: "single_clean_adapter_only_no_dirty_ensemble";
  adapterLadderPolicy: "champion_challenger_harvest_into_next_single_adapter";
  capabilityIntegrationMode: "teacher_dataset_eval_promotion_into_one_clean_adapter";
  consolidationState:
    | "selected_clean_adapter"
    | "candidate_capabilities_not_yet_consolidated"
    | "awaiting_clean_adapter";
  selectedCleanAdapter?: string;
  selectedCleanEval?: Pick<
    EvalSnapshot,
    "at" | "name" | "adapterPath" | "passed" | "total" | "promotionReady"
  >;
  cleanCandidateAdapterCount: number;
  blockedCandidateAdapterCount: number;
  latestCleanCandidate?: EvalSnapshot;
  latestBlockedCandidate?: EvalSnapshot;
  blockedCapabilityFamilies: { caseId: string; count: number }[];
  monotonicIntelligenceGuard: {
    boundary: "local_qwen_monotonic_intelligence_guard_only";
    guaranteeLevel: "runtime_monotonic_not_every_training_round";
    runtimeInvariant: "never_replace_clean_champion_with_dirty_or_parse_recovered_challenger";
    promotionInvariant: "new_runtime_requires_clean_full_hardened_eval_and_promotion_audit";
    challengerPolicy: "harvest_failures_into_teacher_curriculum_until_clean";
    currentRuntimeStatus:
      | "clean_champion_serving"
      | "awaiting_clean_champion"
      | "promotion_audit_needed_for_new_clean_challenger";
    latestChallengerStatus: "none" | "clean_but_needs_promotion_audit" | "blocked_and_harvested";
    noRegressionGate: boolean;
    nextProofRequired: string;
  };
  adapterLadder: {
    champion?: {
      adapterPath?: string;
      eval?: Pick<
        EvalSnapshot,
        "at" | "name" | "adapterPath" | "passed" | "total" | "promotionReady"
      >;
      runtimeEligible: boolean;
    };
    latestCleanChallenger?: {
      adapterPath?: string;
      eval?: Pick<
        EvalSnapshot,
        "at" | "name" | "adapterPath" | "passed" | "total" | "promotionReady"
      >;
      promotionAuditRequired: boolean;
    };
    latestBlockedChallenger?: {
      adapterPath?: string;
      eval?: Pick<
        EvalSnapshot,
        "at" | "name" | "adapterPath" | "passed" | "total" | "promotionReady"
      >;
      runtimeEligible: false;
    };
  };
  capabilityHarvest: {
    boundary: "local_blocked_challenger_harvest_only";
    harvestMode: "failed_or_parse_recovered_cases_to_teacher_curriculum";
    sourceBlockedAdapter?: string;
    harvestCaseIds: string[];
    nextTeacherFocusCaseIds: string[];
    accelerationMode: "targeted_eval_then_full_hardened_eval";
    targetedEvalFirstCaseIds: string[];
    targetedEvalCommand?: string;
    targetedEvalReceiptPath: string;
    nativeRepairCaseIds: string[];
    fullEvalGate: "run_full_hardened_eval_only_after_targeted_cases_are_clean";
    notPromotionProof: true;
    requiredNextStep: string;
  };
  requiredAction:
    | "run_promotion_audit_for_latest_clean_candidate"
    | "continue_failure_focus_until_next_clean_unified_adapter"
    | "keep_selected_clean_adapter_and_continue_consolidation"
    | "wait_for_hardened_eval";
  notes: string[];
};

type ActiveGuardAdapterTruthSnapshot = {
  boundary: "local_active_guard_adapter_truth_only";
  activeGuardCount: number;
  latestGuardStartAt?: string;
  guardCurrentAdapter?: string;
  guardTrainingSeedAdapter?: string;
  guardTrainingResumeAdapter?: string;
  selectedCleanAdapter?: string;
  latestPromotedAdapter?: string;
  latestPromotedAt?: string;
  latestPromotedAdapterStillClean: boolean | null;
  guardStartedAfterLatestPromotion: boolean;
  guardUsesSelectedCleanAdapter: boolean | null;
  guardUsesLatestPromotedAdapter: boolean | null;
  activeGuardUsesSelectedCleanAdapter: boolean | null;
  mismatchReasons: string[];
  activeGuardMismatchReasons: string[];
  historicalMismatchReasons: string[];
  stalePromotionReasons: string[];
  action:
    | "guard_adapter_matches_selected_clean_adapter"
    | "wait_for_active_guard_then_restart_with_selected_clean_adapter"
    | "no_active_guard_adapter_to_compare";
};

type LegacyLiveExternalBrainBindingSnapshot = {
  boundary: "local_live_external_brain_binding_plan_only";
  conceptStatus: "legacy_live_terms_external_channel_owner_current";
  objective: "live_external_reads_one_selected_clean_local_brain";
  externalChannel: {
    boundary: "local_external_channel_binding_plan_only";
    channel: "external";
    role: "owner_agent_communication_medium";
    objective: "external_receives_current_best_verified_lcx_agent_answer";
    bindingPolicy: "external_transport_may_only_route_to_selected_clean_answer_path";
    userVisibleProofPolicy: "user_visible_observed_requires_fresh_real_external_inbound_and_outbound";
    legacyLiveTerms: {
      liveExternalBrainBinding: "legacy_compatibility_field";
      liveRuntimeUpdated: "legacy_external_channel_bound_equivalent";
      liveUserSeen: "legacy_user_visible_observed_equivalent";
    };
  };
  selectedCleanAdapter?: string;
  selectedCleanEval?: Pick<
    EvalSnapshot,
    "at" | "name" | "adapterPath" | "passed" | "total" | "promotionReady"
  >;
  activeTrainingOrEval: boolean;
  activeHeavyEvalCounts: {
    localBrainEval: number;
    externalLocalBrainEval: number;
    mlx: number;
  };
  guardUsesSelectedCleanAdapter: boolean | null;
  guardAdapterMismatchReasons: string[];
  latestPromotedAdapter?: string;
  latestPromotedAt?: string;
  latestPromotedAdapterStillClean: boolean | null;
  runtimePolicy: "legacy_live_external_may_only_route_to_selected_clean_answer_path";
  externalChannelPolicy: "external_transport_may_only_route_to_selected_clean_answer_path";
  status:
    | "blocked_no_selected_clean_adapter"
    | "deferred_active_training_or_eval"
    | "deferred_guard_adapter_mismatch"
    | "deferred_latest_promotion_stale"
    | "ready_for_live_runtime_binding"
    | "ready_for_remote_runtime_binding";
  action:
    | "produce_clean_selected_adapter_before_live_binding"
    | "wait_for_current_eval_then_bind_live_to_selected_clean_adapter"
    | "wait_for_active_guard_then_restart_with_selected_clean_adapter"
    | "run_promotion_audit_then_bind_live_to_selected_clean_adapter"
    | "wait_for_current_eval_then_route_external_transport_to_current_answer_path"
    | "route_external_transport_to_selected_clean_answer_path_and_collect_user_visible_proof"
    | "route_external_transport_to_current_remote_answer_path_and_collect_user_visible_proof";
  missingProof: string[];
  externalChannelMissingProof: string[];
  successCondition: string[];
  externalChannelSuccessCondition: string[];
  statusCommand: string;
  notTouched: string[];
  liveTouched: false;
  providerConfigTouched: false;
  protectedMemoryTouched: false;
};

type ExternalChannelBindingPlanSnapshot = {
  boundary: "local_external_channel_binding_plan_only";
  channel: "external";
  role: "owner_agent_communication_medium";
  objective: "external_receives_current_best_verified_lcx_agent_answer";
  readiness: "external_channel_binding_ready";
  /** Which answer path this binding proof is for. A remote path needs no local LoRA adapter. */
  answerPath: "remote" | "local_adapter";
  bindingMode: "current_remote_answer_path" | "selected_clean_adapter";
  selectedCleanAdapter?: string;
  selectedCleanEval?: LegacyLiveExternalBrainBindingSnapshot["selectedCleanEval"];
  activeTrainingOrEval: boolean;
  status:
    | "blocked_no_selected_clean_adapter"
    | "deferred_active_training_or_eval"
    | "deferred_guard_adapter_mismatch"
    | "deferred_latest_promotion_stale"
    | "ready_for_apply"
    | "channel_runtime_probe_ok_user_visible_pending"
    | "channel_runtime_probe_ok_user_visible_observed";
  action:
    | "produce_clean_selected_adapter_before_external_channel_binding"
    | "wait_for_current_eval_then_route_external_transport_to_selected_clean_answer_path"
    | "wait_for_active_guard_then_restart_with_selected_clean_adapter"
    | "run_promotion_audit_then_route_external_transport_to_selected_clean_answer_path"
    | "wait_for_current_eval_then_route_external_transport_to_current_answer_path"
    | "route_external_transport_to_selected_clean_answer_path_and_collect_user_visible_proof"
    | "route_external_transport_to_current_remote_answer_path_and_collect_user_visible_proof"
    | "keep_waiting_for_real_external_user_visible_proof"
    | "none_external_channel_user_visible_observed";
  missingProof: string[];
  successCondition: string[];
  statusCommand: string;
  bindingPolicy:
    | "external_transport_may_only_route_to_selected_clean_answer_path"
    | "external_transport_may_route_to_current_remote_answer_path_when_local_lane_is_historical";
  userVisibleProofPolicy: "user_visible_observed_requires_fresh_real_external_inbound_and_outbound";
  userVisibleObserved: boolean;
  ownerSnapshotPath?: string;
  ownerSnapshotGeneratedAt?: string;
  ownerSnapshotStatus?: string;
  legacyLiveCompatibility: {
    liveExternalBrainBinding: "legacy_compatibility_field";
    liveRuntimeUpdated: "legacy_external_channel_bound_equivalent";
    liveUserSeen: "legacy_user_visible_observed_equivalent";
    legacyStatus: LegacyLiveExternalBrainBindingSnapshot["status"];
    legacyAction: LegacyLiveExternalBrainBindingSnapshot["action"];
  };
  notTouched: string[];
  liveTouched: false;
  providerConfigTouched: false;
  protectedMemoryTouched: false;
};

export type QwenBaseModelMigrationSnapshot = {
  boundary: "local_qwen_base_model_migration_plan_only";
  currentModel: "Qwen/Qwen3-0.6B";
  candidateModel: "Qwen/Qwen3-1.7B";
  candidateCachePath: string;
  candidateCached: boolean;
  candidateCacheBytes?: number;
  machineMemoryBytes?: number;
  activeTrainingProcessCount: number;
  activeHeavyEvalCounts: {
    localBrainEval: number;
    externalLocalBrainEval: number;
    mlx: number;
  };
  decision:
    | "blocked_training_active"
    | "blocked_process_observation"
    | "candidate_not_cached"
    | "memory_too_small_for_candidate"
    | "ready_for_no_adapter_smoke";
  action: string;
  allowedNextCommand?: string;
  forbiddenWhileActive: string[];
  notes: string[];
};

type TeacherSnapshot = {
  at: string;
  event: string;
  round?: number;
  acceptedCandidates: number;
  failures: number;
  failureErrors: string[];
  providerSkippedPromptIds: string[];
  failureFocusPrompts?: number;
};

type QuotaStatusSnapshot = {
  at: string;
  event: string;
  active: boolean;
  stopReason?: string;
  targetCalls?: number;
  attempted?: number;
  completedRounds?: number;
  finalBatchLimit?: number;
  finalConcurrency?: number;
};

export type MiniMaxTeacherRuntimeSnapshot = {
  boundary: "local_minimax_teacher_runtime_status_only";
  enabled: boolean;
  configPath: string;
  configuredRefs: string[];
  usableAuthorityRefs: string[];
  reason: string;
};

export type ActiveTrainingProcess = {
  pid?: number;
  ppid?: number;
  elapsed?: string;
  command: string;
  role: "guard" | "saturator" | "teacher_batch" | "local_brain_eval" | "mlx" | "other";
};

export type ActiveTrainingProcessObservation = {
  status: "observed" | "skipped" | "unavailable";
  processes: ActiveTrainingProcess[];
};

type RuntimeConfigurationObservation = {
  status: "observed" | "unavailable" | "invalid";
  configPath: string;
  config?: unknown;
};

/** Scope the old distillation/eval lane, not independent local text/vision tools. */
export function inspectLocalModelLaneRelevance(params: {
  configuration: RuntimeConfigurationObservation;
  processObservation: ActiveTrainingProcessObservation;
  teacherEnabled: boolean;
}) {
  const selections: {
    path: string;
    modelRef?: string;
    locality: "local" | "remote" | "unknown";
  }[] = [];
  const reasons: string[] = [];
  const root = isRecord(params.configuration.config) ? params.configuration.config : undefined;
  if (params.configuration.status !== "observed" || !root) {
    reasons.push("runtime_configuration_not_observed");
  } else {
    const cfg = root as OpenClawConfig;
    const agents = isRecord(root.agents) ? root.agents : {};
    const defaults = isRecord(agents.defaults) ? agents.defaults : {};
    const providers =
      isRecord(root.models) && isRecord(root.models.providers) ? root.models.providers : {};
    const aliasIndex = buildModelAliasIndex({ cfg, defaultProvider: "anthropic" });
    const inspectRef = (value: unknown, field: string) => {
      if (typeof value !== "string" || !value.trim() || value.includes("${")) {
        selections.push({ path: field, locality: "unknown" });
        return;
      }
      const resolved = resolveModelRefFromString({
        raw: value,
        defaultProvider: "anthropic",
        aliasIndex,
      });
      // Preserve the canonical alias/profile syntax without treating an unqualified
      // fallback model as an explicitly configured remote replacement.
      if (!resolved || (!splitTrailingAuthProfile(value).model.includes("/") && !resolved.alias)) {
        selections.push({ path: field, locality: "unknown" });
        return;
      }
      const { ref } = resolved;
      const provider = findNormalizedProviderValue(providers, ref.provider);
      let locality: "local" | "remote" | "unknown" = "unknown";
      if (/^(?:ollama|mlx(?:-local)?|local(?:-brain)?|llamacpp|lmstudio)$/iu.test(ref.provider)) {
        locality = "local";
      } else if (isRecord(provider) && typeof provider.baseUrl === "string") {
        try {
          const endpoint = new URL(provider.baseUrl);
          const host = endpoint.hostname.toLowerCase();
          const localHost =
            host === "localhost" ||
            host === "[::1]" ||
            host.startsWith("127.") ||
            /\.(?:local|lan)$/u.test(host);
          // Private/ambiguous endpoints and CLI transports require independent evidence.
          const privateHost =
            /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.|169\.254\.)/u.test(host) ||
            host.startsWith("[");
          locality = localHost
            ? "local"
            : endpoint.protocol === "https:" &&
                host.includes(".") &&
                !privateHost &&
                !provider.baseUrl.includes("${")
              ? "remote"
              : "unknown";
        } catch {
          /* Keep unknown. */
        }
      }
      selections.push({ path: field, modelRef: `${ref.provider}/${ref.model}`, locality });
    };
    const inspectSelection = (value: unknown, field: string, required = false) => {
      if (value === undefined && !required) {
        return;
      }
      if (typeof value === "string") {
        inspectRef(value, field);
      } else if (isRecord(value)) {
        if (value.primary !== undefined || required) {
          inspectRef(value.primary, `${field}.primary`);
        }
        if (value.fallbacks !== undefined) {
          if (Array.isArray(value.fallbacks)) {
            value.fallbacks.forEach((ref, index) => inspectRef(ref, `${field}.fallbacks.${index}`));
          } else {
            selections.push({ path: `${field}.fallbacks`, locality: "unknown" });
          }
        }
        if (Object.keys(value).some((key) => !["primary", "fallbacks"].includes(key))) {
          selections.push({ path: field, locality: "unknown" });
        }
      } else {
        selections.push({ path: field, locality: "unknown" });
      }
    };
    inspectSelection(defaults.model, "agents.defaults.model", true);
    if (isRecord(defaults.heartbeat)) {
      inspectSelection(defaults.heartbeat.model, "agents.defaults.heartbeat.model");
    }
    if (defaults.subagents !== undefined && !isRecord(defaults.subagents)) {
      reasons.push("subagent_configuration_unknown");
    }
    if (isRecord(defaults.subagents)) {
      inspectSelection(defaults.subagents.model, "agents.defaults.subagents.model");
    }
    if (agents.list !== undefined && !Array.isArray(agents.list)) {
      reasons.push("agent_overrides_unknown");
    }
    if (Array.isArray(agents.list)) {
      agents.list.forEach((agent, index) => {
        if (!isRecord(agent) || typeof agent.id !== "string") {
          reasons.push("agent_override_unknown");
          return;
        }
        inspectSelection(agent.model, `agents.list.${index}.model`);
        if (isRecord(agent.heartbeat)) {
          inspectSelection(agent.heartbeat.model, `agents.list.${index}.heartbeat.model`);
        }
        if (agent.subagents !== undefined && !isRecord(agent.subagents)) {
          reasons.push("subagent_override_unknown");
        }
        if (isRecord(agent.subagents)) {
          inspectSelection(agent.subagents.model, `agents.list.${index}.subagents.model`);
        }
      });
    }
    if (isRecord(root.tools) && isRecord(root.tools.subagents)) {
      inspectSelection(root.tools.subagents.model, "tools.subagents.model");
    }
    // The finance owner supplies compatibility slot selection; absent slots inherit the
    // configured primary/fallbacks above. A malformed explicit slot declaration is unknown.
    const declaredSlots = isRecord(root.tools) ? root.tools.financeModelSlots : undefined;
    const fleetSlots =
      isRecord(root.plugins) &&
      isRecord(root.plugins.entries) &&
      isRecord(root.plugins.entries["lcx-model-fleet"]) &&
      isRecord(root.plugins.entries["lcx-model-fleet"].config)
        ? root.plugins.entries["lcx-model-fleet"].config.slotModels
        : undefined;
    const slots = resolveFinanceWorkflowSlotModels(cfg);
    if (slots) {
      for (const slot of ["fast", "reasoning", "review"] as const) {
        inspectRef(slots[slot], `financeModelSlots.${slot}`);
      }
    } else if (declaredSlots !== undefined || fleetSlots !== undefined) {
      reasons.push("finance_slot_configuration_unknown");
    }
    if (JSON.stringify(root).includes('"$include"')) {
      reasons.push("unresolved_config_include");
    }
  }
  const configuredSelectionStatus = selections.some((selection) => selection.locality === "local")
    ? "local_selected"
    : reasons.length ||
        selections.length === 0 ||
        selections.some((selection) => selection.locality === "unknown")
      ? "unknown"
      : "remote_only";
  if (params.processObservation.status !== "observed") {
    reasons.push("training_process_observation_unknown");
  }
  if (params.processObservation.processes.length > 0) {
    reasons.push("training_or_eval_process_observed");
  }
  if (params.teacherEnabled) {
    reasons.push("teacher_runtime_enabled");
  }
  if (configuredSelectionStatus === "local_selected") {
    reasons.push("local_model_selected_adapter_relationship_not_disproved");
  }
  if (configuredSelectionStatus === "unknown") {
    reasons.push("configured_model_selection_unknown");
  }
  const historicalOnly =
    configuredSelectionStatus === "remote_only" &&
    params.processObservation.status === "observed" &&
    params.processObservation.processes.length === 0 &&
    !params.teacherEnabled;
  if (historicalOnly) {
    reasons.push("explicit_remote_selections_teacher_disabled_and_observed_idle");
  }
  return {
    boundary: "local_model_lane_relevance_only" as const,
    status: historicalOnly
      ? ("historical_only" as const)
      : configuredSelectionStatus === "local_selected" ||
          params.processObservation.processes.length > 0 ||
          params.teacherEnabled
        ? ("current" as const)
        : ("unknown" as const),
    configurationStatus: params.configuration.status,
    configPath: params.configuration.configPath,
    configuredSelectionStatus,
    processObservationStatus: params.processObservation.status,
    activeTrainingProcessCount: params.processObservation.processes.length,
    teacherEnabled: params.teacherEnabled,
    selections,
    reasons,
    promotionProof: false,
    independentLocalTools: "not_legacy_adapter_training_or_promotion_proof",
  };
}

/** Shared by current owner consumers; missing or contradictory evidence keeps the old gate. */
export function isHistoricalLocalModelLaneSnapshot(
  payload: Record<string, unknown> | undefined,
): boolean {
  const isRecordValue = (value: unknown) => (isRecord(value) ? value : undefined);
  const relevance = isRecordValue(payload?.localModelLaneRelevance);
  const observation = isRecordValue(payload?.activeProcessObservation);
  return (
    relevance?.boundary === "local_model_lane_relevance_only" &&
    relevance.status === "historical_only" &&
    relevance.configurationStatus === "observed" &&
    relevance.configuredSelectionStatus === "remote_only" &&
    relevance.processObservationStatus === "observed" &&
    relevance.activeTrainingProcessCount === 0 &&
    relevance.teacherEnabled === false &&
    observation?.status === "observed" &&
    Array.isArray(observation.processes) &&
    observation.processes.length === 0 &&
    Array.isArray(payload?.activeProcesses) &&
    payload.activeProcesses.length === 0 &&
    isRecordValue(payload?.miniMaxTeacherRuntime)?.enabled === false
  );
}

type ModuleLearningReviewSnapshot = {
  ok?: unknown;
  boundary?: unknown;
  updated?: unknown;
  counts?: Record<string, unknown>;
  weakModuleLearning?: unknown[];
  invalidReceipts?: unknown[];
  separationContract?: unknown;
};

type LearningSedimentationBridgeSnapshot = {
  ok?: unknown;
  boundary?: unknown;
  candidateCount?: unknown;
  sourceApplyReceiptFiles?: unknown;
  candidates?: unknown[];
  nextAction?: unknown;
  notPromoted?: unknown;
  liveTouched?: unknown;
  providerConfigTouched?: unknown;
  protectedMemoryTouched?: unknown;
};

type LocalBrainManifestSnapshot = {
  path: string;
  exists: boolean;
  mtimeMs?: number;
  counts?: Record<string, unknown>;
  sourceKinds?: Record<string, unknown>;
  trainSourceKinds?: Record<string, unknown>;
  writtenSourceKinds?: Record<string, unknown>;
  teacherReviewQuality?: unknown;
  sampleTrust?: unknown;
  policy?: unknown;
  notTouched?: unknown;
  readError?: string;
};

type DatasetRuntimeFreshnessSnapshot = {
  boundary: "local_dataset_runtime_freshness_only";
  latestDatasetEventAt: string;
  latestTrainSliceEventAt: string;
  onDiskDatasetNewerThanGuardLog: boolean;
  onDiskTrainSliceNewerThanGuardLog: boolean;
  trainSliceStaleAfterDatasetUpdate: boolean;
  datasetTrainCount?: number;
  trainSliceSourceTrainCount?: number;
  datasetHasModuleLearningReceipts: boolean;
  trainSliceBuiltFromModuleLearningDataset: boolean;
  action:
    | "dataset_and_train_slice_current"
    | "wait_for_active_training_then_rebuild_train_slice"
    | "rebuild_dataset_and_train_slice_when_idle";
};

type TrainingDecision = {
  id: string;
  lane: string;
  severity: "info" | "P3" | "P2" | "P1" | "P0";
  action: string;
  reason: string;
  codexRepairEligible: boolean;
  historicalCodexRepairEligible?: boolean;
  relevance?: "historical_only";
  nextCommand?: string;
  repairContext?: TrainingRepairPlanContext;
};

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export type CommercialAcceptanceFeedbackReadback = {
  boundary: "prior_commercial_acceptance_diagnostic_only_no_execution_authority";
  status: "not_requested" | "not_observed" | "held" | "observed";
  gaps: string[];
  source?: {
    path: string;
    sha256: string;
    bytes: number;
    runId: string;
    sourceObservedAt: string;
    sourceCommit: string;
    snapshotId: string;
  };
  failures?: {
    id: string;
    status: "failed" | "blocked";
    severity: string;
    reason: string;
    nextAction: string;
  }[];
  omittedFailures?: number;
};

/** Display excerpts remain subordinate to the full original gate and artifact. */
export function compactCommercialAcceptanceFailures(payload: JsonRecord) {
  const gates = Array.isArray(payload.gates) ? payload.gates.filter(isRecord) : [];
  const failures = gates.filter((gate) => gate.status === "failed" || gate.status === "blocked");
  const short = (value: unknown, limit = 240) =>
    typeof value === "string"
      ? Array.from(value.slice(0, limit), (character) =>
          character.charCodeAt(0) < 32 ? " " : character,
        ).join("")
      : "";
  let textClipped = false;
  return {
    failures: failures.slice(0, 3).map((gate) => {
      const evidence = isRecord(gate.evidence) ? gate.evidence : {};
      const actionable = Array.isArray(evidence.actionableFailures)
        ? evidence.actionableFailures
            .filter((value): value is string => typeof value === "string")
            .slice(0, 2)
            .join("; ")
        : "";
      const failedChecks = Array.isArray(evidence.failedCheckIds)
        ? evidence.failedCheckIds
            .filter((value): value is string => typeof value === "string")
            .slice(0, 3)
            .join(",")
        : "";
      const failedCases = Array.isArray(evidence.failedCases)
        ? evidence.failedCases
            .filter(isRecord)
            .slice(0, 2)
            .map((value) => {
              const caseId = short(value.caseId, 100);
              const expected = short(value.expectedDecision, 50);
              const actual = short(value.actualDecision, 50);
              return [
                caseId,
                expected ? `expected=${expected}` : "",
                actual ? `actual=${actual}` : "",
              ]
                .filter(Boolean)
                .join(" ");
            })
            .filter(Boolean)
            .join("; ")
        : "";
      const reason = [
        failedCases,
        short(evidence.error),
        short(evidence.reason),
        actionable,
        failedChecks,
      ]
        .filter(Boolean)
        .join("; ");
      textClipped ||= reason.length > 480 || evidence.textClipped === true;
      return {
        id: short(gate.id, 128),
        status: gate.status as "failed" | "blocked",
        severity: short(gate.severity, 16),
        reason: short(reason, 480),
        nextAction: short(gate.nextAction),
        ...(typeof evidence.sourceFingerprint === "string" &&
        /^[a-f0-9]{64}$/u.test(evidence.sourceFingerprint)
          ? { sourceFingerprint: evidence.sourceFingerprint }
          : {}),
        ...(typeof evidence.collectionRunId === "string" && evidence.collectionRunId.length <= 128
          ? { collectionRunId: evidence.collectionRunId }
          : {}),
      };
    }),
    omittedFailures: Math.max(0, failures.length - 3),
    excerptOnly: true,
    textClipped,
  };
}

/** Read only a prior host snapshot. Its pin proves bytes observed, never trust or authority. */
export async function readCommercialAcceptanceFeedback(options: {
  receiptPath?: string;
  expectedSha256?: string;
  currentRunId?: string;
  observedAt?: string;
  captureHostPin?: boolean;
}): Promise<CommercialAcceptanceFeedbackReadback> {
  const base = {
    boundary: "prior_commercial_acceptance_diagnostic_only_no_execution_authority" as const,
  };
  const held = (gap: string): CommercialAcceptanceFeedbackReadback => ({
    ...base,
    status: "held",
    gaps: [gap],
  });
  if (!options.receiptPath && !options.expectedSha256) {
    return { ...base, status: "not_requested", gaps: [] };
  }
  if (
    !options.receiptPath ||
    (!options.captureHostPin && !/^[a-f0-9]{64}$/u.test(options.expectedSha256 ?? ""))
  ) {
    return held("commercial_acceptance_feedback_pin_missing");
  }
  if (!options.currentRunId?.trim()) {
    return held("commercial_acceptance_feedback_current_host_unavailable");
  }
  let bytes: Buffer;
  try {
    const file = await fs.open(options.receiptPath, "r");
    try {
      if ((await file.stat()).size > 2 * 1024 * 1024) {
        return held("commercial_acceptance_feedback_exceeds_2mb");
      }
      const buffer = Buffer.alloc(2 * 1024 * 1024 + 1);
      const read = await file.read(buffer, 0, buffer.length, 0);
      if (read.bytesRead > 2 * 1024 * 1024) {
        return held("commercial_acceptance_feedback_exceeds_2mb");
      }
      bytes = buffer.subarray(0, read.bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    return {
      ...base,
      status: "held",
      gaps: ["commercial_acceptance_feedback_receipt_unreadable"],
    };
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (!options.captureHostPin && sha256 !== options.expectedSha256) {
    return held("commercial_acceptance_feedback_sha256_mismatch");
  }
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    return held("commercial_acceptance_feedback_json_invalid");
  }
  if (
    !isRecord(value) ||
    value.boundary !== "local_governance_autopilot_only" ||
    !isRecord(value.runReceipt) ||
    !isRecord(value.snapshot)
  ) {
    return held("commercial_acceptance_feedback_identity_invalid");
  }
  const receipt = value.runReceipt;
  const snapshot = value.snapshot;
  const observedAt = options.observedAt ?? new Date().toISOString();
  const now = Date.parse(observedAt);
  const at = typeof value.checkedAt === "string" ? Date.parse(value.checkedAt) : NaN;
  if (
    receipt.contractVersion !== "lcx_run_receipt_v3" ||
    receipt.owner !== "lcx-governance-autopilot" ||
    typeof value.runId !== "string" ||
    !value.runId.trim() ||
    value.runId !== receipt.runId ||
    typeof receipt.status !== "string" ||
    !["passed", "blocked", "failed"].includes(receipt.status) ||
    receipt.phase !== "observe" ||
    receipt.checkedAt !== value.checkedAt ||
    !isRecord(receipt.snapshot) ||
    ["snapshotId", "observedAt", "sourceCommit", "sourceBranch", "authorityOwner"].some(
      (key) =>
        receipt.snapshot && isRecord(receipt.snapshot) && receipt.snapshot[key] !== snapshot[key],
    ) ||
    snapshot.observedAt !== value.checkedAt ||
    typeof snapshot.snapshotId !== "string" ||
    !snapshot.snapshotId.trim() ||
    typeof snapshot.sourceCommit !== "string" ||
    !/^[a-f0-9]{40,64}$/u.test(snapshot.sourceCommit) ||
    typeof snapshot.sourceBranch !== "string" ||
    !snapshot.sourceBranch.trim() ||
    !isRecord(receipt.boundary) ||
    receipt.boundary.scope !== "local_governance_autopilot_only" ||
    ["externalSender", "training", "providerConfig", "protectedMemory"].some(
      (key) =>
        !isRecord(receipt.boundary) ||
        !["unknown", "not_touched_by_projection", "touched"].includes(
          typeof receipt.boundary[key] === "string" ? receipt.boundary[key] : "",
        ),
    ) ||
    snapshot.authorityOwner !== "lcx-governance-autopilot"
  ) {
    return held("commercial_acceptance_feedback_identity_invalid");
  }
  if (value.runId === options.currentRunId) {
    return held("commercial_acceptance_feedback_same_run");
  }
  if (
    !Number.isFinite(now) ||
    !Number.isFinite(at) ||
    at >= now ||
    now - at > 24 * 60 * 60 * 1000
  ) {
    return held("commercial_acceptance_feedback_stale_or_future");
  }
  const owners = isRecord(value.owners) ? value.owners : {};
  const commercial = isRecord(owners.commercialAcceptance)
    ? owners.commercialAcceptance
    : undefined;
  const sourceAt =
    typeof commercial?.sourceObservedAt === "string" ? commercial.sourceObservedAt : undefined;
  const failures = commercial?.failureDiagnostics;
  if (
    !commercial ||
    !sourceAt ||
    !Number.isFinite(Date.parse(sourceAt)) ||
    Date.parse(sourceAt) >= now ||
    now - Date.parse(sourceAt) > 24 * 60 * 60 * 1000 ||
    !isRecord(failures) ||
    !Array.isArray(failures.failures) ||
    failures.failures.length > 3 ||
    !Number.isSafeInteger(failures.omittedFailures) ||
    Number(failures.omittedFailures) < 0
  ) {
    return held("commercial_acceptance_feedback_failure_details_not_observed");
  }
  const expectedIds = [
    ...(Array.isArray(commercial.failedGates) ? commercial.failedGates : []),
    ...(Array.isArray(commercial.blockedGates) ? commercial.blockedGates : []),
  ];
  if (
    expectedIds.some((id) => typeof id !== "string" || !id) ||
    failures.failures.length !== Math.min(3, expectedIds.length) ||
    expectedIds.length !== failures.failures.length + Number(failures.omittedFailures)
  ) {
    return held("commercial_acceptance_feedback_failure_details_incomplete");
  }
  const rows: NonNullable<CommercialAcceptanceFeedbackReadback["failures"]> = [];
  for (const row of failures.failures) {
    if (
      !isRecord(row) ||
      typeof row.id !== "string" ||
      !row.id ||
      row.id.length > 128 ||
      (row.status !== "failed" && row.status !== "blocked") ||
      typeof row.severity !== "string" ||
      row.severity.length > 16 ||
      typeof row.reason !== "string" ||
      row.reason.length > 480 ||
      typeof row.nextAction !== "string" ||
      row.nextAction.length > 240
    ) {
      return held("commercial_acceptance_feedback_failure_details_invalid");
    }
    const ids = row.status === "failed" ? commercial.failedGates : commercial.blockedGates;
    if (!Array.isArray(ids) || !ids.includes(row.id)) {
      return held("commercial_acceptance_feedback_gate_identity_mismatch");
    }
    rows.push({
      id: row.id,
      status: row.status,
      severity: row.severity,
      reason: row.reason,
      nextAction: row.nextAction,
    });
  }
  return {
    ...base,
    status: "observed",
    gaps: [],
    source: {
      path: options.receiptPath,
      sha256,
      bytes: bytes.length,
      runId: value.runId,
      sourceObservedAt: sourceAt,
      sourceCommit: snapshot.sourceCommit,
      snapshotId: snapshot.snapshotId,
    },
    failures: rows,
    omittedFailures: Number(failures.omittedFailures),
  };
}

/**
 * Inspect only the runtime configuration surface. Historical source code,
 * receipts, and adapters are intentionally outside this enablement decision.
 */
export function inspectMiniMaxTeacherRuntimeConfig(
  config: unknown,
  options?: { authProfileStore?: unknown },
): Omit<MiniMaxTeacherRuntimeSnapshot, "configPath"> {
  const configuredRefs: string[] = [];
  const usableAuthorityRefs: string[] = [];
  const add = (pathParts: string[]) => configuredRefs.push(pathParts.join("."));
  const addUsable = (pathParts: string[]) => usableAuthorityRefs.push(pathParts.join("."));
  const root = isRecord(config) ? config : {};

  const isUsableSecretString = (value: string): boolean => {
    const trimmed = value.trim();
    if (!trimmed || /^(?:undefined|null|example|changeme|replace[-_ ]?me)$/i.test(trimmed)) {
      return false;
    }
    const envRef = /^\$\{([A-Z][A-Z0-9_]*)\}$/.exec(trimmed);
    return envRef ? Boolean(process.env[envRef[1]]?.trim()) : true;
  };
  const hasUsableCredential = (value: unknown): boolean => {
    if (typeof value === "string") {
      return isUsableSecretString(value);
    }
    if (Array.isArray(value)) {
      return value.some((entry) => hasUsableCredential(entry));
    }
    if (!isRecord(value)) {
      return false;
    }
    if (value.source === "env" && typeof value.id === "string") {
      return Boolean(process.env[value.id.trim()]?.trim());
    }
    return Object.entries(value).some(([key, entry]) =>
      /api[-_]?key|token|secret|password|credential|authorization|auth|key/i.test(key)
        ? hasUsableCredential(entry)
        : false,
    );
  };
  const hasUsableMiniMaxStoredCredential = (value: unknown): boolean => {
    if (!isRecord(value) || typeof value.type !== "string") {
      return false;
    }
    if (value.type === "oauth") {
      return hasUsableCredential(value.access) || hasUsableCredential(value.refresh);
    }
    if (value.type === "token") {
      return hasUsableCredential(value.token);
    }
    if (value.type === "api_key") {
      return hasUsableCredential(value.key) || hasUsableCredential(value.keyRef);
    }
    return false;
  };
  const authProfileStore = isRecord(options?.authProfileStore) ? options.authProfileStore : {};
  const storedProfiles = isRecord(authProfileStore.profiles) ? authProfileStore.profiles : {};
  const hasUsablePortalProfile = Object.values(storedProfiles).some(
    (profile) =>
      isRecord(profile) &&
      typeof profile.provider === "string" &&
      /minimax-portal/i.test(profile.provider) &&
      hasUsableMiniMaxStoredCredential(profile),
  );
  const models = isRecord(root.models) ? root.models : {};
  const providers = isRecord(models.providers) ? models.providers : {};
  for (const [providerId, providerConfig] of Object.entries(providers)) {
    if (
      /minimax/i.test(providerId) &&
      isRecord(providerConfig) &&
      providerConfig.enabled !== false
    ) {
      const providerPath = ["models", "providers", providerId];
      const hasProviderShape = [
        "baseUrl",
        "apiKey",
        "auth",
        "api",
        "headers",
        "authHeader",
        "models",
      ].some((key) => Object.prototype.hasOwnProperty.call(providerConfig, key));
      if (hasProviderShape) {
        add(providerPath);
      }
      const hasUsableProviderCredential = ["apiKey", "headers"].some((key) => {
        if (key === "apiKey" && providerConfig.apiKey === "minimax-oauth") {
          return false;
        }
        return hasUsableCredential(providerConfig[key]);
      });
      if (
        hasUsableProviderCredential ||
        (/minimax-portal/i.test(providerId) && hasUsablePortalProfile)
      ) {
        addUsable(providerPath);
      }
    }
  }

  const collectModelRefs = (value: unknown, pathParts: string[]): void => {
    if (typeof value === "string" && /minimax/i.test(value)) {
      add(pathParts);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((entry, index) => collectModelRefs(entry, [...pathParts, String(index)]));
      return;
    }
    if (isRecord(value)) {
      for (const [key, entry] of Object.entries(value)) {
        if (key === "primary" || key === "fallbacks" || key === "model") {
          collectModelRefs(entry, [...pathParts, key]);
        }
      }
    }
  };
  const agents = isRecord(root.agents) ? root.agents : {};
  if (isRecord(agents.defaults)) {
    collectModelRefs(agents.defaults.model, ["agents", "defaults", "model"]);
    if (isRecord(agents.defaults.subagents)) {
      collectModelRefs(agents.defaults.subagents.model, [
        "agents",
        "defaults",
        "subagents",
        "model",
      ]);
    }
  }
  if (Array.isArray(agents.list)) {
    agents.list.forEach((agent, index) => {
      if (!isRecord(agent)) {
        return;
      }
      collectModelRefs(agent.model, ["agents", "list", String(index), "model"]);
      if (isRecord(agent.subagents)) {
        collectModelRefs(agent.subagents.model, [
          "agents",
          "list",
          String(index),
          "subagents",
          "model",
        ]);
      }
    });
  }

  const auth = isRecord(root.auth) ? root.auth : {};
  const profiles = isRecord(auth.profiles) ? auth.profiles : {};
  for (const [profileId, profile] of Object.entries(profiles)) {
    if (
      isRecord(profile) &&
      typeof profile.provider === "string" &&
      /minimax/i.test(profile.provider)
    ) {
      const profilePath = ["auth", "profiles", profileId];
      add(profilePath);
      if (hasUsableCredential(profile)) {
        addUsable(profilePath);
      }
    }
  }

  const plugins = isRecord(root.plugins) ? root.plugins : {};
  const pluginEntries = isRecord(plugins.entries) ? plugins.entries : {};
  for (const [pluginId, entry] of Object.entries(pluginEntries)) {
    if (/minimax/i.test(pluginId) && isRecord(entry) && entry.enabled !== false) {
      add(["plugins", "entries", pluginId]);
    }
  }

  const env = isRecord(root.env) ? root.env : {};
  const envVars = isRecord(env.vars) ? env.vars : {};
  for (const [key, value] of Object.entries(envVars)) {
    if (/minimax/i.test(key) && typeof value === "string" && value.trim()) {
      const envPath = ["env", "vars", key];
      add(envPath);
      if (/(?:api[-_]?key|token|secret|password|auth)/i.test(key) && hasUsableCredential(value)) {
        addUsable(envPath);
      }
    }
  }
  const uniqueRefs = [...new Set(configuredRefs)];
  const uniqueUsableAuthorityRefs = [...new Set(usableAuthorityRefs)];
  return {
    boundary: "local_minimax_teacher_runtime_status_only",
    enabled: uniqueUsableAuthorityRefs.length > 0,
    configuredRefs: uniqueRefs,
    usableAuthorityRefs: uniqueUsableAuthorityRefs,
    reason:
      uniqueUsableAuthorityRefs.length > 0
        ? "MiniMax runtime references have usable provider or auth authority."
        : uniqueRefs.length > 0
          ? "MiniMax runtime references exist, but no usable provider credential or auth authority is configured."
          : "MiniMax provider, auth, agent, plugin, and model references are absent from runtime configuration.",
  };
}

async function readRuntimeConfiguration(): Promise<RuntimeConfigurationObservation> {
  const migrationPlan = resolveLcxIdentityMigrationPlan();
  const configPath = migrationPlan.readConfigPath;
  const raw = await fs.readFile(configPath, "utf8").catch(() => undefined);
  if (raw === undefined) {
    return { status: "unavailable", configPath };
  }
  try {
    const config: unknown = JSON5.parse(raw);
    return isRecord(config)
      ? { status: "observed", configPath, config }
      : { status: "invalid", configPath };
  } catch {
    return { status: "invalid", configPath };
  }
}

async function readMiniMaxTeacherRuntimeSnapshot(
  configuration: RuntimeConfigurationObservation,
): Promise<MiniMaxTeacherRuntimeSnapshot> {
  const migrationPlan = resolveLcxIdentityMigrationPlan();
  const { configPath } = configuration;
  const raw = configuration.config;
  if (configuration.status !== "observed") {
    return {
      boundary: "local_minimax_teacher_runtime_status_only",
      enabled: false,
      configPath,
      configuredRefs: [],
      usableAuthorityRefs: [],
      reason: "Runtime configuration is unavailable; MiniMax auto-start is disabled fail-closed.",
    };
  }
  try {
    const configuredAgentDir =
      process.env.OPENCLAW_AGENT_DIR?.trim() || process.env.PI_CODING_AGENT_DIR?.trim();
    const agentDir =
      configuredAgentDir || path.join(migrationPlan.readStateDir, "agents", "main", "agent");
    const authProfileRaw = await fs
      .readFile(path.join(agentDir, "auth-profiles.json"), "utf8")
      .catch(() => undefined);
    let authProfileStore: unknown;
    if (authProfileRaw !== undefined) {
      try {
        authProfileStore = JSON5.parse(authProfileRaw);
      } catch {
        authProfileStore = undefined;
      }
    }
    return {
      ...inspectMiniMaxTeacherRuntimeConfig(raw, { authProfileStore }),
      configPath,
    };
  } catch {
    return {
      boundary: "local_minimax_teacher_runtime_status_only",
      enabled: false,
      configPath,
      configuredRefs: [],
      usableAuthorityRefs: [],
      reason: "Runtime configuration is invalid; MiniMax auto-start is disabled fail-closed.",
    };
  }
}

type EvolutionAccelerationStep = {
  id: string;
  lane: string;
  priority: number;
  status:
    | "ready_now"
    | "ready_when_idle"
    | "blocked_by_active_training"
    | "blocked_by_missing_proof"
    | "informational"
    // Emitted by the external-transport routing step once the runtime probe has already observed
    // user-visible proof, i.e. there is nothing left to do. Distinct from "informational", which
    // marks a step that is intentionally passive.
    | "complete";
  executionClass:
    | "read_only"
    | "workspace_receipt_write"
    | "idle_only_heavy_eval"
    | "idle_only_training_data"
    | "idle_only_read_only_audit";
  reason: string;
  guardCondition: string;
  command?: string;
  blockedByDecisionIds?: string[];
  notTouched: string[];
};

type EvolutionAccelerationQueueSnapshot = {
  boundary: "local_evolution_acceleration_queue_only";
  objective: "shorten_safe_feedback_loop_without_overlapping_training";
  activeTrainingOrEval: boolean;
  canStartHeavyWorkNow: boolean;
  activeNonIdleProgress: ActiveNonIdleProgressSnapshot;
  readyNowCount: number;
  idleOnlyCount: number;
  blockedCount: number;
  fastestSafeNextAction: string;
  steps: EvolutionAccelerationStep[];
  notes: string[];
};

type ActiveNonIdleProgressSnapshot = {
  boundary: "local_active_non_idle_progress_only";
  isEmptyWait: false;
  status:
    | "active_eval_in_progress"
    | "blocked_challenger_harvested_and_next_eval_running"
    | "owner_action_ready_now"
    | "idle_action_ready"
    | "observability_only";
  activeProcessCount: number;
  activeEvalAdapters: string[];
  activeEvalPids: number[];
  activeMlxPids: number[];
  latestBlockedAdapter?: string;
  latestBlockedAt?: string;
  latestBlockedCaseIds: string[];
  selectedCleanAdapter?: string;
  selectedCleanPromotionReady?: boolean;
  nextIdleAction?: string;
  nextIdleCommand?: string;
  watchFor: string[];
  reason: string;
};

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_REPO_CWD = path.resolve(SCRIPT_DIR, "..", "..");
const DEFAULT_WORKTREE = process.env.LCX_REPO_WORKTREE ?? SCRIPT_REPO_CWD;
const quoteShellArg = (value: string): string => `'${value.replaceAll("'", "'\"'\"'")}'`;
const normalizeWorktree = (value?: string): string => {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? path.resolve(trimmed) : SCRIPT_REPO_CWD;
};
const normalizeWorkspaceDir = (value?: string): string => {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? path.resolve(trimmed) : DEFAULT_WORKSPACE_DIR;
};
async function readRegisteredEvalCaseIds(worktree: string): Promise<ReadonlySet<string>> {
  const sourcePath = path.join(worktree, "scripts", "operator", "local-brain-distill-eval.ts");
  const source = await fs.readFile(sourcePath, "utf8").catch(() => "");
  const start = source.indexOf("const EVAL_CASES: EvalCase[] = [");
  const end = source.indexOf("const EVAL_CASE_BY_ID", start);
  if (start < 0 || end <= start) {
    return new Set();
  }
  return new Set(
    [...source.slice(start, end).matchAll(/^\s+id: "([^"]+)"/gmu)].map((match) => match[1]),
  );
}
const buildRepairLockCommand = (worktree: string, context?: TrainingRepairPlanContext): string =>
  `node --import tsx scripts/operator/lcx-automation-repair-lock.ts --mode acquire --lane local-brain-training-plan --worktree ${quoteShellArg(worktree)}${context ? ` --plan-context-json ${quoteShellArg(JSON.stringify(context))}` : ""} --json`;
const buildMediumTrainingCommand = (logPath: string): string =>
  `node --import tsx scripts/operator/minimax-brain-training-guard.ts --duration-minutes 285 --batch-limit 20 --teacher-profile minimax-plus-brain --teacher-duration-minutes 12 --teacher-concurrency 6 --teacher-sidecar --teacher-sidecar-max-calls 900 --teacher-sidecar-batch-limit 36 --teacher-sidecar-concurrency 8 --train-every 2 --eval-every 1 --evolution-cooldown-minutes 10 --train-iters 40 --load-max 100 --train-load-max 12 --log ${quoteShellArg(logPath)}`;
const extractAdapterFromCommand = (command: string): string | undefined => {
  const match = /--adapter(?:-path)?\s+(?:"([^"]+)"|'([^']+)'|(\S+))/u.exec(command);
  return match?.[1] ?? match?.[2] ?? match?.[3];
};

const execFileAsync = promisify(execFile);

// `promisify(execFile)` throws synchronously when spawn itself is denied (EPERM/EACCES),
// before any promise exists, so a chained `.catch()` never runs. Probe commands such as
// ps/du/sysctl are best-effort, so wrap them and degrade to "tool unavailable".
async function execFileSafely(
  command: string,
  args: readonly string[],
  options: ExecFileOptions = {},
): Promise<{ stdout: string; stderr: string } | undefined> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, options);
    // `execFile` decodes both streams as utf8 unless a caller passes `encoding: null`, which no
    // caller here does. The promisified type is the broad `string | Buffer` overload, so the
    // already-decoded string case is passed through unchanged and only a buffer is decoded.
    return {
      stdout: typeof stdout === "string" ? stdout : stdout.toString("utf8"),
      stderr: typeof stderr === "string" ? stderr : stderr.toString("utf8"),
    };
  } catch {
    return undefined;
  }
}
const DEFAULT_EXTERNAL_CHANNEL_BINDING_SNAPSHOT_PATH = path.join(
  DEFAULT_WORKSPACE_DIR,
  "state",
  "lcx-external-channel-binding-latest.json",
);
const QWEN_MIGRATION_CURRENT_MODEL = "Qwen/Qwen3-0.6B" as const;
const QWEN_MIGRATION_CANDIDATE_MODEL = "Qwen/Qwen3-1.7B" as const;
const MIN_QWEN_1_7B_SMOKE_MEMORY_BYTES = 8 * 1024 * 1024 * 1024;
const DEFAULT_LOCAL_BRAIN_DATA_DIR = path.join(
  process.env.HOME ?? ".",
  ".openclaw",
  "local-brain-trainer",
  "datasets",
  "thought-flow-v1",
);
const DEFAULT_LOCAL_BRAIN_TRAIN_SLICE_DIR = `${DEFAULT_LOCAL_BRAIN_DATA_DIR}-train-slice`;

function usage(): never {
  throw new Error(
    [
      "Usage: node --import tsx scripts/operator/local-brain-training-plan.ts [--json]",
      "",
      "Reads LCX local-brain guard/quota logs and emits one unified training",
      "plan for automations: continue training, feed failure-focus curriculum,",
      "run promotion audit, or enter Codex auto-repair mode.",
      "",
      "Options:",
      "  --guard-log PATH  default ~/.openclaw/workspace/logs/minimax-brain-training-guard-medium.jsonl",
      "  --quota-log PATH  default latest minimax-quota-brain-saturator-*.jsonl",
      "  --no-process-check  skip ps-based active process detection",
      "  --worktree PATH  default script directory's repo root",
      "  --workspace PATH  default ~/.openclaw/workspace for local learning receipts",
      "  --acceptance-feedback-receipt PATH  optional prior governance diagnostic snapshot",
      "  --acceptance-feedback-sha256 SHA   independent host pin for that snapshot",
      "  --acceptance-feedback-current-run-id ID  current host observation identity",
      "  --json            print JSON, default true",
    ].join("\n"),
  );
}

function readValue(args: string[], index: number): string {
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    usage();
  }
  return value;
}

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    guardLogPath: DEFAULT_GUARD_LOG_PATH,
    worktree: DEFAULT_WORKTREE,
    json: true,
    processCheck: true,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--guard-log") {
      options.guardLogPath = path.resolve(readValue(args, index));
      index += 1;
    } else if (arg === "--quota-log") {
      options.quotaLogPath = path.resolve(readValue(args, index));
      index += 1;
    } else if (arg === "--worktree") {
      options.worktree = path.resolve(readValue(args, index));
      index += 1;
    } else if (arg === "--workspace" || arg === "--workspace-dir") {
      options.workspaceDir = path.resolve(readValue(args, index));
      index += 1;
    } else if (arg === "--acceptance-feedback-receipt") {
      options.acceptanceFeedbackReceipt = path.resolve(readValue(args, index));
      index += 1;
    } else if (arg === "--acceptance-feedback-sha256") {
      options.acceptanceFeedbackSha256 = readValue(args, index);
      index += 1;
    } else if (arg === "--acceptance-feedback-current-run-id") {
      options.acceptanceFeedbackCurrentRunId = readValue(args, index);
      index += 1;
    } else if (arg === "--no-process-check") {
      options.processCheck = false;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--help" || arg === "-h") {
      usage();
    } else {
      usage();
    }
  }
  return options;
}

function parseJsonLine(line: string): JsonRecord | undefined {
  try {
    const parsed = JSON.parse(line) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as JsonRecord)
      : undefined;
  } catch {
    return undefined;
  }
}

async function readJsonl(logPath: string | undefined): Promise<JsonRecord[]> {
  if (!logPath) {
    return [];
  }
  const raw = await fs.readFile(logPath, "utf8").catch(() => "");
  return raw
    .split(/\r?\n/u)
    .filter(Boolean)
    .map(parseJsonLine)
    .filter((entry): entry is JsonRecord => Boolean(entry));
}

function eventTime(event: JsonRecord | undefined): string {
  return typeof event?.at === "string" ? event.at : "";
}

function stringField(record: JsonRecord | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function latestEvent(
  events: JsonRecord[],
  predicate: (event: JsonRecord) => boolean,
): JsonRecord | undefined {
  return events
    .filter(predicate)
    .toSorted((left, right) => eventTime(right).localeCompare(eventTime(left)))[0];
}

function evolutionCooldownSummary(event: JsonRecord | undefined): JsonRecord | undefined {
  if (!event) {
    return undefined;
  }
  return {
    at: eventTime(event),
    round: typeof event.round === "number" ? event.round : undefined,
    durationMs: typeof event.durationMs === "number" ? event.durationMs : undefined,
    requestedDurationMs:
      typeof event.requestedDurationMs === "number" ? event.requestedDurationMs : undefined,
    reason: stringField(event, "reason"),
    ownerWindow: asStringArray(event.ownerWindow),
    heavyWorkPaused: event.heavyWorkPaused === true,
    liveTouched: false,
    providerConfigTouched: false,
  };
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function eventName(event: JsonRecord): string {
  return typeof event.name === "string" ? event.name : "";
}

function isEvalEvent(event: JsonRecord): boolean {
  return (
    (event.event === "step_ok" || event.event === "step_non_passing") &&
    ["stable_hardened_eval", "training_seed_hardened_eval", "candidate_hardened_eval"].includes(
      eventName(event),
    )
  );
}

function isEvalTimeoutEvent(event: JsonRecord): boolean {
  return (
    event.event === "step_timeout" &&
    ["stable_hardened_eval", "training_seed_hardened_eval", "candidate_hardened_eval"].includes(
      eventName(event),
    )
  );
}

function evalSnapshotFromEvent(event: JsonRecord): EvalSnapshot | undefined {
  if (!isEvalEvent(event)) {
    return undefined;
  }
  const result = event.result;
  if (!result || typeof result !== "object") {
    return undefined;
  }
  const resultRecord = result as JsonRecord;
  const summary = resultRecord.summary;
  if (!summary || typeof summary !== "object") {
    return undefined;
  }
  const summaryRecord = summary as JsonRecord;
  const passed = typeof summaryRecord.passed === "number" ? summaryRecord.passed : 0;
  const total = typeof summaryRecord.total === "number" ? summaryRecord.total : 0;
  const failedCaseIds = asStringArray(summaryRecord.failedCaseIds);
  const parseErrorCaseIds = asStringArray(summaryRecord.parseErrorCaseIds);
  const parseRecoveredCaseIds = asStringArray(summaryRecord.parseRecoveredCaseIds);
  const parseErrorSamples = Array.isArray(resultRecord.cases)
    ? resultRecord.cases
        .map((entry) =>
          entry && typeof entry === "object"
            ? (entry as { parseError?: unknown }).parseError
            : undefined,
        )
        .filter((entry): entry is string => typeof entry === "string")
        .slice(0, 5)
    : [];
  return {
    at: eventTime(event),
    event: String(event.event),
    name: eventName(event),
    adapterPath:
      typeof resultRecord.adapterPath === "string" ? resultRecord.adapterPath : undefined,
    passed,
    total,
    passRate:
      typeof summaryRecord.passRate === "number"
        ? summaryRecord.passRate
        : total > 0
          ? passed / total
          : 0,
    promotionReady: summaryRecord.promotionReady === true && event.event === "step_ok",
    trainingSliceRef: stringField(recordValue(resultRecord.trainingSliceIdentity), "ref"),
    failedCaseIds,
    parseErrorCaseIds,
    parseRecoveredCaseIds,
    parseErrorSamples,
    capabilitySuites: summaryRecord.capabilitySuites,
  };
}

function evalTimeoutSnapshotFromEvent(event: JsonRecord): EvalTimeoutSnapshot | undefined {
  if (!isEvalTimeoutEvent(event)) {
    return undefined;
  }
  const result = event.result;
  const resultRecord = result && typeof result === "object" ? (result as JsonRecord) : {};
  const summary = resultRecord.summary;
  const summaryRecord = summary && typeof summary === "object" ? (summary as JsonRecord) : {};
  return {
    at: eventTime(event),
    name: eventName(event),
    adapterPath:
      typeof resultRecord.adapterPath === "string" ? resultRecord.adapterPath : undefined,
    timeoutReason:
      typeof resultRecord.timeoutReason === "string"
        ? resultRecord.timeoutReason
        : typeof event.timeoutReason === "string"
          ? event.timeoutReason
          : undefined,
    timeoutMs:
      typeof resultRecord.timeoutMs === "number"
        ? resultRecord.timeoutMs
        : typeof event.durationMs === "number"
          ? event.durationMs
          : undefined,
    durationMs:
      typeof resultRecord.durationMs === "number"
        ? resultRecord.durationMs
        : typeof event.durationMs === "number"
          ? event.durationMs
          : undefined,
    failedCaseIds: asStringArray(summaryRecord.failedCaseIds),
  };
}

function latestEvalSnapshot(events: JsonRecord[]): EvalSnapshot | undefined {
  return events
    .map(evalSnapshotFromEvent)
    .filter((entry): entry is EvalSnapshot => Boolean(entry))
    .toSorted((left, right) => right.at.localeCompare(left.at))[0];
}

function latestEvalTimeoutSnapshot(events: JsonRecord[]): EvalTimeoutSnapshot | undefined {
  return events
    .map(evalTimeoutSnapshotFromEvent)
    .filter((entry): entry is EvalTimeoutSnapshot => Boolean(entry))
    .toSorted((left, right) => right.at.localeCompare(left.at))[0];
}

function countEvalTimeoutsAfter(
  events: JsonRecord[],
  guardStartAt: string | undefined,
  name: string,
): number {
  return events
    .map(evalTimeoutSnapshotFromEvent)
    .filter((entry): entry is EvalTimeoutSnapshot => Boolean(entry))
    .filter((entry) => entry.name === name && (!guardStartAt || entry.at > guardStartAt)).length;
}

function latestPassingEvalSnapshot(events: JsonRecord[]): EvalSnapshot | undefined {
  return latestAdapterVerdictSnapshots(events)
    .filter((entry) => entry.promotionReady)
    .toSorted((left, right) => right.at.localeCompare(left.at))[0];
}

function latestAdapterVerdictSnapshots(events: JsonRecord[]): EvalSnapshot[] {
  return uniqueLatestEvalSnapshots(
    events
      .flatMap((event) => [evalSnapshotFromEvent(event), evalSnapshotFromTimeoutEvent(event)])
      .filter((entry): entry is EvalSnapshot => Boolean(entry?.adapterPath)),
  );
}

function evalSnapshotFromTimeoutEvent(event: JsonRecord): EvalSnapshot | undefined {
  const timeout = evalTimeoutSnapshotFromEvent(event);
  if (!timeout) {
    return undefined;
  }
  return {
    at: timeout.at,
    event: "step_timeout",
    name: timeout.name,
    adapterPath: timeout.adapterPath,
    passed: 0,
    total: 0,
    passRate: 0,
    promotionReady: false,
    failedCaseIds:
      timeout.failedCaseIds.length > 0
        ? timeout.failedCaseIds
        : [`${timeout.name || "eval"}_total_timeout`],
    parseErrorCaseIds: [],
    parseRecoveredCaseIds: [],
    parseErrorSamples: [],
  };
}

function uniqueLatestEvalSnapshots(snapshots: EvalSnapshot[]): EvalSnapshot[] {
  const latestByAdapter = new Map<string, EvalSnapshot>();
  for (const snapshot of snapshots.toSorted((left, right) => left.at.localeCompare(right.at))) {
    const key = snapshot.adapterPath ?? `${snapshot.name}:${snapshot.at}`;
    latestByAdapter.set(key, snapshot);
  }
  return [...latestByAdapter.values()].toSorted((left, right) => right.at.localeCompare(left.at));
}

function compactEvalSnapshot(
  snapshot: EvalSnapshot | undefined,
):
  | Pick<EvalSnapshot, "at" | "name" | "adapterPath" | "passed" | "total" | "promotionReady">
  | undefined {
  if (!snapshot) {
    return undefined;
  }
  return {
    at: snapshot.at,
    name: snapshot.name,
    adapterPath: snapshot.adapterPath,
    passed: snapshot.passed,
    total: snapshot.total,
    promotionReady: snapshot.promotionReady,
  };
}

/** A completed strict failure routes back to repair, never to an identical eval loop. */
export function nativeContractRepairCases(params: {
  receipt?: JsonRecord;
  adapterPath?: string;
  candidateAt?: string;
  caseIds: string[];
}): string[] {
  const receipt = params.receipt;
  if (!receipt || !params.adapterPath || !params.candidateAt || params.caseIds.length === 0) {
    return [];
  }
  const resolved = receipt.resolved as JsonRecord | undefined;
  const summary = receipt.summary as JsonRecord | undefined;
  const at = typeof receipt.generatedAt === "string" ? Date.parse(receipt.generatedAt) : NaN;
  const candidateAt = Date.parse(params.candidateAt);
  if (
    resolved?.adapterPath !== params.adapterPath ||
    !Number.isFinite(at) ||
    !Number.isFinite(candidateAt) ||
    at < candidateAt
  ) {
    return [];
  }
  const rows = Array.isArray(receipt.caseReceipts) ? (receipt.caseReceipts as JsonRecord[]) : [];
  const covered = new Set(rows.map((row) => row.id));
  if (!params.caseIds.every((id) => covered.has(id))) {
    return [];
  }
  return Array.isArray(summary?.modelContractFailureCaseIds)
    ? summary.modelContractFailureCaseIds.filter((id): id is string => typeof id === "string")
    : [];
}

function qwenCapabilityConsolidationSnapshot(params: {
  events: JsonRecord[];
  latestPassingEval?: EvalSnapshot;
  latestCandidateEval?: EvalSnapshot;
  registeredEvalCaseIds: ReadonlySet<string>;
  targetedEvalReceiptPath: string;
  targetedEvalReceipt?: JsonRecord;
}): QwenCapabilityConsolidationSnapshot {
  const latestVerdictByAdapter = new Map(
    latestAdapterVerdictSnapshots(params.events)
      // Timeout snapshots are runtime blockers, not capability case verdicts.
      // They may carry synthetic marker ids such as
      // `stable_hardened_eval_idle_timeout`, which are not in the eval registry
      // and must never become a targeted eval command's `--case-id`.
      .filter((snapshot) => snapshot.event !== "step_timeout")
      .filter((snapshot): snapshot is EvalSnapshot & { adapterPath: string } =>
        Boolean(snapshot.adapterPath),
      )
      .map((snapshot) => [snapshot.adapterPath, snapshot]),
  );
  const candidateSnapshots = uniqueLatestEvalSnapshots(
    params.events
      .filter((event) => event.name === "candidate_hardened_eval")
      .map(evalSnapshotFromEvent)
      .filter((entry): entry is EvalSnapshot => Boolean(entry)),
  );
  const candidateVerdicts = uniqueLatestEvalSnapshots(
    candidateSnapshots.map((snapshot) => {
      const latestVerdict = snapshot.adapterPath
        ? latestVerdictByAdapter.get(snapshot.adapterPath)
        : undefined;
      return latestVerdict && latestVerdict.at.localeCompare(snapshot.at) > 0
        ? latestVerdict
        : snapshot;
    }),
  );
  const cleanCandidates = candidateVerdicts.filter((snapshot) => snapshot.promotionReady);
  const blockedCandidates = candidateVerdicts.filter((snapshot) => !snapshot.promotionReady);
  const blockedCaseCounts = new Map<string, number>();
  const latestBlockedHarvestCaseIds: string[] = [];
  for (const snapshot of blockedCandidates) {
    for (const caseId of [
      ...snapshot.failedCaseIds,
      ...snapshot.parseErrorCaseIds,
      ...snapshot.parseRecoveredCaseIds,
    ]) {
      blockedCaseCounts.set(caseId, (blockedCaseCounts.get(caseId) ?? 0) + 1);
    }
  }
  const latestCleanCandidate = cleanCandidates[0];
  const latestBlockedCandidate = blockedCandidates[0];
  if (latestBlockedCandidate) {
    latestBlockedHarvestCaseIds.push(
      ...new Set([
        ...latestBlockedCandidate.failedCaseIds,
        ...latestBlockedCandidate.parseErrorCaseIds,
        ...latestBlockedCandidate.parseRecoveredCaseIds,
      ]),
    );
  }
  // Candidate logs can outlive the current eval registry. Keep their harvest
  // history visible, but never emit an invocation that the eval runner will
  // reject before starting; this is especially important after case renames.
  const targetedEvalFirstCaseIds = latestBlockedHarvestCaseIds
    .filter((caseId) => params.registeredEvalCaseIds.has(caseId))
    .slice(0, 8);
  const targetedEvalReceiptPath = params.targetedEvalReceiptPath;
  const nativeRepairCaseIds = nativeContractRepairCases({
    receipt: params.targetedEvalReceipt,
    adapterPath: latestBlockedCandidate?.adapterPath,
    candidateAt: latestBlockedCandidate?.at,
    caseIds: targetedEvalFirstCaseIds,
  });
  const targetedEvalCommand =
    latestBlockedCandidate?.adapterPath &&
    targetedEvalFirstCaseIds.length > 0 &&
    nativeRepairCaseIds.length === 0
      ? [
          "node --import tsx scripts/operator/local-brain-distill-eval.ts",
          `--adapter '${latestBlockedCandidate.adapterPath}'`,
          "--hardened",
          `--case-id ${targetedEvalFirstCaseIds.join(",")}`,
          `--summary-only --json --timeout-ms 180000 --receipt ${quoteShellArg(targetedEvalReceiptPath)}`,
        ].join(" ")
      : undefined;
  const blockedCapabilityFamilies = [...blockedCaseCounts.entries()]
    .map(([caseId, count]) => ({ caseId, count }))
    .toSorted((left, right) => right.count - left.count || left.caseId.localeCompare(right.caseId))
    .slice(0, 12);
  const latestCandidateIsBlocked = Boolean(
    params.latestCandidateEval && !params.latestCandidateEval.promotionReady,
  );
  const consolidationState = params.latestPassingEval
    ? latestCandidateIsBlocked
      ? "candidate_capabilities_not_yet_consolidated"
      : "selected_clean_adapter"
    : "awaiting_clean_adapter";
  const requiredAction =
    latestCandidateIsBlocked || latestBlockedCandidate
      ? "continue_failure_focus_until_next_clean_unified_adapter"
      : latestCleanCandidate &&
          latestCleanCandidate.adapterPath !== params.latestPassingEval?.adapterPath
        ? "run_promotion_audit_for_latest_clean_candidate"
        : params.latestPassingEval
          ? "keep_selected_clean_adapter_and_continue_consolidation"
          : "wait_for_hardened_eval";
  const cleanChallengerNeedsAudit = Boolean(
    latestCleanCandidate?.adapterPath &&
    latestCleanCandidate.adapterPath !== params.latestPassingEval?.adapterPath,
  );
  return {
    boundary: "local_qwen_capability_consolidation_only",
    runtimeAdapterPolicy: "single_clean_adapter_only_no_dirty_ensemble",
    adapterLadderPolicy: "champion_challenger_harvest_into_next_single_adapter",
    capabilityIntegrationMode: "teacher_dataset_eval_promotion_into_one_clean_adapter",
    consolidationState,
    selectedCleanAdapter: params.latestPassingEval?.adapterPath,
    selectedCleanEval: compactEvalSnapshot(params.latestPassingEval),
    cleanCandidateAdapterCount: cleanCandidates.length,
    blockedCandidateAdapterCount: blockedCandidates.length,
    latestCleanCandidate,
    latestBlockedCandidate,
    blockedCapabilityFamilies,
    monotonicIntelligenceGuard: {
      boundary: "local_qwen_monotonic_intelligence_guard_only",
      guaranteeLevel: "runtime_monotonic_not_every_training_round",
      runtimeInvariant: "never_replace_clean_champion_with_dirty_or_parse_recovered_challenger",
      promotionInvariant: "new_runtime_requires_clean_full_hardened_eval_and_promotion_audit",
      challengerPolicy: "harvest_failures_into_teacher_curriculum_until_clean",
      currentRuntimeStatus: params.latestPassingEval
        ? cleanChallengerNeedsAudit
          ? "promotion_audit_needed_for_new_clean_challenger"
          : "clean_champion_serving"
        : "awaiting_clean_champion",
      latestChallengerStatus: latestBlockedCandidate
        ? "blocked_and_harvested"
        : cleanChallengerNeedsAudit
          ? "clean_but_needs_promotion_audit"
          : "none",
      noRegressionGate: Boolean(params.latestPassingEval) && !cleanChallengerNeedsAudit,
      nextProofRequired: latestBlockedCandidate
        ? "targeted_eval_clean_then_full_hardened_eval_then_promotion_audit"
        : cleanChallengerNeedsAudit
          ? "promotion_audit_before_runtime_replacement"
          : params.latestPassingEval
            ? "continue_failure_focus_and_preserve_clean_champion"
            : "produce_first_clean_full_hardened_eval",
    },
    adapterLadder: {
      champion: params.latestPassingEval
        ? {
            adapterPath: params.latestPassingEval.adapterPath,
            eval: compactEvalSnapshot(params.latestPassingEval),
            runtimeEligible: true,
          }
        : undefined,
      latestCleanChallenger: latestCleanCandidate
        ? {
            adapterPath: latestCleanCandidate.adapterPath,
            eval: compactEvalSnapshot(latestCleanCandidate),
            promotionAuditRequired:
              latestCleanCandidate.adapterPath !== params.latestPassingEval?.adapterPath,
          }
        : undefined,
      latestBlockedChallenger: latestBlockedCandidate
        ? {
            adapterPath: latestBlockedCandidate.adapterPath,
            eval: compactEvalSnapshot(latestBlockedCandidate),
            runtimeEligible: false,
          }
        : undefined,
    },
    capabilityHarvest: {
      boundary: "local_blocked_challenger_harvest_only",
      harvestMode: "failed_or_parse_recovered_cases_to_teacher_curriculum",
      sourceBlockedAdapter: latestBlockedCandidate?.adapterPath,
      harvestCaseIds: latestBlockedHarvestCaseIds,
      nextTeacherFocusCaseIds:
        latestBlockedHarvestCaseIds.length > 0
          ? latestBlockedHarvestCaseIds.slice(0, 8)
          : blockedCapabilityFamilies.map((entry) => entry.caseId).slice(0, 8),
      accelerationMode: "targeted_eval_then_full_hardened_eval",
      targetedEvalFirstCaseIds,
      targetedEvalCommand,
      targetedEvalReceiptPath,
      nativeRepairCaseIds,
      fullEvalGate: "run_full_hardened_eval_only_after_targeted_cases_are_clean",
      notPromotionProof: true,
      requiredNextStep:
        nativeRepairCaseIds.length > 0
          ? "repair_native_contract_before_repeating_same_adapter_eval"
          : latestBlockedHarvestCaseIds.length > 0 || blockedCapabilityFamilies.length > 0
            ? "feed_harvested_cases_to_failure_focus_teacher_then_run_targeted_eval_before_full_eval"
            : "wait_for_named_failed_or_parse_recovered_cases_before_harvest",
    },
    requiredAction,
    notes: [
      "Do not serve multiple LoRA adapters together just because several r values trained.",
      "Use champion/challenger selection for evaluation, but runtime still has one champion adapter.",
      "Blocked challenger capability is harvested into teacher curriculum and the next unified adapter, not served directly.",
      "All useful Qwen capability must be distilled back through teacher data, hardened eval, and promotion audit into one clean selected adapter.",
      "A newer 77/77 candidate with parseRecovered is useful training evidence, not a runtime replacement for the selected clean adapter.",
      "Monotonic improvement is enforced at runtime by preserving the clean champion while each challenger must prove no-regression before replacement; individual training rounds may still be neutral or regress.",
    ],
  };
}

export function activeGuardAdapterTruthSnapshot(params: {
  activeProcesses: ActiveTrainingProcess[];
  latestGuardStart?: JsonRecord;
  selectedCleanAdapter?: string;
  latestPromotedAdapter?: string;
  latestPromotedAt?: string;
}): ActiveGuardAdapterTruthSnapshot {
  const activeGuardCount = params.activeProcesses.filter(
    (process) => process.role === "guard",
  ).length;
  const latestGuardStartAt = eventTime(params.latestGuardStart) || undefined;
  const options =
    params.latestGuardStart?.options &&
    typeof params.latestGuardStart.options === "object" &&
    !Array.isArray(params.latestGuardStart.options)
      ? (params.latestGuardStart.options as JsonRecord)
      : undefined;
  const guardCurrentAdapter = stringField(options, "currentAdapter");
  const guardTrainingSeedAdapter = stringField(options, "trainingSeedAdapter");
  const guardTrainingResumeAdapter = stringField(options, "trainingResumeAdapter");
  const guardStartedAfterLatestPromotion = Boolean(
    latestGuardStartAt && params.latestPromotedAt && params.latestPromotedAt <= latestGuardStartAt,
  );
  const latestPromotedAdapterStillClean =
    params.latestPromotedAdapter && params.selectedCleanAdapter
      ? params.latestPromotedAdapter === params.selectedCleanAdapter
      : null;
  const guardUsesSelectedCleanAdapter =
    guardCurrentAdapter && params.selectedCleanAdapter
      ? guardCurrentAdapter === params.selectedCleanAdapter
      : null;
  const guardUsesLatestPromotedAdapter =
    guardCurrentAdapter &&
    params.latestPromotedAdapter &&
    guardStartedAfterLatestPromotion &&
    latestPromotedAdapterStillClean !== false
      ? guardCurrentAdapter === params.latestPromotedAdapter
      : null;
  const stalePromotionReasons = [
    latestPromotedAdapterStillClean === false
      ? "latest_promoted_adapter_no_longer_selected_clean"
      : undefined,
  ].filter((entry): entry is string => Boolean(entry));
  const mismatchReasons = [
    guardUsesSelectedCleanAdapter === false
      ? "guard_current_adapter_not_selected_clean"
      : undefined,
    guardUsesLatestPromotedAdapter === false
      ? "guard_current_adapter_not_latest_promoted_after_promotion"
      : undefined,
    guardTrainingSeedAdapter &&
    params.selectedCleanAdapter &&
    guardTrainingSeedAdapter !== params.selectedCleanAdapter
      ? "guard_training_seed_adapter_not_selected_clean"
      : undefined,
    guardTrainingResumeAdapter &&
    params.selectedCleanAdapter &&
    guardTrainingResumeAdapter !== params.selectedCleanAdapter
      ? "guard_training_resume_adapter_not_selected_clean"
      : undefined,
  ].filter((entry): entry is string => Boolean(entry));
  const activeGuardMismatchReasons = activeGuardCount > 0 ? mismatchReasons : [];
  const historicalMismatchReasons = activeGuardCount > 0 ? [] : mismatchReasons;
  return {
    boundary: "local_active_guard_adapter_truth_only",
    activeGuardCount,
    latestGuardStartAt,
    guardCurrentAdapter,
    guardTrainingSeedAdapter,
    guardTrainingResumeAdapter,
    selectedCleanAdapter: params.selectedCleanAdapter,
    latestPromotedAdapter: params.latestPromotedAdapter,
    latestPromotedAt: params.latestPromotedAt,
    latestPromotedAdapterStillClean,
    guardStartedAfterLatestPromotion,
    guardUsesSelectedCleanAdapter,
    guardUsesLatestPromotedAdapter,
    activeGuardUsesSelectedCleanAdapter:
      activeGuardCount > 0 ? guardUsesSelectedCleanAdapter : null,
    mismatchReasons,
    activeGuardMismatchReasons,
    historicalMismatchReasons,
    stalePromotionReasons,
    action:
      activeGuardMismatchReasons.length > 0
        ? "wait_for_active_guard_then_restart_with_selected_clean_adapter"
        : activeGuardCount > 0 && guardCurrentAdapter
          ? "guard_adapter_matches_selected_clean_adapter"
          : "no_active_guard_adapter_to_compare",
  };
}

function legacyLiveExternalBrainBindingSnapshot(params: {
  activeProcesses: ActiveTrainingProcess[];
  activeHeavyEvalCounts: {
    localBrainEval: number;
    externalLocalBrainEval: number;
    mlx: number;
  };
  qwenCapabilityConsolidation: QwenCapabilityConsolidationSnapshot;
  activeGuardAdapterTruth: ActiveGuardAdapterTruthSnapshot;
  latestPromotedAdapter?: string;
  latestPromotedAt?: string;
}): LegacyLiveExternalBrainBindingSnapshot {
  const selectedCleanAdapter = params.qwenCapabilityConsolidation.selectedCleanAdapter;
  const activeTrainingOrEval =
    params.activeProcesses.length > 0 ||
    params.activeHeavyEvalCounts.localBrainEval > 0 ||
    params.activeHeavyEvalCounts.externalLocalBrainEval > 0 ||
    params.activeHeavyEvalCounts.mlx > 0;
  const guardAdapterMismatchReasons = params.activeGuardAdapterTruth.activeGuardMismatchReasons;
  const latestPromotedAdapterStillClean =
    params.activeGuardAdapterTruth.latestPromotedAdapterStillClean;
  const missingProof = [
    selectedCleanAdapter ? undefined : "selected_clean_adapter",
    activeTrainingOrEval ? "current_training_eval_or_mlx_finished" : undefined,
    guardAdapterMismatchReasons.length > 0 ? "active_guard_uses_selected_clean_adapter" : undefined,
    latestPromotedAdapterStillClean === false
      ? "latest_promotion_audit_matches_selected_clean_adapter"
      : undefined,
    "live_sidecar_source_drift_zero_after_selected_adapter",
    "live_gateway_and_external_proxy_restarted_after_selected_adapter",
    "live_external_channel_status_ok_after_restart",
    "fresh_real_external_inbound_and_outbound_seen",
  ].filter((entry): entry is string => Boolean(entry));
  const externalChannelMissingProof = missingProof.map((entry) =>
    entry
      .replace(
        "live_sidecar_source_drift_zero_after_selected_adapter",
        "external_channel_source_drift_zero_after_selected_adapter",
      )
      .replace(
        "live_gateway_and_external_proxy_restarted_after_selected_adapter",
        "external_message_channel_gateway_restarted_after_selected_adapter",
      )
      .replace(
        "live_external_channel_status_ok_after_restart",
        "external_message_channel_status_ok_after_restart",
      )
      .replace(
        "fresh_real_external_inbound_and_outbound_seen",
        "fresh_real_external_inbound_and_outbound_user_visible_observed",
      ),
  );
  let status: LegacyLiveExternalBrainBindingSnapshot["status"];
  let action: LegacyLiveExternalBrainBindingSnapshot["action"];
  if (!selectedCleanAdapter) {
    status = "blocked_no_selected_clean_adapter";
    action = "produce_clean_selected_adapter_before_live_binding";
  } else if (activeTrainingOrEval) {
    status = "deferred_active_training_or_eval";
    action = "wait_for_current_eval_then_bind_live_to_selected_clean_adapter";
  } else if (guardAdapterMismatchReasons.length > 0) {
    status = "deferred_guard_adapter_mismatch";
    action = "wait_for_active_guard_then_restart_with_selected_clean_adapter";
  } else if (latestPromotedAdapterStillClean === false) {
    status = "deferred_latest_promotion_stale";
    action = "run_promotion_audit_then_bind_live_to_selected_clean_adapter";
  } else {
    status = "ready_for_live_runtime_binding";
    action =
      "route_external_transport_to_selected_clean_answer_path_and_collect_user_visible_proof";
  }
  return {
    boundary: "local_live_external_brain_binding_plan_only",
    conceptStatus: "legacy_live_terms_external_channel_owner_current",
    objective: "live_external_reads_one_selected_clean_local_brain",
    externalChannel: {
      boundary: "local_external_channel_binding_plan_only",
      channel: "external",
      role: "owner_agent_communication_medium",
      objective: "external_receives_current_best_verified_lcx_agent_answer",
      bindingPolicy: "external_transport_may_only_route_to_selected_clean_answer_path",
      userVisibleProofPolicy:
        "user_visible_observed_requires_fresh_real_external_inbound_and_outbound",
      legacyLiveTerms: {
        liveExternalBrainBinding: "legacy_compatibility_field",
        liveRuntimeUpdated: "legacy_external_channel_bound_equivalent",
        liveUserSeen: "legacy_user_visible_observed_equivalent",
      },
    },
    selectedCleanAdapter,
    selectedCleanEval: params.qwenCapabilityConsolidation.selectedCleanEval,
    activeTrainingOrEval,
    activeHeavyEvalCounts: params.activeHeavyEvalCounts,
    guardUsesSelectedCleanAdapter: params.activeGuardAdapterTruth.guardUsesSelectedCleanAdapter,
    guardAdapterMismatchReasons,
    latestPromotedAdapter: params.latestPromotedAdapter,
    latestPromotedAt: params.latestPromotedAt,
    latestPromotedAdapterStillClean,
    runtimePolicy: "legacy_live_external_may_only_route_to_selected_clean_answer_path",
    externalChannelPolicy: "external_transport_may_only_route_to_selected_clean_answer_path",
    status,
    action,
    missingProof,
    externalChannelMissingProof,
    successCondition: [
      "selectedCleanAdapter is promotionReady with failedCaseIds=[], parseErrorCaseIds=[], parseRecoveredCaseIds=[]",
      "no active local-brain-distill-eval, mlx_lm generate, mlx_lm lora, or guard restart window",
      "active guard uses selectedCleanAdapter or is restarted from it after idle",
      "live sidecar source drift is zero and gateway/proxy restarted from live sidecar",
      "external channel status is ok",
      "user-visible-observed remains false until fresh real channel inbound/outbound evidence exists",
    ],
    externalChannelSuccessCondition: [
      "selectedCleanAdapter is promotionReady with failedCaseIds=[], parseErrorCaseIds=[], parseRecoveredCaseIds=[]",
      "no active local-brain-distill-eval, mlx_lm generate, mlx_lm lora, or guard restart window",
      "active guard uses selectedCleanAdapter or is restarted from it after idle",
      "External transport connector routes to the selected clean LCX answer path with zero source drift",
      "external message channel diagnose is ok",
      "user-visible-observed remains false until fresh real External inbound/outbound evidence exists",
    ],
    statusCommand: "node --import tsx scripts/operator/lcx-external-channel-binding.ts --json",
    notTouched: [
      "external_channel_sender",
      "provider_config",
      "protected_memory",
      "formal_language_corpus",
    ],
    liveTouched: false,
    providerConfigTouched: false,
    protectedMemoryTouched: false,
  };
}

function externalChannelBindingSnapshot(params: {
  activeProcesses: ActiveTrainingProcess[];
  activeHeavyEvalCounts: {
    localBrainEval: number;
    externalLocalBrainEval: number;
    mlx: number;
  };
  qwenCapabilityConsolidation: QwenCapabilityConsolidationSnapshot;
  activeGuardAdapterTruth: ActiveGuardAdapterTruthSnapshot;
  latestPromotedAdapter?: string;
  latestPromotedAt?: string;
  /** True only when the configured model lane is remote-only and the local adapter lane is historical. */
  localModelLaneHistoricalOnly: boolean;
}): ExternalChannelBindingPlanSnapshot {
  const selectedCleanAdapter = params.qwenCapabilityConsolidation.selectedCleanAdapter;
  const remoteAnswerPath = params.localModelLaneHistoricalOnly;
  const activeTrainingOrEval =
    params.activeProcesses.length > 0 ||
    params.activeHeavyEvalCounts.localBrainEval > 0 ||
    params.activeHeavyEvalCounts.externalLocalBrainEval > 0 ||
    params.activeHeavyEvalCounts.mlx > 0;
  const guardAdapterMismatchReasons = remoteAnswerPath
    ? []
    : params.activeGuardAdapterTruth.activeGuardMismatchReasons;
  const latestPromotedAdapterStillClean = remoteAnswerPath
    ? null
    : params.activeGuardAdapterTruth.latestPromotedAdapterStillClean;
  const remoteAnswerPathMissingProof = [
    activeTrainingOrEval ? "current_training_eval_or_mlx_finished" : undefined,
    "external_channel_source_drift_zero_after_current_answer_path",
    "external_message_channel_gateway_restarted_after_current_answer_path",
    "external_message_channel_status_ok_after_restart",
    "fresh_real_external_inbound_and_outbound_user_visible_observed",
  ].filter((entry): entry is string => Boolean(entry));
  const localAdapterMissingProof = [
    selectedCleanAdapter ? undefined : "selected_clean_adapter",
    activeTrainingOrEval ? "current_training_eval_or_mlx_finished" : undefined,
    guardAdapterMismatchReasons.length > 0 ? "active_guard_uses_selected_clean_adapter" : undefined,
    latestPromotedAdapterStillClean === false
      ? "latest_promotion_audit_matches_selected_clean_adapter"
      : undefined,
    "external_channel_source_drift_zero_after_selected_adapter",
    "external_message_channel_gateway_restarted_after_selected_adapter",
    "external_message_channel_status_ok_after_restart",
    "fresh_real_external_inbound_and_outbound_user_visible_observed",
  ].filter((entry): entry is string => Boolean(entry));
  const missingProof = remoteAnswerPath ? remoteAnswerPathMissingProof : localAdapterMissingProof;
  let status: ExternalChannelBindingPlanSnapshot["status"];
  let action: ExternalChannelBindingPlanSnapshot["action"];
  let legacyStatus: LegacyLiveExternalBrainBindingSnapshot["status"];
  let legacyAction: LegacyLiveExternalBrainBindingSnapshot["action"];
  if (remoteAnswerPath) {
    if (activeTrainingOrEval) {
      status = "deferred_active_training_or_eval";
      action = "wait_for_current_eval_then_route_external_transport_to_current_answer_path";
      legacyStatus = "deferred_active_training_or_eval";
      legacyAction = "wait_for_current_eval_then_route_external_transport_to_current_answer_path";
    } else {
      status = "ready_for_apply";
      action =
        "route_external_transport_to_current_remote_answer_path_and_collect_user_visible_proof";
      legacyStatus = "ready_for_remote_runtime_binding";
      legacyAction =
        "route_external_transport_to_current_remote_answer_path_and_collect_user_visible_proof";
    }
  } else if (!selectedCleanAdapter) {
    status = "blocked_no_selected_clean_adapter";
    action = "produce_clean_selected_adapter_before_external_channel_binding";
    legacyStatus = "blocked_no_selected_clean_adapter";
    legacyAction = "produce_clean_selected_adapter_before_live_binding";
  } else if (activeTrainingOrEval) {
    status = "deferred_active_training_or_eval";
    action = "wait_for_current_eval_then_route_external_transport_to_selected_clean_answer_path";
    legacyStatus = "deferred_active_training_or_eval";
    legacyAction = "wait_for_current_eval_then_bind_live_to_selected_clean_adapter";
  } else if (guardAdapterMismatchReasons.length > 0) {
    status = "deferred_guard_adapter_mismatch";
    action = "wait_for_active_guard_then_restart_with_selected_clean_adapter";
    legacyStatus = "deferred_guard_adapter_mismatch";
    legacyAction = "wait_for_active_guard_then_restart_with_selected_clean_adapter";
  } else if (latestPromotedAdapterStillClean === false) {
    status = "deferred_latest_promotion_stale";
    action = "run_promotion_audit_then_route_external_transport_to_selected_clean_answer_path";
    legacyStatus = "deferred_latest_promotion_stale";
    legacyAction = "run_promotion_audit_then_bind_live_to_selected_clean_adapter";
  } else {
    status = "ready_for_apply";
    action =
      "route_external_transport_to_selected_clean_answer_path_and_collect_user_visible_proof";
    legacyStatus = "ready_for_live_runtime_binding";
    legacyAction =
      "route_external_transport_to_selected_clean_answer_path_and_collect_user_visible_proof";
  }
  return {
    boundary: "local_external_channel_binding_plan_only",
    channel: "external",
    role: "owner_agent_communication_medium",
    objective: "external_receives_current_best_verified_lcx_agent_answer",
    readiness: "external_channel_binding_ready",
    answerPath: remoteAnswerPath ? "remote" : "local_adapter",
    bindingMode: remoteAnswerPath ? "current_remote_answer_path" : "selected_clean_adapter",
    ...(remoteAnswerPath
      ? {}
      : {
          selectedCleanAdapter,
          selectedCleanEval: params.qwenCapabilityConsolidation.selectedCleanEval,
        }),
    activeTrainingOrEval,
    status,
    action,
    missingProof,
    successCondition: remoteAnswerPath
      ? [
          "runtime configuration observes remote-only model selections and no active local adapter lane",
          "no active local-brain-distill-eval, mlx_lm generate, mlx_lm lora, or guard restart window",
          "External transport connector routes to the current remote answer path with zero source drift",
          "external channel status is ok",
          "user-visible-observed remains false until fresh real External inbound/outbound evidence exists",
        ]
      : [
          "selectedCleanAdapter is promotionReady with failedCaseIds=[], parseErrorCaseIds=[], parseRecoveredCaseIds=[]",
          "no active local-brain-distill-eval, mlx_lm generate, mlx_lm lora, or guard restart window",
          "active guard uses selectedCleanAdapter or is restarted from it after idle",
          "External transport connector routes to the selected clean LCX answer path with zero source drift",
          "external channel status is ok",
          "user-visible-observed remains false until fresh real External inbound/outbound evidence exists",
        ],
    statusCommand: "node --import tsx scripts/operator/lcx-external-channel-binding.ts --json",
    bindingPolicy: remoteAnswerPath
      ? "external_transport_may_route_to_current_remote_answer_path_when_local_lane_is_historical"
      : "external_transport_may_only_route_to_selected_clean_answer_path",
    userVisibleProofPolicy:
      "user_visible_observed_requires_fresh_real_external_inbound_and_outbound",
    userVisibleObserved: false,
    legacyLiveCompatibility: {
      liveExternalBrainBinding: "legacy_compatibility_field",
      liveRuntimeUpdated: "legacy_external_channel_bound_equivalent",
      liveUserSeen: "legacy_user_visible_observed_equivalent",
      legacyStatus,
      legacyAction,
    },
    notTouched: [
      "external_channel_sender",
      "provider_config",
      "protected_memory",
      "formal_language_corpus",
    ],
    liveTouched: false,
    providerConfigTouched: false,
    protectedMemoryTouched: false,
  };
}

function applyExternalChannelOwnerSnapshot(params: {
  plan: ExternalChannelBindingPlanSnapshot;
  ownerSnapshot: JsonRecord | undefined;
}): ExternalChannelBindingPlanSnapshot {
  const ownerBinding = recordValue(params.ownerSnapshot?.externalChannelBinding);
  const ownerStatus = stringField(ownerBinding, "status");
  const ownerSelectedCleanAdapter = stringField(ownerBinding, "selectedCleanAdapter");
  const ownerStatusIsRuntimeProof =
    ownerStatus === "channel_runtime_probe_ok_user_visible_pending" ||
    ownerStatus === "channel_runtime_probe_ok_user_visible_observed";
  const remoteAnswerPath = params.plan.answerPath === "remote";
  const ownerMatchesAnswerPath =
    remoteAnswerPath ||
    (params.plan.selectedCleanAdapter !== undefined &&
      ownerSelectedCleanAdapter === params.plan.selectedCleanAdapter);
  if (!ownerStatusIsRuntimeProof || !ownerMatchesAnswerPath || params.plan.activeTrainingOrEval) {
    return params.plan;
  }
  const missingProof = stringArray(ownerBinding?.missingProof);
  const userVisibleObserved = ownerBinding?.userVisibleObserved === true;
  return {
    ...params.plan,
    status: userVisibleObserved
      ? "channel_runtime_probe_ok_user_visible_observed"
      : "channel_runtime_probe_ok_user_visible_pending",
    action: userVisibleObserved
      ? "none_external_channel_user_visible_observed"
      : "keep_waiting_for_real_external_user_visible_proof",
    missingProof,
    userVisibleObserved,
    ownerSnapshotPath: DEFAULT_EXTERNAL_CHANNEL_BINDING_SNAPSHOT_PATH,
    ownerSnapshotGeneratedAt: stringField(params.ownerSnapshot, "generatedAt"),
    ownerSnapshotStatus: ownerStatus,
  };
}

function datasetSummary(event: JsonRecord | undefined): JsonRecord | undefined {
  const result = event?.result;
  if (!result || typeof result !== "object") {
    return undefined;
  }
  return result as JsonRecord;
}

function trainSliceSummary(event: JsonRecord | undefined): JsonRecord | undefined {
  const result = event?.result;
  if (!result || typeof result !== "object") {
    return undefined;
  }
  const record = result as JsonRecord;
  return {
    at: eventTime(event),
    sourceDataDir: record.sourceDataDir,
    outDir: record.outDir,
    policy: record.policy,
    trainingSliceIdentity: record.trainingSliceIdentity,
    counts: record.counts,
    sourceKinds: record.sourceKinds,
    writtenSourceKinds: record.writtenSourceKinds,
    teacherReviewQuality: record.teacherReviewQuality,
    sampleTrust: record.sampleTrust,
    notTouched: record.notTouched,
  };
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

async function readJsonRecord(filePath: string): Promise<JsonRecord | undefined> {
  try {
    const parsed = JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
    return recordValue(parsed);
  } catch {
    return undefined;
  }
}

async function readManifestSnapshot(dirPath: string): Promise<LocalBrainManifestSnapshot> {
  const manifestPath = path.join(dirPath, "manifest.json");
  try {
    const stat = await fs.stat(manifestPath);
    const parsed = JSON.parse(await fs.readFile(manifestPath, "utf8")) as unknown;
    const record = recordValue(parsed);
    if (!record) {
      return {
        path: manifestPath,
        exists: true,
        mtimeMs: stat.mtimeMs,
        readError: "manifest_not_object",
      };
    }
    return {
      path: manifestPath,
      exists: true,
      mtimeMs: stat.mtimeMs,
      counts: recordValue(record.counts),
      sourceKinds: recordValue(record.sourceKinds),
      trainSourceKinds: recordValue(record.trainSourceKinds),
      writtenSourceKinds: recordValue(record.writtenSourceKinds),
      teacherReviewQuality: record.teacherReviewQuality,
      sampleTrust: record.sampleTrust,
      policy: record.policy,
      notTouched: record.notTouched,
    };
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : undefined;
    return {
      path: manifestPath,
      exists: false,
      readError: code ?? (error instanceof Error ? error.message : "manifest_read_failed"),
    };
  }
}

function eventResultOutDir(event: JsonRecord | undefined, fallback: string): string {
  const result = recordValue(event?.result);
  return typeof result?.outDir === "string" && result.outDir.trim() ? result.outDir : fallback;
}

function isManifestNewerThanEvent(manifest: LocalBrainManifestSnapshot, eventAt: string): boolean {
  if (!manifest.exists || typeof manifest.mtimeMs !== "number" || !eventAt) {
    return false;
  }
  const eventMs = Date.parse(eventAt);
  return Number.isFinite(eventMs) && manifest.mtimeMs > eventMs;
}

function hasModuleLearningSourceKinds(sourceKinds: Record<string, unknown> | undefined): boolean {
  return Boolean(
    numberValue(sourceKinds?.module_learning_plan_receipt) ||
    numberValue(sourceKinds?.module_learning_review_receipt),
  );
}

function datasetRuntimeFreshnessSnapshot(params: {
  latestDataset?: JsonRecord;
  latestTrainSlice?: JsonRecord;
  onDiskDataset: LocalBrainManifestSnapshot;
  onDiskTrainSlice: LocalBrainManifestSnapshot;
}): DatasetRuntimeFreshnessSnapshot {
  const latestDatasetEventAt = eventTime(params.latestDataset);
  const latestTrainSliceEventAt = eventTime(params.latestTrainSlice);
  const datasetTrainCount = numberValue(params.onDiskDataset.counts?.train);
  const trainSliceSourceTrainCount = numberValue(params.onDiskTrainSlice.counts?.sourceTrain);
  const datasetHasModuleLearningReceipts = hasModuleLearningSourceKinds(
    params.onDiskDataset.sourceKinds,
  );
  const trainSliceBuiltFromModuleLearningDataset =
    datasetHasModuleLearningReceipts &&
    typeof datasetTrainCount === "number" &&
    datasetTrainCount === trainSliceSourceTrainCount;
  const trainSliceStaleAfterDatasetUpdate =
    params.onDiskDataset.exists &&
    params.onDiskTrainSlice.exists &&
    typeof datasetTrainCount === "number" &&
    typeof trainSliceSourceTrainCount === "number" &&
    datasetTrainCount !== trainSliceSourceTrainCount;
  const onDiskDatasetNewerThanGuardLog = isManifestNewerThanEvent(
    params.onDiskDataset,
    latestDatasetEventAt,
  );
  const onDiskTrainSliceNewerThanGuardLog = isManifestNewerThanEvent(
    params.onDiskTrainSlice,
    latestTrainSliceEventAt,
  );
  return {
    boundary: "local_dataset_runtime_freshness_only",
    latestDatasetEventAt,
    latestTrainSliceEventAt,
    onDiskDatasetNewerThanGuardLog,
    onDiskTrainSliceNewerThanGuardLog,
    trainSliceStaleAfterDatasetUpdate,
    datasetTrainCount,
    trainSliceSourceTrainCount,
    datasetHasModuleLearningReceipts,
    trainSliceBuiltFromModuleLearningDataset,
    action: trainSliceStaleAfterDatasetUpdate
      ? "wait_for_active_training_then_rebuild_train_slice"
      : params.onDiskDataset.exists
        ? "dataset_and_train_slice_current"
        : "rebuild_dataset_and_train_slice_when_idle",
  };
}

async function latestQuotaLogPath(): Promise<string | undefined> {
  const entries = await fs.readdir(DEFAULT_WORKSPACE_LOG_DIR).catch(() => []);
  return entries
    .filter((entry) => /^minimax-quota-brain-saturator-\d{4}-\d{2}-\d{2}\.jsonl$/u.test(entry))
    .map((entry) => path.join(DEFAULT_WORKSPACE_LOG_DIR, entry))
    .toSorted()
    .at(-1);
}

function teacherSnapshotFromEvent(event: JsonRecord): TeacherSnapshot | undefined {
  if (
    event.name !== "minimax_teacher_batch" &&
    event.event !== "failure_curriculum_prompts_selected"
  ) {
    return undefined;
  }
  if (event.event === "failure_curriculum_prompts_selected") {
    return {
      at: eventTime(event),
      event: String(event.event),
      round: typeof event.round === "number" ? event.round : undefined,
      acceptedCandidates: 0,
      failures: 0,
      failureErrors: [],
      providerSkippedPromptIds: [],
      failureFocusPrompts:
        typeof event.failureFocusPrompts === "number" ? event.failureFocusPrompts : undefined,
    };
  }
  const result = event.result;
  const resultRecord = result && typeof result === "object" ? (result as JsonRecord) : {};
  const failures = Array.isArray(resultRecord.failures) ? resultRecord.failures : [];
  return {
    at: eventTime(event),
    event: String(event.event),
    round: typeof event.round === "number" ? event.round : undefined,
    acceptedCandidates:
      typeof resultRecord.acceptedCandidates === "number" ? resultRecord.acceptedCandidates : 0,
    failures: failures.length,
    failureErrors: failures
      .map((failure) =>
        failure && typeof failure === "object" ? (failure as { error?: unknown }).error : undefined,
      )
      .filter((entry): entry is string => typeof entry === "string"),
    providerSkippedPromptIds: asStringArray(resultRecord.providerSkippedPromptIds),
  };
}

function latestTeacherSnapshot(events: JsonRecord[]): TeacherSnapshot | undefined {
  return events
    .map(teacherSnapshotFromEvent)
    .filter((entry): entry is TeacherSnapshot => Boolean(entry))
    .toSorted((left, right) => right.at.localeCompare(left.at))[0];
}

function quotaStatusSnapshotFromEvent(event: JsonRecord): QuotaStatusSnapshot | undefined {
  if (event.event === "quota_saturator_start") {
    const plan = event.plan && typeof event.plan === "object" ? (event.plan as JsonRecord) : {};
    return {
      at: eventTime(event),
      event: String(event.event),
      active: true,
      targetCalls: typeof plan.targetCalls === "number" ? plan.targetCalls : undefined,
    };
  }
  if (event.event === "quota_saturator_complete") {
    return {
      at: eventTime(event),
      event: String(event.event),
      active: false,
      stopReason: typeof event.stopReason === "string" ? event.stopReason : undefined,
      attempted: typeof event.attempted === "number" ? event.attempted : undefined,
      completedRounds:
        typeof event.completedRounds === "number" ? event.completedRounds : undefined,
      finalBatchLimit:
        typeof event.finalBatchLimit === "number" ? event.finalBatchLimit : undefined,
      finalConcurrency:
        typeof event.finalConcurrency === "number" ? event.finalConcurrency : undefined,
    };
  }
  return undefined;
}

function latestQuotaStatusSnapshot(events: JsonRecord[]): QuotaStatusSnapshot | undefined {
  return events
    .map(quotaStatusSnapshotFromEvent)
    .filter((entry): entry is QuotaStatusSnapshot => Boolean(entry))
    .toSorted((left, right) => right.at.localeCompare(left.at))[0];
}

function activeTrainingRole(command: string): ActiveTrainingProcess["role"] {
  if (command.includes("minimax-quota-brain-saturator")) {
    return "saturator";
  }
  if (command.includes("minimax-brain-teacher-batch")) {
    return "teacher_batch";
  }
  if (command.includes("minimax-brain-training-guard")) {
    return "guard";
  }
  if (command.includes("local-brain-distill-eval")) {
    return "local_brain_eval";
  }
  if (command.includes("mlx_lm")) {
    return "mlx";
  }
  return "other";
}

export async function observeActiveTrainingProcesses(
  enabled: boolean,
  probe: () => Promise<{ stdout: string } | undefined> = () =>
    execFileSafely("ps", ["-ax", "-o", "pid=,ppid=,etime=,command="], { maxBuffer: 1024 * 1024 }),
): Promise<ActiveTrainingProcessObservation> {
  if (!enabled) {
    return { status: "skipped", processes: [] };
  }
  let result: { stdout: string } | undefined;
  try {
    result = await probe();
  } catch {
    /* Keep unavailable, including synchronous process-spawn denial. */
  }
  if (!result || !result.stdout.trim()) {
    return { status: "unavailable", processes: [] };
  }
  const lines = result.stdout.split(/\r?\n/u).filter((line) => line.trim());
  if (lines.some((line) => !/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/u.test(line))) {
    return { status: "unavailable", processes: [] };
  }
  const processes = lines.flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/u.exec(line);
    if (!match) {
      return [];
    }
    const pid = Number(match[1]);
    const command = match[4];
    const eligibleTrainingProcess =
      pid !== process.pid &&
      !line.includes("--resolve-current-adapter") &&
      /minimax-brain-training-guard|local-brain-distill-eval|minimax-quota-brain-saturator|minimax-brain-teacher-batch|mlx_lm(?:\s+|\.)(?:generate|lora)(?:\s|$)/u.test(
        command,
      ) &&
      !/\b(?:rg|grep)\s/u.test(command);
    if (!eligibleTrainingProcess) {
      return [];
    }
    return [
      {
        pid,
        ppid: Number(match[2]),
        elapsed: match[3],
        command,
        role: activeTrainingRole(command),
      },
    ];
  });
  return { status: "observed", processes };
}

function activeHeavyEvalSummary(activeProcesses: ActiveTrainingProcess[]) {
  const guardPids = new Set(
    activeProcesses
      .filter((process) => process.role === "guard" && typeof process.pid === "number")
      .map((process) => process.pid as number),
  );
  const localBrainEvalCount = activeProcesses.filter(
    (process) => process.role === "local_brain_eval",
  ).length;
  const externalLocalBrainEvalCount = activeProcesses.filter(
    (process) =>
      process.role === "local_brain_eval" &&
      (typeof process.ppid !== "number" || !guardPids.has(process.ppid)),
  ).length;
  const mlxCount = activeProcesses.filter((process) => process.role === "mlx").length;
  const guardActive = guardPids.size > 0;
  return {
    counts: {
      localBrainEval: localBrainEvalCount,
      externalLocalBrainEval: externalLocalBrainEvalCount,
      mlx: mlxCount,
    },
    overlappingHeavyEval:
      guardActive && (localBrainEvalCount > 1 || mlxCount > 1 || externalLocalBrainEvalCount > 0),
  };
}

export function activeGuardEvolutionCooldownSnapshot(activeProcesses: ActiveTrainingProcess[]) {
  const guards = activeProcesses.filter((process) => process.role === "guard");
  const missingCooldown = guards.filter(
    (process) => !process.command.includes("--evolution-cooldown-minutes"),
  );
  return {
    boundary: "local_active_guard_evolution_cooldown_only",
    activeGuardCount: guards.length,
    activeGuardHasEvolutionCooldown: guards.length > 0 && missingCooldown.length === 0,
    guardsMissingCooldownFlag: missingCooldown.length,
    missingCooldownPids: missingCooldown
      .map((process) => process.pid)
      .filter((pid): pid is number => typeof pid === "number"),
    action:
      missingCooldown.length > 0
        ? "do_not_restart_current_guard_wait_for_next_launchd_start"
        : "cooldown_flag_present_or_no_active_guard",
    reason:
      missingCooldown.length > 0
        ? "active guard was launched before the work-then-evolve cooldown flag; current work should finish naturally"
        : "active guard command already carries the work-then-evolve cooldown flag or no guard is active",
  };
}

function qwenMigrationCandidateCachePath(homeDir = process.env.HOME ?? os.homedir()): string {
  const hfHome = process.env.HF_HOME;
  const hubDir = hfHome
    ? path.join(hfHome, "hub")
    : path.join(homeDir, ".cache", "huggingface", "hub");
  return path.join(hubDir, "models--Qwen--Qwen3-1.7B");
}

async function directorySizeBytes(dirPath: string): Promise<number | undefined> {
  const stats = await fs.stat(dirPath).catch(() => undefined);
  if (!stats?.isDirectory()) {
    return undefined;
  }
  const result = await execFileSafely("du", ["-sk", dirPath]);
  const rawSize = result?.stdout.trim().split(/\s+/u)[0];
  const sizeKb = rawSize ? Number(rawSize) : NaN;
  return Number.isFinite(sizeKb) ? sizeKb * 1024 : undefined;
}

async function machineMemoryBytes(): Promise<number | undefined> {
  const result = await execFileSafely("sysctl", ["-n", "hw.memsize"]);
  const parsed = result ? Number(result.stdout.trim()) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function activeQwenMigrationBlockAction(activeProcesses: ActiveTrainingProcess[]): string {
  const activeRoles = new Set(activeProcesses.map((process) => process.role));
  if (activeRoles.has("local_brain_eval") || activeRoles.has("mlx")) {
    return "wait_for_current_guard_eval_and_mlx_to_finish";
  }
  if (activeRoles.has("teacher_batch") || activeRoles.has("saturator")) {
    return "wait_for_current_teacher_or_sidecar_to_finish";
  }
  if (activeRoles.has("guard")) {
    return "wait_for_current_guard_to_finish";
  }
  return "wait_for_active_training_processes_to_finish";
}

export async function buildQwenBaseModelMigrationPlan(params: {
  activeProcesses: ActiveTrainingProcess[];
  processObservationStatus?: ActiveTrainingProcessObservation["status"];
  activeHeavyEvalCounts: QwenBaseModelMigrationSnapshot["activeHeavyEvalCounts"];
  homeDir?: string;
  machineMemoryBytes?: number;
}): Promise<QwenBaseModelMigrationSnapshot> {
  const candidateCachePath = qwenMigrationCandidateCachePath(params.homeDir);
  const candidateCacheBytes = await directorySizeBytes(candidateCachePath);
  const candidateCached = candidateCacheBytes !== undefined;
  const memoryBytes = params.machineMemoryBytes ?? (await machineMemoryBytes());
  const activeTrainingProcessCount = params.activeProcesses.length;
  const active = activeTrainingProcessCount > 0;
  const memoryTooSmall =
    typeof memoryBytes === "number" && memoryBytes < MIN_QWEN_1_7B_SMOKE_MEMORY_BYTES;
  const decision = active
    ? "blocked_training_active"
    : params.processObservationStatus !== "observed"
      ? "blocked_process_observation"
      : !candidateCached
        ? "candidate_not_cached"
        : memoryTooSmall
          ? "memory_too_small_for_candidate"
          : "ready_for_no_adapter_smoke";
  const allowedNextCommand =
    decision === "ready_for_no_adapter_smoke"
      ? "node --import tsx scripts/operator/local-brain-distill-eval.ts --no-adapter --model Qwen/Qwen3-1.7B --case-id portfolio_mixed_q_t_nvda --summary-only --json --timeout-ms 180000"
      : undefined;
  const action =
    decision === "blocked_training_active"
      ? activeQwenMigrationBlockAction(params.activeProcesses)
      : decision === "blocked_process_observation"
        ? "observe_training_processes_before_any_migration_probe"
        : decision === "candidate_not_cached"
          ? "download_or_preload_candidate_before_any_smoke"
          : decision === "memory_too_small_for_candidate"
            ? "keep_qwen3_0_6b_and_do_not_attempt_candidate"
            : "run_no_adapter_smoke_before_any_lora_training";
  return {
    boundary: "local_qwen_base_model_migration_plan_only",
    currentModel: QWEN_MIGRATION_CURRENT_MODEL,
    candidateModel: QWEN_MIGRATION_CANDIDATE_MODEL,
    candidateCachePath,
    candidateCached,
    candidateCacheBytes,
    machineMemoryBytes: memoryBytes,
    activeTrainingProcessCount,
    activeHeavyEvalCounts: params.activeHeavyEvalCounts,
    decision,
    action,
    allowedNextCommand,
    forbiddenWhileActive: [
      "do_not_start_qwen_1_7b_smoke_while_guard_active",
      "do_not_start_lora_training_while_eval_or_mlx_active",
      "do_not_replace_runtime_adapter_without_promotion_audit",
      "do_not_treat_no_adapter_smoke_as_migration_success",
    ],
    notes: [
      "Qwen3-0.6B adapters cannot be directly reused on Qwen3-1.7B; migrate data, curriculum, evals, and gates, then train a new adapter.",
      "The first safe step is a no-adapter load/inference smoke, not LoRA training.",
      "A successful smoke is local evidence only; runtime stays on the latest-passing clean adapter until a new adapter passes hardened eval and promotion audit.",
    ],
  };
}

function hasOutputContractSignals(
  snapshot: EvalSnapshot | undefined,
  guardFailure?: JsonRecord,
): boolean {
  if ((snapshot?.parseErrorCaseIds.length ?? 0) > 0) {
    return true;
  }
  const haystack = [
    ...(snapshot?.parseErrorCaseIds ?? []),
    ...(snapshot?.parseErrorSamples ?? []),
    typeof guardFailure?.error === "string" ? guardFailure.error : "",
  ].join("\n");
  return /parseError|no JSON object|Unexpected|<think>|finance_framework_|missing .*JSON|JSON at position/iu.test(
    haystack,
  );
}

function reasonText(value: unknown, fallback: string): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined || value === null) {
    return fallback;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return fallback;
  }
}

function evalNonPromotionReason(snapshot: EvalSnapshot): string {
  const reasons = [
    snapshot.failedCaseIds.length > 0 ? `failed=${snapshot.failedCaseIds.join(",")}` : undefined,
    snapshot.parseErrorCaseIds.length > 0
      ? `parseErrors=${snapshot.parseErrorCaseIds.join(",")}`
      : undefined,
    snapshot.parseRecoveredCaseIds.length > 0
      ? `parseRecovered=${snapshot.parseRecoveredCaseIds.join(",")}`
      : undefined,
  ].filter((entry): entry is string => Boolean(entry));
  return `Latest ${snapshot.name} passed ${snapshot.passed}/${snapshot.total}; ${
    reasons.join("; ") || "promotionReady=false without named failed or parse-recovered cases"
  }.`;
}

function buildDecisions(params: {
  activeProcesses: ActiveTrainingProcess[];
  processObservationStatus: ActiveTrainingProcessObservation["status"];
  localModelLaneRelevance: ReturnType<typeof inspectLocalModelLaneRelevance>;
  overlappingHeavyEval: boolean;
  latestGuardStart?: JsonRecord;
  latestGuardFailure?: JsonRecord;
  latestEval?: EvalSnapshot;
  latestEvalTimeout?: EvalTimeoutSnapshot;
  stableEvalTimeoutCountAfterLatestStart?: number;
  latestTeacher?: TeacherSnapshot;
  latestQuotaStatus?: QuotaStatusSnapshot;
  miniMaxTeacherRuntime: MiniMaxTeacherRuntimeSnapshot;
  qwenBaseModelMigration?: QwenBaseModelMigrationSnapshot;
  activeGuardAdapterTruth?: ActiveGuardAdapterTruthSnapshot;
  liveExternalBrainBinding?: LegacyLiveExternalBrainBindingSnapshot;
  externalChannelBinding?: ExternalChannelBindingPlanSnapshot;
  moduleLearningReview?: ModuleLearningReviewSnapshot;
  learningSedimentationBridge?: LearningSedimentationBridgeSnapshot;
  datasetRuntimeFreshness?: DatasetRuntimeFreshnessSnapshot;
  acceptanceFeedback?: CommercialAcceptanceFeedbackReadback;
  guardLogPath: string;
  worktree: string;
}): TrainingDecision[] {
  const decisions: TrainingDecision[] = [];
  const feedback = params.acceptanceFeedback;
  if (feedback && feedback.status !== "not_requested" && feedback.status !== "not_observed") {
    if (feedback.status === "held") {
      decisions.push({
        id: "commercial_acceptance_feedback_held",
        lane: "commercial_acceptance",
        severity: "info",
        action: "review_prior_acceptance_source_before_using_feedback",
        reason: feedback.gaps.join("; "),
        codexRepairEligible: false,
      });
    } else {
      for (const failure of feedback.failures ?? []) {
        decisions.push({
          id: `commercial_acceptance_feedback:${failure.id}`,
          lane: "commercial_acceptance",
          severity: "info",
          action: "review_prior_commercial_acceptance_failure",
          reason: `${failure.status} ${failure.id}: ${failure.reason}; nextAction=${failure.nextAction}`,
          codexRepairEligible: false,
        });
      }
    }
  }
  const active = params.activeProcesses.length > 0;
  const activeGuardEvolutionCooldown = activeGuardEvolutionCooldownSnapshot(params.activeProcesses);
  if (!params.miniMaxTeacherRuntime.enabled) {
    decisions.push({
      id: "training_provider_disabled",
      lane: "training",
      severity: "info",
      action: "do_not_start_disabled_minimax_training",
      reason: params.miniMaxTeacherRuntime.reason,
      codexRepairEligible: false,
    });
  } else if (!active && params.processObservationStatus !== "observed") {
    decisions.push({
      id: "training_process_observation_unknown",
      lane: "training",
      severity: "info",
      action: "observe_training_processes_before_starting_work",
      reason: `Process observation is ${params.processObservationStatus}; an empty process list is not idle proof.`,
      codexRepairEligible: false,
    });
  } else {
    decisions.push({
      id: active ? "training_already_active" : "training_not_active",
      lane: "training",
      severity: "info",
      action: active ? "do_not_start_overlapping_guard" : "start_medium_training_guard",
      reason: active
        ? "A local-brain guard or child process is already active."
        : "No active local-brain training process was detected.",
      codexRepairEligible: false,
      nextCommand: active ? undefined : buildMediumTrainingCommand(params.guardLogPath),
    });
  }

  if (params.overlappingHeavyEval) {
    decisions.push({
      id: "overlapping_heavy_eval_detected",
      lane: "training_guard",
      severity: "P1",
      action: "hold_new_training_and_debug_overlap",
      reason:
        "local-brain-training-plan detected overlapping heavy local-brain eval while the guard is active.",
      codexRepairEligible: false,
    });
  }

  if (activeGuardEvolutionCooldown.guardsMissingCooldownFlag > 0) {
    decisions.push({
      id: "active_guard_missing_evolution_cooldown_flag",
      lane: "training_guard",
      severity: "P3",
      action: "do_not_restart_current_guard_wait_for_next_launchd_start",
      reason:
        "The active guard command lacks --evolution-cooldown-minutes, so this already-running process cannot prove work-then-evolve cooldown. Let it finish naturally; the updated launchd/owner command should add the flag on the next start.",
      codexRepairEligible: false,
    });
  }

  if (params.datasetRuntimeFreshness?.trainSliceStaleAfterDatasetUpdate) {
    decisions.push({
      id: "train_slice_stale_after_dataset_update",
      lane: "training",
      severity: "P3",
      action: "wait_for_idle_then_rebuild_train_slice",
      reason: [
        `onDiskDatasetTrain=${params.datasetRuntimeFreshness.datasetTrainCount ?? "unknown"}`,
        `trainSliceSourceTrain=${
          params.datasetRuntimeFreshness.trainSliceSourceTrainCount ?? "unknown"
        }`,
        params.datasetRuntimeFreshness.datasetHasModuleLearningReceipts
          ? "on-disk dataset includes module-learning receipts"
          : "on-disk dataset does not include module-learning receipts",
      ].join("; "),
      codexRepairEligible: false,
    });
  } else if (params.datasetRuntimeFreshness?.onDiskDatasetNewerThanGuardLog) {
    decisions.push({
      id: "on_disk_dataset_newer_than_guard_log",
      lane: "training",
      severity: "info",
      action: "treat_on_disk_manifest_as_newer_observability_than_guard_snapshot",
      reason:
        "The local dataset manifest is newer than the latest dataset event in the guard log; do not rely only on the guard-log snapshot for current dataset counts.",
      codexRepairEligible: false,
    });
  }

  const activeGuardMismatchReasons =
    params.activeGuardAdapterTruth?.activeGuardMismatchReasons ??
    ((params.activeGuardAdapterTruth?.activeGuardCount ?? 0) > 0
      ? (params.activeGuardAdapterTruth?.mismatchReasons ?? [])
      : []);
  if (activeGuardMismatchReasons.length > 0) {
    decisions.push({
      id: "guard_adapter_mismatch",
      lane: "training",
      severity: "P2",
      action: "wait_for_active_guard_then_restart_with_selected_clean_adapter",
      reason: [
        `Active guard currentAdapter=${params.activeGuardAdapterTruth?.guardCurrentAdapter ?? "unknown"}`,
        `selectedCleanAdapter=${params.activeGuardAdapterTruth?.selectedCleanAdapter ?? "unknown"}`,
        `latestPromotedAdapter=${params.activeGuardAdapterTruth?.latestPromotedAdapter ?? "unknown"}`,
        `mismatch=${activeGuardMismatchReasons.join(",")}`,
      ].join("; "),
      codexRepairEligible: false,
    });
  }
  if ((params.activeGuardAdapterTruth?.stalePromotionReasons ?? []).length > 0) {
    decisions.push({
      id: "latest_promoted_adapter_not_selected_clean",
      lane: "adapter_promotion",
      severity: "P3",
      action: "keep_selected_clean_adapter_and_wait_for_promotion_audit",
      reason: [
        `selectedCleanAdapter=${params.activeGuardAdapterTruth?.selectedCleanAdapter ?? "unknown"}`,
        `latestPromotedAdapter=${params.activeGuardAdapterTruth?.latestPromotedAdapter ?? "unknown"}`,
        `stalePromotion=${params.activeGuardAdapterTruth?.stalePromotionReasons.join(",")}`,
      ].join("; "),
      codexRepairEligible: false,
    });
  }

  if (params.externalChannelBinding || params.liveExternalBrainBinding) {
    const externalChannelBinding = params.externalChannelBinding;
    const legacyBinding = params.liveExternalBrainBinding;
    const externalChannelStatus = externalChannelBinding?.status;
    const externalChannelReadyForApply = externalChannelStatus === "ready_for_apply";
    const externalChannelBound =
      externalChannelStatus === "channel_runtime_probe_ok_user_visible_pending";
    decisions.push({
      id: externalChannelReadyForApply
        ? "external_message_channel_binding_ready"
        : externalChannelBound
          ? "external_message_channel_user_visible_pending"
          : "external_message_channel_binding_deferred",
      lane: "external_channel",
      severity: externalChannelReadyForApply || externalChannelBound ? "info" : "P3",
      action:
        externalChannelBinding?.action ??
        legacyBinding?.action ??
        "wait_for_training_plan_external_channel_ready",
      reason: [
        `status=${externalChannelBinding?.status ?? legacyBinding?.status ?? "unknown"}`,
        `conceptStatus=${legacyBinding?.conceptStatus ?? "canonical_external_channel_owner"}`,
        `selectedCleanAdapter=${
          externalChannelBinding?.selectedCleanAdapter ??
          legacyBinding?.selectedCleanAdapter ??
          "unknown"
        }`,
        `externalChannelMissingProof=${
          (
            externalChannelBinding?.missingProof ??
            legacyBinding?.externalChannelMissingProof ??
            []
          ).join(",") || "none"
        }`,
      ].join("; "),
      codexRepairEligible: false,
      nextCommand: externalChannelReadyForApply
        ? (externalChannelBinding?.statusCommand ?? legacyBinding?.statusCommand)
        : undefined,
    });
  }

  if (params.qwenBaseModelMigration?.decision === "blocked_training_active") {
    decisions.push({
      id: "qwen_base_model_migration_blocked_active_training",
      lane: "qwen_migration",
      severity: "info",
      action: "wait_for_idle_before_qwen_1_7b_smoke",
      reason: `Qwen3-1.7B migration probe is blocked by active local-brain process state; migrationAction=${params.qwenBaseModelMigration.action}.`,
      codexRepairEligible: false,
    });
  } else if (params.qwenBaseModelMigration?.decision === "ready_for_no_adapter_smoke") {
    decisions.push({
      id: "qwen_base_model_migration_smoke_ready",
      lane: "qwen_migration",
      severity: "info",
      action: "run_no_adapter_smoke_before_any_lora_training",
      reason:
        "Qwen3-1.7B candidate is cached and no active local-brain process was detected; run one no-adapter smoke before training.",
      codexRepairEligible: false,
      nextCommand: params.qwenBaseModelMigration.allowedNextCommand,
    });
  }

  const guardStartAt = eventTime(params.latestGuardStart);
  const failedAfterStart =
    eventTime(params.latestGuardFailure) &&
    guardStartAt &&
    eventTime(params.latestGuardFailure) > guardStartAt;
  const latestEvalIsAfterStart =
    Boolean(params.latestEval?.at) && (!guardStartAt || params.latestEval!.at >= guardStartAt);
  if (failedAfterStart) {
    decisions.push({
      id: "guard_failed_after_latest_start",
      lane: "training_guard",
      severity: "P1",
      action: "enter_codex_auto_repair_if_lock_available",
      reason: reasonText(
        params.latestGuardFailure?.error,
        "latest guard_failed is newer than start",
      ),
      codexRepairEligible: true,
      nextCommand: buildRepairLockCommand(params.worktree),
    });
  }

  if (params.latestEval && !latestEvalIsAfterStart) {
    decisions.push({
      id: "eval_pending_after_latest_start",
      lane: "training",
      severity: "info",
      action: "wait_for_current_hardened_eval_before_repairing",
      reason: `Latest eval at ${params.latestEval.at} is older than latest guard_start at ${guardStartAt}.`,
      codexRepairEligible: false,
    });
  }

  const latestTimeoutAfterStart =
    Boolean(params.latestEvalTimeout?.at) &&
    (!guardStartAt || params.latestEvalTimeout!.at > guardStartAt);
  const latestTimeoutBlocksPromotion =
    latestTimeoutAfterStart &&
    Boolean(params.latestEvalTimeout?.at) &&
    (!params.latestEval?.at || params.latestEvalTimeout!.at > params.latestEval.at);
  if (latestTimeoutAfterStart) {
    const count = params.stableEvalTimeoutCountAfterLatestStart ?? 0;
    decisions.push({
      id: "stable_eval_timeout_after_latest_start",
      lane: "training",
      severity: count >= 2 ? "P2" : "P3",
      action: "hold_promotion_and_repair_eval_runtime_or_scope",
      reason: `Latest ${params.latestEvalTimeout!.name} timed out at ${
        params.latestEvalTimeout!.at
      } after latest guard_start${
        count > 0 ? `; stable_hardened_eval timeouts this guard=${count}` : ""
      }.`,
      codexRepairEligible: false,
    });
  }
  const guardAdapterMismatch = activeGuardMismatchReasons.length > 0;

  if (params.latestEval && latestEvalIsAfterStart && !params.latestEval.promotionReady) {
    decisions.push({
      id: "eval_not_promotion_ready",
      lane: "training",
      severity: "P2",
      action: "continue_failure_focus_teacher_and_hold_promotion",
      reason: evalNonPromotionReason(params.latestEval),
      codexRepairEligible: false,
    });
  }

  if (
    hasOutputContractSignals(
      latestEvalIsAfterStart ? params.latestEval : undefined,
      failedAfterStart ? params.latestGuardFailure : undefined,
    )
  ) {
    decisions.push({
      id: "output_contract_or_parser_failure",
      lane: "local_acceptance",
      severity: "P2",
      action: "enter_codex_auto_repair_if_repeated",
      reason:
        "Eval/guard evidence contains JSON, parser, think-block, or invalid module-id output-contract signals.",
      codexRepairEligible: true,
      nextCommand: buildRepairLockCommand(params.worktree),
    });
  }

  const latestTeacherHasQuotaFailure = Boolean(
    params.latestTeacher?.failureErrors.some((error) =>
      /429|rate_limit_error|Token Plan usage limit reached/iu.test(error),
    ),
  );
  if (
    params.latestTeacher &&
    params.latestTeacher.failures > 0 &&
    (params.miniMaxTeacherRuntime.enabled || !latestTeacherHasQuotaFailure)
  ) {
    decisions.push({
      id: "teacher_sample_quality_failure",
      lane: "teacher_quality",
      severity: "P2",
      action: "repair_teacher_filter_or_prompt_if_pattern_repeats",
      reason:
        params.latestTeacher.failureErrors.join("; ") || "Latest teacher batch reported failures.",
      codexRepairEligible: true,
      nextCommand: buildRepairLockCommand(params.worktree),
    });
  }

  if (
    params.latestQuotaStatus?.event === "quota_saturator_complete" &&
    params.latestQuotaStatus.stopReason === "target_calls_reached"
  ) {
    decisions.push({
      id: "teacher_quota_target_reached",
      lane: "teacher_quality",
      severity: "info",
      action: "do_not_treat_minimax_idle_as_provider_failure",
      reason: `MiniMax sidecar completed normally after ${params.latestQuotaStatus.attempted ?? "unknown"} attempted call(s).`,
      codexRepairEligible: false,
    });
  }

  const moduleLearningCounts = params.moduleLearningReview?.counts ?? {};
  const weakModuleLearning =
    typeof moduleLearningCounts.weakModuleLearning === "number"
      ? moduleLearningCounts.weakModuleLearning
      : 0;
  const boundaryViolations =
    typeof moduleLearningCounts.boundaryViolations === "number"
      ? moduleLearningCounts.boundaryViolations
      : 0;
  if (weakModuleLearning > 0 || boundaryViolations > 0) {
    decisions.push({
      id: "module_learning_incomplete_evidence",
      lane: "module_learning",
      severity: "P2",
      action: "complete_module_learning_evidence_before_claiming_absorption",
      reason:
        boundaryViolations > 0
          ? `${boundaryViolations} module-learning receipt(s) violate boundary rules; ${weakModuleLearning} receipt(s) are not eval_absorbed yet.`
          : `${weakModuleLearning} module-learning receipt(s) are not eval_absorbed yet.`,
      codexRepairEligible: boundaryViolations > 0,
      nextCommand: boundaryViolations > 0 ? buildRepairLockCommand(params.worktree) : undefined,
    });
  }
  const bridgeCandidateCount =
    typeof params.learningSedimentationBridge?.candidateCount === "number"
      ? params.learningSedimentationBridge.candidateCount
      : 0;
  const reviewReceiptFiles =
    typeof moduleLearningCounts.receiptFiles === "number" ? moduleLearningCounts.receiptFiles : 0;
  if (reviewReceiptFiles === 0 && bridgeCandidateCount > 0) {
    decisions.push({
      id: "module_learning_bridge_candidates_pending",
      lane: "module_learning",
      severity: "P2",
      action: "write_module_learning_plan_receipts_then_review_absorption_gate",
      reason: `${bridgeCandidateCount} finance-learning apply receipt candidate(s) can enter the module-learning review chain; review is currently empty for today.`,
      codexRepairEligible: false,
    });
  }

  if (
    params.latestEval?.promotionReady &&
    latestEvalIsAfterStart &&
    (latestTimeoutBlocksPromotion || guardAdapterMismatch)
  ) {
    decisions.push({
      id: "promotion_candidate_blocked_by_runtime_truth",
      lane: "promotion_audit",
      severity: latestTimeoutBlocksPromotion || guardAdapterMismatch ? "P2" : "P3",
      action: "wait_for_current_guard_truth_before_promotion_audit",
      reason: [
        latestTimeoutBlocksPromotion
          ? `Latest eval timeout at ${params.latestEvalTimeout?.at} is newer than promotion-ready eval at ${params.latestEval.at}.`
          : undefined,
        guardAdapterMismatch
          ? `Active guard adapter mismatch: ${activeGuardMismatchReasons.join(",")}.`
          : undefined,
      ]
        .filter(Boolean)
        .join(" "),
      codexRepairEligible: false,
    });
  } else if (params.latestEval?.promotionReady && latestEvalIsAfterStart) {
    decisions.push({
      id: "promotion_candidate_ready",
      lane: "promotion_audit",
      severity: "info",
      action: "run_promotion_audit_before_claiming_stable",
      reason: `Latest ${params.latestEval.name} is promotionReady=true.`,
      codexRepairEligible: false,
    });
  }

  return decisions.map((decision) => {
    if (
      params.localModelLaneRelevance.status === "historical_only" &&
      [
        "guard_failed_after_latest_start",
        "output_contract_or_parser_failure",
        "teacher_sample_quality_failure",
      ].includes(decision.id)
    ) {
      return {
        ...decision,
        historicalCodexRepairEligible: decision.codexRepairEligible,
        codexRepairEligible: false,
        relevance: "historical_only" as const,
        nextCommand: undefined,
      };
    }
    if (
      !decision.codexRepairEligible ||
      !decision.nextCommand?.includes("lcx-automation-repair-lock.ts")
    ) {
      return decision;
    }
    const repairContext: TrainingRepairPlanContext = {
      schemaVersion: "lcx_training_repair_context_v1",
      decisionId: decision.id,
      worktree: params.worktree,
      codexRepairEligible: decision.codexRepairEligible,
    };
    return {
      ...decision,
      repairContext,
      nextCommand: buildRepairLockCommand(params.worktree, repairContext),
    };
  });
}

function buildEvolutionAccelerationQueue(params: {
  activeProcesses: ActiveTrainingProcess[];
  processObservationStatus: ActiveTrainingProcessObservation["status"];
  activeHeavyEvalCounts: {
    localBrainEval: number;
    externalLocalBrainEval: number;
    mlx: number;
  };
  decisions: TrainingDecision[];
  qwenCapabilityConsolidation: QwenCapabilityConsolidationSnapshot;
  externalChannelBinding: ExternalChannelBindingPlanSnapshot;
  datasetRuntimeFreshness: DatasetRuntimeFreshnessSnapshot;
  moduleLearningReview: ModuleLearningReviewSnapshot;
  learningSedimentationBridge: LearningSedimentationBridgeSnapshot;
  qwenBaseModelMigration: QwenBaseModelMigrationSnapshot;
}): EvolutionAccelerationQueueSnapshot {
  const activeTrainingOrEval = params.activeProcesses.length > 0;
  const activeHeavyWork =
    activeTrainingOrEval ||
    params.activeHeavyEvalCounts.localBrainEval > 0 ||
    params.activeHeavyEvalCounts.externalLocalBrainEval > 0 ||
    params.activeHeavyEvalCounts.mlx > 0;
  const canStartHeavyWorkNow = !activeHeavyWork && params.processObservationStatus === "observed";
  const decisionIds = new Set(params.decisions.map((decision) => decision.id));
  const steps: EvolutionAccelerationStep[] = [];
  const commonNotTouched = [
    "external_channel_sender",
    "provider_config",
    "protected_memory",
    "formal_language_corpus",
  ];

  const targetedEvalCommand =
    params.qwenCapabilityConsolidation.capabilityHarvest.targetedEvalCommand;
  const targetedEvalCaseIds =
    params.qwenCapabilityConsolidation.capabilityHarvest.targetedEvalFirstCaseIds;
  const nativeRepairCaseIds =
    params.qwenCapabilityConsolidation.capabilityHarvest.nativeRepairCaseIds;
  if (nativeRepairCaseIds.length > 0) {
    steps.push({
      id: "repair_native_contract_before_repeat_eval",
      lane: "training",
      priority: 10,
      status: "blocked_by_missing_proof",
      executionClass: "idle_only_training_data",
      reason: `A newer eval of this adapter still fails native contracts: ${nativeRepairCaseIds.join(",")}. Build and validate a changed candidate before repeating evaluation.`,
      guardCondition:
        "changed training data or adapter and no active training/eval before execution",
      notTouched: commonNotTouched,
    });
  }
  if (targetedEvalCommand && targetedEvalCaseIds.length > 0) {
    steps.push({
      id: "targeted_challenger_eval_first",
      lane: "adapter_promotion",
      priority: 10,
      status: canStartHeavyWorkNow ? "ready_when_idle" : "blocked_by_active_training",
      executionClass: "idle_only_heavy_eval",
      reason:
        "Run only the parseRecovered/failed challenger cases before spending time on a full hardened eval.",
      guardCondition: "no active guard, local-brain-distill-eval, mlx_lm generate, or mlx_lm lora",
      command: targetedEvalCommand,
      blockedByDecisionIds: canStartHeavyWorkNow ? [] : ["training_already_active"],
      notTouched: commonNotTouched,
    });
  }

  if (params.datasetRuntimeFreshness.trainSliceStaleAfterDatasetUpdate) {
    steps.push({
      id: "rebuild_train_slice_after_idle",
      lane: "training",
      priority: 20,
      status: canStartHeavyWorkNow ? "ready_when_idle" : "blocked_by_active_training",
      executionClass: "idle_only_training_data",
      reason:
        "The on-disk dataset has newer module-learning receipts than the current train slice; rebuild the slice before the next training run.",
      guardCondition: "repo clean and no active local-brain guard/eval/MLX process",
      command: "node --import tsx scripts/operator/local-brain-distill-train-slice.ts --json",
      blockedByDecisionIds: canStartHeavyWorkNow ? [] : ["training_already_active"],
      notTouched: commonNotTouched,
    });
  }

  steps.push({
    id: "route_external_transport_to_selected_clean_answer_path",
    lane: "external_channel",
    priority: 25,
    status:
      params.externalChannelBinding.status === "ready_for_apply"
        ? "ready_when_idle"
        : params.externalChannelBinding.status === "channel_runtime_probe_ok_user_visible_observed"
          ? "complete"
          : params.externalChannelBinding.status === "channel_runtime_probe_ok_user_visible_pending"
            ? "blocked_by_missing_proof"
            : params.externalChannelBinding.activeTrainingOrEval
              ? "blocked_by_active_training"
              : "blocked_by_missing_proof",
    executionClass: "idle_only_read_only_audit",
    reason:
      "Make External, as the owner-agent communication medium, route messages to the selected clean LCX answer path after eval/MLX is idle and user-visible proof can be collected.",
    guardCondition:
      "selected clean adapter behind LCX answer path, no active eval/MLX, zero transport connector drift, restarted External transport gateway, then real External user-visible proof",
    command:
      params.externalChannelBinding.status === "channel_runtime_probe_ok_user_visible_pending"
        ? "node --import tsx scripts/operator/lcx-external-channel-status.ts --json --with-probe"
        : params.externalChannelBinding.statusCommand,
    blockedByDecisionIds:
      params.externalChannelBinding.status === "ready_for_apply"
        ? []
        : params.externalChannelBinding.status === "channel_runtime_probe_ok_user_visible_observed"
          ? []
          : params.externalChannelBinding.status === "channel_runtime_probe_ok_user_visible_pending"
            ? ["post_migration_external_canary_missing"]
            : params.externalChannelBinding.activeTrainingOrEval
              ? ["training_already_active", "external_message_channel_binding_deferred"]
              : ["external_message_channel_binding_deferred"],
    notTouched: commonNotTouched,
  });

  const bridgeCandidateCount = numberValue(params.learningSedimentationBridge.candidateCount) ?? 0;
  const reviewCounts = params.moduleLearningReview.counts ?? {};
  const reviewReceiptFiles = numberValue(reviewCounts.receiptFiles) ?? 0;
  const weakModuleLearning = numberValue(reviewCounts.weakModuleLearning) ?? 0;
  const exactMissingProofReceipts = numberValue(reviewCounts.exactMissingProofReceipts) ?? 0;
  if (bridgeCandidateCount > 0 && reviewReceiptFiles === 0) {
    steps.push({
      id: "bridge_module_learning_receipts_now",
      lane: "module_learning",
      priority: 30,
      status: "ready_now",
      executionClass: "workspace_receipt_write",
      reason:
        "Finance-learning apply receipts can enter the module-learning review chain without starting training or eval.",
      guardCondition: "write only normal workspace module-learning receipts and rerun review/gate",
      command:
        "node --import tsx scripts/operator/lcx-learning-sedimentation-bridge.ts --write-plan-receipts --json && node --import tsx scripts/operator/module-learning-pipeline-review.ts --json && node --import tsx scripts/operator/lcx-module-learning-absorption-gate.ts --json",
      blockedByDecisionIds: [],
      notTouched: commonNotTouched,
    });
  } else if (weakModuleLearning > 0 || exactMissingProofReceipts > 0) {
    steps.push({
      id: "close_module_learning_exact_proof_gaps",
      lane: "module_learning",
      priority: 30,
      status: "blocked_by_missing_proof",
      executionClass: "read_only",
      reason:
        "Module-learning receipts are reviewable but not eval_absorbed; use exact proof gaps before claiming absorption.",
      guardCondition:
        "add per-receipt eval/training evidence, fresh adjacent application task, and keep/downrank/discard decision",
      command:
        "node --import tsx scripts/operator/module-learning-pipeline-review.ts --json --no-write && node --import tsx scripts/operator/lcx-module-learning-absorption-gate.ts --json",
      blockedByDecisionIds: decisionIds.has("module_learning_incomplete_evidence")
        ? ["module_learning_incomplete_evidence"]
        : [],
      notTouched: commonNotTouched,
    });
  }

  if (decisionIds.has("promotion_candidate_ready")) {
    steps.push({
      id: "read_only_promotion_audit",
      lane: "adapter_promotion",
      priority: 40,
      status: canStartHeavyWorkNow ? "ready_when_idle" : "blocked_by_active_training",
      executionClass: "idle_only_read_only_audit",
      reason:
        "Promotion-ready eval still needs the read-only promotion audit before any stable/runtime claim changes.",
      guardCondition: "no active local-brain eval/MLX and no guard adapter mismatch",
      command: "node --import tsx scripts/operator/local-brain-promotion-audit.ts --json",
      blockedByDecisionIds: canStartHeavyWorkNow ? [] : ["training_already_active"],
      notTouched: commonNotTouched,
    });
  }

  if (params.qwenBaseModelMigration.decision === "ready_for_no_adapter_smoke") {
    steps.push({
      id: "qwen_1_7b_no_adapter_smoke",
      lane: "qwen_migration",
      priority: 70,
      status: "ready_when_idle",
      executionClass: "idle_only_heavy_eval",
      reason:
        "Only run a no-adapter load/inference smoke before any Qwen 1.7B LoRA work; this is migration evidence, not runtime promotion.",
      guardCondition: "repo clean and no active local-brain guard/eval/MLX process",
      command: params.qwenBaseModelMigration.allowedNextCommand,
      blockedByDecisionIds: [],
      notTouched: commonNotTouched,
    });
  } else if (params.qwenBaseModelMigration.decision === "blocked_training_active") {
    steps.push({
      id: "qwen_1_7b_migration_wait",
      lane: "qwen_migration",
      priority: 70,
      status: "blocked_by_active_training",
      executionClass: "idle_only_heavy_eval",
      reason:
        "Qwen 1.7B migration can speed future learning, but even the smoke must wait for the current local-brain loop to finish.",
      guardCondition: "wait for current guard/eval/MLX to finish",
      blockedByDecisionIds: ["qwen_base_model_migration_blocked_active_training"],
      notTouched: commonNotTouched,
    });
  }

  steps.push({
    id: "keep_clean_champion_runtime",
    lane: "adapter_promotion",
    priority: 90,
    status: "informational",
    executionClass: "read_only",
    reason:
      "Fast evolution still preserves monotonic runtime: keep the clean champion while blocked challengers are harvested into the next unified adapter.",
    guardCondition: "do not serve multiple LoRA adapters or promote parseRecovered candidates",
    blockedByDecisionIds: [],
    notTouched: commonNotTouched,
  });

  if (params.processObservationStatus !== "observed") {
    for (const step of steps) {
      if (
        step.executionClass.startsWith("idle_only_") &&
        step.status !== "informational" &&
        step.status !== "complete"
      ) {
        step.status = "blocked_by_missing_proof";
        step.blockedByDecisionIds = [
          ...new Set([
            ...(step.blockedByDecisionIds ?? []),
            "training_process_observation_unknown",
          ]),
        ];
        step.reason += ` Process observation is ${params.processObservationStatus}; observe idle before execution.`;
        step.command = undefined;
      }
    }
  }
  const sortedSteps = steps.toSorted((left, right) => left.priority - right.priority);
  const readyNowCount = sortedSteps.filter((step) => step.status === "ready_now").length;
  const idleOnlyCount = sortedSteps.filter((step) => step.status === "ready_when_idle").length;
  const blockedCount = sortedSteps.filter((step) =>
    ["blocked_by_active_training", "blocked_by_missing_proof"].includes(step.status),
  ).length;
  const readyNowStep = sortedSteps.find((step) => step.status === "ready_now");
  const nextIdleStep = sortedSteps.find((step) =>
    activeHeavyWork
      ? ["ready_when_idle", "blocked_by_active_training"].includes(step.status)
      : step.status === "ready_when_idle",
  );
  const fastestSafeNextAction =
    readyNowStep?.id ??
    (activeHeavyWork
      ? "wait_for_current_training_eval_then_run_idle_queue"
      : (nextIdleStep?.id ?? "continue_observability_no_acceleration_step"));
  const activeEvalProcesses = params.activeProcesses.filter(
    (process) => process.role === "local_brain_eval",
  );
  const activeMlxProcesses = params.activeProcesses.filter((process) => process.role === "mlx");
  const activeEvalAdapters = [
    ...new Set(
      [...activeEvalProcesses, ...activeMlxProcesses]
        .map((process) => extractAdapterFromCommand(process.command))
        .filter((adapter): adapter is string => Boolean(adapter)),
    ),
  ];
  const latestBlocked = params.qwenCapabilityConsolidation.adapterLadder.latestBlockedChallenger;
  const latestBlockedEval = latestBlocked?.eval;
  const latestBlockedCaseIds = params.qwenCapabilityConsolidation.capabilityHarvest.harvestCaseIds;
  const activeNonIdleProgress: ActiveNonIdleProgressSnapshot = {
    boundary: "local_active_non_idle_progress_only",
    isEmptyWait: false,
    status: activeHeavyWork
      ? latestBlockedCaseIds.length > 0
        ? "blocked_challenger_harvested_and_next_eval_running"
        : "active_eval_in_progress"
      : readyNowStep
        ? "owner_action_ready_now"
        : nextIdleStep
          ? "idle_action_ready"
          : "observability_only",
    activeProcessCount: params.activeProcesses.length,
    activeEvalAdapters,
    activeEvalPids: activeEvalProcesses
      .map((process) => process.pid)
      .filter((pid): pid is number => typeof pid === "number"),
    activeMlxPids: activeMlxProcesses
      .map((process) => process.pid)
      .filter((pid): pid is number => typeof pid === "number"),
    latestBlockedAdapter: latestBlocked?.adapterPath,
    latestBlockedAt: latestBlockedEval?.at,
    latestBlockedCaseIds,
    selectedCleanAdapter: params.qwenCapabilityConsolidation.selectedCleanAdapter,
    selectedCleanPromotionReady:
      params.qwenCapabilityConsolidation.selectedCleanEval?.promotionReady,
    nextIdleAction: readyNowStep?.id ?? nextIdleStep?.id,
    nextIdleCommand: readyNowStep?.command ?? nextIdleStep?.command,
    watchFor: [
      "active_eval_or_mlx_finished",
      "latest_candidate_parse_recovered_or_failed_changed",
      "targeted_eval_cases_become_clean",
      "external_channel_binding_owner_status_ready_for_apply",
    ],
    reason: activeHeavyWork
      ? latestBlockedCaseIds.length > 0
        ? `Latest blocked challenger cases are harvested (${latestBlockedCaseIds.join(",")}); current eval/MLX is still active, so the next command stays queued until idle.`
        : "Current guard/eval/MLX is active; keep observing process progress and run the queued owner step immediately after idle."
      : readyNowStep
        ? `Owner step is ready now: ${readyNowStep.id}.`
        : nextIdleStep
          ? `Idle-only owner step is ready: ${nextIdleStep.id}.`
          : "No acceleration step is currently available; continue observability.",
  };

  return {
    boundary: "local_evolution_acceleration_queue_only",
    objective: "shorten_safe_feedback_loop_without_overlapping_training",
    activeTrainingOrEval,
    canStartHeavyWorkNow,
    activeNonIdleProgress,
    readyNowCount,
    idleOnlyCount,
    blockedCount,
    fastestSafeNextAction,
    steps: sortedSteps,
    notes: [
      "This queue schedules existing owner commands; it does not start training by itself.",
      "Heavy eval, LoRA training, train-slice rebuild, and Qwen migration smoke stay idle-only.",
      "Module-learning receipts can move faster, but application_ready is still not eval_absorbed.",
    ],
  };
}

async function learningSedimentationBridgeSnapshot(
  workspaceDir: string,
): Promise<LearningSedimentationBridgeSnapshot> {
  const result = await buildLearningSedimentationBridge({
    workspaceDir,
    maxCandidates: 8,
    writePlanReceipts: false,
    json: true,
  });
  return {
    ok: result.ok,
    boundary: result.boundary,
    candidateCount: result.candidateCount,
    sourceApplyReceiptFiles: result.sourceApplyReceiptFiles,
    candidates: result.candidates.slice(0, 5),
    nextAction: result.nextAction,
    notPromoted: result.notPromoted,
    liveTouched: result.liveTouched,
    providerConfigTouched: result.providerConfigTouched,
    protectedMemoryTouched: result.protectedMemoryTouched,
  };
}

async function moduleLearningReviewSnapshot(
  workspaceDir: string,
): Promise<ModuleLearningReviewSnapshot> {
  const tool = createModuleLearningPipelineReviewTool({ workspaceDir });
  const result = await tool.execute("local-brain-training-plan-module-learning-review", {
    writeReview: false,
  });
  const details = result.details as ModuleLearningReviewSnapshot;
  return {
    ok: details.ok,
    boundary: details.boundary,
    updated: details.updated,
    counts: details.counts,
    weakModuleLearning: Array.isArray(details.weakModuleLearning)
      ? details.weakModuleLearning.slice(0, 5)
      : [],
    invalidReceipts: Array.isArray(details.invalidReceipts)
      ? details.invalidReceipts.slice(0, 5)
      : [],
    separationContract: details.separationContract,
  };
}

export async function buildLocalBrainTrainingPlan(
  options: CliOptions,
  dependencies: { observeProcesses?: typeof observeActiveTrainingProcesses } = {},
): Promise<JsonRecord> {
  const acceptanceFeedback = await readCommercialAcceptanceFeedback({
    receiptPath: options.acceptanceFeedbackReceipt,
    expectedSha256: options.acceptanceFeedbackSha256,
    currentRunId: options.acceptanceFeedbackCurrentRunId,
  });
  const guardEvents = await readJsonl(options.guardLogPath);
  const quotaLogPath = options.quotaLogPath ?? (await latestQuotaLogPath());
  const quotaEvents = await readJsonl(quotaLogPath);
  const worktree = normalizeWorktree(options.worktree);
  const registeredEvalCaseIds = await readRegisteredEvalCaseIds(worktree);
  const workspaceDir = normalizeWorkspaceDir(options.workspaceDir);
  const activeProcessObservation = await (
    dependencies.observeProcesses ?? observeActiveTrainingProcesses
  )(options.processCheck);
  const activeProcesses = activeProcessObservation.processes;
  const latestGuardEvent = latestEvent(guardEvents, () => true);
  const latestGuardStart = latestEvent(guardEvents, (event) => event.event === "guard_start");
  const latestEvolutionCooldown = latestEvent(
    guardEvents,
    (event) => event.event === "evolution_cooldown",
  );
  const latestGuardFailure = latestEvent(guardEvents, (event) => event.event === "guard_failed");
  const latestDataset = latestEvent(
    guardEvents,
    (event) => event.name === "dataset" && event.event === "step_ok",
  );
  const latestSmoke = latestEvent(
    guardEvents,
    (event) => event.name === "smoke" && event.event === "step_ok",
  );
  const latestTrainSlice = latestEvent(
    guardEvents,
    (event) => event.name === "train_slice" && event.event === "step_ok",
  );
  const onDiskLocalBrainDataset = await readManifestSnapshot(
    eventResultOutDir(latestDataset, DEFAULT_LOCAL_BRAIN_DATA_DIR),
  );
  const onDiskTrainSlice = await readManifestSnapshot(
    eventResultOutDir(latestTrainSlice, DEFAULT_LOCAL_BRAIN_TRAIN_SLICE_DIR),
  );
  const datasetRuntimeFreshness = datasetRuntimeFreshnessSnapshot({
    latestDataset,
    latestTrainSlice,
    onDiskDataset: onDiskLocalBrainDataset,
    onDiskTrainSlice,
  });
  const latestEval = latestEvalSnapshot(guardEvents);
  const latestEvalTimeout = latestEvalTimeoutSnapshot(guardEvents);
  const latestPassingEval = latestPassingEvalSnapshot(guardEvents);
  const latestStableEval = latestEvalSnapshot(
    guardEvents.filter((event) => event.name === "stable_hardened_eval"),
  );
  const latestTrainingSeedEval = latestEvalSnapshot(
    guardEvents.filter((event) => event.name === "training_seed_hardened_eval"),
  );
  const latestCandidateEval = latestEvalSnapshot(
    guardEvents.filter((event) => event.name === "candidate_hardened_eval"),
  );
  const qwenCapabilityConsolidation = qwenCapabilityConsolidationSnapshot({
    events: guardEvents,
    latestPassingEval,
    latestCandidateEval,
    registeredEvalCaseIds,
    targetedEvalReceiptPath: path.join(
      workspaceDir,
      "state",
      "lcx-targeted-challenger-eval-receipt-latest.json",
    ),
    targetedEvalReceipt: await readJsonRecord(
      path.join(workspaceDir, "state", "lcx-targeted-challenger-eval-receipt-latest.json"),
    ),
  });
  const latestPromotion = latestEvent(
    guardEvents,
    (event) => event.event === "adapter_promoted_for_guard_session",
  );
  const latestPromotedAt = eventTime(latestPromotion) || undefined;
  const latestPromotedAdapter =
    typeof latestPromotion?.adapterPath === "string" ? latestPromotion.adapterPath : undefined;
  const activeGuardAdapterTruth = activeGuardAdapterTruthSnapshot({
    activeProcesses,
    latestGuardStart,
    selectedCleanAdapter: qwenCapabilityConsolidation.selectedCleanAdapter,
    latestPromotedAdapter,
    latestPromotedAt,
  });
  const activeHeavyEval = activeHeavyEvalSummary(activeProcesses);
  const activeGuardEvolutionCooldown = activeGuardEvolutionCooldownSnapshot(activeProcesses);
  const runtimeConfiguration = await readRuntimeConfiguration();
  const miniMaxTeacherRuntime = await readMiniMaxTeacherRuntimeSnapshot(runtimeConfiguration);
  const localModelLaneRelevance = inspectLocalModelLaneRelevance({
    configuration: runtimeConfiguration,
    processObservation: activeProcessObservation,
    teacherEnabled: miniMaxTeacherRuntime.enabled,
  });
  const externalChannelBindingOwnerSnapshot = await readJsonRecord(
    DEFAULT_EXTERNAL_CHANNEL_BINDING_SNAPSHOT_PATH,
  );
  const externalChannelBinding = applyExternalChannelOwnerSnapshot({
    ownerSnapshot: externalChannelBindingOwnerSnapshot,
    plan: externalChannelBindingSnapshot({
      activeProcesses,
      activeHeavyEvalCounts: activeHeavyEval.counts,
      qwenCapabilityConsolidation,
      activeGuardAdapterTruth,
      latestPromotedAdapter,
      latestPromotedAt,
      localModelLaneHistoricalOnly: localModelLaneRelevance.status === "historical_only",
    }),
  });
  const liveExternalBrainBinding = legacyLiveExternalBrainBindingSnapshot({
    activeProcesses,
    activeHeavyEvalCounts: activeHeavyEval.counts,
    qwenCapabilityConsolidation,
    activeGuardAdapterTruth,
    latestPromotedAdapter,
    latestPromotedAt,
  });
  const latestTeacher = latestTeacherSnapshot(quotaEvents);
  const latestQuotaStatus = latestQuotaStatusSnapshot(quotaEvents);
  const latestGuardStartAt = eventTime(latestGuardStart);
  const stableEvalTimeoutCountAfterLatestStart = countEvalTimeoutsAfter(
    guardEvents,
    latestGuardStartAt,
    "stable_hardened_eval",
  );
  const moduleLearningReview = await moduleLearningReviewSnapshot(workspaceDir);
  const learningSedimentationBridge = await learningSedimentationBridgeSnapshot(workspaceDir);
  const qwenBaseModelMigration = await buildQwenBaseModelMigrationPlan({
    activeProcesses,
    processObservationStatus: activeProcessObservation.status,
    activeHeavyEvalCounts: activeHeavyEval.counts,
  });
  const decisions = buildDecisions({
    acceptanceFeedback,
    activeProcesses,
    processObservationStatus: activeProcessObservation.status,
    localModelLaneRelevance,
    overlappingHeavyEval: activeHeavyEval.overlappingHeavyEval,
    latestGuardStart,
    latestGuardFailure,
    latestEval,
    latestEvalTimeout,
    stableEvalTimeoutCountAfterLatestStart,
    latestTeacher,
    latestQuotaStatus,
    miniMaxTeacherRuntime,
    qwenBaseModelMigration,
    activeGuardAdapterTruth,
    externalChannelBinding,
    moduleLearningReview,
    learningSedimentationBridge,
    datasetRuntimeFreshness,
    guardLogPath: options.guardLogPath,
    worktree,
  });
  const evolutionAccelerationQueue = buildEvolutionAccelerationQueue({
    activeProcesses,
    processObservationStatus: activeProcessObservation.status,
    activeHeavyEvalCounts: activeHeavyEval.counts,
    decisions,
    qwenCapabilityConsolidation,
    externalChannelBinding,
    datasetRuntimeFreshness,
    moduleLearningReview,
    learningSedimentationBridge,
    qwenBaseModelMigration,
  });
  const repairDecisions = decisions.filter((decision) => decision.codexRepairEligible);
  return {
    ok: true,
    boundary: "local_brain_training_plan_only",
    planVersion: "local_brain_training_plan_v1",
    cwd: worktree,
    workspaceDir,
    guardLogPath: options.guardLogPath,
    quotaLogPath: quotaLogPath ?? "",
    ...(acceptanceFeedback.status !== "not_requested" ? { acceptanceFeedback } : {}),
    activeProcesses,
    activeProcessObservation,
    localModelLaneRelevance,
    activeHeavyEvalCounts: activeHeavyEval.counts,
    overlappingHeavyEval: activeHeavyEval.overlappingHeavyEval,
    latestGuardStartAt,
    latestGuardEvent: latestGuardEvent
      ? {
          at: eventTime(latestGuardEvent),
          event: latestGuardEvent.event,
          name: latestGuardEvent.name,
          round: latestGuardEvent.round,
        }
      : undefined,
    latestEvolutionCooldown: evolutionCooldownSummary(latestEvolutionCooldown),
    evolutionCooldownActive:
      latestGuardEvent?.event === "evolution_cooldown" && activeProcesses.length > 0,
    activeGuardEvolutionCooldown,
    latestDataset: datasetSummary(latestDataset),
    latestTrainSlice: trainSliceSummary(latestTrainSlice),
    onDiskLocalBrainDataset,
    onDiskTrainSlice,
    datasetRuntimeFreshness,
    latestSmokeAt: eventTime(latestSmoke),
    latestEval,
    latestEvalTimeout,
    stableEvalTimeoutCountAfterLatestStart,
    latestPassingEval,
    latestStableEval,
    latestTrainingSeedEval,
    latestCandidateEval,
    qwenCapabilityConsolidation,
    activeGuardAdapterTruth,
    externalChannelBinding,
    liveExternalBrainBinding,
    latestPromotionAt: latestPromotedAt,
    latestPromotedAdapter,
    latestEvalIsCurrentForGuardStart:
      Boolean(latestEval?.at) &&
      (!eventTime(latestGuardStart) || latestEval!.at >= eventTime(latestGuardStart)),
    selectedCleanAdapter: qwenCapabilityConsolidation.selectedCleanAdapter,
    selectedCleanEval: qwenCapabilityConsolidation.selectedCleanEval,
    latestTeacher,
    latestQuotaStatus,
    miniMaxTeacherRuntime,
    qwenBaseModelMigration,
    moduleLearningReview,
    learningSedimentationBridge,
    decisions,
    evolutionAccelerationQueue,
    codexAutoRepair: {
      eligible: repairDecisions.length > 0,
      repairDecisionIds: repairDecisions.map((decision) => decision.id),
      lockCommand: buildRepairLockCommand(
        worktree,
        repairDecisions[0]?.repairContext ?? {
          schemaVersion: "lcx_training_repair_context_v1",
          decisionId: "no_eligible_repair_decision",
          worktree,
          codexRepairEligible: false,
        },
      ),
      allowedScope:
        "local-only local-brain training/eval/teacher/doctor scripts, focused tests, and local-only receipts",
      forbiddenScope:
        "external channel sender, provider config, protected memory, formal language corpus, finance doctrine, secrets, destructive git, broad architecture",
    },
    nextAutomationOrder: [
      "minimax-brain-training-guard",
      "teacher-quality-gate",
      "brain-health-digest",
      "module-learning-pipeline-review",
      "local-brain-promotion-audit",
      "dev-full-loop-acceptance",
      "paper-learning-upgrade-reminder",
    ],
    liveTouched: false,
    providerConfigTouched: false,
    protectedMemoryTouched: false,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parseArgs(process.argv.slice(2));
  const payload = await buildLocalBrainTrainingPlan(options);
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}
