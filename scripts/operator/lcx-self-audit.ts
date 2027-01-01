/**
 * lcx-self-audit — find where what the system SAYS differs from what IS.
 *
 * The owner's recurring correction is not "you were wrong" but "you were wrong
 * and then explained it away". This tool exists to make the mismatch mechanical:
 * it compares declarations (docs, memory, top-level status) against reality
 * (files on disk, the MCP tool surface, business fields inside run records) and
 * returns findings with the exact evidence on both sides.
 *
 * It is READ-ONLY. It does not fix anything — that is gated_edit's job, driven by
 * the RSI loop. Its job is the "recognise I am wrong" step of the loop.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-self-audit.ts --json [--write]
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describeUnreadableSource, isAbsentFailure } from "../../src/infra/unreadable-source.js";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");
const WORKSPACE = path.join(process.env.HOME ?? "", ".openclaw", "workspace");
const OUT_PATH = path.join(REPO_ROOT, "state", "finance", "self-audit-latest.json");

export type Severity = "error" | "warn" | "info";
export type Finding = {
  id: string;
  severity: Severity;
  kind: string;
  claim: string;
  reality: string;
  evidence: Array<{ source: string; detail: string }>;
};

export type AuditReport = {
  schemaVersion: "lcx_self_audit_v1";
  at: string;
  boundary: "read_only_self_audit";
  findings: Finding[];
  counts: Record<Severity, number>;
};

function makeReport(findings: Finding[]): AuditReport {
  const counts: Record<Severity, number> = { error: 0, warn: 0, info: 0 };
  for (const f of findings) {
    counts[f.severity] += 1;
  }
  return {
    schemaVersion: "lcx_self_audit_v1",
    at: new Date().toISOString(),
    boundary: "read_only_self_audit",
    findings,
    counts,
  };
}

/** Extract repo-relative paths from docs so we can check they still exist. */
async function checkDeclaredPaths(findings: Finding[]): Promise<void> {
  const docs = [
    path.join(WORKSPACE, "TOOLS.md"),
    path.join(WORKSPACE, "MEMORY.md"),
    path.join(REPO_ROOT, "AGENTS.md"),
  ];
  for (const doc of docs) {
    let text = "";
    try {
      text = await fs.readFile(doc, "utf8");
    } catch {
      continue;
    }
    const matches = new Set<string>();
    for (const m of text.matchAll(
      /(?:scripts\/operator|src\/agents|test\/operator)\/[A-Za-z0-9_./-]+\.(?:ts|mjs|html|json)/g,
    )) {
      matches.add(m[0]);
    }
    const missing: string[] = [];
    for (const rel of matches) {
      try {
        await fs.access(path.join(REPO_ROOT, rel));
      } catch {
        missing.push(rel);
      }
    }
    if (missing.length > 0) {
      findings.push({
        id: `declared-path-missing:${path.basename(doc)}`,
        severity: "error",
        kind: "declared_path_missing",
        claim: `${path.basename(doc)} references ${matches.size} repo paths as if they exist`,
        reality: `${missing.length} of them do not exist on disk`,
        evidence: missing.slice(0, 10).map((rel) => ({ source: doc, detail: rel })),
      });
    }
  }
}

/** Top-level ok:true is not business success. Find runs that "succeeded" empty. */
async function checkSucceededButEmpty(findings: Finding[]): Promise<void> {
  const runsPath = path.join(REPO_ROOT, "state", "finance", "daily-cycle-runs.jsonl");
  let text: string;
  try {
    text = await fs.readFile(runsPath, "utf8");
  } catch {
    return;
  }
  const lines = text.trim().split("\n").filter(Boolean).slice(-40);
  const offenders: Array<{ at: string; detail: string }> = [];
  for (const line of lines) {
    try {
      const run = JSON.parse(line) as {
        firedAt?: string;
        etDate?: string;
        mode?: string;
        status?: string;
        ok?: boolean;
        execution?: {
          tradeIntentCount?: number | null;
          reportedPlacements?: number | null;
          refusalCount?: number | null;
        } | null;
      };
      const exec = run.execution;
      if (
        run.ok === true &&
        run.status === "succeeded" &&
        exec &&
        exec.tradeIntentCount === null &&
        (exec.reportedPlacements ?? 0) === 0 &&
        (exec.refusalCount ?? 0) === 0 &&
        run.mode === "day"
      ) {
        offenders.push({
          at: run.firedAt ?? run.etDate ?? "?",
          detail: `ok=true status=succeeded but tradeIntentCount=null placements=0 refusals=0 (${run.etDate ?? "?"} ${run.mode ?? "?"})`,
        });
      }
    } catch {
      // skip corrupt lines
    }
  }
  if (offenders.length > 0) {
    findings.push({
      id: "succeeded-but-empty",
      severity: "error",
      kind: "false_success",
      claim: "run records report ok=true / status=succeeded",
      reality: `${offenders.length} day runs in the last 40 produced no intents, no placements and no refusals`,
      evidence: offenders
        .slice(0, 5)
        .map((o) => ({ source: runsPath, detail: `${o.at}: ${o.detail}` })),
    });
  }
}

/** Start one MCP stdio server and ask it for its own tools/list. */
function listMcpServerTools(
  command: string,
  args: string[],
  cwd: string | undefined,
  env: Record<string, string>,
): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let settled = false;
    let buffer = "";
    const finish = (tools: string[] | undefined) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        child.kill("SIGTERM");
      } catch {
        // already gone
      }
      resolve(tools);
    };
    const timer = setTimeout(() => finish(undefined), 20_000);
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        try {
          const frame = JSON.parse(trimmed) as {
            id?: number;
            result?: { tools?: Array<{ name?: string }> };
          };
          if (frame.id === 2 && Array.isArray(frame.result?.tools)) {
            finish(
              frame.result.tools
                .map((tool) => tool.name)
                .filter((name): name is string => typeof name === "string"),
            );
            return;
          }
        } catch {
          // partial/non-JSON line; keep reading
        }
      }
    });
    child.on("error", () => finish(undefined));
    child.on("exit", () => finish(undefined));
    const send = (frame: unknown) => {
      try {
        child.stdin.write(`${JSON.stringify(frame)}\n`);
      } catch {
        // child exited between writes
      }
    };
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "lcx-self-audit", version: "0.0.0" },
      },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  });
}

/**
 * The live cockpit is DSH; its model reaches LCX tools through the mcp-lcx stdio
 * server declared in the DSH profile patch. Probing that server is the truthful
 * read of "the tool surface the model actually has" when the OpenClaw gateway
 * has no MCP servers configured.
 */
async function listDshCockpitMcpTools(): Promise<{ tools: string[]; source: string } | undefined> {
  const dshHome =
    process.env.DSH_HOME ??
    path.join(process.env.HOME ?? "", ".openclaw", "workspace", "state", "dsh");
  const patchPath = path.join(dshHome, "profiles", "web", "cordis.patch.yml");
  let text: string;
  try {
    text = await fs.readFile(patchPath, "utf8");
  } catch {
    return undefined;
  }
  const { parse } = await import("yaml");
  let doc: unknown;
  try {
    doc = parse(text, {
      customTags: [{ tag: "tag:yaml.org,2002:js", resolve: (value: string) => value }],
    });
  } catch {
    return undefined;
  }
  const entries: Array<Record<string, unknown>> = [];
  if (Array.isArray(doc)) {
    for (const item of doc) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const row = item as Record<string, unknown>;
      if (Array.isArray(row.insert)) {
        for (const nested of row.insert) {
          if (nested && typeof nested === "object") {
            entries.push(nested as Record<string, unknown>);
          }
        }
      } else {
        entries.push(row);
      }
    }
  }
  const entry = entries.find((row) => row.id === "mcp-lcx");
  const config = entry?.config as
    | {
        command?: unknown;
        args?: unknown;
        cwd?: unknown;
        env?: unknown;
      }
    | undefined;
  if (typeof config?.command !== "string" || !Array.isArray(config.args)) {
    return undefined;
  }
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  // !!js env expressions are left to the defaults the DSH launcher already supplies.
  env.OPENCLAW_HOME = env.OPENCLAW_HOME ?? path.join(process.env.HOME ?? "", ".openclaw");
  env.DSH_INTEGRATION = env.DSH_INTEGRATION ?? "lcx";
  const tools = await listMcpServerTools(
    config.command,
    config.args.filter((arg): arg is string => typeof arg === "string"),
    typeof config.cwd === "string" ? config.cwd : undefined,
    env,
  );
  if (!tools) {
    return undefined;
  }
  return { tools, source: `mcp-lcx tools/list (${patchPath})` };
}

/** A tool the system claims to have but cannot see is the same as no tool. */
async function checkDeclaredTools(findings: Finding[]): Promise<void> {
  const toolsMd = path.join(WORKSPACE, "TOOLS.md");
  let text = "";
  try {
    text = await fs.readFile(toolsMd, "utf8");
  } catch {
    return;
  }
  const claimed = new Set<string>();
  for (const m of text.matchAll(
    /\b(gated_read|gated_edit|gated_edit_rollback|gated_edit_list|verify_run|analysis_run)\b/g,
  )) {
    claimed.add(m[1]);
  }
  if (claimed.size === 0) {
    return;
  }
  // Ask the surface the model actually uses. In the DSH cockpit that is the mcp-lcx
  // stdio server; fall back to the OpenClaw gateway's MCP registry when absent.
  let surface: { tools: string[]; source: string } | undefined;
  let failure: string | undefined;
  try {
    surface = await listDshCockpitMcpTools();
  } catch (error) {
    failure = `dsh mcp-lcx tools/list failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!surface) {
    try {
      const { createOpenClawTools } = await import("../../src/agents/openclaw-tools.ts");
      const { loadConfig } = await import("../../src/config/config.ts");
      const tools = createOpenClawTools({
        config: loadConfig(),
        workspaceDir: WORKSPACE,
      });
      const listTool = tools.find((t) => t.name === "mcp_list_tools");
      if (listTool) {
        const res = await listTool.execute("probe", { server: "gated_edit" });
        const outer = JSON.parse(JSON.stringify(res)) as { content?: Array<{ text?: string }> };
        const declared = JSON.parse(outer?.content?.[0]?.text ?? "{}") as {
          tools?: Array<{ name: string }>;
        };
        surface = {
          tools: (declared.tools ?? []).map((t) => t.name),
          source: "mcp_list_tools(gated_edit)",
        };
      } else {
        failure = failure ?? "mcp_list_tools is not in the OpenClaw tool surface";
      }
    } catch (error) {
      failure =
        failure ??
        `mcp_list_tools(gated_edit) failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if (!surface) {
    // An audit must report an unreachable surface, never die on it: a throw here
    // would skip every remaining check and read as "no problems found".
    findings.push({
      id: "declared-tool-surface-unreachable",
      severity: "error",
      kind: "declared_tool_surface_unreachable",
      claim: "TOOLS.md documents gated_edit tools that the live MCP tool surface must expose",
      reality: `no live MCP tool surface could be probed (${failure ?? "unknown"})`,
      evidence: [{ source: toolsMd, detail: `claimed: ${[...claimed].join(", ")}` }],
    });
    return;
  }
  const names = new Set(surface.tools);
  const absent = [...claimed].filter((name) => !names.has(name));
  if (absent.length > 0) {
    findings.push({
      id: "declared-tool-absent",
      severity: "error",
      kind: "declared_tool_absent",
      claim: `TOOLS.md documents ${claimed.size} gated_edit tools`,
      reality: `${absent.length} are absent from the live MCP tool surface`,
      evidence: absent.map((name) => ({ source: surface.source, detail: name })),
    });
  }
}

/** Old conclusions in memory must be marked stale, not silently inherited. */
async function checkStaleMemory(findings: Finding[]): Promise<void> {
  const memoryPath = path.join(WORKSPACE, "MEMORY.md");
  let text = "";
  try {
    text = await fs.readFile(memoryPath, "utf8");
  } catch {
    return;
  }
  const today = new Date();
  const stale: Array<{ source: string; detail: string }> = [];
  for (const line of text.split("\n")) {
    const m = /(\d{4})-(\d{2})-(\d{2})/u.exec(line);
    if (!m) {
      continue;
    }
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    const ageDays = (today.getTime() - d.getTime()) / 86_400_000;
    if (ageDays > 30 && /\b(恒|永远|始终|一直|已证伪|结论)\b/u.test(line)) {
      stale.push({
        source: "MEMORY.md",
        detail: `${ageDays.toFixed(0)}d old absolute claim: ${line.trim().slice(0, 100)}`,
      });
    }
  }
  if (stale.length > 0) {
    findings.push({
      id: "stale-absolute-memory",
      severity: "warn",
      kind: "stale_absolute_claim",
      claim: "MEMORY.md contains absolute conclusions",
      reality: `${stale.length} are older than 30 days and may have been superseded by live state`,
      evidence: stale.slice(0, 6),
    });
  }
}

/**
 * A feed that reports ok:true while pointing at the same aging artifact is a
 * false green. This is the documented `no_new_items` trap: reading failed (or a
 * stale snapshot was read), the watermark advanced, and the feed kept saying OK.
 * Compare what the artifact CLAIMS about its source with the real source file.
 */
async function checkStaleKnowledgePipelines(findings: Finding[]): Promise<void> {
  const ws = path.join(process.env.HOME ?? "", ".openclaw", "workspace");
  const artifactPath = path.join(ws, "state", "lcx-memory-sedimentation-latest.md");
  const sourcePath = path.join(ws, "state", "lcx-local-operator-latest.json");
  const feedPath = path.join(ws, "logs", "lcx-sedimentation-feed.jsonl");

  let artifact = "";
  let sourceText = "";
  try {
    artifact = await fs.readFile(artifactPath, "utf8");
    sourceText = await fs.readFile(sourcePath, "utf8");
  } catch {
    return;
  }

  const claimed =
    /source\.checkedAt[：:=]\s*([0-9T:Z.-]+)/u.exec(artifact)?.[1] ??
    /lcx-local-operator-latest\.json：checkedAt\s*=\s*([0-9T:Z.-]+)/u.exec(artifact)?.[1];
  const real = JSON.parse(sourceText).checkedAt as string | undefined;
  if (!claimed || !real) {
    return;
  }
  const claimTime = new Date(claimed).getTime();
  const realTime = new Date(real).getTime();
  if (!Number.isFinite(claimTime) || !Number.isFinite(realTime) || realTime <= claimTime) {
    return;
  }
  const lagDays = (realTime - claimTime) / 86_400_000;
  if (lagDays <= 1) {
    return;
  }

  // Cross-check the feed: if it keeps saying ok while the artifact ages, that is
  // the false-green pattern rather than a one-off staleness.
  let feedSaysOk = false;
  let cohort = 0;
  try {
    const lines = (await fs.readFile(feedPath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .slice(-10);
    const okLines = lines.filter((l) => {
      try {
        return JSON.parse(l).ok === true;
      } catch {
        return false;
      }
    });
    feedSaysOk = okLines.length >= 5;
    cohort = okLines.length;
  } catch {
    feedSaysOk = true; // no feed is itself evidence we cannot trust the green
  }

  findings.push({
    id: "stale-sedimentation-false-green",
    severity: "error",
    kind: "false_green_knowledge_pipeline",
    claim: `sedimentation artifact says source checkedAt=${claimed} and feed reports ok=true (${cohort} recent entries)`,
    reality:
      `real source checkedAt=${real} is ${lagDays.toFixed(0)} days newer; the artifact is stale but ` +
      (feedSaysOk
        ? "the pipeline keeps reporting green"
        : "no trustworthy feed exists to explain why"),
    evidence: [
      { source: artifactPath, detail: `claimed source time: ${claimed}` },
      { source: sourcePath, detail: `actual source time: ${real}` },
      {
        source: feedPath,
        detail: `${cohort} recent ok=true entries pointing at an aging artifact`,
      },
    ],
  });
}

/** Live money is the only revenue path; a paper-only streak must be named. */
async function checkPaperOnlyExecution(findings: Finding[]): Promise<void> {
  const runsPath = path.join(REPO_ROOT, "state", "finance", "daily-cycle-runs.jsonl");
  let text: string;
  try {
    text = await fs.readFile(runsPath, "utf8");
  } catch {
    return;
  }
  const recent = text.trim().split("\n").filter(Boolean).slice(-20);
  let dayRuns = 0;
  const venues = new Set<string>();
  for (const line of recent) {
    try {
      const run = JSON.parse(line) as {
        mode?: string;
        execution?: { venue?: string | null } | null;
      };
      if (run.mode !== "day") {
        continue;
      }
      dayRuns += 1;
      if (run.execution?.venue) {
        venues.add(run.execution.venue);
      }
    } catch {
      // skip
    }
  }
  const hasLive = [...venues].some((v) => /live|real/i.test(v));
  if (dayRuns >= 3 && venues.size > 0 && !hasLive) {
    findings.push({
      id: "paper-only-execution",
      severity: "warn",
      kind: "paper_only_execution",
      claim: "the system reports successful trading days",
      reality: `all ${dayRuns} recent day runs used paper/simulation venues (${[...venues].join(", ")}); no live money path appears in the last 20 runs`,
      evidence: [
        { source: runsPath, detail: `venues across recent day runs: ${[...venues].join(", ")}` },
      ],
    });
  }
}

/**
 * A cron job's own state is the ground truth; a parallel feed saying ok:true is
 * not. Read the scheduled job records and report any that are failing, with the
 * actual lastError — this is how a 16-day silent failure becomes visible.
 */
async function checkFailingCronJobs(findings: Finding[]): Promise<void> {
  const jobsPath = path.join(process.env.HOME ?? "", ".openclaw", "cron", "jobs.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(jobsPath, "utf8"));
  } catch {
    return;
  }
  const jobs = (
    Array.isArray(parsed) ? parsed : ((parsed as { jobs?: unknown[] }).jobs ?? [])
  ) as Array<{
    name?: string;
    id?: string;
    enabled?: boolean;
    state?: {
      lastRunStatus?: string;
      lastStatus?: string;
      consecutiveErrors?: number;
      lastError?: string;
      lastRunAtMs?: number;
    };
  }>;
  for (const job of jobs) {
    const state = job.state;
    if (!job.enabled || !state) {
      continue;
    }
    const failures = state.consecutiveErrors ?? (state.lastStatus === "error" ? 1 : 0);
    if (failures < 1) {
      continue;
    }
    findings.push({
      id: `cron-job-failing:${job.id ?? job.name ?? "unknown"}`,
      severity: "error",
      kind: "cron_job_failing",
      claim: `scheduled job "${job.name ?? job.id ?? "?"}" is enabled and expected to run`,
      reality: `${failures} consecutive error(s); last: ${String(state.lastError ?? state.lastRunStatus ?? "unknown").slice(0, 240)}`,
      evidence: [
        {
          source: jobsPath,
          detail: `job ${job.id ?? "?"}: lastStatus=${state.lastStatus ?? "?"} consecutiveErrors=${failures}`,
        },
        ...(state.lastRunAtMs
          ? [{ source: jobsPath, detail: `lastRunAt=${new Date(state.lastRunAtMs).toISOString()}` }]
          : []),
      ],
    });
  }
}

/**
 * A detector that cannot read its own evidence is worse than no detector: it returns a
 * clean report while blind. The individual checkers silently skip unreadable inputs (a
 * corrupt JSONL line must not hide the others), so this one makes the blind spot visible.
 * Required paths are those the running system necessarily produced; an absent cron file
 * is allowed (cron may genuinely be unconfigured) but a present-yet-unreadable one is not.
 */
export async function checkEvidenceAvailability(
  findings: Finding[],
  options: {
    required?: readonly string[];
    optional?: readonly string[];
  } = {},
): Promise<void> {
  const runsPath = path.join(REPO_ROOT, "state", "finance", "daily-cycle-runs.jsonl");
  const cronPath = path.join(process.env.HOME ?? "", ".openclaw", "cron", "jobs.json");
  const required = options.required ?? [runsPath];
  const optional = options.optional ?? [cronPath];
  for (const [label, paths] of [
    ["required", required],
    ["optional", optional],
  ] as const) {
    for (const p of paths) {
      try {
        // Actually read, not just access(): a path that is a directory, or readable in
        // name but not content, passes access() yet still blinds the downstream reader.
        await fs.readFile(p);
      } catch (err) {
        const src = describeUnreadableSource(p, err);
        // A missing optional source can be honest ("never configured"); a source that
        // exists but cannot be read is never honest, for either class.
        if (label === "optional" && isAbsentFailure(src)) {
          continue;
        }
        findings.push({
          id: `evidence-${src.status}:${path.basename(p)}`,
          severity: "error",
          kind: "evidence_unavailable",
          claim: `self-audit can read ${label} evidence ${path.basename(p)}`,
          reality: `${src.status} (code=${src.code}): the detectors that depend on this file are blind and currently report no finding`,
          evidence: [{ source: p, detail: `status=${src.status} code=${src.code}` }],
        });
      }
    }
  }
}

/**
 * The resident processes load code from disk once; a source commit after their recorded
 * gitHead means the running binaries can still be the old code. Compare the identity's
 * commit to HEAD over the paths the services actually load. Pure docs/cards/state changes
 * are excluded — flagging those would be a false alarm that disables the whole check.
 */
export async function checkRuntimeCodeDrift(
  findings: Finding[],
  options: { identityPath?: string; repoRoot?: string } = {},
): Promise<void> {
  const identityPath =
    options.identityPath ?? path.join(REPO_ROOT, "state", "finance", "runtime-identity.json");
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  let gitHead: string;
  try {
    const identity = JSON.parse(await fs.readFile(identityPath, "utf8")) as { gitHead?: string };
    if (typeof identity.gitHead !== "string" || identity.gitHead.length === 0) {
      return;
    }
    gitHead = identity.gitHead;
  } catch {
    return;
  }
  let out: string;
  try {
    out = execFileSync("git", ["diff", "--name-only", `${gitHead}..HEAD`], {
      cwd: repoRoot,
      encoding: "utf8",
    });
  } catch {
    return;
  }
  // Only paths the resident processes import into memory need a restart. operator CLIs
  // are spawned fresh per use (they read the newest source on launch), so including every
  // scripts/operator file made an independent-tool edit raise a false "restart required".
  // The scheduler entry itself is the exception: it IS the resident process.
  const loadedSource = out
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        /^src\/(agents|infra|config)\//.test(line) ||
        line === "scripts/operator/lcx-finance-scheduler.ts",
    );
  if (loadedSource.length === 0) {
    return;
  }
  findings.push({
    id: "runtime-code-drift",
    severity: "warn",
    kind: "runtime_code_drift",
    claim: "the resident scheduler/serve run the code recorded in their runtime-identity",
    reality:
      `${loadedSource.length} loaded-source path(s) changed since identity gitHead ` +
      `${gitHead.slice(0, 12)}; a restart may be required for the running process to use them`,
    evidence: [
      { source: identityPath, detail: `identity gitHead=${gitHead}` },
      { source: "git diff", detail: loadedSource.slice(0, 20).join(", ") },
    ],
  });
}

/**
 * The finance ledgers grow with every cycle and nothing reclaims their free pages or
 * WAL. Report footprint, oversized WALs, growth since the last maintenance receipt, and
 * a maintenance job that has never run or has gone stale.
 */
export async function checkDatabaseFootprint(findings: Finding[]): Promise<void> {
  const dir = path.join(REPO_ROOT, "state", "finance");
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return;
  }
  const MiB = 1024 * 1024;
  const GiB = 1024 * MiB;
  let totalBytes = 0;
  const sizes: Array<{ file: string; bytes: number; walBytes: number }> = [];
  for (const name of entries) {
    if (!name.endsWith(".sqlite") || name.includes(".bak")) {
      continue;
    }
    try {
      const bytes = (await fs.stat(path.join(dir, name))).size;
      let walBytes = 0;
      try {
        walBytes = (await fs.stat(path.join(dir, `${name}-wal`))).size;
      } catch {
        walBytes = 0;
      }
      totalBytes += bytes;
      sizes.push({ file: name, bytes, walBytes });
    } catch {
      // A database that vanishes mid-scan is skipped, not fatal.
    }
  }
  if (sizes.length === 0) {
    return;
  }
  const largest = sizes.toSorted((a, b) => b.bytes - a.bytes)[0];
  if (totalBytes > 1.5 * GiB || largest.bytes > 512 * MiB) {
    findings.push({
      id: "database-footprint",
      severity: "warn",
      kind: "database_footprint",
      claim:
        "the finance state plane stays within maintenance thresholds (1.5 GiB total, 512 MiB per database)",
      reality: `${sizes.length} SQLite databases total ${(totalBytes / MiB).toFixed(0)} MiB; largest ${largest.file} is ${(largest.bytes / MiB).toFixed(0)} MiB`,
      evidence: sizes
        .toSorted((a, b) => b.bytes - a.bytes)
        .slice(0, 5)
        .map((item) => ({
          source: path.join(dir, item.file),
          detail: `${(item.bytes / MiB).toFixed(0)} MiB + wal ${(item.walBytes / MiB).toFixed(1)} MiB`,
        })),
    });
  }
  const heavyWal = sizes.filter((item) => item.walBytes > 64 * MiB);
  if (heavyWal.length > 0) {
    findings.push({
      id: "database-wal-uncheckpointed",
      severity: "warn",
      kind: "database_wal_uncheckpointed",
      claim: "WAL files stay small because wal_checkpoint(TRUNCATE) runs on schedule",
      reality: `${heavyWal.length} database(s) carry a WAL larger than 64 MiB`,
      evidence: heavyWal.slice(0, 5).map((item) => ({
        source: path.join(dir, `${item.file}-wal`),
        detail: `${(item.walBytes / MiB).toFixed(1)} MiB WAL beside ${(item.bytes / MiB).toFixed(0)} MiB database`,
      })),
    });
  }
  const receiptPath = path.join(dir, "db-maintenance-latest.json");
  try {
    const receipt = JSON.parse(await fs.readFile(receiptPath, "utf8")) as {
      at?: string;
      totalBytesAfter?: number;
      oversized?: Array<{ directory?: string; file?: string; bytes?: number }>;
    };
    const oversized = (receipt.oversized ?? []).filter(
      (item) => typeof item.bytes === "number" && item.bytes > 0,
    );
    if (oversized.length > 0) {
      findings.push({
        id: "database-oversized",
        severity: "warn",
        kind: "database_oversized",
        claim: "maintained SQLite databases stay below 1 GiB",
        reality: `${oversized.length} database(s) exceed 1 GiB: ${oversized
          .map((item) => `${item.file ?? "?"} (${((item.bytes ?? 0) / MiB).toFixed(0)} MiB)`)
          .join(", ")}`,
        evidence: oversized.slice(0, 5).map((item) => ({
          source: path.join(item.directory ?? dir, item.file ?? "unknown.sqlite"),
          detail: `bytes=${item.bytes}`,
        })),
      });
    }
    const at = receipt.at ? new Date(receipt.at) : null;
    const ageDays =
      at && !Number.isNaN(at.getTime()) ? (Date.now() - at.getTime()) / 86_400_000 : null;
    if (typeof receipt.totalBytesAfter === "number" && receipt.totalBytesAfter > 0) {
      const growth = totalBytes - receipt.totalBytesAfter;
      if (growth > Math.max(50 * MiB, receipt.totalBytesAfter * 0.25)) {
        findings.push({
          id: "database-growth",
          severity: "warn",
          kind: "database_growth",
          claim: "finance database size stays near its last maintained footprint",
          reality: `grew ${(growth / MiB).toFixed(0)} MiB since ${receipt.at ?? "the last maintenance"} (${(receipt.totalBytesAfter / MiB).toFixed(0)} MiB -> ${(totalBytes / MiB).toFixed(0)} MiB)`,
          evidence: [
            { source: receiptPath, detail: `totalBytesAfter=${receipt.totalBytesAfter}` },
            { source: dir, detail: `current totalBytes=${totalBytes}` },
          ],
        });
      }
    }
    if (ageDays !== null && ageDays > 14) {
      findings.push({
        id: "database-maintenance-stale",
        severity: "warn",
        kind: "database_maintenance_stale",
        claim: "the scheduled SQLite maintenance job keeps its receipt current",
        reality: `last maintenance receipt is ${ageDays.toFixed(0)} days old (${receipt.at ?? "?"})`,
        evidence: [{ source: receiptPath, detail: `at=${receipt.at ?? "?"}` }],
      });
    }
  } catch {
    findings.push({
      id: "database-maintenance-missing",
      severity: "warn",
      kind: "database_maintenance_missing",
      claim: "finance SQLite databases are maintained by a scheduled checkpoint/VACUUM job",
      reality: "no maintenance receipt exists; WAL checkpoint and VACUUM have never run",
      evidence: [{ source: receiptPath, detail: "missing or unreadable" }],
    });
  }
}

/**
 * Scheduled self-improvement and cockpit memory are only real if they keep
 * producing: a stale RSI ledger means the observation loop stopped, and a missing
 * cockpit database means portal decisions have no durable store.
 */
export async function checkSelfImprovementCadence(findings: Finding[]): Promise<void> {
  const ledgerRoot = path.join(WORKSPACE, "logs", "rsi-ledger");
  try {
    const entries = await fs.readdir(ledgerRoot);
    const latest = entries
      .filter((name) => /^\d{4}$/u.test(name))
      .toSorted()
      .at(-1);
    if (!latest) {
      throw new Error("no iterations");
    }
    const recordPath = path.join(ledgerRoot, latest, "record.json");
    const stat = await fs.stat(recordPath);
    const ageHours = (Date.now() - stat.mtimeMs) / 3_600_000;
    if (ageHours > 36) {
      findings.push({
        id: "rsi-loop-stale",
        severity: "warn",
        kind: "rsi_loop_stale",
        claim: "the scheduled RSI observation loop appends a ledger record at least every 36h",
        reality: `latest ledger record ${latest} is ${ageHours.toFixed(0)}h old`,
        evidence: [{ source: recordPath, detail: `mtime=${stat.mtime.toISOString()}` }],
      });
    }
  } catch {
    findings.push({
      id: "rsi-loop-missing",
      severity: "warn",
      kind: "rsi_loop_missing",
      claim: "the scheduled RSI observation loop appends its observations to a ledger",
      reality: "no RSI ledger record could be read",
      evidence: [{ source: ledgerRoot, detail: "missing or unreadable" }],
    });
  }
  const memoryPath = path.join(WORKSPACE, "state", "dsh", "cockpit-memory.sqlite");
  try {
    await fs.access(memoryPath);
  } catch {
    findings.push({
      id: "cockpit-memory-missing",
      severity: "warn",
      kind: "cockpit_memory_missing",
      claim: "the cockpit keeps a durable memory database for decisions and notes",
      reality: "state/dsh/cockpit-memory.sqlite is missing",
      evidence: [{ source: memoryPath, detail: "missing" }],
    });
  }
}

export async function runSelfAudit(): Promise<AuditReport> {
  const findings: Finding[] = [];
  await checkEvidenceAvailability(findings);
  await checkRuntimeCodeDrift(findings);
  await checkDeclaredPaths(findings);
  await checkSucceededButEmpty(findings);
  await checkDeclaredTools(findings);
  await checkStaleMemory(findings);
  await checkStaleKnowledgePipelines(findings);
  await checkPaperOnlyExecution(findings);
  await checkFailingCronJobs(findings);
  await checkDatabaseFootprint(findings);
  await checkSelfImprovementCadence(findings);
  return makeReport(findings);
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const report = await runSelfAudit();
  if (args.has("--write")) {
    await fs.mkdir(path.dirname(OUT_PATH), { recursive: true });
    await fs.writeFile(OUT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  process.stdout.write(
    args.has("--json")
      ? `${JSON.stringify(report, null, 2)}\n`
      : [
          `self audit · ${report.findings.length} findings (error=${report.counts.error} warn=${report.counts.warn})`,
          ...report.findings.map((f) => `  [${f.severity}] ${f.kind}: ${f.reality}`),
        ].join("\n") + "\n",
  );
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  await main();
}
