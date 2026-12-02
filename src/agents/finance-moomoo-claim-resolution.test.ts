import { describe, expect, it } from "vitest";
import type { FinanceExecutionSafetyClaim } from "./finance-execution-safety.js";
import { resolveMoomooClaimFromDeals } from "./finance-moomoo-cycle-controller.js";

const claim = {
  id: "c1",
  run: "daily-cycle:2026-11-24",
  instrument: "BRK.B",
  notional: 38853.3,
  snapshotId: "s",
  at: "2026-11-24T15:13:31.152Z",
  status: "unknown",
  binding: {
    accountId: "2942168",
    adapterId: "moomoo-venue",
    venue: "moomoo:paper",
    intent: {
      intentId: "intent:daily_cycle:2026-10-30:BRK.B",
      instrument: "BRK.B",
      side: "buy",
      orderType: "limit",
      limitPrice: 579.9,
      quantity: 67,
      referencePrice: 578.74,
      referencePriceAt: "2026-11-24T15:13:09Z",
      runAuthorizationId: "daily-cycle:2026-11-24",
      rationale: "",
    },
  },
} as unknown as FinanceExecutionSafetyClaim;

const deal = (over: Record<string, unknown> = {}) => ({
  dealId: "837714:2026-11-24 10:13:14",
  orderId: "837714",
  code: "US.BRK.B",
  side: "buy" as const,
  quantity: 67,
  price: 579.1,
  tradedAt: "2026-11-24T15:13:40Z",
  status: "FILLED_ALL",
  ...over,
});

describe("resolving an unknown moomoo claim from broker history", () => {
  it("confirms the one terminal order that matches", () => {
    const fill = resolveMoomooClaimFromDeals({
      claim,
      deals: [deal()],
      venue: "moomoo:paper",
      usedOrderIds: new Set(),
    });
    expect(fill).toMatchObject({
      filledQuantity: 67,
      fillPrice: 579.1,
      venueRef: "moomoo:paper:837714",
      terminalOrderIdentity: { orderId: "837714", terminal: true },
    });
  });

  it("confirms a cancelled partial fill at its dealt quantity", () => {
    const fill = resolveMoomooClaimFromDeals({
      claim,
      deals: [deal({ quantity: 40, status: "CANCELLED_PART" })],
      venue: "moomoo:paper",
      usedOrderIds: new Set(),
    });
    expect(fill?.filledQuantity).toBe(40);
  });

  it("stays blocked while the order is still working", () => {
    expect(
      resolveMoomooClaimFromDeals({
        claim,
        deals: [deal({ status: "FILLED_PART", quantity: 10 })],
        venue: "moomoo:paper",
        usedOrderIds: new Set(),
      }),
    ).toBeUndefined();
  });

  it("refuses to guess between two candidate orders, an old order, or one already used", () => {
    const resolve = (deals: ReturnType<typeof deal>[], used: string[] = []) =>
      resolveMoomooClaimFromDeals({
        claim,
        deals,
        venue: "moomoo:paper",
        usedOrderIds: new Set(used),
      });
    expect(resolve([deal(), deal({ orderId: "837715", dealId: "x" })])).toBeUndefined();
    expect(resolve([deal({ tradedAt: "2026-11-23T15:00:00Z" })])).toBeUndefined();
    expect(resolve([deal()], ["837714"])).toBeUndefined();
    expect(resolve([deal({ side: "sell" })])).toBeUndefined();
    expect(resolve([deal({ quantity: 80 })])).toBeUndefined();
  });
});
