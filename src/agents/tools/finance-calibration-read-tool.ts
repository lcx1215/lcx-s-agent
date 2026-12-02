import fs from "node:fs/promises";
import path from "node:path";
import { Type } from "@sinclair/typebox";
import {
  deriveDirectionalCalibrationFloor,
  type DirectionalOutcomeSample,
} from "../finance-calibrated-floor.js";
import { DISPLAY_Z, convictionToProbability, wilsonBound } from "../finance-confidence-bounds.js";
import { resolveFinanceStateDir } from "../finance-state-dir.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readStringParam } from "./common.js";

/**
 * Read-only recall over the system's own scored outcomes.
 *
 * Everything else in the finance stack produces claims. This is the only place
 * an agent can find out whether those claims were any good, and without it the
 * reflection loop has no input: the model is asked to judge again with no way
 * to see how the last judgement went.
 *
 * It reports the raw counts as well as the derived numbers, because a Brier
 * score over four samples is a fact about four samples and not about the
 * strategy. When no floor can be derived it says so plainly rather than
 * substituting a plausible-looking constant.
 *
 * Read-only: no network, no model, no writes.
 */

export const FINANCE_CALIBRATION_READ_SCHEMA_VERSION = "lcx_finance_calibration_read_v2" as const;

const SCORED_FILENAME = "research-scored.jsonl";
const SAMPLES_FILENAME = "research-samples.jsonl";

const FinanceCalibrationReadSchema = Type.Object({
  directory: Type.Optional(
    Type.String({
      description:
        "Finance state directory to read. Defaults to LCX_FINANCE_STATE_DIR, then the workspace " +
        "default — the same root the daily cycle writes its samples into.",
    }),
  ),
  workspaceDir: Type.Optional(
    Type.String({
      description:
        "Workspace root, used only when no finance state directory is configured. It is the " +
        "weakest input: an explicit `directory` or a configured `LCX_FINANCE_STATE_DIR` wins.",
    }),
  ),
  includeFloor: Type.Optional(
    Type.Boolean({
      description:
        "Also report a directional-accuracy calibration floor derived from these outcomes, if supported. It is not an economic break-even threshold or profitability proof. Defaults to true.",
    }),
  ),
});

type Counts = {
  total: number;
  mature: number;
  pending: number;
  refused: number;
};

function isOutcome(value: unknown): value is 0 | 1 {
  return value === 0 || value === 1;
}

async function readJsonl(file: string): Promise<Record<string, unknown>[]> {
  try {
    const raw = await fs.readFile(file, "utf8");
    return raw
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .flatMap((line) => {
        try {
          const parsed: unknown = JSON.parse(line);
          return parsed && typeof parsed === "object" ? [parsed as Record<string, unknown>] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/**
 * Where the samples live, resolved through the finance state root rather than through the
 * workspace plus a relative path.
 *
 * These two files are written by the daily cycle into the finance state directory, so reading them
 * from `<workspace>/state/finance/...` is only correct while the workspace happens to be that
 * directory. Measured on this system: the cycle wrote five samples under the configured root while
 * this tool read `<workspace>/state/finance/research-samples.jsonl` and reported zero — "no scored
 * outcomes, so no calibration number" is indistinguishable from "I looked in the wrong place",
 * and the first reading tells the model its own track record does not exist.
 */

export function createFinanceCalibrationReadTool(): AnyAgentTool {
  return {
    name: "finance_calibration_read",
    label: "Finance calibration",
    description:
      "Read-only summary of forecast directional accuracy: hit rate, Brier score, overconfidence gap, and pending samples. Its optional conviction floor is a calibration reference only, not a trade break-even or profitability threshold. Never calls the network or a model.",
    parameters: FinanceCalibrationReadSchema,
    execute: async (_toolCallId, params) => {
      const workspaceDir = readStringParam(params, "workspaceDir");
      const includeFloor = params.includeFloor !== false;
      const state = resolveFinanceStateDir({
        directory: readStringParam(params, "directory"),
        workspaceDir,
      });
      const scoredFile = path.join(state.directory, SCORED_FILENAME);
      const samplesFile = path.join(state.directory, SAMPLES_FILENAME);

      const scored = await readJsonl(scoredFile);
      const samples = await readJsonl(samplesFile);

      const floorSamples: DirectionalOutcomeSample[] = scored.flatMap((row) => {
        const conviction = Number(row.conviction);
        if (!Number.isFinite(conviction) || !isOutcome(row.outcome)) {
          return [];
        }
        return [
          {
            conviction,
            outcome: row.outcome,
            ...(typeof row.asOf === "string" ? { asOf: row.asOf } : {}),
            ...(row.outcomeBasis === "excess_vs_benchmark" || row.outcomeBasis === "absolute"
              ? { outcomeBasis: row.outcomeBasis }
              : {}),
          },
        ];
      });

      const outcomes: number[] = floorSamples.map((row) => row.outcome);
      const meanClaimed =
        floorSamples.length === 0
          ? null
          : floorSamples.reduce((sum, row) => sum + row.conviction, 0) / floorSamples.length;
      const hitRate =
        outcomes.length === 0
          ? null
          : outcomes.reduce((sum, value) => sum + value, 0) / outcomes.length;
      // Brier and the gap use the probability the conviction implies (0 -> 50%, 1 -> 100%),
      // not the raw intensity; scoring 0.07 as "7% likely right" made every call underconfident.
      const meanClaimedProbability =
        floorSamples.length === 0
          ? null
          : floorSamples.reduce((sum, row) => sum + convictionToProbability(row.conviction), 0) /
            floorSamples.length;
      const brier =
        floorSamples.length === 0
          ? null
          : floorSamples.reduce(
              (sum, row) => sum + (convictionToProbability(row.conviction) - row.outcome) ** 2,
              0,
            ) / floorSamples.length;
      const hitRateInterval =
        floorSamples.length === 0
          ? null
          : wilsonBound(
              outcomes.reduce((sum, value) => sum + value, 0),
              floorSamples.length,
              DISPLAY_Z,
            );

      const counts: Counts = {
        total: samples.length,
        mature: floorSamples.length,
        pending: Math.max(0, samples.length - floorSamples.length),
        refused: samples.filter((row) => row.direction === "none").length,
      };

      const derived = includeFloor ? deriveDirectionalCalibrationFloor(floorSamples) : null;

      return jsonResult({
        ok: true,
        schemaVersion: FINANCE_CALIBRATION_READ_SCHEMA_VERSION,
        calibrationScope: "forecast_directional_accuracy_only",
        // Which root was read, and how it was chosen: an empty count next to the wrong directory
        // is a routing bug, and next to the right one it is a fact about the system's record.
        inspectedFrom: {
          financeStateDirectory: state.directory,
          resolvedFrom: state.source,
          scoredFile,
          samplesFile,
        },
        counts,
        hitRate,
        meanClaimedConviction: meanClaimed,
        brier,
        meanClaimedProbability,
        hitRateInterval95: hitRateInterval
          ? { lower: hitRateInterval.lower, upper: hitRateInterval.upper }
          : null,
        overconfidenceGap:
          hitRate === null || meanClaimedProbability === null
            ? null
            : meanClaimedProbability - hitRate,
        floor: derived
          ? { value: derived.floor, basis: derived.basis, samplesUsed: derived.samplesUsed }
          : null,
        note:
          floorSamples.length === 0
            ? "No scored directional outcomes yet. Any calibration number would be invented, so none is reported."
            : floorSamples.length < 30
              ? `Only ${floorSamples.length} scored directional outcome(s). Treat these numbers as forecast-calibration evidence only, not as evidence of trade profitability.`
              : "Directional hit rate, Brier score, and this floor measure forecast calibration; realized net trade P&L is owned by the execution ledger and is not reported here.",
      });
    },
  };
}
