/**
 * Actual-outcome performance for each declared strategy rule.
 *
 * The rule ledger says what the owner intended; the position ledger says what the
 * book actually earned. This module joins them without inventing a second profit
 * model: each execution receipt carries non-authorizing research lineage, and its
 * contribution weights are used to allocate the instrument's realized price P&L
 * back to the rules that produced the order.
 *
 * The attribution is deliberately a proxy. A receipt can contribute to several
 * rules, and realized P&L is stored per instrument rather than per order. The
 * output names that basis and reports the unattributed remainder instead of
 * pretending the split is exact.
 *
 * Read-only: it writes no ledger, places no order and cannot activate or retire a
 * rule. It proposes a conservative weight multiplier and lifecycle action; the
 * existing strategy lifecycle owner remains the only writer.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { readLatestFinanceBacktestRecordForRule } from "./finance-backtest-engine.js";
import {
  OUTCOME_CORRELATION_FLOOR,
  SHRINK_Z,
  TERMINAL_Z,
  meanBound,
} from "./finance-confidence-bounds.js";
import type { FinanceExecutionReceipt } from "./finance-execution-adapter.js";
import {
  readFinanceAccountPositionLedger,
  readFinancePositionLedger,
  type FinancePosition,
} from "./finance-position-ledger.js";
import {
  readFinanceStrategyRuleLedger,
  type FinanceStrategyRule,
} from "./finance-strategy-rule-ledger.js";

/**
 * A rule's closed instruments are not independent bets: ETFs closed over the same weeks share
 * the market move. Their mean return is bounded with the measured lower end of ETF return
 * correlation (2026-11-24), so a market-wide down week does not read as ten failures of the rule
 * and a market-wide up week does not read as ten proofs of it.
 */
const CLOSE_CORRELATION = { intraClassCorrelation: OUTCOME_CORRELATION_FLOOR } as const;

export const FINANCE_STRATEGY_RULE_PERFORMANCE_SCHEMA =
  "lcx_finance_strategy_rule_performance_v1" as const;
export const FINANCE_STRATEGY_RULE_PERFORMANCE_FILENAME =
  "strategy-rule-performance-latest.json" as const;

/** Policy thresholds, not code constants the reader has to guess. */
const MIN_CLOSED_OUTCOMES = 3;
const REPEATED_CLOSED_OUTCOMES = 10;
const DOWNWEIGHT_CLOSED_OUTCOMES = 5;
const DOWNWEIGHT_MULTIPLIER = 0.5;
const RETIRE_MULTIPLIER = 0;

export type FinanceRulePerformanceEvidenceStrength =
  | "insufficient"
  | "small_sample"
  | "repeated_sample";

export type FinanceRulePerformanceAction = "observe" | "keep" | "downweight" | "retire";

export type FinanceStrategyRulePerformanceEntry = Readonly<{
  ruleId: string;
  state: FinanceStrategyRule["state"];
  form: string;
  instruments: readonly string[];
  /** Receipts whose research lineage names this rule. */
  attributedReceiptCount: number;
  /** Sum of receipt notionals weighted by the rule's contribution share. */
  attributedNotional: number;
  /** Closed instruments with a nonzero attributed realized P&L. */
  closedInstrumentCount: number;
  realizedPnl: number;
  winningCount: number;
  losingCount: number;
  sampleSize: number;
  /**
   * Mean return on attributed notional across closed instruments, and its standard error.
   * Scale-free, so one large position cannot decide the verdict the way a dollar sum can.
   */
  meanReturn?: number | null;
  returnStandardError?: number | null;
  evidenceStrength: FinanceRulePerformanceEvidenceStrength;
  suggestedAction: FinanceRulePerformanceAction;
  /** Always in [0, 1]; this owner never widens an allocation. */
  suggestedWeightMultiplier: number;
  reasons: readonly string[];
  /** Latest full-history backtest verdict for this rule, linking micro attribution to macro evidence. */
  backtestEvidence?: Readonly<{
    recordId: string;
    recordedAt: string;
    dataFingerprint: string;
    costBps: number;
    winnerTrialId?: string;
    ruleTrialId?: string;
    selectionLikelyNoise?: boolean;
  }>;
}>;

export type FinanceStrategyRulePerformance = Readonly<{
  schemaVersion: typeof FINANCE_STRATEGY_RULE_PERFORMANCE_SCHEMA;
  asOf: string;
  accountId: string | null;
  venue: string | null;
  boundary: "actual_outcomes_rule_attribution_proxy_not_execution_authority";
  executionAuthority: "none";
  rules: readonly FinanceStrategyRulePerformanceEntry[];
  unattributedRealizedPnl: number;
  note: string;
}>;

type MutableRulePerformance = {
  rule: FinanceStrategyRule;
  attributedReceiptIds: Set<string>;
  attributedNotional: number;
  notionalByInstrument: Map<string, number>;
  realizedPnl: number;
  winningCount: number;
  losingCount: number;
  closedInstrumentCount: number;
  closedReturns: number[];
};

function round(value: number): number {
  return Number(value.toFixed(6));
}

function contributionWeight(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(1, value);
}

function evidenceStrength(sampleSize: number): FinanceRulePerformanceEvidenceStrength {
  if (sampleSize < MIN_CLOSED_OUTCOMES) {
    return "insufficient";
  }
  return sampleSize < REPEATED_CLOSED_OUTCOMES ? "small_sample" : "repeated_sample";
}

function proposalFor(params: {
  state: FinanceStrategyRule["state"];
  sampleSize: number;
  realizedPnl: number;
  winningCount: number;
  losingCount: number;
  closedReturns: readonly number[];
}): Pick<
  FinanceStrategyRulePerformanceEntry,
  "suggestedAction" | "suggestedWeightMultiplier" | "reasons"
> {
  if (params.state !== "active") {
    return {
      suggestedAction: "observe",
      suggestedWeightMultiplier: 0,
      reasons: [
        params.state === "retired"
          ? "rule is retired; no allocation remains"
          : "rule is not active; it cannot emit intents",
      ],
    };
  }
  if (params.sampleSize < MIN_CLOSED_OUTCOMES) {
    return {
      suggestedAction: "observe",
      suggestedWeightMultiplier: 1,
      reasons: ["insufficient closed outcomes; keep the current weight and observe"],
    };
  }
  // Decide on the mean return per closed instrument and its standard error, not on the sign
  // of a dollar sum or a win/loss count. Before 2026-11-24 a rule was retired once 10 closes
  // had more losers than winners: a break-even rule hits that by chance about 38% of the time,
  // and retirement is terminal. Shrinking stays cheap (one standard error); retirement now
  // needs the optimistic 95% one-sided bound to be negative.
  const shrink = meanBound(params.closedReturns, SHRINK_Z, CLOSE_CORRELATION);
  const terminal = meanBound(params.closedReturns, TERMINAL_Z, CLOSE_CORRELATION);
  if (shrink === null || terminal === null) {
    return {
      suggestedAction: "observe",
      suggestedWeightMultiplier: 1,
      reasons: ["closed outcomes carry no measurable dispersion yet; keep the weight and observe"],
    };
  }
  const describe =
    `mean return ${(shrink.mean * 100).toFixed(3)}% per closed instrument, ` +
    `se ${(shrink.standardError * 100).toFixed(3)}% over ${shrink.n}`;
  if (shrink.mean > 0) {
    return {
      suggestedAction: "keep",
      suggestedWeightMultiplier: 1,
      reasons: [
        describe,
        shrink.lower > 0
          ? "mean minus one standard error clears zero; keep the authorized weight"
          : "positive but not yet distinguishable from zero; keep the weight, never widen it",
      ],
    };
  }
  if (params.sampleSize >= REPEATED_CLOSED_OUTCOMES && terminal.upper < 0) {
    return {
      suggestedAction: "retire",
      suggestedWeightMultiplier: RETIRE_MULTIPLIER,
      reasons: [
        describe,
        `negative even at the optimistic one-sided 95% bound (${(terminal.upper * 100).toFixed(3)}%)`,
        "retirement is a proposal; only the strategy lifecycle owner can retire the rule",
      ],
    };
  }
  if (shrink.upper < 0) {
    return {
      suggestedAction: "downweight",
      suggestedWeightMultiplier: DOWNWEIGHT_MULTIPLIER,
      reasons: [
        describe,
        params.sampleSize >= DOWNWEIGHT_CLOSED_OUTCOMES
          ? "negative beyond one standard error; halve the next allocation"
          : "negative beyond one standard error on a small sample; halve, do not retire",
      ],
    };
  }
  // Within noise means "not shown to lose". A break-even-looking rule can still be the one that
  // pays; cutting it here only starves it of the trades that would settle the question. The
  // owner runs Paper boldly (2026-11-24), so only a measured loss shrinks the weight.
  return {
    suggestedAction: "observe",
    suggestedWeightMultiplier: 1,
    reasons: [describe, "non-positive but within noise; keep the full weight and keep measuring"],
  };
}

/**
 * Pure join of the rule ledger, execution receipts and the projected position book.
 * Callers pass an `asOf`-scoped receipt stream; this function does not re-read history.
 */
export function buildFinanceStrategyRulePerformance(params: {
  asOf: string;
  rules: readonly FinanceStrategyRule[];
  receipts: readonly FinanceExecutionReceipt[];
  positions: readonly FinancePosition[];
  accountId?: string;
  venue?: string;
}): FinanceStrategyRulePerformance {
  const asOfMs = Date.parse(params.asOf);
  if (!Number.isFinite(asOfMs)) {
    throw new Error("strategy rule performance asOf must be an ISO datetime");
  }
  const rules = new Map<string, MutableRulePerformance>();
  for (const rule of params.rules) {
    rules.set(rule.ruleId, {
      rule,
      attributedReceiptIds: new Set<string>(),
      attributedNotional: 0,
      notionalByInstrument: new Map<string, number>(),
      realizedPnl: 0,
      winningCount: 0,
      losingCount: 0,
      closedInstrumentCount: 0,
      closedReturns: [],
    });
  }

  for (const receipt of params.receipts) {
    if (params.accountId !== undefined && receipt.accountId !== params.accountId) {
      continue;
    }
    if (params.venue !== undefined && receipt.venue !== params.venue) {
      continue;
    }
    if (Date.parse(receipt.recordedAt) > asOfMs) {
      continue;
    }
    const contributions = receipt.researchLineage?.contributions ?? [];
    if (contributions.length === 0) {
      continue;
    }
    const instrument = receipt.instrument.trim().toUpperCase();
    for (const contribution of contributions) {
      const rule = rules.get(contribution.strategyId);
      if (rule === undefined) {
        continue;
      }
      // A `reduce` contribution carries accountWeight 0 by construction: it is a
      // liquidation target, so `budgetFraction * target.weight` collapses to zero.
      // Weighting the sale by that zero dropped every sell-side receipt, which meant
      // a rule could never be judged (or retired) for a bad exit — only for a bad
      // entry. A reduce receipt's own notional IS the amount that rule acted on, so
      // it is the correct attribution base for that stance.
      const isReduce = contribution.stance === "reduce";
      const weight = isReduce
        ? contributionWeight(contribution.accountWeight) || 1
        : contributionWeight(contribution.accountWeight);
      if (weight === 0) {
        continue;
      }
      const notional = receipt.notional * weight;
      rule.attributedReceiptIds.add(receipt.receiptId);
      rule.attributedNotional += notional;
      rule.notionalByInstrument.set(
        instrument,
        (rule.notionalByInstrument.get(instrument) ?? 0) + notional,
      );
    }
  }

  let unattributedRealizedPnl = 0;
  for (const position of params.positions) {
    const instrument = position.instrument.trim().toUpperCase();
    const attributedPnl = { value: 0 };
    for (const rule of rules.values()) {
      const notional = rule.notionalByInstrument.get(instrument) ?? 0;
      if (notional <= 0) {
        continue;
      }
      let totalNotional = 0;
      for (const other of rules.values()) {
        totalNotional += other.notionalByInstrument.get(instrument) ?? 0;
      }
      if (totalNotional <= 0) {
        continue;
      }
      const allocated = position.realizedPnl * (notional / totalNotional);
      rule.realizedPnl += allocated;
      attributedPnl.value += allocated;
      if (position.realizedPnl !== 0) {
        rule.closedInstrumentCount += 1;
        rule.closedReturns.push(allocated / notional);
        if (allocated > 0) {
          rule.winningCount += 1;
        } else if (allocated < 0) {
          rule.losingCount += 1;
        }
      }
    }
    if (position.realizedPnl !== 0 && attributedPnl.value === 0) {
      unattributedRealizedPnl += position.realizedPnl;
    } else {
      unattributedRealizedPnl += position.realizedPnl - attributedPnl.value;
    }
  }

  const entries = [...rules.values()]
    .map((entry): FinanceStrategyRulePerformanceEntry => {
      const sampleSize = entry.closedInstrumentCount;
      const proposal = proposalFor({
        state: entry.rule.state,
        sampleSize,
        realizedPnl: entry.realizedPnl,
        winningCount: entry.winningCount,
        losingCount: entry.losingCount,
        closedReturns: entry.closedReturns,
      });
      const bound = meanBound(entry.closedReturns, SHRINK_Z, CLOSE_CORRELATION);
      return {
        ruleId: entry.rule.ruleId,
        state: entry.rule.state,
        form: entry.rule.form,
        instruments: entry.rule.instruments,
        attributedReceiptCount: entry.attributedReceiptIds.size,
        attributedNotional: round(entry.attributedNotional),
        closedInstrumentCount: entry.closedInstrumentCount,
        realizedPnl: round(entry.realizedPnl),
        winningCount: entry.winningCount,
        losingCount: entry.losingCount,
        sampleSize,
        meanReturn: bound === null ? null : round(bound.mean),
        returnStandardError: bound === null ? null : round(bound.standardError),
        evidenceStrength: evidenceStrength(sampleSize),
        ...proposal,
      };
    })
    .toSorted((left, right) => left.ruleId.localeCompare(right.ruleId));

  return Object.freeze({
    schemaVersion: FINANCE_STRATEGY_RULE_PERFORMANCE_SCHEMA,
    asOf: params.asOf,
    accountId: params.accountId ?? null,
    venue: params.venue ?? null,
    boundary: "actual_outcomes_rule_attribution_proxy_not_execution_authority",
    executionAuthority: "none",
    rules: Object.freeze(entries),
    unattributedRealizedPnl: round(unattributedRealizedPnl),
    note: "Attribution is a deterministic proxy: each receipt notional is weighted by the rule's research-lineage accountWeight, then the instrument's realized price P&L is split by the rule's attributed notional share. It is not per-order FIFO attribution, excludes dividends/financing/fees, and never authorizes an order.",
  });
}

/**
 * Apply the realised-outcome performance review to a portfolio's allocation budget.
 *
 * Pure and decoupled: it takes the allocation list, the rule performance entries and the set of
 * research-dropped strategies, and returns the same allocations with each `budgetFraction`
 * adjusted. A dropped strategy goes to cash (0); an active rule is multiplied by its
 * `suggestedWeightMultiplier` (downweight or retire-eligible → withhold), and an unproven or
 * already-kept rule is left untouched (multiplier 1). It never widens an allocation, never
 * acts on a non-active rule, and never deletes a rule — retirement stays with the lifecycle owner.
 */
export type FinanceRulePerformanceAllocationAdjustment = Readonly<{
  ruleId: string;
  action: FinanceRulePerformanceAction;
  fromBudgetFraction: number;
  toBudgetFraction: number;
}>;

export function applyFinanceRulePerformanceToAllocations<
  T extends { strategyId: string; budgetFraction: number },
>(params: {
  allocations: readonly T[];
  rules: readonly FinanceStrategyRulePerformanceEntry[];
  droppedStrategyIds: ReadonlySet<string>;
}): {
  allocations: T[];
  applied: readonly FinanceRulePerformanceAllocationAdjustment[];
} {
  const byRule = new Map(params.rules.map((entry) => [entry.ruleId, entry]));
  const applied: FinanceRulePerformanceAllocationAdjustment[] = [];
  const allocations = params.allocations.map((allocation) => {
    if (params.droppedStrategyIds.has(allocation.strategyId) && allocation.budgetFraction > 0) {
      return { ...allocation, budgetFraction: 0 };
    }
    const entry = byRule.get(allocation.strategyId);
    if (entry === undefined || entry.state !== "active") {
      return { ...allocation };
    }
    // The multiplier arrives from a JSON file written by a separate process, so the
    // "never widen an allocation" contract is enforced here and not only upstream.
    // A corrupt or hand-edited value above 1 would otherwise raise live exposure.
    const multiplier = Math.min(1, Math.max(0, entry.suggestedWeightMultiplier));
    if (multiplier === 1) {
      return { ...allocation };
    }
    const adjusted = allocation.budgetFraction * multiplier;
    applied.push({
      ruleId: allocation.strategyId,
      action: entry.suggestedAction,
      fromBudgetFraction: allocation.budgetFraction,
      toBudgetFraction: adjusted,
    });
    return { ...allocation, budgetFraction: adjusted };
  });
  return { allocations, applied: Object.freeze(applied) };
}

/** Read the rule ledger and position book at one cutoff, then join them. */
export async function buildFinanceStrategyRulePerformanceFromState(params: {
  directory: string;
  asOf: string;
  accountId?: string;
  venue?: string;
}): Promise<
  | Readonly<{ status: "read"; performance: FinanceStrategyRulePerformance }>
  | Readonly<{ status: "unavailable"; reason: string }>
> {
  try {
    const [ruleRead, positionRead] = await Promise.all([
      readFinanceStrategyRuleLedger(params.directory, { asOf: params.asOf }),
      params.accountId !== undefined && params.venue !== undefined
        ? readFinanceAccountPositionLedger(
            params.directory,
            { accountId: params.accountId, venue: params.venue },
            { signal: AbortSignal.timeout(120_000) },
          )
        : readFinancePositionLedger(params.directory, { asOf: params.asOf }),
    ]);
    const performancePositions =
      params.accountId === undefined && params.venue === undefined
        ? positionRead.ledger.positions
        : positionRead.ledger.positions.filter((position) =>
            positionRead.receipts.some(
              (receipt) =>
                receipt.instrument.trim().toUpperCase() ===
                  position.instrument.trim().toUpperCase() &&
                (params.accountId === undefined || receipt.accountId === params.accountId) &&
                (params.venue === undefined || receipt.venue === params.venue),
            ),
          );
    const base = buildFinanceStrategyRulePerformance({
      asOf: params.asOf,
      rules: ruleRead.ledger.rules,
      receipts: positionRead.receipts,
      positions: performancePositions,
      ...(params.accountId === undefined ? {} : { accountId: params.accountId }),
      ...(params.venue === undefined ? {} : { venue: params.venue }),
    });
    // Link each rule's realised-outcome attribution to the same bar-ledger/cost plane its
    // activation gate uses, so macro backtest and micro attribution can be read together.
    const rules = await Promise.all(
      base.rules.map(async (entry) => {
        const record = await readLatestFinanceBacktestRecordForRule(params.directory, entry.ruleId);
        return record === undefined
          ? entry
          : {
              ...entry,
              backtestEvidence: {
                recordId: record.recordId,
                recordedAt: record.recordedAt,
                dataFingerprint: record.dataFingerprint,
                costBps: record.costModel.turnoverCostBps,
                ...(record.verdict?.winnerTrialId
                  ? { winnerTrialId: record.verdict.winnerTrialId }
                  : {}),
                ...(record.ruleTrialId ? { ruleTrialId: record.ruleTrialId } : {}),
                ...(record.verdict?.selectionLikelyNoise === undefined
                  ? {}
                  : { selectionLikelyNoise: record.verdict.selectionLikelyNoise }),
              },
            };
      }),
    );
    return {
      status: "read",
      performance: { ...base, rules },
    };
  } catch (error) {
    return {
      status: "unavailable",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function writeFinanceStrategyRulePerformance(
  directory: string,
  performance: FinanceStrategyRulePerformance,
): Promise<string> {
  const filePath = path.join(directory, FINANCE_STRATEGY_RULE_PERFORMANCE_FILENAME);
  const temporaryPath = `${filePath}.tmp-${process.pid}`;
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(temporaryPath, `${JSON.stringify(performance, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temporaryPath, filePath);
  return filePath;
}

export async function readFinanceStrategyRulePerformanceLatest(
  directory: string,
): Promise<FinanceStrategyRulePerformance | null> {
  try {
    const raw = await fs.readFile(
      path.join(directory, FINANCE_STRATEGY_RULE_PERFORMANCE_FILENAME),
      "utf8",
    );
    const value: unknown = JSON.parse(raw);
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      (value as Record<string, unknown>).schemaVersion !==
        FINANCE_STRATEGY_RULE_PERFORMANCE_SCHEMA ||
      !Array.isArray((value as Record<string, unknown>).rules)
    ) {
      return null;
    }
    return value as FinanceStrategyRulePerformance;
  } catch {
    return null;
  }
}
