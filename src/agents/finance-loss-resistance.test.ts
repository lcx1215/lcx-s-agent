import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { placeFinanceOrder, type FinanceRiskBudget } from "./finance-execution-adapter.js";
import { compileExecutionIntent } from "./finance-intent-compiler.js";
import type { MoomooBridge, MoomooDeal } from "./finance-moomoo-bridge.js";
import { createFinanceMoomooCycleController } from "./finance-moomoo-cycle-controller.js";
import { createMoomooExecutionAdapter } from "./finance-moomoo-execution-adapter.js";
import { syncMoomooHistory } from "./finance-moomoo-history-sync.js";
import {
  appendFinanceExecutionReceipt,
  readFinanceAccountPositionLedger,
} from "./finance-position-ledger.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const policy = {
  schemaVersion: "lcx_moomoo_cycle_policy_v1" as const,
  accountId: "A1",
  planId: "loss-resistance",
  revision: "1",
  peakEquity: 100_000,
  peakScope: "loss-resistance-account",
  unhedged: true as const,
  maxPortfolioDrawdownFraction: 0.2,
  maxGrossExposure: 300_000,
  requireProtectiveStop: true,
  authorizationMode: "until_revoked" as const,
};

const budget: FinanceRiskBudget = {
  automation: "attended",
  allowedInstruments: ["AAPL"],
  maxOrderNotional: 50_000,
  maxInstrumentNotional: 50_000,
  maxOrdersPerRun: 2,
};

type BrokerState = {
  equity: number;
  cash: number;
  positions: {
    symbol: string;
    quantity: number;
    avgPrice: number;
    marketValue: number;
    side: "long";
  }[];
  deals: MoomooDeal[];
  openOrders: {
    orderId: string;
    instrument: string;
    side: "buy" | "sell";
    quantity: number;
    status: string;
    orderType?: "market" | "limit" | "stop" | "stop_limit";
    stopPrice?: number;
  }[];
};

type BrokerMock = MoomooBridge & {
  placeOrder: ReturnType<typeof vi.fn>;
  cancelOrder: ReturnType<typeof vi.fn>;
  placeProtection: ReturnType<typeof vi.fn>;
  getPositions: ReturnType<typeof vi.fn>;
  getOpenOrders: ReturnType<typeof vi.fn>;
};

function broker(initial: BrokerState, accountId = "A1"): BrokerMock {
  let orderSequence = 0;
  let stopSequence = 0;
  return {
    placeOrder: vi.fn(async (intent) => {
      const orderId = `o-${++orderSequence}`;
      const fillPrice = intent.side === "buy" ? 101 : 90;
      const filled = intent.quantity;
      initial.cash += intent.side === "buy" ? -filled * fillPrice : filled * fillPrice;
      initial.positions =
        intent.side === "buy"
          ? [
              {
                symbol: "US.AAPL",
                quantity: filled,
                avgPrice: fillPrice,
                marketValue: filled * fillPrice,
                side: "long" as const,
              },
            ]
          : [];
      initial.deals.push({
        dealId: `${orderId}:2026-10-30 15:30:00`,
        orderId,
        code: "US.AAPL",
        side: intent.side,
        quantity: filled,
        price: fillPrice,
        tradedAt: "2026-10-30T19:30:00Z",
        orderType: "limit",
        status: "FILLED_ALL",
      });
      const protection =
        intent.side === "buy" && intent.stopPrice !== undefined
          ? {
              orderId: `stop-${++stopSequence}`,
              status: "submitted",
              quantity: filled,
              stopPrice: intent.stopPrice,
              orderType: "stop" as const,
            }
          : undefined;
      if (protection) {
        initial.openOrders = [
          {
            orderId: protection.orderId,
            instrument: "US.AAPL",
            side: "sell" as const,
            quantity: filled,
            status: "submitted",
            orderType: "stop" as const,
            stopPrice: protection.stopPrice,
          },
        ];
      }
      return {
        orderId,
        status: "filled",
        filledQuantity: filled,
        fillPrice,
        filledAt: "2026-10-30T19:30:00Z",
        terminal: true,
        ...(protection === undefined ? {} : { protection }),
      };
    }),
    cancelOrder: vi.fn(async (orderId: string) => {
      initial.openOrders = initial.openOrders.filter((order) => order.orderId !== orderId);
      return {
        orderId,
        status: "cancelled_all",
        filledQuantity: 0,
        fillPrice: 0,
        filledAt: "2026-10-30T19:31:00Z",
        terminal: true,
      };
    }),
    placeProtection: vi.fn(async (instrument: string, quantity: number, stopPrice: number) => {
      const orderId = `stop-${++stopSequence}`;
      const code = instrument.includes(".") ? instrument : `US.${instrument}`;
      initial.openOrders = [
        ...initial.openOrders,
        {
          orderId,
          instrument: code,
          side: "sell" as const,
          quantity,
          status: "submitted",
          orderType: "stop" as const,
          stopPrice,
        },
      ];
      return { orderId, status: "submitted", quantity, stopPrice, orderType: "stop" as const };
    }),
    getAccount: vi.fn(async () => ({
      accountId,
      cash: initial.cash,
      equity: initial.equity,
      currency: "USD",
      status: "ACTIVE",
      tradingBlocked: false,
      buyingPower: initial.cash,
    })),
    getPositions: vi.fn(async () => initial.positions),
    getDeals: vi.fn(async () => initial.deals),
    getQuote: vi.fn(async () => ({
      instrument: "US.AAPL",
      price: initial.positions[0]?.quantity ? 90 : 100,
      bidPrice: 99,
      askPrice: 101,
      observedAt: new Date().toISOString(),
      currency: "USD",
    })),
    getOpenOrders: vi.fn(async () => initial.openOrders),
    close: vi.fn(),
  };
}

function conclusion(id: string) {
  return {
    conclusionId: id,
    decisionRef: { source: "daily_cycle_candidate" as const, id },
    instrument: "AAPL",
    direction: "buy" as const,
    conviction: 1,
    assetClass: "us_equity" as const,
    horizonDays: 30,
    invalidationPrice: 90,
    thesis: "loss resistance probe",
    invalidationCondition: "stop at 90",
  };
}

describe("loss resistance across the moomoo paper loop", () => {
  it("exits a protected long manually through the shared gate instead of only via the stop", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lcx-loss-resistance-exit-"));
    dirs.push(directory);
    const accountId = "A2";
    const state: BrokerState = {
      equity: 100_000,
      cash: 100_000,
      positions: [],
      deals: [],
      openOrders: [],
    };
    const bridge = broker(state, accountId);
    const controller = createFinanceMoomooCycleController({
      directory,
      policy: { ...policy, accountId },
      instruments: ["AAPL"],
      mode: "paper",
      maxAgeMs: 60_000,
      bridge,
    });
    const signal = AbortSignal.timeout(10_000);
    const buyQuote = await controller.executionQuoteProvider(
      { instrument: "AAPL", assetClass: "us_equity", side: "buy" },
      signal,
    );
    const compiled = compileExecutionIntent({
      conclusion: conclusion("exit-1"),
      market: {
        referencePrice: buyQuote.referencePrice,
        referencePriceAt: buyQuote.referencePriceAt,
      },
      equity: 100_000,
      runAuthorizationId: "run-exit-1",
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
      return;
    }
    const adapter = createMoomooExecutionAdapter({
      id: "moomoo-venue",
      instruments: ["AAPL"],
      mode: "paper",
      bridge,
    });
    const opened = await placeFinanceOrder({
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
    expect(opened.status, JSON.stringify(opened)).toBe("placed");
    if (opened.status !== "placed" || !opened.receipt) {
      return;
    }
    await appendFinanceExecutionReceipt(directory, opened.receipt);

    const sellQuote = await controller.executionQuoteProvider(
      { instrument: "AAPL", assetClass: "us_equity", side: "sell" },
      signal,
    );
    const sellIntent = {
      ...compiled.intent,
      intentId: "exit-1-sell",
      runAuthorizationId: "run-exit-1",
      side: "sell" as const,
      quantity: compiled.intent.quantity,
      referencePrice: sellQuote.referencePrice,
      referencePriceAt: sellQuote.referencePriceAt,
      stopPrice: undefined,
      limitPrice: undefined,
    };
    const exited = await placeFinanceOrder({
      mode: "live_execution",
      safetyContext: controller.createSafetyContext({
        intent: sellIntent,
        budget,
        adapterId: "moomoo-venue",
        venue: "moomoo:paper",
      }),
      intent: sellIntent,
      budget,
      adapters: [adapter],
      executionAdapterId: "moomoo-venue",
      committedInstrumentNotional: 0,
      ordersPlacedThisRun: 0,
    });
    expect(exited.status, JSON.stringify(exited)).toBe("placed");
    expect(bridge.cancelOrder).toHaveBeenCalledWith("stop-1", expect.any(AbortSignal));
    if (exited.status !== "placed" || !exited.receipt) {
      return;
    }
    await appendFinanceExecutionReceipt(directory, exited.receipt);

    const synced = await syncMoomooHistory({
      directory,
      accountId,
      venue: "moomoo:paper",
      bridge,
    });
    expect(synced.positionsReconciled).toBe(true);
    const ledger = await readFinanceAccountPositionLedger(directory, {
      accountId,
      venue: "moomoo:paper",
    });
    expect(ledger.ledger.positions).toMatchObject([
      {
        instrument: "AAPL",
        quantity: 0,
        realizedPnl: (90 - 101) * compiled.intent.quantity,
      },
    ]);
  });

  it("re-arms a disappeared protective stop from the last receipt before the next cycle", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lcx-loss-resistance-rearm-"));
    dirs.push(directory);
    const accountId = "A3";
    const state: BrokerState = {
      equity: 100_000,
      cash: 100_000,
      positions: [],
      deals: [],
      openOrders: [],
    };
    const bridge = broker(state, accountId);
    const controller = createFinanceMoomooCycleController({
      directory,
      policy: { ...policy, accountId },
      instruments: ["AAPL"],
      mode: "paper",
      maxAgeMs: 60_000,
      bridge,
    });
    const signal = AbortSignal.timeout(10_000);
    const quote = await controller.executionQuoteProvider(
      { instrument: "AAPL", assetClass: "us_equity", side: "buy" },
      signal,
    );
    const compiled = compileExecutionIntent({
      conclusion: conclusion("rearm-1"),
      market: { referencePrice: quote.referencePrice, referencePriceAt: quote.referencePriceAt },
      equity: 100_000,
      runAuthorizationId: "run-rearm-1",
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
      return;
    }
    const adapter = createMoomooExecutionAdapter({
      id: "moomoo-venue",
      instruments: ["AAPL"],
      mode: "paper",
      bridge,
    });
    const opened = await placeFinanceOrder({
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
    expect(opened.status, JSON.stringify(opened)).toBe("placed");
    if (opened.status !== "placed" || !opened.receipt) {
      return;
    }
    await appendFinanceExecutionReceipt(directory, opened.receipt);

    // The venue stop disappears (cancel, maintenance, or an interrupted run). The account
    // book must re-arm it from the receipt instead of leaving the long unprotected forever.
    state.openOrders = [];
    const book = await controller.accountBookProvider(signal);
    expect(bridge.placeProtection).toHaveBeenCalledWith(
      "AAPL",
      compiled.intent.quantity,
      90,
      expect.any(AbortSignal),
    );
    expect(book.positions).toMatchObject([
      { instrument: "AAPL", quantity: compiled.intent.quantity },
    ]);
  });

  it("opens a protected long, closes on the stop, reconciles the fill, then halts on drawdown", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lcx-loss-resistance-"));
    dirs.push(directory);
    const state: BrokerState = {
      equity: 100_000,
      cash: 100_000,
      positions: [],
      deals: [],
      openOrders: [],
    };
    const bridge = broker(state);
    const controller = createFinanceMoomooCycleController({
      directory,
      policy,
      instruments: ["AAPL"],
      mode: "paper",
      maxAgeMs: 60_000,
      bridge,
    });
    const signal = AbortSignal.timeout(10_000);

    const quote = await controller.executionQuoteProvider(
      { instrument: "AAPL", assetClass: "us_equity", side: "buy" },
      signal,
    );
    const compiled = compileExecutionIntent({
      conclusion: conclusion("loss-1"),
      market: { referencePrice: quote.referencePrice, referencePriceAt: quote.referencePriceAt },
      equity: 100_000,
      runAuthorizationId: "run-1",
    });
    expect(compiled.ok).toBe(true);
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
    if (placed.status !== "placed" || !placed.receipt) {
      return;
    }
    await appendFinanceExecutionReceipt(directory, placed.receipt);
    let ledger = await readFinanceAccountPositionLedger(directory, {
      accountId: "A1",
      venue: "moomoo:paper",
    });
    expect(ledger.ledger.positions).toMatchObject([
      { instrument: "AAPL", quantity: compiled.intent.quantity },
    ]);

    // The stop triggers: the broker closes the long at 90 and the history sync records the sell.
    state.equity = 99_000;
    state.cash = 100_000;
    state.positions = [];
    state.openOrders = [];
    state.deals = [
      {
        dealId: "stop-fill:2026-10-30 15:45:00",
        orderId: "stop-fill",
        code: "US.AAPL",
        side: "sell",
        quantity: compiled.intent.quantity,
        price: 90,
        tradedAt: "2026-10-30T19:45:00Z",
        orderType: "market",
        status: "FILLED_ALL",
      },
    ];
    const synced = await syncMoomooHistory({
      directory,
      accountId: "A1",
      venue: "moomoo:paper",
      bridge,
    });
    expect(synced.positionsReconciled).toBe(true);
    ledger = await readFinanceAccountPositionLedger(directory, {
      accountId: "A1",
      venue: "moomoo:paper",
    });
    expect(ledger.ledger.positions).toMatchObject([
      { instrument: "AAPL", quantity: 0, realizedPnl: -990 },
    ]);
    expect(ledger.receipts.length).toBeGreaterThanOrEqual(2);

    // A 1% realized loss is below the 20% drawdown gate. Force a 21% account drawdown and
    // prove the next increase is refused before any placement.
    state.equity = 79_000;
    const secondQuote = await controller.executionQuoteProvider(
      { instrument: "AAPL", assetClass: "us_equity", side: "buy" },
      signal,
    );
    const second = compileExecutionIntent({
      conclusion: conclusion("loss-2"),
      market: {
        referencePrice: secondQuote.referencePrice,
        referencePriceAt: secondQuote.referencePriceAt,
      },
      equity: 79_000,
      runAuthorizationId: "run-2",
    });
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    const secondPlacement = await placeFinanceOrder({
      mode: "live_execution",
      safetyContext: controller.createSafetyContext({
        intent: second.intent,
        budget,
        adapterId: "moomoo-venue",
        venue: "moomoo:paper",
      }),
      intent: second.intent,
      budget,
      adapters: [adapter],
      executionAdapterId: "moomoo-venue",
      committedInstrumentNotional: 0,
      ordersPlacedThisRun: 0,
    });
    expect(secondPlacement.status).toBe("refused");
    expect(secondPlacement.refusalReasons).toContain("execution_safety_authorized_drawdown_halt");
    expect(bridge.placeOrder).toHaveBeenCalledTimes(1);
  });
});
