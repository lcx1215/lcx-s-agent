import fs from "node:fs/promises";
import { Type } from "@sinclair/typebox";
import { buildReflection, renderReflection, type ScoredSample } from "../finance-reflection.js";
import { financeResearchScoredPath, resolveFinanceStateDir } from "../finance-state-dir.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readStringParam } from "./common.js";
import { parseIsoBound, validateReplayWindow } from "./finance-history-replay-tool.js";

/**
 * Read-only recall of the system's own track record, rendered for a model.
 *
 * `finance_calibration_read` reports the numbers. This returns the same history
 * as prose: how often the calls were right, what was claimed against what was
 * delivered, and a few concrete instances, in the exact wording that is injected
 * into a research prompt. An agent can therefore see its own track record before
 * judging again, and can quote it.
 *
 * Scope is either one instrument or the whole pool, and both are useful for
 * different questions: the pool answers "am I reliable", the instrument answers
 * "am I reliable on this name". A model shown only the aggregate cannot notice
 * that it is specifically bad at one of them.
 *
 * With no history it returns the honest "no scored history yet" text rather than
 * an empty or encouraging substitute.
 */

export const FINANCE_REFLECTION_READ_SCHEMA_VERSION = "lcx_finance_reflection_read_v1" as const;

const DEFAULT_INSTANCE_LIMIT = 5;

const FinanceReflectionReadSchema = Type.Object({
  workspaceDir: Type.Optional(
    Type.String({
      description:
        "Workspace root whose finance state is read. Defaults to the process working directory.",
    }),
  ),
  instrument: Type.Optional(
    Type.String({
      description: "Limit the reflection to one instrument. Omit it for the whole pool.",
    }),
  ),
  instanceLimit: Type.Optional(
    Type.Number({
      description: `How many concrete past calls to quote (default ${DEFAULT_INSTANCE_LIMIT}).`,
    }),
  ),
  from: Type.Optional(
    Type.String({
      description:
        "ISO 8601 lower bound (inclusive) on a scored sample's asOf. Omit for all history.",
    }),
  ),
  to: Type.Optional(
    Type.String({
      description:
        "ISO 8601 upper bound (inclusive) on a scored sample's asOf. Omit for all history.",
    }),
  ),
});

function isOutcome(value: unknown): value is 0 | 1 {
  return value === 0 || value === 1;
}

type ScoredRead = { samples: ScoredSample[]; rejectedSampleTimestamps: number };

async function readScored(file: string): Promise<ScoredRead> {
  let rejectedSampleTimestamps = 0;
  try {
    const raw = await fs.readFile(file, "utf8");
    const samples: ScoredSample[] = raw
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .flatMap((line) => {
        try {
          const row = JSON.parse(line) as Record<string, unknown>;
          const conviction = Number(row.conviction);
          const instrument = typeof row.instrument === "string" ? row.instrument : "";
          const asOf = typeof row.asOf === "string" ? row.asOf : "";
          const movePct = Number(row.movePct);
          // A calendar-invalid asOf is normalized by Date.parse into another period. Count it
          // as a rejected sample instead of silently skewing the windowed hit rate.
          if (parseIsoBound(asOf) === null) {
            rejectedSampleTimestamps += 1;
            return [];
          }
          if (instrument.length === 0 || !Number.isFinite(conviction) || !isOutcome(row.outcome)) {
            return [];
          }
          return [
            {
              instrument,
              asOf,
              direction: row.direction === "sell" ? ("sell" as const) : ("buy" as const),
              conviction,
              outcome: row.outcome,
              movePct: Number.isFinite(movePct) ? movePct : 0,
              ...(row.outcomeBasis === "excess_vs_benchmark" || row.outcomeBasis === "absolute"
                ? { outcomeBasis: row.outcomeBasis }
                : {}),
              ...(Number.isFinite(Number(row.excessMovePct))
                ? { excessMovePct: Number(row.excessMovePct) }
                : {}),
            },
          ];
        } catch {
          return [];
        }
      });
    return { samples, rejectedSampleTimestamps };
  } catch {
    return { samples: [], rejectedSampleTimestamps };
  }
}

export function createFinanceReflectionReadTool(options?: { workspaceDir?: string }): AnyAgentTool {
  return {
    name: "finance_reflection_read",
    label: "Finance reflection",
    description:
      "Read-only recall of this system's own finance track record, rendered as text ready to reason with: how often calls were right, claimed conviction against delivered accuracy, and concrete past calls. Scope to one instrument or read the whole pool. Reports honestly when there is no scored history yet.",
    parameters: FinanceReflectionReadSchema,
    execute: async (_toolCallId, params) => {
      const workspaceDir = readStringParam(params, "workspaceDir") ?? options?.workspaceDir;
      const instrument = readStringParam(params, "instrument");
      const rawLimit = params.instanceLimit as number | undefined;
      const instanceLimit =
        rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.min(Math.floor(rawLimit), 20)
          : DEFAULT_INSTANCE_LIMIT;

      // Resolved the same way the writer resolves it. A relative name made this read a different
      // book than the cycle wrote whenever the caller was not started from the repository root,
      // and "no scored history yet" is indistinguishable from "reading the wrong file".
      const state = resolveFinanceStateDir({ workspaceDir });
      const scoredFile = financeResearchScoredPath(state.directory);

      const scoredRead = await readScored(scoredFile);
      const allScored = scoredRead.samples;

      // Optional [from,to] window on the sample's own asOf. Invalid bounds are reported, not
      // silently ignored — a typo here would quietly widen the window and distort the hit rate.
      const fromRaw = readStringParam(params, "from");
      const toRaw = readStringParam(params, "to");
      const fromMs = parseIsoBound(fromRaw);
      const toMs = parseIsoBound(toRaw, { endOfDay: true });
      if ((fromRaw !== undefined && fromMs === null) || (toRaw !== undefined && toMs === null)) {
        return jsonResult({
          ok: false,
          error: "from/to must be calendar-valid ISO 8601 instants or YYYY-MM-DD days",
        });
      }
      const windowError = validateReplayWindow(fromMs, toMs);
      if (windowError !== null) {
        return jsonResult({ ok: false, error: windowError });
      }
      const scored =
        fromMs === null && toMs === null
          ? allScored
          : allScored.filter((sample) => {
              const t = parseIsoBound(sample.asOf);
              return t !== null && (fromMs === null || t >= fromMs) && (toMs === null || t <= toMs);
            });

      const scoped = buildReflection(scored, {
        subject: "signal_sampler",
        ...(instrument ? { instrument } : {}),
        instanceLimit,
      });
      const pool = buildReflection(scored, { instanceLimit, subject: "signal_sampler" });

      return jsonResult({
        ok: true,
        schemaVersion: FINANCE_REFLECTION_READ_SCHEMA_VERSION,
        inspectedFrom: { stateDir: state.directory, resolvedFrom: state.source, scoredFile },
        sampleCount: scored.length,
        rejectedSampleTimestamps: scoredRead.rejectedSampleTimestamps,
        window: {
          from: fromRaw ?? null,
          to: toRaw ?? null,
          totalSamplesBeforeWindow: allScored.length,
          samplesInWindow: scored.length,
        },
        scope: instrument ? instrument.toUpperCase() : "pool",
        reflection: renderReflection(scoped),
        poolReflection: instrument ? renderReflection(pool) : undefined,
        summary: {
          samples: scoped.samples,
          hitRate: scoped.hitRate,
          meanClaimed: scoped.meanClaimed,
          brier: scoped.brier,
          overconfidenceGap: scoped.overconfidenceGap,
        },
      });
    },
  };
}
