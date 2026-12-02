/**
 * Context-recovery exam: handoff and required-source recovery.
 *
 * Read-only operator surface invoked by the central harness; it carries no execution
 * authority and writes only its own observable surface.
 */
import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { buildWorkspaceSkillSnapshot } from "../../src/agents/skills.ts";
import { resolveSkillAutoCue } from "../../src/auto-reply/reply/skill-autocue.ts";
import { loadConfig } from "../../src/config/config.ts";
import { CONFIG_DIR } from "../../src/utils.ts";
import {
  resolveLocalOperatorLatestPath,
  SELF_REPAIR_HANDS_JSONL_PATH,
  SELF_REPAIR_HANDS_LATEST_PATH,
  SELF_REPAIR_HANDS_MARKDOWN_PATH,
} from "./lcx-local-paths.ts";

const execFileAsync = promisify(execFile);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(SCRIPT_DIR, "..", "..");
const LOCAL_OPERATOR_LATEST = resolveLocalOperatorLatestPath(repoRoot);
const MAX_OPERATOR_STATE_AGE_MS = 3 * 60 * 60 * 1000;
const REQUIRED_RUNTIME_SKILLS = [
  "agent-brain-eval",
  "cli-anything-harvester",
  "lcx-commercial-answer-pipeline-operator",
  "lcx-module-learning-absorption-operator",
  "lcx-promotion-and-adapter-truth-operator",
  "lcx-qwen-training-operator",
  "lcx-workflow-waterflow-auditor",
  "finance-learning-researcher",
  "agent-runtime-drift-auditor",
  "lcx-baseline-hardening",
  "lcx-evolution-loop",
  "l5-regression-batterer",
  "skill-harvester",
] as const;

const REQUIRED_AUTOCUE_PROBES = [
  {
    body: "香港大学 CLI-Anything 可以把本地软件 CLI 化吗，演示一下",
    expectedSkill: "cli-anything-harvester",
  },
  {
    body: "本地智能体真的会用这些skills吗，确保它能用会用真的用了",
    expectedSkill: "agent-brain-eval",
  },
  {
    body: "检查 qwen 训练 guard PID 和最新训练状态",
    expectedSkill: "lcx-qwen-training-operator",
  },
  {
    body: "检查最新 adapter promotion truth 和 parseRecovered 是否阻塞晋级",
    expectedSkill: "lcx-promotion-and-adapter-truth-operator",
  },
  {
    body: "把网上学习到的采访和博客沉淀到模块，确认不是 stored-only",
    expectedSkill: "lcx-module-learning-absorption-operator",
  },
  {
    body: "商用回答流水线要避免模型答案直接当最终答案，并输出 failed reason",
    expectedSkill: "lcx-commercial-answer-pipeline-operator",
  },
  {
    body: "全系统水路和记忆沉淀一起审一遍",
    expectedSkill: "lcx-workflow-waterflow-auditor",
  },
  {
    body: "让系统像精密仪器一样环环相扣，旧快照自动更新，错误自动修复",
    expectedSkill: "lcx-workflow-waterflow-auditor",
  },
  {
    body: "把 Agent Lightning、LongMemEval、LightMem、ClawBench 这些外部 agent 架构巩固融入智能体",
    expectedSkill: "skill-harvester",
  },
  {
    body: "把 SkillOpt v2、真实 runtime battery、trajectory schema、MemX、OpenTelemetry、OWASP Agentic 这些黑科技融入现有智能体准则",
    expectedSkill: "skill-harvester",
  },
  {
    body: "它现在可以不够聪明，但要能容纳未来潜在的新技术和新升级",
    expectedSkill: "skill-harvester",
  },
] as const;

type RecoveryCheck = {
  id: string;
  ok: boolean;
  summary: string;
  evidence?: unknown;
};

type RecoveryWarning = {
  id: string;
  summary: string;
  evidence?: unknown;
};

function usage(): never {
  throw new Error(
    [
      "Usage: node --import tsx scripts/operator/lcx-context-recovery-exam.ts [--json] [--handoff]",
      "",
      "Read-only compressed-context recovery exam. It verifies a future Codex or Claude",
      "window can recover LCX Agent state from durable files instead of chat memory.",
      "",
      "--handoff prints or returns a compact new-window handoff snapshot using the same",
      "context-recovery owner; it is not a separate memory lane.",
    ].join("\n"),
  );
}

function parseArgs(args: string[]) {
  const options = { json: false, handoff: false };
  for (const arg of args) {
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--handoff") {
      options.handoff = true;
    } else if (arg === "--help" || arg === "-h") {
      usage();
    } else {
      usage();
    }
  }
  return options;
}

async function readText(filePath: string): Promise<string> {
  return fs.readFile(filePath, "utf8").catch(() => "");
}

async function readJson(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function includesAll(text: string, terms: readonly string[]): boolean {
  const normalized = text.replace(/\s+/gu, " ").toLowerCase();
  return terms.every((term) => normalized.includes(term.toLowerCase()));
}

function nestedBoolean(value: unknown, key: string): boolean | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  return typeof record[key] === "boolean" ? record[key] : undefined;
}

function numberField(value: unknown, key: string): number | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  return typeof record[key] === "number" ? record[key] : undefined;
}

function decisionIds(value: unknown): string[] {
  if (!value || typeof value !== "object") {
    return [];
  }
  const decisions = (value as Record<string, unknown>).decisions;
  if (!Array.isArray(decisions)) {
    return [];
  }
  return decisions
    .map((decision) => {
      if (!decision || typeof decision !== "object") {
        return undefined;
      }
      const id = (decision as Record<string, unknown>).id;
      return typeof id === "string" ? id : undefined;
    })
    .filter((id): id is string => id !== undefined)
    .toSorted();
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function compactTrainingPlan(value: unknown) {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const latestEval = record.latestEval as Record<string, unknown> | undefined;
  const moduleLearningReview = record.moduleLearningReview as Record<string, unknown> | undefined;
  const liveExternalBrainBinding =
    record.liveExternalBrainBinding &&
    typeof record.liveExternalBrainBinding === "object" &&
    !Array.isArray(record.liveExternalBrainBinding)
      ? (record.liveExternalBrainBinding as Record<string, unknown>)
      : undefined;
  const externalChannelBinding =
    record.externalChannelBinding &&
    typeof record.externalChannelBinding === "object" &&
    !Array.isArray(record.externalChannelBinding)
      ? (record.externalChannelBinding as Record<string, unknown>)
      : undefined;
  const accelerationQueue =
    record.evolutionAccelerationQueue &&
    typeof record.evolutionAccelerationQueue === "object" &&
    !Array.isArray(record.evolutionAccelerationQueue)
      ? (record.evolutionAccelerationQueue as Record<string, unknown>)
      : undefined;
  return {
    ok: record.ok,
    boundary: record.boundary,
    workspaceDir: record.workspaceDir,
    latestGuardStartAt: record.latestGuardStartAt,
    activeProcessCount: Array.isArray(record.activeProcesses) ? record.activeProcesses.length : 0,
    decisionIds: decisionIds(record),
    latestEval: latestEval
      ? {
          name: latestEval.name,
          passed: latestEval.passed,
          total: latestEval.total,
          promotionReady: latestEval.promotionReady,
          parseRecoveredCaseIds: latestEval.parseRecoveredCaseIds,
        }
      : undefined,
    moduleLearningCounts: moduleLearningReview?.counts,
    externalChannelBinding: externalChannelBinding
      ? {
          boundary: externalChannelBinding.boundary,
          status: externalChannelBinding.status,
          action: externalChannelBinding.action,
          selectedCleanAdapter: externalChannelBinding.selectedCleanAdapter,
          missingProof: Array.isArray(externalChannelBinding.missingProof)
            ? externalChannelBinding.missingProof
            : [],
          userVisibleObserved: externalChannelBinding.userVisibleObserved,
        }
      : undefined,
    liveExternalBrainBinding: liveExternalBrainBinding
      ? {
          boundary: liveExternalBrainBinding.boundary,
          status: liveExternalBrainBinding.status,
          action: liveExternalBrainBinding.action,
          selectedCleanAdapter: liveExternalBrainBinding.selectedCleanAdapter,
          missingProof: Array.isArray(liveExternalBrainBinding.missingProof)
            ? liveExternalBrainBinding.missingProof
            : [],
        }
      : undefined,
    evolutionAcceleration: accelerationQueue
      ? {
          boundary: accelerationQueue.boundary,
          activeTrainingOrEval: accelerationQueue.activeTrainingOrEval,
          canStartHeavyWorkNow: accelerationQueue.canStartHeavyWorkNow,
          fastestSafeNextAction: accelerationQueue.fastestSafeNextAction,
          readyNowCount: accelerationQueue.readyNowCount,
          idleOnlyCount: accelerationQueue.idleOnlyCount,
          blockedCount: accelerationQueue.blockedCount,
          stepIds: Array.isArray(accelerationQueue.steps)
            ? accelerationQueue.steps
                .map((step) => {
                  if (!step || typeof step !== "object" || Array.isArray(step)) {
                    return undefined;
                  }
                  const id = (step as Record<string, unknown>).id;
                  return typeof id === "string" ? id : undefined;
                })
                .filter((id): id is string => typeof id === "string")
                .slice(0, 8)
            : [],
        }
      : undefined,
  };
}

function compactOperatorTraining(value: unknown) {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const latestStableEval = record.latestStableEval as Record<string, unknown> | undefined;
  const latestCandidateEval = record.latestCandidateEval as Record<string, unknown> | undefined;
  return {
    active: record.active,
    activeProcessCount: Array.isArray(record.activeProcesses) ? record.activeProcesses.length : 0,
    overlappingHeavyEval: record.overlappingHeavyEval,
    latestGuardStart: record.latestGuardStart,
    latestStableEval: latestStableEval
      ? {
          passed: latestStableEval.passed,
          total: latestStableEval.total,
          promotionReady: latestStableEval.promotionReady,
          adapterPath: latestStableEval.adapterPath,
        }
      : undefined,
    latestCandidateEval: latestCandidateEval
      ? {
          passed: latestCandidateEval.passed,
          total: latestCandidateEval.total,
          promotionReady: latestCandidateEval.promotionReady,
          adapterPath: latestCandidateEval.adapterPath,
        }
      : undefined,
    datasetCounts: record.datasetCounts,
  };
}

function compactCurrentTrainingVolatile(value: unknown) {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const latestEval = record.latestEval as Record<string, unknown> | undefined;
  return {
    activeProcessCount: Array.isArray(record.activeProcesses) ? record.activeProcesses.length : 0,
    latestGuardStart: record.latestGuardStartAt,
    latestEval: latestEval
      ? {
          passed: latestEval.passed,
          total: latestEval.total,
          promotionReady: latestEval.promotionReady,
          adapterPath: latestEval.adapterPath,
        }
      : undefined,
    datasetCounts:
      record.latestDataset && typeof record.latestDataset === "object"
        ? (record.latestDataset as Record<string, unknown>).counts
        : undefined,
  };
}

/**
 * Discriminated runtime-skill status. A single generic failure summary used to make
 * three different situations identical: a required skill genuinely missing, a wrong
 * autocue mapping, and "the snapshot could not be built at all". The third one is not
 * a governance red light — it is an unobserved fact — so it is named separately and
 * never reported as a list of skills that were "missing".
 *
 * The snapshot is a capped, name-deduplicated merge of several roots, and the root that
 * serves the machine-local skills is resolved from CONFIG_DIR, which itself follows the
 * identity/state-dir migration. So "a required skill is absent from the snapshot" has
 * three different causes that used to share one wording: the skill is not installed, the
 * skill is installed but a root moved, or the skill is installed but discovery dropped it.
 * The verdict therefore carries its own provenance — where each required skill came from,
 * what each root contributed, and whether the missing ones are actually on disk. Without
 * that, the same check can flip red and green minutes apart with nothing to tell the two
 * apart, and the honest reading of a red light becomes impossible.
 */
type RequiredSkillPresence = Readonly<{
  name: string;
  /** Present in the merged snapshot (i.e. the agent could actually load it). */
  inSnapshot: boolean;
  /** Where the snapshot got it from; only known when it is present. */
  source?: string;
  baseDir?: string;
  /** On disk under <repoRoot>/skills — a repository-owned contract. */
  onDiskInRepo: boolean;
  /** On disk under CONFIG_DIR/skills — a machine-provided capability. */
  onDiskInManagedRoot: boolean;
}>;

type RuntimeSkillRootSummary = Readonly<{
  source: string;
  count: number;
}>;

type RuntimeSkillManagedRoot = Readonly<{
  /** CONFIG_DIR/skills — the only root that serves the machine-local required skills. */
  dir: string;
  exists: boolean;
  /** Immediate subdirectories that contain a SKILL.md. */
  skillDirCount: number;
  /** How many skills this root actually contributed to the snapshot. */
  resolvedCount: number;
}>;

type RuntimeSkillSnapshot = Readonly<{
  ok: boolean;
  status: "ok" | "missing_skills" | "autocue_mismatch" | "snapshot_build_failed";
  skillCount: number;
  missing: readonly string[];
  /** Installed in the repo skills dir, yet absent from the snapshot. */
  missingRepoOwned: readonly string[];
  /** Installed under the machine-local root, yet absent from the snapshot. */
  missingMachineLocal: readonly string[];
  /** Not found on disk in any root this check inspects. */
  missingNotLocated: readonly string[];
  requiredProvenance: readonly RequiredSkillPresence[];
  roots: readonly RuntimeSkillRootSummary[];
  managedRoot: RuntimeSkillManagedRoot;
  snapshotAt: string;
  wrongCues: readonly Readonly<{ body: string; expectedSkill: string; selectedSkill?: string }>[];
  cueResults: readonly Readonly<{
    body: string;
    expectedSkill: string;
    selectedSkill?: string;
    ok: boolean;
  }>[];
  error?: string;
}>;

function skillInstalledIn(root: string, name: string): boolean {
  try {
    return fsSync.existsSync(path.join(root, "skills", name, "SKILL.md"));
  } catch {
    return false;
  }
}

/** Read the machine-local root even when the snapshot never loaded. */
function readManagedSkillRoot(): RuntimeSkillManagedRoot {
  const dir = path.join(CONFIG_DIR, "skills");
  try {
    // Count by SKILL.md presence rather than by `Dirent.isDirectory()`: the entries here
    // are commonly symlinks, and a type filter would report an installed root as empty.
    const skillDirCount = fsSync
      .readdirSync(dir)
      .filter((name) => fsSync.existsSync(path.join(dir, name, "SKILL.md"))).length;
    return { dir, exists: true, skillDirCount, resolvedCount: 0 };
  } catch {
    return { dir, exists: false, skillDirCount: 0, resolvedCount: 0 };
  }
}

function currentRuntimeSkillSnapshot(): RuntimeSkillSnapshot {
  const snapshotAt = new Date().toISOString();
  const managedRootBase = readManagedSkillRoot();
  try {
    const snapshot = buildWorkspaceSkillSnapshot(repoRoot, {
      config: loadConfig(),
    });
    const availableSkillNames = snapshot.skills.map((entry) => entry.name);
    // `resolvedSkills` keeps the provenance that the merged `skills` list drops.
    const resolved = (snapshot.resolvedSkills ?? []) as unknown as readonly {
      name?: string;
      source?: string;
      baseDir?: string;
    }[];
    const provenanceByName = new Map<string, { source?: string; baseDir?: string }>();
    const sourceCounts = new Map<string, number>();
    for (const entry of resolved) {
      if (typeof entry.name === "string") {
        provenanceByName.set(entry.name, { source: entry.source, baseDir: entry.baseDir });
      }
      const key = entry.source ?? "(unknown)";
      sourceCounts.set(key, (sourceCounts.get(key) ?? 0) + 1);
    }
    const roots = [...sourceCounts.entries()]
      .map(([source, count]) => ({ source, count }))
      .toSorted((a, b) => a.source.localeCompare(b.source));

    const requiredProvenance: RequiredSkillPresence[] = REQUIRED_RUNTIME_SKILLS.map((name) => {
      const hit = provenanceByName.get(name);
      return {
        name,
        inSnapshot: availableSkillNames.includes(name),
        source: hit?.source,
        baseDir: hit?.baseDir,
        onDiskInRepo: skillInstalledIn(repoRoot, name),
        onDiskInManagedRoot: skillInstalledIn(CONFIG_DIR, name),
      };
    });
    const missing = requiredProvenance.filter((entry) => !entry.inSnapshot).map((e) => e.name);
    // Separate "the agent cannot load it" from "the file is not there". A root that moved,
    // or a discovery cap, produces the first without the second, and only the second is an
    // installation gap. Collapsing them is what made an earlier red light unactionable.
    const missingRepoOwned = requiredProvenance
      .filter((entry) => !entry.inSnapshot && entry.onDiskInRepo)
      .map((entry) => entry.name);
    const missingMachineLocal = requiredProvenance
      .filter((entry) => !entry.inSnapshot && !entry.onDiskInRepo && entry.onDiskInManagedRoot)
      .map((entry) => entry.name);
    const missingNotLocated = requiredProvenance
      .filter((entry) => !entry.inSnapshot && !entry.onDiskInRepo && !entry.onDiskInManagedRoot)
      .map((entry) => entry.name);

    const cueResults = REQUIRED_AUTOCUE_PROBES.map((probe) => {
      const cue = resolveSkillAutoCue({
        body: probe.body,
        availableSkillNames,
      });
      return {
        body: probe.body,
        expectedSkill: probe.expectedSkill,
        selectedSkill: cue?.skillName,
        ok: cue?.skillName === probe.expectedSkill,
      };
    });
    const wrongCues = cueResults
      .filter((entry) => !entry.ok)
      .map(({ body, expectedSkill, selectedSkill }) => ({ body, expectedSkill, selectedSkill }));
    return {
      ok: missing.length === 0 && wrongCues.length === 0,
      status:
        missing.length > 0 ? "missing_skills" : wrongCues.length > 0 ? "autocue_mismatch" : "ok",
      skillCount: availableSkillNames.length,
      missing,
      missingRepoOwned,
      missingMachineLocal,
      missingNotLocated,
      requiredProvenance,
      roots,
      managedRoot: {
        ...managedRootBase,
        resolvedCount: sourceCounts.get("openclaw-managed") ?? 0,
      },
      snapshotAt,
      wrongCues,
      cueResults,
    };
  } catch (error) {
    // `missing` stays empty on purpose: the snapshot never loaded, so no skill was
    // observed to be absent. Claiming the full required list here would fabricate an
    // observation and make an environment failure look like a governance failure.
    // The managed root is still read, because "the snapshot failed to build" and "the
    // machine-local skills are not installed" are different facts.
    return {
      ok: false,
      status: "snapshot_build_failed",
      skillCount: 0,
      missing: [],
      missingRepoOwned: [],
      missingMachineLocal: [],
      missingNotLocated: [],
      requiredProvenance: [],
      roots: [],
      managedRoot: managedRootBase,
      snapshotAt,
      wrongCues: [],
      cueResults: [],
      error: String(error),
    };
  }
}

/** Name the actual cause in the summary, because only the summary reaches the surface. */
function runtimeSkillSummary(snapshot: RuntimeSkillSnapshot): string {
  if (snapshot.status === "snapshot_build_failed") {
    return `local runtime skill snapshot could not be built, so skill availability is unobserved (not a missing-skill finding): ${
      snapshot.error ?? "unknown error"
    }`;
  }
  if (snapshot.status === "missing_skills") {
    const clauses: string[] = [];
    if (snapshot.missingMachineLocal.length > 0) {
      clauses.push(
        `installed under ${snapshot.managedRoot.dir} but not merged into the snapshot, which is a discovery or root-resolution gap rather than a missing installation: ${snapshot.missingMachineLocal.join(", ")}`,
      );
    }
    if (snapshot.missingRepoOwned.length > 0) {
      clauses.push(
        `installed under the repository skills dir but not merged into the snapshot: ${snapshot.missingRepoOwned.join(", ")}`,
      );
    }
    if (snapshot.missingNotLocated.length > 0) {
      clauses.push(
        `not found on disk in the roots this check inspects: ${snapshot.missingNotLocated.join(", ")}`,
      );
    }
    const managedRoot = `managedRoot=${snapshot.managedRoot.dir} exists=${snapshot.managedRoot.exists} skillDirs=${snapshot.managedRoot.skillDirCount} merged=${snapshot.managedRoot.resolvedCount}`;
    const roots = snapshot.roots.map((root) => `${root.source}=${root.count}`).join(" ");
    return `local runtime skill snapshot is missing required LCX operator skills — ${clauses.join(
      "; ",
    )} [${managedRoot}; roots: ${roots || "none"}; snapshotAt=${snapshot.snapshotAt}]`;
  }
  if (snapshot.status === "autocue_mismatch") {
    return `LCX operator autocue mapping is wrong for: ${snapshot.wrongCues
      .map(
        (cue) =>
          `${JSON.stringify(cue.body)} selected ${cue.selectedSkill ?? "nothing"} instead of ${cue.expectedSkill}`,
      )
      .join("; ")}`;
  }
  return "local runtime skill snapshot includes the core LCX operator skills and deterministic natural-language autocues";
}

function operatorTrainingVolatileMatches(
  operatorSnapshot: ReturnType<typeof compactOperatorTraining>,
  currentSnapshot: ReturnType<typeof compactCurrentTrainingVolatile>,
): boolean {
  if (!operatorSnapshot || !currentSnapshot) {
    return true;
  }
  const operatorActive = operatorSnapshot.active === true;
  const currentActive = (currentSnapshot.activeProcessCount ?? 0) > 0;
  // The operator digest is a compressed recovery artifact, not the owner for volatile
  // eval progress. Treat training-plan as the realtime owner and only warn here when
  // stable operational fields drift.
  return (
    operatorActive === currentActive &&
    operatorSnapshot.latestGuardStart === currentSnapshot.latestGuardStart &&
    JSON.stringify(operatorSnapshot.datasetCounts) === JSON.stringify(currentSnapshot.datasetCounts)
  );
}

function isoAgeMs(value: unknown, nowMs = Date.now()): number | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const time = Date.parse(value);
  if (!Number.isFinite(time)) {
    return undefined;
  }
  return nowMs - time;
}

async function currentTrainingPlanSnapshot(): Promise<{
  ok: boolean;
  payload?: Record<string, unknown>;
  error?: string;
}> {
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "scripts/operator/local-brain-training-plan.ts", "--json"],
      { cwd: repoRoot, env: process.env, maxBuffer: 20 * 1024 * 1024 },
    );
    return { ok: true, payload: JSON.parse(stdout) as Record<string, unknown> };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

type RecoveryOwnerSnapshot = {
  ok: boolean;
  payload?: Record<string, unknown>;
  error?: string;
};

// A blocked owner may exit nonzero with a useful JSON receipt. Preserve it so
// recovery reports its actual gaps rather than inventing an empty/clean state.
async function currentHandoffOwnerSnapshot(script: string): Promise<RecoveryOwnerSnapshot> {
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", `scripts/operator/${script}`, "--json"],
      { cwd: repoRoot, env: process.env, maxBuffer: 20 * 1024 * 1024 },
    ).catch((error: unknown) => {
      if (
        error &&
        typeof error === "object" &&
        "stdout" in error &&
        typeof error.stdout === "string" &&
        error.stdout.trim()
      ) {
        return { stdout: error.stdout };
      }
      throw error;
    });
    const payload: unknown = JSON.parse(stdout);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return { ok: false, error: `owner_receipt_not_object:${script}` };
    }
    return { ok: true, payload: payload as Record<string, unknown> };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

const HANDOFF_SOURCE_CONTRACTS = [
  {
    id: "changeImpact",
    script: "lcx-change-impact-plan.ts",
    boundary: "local_change_impact_plan_only",
    arrays: [
      "changedFiles",
      "affectedLanes",
      "unmatchedFiles",
      "recommendedFastCommands",
      "deferredCommands",
      "safetyNotes",
    ],
    records: [],
    strings: [],
    booleans: [],
  },
  {
    id: "moduleAbsorption",
    script: "lcx-module-learning-absorption-gate.ts",
    boundary: "local_module_learning_absorption_gate_only",
    arrays: ["blockers", "nextActions", "nextProofQueue"],
    records: ["counts"],
    strings: ["gateDecision"],
    booleans: ["absorptionReady"],
  },
  {
    id: "learningSedimentation",
    script: "lcx-learning-sedimentation-audit.ts",
    boundary: "local_learning_sedimentation_audit_only",
    arrays: ["gaps"],
    records: ["chains.moduleLearningPipeline"],
    strings: ["assessment"],
    booleans: ["sufficientForCurrentUse"],
  },
  {
    id: "externalChannelStatus",
    script: "lcx-external-channel-status.ts",
    boundary: "local_external_channel_status_only",
    arrays: [],
    records: ["externalChannelStatus"],
    strings: [],
    booleans: [
      "externalChannelStatus.externalChannelBound",
      "externalChannelStatus.userVisibleObserved",
    ],
  },
] as const;

type RecoveryHandoffSources = Record<
  (typeof HANDOFF_SOURCE_CONTRACTS)[number]["id"],
  RecoveryOwnerSnapshot
>;

function handoffField(payload: unknown, field: string): unknown {
  let value = payload;
  for (const key of field.split(".")) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return undefined;
    }
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

export function recoveryHandoffSourceChecks(sources: RecoveryHandoffSources) {
  return HANDOFF_SOURCE_CONTRACTS.map((contract) => {
    const source = sources[contract.id];
    const payload = source.payload;
    const missingFields = [
      ...contract.arrays.filter((field) => !Array.isArray(handoffField(payload, field))),
      ...contract.records.filter((field) => {
        const value = handoffField(payload, field);
        return !value || typeof value !== "object" || Array.isArray(value);
      }),
      ...contract.strings.filter((field) => typeof handoffField(payload, field) !== "string"),
      ...contract.booleans.filter((field) => typeof handoffField(payload, field) !== "boolean"),
    ];
    const available = source.ok && payload !== undefined;
    const boundaryClean =
      payload?.liveTouched === false &&
      payload.providerConfigTouched === false &&
      payload.protectedMemoryTouched === false;
    return {
      id: `handoff_${contract.id}_source_recovered`,
      ok:
        available &&
        payload?.ok === true &&
        payload.boundary === contract.boundary &&
        boundaryClean &&
        missingFields.length === 0,
      summary: `${contract.script} must deliver its original complete boundary-clean handoff receipt; ${
        !available
          ? `source unavailable: ${source.error ?? "no receipt"}`
          : payload?.ok !== true
            ? "owner reported a blocked or unsuccessful result"
            : missingFields.length > 0
              ? `missing fields: ${missingFields.join(",")}`
              : payload?.boundary !== contract.boundary || !boundaryClean
                ? "owner boundary unconfirmed"
                : "source recovered"
      }`,
      evidence: {
        owner: `scripts/operator/${contract.script}`,
        sourceAvailable: available,
        sourceOk: payload?.ok,
        boundary: payload?.boundary,
        expectedBoundary: contract.boundary,
        boundaryClean,
        missingFields,
        error: source.error,
      },
    };
  });
}

async function currentChangeImpactSnapshot() {
  return currentHandoffOwnerSnapshot("lcx-change-impact-plan.ts");
}
async function currentModuleAbsorptionGateSnapshot() {
  return currentHandoffOwnerSnapshot("lcx-module-learning-absorption-gate.ts");
}
async function currentLearningSedimentationAuditSnapshot() {
  return currentHandoffOwnerSnapshot("lcx-learning-sedimentation-audit.ts");
}
async function currentExternalChannelStatusSnapshot() {
  return currentHandoffOwnerSnapshot("lcx-external-channel-status.ts");
}

async function currentExternalAgentUpgradeRadarSnapshot(): Promise<{
  ok: boolean;
  payload?: Record<string, unknown>;
  error?: string;
}> {
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "scripts/operator/lcx-external-agent-upgrade-radar.ts", "--json"],
      { cwd: repoRoot, env: process.env, maxBuffer: 20 * 1024 * 1024 },
    );
    return { ok: true, payload: JSON.parse(stdout) as Record<string, unknown> };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

async function currentSelfRepairHandsSnapshot(): Promise<{
  ok: boolean;
  payload?: Record<string, unknown>;
  error?: string;
}> {
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "scripts/operator/lcx-self-repair-hands.ts", "--json"],
      { cwd: repoRoot, env: process.env, maxBuffer: 20 * 1024 * 1024 },
    );
    return { ok: true, payload: JSON.parse(stdout) as Record<string, unknown> };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

function compactSelfRepairHands(value: unknown) {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const hands =
    record.hands && typeof record.hands === "object" && !Array.isArray(record.hands)
      ? (record.hands as Record<string, unknown>)
      : {};
  const memoryCleaner =
    hands.memoryCleaner &&
    typeof hands.memoryCleaner === "object" &&
    !Array.isArray(hands.memoryCleaner)
      ? (hands.memoryCleaner as Record<string, unknown>)
      : {};
  const trainingCaseBuilder =
    hands.trainingCaseBuilder &&
    typeof hands.trainingCaseBuilder === "object" &&
    !Array.isArray(hands.trainingCaseBuilder)
      ? (hands.trainingCaseBuilder as Record<string, unknown>)
      : {};
  const latestWrittenReceipt =
    record.latestWrittenReceipt &&
    typeof record.latestWrittenReceipt === "object" &&
    !Array.isArray(record.latestWrittenReceipt)
      ? (record.latestWrittenReceipt as Record<string, unknown>)
      : undefined;
  return {
    ok: record.ok,
    boundary: record.boundary,
    status: record.status,
    issue: record.issue,
    domain: record.domain,
    memoryCleanerAction: memoryCleaner.action,
    trainingCaseBuilderAction: trainingCaseBuilder.action,
    absorptionStatus: trainingCaseBuilder.absorptionStatus,
    latestWrittenStatus: latestWrittenReceipt?.status,
    latestWrittenAt: latestWrittenReceipt?.checkedAt,
    latestJsonPath: record.latestJsonPath,
    latestMarkdownPath: record.latestMarkdownPath,
    jsonlPath: record.jsonlPath,
    nextSafeAction: record.nextSafeAction,
    liveTouched: record.liveTouched,
    providerConfigTouched: record.providerConfigTouched,
    protectedMemoryTouched: record.protectedMemoryTouched,
  };
}

function compactExternalAgentUpgradeRadar(value: unknown) {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const summary =
    record.summary && typeof record.summary === "object" && !Array.isArray(record.summary)
      ? (record.summary as Record<string, unknown>)
      : {};
  const candidates = Array.isArray(record.candidates)
    ? record.candidates
        .map((candidate) =>
          candidate && typeof candidate === "object"
            ? (candidate as Record<string, unknown>).id
            : undefined,
        )
        .filter((id): id is string => typeof id === "string")
    : [];
  const blacktechMechanisms = Array.isArray(record.blacktechMechanisms)
    ? record.blacktechMechanisms
        .map((mechanism) =>
          mechanism && typeof mechanism === "object"
            ? (mechanism as Record<string, unknown>).id
            : undefined,
        )
        .filter((id): id is string => typeof id === "string")
    : [];
  return {
    ok: record.ok,
    boundary: record.boundary,
    architectureFit: record.architectureFit,
    registeredCandidateCount: summary.registeredCandidateCount,
    architectureIntegratedCount: summary.architectureIntegratedCount,
    runtimeAuthorityGrantedCount: summary.runtimeAuthorityGrantedCount,
    blacktechMechanismCount: summary.blacktechMechanismCount,
    blacktechRuntimeAuthorityGrantedCount: summary.blacktechRuntimeAuthorityGrantedCount,
    blacktechAutopilotRoutedCount: summary.blacktechAutopilotRoutedCount,
    perfectIntegrationClaim: summary.perfectIntegrationClaim,
    recoveredCandidateIds: candidates,
    recoveredBlacktechMechanismIds: blacktechMechanisms,
    liveTouched: record.liveTouched,
    providerConfigTouched: record.providerConfigTouched,
    protectedMemoryTouched: record.protectedMemoryTouched,
  };
}

function compactExternalChannelStatus(value: unknown) {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const operatorStatus =
    record.operatorStatus && typeof record.operatorStatus === "object"
      ? (record.operatorStatus as Record<string, unknown>)
      : {};
  const devLiveDrift =
    record.devLiveDrift && typeof record.devLiveDrift === "object"
      ? (record.devLiveDrift as Record<string, unknown>)
      : {};
  const visibleProof =
    record.visibleProof && typeof record.visibleProof === "object"
      ? (record.visibleProof as Record<string, unknown>)
      : {};
  const externalChannelStatus =
    record.externalChannelStatus && typeof record.externalChannelStatus === "object"
      ? (record.externalChannelStatus as Record<string, unknown>)
      : {};
  // The neutral external-channel wrapper owns the current names, while its
  // compatibility projection carries the historical live aliases. Older
  // snapshots expose the same aliases under operatorStatus. Preserve both
  // shapes in the handoff so compressed windows never lose a boolean boundary
  // signal during the migration.
  const liveRuntimeUpdated =
    operatorStatus.liveRuntimeUpdated ??
    externalChannelStatus.legacyLiveRuntimeUpdated ??
    externalChannelStatus.externalChannelBound;
  const liveUserSeen =
    operatorStatus.liveUserSeen ??
    externalChannelStatus.legacyLiveUserSeen ??
    externalChannelStatus.userVisibleObserved;
  return {
    externalChannelBound: externalChannelStatus.externalChannelBound,
    userVisibleObserved: externalChannelStatus.userVisibleObserved,
    externalChannelStatusModel: externalChannelStatus.statusModel,
    liveRuntimeUpdated,
    liveUserSeen,
    liveMatchesCurrentCanonical: devLiveDrift.liveMatchesCurrentCanonical,
    liveNeedsPromotion: devLiveDrift.liveNeedsPromotion,
    visibleStatus: visibleProof.status,
    freshInboundCount: visibleProof.freshInboundCount,
    freshOutboundResultCount: visibleProof.freshOutboundResultCount,
    acceptanceMatched: visibleProof.acceptanceMatched,
    acceptancePhrase: visibleProof.acceptancePhrase,
    naturalProbeMessage: visibleProof.naturalProbeMessage,
  };
}

function compactChangeImpact(value: unknown) {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  return {
    ok: record.ok,
    boundary: record.boundary,
    changedFiles: record.changedFiles,
    affectedLanes: record.affectedLanes,
    unmatchedFiles: record.unmatchedFiles,
    recommendedFastCommands: record.recommendedFastCommands,
    deferredCommands: record.deferredCommands,
    safetyNotes: record.safetyNotes,
    escalation: record.escalation,
    liveTouched: record.liveTouched,
    providerConfigTouched: record.providerConfigTouched,
    protectedMemoryTouched: record.protectedMemoryTouched,
  };
}

function compactModuleAbsorptionGate(value: unknown) {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const latestEval = record.latestEval as Record<string, unknown> | undefined;
  return {
    ok: record.ok,
    boundary: record.boundary,
    dateKey: record.dateKey,
    absorptionReady: record.absorptionReady,
    gateDecision: record.gateDecision,
    counts: record.counts,
    latestEval: latestEval
      ? {
          passed: latestEval.passed,
          total: latestEval.total,
          promotionReady: latestEval.promotionReady,
          failedCaseIds: latestEval.failedCaseIds,
          parseErrorCaseIds: latestEval.parseErrorCaseIds,
          parseRecoveredCaseIds: latestEval.parseRecoveredCaseIds,
        }
      : undefined,
    proofGapSummary: record.proofGapSummary,
    nextProofQueue: Array.isArray(record.nextProofQueue) ? record.nextProofQueue.slice(0, 8) : [],
    missingEvidenceByReceipt: Array.isArray(record.missingEvidenceByReceipt)
      ? record.missingEvidenceByReceipt.slice(0, 8)
      : [],
    blockers: record.blockers,
    nextActions: record.nextActions,
    liveTouched: record.liveTouched,
    providerConfigTouched: record.providerConfigTouched,
    protectedMemoryTouched: record.protectedMemoryTouched,
    languageCorpusTouched: record.languageCorpusTouched,
  };
}

function compactLearningSedimentationAudit(value: unknown) {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const chains =
    record.chains && typeof record.chains === "object" && !Array.isArray(record.chains)
      ? (record.chains as Record<string, unknown>)
      : {};
  const modulePipeline =
    chains.moduleLearningPipeline &&
    typeof chains.moduleLearningPipeline === "object" &&
    !Array.isArray(chains.moduleLearningPipeline)
      ? (chains.moduleLearningPipeline as Record<string, unknown>)
      : {};
  const gaps = Array.isArray(record.gaps)
    ? record.gaps
        .map((gap) => {
          if (!gap || typeof gap !== "object" || Array.isArray(gap)) {
            return undefined;
          }
          const id = (gap as Record<string, unknown>).id;
          return typeof id === "string" ? id : undefined;
        })
        .filter((id): id is string => id !== undefined)
    : [];
  return {
    ok: record.ok,
    boundary: record.boundary,
    assessment: record.assessment,
    sufficientForCurrentUse: record.sufficientForCurrentUse,
    moduleLearningPipeline: {
      ok: modulePipeline.ok,
      planReceipts: modulePipeline.planReceipts,
      reviewFiles: modulePipeline.reviewFiles,
      evalAbsorbed: modulePipeline.evalAbsorbed,
      weakModuleLearning: modulePipeline.weakModuleLearning,
      exactMissingProofReceipts: modulePipeline.exactMissingProofReceipts,
      proofGapSummary: modulePipeline.proofGapSummary,
      nextProofQueue: Array.isArray(modulePipeline.nextProofQueue)
        ? modulePipeline.nextProofQueue.slice(0, 8)
        : [],
      boundaryViolations: modulePipeline.boundaryViolations,
      latestReview: modulePipeline.latestReview,
    },
    gaps,
    liveTouched: record.liveTouched,
    providerConfigTouched: record.providerConfigTouched,
    protectedMemoryTouched: record.protectedMemoryTouched,
  };
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function scalarText(value: unknown, fallback = "unknown"): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return fallback;
}

function buildNewWindowHandoffText(params: {
  result: {
    ok: boolean;
    checkedAt: string;
    compressedContextRecovered: boolean;
    summary: { passed: number; failed: number; total: number };
    actionableFailures: string[];
    actionableWarnings: string[];
    informationalWarnings: string[];
    requiredRecoveryCommands: string[];
  };
  changeImpact?: ReturnType<typeof compactChangeImpact>;
  trainingPlan?: ReturnType<typeof compactTrainingPlan>;
  externalChannelStatus?: ReturnType<typeof compactExternalChannelStatus>;
  moduleAbsorption?: ReturnType<typeof compactModuleAbsorptionGate>;
  learningSedimentation?: ReturnType<typeof compactLearningSedimentationAudit>;
  selfRepairHands?: ReturnType<typeof compactSelfRepairHands>;
  flowGraphEvidence?: Record<string, unknown>;
}): string {
  const changedFiles = stringArray(params.changeImpact?.changedFiles);
  const affectedLanes = stringArray(params.changeImpact?.affectedLanes);
  const unmatchedFiles = stringArray(params.changeImpact?.unmatchedFiles);
  const deferredCommands = stringArray(params.changeImpact?.deferredCommands);
  const safetyNotes = stringArray(params.changeImpact?.safetyNotes);
  const blockers = stringArray(params.moduleAbsorption?.blockers);
  const nextActions = stringArray(params.moduleAbsorption?.nextActions);
  const trainingDecisionIds = stringArray(
    (params.trainingPlan as Record<string, unknown> | undefined)?.decisionIds,
  );
  const latestEval = params.trainingPlan?.latestEval;
  const evolutionAcceleration =
    params.trainingPlan?.evolutionAcceleration &&
    typeof params.trainingPlan.evolutionAcceleration === "object" &&
    !Array.isArray(params.trainingPlan.evolutionAcceleration)
      ? (params.trainingPlan.evolutionAcceleration as Record<string, unknown>)
      : {};
  const accelerationStepIds = stringArray(evolutionAcceleration.stepIds);
  const liveExternalBrainBinding =
    params.trainingPlan?.liveExternalBrainBinding &&
    typeof params.trainingPlan.liveExternalBrainBinding === "object" &&
    !Array.isArray(params.trainingPlan.liveExternalBrainBinding)
      ? (params.trainingPlan.liveExternalBrainBinding as Record<string, unknown>)
      : {};
  const externalChannelBinding =
    params.trainingPlan?.externalChannelBinding &&
    typeof params.trainingPlan.externalChannelBinding === "object" &&
    !Array.isArray(params.trainingPlan.externalChannelBinding)
      ? (params.trainingPlan.externalChannelBinding as Record<string, unknown>)
      : {};
  const externalChannelMissingProof = stringArray(externalChannelBinding.missingProof);
  const liveExternalMissingProof = stringArray(liveExternalBrainBinding.missingProof);
  const moduleLatestEval = params.moduleAbsorption?.latestEval;
  const moduleGateCounts =
    params.moduleAbsorption?.counts && typeof params.moduleAbsorption.counts === "object"
      ? (params.moduleAbsorption.counts as Record<string, unknown>)
      : {};
  const modulePipeline = params.learningSedimentation?.moduleLearningPipeline;
  const moduleProofGapSummary =
    params.moduleAbsorption?.proofGapSummary &&
    typeof params.moduleAbsorption.proofGapSummary === "object" &&
    !Array.isArray(params.moduleAbsorption.proofGapSummary)
      ? (params.moduleAbsorption.proofGapSummary as Record<string, unknown>)
      : modulePipeline?.proofGapSummary &&
          typeof modulePipeline.proofGapSummary === "object" &&
          !Array.isArray(modulePipeline.proofGapSummary)
        ? (modulePipeline.proofGapSummary as Record<string, unknown>)
        : {};
  const moduleNextProofQueue = Array.isArray(params.moduleAbsorption?.nextProofQueue)
    ? params.moduleAbsorption.nextProofQueue
    : Array.isArray(modulePipeline?.nextProofQueue)
      ? modulePipeline.nextProofQueue
      : [];
  const sedimentationLatestReview =
    modulePipeline?.latestReview &&
    typeof modulePipeline.latestReview === "object" &&
    !Array.isArray(modulePipeline.latestReview)
      ? (modulePipeline.latestReview as Record<string, unknown>)
      : {};
  const sedimentationGaps = stringArray(params.learningSedimentation?.gaps);
  const lines = [
    "# LCX New-Window Handoff",
    "",
    `checkedAt=${params.result.checkedAt}`,
    `cwd=${repoRoot}`,
    `compressedContextRecovered=${params.result.compressedContextRecovered}`,
    `recoveryChecks=${params.result.summary.passed}/${params.result.summary.total}`,
    "",
    "## Boundaries",
    "- context handoff is local evidence; external-channel status below is read-only",
    "- do not claim user-visible-observed unless fresh real External inbound and reply proof exists",
    "- legacy liveRuntimeUpdated/liveUserSeen terms are compatibility labels only",
    "- liveTouched=false; providerConfigTouched=false; protectedMemoryTouched=false",
    "- do not start overlapping Qwen/MiniMax/MLX training; trust fresh local-brain-training-plan",
    "- do not touch memory/current-research-line.md or memory/unified-risk-view.md",
    "",
    "## Dirty Worktree",
    `changedFiles=${params.changeImpact ? changedFiles.length : "unknown"}`,
    ...changedFiles.map((file) => `- ${file}`),
    `affectedLanes=${params.changeImpact ? affectedLanes.join(",") || "none" : "unknown"}`,
    `unmatchedFiles=${params.changeImpact ? unmatchedFiles.join(",") || "none" : "unknown"}`,
    `deferredCommands=${params.changeImpact ? deferredCommands.join(" | ") || "none" : "unknown"}`,
    `safetyNotes=${params.changeImpact ? safetyNotes.join(" | ") || "none" : "unknown"}`,
    "",
    "## External Channel Boundary Truth",
    "volatileOwner=lcx-external-channel-status",
    `externalChannelStatusModel=${scalarText(params.externalChannelStatus?.externalChannelStatusModel, "none")}`,
    `externalChannelBound=${scalarText(params.externalChannelStatus?.externalChannelBound)}`,
    `userVisibleObserved=${scalarText(params.externalChannelStatus?.userVisibleObserved)}`,
    `legacyLiveRuntimeUpdated=${scalarText(params.externalChannelStatus?.liveRuntimeUpdated)}`,
    `legacyLiveUserSeen=${scalarText(params.externalChannelStatus?.liveUserSeen)}`,
    `legacyLiveMatchesCurrentCanonical=${scalarText(params.externalChannelStatus?.liveMatchesCurrentCanonical)}`,
    `legacyLiveNeedsPromotion=${scalarText(params.externalChannelStatus?.liveNeedsPromotion)}`,
    `externalChannelVisibleStatus=${scalarText(params.externalChannelStatus?.visibleStatus)}`,
    `freshInboundCount=${scalarText(params.externalChannelStatus?.freshInboundCount)}`,
    `freshOutboundResultCount=${scalarText(params.externalChannelStatus?.freshOutboundResultCount)}`,
    `acceptanceMatched=${scalarText(params.externalChannelStatus?.acceptanceMatched)}`,
    `naturalProbeMessage=${scalarText(params.externalChannelStatus?.naturalProbeMessage, "none")}`,
    `acceptancePhrase=${scalarText(params.externalChannelStatus?.acceptancePhrase, "none")}`,
    "",
    "## Training Truth",
    "volatileOwner=local-brain-training-plan",
    "operatorLatestRole=compressed_digest_not_realtime_training_authority",
    `activeProcessCount=${scalarText(params.trainingPlan?.activeProcessCount)}`,
    `latestEval=${scalarText(latestEval?.passed)}/${scalarText(latestEval?.total)} promotionReady=${scalarText(latestEval?.promotionReady)}`,
    `latestEvalParseRecovered=${stringArray(latestEval?.parseRecoveredCaseIds).join(",") || "none"}`,
    `decisionIds=${trainingDecisionIds.join(",") || "none"}`,
    `externalChannelBinding=${scalarText(externalChannelBinding.status, "none")} action=${scalarText(externalChannelBinding.action, "none")} selectedCleanAdapter=${scalarText(externalChannelBinding.selectedCleanAdapter, "none")}`,
    `externalChannelBindingMissingProof=${externalChannelMissingProof.join(",") || "none"}`,
    `legacyLiveExternalBrainBinding=${scalarText(liveExternalBrainBinding.status, "none")} action=${scalarText(liveExternalBrainBinding.action, "none")} selectedCleanAdapter=${scalarText(liveExternalBrainBinding.selectedCleanAdapter, "none")}`,
    `legacyLiveExternalBrainBindingMissingProof=${liveExternalMissingProof.join(",") || "none"}`,
    `evolutionAcceleration=${scalarText(evolutionAcceleration.fastestSafeNextAction, "none")} readyNow=${scalarText(evolutionAcceleration.readyNowCount)} idleOnly=${scalarText(evolutionAcceleration.idleOnlyCount)} blocked=${scalarText(evolutionAcceleration.blockedCount)} heavyAllowed=${scalarText(evolutionAcceleration.canStartHeavyWorkNow)}`,
    `evolutionAccelerationSteps=${accelerationStepIds.join(",") || "none"}`,
    "",
    "## Module Learning Truth",
    `absorptionReady=${scalarText(params.moduleAbsorption?.absorptionReady)}`,
    `gateDecision=${scalarText(params.moduleAbsorption?.gateDecision)}`,
    `moduleGateCounts=plan=${scalarText(moduleGateCounts.planReceiptFiles)} reviewRows=${scalarText(moduleGateCounts.reviewRows)} evalAbsorbed=${scalarText(moduleGateCounts.evalAbsorbed)} weak=${scalarText(moduleGateCounts.weakReceiptCount)} missingAbsorption=${scalarText(moduleGateCounts.missingAbsorptionEvidenceReceipts)}`,
    `moduleExactMissingProofReceipts=${scalarText(modulePipeline?.exactMissingProofReceipts)}`,
    `moduleProofGapSummary=${
      Object.entries(moduleProofGapSummary)
        .flatMap(([key, value]) =>
          typeof value === "number" && value > 0 ? [`${key}:${value}`] : [],
        )
        .join(",") || "none"
    }`,
    `moduleNextProofOwners=${
      moduleNextProofQueue
        .map((entry) => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            return undefined;
          }
          const record = entry as Record<string, unknown>;
          const target = scalarText(record.targetModule, "unknown");
          const owner = scalarText(record.nextProofOwner, "unknown");
          return `${target}->${owner}`;
        })
        .filter((entry): entry is string => typeof entry === "string")
        .slice(0, 8)
        .join(",") || "none"
    }`,
    `moduleGateLatestEval=${scalarText(moduleLatestEval?.passed)}/${scalarText(moduleLatestEval?.total)} promotionReady=${scalarText(moduleLatestEval?.promotionReady)}`,
    `sedimentationAssessment=${scalarText(params.learningSedimentation?.assessment)}`,
    `sedimentationModulePipeline=${scalarText(modulePipeline?.planReceipts)}/${scalarText(modulePipeline?.reviewFiles)} planReview historicalEvalAbsorbed=${scalarText(modulePipeline?.evalAbsorbed)} weak=${scalarText(modulePipeline?.weakModuleLearning)} boundaryViolations=${scalarText(modulePipeline?.boundaryViolations)}`,
    `sedimentationLatestReview=${scalarText(sedimentationLatestReview.path)} evalAbsorbed=${scalarText(sedimentationLatestReview.evalAbsorbed)} weak=${scalarText(sedimentationLatestReview.weakModuleLearning)} applicationReady=${scalarText(sedimentationLatestReview.applicationReady)} exactMissingProof=${scalarText(sedimentationLatestReview.exactMissingProofReceipts)}`,
    `sedimentationGaps=${params.learningSedimentation ? sedimentationGaps.join(",") || "none" : "unknown"}`,
    `blockers=${params.moduleAbsorption ? blockers.join(",") || "none" : "unknown"}`,
    `nextActions=${params.moduleAbsorption ? nextActions.join(" | ") || "none" : "unknown"}`,
    "",
    "## Self-Repair Hands",
    "owner=lcx-self-repair-hands",
    `status=${scalarText(params.selfRepairHands?.status)}`,
    `latestWrittenStatus=${scalarText(params.selfRepairHands?.latestWrittenStatus, "none")}`,
    `latestWrittenAt=${scalarText(params.selfRepairHands?.latestWrittenAt, "none")}`,
    `memoryCleanerAction=${scalarText(params.selfRepairHands?.memoryCleanerAction, "none")}`,
    `trainingCaseBuilderAction=${scalarText(
      params.selfRepairHands?.trainingCaseBuilderAction,
      "none",
    )}`,
    `absorptionStatus=${scalarText(params.selfRepairHands?.absorptionStatus, "none")}`,
    `selfRepairLatestJson=${scalarText(params.selfRepairHands?.latestJsonPath, "none")}`,
    `selfRepairJsonl=${scalarText(params.selfRepairHands?.jsonlPath, "none")}`,
    `selfRepairNextSafeAction=${scalarText(params.selfRepairHands?.nextSafeAction, "none")}`,
    "",
    "## Architecture Truth",
    `flowGraphScenarios=${scalarText(params.flowGraphEvidence?.scenarios)}`,
    `flowGraphNodes=${scalarText(params.flowGraphEvidence?.nodes)}`,
    `flowGraphFilters=${scalarText(params.flowGraphEvidence?.filters)}`,
    `actionableFailures=${params.result.actionableFailures.join(" | ") || "none"}`,
    `actionableWarnings=${params.result.actionableWarnings.join(" | ") || "none"}`,
    `informationalWarnings=${params.result.informationalWarnings.join(" | ") || "none"}`,
    "",
    "## Recovery Commands",
    ...params.result.requiredRecoveryCommands.map((command) => `- ${command}`),
  ];
  return `${lines.join("\n")}\n`;
}

async function mindModelCheck(): Promise<RecoveryCheck> {
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "scripts/operator/lcx-mind-model.ts", "--json"],
      { cwd: repoRoot, env: process.env, maxBuffer: 20 * 1024 * 1024 },
    );
    const payload = JSON.parse(stdout) as Record<string, unknown>;
    const summary = payload.summary as Record<string, unknown> | undefined;
    return {
      id: "mind_model_recovers_macro_workflow",
      ok: payload.ok === true,
      summary: "lcx-mind-model must pass without chat context",
      evidence: {
        boundary: payload.boundary,
        passed: summary?.passed,
        failed: summary?.failed,
        missingSurfaceFiles: payload.missingSurfaceFiles,
        actionableFailures: payload.actionableFailures,
      },
    };
  } catch (error) {
    return {
      id: "mind_model_recovers_macro_workflow",
      ok: false,
      summary: "lcx-mind-model must pass without chat context",
      evidence: String(error),
    };
  }
}

async function flowGraphCheck(): Promise<RecoveryCheck> {
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "scripts/operator/lcx-flow-graph.ts", "--json"],
      { cwd: repoRoot, env: process.env, maxBuffer: 20 * 1024 * 1024 },
    );
    const payload = JSON.parse(stdout) as Record<string, unknown>;
    const summary = payload.summary as Record<string, unknown> | undefined;
    return {
      id: "flow_graph_recovers_task_waterflows",
      ok: payload.ok === true,
      summary: "lcx-flow-graph must pass without chat context",
      evidence: {
        boundary: payload.boundary,
        passed: summary?.passed,
        failed: summary?.failed,
        scenarios: summary?.scenarios,
        nodes: summary?.nodes,
        filters: summary?.filters,
        actionableFailures: payload.actionableFailures,
      },
    };
  } catch (error) {
    return {
      id: "flow_graph_recovers_task_waterflows",
      ok: false,
      summary: "lcx-flow-graph must pass without chat context",
      evidence: String(error),
    };
  }
}

async function universeIndexCheck(): Promise<RecoveryCheck> {
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "scripts/operator/lcx-universe-index.ts", "--json", "--no-write"],
      { cwd: repoRoot, env: process.env, maxBuffer: 64 * 1024 * 1024 },
    ).catch((error: unknown) => {
      // A nonzero inventory gate can still carry the actionable structured receipt.
      if (
        error &&
        typeof error === "object" &&
        "stdout" in error &&
        typeof error.stdout === "string" &&
        error.stdout.trim()
      ) {
        return { stdout: error.stdout };
      }
      throw error;
    });
    const payload = JSON.parse(stdout) as Record<string, unknown>;
    const summary = payload.summary as Record<string, unknown> | undefined;
    const ownerCoverage = payload.ownerCoverage as Record<string, unknown> | undefined;
    return {
      id: "universe_index_recovers_total_inventory",
      ok: payload.ok === true && payload.boundary === "local_universe_index_only",
      summary:
        "lcx-universe-index must recover repo files, runtime artifacts, live sidecar inventory, and owner coverage without chat context",
      evidence: {
        boundary: payload.boundary,
        trackedFiles: summary?.trackedFiles,
        visibleFiles: summary?.visibleFiles,
        dirtyFiles: summary?.dirtyFiles,
        workspaceArtifactFiles: summary?.workspaceArtifactFiles,
        liveSidecarFiles: summary?.liveSidecarFiles,
        unmatchedChangedFiles: summary?.unmatchedChangedFiles,
        changeImpact: ownerCoverage?.changeImpact,
        nextSafeCommands: payload.nextSafeCommands,
      },
    };
  } catch (error) {
    return {
      id: "universe_index_recovers_total_inventory",
      ok: false,
      summary:
        "lcx-universe-index must recover repo files, runtime artifacts, live sidecar inventory, and owner coverage without chat context",
      evidence: String(error),
    };
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const [
    agents,
    runbook,
    changeImpactSource,
    latestState,
    mindModel,
    flowGraph,
    universeIndex,
    currentTrainingPlan,
    externalAgentUpgradeRadar,
    currentSelfRepairHands,
  ] = await Promise.all([
    readText(path.join(repoRoot, "AGENTS.md")),
    readText(path.join(repoRoot, "ops/local-brain/README.md")),
    readText(path.join(repoRoot, "scripts/operator/lcx-change-impact-plan.ts")),
    readJson(LOCAL_OPERATOR_LATEST),
    mindModelCheck(),
    flowGraphCheck(),
    universeIndexCheck(),
    currentTrainingPlanSnapshot(),
    currentExternalAgentUpgradeRadarSnapshot(),
    currentSelfRepairHandsSnapshot(),
  ]);

  const latestMindModel = latestState?.mindModel as Record<string, unknown> | undefined;
  const latestFlowGraph = latestState?.flowGraph as Record<string, unknown> | undefined;
  const latestContextRecovery = latestState?.contextRecovery as Record<string, unknown> | undefined;
  const latestTraining = latestState?.training as Record<string, unknown> | undefined;
  const latestTrainingPlan = latestState?.trainingPlan as Record<string, unknown> | undefined;
  const latestOperatorAgeMs = isoAgeMs(latestState?.checkedAt);
  const currentFlowEvidence = flowGraph.evidence as Record<string, unknown> | undefined;
  const operatorFlowMatchesCurrent =
    latestState !== undefined &&
    latestFlowGraph?.boundary === "local_flow_graph_only" &&
    numberField(latestFlowGraph, "nodes") === numberField(currentFlowEvidence, "nodes") &&
    numberField(latestFlowGraph, "filters") === numberField(currentFlowEvidence, "filters") &&
    numberField(latestFlowGraph, "scenarios") === numberField(currentFlowEvidence, "scenarios");
  const currentTrainingDecisionIds = decisionIds(currentTrainingPlan.payload);
  const latestTrainingDecisionIds = decisionIds(latestTrainingPlan);
  const operatorTrainingPlanMatchesCurrent =
    latestTrainingPlan === undefined ||
    sameStringSet(latestTrainingDecisionIds, currentTrainingDecisionIds);
  const operatorTrainingSnapshot = compactOperatorTraining(latestTraining);
  const currentTrainingVolatileSnapshot = compactCurrentTrainingVolatile(
    currentTrainingPlan.payload,
  );
  const runtimeSkillSnapshot = currentRuntimeSkillSnapshot();
  const operatorTrainingVolatileMatchesCurrent =
    latestTraining === undefined ||
    operatorTrainingVolatileMatches(operatorTrainingSnapshot, currentTrainingVolatileSnapshot);

  const externalAgentSummary =
    externalAgentUpgradeRadar.payload?.summary &&
    typeof externalAgentUpgradeRadar.payload.summary === "object" &&
    !Array.isArray(externalAgentUpgradeRadar.payload.summary)
      ? (externalAgentUpgradeRadar.payload.summary as Record<string, unknown>)
      : {};
  const externalAgentCandidateIds = Array.isArray(externalAgentUpgradeRadar.payload?.candidates)
    ? externalAgentUpgradeRadar.payload.candidates
        .map((candidate) =>
          candidate && typeof candidate === "object"
            ? (candidate as Record<string, unknown>).id
            : undefined,
        )
        .filter((id): id is string => typeof id === "string")
    : [];
  const externalAgentBlacktechIds = Array.isArray(
    externalAgentUpgradeRadar.payload?.blacktechMechanisms,
  )
    ? externalAgentUpgradeRadar.payload.blacktechMechanisms
        .map((mechanism) =>
          mechanism && typeof mechanism === "object"
            ? (mechanism as Record<string, unknown>).id
            : undefined,
        )
        .filter((id): id is string => typeof id === "string")
    : [];
  const selfRepairHands = compactSelfRepairHands(currentSelfRepairHands.payload);

  const checks: RecoveryCheck[] = [
    {
      id: "fixed_evidence_recovery_commands_present",
      ok: includesAll(agents + "\n" + runbook, [
        "ops/local-brain/README.md",
        "lcx-system-doctor",
        "local-brain-training-plan",
        "lcx-local-operator-latest.json",
        "lcx-mind-model",
        "lcx-flow-graph",
        "lcx-universe-index",
      ]),
      summary: "AGENTS and runbook must tell a new window how to recover state",
    },
    {
      id: "micro_change_planner_keeps_master_lane",
      ok: includesAll(changeImpactSource, [
        "PATH_RULES",
        "recommendedFastCommands",
        "headTailRequired",
        "lcx-mind-model",
      ]),
      summary: "micro changes must still map into a master lane and proof set",
    },
    mindModel,
    flowGraph,
    universeIndex,
    {
      id: "local_operator_latest_is_readable",
      ok:
        latestState !== undefined &&
        latestState.boundary === "local_observability_only" &&
        nestedBoolean(latestState, "liveTouched") === false &&
        nestedBoolean(latestState, "providerConfigTouched") === false &&
        nestedBoolean(latestState, "protectedMemoryTouched") === false,
      summary: "local operator latest state must be readable and boundary-clean",
      evidence: latestState
        ? {
            checkedAt: latestState.checkedAt,
            ok: latestState.ok,
            boundary: latestState.boundary,
            hasMindModel: latestMindModel !== undefined,
            hasFlowGraph: latestFlowGraph !== undefined,
            hasContextRecovery: latestContextRecovery !== undefined,
          }
        : { path: LOCAL_OPERATOR_LATEST, missing: true },
    },
    {
      id: "local_operator_latest_is_fresh",
      ok:
        latestState !== undefined &&
        latestOperatorAgeMs !== undefined &&
        latestOperatorAgeMs >= 0 &&
        latestOperatorAgeMs <= MAX_OPERATOR_STATE_AGE_MS,
      summary: "local operator latest state must be fresh enough for compressed recovery",
      evidence: latestState
        ? {
            checkedAt: latestState.checkedAt,
            operatorStateAgeMs: latestOperatorAgeMs,
            maxOperatorStateAgeMs: MAX_OPERATOR_STATE_AGE_MS,
          }
        : { path: LOCAL_OPERATOR_LATEST, missing: true },
    },
    {
      id: "local_operator_latest_matches_current_workflow_surface",
      ok: latestState === undefined || operatorFlowMatchesCurrent,
      summary:
        "local operator latest flow graph must match the current worktree flow graph, not only be fresh by timestamp",
      evidence: latestState
        ? {
            checkedAt: latestState.checkedAt,
            latestFlowGraph: {
              scenarios: latestFlowGraph?.scenarios,
              nodes: latestFlowGraph?.nodes,
              filters: latestFlowGraph?.filters,
            },
            currentFlowGraph: {
              scenarios: currentFlowEvidence?.scenarios,
              nodes: currentFlowEvidence?.nodes,
              filters: currentFlowEvidence?.filters,
            },
          }
        : { path: LOCAL_OPERATOR_LATEST, missing: true },
    },
    {
      id: "local_operator_digest_contains_mind_model",
      ok:
        latestState === undefined ||
        (latestMindModel?.boundary === "local_mind_model_only" &&
          typeof latestMindModel.passed === "number" &&
          typeof latestMindModel.failed === "number" &&
          ((latestFlowGraph?.boundary === "local_flow_graph_only" &&
            typeof latestFlowGraph.passed === "number" &&
            typeof latestFlowGraph.failed === "number") ||
            flowGraph.ok) &&
          latestContextRecovery?.boundary === "local_context_recovery_exam_only"),
      summary: "operator digest should expose mind-model, flow-graph, and context-recovery status",
      evidence: {
        mindModel: latestMindModel,
        flowGraph: latestFlowGraph,
        contextRecovery: latestContextRecovery,
      },
    },
    {
      id: "fresh_training_plan_decision_visible_after_recovery",
      ok:
        currentTrainingPlan.ok &&
        currentTrainingPlan.payload?.boundary === "local_brain_training_plan_only" &&
        currentTrainingDecisionIds.length > 0,
      summary:
        "compressed recovery must use fresh local-brain-training-plan for volatile training decisions, not only operator latest",
      evidence: {
        currentTrainingPlan: compactTrainingPlan(currentTrainingPlan.payload),
        operatorTrainingPlanSnapshot: compactTrainingPlan(latestTrainingPlan),
        operatorDecisionIdsMatchCurrent: operatorTrainingPlanMatchesCurrent,
        error: currentTrainingPlan.error,
      },
    },
    {
      id: "runtime_lcx_operator_skills_available_and_autocued",
      ok: runtimeSkillSnapshot.ok,
      summary: runtimeSkillSummary(runtimeSkillSnapshot),
      evidence: runtimeSkillSnapshot,
    },
    {
      id: "external_agent_upgrade_radar_recovered_and_autocued",
      ok:
        externalAgentUpgradeRadar.ok &&
        externalAgentUpgradeRadar.payload?.ok === true &&
        typeof externalAgentSummary.registeredCandidateCount === "number" &&
        externalAgentSummary.registeredCandidateCount >= 13 &&
        externalAgentSummary.architectureIntegratedCount ===
          externalAgentSummary.registeredCandidateCount &&
        externalAgentSummary.runtimeAuthorityGrantedCount === 0 &&
        typeof externalAgentSummary.blacktechMechanismCount === "number" &&
        externalAgentSummary.blacktechMechanismCount >= 7 &&
        externalAgentSummary.blacktechRuntimeAuthorityGrantedCount === 0 &&
        externalAgentSummary.blacktechAutopilotRoutedCount ===
          externalAgentSummary.blacktechMechanismCount &&
        externalAgentSummary.perfectIntegrationClaim === false &&
        externalAgentCandidateIds.includes("github_cli_agentic_workflow_control") &&
        externalAgentBlacktechIds.includes("github_cli_agentic_control_plane"),
      summary:
        "compressed recovery must know external agent, GitHub CLI, and prediction-market upgrades are autocued and routed through existing owners",
      evidence: {
        externalAgentUpgradeRadar: compactExternalAgentUpgradeRadar(
          externalAgentUpgradeRadar.payload,
        ),
        error: externalAgentUpgradeRadar.error,
      },
    },
    {
      id: "self_repair_hands_recovered_and_supervised",
      ok:
        currentSelfRepairHands.ok &&
        selfRepairHands?.ok === true &&
        selfRepairHands.boundary === "local_self_repair_hands_only" &&
        selfRepairHands.absorptionStatus === "candidate_only_not_in_train_slice" &&
        selfRepairHands.latestJsonPath === SELF_REPAIR_HANDS_LATEST_PATH &&
        selfRepairHands.latestMarkdownPath === SELF_REPAIR_HANDS_MARKDOWN_PATH &&
        selfRepairHands.jsonlPath === SELF_REPAIR_HANDS_JSONL_PATH &&
        selfRepairHands.liveTouched === false &&
        selfRepairHands.providerConfigTouched === false &&
        selfRepairHands.protectedMemoryTouched === false,
      summary:
        "compressed recovery must expose self-repair hands as supervised memory correction and training/eval candidate writers, not autonomous training or protected-memory authority",
      evidence: {
        selfRepairHands,
        error: currentSelfRepairHands.error,
      },
    },
  ];

  const warnings: RecoveryWarning[] = [];
  if (!operatorTrainingPlanMatchesCurrent) {
    warnings.push({
      id: "operator_training_plan_snapshot_differs_from_current",
      summary:
        "local operator latest training-plan snapshot is not authoritative for volatile decisions; use fresh local-brain-training-plan",
      evidence: {
        operatorTrainingPlanSnapshot: compactTrainingPlan(latestTrainingPlan),
        currentTrainingPlan: compactTrainingPlan(currentTrainingPlan.payload),
      },
    });
  }
  if (!operatorTrainingVolatileMatchesCurrent) {
    warnings.push({
      id: "operator_training_state_snapshot_differs_from_current",
      summary:
        "local operator latest training runtime snapshot differs from fresh process/eval truth; use fresh local-brain-training-plan before acting",
      evidence: {
        operatorTrainingSnapshot,
        currentTrainingVolatileSnapshot,
      },
    });
  }

  const handoffSources = options.handoff
    ? await Promise.all([
        currentChangeImpactSnapshot(),
        currentModuleAbsorptionGateSnapshot(),
        currentLearningSedimentationAuditSnapshot(),
        currentExternalChannelStatusSnapshot(),
      ])
    : undefined;
  const handoffSourceChecks = handoffSources
    ? recoveryHandoffSourceChecks({
        changeImpact: handoffSources[0],
        moduleAbsorption: handoffSources[1],
        learningSedimentation: handoffSources[2],
        externalChannelStatus: handoffSources[3],
      })
    : [];
  checks.push(...handoffSourceChecks);

  const failed = checks.filter((check) => !check.ok);
  const informationalWarnings = warnings.filter((warning) =>
    warning.id.startsWith("operator_training_"),
  );
  const actionableWarnings = warnings.filter(
    (warning) => !warning.id.startsWith("operator_training_"),
  );
  const result = {
    ok: failed.length === 0,
    boundary: "local_context_recovery_exam_only",
    checkedAt: new Date().toISOString(),
    compressedContextRecovered: failed.length === 0,
    summary: {
      passed: checks.length - failed.length,
      failed: failed.length,
      total: checks.length,
    },
    requiredRecoveryCommands: [
      "sed -n '1,220p' ops/local-brain/README.md",
      "node --import tsx scripts/operator/lcx-mind-model.ts --json",
      "node --import tsx scripts/operator/lcx-flow-graph.ts --json",
      "node --import tsx scripts/operator/lcx-universe-index.ts --json",
      "node --import tsx scripts/operator/lcx-governance-autopilot.ts --json",
      "node --import tsx scripts/operator/lcx-self-repair-hands.ts --json",
      "node --import tsx scripts/operator/lcx-system-doctor.ts --json",
      "node --import tsx scripts/operator/local-brain-training-plan.ts --json",
      "node --import tsx scripts/operator/lcx-external-channel-binding.ts --json",
      "node --import tsx scripts/operator/lcx-live-fadeout-audit.ts --json",
      "node --import tsx scripts/operator/lcx-problem-cluster-radar.ts --json",
      "node --import tsx scripts/operator/lcx-external-agent-upgrade-radar.ts --json",
      `test -f ${LOCAL_OPERATOR_LATEST} && sed -n '1,220p' ${LOCAL_OPERATOR_LATEST}`,
    ],
    checks,
    actionableFailures: failed.map((check) => `${check.id}: ${check.summary}`),
    actionableWarnings: actionableWarnings.map((warning) => `${warning.id}: ${warning.summary}`),
    informationalWarnings: informationalWarnings.map(
      (warning) => `${warning.id}: ${warning.summary}`,
    ),
    warnings,
    volatileTruthOwner: {
      training: "local-brain-training-plan",
      operatorLatestRole: "compressed_digest_not_realtime_training_authority",
      currentTrainingPlanUsed: currentTrainingPlan.ok,
    },
    liveTouched: false,
    providerConfigTouched: false,
    protectedMemoryTouched: false,
  };
  const handoffPayload = (index: number) => {
    const evidence = handoffSourceChecks[index]?.evidence;
    return evidence?.sourceAvailable &&
      evidence.boundaryClean &&
      evidence.boundary === evidence.expectedBoundary &&
      evidence.missingFields.length === 0
      ? handoffSources?.[index]?.payload
      : undefined;
  };
  const handoffChangeImpact = compactChangeImpact(handoffPayload(0));
  const moduleAbsorption = compactModuleAbsorptionGate(handoffPayload(1));
  const learningSedimentation = compactLearningSedimentationAudit(handoffPayload(2));
  const externalChannelStatus = compactExternalChannelStatus(handoffPayload(3));
  const handoffForNewWindow = options.handoff
    ? {
        boundary: "local_context_recovery_handoff_only",
        owner: "lcx-context-recovery-exam",
        purpose:
          "compact current-state snapshot for future Codex windows; reuses context recovery instead of creating a parallel memory lane",
        sourceChecks: handoffSourceChecks,
        changeImpact: handoffChangeImpact,
        trainingPlan: compactTrainingPlan(currentTrainingPlan.payload),
        externalChannelStatus,
        moduleAbsorption,
        learningSedimentation,
        selfRepairHands,
        text: buildNewWindowHandoffText({
          result,
          changeImpact: handoffChangeImpact,
          trainingPlan: compactTrainingPlan(currentTrainingPlan.payload),
          externalChannelStatus,
          moduleAbsorption,
          learningSedimentation,
          selfRepairHands,
          flowGraphEvidence: currentFlowEvidence,
        }),
        errors: {
          changeImpact: handoffSources?.[0].error,
          moduleAbsorption: handoffSources?.[1].error,
          learningSedimentation: handoffSources?.[2].error,
          externalChannelStatus: handoffSources?.[3].error,
        },
      }
    : undefined;
  const outputResult = options.handoff ? { ...result, handoffForNewWindow } : result;

  process.stdout.write(
    options.json
      ? `${JSON.stringify(outputResult, null, 2)}\n`
      : options.handoff
        ? (handoffForNewWindow?.text ?? "")
        : [
            `lcx context recovery ${result.ok ? "ok" : "failed"}`,
            `passed=${result.summary.passed} failed=${result.summary.failed} total=${result.summary.total}`,
            ...failed.map((check) => `- ${check.id}: ${check.summary}`),
          ].join("\n") + "\n",
  );
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
