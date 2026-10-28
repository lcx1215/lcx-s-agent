import { describe, expect, it } from "vitest";
import { createFinanceMarketRegimeReadTool } from "./finance-market-regime-read-tool.js";

async function callTool(args: unknown): Promise<Record<string, unknown>> {
  const tool = createFinanceMarketRegimeReadTool();
  // execute is declared on AnyAgentTool; run it and read the jsonResult payload.
  const result = (await tool.execute("call-id", args)) as unknown as {
    details: Record<string, unknown>;
  };
  return result.details;
}

describe("finance_market_regime_read tool", () => {
  it("returns a strategy-agnostic readout for a valid series", async () => {
    const series = [
      ...Array.from({ length: 20 }, () => -0.02 + (Math.random() - 0.5) * 0.005),
      ...Array.from({ length: 20 }, () => 0.02 + (Math.random() - 0.5) * 0.005),
    ];
    const details = await callTool({ series });
    expect(details.ok).toBe(true);
    expect(details.status).toBe("ok");
    expect(details.boundary).toBe("regime_is_distribution_order_not_a_trading_stance");
    expect(details.notTouched).toBeInstanceOf(Array);
    expect(details.inputObservations).toBe(40);
    expect(details.currentLabel).toBe("highest");
    expect(details.labels).toEqual(["lowest", "mid", "highest"]);
    const occupancy = details.occupancy as number[];
    expect(occupancy.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 5);
  });

  it("rejects a missing/non-array series without touching anything", async () => {
    const details = await callTool({});
    expect(details.ok).toBe(false);
    expect(details.status).toBe("rejected");
    expect(details.reason).toBe("series_required");
    expect(details.boundary).toBe("regime_is_distribution_order_not_a_trading_stance");
  });

  it("rejects a series containing non-numeric values", async () => {
    const details = await callTool({ series: [0.01, -0.01, "not-a-number", 0.02] });
    expect(details.ok).toBe(false);
    expect(details.status).toBe("rejected");
    expect(details.reason).toBe("series_must_be_numeric");
  });

  it("honours an explicit state count", async () => {
    const series = Array.from({ length: 40 }, (_, i) =>
      i < 20 ? -0.02 + (Math.random() - 0.5) * 0.004 : 0.02 + (Math.random() - 0.5) * 0.004,
    );
    const details = await callTool({ series, states: 2 });
    expect(details.ok).toBe(true);
    expect(details.stateCount).toBe(2);
    expect(details.labels).toEqual(["lowest", "highest"]);
  });
});
