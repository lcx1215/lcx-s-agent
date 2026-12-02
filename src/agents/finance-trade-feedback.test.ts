import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FinanceOutcomeFeedback } from "./finance-outcome-feedback.js";
import {
  compactFinanceTradeFeedback,
  FINANCE_TRADE_FEEDBACK_SCHEMA,
  readFinanceTradeFeedback,
} from "./finance-trade-feedback.js";
import { appendFinanceTradeJournal, readFinanceTradeJournal } from "./finance-trade-journal.js";

let directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "finance-trade-feedback-"));
});
afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

const outcome: FinanceOutcomeFeedback = {
  schemaVersion: "lcx_finance_outcome_feedback_v1",
  status: "read",
  basis: "gross_fill_price_only",
  closedOutcomeCount: 3,
  netRealizedPnl: -120.5,
  winningCount: 1,
  losingCount: 2,
  consecutiveLosses: 2,
  riskMultiplier: 0.75,
  reason: "negative_net_realized_pnl",
  recent: [
    { instrument: "AAPL", realizedPnl: -80, closedAt: "2026-11-01T15:00:00.000Z" },
    { instrument: "MSFT", realizedPnl: 10, closedAt: "2026-10-30T15:00:00.000Z" },
  ],
  boundary: "actual_realized_price_pnl_not_fees_or_forward_return",
  executionAuthority: "none",
};

describe("trade feedback card", () => {
  it("keeps one prior thesis and the realized result inside a hard budget", () => {
    const card = compactFinanceTradeFeedback({
      asOf: "2026-11-02T12:00:00.000Z",
      outcome,
      instrument: "AAPL",
      priorThought: {
        schemaVersion: "lcx_finance_trade_journal_v1",
        entryId: "trade:1",
        at: "2026-10-31T14:00:00.000Z",
        accountId: "A1",
        venue: "moomoo:paper",
        instrument: "AAPL",
        side: "buy",
        status: "filled",
        thesis: "momentum breakout above the range high",
      },
      maxChars: 360,
    });
    expect(card.schemaVersion).toBe(FINANCE_TRADE_FEEDBACK_SCHEMA);
    expect(card.text.length).toBeLessThanOrEqual(360);
    expect(card.text).toContain("closed=3 net=-120.50 lossStreak=2 risk=0.75");
    expect(card.text).toContain("lastClose=AAPL -80.00");
    expect(card.text).toContain('prior=filled buy 2026-10-31 "momentum breakout');
    expect(card.text).toContain('lesson="prior buy lost 80.00');
    expect(card.predictionResult).toBe("miss");
    expect(card.text).toContain("prediction=miss");
  });

  it("carries the active forward expectation without pretending it is a forecast", () => {
    const card = compactFinanceTradeFeedback({
      asOf: "2026-11-02T12:00:00.000Z",
      outcome,
      instrument: "AAPL",
      expectation: {
        instrument: "AAPL",
        claim: "AAPL should re-rate higher as services margin expands",
        variantView: "market is pricing only hardware cyclicality",
        invalidation: "services margin falls below 30% for two quarters",
        horizon: "swing",
        validUntil: "2026-12-31T00:00:00.000Z",
      },
      maxChars: 360,
    });
    expect(card.expectation?.claim).toContain("re-rate higher");
    expect(card.text).toContain('expectation="AAPL should re-rate higher');
    expect(card.text).toContain('invalidates="services margin falls');
  });

  it("writes and reads the tail of the journal by account, venue and instrument", async () => {
    await appendFinanceTradeJournal(directory, {
      accountId: "A1",
      venue: "moomoo:paper",
      instrument: "AAPL",
      side: "buy",
      status: "filled",
      thesis: "first thought",
      at: "2026-10-30T14:00:00.000Z",
    });
    await appendFinanceTradeJournal(directory, {
      accountId: "A1",
      venue: "moomoo:paper",
      instrument: "MSFT",
      side: "buy",
      status: "proposed",
      thesis: "other instrument",
      at: "2026-10-31T14:00:00.000Z",
    });
    await appendFinanceTradeJournal(directory, {
      accountId: "A1",
      venue: "moomoo:paper",
      instrument: "AAPL",
      side: "sell",
      status: "filled",
      thesis: "second thought",
      at: "2026-11-01T15:00:00.000Z",
    });
    await appendFinanceTradeJournal(directory, {
      accountId: "A2",
      venue: "moomoo:paper",
      instrument: "AAPL",
      side: "buy",
      status: "filled",
      thesis: "wrong account",
      at: "2026-11-01T16:00:00.000Z",
    });
    const journal = await readFinanceTradeJournal(directory, {
      accountId: "A1",
      venue: "moomoo:paper",
      instrument: "AAPL",
      limit: 2,
      asOf: "2026-11-02T00:00:00.000Z",
    });
    expect(journal.map((entry) => entry.thesis)).toEqual(["second thought", "first thought"]);
  });

  it("reads a prior thought even when the realized ledger is unavailable", async () => {
    await appendFinanceTradeJournal(directory, {
      accountId: "A1",
      venue: "moomoo:paper",
      instrument: "AAPL",
      side: "buy",
      status: "filled",
      thesis: "prior decision",
      at: "2026-11-01T15:00:00.000Z",
    });
    const feedback = await readFinanceTradeFeedback({
      directory,
      asOf: "2026-11-02T12:00:00.000Z",
      venue: "moomoo:paper",
      accountId: "A1",
      instrument: "AAPL",
    });
    expect(feedback.status).toBe("read");
    expect(feedback.priorThought?.thesis).toBe("prior decision");
    expect(feedback.text).toContain("prior=filled buy 2026-11-01");
  });
});

describe("trade journal decision fields", () => {
  it("keeps the compiled stop and size so a later cycle executes the same decision", async () => {
    await appendFinanceTradeJournal(directory, {
      entryId: "decision-1",
      at: "2026-11-08T16:00:00.000Z",
      accountId: "acct-1",
      venue: "moomoo:paper",
      instrument: "SPY",
      side: "buy",
      status: "proposed",
      thesis: "breakout above the opening range",
      quantity: 10,
      notional: 7000,
      stopPrice: 690,
    });
    const [entry] = await readFinanceTradeJournal(directory, {
      accountId: "acct-1",
      venue: "moomoo:paper",
      limit: 1,
    });
    expect(entry).toMatchObject({
      entryId: "decision-1",
      status: "proposed",
      quantity: 10,
      notional: 7000,
      stopPrice: 690,
    });
  });
});
