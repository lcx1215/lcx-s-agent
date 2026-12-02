import { describe, expect, it } from "vitest";
import type { FinanceExecutionReceipt } from "./finance-execution-adapter.js";
import { summarizeFinanceOutcomeFeedback } from "./finance-outcome-feedback.js";
import type { FinancePosition } from "./finance-position-ledger.js";

function position(instrument: string, realizedPnl: number): FinancePosition {
  return { instrument, quantity: 0, averageCost: 0, realizedPnl };
}

function receipt(instrument: string, at: string): FinanceExecutionReceipt {
  return {
    instrument,
    adapterKind: "venue",
    venue: "moomoo:paper",
    fill: { filledAt: at },
  } as unknown as FinanceExecutionReceipt;
}

describe("summarizeFinanceOutcomeFeedback", () => {
  it("does not require history and leaves risk unchanged when no outcome is closed", () => {
    const result = summarizeFinanceOutcomeFeedback({
      positions: [],
      receipts: [],
    });
    expect(result).toMatchObject({
      status: "read",
      closedOutcomeCount: 0,
      riskMultiplier: 1,
      reason: "no_closed_outcomes",
      executionAuthority: "none",
    });
  });

  // 2026-11-24 thresholds: 5 losses in a row -> 0.75, 8 -> 0.5, net negative needs 10 closes.
  it("leaves risk unchanged after three consecutive realized losses", () => {
    const result = summarizeFinanceOutcomeFeedback({
      positions: [position("AAPL", -500), position("MSFT", -300), position("NVDA", -200)],
      receipts: [
        receipt("AAPL", "2026-10-01T20:00:00Z"),
        receipt("MSFT", "2026-10-02T20:00:00Z"),
        receipt("NVDA", "2026-10-03T20:00:00Z"),
      ],
    });
    expect(result).toMatchObject({
      closedOutcomeCount: 3,
      netRealizedPnl: -1000,
      consecutiveLosses: 3,
      riskMultiplier: 1,
      reason: "no_reduction",
    });
    expect(result.recent.map((row) => row.instrument)).toEqual(["NVDA", "MSFT", "AAPL"]);
  });

  it("reduces risk after five consecutive realized losses", () => {
    const names = ["AAPL", "MSFT", "NVDA", "AMD", "MU"];
    const result = summarizeFinanceOutcomeFeedback({
      positions: names.map((name) => position(name, -100)),
      receipts: names.map((name, index) => receipt(name, `2026-10-0${index + 1}T20:00:00Z`)),
    });
    expect(result).toMatchObject({
      closedOutcomeCount: 5,
      consecutiveLosses: 5,
      riskMultiplier: 0.75,
      reason: "consecutive_losses_reduced",
    });
  });

  it("reduces risk to half after eight consecutive realized losses", () => {
    const names = ["AAPL", "MSFT", "NVDA", "AMD", "MU", "INTC", "QCOM", "TXN"];
    const result = summarizeFinanceOutcomeFeedback({
      positions: names.map((name) => position(name, -100)),
      receipts: names.map((name, index) => receipt(name, `2026-10-0${index + 1}T20:00:00Z`)),
    });
    expect(result).toMatchObject({
      closedOutcomeCount: 8,
      consecutiveLosses: 8,
      riskMultiplier: 0.5,
      reason: "consecutive_losses_halved",
    });
  });

  it("restores full risk after a winning close breaks the loss streak", () => {
    const result = summarizeFinanceOutcomeFeedback({
      positions: [
        position("AAPL", -100),
        position("MSFT", -100),
        position("NVDA", -100),
        position("AMD", 400),
      ],
      receipts: [
        receipt("AAPL", "2026-10-01T20:00:00Z"),
        receipt("MSFT", "2026-10-02T20:00:00Z"),
        receipt("NVDA", "2026-10-03T20:00:00Z"),
        receipt("AMD", "2026-10-04T20:00:00Z"),
      ],
    });
    expect(result).toMatchObject({
      consecutiveLosses: 0,
      netRealizedPnl: 100,
      riskMultiplier: 1,
      reason: "no_reduction",
    });
  });

  it("keeps a reduced multiplier when cumulative net is negative even after a recent win", () => {
    const losers = ["AAPL", "MSFT", "NVDA", "AMD", "INTC", "QCOM", "TXN", "ADI", "AMAT"];
    const result = summarizeFinanceOutcomeFeedback({
      positions: [...losers.map((name) => position(name, -500)), position("MU", 100)],
      receipts: [
        ...losers.map((name, index) => receipt(name, `2026-09-${10 + index}T20:00:00Z`)),
        receipt("MU", "2026-10-02T20:00:00Z"),
      ],
    });
    expect(result).toMatchObject({
      closedOutcomeCount: 10,
      netRealizedPnl: -4400,
      consecutiveLosses: 0,
      riskMultiplier: 0.75,
      reason: "negative_net_realized_pnl",
    });
  });

  it("uses policy thresholds instead of fixed numbers", () => {
    const result = summarizeFinanceOutcomeFeedback({
      positions: [
        position("AAPL", -100),
        position("MSFT", -100),
        position("NVDA", -100),
        position("AMD", -100),
      ],
      receipts: [
        receipt("AAPL", "2026-10-01T20:00:00Z"),
        receipt("MSFT", "2026-10-02T20:00:00Z"),
        receipt("NVDA", "2026-10-03T20:00:00Z"),
        receipt("AMD", "2026-10-04T20:00:00Z"),
      ],
      policy: {
        reduceAfterConsecutiveLosses: 2,
        halfAfterConsecutiveLosses: 4,
        reducedMultiplier: 0.8,
        halfMultiplier: 0.4,
      },
    });
    expect(result).toMatchObject({
      consecutiveLosses: 4,
      riskMultiplier: 0.4,
      reason: "consecutive_losses_halved",
    });
  });

  it("does not count a flat position without a receipt that proves when it closed", () => {
    const result = summarizeFinanceOutcomeFeedback({
      positions: [position("AAPL", -500)],
      receipts: [],
    });
    expect(result.closedOutcomeCount).toBe(0);
    expect(result.riskMultiplier).toBe(1);
  });
});
