import { describe, expect, it } from "vitest";
import type { FinanceExecutionReceipt } from "./finance-execution-adapter.js";
import type { FinancePosition } from "./finance-position-ledger.js";
import type { FinanceStrategyRule } from "./finance-strategy-rule-ledger.js";
import {
  applyFinanceRulePerformanceToAllocations,
  buildFinanceStrategyRulePerformance,
  type FinanceStrategyRulePerformanceEntry,
} from "./finance-strategy-rule-performance.js";

function rule(ruleId: string, state: FinanceStrategyRule["state"] = "active"): FinanceStrategyRule {
  return {
    ruleId,
    state,
    form: "cross_asset_trend",
    formVersion: "1",
    displayName: null,
    instruments: ["AAPL"],
    emits: "target_weights",
    schedule: { kind: "monthly" },
    body: {},
    provenance: null,
    declaredAt: "2026-10-01T00:00:00.000Z",
    activatedAt: state === "active" ? "2026-10-02T00:00:00.000Z" : null,
    retiredAt: state === "retired" ? "2026-10-03T00:00:00.000Z" : null,
    startObservedAt: "2026-10-01T00:00:00.000Z",
    activeObservedAt: state === "active" ? "2026-10-02T00:00:00.000Z" : null,
    transitions: [],
  };
}

function receipt(params: {
  receiptId: string;
  instrument: string;
  notional: number;
  contributions: { strategyId: string; accountWeight: number; stance?: string }[];
  recordedAt?: string;
}): FinanceExecutionReceipt {
  return {
    receiptId: params.receiptId,
    accountId: "A1",
    venue: "moomoo:paper",
    instrument: params.instrument,
    notional: params.notional,
    recordedAt: params.recordedAt ?? "2026-11-01T12:00:00.000Z",
    researchLineage: { contributions: params.contributions },
  } as unknown as FinanceExecutionReceipt;
}

function position(instrument: string, realizedPnl: number): FinancePosition {
  return {
    instrument,
    quantity: 0,
    averageCost: 0,
    realizedPnl,
  } as FinancePosition;
}

describe("finance strategy rule performance", () => {
  it("allocates instrument realized P&L by contribution notional share", () => {
    const performance = buildFinanceStrategyRulePerformance({
      asOf: "2026-11-02T00:00:00.000Z",
      rules: [rule("rule-a"), rule("rule-b")],
      receipts: [
        receipt({
          receiptId: "r1",
          instrument: "AAPL",
          notional: 100,
          contributions: [
            { strategyId: "rule-a", accountWeight: 0.6 },
            { strategyId: "rule-b", accountWeight: 0.4 },
          ],
        }),
      ],
      positions: [position("AAPL", 100)],
      accountId: "A1",
      venue: "moomoo:paper",
    });
    expect(performance.rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ruleId: "rule-a",
          sampleSize: 1,
          realizedPnl: 60,
          evidenceStrength: "insufficient",
          suggestedAction: "observe",
          suggestedWeightMultiplier: 1,
        }),
        expect.objectContaining({
          ruleId: "rule-b",
          sampleSize: 1,
          realizedPnl: 40,
          evidenceStrength: "insufficient",
          suggestedAction: "observe",
        }),
      ]),
    );
    expect(performance.unattributedRealizedPnl).toBe(0);
  });

  it("proposes retirement only after repeated losing outcomes", () => {
    const instruments = Array.from({ length: 10 }, (_, index) => `S${index}`);
    const performance = buildFinanceStrategyRulePerformance({
      asOf: "2026-11-02T00:00:00.000Z",
      rules: [rule("rule-a")],
      receipts: instruments.map((instrument, index) =>
        receipt({
          receiptId: `r${index}`,
          instrument,
          notional: 100,
          contributions: [{ strategyId: "rule-a", accountWeight: 1 }],
        }),
      ),
      positions: instruments.map((instrument) => position(instrument, -10)),
    });
    expect(performance.rules[0]).toMatchObject({
      ruleId: "rule-a",
      sampleSize: 10,
      realizedPnl: -100,
      losingCount: 10,
      evidenceStrength: "repeated_sample",
      suggestedAction: "retire",
      suggestedWeightMultiplier: 0,
    });
  });

  it("downweights a repeated negative rule without retiring it", () => {
    const instruments = ["A", "B", "C", "D", "E"];
    const performance = buildFinanceStrategyRulePerformance({
      asOf: "2026-11-02T00:00:00.000Z",
      rules: [rule("rule-a")],
      receipts: instruments.map((instrument, index) =>
        receipt({
          receiptId: `r${index}`,
          instrument,
          notional: 100,
          contributions: [{ strategyId: "rule-a", accountWeight: 1 }],
        }),
      ),
      positions: instruments.map((instrument) => position(instrument, -10)),
    });
    expect(performance.rules[0]).toMatchObject({
      sampleSize: 5,
      realizedPnl: -50,
      evidenceStrength: "small_sample",
      suggestedAction: "downweight",
      suggestedWeightMultiplier: 0.5,
    });
  });

  it("reports P&L with no rule lineage as unattributed", () => {
    const performance = buildFinanceStrategyRulePerformance({
      asOf: "2026-11-02T00:00:00.000Z",
      rules: [rule("rule-a")],
      receipts: [],
      positions: [position("AAPL", 25)],
    });
    expect(performance.unattributedRealizedPnl).toBe(25);
    expect(performance.rules[0]?.sampleSize).toBe(0);
  });

  it("attributes a reduce (liquidation) receipt by its own notional so exits are judged", () => {
    // A reduce target is a liquidation: budgetFraction * target.weight collapses to
    // zero, so weighting the sale by accountWeight dropped every exit-side receipt
    // and a rule could never be retired for a bad exit. The reduce receipt's own
    // notional is the amount that rule acted on.
    const performance = buildFinanceStrategyRulePerformance({
      asOf: "2026-11-02T00:00:00.000Z",
      rules: [rule("rule-a")],
      receipts: [
        receipt({
          receiptId: "sell-1",
          instrument: "SPY",
          notional: 40_000,
          contributions: [{ strategyId: "rule-a", accountWeight: 0, stance: "reduce" }],
        }),
      ],
      positions: [position("SPY", -1_200)],
    });
    expect(performance.rules[0]).toMatchObject({
      ruleId: "rule-a",
      sampleSize: 1,
      realizedPnl: -1_200,
      losingCount: 1,
    });
    expect(performance.unattributedRealizedPnl).toBe(0);
  });

  it("keeps an accumulate receipt weighted by accountWeight, not by its notional", () => {
    // Guard against the reduce fix leaking into the entry side: an accumulate with
    // a zero accountWeight is genuinely unweighted and must stay unattributed.
    const performance = buildFinanceStrategyRulePerformance({
      asOf: "2026-11-02T00:00:00.000Z",
      rules: [rule("rule-a")],
      receipts: [
        receipt({
          receiptId: "buy-1",
          instrument: "AAPL",
          notional: 10_000,
          contributions: [{ strategyId: "rule-a", accountWeight: 0, stance: "accumulate" }],
        }),
      ],
      positions: [position("AAPL", 500)],
    });
    expect(performance.rules[0]).toMatchObject({ ruleId: "rule-a", sampleSize: 0, realizedPnl: 0 });
    expect(performance.unattributedRealizedPnl).toBe(500);
  });
});

function entry(
  ruleId: string,
  suggestedWeightMultiplier: number,
  overrides: Partial<FinanceStrategyRulePerformanceEntry> = {},
): FinanceStrategyRulePerformanceEntry {
  return {
    ruleId,
    state: "active",
    form: "cross_asset_trend",
    instruments: ["AAPL"],
    attributedReceiptCount: 0,
    attributedNotional: 0,
    closedInstrumentCount: 0,
    realizedPnl: 0,
    winningCount: 0,
    losingCount: 0,
    sampleSize: 0,
    evidenceStrength: "insufficient",
    suggestedAction: "observe",
    suggestedWeightMultiplier,
    reasons: [],
    ...overrides,
  };
}

describe("applyFinanceRulePerformanceToAllocations", () => {
  it("withholds a venue-dropped sleeve to cash and records no rule adjustment", () => {
    const result = applyFinanceRulePerformanceToAllocations({
      allocations: [{ strategyId: "rule-a", budgetFraction: 0.4 }],
      rules: [],
      droppedStrategyIds: new Set(["rule-a"]),
    });
    expect(result.allocations).toEqual([{ strategyId: "rule-a", budgetFraction: 0 }]);
    expect(result.applied).toEqual([]);
  });

  it("leaves an unproven rule at its authorised weight", () => {
    const result = applyFinanceRulePerformanceToAllocations({
      allocations: [{ strategyId: "rule-a", budgetFraction: 0.4 }],
      rules: [entry("rule-a", 1)],
      droppedStrategyIds: new Set(),
    });
    expect(result.allocations[0]?.budgetFraction).toBe(0.4);
    expect(result.applied).toEqual([]);
  });

  it("applies a downweight multiplier and reports the move", () => {
    const result = applyFinanceRulePerformanceToAllocations({
      allocations: [{ strategyId: "rule-a", budgetFraction: 0.4 }],
      rules: [entry("rule-a", 0.5, { suggestedAction: "downweight" })],
      droppedStrategyIds: new Set(),
    });
    expect(result.allocations[0]?.budgetFraction).toBe(0.2);
    expect(result.applied).toEqual([
      {
        ruleId: "rule-a",
        action: "downweight",
        fromBudgetFraction: 0.4,
        toBudgetFraction: 0.2,
      },
    ]);
  });

  it("withholds a retire proposal to cash without retiring the ledger rule", () => {
    // The allocator owns the budget, not the lifecycle: a `retire` proposal withholds this
    // rule's budget to cash while the append-only ledger still records the rule as active.
    const result = applyFinanceRulePerformanceToAllocations({
      allocations: [{ strategyId: "rule-a", budgetFraction: 0.4 }],
      rules: [entry("rule-a", 0, { suggestedAction: "retire" })],
      droppedStrategyIds: new Set(),
    });
    expect(result.allocations[0]?.budgetFraction).toBe(0);
    expect(result.applied[0]?.action).toBe("retire");
  });

  it("never widens an allocation when the state file carries a multiplier above 1", () => {
    const result = applyFinanceRulePerformanceToAllocations({
      allocations: [{ strategyId: "rule-a", budgetFraction: 0.4 }],
      rules: [entry("rule-a", 3)],
      droppedStrategyIds: new Set(),
    });
    expect(result.allocations[0]?.budgetFraction).toBe(0.4);
    expect(result.applied).toEqual([]);
  });

  it("clamps a negative multiplier to a zero budget instead of flipping the sign", () => {
    const result = applyFinanceRulePerformanceToAllocations({
      allocations: [{ strategyId: "rule-a", budgetFraction: 0.4 }],
      rules: [entry("rule-a", -2, { suggestedAction: "downweight" })],
      droppedStrategyIds: new Set(),
    });
    expect(result.allocations[0]?.budgetFraction).toBe(0);
  });

  it("does not touch a sleeve whose rule is not active", () => {
    const result = applyFinanceRulePerformanceToAllocations({
      allocations: [{ strategyId: "rule-a", budgetFraction: 0.4 }],
      rules: [entry("rule-a", 0, { state: "retired", suggestedAction: "observe" })],
      droppedStrategyIds: new Set(),
    });
    expect(result.allocations[0]?.budgetFraction).toBe(0.4);
    expect(result.applied).toEqual([]);
  });
});
