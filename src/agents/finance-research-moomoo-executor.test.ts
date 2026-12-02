import { describe, expect, it, vi } from "vitest";
import type { FinanceResearchPlacementResult } from "./finance-research-execution-bridge.js";

const runMock = vi.fn(async (_request?: unknown) => ({
  ok: true as const,
  receipt: { receiptId: "r1" },
  notes: [] as readonly string[],
}));

vi.mock("./finance-moomoo-run.js", () => ({
  runFinanceMoomooOrder: (request: unknown) => runMock(request),
}));

function lastRequest(): Record<string, unknown> {
  const call = runMock.mock.calls.at(-1);
  return (call?.[0] ?? {}) as Record<string, unknown>;
}

import { createFinanceResearchMoomooPaperExecutor } from "./finance-research-moomoo-executor.js";

const baseRequest = {
  conclusion: { conclusionId: "c1", instrument: "AAPL", direction: "buy" as const },
  market: { referencePrice: 100, referencePriceAt: "2026-11-20T00:00:00.000Z" },
  equity: 100_000,
  runAuthorizationId: "run-1",
  budget: {
    automation: "attended" as const,
    allowedInstruments: ["AAPL"],
    maxOrderNotional: 50_000,
    maxInstrumentNotional: 50_000,
    maxOrdersPerRun: 1,
  },
  instruments: ["AAPL"],
};

describe("createFinanceResearchMoomooPaperExecutor", () => {
  it("pins mode to paper and forwards the judged request unchanged", async () => {
    runMock.mockClear();
    const executor = createFinanceResearchMoomooPaperExecutor();
    await executor(baseRequest as never);
    expect(runMock).toHaveBeenCalledOnce();
    const sent = lastRequest();
    expect(sent.mode).toBe("paper");
    expect(sent.conclusion).toBe(baseRequest.conclusion);
    expect(sent.runAuthorizationId).toBe("run-1");
  });

  it("forwards controller-injected bridge/readiness/state dir", async () => {
    runMock.mockClear();
    const bridge = { marker: "fake-bridge" } as never;
    const readiness = { marker: "fake-readiness" } as never;
    const executor = createFinanceResearchMoomooPaperExecutor({
      bridge,
      readiness,
      credentialStateDirectory: "/tmp/state",
    });
    await executor(baseRequest as never);
    const sent = lastRequest();
    expect(sent.bridge).toBe(bridge);
    expect(sent.readiness).toBe(readiness);
    expect(sent.credentialStateDirectory).toBe("/tmp/state");
    expect(sent.mode).toBe("paper");
  });

  it("returns a refusal verbatim without widening or retrying", async () => {
    runMock.mockClear();
    const refusal = {
      ok: false as const,
      stage: "readiness" as const,
      refusals: ["opend_reachable"],
    };
    runMock.mockResolvedValueOnce(refusal as never);
    const executor = createFinanceResearchMoomooPaperExecutor();
    const result: FinanceResearchPlacementResult = await executor(baseRequest as never);
    expect(result).toEqual(refusal);
    expect(runMock).toHaveBeenCalledOnce();
  });

  it("never allows a live mode to reach the moomoo run adapter", async () => {
    runMock.mockClear();
    const executor = createFinanceResearchMoomooPaperExecutor();
    // Even if a caller somehow puts mode on the request, the executor overwrites it.
    await executor({ ...baseRequest, mode: "live" } as never);
    const sent = lastRequest();
    expect(sent.mode).toBe("paper");
  });
});
