import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { syntheticSafetyContext } from "./finance-execution-safety.test-support.js";
import {
  MoomooOrderTerminalError,
  type MoomooBridge,
  type MoomooOrderResult,
} from "./finance-moomoo-bridge.js";
import { compileFinanceMoomooOrderIntent, runFinanceMoomooOrder } from "./finance-moomoo-run.js";

vi.mock("./finance-order-day-guard.js", () => ({
  assertNotPlacedToday: async () => ({ ok: true }),
  markPlaced: async () => ({ recordKey: "k", appended: true, sequence: 1, ref: "r" }),
}));
vi.mock("./finance-position-ledger.js", () => ({
  appendFinanceExecutionReceipt: async () => ({
    recordKey: "k",
    appended: true,
    sequence: 1,
    ref: "r",
  }),
}));

function fill(): MoomooOrderResult {
  return {
    orderId: "o-1",
    status: "filled",
    filledQuantity: 1,
    fillPrice: 100,
    filledAt: "2026-09-22T19:30:00.000Z",
  };
}

function mockBridge(result: MoomooOrderResult): MoomooBridge & {
  placeOrder: ReturnType<typeof vi.fn>;
  close: Mock<() => void>;
} {
  return {
    placeOrder: vi.fn(async () => result),
    getAccount: vi.fn(async () => ({
      accountId: "A1",
      cash: 0,
      equity: 0,
      currency: "USD",
      status: "ACTIVE",
      tradingBlocked: false,
      buyingPower: 0,
    })),
    getPositions: vi.fn(async () => []),
    getDeals: vi.fn(async () => []),
    getQuote: vi.fn(async () => ({
      instrument: "US.AAPL",
      price: 100,
      observedAt: new Date().toISOString(),
      currency: "USD",
    })),
    getOpenOrders: vi.fn(async () => []),
    close: vi.fn(),
  };
}

const readyProbes = {
  python3Available: () => true,
  bridgeScriptPresent: () => true,
  sdkImportable: () => true,
  liveArmed: () => true,
  openDReachable: () => true,
};

const observedAt = new Date().toISOString();
// Fixed regular-hours observation so sizing/ceiling tests are deterministic.
const rthObservedAt = "2026-12-29T15:00:00.000Z";

const base = {
  credentialStateDirectory: "/tmp/lcx-moomoo-test",
  createSafetyContext: syntheticSafetyContext,
  conclusion: {
    conclusionId: "moomoo-test-1",
    decisionRef: { source: "daily_cycle_candidate" as const, id: "d1" },
    instrument: "AAPL",
    direction: "buy" as const,
    conviction: 1,
    assetClass: "us_equity",
    horizonDays: 30,
    invalidationPrice: 90,
    thesis: "test",
    invalidationCondition: "test",
  },
  // Wall-clock observations made these three placement tests fail whenever the suite ran
  // outside US regular hours (2027-01-01 17:17 CST: "no US order session"). Pin the
  // observation to the fixed RTH timestamp the rest of this file already uses.
  market: { referencePrice: 100, referencePriceAt: rthObservedAt },
  equity: 100_000,
  runAuthorizationId: "run-1",
  budget: {
    automation: "attended" as const,
    allowedInstruments: ["AAPL"],
    maxOrderNotional: 50_000,
    maxInstrumentNotional: 50_000,
    maxOrdersPerRun: 2,
  },
  instruments: ["AAPL"],
  recordedAt: observedAt,
};

describe("runFinanceMoomooOrder", () => {
  // compileFinanceMoomooOrderIntent derives the session from market.referencePriceAt and the
  // safety gate ages facts against Date.now(). Pinning Date to the fixed RTH observation keeps
  // these tests independent of when the suite runs (2027-01-01 17:17 CST failed as "closed").
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(rthObservedAt));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("refuses before touching the bridge when readiness fails, naming the missing check", async () => {
    const bridge = mockBridge(fill());
    const result = await runFinanceMoomooOrder({
      ...base,
      mode: "paper",
      bridge,
      readiness: { probes: { ...readyProbes, openDReachable: () => false } },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe("readiness");
      expect(result.refusals.join("\n")).toContain("opend_reachable");
    }
    expect(bridge.placeOrder).not.toHaveBeenCalled();
  });

  it("places through the moomoo adapter once ready (paper mode, no arm switch needed)", async () => {
    const bridge = mockBridge(fill());
    const result = await runFinanceMoomooOrder({
      ...base,
      mode: "paper",
      bridge,
      readiness: { probes: readyProbes },
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (result.ok) {
      expect(result.receipt.venue.startsWith("moomoo:paper")).toBe(true);
    }
    expect(bridge.placeOrder).toHaveBeenCalledOnce();
    // The caller injected the bridge, so the run must not close it.
    expect(bridge.close.mock.calls).toHaveLength(0);
  });

  it("surfaces a timed-out order cancellation as a placement refusal", async () => {
    const bridge = mockBridge(fill());
    bridge.placeOrder.mockRejectedValue(
      new MoomooOrderTerminalError(
        "cancelled_no_fill",
        "MOOMOO_ORDER_CANCELLED_NO_FILL: moomoo order o-1 timed out and was cancelled with no fill",
      ),
    );
    await expect(
      runFinanceMoomooOrder({
        ...base,
        mode: "paper",
        bridge,
        readiness: { probes: readyProbes },
      }),
    ).rejects.toThrow("execution was not accepted by the venue");
  });

  it("refuses without a trusted safety context before any readiness or placement", async () => {
    const bridge = mockBridge(fill());
    const result = await runFinanceMoomooOrder({
      ...base,
      createSafetyContext: undefined,
      mode: "paper",
      bridge,
      readiness: { probes: readyProbes },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusals.join("\n")).toContain("execution_safety_context_required");
    }
    expect(bridge.placeOrder).not.toHaveBeenCalled();
  });

  it("sizes the order from quantityOverride, not from a freshly computed risk fraction", async () => {
    // This is the exact mechanism every intraday exit, stop, target, and short cover depends
    // on: close the position actually held, not a fraction the compiler would otherwise size
    // from equity/risk. Regression guard for the 2026-12-03 gap where this field existed on
    // FinanceMoomooRunRequest's Alpaca sibling but was silently dropped here.
    const bridge = mockBridge(fill());
    const result = await runFinanceMoomooOrder({
      ...base,
      conclusion: {
        ...base.conclusion,
        direction: "sell" as const,
        // An exit carries no entry stop; reusing the long entry's invalidationPrice (90, below
        // the 100 reference) would be a stop on the wrong side of a sell and refused earlier.
        invalidationPrice: undefined,
      },
      quantityOverride: 37,
      mode: "paper",
      bridge,
      readiness: { probes: readyProbes },
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(bridge.placeOrder).toHaveBeenCalledOnce();
    const [placedIntent] = bridge.placeOrder.mock.calls[0];
    expect(placedIntent.quantity).toBe(37);
    if (result.ok) {
      expect(result.receipt.quantity).toBe(37);
    }
  });
});

describe("compileFinanceMoomooOrderIntent 23/5 session", () => {
  it("derives the US order session from the observed price time, not the wall clock", () => {
    const base = {
      conclusion: {
        conclusionId: "c-235",
        direction: "sell" as const,
        instrument: "SPY",
        conviction: 0.8,
        thesis: "23/5 session routing check",
        invalidationPrice: 101,
        targetPrice: 95,
      },
      market: { referencePrice: 100, referencePriceAt: "2026-12-29T02:00:00.000Z" },
      equity: 100_000,
      runAuthorizationId: "auth-235",
      strategyClass: "A" as const,
      instruments: ["SPY"],
      quantityOverride: 1,
      budget: {
        automation: "unattended" as const,
        allowedInstruments: ["SPY"],
        maxOrderNotional: 10_000,
        maxInstrumentNotional: 10_000,
        maxOrdersPerRun: 1,
      },
    };
    const overnight = compileFinanceMoomooOrderIntent(base);
    expect(overnight.ok, JSON.stringify(overnight)).toBe(true);
    if (overnight.ok) {
      expect(overnight.intent.session).toBe("overnight");
    }
    const premarket = compileFinanceMoomooOrderIntent({
      ...base,
      market: { referencePrice: 100, referencePriceAt: "2026-12-29T10:00:00.000Z" },
    });
    expect(premarket.ok, JSON.stringify(premarket)).toBe(true);
    if (premarket.ok) {
      expect(premarket.intent.session).toBe("eth");
    }
    const regular = compileFinanceMoomooOrderIntent({
      ...base,
      market: { referencePrice: 100, referencePriceAt: "2026-12-29T15:00:00.000Z" },
    });
    expect(regular.ok, JSON.stringify(regular)).toBe(true);
    if (regular.ok) {
      expect(regular.intent.session).toBe("rth");
    }
    const explicit = compileFinanceMoomooOrderIntent({ ...base, session: "all" });
    expect(explicit.ok, JSON.stringify(explicit)).toBe(true);
    if (explicit.ok) {
      expect(explicit.intent.session).toBe("all");
    }
  });

  it("compiles a marketable limit for 23/5 sessions even under an exact-quantity override", () => {
    const overnight = compileFinanceMoomooOrderIntent({
      ...base,
      quantityOverride: 1,
      market: { referencePrice: 100, referencePriceAt: "2026-12-29T02:00:00.000Z" },
    });
    expect(overnight.ok, JSON.stringify(overnight)).toBe(true);
    if (overnight.ok) {
      expect(overnight.intent.session).toBe("overnight");
      expect(overnight.intent.orderType).toBe("limit");
      expect(overnight.intent.limitPrice).toBeGreaterThan(100); // marketable buy limit
      expect(overnight.intent.quantity).toBe(1);
    }
    const sell = compileFinanceMoomooOrderIntent({
      ...base,
      conclusion: {
        ...base.conclusion,
        direction: "sell",
        invalidationPrice: 101,
        targetPrice: 95,
      },
      quantityOverride: 1,
      market: { referencePrice: 100, referencePriceAt: "2026-12-29T02:00:00.000Z" },
    });
    expect(sell.ok, JSON.stringify(sell)).toBe(true);
    if (sell.ok) {
      expect(sell.intent.orderType).toBe("limit");
      expect(sell.intent.limitPrice).toBeLessThan(100); // marketable sell limit
      expect(sell.intent.quantity).toBe(1);
    }
    const buy = compileFinanceMoomooOrderIntent({
      ...base,
      conclusion: { ...base.conclusion, direction: "buy", invalidationPrice: 99, targetPrice: 105 },
      quantityOverride: 1,
      market: { referencePrice: 100, referencePriceAt: "2026-12-29T02:00:00.000Z" },
    });
    expect(buy.ok, JSON.stringify(buy)).toBe(true);
    if (buy.ok) {
      expect(buy.intent.orderType).toBe("limit");
      expect(buy.intent.limitPrice).toBeGreaterThan(100);
      expect(buy.intent.quantity).toBe(1);
    }
  });

  it("refuses closed and 20:00-21:00 ET maintenance pause observations, including explicit all", () => {
    for (const at of ["2026-12-29T01:00:00.000Z", "2026-12-20T05:00:00.000Z"]) {
      for (const session of [undefined, "all"] as const) {
        const result = compileFinanceMoomooOrderIntent({
          ...base,
          market: { referencePrice: 100, referencePriceAt: at },
          ...(session === undefined ? {} : { session }),
        });
        expect(result.ok, `${at} session=${session}`).toBe(false);
      }
    }
  });
});

describe("compileFinanceMoomooOrderIntent entry ceiling", () => {
  // 1% of 1,000,000 over a 1.50 stop distance = 6,666 shares = 666,600 notional, far
  // above the 200,000 order cap: the size the intraday path compiled on moomoo:paper.
  const paperBase = {
    ...base,
    conclusion: {
      ...base.conclusion,
      instrument: "MCHP",
      invalidationPrice: 98.5,
      targetPrice: 103,
      horizonDays: 1,
    },
    market: { referencePrice: 100, referencePriceAt: rthObservedAt },
    equity: 1_000_000,
    strategyClass: "A" as const,
    mode: "paper" as const,
    budget: {
      automation: "unattended" as const,
      allowedInstruments: ["MCHP"],
      maxOrderNotional: 200_000,
      maxInstrumentNotional: 1_000_000,
      maxOrdersPerRun: 2,
    },
  };

  it("does not clamp a paper buy on its own (no paper-entry clamp in this compiler)", () => {
    const result = compileFinanceMoomooOrderIntent(paperBase);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (result.ok) {
      expect(result.intent.quantity).toBe(6666);
    }
  });

  it("sizes a paper buy inside the controller's entry ceiling", () => {
    const result = compileFinanceMoomooOrderIntent({ ...paperBase, maxEntryNotional: 57_000 });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (result.ok) {
      expect(result.intent.quantity).toBe(570);
      expect(result.notes.join()).toContain("entry size reduced");
    }
  });

  it("refuses rather than trading a token when the ceiling funds no share", () => {
    const result = compileFinanceMoomooOrderIntent({ ...paperBase, maxEntryNotional: 50 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusals.join("\n")).toContain("computed size rounds to zero");
    }
  });
});

describe("paper entry clamp parity between Alpaca and moomoo compilers", () => {
  it("produces the same paper buy size when given the same entry ceiling", async () => {
    const { compileFinanceAlpacaOrderIntent } = await import("./finance-alpaca-run.js");
    const shared = {
      ...base,
      conclusion: {
        ...base.conclusion,
        instrument: "MCHP",
        invalidationPrice: 98.5,
        targetPrice: 103,
        horizonDays: 1,
      },
      market: { referencePrice: 100, referencePriceAt: rthObservedAt },
      equity: 1_000_000,
      strategyClass: "A" as const,
      budget: {
        automation: "unattended" as const,
        allowedInstruments: ["MCHP"],
        maxOrderNotional: 200_000,
        maxInstrumentNotional: 1_000_000,
        maxOrdersPerRun: 2,
      },
      committedInstrumentNotional: 0,
    };
    const alpaca = compileFinanceAlpacaOrderIntent({ ...shared, mode: "paper" });
    // The intraday controller computes this ceiling for the moomoo compiler from the
    // same caps (order cap, remaining instrument cap, observed cash); without observed
    // cash headroom it equals the Alpaca clamp.
    const moomoo = compileFinanceMoomooOrderIntent({
      ...shared,
      mode: "paper",
      maxEntryNotional: Math.min(
        shared.budget.maxOrderNotional,
        shared.budget.maxInstrumentNotional - shared.committedInstrumentNotional,
      ),
    });
    expect(alpaca.ok, JSON.stringify(alpaca)).toBe(true);
    expect(moomoo.ok, JSON.stringify(moomoo)).toBe(true);
    if (alpaca.ok && moomoo.ok) {
      expect(moomoo.intent.quantity).toBe(alpaca.intent.quantity);
      expect(moomoo.intent.quantity * 100).toBeLessThanOrEqual(200_000);
    }
  });
});
