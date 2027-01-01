/**
 * Read-only linkage view over the four research desks: statistics, alpha, backtest, strategy.
 *
 * This is NOT a second authority or registry. Each desk already owns its artifact; this module
 * only reads those artifacts and reports whether their durable receipts actually connect on the
 * same bar-ledger/cost plane. It never grants execution authority and never gates an order.
 */

import fs from "node:fs";
import path from "node:path";
import { readAlphaLifecycle } from "./finance-alpha-lifecycle.js";
import {
  FINANCE_BACKTEST_RECORD_SCHEMA,
  type FinanceBacktestRecord,
} from "./finance-backtest-engine.js";
import { readOpportunityDiscovery } from "./finance-opportunity-discovery.js";
import { readSelfClues } from "./finance-self-clue-mining.js";
import { readFinanceStrategyRulePerformanceLatest } from "./finance-strategy-rule-performance.js";

export const FINANCE_EVIDENCE_PLANE_SCHEMA = "lcx_finance_evidence_plane_v1" as const;

export type FinanceEvidencePlane = Readonly<{
  schemaVersion: typeof FINANCE_EVIDENCE_PLANE_SCHEMA;
  asOf: string;
  boundary: "read_only_linkage_view_no_execution_authority";
  executionAuthority: "none";
  backtest: Readonly<{
    recordId: string;
    recordedAt: string;
    dataFingerprint: string;
    costBps: number;
    winnerTrialId?: string;
  }> | null;
  statistics: Readonly<{
    asOf: string;
    poolSize: number;
    pairs: number;
    anomalies: number;
    relations: number;
  }> | null;
  alpha: Readonly<{ active: number; retired: number; reinstated: number; clueCount: number }>;
  strategy: Readonly<{ active: number; retired: number; linkedBacktestRules: number }>;
  /** Latest discovery→strategy validation run (DSR/PBO judged, execution authority none). */
  relationValidation: Readonly<{
    asOf: string;
    evaluated: number;
    passed: number;
    rejected: number;
  }> | null;
  linkage: Readonly<{
    statisticsToAlpha: "linked" | "no_candidates" | "unavailable";
    alphaToBacktest: "linked" | "no_backtest_record" | "unavailable";
    backtestToStrategy: "linked" | "no_linked_rule" | "unavailable";
    strategyToStatistics: "linked" | "no_attributed_samples" | "unavailable";
  }>;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRelationValidationSummary(
  directory: string,
): { asOf: string; evaluated: number; passed: number; rejected: number } | null {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(directory, "finance-relation-validation-latest.json"), "utf8"),
    );
    if (
      isRecord(parsed) &&
      typeof parsed.asOf === "string" &&
      typeof parsed.evaluated === "number" &&
      Array.isArray(parsed.passed) &&
      Array.isArray(parsed.rejected)
    ) {
      return {
        asOf: parsed.asOf,
        evaluated: parsed.evaluated,
        passed: parsed.passed.length,
        rejected: parsed.rejected.length,
      };
    }
  } catch {
    // Absent artifact is normal before the first night settlement.
  }
  return null;
}

/** The newest valid backtest record, without duplicating the engine's own computation. */
export function readLatestFinanceBacktestRecord(
  directory: string,
): FinanceBacktestRecord | undefined {
  const dir = path.join(directory, "backtest-records");
  let files: string[];
  try {
    files = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .toSorted()
      .toReversed();
  } catch {
    return undefined;
  }
  for (const name of files) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      if (
        isRecord(parsed) &&
        parsed.schemaVersion === FINANCE_BACKTEST_RECORD_SCHEMA &&
        typeof parsed.recordId === "string" &&
        typeof parsed.dataFingerprint === "string" &&
        isRecord(parsed.costModel)
      ) {
        return parsed as unknown as FinanceBacktestRecord;
      }
    } catch {
      // One truncated record must not hide earlier valid evidence.
    }
  }
  return undefined;
}

/** Project the four desks onto one read-only linkage view. */
export async function inspectFinanceEvidencePlane(
  directory: string,
  asOf = new Date().toISOString(),
): Promise<FinanceEvidencePlane> {
  const backtestRecord = readLatestFinanceBacktestRecord(directory);
  const discovery = readOpportunityDiscovery({ directory, at: asOf });
  const clues = readSelfClues({ directory, at: asOf });
  const lifecycle = [...readAlphaLifecycle(directory).values()];
  const performance = await readFinanceStrategyRulePerformanceLatest(directory);
  const activeAlpha = lifecycle.filter((entry) => entry.action !== "retired").length;
  const retiredAlpha = lifecycle.filter((entry) => entry.action === "retired").length;
  const reinstatedAlpha = lifecycle.filter((entry) => entry.action === "reinstated").length;
  const activeStrategies = performance?.rules.filter((entry) => entry.state === "active") ?? [];
  const retiredStrategies = performance?.rules.filter((entry) => entry.state === "retired") ?? [];
  const linkedBacktestRules =
    performance?.rules.filter((entry) => entry.backtestEvidence !== undefined).length ?? 0;
  const candidateCount =
    (discovery?.pairs.length ?? 0) +
    (discovery?.anomalies.length ?? 0) +
    (discovery?.relations.length ?? 0);

  return {
    schemaVersion: FINANCE_EVIDENCE_PLANE_SCHEMA,
    asOf,
    boundary: "read_only_linkage_view_no_execution_authority",
    executionAuthority: "none",
    backtest: backtestRecord
      ? {
          recordId: backtestRecord.recordId,
          recordedAt: backtestRecord.recordedAt,
          dataFingerprint: backtestRecord.dataFingerprint,
          costBps: backtestRecord.costModel.turnoverCostBps,
          ...(backtestRecord.verdict?.winnerTrialId
            ? { winnerTrialId: backtestRecord.verdict.winnerTrialId }
            : {}),
        }
      : null,
    statistics: discovery
      ? {
          asOf: discovery.asOf,
          poolSize: discovery.poolSize,
          pairs: discovery.pairs.length,
          anomalies: discovery.anomalies.length,
          relations: discovery.relations.length,
        }
      : null,
    alpha: {
      active: activeAlpha,
      retired: retiredAlpha,
      reinstated: reinstatedAlpha,
      clueCount: clues?.clues.length ?? 0,
    },
    strategy: {
      active: activeStrategies.length,
      retired: retiredStrategies.length,
      linkedBacktestRules,
    },
    relationValidation: readRelationValidationSummary(directory),
    linkage: {
      // Discovery candidates and own-trade clues feed the same research ask and alpha ledger.
      statisticsToAlpha:
        candidateCount === 0 && (clues?.clues.length ?? 0) === 0 ? "no_candidates" : "linked",
      alphaToBacktest:
        backtestRecord === undefined
          ? "no_backtest_record"
          : activeAlpha > 0
            ? "linked"
            : "unavailable",
      backtestToStrategy:
        backtestRecord === undefined
          ? "unavailable"
          : linkedBacktestRules > 0
            ? "linked"
            : "no_linked_rule",
      strategyToStatistics:
        performance === null
          ? "unavailable"
          : performance.rules.some((entry) => entry.sampleSize > 0)
            ? "linked"
            : "no_attributed_samples",
    },
  };
}
