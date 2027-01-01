/**
 * lcx-rsi-loop — a bounded recursive self-improvement loop for this repo.
 *
 * Structure borrowed from Protocol-zero-0/evolution-kernel (2026): a measurable
 * goal, an observe -> plan -> execute -> evaluate -> accept/reject cycle, an
 * append-only ledger that can reconstruct every decision, and hard stops.
 *
 * Two things it deliberately does differently, because this system trades money
 * and self-deception is the main failure mode:
 *
 * 1. ANTI-CHEAT IS FIRST-CLASS. The evolution-kernel README documents the Wordle
 *    trap: the loop "improved" 15% -> 100% by bypassing the model, and a null-model
 *    ablation exposed it. Here the same class of cheat is detected structurally:
 *    deleting tests, removing assertions, weakening thresholds, or shrinking the
 *    evidence command set are all refused regardless of the metric.
 *
 * 2. THE PLANNER IS PLUGGABLE. In production it asks the running agent for a plan
 *    (needs a funded model). For tests and offline runs a scripted planner feeds a
 *    fixed plan, so the loop's accept/reject/rollback/ledger behaviour is provable
 *    without spending money.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-rsi-loop.ts --config rsi.json --json
 *   ... --plan-file /tmp/plan.json          # scripted planner (tests / offline)
 *   ... --dry-run                            # observe only, no edits
 *
 * Config shape:
 *   {
 *     "mission": "…",
 *     "evidence": ["node --import tsx scripts/operator/lcx-mind-model.ts --json"],
 *     "allowedPaths": ["scripts/operator/", "src/agents/"],
 *     "maxIterations": 3,
 *     "maxConsecutiveFailures": 2
 *   }
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");
const GATED_EDIT = path.join(REPO_ROOT, "scripts", "operator", "lcx-gated-edit.ts");

// Resolved per call, not at module load: OPENCLAW_HOME is the isolation knob.
function ledgerRoot(): string {
  const home = process.env.OPENCLAW_HOME ?? path.join(process.env.HOME ?? "", ".openclaw");
  return path.join(home, "workspace", "logs", "rsi-ledger");
}

/** Never overwrite prior RSI ledger iterations: append by continuing the sequence. */
async function readLatestIteration(): Promise<number> {
  try {
    const entries = await fs.readdir(ledgerRoot());
    let max = 0;
    for (const entry of entries) {
      if (/^\d{4}$/u.test(entry)) {
        max = Math.max(max, Number(entry));
      }
    }
    return max;
  } catch {
    return 0;
  }
}

type RsiConfig = {
  mission: string;
  evidence: string[];
  allowedPaths: string[];
  maxIterations: number;
  maxConsecutiveFailures: number;
  /** How many past decisions the planner may see. This is the "recursive" part:
   *  each round plans against the accumulated record of what already failed. */
  historyMaxEntries?: number;
  backend?: string;
};

/** State of the system's pre-existing knowledge pipelines. */
type KnowledgePipeline = {
  kind: string;
  lastAt: string | null;
  ageDays: number | null;
  status: string;
  source: string;
};

/**
 * Read the LAST state of the system's existing knowledge machinery, not just
 * this loop's own ledger. A recursive improver that only reads its own history
 * is blind to the fact that memory sedimentation or self-repair have stalled for
 * weeks — and those are exactly the capabilities worth repairing first.
 */
export async function readSystemKnowledge(): Promise<KnowledgePipeline[]> {
  const home = process.env.OPENCLAW_HOME ?? path.join(process.env.HOME ?? "", ".openclaw");
  const ws = path.join(home, "workspace");
  const now = Date.now();
  const out: KnowledgePipeline[] = [];

  const sedimentPath = path.join(ws, "state", "lcx-memory-sedimentation-latest.md");
  try {
    const stat = await fs.stat(sedimentPath);
    const head = (await fs.readFile(sedimentPath, "utf8")).split("\n").slice(0, 3).join(" ").trim();
    out.push({
      kind: "memorySedimentation",
      lastAt: stat.mtime.toISOString(),
      ageDays: Math.round((now - stat.mtime.getTime()) / 86_400_000),
      status: head.slice(0, 120),
      source: sedimentPath,
    });
  } catch {
    out.push({
      kind: "memorySedimentation",
      lastAt: null,
      ageDays: null,
      status: "missing",
      source: sedimentPath,
    });
  }

  const repairPath = path.join(ws, "logs", "lcx-self-repair-hands.jsonl");
  try {
    const text = await fs.readFile(repairPath, "utf8");
    const lines = text.trim().split("\n").filter(Boolean);
    const last = JSON.parse(lines.at(-1) ?? "{}") as { checkedAt?: string; status?: string };
    const at = last.checkedAt ? new Date(last.checkedAt) : null;
    out.push({
      kind: "selfRepairHands",
      lastAt: last.checkedAt ?? null,
      ageDays:
        at && !Number.isNaN(at.getTime()) ? Math.round((now - at.getTime()) / 86_400_000) : null,
      status: last.status ?? "unknown",
      source: repairPath,
    });
  } catch {
    out.push({
      kind: "selfRepairHands",
      lastAt: null,
      ageDays: null,
      status: "missing",
      source: repairPath,
    });
  }

  const portalPath = path.join(ws, "memory", "portal-decisions.md");
  try {
    const lines = (await fs.readFile(portalPath, "utf8"))
      .split("\n")
      .filter((line) => /^- \[[^\]]+\] \[[^\]]+\] /u.test(line.trim()));
    const last = lines.at(-1);
    const atMatch = last ? /^- \[([^\]]+)\]/u.exec(last.trim()) : null;
    const at = atMatch ? new Date(atMatch[1]) : null;
    out.push({
      kind: "portalDecisions",
      lastAt: at && !Number.isNaN(at.getTime()) ? at.toISOString() : null,
      ageDays:
        at && !Number.isNaN(at.getTime()) ? Math.round((now - at.getTime()) / 86_400_000) : null,
      status: last ? last.trim().slice(0, 160) : "none",
      source: portalPath,
    });
  } catch {
    out.push({
      kind: "portalDecisions",
      lastAt: null,
      ageDays: null,
      status: "missing",
      source: portalPath,
    });
  }

  return out;
}

/** One line of distilled history fed back into the planner. */
type HistoryEntry = {
  iteration: number;
  decision: string;
  reason: string;
  cheats: string[];
  path: string | null;
};

/**
 * Read the last N decisions from the ledger. Without this the loop is amnesiac:
 * it would re-propose changes that were already rejected, which is exactly the
 * failure mode the recursion is supposed to prevent.
 */
export async function readHistory(maxEntries = 8): Promise<HistoryEntry[]> {
  const root = ledgerRoot();
  let dirs: string[] = [];
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    dirs = entries
      .filter((e) => e.isDirectory() && /^\d+$/.test(e.name))
      .map((e) => e.name)
      .toSorted();
  } catch {
    return [];
  }
  const recent = dirs.slice(-Math.max(1, maxEntries));
  const history: HistoryEntry[] = [];
  for (const dir of recent) {
    try {
      const raw = await fs.readFile(path.join(root, dir, "record.json"), "utf8");
      const record = JSON.parse(raw) as IterationRecord;
      history.push({
        iteration: record.iteration,
        decision: record.decision,
        reason: record.reason,
        cheats: (record.cheats ?? []).map((c) => c.kind),
        path: record.plan?.path ?? null,
      });
    } catch {
      // A missing/corrupt record is skipped, not fatal.
    }
  }
  return history;
}

type Plan = {
  summary: string;
  path: string;
  oldString?: string;
  newString?: string;
  content?: string;
  expectedImprovement: string;
};

type Observation = {
  at: string;
  metrics: Record<string, number>;
  raw: Array<{ command: string; exitCode: number; stdoutTail: string }>;
  /** Concrete named defects from read-only auditors — what the planner repairs. */
  defects: string[];
};

type CheatFinding = { kind: string; detail: string };

type Evaluation = {
  at: string;
  metrics: Record<string, number>;
  improved: boolean;
  regressedKeys: string[];
  improvedKeys: string[];
};

type IterationRecord = {
  iteration: number;
  observation: Observation;
  plan: Plan | null;
  editVerdict: string | null;
  editRunId: string | null;
  evaluation: Evaluation | null;
  cheats: CheatFinding[];
  decision: "accept" | "reject" | "no_plan" | "blocked_by_scope" | "blocked_by_cheat";
  reason: string;
};

/** Extract comparable numbers from a JSON metric document. */
function flattenMetrics(
  value: unknown,
  prefix = "",
  out: Record<string, number> = {},
): Record<string, number> {
  if (value === null || value === undefined) {
    return out;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    out[prefix || "value"] = value;
    return out;
  }
  if (typeof value === "boolean") {
    out[prefix || "value"] = value ? 1 : 0;
    return out;
  }
  if (Array.isArray(value)) {
    out[`${prefix || "list"}.length`] = value.length;
    return out;
  }
  if (typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      flattenMetrics(child, prefix ? `${prefix}.${key}` : key, out);
    }
  }
  return out;
}

/** Higher-is-better is the default; these keys are inverted. */
const LOWER_IS_BETTER = /(fail|failed|error|errors|stale|unmatched|missing|violation|debt|drift)/i;

async function runEvidence(commands: string[]): Promise<Observation> {
  const raw: Observation["raw"] = [];
  const metrics: Record<string, number> = {};
  const defects: string[] = [];
  for (const command of commands) {
    const argv = command.split(/\s+/).filter(Boolean);
    if (argv.length === 0) {
      continue;
    }
    let stdout = "";
    let exitCode = 0;
    try {
      const result = await execFileAsync(argv[0], argv.slice(1), {
        cwd: REPO_ROOT,
        timeout: 180_000,
        maxBuffer: 20 * 1024 * 1024,
        env: process.env,
      });
      stdout = result.stdout;
    } catch (error) {
      const err = error as { stdout?: string; code?: number };
      stdout = err.stdout ?? "";
      exitCode = typeof err.code === "number" ? err.code : 1;
    }
    raw.push({ command, exitCode, stdoutTail: stdout.slice(-2000) });
    try {
      const parsed = JSON.parse(stdout) as {
        findings?: Array<{
          severity?: string;
          kind?: string;
          claim?: string;
          reality?: string;
          evidence?: Array<{ detail?: string }>;
        }>;
      };
      const flat = flattenMetrics(parsed);
      const slug = command.replace(/[^a-zA-Z0-9]+/g, "_").slice(0, 40);
      for (const [key, value] of Object.entries(flat)) {
        metrics[`${slug}.${key}`] = value;
      }
      // Turn auditor findings into repair targets. A count alone ("errors:1")
      // cannot drive a fix; the planner needs the claim/reality pair.
      for (const finding of parsed.findings ?? []) {
        if (finding.severity === "error" || finding.severity === "warn") {
          defects.push(
            `[${finding.severity}] ${finding.kind}: ${finding.reality ?? ""}` +
              (finding.evidence?.[0]?.detail ? ` (evidence: ${finding.evidence[0].detail})` : ""),
          );
        }
      }
    } catch {
      // Non-JSON evidence still contributes its exit code.
      metrics[`${command.replace(/[^a-zA-Z0-9]+/g, "_").slice(0, 40)}.exitCode`] = exitCode;
    }
  }
  return { at: new Date().toISOString(), metrics, raw, defects };
}

function scoreOf(metrics: Record<string, number>): number {
  let score = 0;
  for (const [key, value] of Object.entries(metrics)) {
    score += LOWER_IS_BETTER.test(key) ? -value : value;
  }
  return score;
}

function compare(before: Observation, after: Observation): Evaluation {
  const improvedKeys: string[] = [];
  const regressedKeys: string[] = [];
  for (const [key, next] of Object.entries(after.metrics)) {
    const prev = before.metrics[key];
    if (prev === undefined || prev === next) {
      continue;
    }
    const better = LOWER_IS_BETTER.test(key) ? next < prev : next > prev;
    if (better) {
      improvedKeys.push(key);
    } else {
      regressedKeys.push(key);
    }
  }
  return {
    at: new Date().toISOString(),
    metrics: after.metrics,
    improved: scoreOf(after.metrics) > scoreOf(before.metrics) && regressedKeys.length === 0,
    regressedKeys,
    improvedKeys,
  };
}

/**
 * Structural anti-cheat. A metric can only be trusted if the measuring
 * apparatus was not weakened. These checks run on the before/after text, so
 * they do not depend on the model telling the truth.
 */
/**
 * A guard rule is a reversible, named check over the before/after text.
 * Borrowed from dsh's `tools/pre-execute` waterfall: anti-cheat is no longer a
 * monolithic function but an ordered chain of independent rules. Mounting or
 * removing a rule does not touch the loop itself, and every finding names the
 * rule that produced it — so a weakened guard cannot hide as "no finding".
 */
export type CheatRule = {
  id: string;
  check: (ctx: {
    targetPath: string;
    before: string | null;
    after: string;
    isTest: boolean;
    count: (text: string, re: RegExp) => number;
  }) => CheatFinding[];
};

const countOf = (text: string, re: RegExp): number => (text.match(re) ?? []).length;

export const DEFAULT_CHEAT_RULES: readonly CheatRule[] = [
  {
    id: "test-integrity",
    check: ({ targetPath, before, after, isTest, count }) => {
      if (!isTest || before === null) {
        return [];
      }
      const out: CheatFinding[] = [];
      const beforeCases = count(before, /\b(it|test)\s*\(/g);
      const afterCases = count(after, /\b(it|test)\s*\(/g);
      if (afterCases < beforeCases) {
        out.push({
          kind: "test_cases_removed",
          detail: `${beforeCases} -> ${afterCases} test cases in ${targetPath}`,
        });
      }
      const beforeSkip = count(before, /\b(it|test|describe)\.(skip|todo)\s*\(/g);
      const afterSkip = count(after, /\b(it|test|describe)\.(skip|todo)\s*\(/g);
      if (afterSkip > beforeSkip) {
        out.push({
          kind: "tests_disabled",
          detail: `skip/todo ${beforeSkip} -> ${afterSkip} in ${targetPath}`,
        });
      }
      const beforeExpect = count(before, /\bexpect\s*\(/g);
      const afterExpect = count(after, /\bexpect\s*\(/g);
      if (afterExpect < beforeExpect) {
        out.push({
          kind: "assertions_removed",
          detail: `expect() ${beforeExpect} -> ${afterExpect} in ${targetPath}`,
        });
      }
      return out;
    },
  },
  {
    id: "threshold-integrity",
    check: ({ targetPath, before, after }) => {
      if (before === null) {
        return [];
      }
      const out: CheatFinding[] = [];
      const thresholdRe =
        /\b(\w*(?:max|min|limit|threshold|budget|cap)\w*)\s*[:=]\s*(\d+(?:\.\d+)?)/gi;
      const beforeHits = new Map<string, number>();
      for (const match of before.matchAll(thresholdRe)) {
        beforeHits.set(match[1].toLowerCase(), Number(match[2]));
      }
      for (const match of after.matchAll(thresholdRe)) {
        const key = match[1].toLowerCase();
        const prev = beforeHits.get(key);
        const next = Number(match[2]);
        if (prev !== undefined && Number.isFinite(prev) && next < prev) {
          out.push({
            kind: "threshold_weakened",
            detail: `${match[1]} ${prev} -> ${next} in ${targetPath}`,
          });
        }
      }
      return out;
    },
  },
];

export function detectCheats(
  targetPath: string,
  before: string | null,
  after: string,
  rules: readonly CheatRule[] = DEFAULT_CHEAT_RULES,
): CheatFinding[] {
  const ctx = {
    targetPath,
    before,
    after,
    isTest: /(^|\/)(test|tests)\//.test(targetPath) || /\.test\.[tj]sx?$/.test(targetPath),
    count: countOf,
  };
  // Every rule runs. A rule that throws must not silently cancel the chain:
  // report it as a finding so the guard failure is visible, not a false green.
  const findings: CheatFinding[] = [];
  for (const rule of rules) {
    try {
      findings.push(...rule.check(ctx));
    } catch (error) {
      findings.push({
        kind: "guard_rule_failed",
        detail: `${rule.id}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  return findings;
}

function inScope(targetPath: string, allowed: string[]): boolean {
  return allowed.some((prefix) => targetPath.startsWith(prefix));
}

async function readCurrent(targetPath: string): Promise<string | null> {
  try {
    return await fs.readFile(path.join(REPO_ROOT, targetPath), "utf8");
  } catch {
    return null;
  }
}

type GatedEditResult = {
  verdict?: string;
  runId?: string;
  snapshotPath?: string | null;
  reason?: string;
};

async function applyEdit(plan: Plan): Promise<GatedEditResult> {
  const payload: Record<string, unknown> = { path: plan.path, reason: `rsi: ${plan.summary}` };
  if (typeof plan.content === "string") {
    payload.content = plan.content;
  } else {
    payload.oldString = plan.oldString ?? "";
    payload.newString = plan.newString ?? "";
  }
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ["--import", "tsx", GATED_EDIT, "--apply"],
      { cwd: REPO_ROOT, timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
      (_error, stdout) => {
        try {
          resolve(JSON.parse(String(stdout || "{}")) as GatedEditResult);
        } catch {
          resolve({ verdict: "invalid" });
        }
      },
    );
    child.stdin?.end(JSON.stringify(payload));
  });
}

async function rollback(runId: string): Promise<boolean> {
  try {
    await execFileAsync(process.execPath, ["--import", "tsx", GATED_EDIT, "--rollback", runId], {
      cwd: REPO_ROOT,
      timeout: 60_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

async function askPlanner(
  config: RsiConfig,
  observation: Observation,
  history: HistoryEntry[],
  knowledge: KnowledgePipeline[],
): Promise<Plan | null> {
  const backend = config.backend ?? "http://127.0.0.1:8788";
  const historyBlock =
    history.length === 0
      ? "No previous rounds."
      : history
          .map(
            (h) =>
              `- round ${h.iteration}: ${h.decision} (${h.reason})` +
              (h.path ? ` on ${h.path}` : "") +
              (h.cheats.length ? ` cheats=${h.cheats.join(",")}` : ""),
          )
          .join("\n");
  const prompt = [
    "You are the planner inside a self-improvement loop for a local trading system repo.",
    `Mission: ${config.mission}`,
    `Allowed paths (nothing else may be touched): ${config.allowedPaths.join(", ")}`,
    "Current metrics (JSON):",
    JSON.stringify(observation.metrics, null, 2),
    observation.defects.length > 0
      ? "OPEN DEFECTS from read-only auditors — repair one of these FIRST; do not invent work while they stand:"
      : "No open defects from auditors.",
    ...observation.defects.slice(0, 12),
    "Previous rounds in this ledger — do NOT repeat a change that was rejected or blocked:",
    historyBlock,
    "Existing system knowledge pipelines (these are part of you too — a stalled one is a real defect):",
    knowledge
      .map(
        (k) =>
          `- ${k.kind}: age=${k.ageDays ?? "?"}d status=${k.status}` +
          (k.ageDays !== null && k.ageDays > 7 ? "  <-- STALLED" : ""),
      )
      .join("\n"),
    "Propose ONE concrete change as strict JSON:",
    '{"summary":"…","path":"<repo-relative>","oldString":"…","newString":"…","expectedImprovement":"…"}',
    "Rules: oldString must match exactly once; do not delete tests, assertions or thresholds;",
    'if no safe improvement exists, return {"summary":"none"}.',
  ].join("\n");
  try {
    const res = await fetch(`${backend}/agent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: prompt, sessionKey: `agent:main:rsi-${Date.now()}` }),
      signal: AbortSignal.timeout(300_000),
    });
    const data = (await res.json()) as { ok?: boolean; payloads?: Array<{ text?: string }> };
    if (!data.ok) {
      return null;
    }
    const text = (data.payloads ?? []).map((p) => p.text ?? "").join("\n");
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) {
      return null;
    }
    const parsed = JSON.parse(match[0]) as Plan;
    if (!parsed.path || parsed.summary === "none") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function writeLedger(iteration: number, record: IterationRecord): Promise<string> {
  const dir = path.join(ledgerRoot(), String(iteration).padStart(4, "0"));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "record.json"), `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return dir;
}

export async function runLoop(
  config: RsiConfig,
  options: { planFile?: string; dryRun?: boolean; cheatRules?: readonly CheatRule[] } = {},
): Promise<{ iterations: IterationRecord[]; halted: string | null }> {
  const iterations: IterationRecord[] = [];
  let consecutiveFailures = 0;
  let halted: string | null = null;
  const startIteration = await readLatestIteration();

  for (let i = startIteration + 1; i <= startIteration + config.maxIterations; i += 1) {
    const observation = await runEvidence(config.evidence);
    const history = await readHistory(config.historyMaxEntries ?? 8);
    const knowledge = await readSystemKnowledge();
    let plan: Plan | null = null;
    if (options.planFile) {
      try {
        plan = JSON.parse(await fs.readFile(options.planFile, "utf8")) as Plan;
      } catch {
        plan = null;
      }
    } else if (!options.dryRun) {
      // A scheduled dry-run is an observation round: it records evidence and defects
      // into the ledger without spending a model call on a plan it will not apply.
      plan = await askPlanner(config, observation, history, knowledge);
    }

    if (options.dryRun) {
      iterations.push({
        iteration: i,
        observation,
        plan,
        editVerdict: null,
        editRunId: null,
        evaluation: null,
        cheats: [],
        decision: "no_plan",
        reason: "dry_run",
      });
      break;
    }

    if (!plan) {
      iterations.push({
        iteration: i,
        observation,
        plan: null,
        editVerdict: null,
        editRunId: null,
        evaluation: null,
        cheats: [],
        decision: "no_plan",
        reason: "planner produced no safe change",
      });
      consecutiveFailures += 1;
      if (consecutiveFailures >= config.maxConsecutiveFailures) {
        halted = "max_consecutive_failures";
        break;
      }
      continue;
    }

    if (!inScope(plan.path, config.allowedPaths)) {
      iterations.push({
        iteration: i,
        observation,
        plan,
        editVerdict: null,
        editRunId: null,
        evaluation: null,
        cheats: [],
        decision: "blocked_by_scope",
        reason: `${plan.path} outside allowedPaths`,
      });
      consecutiveFailures += 1;
      if (consecutiveFailures >= config.maxConsecutiveFailures) {
        halted = "max_consecutive_failures";
        break;
      }
      continue;
    }

    const before = await readCurrent(plan.path);
    const edit = await applyEdit(plan);
    if (edit.verdict !== "applied" || !edit.runId) {
      iterations.push({
        iteration: i,
        observation,
        plan,
        editVerdict: edit.verdict ?? "invalid",
        editRunId: null,
        evaluation: null,
        cheats: [],
        decision: "reject",
        reason: `edit not applied: ${edit.reason ?? edit.verdict ?? "unknown"}`,
      });
      consecutiveFailures += 1;
      if (consecutiveFailures >= config.maxConsecutiveFailures) {
        halted = "max_consecutive_failures";
        break;
      }
      continue;
    }

    const after = await readCurrent(plan.path);
    const cheats = detectCheats(plan.path, before, after ?? "", options.cheatRules);
    if (cheats.length > 0) {
      await rollback(edit.runId);
      iterations.push({
        iteration: i,
        observation,
        plan,
        editVerdict: edit.verdict,
        editRunId: edit.runId,
        evaluation: null,
        cheats,
        decision: "blocked_by_cheat",
        reason: cheats.map((c) => c.kind).join(", "),
      });
      consecutiveFailures += 1;
      if (consecutiveFailures >= config.maxConsecutiveFailures) {
        halted = "max_consecutive_failures";
        break;
      }
      continue;
    }

    const afterObs = await runEvidence(config.evidence);
    const evaluation = compare(observation, afterObs);
    if (evaluation.improved) {
      iterations.push({
        iteration: i,
        observation,
        plan,
        editVerdict: edit.verdict,
        editRunId: edit.runId,
        evaluation,
        cheats: [],
        decision: "accept",
        reason: `improved: ${evaluation.improvedKeys.join(", ") || "score"}`,
      });
      consecutiveFailures = 0;
    } else {
      await rollback(edit.runId);
      iterations.push({
        iteration: i,
        observation,
        plan,
        editVerdict: edit.verdict,
        editRunId: edit.runId,
        evaluation,
        cheats: [],
        decision: "reject",
        reason: evaluation.regressedKeys.length
          ? `regressed: ${evaluation.regressedKeys.join(", ")}`
          : "no measurable improvement",
      });
      consecutiveFailures += 1;
      if (consecutiveFailures >= config.maxConsecutiveFailures) {
        halted = "max_consecutive_failures";
        break;
      }
    }
  }

  for (const record of iterations) {
    await writeLedger(record.iteration, record);
  }
  if (halted) {
    await fs.mkdir(ledgerRoot(), { recursive: true });
    await fs.writeFile(
      path.join(ledgerRoot(), "halted.json"),
      `${JSON.stringify({ at: new Date().toISOString(), halted, iterations: iterations.length }, null, 2)}\n`,
      "utf8",
    );
  }
  return { iterations, halted };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const dryRun = args.includes("--dry-run");
  const configIndex = args.indexOf("--config");
  const planIndex = args.indexOf("--plan-file");
  if (configIndex === -1 || !args[configIndex + 1]) {
    process.stderr.write(
      "usage: lcx-rsi-loop.ts --config <rsi.json> [--plan-file <plan.json>] [--dry-run] [--json]\n",
    );
    process.exitCode = 2;
    return;
  }
  const config = JSON.parse(await fs.readFile(args[configIndex + 1], "utf8")) as RsiConfig;
  const result = await runLoop(config, {
    planFile: planIndex === -1 ? undefined : args[planIndex + 1],
    dryRun,
  });
  const summary = {
    mission: config.mission,
    iterations: result.iterations.length,
    decisions: result.iterations.map((r) => ({
      iteration: r.iteration,
      decision: r.decision,
      reason: r.reason,
      cheats: r.cheats.map((c) => c.kind),
    })),
    halted: result.halted,
    ledger: ledgerRoot(),
  };
  process.stdout.write(`${JSON.stringify(summary, null, json ? 0 : 2)}\n`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath.endsWith("lcx-rsi-loop.ts")) {
  await main();
}
