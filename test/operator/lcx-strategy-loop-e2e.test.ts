import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runPaperPromotion } from "../../scripts/operator/lcx-finance-promote-paper.ts";
import { evaluateMoomooPaperEconomics } from "../../scripts/operator/lcx-moomoo-paper-economics.ts";
import { planStrategyIteration } from "../../scripts/operator/lcx-strategy-iteration-plan.ts";
import { runStrategyIteration } from "../../scripts/operator/lcx-strategy-iteration.ts";
import { readFinancePaperEconomicsPromotions } from "../../src/agents/finance-paper-promotion.js";
import {
  activateFinanceStrategyRule,
  declareFinanceStrategyRule,
  readFinanceStrategyRuleLedger,
} from "../../src/agents/finance-strategy-rule-ledger.js";
import { requireNodeSqlite } from "../../src/memory/sqlite.js";

// The four stages (measure -> diagnose -> iterate -> promote) each have their own
// tests. This file proves they compose: one real ledger, one rule, one chain, and
// the outputs of each stage feed the next. A pipeline whose stages are only
// individually correct is exactly the "every layer exists but nothing is wired"
// failure this system keeps producing.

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

function insertFill(params: {
  receiptId: string;
  instrument: string;
  at: string;
  quantity: number;
  price: number;
}): void {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(path.join(tempDir, "position-ledger_1.sqlite"));
  const body = JSON.stringify({
    body: {
      kind: "receipt",
      receipt: {
        schemaVersion: "lcx_finance_execution_receipt_v1",
        receiptId: params.receiptId,
        venue: "moomoo:paper",
        instrument: params.instrument,
        side: "buy",
        notional: params.quantity * params.price,
        fill: {
          filledQuantity: params.quantity,
          fillPrice: params.price,
          filledAt: params.at,
        },
      },
    },
  });
  db.prepare(
    "INSERT INTO finance_position_records (kind, record_key, ref, body) VALUES ('receipt', ?, ?, ?)",
  ).run(params.receiptId, `receipt:${params.receiptId}`, body);
  db.close();
}

async function seedRule(activeObservedAt: string): Promise<void> {
  await declareFinanceStrategyRule(tempDir, {
    kind: "declared",
    ruleId: "trend_risk_normalised_v1",
    form: "cross_asset_trend",
    formVersion: "1",
    instruments: ["SPY", "QQQ", "IWM", "EFA", "EEM", "TLT", "GLD", "DBC"],
    emits: "target_weights",
    schedule: { kind: "monthly", at: "last_trading_day", timezone: "America/New_York" },
    body: { frozenRule: { lookbackMonths: 12 } },
    observedAt: activeObservedAt,
  });
  await activateFinanceStrategyRule(tempDir, {
    kind: "activated",
    ruleId: "trend_risk_normalised_v1",
    observedAt: activeObservedAt,
  });
}

describe("strategy loop end to end", () => {
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "lcx-loop-e2e-"));
    makeLedger();
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("carries one paper track through measure -> diagnose -> iterate -> promote", async () => {
    // A concentrated, profitable track that a live venue could legitimately be
    // promoted from: 60 fills across 30 sessions, +5%, 10% drawdown.
    await seedRule("2026-11-01T00:00:00.000Z");
    insertSnapshot("2026-11-01T14:00:00Z", 1000000);
    insertSnapshot("2026-11-30T14:00:00Z", 1050000);
    for (let index = 0; index < 60; index += 1) {
      const day = String((index % 28) + 1).padStart(2, "0");
      insertFill({
        receiptId: `exec-${index}`,
        instrument: `SYM${index % 5}`,
        at: `2026-11-${day}T15:00:00Z`,
        quantity: 1,
        price: 100,
      });
    }

    // 1. measure
    const economics = evaluateMoomooPaperEconomics({ directory: tempDir });
    expect(economics.trades.fills).toBe(60);
    expect(economics.window.sessions).toBe(28);
    expect(economics.equity.totalReturnPct).toBeCloseTo(5, 5);

    // 2. diagnose — profitable and inside bounds means "working": hold, do not churn
    const plan = planStrategyIteration({ economics });
    expect(plan.diagnosis).toBe("working");

    // 3. iterate — "working" with no current params still plans a concrete set,
    //    and the pipeline must be able to apply it to the real ledger.
    const iteration = await runStrategyIteration({
      directory: tempDir,
      apply: true,
      now: new Date("2026-12-06T10:00:00Z"),
    });
    expect(["declared_and_activated", "no_change"]).toContain(iteration.action);

    const read = await readFinanceStrategyRuleLedger(tempDir);
    const active = read.ledger.rules.filter((rule) => rule.state === "active");
    expect(active).toHaveLength(1);
    expect(active[0].form).toBe("cross_asset_trend");

    // 4. promote — the same measured evidence now qualifies the paper track
    const promotion = await runPaperPromotion({
      directory: tempDir,
      apply: true,
      economics,
      now: new Date("2026-12-06T10:00:00Z"),
    });
    expect(promotion.action).toBe("promoted");
    expect(readFinancePaperEconomicsPromotions(tempDir)).toHaveLength(1);
  });

  it("keeps a losing track out of live even after it has iterated", async () => {
    await seedRule("2026-11-01T00:00:00.000Z");
    insertSnapshot("2026-11-01T14:00:00Z", 1000000);
    insertSnapshot("2026-11-30T14:00:00Z", 999000);
    for (let index = 0; index < 60; index += 1) {
      const day = String((index % 28) + 1).padStart(2, "0");
      insertFill({
        receiptId: `exec-${index}`,
        instrument: `SYM${index % 40}`,
        at: `2026-11-${day}T15:00:00Z`,
        quantity: 1,
        price: 100,
      });
    }

    const economics = evaluateMoomooPaperEconomics({ directory: tempDir });
    // dispersed + slightly negative + tiny drawdown -> too conservative
    expect(planStrategyIteration({ economics }).diagnosis).toBe("too_conservative");

    // Iterating is allowed on paper... (the activation backtest gate is covered in
    // lcx-strategy-iteration.test.ts; this temp book has no bar ledger to measure.)
    const iteration = await runStrategyIteration({
      directory: tempDir,
      apply: true,
      validateCandidate: async () => ({ ok: true }),
      now: new Date("2026-12-06T10:00:00Z"),
    });
    expect(iteration.action).toBe("declared_and_activated");

    // ...but promotion is not: the track never earned money.
    const promotion = await runPaperPromotion({
      directory: tempDir,
      apply: true,
      economics,
      now: new Date("2026-12-06T10:00:00Z"),
    });
    expect(promotion.action).toBe("not_qualified");
    expect(readFinancePaperEconomicsPromotions(tempDir)).toHaveLength(0);
  });
});
