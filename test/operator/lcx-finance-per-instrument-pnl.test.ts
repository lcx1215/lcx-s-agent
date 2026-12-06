import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readAdjustments,
  readFills,
} from "../../scripts/operator/lcx-finance-per-instrument-pnl.ts";
import { requireNodeSqlite } from "../../src/memory/sqlite.js";

// The position ledger is shared by every venue. A projection that claims the
// active paper book must not silently mix in the retired alpaca book — that is
// what inflated this surface to 203 receipts (154 alpaca + 49 moomoo).

let tempDir: string;
let dbPath: string;

function insert(kind: string, body: unknown): void {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(dbPath);
  db.prepare(
    "INSERT INTO finance_position_records (kind, record_key, ref, body) VALUES (?, ?, ?, ?)",
  ).run(kind, `key-${Math.random()}`, `ref-${Math.random()}`, JSON.stringify({ body }));
  db.close();
}

describe("per-instrument P&L venue scoping", () => {
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pnl-venue-"));
    dbPath = path.join(tempDir, "position-ledger_1.sqlite");
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE finance_position_records (kind TEXT NOT NULL, record_key TEXT NOT NULL, sequence INTEGER PRIMARY KEY, ref TEXT NOT NULL, body TEXT NOT NULL)",
    );
    db.close();
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("counts only the requested venue's fills", () => {
    insert("receipt", {
      receipt: {
        receiptId: "m1",
        venue: "moomoo:paper",
        instrument: "AAPL",
        side: "buy",
        fill: { filledQuantity: 2, fillPrice: 100 },
      },
    });
    insert("receipt", {
      receipt: {
        receiptId: "a1",
        venue: "alpaca:paper",
        instrument: "MSFT",
        side: "buy",
        fill: { filledQuantity: 5, fillPrice: 300 },
      },
    });

    const fills = readFills(dbPath, new Map());
    expect(fills).toHaveLength(1);
    expect(fills[0].instrument).toBe("AAPL");
    // Selecting the retired book explicitly still works, and does not leak back.
    expect(readFills(dbPath, new Map(), "alpaca:paper")).toHaveLength(1);
    expect(readFills(dbPath, new Map(), "alpaca:paper")[0].instrument).toBe("MSFT");
  });

  it("counts only the requested venue's adjustments", () => {
    insert("adjustment", {
      adjustment: { venue: "moomoo:paper", instrument: "AAPL", quantityDelta: 3 },
    });
    insert("adjustment", {
      adjustment: { venue: "alpaca:paper", instrument: "MSFT", quantityDelta: -7 },
    });

    expect(readAdjustments(dbPath)).toEqual([{ instrument: "AAPL", delta: 3 }]);
    expect(readAdjustments(dbPath, "alpaca:paper")).toEqual([{ instrument: "MSFT", delta: -7 }]);
  });
});
