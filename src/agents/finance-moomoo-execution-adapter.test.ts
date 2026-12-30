import { describe, expect, it, vi } from "vitest";
import { FinanceExecutionSafetyDispatchError } from "./finance-execution-safety.js";
import {
  MoomooOrderTerminalError,
  type MoomooBridge,
  type MoomooOrderResult,
} from "./finance-moomoo-bridge.js";
import { createMoomooExecutionAdapter } from "./finance-moomoo-execution-adapter.js";
import { FinanceProtectedReductionError } from "./finance-protection-coordination.js";

function mockBridge(result: MoomooOrderResult): MoomooBridge & {
  placeOrder: ReturnType<typeof vi.fn>;
  cancelOrder: ReturnType<typeof vi.fn>;
  placeProtection: ReturnType<typeof vi.fn>;
  getPositions: ReturnType<typeof vi.fn>;
  getOpenOrders: ReturnType<typeof vi.fn>;
} {
  return {
    placeOrder: vi.fn(async () => result),
    cancelOrder: vi.fn(async (orderId: string) => ({
      orderId,
      status: "cancelled_all",
      filledQuantity: 0,
      fillPrice: 0,
      filledAt: "2026-10-30T00:00:00Z",
      terminal: true,
    })),
    placeProtection: vi.fn(
      async (
        _instrument: string,
        quantity: number,
        stopPrice: number,
        _signal: AbortSignal,
        limitPrice?: number,
      ) => ({
        orderId: "stop-2",
        status: "submitted",
        quantity,
        stopPrice,
        orderType: "stop_limit" as const,
        ...(limitPrice === undefined ? {} : { limitPrice }),
      }),
    ),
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

function intent(over: Record<string, unknown> = {}) {
  return {
    intentId: "intent-1",
    runAuthorizationId: "run-1",
    instrument: "AAPL",
    side: "buy" as const,
    orderType: "market" as const,
    quantity: 10,
    ...over,
  };
}

describe("createMoomooExecutionAdapter", () => {
  it("defaults to the live venue and the venue adapter kind", () => {
    const adapter = createMoomooExecutionAdapter({
      instruments: ["AAPL"],
      bridge: mockBridge(fill()),
    });
    expect(adapter.venue).toBe("moomoo:live");
    expect(adapter.kind).toBe("venue");
    expect(adapter.credentialsAuthority).toBe("external");
  });

  it("uses moomoo:paper when mode is paper", () => {
    const adapter = createMoomooExecutionAdapter({
      instruments: ["AAPL"],
      mode: "paper",
      bridge: mockBridge(fill()),
    });
    expect(adapter.venue).toBe("moomoo:paper");
  });

  it("normalizes instrument casing before the allow-list check", async () => {
    const bridge = mockBridge(fill());
    const adapter = createMoomooExecutionAdapter({ instruments: ["aapl"], bridge });
    await adapter.execute(intent({ instrument: "AAPL" }) as never, new AbortController().signal);
    expect(bridge.placeOrder).toHaveBeenCalledOnce();
  });

  it("refuses an undeclared instrument", async () => {
    const adapter = createMoomooExecutionAdapter({
      instruments: ["MSFT"],
      bridge: mockBridge(fill()),
    });
    await expect(
      adapter.execute(intent({ instrument: "AAPL" }) as never, new AbortController().signal),
    ).rejects.toThrow(/not declared for instrument/);
  });

  it("refuses a limit order without a limit price and never infers one", async () => {
    const adapter = createMoomooExecutionAdapter({
      instruments: ["AAPL"],
      bridge: mockBridge(fill()),
    });
    await expect(
      adapter.execute(
        intent({ orderType: "limit", limitPrice: undefined }) as never,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/limit order requires limitPrice/);
  });

  it("requires intent identity and positive quantity", async () => {
    const adapter = createMoomooExecutionAdapter({
      instruments: ["AAPL"],
      bridge: mockBridge(fill()),
    });
    await expect(
      adapter.execute(intent({ intentId: "" }) as never, new AbortController().signal),
    ).rejects.toThrow(/intent identity/);
    await expect(
      adapter.execute(intent({ quantity: 0 }) as never, new AbortController().signal),
    ).rejects.toThrow(/positive quantity/);
  });

  it("places via the bridge and maps the fill", async () => {
    const bridge = mockBridge({
      orderId: "o-9",
      status: "filled",
      filledQuantity: 7,
      fillPrice: 12.5,
      filledAt: "t",
    });
    const adapter = createMoomooExecutionAdapter({ instruments: ["AAPL"], bridge });
    const fillResult = await adapter.execute(intent() as never, new AbortController().signal);
    expect(bridge.placeOrder).toHaveBeenCalledOnce();
    expect(fillResult.filledQuantity).toBe(7);
    expect(fillResult.terminalOrderIdentity).toEqual({ orderId: "o-9", terminal: true });
  });

  it("cancels a protective stop before a sell and re-protects the remainder", async () => {
    let held = 10;
    const bridge = mockBridge({
      orderId: "o-sell",
      status: "filled",
      filledQuantity: 4,
      fillPrice: 100,
      filledAt: "2026-10-30T00:00:00Z",
      terminal: true,
    });
    bridge.getPositions.mockImplementation(async () =>
      held > 0
        ? [
            {
              symbol: "US.AAPL",
              quantity: held,
              avgPrice: 90,
              marketValue: held * 100,
              side: "long",
            },
          ]
        : [],
    );
    bridge.getOpenOrders.mockResolvedValue([
      {
        orderId: "stop-1",
        instrument: "US.AAPL",
        side: "sell",
        quantity: 10,
        status: "submitted",
        orderType: "stop_limit",
        stopPrice: 90,
        limitPrice: 88.2,
      },
    ]);
    bridge.placeOrder.mockImplementation(async () => {
      held = 6;
      return {
        orderId: "o-sell",
        status: "filled",
        filledQuantity: 4,
        fillPrice: 100,
        filledAt: "2026-10-30T00:00:00Z",
        terminal: true,
      };
    });
    const adapter = createMoomooExecutionAdapter({ instruments: ["AAPL"], bridge });
    const facts = {
      positionQuantity: 10,
      reservedSellQuantity: 10,
      protectiveOrders: [
        { id: "stop-1", quantity: 10, stopPrice: 90, orderType: "stop_limit", limitPrice: 88.2 },
      ],
    } as never;
    const result = await adapter.execute(
      intent({ side: "sell", quantity: 4, orderType: "market" }) as never,
      new AbortController().signal,
      facts,
    );
    expect(bridge.cancelOrder).toHaveBeenCalledWith("stop-1", expect.any(AbortSignal));
    expect(bridge.placeProtection).toHaveBeenCalledWith(
      "AAPL",
      6,
      90,
      expect.any(AbortSignal),
      88.2,
    );
    expect(result.protectionOrder).toMatchObject({
      orderId: "stop-2",
      quantity: 6,
      stopPrice: 90,
      orderType: "stop_limit",
      limitPrice: 88.2,
    });
  });

  it("refuses a sell when cancelling a stop reveals a partial stop fill", async () => {
    const bridge = mockBridge(fill());
    bridge.getOpenOrders.mockResolvedValue([
      {
        orderId: "stop-1",
        instrument: "US.AAPL",
        side: "sell",
        quantity: 10,
        status: "submitted",
        orderType: "stop",
        stopPrice: 90,
      },
    ]);
    bridge.cancelOrder.mockResolvedValue({
      orderId: "stop-1",
      status: "cancelled_part",
      filledQuantity: 2,
      fillPrice: 90,
      filledAt: "2026-10-30T00:00:00Z",
      terminal: true,
    });
    const adapter = createMoomooExecutionAdapter({ instruments: ["AAPL"], bridge });
    const error = await adapter
      .execute(
        intent({ side: "sell", quantity: 4, orderType: "market" }) as never,
        new AbortController().signal,
        {
          positionQuantity: 10,
          reservedSellQuantity: 10,
          protectiveOrders: [{ id: "stop-1", quantity: 10, stopPrice: 90, orderType: "stop" }],
        } as never,
      )
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(FinanceExecutionSafetyDispatchError);
    expect((error as FinanceExecutionSafetyDispatchError).cause).toBeInstanceOf(
      FinanceProtectedReductionError,
    );
    expect(((error as FinanceExecutionSafetyDispatchError).cause as Error).message).toMatch(
      /reconciliation required before selling/,
    );
    expect(bridge.placeOrder).not.toHaveBeenCalled();
  });

  it("restores the stop when a protected sell is definitely rejected", async () => {
    const bridge = mockBridge(fill());
    bridge.getPositions.mockResolvedValue([
      { symbol: "US.AAPL", quantity: 10, avgPrice: 90, marketValue: 1_000, side: "long" },
    ]);
    bridge.getOpenOrders.mockResolvedValue([
      {
        orderId: "stop-1",
        instrument: "US.AAPL",
        side: "sell",
        quantity: 10,
        status: "submitted",
        orderType: "stop_limit",
        stopPrice: 90,
        limitPrice: 88.2,
      },
    ]);
    bridge.placeOrder.mockRejectedValue(
      new MoomooOrderTerminalError("rejected_no_fill", "venue rejected the sell"),
    );
    const adapter = createMoomooExecutionAdapter({ instruments: ["AAPL"], bridge });
    const error = await adapter
      .execute(
        intent({ side: "sell", quantity: 4, orderType: "market" }) as never,
        new AbortController().signal,
        {
          positionQuantity: 10,
          reservedSellQuantity: 10,
          protectiveOrders: [
            {
              id: "stop-1",
              quantity: 10,
              stopPrice: 90,
              orderType: "stop_limit",
              limitPrice: 88.2,
            },
          ],
        } as never,
      )
      .catch((caught: unknown) => caught);
    expect(bridge.placeProtection).toHaveBeenCalledWith(
      "AAPL",
      10,
      90,
      expect.any(AbortSignal),
      88.2,
    );
    expect(error).toBeInstanceOf(FinanceExecutionSafetyDispatchError);
    expect((error as FinanceExecutionSafetyDispatchError).httpStatus).toBe(422);
    expect((error as FinanceExecutionSafetyDispatchError).cause).toBeInstanceOf(
      MoomooOrderTerminalError,
    );
  });

  it("does not cancel a stop when the sell is within free inventory", async () => {
    const bridge = mockBridge(fill());
    const adapter = createMoomooExecutionAdapter({ instruments: ["AAPL"], bridge });
    const result = await adapter.execute(
      intent({ side: "sell", quantity: 3, orderType: "market" }) as never,
      new AbortController().signal,
      {
        positionQuantity: 10,
        reservedSellQuantity: 5,
        protectiveOrders: [{ id: "stop-1", quantity: 5, stopPrice: 90, orderType: "stop" }],
      } as never,
    );
    expect(bridge.placeOrder).toHaveBeenCalledOnce();
    expect(bridge.cancelOrder).not.toHaveBeenCalled();
    expect(bridge.placeProtection).not.toHaveBeenCalled();
    expect(result.filledQuantity).toBe(1);
  });
});

function fill(): MoomooOrderResult {
  return { orderId: "o-0", status: "filled", filledQuantity: 1, fillPrice: 1, filledAt: "t" };
}
