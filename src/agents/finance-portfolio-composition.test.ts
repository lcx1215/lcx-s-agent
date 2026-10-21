import { expect, it } from "vitest";
import {
  financeStrategyCapitalBudget,
  financePortfolioPlanSchema,
} from "./finance-portfolio-composition.js";

it.each([
  { fraction: 0, committed: 0, available: 0 },
  { fraction: 0.1, committed: 2500, available: 7500 },
  { fraction: 0.1, committed: 15000, available: 0 },
])(
  "consumes allocation without renormalizing unused capital $fraction $committed",
  ({ fraction, committed, available }) => {
    const budget = financeStrategyCapitalBudget({
      plan: {
        asOf: "2026-10-14T18:00:00Z",
        validUntil: "2026-10-14T20:00:00Z",
        venue: "alpaca",
        accountId: "paper",
        conflictPolicy: "block",
        allocations: [{ strategyId: "orb", budgetFraction: fraction }],
        candidates: [],
      },
      asOf: "2026-10-14T19:00:00Z",
      accountId: "paper",
      venue: "alpaca",
      strategyId: "orb",
      equity: 100000,
      committedNotional: committed,
    });
    expect(budget.availableNotional).toBe(available);
  },
);

it("keeps a newly approved standing budget across sessions while legacy plans still expire", () => {
  const legacy = {
    asOf: "2026-10-14T18:00:00Z",
    validUntil: "2026-10-14T19:00:00Z",
    venue: "alpaca" as const,
    accountId: "paper",
    conflictPolicy: "block" as const,
    allocations: [{ strategyId: "orb", budgetFraction: 0.1 }],
    candidates: [],
  };
  const request = {
    asOf: "2026-10-15T14:00:00Z",
    accountId: "paper",
    venue: "alpaca",
    strategyId: "orb",
    equity: 100000,
    committedNotional: 2500,
  };
  expect(() => financeStrategyCapitalBudget({ ...request, plan: legacy })).toThrow("stale");
  expect(() => financePortfolioPlanSchema.parse({ ...legacy, validUntil: null })).toThrow(
    "explicit standing",
  );
  expect(() =>
    financePortfolioPlanSchema.parse({
      ...legacy,
      validUntil: null,
      allocationPolicy: "until_replaced_v1",
    }),
  ).toThrow("research provenance");
  const standing = financePortfolioPlanSchema.parse({
    ...legacy,
    validUntil: null,
    allocationPolicy: "until_replaced_v1",
    provenance: {
      kind: "finance_research_allocation",
      receiptId: "quality:new",
      evidenceIds: ["e1"],
    },
  });
  expect(financeStrategyCapitalBudget({ ...request, plan: standing })).toMatchObject({
    availableNotional: 7500,
    validUntil: null,
    allocationPolicy: "until_replaced_v1",
  });
  expect(
    financeStrategyCapitalBudget({
      ...request,
      plan: { ...standing, allocations: [{ strategyId: "orb", budgetFraction: 0 }] },
    }).availableNotional,
  ).toBe(0);
  expect(() =>
    financeStrategyCapitalBudget({ ...request, accountId: "other", plan: standing }),
  ).toThrow("account");
});
