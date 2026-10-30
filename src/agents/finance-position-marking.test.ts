import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FINANCE_EXECUTION_RECEIPT_SCHEMA,
  type FinanceExecutionReceipt,
} from "./finance-execution-adapter.js";
import {
  appendFinanceExecutionReceipt,
  appendFinancePositionMark,
  readFinancePositionLedger,
} from "./finance-position-ledger.js";
import {
  readFinancePositionMarkQuotes,
  runFinancePositionMarkingPass,
} from "./finance-position-marking.js";
import type { FinanceUncachedFetch } from "./finance-write-transport.js";

const ACCOUNT = "account-1";
const VENUE = "alpaca:paper";
const HEADERS = { "APCA-API-KEY-ID": "key", "APCA-API-SECRET-KEY": "secret" };

const temporary: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    temporary.splice(0).map((item) => fs.rm(item, { recursive: true, force: true })),
  );
});

let sequence = 0;
function receipt(overrides: Partial<FinanceExecutionReceipt> = {}): FinanceExecutionReceipt {
  sequence += 1;
  const at = overrides.recordedAt ?? `2026-09-18T00:00:${String(sequence).padStart(2, "0")}Z`;
  const quantity = overrides.quantity ?? 10;
  const fillPrice = overrides.fill?.fillPrice ?? 100;
  return {
    schemaVersion: FINANCE_EXECUTION_RECEIPT_SCHEMA,
    receiptId: `r${sequence}`,
    intentId: `i${sequence}`,
    runAuthorizationId: "run-1",
    adapterId: "paper",
    adapterKind: "venue",
    venue: VENUE,
    accountId: ACCOUNT,
    instrument: "SPY",
    side: overrides.side ?? "buy",
    orderType: "market",
    quantity,
    referencePrice: fillPrice,
    referencePriceAt: at,
    notional: fillPrice * quantity,
    fill: { filledQuantity: quantity, fillPrice, filledAt: at, venueRef: "venue" },
    executionAuthority: "declared_execution_adapter_required",
    recordedAt: at,
    ...overrides,
  };
}

async function ledgerDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "position-marking-"));
  temporary.push(directory);
  return directory;
}

/** One snapshot payload per symbol, in the shape the data API returns. */
function snapshotRead(
  payload: Record<string, { latestTrade?: { p?: unknown; t?: unknown } } | undefined>,
) {
  return vi.fn<FinanceUncachedFetch>(async () => ({
    status: 200,
    body: JSON.stringify(payload),
  }));
}

function candle(instrument: string, price: number, at: string) {
  return { p: price, t: at };
}

describe("finance position marking", () => {
  it("marks every open equity from the last trade and reports unpriced pairs", async () => {
    const directory = await ledgerDirectory();
    await appendFinanceExecutionReceipt(directory, receipt({ instrument: "SPY", quantity: 2 }));
    await appendFinanceExecutionReceipt(directory, receipt({ instrument: "TLT", quantity: 3 }));
    await appendFinanceExecutionReceipt(directory, receipt({ instrument: "BTC/USD", quantity: 1 }));

    const read = snapshotRead({
      SPY: { latestTrade: candle("SPY", 765.26, "2026-09-18T19:59:57.857Z") },
      TLT: { latestTrade: candle("TLT", 81.48, "2026-09-18T19:59:59.793Z") },
    });
    const outcome = await runFinancePositionMarkingPass(directory, {
      accountId: ACCOUNT,
      venue: VENUE,
      feed: "iex",
      headers: HEADERS,
      read,
      now: new Date("2026-09-18T20:05:00.000Z"),
    });

    expect(outcome.status).toBe("marked");
    expect(outcome.openInstruments).toEqual(["BTC/USD", "SPY", "TLT"]);
    expect(outcome.quotes).toMatchObject({ found: 2, unsupported: ["BTC/USD"] });
    expect(outcome.marked).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ instrument: "SPY", price: 765.26, appended: true }),
        expect.objectContaining({ instrument: "TLT", price: 81.48, appended: true }),
      ]),
    );
    // The crypto pair is never priced from the equity endpoint, and its position stays bare.
    expect(outcome.missingQuote).toEqual(["BTC/USD"]);
    expect(read).toHaveBeenCalledTimes(1);

    const ledger = await readFinancePositionLedger(directory);
    const spy = ledger.ledger.positions.find((position) => position.instrument === "SPY");
    expect(spy?.markPrice).toBe(765.26);
    expect(spy?.markPriceAt).toBe("2026-09-18T19:59:57.857Z");
  });

  it("skips a trade older than the mark already in effect instead of moving the book back", async () => {
    const directory = await ledgerDirectory();
    await appendFinanceExecutionReceipt(directory, receipt({ instrument: "SPY", quantity: 2 }));
    await appendFinancePositionMark(directory, {
      instrument: "SPY",
      price: 765.26,
      at: "2026-09-18T20:00:00.000Z",
    });

    const read = snapshotRead({
      SPY: { latestTrade: candle("SPY", 764.9, "2026-09-18T19:59:57.857Z") },
    });
    const outcome = await runFinancePositionMarkingPass(directory, {
      accountId: ACCOUNT,
      venue: VENUE,
      feed: "iex",
      headers: HEADERS,
      read,
      now: new Date("2026-09-18T20:05:00.000Z"),
    });

    expect(outcome.status).toBe("marked");
    expect(outcome.marked).toEqual([]);
    expect(outcome.skippedOlderMarks).toEqual([
      {
        instrument: "SPY",
        at: "2026-09-18T19:59:57.857Z",
        recordedAt: "2026-09-18T20:00:00.000Z",
      },
    ]);

    const ledger = await readFinancePositionLedger(directory);
    expect(ledger.ledger.positions[0]?.markPrice).toBe(765.26);
  });

  it("writes one mark per new trade and is idempotent on an unchanged tape", async () => {
    const directory = await ledgerDirectory();
    await appendFinanceExecutionReceipt(directory, receipt({ instrument: "SPY", quantity: 2 }));
    const read = snapshotRead({
      SPY: { latestTrade: candle("SPY", 766.1, "2026-09-18T20:01:00.000Z") },
    });
    const params = {
      accountId: ACCOUNT,
      venue: VENUE,
      feed: "iex" as const,
      headers: HEADERS,
      read,
      now: new Date("2026-09-18T20:05:00.000Z"),
    };

    const first = await runFinancePositionMarkingPass(directory, params);
    expect(first.marked[0]).toMatchObject({ instrument: "SPY", appended: true });

    // A second pass over the same trade is skipped by the newer-mark rule, so a resident loop
    // cannot grow the ledger with duplicate observations.
    const second = await runFinancePositionMarkingPass(directory, params);
    expect(second.marked).toEqual([]);
    expect(second.skippedOlderMarks).toHaveLength(1);
  });

  it("returns no_open_positions without spending a market data request", async () => {
    const directory = await ledgerDirectory();
    const read = snapshotRead({});
    const outcome = await runFinancePositionMarkingPass(directory, {
      accountId: ACCOUNT,
      venue: VENUE,
      feed: "iex",
      headers: HEADERS,
      read,
      now: new Date("2026-09-18T20:05:00.000Z"),
    });

    expect(outcome.status).toBe("no_open_positions");
    expect(read).not.toHaveBeenCalled();
  });

  it("reports a failed snapshot read as unavailable instead of throwing", async () => {
    const directory = await ledgerDirectory();
    await appendFinanceExecutionReceipt(directory, receipt({ instrument: "SPY", quantity: 2 }));
    const read = vi.fn<FinanceUncachedFetch>(async () => {
      throw new Error("ECONNRESET");
    });
    const outcome = await runFinancePositionMarkingPass(directory, {
      accountId: ACCOUNT,
      venue: VENUE,
      feed: "iex",
      headers: HEADERS,
      read,
      now: new Date("2026-09-18T20:05:00.000Z"),
    });

    expect(outcome.status).toBe("unavailable");
    expect(outcome.diagnostic).toContain("ECONNRESET");
    // The position keeps its previous mark; a failed price read is not a flat price.
    const ledger = await readFinancePositionLedger(directory);
    expect(ledger.ledger.positions[0]?.markPrice).toBeUndefined();
  });

  it("fails closed on a non-200 snapshot response", async () => {
    const directory = await ledgerDirectory();
    await appendFinanceExecutionReceipt(directory, receipt({ instrument: "SPY", quantity: 2 }));
    const read = vi.fn<FinanceUncachedFetch>(async () => ({ status: 403, body: "{}" }));
    const outcome = await runFinancePositionMarkingPass(directory, {
      accountId: ACCOUNT,
      venue: VENUE,
      feed: "iex",
      headers: HEADERS,
      read,
      now: new Date("2026-09-18T20:05:00.000Z"),
    });

    expect(outcome.status).toBe("unavailable");
    expect(outcome.diagnostic).toContain("403");
  });

  it("reports missing credentials without sending a request", async () => {
    const directory = await ledgerDirectory();
    await appendFinanceExecutionReceipt(directory, receipt({ instrument: "SPY", quantity: 2 }));
    const read = vi.fn<FinanceUncachedFetch>(async () => ({ status: 200, body: "{}" }));
    vi.stubEnv("ALPACA_API_KEY_ID", "");
    vi.stubEnv("ALPACA_API_SECRET_KEY", "");
    try {
      const outcome = await runFinancePositionMarkingPass(directory, {
        accountId: ACCOUNT,
        venue: VENUE,
        feed: "iex",
        read,
      });
      expect(outcome.status).toBe("unavailable");
      expect(outcome.diagnostic).toContain("credentials");
      expect(read).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("leaves an unpriced holding unmarked while still marking the priced ones", async () => {
    const directory = await ledgerDirectory();
    await appendFinanceExecutionReceipt(directory, receipt({ instrument: "SPY", quantity: 2 }));
    await appendFinanceExecutionReceipt(directory, receipt({ instrument: "O", quantity: 3 }));
    const read = snapshotRead({
      SPY: { latestTrade: candle("SPY", 765.26, "2026-09-18T20:01:00.000Z") },
      O: { latestTrade: { p: 0, t: "2026-09-18T20:01:00.000Z" } },
    });
    const outcome = await runFinancePositionMarkingPass(directory, {
      accountId: ACCOUNT,
      venue: VENUE,
      feed: "iex",
      headers: HEADERS,
      read,
      now: new Date("2026-09-18T20:05:00.000Z"),
    });

    expect(outcome.status).toBe("marked");
    expect(outcome.quotes.missing).toEqual(["O"]);
    expect(outcome.missingQuote).toEqual(["O"]);
    expect(outcome.marked.map((item) => item.instrument)).toEqual(["SPY"]);
  });

  it("refuses a trade dated in the future rather than recording it", async () => {
    const directory = await ledgerDirectory();
    await appendFinanceExecutionReceipt(directory, receipt({ instrument: "SPY", quantity: 2 }));
    const read = snapshotRead({
      SPY: { latestTrade: candle("SPY", 999, "2026-09-18T20:30:00.000Z") },
    });
    const outcome = await runFinancePositionMarkingPass(directory, {
      accountId: ACCOUNT,
      venue: VENUE,
      feed: "iex",
      headers: HEADERS,
      read,
      now: new Date("2026-09-18T20:05:00.000Z"),
    });

    expect(outcome.status).toBe("marked");
    expect(outcome.marked).toEqual([]);
    expect(outcome.rejected).toEqual([{ instrument: "SPY", reason: "mark_dated_in_the_future" }]);
  });

  it("propagates cancellation instead of reporting it as a degraded read", async () => {
    const directory = await ledgerDirectory();
    await appendFinanceExecutionReceipt(directory, receipt({ instrument: "SPY", quantity: 2 }));
    const controller = new AbortController();
    controller.abort();
    await expect(
      runFinancePositionMarkingPass(directory, {
        accountId: ACCOUNT,
        venue: VENUE,
        feed: "iex",
        headers: HEADERS,
        signal: controller.signal,
      }),
    ).rejects.toThrow(/abort/i);
  });

  it("chunks a large instrument set so one request never exceeds the symbol limit", async () => {
    const read = snapshotRead({
      SPY: { latestTrade: candle("SPY", 765.26, "2026-09-18T20:01:00.000Z") },
    });
    await readFinancePositionMarkQuotes(["SPY", "TLT", "O", "EQT", "EWZ"], {
      feed: "iex",
      headers: HEADERS,
      read,
    });
    expect(read).toHaveBeenCalledTimes(1);

    const many = Array.from({ length: 250 }, (_, index) => `S${index}`);
    await readFinancePositionMarkQuotes(many, { feed: "iex", headers: HEADERS, read });
    // 250 symbols at 100 per request is three requests, not one oversized URL.
    expect(read).toHaveBeenCalledTimes(4);
  });
});
