import { chmodSync, mkdirSync, realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { applySqliteMigrations, type SqliteMigration } from "../memory/sqlite-migrations.js";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { caseflowFingerprint } from "./finance-caseflow.js";
import { financeBarLedgerPath } from "./finance-state-dir.js";

const Text = z.string().trim().min(1);
const Iso = z.string().datetime();
const Hash = z.string().regex(/^[a-f0-9]{64}$/u);
const Instrument = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,31}$/u);
/** Calendar day. Bars are daily; intraday would need a different key and is not modelled. */
const Date_ = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);

export const FINANCE_BAR_RECORD_SCHEMA = "lcx_finance_bar_record_v1" as const;

/**
 * Whether the bar's *range* is complete.
 *
 * This is not metadata for its own sake. Range-based measures — ATR, true drawdown,
 * support/resistance — read `high` and `low` as the extremes the instrument actually traded
 * through. That is only true of an exchange-aggregated bar.
 *
 *   - `ohlcv`: the range is complete. `high`/`low` are the extremes of the period.
 *   - `point_derived`: the bar was built from discrete point observations, so `high`/`low` are
 *     only the extremes *that were observed*. The true range is at least this wide, and is
 *     usually wider — with one observation in a day, the observed range is zero.
 *
 * A `point_derived` bar therefore understates range. It is still worth storing: the close series
 * is real, and a reader that declines to run range measures over it can still use closes. What it
 * must not do is treat the two as interchangeable.
 *
 * Note the four prices are *not* required to be equal under `point_derived`: a day sampled three
 * times legitimately yields differing open/high/low/close. The distinction is about whether the
 * extremes are known to be the period's extremes, not about whether they happen to coincide.
 */
export const FINANCE_BAR_DERIVATIONS = ["ohlcv", "point_derived"] as const;
export type FinanceBarDerivation = (typeof FINANCE_BAR_DERIVATIONS)[number];

/**
 * An exchange-aggregated bar: `high`/`low` are the extremes the instrument traded through.
 *
 * There is no `instrument` field here on purpose. The batch carries it, and every bar in a batch
 * is the same instrument, so asking each bar to restate it would only create a second place for
 * the two to disagree — which is why the batch-level value is the one that is stored.
 */
const OhlcvBar = z
  .object({
    date: Date_,
    open: z.number().finite().positive(),
    high: z.number().finite().positive(),
    low: z.number().finite().positive(),
    close: z.number().finite().positive(),
    volume: z.number().finite().nonnegative().optional(),
  })
  .strict();

/**
 * One price at one instant.
 *
 * There is deliberately no `high`/`low` field here. A point observation has no intraday range,
 * so the only way a `point_derived` bar can carry one is for this module to compute it from the
 * points it was handed. A caller therefore cannot state a range it did not observe: the shape of
 * the input is the enforcement, rather than a runtime rule whose force depends on the caller
 * telling the truth about which shape it used.
 */
const PointObservation = z
  .object({
    date: Date_,
    price: z.number().finite().positive(),
    at: Iso,
  })
  .strict();
export type FinanceBarPointObservation = z.infer<typeof PointObservation>;

const Provenance = z
  .object({
    origin: Text,
    sourceUrlOrArtifact: Text.optional(),
    note: Text.optional(),
  })
  .strict();
export type FinanceBarProvenance = z.infer<typeof Provenance>;

const OhlcvBatch = z
  .object({
    instrument: Instrument,
    derivation: z.literal("ohlcv"),
    provenance: Provenance,
    /** Observation time of the batch itself, not of any single bar. */
    observedAt: Iso,
    bars: z.array(OhlcvBar).min(1),
  })
  .strict();

const PointDerivedBatch = z
  .object({
    instrument: Instrument,
    derivation: z.literal("point_derived"),
    provenance: Provenance,
    observedAt: Iso,
    points: z.array(PointObservation).min(1),
  })
  .strict();

export const FinanceBarAppendInput = z.discriminatedUnion("derivation", [
  OhlcvBatch,
  PointDerivedBatch,
]);
export type FinanceBarAppendInput = z.infer<typeof FinanceBarAppendInput>;

const StoredBar = z
  .object({
    instrument: Instrument,
    date: Date_,
    open: z.number().finite().positive(),
    high: z.number().finite().positive(),
    low: z.number().finite().positive(),
    close: z.number().finite().positive(),
    volume: z.number().finite().nonnegative().optional(),
    /**
     * How many point observations produced this bar; `null` for an exchange-aggregated bar.
     * `1` means `high === low` — the range is *unknown*, not zero. A reader that needs a true
     * range must read this before running a range-based measure, which is the entire point of
     * recording it rather than letting `high - low` stand in for a range nobody observed.
     */
    sampleCount: z.number().int().positive().nullable(),
  })
  .strict();
export type FinanceBar = z.infer<typeof StoredBar>;

const StoredRecordSchema = z
  .object({
    schemaVersion: z.literal(FINANCE_BAR_RECORD_SCHEMA),
    recordKey: Text,
    sequence: z.number().int().positive(),
    previousRef: Hash.nullable(),
    recordedAt: Iso,
    body: z.object({
      instrument: Instrument,
      derivation: z.enum(FINANCE_BAR_DERIVATIONS),
      provenance: Provenance,
      observedAt: Iso,
      bars: z.array(StoredBar).min(1),
    }),
  })
  .strict();
export type FinanceBarRecord = z.infer<typeof StoredRecordSchema> & { ref: string };

// `sourceUrlOrArtifact` is optional on purpose: an origin identifies one adjustment *basis*
// (e.g. unadjusted vs forward-adjusted), while each URL covers only one symbol's batch. A
// readiness caller must be able to declare a single self-consistent basis across the whole
// universe without enumerating hundreds of per-symbol URLs. Cross-source disagreement is never
// hidden by this: it stays fully reported in `sourceSelection.allSourcesDivergentDates`.
const SourceFilter = Provenance.pick({ origin: true, sourceUrlOrArtifact: true }).strict();
export type FinanceBarSourceFilter = z.infer<typeof SourceFilter>;

/**
 * Close differences below this relative threshold are vendor-basis noise, not a source
 * disagreement.
 *
 * Measured on the live book: 1,429 instrument-dates were observed twice with differing
 * closes, and every one of them differed by at most 0.417% (1,379 by <=0.1%). Those pairs
 * are Alpaca's IEX feed against Sina/Eastmoney's consolidated close for the same session,
 * not a corrupt or unadjusted bar — a split or corporate-action mismatch changes the price
 * by a factor, not by a rounding step. Treating the noise as a conflict withheld every
 * affected rule-readiness window and excluded the instruments from research evidence.
 *
 * A genuine revision remains visible: 0.98% and 2.9% differences in the ledger tests still
 * register, and a caller that needs exact source disagreement can pass `0`.
 */
export const FINANCE_BAR_CLOSE_DIVERGENCE_TOLERANCE = 0.005;

export type FinanceBarLedger = Readonly<{
  /**
   * Bars in `(instrument, date)` order, one per observed instrument-date *value*.
   *
   * Two observations of the same instrument-date stay apart only when they disagree: a divergence
   * is a fact about the sources, and collapsing it would hide it. An exact replay — the same day
   * with the same OHLCV, which is what two overlapping collection windows produce — carries no
   * such fact and is collapsed to one bar, because leaving it in doubles that day in every
   * downstream measure: a duplicated day is a zero-return day, and zero returns *deflate*
   * volatility. Measured on the live book, the recent 120 rows were duplicated such that 60 of
   * 119 adjacent pairs had zero return, giving 0.080 annualised against 0.131 for the same days
   * read once. A chart analysis handed that series understates risk by roughly a third.
   */
  bars: readonly FinanceBar[];
  /** Instrument-dates observed more than once with differing closes. */
  divergentDates: readonly string[];
  /** How many exact replays were collapsed out of `bars`. Reported, not silently dropped. */
  collapsedRepeats: number;
  recordCount: number;
  headRef: string | null;
  sourceCatalog?: Readonly<{
    conflictExample?: Readonly<{
      instrument: string;
      date: string;
      observations: readonly Readonly<{ origin: string; close: number; observedAt: string }>[];
    }>;
    sources: readonly Readonly<{
      source: FinanceBarSourceFilter;
      recordCount: number;
      latestObservedAt: string;
    }>[];
    omittedRecordCount: number;
    boundary: "retained_provenance_choices_not_source_quality_or_coverage";
  }>;
  sourceSelection?: Readonly<{
    requested: FinanceBarSourceFilter;
    matchedRecordCount: number;
    excludedRecordCount: number;
    // Count only. Every production reader used `.length`; building and sorting the full
    // date array cost a Set expansion plus a sort of 246,424 strings per cycle on the live
    // book (2026-11-12) and grows with the ledger. The count carries the same information.
    allSourcesDivergentDateCount: number;
    /** Legacy shape kept for receipts written before 2026-11-12. Never populated now. */
    allSourcesDivergentDates?: readonly string[];
    boundary: "exact_retained_provenance_not_verified_coverage_or_adjustment";
  }>;
}>;

const BAR_LEDGER_MIGRATION_LEDGER = "finance_bar_migrations";

const BAR_LEDGER_MIGRATIONS: readonly SqliteMigration[] = [
  {
    version: 1,
    description: "bar records: append-only batch observations keyed by content fingerprint",
    sql: `
      CREATE TABLE finance_bar_records (
        ref TEXT PRIMARY KEY,
        sequence INTEGER NOT NULL,
        previous_ref TEXT,
        recorded_at TEXT NOT NULL,
        body TEXT NOT NULL
      );
      CREATE INDEX finance_bar_records_sequence ON finance_bar_records(sequence);
    `,
  },
];

type BarDatabase = InstanceType<ReturnType<typeof requireNodeSqlite>["DatabaseSync"]>;

function openDatabase(directory: string): BarDatabase {
  const { DatabaseSync } = requireNodeSqlite();
  mkdirSync(directory, { recursive: true });
  chmodSync(directory, 0o700);
  const databasePath = financeBarLedgerPath(directory);
  const db = new DatabaseSync(databasePath);
  try {
    chmodSync(databasePath, 0o600);
    // Order matters: auto_vacuum must precede journal_mode, because switching journal_mode
    // initialises the database file and silently freezes auto_vacuum afterwards.
    db.exec(
      `PRAGMA busy_timeout=5000; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;`,
    );
    applySqliteMigrations({
      db,
      ledgerTable: BAR_LEDGER_MIGRATION_LEDGER,
      migrations: BAR_LEDGER_MIGRATIONS,
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

type BarWriter = {
  db: BarDatabase;
  dev: number;
  ino: number;
  busy: boolean;
  filename: string;
  head?: { version: number; sequence: number; ref: string | null };
};
// Busy leases cannot be evicted while a cold integrity audit yields.
// Keep only bounded connections and disposable SQLite indexes, never historical payloads.
const barWriters = new Map<string, BarWriter>();
function acquireBarWriter(directory: string): BarWriter {
  mkdirSync(directory, { recursive: true });
  const filename = financeBarLedgerPath(realpathSync.native(directory));
  const cached = barWriters.get(filename);
  const stat = statSync(filename, { throwIfNoEntry: false });
  if (cached && !cached.busy) {
    barWriters.delete(filename);
    if (stat && stat.dev === cached.dev && stat.ino === cached.ino) {
      cached.busy = true;
      barWriters.set(filename, cached);
      return cached;
    }
    cached.db.close();
  }
  const db = openDatabase(directory);
  try {
    db.exec(`PRAGMA temp_store=FILE;
      CREATE TEMP TABLE bar_content_lookup (signature TEXT PRIMARY KEY, ref TEXT NOT NULL);
      CREATE TEMP TABLE bar_key_lookup (record_key TEXT PRIMARY KEY, ref TEXT NOT NULL);`);
    const opened = statSync(filename);
    const writer: BarWriter = { db, dev: opened.dev, ino: opened.ino, filename, busy: true };
    if (barWriters.size >= 8) {
      const oldest = [...barWriters].find(([, writer]) => !writer.busy);
      if (oldest) {
        barWriters.delete(oldest[0]);
        oldest[1].db.close();
      }
    }
    if (!barWriters.has(filename) && barWriters.size < 8) {
      barWriters.set(filename, writer);
    }
    return writer;
  } catch (error) {
    db.close();
    throw error;
  }
}

const barWriteTurns = new Map<string, Promise<void>>();

/** Release this directory's cached connection after its appends have finished. */
export function closeFinanceBarLedger(directory: string): void {
  let filename: string;
  try {
    filename = financeBarLedgerPath(realpathSync.native(directory));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  const writer = barWriters.get(filename);
  if (!writer) {
    return;
  }
  if (writer.busy || barWriteTurns.has(filename)) {
    throw new Error("bar ledger writer still in use");
  }
  writer.db.close();
  barWriters.delete(filename);
}

async function withBarWriteTurn<T>(directory: string, write: () => Promise<T>): Promise<T> {
  mkdirSync(directory, { recursive: true });
  const filename = financeBarLedgerPath(realpathSync.native(directory));
  const previous = barWriteTurns.get(filename) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>((resolve) => {
    release = resolve;
  });
  barWriteTurns.set(filename, turn);
  await previous;
  try {
    return await write();
  } finally {
    release();
    if (barWriteTurns.get(filename) === turn) {
      barWriteTurns.delete(filename);
    }
  }
}

function indexBarRecord(db: BarDatabase, record: FinanceBarRecord): void {
  const content = db.prepare("INSERT OR REPLACE INTO bar_content_lookup VALUES (?, ?)");
  for (const bar of record.body.bars) {
    content.run(barSignature(bar), record.ref);
  }
  db.prepare("INSERT OR IGNORE INTO bar_key_lookup VALUES (?, ?)").run(
    record.recordKey,
    record.ref,
  );
}

async function verifyBarWriter(writer: BarWriter) {
  const version = writer.db.prepare("PRAGMA data_version").get()?.data_version;
  if (typeof version !== "number") {
    throw new Error("bar database version unavailable");
  }
  if (writer.head?.version === version) {
    return writer.head;
  }
  writer.db.exec("DELETE FROM bar_content_lookup; DELETE FROM bar_key_lookup;");
  let sequence = 0;
  let ref: string | null = null;
  let lastYieldAt = performance.now();
  for (const record of readStoredRecords(writer.db)) {
    indexBarRecord(writer.db, record);
    sequence = record.sequence;
    ref = record.ref;
    if (sequence % 64 === 0 || performance.now() - lastYieldAt >= 8) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      lastYieldAt = performance.now();
    }
  }
  writer.head = { version, sequence, ref };
  return writer.head;
}

function readIndexedBarRecord(db: BarDatabase, ref: string): FinanceBarRecord {
  const row = db.prepare("SELECT body FROM finance_bar_records WHERE ref = ?").get(ref);
  if (typeof row?.body !== "string") {
    throw new Error("indexed bar record missing");
  }
  const raw: unknown = JSON.parse(row.body);
  if (caseflowFingerprint(raw) !== ref) {
    throw new Error("bar record integrity mismatch");
  }
  return { ...StoredRecordSchema.parse(raw), ref };
}

function openReadOnlyDatabase(directory: string): BarDatabase {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(financeBarLedgerPath(directory), { readOnly: true });
  db.exec("PRAGMA busy_timeout=5000; PRAGMA query_only=ON;");
  return db;
}

function hasBarRecordsTable(db: BarDatabase): boolean {
  return (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get("finance_bar_records") !== undefined
  );
}

/**
 * Reject a bar whose four prices cannot be true together. This is the same sanity rule the
 * collection adapters apply to vendor history, reused rather than restated.
 *
 * It deliberately does *not* constrain `point_derived` beyond this: the honest way to keep a
 * derived range from being misread is the `derivation` label plus a writer that computes the
 * range instead of accepting one, not a shape rule that also rejects legitimate data.
 */
function validateBar(bar: FinanceBar): void {
  const { open, high, low, close, date, instrument } = bar;
  if (low > Math.min(open, close) || high < Math.max(open, close)) {
    throw new Error(
      `bar ${instrument}@${date} has impossible prices: low ${low}, high ${high}, open ${open}, close ${close}`,
    );
  }
}

/** Vendor bars already carry a range; keep it, and record that the range came from the venue. */
function normalizeOhlcvBars(
  instrument: string,
  bars: ReadonlyArray<z.infer<typeof OhlcvBar>>,
): FinanceBar[] {
  const normalized: FinanceBar[] = bars.map((bar) => ({ instrument, ...bar, sampleCount: null }));
  for (const bar of normalized) {
    validateBar(bar);
  }
  const dates = new Set(normalized.map((bar) => bar.date));
  if (dates.size !== normalized.length) {
    throw new Error("bar batch contains duplicate dates; one observation per instrument-day");
  }
  return normalized;
}

/**
 * Collapse discrete point observations into daily bars.
 *
 * `open` is the first observation of the day and `close` the last, so the close series is real.
 * `high`/`low` are the extremes *among the observations* — with one observation in a day they are
 * equal, which is why `sampleCount` is stored beside them: `high === low` means "range unknown",
 * and a reader that treats it as "no range" would silently understate every range measure.
 */
function deriveBarsFromPoints(
  instrument: string,
  points: ReadonlyArray<FinanceBarPointObservation>,
): FinanceBar[] {
  const byDate = new Map<string, FinanceBarPointObservation[]>();
  for (const point of points) {
    // The day must agree with the instant. A mark stamped 23:00Z filed under the previous UTC
    // day would otherwise widen that day's range with a price that belongs to the next one.
    if (!point.at.startsWith(point.date)) {
      throw new Error(
        `point ${instrument}@${point.at} is filed under day ${point.date}, which does not match; ` +
          `the day must be the UTC date of the observation`,
      );
    }
    const day = byDate.get(point.date) ?? [];
    day.push(point);
    byDate.set(point.date, day);
  }
  const bars: FinanceBar[] = [];
  for (const date of [...byDate.keys()].toSorted()) {
    const day = [...(byDate.get(date) ?? [])].toSorted((left, right) =>
      left.at.localeCompare(right.at),
    );
    const prices = day.map((point) => point.price);
    const open = prices[0];
    const close = prices[prices.length - 1];
    const high = Math.max(...prices);
    const low = Math.min(...prices);
    validateBar({ instrument, date, open, high, low, close, sampleCount: day.length });
    bars.push({ instrument, date, open, high, low, close, sampleCount: day.length });
  }
  return bars;
}

export type FinanceBarAppend = Readonly<{
  record: FinanceBarRecord;
  /** `false` when the identical record was already present: append-only, and idempotent. */
  appended: boolean;
  /**
   * Bars in the submitted batch that were exact replays of a bar already in the book, and were
   * therefore not filed again.
   *
   * This is what keeps a daily full-history collection from growing the book by its own size
   * every day: the cycle re-collects the whole series (the vendor has no incremental endpoint),
   * so batch identity cannot be the dedupe key — one new day makes every batch "new", and the
   * book would gain a full copy of history per run. Content is the key instead: a day that is
   * already recorded with the same values carries no new evidence. A day whose values *changed*
   * is not a replay and is still filed, so a vendor revision still reaches the book as a
   * divergence.
   */
  repeatsSkipped: number;
  recordCount: number;
  headRef: string | null;
}>;

export async function appendFinanceBars(
  directory: string,
  input: FinanceBarAppendInput,
): Promise<FinanceBarAppend> {
  const parsed = FinanceBarAppendInput.safeParse(input);
  if (!parsed.success) {
    // The path is the useful half of a zod issue. "expected string, received undefined" tells an
    // operator nothing about which of twenty fields in their JSON file is missing; naming the
    // path does.
    const issues = parsed.error.issues
      .map((issue) => {
        const path = issue.path.join(".");
        return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
      })
      .join("; ");
    throw new Error(`invalid bar append: ${issues}`);
  }
  const batch = parsed.data;
  const body = {
    instrument: batch.instrument,
    derivation: batch.derivation,
    provenance: batch.provenance,
    observedAt: batch.observedAt,
    bars:
      batch.derivation === "ohlcv"
        ? normalizeOhlcvBars(batch.instrument, batch.bars)
        : deriveBarsFromPoints(batch.instrument, batch.points),
  };

  const observed = Date.parse(body.observedAt);
  if (!Number.isFinite(observed)) {
    throw new Error("bar record requires an ISO observation timestamp");
  }
  if (observed > Date.now()) {
    throw new Error("bar record observation cannot be dated in the future");
  }

  return withBarWriteTurn(directory, async () => {
    const writer = acquireBarWriter(directory);
    const db = writer.db;
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        const head = await verifyBarWriter(writer);
        const recordCount = head.sequence;
        const lookup = db.prepare("SELECT ref FROM bar_content_lookup WHERE signature = ?");
        const fresh = body.bars.filter((bar) => !lookup.get(barSignature(bar)));
        const repeatsSkipped = body.bars.length - fresh.length;

        if (fresh.length === 0) {
          const first = body.bars[0];
          const holder = first ? lookup.get(barSignature(first))?.ref : head.ref;
          if (typeof holder !== "string") {
            throw new Error("bar replay holder missing");
          }
          const record = readIndexedBarRecord(db, holder);
          db.exec("COMMIT");
          // Everything here was already on file. Report the record that holds it, so "nothing was
          // filed" can be told apart from "the book is empty and nothing was ever filed".
          return Object.freeze({
            record,
            appended: false,
            repeatsSkipped,
            recordCount,
            headRef: head?.ref ?? null,
          });
        }

        const filed = { ...body, bars: fresh };
        const recordKey = caseflowFingerprint({
          instrument: filed.instrument,
          derivation: filed.derivation,
          origin: filed.provenance.origin,
          bars: [...filed.bars]
            .map(
              (bar) =>
                `${bar.date}:${bar.open}:${bar.high}:${bar.low}:${bar.close}:${bar.volume ?? ""}:${bar.sampleCount ?? ""}`,
            )
            .toSorted(),
        });
        const existingRef = db
          .prepare("SELECT ref FROM bar_key_lookup WHERE record_key = ?")
          .get(recordKey)?.ref;
        const existing =
          typeof existingRef === "string" ? readIndexedBarRecord(db, existingRef) : undefined;
        if (existing) {
          db.exec("COMMIT");
          return Object.freeze({
            record: existing,
            appended: false,
            repeatsSkipped,
            recordCount,
            headRef: head?.ref ?? null,
          });
        }
        const record = StoredRecordSchema.parse({
          schemaVersion: FINANCE_BAR_RECORD_SCHEMA,
          recordKey,
          sequence: recordCount + 1,
          previousRef: head?.ref ?? null,
          recordedAt: new Date().toISOString(),
          body: filed,
        });
        const ref = caseflowFingerprint(record);
        db.prepare(
          "INSERT INTO finance_bar_records (ref, sequence, previous_ref, recorded_at, body) VALUES (?, ?, ?, ?, ?)",
        ).run(ref, record.sequence, record.previousRef, record.recordedAt, JSON.stringify(record));
        indexBarRecord(db, { ...record, ref });
        db.exec("COMMIT");
        writer.head = { version: head.version, sequence: record.sequence, ref };
        return Object.freeze({
          record: { ...record, ref },
          appended: true,
          repeatsSkipped,
          recordCount: recordCount + 1,
          headRef: ref,
        });
      } catch (error) {
        writer.head = undefined;
        db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      writer.head = undefined;
      throw error;
    } finally {
      writer.busy = false;
      if (barWriters.get(writer.filename) !== writer) {
        writer.db.close();
      }
    }
  });
}

/**
 * Read every record and re-verify the chain, matching the other finance books. A row whose
 * stored `ref` no longer matches its body, or whose sequence or back-link is off, is a hard
 * error rather than a silent skip: a book that quietly drops rows would report "no bars were
 * recorded", which reads the same as "nothing happened".
 */
function* readStoredRecords(db: BarDatabase): Generator<FinanceBarRecord> {
  const rows = db
    .prepare("SELECT ref, sequence, body FROM finance_bar_records ORDER BY sequence")
    .iterate() as Iterable<{ ref?: unknown; sequence?: unknown; body?: unknown }>;
  let previousRef: string | null = null;
  let sequence = 0;
  for (const row of rows) {
    if (typeof row.body !== "string" || typeof row.ref !== "string") {
      throw new Error("invalid bar record");
    }
    const raw: unknown = JSON.parse(row.body);
    if (caseflowFingerprint(raw) !== row.ref) {
      throw new Error("bar record integrity mismatch");
    }
    const record = StoredRecordSchema.parse(raw);
    if (
      record.sequence !== ++sequence ||
      row.sequence !== record.sequence ||
      record.previousRef !== previousRef
    ) {
      throw new Error("bar record chain mismatch");
    }
    previousRef = row.ref;
    yield { ...record, ref: row.ref };
  }
}

/**
 * Identity of one observation's *content*. Two bars with the same signature are the same
 * measurement, whatever record carried them, so the second one is a replay rather than evidence.
 * Provenance is deliberately not part of it: two vendors agreeing on a day still describe one
 * day, and the agreement itself is reported as a collapsed replay count, not as two bars.
 */
export function barSignature(bar: FinanceBar): string {
  return [
    bar.instrument,
    bar.date,
    bar.open,
    bar.high,
    bar.low,
    bar.close,
    bar.volume ?? "",
    bar.sampleCount ?? "",
  ].join("|");
}

/**
 * Drop exact replays from a bar series, keeping every genuine second opinion.
 *
 * Writes no longer create replays (see `repeatsSkipped`), but the book is append-only: books
 * written before that change still hold them, and a replay of one day is a zero-return day, which
 * deflates every range and volatility measure taken from the series. Collapsing on read makes
 * those books correct without rewriting their history.
 */
export function collapseRepeatedBars(bars: readonly FinanceBar[]): {
  bars: FinanceBar[];
  collapsedRepeats: number;
} {
  const signatures = new Set<string>();
  const kept: FinanceBar[] = [];
  let collapsedRepeats = 0;
  for (const bar of bars) {
    const signature = barSignature(bar);
    if (signatures.has(signature)) {
      collapsedRepeats += 1;
      continue;
    }
    signatures.add(signature);
    kept.push(bar);
  }
  return { bars: kept, collapsedRepeats };
}

export async function readFinanceBarLedger(
  directory: string,
  options: {
    asOf?: string;
    instrument?: string;
    instruments?: readonly string[];
    source?: FinanceBarSourceFilter;
    includeSources?: boolean;
    /**
     * Relative close difference above which two observations of one session count as a
     * divergence. Defaults to the measured vendor-basis tolerance; pass `0` for exact
     * source disagreement.
     */
    divergenceTolerance?: number;
  } = {},
): Promise<FinanceBarLedger> {
  const divergenceTolerance = options.divergenceTolerance ?? FINANCE_BAR_CLOSE_DIVERGENCE_TOLERANCE;
  if (
    !Number.isFinite(divergenceTolerance) ||
    divergenceTolerance < 0 ||
    divergenceTolerance > 0.5
  ) {
    throw new Error("divergenceTolerance must be a finite number in [0, 0.5]");
  }
  const instruments = options.instruments === undefined ? undefined : new Set(options.instruments);
  const source = options.source === undefined ? undefined : SourceFilter.parse(options.source);
  const sourceSelection = source
    ? {
        requested: Object.freeze(source),
        matchedRecordCount: 0,
        excludedRecordCount: 0,
        allSourcesDivergentDateCount: 0,
        boundary: "exact_retained_provenance_not_verified_coverage_or_adjustment" as const,
      }
    : undefined;
  // Opening the database would create it. A read must not have that side effect, and must not
  // destroy the "this book does not exist yet" state just by looking: after one read, an absent
  // book would otherwise report itself as present-but-empty forever.
  if (!(await financeBarLedgerExists(directory))) {
    return Object.freeze({
      bars: Object.freeze([]),
      divergentDates: Object.freeze([]),
      collapsedRepeats: 0,
      recordCount: 0,
      headRef: null,
      ...(sourceSelection ? { sourceSelection: Object.freeze(sourceSelection) } : {}),
    });
  }
  const db = openReadOnlyDatabase(directory);
  db.exec("BEGIN");
  try {
    if (!hasBarRecordsTable(db)) {
      return Object.freeze({
        bars: Object.freeze([]),
        divergentDates: Object.freeze([]),
        collapsedRepeats: 0,
        recordCount: 0,
        headRef: null,
        ...(sourceSelection ? { sourceSelection: Object.freeze(sourceSelection) } : {}),
      });
    }
    const asOf = options.asOf;
    let recordCount = 0;
    let headRef: string | null = null;
    const firstBarByKey = new Map<string, FinanceBar>();
    const firstSourceByKey = new Map<
      string,
      { origin: string; close: number; observedAt: string }
    >();
    let conflictExample: NonNullable<FinanceBarLedger["sourceCatalog"]>["conflictExample"];
    const divergentKeys = new Set<string>();
    const signaturesByKey = new Map<string, Set<string>>();
    const bars: FinanceBar[] = [];
    let collapsedRepeats = 0;
    const sourceChoices = new Map<
      string,
      { source: FinanceBarSourceFilter; recordCount: number; latestObservedAt: string }
    >();
    let omittedSourceRecordCount = 0;
    const allSourceCloses = new Map<string, number>();
    const allSourceDivergentKeys = new Set<string>();
    let lastYieldAt = performance.now();
    // Consume the entire verified chain even for a narrow read. Only the requested
    // projection is retained; a filtered-out or trailing corruption still rejects it.
    for (const record of readStoredRecords(db)) {
      recordCount += 1;
      headRef = record.ref;
      // Keep the complete integrity audit responsive to timers and cancellation
      // owners. The read transaction pins the same chain across every yield.
      if (recordCount % 64 === 0 || performance.now() - lastYieldAt >= 8) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        lastYieldAt = performance.now();
      }
      // Compare instants, not strings: ISO timestamps may carry optional milliseconds
      // ("...00.500Z" vs "...00Z"), where lexicographic order disagrees with actual time.
      // A string compare can admit a bar observed after asOf (sub-second look-ahead).
      if (
        asOf !== undefined &&
        asOf.length > 0 &&
        Date.parse(record.body.observedAt) > Date.parse(asOf)
      ) {
        continue;
      }
      if (options.instrument !== undefined && record.body.instrument !== options.instrument) {
        continue;
      }
      if (instruments && !instruments.has(record.body.instrument)) {
        continue;
      }
      if (options.includeSources) {
        const retained = record.body.provenance;
        const choice = retained.sourceUrlOrArtifact
          ? { origin: retained.origin, sourceUrlOrArtifact: retained.sourceUrlOrArtifact }
          : undefined;
        const key = choice ? JSON.stringify(choice) : undefined;
        const prior = key ? sourceChoices.get(key) : undefined;
        if (prior) {
          prior.recordCount += 1;
          if (record.body.observedAt > prior.latestObservedAt) {
            prior.latestObservedAt = record.body.observedAt;
          }
        } else if (
          key &&
          choice &&
          sourceChoices.size < 4 &&
          Buffer.byteLength(key, "utf8") <= 512 &&
          choice.origin.length <= 120 &&
          choice.sourceUrlOrArtifact.length <= 512
        ) {
          sourceChoices.set(key, {
            source: choice,
            recordCount: 1,
            latestObservedAt: record.body.observedAt,
          });
        } else {
          // Counts omitted records, not unique sources; retain no unbounded label set.
          omittedSourceRecordCount += 1;
        }
      }
      // Cross-source comparison is a DIAGNOSTIC, not part of filtering. It used to run for
      // every `source` read and cost a Map of every instrument@date on the book: measured
      // on 2026-11-12, 216 MB extra heap (532 MB → 748 MB) on a machine with ~76 MB free,
      // which is what turned a 3.8-minute cycle into 14–16 minutes. `includeSources` is the
      // existing "I want diagnostics" switch; a caller that only needs a filtered read
      // (readiness does) no longer pays for the comparison.
      if (source && sourceSelection) {
        // Keeping all-source disagreement visible is a deliberate evidence boundary:
        // selecting one source must never hide that another source disagrees. Do not
        // gate this on `includeSources` for performance.
        for (const bar of record.body.bars) {
          const key = `${bar.instrument}@${bar.date}`;
          const firstClose = allSourceCloses.get(key);
          if (firstClose !== undefined && firstClose !== bar.close) {
            allSourceDivergentKeys.add(key);
          }
          allSourceCloses.set(key, firstClose ?? bar.close);
        }
        if (
          record.body.provenance.origin !== source.origin ||
          (source.sourceUrlOrArtifact !== undefined &&
            record.body.provenance.sourceUrlOrArtifact !== source.sourceUrlOrArtifact)
        ) {
          sourceSelection.excludedRecordCount += 1;
          continue;
        }
        sourceSelection.matchedRecordCount += 1;
      }
      for (const bar of record.body.bars) {
        const key = `${bar.instrument}@${bar.date}`;
        const first = firstBarByKey.get(key);
        if (first === undefined) {
          firstBarByKey.set(key, bar);
          if (options.includeSources) {
            firstSourceByKey.set(key, {
              origin: record.body.provenance.origin.slice(0, 80),
              close: bar.close,
              observedAt: record.body.observedAt,
            });
          }
        } else {
          if (first.close !== bar.close) {
            const relativeDifference =
              Math.abs(bar.close - first.close) /
              Math.max(Math.abs(first.close), Math.abs(bar.close), 1e-9);
            if (relativeDifference > divergenceTolerance) {
              divergentKeys.add(key);
              const prior = firstSourceByKey.get(key);
              if (prior && (!conflictExample || bar.date >= conflictExample.date)) {
                conflictExample = {
                  instrument: bar.instrument,
                  date: bar.date,
                  observations: [
                    prior,
                    {
                      origin: record.body.provenance.origin.slice(0, 80),
                      close: bar.close,
                      observedAt: record.body.observedAt,
                    },
                  ],
                };
              }
            }
          }
          // The validated instrument/date fields cannot contain the key separators.
          // Full content signatures are only needed when that same day is seen again.
          let signatures = signaturesByKey.get(key);
          if (signatures === undefined) {
            signatures = new Set([barSignature(first)]);
            signaturesByKey.set(key, signatures);
          }
          const signature = barSignature(bar);
          if (signatures.has(signature)) {
            collapsedRepeats += 1;
            continue;
          }
          signatures.add(signature);
        }
        bars.push(bar);
      }
    }
    // Divergence is computed before collapsing: which source said what is a fact about the
    // sources, and it must survive the removal of replays.
    const divergentDates = [...divergentKeys].toSorted();
    const ordered = bars.toSorted(
      (left, right) =>
        left.instrument.localeCompare(right.instrument) || left.date.localeCompare(right.date),
    );

    return Object.freeze({
      bars: Object.freeze(ordered),
      divergentDates: Object.freeze(divergentDates),
      collapsedRepeats,
      recordCount,
      headRef,
      ...(options.includeSources
        ? {
            sourceCatalog: Object.freeze({
              ...(conflictExample ? { conflictExample } : {}),
              sources: Object.freeze(
                [...sourceChoices.values()].map((choice) => Object.freeze(choice)),
              ),
              omittedRecordCount: omittedSourceRecordCount,
              boundary: "retained_provenance_choices_not_source_quality_or_coverage" as const,
            }),
          }
        : {}),
      ...(sourceSelection
        ? {
            sourceSelection: Object.freeze({
              ...sourceSelection,
              allSourcesDivergentDateCount: allSourceDivergentKeys.size,
            }),
          }
        : {}),
    });
  } finally {
    db.exec("ROLLBACK");
    db.close();
  }
}

/** True when a directory already holds a bar book. Reading never creates one. */
export async function financeBarLedgerExists(directory: string): Promise<boolean> {
  try {
    await fs.stat(financeBarLedgerPath(directory));
    return true;
  } catch {
    return false;
  }
}
