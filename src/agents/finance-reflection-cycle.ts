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

import { readFinanceBarLedger } from "./finance-bar-ledger.js";
import { readFinanceIntradayDecisions } from "./finance-intraday-control-ledger.js";
import { backfillOutcomes, type ResearchSample } from "./finance-outcome-backfill.js";
import { buildReflection, type ReflectionSummary } from "./finance-reflection.js";

export type FinanceReflectionCycleResult = Readonly<{
  /** How many recorded decisions were considered. */
  considered: number;
  /** How many closed into a scored sample. */
  scored: number;
  /** Still inside their horizon; expected for recent decisions. */
  pending: number;
  /** Refused or non-directional; reported, not scored. */
  declined: number;
  reflection: ReflectionSummary;
  issues: readonly string[];
}>;

/**
 * Build a reflection from the most recent recorded intraday decisions.
 *
 * `limit` bounds how far back to look. It is a runaway guard, not a sample target: the
 * reflection reports how many samples it actually had.
 */
export async function buildFinanceReflectionCycle(params: {
  directory: string;
  asOf: string;
  limit?: number;
  horizonDays?: number;
  instrument?: string;
}): Promise<FinanceReflectionCycleResult> {
  const limit = params.limit ?? 200;
  const all = await readFinanceIntradayDecisions(params.directory, {});
  // Newest last; keep the most recent `limit` decisions.
  const decisions = all.length > limit ? all.slice(all.length - limit) : all;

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
    const asOf = typeof input.referencePriceAt === "string" ? input.referencePriceAt : "";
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
    ...(params.horizonDays === undefined ? {} : { defaultHorizonDays: params.horizonDays }),
    // Completed bars only: a reflection must never be scored against a live quote.
    seriesFor: async (instrument: string) => {
      const ledger = await readFinanceBarLedger(params.directory, { instrument });
      return ledger.bars
        .filter((bar) => typeof bar.close === "number" && Number.isFinite(bar.close))
        .map((bar) => ({ date: bar.date.slice(0, 10), close: bar.close }));
    },
  });

  const reflection = buildReflection(
    backfill.scored,
    params.instrument ? { instrument: params.instrument } : {},
  );

  return Object.freeze({
    considered: decisions.length,
    scored: backfill.scored.length,
    pending: backfill.pending.length,
    declined: backfill.declined.length,
    reflection,
    issues: Object.freeze([...issues, ...backfill.issues]),
  });
}
