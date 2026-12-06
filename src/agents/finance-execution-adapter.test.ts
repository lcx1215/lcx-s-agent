import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPaperExecutionAdapter,
  buildFinanceExecutionReceipt,
  DEFAULT_FINANCE_RISK_BUDGET,
  FINANCE_EXECUTION_RECEIPT_SCHEMA,
  FINANCE_RISK_BUDGET_ANY_INSTRUMENT,
  type FinanceExecutionAdapter,
  type FinanceExecutionIntent,
  type FinanceRiskBudget,
  missingUnattendedCaps,
  placeFinanceOrder,
} from "./finance-execution-adapter.js";
import { syntheticSafetyContext } from "./finance-execution-safety.test-support.js";
import { appendFinancePaperEconomicsPromotion } from "./finance-paper-promotion.js";

// T3: this suite exercises the live-execution safety pipeline with venue (test-double)
// adapters, so the test environment is declared "armed". The gate's unarmed refusal is
// covered explicitly in the "live execution arm switch (T3)" block at the bottom, which
// temporarily clears the variable.
process.env.LCX_FINANCE_LIVE_EXECUTION = "1";

type PlacementRequest = Parameters<typeof placeFinanceOrder>[0];

const budget: FinanceRiskBudget = {
  automation: "attended",
  maxOrderNotional: 10_000,
  maxInstrumentNotional: 25_000,
  maxOrdersPerRun: 5,
  allowedInstruments: ["AAPL"],
};

/** Same numbers, but nobody is watching: the caps stop being optional. */
const unattendedBudget: FinanceRiskBudget = {
  ...budget,
  automation: "unattended",
};

const intent: FinanceExecutionIntent = {
  intentId: "intent-1",
  instrument: "AAPL",
  side: "buy",
  orderType: "market",
  quantity: 10,
  referencePrice: 231.4,
  referencePriceAt: new Date().toISOString(),
  runAuthorizationId: "run-1",
  rationale: "fixture",
};

const paper = createPaperExecutionAdapter({ instruments: ["AAPL"] });

function request(overrides: Partial<PlacementRequest> = {}): PlacementRequest {
  const input: PlacementRequest = {
    mode: "live_execution",
    intent,
    budget,
    adapters: [paper],
    executionAdapterId: "paper",
    committedInstrumentNotional: 0,
    ordersPlacedThisRun: 0,
    recordedAt: "2026-09-18T03:00:00Z",
    ...overrides,
  };
  const adapter = input.adapters.find((candidate) => candidate.id === input.executionAdapterId);
  if (adapter) {
    return {
      ...input,
      safetyContext: syntheticSafetyContext({
        intent: input.intent,
        budget: input.budget,
        adapterId: adapter.id,
        venue: adapter.venue,
      }),
    };
  }
  return input;
}

function spyAdapter(): { adapter: FinanceExecutionAdapter; invoke: ReturnType<typeof vi.fn> } {
  const invoke = vi.fn(async () => ({
    filledQuantity: 1,
    fillPrice: 1,
    filledAt: "2026-09-18T03:00:00Z",
    venueRef: "spy",
    terminalOrderIdentity: { orderId: "synthetic-terminal", terminal: true as const },
  }));
  return {
    invoke,
    adapter: {
      id: "spy",
      venue: "spy",
      kind: "venue",
      orderTypes: ["market", "limit"],
      instruments: ["AAPL"],
      credentialsAuthority: "external",
      execute: invoke,
    },
  };
}

describe("finance execution adapter seam", () => {
  it("places a paper order through the declared adapter and stamps the receipt", async () => {
    const result = await placeFinanceOrder(request());

    expect(result.status).toBe("placed");
    expect(result.refusalReasons).toEqual([]);
    expect(result.receipt).toMatchObject({
      schemaVersion: FINANCE_EXECUTION_RECEIPT_SCHEMA,
      intentId: "intent-1",
      runAuthorizationId: "run-1",
      adapterId: "paper",
      adapterKind: "paper",
      instrument: "AAPL",
      side: "buy",
      notional: 2314,
      executionAuthority: "declared_execution_adapter_required",
      recordedAt: "2026-09-18T03:00:00Z",
    });
    // A paper fill must never read as a market observation.
    expect(result.receipt?.fill.venueRef).toContain("paper");
  });

  it("refuses every mode other than live_execution before any adapter runs", async () => {
    const { adapter, invoke } = spyAdapter();
    for (const mode of ["research_only", "strategy_candidate", "conditional_trade_candidate"]) {
      const result = await placeFinanceOrder(
        request({
          mode: mode as PlacementRequest["mode"],
          adapters: [adapter],
          executionAdapterId: "spy",
        }),
      );
      expect(result.status).toBe("refused");
      expect(result.refusalReasons).toContain("finance_execution_requires_live_execution_mode");
      expect(result.receipt).toBeUndefined();
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it("requires an explicit run authorization and a declared adapter", async () => {
    const noAuthorization = await placeFinanceOrder(
      request({
        intent: {
          ...intent,
          runAuthorizationId: "  ",
          researchLineage: {
            portfolioPlan: {
              asOf: "2026-09-18T00:00:00.000Z",
              validUntil: "2026-09-19T00:00:00.000Z",
              accountId: "fixture-account",
              venue: "paper",
              provenance: {
                kind: "finance_research_allocation",
                receiptId: "quality:fixture",
                evidenceIds: ["source:fixture"],
              },
            },
            targetWeight: 0.25,
            contributions: [
              {
                strategyId: "fixture-strategy",
                evidenceReceiptId: "candidate:fixture",
                stance: "accumulate",
                sleeveWeight: 0.5,
                accountWeight: 0.25,
                evidenceIds: ["source:fixture"],
              },
            ],
          },
        },
      }),
    );
    expect(noAuthorization.refusalReasons).toContain("explicit_run_authorization_required");

    const undeclared = await placeFinanceOrder(request({ executionAdapterId: "not-registered" }));
    expect(undeclared.refusalReasons).toContain("declared_execution_adapter_required");
    expect(undeclared.status).toBe("refused");
  });

  it("requires the adapter to accept the instrument and the order type", async () => {
    const narrow = createPaperExecutionAdapter({ instruments: ["MSFT"], orderTypes: ["limit"] });
    const result = await placeFinanceOrder(request({ adapters: [narrow] }));

    expect(result.refusalReasons).toContain("declared_adapter_instrument_unsupported");
    expect(result.refusalReasons).toContain("declared_adapter_order_type_unsupported");
    expect(result.receipt).toBeUndefined();
  });

  it("refuses target authorization when it contradicts research lineage", async () => {
    const { adapter, invoke } = spyAdapter();
    const result = await placeFinanceOrder(
      request({
        intent: {
          ...intent,
          researchLineage: {
            portfolioPlan: {
              asOf: "2026-09-18T00:00:00.000Z",
              validUntil: "2026-09-19T00:00:00.000Z",
              accountId: "fixture-account",
              venue: "paper",
            },
            targetWeight: 0.25,
            contributions: [
              {
                strategyId: "fixture-strategy",
                evidenceReceiptId: "candidate:fixture",
                stance: "accumulate",
                sleeveWeight: 0.5,
                accountWeight: 0.25,
              },
            ],
          },
          targetWeightAuthorization: {
            targetWeight: 0.3,
            driftBandFraction: 0.05,
            maxOrderNotional: 5_000,
          },
        },
        adapters: [adapter],
        executionAdapterId: adapter.id,
      }),
    );

    expect(result.status).toBe("refused");
    expect(result.refusalReasons).toContain("execution_intent_target_weight_lineage_mismatch");
    expect(result.receipt).toBeUndefined();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("preserves the default allowlist but requires a complete risk-increase budget", async () => {
    expect(DEFAULT_FINANCE_RISK_BUDGET.allowedInstruments).toEqual([
      FINANCE_RISK_BUDGET_ANY_INSTRUMENT,
    ]);
    const result = await placeFinanceOrder(
      request({ budget: DEFAULT_FINANCE_RISK_BUDGET, adapters: [paper] }),
    );

    expect(result.status).toBe("refused");
    expect(result.refusalReasons).toContain("execution_safety_increase_requires_complete_budget");
  });

  it("still refuses when the allowlist is explicitly empty or names another instrument", async () => {
    const empty = await placeFinanceOrder(
      request({ budget: { ...budget, allowedInstruments: [] }, adapters: [paper] }),
    );
    expect(empty.status).toBe("refused");
    expect(empty.refusalReasons).toContain("risk_budget_instrument_not_allowed");

    const narrowed = await placeFinanceOrder(
      request({ budget: { ...budget, allowedInstruments: ["MSFT"] }, adapters: [paper] }),
    );
    expect(narrowed.status).toBe("refused");
    expect(narrowed.refusalReasons).toContain("risk_budget_instrument_not_allowed");
  });

  it("treats the any-instrument token as open at the adapter level too", async () => {
    const openAdapter = createPaperExecutionAdapter({
      instruments: [FINANCE_RISK_BUDGET_ANY_INSTRUMENT],
    });
    const result = await placeFinanceOrder(
      request({
        adapters: [openAdapter],
        budget: { ...budget, allowedInstruments: [FINANCE_RISK_BUDGET_ANY_INSTRUMENT] },
      }),
    );

    expect(result.status).toBe("placed");
    expect(result.refusalReasons).toEqual([]);
  });

  it("refuses orders that break the order, instrument or count budget", async () => {
    const tooLarge = await placeFinanceOrder(request({ intent: { ...intent, quantity: 100 } }));
    expect(tooLarge.refusalReasons).toContain("risk_budget_order_notional_exceeded");

    const instrumentCap = await placeFinanceOrder(request({ committedInstrumentNotional: 24_000 }));
    expect(instrumentCap.refusalReasons).toContain("risk_budget_instrument_notional_exceeded");

    const countCap = await placeFinanceOrder(request({ ordersPlacedThisRun: 5 }));
    expect(countCap.refusalReasons).toContain("risk_budget_order_count_exceeded");
  });

  it("reports every boundary one order would cross instead of only the first", async () => {
    const result = await placeFinanceOrder(
      request({
        mode: "research_only",
        intent: { ...intent, quantity: 100, runAuthorizationId: "" },
        budget: { ...budget, allowedInstruments: [] },
      }),
    );

    expect(result.refusalReasons).toEqual([
      "finance_execution_requires_live_execution_mode",
      "explicit_run_authorization_required",
      "risk_budget_instrument_not_allowed",
      "risk_budget_order_notional_exceeded",
    ]);
  });

  it("does not let attended mode bypass complete risk-increase caps", async () => {
    const bare = await placeFinanceOrder(
      request({
        budget: {
          ...budget,
          automation: "attended",
          maxOrderNotional: undefined,
          maxInstrumentNotional: undefined,
          maxOrdersPerRun: undefined,
        },
      }),
    );

    expect(bare.status).toBe("refused");
    expect(bare.refusalReasons).toContain("execution_safety_increase_requires_complete_budget");
    expect(missingUnattendedCaps({ ...budget, automation: "attended" })).toEqual([]);
  });

  it("refuses an unattended run that declines to name every ceiling", async () => {
    const result = await placeFinanceOrder(
      request({
        budget: {
          ...unattendedBudget,
          maxOrderNotional: undefined,
          maxInstrumentNotional: undefined,
          maxOrdersPerRun: undefined,
        },
      }),
    );

    expect(result.status).toBe("refused");
    expect(result.receipt).toBeUndefined();
    expect(result.refusalReasons).toEqual([
      "risk_budget_unattended_requires_max_order_notional",
      "risk_budget_unattended_requires_max_instrument_notional",
      "risk_budget_unattended_requires_max_orders_per_run",
    ]);
  });

  it("names only the caps an unattended run still owes, so all can be fixed in one pass", async () => {
    const partial = await placeFinanceOrder(
      request({ budget: { ...unattendedBudget, maxOrdersPerRun: undefined } }),
    );

    expect(partial.refusalReasons).toEqual(["risk_budget_unattended_requires_max_orders_per_run"]);
    expect(missingUnattendedCaps({ ...unattendedBudget, maxOrdersPerRun: undefined })).toEqual([
      "maxOrdersPerRun",
    ]);
  });

  it("places an unattended run once every ceiling is declared", async () => {
    const result = await placeFinanceOrder(request({ budget: unattendedBudget }));

    expect(result.status).toBe("placed");
    expect(result.refusalReasons).toEqual([]);
  });

  it("still enforces a declared cap under unattended: refusing does not become declaring", async () => {
    const result = await placeFinanceOrder(
      request({
        budget: { ...unattendedBudget, maxOrderNotional: 100 },
        intent: { ...intent, quantity: 10, referencePrice: 231.4 },
      }),
    );

    expect(result.refusalReasons).toContain("risk_budget_order_notional_exceeded");
  });

  it("keeps the default budget attended, so nobody inherits unattended by omission", () => {
    expect(DEFAULT_FINANCE_RISK_BUDGET.automation).toBe("attended");
    expect(missingUnattendedCaps(DEFAULT_FINANCE_RISK_BUDGET)).toEqual([]);
  });

  it("refuses a market order that carries a limit price and a limit order without one", async () => {
    const marketWithLimit = await placeFinanceOrder(
      request({ intent: { ...intent, limitPrice: 200 } }),
    );
    expect(marketWithLimit.refusalReasons).toContain(
      "execution_intent_limit_price_forbidden_for_market_order",
    );

    const limitWithoutPrice = await placeFinanceOrder(
      request({ intent: { ...intent, orderType: "limit" } }),
    );
    expect(limitWithoutPrice.refusalReasons).toContain("execution_intent_limit_price_required");
  });

  it("requires a timestamped reference price rather than assuming one", async () => {
    const result = await placeFinanceOrder(
      request({ intent: { ...intent, referencePriceAt: "", referencePrice: Number.NaN } }),
    );

    expect(result.refusalReasons).toContain("execution_intent_reference_price_required");
    expect(result.refusalReasons).toContain("execution_intent_reference_price_timestamp_required");
  });

  it("clamps a paper limit fill to the limit and states its slippage assumption", async () => {
    const buy = await placeFinanceOrder(
      request({
        adapters: [createPaperExecutionAdapter({ instruments: ["AAPL"], slippageBps: 100 })],
        intent: { ...intent, orderType: "limit", limitPrice: 231 } as FinanceExecutionIntent,
      }),
    );
    expect(buy.receipt?.fill.fillPrice).toBe(231);

    const sell = await placeFinanceOrder(
      request({
        adapters: [createPaperExecutionAdapter({ instruments: ["AAPL"], slippageBps: 100 })],
        intent: {
          ...intent,
          side: "sell",
          orderType: "limit",
          limitPrice: 232,
        } as FinanceExecutionIntent,
      }),
    );
    expect(sell.receipt?.fill.fillPrice).toBe(232);
    expect(sell.receipt?.fill.venueRef).toContain("slippageBps=100");
  });

  it("derives a stable receipt id from the intent rather than a random one", async () => {
    const first = await placeFinanceOrder(request());
    const second = await placeFinanceOrder(request());
    expect(first.receipt?.receiptId).not.toBe(second.receipt?.receiptId);
    const receipt = first.receipt!;
    expect(
      buildFinanceExecutionReceipt({
        intent,
        adapter: paper,
        fill: receipt.fill,
        recordedAt: receipt.recordedAt,
        accountId: receipt.accountId,
      }).receiptId,
    ).toBe(receipt.receiptId);
  });
});

/**
 * The two things this boundary did not look at.
 *
 * `stopPrice` was never read here even though the intent type documents why it matters ("Sizing from
 * a stop and then placing an order with none is worse than not asking for one, because it looks
 * controlled"). And the two counters that feed the caps were unguarded, so a negative one widened
 * the cap it is meant to consume. Both are reachable through the exported `placeFinanceOrder`, which
 * takes a plain object, so neither depends on `compileExecutionIntent` having been used.
 */
describe("the stop price and the budget counters", () => {
  const withStop = (stopPrice: number, side: FinanceExecutionIntent["side"] = "buy") =>
    request({ intent: { ...intent, side, stopPrice } as FinanceExecutionIntent });

  it("accepts a stop on the correct side of each direction", async () => {
    const buy = await placeFinanceOrder(withStop(220));
    expect(buy.status).toBe("placed");
    const sell = await placeFinanceOrder(withStop(240, "sell"));
    expect(sell.status).toBe("placed");
  });

  it("refuses a stop on the wrong side of the entry", async () => {
    // referencePrice is 231.4, so 240 is above a long entry and 220 is below a short one.
    const buy = await placeFinanceOrder(withStop(240));
    expect(buy.refusalReasons).toContain("execution_intent_stop_price_on_wrong_side");
    const sell = await placeFinanceOrder(withStop(220, "sell"));
    expect(sell.refusalReasons).toContain("execution_intent_stop_price_on_wrong_side");
  });

  it("refuses a stop that sits exactly on the entry", async () => {
    const result = await placeFinanceOrder(withStop(intent.referencePrice));
    expect(result.refusalReasons).toContain("execution_intent_stop_price_on_wrong_side");
  });

  it("refuses a stop that is not a positive number", async () => {
    for (const stopPrice of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = await placeFinanceOrder(withStop(stopPrice));
      expect(result.refusalReasons).toContain("execution_intent_stop_price_must_be_positive");
    }
  });

  it("requires an explicit crypto protection limit below the stop", async () => {
    const missingStop = await placeFinanceOrder(
      request({
        intent: { ...intent, protectionLimitPrice: 219 } as FinanceExecutionIntent,
      }),
    );
    expect(missingStop.refusalReasons).toContain(
      "execution_intent_protection_limit_requires_stop_price",
    );

    const aboveStop = await placeFinanceOrder(
      request({
        intent: {
          ...intent,
          stopPrice: 220,
          protectionLimitPrice: 221,
        } as FinanceExecutionIntent,
      }),
    );
    expect(aboveStop.refusalReasons).toContain(
      "execution_intent_protection_limit_price_above_stop",
    );

    const sell = await placeFinanceOrder(
      request({
        intent: {
          ...intent,
          side: "sell",
          protectionLimitPrice: 219,
        } as FinanceExecutionIntent,
      }),
    );
    expect(sell.refusalReasons).toContain("execution_intent_protection_limit_forbidden_for_sell");
  });

  it("still places an order that carries no stop at all", async () => {
    // A stop is optional; refusing a bare order is a different control's job.
    const result = await placeFinanceOrder(request());
    expect(result.status).toBe("placed");
  });

  it("refuses a negative committed notional instead of widening the instrument cap", async () => {
    const control = await placeFinanceOrder(request({ committedInstrumentNotional: 24_000 }));
    expect(control.refusalReasons).toContain("risk_budget_instrument_notional_exceeded");

    const widened = await placeFinanceOrder(request({ committedInstrumentNotional: -1_000_000 }));
    expect(widened.status).toBe("refused");
    expect(widened.refusalReasons).toContain("committed_instrument_notional_must_be_non_negative");
  });

  it("refuses a negative order count instead of widening the per-run cap", async () => {
    const control = await placeFinanceOrder(request({ ordersPlacedThisRun: 5 }));
    expect(control.refusalReasons).toContain("risk_budget_order_count_exceeded");

    const widened = await placeFinanceOrder(request({ ordersPlacedThisRun: -100 }));
    expect(widened.status).toBe("refused");
    expect(widened.refusalReasons).toContain("orders_placed_this_run_must_be_non_negative");
  });
});

it("uses only explicit terminal venue identity for replay-stable receipts", async () => {
  const adapter: FinanceExecutionAdapter = {
    ...paper,
    id: "venue-test",
    kind: "venue",
    // `:paper` keeps this fixture out of the real-money gate. The bare name
    // "fixture" classifies as live (fail-closed), which would subject a receipt
    // identity test to the paper-promotion evidence gate — unrelated concerns.
    venue: "fixture:paper",
    execute: async () => ({
      filledQuantity: 10,
      fillPrice: 231.4,
      filledAt: "2026-09-17T21:00:00Z",
      venueRef: "not-assumed-unique",
      terminalOrderIdentity: { orderId: "order-one", terminal: true },
    }),
  };
  const first = await placeFinanceOrder(
    request({ adapters: [adapter], executionAdapterId: adapter.id }),
  );
  const second = await placeFinanceOrder(
    request({
      adapters: [adapter],
      executionAdapterId: adapter.id,
      recordedAt: "2026-09-19T03:00:00Z",
    }),
  );
  expect(second.receipt?.receiptId).not.toBe(first.receipt?.receiptId);
  expect(
    buildFinanceExecutionReceipt({
      intent,
      adapter,
      fill: first.receipt!.fill,
      recordedAt: "2026-09-19T03:00:00Z",
      accountId: first.receipt!.accountId,
    }).receiptId,
  ).toBe(first.receipt!.receiptId);
  const paperFirst = await placeFinanceOrder(request());
  const paperSecond = await placeFinanceOrder(request({ recordedAt: "2026-09-19T03:00:00Z" }));
  expect(paperSecond.receipt?.receiptId).not.toBe(paperFirst.receipt?.receiptId);
});

describe("declared final execution contracts cannot disable the gate", () => {
  it.each(["maxOrderNotional", "maxInstrumentNotional", "maxOrdersPerRun"] as const)(
    "rejects invalid declared %s even when attended",
    async (key) => {
      for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, null, "100"]) {
        const { adapter, invoke } = spyAdapter();
        const declaredBudget = { ...budget };
        Reflect.set(declaredBudget, key, value);
        const result = await placeFinanceOrder(
          request({ budget: declaredBudget, adapters: [adapter], executionAdapterId: adapter.id }),
        );
        expect(result.status).toBe("refused");
        expect(
          result.refusalReasons.some(
            (reason) => reason.startsWith("risk_budget_max_") && reason.endsWith("_invalid"),
          ),
        ).toBe(true);
        expect(invoke).not.toHaveBeenCalled();
      }
    },
  );
  it("rejects fractional order ceilings", async () => {
    const { adapter, invoke } = spyAdapter();
    const result = await placeFinanceOrder(
      request({
        budget: { ...budget, maxOrdersPerRun: 1.5 },
        adapters: [adapter],
        executionAdapterId: adapter.id,
      }),
    );
    expect(result.refusalReasons).toContain("risk_budget_max_orders_per_run_invalid");
    expect(invoke).not.toHaveBeenCalled();
  });
  it.each(["automation", "side", "orderType"])("rejects an unknown runtime %s", async (field) => {
    const { adapter, invoke } = spyAdapter();
    const input = request({
      budget: { ...budget },
      intent: { ...intent },
      adapters: [adapter],
      executionAdapterId: adapter.id,
    });
    Reflect.set(field === "automation" ? input.budget : input.intent, field, "unrecognized");
    expect((await placeFinanceOrder(input)).status).toBe("refused");
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("live execution arm switch (T3)", () => {
  const priorArmed = process.env.LCX_FINANCE_LIVE_EXECUTION;

  afterEach(() => {
    if (priorArmed === undefined) {
      delete process.env.LCX_FINANCE_LIVE_EXECUTION;
    } else {
      process.env.LCX_FINANCE_LIVE_EXECUTION = priorArmed;
    }
  });

  function liveRequest(venue: string): PlacementRequest {
    const { adapter } = spyAdapter();
    return request({
      adapters: [{ ...adapter, venue }],
      executionAdapterId: adapter.id,
    });
  }

  it("refuses a real-money venue adapter when the deployment is not armed", async () => {
    delete process.env.LCX_FINANCE_LIVE_EXECUTION;
    const result = await placeFinanceOrder(liveRequest("moomoo:live"));
    expect(result.status).toBe("refused");
    expect(result.refusalReasons).toContain("live_execution_disabled_arm_first");
  });

  it("allows a real-money venue adapter once LCX_FINANCE_LIVE_EXECUTION=1 is set", async () => {
    process.env.LCX_FINANCE_LIVE_EXECUTION = "1";
    const result = await placeFinanceOrder(liveRequest("moomoo:live"));
    expect(result.refusalReasons).not.toContain("live_execution_disabled_arm_first");
  });

  it("never gates paper venues even when unarmed", async () => {
    delete process.env.LCX_FINANCE_LIVE_EXECUTION;
    for (const venue of ["paper", "alpaca:paper", "moomoo:paper"]) {
      const result = await placeFinanceOrder(liveRequest(venue));
      expect(result.refusalReasons).not.toContain("live_execution_disabled_arm_first");
    }
  });

  // T4: arming alone is no longer enough. A venue that has never produced a
  // qualifying paper track must not reach real money.
  async function withIsolatedState<T>(run: (dir: string) => Promise<T>): Promise<T> {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lcx-live-gate-"));
    const prior = process.env.LCX_FINANCE_STATE_DIR;
    process.env.LCX_FINANCE_STATE_DIR = tmp;
    process.env.LCX_FINANCE_LIVE_EXECUTION = "1";
    try {
      return await run(tmp);
    } finally {
      if (prior === undefined) {
        delete process.env.LCX_FINANCE_STATE_DIR;
      } else {
        process.env.LCX_FINANCE_STATE_DIR = prior;
      }
      // This suite declares the environment armed at module load; restore that.
      process.env.LCX_FINANCE_LIVE_EXECUTION = "1";
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }

  it("refuses a live venue without a paper economics promotion even when armed", async () => {
    await withIsolatedState(async () => {
      const result = await placeFinanceOrder(liveRequest("moomoo:live"));
      expect(result.refusalReasons).toContain("live_execution_requires_paper_economics_promotion");
    });
  });

  it("refuses a live venue when the promotion belongs to a different broker", async () => {
    await withIsolatedState(async (dir) => {
      await appendFinancePaperEconomicsPromotion(dir, {
        promotionId: "promo-wrong-broker",
        at: "2026-12-06T00:00:00.000Z",
        venue: "alpaca:paper",
        evidence: { sessions: 30, fills: 60, totalReturnPct: 5, maxDrawdownPct: 10 },
        thresholds: { minFills: 50, minSessions: 20, minNetReturnPct: 0, maxDrawdownPct: 30 },
        executionEligible: true,
        basis: "test fixture",
      });
      const result = await placeFinanceOrder(liveRequest("moomoo:live"));
      expect(result.refusalReasons).toContain("live_execution_requires_paper_economics_promotion");
    });
  });

  it("refuses a stale promotion even when the broker matches", async () => {
    await withIsolatedState(async (dir) => {
      await appendFinancePaperEconomicsPromotion(dir, {
        promotionId: "promo-stale",
        at: "2026-01-01T00:00:00.000Z",
        venue: "moomoo:paper",
        evidence: { sessions: 30, fills: 60, totalReturnPct: 5, maxDrawdownPct: 10 },
        thresholds: { minFills: 50, minSessions: 20, minNetReturnPct: 0, maxDrawdownPct: 30 },
        executionEligible: true,
        basis: "test fixture",
      });
      const result = await placeFinanceOrder(liveRequest("moomoo:live"));
      expect(result.refusalReasons).toContain("live_execution_requires_paper_economics_promotion");
    });
  });

  it("allows a live venue once a paper economics promotion is on file", async () => {
    await withIsolatedState(async (dir) => {
      await appendFinancePaperEconomicsPromotion(dir, {
        promotionId: "promo-1",
        at: "2026-12-06T00:00:00.000Z",
        venue: "moomoo:paper",
        evidence: { sessions: 30, fills: 60, totalReturnPct: 5, maxDrawdownPct: 10 },
        thresholds: { minFills: 50, minSessions: 20, minNetReturnPct: 0, maxDrawdownPct: 30 },
        executionEligible: true,
        basis: "test fixture",
      });
      const result = await placeFinanceOrder(liveRequest("moomoo:live"));
      expect(result.refusalReasons).not.toContain(
        "live_execution_requires_paper_economics_promotion",
      );
    });
  });
});
