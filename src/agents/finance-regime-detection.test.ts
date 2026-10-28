import { describe, expect, it } from "vitest";
import { detectFinanceMarketRegime } from "./finance-regime-detection.js";

describe("detectFinanceMarketRegime", () => {
  it("reports a generic, non-locking readout for a clear two-regime series", () => {
    const series = [
      ...Array.from({ length: 20 }, () => -0.02 + (Math.random() - 0.5) * 0.005),
      ...Array.from({ length: 20 }, () => 0.02 + (Math.random() - 0.5) * 0.005),
    ];
    const result = detectFinanceMarketRegime(series);
    expect(result.status).toBe("ok");
    expect(result.stateCount).toBe(3);
    expect(result.labels).toEqual(["lowest", "mid", "highest"]);
    expect(result.currentState).toBeGreaterThanOrEqual(0);
    expect(result.currentState).toBeLessThan(3);
    expect(result.currentLabel).toBe(result.labels?.[result.currentState ?? 0]);
    expect(result.currentPosterior).toBeGreaterThanOrEqual(0);
    expect(result.currentPosterior).toBeLessThanOrEqual(1);
    expect(result.observations).toBe(40);
    // The trailing cluster is the higher-return regime, so the latest state ranks highest.
    expect(result.currentLabel).toBe("highest");
    const occupancySum = (result.occupancy ?? []).reduce((sum, value) => sum + value, 0);
    expect(occupancySum).toBeCloseTo(1, 5);
  });

  it("returns unknown instead of throwing on too few observations", () => {
    const result = detectFinanceMarketRegime([0.01, -0.01, 0.02, -0.02, 0.01, -0.01, 0.03]);
    expect(result.status).toBe("unknown");
    expect(result.reason).toBe("insufficient_observations");
  });

  it("filters non-finite values but still fits when enough remain", () => {
    const series = [
      ...Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? -0.015 : 0.015)),
      Number.NaN,
      Number.POSITIVE_INFINITY,
      ...Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? -0.015 : 0.015)),
    ];
    const result = detectFinanceMarketRegime(series);
    expect(result.status).toBe("ok");
    expect(result.observations).toBe(40);
  });

  it("honours an explicit state count", () => {
    const series = Array.from({ length: 40 }, (_, i) =>
      i < 20 ? -0.02 + (Math.random() - 0.5) * 0.004 : 0.02 + (Math.random() - 0.5) * 0.004,
    );
    const result = detectFinanceMarketRegime(series, { states: 2 });
    expect(result.status).toBe("ok");
    expect(result.stateCount).toBe(2);
    expect(result.labels).toEqual(["lowest", "highest"]);
  });
});
