/**
 * Audited general-purpose exec boundary for the DSH portal.
 *
 * Gives the portal the same hands-on machine capability as peer agents while
 * keeping the system's money/evidence/credential boundaries intact. Every
 * command is judged BEFORE execution and recorded append-only in
 * `~/.openclaw/workspace/logs/guarded-exec/decisions.jsonl`.
 *
 * This is not a replacement for `allGatesPassed`, the model approval seat,
 * claims, reconciliation or execution-safety gates: it never places orders and
 * never weakens those gates.
 *
 * Usage (MCP stdio owner):
 *   echo '{"command":"ls -la","reason":"inspect repo","cwd":"/path","timeoutMs":60000}' \
 *     | node --import tsx scripts/operator/lcx-guarded-exec.ts
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");
const HOME = process.env.HOME ?? "";
const OPENCLAW_HOME = process.env.OPENCLAW_HOME ?? path.join(HOME, ".openclaw");
const DECISIONS_LOG = path.join(
  OPENCLAW_HOME,
  "workspace",
  "logs",
  "guarded-exec",
  "decisions.jsonl",
);
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_CHARS = 15_000;

/**
 * Target-based deny rules, mirroring Codex `external_state_guard.py` and LCX's
 * existing gated-edit / central-harness boundaries. Kept as literal substrings
 * after normalization so quoting/backslash tricks cannot slip through.
 */
const DENIED_TARGETS: readonly { rule: string; needle: string }[] = [
  // Money / evidence ledgers and execution safety
  { rule: "finance_state_boundary", needle: "state/finance/" },
  { rule: "verify_receipts_boundary", needle: "state/verify/" },
  { rule: "claims_ledger_boundary", needle: "claims.jsonl" },
  { rule: "trade_journal_boundary", needle: "trade-journal.jsonl" },
  { rule: "execution_safety_boundary", needle: "execution-safety" },
  { rule: "runtime_identity_boundary", needle: "runtime-identity.json" },
  // Credentials, provider config and auth material
  { rule: "openclaw_config_boundary", needle: "openclaw.json" },
  { rule: "auth_material_boundary", needle: "auth.json" },
  { rule: "credentials_boundary", needle: "credential" },
  { rule: "agent_session_boundary", needle: ".openclaw/agents/" },
];

/** Destructive shapes that must stay irreversible-free at this boundary. */
const DENIED_SHAPES: readonly { rule: string; pattern: RegExp }[] = [
  { rule: "destructive_rm", pattern: /\brm\s+-[a-z]*[rf]/u },
  { rule: "destructive_python_rmtree", pattern: /shutil\.rmtree/u },
  { rule: "destructive_windows_del", pattern: /\bdel\s+\/[sq]/u },
  { rule: "destructive_force_push", pattern: /\bgit\s+push\b[^\n]*--force/u },
  { rule: "destructive_reset_hard", pattern: /\bgit\s+reset\s+--hard/u },
  { rule: "destructive_clean", pattern: /\bgit\s+clean\s+-[a-z]*[fd]/u },
  { rule: "destructive_mkfs", pattern: /\bmkfs\b/u },
  { rule: "destructive_dd", pattern: /\bdd\s+if=/u },
  { rule: "destructive_chmod", pattern: /\bchmod\s+777/u },
  { rule: "untrusted_pipe_to_shell", pattern: /\b(?:curl|wget)\b[^\n]*\|\s*(?:ba)?sh\b/u },
  { rule: "system_etc_write", pattern: />\s*\/etc\//u },
  { rule: "dotenv_boundary", pattern: /\.env(?:\b|["'\s]|$)/u },
  { rule: "private_key_boundary", pattern: /\.(?:pem|key|p12)(?:\b|["'\s]|$)/u },
];

function normalize(command: string): string {
  return command.replaceAll("\\", "").replaceAll(/["'`]/gu, "").toLowerCase();
}

function judge(command: string, cwd: string): { allowed: boolean; rule: string } {
  const norm = normalize(`${command} ${cwd}`);
  for (const target of DENIED_TARGETS) {
    if (norm.includes(target.needle)) {
      return { allowed: false, rule: target.rule };
    }
  }
  for (const shape of DENIED_SHAPES) {
    if (shape.pattern.test(norm)) {
      return { allowed: false, rule: shape.rule };
    }
  }
  return { allowed: true, rule: "allow" };
}

function audit(entry: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(DECISIONS_LOG), { recursive: true });
  fs.appendFileSync(DECISIONS_LOG, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
}

async function main(): Promise<void> {
  let raw: string;
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    throw new Error("could not read stdin");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("stdin must be a JSON object");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("stdin must be a JSON object");
  }
  const input = parsed as Record<string, unknown>;
  const command = typeof input.command === "string" ? input.command.trim() : "";
  if (!command || command.length > 8000) {
    throw new Error("command must be 1..8000 characters");
  }
  const reason = typeof input.reason === "string" ? input.reason.trim().slice(0, 400) : "";
  const cwd =
    typeof input.cwd === "string" && input.cwd.trim() ? path.resolve(input.cwd) : REPO_ROOT;
  const timeoutMs =
    typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
      ? Math.min(MAX_TIMEOUT_MS, Math.max(1000, Math.trunc(input.timeoutMs)))
      : DEFAULT_TIMEOUT_MS;

  const verdict = judge(command, cwd);
  const at = new Date().toISOString();
  audit({
    at,
    decision: verdict.allowed ? "allow" : "deny",
    rule: verdict.rule,
    command,
    cwd,
    reason,
  });

  if (!verdict.allowed) {
    process.stdout.write(
      `${JSON.stringify({
        ok: false,
        status: "denied",
        rule: verdict.rule,
        reason: "protected boundary; no command executed",
        auditLog: DECISIONS_LOG,
      })}\n`,
    );
    return;
  }

  let stdout = "";
  let stderr = "";
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      const child = spawn("/bin/sh", ["-c", command], {
        cwd,
        env: { ...process.env, NODE_OPTIONS: process.env.NODE_OPTIONS ?? "" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT_CHARS) {
          stdout += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - stdout.length);
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < MAX_OUTPUT_CHARS) {
          stderr += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - stderr.length);
        }
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    },
  );

  process.stdout.write(
    `${JSON.stringify({
      ok: result.code === 0,
      exitCode: result.code,
      signal: result.signal,
      command,
      cwd,
      stdout,
      stderr,
      stdoutTruncated: stdout.length >= MAX_OUTPUT_CHARS,
      stderrTruncated: stderr.length >= MAX_OUTPUT_CHARS,
      auditLog: DECISIONS_LOG,
    })}\n`,
  );
}

await main().catch((error: unknown) => {
  process.stderr.write(
    `guarded-exec error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 2;
});
