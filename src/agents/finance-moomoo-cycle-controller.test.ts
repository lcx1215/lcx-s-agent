import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  placeFinanceOrder,
  type FinanceExecutionIntent,
  type FinanceRiskBudget,
} from "./finance-execution-adapter.js";
import { compileExecutionIntent } from "./finance-intent-compiler.js";
import type { MoomooBridge, MoomooOrderResult, MoomooQuote } from "./finance-moomoo-bridge.js";
import { createFinanceMoomooCycleController } from "./finance-moomoo-cycle-controller.js";
import { createMoomooExecutionAdapter } from "./finance-moomoo-execution-adapter.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const policy = {
  schemaVersion: "lcx_moomoo_cycle_policy_v1" as const,
  accountId: "A1",
  planId: "moomoo-test-plan",
  revision: "1",
  peakEquity: 100_000,
  peakScope: "moomoo-test",
  unhedged: true as const,
  maxPortfolioDrawdownFraction: 0.2,
  maxGrossExposure: 300_000,
  authorizationMode: "until_revoked" as const,
};

function quote(overrides: Partial<MoomooQuote> = {}): MoomooQuote {
  return {
    instrument: "US.AAPL",
    price: 100,
    bidPrice: 99,
    askPrice: 101,
    observedAt: new Date().toISOString(),
    currency: "USD",
    ...overrides,
  };
}

/** A distinct account per placement test: the gate pins one state root per account. */
function accountSnapshot(accountId: string) {
  return {
    accountId,
    cash: 100_000,
    equity: 100_000,
    currency: "USD",
    status: "ACTIVE",
    tradingBlocked: false,
    buyingPower: 200_000,
  };
}

function mockBridge(overrides: Partial<MoomooBridge> = {}): MoomooBridge {
  const fill = (intent: FinanceExecutionIntent): MoomooOrderResult => ({
    orderId: "o-1",
    status: "filled",
    filledQuantity: intent.quantity,
    fillPrice: 101,
    filledAt: new Date().toISOString(),
  });
  return {
    placeOrder: vi.fn(async (intent: FinanceExecutionIntent) => fill(intent)),
    getAccount: vi.fn(async () => ({
      accountId: "A1",
      cash: 100_000,
      equity: 100_000,
      currency: "USD",
      status: "ACTIVE",
      tradingBlocked: false,
      buyingPower: 200_000,
    })),
    getPositions: vi.fn(async () => []),
    getDeals: vi.fn(async () => []),
    getQuote: vi.fn(async () => quote()),
    getOpenOrders: vi.fn(async () => []),
    close: vi.fn(),
    ...overrides,
  };
}

async function setup(
  bridge: MoomooBridge = mockBridge(),
  policyOverrides: Record<string, unknown> = {},
) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lcx-moomoo-controller-"));
  dirs.push(directory);
  const controller = createFinanceMoomooCycleController({
    directory,
    policy: { ...policy, ...policyOverrides },
    instruments: ["AAPL"],
    mode: "paper",
    maxAgeMs: 60_000,
    bridge,
  });
  return { directory, controller };
}

describe("moomoo controller option scope", () => {
  it("prices an OCC instrument from the injected option quote source, never the stock snapshot", async () => {
    const occ = "SPY270115P00730000";
    const getQuote = vi.fn(async () => quote());
    const bridge = mockBridge({ getQuote });
    const optionQuoteProvider = vi.fn(async () => ({
      instrument: occ,
      price: 5,
      bidPrice: 4.9,
      askPrice: 5,
      observedAt: new Date().toISOString(),
      currency: "USD",
    }));
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lcx-moomoo-controller-"));
    dirs.push(directory);
    const controller = createFinanceMoomooCycleController({
      directory,
      policy,
      instruments: [occ],
      mode: "paper",
      maxAgeMs: 60_000,
      bridge,
      optionQuoteProvider,
    });
    const executionQuote = await controller.executionQuoteProvider(
      { instrument: occ, assetClass: "us_option", side: "buy" },
      AbortSignal.timeout(10_000),
    );
    expect(executionQuote.referencePrice).toBe(5);
    expect(executionQuote.priceBasis).toBe("ask");
    expect(optionQuoteProvider).toHaveBeenCalledWith(occ, expect.anything());
    expect(getQuote).not.toHaveBeenCalled();
  });

  it("withholds options but keeps equities tradable when stops are required", () => {
    expect(() =>
      createFinanceMoomooCycleController({
        directory: "/synthetic/not-written",
        policy: { ...policy, requireProtectiveStop: true },
        instruments: ["AAPL", "SPY270115P00730000"],
        mode: "paper",
        maxAgeMs: 60_000,
        bridge: mockBridge(),
        optionQuoteProvider: async () => quote(),
      }),
    ).not.toThrow();
  });

  it("refuses a stops-required universe with nothing protectable left", () => {
    expect(() =>
      createFinanceMoomooCycleController({
        directory: "/synthetic/not-written",
        policy: { ...policy, requireProtectiveStop: true },
        instruments: ["SPY270115P00730000"],
        mode: "paper",
        maxAgeMs: 60_000,
        bridge: mockBridge(),
        optionQuoteProvider: async () => quote(),
      }),
    ).toThrow(/invalid or expired moomoo daily controller configuration/u);
  });
});

/** The same placement path the daily cycle uses, so the gate decides, not the test. */
async function placeBuy(
  controller: ReturnType<typeof createFinanceMoomooCycleController>,
  bridge: MoomooBridge,
) {
  const executionQuote = await controller.executionQuoteProvider(
    { instrument: "AAPL", assetClass: "us_equity", side: "buy" },
    AbortSignal.timeout(10_000),
  );
  const compiled = compileExecutionIntent({
    conclusion,
    market: {
      referencePrice: executionQuote.referencePrice,
      referencePriceAt: executionQuote.referencePriceAt,
    },
    equity: 100_000,
    runAuthorizationId: "run-1",
  });
  if (!compiled.ok) {
    throw new Error(JSON.stringify(compiled.refusals));
  }
  return placeFinanceOrder({
    mode: "live_execution",
    safetyContext: controller.createSafetyContext({
      intent: compiled.intent,
      budget,
      adapterId: "moomoo-venue",
      venue: "moomoo:paper",
    }),
    intent: compiled.intent,
    budget,
    adapters: [
      createMoomooExecutionAdapter({
        id: "moomoo-venue",
        instruments: ["AAPL"],
        mode: "paper",
        bridge,
      }),
    ],
    executionAdapterId: "moomoo-venue",
    committedInstrumentNotional: 0,
    ordersPlacedThisRun: 0,
  });
}

const conclusion = {
  conclusionId: "moomoo-controller-1",
  decisionRef: { source: "daily_cycle_candidate" as const, id: "d1" },
  instrument: "AAPL",
  direction: "buy" as const,
  conviction: 1,
  assetClass: "us_equity" as const,
  horizonDays: 30,
  invalidationPrice: 90,
  thesis: "controller test",
  invalidationCondition: "controller test",
};

const budget: FinanceRiskBudget = {
  automation: "attended",
  allowedInstruments: ["AAPL"],
  maxOrderNotional: 50_000,
  maxInstrumentNotional: 50_000,
  maxOrdersPerRun: 2,
};

describe("createFinanceMoomooCycleController", () => {
  it("reads the broker positions as the account book", async () => {
    const bridge = mockBridge({
      getPositions: vi.fn(async () => [
        { symbol: "US.AAPL", quantity: 5, avgPrice: 90, marketValue: 500, side: "long" },
      ]),
    });
    const { controller } = await setup(bridge);
    const book = await controller.accountBookProvider(AbortSignal.timeout(10_000));
    expect(book).toMatchObject({
      accountId: "A1",
      venue: "moomoo:paper",
      equity: 100_000,
      positions: [{ instrument: "AAPL", quantity: 5, marketValue: 500 }],
    });
  });

  it("uses the ask for a buy and the bid for a sell", async () => {
    const { controller } = await setup();
    const signal = AbortSignal.timeout(10_000);
    const buy = await controller.executionQuoteProvider(
      { instrument: "AAPL", assetClass: "us_equity", side: "buy" },
      signal,
    );
    const sell = await controller.executionQuoteProvider(
      { instrument: "AAPL", assetClass: "us_equity", side: "sell" },
      signal,
    );
    expect(buy.referencePrice).toBe(101);
    expect(buy.priceBasis).toBe("ask");
    expect(sell.referencePrice).toBe(99);
    expect(sell.priceBasis).toBe("bid");
  });

  it("admits a paper order through the shared safety gate", async () => {
    const bridge = mockBridge();
    const { controller } = await setup(bridge);
    const signal = AbortSignal.timeout(10_000);
    const executionQuote = await controller.executionQuoteProvider(
      { instrument: "AAPL", assetClass: "us_equity", side: "buy" },
      signal,
    );
    const compiled = compileExecutionIntent({
      conclusion,
      market: {
        referencePrice: executionQuote.referencePrice,
        referencePriceAt: executionQuote.referencePriceAt,
      },
      equity: 100_000,
      runAuthorizationId: "run-1",
    });
    expect(compiled.ok, JSON.stringify(compiled)).toBe(true);
    if (!compiled.ok) {
      return;
    }
    const adapter = createMoomooExecutionAdapter({
      id: "moomoo-venue",
      instruments: ["AAPL"],
      mode: "paper",
      bridge,
    });
    const placed = await placeFinanceOrder({
      mode: "live_execution",
      safetyContext: controller.createSafetyContext({
        intent: compiled.intent,
        budget,
        adapterId: "moomoo-venue",
        venue: "moomoo:paper",
      }),
      intent: compiled.intent,
      budget,
      adapters: [adapter],
      executionAdapterId: "moomoo-venue",
      committedInstrumentNotional: 0,
      ordersPlacedThisRun: 0,
    });
    expect(placed.status, JSON.stringify(placed)).toBe("placed");
    expect(placed.status === "placed" ? placed.receipt?.fill.filledQuantity : undefined).toBe(
      compiled.intent.quantity,
    );
  });

  it("refuses a stale quote before binding it", async () => {
    const bridge = mockBridge({
      getQuote: vi.fn(async () =>
        quote({ observedAt: new Date(Date.now() - 120_000).toISOString() }),
      ),
    });
    const { controller } = await setup(bridge);
    await expect(
      controller.executionQuoteProvider(
        { instrument: "AAPL", assetClass: "us_equity", side: "buy" },
        AbortSignal.timeout(10_000),
      ),
    ).rejects.toThrow(/stale/);
  });

  it("reads the book while an order is working: an order is not a holding", async () => {
    const bridge = mockBridge({
      getOpenOrders: vi.fn(async () => [
        {
          orderId: "o-1",
          instrument: "US.AAPL",
          side: "buy" as const,
          quantity: 1,
          status: "submitted",
        },
      ]),
    });
    const { controller } = await setup(bridge);
    const book = await controller.accountBookProvider(AbortSignal.timeout(10_000));
    expect(book.positions).toEqual([]);
  });

  it("refuses a new order only on the instrument that already has one working", async () => {
    const bridge = mockBridge({
      getAccount: vi.fn(async () => accountSnapshot("A-working")),
      getOpenOrders: vi.fn(async () => [
        {
          orderId: "o-1",
          instrument: "US.AAPL",
          side: "buy" as const,
          quantity: 1,
          status: "submitted",
        },
      ]),
    });
    const { controller } = await setup(bridge, { accountId: "A-working" });
    const placed = await placeBuy(controller, bridge);
    expect(placed.status, JSON.stringify(placed)).toBe("refused");
    expect(placed.status === "refused" ? placed.refusalReasons.join(" ") : "").toContain(
      "pending_orders",
    );
  });

  it("leaves the instrument tradable when the working order belongs to another symbol", async () => {
    const bridge = mockBridge({
      getAccount: vi.fn(async () => accountSnapshot("A-elsewhere")),
      getOpenOrders: vi.fn(async () => [
        {
          orderId: "o-2",
          instrument: "US.MSFT",
          side: "buy" as const,
          quantity: 1,
          status: "submitted",
        },
      ]),
    });
    const { controller } = await setup(bridge, { accountId: "A-elsewhere" });
    const placed = await placeBuy(controller, bridge);
    expect(placed.status, JSON.stringify(placed)).toBe("placed");
  });

  it("keeps a protective sell stop working without blocking the account book", async () => {
    const bridge = mockBridge({
      getPositions: vi.fn(async () => [
        {
          symbol: "US.AAPL",
          quantity: 1,
          avgPrice: 100,
          marketValue: 101,
          side: "long",
        },
      ]),
      getOpenOrders: vi.fn(async () => [
        {
          orderId: "stop-1",
          instrument: "US.AAPL",
          side: "sell" as const,
          quantity: 1,
          status: "submitted",
          orderType: "stop" as const,
          stopPrice: 90,
        },
      ]),
    });
    const { controller } = await setup(bridge);
    const book = await controller.accountBookProvider(AbortSignal.timeout(10_000));
    expect(book.positions).toMatchObject([{ instrument: "AAPL", quantity: 1 }]);
  });

  it("blocks a held long when the policy requires full protective-stop coverage", async () => {
    const bridge = mockBridge({
      getPositions: vi.fn(async () => [
        {
          symbol: "US.AAPL",
          quantity: 1,
          avgPrice: 100,
          marketValue: 101,
          side: "long",
        },
      ]),
    });
    const { controller } = await setup(bridge, { requireProtectiveStop: true });
    await expect(controller.accountBookProvider(AbortSignal.timeout(10_000))).rejects.toThrow(
      /execution_recovery_incomplete/,
    );
  });

  it("places the injected current-mark stop rather than the entry-time fallback", async () => {
    const placed: Array<{ instrument: string; quantity: number; stopPrice: number }> = [];
    const placeProtection = vi.fn(
      async (instrument: string, quantity: number, stopPrice: number) => {
        placed.push({ instrument, quantity, stopPrice });
        return {
          orderId: `stop-${instrument}`,
          instrument,
          quantity,
          stopPrice,
          status: "SUBMITTED",
          orderType: "stop" as const,
        };
      },
    );
    const bridge = mockBridge({
      getPositions: vi.fn(async () => [
        { symbol: "US.AAPL", quantity: 10, avgPrice: 100, marketValue: 1000, side: "long" },
      ]),
      getOpenOrders: vi.fn(async () =>
        placed.map((order) => ({
          orderId: `stop-${order.instrument}`,
          instrument: `US.${order.instrument}`,
          side: "sell" as const,
          quantity: order.quantity,
          status: "SUBMITTED",
          orderType: "stop" as const,
          stopPrice: order.stopPrice,
        })),
      ),
      placeProtection,
    });
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lcx-moomoo-controller-"));
    dirs.push(directory);
    const controller = createFinanceMoomooCycleController({
      directory,
      policy: { ...policy, requireProtectiveStop: true },
      instruments: ["AAPL"],
      mode: "paper",
      maxAgeMs: 60_000,
      bridge,
      // A volatility rule would return this; the fallback would have used no stop at all.
      protectiveStopPrice: () => 90,
    });
    const book = await controller.accountBookProvider(AbortSignal.timeout(10_000));
    expect(book.positions).toMatchObject([{ instrument: "AAPL", quantity: 10 }]);
    expect(placeProtection).toHaveBeenCalledWith("AAPL", 10, 90, expect.anything());
  });

  it("refuses a buy without a protective stop when the policy requires one", async () => {
    const { controller } = await setup(mockBridge(), { requireProtectiveStop: true });
    expect(() =>
      controller.createSafetyContext({
        adapterId: "moomoo-venue",
        venue: "moomoo:paper",
        intent: {
          instrument: "AAPL",
          side: "buy",
          quantity: 1,
          intentId: "i-1",
          runAuthorizationId: "r-1",
        },
        budget: {},
      } as never),
    ).toThrow(/explicit protective stop for a buy/);
  });

  it("refuses an account whose identity does not match the policy", async () => {
    const bridge = mockBridge({
      getAccount: vi.fn(async () => ({
        accountId: "B1",
        cash: 100_000,
        equity: 100_000,
        currency: "USD",
        status: "ACTIVE",
        tradingBlocked: false,
        buyingPower: 200_000,
      })),
    });
    const { controller } = await setup(bridge);
    await expect(controller.accountBookProvider(AbortSignal.timeout(10_000))).rejects.toThrow(
      /account_snapshot_unavailable/,
    );
  });
});
