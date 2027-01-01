/**
 * Mine falsifiable open questions from our own scored trade outcomes.
 *
 * This is the second research source: not "what is happening in the world", but "what keeps
 * showing up in our own book and scored history". It is deterministic and zero-token.
 *
 * Advanced-statistics discipline (2026-12-31 audit): scored outcomes are 30-day forward
 * returns captured on overlapping daily asOf dates. Treating 127 rows as 127 independent
 * observations inflates t-statistics and FDR significance by ~sqrt(rows / independent periods).
 * This module therefore collapses rows into NON-OVERLAPPING horizon blocks FIRST, and only
 * then applies BH-FDR and a chronological holdout. When the history contains too few
 * independent blocks to support inference, it emits no clues and says so explicitly —
 * refusing to speak is preferable to manufacturing significance from repeated readings of
 * the same market move.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_OUTCOME_HORIZON_DAYS } from "./finance-outcome-backfill.js";
import { adjustPValues, fDistributionUpperTailP } from "./quant-math-foundations.js";

export const FINANCE_SELF_CLUES_SCHEMA = "lcx_finance_self_clues_v1" as const;
export const FINANCE_SELF_CLUES_BOUNDARY = "opportunity_candidates_not_orders" as const;
export const FINANCE_SELF_CLUES_ARTIFACT = "finance-self-clues-latest.json" as const;

const MAX_CLUES = 6;
const MAX_LINES = 2_000;
const HIGH_WIN_RATE = 0.75;
const LOW_WIN_RATE = 0.25;
const MATERIAL_EXCESS_PCT = 1.5;
const FDR_ALPHA = 0.05;
const HOLDOUT_FRACTION = 0.3;
const MIN_IN_SAMPLE_BLOCKS = 3;
const MIN_HOLDOUT_BLOCKS = 2;
const MIN_HOLDOUT_EXCESS_PCT = 0.25;
const MAX_AGE_HOURS = 36;
const MS_PER_DAY = 86_400_000;

export type FinanceSelfClue = Readonly<{
  /** Date-independent so an append-only alpha lifecycle can track retirement/reinstatement. */
  id: string;
  label: string;
  evidence: readonly string[];
  /** Hash of the evidence strings; a different hash proves fresh evidence on reinstatement. */
  evidenceSha256: string;
  holdout: Readonly<{ blocks: number; meanExcessPct: number; agrees: boolean }>;
  falsifier: string;
  nextCheck: string;
}>;

export type FinanceSelfClues = Readonly<{
  schemaVersion: typeof FINANCE_SELF_CLUES_SCHEMA;
  boundary: typeof FINANCE_SELF_CLUES_BOUNDARY;
  executionAuthority: "none";
  asOf: string;
  sampleSize: number;
  instruments: number;
  horizonDays: number;
  independentBlocks: number;
  /** Actual policy used for this run, so threshold changes are self-describing, not hidden law. */
  parameters: Readonly<{
    fdrAlpha: number;
    materialExcessPct: number;
    highWinRate: number;
    lowWinRate: number;
    minInSampleBlocks: number;
    minHoldoutBlocks: number;
    holdoutFraction: number;
    holdoutMinExcessPct: number;
    maxClues: number;
  }>;
  journalContext: Readonly<{ filled: number; refused: number }>;
  multipleTesting: Readonly<{
    method: "benjamini_hochberg";
    alpha: number;
    instrumentsTested: number;
    rawSignificant: number;
    adjustedSignificant: number;
    unit: "non_overlapping_horizon_blocks";
  }>;
  validation: Readonly<{
    method: "non_overlapping_horizon_holdout";
    horizonDays: number;
    independentBlocks: number;
    inSampleBlocks: number;
    holdoutBlocks: number;
    holdoutSurvivors: number;
    reason?: "insufficient_independent_blocks";
  }>;
  clues: readonly FinanceSelfClue[];
  note?: string;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonl(file: string, maxLines: number): Record<string, unknown>[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const lines = raw.split("\n").filter((line) => line.trim().length > 0);
  const result: Record<string, unknown>[] = [];
  for (const line of lines.slice(-maxLines)) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed)) {
        result.push(parsed);
      }
    } catch {
      // One malformed append must not hide the rest of the history.
    }
  }
  return result;
}

function shortDate(value: string): string {
  return value.slice(0, 10);
}

/** Pure kernel: overlapping scored rows -> independent horizon blocks -> FDR -> holdout. */
export function mineSelfClues(params: {
  scored: readonly Record<string, unknown>[];
  journal: readonly Record<string, unknown>[];
  asOf: string;
  /** Non-overlap block length; defaults to the scoring producer's declared horizon, never a local guess. */
  horizonDays?: number;
  /** Optional policy overrides; defaults are the module's declared constants, not hidden law. */
  thresholds?: Readonly<{
    fdrAlpha?: number;
    materialExcessPct?: number;
    highWinRate?: number;
    lowWinRate?: number;
    minInSampleBlocks?: number;
    minHoldoutBlocks?: number;
    holdoutFraction?: number;
    holdoutMinExcessPct?: number;
    maxClues?: number;
  }>;
}): FinanceSelfClues {
  const horizonDays = params.horizonDays ?? DEFAULT_OUTCOME_HORIZON_DAYS;
  const policy = {
    fdrAlpha: params.thresholds?.fdrAlpha ?? FDR_ALPHA,
    materialExcessPct: params.thresholds?.materialExcessPct ?? MATERIAL_EXCESS_PCT,
    highWinRate: params.thresholds?.highWinRate ?? HIGH_WIN_RATE,
    lowWinRate: params.thresholds?.lowWinRate ?? LOW_WIN_RATE,
    minInSampleBlocks: params.thresholds?.minInSampleBlocks ?? MIN_IN_SAMPLE_BLOCKS,
    minHoldoutBlocks: params.thresholds?.minHoldoutBlocks ?? MIN_HOLDOUT_BLOCKS,
    holdoutFraction: params.thresholds?.holdoutFraction ?? HOLDOUT_FRACTION,
    holdoutMinExcessPct: params.thresholds?.holdoutMinExcessPct ?? MIN_HOLDOUT_EXCESS_PCT,
    maxClues: params.thresholds?.maxClues ?? MAX_CLUES,
  };
  const filled = params.journal.filter((row) => row.status === "filled").length;
  const refused = params.journal.filter((row) => row.status === "refused").length;
  const empty = (reason: "insufficient_independent_blocks", blocks: number): FinanceSelfClues => ({
    schemaVersion: FINANCE_SELF_CLUES_SCHEMA,
    boundary: FINANCE_SELF_CLUES_BOUNDARY,
    executionAuthority: "none",
    asOf: params.asOf,
    sampleSize: params.scored.length,
    instruments: 0,
    horizonDays,
    independentBlocks: blocks,
    parameters: policy,
    journalContext: { filled, refused },
    multipleTesting: {
      method: "benjamini_hochberg",
      alpha: policy.fdrAlpha,
      instrumentsTested: 0,
      rawSignificant: 0,
      adjustedSignificant: 0,
      unit: "non_overlapping_horizon_blocks",
    },
    validation: {
      method: "non_overlapping_horizon_holdout",
      horizonDays,
      independentBlocks: blocks,
      inSampleBlocks: 0,
      holdoutBlocks: 0,
      holdoutSurvivors: 0,
      reason,
    },
    clues: [],
    note: "overlapping scored rows collapsed into non-overlapping horizon blocks; too few independent blocks for inference",
  });

  const dated = params.scored
    .map((row) => ({
      instrument: typeof row.instrument === "string" ? row.instrument.trim() : "",
      date: typeof row.asOf === "string" ? shortDate(row.asOf) : "",
      excess: row.excessMovePct,
      outcome: row.outcome,
    }))
    .filter((row) => row.instrument.length > 0 && /^\d{4}-\d{2}-\d{2}$/u.test(row.date));
  if (dated.length === 0 || !(horizonDays > 0) || !Number.isFinite(horizonDays)) {
    return empty("insufficient_independent_blocks", 0);
  }
  const dates = [...new Set(dated.map((row) => row.date))].toSorted();
  const originMs = Date.parse(`${dates[0]}T00:00:00.000Z`);
  const blockIndexOf = (date: string): number =>
    Math.floor((Date.parse(`${date}T00:00:00.000Z`) - originMs) / (horizonDays * MS_PER_DAY));
  const blockIndices = [...new Set(dates.map(blockIndexOf))].toSorted((a, b) => a - b);
  const holdoutCount = Math.max(1, Math.ceil(blockIndices.length * policy.holdoutFraction));
  const inSampleBlocks = Math.max(0, blockIndices.length - holdoutCount);
  const holdoutBlockSet = new Set(blockIndices.slice(inSampleBlocks));

  const byInstrument = new Map<
    string,
    { inSample: { mean: number; wins: number; rows: number }[]; holdout: number[]; rows: number }
  >();
  for (const row of dated) {
    const entry = byInstrument.get(row.instrument) ?? { inSample: [], holdout: [], rows: 0 };
    entry.rows += 1;
    byInstrument.set(row.instrument, entry);
  }
  // One observation per (instrument, non-overlapping horizon block).
  const bucket = new Map<string, { sum: number; n: number; wins: number }>();
  for (const row of dated) {
    if (typeof row.excess !== "number" || !Number.isFinite(row.excess)) {
      continue;
    }
    const key = `${row.instrument}|${blockIndexOf(row.date)}`;
    const cell = bucket.get(key) ?? { sum: 0, n: 0, wins: 0 };
    cell.sum += row.excess;
    cell.n += 1;
    if (row.outcome === 1) {
      cell.wins += 1;
    }
    bucket.set(key, cell);
  }
  for (const [key, cell] of bucket) {
    const separator = key.lastIndexOf("|");
    const instrument = key.slice(0, separator);
    const block = Number(key.slice(separator + 1));
    const entry = byInstrument.get(instrument);
    if (!entry) {
      continue;
    }
    if (holdoutBlockSet.has(block)) {
      entry.holdout.push(cell.sum / cell.n);
    } else {
      entry.inSample.push({ mean: cell.sum / cell.n, wins: cell.wins, rows: cell.n });
    }
  }

  if (blockIndices.length < policy.minInSampleBlocks + policy.minHoldoutBlocks) {
    return empty("insufficient_independent_blocks", blockIndices.length);
  }

  const eligible = [...byInstrument.entries()]
    .map(([instrument, entry]) => {
      const values = entry.inSample.map((block) => block.mean);
      const n = values.length;
      const avgExcess = n > 0 ? values.reduce((sum, value) => sum + value, 0) / n : 0;
      const variance =
        n > 1 ? values.reduce((sum, value) => sum + (value - avgExcess) ** 2, 0) / (n - 1) : 0;
      const se = n > 1 ? Math.sqrt(variance / n) : Number.NaN;
      const tStat = Number.isFinite(se) && se > 0 ? avgExcess / se : 0;
      const winRate =
        entry.inSample.reduce((sum, block) => sum + block.wins, 0) /
        Math.max(
          1,
          entry.inSample.reduce((sum, block) => sum + block.rows, 0),
        );
      const pValue = n > 2 ? fDistributionUpperTailP(tStat * tStat, 1, n - 1) : 1;
      return { instrument, entry, n, avgExcess, winRate, tStat, pValue };
    })
    .filter((item) => item.n >= policy.minInSampleBlocks)
    .toSorted((left, right) => left.instrument.localeCompare(right.instrument));
  const correction =
    eligible.length > 0
      ? adjustPValues({
          pValues: eligible.map((item) => item.pValue),
          method: "benjamini_hochberg",
          alpha: policy.fdrAlpha,
        })
      : undefined;
  const candidates = eligible
    .map((item, index) => {
      const holdoutValues = item.entry.holdout;
      const meanExcessPct =
        holdoutValues.length > 0
          ? holdoutValues.reduce((sum, value) => sum + value, 0) / holdoutValues.length
          : 0;
      return {
        ...item,
        fdrQ: correction?.adjusted[index] ?? 1,
        fdrRejected: correction?.rejected[index] ?? false,
        holdout: {
          blocks: holdoutValues.length,
          meanExcessPct,
          agrees:
            holdoutValues.length >= policy.minHoldoutBlocks &&
            Math.sign(meanExcessPct) === Math.sign(item.avgExcess) &&
            Math.abs(meanExcessPct) >= policy.holdoutMinExcessPct,
        },
      };
    })
    .filter(
      (item) =>
        item.fdrRejected &&
        item.holdout.agrees &&
        (item.winRate >= policy.highWinRate ||
          item.winRate <= policy.lowWinRate ||
          Math.abs(item.avgExcess) >= policy.materialExcessPct),
    )
    .toSorted((left, right) => Math.abs(right.avgExcess) - Math.abs(left.avgExcess))
    .slice(0, policy.maxClues);

  const window = `${dates[0]}..${dates.at(-1) ?? dates[0]}`;
  const clues: FinanceSelfClue[] = candidates.map(
    ({ instrument, n, avgExcess, winRate, tStat, fdrQ, holdout }) => {
      const pct = `${avgExcess >= 0 ? "+" : ""}${avgExcess.toFixed(3)}%`;
      const holdoutPct = `${holdout.meanExcessPct >= 0 ? "+" : ""}${holdout.meanExcessPct.toFixed(3)}%`;
      const evidence = [
        `Independent non-overlapping ${horizonDays}-day blocks in-sample: ${n}; block-mean excess ${pct}, win share ${(winRate * 100).toFixed(0)}%.`,
        `Block-level two-sided t=${tStat.toFixed(2)}, BH-FDR q=${fdrQ.toFixed(4)} across ${eligible.length} eligible instruments (alpha=${policy.fdrAlpha}).`,
        `Untouched chronological holdout (${holdout.blocks} independent blocks, ${window}): mean excess ${holdoutPct}.`,
        `Source research-scored.jsonl (${params.scored.length} overlapping rows collapsed into ${blockIndices.length} independent blocks).`,
      ];
      return {
        id: `self:${instrument}`,
        label:
          `Own scored outcomes for ${instrument}: independent block-mean excess ${pct} ` +
          `(n=${n} blocks, BH-FDR q=${fdrQ.toFixed(4)}, holdout ${holdoutPct}); ` +
          `explain this skew before generalising it`,
        evidence,
        evidenceSha256: createHash("sha256").update(evidence.join("\n")).digest("hex"),
        holdout,
        falsifier:
          "A handful of independent blocks, benchmark choice, scoring horizon, or a single regime " +
          "can produce this skew with no predictive edge; published predictors decay ~26% out of " +
          "sample and ~58% post-publication (McLean & Pontiff 2016), so out-of-sample or " +
          "attribution evidence that contradicts it kills the clue.",
        nextCheck:
          "Cross-check against finance-reflection and active rule attribution, then verify on " +
          "local bar-ledger data with lcx-backtest-lab (zero model calls, full statistical " +
          "verdicts) before treating it as a hypothesis.",
      };
    },
  );

  return {
    schemaVersion: FINANCE_SELF_CLUES_SCHEMA,
    boundary: FINANCE_SELF_CLUES_BOUNDARY,
    executionAuthority: "none",
    asOf: params.asOf,
    sampleSize: params.scored.length,
    instruments: byInstrument.size,
    horizonDays,
    independentBlocks: blockIndices.length,
    parameters: policy,
    journalContext: { filled, refused },
    multipleTesting: {
      method: "benjamini_hochberg",
      alpha: policy.fdrAlpha,
      instrumentsTested: eligible.length,
      rawSignificant: correction?.rawSignificant ?? 0,
      adjustedSignificant: correction?.adjustedSignificant ?? 0,
      unit: "non_overlapping_horizon_blocks",
    },
    validation: {
      method: "non_overlapping_horizon_holdout",
      horizonDays,
      independentBlocks: blockIndices.length,
      inSampleBlocks,
      holdoutBlocks: blockIndices.length - inSampleBlocks,
      holdoutSurvivors: candidates.length,
    },
    clues,
  };
}

/** Read both ledgers and produce the artifact; pure read over existing files. */
export function buildSelfClues(
  directory: string,
  at = new Date(),
  horizonDays?: number,
): FinanceSelfClues {
  return mineSelfClues({
    scored: readJsonl(path.join(directory, "research-scored.jsonl"), MAX_LINES),
    journal: readJsonl(path.join(directory, "trade-journal.jsonl"), MAX_LINES),
    asOf: at.toISOString(),
    ...(horizonDays === undefined ? {} : { horizonDays }),
  });
}

export function writeSelfClues(directory: string, clues: FinanceSelfClues): string {
  const file = path.join(directory, FINANCE_SELF_CLUES_ARTIFACT);
  fs.writeFileSync(file, `${JSON.stringify(clues, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/** Read the single persisted artifact, enforcing one freshness rule for every consumer. */
export function readSelfClues(params: {
  directory: string;
  at: string;
  maxAgeHours?: number;
}): FinanceSelfClues | undefined {
  const file = path.join(params.directory, FINANCE_SELF_CLUES_ARTIFACT);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  if (
    !isRecord(parsed) ||
    parsed.schemaVersion !== FINANCE_SELF_CLUES_SCHEMA ||
    parsed.boundary !== FINANCE_SELF_CLUES_BOUNDARY ||
    parsed.executionAuthority !== "none" ||
    typeof parsed.asOf !== "string" ||
    typeof parsed.sampleSize !== "number" ||
    !Array.isArray(parsed.clues) ||
    !parsed.clues.every(
      (clue) =>
        isRecord(clue) &&
        typeof clue.id === "string" &&
        typeof clue.label === "string" &&
        typeof clue.falsifier === "string" &&
        Array.isArray(clue.evidence) &&
        typeof clue.evidenceSha256 === "string",
    )
  ) {
    return undefined;
  }
  const maxAgeMs = (params.maxAgeHours ?? MAX_AGE_HOURS) * 3_600_000;
  const ageMs = Date.parse(params.at) - Date.parse(parsed.asOf);
  const note =
    !Number.isFinite(ageMs) || ageMs < -3_600_000 || ageMs > maxAgeMs
      ? "self clue artifact outside freshness window"
      : undefined;
  return {
    ...(parsed as unknown as FinanceSelfClues),
    ...(note ? { note } : {}),
  };
}
