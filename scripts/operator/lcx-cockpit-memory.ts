/**
 * lcx-cockpit-memory — the cockpit's own durable memory database.
 *
 * The DSH cockpit kept conversation text only in session logs and decisions in a
 * markdown file; nothing indexed them, and no other agent store could be queried
 * by kind. This is a small SQLite store owned by the cockpit, separate from the
 * finance execution ledgers under state/finance:
 *
 *   decisions — owner-agreed policy/scope/next-step decisions (portal write-back)
 *   notes     — distilled long-term memory: fact | preference | lesson | commitment
 *
 * It never holds orders, credentials, account state or execution authority.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-cockpit-memory.ts --stats --json
 *   node --import tsx scripts/operator/lcx-cockpit-memory.ts --read --limit 5 --json
 *   node --import tsx scripts/operator/lcx-cockpit-memory.ts --notes --kind preference --json
 *   node --import tsx scripts/operator/lcx-cockpit-memory.ts --context
 *   echo '{"kind":"lesson","title":"...","body":"..."}' | ... --record-note
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { requireNodeSqlite } from "../../src/memory/sqlite.js";

export type CockpitDecision = {
  at: string;
  source: string;
  decision: string;
  reason?: string;
};

export type CockpitNote = {
  at: string;
  kind: string;
  title: string;
  body: string;
  source: string;
};

const NOTE_KINDS = /^(fact|preference|lesson|commitment)$/u;

export function cockpitMemoryPath(): string {
  const home = process.env.OPENCLAW_HOME ?? path.join(process.env.HOME ?? "", ".openclaw");
  return path.join(home, "workspace", "state", "dsh", "cockpit-memory.sqlite");
}

type SqliteDb = {
  exec(sql: string): void;
  close(): void;
  prepare(sql: string): {
    run(...params: unknown[]): { lastInsertRowid?: number | bigint; changes?: number | bigint };
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
  };
};

function openDb(file = cockpitMemoryPath()): SqliteDb {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(file) as unknown as SqliteDb;
  db.exec("PRAGMA busy_timeout = 3000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      source TEXT NOT NULL,
      decision TEXT NOT NULL,
      reason TEXT,
      recorded_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      source TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
  `);
  return db;
}

export function recordCockpitDecision(entry: CockpitDecision): void {
  const db = openDb();
  try {
    db.prepare(
      "INSERT INTO decisions (at, source, decision, reason, recorded_at) VALUES (?, ?, ?, ?, ?)",
    ).run(entry.at, entry.source, entry.decision, entry.reason ?? null, new Date().toISOString());
  } finally {
    db.close();
  }
}

export function listCockpitDecisions(limit = 5): CockpitDecision[] {
  const db = openDb();
  try {
    const rows = db
      .prepare("SELECT at, source, decision, reason FROM decisions ORDER BY id DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.toReversed().map((row) => ({
      at: String(row.at),
      source: String(row.source),
      decision: String(row.decision),
      ...(typeof row.reason === "string" && row.reason ? { reason: row.reason } : {}),
    }));
  } finally {
    db.close();
  }
}

export function recordCockpitNote(entry: CockpitNote): void {
  const db = openDb();
  try {
    db.prepare(
      "INSERT INTO notes (at, kind, title, body, source, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(entry.at, entry.kind, entry.title, entry.body, entry.source, new Date().toISOString());
  } finally {
    db.close();
  }
}

export function listCockpitNotes(limit = 10, kind?: string): CockpitNote[] {
  const db = openDb();
  try {
    const rows = (
      kind
        ? db
            .prepare(
              "SELECT at, kind, title, body, source FROM notes WHERE kind = ? ORDER BY id DESC LIMIT ?",
            )
            .all(kind, limit)
        : db
            .prepare("SELECT at, kind, title, body, source FROM notes ORDER BY id DESC LIMIT ?")
            .all(limit)
    ) as Array<Record<string, unknown>>;
    return rows.toReversed().map((row) => ({
      at: String(row.at),
      kind: String(row.kind),
      title: String(row.title),
      body: String(row.body),
      source: String(row.source),
    }));
  } finally {
    db.close();
  }
}

export function cockpitMemoryStats(): {
  path: string;
  exists: boolean;
  bytes: number;
  decisions: number;
  notes: number;
  lastDecisionAt: string | null;
  lastNoteAt: string | null;
} {
  const file = cockpitMemoryPath();
  const exists = fs.existsSync(file);
  const db = openDb(file);
  try {
    const decisions = Number(
      (db.prepare("SELECT COUNT(*) AS n FROM decisions").get() as { n: number }).n,
    );
    const notes = Number((db.prepare("SELECT COUNT(*) AS n FROM notes").get() as { n: number }).n);
    const lastDecision = db.prepare("SELECT MAX(at) AS at FROM decisions").get() as {
      at?: string | null;
    };
    const lastNote = db.prepare("SELECT MAX(at) AS at FROM notes").get() as { at?: string | null };
    return {
      path: file,
      exists,
      bytes: exists ? fs.statSync(file).size : 0,
      decisions,
      notes,
      lastDecisionAt: lastDecision?.at ?? null,
      lastNoteAt: lastNote?.at ?? null,
    };
  } finally {
    db.close();
  }
}

/** Compact digest for session-start context injection. */
export function cockpitContextDigest(limit = 5): string {
  const decisions = listCockpitDecisions(limit);
  const notes = listCockpitNotes(limit);
  const lines = ["## 驾驶舱记忆（cockpit-memory.sqlite）"];
  lines.push(
    decisions.length === 0
      ? "- 最近决定：无"
      : `- 最近决定：\n${decisions.map((d) => `  - [${d.at}] ${d.decision}${d.reason ? ` — ${d.reason}` : ""}`).join("\n")}`,
  );
  lines.push(
    notes.length === 0
      ? "- 长期记忆：无"
      : `- 长期记忆：\n${notes.map((n) => `  - [${n.at}] (${n.kind}) ${n.title}：${n.body.slice(0, 160)}`).join("\n")}`,
  );
  return lines.join("\n");
}

function readStdinJson(): Record<string, unknown> {
  const raw = fs.readFileSync(0, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("stdin must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function main(): void {
  const argv = process.argv.slice(2);
  const json = argv.includes("--json");
  const flagValue = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const limitRaw = flagValue("--limit");
  const limit = limitRaw ? Number(limitRaw) : 5;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new Error("--limit must be an integer in [1,50]");
  }
  let result: unknown;
  if (argv.includes("--record-decision")) {
    const input = readStdinJson();
    const entry: CockpitDecision = {
      at: new Date().toISOString(),
      source: typeof input.source === "string" ? input.source : "dsh-portal",
      decision: typeof input.decision === "string" ? input.decision : "",
      ...(typeof input.reason === "string" && input.reason ? { reason: input.reason } : {}),
    };
    if (!entry.decision) {
      throw new Error("decision is required");
    }
    recordCockpitDecision(entry);
    result = { ok: true, recorded: entry };
  } else if (argv.includes("--record-note")) {
    const input = readStdinJson();
    const kind = typeof input.kind === "string" ? input.kind : "";
    if (!NOTE_KINDS.test(kind)) {
      throw new Error("kind must be fact|preference|lesson|commitment");
    }
    const title = (typeof input.title === "string" ? input.title : "").trim();
    const body = (typeof input.body === "string" ? input.body : "").trim();
    if (!title || !body) {
      throw new Error("title and body are required");
    }
    const entry: CockpitNote = {
      at: new Date().toISOString(),
      kind,
      title: title.slice(0, 200),
      body: body.slice(0, 4000),
      source: typeof input.source === "string" ? input.source : "dsh-portal",
    };
    recordCockpitNote(entry);
    result = { ok: true, recorded: entry };
  } else if (argv.includes("--notes")) {
    result = { ok: true, notes: listCockpitNotes(limit, flagValue("--kind")) };
  } else if (argv.includes("--stats")) {
    result = { ok: true, ...cockpitMemoryStats() };
  } else if (argv.includes("--context")) {
    process.stdout.write(`${cockpitContextDigest(limit)}\n`);
    return;
  } else {
    result = { ok: true, decisions: listCockpitDecisions(limit) };
  }
  process.stdout.write(
    json ? `${JSON.stringify(result)}\n` : `${JSON.stringify(result, null, 2)}\n`,
  );
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  main();
}
