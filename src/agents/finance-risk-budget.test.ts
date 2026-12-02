import { describe, expect, it } from "vitest";
import {
  financeBasketAnnualisedVol,
  financeRiskBudgetExposure,
  financeRiskBudgetedWeights,
  parseFinanceRiskBudget,
  parseFinanceSelection,
  selectFinanceTopN,
} from "./finance-risk-budget.js";

const closesFromReturns = (returns: readonly number[], start = 100): number[] => {
  const out = [start];
  for (const r of returns) {
    out.push(out[out.length - 1] * (1 + r));
  }
  return out;
};

describe("parseFinanceRiskBudget", () => {
  it("returns undefined when the declaration omits a budget", () => {
    expect(parseFinanceRiskBudget(undefined, "r")).toBeUndefined();
  });

  it("defaults maxExposure to 1 so an undeclared cap can never lever", () => {
    expect(
      parseFinanceRiskBudget({ mode: "volatility_target", annualisedVolTarget: 0.18 }, "r"),
    ).toEqual({ mode: "volatility_target", annualisedVolTarget: 0.18, maxExposure: 1 });
  });

  it("refuses an unknown sizing mode instead of falling back to fully invested", () => {
    expect(() => parseFinanceRiskBudget({ mode: "drawdown_throttle" }, "r")).toThrow(
      /volatility_target/,
    );
  });

  it("refuses a non-positive or above-1 volatility target", () => {
    expect(() =>
      parseFinanceRiskBudget({ mode: "volatility_target", annualisedVolTarget: 0 }, "r"),
    ).toThrow(/annualisedVolTarget/);
    expect(() =>
      parseFinanceRiskBudget({ mode: "volatility_target", annualisedVolTarget: 1.4 }, "r"),
    ).toThrow(/annualisedVolTarget/);
  });

  it("refuses a leverage cap above 1", () => {
    expect(() =>
      parseFinanceRiskBudget(
        { mode: "volatility_target", annualisedVolTarget: 0.18, maxExposure: 1.5 },
        "r",
      ),
    ).toThrow(/maxExposure/);
  });
});

describe("parseFinanceSelection", () => {
  it("returns undefined when no ranking is declared", () => {
    expect(parseFinanceSelection(undefined, "r", 8)).toBeUndefined();
  });

  it("defaults absoluteFilter to true", () => {
    expect(parseFinanceSelection({ mode: "top_n_by_trailing_return", topN: 1 }, "r", 8)).toEqual({
      mode: "top_n_by_trailing_return",
      topN: 1,
      absoluteFilter: true,
    });
  });

  it("refuses a topN larger than the declared universe", () => {
    expect(() =>
      parseFinanceSelection({ mode: "top_n_by_trailing_return", topN: 9 }, "r", 8),
    ).toThrow(/exceeds/);
  });

  it("refuses a non-integer topN", () => {
    expect(() =>
      parseFinanceSelection({ mode: "top_n_by_trailing_return", topN: 1.5 }, "r", 8),
    ).toThrow(/positive integer/);
  });
});

describe("financeBasketAnnualisedVol", () => {
  it("returns NaN rather than a number when there is not enough history", () => {
    expect(financeBasketAnnualisedVol([[100, 101, 102]])).toBeNaN();
    expect(financeBasketAnnualisedVol([])).toBeNaN();
  });

  it("matches a single series' annualised volatility", () => {
    const returns = Array.from({ length: 120 }, (_, index) => (index % 2 === 0 ? 0.01 : -0.008));
    const vol = financeBasketAnnualisedVol([closesFromReturns(returns)]);
    expect(vol).toBeGreaterThan(0);
    expect(vol).toBeCloseTo(
      Math.sqrt(
        (() => {
          const mean = returns.reduce((s, x) => s + x, 0) / returns.length;
          return (returns.reduce((s, x) => s + (x - mean) ** 2, 0) / (returns.length - 1)) * 252;
        })(),
      ),
      6,
    );
  });

  it("cancels two perfectly opposed series so the basket vol is ~0", () => {
    const up = Array.from({ length: 120 }, (_, index) => (index % 2 === 0 ? 0.01 : -0.01));
    const down = up.map((x) => -x);
    expect(
      financeBasketAnnualisedVol([closesFromReturns(up), closesFromReturns(down)]),
    ).toBeCloseTo(0, 10);
  });

  it("aligns on the shortest common tail instead of assuming equal lengths", () => {
    const long = closesFromReturns(Array.from({ length: 200 }, () => 0.001));
    const short = closesFromReturns(Array.from({ length: 100 }, () => -0.001));
    expect(Number.isFinite(financeBasketAnnualisedVol([long, short]))).toBe(true);
  });
});

describe("financeRiskBudgetExposure", () => {
  const budget = { mode: "volatility_target" as const, annualisedVolTarget: 0.18, maxExposure: 1 };

  it("scales down when realised volatility exceeds the target", () => {
    expect(financeRiskBudgetExposure({ basketAnnualisedVol: 0.36, budget })).toBeCloseTo(0.5, 10);
  });

  it("never levers above maxExposure when realised volatility is below the target", () => {
    expect(financeRiskBudgetExposure({ basketAnnualisedVol: 0.09, budget })).toBe(1);
  });

  it("honours a declared maxExposure below 1", () => {
    expect(
      financeRiskBudgetExposure({
        basketAnnualisedVol: 0.09,
        budget: { ...budget, maxExposure: 0.6 },
      }),
    ).toBe(0.6);
  });

  it("returns 0 on unmeasurable volatility instead of assuming full size", () => {
    expect(financeRiskBudgetExposure({ basketAnnualisedVol: Number.NaN, budget })).toBe(0);
    expect(financeRiskBudgetExposure({ basketAnnualisedVol: 0, budget })).toBe(0);
  });
});

describe("financeRiskBudgetedWeights", () => {
  it("splits the exposure equally and leaves the remainder as cash", () => {
    expect(
      financeRiskBudgetedWeights({ selectedIndexes: [1, 3], instrumentCount: 4, exposure: 0.6 }),
    ).toEqual([0, 0.3, 0, 0.3]);
  });

  it("returns all cash when nothing is selected", () => {
    expect(
      financeRiskBudgetedWeights({ selectedIndexes: [], instrumentCount: 3, exposure: 1 }),
    ).toEqual([0, 0, 0]);
  });

  it("refuses an index outside the declared universe", () => {
    expect(() =>
      financeRiskBudgetedWeights({ selectedIndexes: [5], instrumentCount: 3, exposure: 1 }),
    ).toThrow(/outside the declared universe/);
  });
});

describe("selectFinanceTopN", () => {
  const candidates = [
    { index: 0, score: 0.1 },
    { index: 1, score: -0.2 },
    { index: 2, score: 0.3 },
    { index: 3, score: 0.3 },
  ];

  it("keeps the highest scores and drops non-positive ones by default", () => {
    const selection = { mode: "top_n_by_trailing_return" as const, topN: 2, absoluteFilter: true };
    expect(selectFinanceTopN({ candidates, selection }).map((c) => c.index)).toEqual([2, 3]);
  });

  it("breaks ties by declaration order so the choice is reproducible", () => {
    const selection = { mode: "top_n_by_trailing_return" as const, topN: 1, absoluteFilter: true };
    expect(selectFinanceTopN({ candidates, selection }).map((c) => c.index)).toEqual([2]);
  });

  it("keeps negative scores when the absolute filter is off", () => {
    const selection = { mode: "top_n_by_trailing_return" as const, topN: 4, absoluteFilter: false };
    expect(selectFinanceTopN({ candidates, selection })).toHaveLength(4);
  });

  it("returns an empty selection when every score is non-positive and the filter is on", () => {
    const selection = { mode: "top_n_by_trailing_return" as const, topN: 2, absoluteFilter: true };
    expect(selectFinanceTopN({ candidates: [{ index: 0, score: -0.1 }], selection })).toHaveLength(
      0,
    );
  });
});
