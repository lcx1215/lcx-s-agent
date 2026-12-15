import { describe, expect, it } from "vitest";
import type { Economics } from "../../scripts/operator/lcx-moomoo-paper-economics.ts";
import {
  ITERATION_BOUNDS,
  planStrategyIteration,
} from "../../scripts/operator/lcx-strategy-iteration-plan.ts";

// The planner's value is that a human can predict its output. These tests pin
// the four diagnoses and the bounds, so a future "smarter" tweak that quietly
// widens exposure has to fail here first.

function economics(overrides: {
  returnPct: number | null;
  drawdownPct: number | null;
  fills?: number;
  instruments?: number;
  sessions?: number;
}): Economics {
  return {
    schemaVersion: "lcx_moomoo_paper_economics_v1",
    generatedAt: "2026-12-06T00:00:00.000Z",
    boundary: "read_only_economics_projection_not_promotion_authority",
    venue: "moomoo:paper",
    directory: "/tmp/x",
    window: {
      first: "2026-11-01T00:00:00Z",
      last: "2026-12-01T00:00:00Z",
      sessions: overrides.sessions ?? 26,
    },
    equity: {
      opening: 1000000,
      latest: 1000000,
      totalReturnPct: overrides.returnPct,
      maxDrawdownPct: overrides.drawdownPct,
      samples: 100,
    },
    trades: {
      fills: overrides.fills ?? 203,
      instruments: overrides.instruments ?? 94,
      perSessionAvg: 7.8,
      maxPerSession: 28,
      notionalTotal: 1000000,
    },
    costs: { estimatedUsd: 406, pctOfOpening: 0.04, note: "" },
    thresholds: {
      minFills: 50,
      minSessions: 20,
      minNetReturnPct: 0,
      maxDrawdownPct: 30,
    },
    promotionReadiness: { verdict: "not_ready", checks: [], note: "" },
    gaps: [],
    liveTouched: false,
    providerConfigTouched: false,
    protectedMemoryTouched: false,
  };
}

describe("planStrategyIteration", () => {
  it("concentrates a book that never took risk and still lost", () => {
    const plan = planStrategyIteration({
      economics: economics({ returnPct: -0.0854, drawdownPct: 0.95 }),
    });
    expect(plan.diagnosis).toBe("too_conservative");
    expect(plan.next).not.toBeNull();
    // 94 instruments * 0.05 -> 5, not 94 and not 1
    expect(plan.next!.selection.topN).toBe(5);
    expect(plan.next!.riskBudget.annualisedVolTarget).toBeGreaterThan(0.12);
  });

  it("dilutes a book that drew down too far", () => {
    const plan = planStrategyIteration({
      economics: economics({ returnPct: -10, drawdownPct: 25 }),
      currentTopN: 3,
      currentVolTarget: 0.18,
    });
    expect(plan.diagnosis).toBe("too_aggressive");
    expect(plan.next!.selection.topN).toBe(6);
    expect(plan.next!.riskBudget.annualisedVolTarget).toBeLessThan(0.18);
  });

  it("keeps parameters when the book is working", () => {
    const plan = planStrategyIteration({
      economics: economics({ returnPct: 3, drawdownPct: 12 }),
      currentTopN: 4,
      currentVolTarget: 0.16,
    });
    expect(plan.diagnosis).toBe("working");
    expect(plan.next!.selection.topN).toBe(4);
    expect(plan.next!.riskBudget.annualisedVolTarget).toBe(0.16);
  });

  it("holds rather than thrashes on a mid-drawdown losing streak", () => {
    const plan = planStrategyIteration({
      economics: economics({ returnPct: -2, drawdownPct: 10 }),
      currentTopN: 4,
      currentVolTarget: 0.16,
    });
    expect(plan.diagnosis).toBe("working");
    expect(plan.next!.selection.topN).toBe(4);
  });

  it("plans nothing when there is no evidence", () => {
    const plan = planStrategyIteration({
      economics: economics({ returnPct: null, drawdownPct: null, fills: 0 }),
    });
    expect(plan.diagnosis).toBe("insufficient_data");
    expect(plan.next).toBeNull();
  });

  it("refuses to re-tune on fewer than the session floor even with fills", () => {
    // 2026-12-07 changed top1 vol18→vol26 on a single session's losing streak.
    // Fills were plentiful; the sample was not. The session floor must hold the
    // line where fill count alone cannot.
    const oneSession = planStrategyIteration({
      economics: economics({ returnPct: -0.86, drawdownPct: 1.12, sessions: 1 }),
      currentTopN: 1,
      currentVolTarget: 0.18,
    });
    expect(oneSession.diagnosis).toBe("insufficient_data");
    expect(oneSession.next).toBeNull();

    const twoSessions = planStrategyIteration({
      economics: economics({ returnPct: -1.66, drawdownPct: 3.01, sessions: 2 }),
      currentTopN: 1,
      currentVolTarget: 0.26,
    });
    expect(twoSessions.diagnosis).toBe("insufficient_data");
    expect(twoSessions.next).toBeNull();
  });

  it("resumes planning once the session floor is reached", () => {
    const atFloor = planStrategyIteration({
      economics: economics({
        returnPct: -0.86,
        drawdownPct: 1.12,
        sessions: ITERATION_BOUNDS.minSessions,
      }),
      currentTopN: 1,
      currentVolTarget: 0.18,
    });
    expect(atFloor.diagnosis).toBe("too_conservative");
    expect(atFloor.next).not.toBeNull();
  });

  it("never plans beyond the declared bounds", () => {
    const tiny = planStrategyIteration({
      economics: economics({ returnPct: -1, drawdownPct: 1, instruments: 1000 }),
    });
    expect(tiny.next!.selection.topN).toBeLessThanOrEqual(ITERATION_BOUNDS.maxTopN);
    expect(tiny.next!.selection.topN).toBeGreaterThanOrEqual(ITERATION_BOUNDS.minTopN);
    expect(tiny.next!.riskBudget.annualisedVolTarget).toBeLessThanOrEqual(
      ITERATION_BOUNDS.maxVolTarget,
    );

    const huge = planStrategyIteration({
      economics: economics({ returnPct: -10, drawdownPct: 40 }),
      currentTopN: 20,
      currentVolTarget: 0.35,
    });
    expect(huge.next!.selection.topN).toBeLessThanOrEqual(ITERATION_BOUNDS.maxTopN);
    expect(huge.next!.riskBudget.annualisedVolTarget).toBeGreaterThanOrEqual(
      ITERATION_BOUNDS.minVolTarget,
    );
  });

  it("never claims activation authority", () => {
    const plan = planStrategyIteration({
      economics: economics({ returnPct: -1, drawdownPct: 1 }),
    });
    expect(plan.boundary).toBe("read_only_iteration_plan_not_activation");
    expect(plan.requiresActivation).toBe(true);
  });
});
