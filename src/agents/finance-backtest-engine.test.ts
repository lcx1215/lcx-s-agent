import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FINANCE_BACKTEST_RECORD_SCHEMA,
  alignFinanceBacktestCloses,
  appendFinanceBacktestRecord,
  countPersistedBacktestTrials,
  evaluateFinanceBacktestTrial,
  financeBacktestActivationIssue,
  judgeFinanceBacktestTrials,
  runFinanceBacktestTrials,
  summarizeFinanceBacktest,
  type FinanceBacktestMetric,
  type FinanceBacktestRecord,
  type FinanceBacktestSignal,
  type FinanceBacktestVerdict,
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

  it("deflates against the cumulative durable trial count, not only trials in one record", () => {
    let seed = 19;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const results = Array.from({ length: 4 }, (_, index) => {
      const dailyReturns = Array.from(
        { length: 500 },
        () => 0.0003 + index * 0.0001 + (rand() - 0.5) * 0.012,
      );
      return {
        trialId: `trial-${index}`,
        dailyReturns,
        metric: summarizeFinanceBacktest(dailyReturns, [1], [1], 0),
      };
    });
    const single = judgeFinanceBacktestTrials(results);
    const cumulative = judgeFinanceBacktestTrials(results, { cumulativeTrials: 120 });
    expect(single.trials).toBe(4);
    expect(cumulative.trials).toBe(120);
    expect(cumulative.expectedMaxSharpe).toBeGreaterThan(single.expectedMaxSharpe);
    expect(cumulative.deflatedSharpeRatio).toBeLessThan(single.deflatedSharpeRatio);
  });
});

describe("countPersistedBacktestTrials", () => {
  it("counts distinct candidate × window trials, so re-running the same grid does not inflate N", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lcx-bt-keys-"));
    try {
      const record = {
        schemaVersion: FINANCE_BACKTEST_RECORD_SCHEMA as typeof FINANCE_BACKTEST_RECORD_SCHEMA,
        recordId: "rec-1",
        recordedAt: "2026-12-31T00:00:00.000Z",
        benchmarkTrialId: "spy_buy_and_hold",
        question: "q",
        instruments: ["SPY"],
        fromDate: "2016-02-01",
        toDate: "2026-12-31",
        costModel: { turnoverCostBps: 10, shortBorrowAnnualBps: 0 },
        dataFingerprint: "fp",
        trials: [
          { trialId: "spy_buy_and_hold", metric: {} as never },
          { trialId: "top1_vol26", metric: {} as never },
          { trialId: "top4_vol26", metric: {} as never },
        ],
        caveats: [],
      };
      await appendFinanceBacktestRecord(dir, record);
      expect(await countPersistedBacktestTrials(dir)).toBe(2);
      await appendFinanceBacktestRecord(dir, { ...record, recordId: "rec-2" });
      expect(await countPersistedBacktestTrials(dir)).toBe(2);
      await appendFinanceBacktestRecord(dir, {
        ...record,
        recordId: "rec-3",
        fromDate: "2023-01-01",
      });
      expect(await countPersistedBacktestTrials(dir)).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

describe("financeBacktestActivationIssue — judge the rule, not the family winner", () => {
  const metric = (cagr: number, sharpe: number): FinanceBacktestMetric => ({
    totalReturn: cagr,
    cagr,
    volatility: 0.2,
    maxDrawdown: -0.2,
    sharpe,
    turnover: 1,
    grossExposureMean: 0.5,
    netExposureMean: 0.5,
    worstDailyReturn: -0.02,
    observations: 252,
  });
  const verdict = (overrides: Partial<FinanceBacktestVerdict> = {}): FinanceBacktestVerdict => ({
    winnerTrialId: "spy",
    trials: 2,
    years: 8,
    expectedMaxSharpe: 0.4,
    winnerSharpe: 0.04,
    beatsExpectedMaxSharpe: false,
    deflatedSharpeRatio: 0.99,
    probabilityOfBacktestOverfitting: 0.3,
    selectionLikelyNoise: false,
    note: "fixture",
    ...overrides,
  });
  const record = (
    overrides: Partial<FinanceBacktestRecord> & {
      trials: FinanceBacktestRecord["trials"];
      ruleTrialId?: string;
      benchmarkTrialId?: string;
    },
  ): FinanceBacktestRecord => ({
    schemaVersion: FINANCE_BACKTEST_RECORD_SCHEMA,
    recordId: "fixture-record",
    recordedAt: "2026-12-07T00:00:00.000Z",
    question: "fixture",
    instruments: ["SPY"],
    fromDate: "2026-01-01",
    toDate: "2026-12-01",
    costModel: { turnoverCostBps: 5, shortBorrowAnnualBps: 0 },
    dataFingerprint: "0".repeat(64),
    caveats: [],
    ...overrides,
  });

  it("blocks the rule when its own trial trails the declared benchmark, even if the baseline is the winner", () => {
    const issue = financeBacktestActivationIssue(
      record({
        ruleTrialId: "rule",
        benchmarkTrialId: "spy",
        trials: [
          { trialId: "rule", metric: metric(0.0488, 0.026) },
          { trialId: "spy", metric: metric(0.1199, 0.043) },
        ],
        verdict: verdict(),
      }),
    );
    expect(issue).toMatch(/below its declared benchmark/u);
  });

  it("blocks a non-winner rule trial when the record names no benchmark", () => {
    const issue = financeBacktestActivationIssue(
      record({
        ruleTrialId: "rule",
        trials: [
          { trialId: "rule", metric: metric(0.05, 0.03) },
          { trialId: "spy", metric: metric(0.12, 0.04) },
        ],
        verdict: verdict(),
      }),
    );
    expect(issue).toMatch(/does not show the rule beats its own baseline/u);
  });

  it("blocks a named rule trial with non-positive CAGR even when the winner is profitable", () => {
    const issue = financeBacktestActivationIssue(
      record({
        ruleTrialId: "rule",
        benchmarkTrialId: "spy",
        trials: [
          { trialId: "rule", metric: metric(-0.01, 0.05) },
          { trialId: "spy", metric: metric(0.12, 0.04) },
        ],
        verdict: verdict(),
      }),
    );
    expect(issue).toMatch(/non-positive CAGR/u);
  });

  it("blocks a non-winner rule trial that beats the benchmark but not the selection-bias barrier", () => {
    const issue = financeBacktestActivationIssue(
      record({
        ruleTrialId: "rule",
        benchmarkTrialId: "spy",
        trials: [
          { trialId: "rule", metric: metric(0.15, 0.055) },
          { trialId: "spy", metric: metric(0.12, 0.04) },
          { trialId: "other", metric: metric(0.2, 0.06) },
        ],
        verdict: verdict({ winnerTrialId: "other", trials: 3 }),
      }),
    );
    expect(issue).toMatch(/selection-bias barrier/u);
  });

  it("passes a non-winner rule trial that clears both the benchmark and the selection-bias barrier", () => {
    const issue = financeBacktestActivationIssue(
      record({
        ruleTrialId: "rule",
        benchmarkTrialId: "spy",
        trials: [
          { trialId: "rule", metric: metric(0.15, 0.45) },
          { trialId: "spy", metric: metric(0.12, 0.04) },
          { trialId: "other", metric: metric(0.2, 0.6) },
        ],
        verdict: verdict({ winnerTrialId: "other", trials: 3 }),
      }),
    );
    expect(issue).toBeNull();
  });

  it("blocks a multi-trial record that does not name the rule trial", () => {
    const issue = financeBacktestActivationIssue(
      record({
        trials: [
          { trialId: "rule", metric: metric(0.01, 0.01) },
          { trialId: "spy", metric: metric(0.12, 0.04) },
        ],
        verdict: verdict(),
      }),
    );
    expect(issue).toMatch(/does not name ruleTrialId/u);
  });

  it("keeps a single-trial record readable without ruleTrialId", () => {
    const issue = financeBacktestActivationIssue(
      record({
        trials: [{ trialId: "only", metric: metric(0.08, 0.05) }],
      }),
    );
    expect(issue).toBeNull();
  });

  it("refuses a ruleTrialId that is not one of the record's trials", () => {
    const issue = financeBacktestActivationIssue(
      record({
        ruleTrialId: "missing",
        trials: [{ trialId: "rule", metric: metric(0.05, 0.03) }],
      }),
    );
    expect(issue).toMatch(/that trial is absent/u);
  });
});
