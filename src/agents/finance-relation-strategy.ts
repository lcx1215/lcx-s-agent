/**
 * Turn a statistically discovered relation (regression / lead-lag) into a testable
 * trading strategy and run it through the existing backtest engine.
 *
 * The point: a discovery is only an open question until a concrete, cost-aware signal is
 * built from it and judged against a benchmark with the same multiple-testing discipline
 * as every other candidate. Passing candidates become implementation requests; failing
 * ones are retired with the measured reason. Nothing here places an order or activates a
 * rule — execution still requires an implemented strategy form plus the approval seat.
 */

import fs from "node:fs";
import path from "node:path";
import {
  appendFinanceBacktestRecord,
  readPersistedBacktestTrialKeys,
  runFinanceBacktestTrials,
  type FinanceBacktestRecord,
  type FinanceBacktestSignal,
} from "./finance-backtest-engine.js";
import { loadLocalBacktestCloses } from "./finance-backtest-lab.js";
import type { FinanceDiscovery } from "./finance-opportunity-discovery.js";
import { equalWeightBuyAndHoldSignal } from "./finance-trend-backtest-signal.js";

export const FINANCE_RELATION_VALIDATION_SCHEMA = "lcx_finance_relation_validation_v1" as const;
export const FINANCE_RELATION_VALIDATION_ARTIFACT =
  "finance-relation-validation-latest.json" as const;

/** Build a native long-only declaration for a passed lead-lag relation (draft only, no activation). */
export function buildRelationFollowRuleDeclaration(params: {
  passed: RelationValidationResult["passed"][number];
  observedAt: string;
}): Record<string, unknown> {
  const { passed, observedAt } = params;
  if (passed.kind !== "lead_lag_relation") {
    throw new Error(
      `${passed.ruleId}: only long-only lead-lag relations have a paper-compatible execution owner; short pair legs require a venue that supports shorting`,
    );
  }
  const match = /^relation_leadlag_(\S+?)_(\S+?)_v\d+$/u.exec(passed.ruleId);
  const [leader, follower] = match
    ? [match[1], match[2]]
    : [passed.instruments[0], passed.instruments[1]];
  const lagMatch = /_(\d+)$/u.exec(passed.candidateId);
  const lagSessions = lagMatch ? Number(lagMatch[1]) : 1;
  return {
    kind: "declared",
    ruleId: passed.ruleId,
    form: "relation_lead_lag_follow",
    formVersion: "1",
    displayName: `Long-only lead-lag follower ${leader} -> ${follower} (${lagSessions} sessions)`,
    instruments: [leader, follower],
    emits: "target_weights",
    schedule: { kind: "daily" },
    body: {
      frozenRule: { leader, follower, lagSessions },
      validation: {
        deflatedSharpeRatio: passed.deflatedSharpeRatio,
        probabilityOfBacktestOverfitting: passed.probabilityOfBacktestOverfitting,
        trials: passed.trials,
        benchmarkTrialId: "equal_weight_buy_and_hold",
      },
    },
    provenance: {
      origin: "finance-relation-strategy",
      notes:
        "Draft execution owner for a validated long-only lead-lag relation; activation still requires the backtest gate and the model approval seat.",
    },
    observedAt,
  };
}

export function writeRelationValidation(
  directory: string,
  result: RelationValidationResult,
): string {
  const file = path.join(directory, FINANCE_RELATION_VALIDATION_ARTIFACT);
  // Records are large; the summary artifact keeps verdicts and drops the raw return series.
  const summary = {
    ...result,
    records: result.records.map((record) => ({
      recordId: record.recordId,
      ruleId: record.ruleId,
      verdict: record.verdict,
    })),
  };
  fs.writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
  return file;
}

const PAIR_LOOKBACK = 60;
const PAIR_ENTRY_Z = 1.0;

export type RelationStrategyCandidate = Readonly<{
  candidateId: string;
  ruleId: string;
  kind: "concurrent_relation" | "lead_lag_relation";
  instruments: readonly [string, string];
  description: string;
  signal: FinanceBacktestSignal;
}>;

export type RelationValidationResult = Readonly<{
  schemaVersion: typeof FINANCE_RELATION_VALIDATION_SCHEMA;
  asOf: string;
  boundary: "research_candidates_not_execution_authority";
  executionAuthority: "none";
  costBps: number;
  evaluated: number;
  passed: readonly Readonly<{
    candidateId: string;
    ruleId: string;
    instruments: readonly [string, string];
    kind: string;
    deflatedSharpeRatio: number;
    probabilityOfBacktestOverfitting: number;
    trials: number;
  }>[];
  rejected: readonly Readonly<{
    candidateId: string;
    ruleId: string;
    reason: string;
  }>[];
  records: readonly FinanceBacktestRecord[];
}>;

/** Long/short relative-value signal on the log price ratio, using only history up to `index`. */
export function makePairZScoreSignal(
  a: string,
  b: string,
  lookback = PAIR_LOOKBACK,
  entryZ = PAIR_ENTRY_Z,
): FinanceBacktestSignal {
  return ({ dates, closesByInstrument, index }) => {
    const weights = new Map<string, number>();
    if (index < lookback + 1) {
      return weights;
    }
    const closesA = closesByInstrument.get(a);
    const closesB = closesByInstrument.get(b);
    if (!closesA || !closesB) {
      return weights;
    }
    const ratios: number[] = [];
    for (let i = index - lookback; i < index; i += 1) {
      const pa = closesA[i];
      const pb = closesB[i];
      if (!(pa > 0) || !(pb > 0)) {
        return weights;
      }
      ratios.push(Math.log(pa / pb));
    }
    const mean = ratios.reduce((sum, value) => sum + value, 0) / ratios.length;
    const variance =
      ratios.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (ratios.length - 1);
    const sd = Math.sqrt(variance);
    if (!(sd > 0) || dates[index] === undefined) {
      return weights;
    }
    const current = ratios.at(-1)!;
    const z = (current - mean) / sd;
    if (z > entryZ) {
      weights.set(a, -0.5);
      weights.set(b, 0.5);
    } else if (z < -entryZ) {
      weights.set(a, 0.5);
      weights.set(b, -0.5);
    }
    return weights;
  };
}

/** Long-only follower signal: hold the follower when the leader's lagged return is positive. */
export function makeLeadLagSignal(
  leader: string,
  follower: string,
  lagSessions: number,
): FinanceBacktestSignal {
  const lag = Math.max(1, Math.floor(lagSessions));
  return ({ closesByInstrument, index }) => {
    const weights = new Map<string, number>();
    const leaderCloses = closesByInstrument.get(leader);
    if (!leaderCloses || index < lag + 1) {
      return weights;
    }
    const now = leaderCloses[index - 1];
    const prior = leaderCloses[index - 1 - lag];
    if (!(now > 0) || !(prior > 0)) {
      return weights;
    }
    if (now / prior - 1 > 0) {
      weights.set(follower, 1);
    }
    return weights;
  };
}

/** Build deterministic testable candidates from the discovery artifact's relation findings. */
export function buildRelationStrategies(
  discovery: FinanceDiscovery,
): readonly RelationStrategyCandidate[] {
  const candidates: RelationStrategyCandidate[] = [];
  for (const finding of discovery.relations) {
    if (finding.instruments.length !== 2) {
      continue;
    }
    const [a, b] = finding.instruments as [string, string];
    if (finding.kind === "concurrent_relation") {
      candidates.push({
        candidateId: `pair_${a}_${b}`,
        ruleId: `relation_pair_${a}_${b}_v1`,
        kind: "concurrent_relation",
        instruments: [a, b],
        description: `z-score relative value on ${a}/${b} (lookback ${PAIR_LOOKBACK}, entry ${PAIR_ENTRY_Z}σ)`,
        signal: makePairZScoreSignal(a, b),
      });
    } else if (finding.kind === "lead_lag_relation") {
      const match = /leads(?:\s+\S+)?\s+by\s+(\d+)\s+session/u.exec(finding.label);
      const lag = match ? Number(match[1]) : Number.NaN;
      if (!Number.isInteger(lag) || lag < 1) {
        continue;
      }
      const leaderMatch = /^(\S+) shows statistical predictive precedence over (\S+)/u.exec(
        finding.label,
      );
      const leader = leaderMatch?.[1] ?? a;
      const follower = leaderMatch?.[2] ?? b;
      if (!finding.instruments.includes(leader) || !finding.instruments.includes(follower)) {
        continue;
      }
      candidates.push({
        candidateId: `leadlag_${leader}_${follower}_${lag}`,
        ruleId: `relation_leadlag_${leader}_${follower}_v1`,
        kind: "lead_lag_relation",
        instruments: [leader, follower],
        description: `long ${follower} when ${leader} ${lag}-session return is positive`,
        signal: makeLeadLagSignal(leader, follower, lag),
      });
    }
  }
  return candidates;
}

/**
 * Run every relation-derived candidate through the shared backtest engine on local data,
 * with the same benchmark and cumulative multiple-testing count as the research desk.
 */
export async function validateRelationFindings(params: {
  directory: string;
  discovery: FinanceDiscovery;
  costBps?: number;
  persistRecords?: boolean;
  now?: () => Date;
}): Promise<RelationValidationResult> {
  const now = (params.now ?? (() => new Date()))();
  const costBps = params.costBps ?? 10;
  const candidates = buildRelationStrategies(params.discovery);
  const { dates, closesByInstrument } = await loadLocalBacktestCloses({
    directory: params.directory,
  });
  const eligibleCandidates = candidates.filter((candidate) =>
    candidate.instruments.every((instrument) => closesByInstrument.has(instrument)),
  );
  const skippedCandidates = candidates.filter(
    (candidate) => !eligibleCandidates.includes(candidate),
  );
  const persistedKeys = await readPersistedBacktestTrialKeys(params.directory);
  const cumulativeTrials = Math.max(persistedKeys.size, eligibleCandidates.length * 2);
  const passed: RelationValidationResult["passed"][number][] = [];
  const rejected: RelationValidationResult["rejected"][number][] = [];
  const records: FinanceBacktestRecord[] = [];
  for (const candidate of skippedCandidates) {
    rejected.push({
      candidateId: candidate.candidateId,
      ruleId: candidate.ruleId,
      reason: "instrument not present in the local bar-ledger basis",
    });
  }
  for (const candidate of eligibleCandidates) {
    try {
      const record = await runFinanceBacktestTrials({
        question: `Relation validation: ${candidate.description}; does it beat an equal-weight buy-and-hold benchmark after costs?`,
        ruleId: candidate.ruleId,
        ruleTrialId: candidate.candidateId,
        benchmarkTrialId: "equal_weight_buy_and_hold",
        dates,
        closesByInstrument,
        trials: [
          { trialId: "equal_weight_buy_and_hold", signal: equalWeightBuyAndHoldSignal },
          { trialId: candidate.candidateId, signal: candidate.signal },
        ],
        costModel: { turnoverCostBps: costBps, shortBorrowAnnualBps: 0 },
        evaluationStartIndex: Math.min(dates.length - 1, PAIR_LOOKBACK + 1),
        cumulativeTrials,
        caveats: [
          "Research reconstruction from a discovered statistical relation, not a production code path.",
          "Short legs assume borrow at zero cost; execution form for this strategy is not implemented yet.",
        ],
        now: () => now,
      });
      records.push(record);
      if (params.persistRecords) {
        await appendFinanceBacktestRecord(params.directory, record);
      }
      const verdict = record.verdict;
      const trial = record.trials.find((item) => item.trialId === candidate.candidateId);
      const benchmark = record.trials.find((item) => item.trialId === "equal_weight_buy_and_hold");
      if (!verdict || !trial || !benchmark) {
        rejected.push({
          candidateId: candidate.candidateId,
          ruleId: candidate.ruleId,
          reason: "backtest produced no verdict or missing trial",
        });
        continue;
      }
      if (verdict.selectionLikelyNoise) {
        rejected.push({
          candidateId: candidate.candidateId,
          ruleId: candidate.ruleId,
          reason: `PBO ${(verdict.probabilityOfBacktestOverfitting * 100).toFixed(0)}% >= 50%`,
        });
        continue;
      }
      if (verdict.deflatedSharpeRatio < 0.95) {
        rejected.push({
          candidateId: candidate.candidateId,
          ruleId: candidate.ruleId,
          reason: `DSR ${(verdict.deflatedSharpeRatio * 100).toFixed(1)}% below 95%`,
        });
        continue;
      }
      if (trial.metric.sharpe <= benchmark.metric.sharpe) {
        rejected.push({
          candidateId: candidate.candidateId,
          ruleId: candidate.ruleId,
          reason: `Sharpe ${trial.metric.sharpe.toFixed(3)} <= benchmark ${benchmark.metric.sharpe.toFixed(3)}`,
        });
        continue;
      }
      passed.push({
        candidateId: candidate.candidateId,
        ruleId: candidate.ruleId,
        instruments: candidate.instruments,
        kind: candidate.kind,
        deflatedSharpeRatio: verdict.deflatedSharpeRatio,
        probabilityOfBacktestOverfitting: verdict.probabilityOfBacktestOverfitting,
        trials: verdict.trials,
      });
    } catch (error) {
      rejected.push({
        candidateId: candidate.candidateId,
        ruleId: candidate.ruleId,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    schemaVersion: FINANCE_RELATION_VALIDATION_SCHEMA,
    asOf: now.toISOString(),
    boundary: "research_candidates_not_execution_authority",
    executionAuthority: "none",
    costBps,
    evaluated: candidates.length,
    passed,
    rejected,
    records,
  };
}
