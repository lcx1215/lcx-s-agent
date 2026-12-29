import { describe, expect, it } from "vitest";
import {
  buildMoomooOrderPayload,
  buildMoomooSnapshotPayload,
  financeMoomooSessionForObservation,
  financeMoomooSessionForPhase,
  fromMoomooCode,
  mapMoomooDealsToActivities,
  mapMoomooFill,
  toMoomooCode,
  type MoomooAccountSnapshot,
  type MoomooOrderResult,
  type MoomooPosition,
} from "./finance-moomoo-bridge.js";

describe("moomoo US code mapping", () => {
  it("qualifies a bare ticker and preserves an already-qualified code", () => {
    expect(toMoomooCode("AAPL")).toBe("US.AAPL");
    expect(toMoomooCode("aapl")).toBe("US.AAPL");
    expect(toMoomooCode("US.AAPL")).toBe("US.AAPL");
  });

  it("qualifies a US share class whose ticker contains a dot", () => {
    expect(toMoomooCode("BRK.B")).toBe("US.BRK.B");
    expect(toMoomooCode("US.BRK.B")).toBe("US.BRK.B");
    expect(fromMoomooCode("US.BRK.B")).toBe("BRK.B");
  });

  it("maps a US code back to the system's symbol", () => {
    expect(fromMoomooCode("US.AAPL")).toBe("AAPL");
    expect(fromMoomooCode("aapl")).toBe("AAPL");
  });

  it("pads an OpenD option strike back to the canonical OCC symbol", () => {
    // OpenD returns `US.SPY270115P730000`; the claim/intent/ledger key is
    // `SPY270115P00730000`. Without padding the same fill never matched its claim.
    expect(fromMoomooCode("US.SPY270115P730000")).toBe("SPY270115P00730000");
    expect(fromMoomooCode("SPY270115P00730000")).toBe("SPY270115P00730000");
    expect(toMoomooCode("SPY270115P00730000")).toBe("US.SPY270115P730000");
  });

  it("sends the adapter's declared mode, never an ambient default", () => {
    const intent = {
      instrument: "AAPL",
      side: "buy",
      orderType: "market",
      quantity: 10,
    } as never;
    expect(buildMoomooOrderPayload(intent, "paper")).toMatchObject({
      instrument: "US.AAPL",
      mode: "paper",
    });
    expect(buildMoomooOrderPayload(intent, "live")).toMatchObject({
      instrument: "US.AAPL",
      mode: "live",
    });
    expect(buildMoomooOrderPayload(intent, "live").session).toBeUndefined();
  });

  it("maps 23/5 market phases to moomoo order sessions and forwards the declared session", () => {
    expect(financeMoomooSessionForPhase("regular_session")).toBe("rth");
    expect(financeMoomooSessionForPhase("global_premarket")).toBe("eth");
    expect(financeMoomooSessionForPhase("global_afterhours")).toBe("eth");
    expect(financeMoomooSessionForPhase("global_overnight")).toBe("overnight");
    expect(financeMoomooSessionForPhase("maintenance_pause")).toBeUndefined();
    expect(financeMoomooSessionForPhase("closed")).toBeUndefined();

    // 2026-12-29 ET: 15:00Z = 10:00 regular, 10:00Z = 05:00 premarket,
    // 02:00Z = 21:00 overnight, 01:00Z = 20:00 maintenance pause.
    expect(financeMoomooSessionForObservation("2026-12-29T15:00:00.000Z")).toBe("rth");
    expect(financeMoomooSessionForObservation("2026-12-29T10:00:00.000Z")).toBe("eth");
    expect(financeMoomooSessionForObservation("2026-12-29T02:00:00.000Z")).toBe("overnight");
    expect(financeMoomooSessionForObservation("2026-12-29T01:00:00.000Z")).toBeUndefined();
    expect(financeMoomooSessionForObservation("not-a-timestamp")).toBeUndefined();

    const intent = {
      instrument: "AAPL",
      side: "sell",
      orderType: "limit",
      limitPrice: 200,
      quantity: 10,
      session: "overnight",
    } as never;
    expect(buildMoomooOrderPayload(intent, "live")).toMatchObject({ session: "overnight" });
  });
});

describe("mapMoomooFill", () => {
  const result: MoomooOrderResult = {
    orderId: "o-1",
    status: "filled",
    filledQuantity: 10,
    fillPrice: 123.45,
    filledAt: "2026-10-30T00:00:00Z",
  };

  it("stamps terminal identity only for a terminal status", () => {
    const filled = mapMoomooFill(result, "moomoo:live:o-1");
    expect(filled.filledQuantity).toBe(10);
    expect(filled.fillPrice).toBe(123.45);
    expect(filled.venueRef).toBe("moomoo:live:o-1");
    expect(filled.terminalOrderIdentity).toEqual({ orderId: "o-1", terminal: true });

    const pending = mapMoomooFill({ ...result, status: "submitted" }, "moomoo:live:o-1");
    expect(pending.terminalOrderIdentity).toBeUndefined();

    const workingPartial = mapMoomooFill(
      { ...result, status: "partially_filled", terminal: false },
      "moomoo:live:o-1",
    );
    expect(workingPartial.terminalOrderIdentity).toBeUndefined();

    const cancelledPartial = mapMoomooFill(
      { ...result, status: "partially_filled", terminal: true },
      "moomoo:live:o-1",
    );
    expect(cancelledPartial.terminalOrderIdentity).toEqual({ orderId: "o-1", terminal: true });
  });

  it("carries a venue-side protective stop without inventing a limit price", () => {
    const filled = mapMoomooFill(
      {
        ...result,
        protection: {
          orderId: "stop-1",
          status: "submitted",
          quantity: 10,
          stopPrice: 110,
          orderType: "stop",
        },
      },
      "moomoo:paper:o-1",
    );
    expect(filled.protectionOrder).toMatchObject({
      orderId: "stop-1",
      clientOrderId: "moomoo-protection:o-1",
      side: "sell",
      orderType: "stop",
      quantity: 10,
      timeInForce: "gtc",
      stopPrice: 110,
      status: "submitted",
      venueRef: "moomoo:paper:stop-1",
    });
    expect(filled.protectionOrder?.limitPrice).toBeUndefined();
  });
});

describe("mapMoomooDealsToActivities", () => {
  it("maps deals onto the Alpaca-shaped FILL activity rows", () => {
    const activities = mapMoomooDealsToActivities([
      {
        dealId: "d1",
        orderId: "o1",
        code: "US.AAPL",
        side: "buy",
        quantity: 10,
        price: 100,
        tradedAt: "2026-10-29T14:00:00Z",
      },
      {
        dealId: "d2",
        orderId: "o2",
        code: "US.MSFT",
        side: "sell",
        quantity: 5,
        price: 200,
        tradedAt: "2026-10-29T14:01:00Z",
      },
    ]);
    expect(activities).toHaveLength(2);
    expect(activities[0]).toMatchObject({
      id: "d1",
      activity_type: "FILL",
      type: "fill",
      side: "buy",
      symbol: "AAPL",
      qty: "10",
      price: "100",
    });
    expect(activities[1]).toMatchObject({
      id: "d2",
      side: "sell",
      symbol: "MSFT",
      qty: "5",
      price: "200",
    });
  });
});

describe("buildMoomooSnapshotPayload", () => {
  it("emits one snapshot record carrying account + positions", () => {
    const account: MoomooAccountSnapshot = {
      accountId: "A1",
      cash: 1000,
      equity: 5000,
      currency: "USD",
      status: "ACTIVE",
      tradingBlocked: false,
      buyingPower: 1000,
    };
    const positions: MoomooPosition[] = [
      { symbol: "US.AAPL", quantity: 5, avgPrice: 180, marketValue: 900 },
    ];
    const payload = buildMoomooSnapshotPayload(account, positions);
    expect(payload).toHaveLength(1);
    expect(payload[0]).toMatchObject({
      kind: "moomoo_snapshot",
      accountId: "A1",
      cash: 1000,
      equity: 5000,
      currency: "USD",
      positions: [{ symbol: "AAPL", quantity: 5, avgPrice: 180 }],
    });
  });
});

it("records a session-only stop as day instead of claiming overnight GTC protection", () => {
  const filled = mapMoomooFill(
    {
      orderId: "o-2",
      status: "filled",
      filledQuantity: 10,
      fillPrice: 123.45,
      filledAt: "2026-10-30T00:00:00Z",
      protection: {
        orderId: "stop-2",
        status: "submitted",
        quantity: 10,
        stopPrice: 110,
        orderType: "stop",
        timeInForce: "day",
      },
    },
    "moomoo:paper:o-2",
  );
  expect(filled.protectionOrder?.timeInForce).toBe("day");
});

it("never sends a stop the venue cannot hold, and keeps it where it can", () => {
  const intent = {
    instrument: "AAPL",
    side: "buy",
    orderType: "market",
    quantity: 10,
    stopPrice: 225,
  } as never;
  expect(buildMoomooOrderPayload(intent, "paper").stopPrice).toBeUndefined();
  expect(buildMoomooOrderPayload(intent, "live").stopPrice).toBe(225);
});
