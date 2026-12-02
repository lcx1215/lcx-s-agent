import { describe, expect, it, vi } from "vitest";
import { runFinanceRuleOutcomeRetirement } from "./finance-rule-outcome-retirement.js";
import type { FinanceStrategyRulePerformance } from "./finance-strategy-rule-performance.js";

const AS_OF = "2026-11-03T00:00:00.000Z";

function entry(
  ruleId: string,
  overrides: Partial<FinanceStrategyRulePerformance["rules"][number]> = {},
): FinanceStrategyRulePerformance["rules"][number] {
  return {
    ruleId,
    state: "active",
    form: "cross_asset_trend",
    instruments: ["AAPL"],
    attributedReceiptCount: 10,
    attributedNotional: 1000,
    closedInstrumentCount: 10,
    realizedPnl: -100,
    winningCount: 0,
    losingCount: 10,
    sampleSize: 10,
    evidenceStrength: "repeated_sample",
    suggestedAction: "retire",
    suggestedWeightMultiplier: 0,
    reasons: ["fixture"],
    ...overrides,
  };
}

function performance(
  rules: readonly FinanceStrategyRulePerformance["rules"][number][],
): FinanceStrategyRulePerformance {
  return {
    schemaVersion: "lcx_finance_strategy_rule_performance_v1",
    asOf: AS_OF,
    accountId: null,
    venue: null,
    boundary: "actual_outcomes_rule_attribution_proxy_not_execution_authority",
    executionAuthority: "none",
    rules,
    unattributedRealizedPnl: 0,
    note: "fixture",
  };
}

describe("runFinanceRuleOutcomeRetirement", () => {
  it("retires an active rule whose review reached a repeated losing sample", async () => {
    const retire = vi.fn(async () => ({ appended: true }) as never);
    const result = await runFinanceRuleOutcomeRetirement({
      directory: "/state",
      performance: performance([entry("rule-a")]),
      retire,
    });

    expect(result.retired).toEqual(["rule-a"]);
    expect(result.skipped).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(retire).toHaveBeenCalledWith("/state", {
      kind: "retired",
      ruleId: "rule-a",
      reason:
        "realised-outcome retirement: attributed net P&L -100 across 10 closed outcomes (0 up / 10 down)",
      observedAt: AS_OF,
    });
  });

  it("refuses to retire on insufficient evidence even if the proposal says retire", async () => {
    const retire = vi.fn(async () => ({ appended: true }) as never);
    const result = await runFinanceRuleOutcomeRetirement({
      directory: "/state",
      performance: performance([
        entry("rule-a", { evidenceStrength: "small_sample", sampleSize: 5 }),
      ]),
      retire,
    });

    expect(result.retired).toEqual([]);
    expect(result.skipped).toEqual(["rule-a"]);
    expect(retire).not.toHaveBeenCalled();
  });

  it("refuses to retire a rule the ledger no longer calls active", async () => {
    const retire = vi.fn(async () => ({ appended: true }) as never);
    const result = await runFinanceRuleOutcomeRetirement({
      directory: "/state",
      performance: performance([entry("rule-a", { state: "retired" })]),
      retire,
    });

    expect(result.retired).toEqual([]);
    expect(result.skipped).toEqual(["rule-a"]);
    expect(retire).not.toHaveBeenCalled();
  });

  it("leaves a downweight proposal to the allocator", async () => {
    const retire = vi.fn(async () => ({ appended: true }) as never);
    const result = await runFinanceRuleOutcomeRetirement({
      directory: "/state",
      performance: performance([
        entry("rule-a", {
          sampleSize: 5,
          evidenceStrength: "small_sample",
          suggestedAction: "downweight",
          suggestedWeightMultiplier: 0.5,
        }),
      ]),
      retire,
    });

    expect(result.retired).toEqual([]);
    expect(result.skipped).toEqual(["rule-a"]);
  });

  it("keeps processing the remaining rules when one append fails", async () => {
    const retire = vi.fn(async (_directory: string, input: unknown) => {
      const ruleId = (input as { ruleId: string }).ruleId;
      if (ruleId === "rule-a") {
        throw new Error("strategy rule rule-a is already retired");
      }
      return { appended: true } as never;
    });
    const result = await runFinanceRuleOutcomeRetirement({
      directory: "/state",
      performance: performance([entry("rule-a"), entry("rule-b")]),
      retire,
    });

    expect(result.retired).toEqual(["rule-b"]);
    expect(result.failed).toEqual([
      { ruleId: "rule-a", error: "strategy rule rule-a is already retired" },
    ]);
  });
});
