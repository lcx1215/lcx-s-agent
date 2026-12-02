import { retireFinanceStrategyRule } from "./finance-strategy-rule-ledger.js";
/**
 * Realised-outcome retirement for declared strategy rules.
 *
 * The performance review (`finance-strategy-rule-performance`) proposes `retire` once a rule's
 * attributed realised P&L is negative across repeated closed outcomes. Until this module existed,
 * only intraday rules had an owner that executed a retirement (`finance-intraday-edge-retirement`,
 * driven by broker profit feedback). A monthly rule therefore stayed `active` while the allocator
 * withheld its budget to cash — it could never trade again, so it could never earn the new evidence
 * that would justify restoring its weight. That is a one-way ratchet: the strategy set can only
 * shrink.
 *
 * Boundaries: it only appends a `retired` record to the append-only rule ledger. It never places an
 * order, never edits policy, credentials or provider configuration, never retires a rule whose
 * evidence is below `repeated_sample`, and never resurrects one — retirement is terminal by the
 * ledger's own doctrine, and a successor is a new declaration under a new id.
 */
import type { FinanceStrategyRulePerformance } from "./finance-strategy-rule-performance.js";

export type FinanceRuleOutcomeRetirementResult = Readonly<{
  /** Rules retired by this pass, in the order the performance report listed them. */
  retired: readonly string[];
  /** Rules the review did not authorise for retirement (or that are no longer active). */
  skipped: readonly string[];
  /** Rules whose retirement append failed; the pass continues with the rest. */
  failed: readonly Readonly<{ ruleId: string; error: string }>[];
}>;

function retirementReason(entry: FinanceStrategyRulePerformance["rules"][number]): string {
  return (
    `realised-outcome retirement: attributed net P&L ${entry.realizedPnl} across ` +
    `${entry.sampleSize} closed outcomes (${entry.winningCount} up / ${entry.losingCount} down)`
  );
}

export async function runFinanceRuleOutcomeRetirement(params: {
  directory: string;
  performance: FinanceStrategyRulePerformance;
  retire?: typeof retireFinanceStrategyRule;
}): Promise<FinanceRuleOutcomeRetirementResult> {
  const retire = params.retire ?? retireFinanceStrategyRule;
  const retired: string[] = [];
  const skipped: string[] = [];
  const failed: { ruleId: string; error: string }[] = [];

  for (const entry of params.performance.rules) {
    // Two independent guards, because retirement is terminal: the ledger must still call the rule
    // active, and the review must have reached a repeated sample. The proposal already requires
    // both, but this module must not rely on a caller's shape to keep a terminal action safe.
    if (entry.state !== "active") {
      skipped.push(entry.ruleId);
      continue;
    }
    if (entry.suggestedAction !== "retire" || entry.evidenceStrength !== "repeated_sample") {
      skipped.push(entry.ruleId);
      continue;
    }
    try {
      await retire(params.directory, {
        kind: "retired",
        ruleId: entry.ruleId,
        reason: retirementReason(entry),
        observedAt: params.performance.asOf,
      });
      retired.push(entry.ruleId);
    } catch (error) {
      // A concurrent retire (already terminal) or an unreadable ledger must not stop the other
      // rules from being processed, and must not be reported as a successful retirement.
      failed.push({
        ruleId: entry.ruleId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return Object.freeze({
    retired: Object.freeze(retired),
    skipped: Object.freeze(skipped),
    failed: Object.freeze(failed.map((item) => Object.freeze(item))),
  });
}
