import { expect, it } from "vitest";
import {
  DEFAULT_FINANCE_OPTION_EXIT_RULES,
  financeOptionExpiry,
  planFinanceOptionExits,
} from "./finance-option-exit.js";

const asOf = new Date("2026-12-07T15:00:00Z");
const long = (
  over: Partial<{
    instrument: string;
    quantity: number;
    averageCost: number;
    markPrice: number;
  }> = {},
) => ({
  instrument: "SPY261218C800000",
  quantity: 1,
  averageCost: 2,
  markPrice: 2,
  ...over,
});

it("reads the expiry out of an OCC symbol", () => {
  expect(financeOptionExpiry("SPY261218C800000")?.toISOString().slice(0, 10)).toBe("2026-12-18");
  expect(financeOptionExpiry("AAPL")).toBeUndefined();
  expect(financeOptionExpiry("SPY269999C800000")).toBeUndefined();
});

it("closes a contract that is close to expiry", () => {
  const exits = planFinanceOptionExits({
    positions: [long({ instrument: "SPY261211C800000", averageCost: 2, markPrice: 2 })],
    asOf,
  });
  expect(exits).toEqual([
    { instrument: "SPY261211C800000", quantity: 1, reason: "expiry", detail: { daysToExpiry: 4 } },
  ]);
});

it("closes a long at the loss and gain thresholds", () => {
  const stop = planFinanceOptionExits({
    positions: [long({ markPrice: 1 })], // -50%
    asOf,
  });
  expect(stop[0]).toMatchObject({ reason: "stop_loss" });
  const target = planFinanceOptionExits({
    positions: [long({ markPrice: 4 })], // +100%
    asOf,
  });
  expect(target[0]).toMatchObject({ reason: "take_profit" });
});

it("mirrors the threshold for a short option", () => {
  // A short sold at 2 and now worth 4 is a 100% loss, not a 100% gain.
  const exits = planFinanceOptionExits({
    positions: [long({ quantity: -1, markPrice: 4 })],
    asOf,
  });
  expect(exits[0]).toMatchObject({ reason: "stop_loss" });
});

it("leaves positions alone when the numbers needed to decide are missing", () => {
  expect(planFinanceOptionExits({ positions: [long({ markPrice: Number.NaN })], asOf })).toEqual(
    [],
  );
  expect(
    planFinanceOptionExits({ positions: [long({ averageCost: 0, markPrice: 1 })], asOf }),
  ).toEqual([]);
  // Equity instruments belong to the drift, not to this rule.
  expect(
    planFinanceOptionExits({ positions: [long({ instrument: "SPY", quantity: 10 })], asOf }),
  ).toEqual([]);
});

it("exposes defaults that would close a typical 0DTE position", () => {
  expect(DEFAULT_FINANCE_OPTION_EXIT_RULES.minDaysToExpiry).toBe(5);
});
