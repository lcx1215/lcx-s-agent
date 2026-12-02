/**
 * Close the learning loop at the macro level.
 *
 * The intraday ledger already records every decision (3,975 rows) and every outcome
 * (3,975 rows), but nothing ever scored them: `backfillOutcomes` had no caller, so
 * `buildReflection` always received an empty array and the reflection tool always
 * answered "no samples".
 *
 * Reflection is a cross-sample statistic, so it belongs to the cycle layer, not to a
 * single trade. This module is that bridge: read settled decisions, score them against
 * realised prices, build a reflection, and hand it to the caller for persistence.
 *
 * Deliberate boundaries:
 * - Read-only with respect to decisions and outcomes. It never rewrites history.
 * - Declined calls are reported, never scored: declining is not the same as being wrong.
 * - A missing price series is an issue, not a zero. An unscored sample must not enter the
 *   hit rate as a miss.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readFinanceBarLedger } from "./finance-bar-ledger.js";
import {
  readFinanceIntradayDecisions,
  type FinanceIntradayDecisionRecord,
} from "./finance-intraday-control-ledger.js";
import {
  backfillOutcomes,
  DEFAULT_OUTCOME_HORIZON_DAYS,
  type ResearchSample,
} from "./finance-outcome-backfill.js";
import { buildReflection, renderReflection, type ReflectionSummary } from "./finance-reflection.js";

export type FinanceReflectionCycleResult = Readonly<{
  /** How many due decisions the window held. */
  considered: number;
  /** How many closed into a scored sample. */
  scored: number;
  /** Due, but the market has not traded since the horizon elapsed. */
  pending: number;
  /** Refused or non-directional; reported, not scored. */
  declined: number;
  reflection: ReflectionSummary;
  issues: readonly string[];
}>;

/** Defensive read: a stored record is trusted less than the schema that wrote it. */
function referencePriceAtOf(record: FinanceIntradayDecisionRecord): string | undefined {
  const input = (record as { input?: Record<string, unknown> }).input;
  const at = input?.referencePriceAt;
  return typeof at === "string" ? at : undefined;
}

/**
 * Build a reflection from recorded intraday decisions whose horizon has elapsed.
 *
 * The window is the most recent `limit` *due* decisions, and "due first" is the load-bearing
 * part: a decision cannot be settled before its horizon matures, so a newest-N window over all
 * decisions consists entirely of unsettled calls whenever N covers less time than the horizon.
 * At the observed rate (~150 decisions/day) a 200-record window spans about a day, so against
 * a 30-day horizon it would score nothing on every run, forever. `limit` therefore bounds the
 * work, never the reach — the reflection reports how many samples it actually had.
 */
export async function buildFinanceReflectionCycle(params: {
  directory: string;
  asOf: string;
  limit?: number;
  horizonDays?: number;
  instrument?: string;
}): Promise<FinanceReflectionCycleResult> {
  const limit = params.limit ?? 200;
  const horizonDays = params.horizonDays ?? DEFAULT_OUTCOME_HORIZON_DAYS;
  const asOfMs = Date.parse(params.asOf);
  const all = await readFinanceIntradayDecisions(params.directory, {});
  const due = Number.isFinite(asOfMs)
    ? all.filter((record) => {
        const referencePriceAt = referencePriceAtOf(record);
        // A record without a reference time cannot be judged due. Pass it through so the
        // mapping loop reports it as an issue instead of dropping it silently.
        return (
          referencePriceAt === undefined ||
          Date.parse(referencePriceAt) + horizonDays * 24 * 60 * 60 * 1_000 <= asOfMs
        );
      })
    : all;
  // Newest last; keep the most recent `limit` due decisions.
  const decisions = due.length > limit ? due.slice(due.length - limit) : due;

  const samples: ResearchSample[] = [];
  const issues: string[] = [];
  for (const record of decisions) {
    const input = (record as { input?: Record<string, unknown> }).input;
    if (!input) {
      continue;
    }
    const instrument = typeof input.instrument === "string" ? input.instrument : "";
    const direction = typeof input.action === "string" ? input.action : "";
    const lastPrice = typeof input.referencePrice === "number" ? input.referencePrice : NaN;
    const asOf = referencePriceAtOf(record) ?? "";
    if (!instrument || !direction || !Number.isFinite(lastPrice) || !asOf) {
      issues.push(`decision ${record.ref}: missing instrument/direction/price/time`);
      continue;
    }
    samples.push({
      asOf,
      instrument,
      direction,
      // The ledger does not store conviction; the intraday path uses a fixed 1. Stating
      // that here keeps the calibration honest about what it measured.
      conviction: 1,
      lastPrice,
    });
  }

  const backfill = await backfillOutcomes({
    samples,
    asOf: params.asOf,
    // The due filter above and this settlement must agree on the horizon; pass the
    // resolved value rather than letting the two defaults drift apart.
    defaultHorizonDays: horizonDays,
    // Completed bars only: a reflection must never be scored against a live quote.
    seriesFor: async (instrument: string) => {
      const ledger = await readFinanceBarLedger(params.directory, { instrument });
      return ledger.bars
        .filter((bar) => typeof bar.close === "number" && Number.isFinite(bar.close))
        .map((bar) => ({ date: bar.date.slice(0, 10), close: bar.close }));
    },
  });

  const reflection = buildReflection(backfill.scored, {
    ...(params.instrument ? { instrument: params.instrument } : {}),
    subject: "reviewer",
    // Every intraday sample above carries the fixed conviction 1: a placeholder, not a claim.
    convictionIsPlaceholder: true,
  });

  return Object.freeze({
    considered: decisions.length,
    scored: backfill.scored.length,
    pending: backfill.pending.length,
    declined: backfill.declined.length,
    reflection,
    issues: Object.freeze([...issues, ...backfill.issues]),
  });
}

/** The empty record. An absent track record is stated, never smoothed into a number. */
const EMPTY_REFLECTION: ReflectionSummary = Object.freeze({
  scope: "forecast_directional_accuracy_only",
  instrument: null,
  samples: 0,
  hitRate: null,
  meanClaimed: null,
  brier: null,
  overconfidenceGap: null,
  instances: Object.freeze([]),
});

export type LatestFinanceReflection = Readonly<{
  /**
   * `absent` — no evidence file or no reflection recorded yet: the honest answer is
   * "no scored history", not a zero. `malformed` — a record exists but fails validation:
   * that is a data gap, and it must not be rendered as if it were a real track record.
   */
  status: "present" | "absent" | "malformed";
  /** Which night's evidence file the record came from; null when absent. */
  etDate: string | null;
  reflection: ReflectionSummary | null;
  detail: string | null;
}>;

function parseReflectionSummary(value: unknown): ReflectionSummary | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const instances = record.instances;
  if (
    record.scope !== "forecast_directional_accuracy_only" ||
    !(typeof record.instrument === "string" || record.instrument === null) ||
    !Number.isSafeInteger(record.samples) ||
    !(record.hitRate === null || typeof record.hitRate === "number") ||
    !(record.meanClaimed === null || typeof record.meanClaimed === "number") ||
    !(record.brier === null || typeof record.brier === "number") ||
    !(record.overconfidenceGap === null || typeof record.overconfidenceGap === "number") ||
    !Array.isArray(instances) ||
    !instances.every((instance) => typeof instance === "string")
  ) {
    return null;
  }
  return {
    scope: "forecast_directional_accuracy_only",
    instrument: record.instrument,
    samples: record.samples as number,
    hitRate: record.hitRate,
    meanClaimed: record.meanClaimed,
    brier: record.brier,
    overconfidenceGap: record.overconfidenceGap,
    ...(typeof record.meanClaimedProbability === "number"
      ? { meanClaimedProbability: record.meanClaimedProbability }
      : {}),
    ...(typeof record.hitRateLow === "number" ? { hitRateLow: record.hitRateLow } : {}),
    ...(typeof record.hitRateHigh === "number" ? { hitRateHigh: record.hitRateHigh } : {}),
    ...(typeof record.overconfidenceSignificant === "boolean"
      ? { overconfidenceSignificant: record.overconfidenceSignificant }
      : {}),
    ...(record.subject === "signal_sampler" || record.subject === "reviewer"
      ? { subject: record.subject }
      : {}),
    ...(typeof record.convictionIsPlaceholder === "boolean"
      ? { convictionIsPlaceholder: record.convictionIsPlaceholder }
      : {}),
    instances: instances,
  };
}

/**
 * Read the most recent persisted reflection from the night review evidence.
 *
 * The reflection lives inside `night-review-evidence-<etDate>.json` under the settlement
 * entry — the file the night review already writes every night. Reading it back is what
 * turns a produced statistic into memory: without this, the loop closes and immediately
 * forgets.
 *
 * Synchronous by choice: it reads one small file, and the intraday execution path that
 * consumes it already performs synchronous sqlite ledger reads in the same block. There
 * is no second reason and no ordering claim here — an earlier version of this comment
 * justified the sync read with a timing-choreography theory that an experiment
 * disproved; the real breakage then was a strict receipt schema missing the field.
 *
 * The three states are deliberate. "No file" and "file without a reflection" both mean
 * `absent` — nothing has been scored yet — and must render as "no scored history".
 * A record that exists but fails validation is `malformed`: rendering it as a track
 * record would put an unvalidated number in front of the model.
 */
export function readLatestFinanceReflection(directory: string): LatestFinanceReflection {
  const absent: LatestFinanceReflection = Object.freeze({
    status: "absent",
    etDate: null,
    reflection: null,
    detail: null,
  });
  let names: readonly string[];
  try {
    names = readdirSync(directory);
  } catch {
    return absent;
  }
  const dates = names
    .filter((name) => /^night-review-evidence-\d{4}-\d{2}-\d{2}\.json$/u.test(name))
    .map((name) => name.slice("night-review-evidence-".length, -".json".length))
    .toSorted();
  const etDate = dates.at(-1);
  if (etDate === undefined) {
    return absent;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      readFileSync(join(directory, `night-review-evidence-${etDate}.json`), "utf8"),
    );
  } catch (error) {
    return Object.freeze({
      status: "malformed",
      etDate,
      reflection: null,
      detail: `evidence file unreadable: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  const entries = Array.isArray(parsed) ? parsed : [];
  const settlement = entries.find(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as { id?: unknown }).id === `finance-night:settlement:${etDate}`,
  ) as { text?: unknown } | undefined;
  if (settlement === undefined || typeof settlement.text !== "string") {
    return Object.freeze({
      status: "malformed",
      etDate,
      reflection: null,
      detail: "settlement entry missing from evidence file",
    });
  }
  let settlementBody: unknown;
  try {
    settlementBody = JSON.parse(settlement.text);
  } catch (error) {
    return Object.freeze({
      status: "malformed",
      etDate,
      reflection: null,
      detail: `settlement text is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  const raw =
    typeof settlementBody === "object" && settlementBody !== null
      ? (settlementBody as { reflection?: unknown }).reflection
      : undefined;
  if (raw === null || raw === undefined) {
    return absent;
  }
  const reflection = parseReflectionSummary(raw);
  if (reflection === null) {
    return Object.freeze({
      status: "malformed",
      etDate,
      reflection: null,
      detail: "reflection failed shape validation",
    });
  }
  return Object.freeze({ status: "present", etDate, reflection, detail: null });
}

/**
 * Render the latest reflection for a review prompt.
 *
 * Every state gets an honest sentence. The absent case says there is no scored history
 * and forbids assuming either accuracy or inaccuracy; the malformed case says the record
 * could not be read and that past accuracy is unknown. Neither ever becomes a number.
 */
export function renderFinanceTrackRecord(latest: LatestFinanceReflection): string {
  if (latest.status === "present") {
    return renderReflection(latest.reflection as ReflectionSummary);
  }
  if (latest.status === "absent") {
    return renderReflection(EMPTY_REFLECTION);
  }
  return (
    "Your track record: the latest reflection record could not be read" +
    (latest.detail === null ? "" : ` (${latest.detail})`) +
    ". Treat your past accuracy as unknown — neither good nor bad — and judge this " +
    "candidate on its own evidence."
  );
}
