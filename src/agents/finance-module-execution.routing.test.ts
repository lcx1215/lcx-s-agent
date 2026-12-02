import { describe, expect, it } from "vitest";
import { levelsToReturns, quantToolForAction } from "./finance-module-execution.js";

describe("quant action routing into the resident research loop", () => {
  it("routes advanced inferential actions to quant_lab, basic metrics to quant_math", () => {
    // These advanced statistics exist ONLY in quant_lab. Before the routing fix the quant_math
    // module sent every action to the quant_math tool, so they could never run in the resident
    // loop — only in interactive Q&A. This is the regression that keeps them reachable.
    for (const action of [
      "jarque_bera",
      "durbin_watson",
      "adf_test",
      "moments",
      "backtest_overfit_probability",
    ]) {
      expect(quantToolForAction(action), action).toBe("quant_lab");
    }
    for (const action of ["max_drawdown", "sharpe", "position_size", "historical_var"]) {
      expect(quantToolForAction(action), action).toBe("quant_math");
    }
    // Actions whose required inputs the resident loop cannot supply must NOT be routed to
    // quant_lab: they would fail with a missing argument. They stay interactive-only.
    for (const action of [
      "deflated_sharpe",
      "expected_max_sharpe",
      "adjust_p_values",
      "spurious_regression_check",
      "correlation_test",
    ]) {
      expect(quantToolForAction(action), action).toBe("quant_math");
    }
    // Missing / unknown actions keep the historical quant_math behaviour.
    expect(quantToolForAction(undefined)).toBe("quant_math");
    expect(quantToolForAction("not_a_real_action")).toBe("quant_math");
  });

  it("feeds quant_lab returns, not price levels, so Sharpe-family math has the right input", () => {
    const levels = [100, 110, 99];
    const returns = levelsToReturns(levels);
    expect(returns).toHaveLength(2);
    expect(returns[0]).toBeCloseTo(0.1, 10);
    expect(returns[1]).toBeCloseTo(-0.1, 10);
    // A non-positive or non-finite level cannot form a return; skip it rather than emit NaN/Inf.
    expect(levelsToReturns([100, 0, 110, Number.NaN, 121])).toEqual([-1]);
    expect(levelsToReturns([100])).toEqual([]);
  });
});
