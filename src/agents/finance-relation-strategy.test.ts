import { describe, expect, it } from "vitest";
import type { FinanceDiscovery } from "./finance-opportunity-discovery.js";
import {
  buildRelationFollowRuleDeclaration,
  buildRelationStrategies,
  makePairZScoreSignal,
} from "./finance-relation-strategy.js";

function discoveryWith(relation: FinanceDiscovery["relations"][number]): FinanceDiscovery {
  return {
    schemaVersion: "lcx_finance_discovery_v1",
    asOf: "2026-12-31T00:00:00.000Z",
    boundary: "opportunity_candidates_not_orders",
    executionAuthority: "none",
    poolSize: 2,
    pairs: [],
    anomalies: [],
    relations: [relation],
  };
}

describe("finance-relation-strategy", () => {
  it("builds a pair strategy from a concurrent relation and flips legs on z-score", () => {
    const discovery = discoveryWith({
      id: "relation:AAA:BBB:2026-12-30",
      kind: "concurrent_relation",
      instruments: ["AAA", "BBB"],
      label: "AAA/BBB return regression survives FDR",
      evidence: [],
      falsifier: "x",
      nextCheck: "y",
      boundary: "opportunity_candidates_not_orders",
      executionAuthority: "none",
    });
    const candidates = buildRelationStrategies(discovery);
    expect(candidates).toHaveLength(1);
    expect(candidates[0].candidateId).toBe("pair_AAA_BBB");
    expect(candidates[0].ruleId).toBe("relation_pair_AAA_BBB_v1");
    const dates = Array.from(
      { length: 70 },
      (_, i) => `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
    );
    // AAA diverges upward from BBB in the last bar -> short AAA / long BBB.
    const a = Array.from({ length: 70 }, () => 100);
    const b = Array.from({ length: 70 }, () => 100);
    a[68] = 130;
    const weights = candidates[0].signal({
      dates,
      closesByInstrument: new Map([
        ["AAA", a],
        ["BBB", b],
      ]),
      index: 69,
    }) as Map<string, number>;
    expect(weights.get("AAA")).toBeLessThan(0);
    expect(weights.get("BBB")).toBeGreaterThan(0);
  });

  it("builds a long-only follower signal from a lead-lag relation", () => {
    const discovery = discoveryWith({
      id: "leadlag:AAA:BBB:2026-12-30",
      kind: "lead_lag_relation",
      instruments: ["AAA", "BBB"],
      label:
        "AAA shows statistical predictive precedence over BBB (leader leads by 2 session(s), r=0.5, Granger F=9)",
      evidence: [],
      falsifier: "x",
      nextCheck: "y",
      boundary: "opportunity_candidates_not_orders",
      executionAuthority: "none",
    });
    const candidates = buildRelationStrategies(discovery);
    expect(candidates).toHaveLength(1);
    expect(candidates[0].candidateId).toBe("leadlag_AAA_BBB_2");
    const dates = Array.from({ length: 10 }, (_, i) => `2026-01-0${i + 1}`);
    const leader = [100, 100, 100, 110, 120];
    const weights = candidates[0].signal({
      dates,
      closesByInstrument: new Map([
        ["AAA", leader],
        ["BBB", [50, 50, 50, 50, 50]],
      ]),
      index: 4,
    }) as Map<string, number>;
    expect(weights.get("BBB")).toBe(1);
  });

  it("builds a native long-only declaration for passed lead-lag relations only", () => {
    const passed = {
      candidateId: "leadlag_IWM_SPY_2",
      ruleId: "relation_leadlag_IWM_SPY_v1",
      instruments: ["IWM", "SPY"] as readonly [string, string],
      kind: "lead_lag_relation",
      deflatedSharpeRatio: 0.98,
      probabilityOfBacktestOverfitting: 0.2,
      trials: 10,
    };
    const declaration = buildRelationFollowRuleDeclaration({
      passed,
      observedAt: "2026-12-31T00:00:00.000Z",
    });
    expect(declaration.form).toBe("relation_lead_lag_follow");
    expect((declaration.body as Record<string, unknown>).frozenRule).toEqual({
      leader: "IWM",
      follower: "SPY",
      lagSessions: 2,
    });
    expect(() =>
      buildRelationFollowRuleDeclaration({
        passed: { ...passed, kind: "concurrent_relation" },
        observedAt: "2026-12-31T00:00:00.000Z",
      }),
    ).toThrow(/short pair legs/u);
  });

  it("returns no weights before the pair lookback is available", () => {
    const signal = makePairZScoreSignal("AAA", "BBB");
    const weights = signal({
      dates: ["2026-01-01", "2026-01-02"],
      closesByInstrument: new Map([
        ["AAA", [100, 101]],
        ["BBB", [100, 100]],
      ]),
      index: 1,
    }) as Map<string, number>;
    expect(weights.size).toBe(0);
  });
});
