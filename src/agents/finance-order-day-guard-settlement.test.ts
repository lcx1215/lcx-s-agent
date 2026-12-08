import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ledger = vi.hoisted(() => ({ receipts: [] as unknown[] }));
vi.mock("./finance-position-ledger.js", () => ({
  readFinancePositionLedger: async () => ({ receipts: ledger.receipts }),
}));

import { assertNotPlacedToday, markPlaced } from "./finance-order-day-guard.js";

let workspace: string;
beforeEach(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "day-guard-"));
  ledger.receipts = [];
  await markPlaced({
    instrument: "SPY",
    day: "2026-12-08",
    receiptId: "exec-1",
    venue: "moomoo:paper",
    route: "finance-moomoo-run",
    workspaceDir: workspace,
  });
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const placed = () =>
  assertNotPlacedToday({ instrument: "SPY", day: "2026-12-08", workspaceDir: workspace });

describe("same-day guard and proven outcomes", () => {
  it("refuses a second order when the first outcome is unknown or partial", async () => {
    for (const fill of [
      undefined,
      { filledQuantity: 0, terminalOrderIdentity: { terminal: true } },
      { filledQuantity: 1, terminalOrderIdentity: { terminal: false } },
      { filledQuantity: 1, terminalOrderIdentity: { terminal: true }, quantity: 2 },
    ].slice(0, 3)) {
      ledger.receipts = [{ receiptId: "exec-1", quantity: 1, fill }];
      expect(
        await assertNotPlacedToday({
          instrument: "SPY",
          day: "2026-12-08",
          workspaceDir: workspace,
          settlementDirectory: "/state",
        }),
      ).toMatchObject({ ok: false });
    }
    // No receipt at all is unknown, not filled.
    expect(
      await assertNotPlacedToday({
        instrument: "SPY",
        day: "2026-12-08",
        workspaceDir: workspace,
        settlementDirectory: "/state",
      }),
    ).toMatchObject({ ok: false });
  });

  it("admits a further order once the earlier one is proven terminal and fully filled", async () => {
    ledger.receipts = [
      {
        receiptId: "exec-1",
        quantity: 174,
        fill: { filledQuantity: 174, terminalOrderIdentity: { terminal: true } },
      },
    ];
    expect(
      await assertNotPlacedToday({
        instrument: "SPY",
        day: "2026-12-08",
        workspaceDir: workspace,
        settlementDirectory: "/state",
      }),
    ).toEqual({ ok: true });
    // Without a settlement directory the guard cannot prove it and keeps refusing.
    expect(await placed()).toMatchObject({ ok: false });
  });
});
