/**
 * Turn past forecast claims and their directional outcomes into something a model can be shown.
 *
 * The design rule here is the whole point, so it is worth stating plainly:
 * this reports facts, it does not issue corrections.
 *
 * Telling a model "you have been overconfident, lower your number" would work
 * mechanically - it would lower the number - without making the model any more
 * accurate. The score would improve while the judgement stayed as bad as it was,
 * which is worse than no loop at all because it looks like learning.
 *
 * So the prompt gets what actually happened: how often the calls were right,
 * what was claimed versus what was delivered, and a few concrete instances.
 * Adjusting to that is the model's job. If it cannot, no amount of instruction
 * will make it calibrated.
 *
 * With no history it says so. An empty record is not a good record, and a
 * reflection that invented a baseline would be one more confident-sounding
 * number with nothing behind it.
 */

import {
  DISPLAY_Z,
  convictionToProbability,
  effectiveOutcomeRecord,
  wilsonBound,
} from "./finance-confidence-bounds.js";

/** Below this many scored calls the record is shown, but explicitly not as a conclusion. */
const MIN_CONCLUSIVE_SAMPLES = 30;

export type ScoredSample = Readonly<{
  instrument: string;
  asOf: string;
  direction: "buy" | "sell";
  conviction: number;
  /** 1 if the forecast direction was right, 0 if not. This is not a trade P&L result. */
  outcome: 0 | 1;
  /** Percentage move over the horizon, signed. */
  movePct: number;
  /**
   * What `outcome` was judged on. `excess_vs_benchmark`: the call's signed move minus the
   * benchmark's (SPY) over the same bars, so a rising market does not make every buy "right".
   * `absolute`: the raw signed move (the benchmark itself, and records filed before 2026-11-24).
   */
  outcomeBasis?: "excess_vs_benchmark" | "absolute";
  /** Signed move in excess of the benchmark, percent; present on excess-basis rows. */
  excessMovePct?: number;
  benchmark?: string;
}>;

/**
 * Whose calls these are. `signal_sampler` = the model-free nightly sampler (chart structure fused
 * with macro/news); `reviewer` = decisions a model reviewer actually approved. A model must never
 * be told the sampler's record is its own: it would "correct" itself for calls it never made.
 */
export type ReflectionSubject = "signal_sampler" | "reviewer";

export type ReflectionSummary = Readonly<{
  scope: "forecast_directional_accuracy_only";
  subject?: ReflectionSubject;
  /** True when every call carried the same fixed conviction: no probability was claimed. */
  convictionIsPlaceholder?: boolean;
  instrument: string | null;
  samples: number;
  hitRate: number | null;
  meanClaimed: number | null;
  /**
   * Mean claimed probability of being right (conviction mapped 0 -> 0.5, 1 -> 1). Brier and
   * the overconfidence gap are computed on this, not on the raw conviction intensity.
   */
  meanClaimedProbability?: number | null;
  /** Two-sided 95% Wilson interval on the hit rate. */
  hitRateLow?: number | null;
  hitRateHigh?: number | null;
  brier: number | null;
  /** Positive means it claimed more confidence than it delivered. */
  overconfidenceGap: number | null;
  /** True only when the claimed probability lies outside the hit-rate interval. */
  overconfidenceSignificant?: boolean;
  /** A few concrete past calls, most recent last. */
  instances: readonly string[];
}>;

function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
}

export function buildReflection(
  scored: readonly ScoredSample[],
  options: {
    instrument?: string;
    instanceLimit?: number;
    subject?: ReflectionSubject;
    /** The caller stored a fixed conviction, not a claim (the intraday ledger stores 1). */
    convictionIsPlaceholder?: boolean;
  } = {},
): ReflectionSummary {
  const instrument = options.instrument?.toUpperCase();
  const limit = options.instanceLimit ?? 5;
  const pool = instrument
    ? scored.filter((sample) => sample.instrument.toUpperCase() === instrument)
    : scored;

  if (pool.length === 0) {
    return {
      scope: "forecast_directional_accuracy_only",
      instrument: instrument ?? null,
      samples: 0,
      hitRate: null,
      meanClaimed: null,
      meanClaimedProbability: null,
      hitRateLow: null,
      hitRateHigh: null,
      brier: null,
      overconfidenceGap: null,
      overconfidenceSignificant: false,
      instances: [],
    };
  }

  const outcomes = pool.map((sample) => sample.outcome);
  const claimed = pool.map((sample) => sample.conviction);
  const hitRate = mean(outcomes);
  const meanClaimed = mean(claimed);
  // A fixed conviction (the intraday path stores 1 for every call) is a placeholder, not a
  // claim. Scoring it would report "overconfident by 1 - hitRate" forever, so no calibration
  // number is derived from it; the hit rate and its interval still stand.
  const convictionIsPlaceholder = options.convictionIsPlaceholder === true;
  const probabilities = pool.map((sample) => convictionToProbability(sample.conviction));
  const meanClaimedProbability = convictionIsPlaceholder ? null : mean(probabilities);
  const brier = convictionIsPlaceholder
    ? null
    : mean(pool.map((sample, index) => (probabilities[index] - sample.outcome) ** 2));
  // The range shown is taken on the independent-equivalent record: one night's calls on
  // correlated ETFs, scored over overlapping weeks, are not that many separate pieces of evidence.
  const record = effectiveOutcomeRecord(pool);
  const interval = wilsonBound(record.effectiveCorrect, record.effective, DISPLAY_Z);
  const overconfidenceGap =
    hitRate === null || meanClaimedProbability === null ? null : meanClaimedProbability - hitRate;
  const overconfidenceSignificant =
    interval !== null &&
    meanClaimedProbability !== null &&
    (meanClaimedProbability > interval.upper || meanClaimedProbability < interval.lower);

  const instances = pool
    .slice(-limit)
    .map(
      (sample) =>
        sample.asOf.slice(0, 10) +
        " claimed " +
        sample.conviction.toFixed(2) +
        " " +
        sample.direction +
        ", price moved " +
        (sample.movePct >= 0 ? "+" : "") +
        sample.movePct.toFixed(2) +
        "%" +
        " -> " +
        (sample.outcome === 1 ? "right" : "wrong"),
    );

  return {
    scope: "forecast_directional_accuracy_only",
    ...(options.subject === undefined ? {} : { subject: options.subject }),
    convictionIsPlaceholder,
    instrument: instrument ?? null,
    samples: pool.length,
    hitRate,
    meanClaimed,
    meanClaimedProbability,
    hitRateLow: interval?.lower ?? null,
    hitRateHigh: interval?.upper ?? null,
    brier,
    overconfidenceGap,
    overconfidenceSignificant,
    instances,
  };
}

/**
 * Render a reflection for a prompt. States what happened and stops there.
 */
export function renderReflection(summary: ReflectionSummary): string {
  if (summary.samples === 0) {
    const scope = summary.instrument ? " for " + summary.instrument : "";
    return (
      "Your track record" +
      scope +
      ": no scored history yet. " +
      "There is no evidence about how accurate you have been, so do not assume " +
      "either accuracy or inaccuracy - judge this one on its own evidence."
    );
  }

  const lines: string[] = [];
  lines.push(
    "Scope: forecast direction accuracy only; these scores do not measure executed or net trading P&L.",
  );
  const scope = summary.instrument ? " on " + summary.instrument : " across the pool";
  if (summary.subject === "signal_sampler") {
    lines.push(
      "Track record of the system's model-free signal sampler (chart structure fused with " +
        "macro/news)" +
        scope +
        " over " +
        summary.samples +
        " scored calls. These are NOT your own calls: use them as a base rate for those " +
        "signals, never as a reason to adjust your own confidence.",
    );
  } else {
    lines.push("Your track record" + scope + " over " + summary.samples + " scored calls:");
  }
  if (summary.hitRate !== null) {
    const interval =
      summary.hitRateLow !== undefined &&
      summary.hitRateLow !== null &&
      summary.hitRateHigh !== undefined &&
      summary.hitRateHigh !== null
        ? { lower: summary.hitRateLow, upper: summary.hitRateHigh }
        : wilsonBound(Math.round(summary.hitRate * summary.samples), summary.samples, DISPLAY_Z);
    lines.push(
      "- calls that were right: " +
        (summary.hitRate * 100).toFixed(1) +
        "%" +
        (interval
          ? " (95% range " +
            (interval.lower * 100).toFixed(0) +
            "%-" +
            (interval.upper * 100).toFixed(0) +
            "%)"
          : ""),
    );
    if (summary.samples < MIN_CONCLUSIVE_SAMPLES) {
      lines.push(
        "- only " +
          summary.samples +
          " scored calls: the range above is too wide to support any adjustment; " +
          "treat it as no evidence either way",
      );
    }
  }
  if (summary.meanClaimed !== null) {
    lines.push("- average conviction you claimed: " + summary.meanClaimed.toFixed(3));
  }
  if (summary.meanClaimedProbability !== undefined && summary.meanClaimedProbability !== null) {
    lines.push(
      "- that conviction implies being right " +
        (summary.meanClaimedProbability * 100).toFixed(1) +
        "% of the time",
    );
  }
  if (summary.brier !== null) {
    lines.push(
      "- Brier score: " +
        summary.brier.toFixed(3) +
        " (0.25 is what always saying 50/50 would score; lower is better)",
    );
  }
  if (
    summary.subject !== "signal_sampler" &&
    summary.overconfidenceGap !== null &&
    summary.overconfidenceGap > 0.05 &&
    summary.overconfidenceSignificant !== false &&
    summary.samples >= MIN_CONCLUSIVE_SAMPLES
  ) {
    lines.push(
      "- you claimed more confidence than you delivered by " +
        summary.overconfidenceGap.toFixed(3) +
        ". Treat that as a fact about the past, not as an instruction to adjust " +
        "this number; judge this case on its own evidence.",
    );
  }
  if (summary.instances.length > 0) {
    lines.push("- examples:");
    for (const instance of summary.instances) {
      lines.push("  " + instance);
    }
  }
  return lines.join("\n");
}
