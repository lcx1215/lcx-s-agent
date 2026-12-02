/**
 * The durable portfolio-candidate ledger.
 *
 * This is the producer side of the "the model may emit an arbitrary position target" lever. It is
 * deliberately the *narrower* counterpart to the strategy-rule ledger: a strategy rule declares
 * *how* to trade, whereas a candidate declares *what* to hold right now — an instrument, a weight
 * and a stance inside a budgeted strategy sleeve.
 *
 * ### Why a separate ledger and not a field on the plan
 *
 * A plan (`FinancePortfolioPlan`) is controller-owned and carries *budget envelopes* (strategy ids
 * with a `budgetFraction`). It does not — and should not — name instruments: capital allocation
 * and instrument selection are different authoring moments, and collapsing them would let a plan
 * both set the budget and spend it in the same breath. Instead the model emits candidates here,
 * and `composeFinancePortfolioTargets` later enforces the one invariant that matters: a funded
 * sleeve must have exactly one current candidate, and an unfunded sleeve cannot be spent. The
 * candidate therefore carries only what the model is free to choose — instrument, weight, stance,
 * the evidence it cites — and is gated downstream, never in this store.
 *
 * ### Envelope-only validation, like the rule ledger
 *
 * The ledger validates the *shape* of a candidate (it reuses `candidateSchema`) but does not
 * interpret its trading merits. Budget gating, evidence authenticity and risk checks all happen at
 * composition time, where the plan is in scope. Storing a candidate is not spending capital.
 *
 * ### Expiry, not immortality
 *
 * Unlike a declared rule, a candidate is a point-in-time intent. It carries `validUntil`; the
 * reader drops anything expired as of the requested `asOf`, so a candidate emitted last cycle does
 * not silently re-arm this cycle. Within a cycle, the reader de-duplicates by `strategyId`, keeping
 * the most recent non-expired emission — the model's latest word wins, and an older emission for the
 * same sleeve is not replayed alongside it (which would break compose's one-candidate-per-sleeve rule).
 */

import { chmodSync, mkdirSync } from "node:fs";
import fs from "node:fs/promises";
import { z } from "zod";
import { applySqliteMigrations, type SqliteMigration } from "../memory/sqlite-migrations.js";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { caseflowFingerprint } from "./finance-caseflow.js";
import {
  candidateSchema,
  type FinancePortfolioCandidate,
} from "./finance-portfolio-composition.js";
import { financePortfolioCandidateLedgerPath } from "./finance-state-dir.js";

const Text = z.string().trim().min(1);
const Iso = z.string().datetime();
const Hash = z.string().regex(/^[a-f0-9]{64}$/u);

export const FINANCE_PORTFOLIO_CANDIDATE_RECORD_SCHEMA =
  "lcx_finance_portfolio_candidate_v1" as const;

const CandidateBody = z
  .object({
    kind: z.literal("candidate"),
    /** Wall-clock instant the model observed what it is reacting to. */
    observedAt: Iso,
    /** Hard expiry. `null` means "valid until replaced" (sticky across cycles). */
    validUntil: z.string().datetime().nullable(),
    /** Free-text reasoning the model attaches; carried, never interpreted. */
    rationale: Text.max(2000).optional(),
    /** The instrument/weight/stance intent, validated by `candidateSchema`. */
    candidate: candidateSchema,
  })
  .strict();

export type FinancePortfolioCandidateBody = z.infer<typeof CandidateBody>;

const FinancePortfolioCandidateRecordSchema = z.object({
  schemaVersion: z.literal(FINANCE_PORTFOLIO_CANDIDATE_RECORD_SCHEMA),
  recordKey: z.string(),
  sequence: z.number().int().positive(),
  previousRef: z.string().nullable(),
  ref: Hash,
  recordedAt: Iso,
  body: CandidateBody,
});

export type FinancePortfolioCandidateRecord = z.infer<typeof FinancePortfolioCandidateRecordSchema>;

function databasePath(directory: string): string {
  return financePortfolioCandidateLedgerPath(directory);
}

const CANDIDATE_MIGRATION_LEDGER = "finance_portfolio_candidate_migrations";
const CANDIDATE_MIGRATIONS: readonly SqliteMigration[] = [
  {
    version: 1,
    description: "append-only portfolio candidate ledger",
    sql: `
      CREATE TABLE IF NOT EXISTS finance_portfolio_candidate_records (
        kind TEXT NOT NULL, record_key TEXT NOT NULL, sequence INTEGER NOT NULL,
        ref TEXT NOT NULL UNIQUE, body TEXT NOT NULL,
        PRIMARY KEY(kind,record_key), UNIQUE(sequence)
      );
      CREATE TRIGGER IF NOT EXISTS finance_portfolio_candidate_no_update BEFORE UPDATE ON finance_portfolio_candidate_records BEGIN SELECT RAISE(ABORT,'portfolio candidate records are append-only'); END;
      CREATE TRIGGER IF NOT EXISTS finance_portfolio_candidate_no_delete BEFORE DELETE ON finance_portfolio_candidate_records BEGIN SELECT RAISE(ABORT,'portfolio candidate records are append-only'); END;
    `,
  },
];

type CandidateDatabase = InstanceType<ReturnType<typeof requireNodeSqlite>["DatabaseSync"]>;

/**
 * Read every record and re-verify the chain. A row whose stored `ref` no longer matches its body,
 * or whose sequence or back-link is off, is a hard error rather than a silent skip.
 */
function readStoredRecords(db: CandidateDatabase): FinancePortfolioCandidateRecord[] {
  const rows = db
    .prepare("SELECT ref, body FROM finance_portfolio_candidate_records ORDER BY sequence")
    .all() as unknown as ReadonlyArray<{ ref: string; body: string }>;
  let previousRef: string | null = null;
  return rows.map((row, index) => {
    const parsed = FinancePortfolioCandidateRecordSchema.parse(JSON.parse(row.body));
    if (parsed.sequence !== index + 1) {
      throw new Error(
        `portfolio candidate ledger sequence mismatch at ${index + 1}: stored ${parsed.sequence}`,
      );
    }
    if (parsed.previousRef !== previousRef) {
      throw new Error(`portfolio candidate ledger chain broken at ${index + 1}`);
    }
    if (caseflowFingerprint(parsed.body) !== row.ref) {
      throw new Error(
        `portfolio candidate record ${parsed.recordKey} does not match its stored ref`,
      );
    }
    previousRef = row.ref;
    return parsed;
  });
}

function openDatabase(directory: string): CandidateDatabase {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(databasePath(directory));
  chmodSync(databasePath(directory), 0o600);
  db.exec(
    `PRAGMA busy_timeout=5000; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;`,
  );
  applySqliteMigrations({
    db,
    ledgerTable: CANDIDATE_MIGRATION_LEDGER,
    migrations: CANDIDATE_MIGRATIONS,
  });
  return db;
}

function openReadOnlyDatabase(directory: string): CandidateDatabase {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(databasePath(directory), { readOnly: true });
  db.exec("PRAGMA busy_timeout=5000; PRAGMA query_only=ON;");
  return db;
}

function hasCandidateTable(db: CandidateDatabase): boolean {
  return (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get("finance_portfolio_candidate_records") !== undefined
  );
}

export type FinancePortfolioCandidateAppend = Readonly<{
  record: FinancePortfolioCandidateRecord;
  /** `false` when an identical emission was already present: append-only and idempotent. */
  appended: boolean;
  recordCount: number;
  headRef: string | null;
}>;

async function appendRecord(
  directory: string,
  body: FinancePortfolioCandidateBody,
): Promise<FinancePortfolioCandidateAppend> {
  const observed = Date.parse(body.observedAt);
  if (!Number.isFinite(observed)) {
    throw new Error("portfolio candidate requires an ISO observation timestamp");
  }
  if (observed > Date.now()) {
    throw new Error("portfolio candidate observation cannot be dated in the future");
  }
  const validUntil = body.validUntil === null ? null : Date.parse(body.validUntil);
  if (validUntil !== null && !Number.isFinite(validUntil)) {
    throw new Error("portfolio candidate validUntil must be an ISO timestamp or null");
  }
  if (validUntil !== null && validUntil < observed) {
    throw new Error("portfolio candidate validUntil cannot precede observedAt");
  }
  const db = openDatabase(directory);
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const records = readStoredRecords(db);
      const existing = records.find(
        (item) => caseflowFingerprint(item.body) === caseflowFingerprint(body),
      );
      if (existing) {
        // Exact replay of an emission already in the book: append-only and idempotent, not an error.
        db.exec("COMMIT");
        return Object.freeze({
          record: existing,
          appended: false,
          recordCount: records.length,
          headRef: records.at(-1)?.ref ?? null,
        });
      }
      const sequence = records.length + 1;
      const previousRef = records.at(-1)?.ref ?? null;
      const stored = {
        schemaVersion: FINANCE_PORTFOLIO_CANDIDATE_RECORD_SCHEMA,
        recordKey: `candidate:${sequence}`,
        sequence,
        previousRef,
        ref: caseflowFingerprint(body),
        recordedAt: new Date().toISOString(),
        body,
      };
      const parsed = FinancePortfolioCandidateRecordSchema.parse(stored);
      db.prepare(
        "INSERT INTO finance_portfolio_candidate_records(kind,record_key,sequence,ref,body) VALUES(?,?,?,?,?)",
      ).run(parsed.body.kind, parsed.recordKey, sequence, parsed.ref, JSON.stringify(parsed));
      db.exec("COMMIT");
      return Object.freeze({
        record: parsed,
        appended: true,
        recordCount: sequence,
        headRef: parsed.ref,
      });
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

export async function appendFinancePortfolioCandidate(
  directory: string,
  input: unknown,
): Promise<FinancePortfolioCandidateAppend> {
  const parsed = CandidateBody.parse(input);
  return appendRecord(directory, parsed);
}

export type FinancePortfolioCandidateLedgerRead = Readonly<{
  /**
   * Current candidates, de-duplicated to the most recent non-expired emission per strategy id.
   * This is the set the daily cycle should feed to `composeFinancePortfolioTargets` as
   * `researchCandidates`: exactly one candidate per sleeve the model currently wants.
   */
  candidates: readonly FinancePortfolioCandidate[];
  /** All non-expired stored records (oldest first), for audit and transparency. */
  records: readonly FinancePortfolioCandidateRecord[];
  recordCount: number;
  headRef: string | null;
  databasePresent: boolean;
}>;

/**
 * Read candidates valid as of `asOf`. Expired emissions are dropped; for each strategy id only the
 * most recent still-valid emission is kept. When `asOf` is omitted every stored record is treated
 * as current (used by inspection tools that do not window by time).
 */
export async function readFinancePortfolioCandidateLedger(
  directory: string,
  options: Readonly<{ asOf?: string }> = {},
): Promise<FinancePortfolioCandidateLedgerRead> {
  const asOf = options.asOf;
  const cutoff = asOf === undefined || asOf.length === 0 ? undefined : Date.parse(asOf);
  if (cutoff !== undefined && !Number.isFinite(cutoff)) {
    throw new Error("portfolio candidate ledger asOf must identify a valid timestamp");
  }
  const databasePresent = await fs.stat(databasePath(directory)).then(
    () => true,
    () => false,
  );
  if (!databasePresent) {
    return Object.freeze({
      candidates: Object.freeze([]),
      records: Object.freeze([]),
      recordCount: 0,
      headRef: null,
      databasePresent: false,
    });
  }
  const db = openReadOnlyDatabase(directory);
  try {
    if (!hasCandidateTable(db)) {
      return Object.freeze({
        candidates: Object.freeze([]),
        records: Object.freeze([]),
        recordCount: 0,
        headRef: null,
        databasePresent: true,
      });
    }
    const rows = db
      .prepare("SELECT ref, body FROM finance_portfolio_candidate_records ORDER BY sequence")
      .all() as unknown as ReadonlyArray<{ ref: string; body: string }>;
    const records: FinancePortfolioCandidateRecord[] = [];
    let previousRef: string | null = null;
    for (let index = 0; index < rows.length; index += 1) {
      const parsed = FinancePortfolioCandidateRecordSchema.parse(JSON.parse(rows[index].body));
      if (parsed.sequence !== index + 1) {
        throw new Error(
          `portfolio candidate ledger sequence mismatch at ${index + 1}: stored ${parsed.sequence}`,
        );
      }
      if (parsed.previousRef !== previousRef) {
        throw new Error(`portfolio candidate ledger chain broken at ${index + 1}`);
      }
      if (caseflowFingerprint(parsed.body) !== rows[index].ref) {
        throw new Error(
          `portfolio candidate record ${parsed.recordKey} does not match its stored ref`,
        );
      }
      previousRef = rows[index].ref;
      records.push(parsed);
    }
    const valid = records.filter((record) => {
      if (record.body.validUntil === null) {
        return true;
      }
      const until = Date.parse(record.body.validUntil);
      if (!Number.isFinite(until)) {
        return false;
      }
      // No asOf means "inspect everything current" — do not window by time.
      if (cutoff === undefined) {
        return true;
      }
      return until > cutoff;
    });
    const latestByStrategy = new Map<string, FinancePortfolioCandidateRecord>();
    for (const record of valid) {
      const strategyId = record.body.candidate.strategyId;
      const previous = latestByStrategy.get(strategyId);
      if (previous === undefined || record.sequence > previous.sequence) {
        latestByStrategy.set(strategyId, record);
      }
    }
    const candidates = [...latestByStrategy.values()]
      .toSorted((a, b) => a.body.candidate.strategyId.localeCompare(b.body.candidate.strategyId))
      .map((record) => record.body.candidate);
    return Object.freeze({
      candidates: Object.freeze(candidates),
      records: Object.freeze(valid),
      recordCount: records.length,
      headRef: records.at(-1)?.ref ?? null,
      databasePresent: true,
    });
  } finally {
    db.close();
  }
}
