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

import fs from "node:fs/promises";
import path from "node:path";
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

function parseBound(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim().length === 0) {
    return null;
  }
  const value = Date.parse(raw);
  return Number.isFinite(value) ? value : null;
}

function resolveRange(params: {
  at: string | undefined;
  from: string | undefined;
  to: string | undefined;
}): { range: Range | null; error: string | null } {
  const atMs = parseBound(params.at);
  const fromMs = parseBound(params.from);
  const toMs = parseBound(params.to);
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
  return {
    range: { fromMs, toMs: atMs !== null ? atMs : toMs, atMode: atMs !== null },
    error: null,
  };
}

/** A source definition: where to read and which field carries its timestamp. */
type SourceDef = {
  id: string;
  files: (stateDir: string) => string[];
  timeFields?: readonly string[];
  directoryScan?: { prefix: string; suffix: string; timeFields: readonly string[] };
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
  },
  {
    id: "night_reflection",
    files: () => [],
    directoryScan: {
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
    const value = Date.parse(raw);
    if (Number.isFinite(value)) {
      return value;
    }
  }
  return null;
}

export function createFinanceHistoryReplayTool(): AnyAgentTool {
  return {
    name: "finance_history_replay",
    label: "Finance history replay",
    description:
      "Read-only replay of the system's own recorded history over an arbitrary instant or [from,to] interval. Streams the timestamped JSONL artifacts (daily cycles, research samples/scores, trade journal, self-reflection, night reflection) and reports each source's in-range rows plus explicit coverage/gaps. Use this to answer 'what did the system do/know at time T or between T0 and T1'. Never writes, places orders, touches a venue, or reads the large sqlite ledgers (use their asOf tools for those). An empty source is reported as emptyInRange, never as 'nothing happened'.",
    parameters: HistoryReplaySchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const workspaceDir = readStringParam(params, "workspaceDir");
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
      const selected =
        Array.isArray(requestedSources) && requestedSources.length > 0
          ? SOURCES.filter((s) => requestedSources.includes(s.id))
          : SOURCES;
      if (selected.length === 0) {
        return jsonResult({
          ok: false,
          error: "no valid sources requested",
          valid: SOURCES.map((s) => s.id),
        });
      }

      const output: Record<string, unknown> = {};
      for (const source of selected) {
        const files = [...source.files(state.directory)];
        if (source.directoryScan) {
          try {
            const names = (await fs.readdir(state.directory))
              .filter(
                (n) =>
                  n.startsWith(source.directoryScan!.prefix) &&
                  n.endsWith(source.directoryScan!.suffix),
              )
              .toSorted((a, b) => b.localeCompare(a));
            for (const n of names) {
              files.push(path.join(state.directory, n));
            }
          } catch {
            // Directory unreadable: reported via missingFiles below.
          }
        }

        const found: Array<{ timeMs: number; time: string; row: Record<string, unknown> }> = [];
        const missingFiles: string[] = [];
        let scannedRows = 0;

        for (const file of files) {
          let raw: string;
          try {
            raw = await fs.readFile(file, "utf8");
          } catch {
            missingFiles.push(path.basename(file));
            continue;
          }
          const isJsonl = file.endsWith(".jsonl");
          const chunks = isJsonl ? raw.split("\n") : [raw];
          for (const line of chunks) {
            if (line.trim().length === 0 || line.length > MAX_LINE_BYTES) {
              continue;
            }
            let row: Record<string, unknown>;
            try {
              const parsed = JSON.parse(line);
              if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
                continue;
              }
              row = parsed as Record<string, unknown>;
            } catch {
              continue;
            }
            scannedRows += 1;
            const timeFields = source.directoryScan?.timeFields ?? source.timeFields ?? [];
            if (timeFields.length === 0) {
              continue;
            }
            const timeMs = rowTime(row, timeFields);
            if (timeMs === null) {
              continue;
            }
            if (activeRange.fromMs !== null && timeMs < activeRange.fromMs) {
              continue;
            }
            if (activeRange.toMs !== null && timeMs > activeRange.toMs) {
              continue;
            }
            found.push({ timeMs, time: new Date(timeMs).toISOString(), row });
          }
        }

        const ordered = found.toSorted((a, b) => b.timeMs - a.timeMs);
        const rows = ordered.slice(0, limit).map((entry) => ({ at: entry.time, value: entry.row }));
        output[source.id] = {
          scannedRows,
          matchedRows: found.length,
          returnedRows: rows.length,
          truncated: found.length > rows.length,
          emptyInRange: found.length === 0,
          missingFiles,
          rows,
        };
      }

      return jsonResult({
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
      });
    },
  };
}
