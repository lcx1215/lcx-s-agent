#!/usr/bin/env node
/**
 * Local stdio MCP server for the gated code editor.
 *
 * owner 2026-12-05 authorized widening the gate ("可以违背我之前的受门，只要不会出大乱子").
 * This server is the model-reachable surface that makes `gated_edit` callable from
 * the CLI/chat agent. It does NOT reimplement the boundary logic: every call is
 * forwarded to scripts/operator/lcx-gated-edit.ts as a child process, so there is
 * exactly ONE source of truth for the allowlist, denylist, snapshots and audit.
 *
 * "No big mess" contract (why this is safe to expose):
 * - The tool can only edit allowlisted code/memory paths; ledgers, credentials,
 *   secrets, execution gates and cooldowns are hard-denied in the single implementation.
 * - Every write snapshots the previous bytes and emits an audit receipt.
 * - The model gets an EDIT, not a shell: there is no exec/bash tool here.
 *
 * Protocol: newline-delimited JSON-RPC on stdin/stdout (same as bar-source-server).
 * Nothing but protocol frames may go to stdout; diagnostics go to stderr.
 */

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const EDITOR = path.join(REPO_ROOT, "scripts", "operator", "lcx-gated-edit.ts");
const VERIFIER = path.join(REPO_ROOT, "scripts", "operator", "lcx-verification-runner.ts");
const ANALYZER = path.join(REPO_ROOT, "scripts", "operator", "lcx-analysis-run.ts");
const SELF_AUDITOR = path.join(REPO_ROOT, "scripts", "operator", "lcx-self-audit.ts");
const BUSINESS_STATUS = path.join(
  REPO_ROOT,
  "scripts",
  "operator",
  "lcx-finance-resident-status.ts",
);
const PORTAL_DECISIONS = path.join(REPO_ROOT, "scripts", "operator", "lcx-portal-decisions.ts");
const COCKPIT_MEMORY = path.join(REPO_ROOT, "scripts", "operator", "lcx-cockpit-memory.ts");
const GUARDED_EXEC = path.join(REPO_ROOT, "scripts", "operator", "lcx-guarded-exec.ts");
const REAL_COST_LEDGER = path.join(REPO_ROOT, "scripts", "operator", "lcx-real-cost-ledger.ts");
const NODE = process.execPath;

const TOOLS = [
  {
    name: "gated_edit",
    description:
      "Edit a code or memory file through a safety gate. ALLOWED: src/, scripts/, test/, ops/architecture/, docs/ and workspace memory via a `workspace:` prefix (e.g. `workspace:memory/2026-12-05.md`). HARD-DENIED: state/ ledgers, credentials, secrets, openclaw.json, protected memory, execution-safety, claim ledgers, trade journal, placed orders, runtime identity, cooldowns. Two edit modes: pass `content` to replace the whole file, or `oldString`+`newString` for a targeted replace (oldString must match exactly once, else it is refused). Prefer targeted replace on large files: read them with gated_read paging first. Every edit is snapshotted and audited; use gated_edit_rollback with the returned runId to undo. This is an EDIT tool, not a shell — it cannot run commands.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Repo-relative path (e.g. `src/agents/foo.ts`) or `workspace:`-prefixed memory path. Denied paths are rejected.",
        },
        content: {
          type: "string",
          description:
            "Complete new file content (plain text). Use this OR oldString+newString, not both.",
        },
        oldString: {
          type: "string",
          description:
            "Exact existing text to replace. Must occur exactly once in the file; ambiguous or missing matches are refused. Use for large files instead of rewriting the whole file.",
        },
        newString: {
          type: "string",
          description: "Replacement text for oldString. Required together with oldString.",
        },
        reason: {
          type: "string",
          description: "Why this edit is needed; recorded in the audit receipt.",
        },
      },
      required: ["path", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "gated_edit_rollback",
    description:
      "Undo a prior gated_edit by runId. Restores the exact previous bytes (or removes a newly created file). Use when an edit is wrong or verification fails.",
    inputSchema: {
      type: "object",
      properties: {
        runId: {
          type: "string",
          description: "The runId returned by the gated_edit you want to undo.",
        },
      },
      required: ["runId"],
      additionalProperties: false,
    },
  },
  {
    name: "gated_read",
    description:
      "Read an allowlisted code or memory file through the SAME safety gate as gated_edit. Use this before editing: the built-in `read` tool is pinned to the agent workspace and cannot see repo source. ALLOWED and HARD-DENIED paths are identical to gated_edit (state/ ledgers, credentials, secrets, openclaw.json, execution gates stay denied). Pass a directory to list its entries. Read-only; never writes.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Repo-relative path (e.g. `src/agents/foo.ts`) or `workspace:`-prefixed memory path. Denied paths are rejected.",
        },
        offset: {
          type: "number",
          description:
            "1-based first line to return (default 1). Use nextOffset from the previous page for large files.",
        },
        limit: {
          type: "number",
          description:
            "Number of lines to return (default 400, max 2000). Keep pages small: the bridge truncates payloads at 20k chars.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "gated_edit_list",
    description:
      "List recent gated edit audit receipts (path, verdict, before/after hashes, reason). Read-only; use to verify what was changed.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "verify_run",
    description:
      "Run repo-local verification commands after an edit and return pass/fail per command. This is the verification half of the edit loop: edit -> verify -> fix. ALLOWLISTED SHAPES ONLY: read-only git (status/diff/log/show/rev-parse), vitest, tsgo, oxlint, oxfmt, tsx audit scripts — max 12 commands. Write flags, live flags, shell metacharacters, multiline commands and non-repo binaries are refused and reported as skipped (a skipped command is NOT a pass). No arbitrary shell.",
    inputSchema: {
      type: "object",
      properties: {
        commands: {
          type: "array",
          items: { type: "string" },
          description:
            'Commands to run, e.g. ["pnpm vitest run test/operator/foo.test.ts", "node --import tsx scripts/operator/lcx-head-tail-consistency.ts --json"]. Max 12.',
        },
        timeoutMs: {
          type: "number",
          description: "Per-command timeout in milliseconds (default 120000).",
        },
      },
      required: ["commands"],
      additionalProperties: false,
    },
  },
  {
    name: "analysis_run",
    description:
      "Run a bounded Python analysis and return the artifacts it produced (charts, tables, files) with absolute paths. Use this when the owner asks you to analyse data or draw something: the system interpreter already ships matplotlib, pandas, numpy, scipy and statsmodels. The code runs in an isolated per-run output directory; save figures with e.g. plt.savefig('chart.png') and they will be listed as artifacts. Hard timeout (default 90s, max 300s). No shell, no argv passthrough. Always set matplotlib backend implicitly via the runner (MPLBACKEND=Agg) — do not call plt.show().",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description:
            "Python source to execute. Print findings to stdout; write charts/tables into the current directory (the runner's output dir).",
        },
        timeoutMs: {
          type: "number",
          description: "Timeout in milliseconds (default 90000, max 300000).",
        },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
  {
    name: "self_audit",
    description:
      "Read-only self-audit: find where what the system SAYS differs from what IS. Checks declared paths in docs against disk, top-level ok:true run records against business fields, documented tools against the live MCP tool surface, and stale absolute claims in memory. Returns findings with evidence on both sides; each finding says what was claimed, what is real, and the exact source. Use this when the owner asks you to check yourself, find your own mistakes, or before claiming the system is healthy. It never edits anything.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "business_status",
    description:
      "Read-only business status of the resident finance system: account equity/cash/exposure, current positions, broker reconciliation, day/night cycle slots, last run outcome and recent fills. Use this BEFORE claiming any business progress, and after any edit that touches the trading path: code/tests/verification are NOT business results, this is the closest live read of whether money actually moved. Never edits, never places orders. If a cycle is 'not_due', that is a normal time window, not a failure.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "portal_record_decision",
    description:
      "Append one key decision or constraint agreed in the DSH conversation portal into the resident system's memory recall surface (memory/portal-decisions.md). Append-only, timestamped, provenance-tagged; never modifies prior decisions, ledgers, credentials, execution gates or protected summaries. Use when the owner settles a policy, scope, constraint or next-step decision in the conversation that the resident serve/scheduler should see on its next wake. This is operator context, NOT an order and NOT execution authority.",
    inputSchema: {
      type: "object",
      properties: {
        decision: {
          type: "string",
          description: "One concise decision or constraint (1..800 chars).",
        },
        reason: { type: "string", description: "Optional short rationale (<=500 chars)." },
        source: { type: "string", description: "Provenance tag; defaults to dsh-portal." },
      },
      required: ["decision"],
      additionalProperties: false,
    },
  },
  {
    name: "portal_decisions_read",
    description:
      "Read the most recent decisions recorded from the DSH conversation portal (read-only). Use to confirm a decision actually reached the resident system's recall surface before claiming it is in effect.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Number of recent decisions to return (1..50, default 5).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cockpit_memory_record",
    description:
      "Persist one long-term memory note in the cockpit's own SQLite database (state/dsh/cockpit-memory.sqlite, table notes), separate from the finance execution ledgers. Use for durable facts, owner preferences, lessons and commitments worth recalling in future sessions. Never holds orders, credentials, account state or execution authority.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["fact", "preference", "lesson", "commitment"],
          description: "Memory class.",
        },
        title: { type: "string", description: "Short title (1..200 chars)." },
        body: { type: "string", description: "Memory content (1..4000 chars)." },
        source: { type: "string", description: "Provenance tag; defaults to dsh-portal." },
      },
      required: ["kind", "title", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "cockpit_memory_read",
    description:
      "Read recent long-term memory notes from the cockpit database (read-only), optionally filtered by kind. Decisions live in portal_decisions_read.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["fact", "preference", "lesson", "commitment"],
          description: "Optional memory class filter.",
        },
        limit: {
          type: "number",
          description: "Number of recent notes to return (1..50, default 10).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "exec_command",
    description:
      "Run a general shell command on this Mac with the same hands-on capability as peer agents, through an audited boundary guard. Every command is judged BEFORE execution and recorded in guarded-exec/decisions.jsonl. HARD-DENIED: finance/verify ledgers, claims, trade journal, execution-safety, runtime identity, openclaw.json, credentials/keys/auth, destructive rm/force-push/reset-hard/clean, pipe-to-shell. This tool NEVER places orders, changes ledgers, or relaxes allGatesPassed / approval seat / reconciliation. Prefer gated_edit for code and memory edits; use exec_command for diagnostics, processes, launchctl, logs and general operations.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute (1..8000 chars)." },
        cwd: {
          type: "string",
          description: "Working directory; defaults to the system repository root.",
        },
        reason: { type: "string", description: "Short reason recorded in the audit log." },
        timeoutMs: {
          type: "number",
          description: "Per-command timeout in ms (default 60000, max 300000).",
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  {
    name: "system_usage",
    description:
      "Read the system's real model-call and cost ledger (read-only). Use when the owner asks about usage, token/cost accounting, provider call counts, or what the system spent. Reports evidence boundaries honestly: unconfirmed token/cost fields stay null, never estimated as fact. Never edits or calls a provider.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

function send(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function runProcess(script, args, stdinPayload) {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, ["--import", "tsx", script, ...args], {
      cwd: REPO_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (stdinPayload !== undefined) {
      child.stdin.end(stdinPayload);
    } else {
      child.stdin.end();
    }
  });
}

/**
 * The MCP bridge truncates any tool payload at 20k chars. The verification
 * runner legitimately produces ~50k (full stdout tails per command), which would
 * arrive as broken JSON the model cannot parse — it would see "isError:false"
 * but be unable to read passed/failed. Keep the decision fields, cap the tails.
 */
function compactVerifyResult(parsed) {
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.results)) {
    return parsed;
  }
  const rows = parsed.results;
  const perTail = Math.max(180, Math.floor(11_000 / Math.max(rows.length, 1)));
  const compactRows = rows.map((row) => ({
    command: String(row.command ?? "").slice(0, 180),
    status: row.status,
    exitCode: row.exitCode,
    durationMs: row.durationMs,
    ...(row.reason ? { reason: row.reason } : {}),
    stdoutTail: String(row.stdoutTail ?? "").slice(-perTail),
  }));
  return {
    ok: parsed.ok,
    runId: parsed.runId,
    executed: parsed.executed,
    skipped: parsed.skipped,
    passed: parsed.passed,
    failed: parsed.failed,
    note: "stdoutTail is capped per command; full output is in the runner receipt",
    results: compactRows,
  };
}

async function callTool(name, args) {
  let argsForEditor;
  let stdinPayload;
  let script = EDITOR;
  if (name === "verify_run") {
    const commands = Array.isArray(args?.commands)
      ? args.commands.filter((c) => typeof c === "string" && c.trim()).slice(0, 12)
      : [];
    if (commands.length === 0) {
      throw new Error("verify_run needs a non-empty `commands` array");
    }
    script = VERIFIER;
    argsForEditor = commands.flatMap((command) => ["--command", command]);
    argsForEditor.push("--json");
    if (typeof args?.timeoutMs === "number" && Number.isFinite(args.timeoutMs)) {
      argsForEditor.push("--timeout-ms", String(Math.trunc(args.timeoutMs)));
    }
  } else if (name === "analysis_run") {
    const code = typeof args?.code === "string" ? args.code : "";
    if (!code.trim()) {
      throw new Error("analysis_run needs non-empty `code`");
    }
    script = ANALYZER;
    argsForEditor = ["--json"];
    if (typeof args?.timeoutMs === "number" && Number.isFinite(args.timeoutMs)) {
      argsForEditor.push("--timeout-ms", String(Math.trunc(args.timeoutMs)));
    }
    stdinPayload = code;
  } else if (name === "self_audit") {
    script = SELF_AUDITOR;
    argsForEditor = ["--json"];
  } else if (name === "business_status") {
    script = BUSINESS_STATUS;
    argsForEditor = ["--json"];
  } else if (name === "portal_record_decision") {
    script = PORTAL_DECISIONS;
    argsForEditor = ["--record"];
    stdinPayload = JSON.stringify({
      decision: String(args?.decision ?? ""),
      ...(typeof args?.reason === "string" ? { reason: args.reason } : {}),
      ...(typeof args?.source === "string" ? { source: args.source } : {}),
    });
  } else if (name === "portal_decisions_read") {
    script = PORTAL_DECISIONS;
    argsForEditor = ["--json"];
    if (typeof args?.limit === "number" && Number.isFinite(args.limit)) {
      argsForEditor.push("--limit", String(Math.trunc(args.limit)));
    }
  } else if (name === "cockpit_memory_record") {
    script = COCKPIT_MEMORY;
    argsForEditor = ["--record-note", "--json"];
    stdinPayload = JSON.stringify({
      kind: String(args?.kind ?? ""),
      title: String(args?.title ?? ""),
      body: String(args?.body ?? ""),
      ...(typeof args?.source === "string" ? { source: args.source } : {}),
    });
  } else if (name === "cockpit_memory_read") {
    script = COCKPIT_MEMORY;
    argsForEditor = ["--notes", "--json"];
    if (typeof args?.limit === "number" && Number.isFinite(args.limit)) {
      argsForEditor.push("--limit", String(Math.trunc(args.limit)));
    }
    if (typeof args?.kind === "string" && args.kind) {
      argsForEditor.push("--kind", args.kind);
    }
  } else if (name === "exec_command") {
    script = GUARDED_EXEC;
    argsForEditor = [];
    stdinPayload = JSON.stringify({
      command: String(args?.command ?? ""),
      ...(typeof args?.cwd === "string" ? { cwd: args.cwd } : {}),
      ...(typeof args?.reason === "string" ? { reason: args.reason } : {}),
      ...(typeof args?.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
        ? { timeoutMs: args.timeoutMs }
        : {}),
    });
  } else if (name === "system_usage") {
    script = REAL_COST_LEDGER;
    argsForEditor = ["--json"];
  } else if (name === "gated_edit") {
    argsForEditor = ["--apply"];
    // Only forward fields the caller actually supplied. Coercing a missing
    // `content` to "" made a targeted replace silently truncate the file to
    // zero bytes while reporting `applied` — never synthesize an empty write.
    const payload = {
      path: String(args?.path ?? ""),
      reason: String(args?.reason ?? ""),
    };
    if (typeof args?.content === "string") {
      payload.content = args.content;
    }
    if (typeof args?.oldString === "string") {
      payload.oldString = args.oldString;
    }
    if (typeof args?.newString === "string") {
      payload.newString = args.newString;
    }
    stdinPayload = JSON.stringify(payload);
  } else if (name === "gated_edit_rollback") {
    argsForEditor = ["--rollback", String(args?.runId ?? "")];
  } else if (name === "gated_read") {
    const argsForRead = ["--read", String(args?.path ?? "")];
    if (args?.offset !== undefined) {
      argsForRead.push(String(args.offset));
    }
    if (args?.limit !== undefined) {
      if (args?.offset === undefined) {
        argsForRead.push("1");
      }
      argsForRead.push(String(args.limit));
    }
    argsForEditor = argsForRead;
  } else if (name === "gated_edit_list") {
    argsForEditor = ["--list"];
  } else {
    throw new Error(`unknown tool: ${name}`);
  }
  const result = await runProcess(script, argsForEditor, stdinPayload);
  const text = (result.stdout || result.stderr || "{}").trim();
  // Denied writes exit 3; that is a legitimate tool RESULT, not a transport error.
  const parsed = (() => {
    try {
      return JSON.parse(text);
    } catch {
      return { ok: false, raw: text.slice(0, 2000) };
    }
  })();
  const payload =
    name === "verify_run"
      ? compactVerifyResult(parsed)
      : name === "system_usage"
        ? { ...parsed, markdown: undefined }
        : parsed;
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError: false,
  };
}

process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim()) {
      void handle(JSON.parse(line)).catch((error) => {
        process.stderr.write(
          `mcp error: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      });
    }
  }
});

async function handle(request) {
  const { id, method, params } = request ?? {};
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "lcx-gated-edit", version: "1.0.0" },
      },
    });
    return;
  }
  if (typeof method === "string" && method.startsWith("notifications/")) {
    return;
  }
  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }
  if (method === "tools/call") {
    const name = params?.name;
    try {
      send({ jsonrpc: "2.0", id, result: await callTool(name, params?.arguments ?? {}) });
    } catch (error) {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: `error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        },
      });
    }
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
  }
}
