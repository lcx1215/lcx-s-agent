import { describe, expect, it } from "vitest";
import {
  deriveDirectionalCalibrationFloor,
  type DirectionalOutcomeSample,
} from "./finance-calibrated-floor.js";

/** `n` samples at one conviction, `wins` of them correct. */
function at(conviction: number, n: number, wins: number): DirectionalOutcomeSample[] {
  return Array.from({ length: n }, (_unused, i) => ({
    conviction,
    outcome: i < wins ? (1 as const) : (0 as const),
  }));
}

describe("deriveDirectionalCalibrationFloor", () => {
  it("refuses to invent a floor when there is no data", () => {
    const result = deriveDirectionalCalibrationFloor([]);
    expect(result.floor).toBeNull();
    expect(result.basis).toMatch(/no scored directional samples/);
  });

  it("derives a calibration floor from the lowest conviction bucket meeting the hit-rate baseline", () => {
    const samples = [
      ...at(0.2, 5, 1), // 0.20 - loses
      ...at(0.3, 5, 2), // 0.40 - loses
      ...at(0.5, 5, 4), // 0.80 - wins
      ...at(0.7, 5, 5), // 1.00 - wins
    ];
    const result = deriveDirectionalCalibrationFloor(samples);
    // 2026-11-24: a bucket qualifies on its one-sided 95% Wilson lower bound, not its point rate.
    // 4/5 at 0.5 has a lower bound of ~0.44, so the floor is the 5/5 bucket at 0.7 (bound ~0.65).
    expect(result.floor).toBe(0.7);
    expect(result.samplesUsed).toBe(20);
  });

  it("returns null when no bucket meets the directional hit-rate baseline", () => {
    const samples = [...at(0.2, 10, 1), ...at(0.4, 10, 3)];
    const result = deriveDirectionalCalibrationFloor(samples);
    expect(result.floor).toBeNull();
    expect(result.basis).toMatch(/none met the directional hit-rate baseline/);
  });

  it("distrusts a lucky low bucket when a higher one fails", () => {
    // 0.30 looks great on five samples, 0.50 is poor. Trusting the low bucket
    // would set the bar using the one lucky draw.
    const samples = [...at(0.3, 5, 4), ...at(0.5, 5, 1)];
    const result = deriveDirectionalCalibrationFloor(samples);
    expect(result.floor).toBeNull();
    // 4/5 no longer qualifies at its lower bound, so no bucket meets the baseline at all.
    expect(result.basis).toMatch(/not monotonic|none met the directional hit-rate baseline/);
  });

  it("ignores buckets too thin to mean anything", () => {
    // Two perfect calls at 0.2 is not evidence; nine of ten at 0.6 is (lower bound ~0.65).
    const samples = [...at(0.2, 2, 2), ...at(0.6, 10, 9)];
    const result = deriveDirectionalCalibrationFloor(samples);
    expect(result.floor).toBe(0.6);
  });

  it("requires every bucket above the floor to hold, not just the lowest", () => {
    const samples = [...at(0.5, 5, 5), ...at(0.6, 5, 1)];
    const result = deriveDirectionalCalibrationFloor(samples);
    expect(result.floor).toBeNull();
  });

  it("exposes the buckets so the number can be argued with", () => {
    const result = deriveDirectionalCalibrationFloor([...at(0.5, 5, 4), ...at(0.7, 5, 5)]);
    expect(result.buckets.length).toBeGreaterThan(0);
    expect(result.buckets[0]?.n).toBeGreaterThan(0);
  });

  it("drops malformed samples rather than scoring them", () => {
    const samples: DirectionalOutcomeSample[] = [
      { conviction: Number.NaN, outcome: 1 },
      { conviction: 1.5, outcome: 1 },
      ...at(0.6, 5, 4),
    ];
    const result = deriveDirectionalCalibrationFloor(samples);
    expect(result.samplesUsed).toBe(5);
  });
});
