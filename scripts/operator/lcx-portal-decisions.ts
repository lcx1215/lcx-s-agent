/**
 * Append-only bridge from the DSH conversation portal into the resident system's
 * memory recall surface (`memory/portal-decisions.md`).
 *
 * Boundaries:
 * - Fixed target path under OPENCLAW_HOME/workspace/memory; callers cannot choose a path.
 * - Append-only: prior lines are never modified or removed.
 * - Read-only context for the resident agent: never an order, never a ledger,
 *   never permission to relax execution safety or approval gates.
 * - No shell, no network, no credentials.
 *
 * Usage:
 *   echo '{"decision":"...","reason":"...","source":"dsh-portal"}' | node --import tsx scripts/operator/lcx-portal-decisions.ts --record
 *   node --import tsx scripts/operator/lcx-portal-decisions.ts --json --limit 5
 */

import fs from "node:fs";
import path from "node:path";
import { listCockpitDecisions, recordCockpitDecision } from "./lcx-cockpit-memory.js";

const OPENCLAW_HOME = process.env.OPENCLAW_HOME ?? path.join(process.env.HOME ?? "", ".openclaw");
const TARGET = path.join(OPENCLAW_HOME, "workspace", "memory", "portal-decisions.md");
const MAX_DECISION_CHARS = 800;
const MAX_REASON_CHARS = 500;
const SOURCE_PATTERN = /^[a-z0-9:_-]{1,32}$/u;
const LINE_PATTERN = /^- \[([^\]]+)\] \[([^\]]+)\] (.+?)(?: — (.+))?$/u;

type PortalDecision = Readonly<{
  at: string;
  source: string;
  decision: string;
  reason?: string;
}>;

function parseArgs(argv: readonly string[]): { mode: "record" | "read"; limit: number } {
  const limitIndex = argv.indexOf("--limit");
  const limit = limitIndex >= 0 ? Number(argv[limitIndex + 1]) : 5;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new Error("--limit must be an integer in [1,50]");
  }
  if (argv.includes("--record")) {
    return { mode: "record", limit };
  }
  if (argv.includes("--json")) {
    return { mode: "read", limit };
  }
  throw new Error("usage: --record (stdin JSON) | --json [--limit N]");
}

function readLegacyMarkdown(limit: number): PortalDecision[] {
  let content: string;
  try {
    content = fs.readFileSync(TARGET, "utf8");
  } catch {
    return [];
  }
  const rows: PortalDecision[] = [];
  for (const line of content.split("\n")) {
    const match = LINE_PATTERN.exec(line.trim());
    if (!match) {
      continue;
    }
    rows.push({
      at: match[1],
      source: match[2],
      decision: match[3],
      ...(match[4] ? { reason: match[4] } : {}),
    });
  }
  return rows.slice(-limit);
}

/**
 * cockpit-memory.sqlite is the authoritative store; the markdown file is its
 * human-readable mirror. A pre-existing markdown-only history is imported once.
 */
function readRecent(limit: number): PortalDecision[] {
  const stored = listCockpitDecisions(limit);
  if (stored.length > 0) {
    return stored;
  }
  const legacy = readLegacyMarkdown(limit);
  for (const row of legacy) {
    recordCockpitDecision(row);
  }
  return legacy;
}

function record(): PortalDecision {
  let raw = "";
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
  const decision = typeof input.decision === "string" ? input.decision.trim() : "";
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  const source = typeof input.source === "string" ? input.source.trim() : "dsh-portal";
  if (decision.length < 1 || decision.length > MAX_DECISION_CHARS) {
    throw new Error(`decision must be 1..${MAX_DECISION_CHARS} characters`);
  }
  if (reason.length > MAX_REASON_CHARS) {
    throw new Error(`reason must be <= ${MAX_REASON_CHARS} characters`);
  }
  if (!SOURCE_PATTERN.test(source)) {
    throw new Error("source must match ^[a-z0-9:_-]{1,32}$");
  }
  // Reject control characters and newlines so one decision is always one append-only line.
  const hasControlChar = (text: string): boolean => {
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code < 0x20 || code === 0x7f) {
        return true;
      }
    }
    return false;
  };
  if (hasControlChar(decision) || hasControlChar(reason)) {
    throw new Error("decision/reason must be single-line text");
  }
  const entry: PortalDecision = {
    at: new Date().toISOString(),
    source,
    decision,
    ...(reason ? { reason } : {}),
  };
  recordCockpitDecision(entry);
  const line = `- [${entry.at}] [${entry.source}] ${entry.decision}${entry.reason ? ` — ${entry.reason}` : ""}\n`;
  fs.mkdirSync(path.dirname(TARGET), { recursive: true });
  fs.appendFileSync(TARGET, line, { encoding: "utf8", mode: 0o600 });
  return entry;
}

const args = parseArgs(process.argv.slice(2));
if (args.mode === "record") {
  const entry = record();
  process.stdout.write(`${JSON.stringify({ ok: true, recorded: entry, recent: readRecent(3) })}\n`);
} else {
  process.stdout.write(
    `${JSON.stringify({ ok: true, source: TARGET, decisions: readRecent(args.limit) })}\n`,
  );
}
