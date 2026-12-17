import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluateMoomooPaperEconomics } from "../../scripts/operator/lcx-moomoo-paper-economics.ts";
import { requireNodeSqlite } from "../../src/memory/sqlite.js";

// The projection only earns trust if it refuses to invent numbers. These
// tests build a real sqlite ledger and prove the four failure modes that would
// otherwise turn a bad read into a fake result:
//   - a zero/negative equity sample must not fabricate a 100% loss
//   - an accepted-but-unfilled order is not a trade
//   - a duplicated receipt is one fill, not two
//   - "no data" must read as insufficient_data, never as a losing strategy

let tempDir: string;

function makeLedger(): void {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(path.join(tempDir, "position-ledger_1.sqlite"));
  db.exec(
    "CREATE TABLE finance_broker_history (sequence INTEGER PRIMARY KEY, ref TEXT NOT NULL, body TEXT NOT NULL)",
  );
  db.exec(
    "CREATE TABLE finance_position_records (kind TEXT NOT NULL, record_key TEXT NOT NULL, sequence INTEGER PRIMARY KEY, ref TEXT NOT NULL, body TEXT NOT NULL)",
  );
  db.close();
}

function insertSnapshot(at: string, equity: number): void {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(path.join(tempDir, "position-ledger_1.sqlite"));
  const body = JSON.stringify({
    body: {
      query: `moomoo_snapshot:${at}`,
      venue: "moomoo:paper",
      accountId: "2942168",
      payload: [
        {
          kind: "moomoo_snapshot",
          accountId: "2942168",
          cash: 1,
          equity,
          currency: "USD",
          positions: [],
        },
      ],
    },
  });
  db.prepare("INSERT INTO finance_broker_history (ref, body) VALUES (?, ?)").run(
    `snap:${at}`,
    body,
  );
  db.close();
}

function insertReceipt(receipt: Record<string, unknown>): void {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(path.join(tempDir, "position-ledger_1.sqlite"));
  const body = JSON.stringify({ body: { kind: "receipt", receipt } });
  db.prepare(
    "INSERT INTO finance_position_records (kind, record_key, ref, body) VALUES ('receipt', ?, ?, ?)",
  ).run(String(receipt.receiptId), `receipt:${String(receipt.receiptId)}`, body);
  db.close();
}

function fill(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: "lcx_finance_execution_receipt_v1",
    receiptId: "exec-a",
    venue: "moomoo:paper",
    instrument: "AAPL",
    side: "buy",
    notional: 1000,
    fill: {
      filledQuantity: 10,
      fillPrice: 100,
      filledAt: "2026-12-01T15:00:00Z",
    },
    ...overrides,
  };
}

describe("evaluateMoomooPaperEconomics", () => {
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "lcx-moomoo-econ-"));
    makeLedger();
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("computes net return and drawdown from broker equity", () => {
    insertSnapshot("2026-12-01T14:00:00Z", 1000000);
    insertSnapshot("2026-12-02T14:00:00Z", 1100000);
    insertSnapshot("2026-12-03T14:00:00Z", 990000);
    insertReceipt(fill());

    const result = evaluateMoomooPaperEconomics({ directory: tempDir });
    expect(result.equity.opening).toBe(1000000);
    expect(result.equity.latest).toBe(990000);
    expect(result.equity.totalReturnPct).toBeCloseTo(-1, 5);
    // peak 1.1M -> trough 990k = 10%
    expect(result.equity.maxDrawdownPct).toBeCloseTo(10, 5);
    expect(result.trades.fills).toBe(1);
  });

  it("drops a non-positive equity sample instead of faking a loss", () => {
    insertSnapshot("2026-12-01T14:00:00Z", 1000000);
    insertSnapshot("2026-12-02T14:00:00Z", 0);
    insertSnapshot("2026-12-03T14:00:00Z", 1005000);

    const result = evaluateMoomooPaperEconomics({ directory: tempDir });
    // The zero read is a bad read, not a 100% drawdown.
    expect(result.equity.maxDrawdownPct).toBeCloseTo(0, 5);
    expect(result.equity.samples).toBe(2);
  });

  it("does not count an accepted-but-unfilled order as a trade", () => {
    insertSnapshot("2026-12-01T14:00:00Z", 1000000);
    insertReceipt(
      fill({
        receiptId: "exec-unfilled",
        fill: { filledQuantity: 0, fillPrice: 100, filledAt: "2026-12-01T15:00:00Z" },
      }),
    );

    const result = evaluateMoomooPaperEconomics({ directory: tempDir });
    expect(result.trades.fills).toBe(0);
  });

  it("counts a duplicated receipt once", () => {
    insertSnapshot("2026-12-01T14:00:00Z", 1000000);
    insertReceipt(fill({ receiptId: "exec-dup" }));
    insertReceipt(fill({ receiptId: "exec-dup" }));

    const result = evaluateMoomooPaperEconomics({ directory: tempDir });
    expect(result.trades.fills).toBe(1);
  });

  it("reports insufficient_data, not a losing strategy, when the ledger is empty", () => {
    const result = evaluateMoomooPaperEconomics({ directory: tempDir });
    expect(result.promotionReadiness.verdict).toBe("insufficient_data");
    expect(result.gaps).toContain("no_moomoo_snapshot_equity_series");
    expect(result.gaps).toContain("no_filled_receipts");
  });

  it("marks a profitable track with enough samples as ready", () => {
    insertSnapshot("2026-11-01T14:00:00Z", 1000000);
    insertSnapshot("2026-12-04T14:00:00Z", 1100000);
    for (let index = 0; index < 60; index += 1) {
      insertReceipt(
        fill({
          receiptId: `exec-${index}`,
          instrument: `SYM${index}`,
          fill: {
            filledQuantity: 1,
            fillPrice: 100,
            filledAt: `2026-11-${String((index % 28) + 1).padStart(2, "0")}T15:00:00Z`,
          },
        }),
      );
    }

    const result = evaluateMoomooPaperEconomics({ directory: tempDir });
    expect(result.promotionReadiness.verdict).toBe("ready");
    expect(result.trades.fills).toBe(60);
  });

  it("scopes the window to the rule's own tenure with since", () => {
    insertSnapshot("2026-11-01T14:00:00Z", 1000000);
    insertSnapshot("2026-11-02T14:00:00Z", 1100000); // last point before the cut
    insertSnapshot("2026-12-01T14:00:00Z", 990000); // first point after the cut
    insertReceipt(
      fill({
        receiptId: "old",
        fill: { filledQuantity: 1, fillPrice: 100, filledAt: "2026-11-02T15:00:00Z" },
      }),
    );
    insertReceipt(
      fill({
        receiptId: "new",
        fill: { filledQuantity: 1, fillPrice: 100, filledAt: "2026-12-01T15:00:00Z" },
      }),
    );

    const result = evaluateMoomooPaperEconomics({
      directory: tempDir,
      since: "2026-11-15T00:00:00Z",
    });
    // Baseline is the last value before the cut, not the first ever: otherwise
    // the new rule would be credited/blamed for the old rule's tenure.
    expect(result.equity.opening).toBe(1100000);
    expect(result.equity.latest).toBe(990000);
    expect(result.equity.totalReturnPct).toBeCloseTo(-10, 5);
    expect(result.trades.fills).toBe(1);
  });

  it("reports null, not zero, when nothing was sampled after the cut", () => {
    insertSnapshot("2026-11-01T14:00:00Z", 1000000);

    const result = evaluateMoomooPaperEconomics({
      directory: tempDir,
      since: "2026-12-01T00:00:00Z",
    });
    // "No samples" must not read as "flat return".
    expect(result.equity.totalReturnPct).toBeNull();
    expect(result.gaps).toContain("no_equity_samples_since_rule_change");
  });

  // A measurement named "moomoo paper" must not silently blend another
  // broker's fills or a live-account snapshot into the paper track. Both
  // would change the numbers that drive strategy iteration and promotion.
  it("ignores receipts from a different venue", () => {
    insertSnapshot("2026-12-01T14:00:00Z", 1000000);
    insertSnapshot("2026-12-02T14:00:00Z", 1000000);
    insertReceipt(fill({ receiptId: "moomoo-fill", venue: "moomoo:paper" }));
    insertReceipt(
      fill({
        receiptId: "alpaca-fill",
        venue: "alpaca:paper",
        instrument: "MSFT",
        fill: { filledQuantity: 3, fillPrice: 400, filledAt: "2026-12-01T16:00:00Z" },
      }),
    );
    const economics = evaluateMoomooPaperEconomics({ directory: tempDir });
    expect(economics.trades.fills).toBe(1);
    expect(economics.trades.instruments).toBe(1);
  });

  it("ignores a snapshot recorded under a different venue", () => {
    insertSnapshot("2026-12-01T14:00:00Z", 1000000);
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(path.join(tempDir, "position-ledger_1.sqlite"));
    db.prepare("INSERT INTO finance_broker_history (ref, body) VALUES (?, ?)").run(
      "snap:live",
      JSON.stringify({
        body: {
          query: "moomoo_snapshot:2026-12-02T14:00:00Z",
          venue: "moomoo:live",
          accountId: "test-live-account-id",
          payload: [
            {
              kind: "moomoo_snapshot",
              accountId: "test-live-account-id",
              cash: 50000,
              // A *positive* live equity is the dangerous case: the zero-value
              // guard would drop an equity=0 snapshot by coincidence, not by
              // venue filtering. Must be rejected for being live, not for being 0.
              equity: 50000,
              currency: "USD",
              positions: [],
            },
          ],
        },
      }),
    );
    db.close();
    const economics = evaluateMoomooPaperEconomics({ directory: tempDir });
    expect(economics.equity.samples).toBe(1);
    expect(economics.equity.latest).toBe(1000000);
  });

  it("never claims promotion authority", () => {
    insertSnapshot("2026-12-01T14:00:00Z", 1000000);
    const result = evaluateMoomooPaperEconomics({ directory: tempDir });
    expect(result.boundary).toBe("read_only_economics_projection_not_promotion_authority");
    expect(result.liveTouched).toBe(false);
    expect(result.providerConfigTouched).toBe(false);
    expect(result.protectedMemoryTouched).toBe(false);
  });
});
