/**
 * lcx-db-maintenance — SQLite housekeeping for the finance state plane.
 *
 * The finance ledgers grow without bound (position-ledger ~450MB, bar-ledger ~220MB,
 * intraday ledgers ~180MB). Nothing ever checkpoints their WAL or reclaims free pages,
 * so disk footprint only moves one way. This script runs the two SQLite maintenance
 * operations that are safe on live databases and writes a receipt self_audit reads:
 *
 *   - `PRAGMA wal_checkpoint(TRUNCATE)` — folds the WAL back into the main file.
 *   - `VACUUM` — rewrites the file without free pages (opt-in: it needs an exclusive
 *     lock and temporary disk space roughly equal to the database size).
 *
 * It never changes schema or data; it only compacts. A database that is busy or
 * unreadable is recorded with its error and the run continues to the next one.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-db-maintenance.ts [--json]
 *   ... --dir PATH             # override the finance state directory
 *   ... --extra-dir PATH       # also maintain SQLite databases in an auxiliary directory (repeatable)
 *   ... --vacuum               # checkpoint + VACUUM every database
 *   ... --vacuum-weekly        # VACUUM only on Sundays (for the daily schedule)
 *   ... --dry-run              # measure only, do not open or write
 */
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";
import { requireNodeSqlite } from "../../src/memory/sqlite.js";

const RECEIPT_FILE = "db-maintenance-latest.json";
const LOG_FILE = "db-maintenance-log.jsonl";
const BUSY_TIMEOUT_MS = 5000;
const OVERSIZED_BYTES = 1024 * 1024 * 1024;

type Options = Readonly<{
  json: boolean;
  directory?: string;
  extraDirs: string[];
  vacuum: boolean;
  vacuumWeekly: boolean;
  dryRun: boolean;
}>;

const USAGE =
  "Usage: node --import tsx scripts/operator/lcx-db-maintenance.ts [--json] [--dir PATH] [--extra-dir PATH] [--vacuum | --vacuum-weekly] [--dry-run]";

function parseArgs(argv: readonly string[]): Options {
  let json = false;
  let directory: string | undefined;
  const extraDirs: string[] = [];
  let vacuum = false;
  let vacuumWeekly = false;
  let dryRun = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--dir") {
      directory = argv[index + 1];
      index += 1;
    } else if (arg === "--extra-dir") {
      const extra = argv[index + 1];
      if (!extra) {
        throw new Error("--extra-dir requires a path");
      }
      extraDirs.push(extra);
      index += 1;
    } else if (arg === "--vacuum") {
      vacuum = true;
    } else if (arg === "--vacuum-weekly") {
      vacuumWeekly = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { json, directory, extraDirs, vacuum, vacuumWeekly, dryRun };
}

type DatabaseReport = {
  directory: string;
  file: string;
  bytesBefore: number;
  walBytesBefore: number;
  shmBytesBefore: number;
  bytesAfter: number;
  walBytesAfter: number;
  checkpoint: { busy: number; log: number; checkpointed: number } | null;
  vacuumed: boolean;
  error?: string;
};

type Receipt = {
  schemaVersion: "lcx_db_maintenance_v1";
  at: string;
  boundary: "sqlite_compaction_only_no_schema_or_data_change";
  directory: string;
  mode: "checkpoint" | "checkpoint+vacuum";
  dryRun: boolean;
  databases: DatabaseReport[];
  extraDirs: string[];
  extraDatabases: DatabaseReport[];
  oversized: Array<{ directory: string; file: string; bytes: number }>;
  totalBytesBefore: number;
  totalBytesAfter: number;
  errors: number;
};

async function fileSize(file: string): Promise<number> {
  try {
    return (await fs.stat(file)).size;
  } catch {
    return 0;
  }
}

function toNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

async function maintainDatabase(
  file: string,
  runVacuum: boolean,
  dryRun: boolean,
): Promise<DatabaseReport> {
  const full = file;
  const bytesBefore = await fileSize(full);
  const walBytesBefore = await fileSize(`${full}-wal`);
  const shmBytesBefore = await fileSize(`${full}-shm`);
  const report: DatabaseReport = {
    directory: path.dirname(full),
    file: path.basename(full),
    bytesBefore,
    walBytesBefore,
    shmBytesBefore,
    bytesAfter: bytesBefore,
    walBytesAfter: walBytesBefore,
    checkpoint: null,
    vacuumed: false,
  };
  if (dryRun || bytesBefore === 0) {
    return report;
  }
  let db:
    | { exec(sql: string): void; close(): void; prepare(sql: string): { get(): unknown } }
    | undefined;
  try {
    const { DatabaseSync } = requireNodeSqlite();
    db = new DatabaseSync(full);
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
      | Record<string, unknown>
      | undefined;
    report.checkpoint = {
      busy: toNumber(row?.busy),
      log: toNumber(row?.log),
      checkpointed: toNumber(row?.checkpointed),
    };
    if (runVacuum) {
      db.exec("VACUUM");
      report.vacuumed = true;
    }
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
  } finally {
    try {
      db?.close();
    } catch {
      // closing a failed handle must not mask the original error
    }
  }
  report.bytesAfter = await fileSize(full);
  report.walBytesAfter = await fileSize(`${full}-wal`);
  return report;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const directory = options.directory
    ? path.resolve(options.directory)
    : resolveFinanceStateDir().directory;
  const extraDirs = options.extraDirs.map((extra) => path.resolve(extra));

  const scanDir = async (dir: string): Promise<string[]> => {
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch (error) {
      throw new Error(`cannot read directory ${dir}: ${String(error)}`, { cause: error });
    }
    return entries
      .filter((name) => name.endsWith(".sqlite") && !name.includes(".bak"))
      .toSorted()
      .map((name) => path.join(dir, name));
  };

  const wantVacuum = options.vacuum || (options.vacuumWeekly && new Date().getDay() === 0);
  const databases: DatabaseReport[] = [];
  for (const file of await scanDir(directory)) {
    databases.push(await maintainDatabase(file, wantVacuum, options.dryRun));
  }
  const extraDatabases: DatabaseReport[] = [];
  for (const extraDir of extraDirs) {
    for (const file of await scanDir(extraDir)) {
      extraDatabases.push(await maintainDatabase(file, wantVacuum, options.dryRun));
    }
  }
  const allDatabases = [...databases, ...extraDatabases];
  const oversized = allDatabases
    .filter((item) => item.bytesAfter > OVERSIZED_BYTES)
    .map((item) => ({ directory: item.directory, file: item.file, bytes: item.bytesAfter }));

  const receipt: Receipt = {
    schemaVersion: "lcx_db_maintenance_v1",
    at: new Date().toISOString(),
    boundary: "sqlite_compaction_only_no_schema_or_data_change",
    directory,
    mode: wantVacuum ? "checkpoint+vacuum" : "checkpoint",
    dryRun: options.dryRun,
    databases,
    extraDirs,
    extraDatabases,
    oversized,
    // Main-directory totals preserve the existing self_audit growth contract.
    totalBytesBefore: databases.reduce((sum, item) => sum + item.bytesBefore, 0),
    totalBytesAfter: databases.reduce((sum, item) => sum + item.bytesAfter, 0),
    errors: allDatabases.filter((item) => item.error).length,
  };

  if (!options.dryRun) {
    await fs.writeFile(
      path.join(directory, RECEIPT_FILE),
      `${JSON.stringify(receipt, null, 2)}\n`,
      "utf8",
    );
    await fs.appendFile(
      path.join(directory, LOG_FILE),
      `${JSON.stringify({
        at: receipt.at,
        mode: receipt.mode,
        databases: allDatabases.length,
        totalBytesBefore: receipt.totalBytesBefore,
        totalBytesAfter: receipt.totalBytesAfter,
        vacuumed: allDatabases.filter((item) => item.vacuumed).map((item) => item.file),
        oversized: receipt.oversized,
        errors: receipt.errors,
      })}\n`,
      "utf8",
    );
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
  } else {
    process.stdout.write(
      [
        `db maintenance · ${receipt.mode}${receipt.dryRun ? " (dry-run)" : ""} · ${databases.length} databases`,
        ...allDatabases.map(
          (item) =>
            `  ${item.directory === directory ? "" : `${item.directory}/`}${item.file}: ${(item.bytesBefore / 1048576).toFixed(1)}MB -> ${(item.bytesAfter / 1048576).toFixed(1)}MB` +
            ` wal=${(item.walBytesAfter / 1024).toFixed(0)}KB` +
            (item.vacuumed ? " vacuumed" : "") +
            (item.error ? ` ERROR: ${item.error}` : ""),
        ),
        `  total: ${(receipt.totalBytesBefore / 1048576).toFixed(1)}MB -> ${(receipt.totalBytesAfter / 1048576).toFixed(1)}MB` +
          (receipt.oversized.length > 0
            ? ` · OVERSIZED: ${receipt.oversized.map((item) => `${item.file} ${(item.bytes / 1048576).toFixed(0)}MB`).join(", ")}`
            : ""),
      ].join("\n") + "\n",
    );
  }
  if (receipt.errors > 0) {
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  await main();
}
