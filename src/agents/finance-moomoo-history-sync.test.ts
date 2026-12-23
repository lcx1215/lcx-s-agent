import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MoomooBridge } from "./finance-moomoo-bridge.js";
import { syncMoomooHistory } from "./finance-moomoo-history-sync.js";
import {
  appendFinanceBrokerHistory,
  readFinanceAccountPositionLedger,
  readFinanceBrokerHistoryRecords,
} from "./finance-position-ledger.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function bridge(over: Partial<MoomooBridge> = {}): MoomooBridge {
  return {
    placeOrder: async () => ({
      orderId: "",
      status: "",
      filledQuantity: 0,
      fillPrice: 0,
      filledAt: "",
    }),
    getAccount: async () => ({
      accountId: "moomoo-account",
      cash: 1000,
      equity: 5000,
      currency: "USD",
      status: "ACTIVE",
      tradingBlocked: false,
      buyingPower: 1000,
    }),
    getPositions: async () => [{ symbol: "AAPL", quantity: 5, avgPrice: 180, marketValue: 900 }],
    getDeals: async () => [],
    getQuote: async () => ({
      instrument: "US.AAPL",
      price: 180,
      observedAt: new Date().toISOString(),
      currency: "USD",
    }),
    getOpenOrders: async () => [],
    close: () => {},
    ...over,
  };
}

async function setup(over: Partial<MoomooBridge> = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "moomoo-history-"));
  dirs.push(directory);
  return { directory, accountId: "moomoo-account", bridge: bridge(over) };
}

describe("moomoo broker history sync", () => {
  it("writes a snapshot and leaves a broker-only position unreconciled", async () => {
    const options = await setup();
    const receipt = await syncMoomooHistory(options);
    expect(receipt).toMatchObject({
      accountId: "moomoo-account",
      venue: "moomoo:live",
      positionCount: 1,
      positionsReconciled: false,
      fillsRecorded: 0,
      positionDifferences: [{ instrument: "AAPL", ledgerQuantity: 0, brokerQuantity: 5 }],
    });
    expect(receipt.activityHistory.tolerance.cashGapLikelyNonTradeEvent).toBe(false);
    const history = await readFinanceBrokerHistoryRecords(
      options.directory,
      options.accountId,
      "moomoo:live",
    );
    const snapshot = history.records.find((record) =>
      record.body.query.startsWith("moomoo_snapshot:"),
    );
    expect(snapshot?.body.payload[0]).toMatchObject({
      kind: "moomoo_snapshot",
      accountId: "moomoo-account",
      cash: 1000,
      equity: 5000,
      positions: [{ symbol: "AAPL", quantity: 5, qty: 5, avgPrice: 180 }],
    });
    expect(history.records.some((record) => record.body.query.startsWith("reconciliation:"))).toBe(
      true,
    );
  });

  it("records each broker deal once and reconciles the matching position", async () => {
    const options = await setup({
      getDeals: async () => [
        {
          dealId: "o-1:2026-10-30 15:30:00",
          orderId: "o-1",
          code: "US.AAPL",
          side: "buy",
          quantity: 5,
          price: 180,
          tradedAt: "2026-10-30T19:30:00Z",
          orderType: "limit",
          status: "FILLED_ALL",
        },
      ],
    });
    const receipt = await syncMoomooHistory(options);
    expect(receipt).toMatchObject({
      positionsReconciled: true,
      fillsRecorded: 1,
      positionDifferences: [],
    });
    let ledger = await readFinanceAccountPositionLedger(options.directory, {
      accountId: options.accountId,
      venue: "moomoo:live",
    });
    expect(ledger.receipts).toHaveLength(1);
    expect(ledger.ledger.positions).toMatchObject([{ instrument: "AAPL", quantity: 5 }]);

    const replay = await syncMoomooHistory(options);
    expect(replay.fillsRecorded).toBe(0);
    ledger = await readFinanceAccountPositionLedger(options.directory, {
      accountId: options.accountId,
      venue: "moomoo:live",
    });
    expect(ledger.receipts).toHaveLength(1);
  });

  it("keeps a partial broker quantity unreconciled without inventing the remainder", async () => {
    const options = await setup({
      getDeals: async () => [
        {
          dealId: "o-1:2026-10-30 15:30:00",
          orderId: "o-1",
          code: "US.AAPL",
          side: "buy",
          quantity: 3,
          price: 180,
          tradedAt: "2026-10-30T19:30:00Z",
          orderType: "limit",
          status: "FILLED_PART",
        },
      ],
    });
    const receipt = await syncMoomooHistory(options);
    expect(receipt).toMatchObject({
      positionsReconciled: false,
      fillsRecorded: 1,
      positionDifferences: [{ instrument: "AAPL", ledgerQuantity: 3, brokerQuantity: 5 }],
    });
  });

  it("refuses an account identity mismatch before writing", async () => {
    const options = await setup({
      getAccount: async () => ({
        accountId: "someone-else",
        cash: 0,
        equity: 0,
        currency: "USD",
        status: "ACTIVE",
        tradingBlocked: false,
        buyingPower: 0,
      }),
    });
    await expect(syncMoomooHistory(options)).rejects.toThrow(/account identity mismatch/);
    const history = await readFinanceBrokerHistoryRecords(
      options.directory,
      options.accountId,
      "moomoo:live",
    );
    expect(history.records).toHaveLength(0);
  });

  it("classifies a freshly funded empty book as an initial funding anchor", async () => {
    const options = await setup({
      getAccount: async () => ({
        accountId: "moomoo-account",
        cash: 1_000_000,
        equity: 1_000_000,
        currency: "USD",
        status: "ACTIVE",
        tradingBlocked: false,
        buyingPower: 1_000_000,
      }),
      getPositions: async () => [],
    });
    const receipt = await syncMoomooHistory(options);
    expect(receipt).toMatchObject({
      positionsReconciled: true,
      positionCount: 0,
      fillsRecorded: 0,
      activityHistory: {
        completeFromInception: false,
        status: "reconciled",
        cashBasis: "initial_funding_anchor",
        unexplainedCashDifference: 0,
        cashDifference: 0,
      },
    });
  });

  it("reconciles a later fill against the persisted opening deposit", async () => {
    const options = await setup({
      getAccount: async () => ({
        accountId: "moomoo-account",
        cash: 1_000_000,
        equity: 1_000_000,
        currency: "USD",
        status: "ACTIVE",
        tradingBlocked: false,
        buyingPower: 1_000_000,
      }),
      getPositions: async () => [],
    });
    const first = await syncMoomooHistory(options);
    expect(first.activityHistory.cashBasis).toBe("initial_funding_anchor");

    // The next session fills 5 AAPL at 180. Without the persisted baseline this $900 debit
    // would look like a $1M unexplained gap forever; with it, cash reconciles exactly.
    const filled = {
      ...options,
      bridge: bridge({
        getAccount: async () => ({
          accountId: "moomoo-account",
          cash: 999_100,
          equity: 1_000_000,
          currency: "USD",
          status: "ACTIVE",
          tradingBlocked: false,
          buyingPower: 999_100,
        }),
        getPositions: async () => [
          { symbol: "AAPL", quantity: 5, avgPrice: 180, marketValue: 900 },
        ],
        getDeals: async () => [
          {
            dealId: "o-2:2026-11-10 10:30:00",
            orderId: "o-2",
            code: "US.AAPL",
            side: "buy" as const,
            quantity: 5,
            price: 180,
            tradedAt: "2026-11-10T15:30:00Z",
            orderType: "limit" as const,
            status: "FILLED_ALL" as const,
          },
        ],
      }),
    };
    const second = await syncMoomooHistory(filled);
    expect(second).toMatchObject({
      positionsReconciled: true,
      fillsRecorded: 1,
      activityHistory: {
        status: "reconciled",
        cashBasis: "activity_reconciled",
        cashDifference: 0,
        issues: [],
      },
    });
  });

  it("flags a pure cash gap with no new fills as a likely non-trade cash event", async () => {
    // First sync: empty book, anchors the opening deposit (same pattern as the
    // initial-funding-anchor test above).
    const options = await setup({
      getAccount: async () => ({
        accountId: "moomoo-account",
        cash: 1_000_000,
        equity: 1_000_000,
        currency: "USD",
        status: "ACTIVE",
        tradingBlocked: false,
        buyingPower: 1_000_000,
      }),
      getPositions: async () => [],
    });
    const first = await syncMoomooHistory(options);
    expect(first.activityHistory.cashBasis).toBe("initial_funding_anchor");

    // Next sync: cash rose $500 with no new deal and no position change, exactly what a
    // moomoo dividend or interest credit looks like, since the bridge has no activity feed
    // for it. The gap exceeds tolerance, so it is a break, but it is not a quantity break
    // and no fill explains it.
    const later = {
      ...options,
      bridge: bridge({
        getAccount: async () => ({
          accountId: "moomoo-account",
          cash: 1_000_500,
          equity: 1_000_500,
          currency: "USD",
          status: "ACTIVE",
          tradingBlocked: false,
          buyingPower: 1_000_500,
        }),
        getPositions: async () => [],
        getDeals: async () => [],
      }),
    };
    const second = await syncMoomooHistory(later);
    expect(second.positionsReconciled).toBe(true);
    expect(second.fillsRecorded).toBe(0);
    expect(second.activityHistory.tolerance.quantityBreaks).toBe(0);
    expect(second.activityHistory.tolerance.status).toBe("break");
    expect(second.activityHistory.cashBasis).not.toBe("initial_funding_anchor");
    expect(second.activityHistory.tolerance.cashGapLikelyNonTradeEvent).toBe(true);
  });

  it("does not flag a cash gap when the deal window may have missed an offline round trip", async () => {
    // Anchor the opening deposit, then record a previous sync older than the bridge's 30-day
    // deal window. A completed buy+sell round trip during that offline gap would leave no net
    // position difference and no fill in `getDeals`, yet create a cash break — so the diagnostic
    // must stay false (unknown) rather than claim a non-trade event.
    const options = await setup({
      getAccount: async () => ({
        accountId: "moomoo-account",
        cash: 1_000_000,
        equity: 1_000_000,
        currency: "USD",
        status: "ACTIVE",
        tradingBlocked: false,
        buyingPower: 1_000_000,
      }),
      getPositions: async () => [],
    });
    const first = await syncMoomooHistory(options);
    expect(first.activityHistory.cashBasis).toBe("initial_funding_anchor");

    const staleObservedAt = new Date(Date.now() - 45 * 86_400_000).toISOString();
    await appendFinanceBrokerHistory(options.directory, {
      kind: "broker_history",
      accountId: options.accountId,
      venue: "moomoo:live",
      query: `reconciliation:${staleObservedAt}`,
      cursor: "",
      payload: [{ status: "within_tolerance", observedAt: staleObservedAt }],
    });

    const later = {
      ...options,
      bridge: bridge({
        getAccount: async () => ({
          accountId: "moomoo-account",
          cash: 1_000_500,
          equity: 1_000_500,
          currency: "USD",
          status: "ACTIVE",
          tradingBlocked: false,
          buyingPower: 1_000_500,
        }),
        getPositions: async () => [],
        getDeals: async () => [],
      }),
    };
    const second = await syncMoomooHistory(later);
    expect(second.activityHistory.tolerance.status).toBe("break");
    expect(second.activityHistory.tolerance.quantityBreaks).toBe(0);
    expect(second.fillsRecorded).toBe(0);
    expect(second.activityHistory.tolerance.cashGapLikelyNonTradeEvent).toBe(false);
  });

  it("does not call a book with broker fills an initial funding anchor", async () => {
    const options = await setup({
      getDeals: async () => [
        {
          dealId: "o-1:2026-10-30 15:30:00",
          orderId: "o-1",
          code: "US.AAPL",
          side: "buy",
          quantity: 5,
          price: 180,
          tradedAt: "2026-10-30T19:30:00Z",
          orderType: "limit",
          status: "FILLED_ALL",
        },
      ],
    });
    const receipt = await syncMoomooHistory(options);
    expect(receipt.activityHistory).toMatchObject({
      cashBasis: "unresolved",
      unexplainedCashDifference: receipt.activityHistory.cashDifference,
    });
    expect(receipt.activityHistory.cashBasis).not.toBe("initial_funding_anchor");
    // A fill happened this sync, so the gap is not evidence of an unseen non-trade cash event.
    expect(receipt.activityHistory.tolerance.cashGapLikelyNonTradeEvent).toBe(false);
  });

  it("publishes protective stop coverage for a held position", async () => {
    const options = await setup({
      getOpenOrders: async () => [
        {
          orderId: "stop-1",
          instrument: "AAPL",
          side: "sell",
          quantity: 5,
          status: "SUBMITTED",
          orderType: "stop",
          stopPrice: 170,
        },
      ],
    });
    await syncMoomooHistory(options);
    const history = await readFinanceBrokerHistoryRecords(
      options.directory,
      options.accountId,
      "moomoo:live",
    );
    const reconciliation = history.records.find((record) =>
      record.body.query.startsWith("reconciliation:"),
    );
    expect(reconciliation?.body.payload[0]).toMatchObject({
      protection: {
        status: "observed",
        coverage: [{ instrument: "AAPL", recognizedStopQuantity: 5, uncoveredQuantity: 0 }],
        protective: [{ id: "stop-1", stopPrice: 170 }],
      },
      openOrders: [],
    });
  });

  it("requires an account id", async () => {
    const options = await setup();
    await expect(syncMoomooHistory({ ...options, accountId: "  " })).rejects.toThrow(
      /requires an accountId/,
    );
  });

  it("keeps a position reconciled after its buy leaves the bridge's 7-day window", async () => {
    const deal = {
      dealId: "o-9:2026-11-16 10:00:00",
      orderId: "o-9",
      code: "US.AAPL",
      side: "buy" as const,
      quantity: 5,
      price: 180,
      tradedAt: "2026-11-16T15:00:00Z",
      orderType: "limit" as const,
      status: "FILLED_ALL",
    };
    let window = [deal];
    const options = await setup({ getDeals: async () => window });
    const first = await syncMoomooHistory(options);
    expect(first.activityHistory.differences).toEqual([]);
    // A week later the bridge no longer returns the buy; the ledger still holds it.
    window = [];
    const later = await syncMoomooHistory(options);
    expect(later.positionsReconciled).toBe(true);
    expect(later.activityHistory.differences).toEqual([]);
    expect(later.activityHistory.tolerance.activitySource).toBe("position_ledger_lifetime");
    expect(later.activityHistory.tolerance.quantityBreaks).toBe(0);
  });
});
