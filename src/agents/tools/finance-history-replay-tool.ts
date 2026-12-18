/**
 * Time-range replay of the system's own recorded history.
 *
 * The other read tools answer "latest as of T" (asOf) or "last N" (limit). None can answer
 * "what happened between T0 and T1", which is the question an agent with broad read access
 * must be able to ask about its own past. This tool adds that time axis over the append-only
 * JSONL artifacts that carry an explicit timestamp, and reports each source's coverage and
 * gaps honestly.
 *
 * Boundaries that keep this read-only and honest:
 *  - Never writes, places an order, touches a venue or provider config.
 *  - Streams each file line by line and keeps only in-range, bounded rows. The sqlite ledgers
 *    (position/bar, hundreds of MB) are NOT read here; use their dedicated asOf tools. Reading
 *    them fully into memory to satisfy a range query would be both slow and misleading.
 *  - A source with no rows in the range is reported as `emptyInRange`, never as "nothing
 *    happened". Missing files are named, not silently skipped.
 *  - Every emitted row keeps its own source timestamp so the caller can re-verify.
 */

import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { gunzipSync } from "node:zlib";
import { Type } from "@sinclair/typebox";
import {
  financeResearchSamplesPath,
  financeResearchScoredPath,
  resolveFinanceStateDir,
} from "../finance-state-dir.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readNumberParam, readStringParam } from "./common.js";

export const FINANCE_HISTORY_REPLAY_SCHEMA_VERSION = "lcx_finance_history_replay_v1" as const;

const DEFAULT_SOURCE_LIMIT = 25;
const MAX_SOURCE_LIMIT = 100;
const MAX_LINE_BYTES = 512_000;
// Tool results are capped near 400,000 characters. Bound the aggregate serialized replay too,
// so a few large accepted rows cannot produce a truncated/invalid JSON payload for the caller.
const MAX_REPLAY_OUTPUT_BYTES = 300_000;

const HistoryReplaySchema = Type.Object({
  workspaceDir: Type.Optional(
    Type.String({
      description:
        "Workspace root whose finance state is read. Defaults to the process working directory.",
    }),
  ),
  at: Type.Optional(
    Type.String({
      description:
        "ISO 8601 instant or YYYY-MM-DD day. Replay a single moment: rows with timestamp <= at, optionally bounded below by from. Mutually exclusive with 'to' for point semantics; if both at and to are given, to is ignored.",
    }),
  ),
  from: Type.Optional(
    Type.String({
      description: "ISO 8601 lower bound (inclusive) for the time range.",
    }),
  ),
  to: Type.Optional(
    Type.String({
      description: "ISO 8601 upper bound (inclusive) for the time range.",
    }),
  ),
  limit: Type.Optional(
    Type.Number({
      description: `Maximum rows returned per source, newest first (default ${DEFAULT_SOURCE_LIMIT}, max ${MAX_SOURCE_LIMIT}).`,
    }),
  ),
  sources: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Which sources to include. Omit for all. Valid: daily_cycles, research_samples, research_scored, trade_journal, agent_reflection, night_reflection.",
    }),
  ),
});

type Range = { fromMs: number | null; toMs: number | null; atMode: boolean };

// Only the two shapes this tool documents: a day or an ISO instant. Date.parse accepts many
// non-ISO strings ("1" becomes 2001-01-01), which would replay a period nobody asked for.
// A date-time without a zone would be interpreted in the host's local timezone, making the
// same replay select different history under different TZ settings. Require Z or an offset.
const ISO_TIME =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:[Zz]|[+-]\d{2}:?\d{2}))?$/u;

/** Strict ISO parsing: reject non-ISO syntax and calendar-invalid dates that Date.parse
 * normalizes. Both `2026-02-30` and `2026-02-30T00:00:00Z` would otherwise become March 2.
 * Shared with row timestamps so a malformed record cannot land in a different window. */
export function parseIsoBound(
  raw: string | undefined,
  options?: { endOfDay?: boolean },
): number | null {
  if (raw === undefined || raw.trim().length === 0) {
    return null;
  }
  const text = raw.trim();
  const iso = ISO_TIME.exec(text);
  if (!iso) {
    return null;
  }
  const value = Date.parse(text);
  if (!Number.isFinite(value)) {
    return null;
  }
  const [year, month, day] = iso.slice(1, 4).map(Number);
  const utc = new Date(0);
  utc.setUTCHours(0, 0, 0, 0);
  utc.setUTCFullYear(year, month - 1, day);
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() + 1 !== month ||
    utc.getUTCDate() !== day
  ) {
    return null;
  }
  if (/^\d{4}-\d{2}-\d{2}$/u.test(text)) {
    const d = new Date(value);
    if (d.getUTCFullYear() !== year || d.getUTCMonth() + 1 !== month || d.getUTCDate() !== day) {
      return null;
    }
    // A date-only upper bound means the whole UTC day, not its first millisecond.
    if (options?.endOfDay) {
      return value + 86_399_999;
    }
  }
  return value;
}

/** An inverted window is a malformed request, not a legitimate "no history in range" result. */
export function validateReplayWindow(fromMs: number | null, toMs: number | null): string | null {
  return fromMs !== null && toMs !== null && fromMs > toMs
    ? "from must not be later than to (or at)"
    : null;
}

const parseBound = parseIsoBound;

function resolveRange(params: {
  at: string | undefined;
  from: string | undefined;
  to: string | undefined;
}): { range: Range | null; error: string | null } {
  const atMs = parseBound(params.at, { endOfDay: true });
  const fromMs = parseBound(params.from);
  const toMs = parseBound(params.to, { endOfDay: true });
  if (
    (params.at !== undefined && atMs === null) ||
    (params.from !== undefined && fromMs === null) ||
    (params.to !== undefined && toMs === null)
  ) {
    return {
      range: null,
      error: "at/from/to must be parseable ISO 8601 instants or YYYY-MM-DD days",
    };
  }
  if (atMs === null && fromMs === null && toMs === null) {
    return {
      range: null,
      error: "supply at, from, or to — a replay without a time bound would read the whole book",
    };
  }
  // When `at` is present, `to` is ignored for point semantics, so `at` supplies the upper bound.
  const windowError = validateReplayWindow(fromMs, atMs ?? toMs);
  if (windowError !== null) {
    return { range: null, error: windowError };
  }
  return {
    range: { fromMs, toMs: atMs !== null ? atMs : toMs, atMode: atMs !== null },
    error: null,
  };
}

type DatedScan = { prefix: string; suffix: string; timeFields: readonly string[] };

/** A source definition: where to read and which field carries its timestamp. */
type SourceDef = {
  id: string;
  files: (stateDir: string) => string[];
  timeFields?: readonly string[];
  directoryScan?: DatedScan;
  archiveScan?: DatedScan;
};

const SOURCES: readonly SourceDef[] = [
  {
    id: "daily_cycles",
    files: (d) => [path.join(d, "daily-cycle-runs.jsonl")],
    timeFields: ["firedAt", "etDate", "asOf"],
  },
  {
    id: "research_samples",
    files: (d) => [financeResearchSamplesPath(d)],
    timeFields: ["asOf"],
  },
  {
    id: "research_scored",
    files: (d) => [financeResearchScoredPath(d)],
    timeFields: ["asOf"],
  },
  {
    id: "trade_journal",
    files: (d) => [path.join(d, "trade-journal.jsonl")],
    timeFields: ["at", "observedAt", "decidedAt"],
  },
  {
    id: "agent_reflection",
    files: () => [],
    timeFields: ["assessment.asOf", "etDate"],
    directoryScan: {
      prefix: "agent-self-reflection-",
      suffix: ".json",
      timeFields: ["assessment.asOf", "etDate"],
    },
    archiveScan: {
      prefix: "agent-self-reflection-",
      suffix: ".json",
      timeFields: ["assessment.asOf", "etDate"],
    },
  },
  {
    id: "night_reflection",
    files: () => [],
    directoryScan: {
      prefix: "night-reflection-",
      suffix: ".json",
      timeFields: ["at", "etDate"],
    },
    archiveScan: {
      prefix: "night-reflection-",
      suffix: ".json",
      timeFields: ["at", "etDate"],
    },
  },
];

function rowTime(row: Record<string, unknown>, timeFields: readonly string[]): number | null {
  for (const field of timeFields) {
    // Support dotted paths for nested timestamps (e.g. assessment.asOf).
    const raw = field.includes(".")
      ? field.split(".").reduce<unknown>((acc, part) => {
          if (acc !== null && typeof acc === "object" && !Array.isArray(acc)) {
            return (acc as Record<string, unknown>)[part];
          }
          return undefined;
        }, row)
      : row[field];
    if (typeof raw !== "string") {
      continue;
    }
    const value = parseIsoBound(raw);
    if (value !== null) {
      return value;
    }
  }
  return null;
}

type FoundRow = { timeMs: number; time: string; row: Record<string, unknown> };

/**
 * Keep only the newest `limit` matches while scanning, so a bounded replay never retains the
 * whole (possibly large, long-lived) JSONL in memory. `found` stays sorted newest-first and
 * never exceeds `limit` entries. Returns true when this row made it into the bounded set.
 */
function keepNewest(found: FoundRow[], entry: FoundRow, limit: number): boolean {
  if (found.length === 0 || entry.timeMs <= found[found.length - 1].timeMs) {
    if (found.length >= limit) {
      return false;
    }
    found.push(entry);
    return true;
  }
  const index = found.findIndex((item) => entry.timeMs > item.timeMs);
  found.splice(index, 0, entry);
  if (found.length > limit) {
    found.pop();
  }
  return true;
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** Measure the payload the caller actually receives: jsonResult pretty-prints with two spaces. */
function prettyResponseBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value, null, 2));
}

/** Budget a row by its pretty-printed form plus wrapping indentation, not its compact form.
 *  Compact JSON of a large array can be half the size of the formatted response. */
function replayRowBudgetBytes(entry: FoundRow): number {
  const pretty = JSON.stringify({ at: entry.time, value: entry.row }, null, 2);
  let lines = 1;
  for (let i = 0; i < pretty.length; i += 1) {
    if (pretty.charCodeAt(i) === 10) {
      lines += 1;
    }
  }
  // Covers indentation added by sources.<id>.rows[n] and deeply nested row structures.
  return Buffer.byteLength(pretty) + 32 * lines;
}

export function createFinanceHistoryReplayTool(options?: { workspaceDir?: string }): AnyAgentTool {
  return {
    name: "finance_history_replay",
    label: "Finance history replay",
    description:
      "Read-only replay of recorded history at an instant (at) or over [from,to]. Streams timestamped JSONL (daily cycles, research samples/scores, trade journal, self/night reflection); each source reports in-range rows and coverage/gaps, empty sources as emptyInRange (never 'nothing happened'). No writes, orders, venue access, or sqlite reads.",
    parameters: HistoryReplaySchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const workspaceDir = readStringParam(params, "workspaceDir") ?? options?.workspaceDir;
      const at = readStringParam(params, "at");
      const from = readStringParam(params, "from");
      const to = readStringParam(params, "to");
      const requestedLimit = readNumberParam(params, "limit");
      const limit =
        requestedLimit === undefined
          ? DEFAULT_SOURCE_LIMIT
          : Math.max(1, Math.min(Math.trunc(requestedLimit), MAX_SOURCE_LIMIT));

      const { range, error } = resolveRange({ at, from, to });
      if (error !== null || range === null) {
        return jsonResult({ ok: false, error });
      }
      const activeRange = range;

      const state = resolveFinanceStateDir({ workspaceDir });
      const requestedSources = params.sources;
      const validSourceIds = SOURCES.map((s) => s.id);
      if (Array.isArray(requestedSources) && requestedSources.length > 0) {
        const unknown = requestedSources.filter(
          (id) => typeof id !== "string" || !validSourceIds.includes(id),
        );
        if (unknown.length > 0) {
          // A misspelled source must never look like a successful partial replay.
          return jsonResult({
            ok: false,
            error: "unknown sources requested",
            unknown,
            valid: validSourceIds,
          });
        }
      }
      const selected =
        Array.isArray(requestedSources) && requestedSources.length > 0
          ? SOURCES.filter((s) => requestedSources.includes(s.id))
          : SOURCES;
      if (selected.length === 0) {
        return jsonResult({
          ok: false,
          error: "no valid sources requested",
          valid: validSourceIds,
        });
      }

      const output: Record<string, unknown> = {};
      // One shared byte budget for the whole reply: a per-source counter would let each source
      // emit nearly the cap and still hand the caller a truncated multi-source payload.
      let outputBytes = 0;
      for (const source of selected) {
        const files = [...source.files(state.directory)];
        const archiveFiles: string[] = [];
        const liveNames = new Set<string>();
        let directoryScanError: string | null = null;
        let archiveScanError: string | null = null;
        let archivedFilesScanned = 0;
        if (source.directoryScan) {
          const scan = source.directoryScan;
          try {
            // The writer also persists a "latest" pointer with identical content. Replaying it
            // as a second observation would double-count a single historical reflection.
            const latestAlias = `${scan.prefix}latest${scan.suffix}`;
            const names = (await fs.readdir(state.directory))
              .filter(
                (n) => n.startsWith(scan.prefix) && n.endsWith(scan.suffix) && n !== latestAlias,
              )
              .toSorted((a, b) => b.localeCompare(a));
            for (const n of names) {
              liveNames.add(n);
              files.push(path.join(state.directory, n));
            }
          } catch (error) {
            // An unreadable directory is NOT evidence of an empty range. Surface it explicitly.
            directoryScanError = error instanceof Error ? error.message : String(error);
          }
        }
        if (source.archiveScan) {
          const scan = source.archiveScan;
          const latestAlias = `${scan.prefix}latest${scan.suffix}`;
          // The archive script moves dated reflections to state/archive/daily/<year>/*.json.gz.
          // A missing archive root simply means nothing has been archived yet, not an error.
          const archiveRoot = path.join(path.dirname(state.directory), "archive", "daily");
          try {
            let years: string[];
            try {
              years = (await fs.readdir(archiveRoot)).filter((y) => /^\d{4}$/u.test(y));
            } catch (error) {
              if (isMissingFileError(error)) {
                years = [];
              } else {
                throw error;
              }
            }
            // The archive script keys folders by the ET date in the filename, while this tool
            // filters by UTC record timestamps. Around New Year those differ by one day, so
            // include adjacent folders and let the per-row timestamp filter decide.
            const fromYear =
              activeRange.fromMs === null
                ? null
                : new Date(activeRange.fromMs).getUTCFullYear() - 1;
            const toYear =
              activeRange.toMs === null ? null : new Date(activeRange.toMs).getUTCFullYear() + 1;
            const inRangeYears = years
              .filter((y) => {
                const year = Number(y);
                return (
                  (fromYear === null || year >= fromYear) && (toYear === null || year <= toYear)
                );
              })
              .toSorted()
              .toReversed();
            for (const year of inRangeYears) {
              let names: string[];
              try {
                names = await fs.readdir(path.join(archiveRoot, year));
              } catch (error) {
                archiveScanError = error instanceof Error ? error.message : String(error);
                continue;
              }
              for (const gzName of names) {
                if (!gzName.endsWith(".gz")) {
                  continue;
                }
                const base = gzName.slice(0, -3);
                // A crashed archive run can leave both copies; the live file wins, never both.
                if (
                  !base.startsWith(scan.prefix) ||
                  !base.endsWith(scan.suffix) ||
                  base === latestAlias ||
                  liveNames.has(base)
                ) {
                  continue;
                }
                archiveFiles.push(path.join(archiveRoot, year, gzName));
              }
            }
          } catch (error) {
            archiveScanError = error instanceof Error ? error.message : String(error);
          }
        }

        const found: FoundRow[] = [];
        const missingFiles: string[] = [];
        let scannedRows = 0;
        let skippedOversizedRows = 0;
        let skippedMalformedRows = 0;
        let skippedUnclassifiedRows = 0;
        let matchedRows = 0;

        const timeFields =
          source.directoryScan?.timeFields ??
          source.archiveScan?.timeFields ??
          source.timeFields ??
          [];
        const inputs = [
          ...files.map((filePath) => ({ filePath, gzipped: false })),
          ...archiveFiles.map((filePath) => ({ filePath, gzipped: true })),
        ];
        for (const { filePath: file, gzipped } of inputs) {
          if (timeFields.length === 0) {
            continue;
          }
          const isJsonl = file.endsWith(".jsonl");
          const handleLine = (line: string): void => {
            if (line.trim().length === 0) {
              return;
            }
            if (line.length > MAX_LINE_BYTES) {
              // A valid record (e.g. a large receipt) can exceed the cap. Report it instead of
              // silently omitting coverage.
              skippedOversizedRows += 1;
              return;
            }
            let row: Record<string, unknown>;
            try {
              const parsed = JSON.parse(line);
              if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
                // A non-object record cannot yield an observation: count it as a gap rather
                // than dropping it silently.
                skippedMalformedRows += 1;
                return;
              }
              row = parsed as Record<string, unknown>;
            } catch {
              // A truncated/partial JSONL record is a lost observation. Count it so a source
              // never reports emptyInRange with a clean coverage while a record was discarded.
              skippedMalformedRows += 1;
              return;
            }
            scannedRows += 1;
            const timeMs = rowTime(row, timeFields);
            if (timeMs === null) {
              // The row's time cannot be checked, so "empty in range" would be a false clean bill:
              // report it as an unclassified coverage gap instead.
              skippedUnclassifiedRows += 1;
              return;
            }
            if (activeRange.fromMs !== null && timeMs < activeRange.fromMs) {
              return;
            }
            if (activeRange.toMs !== null && timeMs > activeRange.toMs) {
              return;
            }
            matchedRows += 1;
            keepNewest(found, { timeMs, time: new Date(timeMs).toISOString(), row }, limit);
          };

          try {
            if (isJsonl) {
              // Stream line by line: a long-lived JSONL is never read fully into memory.
              const rl = readline.createInterface({
                input: createReadStream(file, { encoding: "utf8" }),
                crlfDelay: Infinity,
              });
              for await (const line of rl) {
                handleLine(line);
              }
            } else {
              const raw = gzipped
                ? gunzipSync(await fs.readFile(file)).toString("utf8")
                : await fs.readFile(file, "utf8");
              if (gzipped) {
                archivedFilesScanned += 1;
              }
              handleLine(raw);
            }
          } catch {
            missingFiles.push(path.basename(file));
          }
        }

        // `found` is bounded to `limit` newest-first entries; no full-file accumulation remains.
        // Also cap the aggregate serialized size so the tool result stays valid JSON.
        let droppedForBytes = 0;
        const rows: Array<{ at: string; value: Record<string, unknown> }> = [];
        for (const entry of found) {
          const rowBytes = replayRowBudgetBytes(entry);
          if (outputBytes + rowBytes > MAX_REPLAY_OUTPUT_BYTES) {
            droppedForBytes += 1;
            continue;
          }
          outputBytes += rowBytes;
          rows.push({ at: entry.time, value: entry.row });
        }
        output[source.id] = {
          scannedRows,
          matchedRows,
          returnedRows: rows.length,
          truncated: matchedRows > rows.length,
          droppedForBytes,
          emptyInRange: matchedRows === 0,
          missingFiles,
          ...(directoryScanError !== null ? { directoryScanError } : {}),
          ...(archiveScanError !== null ? { archiveScanError } : {}),
          archivedFilesScanned,
          skippedOversizedRows,
          skippedMalformedRows,
          skippedUnclassifiedRows,
          rows,
        };
      }

      // The per-row estimate is conservative; verify the real formatted payload before
      // returning, and evict oldest rows if indentation still pushes it over the budget.
      const payload = {
        ok: true,
        schemaVersion: FINANCE_HISTORY_REPLAY_SCHEMA_VERSION,
        inspectedFrom: { stateDir: state.directory, resolvedFrom: state.source },
        range: {
          mode: activeRange.atMode ? "instant" : "interval",
          from: activeRange.fromMs === null ? null : new Date(activeRange.fromMs).toISOString(),
          to: activeRange.toMs === null ? null : new Date(activeRange.toMs).toISOString(),
        },
        limit,
        notTouched: [
          "trading_execution",
          "order_placement",
          "provider_config",
          "external_channel_sender",
          "protected_memory",
          "sqlite_ledgers_read_elsewhere",
        ],
        boundary:
          "append-only JSONL artifacts only; emptyInRange means no recorded row in the window, not that nothing happened; sqlite ledgers are intentionally excluded (use their asOf tools)",
        sources: output,
      };

      let responseBytes = prettyResponseBytes(payload);
      while (responseBytes > MAX_REPLAY_OUTPUT_BYTES) {
        const victim = selected
          .toReversed()
          .find((source) => ((output[source.id] as { rows: unknown[] }).rows.length ?? 0) > 0);
        if (!victim) {
          break;
        }
        const sourceOutput = output[victim.id] as {
          rows: unknown[];
          returnedRows: number;
          droppedForBytes: number;
          truncated: boolean;
        };
        sourceOutput.rows.pop();
        sourceOutput.returnedRows = sourceOutput.rows.length;
        sourceOutput.droppedForBytes += 1;
        sourceOutput.truncated = true;
        responseBytes = prettyResponseBytes(payload);
      }

      return jsonResult(payload);
    },
  };
}
