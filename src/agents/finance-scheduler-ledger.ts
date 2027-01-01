import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { applySqliteMigrations } from "../memory/sqlite-migrations.js";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { parseFinanceDailyDecisionRun } from "./finance-daily-decision-record.js";

export const FINANCE_SCHEDULER_DATABASE = "scheduler-ledger_1.sqlite";
const hash = (body: string) => createHash("sha256").update(body).digest("hex");
type Database = InstanceType<ReturnType<typeof requireNodeSqlite>["DatabaseSync"]>;

function readBody(row: Record<string, unknown> | undefined): string {
  if (typeof row?.body !== "string" || row.digest !== hash(row.body)) {
    throw new Error("scheduler database missing or corrupt; refusing to replay unknown attempts");
  }
  return row.body;
}

function openRead(directory: string): Database | undefined {
  const filename = path.join(directory, FINANCE_SCHEDULER_DATABASE);
  if (!fs.existsSync(filename)) {
    return undefined;
  }
  const { DatabaseSync } = requireNodeSqlite();
  return new DatabaseSync(filename, { readOnly: true });
}

/** Undefined means no migration yet, never an empty or corrupt existing database. */
export function readFinanceSchedulerDatabaseState(directory: string): string | undefined {
  const db = openRead(directory);
  if (!db) {
    return undefined;
  }
  try {
    return readBody(
      db.prepare("SELECT body, digest FROM scheduler_states ORDER BY sequence DESC LIMIT 1").get(),
    );
  } finally {
    db.close();
  }
}

/** Indexed reads do not lose the day run behind a large night-review payload. */
export function readFinanceSchedulerDatabaseRuns(
  directory: string,
): Record<string, unknown> | undefined {
  const db = openRead(directory);
  if (!db) {
    return undefined;
  }
  db.exec("BEGIN");
  try {
    readBody(
      db.prepare("SELECT body, digest FROM scheduler_states ORDER BY sequence DESC LIMIT 1").get(),
    );
    const latest: Record<string, unknown> = {};
    for (const mode of ["day", "night"]) {
      const row = db
        .prepare(
          "SELECT body, digest FROM scheduler_runs WHERE mode=? ORDER BY sequence DESC LIMIT 1",
        )
        .get(mode);
      if (row) {
        latest[mode] = JSON.parse(readBody(row));
      }
    }
    return latest;
  } finally {
    db.exec("ROLLBACK");
    db.close();
  }
}

/** Bounded original day/night history for research continuation; never an adoption index. */
export function readFinanceSchedulerDatabaseResearchRuns(
  directory: string,
  limit = 16,
): { runs: readonly { ref: string; run: unknown }[]; olderRunsMayExist: boolean } {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32) {
    throw new Error("invalid scheduler research history limit");
  }
  const db = openRead(directory);
  if (!db) {
    return { runs: [], olderRunsMayExist: false };
  }
  db.exec("BEGIN");
  try {
    readBody(
      db.prepare("SELECT body, digest FROM scheduler_states ORDER BY sequence DESC LIMIT 1").get(),
    );
    const rows = db
      .prepare(
        "SELECT body, digest FROM scheduler_runs WHERE mode IN ('day', 'night') ORDER BY sequence DESC LIMIT ?",
      )
      .all(limit + 1);
    // Verify the sentinel too: corruption is not evidence of an older valid page.
    const verified = rows.map((row) => {
      const body = readBody(row);
      return { ref: hash(body), run: JSON.parse(body) as unknown };
    });
    return { runs: verified.slice(0, limit), olderRunsMayExist: verified.length > limit };
  } finally {
    db.exec("ROLLBACK");
    db.close();
  }
}

/** Verified original day-run history for receipt attribution; skip large night payloads.
 * Missing pre-migration history stays missing, never inferred from current plans. */
export function readFinanceSchedulerDatabaseDayRuns(
  directory: string,
  limit?: number,
): readonly { ref: string; run: unknown }[] {
  const db = openRead(directory);
  if (!db) {
    return [];
  }
  db.exec("BEGIN");
  try {
    readBody(
      db.prepare("SELECT body, digest FROM scheduler_states ORDER BY sequence DESC LIMIT 1").get(),
    );
    const runs: { ref: string; run: unknown }[] = [];
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)) {
      throw new Error("invalid scheduler day history limit");
    }
    const statement =
      limit === undefined
        ? db.prepare("SELECT body, digest FROM scheduler_runs WHERE mode='day' ORDER BY sequence")
        : db.prepare(
            "SELECT body, digest FROM scheduler_runs WHERE mode='day' ORDER BY sequence DESC LIMIT ?",
          );
    for (const row of limit === undefined ? statement.iterate() : statement.iterate(limit)) {
      const body = readBody(row);
      runs.push({ ref: hash(body), run: JSON.parse(body) });
    }
    return limit === undefined ? runs : runs.toReversed();
  } finally {
    db.exec("ROLLBACK");
    db.close();
  }
}

/** Cheap readiness check for the scheduler's existing startup/maintenance owner. */
export function isFinanceSchedulerDecisionIndexCurrent(directory: string): boolean {
  const db = openRead(directory);
  if (!db) {
    return false;
  }
  try {
    if (
      !db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='scheduler_decision_index_progress'",
        )
        .get()
    ) {
      return false;
    }
    if (
      !db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name='scheduler_decision_account_time'",
        )
        .get()
    ) {
      return false;
    }
    const row = db
      .prepare(`SELECT through_sequence,
      (SELECT COALESCE(MAX(sequence), 0) FROM scheduler_runs) AS latest
      FROM scheduler_decision_index_progress WHERE id=1`)
      .get();
    return row !== undefined && row.through_sequence === row.latest;
  } finally {
    db.close();
  }
}

/** Original journal projection. A bounded writer-owned backfill must finish before use. */
function indexDecisionRuns(db: Database): void {
  const cursor = db
    .prepare("SELECT through_sequence FROM scheduler_decision_index_progress WHERE id=1")
    .get();
  let through = Number(cursor?.through_sequence ?? 0);
  const rows = db
    .prepare(
      "SELECT sequence, body, digest FROM scheduler_runs WHERE mode='day' AND sequence>? ORDER BY sequence LIMIT 64",
    )
    .iterate(through);
  let processedBytes = 0;
  const insert = db.prepare(
    "INSERT INTO scheduler_decision_index(run_sequence, account_id, instrument, completed_at, source_digest) VALUES (?, ?, ?, ?, ?)",
  );
  for (const row of rows) {
    const body = readBody(row);
    processedBytes += Buffer.byteLength(body, "utf8");
    const record = parseFinanceDailyDecisionRun(JSON.parse(body));
    if (record) {
      for (const instrument of new Set(
        record.report.tradeDecisionReview.candidateInputs.map((candidate) => candidate.instrument),
      )) {
        insert.run(
          Number(row.sequence),
          record.report.positionBook.accountId,
          instrument,
          Date.parse(record.run.completedAt),
          String(row.digest),
        );
      }
    }
    through = Number(row.sequence);
    // Stream legacy payloads and limit each writer turn; one record remains atomic.
    if (processedBytes >= 8 * 1024 * 1024) {
      break;
    }
  }
  if (
    !db
      .prepare(
        "SELECT sequence FROM scheduler_runs WHERE mode='day' AND sequence>? ORDER BY sequence LIMIT 1",
      )
      .get(through)
  ) {
    through = Number(
      db.prepare("SELECT COALESCE(MAX(sequence), 0) AS sequence FROM scheduler_runs").get()
        ?.sequence,
    );
  }
  db.prepare(
    "INSERT INTO scheduler_decision_index_progress(id, through_sequence) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET through_sequence=excluded.through_sequence",
  ).run(through);
}

/** Select relevant history before the packet limit; never scan full run bodies per decision. */
export function readFinanceSchedulerDecisionRuns(
  directory: string,
  scope: {
    accountId: string;
    asOf: string;
    instruments?: readonly string[];
    limit: number;
  },
): readonly { ref: string; run: unknown }[] {
  if (
    !Number.isSafeInteger(scope.limit) ||
    scope.limit < 1 ||
    scope.limit > 100 ||
    !Number.isFinite(Date.parse(scope.asOf))
  ) {
    throw new Error("invalid scheduler decision scope");
  }
  const db = openRead(directory);
  if (!db) {
    throw new Error("scheduler decision history unavailable");
  }
  db.exec("BEGIN");
  try {
    readBody(
      db.prepare("SELECT body, digest FROM scheduler_states ORDER BY sequence DESC LIMIT 1").get(),
    );
    const through = db
      .prepare("SELECT through_sequence FROM scheduler_decision_index_progress WHERE id=1")
      .get();
    const latest = db
      .prepare("SELECT COALESCE(MAX(sequence), 0) AS sequence FROM scheduler_runs")
      .get();
    if (!through || through.through_sequence !== latest?.sequence) {
      throw new Error("scheduler decision history indexing incomplete");
    }
    const selected = new Map<number, { digest: string; instrument: string; completedAt: number }>();
    if (scope.instruments === undefined) {
      // Account configuration needs operations across holdings and candidates. Read
      // the existing derived index in completion order, stopping after distinct
      // runs rather than letting a many-candidate run consume the run window.
      const rows = db.prepare(`SELECT run_sequence, source_digest, completed_at, instrument
        FROM scheduler_decision_index INDEXED BY scheduler_decision_account_time
        WHERE account_id=? AND completed_at<?
        ORDER BY completed_at DESC, run_sequence DESC`);
      for (const row of rows.iterate(scope.accountId, Date.parse(scope.asOf))) {
        selected.set(Number(row.run_sequence), {
          digest: String(row.source_digest),
          instrument: String(row.instrument),
          completedAt: Number(row.completed_at),
        });
        if (selected.size === scope.limit) {
          break;
        }
      }
    } else {
      const query =
        db.prepare(`SELECT run_sequence, source_digest, completed_at FROM scheduler_decision_index
      WHERE account_id=? AND instrument=? AND completed_at<?
      ORDER BY completed_at DESC, run_sequence DESC LIMIT ?`);
      const queues = [...new Set(scope.instruments)].map((instrument) => ({
        instrument,
        rows: query.all(scope.accountId, instrument, Date.parse(scope.asOf), scope.limit),
      }));
      for (let depth = 0; depth < scope.limit && selected.size < scope.limit; depth++) {
        for (const queue of queues) {
          const row = queue.rows[depth];
          if (row) {
            selected.set(Number(row.run_sequence), {
              digest: String(row.source_digest),
              instrument: queue.instrument,
              completedAt: Number(row.completed_at),
            });
          }
          if (selected.size === scope.limit) {
            break;
          }
        }
      }
    }
    const read = db.prepare(
      "SELECT body, digest FROM scheduler_runs WHERE sequence=? AND mode='day'",
    );
    return (
      [...selected]
        // Recovery imports may append older decisions after newer ones.
        .toSorted(([left, a], [right, b]) => a.completedAt - b.completedAt || left - right)
        .map(([sequence, indexed]) => {
          const row = read.get(sequence);
          const body = readBody(row);
          const run: unknown = JSON.parse(body);
          const parsed = parseFinanceDailyDecisionRun(run);
          if (
            row?.digest !== indexed.digest ||
            !parsed ||
            parsed.report.positionBook.accountId !== scope.accountId ||
            Date.parse(parsed.run.completedAt) !== indexed.completedAt ||
            Date.parse(parsed.run.completedAt) >= Date.parse(scope.asOf) ||
            !parsed.report.tradeDecisionReview.candidateInputs.some(
              (candidate) => candidate.instrument === indexed.instrument,
            )
          ) {
            throw new Error("scheduler decision index does not match verified run");
          }
          return { ref: hash(body), run };
        })
    );
  } finally {
    db.exec("ROLLBACK");
    db.close();
  }
}

/**
 * Ordered scheduler schema. Never edit an applied migration: the ledger records
 * its checksum, so a changed body fails instead of being replayed.
 */
const FINANCE_SCHEDULER_MIGRATIONS = [
  {
    version: 1,
    description: "Atomic scheduler state and terminal run journal",
    sql: `
        CREATE TABLE IF NOT EXISTS scheduler_states (
          sequence INTEGER PRIMARY KEY, recorded_at TEXT NOT NULL, body TEXT NOT NULL, digest TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS scheduler_runs (
          sequence INTEGER PRIMARY KEY, event_key TEXT NOT NULL UNIQUE, mode TEXT NOT NULL,
          body TEXT NOT NULL, digest TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS scheduler_runs_mode ON scheduler_runs(mode, sequence);
      `,
  },
  {
    version: 2,
    description: "Derived account and instrument decision lookup with resumable backfill",
    sql: `
            CREATE TABLE IF NOT EXISTS scheduler_decision_index (
              run_sequence INTEGER NOT NULL, account_id TEXT NOT NULL, instrument TEXT NOT NULL,
              completed_at INTEGER NOT NULL, source_digest TEXT NOT NULL,
              PRIMARY KEY(run_sequence, instrument)
            );
            CREATE INDEX IF NOT EXISTS scheduler_decision_scope
              ON scheduler_decision_index(account_id, instrument, completed_at DESC, run_sequence DESC);
            CREATE TABLE IF NOT EXISTS scheduler_decision_index_progress (
              id INTEGER PRIMARY KEY CHECK(id=1), through_sequence INTEGER NOT NULL
            );
          `,
  },
  {
    version: 3,
    description: "Bounded account-wide execution history for research configuration",
    sql: `CREATE INDEX IF NOT EXISTS scheduler_decision_account_time
            ON scheduler_decision_index(account_id, completed_at DESC, run_sequence DESC);`,
  },
  {
    version: 4,
    description: "Durable agent-requested wake queue",
    sql: `
            CREATE TABLE IF NOT EXISTS scheduler_wakes (
              wake_id TEXT PRIMARY KEY, requested_at TEXT NOT NULL, due_at TEXT NOT NULL,
              mode TEXT NOT NULL, body TEXT NOT NULL, digest TEXT NOT NULL,
              claimed_at TEXT, completed_at TEXT, outcome TEXT, attempts INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS scheduler_wakes_due
              ON scheduler_wakes(completed_at, due_at);
          `,
  },
] as const;

/** Called only by the existing scheduler write owner under its process lock. */
export function commitFinanceSchedulerDatabaseState(
  directory: string,
  body: string,
  runs: readonly Record<string, unknown>[],
): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = path.join(directory, FINANCE_SCHEDULER_DATABASE);
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(filename);
  try {
    fs.chmodSync(filename, 0o600);
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    applySqliteMigrations({
      db,
      ledgerTable: "finance_scheduler_migrations",
      migrations: FINANCE_SCHEDULER_MIGRATIONS,
    });
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const run of runs) {
        if (run.mode !== "day" && run.mode !== "night") {
          throw new Error("invalid scheduler run mode; history was not imported");
        }
        const raw = JSON.stringify(run);
        const digest = hash(raw);
        const key = typeof run.runId === "string" ? run.runId : `legacy:${digest}`;
        const existing = db
          .prepare("SELECT body, digest FROM scheduler_runs WHERE event_key=?")
          .get(key);
        if (existing) {
          if (readBody(existing) !== raw) {
            throw new Error("scheduler run identity conflict; refusing to overwrite history");
          }
        } else {
          db.prepare(
            "INSERT INTO scheduler_runs(event_key, mode, body, digest) VALUES (?, ?, ?, ?)",
          ).run(key, run.mode, raw, digest);
        }
      }
      indexDecisionRuns(db);
      const latest = db
        .prepare("SELECT body, digest FROM scheduler_states ORDER BY sequence DESC LIMIT 1")
        .get();
      if (!latest || readBody(latest) !== body) {
        db.prepare("INSERT INTO scheduler_states(recorded_at, body, digest) VALUES (?, ?, ?)").run(
          new Date().toISOString(),
          body,
          hash(body),
        );
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

export const FINANCE_SCHEDULER_WAKE_MODES = ["day", "night", "maintenance"] as const;
export type FinanceSchedulerWakeMode = (typeof FINANCE_SCHEDULER_WAKE_MODES)[number];

export type FinanceSchedulerWake = Readonly<{
  schemaVersion: "lcx_finance_scheduler_wake_v1";
  wakeId: string;
  requestedAt: string;
  dueAt: string;
  mode: FinanceSchedulerWakeMode;
  reason: string;
  attempts: number;
}>;

export type FinanceSchedulerWakeState = FinanceSchedulerWake &
  Readonly<{
    claimedAt: string | null;
    completedAt: string | null;
    outcome: string | null;
  }>;

const WAKE_REASON_MAX = 500;
const WAKE_HORIZON_MS = 7 * 24 * 60 * 60 * 1_000;
const WAKE_CLAIM_STALE_MS = 60 * 60 * 1_000;
const WAKE_PENDING_MAX = 16;

function openSchedulerWriteDatabase(directory: string): Database {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = path.join(directory, FINANCE_SCHEDULER_DATABASE);
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(filename);
  try {
    fs.chmodSync(filename, 0o600);
  } catch (error) {
    db.close();
    throw error;
  }
  db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
  applySqliteMigrations({
    db,
    ledgerTable: "finance_scheduler_migrations",
    migrations: FINANCE_SCHEDULER_MIGRATIONS,
  });
  return db;
}

function parseWake(row: Record<string, unknown>): FinanceSchedulerWakeState {
  const wake = JSON.parse(readBody(row)) as FinanceSchedulerWake;
  return {
    ...wake,
    dueAt: typeof row.due_at === "string" ? row.due_at : wake.dueAt,
    attempts: typeof row.attempts === "number" ? row.attempts : wake.attempts,
    claimedAt: typeof row.claimed_at === "string" ? row.claimed_at : null,
    completedAt: typeof row.completed_at === "string" ? row.completed_at : null,
    outcome: typeof row.outcome === "string" ? row.outcome : null,
  };
}

/**
 * Enqueue one bounded agent follow-up. The request is durable until the resident
 * scheduler claims it; the scheduler's own replay guards still decide whether a
 * day/night run may fire. A wake never grants trading authority and never edits
 * scheduler state.
 */
export function requestFinanceSchedulerWake(
  directory: string,
  input: Readonly<{
    mode: FinanceSchedulerWakeMode;
    reason: string;
    dueAt?: string;
    wakeId?: string;
    requestedAt?: string;
  }>,
): FinanceSchedulerWakeState {
  if (!FINANCE_SCHEDULER_WAKE_MODES.includes(input.mode)) {
    throw new Error("finance wake requires a supported mode");
  }
  const reason = input.reason.trim();
  if (!reason || reason.length > WAKE_REASON_MAX) {
    throw new Error(`finance wake reason must be 1-${WAKE_REASON_MAX} characters`);
  }
  const requestedAt = input.requestedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(requestedAt))) {
    throw new Error("finance wake requestedAt must be an ISO timestamp");
  }
  const dueAt = input.dueAt ?? requestedAt;
  const due = Date.parse(dueAt);
  if (!Number.isFinite(due)) {
    throw new Error("finance wake dueAt must be an ISO timestamp");
  }
  if (due - Date.parse(requestedAt) > WAKE_HORIZON_MS) {
    throw new Error("finance wake dueAt is beyond the 7-day horizon");
  }
  const wakeId = (input.wakeId ?? `wake:${randomUUID()}`).trim();
  if (!wakeId) {
    throw new Error("finance wake requires a wakeId");
  }
  const wake: FinanceSchedulerWake = Object.freeze({
    schemaVersion: "lcx_finance_scheduler_wake_v1",
    wakeId,
    requestedAt,
    dueAt: new Date(due).toISOString(),
    mode: input.mode,
    reason,
    attempts: 0,
  });
  const body = JSON.stringify(wake);
  const digest = hash(body);
  const db = openSchedulerWriteDatabase(directory);
  try {
    db.exec("BEGIN IMMEDIATE");
    const existing = db
      .prepare("SELECT body, digest FROM scheduler_wakes WHERE wake_id=?")
      .get(wakeId);
    if (existing) {
      if (readBody(existing) !== body) {
        throw new Error("finance wake identity conflict; refusing to overwrite the request");
      }
      db.exec("COMMIT");
      const row = db.prepare("SELECT * FROM scheduler_wakes WHERE wake_id=?").get(wakeId) as
        | Record<string, unknown>
        | undefined;
      if (!row) {
        throw new Error("finance wake disappeared after a verified insert");
      }
      return parseWake(row);
    }
    const pending = Number(
      db.prepare("SELECT COUNT(*) AS count FROM scheduler_wakes WHERE completed_at IS NULL").get()
        ?.count ?? 0,
    );
    if (pending >= WAKE_PENDING_MAX) {
      throw new Error(`finance wake queue is full (${pending} pending); wait for the scheduler`);
    }
    db.prepare(
      `INSERT INTO scheduler_wakes(wake_id, requested_at, due_at, mode, body, digest, attempts)
       VALUES (?, ?, ?, ?, ?, ?, 0)`,
    ).run(wakeId, requestedAt, wake.dueAt, wake.mode, body, digest);
    db.exec("COMMIT");
    return { ...wake, claimedAt: null, completedAt: null, outcome: null };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Claim due wakes for this scheduler tick. A stale claim is reclaimable because the
 * downstream `fire` owner independently refuses a duplicate day/night attempt.
 */
export function claimDueFinanceSchedulerWakes(
  directory: string,
  options: Readonly<{
    now?: string;
    limit?: number;
    modes?: readonly FinanceSchedulerWakeMode[];
  }> = {},
): readonly FinanceSchedulerWakeState[] {
  const limit = options.limit ?? 2;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 8) {
    throw new Error("finance wake claim limit must be an integer from 1 to 8");
  }
  const now = options.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) {
    throw new Error("finance wake claim time must be an ISO timestamp");
  }
  const modes = options.modes;
  if (modes !== undefined && modes.some((mode) => !FINANCE_SCHEDULER_WAKE_MODES.includes(mode))) {
    throw new Error("finance wake claim mode is unsupported");
  }
  if (!fs.existsSync(path.join(directory, FINANCE_SCHEDULER_DATABASE))) {
    return [];
  }
  const db = openSchedulerWriteDatabase(directory);
  try {
    db.exec("BEGIN IMMEDIATE");
    const staleBefore = new Date(nowMs - WAKE_CLAIM_STALE_MS).toISOString();
    const modeFilter =
      modes === undefined
        ? ""
        : modes.length === 0
          ? " AND 0"
          : ` AND mode IN (${modes.map(() => "?").join(", ")})`;
    const rows = db
      .prepare(
        `SELECT body, digest, due_at, attempts, claimed_at FROM scheduler_wakes
         WHERE completed_at IS NULL AND due_at<=? AND (claimed_at IS NULL OR claimed_at<=?)${modeFilter}
         ORDER BY due_at, requested_at LIMIT ?`,
      )
      .all(now, staleBefore, ...(modes ?? []), limit) as Array<Record<string, unknown>>;
    const claim = db.prepare("UPDATE scheduler_wakes SET claimed_at=? WHERE wake_id=?");
    for (const row of rows) {
      const wake = parseWake(row);
      claim.run(now, wake.wakeId);
    }
    db.exec("COMMIT");
    return rows.map((row) => ({ ...parseWake(row), claimedAt: now }));
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Finish a claimed wake. A failed wake is deferred for 30 minutes and becomes
 * terminal after three attempts, so a permanent error cannot spin the scheduler.
 */
export function completeFinanceSchedulerWake(
  directory: string,
  input: Readonly<{
    wakeId: string;
    ok: boolean;
    detail?: string;
    now?: string;
    retryDelayMs?: number;
    maxAttempts?: number;
  }>,
): FinanceSchedulerWakeState {
  const now = input.now ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(now))) {
    throw new Error("finance wake completion time must be an ISO timestamp");
  }
  const maxAttempts = input.maxAttempts ?? 3;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
    throw new Error("finance wake maxAttempts must be an integer from 1 to 10");
  }
  const retryDelayMs = Math.max(0, input.retryDelayMs ?? 30 * 60 * 1_000);
  const detail = input.detail?.slice(0, 500);
  const db = openSchedulerWriteDatabase(directory);
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT * FROM scheduler_wakes WHERE wake_id=?").get(input.wakeId) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      throw new Error("finance wake is not retained");
    }
    const wake = parseWake(row);
    if (wake.completedAt) {
      db.exec("COMMIT");
      return wake;
    }
    const attempts = wake.attempts + 1;
    const outcome = JSON.stringify({ ok: input.ok, detail: detail ?? null, at: now });
    if (input.ok || attempts >= maxAttempts) {
      db.prepare(
        "UPDATE scheduler_wakes SET attempts=?, completed_at=?, outcome=?, claimed_at=NULL WHERE wake_id=?",
      ).run(attempts, now, outcome, input.wakeId);
    } else {
      db.prepare(
        "UPDATE scheduler_wakes SET attempts=?, due_at=?, outcome=?, claimed_at=NULL WHERE wake_id=?",
      ).run(
        attempts,
        new Date(Date.parse(now) + retryDelayMs).toISOString(),
        outcome,
        input.wakeId,
      );
    }
    db.exec("COMMIT");
    const updated = db.prepare("SELECT * FROM scheduler_wakes WHERE wake_id=?").get(input.wakeId) as
      | Record<string, unknown>
      | undefined;
    if (!updated) {
      throw new Error("finance wake disappeared after completion");
    }
    return parseWake(updated);
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  } finally {
    db.close();
  }
}

/** Read-only wake view for the agent; newest first and bounded. */
export function readFinanceSchedulerWakes(
  directory: string,
  limit = 20,
): readonly FinanceSchedulerWakeState[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    throw new Error("finance wake read limit must be an integer from 1 to 50");
  }
  if (!fs.existsSync(path.join(directory, FINANCE_SCHEDULER_DATABASE))) {
    return [];
  }
  const db = openRead(directory);
  if (!db) {
    return [];
  }
  try {
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='scheduler_wakes'")
      .get();
    if (!table) {
      return [];
    }
    const rows = db
      .prepare("SELECT * FROM scheduler_wakes ORDER BY due_at DESC, requested_at DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(parseWake);
  } finally {
    db.close();
  }
}
