import { describe, expect, it } from "vitest";
import { measuredEdgeRiskFraction, resizedReviewedIntent } from "./finance-intraday-execution.js";

const input = {
  strategyRule: "opening_range_breakdown_short_v1",
  strategyBinding: { declarationRef: "d".repeat(64), activationRef: "a".repeat(64) },
} as unknown as Parameters<typeof measuredEdgeRiskFraction>[1];

const method = (overrides: Record<string, unknown> = {}) => ({
  ruleId: "opening_range_breakdown_short_v1",
  declarationRef: "d".repeat(64),
  activationRef: "a".repeat(64),
  matchedLotCount: 40,
  fullyClosedEntryCount: 20,
  netPnlMean: 10,
  netPnlStandardError: 1,
  netPnlWinRate: 0.6,
  netMatchedPnl: 400,
  ...overrides,
});

describe("measured edge risk fraction", () => {
  it("returns a shrinking multiplier only for the exact rule version cohort", async () => {
    const read = async () => ({
      status: "present",
      accounts: [{ methodPerformance: { methods: [method({ netPnlMean: -2 })] } }],
    });
    expect(await measuredEdgeRiskFraction("/tmp/none", input, read)).toBe(0.5);
    expect(
      await measuredEdgeRiskFraction("/tmp/none", input, async () => ({
        status: "present",
        accounts: [{ methodPerformance: { methods: [method()] } }],
      })),
    ).toBeUndefined();
  });
  it("leaves the declared fraction when the cohort is absent, unverified, or unreadable", async () => {
    expect(
      await measuredEdgeRiskFraction("/tmp/none", input, async () => ({
        status: "present",
        accounts: [{ methodPerformance: { methods: [method({ ruleId: "other" })] } }],
      })),
    ).toBeUndefined();
    expect(
      await measuredEdgeRiskFraction("/tmp/none", input, async () => ({
        status: "present",
        accounts: [{ methodPerformance: { methods: [method({ netMatchedPnl: null })] } }],
      })),
    ).toBeUndefined();
    expect(
      await measuredEdgeRiskFraction("/tmp/none", input, async () => {
        throw new Error("broker read unavailable");
      }),
    ).toBeUndefined();
    expect(
      await measuredEdgeRiskFraction("/tmp/none", input, async () => ({ status: "absent" })),
    ).toBeUndefined();
  });
});

describe("reviewed-size binding", () => {
  const base = { reviewedQuantity: 100, reviewedNotional: 1_000, nextPrice: 10, side: "sell" };
  it("lets a reviewed sell proposal shrink but never grow", () => {
    expect(resizedReviewedIntent({ ...base, nextQuantity: 50, allowShrink: true })).toBe(false);
    expect(resizedReviewedIntent({ ...base, nextQuantity: 50 })).toBe(true);
    expect(resizedReviewedIntent({ ...base, nextQuantity: 120, allowShrink: true })).toBe(true);
  });
});
