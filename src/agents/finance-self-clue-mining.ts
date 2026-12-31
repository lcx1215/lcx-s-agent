/**
 * Mine falsifiable open questions from our own scored trade outcomes.
 *
 * This is the second research source: not "what is happening in the world", but "what
 * keeps showing up in our own book and scored history". It is deterministic and zero-token.
 * Every clue is a small-sample observation with an explicit falsifier and next check —
 * never a direction, never execution authority, never a backtested claim of edge.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { adjustPValues, fDistributionUpperTailP } from "./quant-math-foundations.js";

export const FINANCE_SELF_CLUES_SCHEMA = "lcx_finance_self_clues_v1" as const;
export const FINANCE_SELF_CLUES_BOUNDARY = "opportunity_candidates_not_orders" as const;
export const FINANCE_SELF_CLUES_ARTIFACT = "finance-self-clues-latest.json" as const;

const MIN_SAMPLE = 8;
const MAX_CLUES = 6;
const MAX_LINES = 2_000;
const HIGH_WIN_RATE = 0.75;
const LOW_WIN_RATE = 0.25;
const MATERIAL_EXCESS_PCT = 1.5;
const FDR_ALPHA = 0.05;
const HOLDOUT_FRACTION = 0.3;
const MIN_HOLDOUT_SAMPLES = 3;
const MIN_HOLDOUT_EXCESS_PCT = 0.25;
const MAX_AGE_HOURS = 36;

export type FinanceSelfClue = Readonly<{
  /** Date-independent so an append-only alpha lifecycle can track retirement/reinstatement. */
  id: string;
  label: string;
  evidence: readonly string[];
  /** Hash of the evidence strings; a different hash proves fresh evidence on reinstatement. */
  evidenceSha256: string;
  holdout: Readonly<{
    samples: number;
    meanExcessPct: number;
    agrees: boolean;
  }>;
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
  journalContext: Readonly<{ filled: number; refused: number }>;
  /** Multiple-testing correction over the full eligible in-sample family (HLZ 2016; BH 1995). */
  multipleTesting: Readonly<{
    method: "benjamini_hochberg";
    alpha: number;
    instrumentsTested: number;
    rawSignificant: number;
    adjustedSignificant: number;
  }>;
  /** Chronological holdout untouched by discovery, guarding against in-sample decay (McLean & Pontiff 2016). */
  validation: Readonly<{
    method: "chronological_70_30_holdout";
    inSampleRows: number;
    holdoutRows: number;
    holdoutFrom: string | null;
    holdoutSurvivors: number;
  }>;
  clues: readonly FinanceSelfClue[];
  /** Set when the persisted artifact is too old to describe today's book. */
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

/** Pure kernel: scored outcomes + journal status counts -> bounded falsifiable clues. */
export function mineSelfClues(params: {
  scored: readonly Record<string, unknown>[];
  journal: readonly Record<string, unknown>[];
  asOf: string;
}): FinanceSelfClues {
  // Chronological split: discovery (FDR + materiality) may touch only the earlier 70%;
  // the latest 30% is a single untouched holdout, so an in-sample skew must persist forward
  // before it becomes an open question.
  const chronological = params.scored
    .filter((row) => typeof row.asOf === "string" && typeof row.instrument === "string")
    .toSorted((left, right) => String(left.asOf).localeCompare(String(right.asOf)));
  const splitAt = Math.floor(chronological.length * (1 - HOLDOUT_FRACTION));
  const inSample = chronological.slice(0, splitAt);
  const holdout = chronological.slice(splitAt);
  const holdoutFrom = holdout[0] ? shortDate(String(holdout[0].asOf)) : null;
  const groups = new Map<
    string,
    {
      n: number;
      wins: number;
      excessValues: number[];
      first: string;
      last: string;
    }
  >();
  for (const row of inSample) {
    const instrument = typeof row.instrument === "string" ? row.instrument.trim() : "";
    const asOf = typeof row.asOf === "string" ? row.asOf : "";
    if (!instrument || !asOf) {
      continue;
    }
    const entry = groups.get(instrument) ?? {
      n: 0,
      wins: 0,
      excessValues: [],
      first: asOf,
      last: asOf,
    };
    entry.n += 1;
    if (row.outcome === 1) {
      entry.wins += 1;
    }
    const excess = row.excessMovePct;
    if (typeof excess === "number" && Number.isFinite(excess)) {
      entry.excessValues.push(excess);
    }
    if (asOf < entry.first) {
      entry.first = asOf;
    }
    if (asOf > entry.last) {
      entry.last = asOf;
    }
    groups.set(instrument, entry);
  }
  // Correct across the full eligible instrument family, not just the survivors: counting
  // only winners is how a 14-instrument scan manufactures "significant" skews (HLZ 2016).
  // Two-sided Student-t p-value via t^2 ~ F(1, n-1), reusing the existing tail function.
  const eligible = [...groups.entries()]
    .map(([instrument, stats]) => {
      const values = stats.excessValues;
      const n = values.length;
      const avgExcess = n > 0 ? values.reduce((sum, value) => sum + value, 0) / n : 0;
      const variance =
        n > 1 ? values.reduce((sum, value) => sum + (value - avgExcess) ** 2, 0) / (n - 1) : 0;
      const se = n > 1 ? Math.sqrt(variance / n) : Number.NaN;
      const tStat = Number.isFinite(se) && se > 0 ? avgExcess / se : 0;
      const pValue =
        n > 2 && Number.isFinite(tStat) ? fDistributionUpperTailP(tStat * tStat, 1, n - 1) : 1;
      return {
        instrument,
        stats,
        winRate: stats.wins / stats.n,
        avgExcess,
        excessN: n,
        tStat,
        pValue,
      };
    })
    .filter((item) => item.stats.n >= MIN_SAMPLE && item.excessN >= 3)
    .toSorted((left, right) => left.instrument.localeCompare(right.instrument));
  const correction =
    eligible.length > 0
      ? adjustPValues({
          pValues: eligible.map((item) => item.pValue),
          method: "benjamini_hochberg",
          alpha: FDR_ALPHA,
        })
      : undefined;
  const candidates = eligible
    .map((item, index) => ({
      ...item,
      fdrQ: correction?.adjusted[index] ?? 1,
      fdrRejected: correction?.rejected[index] ?? false,
    }))
    .filter(
      (item) =>
        item.fdrRejected &&
        (item.winRate >= HIGH_WIN_RATE ||
          item.winRate <= LOW_WIN_RATE ||
          Math.abs(item.avgExcess) >= MATERIAL_EXCESS_PCT),
    )
    .map((item) => {
      const values = holdout
        .filter((row) => String(row.instrument).trim() === item.instrument)
        .map((row) => row.excessMovePct)
        .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
      const meanExcessPct =
        values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
      return {
        ...item,
        holdout: {
          samples: values.length,
          meanExcessPct,
          agrees:
            values.length >= MIN_HOLDOUT_SAMPLES &&
            Math.sign(meanExcessPct) === Math.sign(item.avgExcess) &&
            Math.abs(meanExcessPct) >= MIN_HOLDOUT_EXCESS_PCT,
        },
      };
    })
    .filter((item) => item.holdout.agrees)
    .toSorted(
      (left, right) =>
        Math.abs(right.avgExcess) - Math.abs(left.avgExcess) ||
        Math.abs(right.winRate - 0.5) - Math.abs(left.winRate - 0.5),
    )
    .slice(0, MAX_CLUES);
  const holdoutSurvivors = candidates.length;

  const dated = params.scored
    .map((row) => (typeof row.asOf === "string" ? row.asOf : ""))
    .filter((value) => value.length > 0)
    .toSorted();
  const window =
    dated.length > 0
      ? `${shortDate(dated[0])}..${shortDate(dated.at(-1) ?? dated[0])}`
      : shortDate(params.asOf);
  const clues: FinanceSelfClue[] = candidates.map(
    ({ instrument, stats, winRate, avgExcess, excessN, tStat, fdrQ, holdout: heldOut }) => {
      const pct = `${avgExcess >= 0 ? "+" : ""}${avgExcess.toFixed(3)}%`;
      const holdoutPct = `${heldOut.meanExcessPct >= 0 ? "+" : ""}${heldOut.meanExcessPct.toFixed(3)}%`;
      const evidence = [
        `${stats.wins}/${stats.n} in-sample scored outcomes with outcome=1 (${(winRate * 100).toFixed(0)}%).`,
        `Mean excess move ${pct} over ${excessN} in-sample samples; two-sided t=${tStat.toFixed(2)}, BH-FDR q=${fdrQ.toFixed(4)} across ${eligible.length} eligible instruments (alpha=${FDR_ALPHA}).`,
        `Chronological holdout from ${holdoutFrom ?? "n/a"}: ${heldOut.samples} samples, mean excess ${holdoutPct} (same sign, |excess|>=${MIN_HOLDOUT_EXCESS_PCT}%).`,
        `Scored history window ${window}; source research-scored.jsonl (read-only).`,
      ];
      return {
        id: `self:${instrument}`,
        label:
          `Own scored outcomes for ${instrument}: ${stats.wins}/${stats.n} wins, ` +
          `mean excess ${pct} vs benchmark over ${shortDate(stats.first)}..${shortDate(stats.last)} ` +
          `(BH-FDR q=${fdrQ.toFixed(4)}, holdout ${holdoutPct}); explain this skew before generalising it`,
        evidence,
        evidenceSha256: createHash("sha256").update(evidence.join("\n")).digest("hex"),
        holdout: heldOut,
        falsifier:
          "A small in-sample window, benchmark choice, scoring horizon, or a single regime can " +
          "produce this skew with no predictive edge; published predictors decay ~26% out of " +
          "sample and ~58% post-publication (McLean & Pontiff 2016), so out-of-sample or " +
          "attribution evidence that contradicts it kills the clue.",
        nextCheck:
          "Cross-check against finance-reflection and active rule attribution, then verify on " +
          "local bar-ledger data with lcx-backtest-lab (zero model calls, full statistical " +
          "verdicts) before treating it as a hypothesis.",
      };
    },
  );
  const filled = params.journal.filter((row) => row.status === "filled").length;
  const refused = params.journal.filter((row) => row.status === "refused").length;
  return {
    schemaVersion: FINANCE_SELF_CLUES_SCHEMA,
    boundary: FINANCE_SELF_CLUES_BOUNDARY,
    executionAuthority: "none",
    asOf: params.asOf,
    sampleSize: params.scored.length,
    instruments: groups.size,
    journalContext: { filled, refused },
    multipleTesting: {
      method: "benjamini_hochberg",
      alpha: FDR_ALPHA,
      instrumentsTested: eligible.length,
      rawSignificant: correction?.rawSignificant ?? 0,
      adjustedSignificant: correction?.adjustedSignificant ?? 0,
    },
    validation: {
      method: "chronological_70_30_holdout",
      inSampleRows: inSample.length,
      holdoutRows: holdout.length,
      holdoutFrom,
      holdoutSurvivors,
    },
    clues,
  };
}

/** Read both ledgers and produce the artifact; pure read over existing files. */
export function buildSelfClues(directory: string, at = new Date()): FinanceSelfClues {
  return mineSelfClues({
    scored: readJsonl(path.join(directory, "research-scored.jsonl"), MAX_LINES),
    journal: readJsonl(path.join(directory, "trade-journal.jsonl"), MAX_LINES),
    asOf: at.toISOString(),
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
