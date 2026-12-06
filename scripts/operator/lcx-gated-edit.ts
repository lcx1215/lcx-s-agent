/**
 * Gated code editor: the write authority the owner asked for on 2026-12-05,
 * implemented WITHOUT handing the model a shell.
 *
 * Design contract (owner chose "受门分层开" over "全量裸开"):
 * - ALLOWED roots only: repo source/scripts/tests/ops docs + workspace memory files.
 * - HARD-DENIED paths: state/** ledgers, credentials/secrets, openclaw.json,
 *   execution gates, protected memory. These are the non-negotiable boundaries;
 *   a refused write is the CORRECT behavior, not an obstacle to route around.
 * - Every write snapshots the previous bytes to a dedicated backup dir (NOT git —
 *   the working tree is deliberately dirty and must not be disturbed).
 * - Every write emits an audit receipt (runId, path, before/after sha256, reason).
 * - --rollback <runId> restores from the snapshot, so edits are reversible.
 * - No shell, no exec, no arbitrary command. Content comes from stdin as JSON.
 *
 * This tool gives the model an EDIT, not a shell. It cannot delete ledgers,
 * change credentials, or touch execution gates by construction.
 */

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");
const OPENCLAW_HOME = process.env.OPENCLAW_HOME ?? path.join(process.env.HOME ?? "", ".openclaw");
const AUDIT_DIR = path.join(OPENCLAW_HOME, "workspace", "logs", "gated-edit");
const BACKUP_DIR = path.join(AUDIT_DIR, "snapshots");
const RECEIPTS_PATH = path.join(AUDIT_DIR, "receipts.jsonl");

type EditRequest = {
  path: string;
  content?: string;
  oldString?: string;
  newString?: string;
  reason: string;
};

type Verdict = "applied" | "denied" | "invalid";

type EditReceipt = {
  schemaVersion: "lcx_gated_edit_v1";
  runId: string;
  at: string;
  verdict: Verdict;
  requestedPath: string;
  resolvedPath: string | null;
  reason: string;
  beforeSha256: string | null;
  afterSha256: string | null;
  snapshotPath: string | null;
  activation: {
    restartRequired: boolean;
    targets: string[];
    note: string;
  };
  boundary: "local_gated_edit_only";
  shellUsed: false;
  ledgerTouched: false;
  credentialTouched: false;
  executionGateTouched: false;
};

/**
 * Long-lived processes load src once at startup (serve on 8788 and the finance
 * scheduler each load their own copy). Editing code is NOT the same as making it
 * live. The receipt must say so, or an edit that "succeeded" silently stays inert.
 * Restart itself is deliberately NOT automated: kickstart -k does not reload plist
 * args and agent-side bootstrap is EIO, so a wrong restart can break the owner's
 * processes. We report; the operator decides.
 */
export function activationFor(relPath: string | null): EditReceipt["activation"] {
  if (!relPath) {
    return { restartRequired: false, targets: [], note: "denied write; nothing changed" };
  }
  if (
    relPath.startsWith("workspace:") ||
    relPath.startsWith("memory/") ||
    relPath === "MEMORY.md"
  ) {
    return {
      restartRequired: false,
      targets: [],
      note: "memory is read on the next agent run; no process restart needed",
    };
  }
  if (relPath.startsWith("test/") || relPath.startsWith("docs/") || relPath.startsWith("ops/")) {
    return {
      restartRequired: false,
      targets: [],
      note: "test/doc file; no long-lived process loads it",
    };
  }
  if (relPath.startsWith("scripts/operator/")) {
    return {
      restartRequired: true,
      targets: ["ai.lcx.finance.scheduler"],
      note: "scheduler loads operator scripts; restart it for the edit to take effect",
    };
  }
  if (relPath.startsWith("src/agents/")) {
    return {
      restartRequired: true,
      targets: ["ai.openclaw.serve", "ai.lcx.finance.scheduler"],
      note: "serve and scheduler each load src separately; both must be restarted to take effect",
    };
  }
  return {
    restartRequired: true,
    targets: ["ai.openclaw.serve"],
    note: "src edit is inert until the long-lived process reloads it",
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function newRunId(): string {
  return `gedit-${Date.now()}-${sha256(`${process.pid}-${Math.random()}`).slice(0, 8)}`;
}

// Allowed roots for writes. Everything else is denied by default.
const ALLOWED_REPO_PREFIXES = ["src/", "scripts/", "test/", "ops/architecture/", "docs/"] as const;

// Workspace memory files are writable (that is the agent's own memory surface).
const ALLOWED_WORKSPACE_PREFIXES = ["MEMORY.md", "memory/"] as const;

// Hard-denied regardless of root. These are the money/evidence/credential boundaries.
const DENIED_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)state\//u,
  /(?:^|\/)\.env(?:\.|$)/u,
  /credentials?/iu,
  /secret|token|apikey|api_key/iu,
  /openclaw\.json$/u,
  /protected/iu,
  /execution[-_]safety/iu,
  /claim[-_]ledger/iu,
  /trade[-_]journal/iu,
  /placed[-_]orders/iu,
  /runtime[-_]identity/iu,
  /cooldown/iu,
];

function normalizeRepoRelative(input: string): string | null {
  const cleaned = input.replace(/^\.\//u, "").replace(/^\//u, "");
  const resolved = path.resolve(REPO_ROOT, cleaned);
  const rel = path.relative(REPO_ROOT, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return rel.split(path.sep).join("/");
}

function classifyPath(input: string): { verdict: Verdict; resolved: string | null; why: string } {
  if (DENIED_PATTERNS.some((re) => re.test(input))) {
    return { verdict: "denied", resolved: null, why: "hard_denied_boundary_path" };
  }
  // The repo root ALSO has MEMORY.md and memory/, so workspace memory paths
  // require an explicit `workspace:` prefix. Never guess which one the caller meant.
  const WORKSPACE_PREFIX = "workspace:";
  if (input.startsWith(WORKSPACE_PREFIX)) {
    const wsRel = input.slice(WORKSPACE_PREFIX.length).replace(/^\.\//u, "");
    if (DENIED_PATTERNS.some((re) => re.test(wsRel))) {
      return { verdict: "denied", resolved: null, why: "hard_denied_boundary_path" };
    }
    const wsDir = path.join(OPENCLAW_HOME, "workspace");
    const resolvedWs = path.resolve(wsDir, wsRel);
    const relCheck = path.relative(wsDir, resolvedWs);
    if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      return { verdict: "denied", resolved: null, why: "outside_workspace" };
    }
    const wsNorm = relCheck.split(path.sep).join("/");
    if (ALLOWED_WORKSPACE_PREFIXES.some((prefix) => wsNorm.startsWith(prefix))) {
      return { verdict: "applied", resolved: resolvedWs, why: "allowed_workspace_memory" };
    }
    return { verdict: "denied", resolved: null, why: "workspace_path_not_in_allowlist" };
  }
  const rel = normalizeRepoRelative(input);
  if (rel !== null) {
    if (DENIED_PATTERNS.some((re) => re.test(rel))) {
      return { verdict: "denied", resolved: null, why: "hard_denied_boundary_path" };
    }
    if (ALLOWED_REPO_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
      return {
        verdict: "applied",
        resolved: path.join(REPO_ROOT, rel),
        why: "allowed_repo_source",
      };
    }
  }
  // Non-workspace-prefixed paths are always interpreted as repo-relative.
  // Workspace memory must use the explicit `workspace:` prefix.
  return { verdict: "denied", resolved: null, why: "repo_path_not_in_allowlist" };
}

async function readRequest(): Promise<EditRequest> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as EditRequest).path !== "string" ||
    typeof (parsed as EditRequest).reason !== "string"
  ) {
    throw new Error(
      "invalid request: need {path, reason} plus either content or oldString+newString",
    );
  }
  const request = parsed as EditRequest;
  const fullWrite = typeof request.content === "string";
  const replace = typeof request.oldString === "string" && typeof request.newString === "string";
  if (!fullWrite && !replace) {
    throw new Error(
      "invalid request: provide `content` (full file) or `oldString`+`newString` (targeted replace)",
    );
  }
  return request;
}

async function appendReceipt(receipt: EditReceipt): Promise<void> {
  await fs.mkdir(AUDIT_DIR, { recursive: true });
  await fs.appendFile(RECEIPTS_PATH, `${JSON.stringify(receipt)}\n`, "utf8");
}

async function apply(request: EditRequest): Promise<EditReceipt> {
  const runId = newRunId();
  const classified = classifyPath(request.path);
  const base: EditReceipt = {
    schemaVersion: "lcx_gated_edit_v1",
    runId,
    at: new Date().toISOString(),
    verdict: classified.verdict,
    requestedPath: request.path,
    resolvedPath: classified.resolved,
    reason: `${request.reason.slice(0, 200)} | ${classified.why}`,
    beforeSha256: null,
    afterSha256: null,
    snapshotPath: null,
    activation: activationFor(classified.verdict === "applied" ? request.path : null),
    boundary: "local_gated_edit_only",
    shellUsed: false,
    ledgerTouched: false,
    credentialTouched: false,
    executionGateTouched: false,
  };
  if (classified.verdict !== "applied" || classified.resolved === null) {
    await appendReceipt(base);
    return base;
  }
  const target = classified.resolved;
  let before: string | null = null;
  try {
    before = await fs.readFile(target, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw error;
    }
  }
  await fs.mkdir(BACKUP_DIR, { recursive: true });
  const snapshotPath = path.join(BACKUP_DIR, `${runId}.bak`);
  if (before !== null) {
    await fs.writeFile(snapshotPath, before, "utf8");
  } else {
    await fs.writeFile(snapshotPath, JSON.stringify({ createdNew: true, path: target }), "utf8");
  }

  // Resolve the next content: a full-file write, or a targeted replace that must
  // match exactly once. Ambiguous matches are refused instead of guessing which
  // occurrence the model meant — a wrong replacement is worse than a refusal.
  let nextContent: string;
  if (typeof request.content === "string") {
    nextContent = request.content;
  } else {
    const oldString = request.oldString ?? "";
    const newString = request.newString ?? "";
    // A refused replace must NOT report `applied`: the model reads `verdict` to
    // decide whether the file changed. Mark these `invalid` so a no-op is visible.
    const refused = (why: string): EditReceipt => ({
      ...base,
      verdict: "invalid",
      snapshotPath,
      reason: `${base.reason} | ${why}`,
    });
    if (oldString.length === 0) {
      const receipt = refused("empty_oldString");
      await appendReceipt(receipt);
      return receipt;
    }
    if (before === null) {
      const receipt = refused("replace_target_missing");
      await appendReceipt(receipt);
      return receipt;
    }
    const first = before.indexOf(oldString);
    const second = first === -1 ? -1 : before.indexOf(oldString, first + oldString.length);
    if (first === -1) {
      const receipt = refused("oldString_not_found");
      await appendReceipt(receipt);
      return receipt;
    }
    if (second !== -1) {
      const receipt = refused("oldString_ambiguous");
      await appendReceipt(receipt);
      return receipt;
    }
    nextContent = before.slice(0, first) + newString + before.slice(first + oldString.length);
  }

  await fs.writeFile(target, nextContent, "utf8");
  const receipt: EditReceipt = {
    ...base,
    beforeSha256: before === null ? null : sha256(before),
    afterSha256: sha256(nextContent),
    snapshotPath,
  };
  await appendReceipt(receipt);
  return receipt;
}

async function rollback(runId: string): Promise<void> {
  const receipts = await fs.readFile(RECEIPTS_PATH, "utf8").catch(() => "");
  const rows = receipts
    .split("\n")
    .map((line) => (line.trim() ? (JSON.parse(line) as EditReceipt) : null))
    .filter(
      (row): row is EditReceipt => row !== null && row.runId === runId && row.verdict === "applied",
    );
  const receipt = rows.at(-1);
  if (!receipt?.resolvedPath || !receipt.snapshotPath) {
    throw new Error(`no applied edit found for runId ${runId}`);
  }
  const snapshot = await fs.readFile(receipt.snapshotPath, "utf8");
  if (snapshot.startsWith('{"createdNew":true')) {
    await fs.unlink(receipt.resolvedPath);
  } else {
    await fs.writeFile(receipt.resolvedPath, snapshot, "utf8");
  }
  process.stdout.write(
    `${JSON.stringify({ ok: true, rolledBack: runId, path: receipt.resolvedPath })}\n`,
  );
}

async function list(): Promise<void> {
  const receipts = await fs.readFile(RECEIPTS_PATH, "utf8").catch(() => "");
  const rows = receipts
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as EditReceipt);
  process.stdout.write(
    `${JSON.stringify({ ok: true, count: rows.length, receipts: rows.slice(-20) }, null, 2)}\n`,
  );
}

// Read through the SAME boundary as writes. The model's built-in `read` tool is
// pinned to the agent workspace (fs.workspaceOnly), so without this it can write
// repo code it cannot see — blind edits. Denied paths stay denied: this never
// exposes ledgers/credentials/execution gates, it only lets the editor read what
// it is already allowed to modify.
const READ_MAX_BYTES = 400_000;

// The MCP bridge truncates any single tool payload at 20k chars, so a large
// source file cannot be read in one call. Line-based paging lets the model read
// a big file in slices instead of guessing at the unseen part.
async function readOne(input: string, offsetArg?: string, limitArg?: string): Promise<void> {
  const classified = classifyPath(input);
  if (classified.verdict !== "applied" || classified.resolved === null) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, verdict: classified.verdict, requestedPath: input, why: classified.why })}\n`,
    );
    process.exitCode = 3;
    return;
  }
  const target = classified.resolved;
  const stat = await fs.stat(target).catch(() => null);
  if (stat === null) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, verdict: "invalid", requestedPath: input, resolvedPath: target, why: "not_found" })}\n`,
    );
    process.exitCode = 4;
    return;
  }
  if (stat.isDirectory()) {
    const entries = await fs.readdir(target, { withFileTypes: true });
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        kind: "directory",
        requestedPath: input,
        resolvedPath: target,
        entries: entries
          .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
          .toSorted(),
      })}\n`,
    );
    return;
  }
  const buffer = await fs.readFile(target);
  const sha256Hex = createHash("sha256").update(buffer).digest("hex");
  const text = buffer.subarray(0, READ_MAX_BYTES).toString("utf8");
  const allLines = text.split("\n");
  const totalLines = allLines.length;

  // Default window keeps a single response well under the 20k bridge cap.
  const offset = Number.parseInt(offsetArg ?? "1", 10);
  const limit = Number.parseInt(limitArg ?? "400", 10);
  if (!Number.isFinite(offset) || offset < 1) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, verdict: "invalid", why: "offset_must_be_>=1" })}\n`,
    );
    process.exitCode = 4;
    return;
  }
  if (!Number.isFinite(limit) || limit < 1 || limit > 2000) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, verdict: "invalid", why: "limit_must_be_1..2000" })}\n`,
    );
    process.exitCode = 4;
    return;
  }
  const start = Math.min(offset - 1, totalLines);
  const slice = allLines.slice(start, start + limit);
  const endLine = start + slice.length;
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      kind: "file",
      requestedPath: input,
      resolvedPath: target,
      bytes: buffer.byteLength,
      sha256: sha256Hex,
      totalLines,
      offset: start + 1,
      endLine,
      hasMore: endLine < totalLines,
      nextOffset: endLine < totalLines ? endLine + 1 : null,
      content: slice.join("\n"),
    })}\n`,
  );
}

function usage(): string {
  return [
    "gated-edit: code edits only; no shell; ledgers/credentials/execution gates hard-denied.",
    "  --apply            read {path, content, reason} JSON from stdin, apply if allowed",
    "  --read <path>      print an allowlisted file/dir through the same boundary (no write)",
    "  --rollback <id>    restore the file changed by a prior runId",
    "  --list             show recent audit receipts",
    "  --allowed          print the allowlist and denylist",
  ].join("\n");
}

async function main(): Promise<void> {
  const [command, arg, ...rest] = process.argv.slice(2);
  if (command === "--apply") {
    const receipt = await apply(await readRequest());
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    if (receipt.verdict === "denied") {
      process.exitCode = 3;
    }
    return;
  }
  if (command === "--rollback" && arg) {
    await rollback(arg);
    return;
  }
  if (command === "--read" && arg) {
    // Optional paging: --read <path> [offset] [limit]
    await readOne(arg, rest[0], rest[1]);
    return;
  }
  if (command === "--list") {
    await list();
    return;
  }
  if (command === "--allowed") {
    process.stdout.write(
      `${JSON.stringify({ allowedRepo: ALLOWED_REPO_PREFIXES, allowedWorkspace: ALLOWED_WORKSPACE_PREFIXES, deniedPatterns: DENIED_PATTERNS.map((re) => re.source) }, null, 2)}\n`,
    );
    return;
  }
  process.stdout.write(`${usage()}\n`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  await main();
}

export { classifyPath };
