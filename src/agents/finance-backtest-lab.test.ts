import { describe, expect, it } from "vitest";
import {
  BACKTEST_LAB_OBJECTIVES,
  planBacktestLabGrid,
  planDefaultWindows,
  runBacktestLab,
  type BacktestLabCandidate,
} from "./finance-backtest-lab.js";
import { makeNovyMarx12To7Signal } from "./finance-trend-backtest-signal.js";

/**
 * The desk exists to bound an unbounded search. These tests pin the two properties that
 * make its shortlist meaningful: candidates map to ruleIds the activation gate can find,
 * and a one-window winner is NOT shortlisted when it loses in another window.
 */

function priceSeries(dates: string[], start: number, dailyDrift: number): number[] {
  let price = start;
  return dates.map(() => {
    price *= 1 + dailyDrift;
    return price;
  });
}

const properDates = Array.from({ length: 410 }, (_, index) =>
  new Date(Date.UTC(2019, 0, 1 + index)).toISOString().slice(0, 10),
);
const HALF = Math.floor(properDates.length / 2);

function closes(): Map<string, readonly number[]> {
  const map = new Map<string, readonly number[]>();
  map.set("UP", priceSeries(properDates, 100, 0.004));
  map.set("DOWN", priceSeries(properDates, 100, -0.003));
  map.set("FLAT", priceSeries(properDates, 100, 0));
  return map;
}

describe("planBacktestLabGrid", () => {
  it("maps every candidate to a deterministic ruleId the gate can read", () => {
    const grid = planBacktestLabGrid({
      currentTopN: 1,
      currentVolTarget: 0.26,
      baseRuleId: "trend_risk_normalised_v2",
      windows: [{ windowId: "full", fromDate: "2019-01-01", toDate: "2019-03-01" }],
    });
    expect(grid.candidates.length).toBeGreaterThan(1);
    for (const candidate of grid.candidates) {
      expect(candidate.ruleId).toBe(`trend_risk_normalised_v2_${candidate.candidateId}`);
      expect(candidate.candidateId).toMatch(/^top\d+_vol\d+(?:_nm12to7)?$/u);
    }
    // Current parameters must be in the grid — the desk always measures the status quo.
    expect(grid.candidates.some((candidate) => candidate.candidateId === "top1_vol26")).toBe(true);
    // Novy-Marx (2012) 12-to-7 formation control is measured on the same basis.
    expect(
      grid.candidates.some((candidate) => candidate.candidateId === "top1_vol26_nm12to7"),
    ).toBe(true);
  });

  it("keeps the current rule when it is already at a bound", () => {
    const grid = planBacktestLabGrid({
      currentTopN: 5,
      currentVolTarget: 0.35,
      baseRuleId: "x",
      windows: [],
      maxTopN: 5,
      maxVolTarget: 0.35,
    });
    expect(grid.candidates.some((candidate) => candidate.candidateId === "top5_vol35")).toBe(true);
  });

  it("never produces a candidate above the declared bounds", () => {
    const grid = planBacktestLabGrid({
      currentTopN: 3,
      currentVolTarget: 0.2,
      baseRuleId: "x",
      windows: [],
      maxTopN: 4,
      minVolTarget: 0.1,
      maxVolTarget: 0.3,
    });
    for (const candidate of grid.candidates) {
      expect(candidate.topN).toBeLessThanOrEqual(4);
      expect(candidate.volTarget).toBeGreaterThanOrEqual(0.1);
      expect(candidate.volTarget).toBeLessThanOrEqual(0.3);
    }
  });
});

describe("planDefaultWindows", () => {
  it("adds a recent era only when history is long enough", () => {
    const two = planDefaultWindows({
      fromDate: "2010-01-01",
      toDate: "2026-01-01",
      recentYears: 3,
    });
    expect(two.map((window) => window.windowId)).toEqual(["full", "recent_3y"]);
    const one = planDefaultWindows({
      fromDate: "2025-01-01",
      toDate: "2026-01-01",
      recentYears: 3,
    });
    expect(one.map((window) => window.windowId)).toEqual(["full"]);
  });
});

describe("runBacktestLab", () => {
  const candidates: readonly BacktestLabCandidate[] = [
    {
      candidateId: "top1_vol10",
      ruleId: "x_top1_vol10",
      topN: 1,
      volTarget: 0.1,
      // Always hold the steadily rising UP name — deterministic winner in this fixture.
      signal: ({ closesByInstrument }) =>
        new Map([...closesByInstrument.keys()].map((name) => [name, name === "UP" ? 1 : 0])),
    },
    {
      candidateId: "top1_vol20",
      ruleId: "x_top1_vol20",
      topN: 1,
      volTarget: 0.2,
      // Always hold the falling DOWN name — deterministic loser.
      signal: ({ closesByInstrument }) =>
        new Map([...closesByInstrument.keys()].map((name) => [name, name === "DOWN" ? 1 : 0])),
    },
  ];
  const grid = {
    objectives: BACKTEST_LAB_OBJECTIVES,
    windows: [
      { windowId: "w1", fromDate: properDates[0], toDate: properDates[HALF - 1] },
      { windowId: "w2", fromDate: properDates[HALF], toDate: properDates[properDates.length - 1] },
    ],
    candidates,
    benchmarkTrialId: "spy_buy_and_hold",
  };

  it("shortlists only the candidate that wins in every window", async () => {
    // Inject SPY as the benchmark by adding it to the closes map; the desk's benchmark
    // signal holds only SPY, which is flat here, so UP beats it and DOWN loses to it.
    const map = closes();
    map.set("SPY", priceSeries(properDates, 100, 0));
    const { report } = await runBacktestLab({
      objective: "cagr",
      grid,
      dates: properDates,
      closesByInstrument: map,
      costModel: { turnoverCostBps: 0, shortBorrowAnnualBps: 0 },
      evaluationStartIndex: 1,
      now: () => new Date("2026-01-01T00:00:00Z"),
    });
    expect(report.ranked[0]).toBe("top1_vol10");
    expect(report.shortlist).not.toContain("top1_vol20");
    const winner = report.candidates.find((candidate) => candidate.candidateId === "top1_vol10");
    expect(winner?.robustBest).toBe(true);
    expect(winner?.beatsBenchmarkEverywhere).toBe(true);
    expect(winner?.windowsMeasured).toBe(2);
  });

  it("does not shortlist a one-window winner", async () => {
    // Two candidates: `up` wins w1 but loses w2; `down` wins w2 but loses w1.
    // Neither wins every window, so neither is robust — a single-window winner must
    // not be mistaken for an edge.
    const directional = (id: string, name: string): BacktestLabCandidate => ({
      candidateId: id,
      ruleId: `x_${id}`,
      topN: 1,
      volTarget: 0.2,
      signal: ({ closesByInstrument }) =>
        new Map([...closesByInstrument.keys()].map((key) => [key, key === name ? 1 : 0])),
    });
    const up = directional("up_w1", "UP");
    const downLate = directional("down_w2", "DOWN");
    // UP rises in w1 then falls in w2; DOWN does the reverse. Each wins exactly one window.
    const phase = (early: number, late: number) => {
      let price = 100;
      return properDates.map((_, index) => {
        price *= 1 + (index < HALF ? early : late);
        return price;
      });
    };
    const map = new Map<string, readonly number[]>([
      ["UP", phase(0.004, -0.003)],
      ["DOWN", phase(-0.003, 0.004)],
      ["SPY", priceSeries(properDates, 100, 0)],
    ]);
    const { report } = await runBacktestLab({
      objective: "cagr",
      grid: { ...grid, candidates: [up, downLate] },
      dates: properDates,
      closesByInstrument: map,
      costModel: { turnoverCostBps: 0, shortBorrowAnnualBps: 0 },
      evaluationStartIndex: 1,
      now: () => new Date("2026-01-01T00:00:00Z"),
    });
    for (const id of ["up_w1", "down_w2"]) {
      const entry = report.candidates.find((candidate) => candidate.candidateId === id);
      expect(entry?.robustBest).toBe(false);
      expect(report.shortlist).not.toContain(id);
    }
  });
});

describe("makeNovyMarx12To7Signal", () => {
  it("finds month t-12 to t-7 formation bars (no future-month sign error)", async () => {
    const dates: string[] = [];
    for (let year = 2020; year <= 2022; year += 1) {
      for (let month = 1; month <= 12; month += 1) {
        dates.push(`${year}-${String(month).padStart(2, "0")}-15`);
      }
    }
    const closes = dates.map((_, index) => 100 + index * 0.5);
    const signal = makeNovyMarx12To7Signal(1, 0.26);
    const weights = await signal({
      dates,
      closesByInstrument: new Map([["GROW", closes]]),
      index: dates.length - 1,
    });
    expect(weights.get("GROW")).toBeGreaterThan(0);
  });
});
