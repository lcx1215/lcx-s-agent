import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { appendFinanceBars } from "./finance-bar-ledger.js";
import { buildFinanceResearchToolBelt } from "./finance-research-tool-belt.js";

describe("finance research tool belt", () => {
  const belt = buildFinanceResearchToolBelt({ now: () => 0 });

  it("exposes nineteen read-only / deterministic-compute research tools", () => {
    const names = belt.tools.map((tool) => tool.function.name).toSorted();
    expect(names).toEqual([
      "finance_analyst_target",
      "finance_answer_grounding",
      "finance_calibration_brier",
      "finance_calibration_read",
      "finance_chart_analysis",
      "finance_discover_opportunities",
      "finance_headline_sentiment",
      "finance_insider_flow",
      "finance_ledger_read",
      "finance_macro_trend",
      "finance_news",
      "finance_news_sentiment_cohort",
      "finance_price_history",
      "finance_realtime_refresh",
      "finance_signal_fusion",
      "finance_stock_analysis_score",
      "finance_strategy_rule_ledger_read",
      "finance_thesis_ledger_read",
      "quant_lab",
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

  it("reads a bounded recorded price history for deterministic statistics", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-research-bars-"));
    try {
      await appendFinanceBars(directory, {
        instrument: "SPY",
        derivation: "ohlcv",
        provenance: { origin: "fixture", sourceUrlOrArtifact: "fixture://prices" },
        observedAt: "2026-09-20T20:00:00.000Z",
        bars: Array.from({ length: 30 }, (_, index) => ({
          date: `2026-08-${String(index + 1).padStart(2, "0")}`,
          open: 100 + index,
          high: 100 + index,
          low: 100 + index,
          close: 100 + index,
        })),
      });
      const scoped = buildFinanceResearchToolBelt({
        now: () => Date.parse("2026-09-21T00:00:00.000Z"),
        directory,
      });
      const history = (await scoped.executeTool({
        name: "finance_price_history",
        arguments: JSON.stringify({ instrument: "SPY", limit: 20 }),
      })) as {
        status: string;
        barCount: number;
        closes: number[];
        simpleReturns: number[];
        firstDate: string;
        lastDate: string;
      };
      expect(history).toMatchObject({
        status: "ok",
        barCount: 20,
        firstDate: "2026-08-11",
        lastDate: "2026-08-30",
      });
      expect(history.closes).toHaveLength(20);
      expect(history.simpleReturns).toHaveLength(19);
      expect(history.closes.at(-1)).toBe(129);
      const withBars = (await scoped.executeTool({
        name: "finance_price_history",
        arguments: JSON.stringify({ instrument: "SPY", limit: 20, includeBars: true }),
      })) as { bars: Array<Record<string, number | string>> };
      expect(withBars.bars).toHaveLength(20);
      expect(withBars.bars[0]).toEqual({
        date: "2026-08-11",
        open: 110,
        high: 110,
        low: 110,
        close: 110,
      });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("injects the research directory into a reused calibration read owner", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-research-read-"));
    try {
      const scoped = buildFinanceResearchToolBelt({ now: () => 0, directory });
      const calibration = (await scoped.executeTool({
        name: "finance_calibration_read",
        arguments: "{}",
      })) as { inspectedFrom: { financeStateDirectory: string }; counts: { total: number } };
      expect(calibration.inspectedFrom.financeStateDirectory).toBe(directory);
      expect(calibration.counts.total).toBe(0);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("runs a real regression through quant_lab", async () => {
    const result = (await belt.executeTool({
      name: "quant_lab",
      arguments: JSON.stringify({
        action: "regression_diagnostics",
        series: [1, 2, 3, 4, 5],
        benchmark: [2, 4, 6, 8, 10],
      }),
    })) as { slope: number; rSquared: number };
    expect(result.slope).toBeCloseTo(2);
    expect(result.rSquared).toBeCloseTo(1);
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

  it("fuses agreeing signals and refuses thin or split ones", async () => {
    const signal = (sourceId: string, direction: string, observedAt: string) => ({
      sourceId,
      direction,
      strength: 0.8,
      confidence: 0.7,
      observedAt,
    });
    const fused = (await belt.executeTool({
      name: "finance_signal_fusion",
      arguments: JSON.stringify({
        signals: [
          signal("chart", "buy", "2026-01-01T00:00:00.000Z"),
          signal("macro", "buy", "2026-01-02T00:00:00.000Z"),
        ],
      }),
    })) as { ok: boolean; conclusion?: { direction: string } };
    expect(fused.ok).toBe(true);
    expect(fused.conclusion?.direction).toBe("buy");
    // One source is one vote: two sources are required by default.
    const thin = (await belt.executeTool({
      name: "finance_signal_fusion",
      arguments: JSON.stringify({ signals: [signal("chart", "buy", "2026-01-01T00:00:00.000Z")] }),
    })) as { ok: boolean; refusals: string[] };
    expect(thin.ok).toBe(false);
    expect(thin.refusals.join(" ")).toContain("2 required");
    // A split below the agreement floor refuses instead of picking a side
    // (2 vs 2 clears the source count, so the disagreement gate is what fires).
    const split = (await belt.executeTool({
      name: "finance_signal_fusion",
      arguments: JSON.stringify({
        signals: [
          signal("chart", "buy", "2026-01-01T00:00:00.000Z"),
          signal("macro", "buy", "2026-01-02T00:00:00.000Z"),
          signal("news", "sell", "2026-01-03T00:00:00.000Z"),
          signal("insider", "sell", "2026-01-04T00:00:00.000Z"),
        ],
      }),
    })) as { ok: boolean; refusals: string[] };
    expect(split.ok).toBe(false);
    expect(split.refusals.join(" ")).toContain("disagree");
  });

  it("scores calibration with Brier and reports overconfidence", async () => {
    const perfect = (await belt.executeTool({
      name: "finance_calibration_brier",
      arguments: JSON.stringify({
        records: [
          { claimedProbability: 1, outcome: 1 },
          { claimedProbability: 0, outcome: 0 },
        ],
      }),
    })) as { brier: number; overconfidenceGap: number };
    expect(perfect.brier).toBe(0);
    expect(perfect.overconfidenceGap).toBe(0);
    const oversold = (await belt.executeTool({
      name: "finance_calibration_brier",
      arguments: JSON.stringify({
        records: [
          { claimedProbability: 0.9, outcome: 0 },
          { claimedProbability: 0.9, outcome: 0 },
        ],
      }),
    })) as { brier: number; overconfidenceGap: number };
    expect(oversold.brier).toBeCloseTo(0.81);
    expect(oversold.overconfidenceGap).toBeCloseTo(0.9);
    // No records is null, never 0 — 0 would read as perfect.
    const empty = (await belt.executeTool({
      name: "finance_calibration_brier",
      arguments: JSON.stringify({ records: [] }),
    })) as { brier: null };
    expect(empty.brier).toBeNull();
  });

  it("reads a macro trend only where a route is argued, else stays silent", async () => {
    // TLT's route is inverse: a falling 10y yield is the fund appreciating.
    const falling = (await belt.executeTool({
      name: "finance_macro_trend",
      arguments: JSON.stringify({
        instrument: "TLT",
        observations: [
          { date: "2026-01-01", value: 4 },
          { date: "2026-01-20", value: 3.5 },
        ],
      }),
    })) as { signal: { direction: string; sourceId: string } | null };
    expect(falling.signal?.direction).toBe("buy");
    expect(falling.signal?.sourceId).toBe("fred:DGS10");
    const flat = (await belt.executeTool({
      name: "finance_macro_trend",
      arguments: JSON.stringify({
        instrument: "TLT",
        observations: [
          { date: "2026-01-01", value: 4 },
          { date: "2026-01-20", value: 4 },
        ],
      }),
    })) as { signal: null };
    expect(flat.signal).toBeNull();
    const noRoute = (await belt.executeTool({
      name: "finance_macro_trend",
      arguments: JSON.stringify({
        instrument: "AAPL",
        observations: [
          { date: "2026-01-01", value: 4 },
          { date: "2026-01-20", value: 3.5 },
        ],
      }),
    })) as { signal: null; reason: string };
    expect(noRoute.signal).toBeNull();
    expect(noRoute.reason).toContain("no argued macro route");
  });
});
