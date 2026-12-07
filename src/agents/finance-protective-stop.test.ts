import { expect, it } from "vitest";
import {
  averageTrueRange,
  createProtectiveStopPriceLookup,
  solveAtrStopPrice,
  solveVolatilityStopPrice,
} from "./finance-protective-stop.js";

it("scales the stop to daily sigma and clamps a quiet name to the floor", () => {
  // 20% annualised -> 1.26% daily sigma; 2.5x = 3.15%, below the 4% floor.
  expect(solveVolatilityStopPrice({ referencePrice: 100, annualisedVolatility: 0.2 })).toEqual({
    stopPrice: 96,
    distanceFraction: 0.04,
    basis: "volatility",
  });
});

it("gives a mid-volatility name a distance between the clamps", () => {
  // 60% annualised -> 3.78% daily sigma; 2.5x = 9.45%.
  const result = solveVolatilityStopPrice({ referencePrice: 100, annualisedVolatility: 0.6 });
  expect(result?.basis).toBe("volatility");
  expect(result?.distanceFraction).toBeCloseTo(0.09449, 5);
  expect(result?.stopPrice).toBe(90.55);
});

it("clamps a very volatile name to the ceiling instead of an unbounded stop", () => {
  const result = solveVolatilityStopPrice({ referencePrice: 100, annualisedVolatility: 1.5 });
  expect(result?.distanceFraction).toBe(0.15);
  expect(result?.stopPrice).toBe(85);
});

it("refuses to invent a stop when volatility is missing or unusable", () => {
  expect(solveVolatilityStopPrice({ referencePrice: 100 })).toBeUndefined();
  expect(
    solveVolatilityStopPrice({ referencePrice: 100, annualisedVolatility: 0 }),
  ).toBeUndefined();
  expect(
    solveVolatilityStopPrice({ referencePrice: 100, annualisedVolatility: Number.NaN }),
  ).toBeUndefined();
});

it("refuses an unusable reference price or clamp band", () => {
  expect(
    solveVolatilityStopPrice({ referencePrice: 0, annualisedVolatility: 0.3 }),
  ).toBeUndefined();
  expect(
    solveVolatilityStopPrice({
      referencePrice: 100,
      annualisedVolatility: 0.3,
      minFraction: 0.2,
      maxFraction: 0.1,
    }),
  ).toBeUndefined();
});

it("averages true range from real high/low bars", () => {
  const bars = [10, 11, 12].map((close) => ({ high: close + 1, low: close - 1, close }));
  // Bar highs 11/12/13, lows 9/10/11. TR1 = max(2, |12-10|, |10-10|) = 2;
  // TR2 = max(2, |13-11|, |11-11|) = 2. The average is 2, not the raw range 3.
  expect(averageTrueRange(bars)).toBe(2);
});

it("builds a lookup that prices known symbols and declines unknown ones", () => {
  const lookup = createProtectiveStopPriceLookup(new Map([["SPY", 0.2]]));
  expect(lookup({ instrument: "spy", quantity: 10, markPrice: 100 })).toBe(96);
  expect(lookup({ instrument: "NOPE", quantity: 10, markPrice: 100 })).toBeUndefined();
});

it("skips point-derived bars whose range was never observed", () => {
  const bars = [
    { high: 10, low: 10, close: 10, sampleCount: 1 },
    { high: 11, low: 11, close: 11, sampleCount: 1 },
  ];
  expect(averageTrueRange(bars)).toBeUndefined();
});

it("converts true range into a clamped stop", () => {
  expect(solveAtrStopPrice({ referencePrice: 100, atr: 2 })).toEqual({
    stopPrice: 94,
    distanceFraction: 0.06,
    basis: "true_range",
  });
  // 3 x 10 = 30 points = 30%, clamped to the 15% ceiling.
  expect(solveAtrStopPrice({ referencePrice: 100, atr: 10 })?.stopPrice).toBe(85);
  expect(solveAtrStopPrice({ referencePrice: 100 })).toBeUndefined();
});
