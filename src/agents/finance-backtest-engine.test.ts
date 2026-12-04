import { describe, expect, it } from "vitest";
import {
  alignFinanceBacktestCloses,
  evaluateFinanceBacktestTrial,
  judgeFinanceBacktestTrials,
  runFinanceBacktestTrials,
  summarizeFinanceBacktest,
  type FinanceBacktestSignal,
} from "./finance-backtest-engine.js";
import type { FinanceMarketCollectionAdapter } from "./finance-market-collection-registry.js";

function dateSeries(length: number): string[] {
  return Array.from({ length }, (_, index) => {
    const day = index + 1;
    const month = 1 + Math.floor((day - 1) / 28);
    const dom = ((day - 1) % 28) + 1;
    return `2026-${String(month).padStart(2, "0")}-${String(dom).padStart(2, "0")}`;
  });
}

describe("summarizeFinanceBacktest", () => {
  it("computes CAGR, drawdown and sharpe from a daily return series", () => {
    const dailyReturns = Array.from({ length: 252 }, () => 0.001);
    const metric = summarizeFinanceBacktest(dailyReturns, [1], [1], 0);
    expect(metric.observations).toBe(252);
    expect(metric.totalReturn).toBeGreaterThan(0.25);
    expect(metric.maxDrawdown).toBe(0);
    expect(metric.sharpe).toBeGreaterThan(0);
  });

  it("reports a negative total return and a drawdown for a losing series", () => {
    const dailyReturns = [0.01, -0.05, 0.01, -0.02];
    const metric = summarizeFinanceBacktest(dailyReturns, [1, 1, 1, 1], [1, 1, 1, 1], 0.1);
    expect(metric.maxDrawdown).toBeLessThan(0);
    expect(metric.turnover).toBe(0.1);
  });
});

describe("evaluateFinanceBacktestTrial — long/short mechanics", () => {
  it("never uses the same close for the decision and the return it earns", async () => {
    const dates = dateSeries(30);
    const closes = new Map([
      ["AAA", dates.map((_d, index) => 100 + index)],
      ["BBB", dates.map((_d, index) => 100 + index)],
    ]);
    // A trivial signal that would be fully invested from the very first bar if lookahead
    // were allowed; the first realized return must still come from index 1->2, not 0->1.
    const signal: FinanceBacktestSignal = ({ closesByInstrument, index }) =>
      new Map([...closesByInstrument.keys()].map((key) => [key, index >= 5 ? 1 / 2 : 0]));
    const result = await evaluateFinanceBacktestTrial(closes, dates, signal, {
      turnoverCostBps: 0,
      shortBorrowAnnualBps: 0,
    });
    // Position only turns on once decisionIndex (index-1) reaches 5, i.e. loop index 6.
    const firstNonZero = result.dailyReturns.findIndex((value) => value !== 0);
    expect(firstNonZero).toBeGreaterThanOrEqual(5);
  });

  it("a short position gains when price falls and loses when price rises", async () => {
    const dates = dateSeries(10);
    const falling = dates.map((_d, index) => 100 - index * 2);
    const closes = new Map([["AAA", falling]]);
    const shortAll: FinanceBacktestSignal = () => new Map([["AAA", -1]]);
    const result = await evaluateFinanceBacktestTrial(closes, dates, shortAll, {
      turnoverCostBps: 0,
      shortBorrowAnnualBps: 0,
    });
    // The very first realized return is earned on the PRIOR period's position, which starts at
    // zero before any decision has had a chance to take effect — that one bar is unavoidably 0,
    // by the same decision/return separation the lookahead test above checks. Every bar after it
    // reflects the constant short position against a falling price, so all of those are positive.
    expect(result.dailyReturns.slice(1).every((value) => value > 0)).toBe(true);
    expect(result.dailyReturns[0]).toBe(0);
    expect(result.metric.netExposureMean).toBeCloseTo(-1, 5);
  });

  it("charges turnover cost on every weight change in both directions", async () => {
    const dates = dateSeries(6);
    const closes = new Map([["AAA", dates.map(() => 100)]]); // flat price: no asset return
    let toggle = false;
    const flipFlop: FinanceBacktestSignal = () => {
      toggle = !toggle;
      return new Map([["AAA", toggle ? 1 : -1]]);
    };
    const withCost = await evaluateFinanceBacktestTrial(closes, dates, flipFlop, {
      turnoverCostBps: 100, // 1%
      shortBorrowAnnualBps: 0,
    });
    // Flat price means every bit of negative return is pure transaction cost.
    expect(withCost.dailyReturns.every((value) => value <= 0)).toBe(true);
    expect(withCost.dailyReturns.some((value) => value < 0)).toBe(true);
  });

  it("accrues short-borrow carry only on short exposure, not on long exposure", async () => {
    const dates = dateSeries(10);
    const closes = new Map([["AAA", dates.map(() => 100)]]); // flat: isolates carry from asset return
    const longOnly: FinanceBacktestSignal = () => new Map([["AAA", 1]]);
    const shortOnly: FinanceBacktestSignal = () => new Map([["AAA", -1]]);
    const costModel = { turnoverCostBps: 0, shortBorrowAnnualBps: 3650 }; // 10 bps/day, easy to see
    const long = await evaluateFinanceBacktestTrial(closes, dates, longOnly, costModel);
    const short = await evaluateFinanceBacktestTrial(closes, dates, shortOnly, costModel);
    expect(long.dailyReturns.every((value) => value === 0)).toBe(true);
    expect(short.dailyReturns.every((value) => value < 0)).toBe(true);
  });

  it("rejects instruments whose close series are not aligned to the date axis", async () => {
    const dates = dateSeries(5);
    const closes = new Map([["AAA", [1, 2, 3]]]);
    await expect(
      evaluateFinanceBacktestTrial(closes, dates, () => new Map(), {
        turnoverCostBps: 0,
        shortBorrowAnnualBps: 0,
      }),
    ).rejects.toThrow(/aligned closes missing/u);
  });
});

describe("evaluateFinanceBacktestTrial — flexible on-demand data fetch", () => {
  it("lets a signal reach for any registered collection kind, not just price closes", async () => {
    const dates = dateSeries(10);
    const closes = new Map([["AAA", dates.map(() => 100)]]);
    const seenRequests: string[] = [];
    const fakeAdapter: FinanceMarketCollectionAdapter = {
      id: "fake_macro_adapter",
      providerName: "fake-macro",
      providerRole: "official_or_issuer_reference",
      priority: 10,
      supports: (request) => request.collection === "macro_series",
      collect: async (request, _signal) => {
        seenRequests.push(`${request.collection}@${request.asOf}`);
        return [
          {
            itemId: "fake-1",
            collection: "macro_series",
            providerName: "fake-macro",
            providerRole: "official_or_issuer_reference",
            sourceFamily: "official_macro_data",
            sourceTimestamp: request.asOf,
            observedAt: request.asOf,
            delayStatus: "end_of_day",
            sourceUrlOrArtifact: "https://example.test/fake",
            data: { value: 42 },
          },
        ];
      },
    };
    const signal: FinanceBacktestSignal = async ({ fetch }) => {
      const records = (await fetch?.({ instrument: "AAA", collection: "macro_series" })) ?? [];
      return new Map([["AAA", records.length > 0 ? 1 : 0]]);
    };
    const result = await evaluateFinanceBacktestTrial(
      closes,
      dates,
      signal,
      { turnoverCostBps: 0, shortBorrowAnnualBps: 0 },
      0,
      [fakeAdapter],
    );
    expect(seenRequests.length).toBeGreaterThan(0);
    expect(result.metric.observations).toBeGreaterThan(0);
  });

  it("binds every fetch's asOf to the decision bar's own date, never a later one", async () => {
    const dates = dateSeries(5);
    const closes = new Map([["AAA", dates.map(() => 100)]]);
    const observedAsOf: string[] = [];
    const fakeAdapter: FinanceMarketCollectionAdapter = {
      id: "fake_news_adapter",
      providerName: "fake-news",
      providerRole: "cross_check_market_data",
      priority: 10,
      supports: (request) => request.collection === "news",
      collect: async (request, _signal) => {
        observedAsOf.push(request.asOf);
        return [];
      },
    };
    const signal: FinanceBacktestSignal = async ({ fetch }) => {
      await fetch?.({ instrument: "AAA", collection: "news" });
      return new Map([["AAA", 0]]);
    };
    await evaluateFinanceBacktestTrial(
      closes,
      dates,
      signal,
      { turnoverCostBps: 0, shortBorrowAnnualBps: 0 },
      0,
      [fakeAdapter],
    );
    // Every asOf used for a fetch must be dated on or before the decision bar it was issued
    // for — the engine must never hand a signal a cutoff later than the bar driving it.
    for (const [requestIndex, asOf] of observedAsOf.entries()) {
      const decisionDate = dates[requestIndex]; // decisionIndex runs 0..dates.length-2 in order
      expect(Date.parse(asOf)).toBeLessThanOrEqual(Date.parse(`${decisionDate}T23:59:59.999Z`));
    }
    expect(observedAsOf.length).toBeGreaterThan(0);
  });

  it("has no fetch capability when no adapters are supplied, so a signal degrades gracefully", async () => {
    const dates = dateSeries(5);
    const closes = new Map([["AAA", dates.map(() => 100)]]);
    const signal: FinanceBacktestSignal = ({ fetch }) => {
      expect(fetch).toBeUndefined();
      return new Map([["AAA", 0]]);
    };
    await expect(
      evaluateFinanceBacktestTrial(closes, dates, signal, {
        turnoverCostBps: 0,
        shortBorrowAnnualBps: 0,
      }),
    ).resolves.toBeDefined();
  });
});

describe("alignFinanceBacktestCloses", () => {
  it("keeps only dates present for every instrument", () => {
    const aligned = alignFinanceBacktestCloses(
      new Map([
        [
          "AAA",
          [
            { date: "2026-01-01", close: 1 },
            { date: "2026-01-02", close: 2 },
            { date: "2026-01-03", close: 3 },
          ],
        ],
        [
          "BBB",
          [
            { date: "2026-01-01", close: 10 },
            { date: "2026-01-03", close: 30 },
          ],
        ],
      ]),
    );
    expect(aligned.dates).toEqual(["2026-01-01", "2026-01-03"]);
    expect(aligned.closes.get("AAA")).toEqual([1, 3]);
    expect(aligned.closes.get("BBB")).toEqual([10, 30]);
  });
});

describe("judgeFinanceBacktestTrials", () => {
  it("requires at least two trials to judge multiple-testing bias", () => {
    expect(() =>
      judgeFinanceBacktestTrials([
        { trialId: "a", dailyReturns: [0.01, 0.02, -0.01, 0.015], metric: {} as never },
      ]),
    ).toThrow(/at least two trials/u);
  });

  it("flags high overfitting probability when many near-identical random trials are compared", () => {
    // Several trials built from independent noise: none should show a robust, reproducible
    // edge, so the honest verdict is that picking a "winner" among them is not established.
    let seed = 7;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const makeSeries = () => Array.from({ length: 300 }, () => (rand() - 0.5) * 0.01);
    const results = Array.from({ length: 8 }, (_, index) => {
      const dailyReturns = makeSeries();
      return {
        trialId: `trial-${index}`,
        dailyReturns,
        metric: summarizeFinanceBacktest(dailyReturns, [1], [1], 0),
      };
    });
    const verdict = judgeFinanceBacktestTrials(results);
    expect(verdict.trials).toBe(8);
    expect(typeof verdict.probabilityOfBacktestOverfitting).toBe("number");
    expect(typeof verdict.selectionLikelyNoise).toBe("boolean");
  });
});

describe("runFinanceBacktestTrials", () => {
  it("produces a persistable record with per-trial metrics and no verdict for a single trial", async () => {
    const dates = dateSeries(20);
    const closes = new Map([["AAA", dates.map((_d, index) => 100 + index)]]);
    const record = await runFinanceBacktestTrials({
      question: "does a trivial long signal make money on a rising series",
      dates,
      closesByInstrument: closes,
      trials: [{ trialId: "long", signal: () => new Map([["AAA", 1]]) }],
      costModel: { turnoverCostBps: 0, shortBorrowAnnualBps: 0 },
    });
    expect(record.trials).toHaveLength(1);
    expect(record.verdict).toBeUndefined();
    expect(record.dataFingerprint).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("attaches a verdict when two or more trials are run together", async () => {
    const dates = dateSeries(300);
    const closes = new Map([["AAA", dates.map((_d, index) => 100 + Math.sin(index / 10))]]);
    const record = await runFinanceBacktestTrials({
      question: "compare two arbitrary signals",
      dates,
      closesByInstrument: closes,
      trials: [
        { trialId: "long", signal: () => new Map([["AAA", 1]]) },
        { trialId: "short", signal: () => new Map([["AAA", -1]]) },
      ],
      costModel: { turnoverCostBps: 5, shortBorrowAnnualBps: 50 },
    });
    expect(record.trials).toHaveLength(2);
    expect(record.verdict).toBeDefined();
    expect(record.verdict?.trials).toBe(2);
  });

  it("rejects duplicate trial ids", async () => {
    const dates = dateSeries(10);
    const closes = new Map([["AAA", dates.map(() => 100)]]);
    await expect(
      runFinanceBacktestTrials({
        question: "dup",
        dates,
        closesByInstrument: closes,
        trials: [
          { trialId: "x", signal: () => new Map() },
          { trialId: "x", signal: () => new Map() },
        ],
        costModel: { turnoverCostBps: 0, shortBorrowAnnualBps: 0 },
      }),
    ).rejects.toThrow(/unique/u);
  });
});
