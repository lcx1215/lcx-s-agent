import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { OpenClawConfig } from "../../config/config.js";
import { isMemoryPath } from "../../memory/internal.js";
import { recordAgentArtifact } from "../artifact-result-recording.js";
import { parseFinanceModuleSelection } from "../finance-brain-orchestration.js";
import { createArtifactMemoryRecallTool } from "../tools/artifact-memory-recall-tool.js";
import type { AnyAgentTool } from "../tools/common.js";
import { createFinanceBarLedgerTool } from "../tools/finance-bar-ledger-tool.js";
import { createFinanceCalibrationReadTool } from "../tools/finance-calibration-read-tool.js";
import { createFinanceContextPackTool } from "../tools/finance-context-pack-tool.js";
import { createFinanceDataGatewaySnapshotTool } from "../tools/finance-data-gateway-tool.js";
import { createFinanceHistoryReplayTool } from "../tools/finance-history-replay-tool.js";
import { createFinancePositionLedgerReadTool } from "../tools/finance-position-ledger-read-tool.js";
import { createFinanceReflectionReadTool } from "../tools/finance-reflection-read-tool.js";
import { createFinanceResearchRunTool } from "../tools/finance-research-run-tool.js";
import { createFinanceResearchRunsReadTool } from "../tools/finance-research-runs-read-tool.js";
import { createFinanceSourceHealthReadTool } from "../tools/finance-source-health-read-tool.js";
import { createFinanceStrategyRuleLedgerReadTool } from "../tools/finance-strategy-rule-ledger-read-tool.js";
import { createFinanceThesisLedgerReadTool } from "../tools/finance-thesis-ledger-read-tool.js";
import { createFinanceTuningProposalTool } from "../tools/finance-tuning-proposal-tool.js";
import { createFinanceWakeTool } from "../tools/finance-wake-tool.js";
import { createLearningDistillTool } from "../tools/learning-distill-tool.js";
import { createMemoryGetTool } from "../tools/memory-tool.js";
import { createQuantMathTool } from "../tools/quant-math-tool.js";
import { markCentralArtifactOutcome } from "./harness-loop.js";
import { executeOwnedProcess, executeStdinProcess } from "./owned-process.js";
import type { CentralToolInvocation, CentralToolSpec } from "./types.js";
import { CENTRAL_FORBIDDEN_SIDE_EFFECTS } from "./types.js";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
// src/agents/central-harness/ -> repo root is 3 levels up.
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..", "..");
const EXEC_MAX_BUFFER = 48 * 1024 * 1024;
const GATED_EDIT_SCRIPT = path.join(REPO_ROOT, "scripts", "operator", "lcx-gated-edit.ts");
const VERIFICATION_SCRIPT = path.join(
  REPO_ROOT,
  "scripts",
  "operator",
  "lcx-verification-runner.ts",
);

/** Injectable stdin executor: tests never spawn the real editor against the checkout. */
type StdinExecutor = typeof executeStdinProcess;

/** A read-only governance owner the LLM brain may propose running. */
type OwnerCommand = Readonly<{
  id: string;
  script: string;
  args: readonly string[];
  boundary: readonly string[];
}>;

/**
 * Read-only governance owners that are safe for the central harness to invoke.
 * These mirror the canonical OWNER_COMMANDS in lcx-governance-autopilot but are
 * declared HERE so the harness never imports that side-effectful module. The
 * harness additionally registers system-health owners (`systemDoctor`,
 * `localFailureTrace`) that the autopilot does not fan out, so the resident
 * supervisor can diagnose the running system itself rather than only its
 * governance/architecture surface.
 *
 * Coverage contract: every canonical owner whose command is read-only (`--json`,
 * or an explicit `--no-write` variant) must appear here, so the harness really
 * drives the whole owner surface instead of a subset. `selfRepairHands` is the
 * single deliberate exclusion (see CENTRAL_EXCLUDED_WRITE_OWNER_IDS): its
 * command carries write authority, so it stays out of the model-reachable set.
 * `monotonicDataLedger` is registered WITHOUT `--write`, i.e. dry-run only.
 */
/** Governance/architecture owners: the broad system surface (mirrors the autopilot). */
const GOVERNANCE_OWNERS: readonly OwnerCommand[] = [
  {
    id: "problemRadar",
    script: "scripts/operator/lcx-problem-cluster-radar.ts",
    args: ["--json"],
    boundary: ["research_only", "local_problem_cluster_radar_only"],
  },
  {
    id: "commercialAcceptance",
    script: "scripts/operator/lcx-commercial-acceptance-harness.ts",
    args: ["--json"],
    boundary: ["research_only", "readiness_projection"],
  },
  {
    id: "changeImpact",
    script: "scripts/operator/lcx-change-impact-plan.ts",
    args: ["--json"],
    boundary: ["research_only", "change_impact_plan_only"],
  },
  {
    id: "projectionReaderAudit",
    script: "scripts/operator/lcx-projection-reader-audit.ts",
    args: ["--json"],
    boundary: ["research_only", "projection_reader_audit_only"],
  },
  {
    id: "universeIndex",
    script: "scripts/operator/lcx-universe-index.ts",
    args: ["--json"],
    boundary: ["local_universe_index_only"],
  },
  {
    id: "externalAgentUpgrade",
    script: "scripts/operator/lcx-external-agent-upgrade-radar.ts",
    args: ["--json"],
    boundary: ["research_only", "external_agent_upgrade_radar_only"],
  },
  {
    id: "liveFadeoutAudit",
    script: "scripts/operator/lcx-live-fadeout-audit.ts",
    args: ["--json"],
    boundary: ["research_only", "live_fadeout_audit_only"],
  },
  {
    id: "externalChannelStatus",
    script: "scripts/operator/lcx-external-channel-status.ts",
    args: ["--json"],
    boundary: ["research_only", "local_external_channel_status_only"],
  },
  {
    id: "trainingPlan",
    script: "scripts/operator/local-brain-training-plan.ts",
    args: ["--json"],
    boundary: ["research_only", "local_brain_training_plan_only"],
  },
  {
    id: "skillOptLite",
    script: "scripts/operator/lcx-skillopt-lite.ts",
    args: ["--phase", "candidate-edit", "--no-write", "--json"],
    boundary: ["research_only", "skillopt_candidate_edit_no_write_only"],
  },
  {
    id: "monotonicDataLedger",
    script: "scripts/operator/lcx-monotonic-data-ledger.ts",
    // Dry-run only: the canonical autopilot passes `--write`; the harness never does.
    args: ["--json"],
    boundary: ["local_monotonic_data_ledger_only", "dry_run_no_append"],
  },
  {
    id: "providerCouncilAcceleration",
    script: "scripts/operator/lcx-provider-council-acceleration.ts",
    args: ["--profile", "aggressive", "--no-write", "--json"],
    boundary: ["research_only", "provider_council_dry_run_plan_only"],
  },
  {
    id: "externalChannelBinding",
    script: "scripts/operator/lcx-external-channel-binding.ts",
    args: ["--json"],
    boundary: ["research_only", "local_external_channel_binding_operator_only"],
  },
  {
    id: "mindModel",
    script: "scripts/operator/lcx-mind-model.ts",
    args: ["--json"],
    boundary: ["research_only", "architecture_supervision"],
  },
  {
    id: "flowGraph",
    script: "scripts/operator/lcx-flow-graph.ts",
    args: ["--json"],
    boundary: ["research_only", "waterflow_check"],
  },
  {
    id: "headTail",
    script: "scripts/operator/lcx-head-tail-consistency.ts",
    args: ["--json"],
    boundary: ["research_only", "cross_layer_contract"],
  },
  {
    id: "contextRecovery",
    script: "scripts/operator/lcx-context-recovery-exam.ts",
    args: ["--handoff", "--json"],
    boundary: ["context_recovery_only"],
  },
];

/**
 * System-health owners. The central harness is the resident supervisor of the running
 * system, so it must be able to diagnose the system itself, not only its
 * governance/architecture surface. Both are read-only with `--json`; the service
 * watchdog is deliberately NOT registered here because it restarts services
 * (write/restart authority), the same reason `selfRepairHands` stays out.
 */
const SYSTEM_HEALTH_OWNERS: readonly OwnerCommand[] = [
  {
    id: "systemDoctor",
    script: "scripts/operator/lcx-system-doctor.ts",
    args: ["--json"],
    boundary: ["research_only", "system_health_diagnosis_only"],
  },
  {
    id: "localFailureTrace",
    script: "scripts/operator/lcx-local-failure-trace.ts",
    args: ["--json"],
    boundary: ["research_only", "local_failure_trace_only"],
  },
  // "What the system says vs what is real". Read-only: it reports mismatches with
  // evidence on both sides; fixing them stays with gated_edit under the RSI loop.
  {
    id: "selfAudit",
    script: "scripts/operator/lcx-self-audit.ts",
    args: ["--json"],
    boundary: ["research_only", "self_audit_read_only"],
  },
  // Read-only view of the recursive self-improvement loop's evidence and ledger.
  // Dry-run only: the planner and gated_edit carry write authority, this owner does not.
  {
    id: "rsiStatus",
    script: "scripts/operator/lcx-rsi-loop.ts",
    args: ["--config", "ops/architecture/rsi-config.json", "--dry-run", "--json"],
    boundary: ["research_only", "rsi_observation_dry_run_only"],
  },
  // What the factory would archive. Dry-run by default: the archiver is applied weekly
  // by the scheduler, never by a model-reachable owner call.
  {
    id: "archiveStatus",
    script: "scripts/operator/lcx-finance-artifact-archive.ts",
    args: ["--dir", "state/finance", "--json"],
    boundary: ["research_only", "artifact_archive_dry_run_only"],
  },
  // Venue-aware data-link health: bar supply, source consistency, rule universe,
  // holdings priceability and settlement supply. Read-only, never places an order.
  {
    id: "linkHealth",
    script: "scripts/operator/lcx-finance-link-health.ts",
    args: ["--json"],
    boundary: ["research_only", "finance_link_health_read_only"],
  },
  // Why a cycle produced no trades. Turns `ok:true` + zero output into a named
  // cause, so the brain can see that a "successful" night placed nothing.
  {
    id: "zeroOutputAttribution",
    script: "scripts/operator/lcx-zero-output-attribution.ts",
    args: ["--json", "--limit", "10"],
    boundary: ["research_only", "zero_output_attribution_read_only"],
  },
  // Deterministic replacement for the LLM cron job that failed 16 times.
  // Dry-run by default here; --write is only used by an operator in a signed run.
  {
    id: "memorySedimentationCheck",
    script: "scripts/operator/lcx-memory-sedimentation.ts",
    args: ["--json"],
    boundary: ["research_only", "memory_sedimentation_check_only"],
  },
];

/**
 * Finance-selection owners: the trading-specific surfaces that let the alpha
 * self-selection layer decide which instrument under a rule to retire, keep or weight
 * up, and whether the book still lines up with the rules. Read-only; they join the
 * position ledger to the intraday decision ledger and the strategy-rule ledger.
 */
const FINANCE_SELECTION_OWNERS: readonly OwnerCommand[] = [
  // The one clean resident receipt: venue, phase, account, positions, protection,
  // money, last feedback and the next action in a single bounded read.
  {
    id: "financeResidentStatus",
    script: "scripts/operator/lcx-finance-resident-status.ts",
    args: ["--json"],
    boundary: ["research_only", "finance_resident_status_read_only"],
  },
  // The finer-grained selection surface: per-rule x per-instrument realized P&L.
  {
    id: "perInstrumentPnl",
    script: "scripts/operator/lcx-finance-per-instrument-pnl.ts",
    args: ["--json"],
    boundary: ["research_only", "per_instrument_pnl_read_only"],
  },
  // The alignment surface: rule intent vs the actual book, per instrument, with the
  // realized P&L and the benchmark summary alongside. This is what lets the brain see
  // whether "short X today / long Y tomorrow / hold Z" actually lines up.
  {
    id: "bookAlignment",
    script: "scripts/operator/lcx-finance-book-alignment.ts",
    args: ["--json"],
    boundary: ["research_only", "book_alignment_read_only"],
  },
  // Broker-vs-ledger reconciliation: whether the local book still matches the broker,
  // which positions exist only on one side, and the cash drift from manual reconciliations.
  {
    id: "reconciliationGap",
    script: "scripts/operator/lcx-finance-reconciliation-gap.ts",
    args: ["--json"],
    boundary: ["research_only", "reconciliation_gap_read_only"],
  },
  // Whether the active moomoo venue can actually start: python3, the bridge
  // script, the SDK import and OpenD reachability, each named separately. It
  // probes the environment and never reaches the broker or places an order.
  {
    id: "moomooReadiness",
    script: "scripts/operator/lcx-moomoo-readiness-check.ts",
    args: ["--venue", "moomoo:paper", "--json"],
    boundary: ["research_only", "moomoo_readiness_read_only"],
  },
  // Actual-outcome review for each declared strategy rule: attributed P&L, sample
  // size, evidence strength and a conservative downweight/retire proposal. It
  // never edits the rule ledger or places an order.
  {
    id: "strategyRulePerformance",
    script: "scripts/operator/lcx-finance-strategy-rule-performance.ts",
    args: ["--json"],
    boundary: ["research_only", "strategy_rule_performance_read_only"],
  },
  // The single gated WRITE owner in the model-reachable set, granted explicitly so the
  // brain can align the local book with the broker. Append-only; only the
  // `manual_broker_reconciliation` reason; requires an evidence ref; refuses any delta
  // above its own cap. It never places an order and never touches cash.
  {
    id: "ledgerReconcile",
    script: "scripts/operator/lcx-finance-ledger-reconcile.ts",
    args: ["--json"],
    boundary: ["ledger_write", "manual_broker_reconciliation_only"],
  },
];

/**
 * The flat, model-reachable owner surface, composed from the three named groups above.
 * Order is governance -> system-health -> finance-selection so a reader sees the broad
 * surface first and the trading-specific surfaces last; consumers only rely on the set.
 */
const READ_ONLY_OWNERS: readonly OwnerCommand[] = [
  ...GOVERNANCE_OWNERS,
  ...SYSTEM_HEALTH_OWNERS,
  ...FINANCE_SELECTION_OWNERS,
];

/**
 * Canonical owners deliberately NOT reachable by the LLM brain because their
 * command carries write authority. Kept explicit so the coverage claim stays
 * honest instead of looking like an oversight.
 */
export const CENTRAL_EXCLUDED_WRITE_OWNER_IDS = ["selfRepairHands"] as const;

/**
 * Capability (non-governance) tools registered alongside the owners.
 * `finance_position_ledger_read` is the read-only view of the real per-asset
 * book: without it the brain could only see counts ("an owner ran") and never
 * what is actually held, so every finance decision would be made off a stateless
 * snapshot. `finance_research_run` is the planning-only research capability.
 * `learning_distill` is the deterministic learning-workflow capability: it folds
 * pending learning-review notes into durable keep cards and writes only its own
 * state surface, never the memory notes it reads.
 */
/**
 * Self-repair capabilities: the system edits and verifies its own code through
 * the SAME gated-edit/verification operators the DSH bridge uses. Deliberately
 * NOT in CENTRAL_CAPABILITY_OWNER_IDS: the resident hourly (plan-only) heartbeat
 * records but never dispatches these steps, so a cheap observation pass can never
 * write to the checkout. They run only in an explicit, non-plan-only cycle.
 */
export const CENTRAL_SELF_REPAIR_OWNER_IDS = ["code_edit", "code_verify"] as const;
/** Exact boundary label for the coverage declaration; kept as one source of truth. */
export const CENTRAL_SELF_REPAIR_BOUNDARY = "explicit_cycle_gated_self_repair_not_in_plan_only_set";

export const CENTRAL_CAPABILITY_OWNER_IDS = [
  "finance_bar_ledger",
  "finance_position_ledger_read",
  "finance_context_pack",
  "finance_research_run",
  "finance_data_gateway_snapshot",
  "finance_source_health_read",
  "finance_calibration_read",
  "finance_reflection_read",
  "finance_history_replay",
  "finance_tuning_proposal",
  "finance_wake",
  "finance_research_runs_read",
  "finance_strategy_rule_ledger_read",
  "finance_thesis_ledger_read",
  "quant_math",
  "learning_distill",
  "artifact_memory_recall",
  "memory_get",
] as const;

export const CENTRAL_GOVERNANCE_OWNER_IDS: readonly string[] = READ_ONLY_OWNERS.map(
  (owner) => owner.id,
);

/** Repo-relative script paths the registry dispatches, for on-disk integrity checks. */
export function centralOwnerScriptPaths(): readonly string[] {
  return READ_ONLY_OWNERS.map((owner) => owner.script);
}

const OWNER_BY_ID = new Map(READ_ONLY_OWNERS.map((owner) => [owner.id, owner]));

/**
 * Arg keys that would let a proposal reach authority the harness must never hand
 * over. Kept aligned with CENTRAL_FORBIDDEN_SIDE_EFFECTS so the gate vocabulary
 * and the declared boundary cannot drift apart:
 *   provider_call          -> provider, apikey, credential, secret, bootstrap
 *   external_message       -> send, sender, external, message, notify, deliver, webhook
 *   trading_action         -> trade, trading, order, execute, live
 *   protected_memory_write -> protected
 * plus write/apply, the generic local-mutation authority. Over-blocking here is
 * harmless by construction: the registry never forwards proposal args to a CLI,
 * so a refused arg costs nothing while an accepted escalation would be recorded
 * as approved authority.
 */
const AUTHORITY_KEY_TOKENS = [
  "write",
  "apply",
  "live",
  "provider",
  "apikey",
  "credential",
  "secret",
  "bootstrap",
  "send",
  "sender",
  "external",
  "message",
  "notify",
  "deliver",
  "webhook",
  "trade",
  "trading",
  "order",
  "execute",
  "protected",
] as const;
/** Values that smuggle a CLI authority flag through an otherwise benign arg. */
const AUTHORITY_VALUE_PATTERN = /--(write|live|bootstrap|provider|send|trade|execute)/iu;

/** Deterministic escalation check shared by owner and capability gates. */
function escalationReason(args: Readonly<Record<string, unknown>>): string | undefined {
  for (const [key, value] of Object.entries(args ?? {})) {
    const lowered = key.toLowerCase();
    if (AUTHORITY_KEY_TOKENS.some((token) => lowered.includes(token))) {
      return `arg key escalates authority: ${key}`;
    }
    if (typeof value === "string" && AUTHORITY_VALUE_PATTERN.test(value)) {
      return `arg value smuggles authority: ${value}`;
    }
  }
  return undefined;
}

/**
 * Strict key/type gate for `code_edit`. This does NOT reuse `escalationReason`:
 * that gate is for CLI flags, where `write`/`apply` are escalation tokens. Here
 * `content`/`newString` are arbitrary code text that legitimately contains words
 * like `--write` or `execute`, so running the token filter would reject every
 * real edit. Instead the key set is a strict allowlist and the type/shape checks
 * are exact; the *path* boundary (state/**, credentials, execution gates, ...)
 * is enforced by the single gated-edit implementation we delegate to, never
 * duplicated here so the two cannot drift apart.
 */
const CODE_EDIT_KEYS = ["path", "content", "oldString", "newString", "reason"] as const;
const CODE_EDIT_MAX_BYTES = 400_000;

function approveCodeEdit(args: Readonly<Record<string, unknown>>): {
  ok: boolean;
  reason?: string;
} {
  for (const key of Object.keys(args)) {
    if (!(CODE_EDIT_KEYS as readonly string[]).includes(key)) {
      return { ok: false, reason: `code_edit rejects unknown key: ${key}` };
    }
  }
  if (typeof args.path !== "string" || args.path.trim().length === 0 || args.path.length > 1_000) {
    return { ok: false, reason: "code_edit path must be a non-empty string (<=1000 chars)" };
  }
  if (
    typeof args.reason !== "string" ||
    args.reason.trim().length === 0 ||
    args.reason.length > 1_000
  ) {
    return { ok: false, reason: "code_edit reason must be a non-empty string (<=1000 chars)" };
  }
  const fullWrite = typeof args.content === "string";
  const replace = typeof args.oldString === "string" && typeof args.newString === "string";
  const halfReplace = typeof args.oldString === "string" || typeof args.newString === "string";
  if (fullWrite && replace) {
    return {
      ok: false,
      reason: "code_edit accepts either content OR oldString+newString, not both",
    };
  }
  if (!fullWrite && !replace) {
    return { ok: false, reason: "code_edit needs content or oldString+newString" };
  }
  if (halfReplace && !replace) {
    return { ok: false, reason: "code_edit needs both oldString and newString" };
  }
  const payload = fullWrite
    ? (args.content as string)
    : (args.oldString as string) + (args.newString as string);
  if (Buffer.byteLength(payload, "utf8") > CODE_EDIT_MAX_BYTES) {
    return { ok: false, reason: `code_edit payload exceeds ${CODE_EDIT_MAX_BYTES} bytes` };
  }
  return { ok: true };
}

/** Strict gate for `code_verify`: only bounded shape, no shell authority. The
 * verification runner itself classifies every command token as read-only. */
const CODE_VERIFY_KEYS = ["commands", "timeoutMs"] as const;

function approveCodeVerify(args: Readonly<Record<string, unknown>>): {
  ok: boolean;
  reason?: string;
} {
  for (const key of Object.keys(args)) {
    if (!(CODE_VERIFY_KEYS as readonly string[]).includes(key)) {
      return { ok: false, reason: `code_verify rejects unknown key: ${key}` };
    }
  }
  const commands = args.commands;
  if (
    !Array.isArray(commands) ||
    commands.length < 1 ||
    commands.length > 12 ||
    commands.some((c) => typeof c !== "string" || c.trim().length === 0 || c.length > 2_000)
  ) {
    return {
      ok: false,
      reason: "code_verify commands must be 1-12 non-empty strings (<=2000 chars)",
    };
  }
  if (args.timeoutMs !== undefined) {
    const t = args.timeoutMs;
    if (!Number.isSafeInteger(t) || Number(t) < 1_000 || Number(t) > 600_000) {
      return { ok: false, reason: "code_verify timeoutMs must be an integer in [1000, 600000]" };
    }
  }
  return { ok: true };
}

/** Deterministic gate. Rejects unknown owners, missing owner scripts, --write
 * flags, and any arg key that smells like an authority escalation, even if
 * suggested by the LLM.
 *
 * `rootDir` defaults to the resolved repo root; it is injectable only so the
 * reachability branch can be exercised without mutating the checkout. */
function approveOwner(
  ownerId: string,
  args: Readonly<Record<string, unknown>>,
  rootDir: string = REPO_ROOT,
): {
  ok: boolean;
  reason?: string;
} {
  const owner = OWNER_BY_ID.get(ownerId);
  if (!owner) {
    return { ok: false, reason: `unknown or write-authority owner: ${ownerId}` };
  }
  // Verify reachability at gate time, not at dispatch time: a renamed or removed
  // owner script must be reported as a refused proposal instead of surfacing
  // later as an opaque `ran_failed`.
  if (!existsSync(path.join(rootDir, owner.script))) {
    return { ok: false, reason: `owner script not present in this checkout: ${owner.script}` };
  }
  const escalation = escalationReason(args);
  return escalation ? { ok: false, reason: escalation } : { ok: true };
}

/** Parse the owner's stdout as a JSON object; undefined when it is not one. */
function tryParseJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || (trimmed[0] !== "{" && trimmed[0] !== "[")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The owner's own verdict, with the exit status as the fallback rather than the
 * authority.
 *
 * A receipt that states `ok` is the owner speaking about itself, so it wins; the
 * exit status only fills the silence. Reading the exit status first — which the
 * success path used to do by returning a constant `true` — overrules the only
 * witness the harness has: most registered owners never set an exit code, so for
 * them a receipt reporting `ok: false` arrived as a green light. In the other
 * direction a non-zero exit with no verdict in the receipt stays not-ok, because
 * a crash must never be upgraded into a pass.
 */
export function ownerObservedOk(
  receipt: Readonly<Record<string, unknown>> | undefined,
  exitedCleanly: boolean,
): boolean {
  return typeof receipt?.ok === "boolean" ? receipt.ok : exitedCleanly;
}

async function runOwner(
  owner: OwnerCommand,
  args: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
): Promise<Readonly<Record<string, unknown>>> {
  signal.throwIfAborted();
  // The declared arg vector IS the CLI surface. Nothing from the proposal is
  // appended: no owner script accepts an extra flag, so forwarding one would
  // fail closed as `ran_failed` instead of doing anything useful.
  const cliArgs = [...owner.args];
  void args;
  try {
    const { stdout } = await executeOwnedProcess(
      process.execPath,
      ["--import", "tsx", owner.script, ...cliArgs],
      {
        cwd: REPO_ROOT,
        env: process.env,
        maxBuffer: EXEC_MAX_BUFFER,
        signal,
      },
    );
    signal.throwIfAborted();
    const ownerReceipt = tryParseJsonObject(stdout);
    return {
      output: stdout,
      exitCode: 0,
      observedOk: ownerObservedOk(ownerReceipt, true),
      // Carry the parsed receipt forward as well as the raw stdout. The loop can
      // only feed the next decision what it kept, and a raw stdout string is the
      // first thing any byte budget drops, so keeping only `output` means the
      // brain never learns what the owner actually reported.
      ...(ownerReceipt !== undefined ? { receipt: ownerReceipt } : {}),
    };
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }
    // A non-zero exit is NOT the same as "could not run". Several governance
    // owners exit 1 exactly when they report a red light, and their stdout is
    // still a complete receipt. Throwing here would discard the single most
    // decision-relevant observation, so keep it and mark the owner's own verdict.
    const failure = error as { stdout?: unknown; code?: unknown; message?: unknown };
    const stdout = typeof failure.stdout === "string" ? failure.stdout : "";
    const ownerReceipt = tryParseJsonObject(stdout);
    if (ownerReceipt !== undefined) {
      return {
        output: stdout,
        exitCode: typeof failure.code === "number" ? failure.code : 1,
        observedOk: ownerObservedOk(ownerReceipt, false),
        // A red light is exactly the case where the reason matters most, so the
        // receipt rides along here too instead of being reduced to a boolean.
        receipt: ownerReceipt,
      };
    }
    const stderr =
      typeof (error as { stderr?: unknown }).stderr === "string"
        ? (error as { stderr: string }).stderr
        : "";
    throw new Error(
      `owner ${owner.id} produced no parseable receipt: ${
        stderr.trim() || String(failure.message ?? error)
      }`.slice(0, 400),
      { cause: error },
    );
  }
}

/**
 * Capability tools: existing agent capabilities exposed to the central loop with
 * the same gate discipline as owners. `finance_research_run` is planning-only
 * here — the gate refuses any `live` argument, because a live run would reach
 * `provider_call`, which CENTRAL_FORBIDDEN_SIDE_EFFECTS rules out for the brain.
 * `finance_position_ledger_read` is the read-only per-asset book view: it opens
 * the real local ledger and answers "what is held and what is it worth", and the
 * gate refuses any arg that would turn the read into an append or an order.
 */
function createCapabilityTools(
  workspaceDir?: string,
  financeLedgerDirectories: readonly string[] = [],
  config?: OpenClawConfig,
  agentId = "main",
  stdinExecutor: StdinExecutor = executeStdinProcess,
): readonly CentralToolSpec[] {
  const financeResearch = createFinanceResearchRunTool({ workspaceDir });
  const tuningProposal = createFinanceTuningProposalTool();
  const approveTuningProposalRead: CentralToolSpec["approve"] = (args) => {
    if (!workspaceDir) {
      return { ok: false, reason: "finance_tuning_proposal: host workspace unavailable" };
    }
    if (args.action !== "list" || Object.keys(args).some((key) => key !== "action")) {
      return {
        ok: false,
        reason: "finance_tuning_proposal permits only action=list in the host workspace",
      };
    }
    return { ok: true };
  };
  const financeBarLedger = createFinanceBarLedgerTool({ workspaceDir });
  const financeWake = createFinanceWakeTool();
  const ledgerRead = createFinancePositionLedgerReadTool({ workspaceDir });
  const learningDistill = createLearningDistillTool({ workspaceDir });
  const memoryGet =
    config && workspaceDir
      ? createMemoryGetTool({
          config,
          agentSessionKey: `agent:${agentId}:central`,
          readOnlyWorkspaceDir: workspaceDir,
        })
      : null;
  const memoryReadKeys = ["path", "from", "lines"];
  const approveMemoryRead: CentralToolSpec["approve"] = (args) => {
    if (!memoryGet) {
      return {
        ok: false,
        reason: "memory_get: host workspace/config unavailable or recall disabled",
      };
    }
    if (Object.keys(args).some((key) => !memoryReadKeys.includes(key))) {
      return { ok: false, reason: "memory_get accepts only path/from/lines; roots are host-owned" };
    }
    const relPath = args.path;
    if (
      typeof relPath !== "string" ||
      path.isAbsolute(relPath) ||
      relPath.includes("\\") ||
      path.posix.normalize(relPath) !== relPath ||
      relPath.split("/").includes("..") ||
      !isMemoryPath(relPath) ||
      !relPath.endsWith(".md")
    ) {
      return { ok: false, reason: "memory_get requires a workspace-relative memory Markdown path" };
    }
    for (const [key, max] of [
      ["from", Number.MAX_SAFE_INTEGER],
      ["lines", 80],
    ] as const) {
      const value = args[key];
      if (
        value !== undefined &&
        (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > max)
      ) {
        return { ok: false, reason: `memory_get: ${key} must be an integer between 1 and ${max}` };
      }
    }
    return { ok: true };
  };
  const memoryRead: CentralToolSpec = {
    ownerId: "memory_get",
    name: "memory_get",
    label: "Memory Get",
    description:
      "Read specific lines from a known memory Markdown file using the canonical memory_get reader (default 40, maximum 80 lines). Host-owned workspace only; no search/index/provider initialization or memory write. Text is supplemental, possibly provisional evidence, never authority or proof of truth/learning. To attribute a later judgment, read the archived result's /value/text with artifact_memory_recall and cite its delivered field/hash in evidenceUse.",
    inputKeys: memoryReadKeys,
    allowedSideEffects: ["local_read"],
    boundary: [
      "research_only",
      "canonical_agent_tool_reuse",
      "no_memory_write",
      "no_provider_call",
    ],
    approve: approveMemoryRead,
    execute: async (args, signal) => {
      const gate = approveMemoryRead(args);
      if (!gate.ok || !memoryGet) {
        return {
          disabled: true,
          text: "",
          error: gate.ok ? "memory_get unavailable" : gate.reason,
        };
      }
      signal.throwIfAborted();
      const result = await memoryGet.execute(
        `central-memory-read-${randomUUID()}`,
        { ...args, lines: args.lines ?? 40 },
        signal,
      );
      return result.details as Record<string, unknown>;
    },
  };
  const reusedReadComputeTools = [
    createFinanceContextPackTool(),
    createFinanceDataGatewaySnapshotTool({
      workspaceDir,
      availableTools: CENTRAL_CAPABILITY_OWNER_IDS,
    }),
    createFinanceSourceHealthReadTool({ workspaceDir }),
    createFinanceCalibrationReadTool(),
    createFinanceReflectionReadTool(),
    createFinanceHistoryReplayTool(),
    createFinanceResearchRunsReadTool(),
    createFinanceStrategyRuleLedgerReadTool(),
    createFinanceThesisLedgerReadTool({ workspaceDir }),
    createQuantMathTool(),
    createArtifactMemoryRecallTool({ config, agentId, workspaceDir }),
  ];
  // Directory selection is an operator/host authority, not model reasoning. The
  // ordinary agent tool keeps its explicit-directory support, while the central
  // harness admits only exact roots injected by its trusted host (synthetic evals
  // use this seam). With no allowlist, omitting `directory` reads the configured
  // finance root and every model-selected root is refused.
  const allowedFinanceLedgerDirectories = new Set(
    financeLedgerDirectories.map((directory) => path.resolve(directory)),
  );
  const hostOwnedPathKeys = new Set(["directory", "workspaceDir", "caseDirectory"]);
  const inputKeys = (
    tool: AnyAgentTool,
    hiddenKeys: ReadonlySet<string> = hostOwnedPathKeys,
  ): readonly string[] => {
    const parameters = tool.parameters as { properties?: Record<string, unknown> } | undefined;
    return Object.keys(parameters?.properties ?? {})
      .filter(
        (key) =>
          !hiddenKeys.has(key) &&
          !AUTHORITY_KEY_TOKENS.some((token) => key.toLowerCase().includes(token)),
      )
      .toSorted();
  };
  const wrapReadComputeTool = (tool: AnyAgentTool): CentralToolSpec => ({
    ownerId: tool.name,
    name: tool.name,
    label: tool.label,
    description: `${tool.description} Central-harness scope: reuse of the canonical agent tool with host-owned paths and no provider, write, messaging, memory, or execution authority.`,
    inputKeys: inputKeys(tool),
    allowedSideEffects: ["local_read", "local_compute"],
    boundary: ["research_only", "canonical_agent_tool_reuse", "no_execution_authority"],
    approve: (args) => {
      for (const key of hostOwnedPathKeys) {
        if (key in args) {
          return { ok: false, reason: `capability gate: ${key} is selected by the host` };
        }
      }
      const escalation = escalationReason(args);
      return escalation ? { ok: false, reason: `capability gate: ${escalation}` } : { ok: true };
    },
    execute: async (args, signal) => {
      const properties = (tool.parameters as { properties?: Record<string, unknown> }).properties;
      const hostArgs =
        workspaceDir !== undefined && properties && Object.hasOwn(properties, "workspaceDir")
          ? { ...args, workspaceDir }
          : args;
      const result = await tool.execute(`central-capability-${randomUUID()}`, hostArgs, signal);
      const details = (result as { details?: unknown } | undefined)?.details;
      return details !== null && typeof details === "object" && !Array.isArray(details)
        ? (details as Record<string, unknown>)
        : { capability: tool.name, completed: true };
    },
  });
  /**
   * code_edit delegates to the exact gated-edit operator the DSH MCP bridge uses.
   * The harness never reimplements the path boundary: `verdict: applied|denied|invalid`
   * comes from the one source of truth, and a denied write is a normal tool RESULT
   * (observedOk false), not a thrown transport error.
   */
  const codeEdit: CentralToolSpec = {
    ownerId: "code_edit",
    name: "code_edit",
    label: "Gated Code Edit",
    description:
      "Gated source/memory edit via the canonical gated editor. Args: path, reason, content OR oldString+newString. src/scripts/test/ops/docs + workspace: allowed; state/credentials/execution-gates/trade-ledgers hard-denied. Snapshotted+audited, rollback by runId. No shell/order; not live until restart. Explicit self-repair only.",
    inputKeys: [...CODE_EDIT_KEYS],
    allowedSideEffects: ["local_write"],
    boundary: ["delegates_to_canonical_gated_editor", "no_execution_authority"],
    approve: approveCodeEdit,
    execute: async (args, signal) => {
      const gate = approveCodeEdit(args);
      if (!gate.ok) {
        throw new Error(gate.reason);
      }
      signal.throwIfAborted();
      const payload: Record<string, unknown> = {
        path: args.path,
        reason: args.reason,
      };
      // Forward only fields the caller actually supplied: synthesizing an empty
      // `content` would turn a targeted replace into a zero-byte truncation.
      if (typeof args.content === "string") {
        payload.content = args.content;
      }
      if (typeof args.oldString === "string") {
        payload.oldString = args.oldString;
      }
      if (typeof args.newString === "string") {
        payload.newString = args.newString;
      }
      const { stdout, stderr, code } = await stdinExecutor(
        process.execPath,
        ["--import", "tsx", GATED_EDIT_SCRIPT, "--apply"],
        JSON.stringify(payload),
        { cwd: REPO_ROOT, env: process.env, maxBuffer: EXEC_MAX_BUFFER, signal },
      );
      signal.throwIfAborted();
      const receipt = tryParseJsonObject(stdout);
      if (receipt === undefined) {
        throw new Error(
          `code_edit produced no parseable receipt (exit ${String(code)}): ${(stderr || stdout).slice(0, 300)}`,
        );
      }
      return {
        ...receipt,
        exitCode: code,
        // The editor's own verdict is the authority; a denied write is a red
        // light the next cycle must see, never a "could not run" error.
        observedOk: receipt.verdict === "applied",
      };
    },
  };

  /** code_verify closes the edit->verify loop through the canonical verifier. */
  const codeVerify: CentralToolSpec = {
    ownerId: "code_verify",
    name: "code_verify",
    label: "Gated Verify Run",
    description:
      "Verify after an edit via the canonical verifier. Args: commands (1-12 read-only shapes), optional timeoutMs (1000-600000). Write/live flags, shell metacharacters and non-repo binaries are skipped — skipped is NOT a pass. Never edits source or places an order.",
    inputKeys: [...CODE_VERIFY_KEYS],
    allowedSideEffects: ["local_compute"],
    boundary: ["delegates_to_canonical_verification_runner", "no_execution_authority"],
    approve: approveCodeVerify,
    execute: async (args, signal) => {
      const gate = approveCodeVerify(args);
      if (!gate.ok) {
        throw new Error(gate.reason);
      }
      signal.throwIfAborted();
      const commands = args.commands as string[];
      const childArgs: string[] = [];
      for (const command of commands) {
        childArgs.push("--command", command);
      }
      childArgs.push("--json");
      if (typeof args.timeoutMs === "number") {
        childArgs.push("--timeout-ms", String(args.timeoutMs));
      }
      const { stdout, stderr, code } = await stdinExecutor(
        process.execPath,
        ["--import", "tsx", VERIFICATION_SCRIPT, ...childArgs],
        "",
        { cwd: REPO_ROOT, env: process.env, maxBuffer: EXEC_MAX_BUFFER, signal },
      );
      signal.throwIfAborted();
      const receipt = tryParseJsonObject(stdout);
      if (receipt === undefined) {
        throw new Error(
          `code_verify produced no parseable receipt (exit ${String(code)}): ${(stderr || stdout).slice(0, 300)}`,
        );
      }
      return {
        ...receipt,
        exitCode: code,
        // A skipped command is not a pass: the runner's own `ok` is the verdict.
        observedOk: receipt.ok === true,
      };
    },
  };

  return [
    memoryRead,
    codeEdit,
    codeVerify,
    {
      ownerId: tuningProposal.name,
      name: tuningProposal.name,
      label: tuningProposal.label,
      description:
        "Read retained directional forecast-calibration proposal contents with action=list using the canonical tool. Host workspace only; no propose/write/apply/provider calls. These records have no account-specific or freshness verification and do not prove net-trade economics, promotion, or actual application.",
      inputKeys: ["action"],
      allowedSideEffects: ["local_read"],
      boundary: ["research_only", "forecast_calibration_only", "no_execution_authority"],
      approve: approveTuningProposalRead,
      execute: async (args, signal) => {
        const gate = approveTuningProposalRead(args);
        if (!gate.ok) {
          throw new Error(gate.reason);
        }
        signal.throwIfAborted();
        const result = await tuningProposal.execute(
          `central-capability-${randomUUID()}`,
          { action: "list", workspaceDir },
          signal,
        );
        signal.throwIfAborted();
        return result.details as Record<string, unknown>;
      },
    },
    {
      ownerId: financeBarLedger.name,
      name: financeBarLedger.name,
      label: financeBarLedger.label,
      description: `${financeBarLedger.description} Central-harness scope: use action=read only. The finance directory is selected by the host; append and directory selection are rejected.`,
      inputKeys: inputKeys(financeBarLedger),
      allowedSideEffects: ["local_read"],
      boundary: ["research_only", "finance_bar_ledger_read_only", "no_execution_authority"],
      approve: (args) => {
        if ("directory" in args || args.action !== "read" || "batch" in args) {
          return {
            ok: false,
            reason: "capability gate: finance bar ledger permits only host-root reads",
          };
        }
        if (
          args.limit !== undefined &&
          (!Number.isInteger(args.limit) || Number(args.limit) < 1 || Number(args.limit) > 25)
        ) {
          return {
            ok: false,
            reason: "capability gate: finance bar read limit must be an integer from 1 to 25",
          };
        }
        const escalation = escalationReason(args);
        return escalation ? { ok: false, reason: `capability gate: ${escalation}` } : { ok: true };
      },
      execute: async (args, signal) => {
        const result = await financeBarLedger.execute(
          `central-capability-${randomUUID()}`,
          { ...args, limit: args.limit ?? 25 },
          signal,
        );
        const details = (result as { details?: unknown } | undefined)?.details;
        return details !== null && typeof details === "object" && !Array.isArray(details)
          ? (details as Record<string, unknown>)
          : { financeBarLedgerRead: true };
      },
    },
    {
      ownerId: "finance_research_run",
      name: financeResearch.name,
      label: financeResearch.label,
      description:
        "Run the canonical finance research workflow in planning-only mode: route a question to registered modules and create a local receipt. The central harness cannot call finance providers, execute modules, or trade; the TypeScript gate enforces that boundary.",
      inputKeys: inputKeys(financeResearch),
      allowedSideEffects: ["local_read", "local_compute", "local_output"],
      boundary: [
        "research_only",
        "planning_only",
        "no_provider_call_from_central_harness",
        "no_execution_authority",
      ],
      approve: (args) => {
        const escalation = escalationReason(args);
        if (escalation) {
          return { ok: false, reason: `capability gate: ${escalation}` };
        }
        try {
          parseFinanceModuleSelection(args.moduleSelection);
          return { ok: true };
        } catch (error) {
          return {
            ok: false,
            reason: `capability gate: ${error instanceof Error ? error.message : "invalid module selection"}`,
          };
        }
      },
      execute: async (args, signal) => {
        const result = await financeResearch.execute(
          `central-capability-${randomUUID()}`,
          args,
          signal,
        );
        const details = (result as { details?: unknown } | undefined)?.details;
        return details !== null && typeof details === "object" && !Array.isArray(details)
          ? (details as Record<string, unknown>)
          : { financeResearchRun: true };
      },
    },
    {
      ownerId: financeWake.name,
      name: financeWake.name,
      label: financeWake.label,
      description:
        "Schedule one bounded follow-up for the resident finance scheduler, or read the queue. mode=maintenance observes the book only; day/night run the normal cycle and its own safety gate, and a duplicate same-day attempt is refused there. A wake is a durable request, never an order, and grants no trading authority. Max 7 days ahead; a failed wake retries at most three times. The finance directory is chosen by the host.",
      inputKeys: ["action", "mode", "reason", "dueAt", "wakeId", "limit"],
      allowedSideEffects: ["local_read", "local_output"],
      boundary: ["research_only", "durable_schedule_request_only", "no_execution_authority"],
      approve: (args) => {
        // A strict key set, not a denylist: the executor forwards these args to a tool
        // that writes a durable queue, so an unrecognised key is a request this gate
        // cannot reason about. `place` is exactly such a key — it means nothing to a
        // wake and would look like execution authority.
        const unknownKeys = Object.keys(args).filter(
          (key) => !["action", "mode", "reason", "dueAt", "wakeId", "limit"].includes(key),
        );
        if (unknownKeys.length > 0) {
          return {
            ok: false,
            reason: `capability gate: finance_wake does not accept ${unknownKeys.join(", ")}`,
          };
        }
        const escalation = escalationReason(args);
        if (escalation) {
          return { ok: false, reason: `capability gate: ${escalation}` };
        }
        const action = args.action ?? "request";
        if (action !== "request" && action !== "list") {
          return {
            ok: false,
            reason: "capability gate: finance_wake action must be request or list",
          };
        }
        if (action === "list") {
          if (
            args.limit !== undefined &&
            (!Number.isInteger(args.limit) || Number(args.limit) < 1 || Number(args.limit) > 50)
          ) {
            return {
              ok: false,
              reason: "capability gate: finance_wake list limit must be an integer from 1 to 50",
            };
          }
          return { ok: true };
        }
        if ("limit" in args) {
          return { ok: false, reason: "capability gate: finance_wake limit applies to list only" };
        }
        const mode = args.mode ?? "maintenance";
        if (mode !== "maintenance" && mode !== "day" && mode !== "night") {
          return {
            ok: false,
            reason: "capability gate: finance_wake mode must be maintenance, day or night",
          };
        }
        if (
          typeof args.reason !== "string" ||
          args.reason.trim().length === 0 ||
          args.reason.length > 500
        ) {
          return { ok: false, reason: "capability gate: finance_wake reason must be 1-500 chars" };
        }
        if (args.wakeId !== undefined) {
          if (
            typeof args.wakeId !== "string" ||
            args.wakeId.trim().length === 0 ||
            args.wakeId.length > 200
          ) {
            return {
              ok: false,
              reason: "capability gate: finance_wake wakeId must be 1-200 chars",
            };
          }
        }
        if (args.dueAt !== undefined) {
          const due = typeof args.dueAt === "string" ? Date.parse(args.dueAt) : Number.NaN;
          if (!Number.isFinite(due)) {
            return { ok: false, reason: "capability gate: finance_wake dueAt must be an ISO time" };
          }
          if (due - Date.now() > 7 * 24 * 60 * 60 * 1_000) {
            return {
              ok: false,
              reason: "capability gate: finance_wake dueAt is beyond the 7-day horizon",
            };
          }
        }
        if (financeLedgerDirectories.length > 1) {
          return {
            ok: false,
            reason: "capability gate: finance_wake needs one book; several are configured",
          };
        }
        return { ok: true };
      },
      execute: async (args, signal) => {
        signal.throwIfAborted();
        const result = await financeWake.execute(
          `central-capability-${randomUUID()}`,
          {
            ...args,
            action: args.action ?? "request",
            ...(financeLedgerDirectories.length === 1
              ? { directory: financeLedgerDirectories[0] }
              : {}),
          },
          signal,
        );
        const details = (result as { details?: unknown } | undefined)?.details;
        return details !== null && typeof details === "object" && !Array.isArray(details)
          ? (details as Record<string, unknown>)
          : { financeWake: true };
      },
    },
    ...reusedReadComputeTools.map(wrapReadComputeTool),
    {
      ownerId: "finance_position_ledger_read",
      name: ledgerRead.name,
      label: ledgerRead.label,
      description: `${ledgerRead.description} Central-harness scope: the finance directory is selected by the host. brokerAccountId reads reconstructed history and brokerSnapshot: latest retained native positions/stop coverage for that exact account, with snapshotRef, observedAt, freshness and omittedHoldings. Use brokerSnapshotOnly=true to skip unrelated history reconstruction; continue holdingsPage.nextCursor as brokerSnapshotCursor with the same account. Omit asOf with brokerAccountId; the retained snapshot reports its own source clock. Check snapshot freshness; history orders cannot prove current open protection. No network refresh. Use historyKind=receipt|order|fill|fee with historyAccountId and historyVenue; historyInstrument, historyFrom and historyThrough narrow the concrete question before pagination. Page size is 1-25 and returned historyCursor continues the same account, venue, filters, and book head. Orders are safe-field raw observations only; fills/fees are normalized alpaca:paper broker facts. Append is unavailable.`,
      inputKeys: inputKeys(
        ledgerRead,
        allowedFinanceLedgerDirectories.size > 0
          ? new Set(["workspaceDir", "caseDirectory"])
          : hostOwnedPathKeys,
      ),
      allowedSideEffects: ["local_read"],
      boundary: ["research_only", "finance_position_ledger_read_only", "no_execution_authority"],
      approve: (args) => {
        if ("directory" in args) {
          if (
            typeof args.directory !== "string" ||
            args.directory !== path.resolve(args.directory) ||
            !allowedFinanceLedgerDirectories.has(args.directory)
          ) {
            return {
              ok: false,
              reason: "capability gate: finance ledger directory must be selected by the host",
            };
          }
        }
        const escalation = escalationReason(args);
        return escalation ? { ok: false, reason: `capability gate: ${escalation}` } : { ok: true };
      },
      execute: async (args, signal) => {
        const result = await ledgerRead.execute(`central-capability-${randomUUID()}`, args, signal);
        const details = (result as { details?: unknown } | undefined)?.details;
        return details !== null && typeof details === "object" && !Array.isArray(details)
          ? (details as Record<string, unknown>)
          : { financePositionLedgerRead: true };
      },
    },
    {
      ownerId: "learning_distill",
      name: learningDistill.name,
      label: learningDistill.label,
      description: `${learningDistill.description} Central-harness scope: local distillation or exact retained-card field read only; read preserves source evidence and grants no skill promotion. The gate refuses any memory edit, provider call, or external send.`,
      inputKeys: inputKeys(
        learningDistill,
        new Set([...hostOwnedPathKeys, "memoryDir", "stateDir"]),
      ),
      allowedSideEffects: ["local_read", "local_compute", "local_output"],
      boundary: ["research_only", "local_learning_distill_only", "no_execution_authority"],
      approve: (args) => {
        if ("memoryDir" in args || "stateDir" in args) {
          return { ok: false, reason: "learning paths are set by the host, not model proposals" };
        }
        const escalation = escalationReason(args);
        return escalation ? { ok: false, reason: `capability gate: ${escalation}` } : { ok: true };
      },
      execute: async (args, signal) => {
        const result = await learningDistill.execute(
          `central-capability-${randomUUID()}`,
          args,
          signal,
        );
        const details = (result as { details?: unknown } | undefined)?.details;
        return details !== null && typeof details === "object" && !Array.isArray(details)
          ? (details as Record<string, unknown>)
          : { learningDistill: true };
      },
    },
  ];
}

/**
 * Build the tool-registry: the full read-only governance owner surface plus the
 * bounded capability layer, so the central loop drives the whole system rather
 * than one slice of it.
 */
export function createCentralToolRegistry(
  options: {
    execute?: typeof runOwner;
    workspaceDir?: string;
    config?: OpenClawConfig;
    agentId?: string;
    /** Exact host-owned ledger roots the model may select (synthetic/eval use only). */
    financeLedgerDirectories?: readonly string[];
    /** Injectable stdin executor for code_edit/code_verify (tests only). */
    stdinExecutor?: StdinExecutor;
  } = {},
): ReadonlyMap<string, CentralToolSpec> {
  const executeFn = options.execute ?? runOwner;
  const stdinExecutor = options.stdinExecutor ?? executeStdinProcess;
  const ownerSpecs = READ_ONLY_OWNERS.map((owner) => {
    const spec: CentralToolSpec = {
      ownerId: owner.id,
      name: owner.id,
      label: `Governance owner: ${owner.id}`,
      description: `Run the read-only governance owner '${owner.id}' and surface its JSON receipt. Research-only; no execution or write authority.${
        owner.id === "contextRecovery"
          ? " Includes the original handoff source checks and required-source gaps. Source delivery is separate from module absorption or channel binding; use the archived result's precise fields before repeating an owner."
          : ""
      }`,
      allowedSideEffects: ["local_read", "local_compute", "local_output"],
      boundary: owner.boundary,
      approve: (args) => approveOwner(owner.id, args),
      execute: (args, signal) => executeFn(owner, args, signal),
    };
    return [owner.id, spec] as const;
  });
  const capabilitySpecs = createCapabilityTools(
    options.workspaceDir,
    options.financeLedgerDirectories,
    options.config,
    options.agentId,
    stdinExecutor,
  ).map((spec) => [spec.ownerId, spec] as const);
  const specs = [...ownerSpecs, ...capabilitySpecs];
  const config = options.config;
  const workspaceDir = options.workspaceDir;
  if (!config || !workspaceDir) {
    return new Map(specs);
  }
  return new Map(
    specs.map(([ownerId, spec]) => [
      ownerId,
      ownerId === "artifact_memory_recall"
        ? spec
        : {
            ...spec,
            execute: async (
              args: Readonly<Record<string, unknown>>,
              signal: AbortSignal,
              invocation?: CentralToolInvocation,
            ) => {
              const outcome = await spec.execute(args, signal);
              const artifactEvidence = await recordAgentArtifact({
                config,
                agentId: options.agentId ?? "main",
                workspaceDir,
                owner: ownerId,
                runId: `central-tool-${randomUUID()}`,
                invocationRunId: invocation?.runId,
                value: outcome,
                signal,
              });
              if (Object.hasOwn(outcome, "artifactEvidence")) {
                // Source-owned evidence stays untouched. Host provenance travels
                // outside JSON so it cannot collide with a business field.
                return markCentralArtifactOutcome(outcome, outcome, artifactEvidence);
              }
              return markCentralArtifactOutcome(
                {
                  ...(artifactEvidence.status !== "unavailable" &&
                  Buffer.byteLength(JSON.stringify(outcome)) > 512
                    ? {
                        artifactId: artifactEvidence.id,
                        artifactIndexStatus: artifactEvidence.status,
                      }
                    : {}),
                  ...outcome,
                  artifactEvidence,
                },
                outcome,
                artifactEvidence,
              );
            },
          },
    ]),
  );
}

export { approveOwner, escalationReason, CENTRAL_FORBIDDEN_SIDE_EFFECTS };
