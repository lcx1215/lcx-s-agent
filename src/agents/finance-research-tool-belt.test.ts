import { describe, expect, it } from "vitest";
import { buildFinanceResearchToolBelt } from "./finance-research-tool-belt.js";

describe("finance research tool belt", () => {
  const belt = buildFinanceResearchToolBelt({ now: () => 0 });

  it("exposes nine read-only / deterministic-compute research tools", () => {
    const names = belt.tools.map((tool) => tool.function.name).toSorted();
    expect(names).toEqual([
      "finance_analyst_target",
      "finance_answer_grounding",
      "finance_chart_analysis",
      "finance_headline_sentiment",
      "finance_insider_flow",
      "finance_ledger_read",
      "finance_news",
      "finance_news_sentiment_cohort",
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

  it("runs the answer-grounding self-check and flags undeclared prose figures", async () => {
    const answerText =
      'Revenue was 100 and margin was 42%.\n```figures\n[{"kind":"observed","name":"revenue","value":100}]\n```';
    const result = (await belt.executeTool({
      name: "finance_answer_grounding",
      arguments: JSON.stringify({ answerText }),
    })) as { verdict: string; undeclared: string[]; boundary: string };
    // revenue=100 is declared (observed) but there is no snapshot to check it against, and the
    // prose margin 42% is undeclared — the anti-hallucination signal this tool exists for.
    expect(result.verdict).toBe("no_snapshot");
    expect(result.undeclared.length).toBeGreaterThan(0);
    expect(result.boundary).toBe("deterministic_answer_grounding_self_check_not_execution_quote");
  });

  it("turns a scored news cohort into a signal and stays silent on a thin cohort", async () => {
    const positive = (await belt.executeTool({
      name: "finance_news_sentiment_cohort",
      arguments: JSON.stringify({
        observedAt: new Date().toISOString(),
        items: [
          { ageDays: 1, score: 0.6 },
          { ageDays: 2, score: 0.5 },
          { ageDays: 3, score: 0.7 },
          { ageDays: 5, score: 0.4 },
          { ageDays: 8, score: 0.6 },
        ],
      }),
    })) as { signal: { direction: string } | null };
    expect(positive.signal?.direction).toBe("buy");
    // A thin cohort is silence, not a direction (DEFAULT_MIN_NEWS_ARTICLES = 5).
    const silent = (await belt.executeTool({
      name: "finance_news_sentiment_cohort",
      arguments: JSON.stringify({ items: [{ ageDays: 1, score: 0.9 }] }),
    })) as { signal: null };
    expect(silent.signal).toBeNull();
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
