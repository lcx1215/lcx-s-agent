import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FinanceAlpacaRunRequest } from "./finance-alpaca-run.js";
import { runFinanceDailyCycle } from "./finance-daily-cycle.js";
import type { FinanceExecutionReceipt } from "./finance-execution-adapter.js";
import { syntheticSafetyContext } from "./finance-execution-safety.test-support.js";
import type { FinancePortfolioPlan } from "./finance-portfolio-composition.js";
import { readFinancePositionLedger } from "./finance-position-ledger.js";
import { buildFinanceResearchPortfolioPlan } from "./finance-research-portfolio-plan.js";
import type { FinanceTradeDecisionReviewRequest } from "./finance-trade-decision-review.js";
const mocks = vi.hoisted(() => ({ collect: vi.fn(), placeAlpaca: vi.fn() }));
vi.mock("./finance-free-market-collection-adapters.js", () => ({
  createChinaReachableUsEodHistoryCollectionAdapter: () => ({ collect: mocks.collect }),
}));
vi.mock("./finance-alpaca-run.js", () => ({
  fetchAlpacaVenueState: vi.fn().mockResolvedValue({
    ok: true,
    state: { openOrders: new Map(), positions: new Map(), recentOrders: new Map() },
  }),
  runFinanceAlpacaOrder: mocks.placeAlpaca,
}));
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
/**
 * The fixture quote sits on the last fixture close (2026-09-22: 205 - 199 * 0.15). A quote far from
 * the last close is an overnight gap, and the cycle halves a >3-sigma gap entry by design; these
 * tests are about convergence and headroom, not gaps.
 */
const ACME_QUOTE = 175.15;
function bars() {
  const start = Date.parse("2025-01-11T00:00:00Z");
  return Array.from({ length: 620 }, (_, i) => {
    const close = i < 420 ? 100 + i / 4 : 205 - (i - 420) * 0.15;
    const date = new Date(start + i * 86400_000).toISOString().slice(0, 10);
    return {
      data: { date, close, open: close, high: close + 1, low: close - 1, volume: 100 },
      sourceTimestamp: `${date}T20:00:00Z`,
      providerName: "fixture",
      sourceUrlOrArtifact: "fixture://bars",
    };
  });
}
async function runCycle(
  directory: string,
  policy: FinancePortfolioPlan["conflictPolicy"],
  options: {
    place?: boolean;
    withProvenance?: boolean;
    planAccountId?: string;
    withholdFast?: boolean;
    expiresDuringReview?: boolean;
    slowBudget?: number;
    maxInstrumentNotional?: number;
    positions?: () => Promise<{ instrument: string; quantity: number; marketValue: number }[]>;
  } = {},
) {
  mocks.collect.mockResolvedValue(bars());
  const asOf = "2026-09-22T20:00:30.000Z";
  const allocations = [
    { strategyId: "slow", budgetFraction: options.slowBudget ?? 0.4 },
    { strategyId: "fast", budgetFraction: options.withholdFast ? 0 : 0.4 },
  ];
  const portfolioPlan: FinancePortfolioPlan = options.withProvenance
    ? buildFinanceResearchPortfolioPlan({
        asOf,
        context: {
          accountId: options.planAccountId ?? "fixture",
          venue: options.place ? "alpaca" : "paper",
          validityMinutes: 240,
          allocationPolicy: "until_replaced_v1",
          conflictPolicy: policy,
          activeStrategyIds: ["slow", "fast"],
          requiredInstruments: ["ACME"],
        },
        proposal: {
          allocations: allocations.map((allocation) => ({
            ...allocation,
            evidenceIds: [`source:${allocation.strategyId}`],
          })),
        },
        supportedEvidenceIds: new Set(["source:slow", "source:fast"]),
        researchReceiptId: "quality:research-run-1",
      })
    : {
        asOf,
        validUntil: "2026-09-23T00:00:00Z",
        accountId: options.planAccountId ?? "fixture",
        venue: options.place ? "alpaca" : "paper",
        conflictPolicy: policy,
        allocations,
        candidates: [],
      };
  let executionAt = Date.parse(asOf);
  if (options.expiresDuringReview) {
    portfolioPlan.validUntil = new Date(executionAt + 1_000).toISOString();
  }
  return runFinanceDailyCycle({
    directory,
    instruments: ["ACME"],
    asOf,
    equity: 100_000,
    caps: {
      maxOrderNotional: 10_000,
      maxInstrumentNotional: options.maxInstrumentNotional ?? 20_000,
      maxOrdersPerRun: 2,
    },
    runAuthorizationId: "fixture",
    portfolioPlan,
    trendStrategies: [
      { ruleId: "slow", lookbackMonths: 12, instruments: ["ACME"] },
      { ruleId: "fast", lookbackMonths: 6, instruments: ["ACME"] },
    ],
    place: options.place ?? false,
    ...(options.place
      ? {
          venue: "alpaca" as const,
          accountId: "fixture",
          accountBookProvider: async () => ({
            accountId: "fixture",
            venue: "alpaca:paper" as const,
            observedAt: asOf,
            expiresAt: "2026-09-22T20:01:30.000Z",
            equity: 100_000,
            positions: options.positions ? await options.positions() : [],
          }),
          executionQuotes: new Map([
            [
              "ACME",
              {
                referencePrice: ACME_QUOTE,
                referencePriceAt: "2026-09-22T20:00:00.000Z",
                sourceUrlOrArtifact: "fixture://alpaca-quote",
                maxAgeMs: 60_000,
              },
            ],
          ]),
          executionNow: () => executionAt,
          ...(options.expiresDuringReview
            ? {
                tradeDecisionReviewer: async (request: FinanceTradeDecisionReviewRequest) => {
                  executionAt += 2_000;
                  return {
                    status: "completed" as const,
                    attempted: true,
                    provider: "fixture",
                    modelId: "fixture",
                    latencyMs: 2_000,
                    providerCallObserved: true,
                    adapterAttested: true,
                    decisions: request.candidates.map((candidate) => ({
                      candidateId: candidate.candidateId,
                      decision: "approve" as const,
                      rationale: "Approved fixture allocation",
                    })),
                  };
                },
              }
            : {}),
          createSafetyContext: syntheticSafetyContext,
        }
      : {}),
  });
}

function fixtureVenueReceipt(request: FinanceAlpacaRunRequest): FinanceExecutionReceipt {
  const recordedAt = "2026-09-22T20:00:30.000Z";
  const quantity = 1;
  const instrument = request.conclusion.instrument;
  const direction = request.conclusion.direction;
  if (!instrument || (direction !== "buy" && direction !== "sell")) {
    throw new Error("fixture venue receipt needs an executable instrument and side");
  }
  return {
    schemaVersion: "lcx_finance_execution_receipt_v1",
    receiptId: "fixture:daily-cycle-fill",
    accountId: "fixture",
    intentId: "fixture:daily-cycle-intent",
    ...(request.conclusion.decisionRef === undefined
      ? {}
      : { decisionRef: request.conclusion.decisionRef }),
    ...(request.researchLineage === undefined ? {} : { researchLineage: request.researchLineage }),
    ...(request.targetWeightAuthorization === undefined
      ? {}
      : { targetWeightAuthorization: request.targetWeightAuthorization }),
    runAuthorizationId: request.runAuthorizationId,
    adapterId: "fixture-alpaca-paper",
    adapterKind: "venue",
    venue: "alpaca:paper",
    instrument,
    side: direction,
    orderType: "market",
    quantity,
    referencePrice: request.market.referencePrice,
    referencePriceAt: request.market.referencePriceAt,
    notional: quantity * request.market.referencePrice,
    fill: {
      filledQuantity: quantity,
      fillPrice: request.market.referencePrice,
      filledAt: recordedAt,
      venueRef: "fixture:venue",
      terminalOrderIdentity: { orderId: "fixture:terminal-order", terminal: true },
    },
    executionAuthority: "declared_execution_adapter_required",
    recordedAt,
  };
}

async function run(policy: FinancePortfolioPlan["conflictPolicy"]) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portfolio-cycle-"));
  dirs.push(directory);
  return runCycle(directory, policy);
}
describe("portfolio targets reach the existing cycle drift consumer", () => {
  it("runs only the funded strategy and keeps its approved budget unchanged", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portfolio-withheld-"));
    dirs.push(directory);
    const result = await runCycle(directory, "block", { withProvenance: true, withholdFast: true });
    expect(result.portfolio?.withheldStrategies).toEqual([
      { strategyId: "fast", budgetFraction: 0, evidenceIds: ["source:fast"] },
    ]);
    expect(
      result.portfolio?.targets.every((target) =>
        target.contributions.every(
          (contribution) =>
            contribution.strategyId === "slow" && contribution.budgetFraction === 0.4,
        ),
      ),
    ).toBe(true);
    expect(result.portfolio?.targets.every((target) => !target.conflict)).toBe(true);
    expect(result.portfolio?.unallocatedCashWeight).toBeGreaterThanOrEqual(0.6);
    expect(result.drift[0]).toMatchObject({ instrument: "ACME", action: "buy", target: 0.4 });
  });
  it("holds a conflicting symbol without turning a blocked candidate into a sell", async () => {
    const result = await run("block");
    expect(result.portfolio?.targets[0]).toMatchObject({
      instrument: "ACME",
      conflict: true,
      blocked: true,
    });
    expect(result.portfolio?.targets[0]?.weight).toBeCloseTo(0.4);
    expect(result.drift[0]).toMatchObject({ action: "none", notional: 0 });
    expect(result.placed).toEqual([]);
  });
  it("assembles a fresh position whose target is inside the rebalance band", async () => {
    // A 5% band against a diversified target means every weight can sit below it. With no
    // position, the target is an entry, not noise: refusing it left the book in cash
    // forever (measured 2026-11-06: largest weight 4.4% against a 5% band, zero orders).
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portfolio-fresh-entry-"));
    dirs.push(directory);
    const result = await runCycle(directory, "block", { slowBudget: 0.03, withholdFast: true });
    expect(result.drift[0]).toMatchObject({
      instrument: "ACME",
      target: 0.03,
      current: 0,
      action: "buy",
      notional: 3_000,
    });
  });
  it("uses declared budget weighting only when explicitly chosen and retains cash", async () => {
    const result = await run("budget_weighted");
    expect(result.targets[0].weight).toBeCloseTo(0.4);
    expect(result.portfolio?.unallocatedCashWeight).toBeCloseTo(0.6);
    expect(result.drift[0]).toMatchObject({ action: "buy", notional: 10_000 });
    expect(result.portfolio?.targets[0].contributions.map((c) => c.strategyId)).toEqual([
      "slow",
      "fast",
    ]);
    expect(mocks.collect).toHaveBeenCalledOnce();
  });

  it("refuses Alpaca placement when the portfolio plan belongs to another account", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portfolio-cycle-account-mismatch-"));
    dirs.push(directory);

    await expect(
      runCycle(directory, "budget_weighted", { place: true, planAccountId: "other-account" }),
    ).rejects.toThrow("portfolio plan account does not match the execution account");
    expect(mocks.collect).not.toHaveBeenCalled();
    expect(mocks.placeAlpaca).not.toHaveBeenCalled();
  });

  it("carries research lineage into the durable venue fill", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portfolio-cycle-lineage-"));
    dirs.push(directory);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-22T20:00:30.000Z"));
    mocks.placeAlpaca.mockImplementation(async (request: FinanceAlpacaRunRequest) => ({
      ok: true,
      receipt: fixtureVenueReceipt(request),
      notes: [],
    }));

    const result = await runCycle(directory, "budget_weighted", {
      place: true,
      withProvenance: true,
    });

    expect(
      result.placed,
      JSON.stringify({
        refusals: result.refusals,
        dataIssues: result.dataIssues,
        drift: result.drift,
      }),
    ).toHaveLength(1);
    expect(mocks.placeAlpaca).toHaveBeenCalledOnce();
    const placementRequest = mocks.placeAlpaca.mock.calls[0]?.[0] as FinanceAlpacaRunRequest;
    expect(placementRequest.targetWeightAuthorization).toMatchObject({
      targetWeight: 0.4,
      driftBandFraction: 0.05,
    });
    expect(placementRequest.targetWeightAuthorization?.maxOrderNotional).toBeGreaterThan(0);
    const stored = await readFinancePositionLedger(directory);
    expect(stored.receipts).toHaveLength(1);
    expect(stored.receipts[0]?.adapterKind).toBe("venue");
    expect(stored.receipts[0]?.targetWeightAuthorization).toMatchObject({
      targetWeight: 0.4,
      driftBandFraction: 0.05,
    });
    expect(stored.receipts[0]?.researchLineage).toMatchObject({
      portfolioPlan: {
        asOf: "2026-09-22T20:00:30.000Z",
        validUntil: null,
        allocationPolicy: "until_replaced_v1",
        accountId: "fixture",
        venue: "alpaca",
        provenance: {
          kind: "finance_research_allocation",
          receiptId: "quality:research-run-1",
          evidenceIds: ["source:slow", "source:fast"],
        },
      },
      targetWeight: 0.4,
      contributions: expect.arrayContaining([
        expect.objectContaining({
          strategyId: "slow",
          evidenceReceiptId: expect.stringContaining("trend:slow:"),
          accountWeight: 0.4,
          evidenceIds: ["source:slow"],
        }),
      ]),
    });
  });

  it("preserves structured Alpaca safety failures alongside compatible refusals", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portfolio-cycle-safety-failure-"));
    dirs.push(directory);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-22T20:00:30.000Z"));
    mocks.placeAlpaca.mockResolvedValue({
      ok: false,
      stage: "place",
      refusals: ["execution_safety_state_unavailable"],
      safetyFailure: {
        stage: "facts",
        category: "account_snapshot_unavailable",
        operation: "read_account_safety_facts",
      },
    });

    const result = await runCycle(directory, "budget_weighted", { place: true });

    expect(result.refusals).toContain("ACME: execution_safety_state_unavailable");
    expect(result.executionFailures).toEqual([
      {
        instrument: "ACME",
        orderStage: "place",
        refusalReasons: ["execution_safety_state_unavailable"],
        safetyFailure: {
          stage: "facts",
          category: "account_snapshot_unavailable",
          operation: "read_account_safety_facts",
        },
      },
    ]);
    expect(result.placed).toEqual([]);
  });

  it("records the stage and reasons for refusals without a structured safety failure", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portfolio-cycle-refusal-stage-"));
    dirs.push(directory);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-22T20:00:30.000Z"));
    mocks.placeAlpaca.mockResolvedValue({
      ok: false,
      stage: "compile",
      refusals: ["execution_quote_unavailable"],
    });

    const result = await runCycle(directory, "budget_weighted", { place: true });

    expect(result.executionFailures).toEqual([
      {
        instrument: "ACME",
        orderStage: "compile",
        refusalReasons: ["execution_quote_unavailable"],
      },
    ]);
    expect(result.placed).toEqual([]);
  });
});

it("does not execute a portfolio that expired during completed review", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portfolio-expired-review-"));
  dirs.push(directory);
  mocks.placeAlpaca.mockImplementation(async (request: FinanceAlpacaRunRequest) => ({
    ok: true,
    receipt: fixtureVenueReceipt(request),
  }));
  const report = await runCycle(directory, "budget_weighted", {
    place: true,
    expiresDuringReview: true,
  });
  expect(report.tradeDecisionReview.status).toBe("completed");
  expect(mocks.placeAlpaca).not.toHaveBeenCalled();
  expect(report.refusals.join()).toContain("portfolio plan no longer valid at execution");
});

it.each([1, 0.5])(
  "converges from a first fill fraction of %s using actual account readback",
  async (firstFillFraction) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portfolio-convergence-"));
    dirs.push(directory);
    const requested: number[] = [];
    mocks.placeAlpaca.mockImplementation(async (request: FinanceAlpacaRunRequest) => {
      const notional = request.targetWeightAuthorization!.maxOrderNotional;
      requested.push(notional);
      const base = fixtureVenueReceipt(request);
      const id = `fixture:convergence:${requested.length}`;
      return {
        ok: true,
        receipt: {
          ...base,
          receiptId: id,
          intentId: id,
          quantity: notional / request.market.referencePrice,
          notional,
          fill: {
            ...base.fill,
            filledQuantity:
              (notional / request.market.referencePrice) *
              (requested.length === 1 ? firstFillFraction : 1),
            venueRef: id,
            terminalOrderIdentity: { orderId: id, terminal: true },
          },
        },
        notes: [],
      };
    });
    const positions = async () => {
      const ledger = await readFinancePositionLedger(directory);
      const quantity = ledger.receipts.reduce(
        (total, receipt) => total + (receipt.side === "buy" ? 1 : -1) * receipt.fill.filledQuantity,
        0,
      );
      return quantity > 0
        ? [{ instrument: "ACME", quantity, marketValue: quantity * ACME_QUOTE }]
        : [];
    };
    const reports = [];
    for (let cycle = 0; cycle < 5; cycle += 1) {
      reports.push(
        await runCycle(directory, "budget_weighted", {
          place: true,
          positions,
          maxInstrumentNotional: 40_000,
        }),
      );
    }
    const fourthOrder = firstFillFraction === 1 ? 5_000 : 10_000;
    expect(requested).toEqual([10_000, 10_000, 10_000, fourthOrder]);
    const firstWeight = 0.1 * firstFillFraction;
    expect(reports.map((report) => report.drift[0].current)).toEqual([
      0,
      firstWeight,
      Number((firstWeight + 0.1).toFixed(2)),
      Number((firstWeight + 0.2).toFixed(2)),
      0.35,
    ]);
    expect(reports[0].placed[0].notional).toBe(10_000 * firstFillFraction);
    const firstReceipt = (await readFinancePositionLedger(directory)).receipts[0];
    expect(firstReceipt.fill.filledQuantity).toBe(firstReceipt.quantity * firstFillFraction);
    expect(reports[4].drift[0]).toMatchObject({ action: "none", notional: 0 });
    expect(reports[4].placed).toEqual([]);
    expect(reports[4].tradeDecisionReview.status).toBe("not_needed");
    expect((await readFinancePositionLedger(directory)).receipts).toHaveLength(4);

    // A subsequent allocation changes the destination; old fills stay in the
    // readback and are reduced, rather than being forgotten or bought again.
    const reduced = await runCycle(directory, "budget_weighted", {
      place: true,
      positions,
      slowBudget: 0.2,
      maxInstrumentNotional: 40_000,
    });
    expect(reduced.drift[0]).toMatchObject({
      action: "sell",
      current: 0.35,
      target: 0.2,
      notional: 10_000,
    });
    const settled = await runCycle(directory, "budget_weighted", {
      place: true,
      positions,
      slowBudget: 0.2,
      maxInstrumentNotional: 40_000,
    });
    expect(settled.drift[0]).toMatchObject({
      action: "none",
      current: 0.25,
      target: 0.2,
      notional: 0,
    });
    expect(settled.portfolio?.unallocatedCashWeight).toBeCloseTo(0.8);
    expect(settled.tradeDecisionReview.status).toBe("not_needed");
    expect(requested).toEqual([10_000, 10_000, 10_000, fourthOrder, 10_000]);
    const restored = await runCycle(directory, "budget_weighted", {
      place: true,
      positions,
      slowBudget: 0.4,
      maxInstrumentNotional: 40_000,
    });
    expect(restored.drift[0]).toMatchObject({
      action: "buy",
      current: 0.25,
      target: 0.4,
      notional: 10_000,
    });
    const restoredReadback = await runCycle(directory, "budget_weighted", {
      place: true,
      positions,
      slowBudget: 0.4,
      maxInstrumentNotional: 40_000,
    });
    expect(restoredReadback.drift[0]).toMatchObject({
      action: "none",
      current: 0.35,
      target: 0.4,
      notional: 0,
    });
    expect(restoredReadback.placed).toEqual([]);
    expect(requested).toEqual([10_000, 10_000, 10_000, fourthOrder, 10_000, 10_000]);

    expect((await readFinancePositionLedger(directory)).receipts).toHaveLength(6);
  },
);

it("uses remaining instrument exposure for a positive allocation before review and execution", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portfolio-headroom-"));
  dirs.push(directory);
  mocks.placeAlpaca.mockImplementation(async (request: FinanceAlpacaRunRequest) => ({
    ok: true,
    receipt: fixtureVenueReceipt(request),
  }));
  const report = await runCycle(directory, "budget_weighted", {
    place: true,
    positions: async () => [{ instrument: "ACME", quantity: 90, marketValue: 18000 }],
  });
  expect(report.drift[0]).toMatchObject({
    action: "buy",
    current: 0.18,
    target: 0.4,
    notional: 2000,
  });
  expect(report.tradeDecisionReview.candidateInputs?.[0].notional).toBe(2000);
  expect(mocks.placeAlpaca.mock.calls[0]?.[0]).toMatchObject({
    committedInstrumentNotional: 18000,
    targetWeightAuthorization: { maxOrderNotional: 2000 },
  });
  const { compileFinanceAlpacaOrderIntent } =
    await vi.importActual<typeof import("./finance-alpaca-run.js")>("./finance-alpaca-run.js");
  const compiled = compileFinanceAlpacaOrderIntent(mocks.placeAlpaca.mock.calls[0][0]);
  expect(compiled.ok).toBe(true);
  if (!compiled.ok) {
    throw new Error(compiled.refusals.join("; "));
  }
  // Whole shares at the quote: the order fills the 2000 authorization without exceeding it.
  const orderNotional = compiled.intent.quantity * compiled.intent.referencePrice;
  expect(orderNotional).toBeLessThanOrEqual(2000);
  expect(orderNotional).toBeGreaterThan(2000 - ACME_QUOTE);
});

it("keeps an unmet target explicit at the cap without repeatedly requesting another buy", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portfolio-at-cap-"));
  dirs.push(directory);
  const report = await runCycle(directory, "budget_weighted", {
    place: true,
    positions: async () => [{ instrument: "ACME", quantity: 100, marketValue: 20000 }],
  });
  expect(report.drift[0]).toMatchObject({ action: "none", current: 0.2, target: 0.4, notional: 0 });
  expect(report.refusals).toContain(
    "ACME: instrument exposure at declared cap; target remains unmet",
  );
  expect(report.tradeDecisionReview.status).toBe("not_needed");
  expect(mocks.placeAlpaca).not.toHaveBeenCalled();
});

it("executes a provenance-free controller rule plan with top1 weight and truthful rule attribution", async () => {
  const { buildFinanceStrategyRulePerformance } =
    await import("./finance-strategy-rule-performance.js");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "controller-rule-plan-"));
  dirs.push(directory);
  const start = Date.parse("2025-01-11T00:00:00Z");
  const seriesFor = (dailyStep: number) =>
    Array.from({ length: 620 }, (_, i) => {
      const close = 100 + i * dailyStep;
      const date = new Date(start + i * 86400_000).toISOString().slice(0, 10);
      return {
        data: { date, close, open: close, high: close + 1, low: close - 1, volume: 100 },
        sourceTimestamp: `${date}T20:00:00Z`,
        providerName: "fixture",
        sourceUrlOrArtifact: "fixture://bars",
      };
    });
  const seriesByInstrument: Record<string, ReturnType<typeof seriesFor>> = {
    ACME: seriesFor(0.1),
    MFE: seriesFor(0.02),
  };
  mocks.collect.mockImplementation(
    async (request: { instrument: string }) =>
      seriesByInstrument[request.instrument] ?? seriesByInstrument.ACME,
  );
  vi.useFakeTimers({ toFake: ["Date"] });
  const asOf = "2026-09-22T20:00:30.000Z";
  vi.setSystemTime(new Date(asOf));
  mocks.placeAlpaca.mockImplementation(async (request: FinanceAlpacaRunRequest) => ({
    ok: true,
    receipt: fixtureVenueReceipt(request),
    notes: [],
  }));
  const lastClose = (instrument: string) => seriesByInstrument[instrument].at(-1)!.data.close;

  const result = await runFinanceDailyCycle({
    directory,
    instruments: ["ACME", "MFE"],
    asOf,
    equity: 100_000,
    venue: "alpaca",
    accountId: "fixture",
    caps: { maxOrderNotional: 40_000, maxInstrumentNotional: 60_000, maxOrdersPerRun: 2 },
    runAuthorizationId: "controller-rule-plan",
    portfolioPlan: {
      asOf,
      validUntil: "2026-09-23T00:00:00.000Z",
      accountId: "fixture",
      venue: "alpaca",
      conflictPolicy: "block",
      allocations: [{ strategyId: "top1_vol26", budgetFraction: 1 }],
      candidates: [],
    },
    trendStrategies: [
      {
        ruleId: "top1_vol26",
        lookbackMonths: 12,
        instruments: ["ACME", "MFE"],
        selection: { mode: "top_n_by_trailing_return", topN: 1, absoluteFilter: true },
        riskBudget: { mode: "volatility_target", annualisedVolTarget: 0.26, maxExposure: 1 },
      },
    ],
    place: true,
    accountBookProvider: async () => ({
      accountId: "fixture",
      venue: "alpaca:paper" as const,
      observedAt: asOf,
      expiresAt: "2026-09-22T20:01:30.000Z",
      equity: 100_000,
      positions: [],
    }),
    executionQuotes: new Map(
      ["ACME", "MFE"].map((instrument) => [
        instrument,
        {
          referencePrice: lastClose(instrument),
          referencePriceAt: "2026-09-22T20:00:00.000Z",
          sourceUrlOrArtifact: "fixture://alpaca-quote",
          maxAgeMs: 60_000,
        },
      ]),
    ),
    executionNow: () => Date.parse(asOf),
    createSafetyContext: syntheticSafetyContext,
  });

  const targetWeights = new Map(result.targets.map((target) => [target.instrument, target.weight]));
  expect(targetWeights.get("ACME")).toBeGreaterThan(0);
  expect(targetWeights.get("MFE") ?? 0).toBe(0);
  expect(result.placed.map((item) => item.instrument)).toEqual(["ACME"]);

  const stored = await readFinancePositionLedger(directory);
  expect(stored.receipts).toHaveLength(1);
  const lineage = stored.receipts[0]?.researchLineage;
  expect(lineage?.portfolioPlan.provenance).toBeUndefined();
  expect(lineage?.contributions).toEqual([expect.objectContaining({ strategyId: "top1_vol26" })]);

  const performance = buildFinanceStrategyRulePerformance({
    asOf,
    rules: [
      {
        ruleId: "top1_vol26",
        state: "active",
        form: "cross_asset_trend",
        instruments: ["ACME", "MFE"],
      } as never,
    ],
    receipts: stored.receipts,
    positions: [],
  });
  expect(performance.rules[0]).toMatchObject({ ruleId: "top1_vol26", attributedReceiptCount: 1 });
  expect(performance.rules[0].attributedNotional).toBeGreaterThan(0);
});
