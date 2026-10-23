import { describe, expect, it } from "vitest";
import { buildFinanceResearchToolBelt } from "./finance-research-tool-belt.js";

describe("finance research tool belt", () => {
  const belt = buildFinanceResearchToolBelt({ now: () => 0 });

  it("exposes seven read-only / deterministic-compute research tools", () => {
    const names = belt.tools.map((tool) => tool.function.name).toSorted();
    expect(names).toEqual([
      "finance_analyst_target",
      "finance_chart_analysis",
      "finance_headline_sentiment",
      "finance_insider_flow",
      "finance_ledger_read",
      "finance_news",
      "finance_realtime_refresh",
    ]);
    for (const tool of belt.tools) {
      expect(tool.type).toBe("function");
      expect(tool.function.parameters).toBeTruthy();
    }
  });

  it("scores a headline with the deterministic lexicon and stays silent on no term", async () => {
    expect(
      await belt.executeTool({
        name: "finance_headline_sentiment",
        arguments: '{"text":"Company beats estimates, raises guidance"}',
      }),
    ).toMatchObject({ score: expect.any(Number) });
    const positive = (await belt.executeTool({
      name: "finance_headline_sentiment",
      arguments: '{"text":"beats raises record"}',
    })) as { score: number };
    expect(positive.score).toBeGreaterThan(0);
    const silent = (await belt.executeTool({
      name: "finance_headline_sentiment",
      arguments: '{"text":"the meeting was held on tuesday"}',
    })) as { score: null };
    expect(silent.score).toBeNull();
  });

  it("computes an insider-flow signal and withholds on stale or empty input", async () => {
    const observedAt = new Date().toISOString();
    const recent = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10);
    const bought = (await belt.executeTool({
      name: "finance_insider_flow",
      arguments: JSON.stringify({
        observedAt,
        transactions: [
          { transactionDate: recent, change: 1000, transactionCode: "P" },
          { transactionDate: recent, change: 500, transactionCode: "P" },
        ],
      }),
    })) as { signal: { direction: string } };
    expect(bought.signal.direction).toBe("buy");
    const stale = (await belt.executeTool({
      name: "finance_insider_flow",
      arguments: JSON.stringify({
        observedAt,
        transactions: [{ transactionDate: "2020-01-02", change: 1000, transactionCode: "P" }],
      }),
    })) as { signal: { direction: string } };
    expect(stale.signal.direction).toBe("hold");
  });

  it("computes an analyst-target signal and stays silent inside the deadband", async () => {
    const upside = (await belt.executeTool({
      name: "finance_analyst_target",
      arguments: JSON.stringify({
        currentPrice: 100,
        avgTarget: 130,
        analystCount: 20,
        window: "12m",
      }),
    })) as { signal: { direction: string } };
    expect(upside.signal.direction).toBe("buy");
    const flat = (await belt.executeTool({
      name: "finance_analyst_target",
      arguments: JSON.stringify({
        currentPrice: 100,
        avgTarget: 101,
        analystCount: 20,
        window: "12m",
      }),
    })) as { signal: { direction: string } };
    expect(flat.signal.direction).toBe("hold");
  });

  it("rejects a missing instrument for chart analysis", async () => {
    expect(await belt.executeTool({ name: "finance_chart_analysis", arguments: "{}" })).toEqual({
      error: "instrument is required",
    });
  });

  it("rejects a missing instrument", async () => {
    expect(await belt.executeTool({ name: "finance_realtime_refresh", arguments: "{}" })).toEqual({
      error: "instrument is required",
    });
  });

  it("rejects invalid JSON arguments", async () => {
    expect(await belt.executeTool({ name: "finance_news", arguments: "not-json" })).toEqual({
      error: "arguments must be valid JSON",
    });
  });

  it("rejects an unknown tool", async () => {
    expect(await belt.executeTool({ name: "nope", arguments: '{"instrument":"AAPL"}' })).toEqual({
      error: "unknown tool nope",
    });
  });
});
