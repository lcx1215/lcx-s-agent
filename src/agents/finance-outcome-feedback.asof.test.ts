import { describe, expect, it, vi } from "vitest";
import type { FinanceExecutionReceipt } from "./finance-execution-adapter.js";

// Capture what the reader actually projects. We mock both the account read and the projection so
// the test isolates the asOf cutoff in readFinanceOutcomeFeedback, without needing a fully valid
// receipt schema (which projectFinancePositions would otherwise require).
const accountRead = vi.fn(async (_args?: unknown) => ({
  ledger: { positions: [] },
  receipts: [] as FinanceExecutionReceipt[],
  adjustments: [] as Array<{ recordedAt: string }>,
}));
const projectedReceipts = vi.fn((_receipts?: readonly FinanceExecutionReceipt[]) => ({
  positions: [],
}));

vi.mock("./finance-position-ledger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./finance-position-ledger.js")>();
  return {
    ...actual,
    readFinanceAccountPositionLedger: (...args: unknown[]) => accountRead(...(args as [])),
    projectFinancePositions: (params: { receipts: readonly FinanceExecutionReceipt[] }) => {
      projectedReceipts(params.receipts);
      return { positions: [] };
    },
  };
});

import { readFinanceOutcomeFeedback } from "./finance-outcome-feedback.js";

function fillReceipt(instrument: string, filledAt: string) {
  return {
    instrument,
    venue: "moomoo:paper",
    fill: { filledAt },
  } as unknown as FinanceExecutionReceipt;
}

const allReceipts = [
  fillReceipt("AAPL", "2026-10-01T20:00:00Z"),
  fillReceipt("MSFT", "2026-11-01T20:00:00Z"),
  fillReceipt("NVDA", "2026-11-02T20:00:00Z"),
];

describe("readFinanceOutcomeFeedback asOf cutoff (account branch)", () => {
  it("projects only receipts at or before asOf, not the whole account history", async () => {
    accountRead.mockResolvedValue({
      ledger: { positions: [] },
      receipts: allReceipts,
      adjustments: [],
    } as never);
    projectedReceipts.mockClear();

    await readFinanceOutcomeFeedback({
      directory: "/tmp/lcx-outcome-asof",
      asOf: "2026-10-15T00:00:00.000Z",
      venue: "moomoo:paper",
      accountId: "2942168",
    });
    expect(projectedReceipts).toHaveBeenCalledOnce();
    expect(projectedReceipts.mock.calls[0][0]).toHaveLength(1); // only the October fill

    await readFinanceOutcomeFeedback({
      directory: "/tmp/lcx-outcome-asof",
      asOf: "2026-11-03T00:00:00.000Z",
      venue: "moomoo:paper",
      accountId: "2942168",
    });
    expect(projectedReceipts.mock.calls[1][0]).toHaveLength(3); // all fills
  });

  it("does not project any receipt when asOf is invalid (fail-closed at the cutoff)", async () => {
    accountRead.mockResolvedValue({
      ledger: { positions: [] },
      receipts: allReceipts,
      adjustments: [],
    } as never);
    projectedReceipts.mockClear();
    const result = await readFinanceOutcomeFeedback({
      directory: "/tmp/lcx-outcome-asof",
      asOf: "not-a-date",
      venue: "moomoo:paper",
      accountId: "2942168",
    });
    // The outer catch converts the error to unavailable(); what matters for safety is that no
    // unfiltered receipts were projected into a risk decision.
    expect(projectedReceipts).not.toHaveBeenCalled();
    expect(result.riskMultiplier).toBe(1);
  });
});
