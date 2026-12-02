/**
 * How an independent opinion is allowed to change the book.
 *
 * One rule for every second opinion (today the model-free nightly sampler; later any research
 * source with a scored record): **it earns influence only through its own measured record**.
 * Influence is zero until the source's directional hit rate is better than a coin flip at the
 * one-sided 95% Wilson bound on at least MIN_RELIABILITY_SAMPLES scored calls, and grows with
 * that bound. Unproven, an opinion is recorded and changes nothing.
 *
 * Earned influence acts in two places, both bounded:
 *  - sizing (tiltTargetsByOpinion): a proven opinion that agrees with a position adds to it, one
 *    that disagrees trims it, by at most MAX_TILT / MIN_TILT, renormalised inside the same long
 *    and short gross. It resizes positions the strategy already holds; it never originates one
 *    and never adds leverage. This is how "buy more of a name the evidence still backs after a
 *    fall" happens without a hard-coded buy-the-dip rule, which loses on this universe.
 *  - timing (arbitrateEntry): a proven, strong disagreement makes an entry wait a cycle, at most
 *    MAX_CONSECUTIVE_DEFERRALS times. Exits and covers never wait.
 */
import { TERMINAL_Z, effectiveOutcomeRecord, wilsonBound } from "./finance-confidence-bounds.js";

export const MIN_RELIABILITY_SAMPLES = 20;
export const MAX_CONSECUTIVE_DEFERRALS = 2;
/**
 * Disagreement strength (influence x conviction) at or above which an entry waits a cycle.
 * Calibrated to the sampler's scale (fused convictions ~0.2-0.5): a source proven at ~70% over
 * 100 calls has influence ~0.24, so it makes an entry wait only when it speaks at >= ~0.42.
 */
export const DEFER_STRENGTH = 0.1;
/** Sizing slope: strength 0.1 moves a position by 20% before renormalisation. */
export const TILT_SLOPE = 2;
export const MIN_TILT = 0.5;
export const MAX_TILT = 1.5;
/** A reading older than this says nothing about today. */
export const MAX_OPINION_AGE_MS = 4 * 24 * 60 * 60 * 1000;

export type SecondOpinion = Readonly<{
  direction: "buy" | "sell" | "none";
  /** Intensity in [0, 1] as produced by signal fusion. */
  conviction: number;
  asOf: string;
}>;

export type OpinionReliability = Readonly<{
  scored: number;
  correct: number;
  /**
   * Independent-equivalent record (overlapping 7-day windows, correlated ETFs). When present the
   * bound is taken on these, not on the raw counts, which overstate the evidence several-fold.
   */
  effectiveScored?: number;
  effectiveCorrect?: number;
}>;

export function opinionInfluence(reliability: OpinionReliability): number {
  if (reliability.scored < MIN_RELIABILITY_SAMPLES) {
    return 0;
  }
  const bound =
    reliability.effectiveScored !== undefined && reliability.effectiveCorrect !== undefined
      ? wilsonBound(reliability.effectiveCorrect, reliability.effectiveScored, TERMINAL_Z)
      : wilsonBound(reliability.correct, reliability.scored, TERMINAL_Z);
  return bound === null ? 0 : Math.max(0, Math.min(1, (bound.lower - 0.5) / 0.5));
}

function clampUnit(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

/** The opinion if it is directional and fresh enough to be about today, else undefined. */
function usableOpinion(
  opinion: SecondOpinion | undefined,
  asOf: string,
): SecondOpinion | undefined {
  if (opinion === undefined || opinion.direction === "none") {
    return undefined;
  }
  const ageMs = Date.parse(asOf) - Date.parse(opinion.asOf);
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= MAX_OPINION_AGE_MS ? opinion : undefined;
}

export type OpinionTilt = Readonly<{
  influence: number;
  /** New weights for the instruments that were considered; absent instruments are unchanged. */
  weights: ReadonlyMap<string, number>;
  changes: readonly Readonly<{ instrument: string; multiplier: number; reason: string }>[];
}>;

export function tiltTargetsByOpinion(params: {
  targets: readonly { instrument: string; weight: number }[];
  opinions: ReadonlyMap<string, SecondOpinion>;
  reliability: OpinionReliability;
  asOf: string;
  /** Instruments that are not opinion trades (an index hedge, a blocked name). */
  exclude?: ReadonlySet<string>;
}): OpinionTilt {
  const influence = opinionInfluence(params.reliability);
  if (influence === 0) {
    return { influence, weights: new Map(), changes: [] };
  }
  const record = `${params.reliability.correct}/${params.reliability.scored} scored`;
  const rows: { instrument: string; before: number; raw: number; note: string | null }[] = [];
  let longBefore = 0;
  let longAfter = 0;
  let shortBefore = 0;
  let shortAfter = 0;
  for (const target of params.targets) {
    if (target.weight === 0 || params.exclude?.has(target.instrument)) {
      continue;
    }
    const side = target.weight > 0 ? "buy" : "sell";
    const opinion = usableOpinion(
      params.opinions.get(target.instrument.toUpperCase()),
      params.asOf,
    );
    let multiplier = 1;
    let note: string | null = null;
    if (opinion !== undefined) {
      const strength = influence * clampUnit(opinion.conviction);
      const agrees = opinion.direction === side;
      multiplier = agrees
        ? Math.min(MAX_TILT, 1 + TILT_SLOPE * strength)
        : Math.max(MIN_TILT, 1 - TILT_SLOPE * strength);
      note =
        `proven second opinion (${record}, influence ${influence.toFixed(2)}) ` +
        `${agrees ? "agrees" : "disagrees"} at conviction ${clampUnit(opinion.conviction).toFixed(2)}`;
    }
    const raw = target.weight * multiplier;
    if (target.weight > 0) {
      longBefore += target.weight;
      longAfter += raw;
    } else {
      shortBefore -= target.weight;
      shortAfter -= raw;
    }
    rows.push({ instrument: target.instrument, before: target.weight, raw, note });
  }
  const longScale = longAfter > 0 ? longBefore / longAfter : 1;
  const shortScale = shortAfter > 0 ? shortBefore / shortAfter : 1;
  const weights = new Map<string, number>();
  const changes: { instrument: string; multiplier: number; reason: string }[] = [];
  for (const row of rows) {
    const weight = row.raw * (row.before > 0 ? longScale : shortScale);
    weights.set(row.instrument, weight);
    const effective = weight / row.before;
    if (row.note !== null && Math.abs(effective - 1) > 0.005) {
      changes.push({
        instrument: row.instrument,
        multiplier: effective,
        reason: `${row.note}; position sized ${(effective * 100).toFixed(0)}% of the trend weight`,
      });
    }
  }
  return { influence, weights, changes };
}

export type EntryArbitration = Readonly<{
  /** 0 when the entry waits this cycle, otherwise 1 (sizing is done by the target tilt). */
  multiplier: number;
  defer: boolean;
  influence: number;
  verdict:
    | "not_an_entry"
    | "no_opinion"
    | "agrees"
    | "unproven_disagreement"
    | "deferred"
    | "proceeds";
  reason: string;
}>;

export function arbitrateEntry(params: {
  action: "buy" | "sell" | "none";
  positionEffect?: "open" | "close";
  opinion: SecondOpinion | undefined;
  reliability: OpinionReliability;
  priorConsecutiveDeferrals: number;
  asOf: string;
}): EntryArbitration {
  const influence = opinionInfluence(params.reliability);
  const record = `${params.reliability.correct}/${params.reliability.scored} scored`;
  const keep = (verdict: EntryArbitration["verdict"], reason: string): EntryArbitration =>
    Object.freeze({ multiplier: 1, defer: false, influence, verdict, reason });
  const entrySide =
    params.action === "buy" && params.positionEffect !== "close"
      ? "buy"
      : params.action === "sell" && params.positionEffect === "open"
        ? "sell"
        : null;
  if (entrySide === null) {
    return keep("not_an_entry", "exits, covers and holds never wait on a second opinion");
  }
  const opinion = usableOpinion(params.opinion, params.asOf);
  if (opinion === undefined) {
    return keep("no_opinion", "no fresh directional second opinion for this instrument");
  }
  if (opinion.direction === entrySide) {
    return keep("agrees", "second opinion agrees with the entry");
  }
  const conviction = clampUnit(opinion.conviction);
  if (influence === 0) {
    return keep(
      "unproven_disagreement",
      `second opinion says ${opinion.direction} against a ${entrySide} entry (conviction ${conviction.toFixed(2)}) ` +
        `but has not earned influence (${record}; needs >= ${MIN_RELIABILITY_SAMPLES} with a 95% lower ` +
        "hit-rate bound above 50%); entry kept in full",
    );
  }
  const strength = influence * conviction;
  if (strength >= DEFER_STRENGTH && params.priorConsecutiveDeferrals < MAX_CONSECUTIVE_DEFERRALS) {
    return Object.freeze({
      multiplier: 0,
      defer: true,
      influence,
      verdict: "deferred",
      reason:
        `proven second opinion (${record}, influence ${influence.toFixed(2)}) says ${opinion.direction} ` +
        `against a ${entrySide} entry at conviction ${conviction.toFixed(2)}; entry waits a cycle ` +
        `(${params.priorConsecutiveDeferrals + 1}/${MAX_CONSECUTIVE_DEFERRALS})`,
    });
  }
  return keep(
    "proceeds",
    strength >= DEFER_STRENGTH
      ? `already waited ${params.priorConsecutiveDeferrals} cycles; entering at the tilted size`
      : `disagreement (strength ${strength.toFixed(2)}) is below the wait threshold; size set by the tilt`,
  );
}

/** Latest directional reading per instrument from the nightly sampler file. */
export function latestOpinions(lines: readonly string[]): Map<string, SecondOpinion> {
  const latest = new Map<string, SecondOpinion>();
  for (const line of lines) {
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      const instrument =
        typeof row.instrument === "string" ? row.instrument.trim().toUpperCase() : "";
      const direction = row.direction;
      const asOf = typeof row.asOf === "string" ? row.asOf : "";
      if (
        !instrument ||
        !asOf ||
        (direction !== "buy" && direction !== "sell" && direction !== "none")
      ) {
        continue;
      }
      const prior = latest.get(instrument);
      if (prior === undefined || Date.parse(prior.asOf) <= Date.parse(asOf)) {
        latest.set(instrument, {
          direction,
          conviction: typeof row.conviction === "number" ? row.conviction : 0,
          asOf,
        });
      }
    } catch {
      // An unreadable line is not an opinion.
    }
  }
  return latest;
}

/** Sampler record from the scored file: only settled directional calls count. */
export function opinionReliability(lines: readonly string[]): OpinionReliability {
  let scored = 0;
  let correct = 0;
  const dated: {
    asOf: string;
    outcome: 0 | 1;
    outcomeBasis?: "excess_vs_benchmark" | "absolute";
  }[] = [];
  for (const line of lines) {
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (row.outcome === 0 || row.outcome === 1) {
        scored += 1;
        correct += row.outcome;
        if (typeof row.asOf === "string") {
          dated.push({
            asOf: row.asOf,
            outcome: row.outcome,
            ...(row.outcomeBasis === "excess_vs_benchmark" || row.outcomeBasis === "absolute"
              ? { outcomeBasis: row.outcomeBasis }
              : {}),
          });
        }
      }
    } catch {
      // skipped
    }
  }
  if (dated.length !== scored || scored === 0) {
    return { scored, correct };
  }
  const record = effectiveOutcomeRecord(dated);
  return {
    scored,
    correct,
    effectiveScored: record.effective,
    effectiveCorrect: record.effectiveCorrect,
  };
}
