import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFinanceTradeJournal } from "../finance-trade-journal.js";
import {
  createFinanceTradeIntentTool,
  type FinanceTradeIntentControl,
} from "./finance-trade-intent-tool.js";

let directory: string;
let control: FinanceTradeIntentControl;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "finance-trade-intent-"));
  control = {
    accountId: "fixture-account",
    venue: "paper",
    equity: 100_000,
    quoteProvider: async () => ({
      referencePrice: 100,
      referencePriceAt: new Date().toISOString(),
    }),
  };
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

function details(result: unknown): Record<string, unknown> {
  return (result as { details: Record<string, unknown> }).details;
}

describe("finance_trade_intent", () => {
  it("compiles a proposal without placing or inventing authority", async () => {
    const result = details(
      await createFinanceTradeIntentTool().execute("fixture", {
        directory,
        instrument: "AAPL",
        side: "buy",
        quantity: 1,
        stopPrice: 90,
        conviction: 1,
        equity: 100_000,
        referencePrice: 100,
        referencePriceAt: new Date().toISOString(),
        thesis: "proposal only",
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      stage: "proposed",
      executionAuthority: "none",
      boundary: "agent_trade_intent_proposal_only_no_execution_authority",
    });
    expect(result.receipt).toBeUndefined();
    expect(result.placement).toBeUndefined();
  });

  it("still only proposes when a caller asks for placement", async () => {
    // `mode` is no longer a parameter. An older caller that still sends it must get a
    // proposal, never a fill: the tool holds no execution authority at all.
    const result = details(
      await createFinanceTradeIntentTool(control).execute("fixture", {
        directory,
        instrument: "AAPL",
        side: "buy",
        quantity: 1,
        stopPrice: 90,
        conviction: 1,
        thesis: "asked to place",
        mode: "place",
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      stage: "proposed",
      executionAuthority: "none",
    });
    expect(result.receipt).toBeUndefined();
  });

  it("requires an explicit exit size", async () => {
    const result = details(
      await createFinanceTradeIntentTool(control).execute("fixture", {
        directory,
        instrument: "AAPL",
        side: "sell",
        conviction: 1,
        thesis: "exit without size",
      }),
    );
    expect(result).toMatchObject({ ok: false, stage: "input" });
  });

  it("refuses an undeclared limit price instead of inferring one", async () => {
    const result = details(
      await createFinanceTradeIntentTool(control).execute("fixture", {
        directory,
        instrument: "AAPL",
        side: "buy",
        orderType: "limit",
        quantity: 1,
        stopPrice: 90,
        conviction: 1,
        thesis: "limit without price",
      }),
    );
    expect(result).toMatchObject({ ok: false, stage: "input" });
  });

  it("refuses to size an order from an unknown account", async () => {
    const result = details(
      await createFinanceTradeIntentTool().execute("fixture", {
        directory,
        instrument: "AAPL",
        side: "buy",
        quantity: 1,
        stopPrice: 90,
        referencePrice: 100,
        referencePriceAt: new Date().toISOString(),
        thesis: "no equity anywhere",
      }),
    );
    expect(result).toMatchObject({ ok: false, stage: "input" });
    expect(String(result.reason)).toContain("equity");
  });

  it("carries the prior decision into the next thesis", async () => {
    await appendFinanceTradeJournal(directory, {
      accountId: "fixture-account",
      venue: "paper",
      instrument: "AAPL",
      side: "buy",
      status: "filled",
      thesis: "previous breakout thesis",
      at: "2026-11-01T15:00:00.000Z",
    });
    const result = details(
      await createFinanceTradeIntentTool(control).execute("fixture", {
        directory,
        instrument: "AAPL",
        side: "buy",
        quantity: 1,
        stopPrice: 90,
        conviction: 1,
        thesis: "current thesis",
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      tradeFeedback: { priorThought: { thesis: "previous breakout thesis" } },
    });
    const intent = result.intent as { rationale: string };
    expect(intent.rationale).toContain("Prior feedback:");
    expect(intent.rationale).toContain("previous breakout thesis");
  });

  it("records a forward target and probability without treating them as a fill", async () => {
    const result = details(
      await createFinanceTradeIntentTool(control).execute("fixture", {
        directory,
        instrument: "AAPL",
        side: "buy",
        quantity: 1,
        stopPrice: 90,
        conviction: 1,
        targetPrice: 120,
        targetProbability: 0.6,
        benchmark: "SPY",
        thesis: "target hypothesis",
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      journalEntry: { targetPrice: 120, targetProbability: 0.6, benchmark: "SPY" },
    });
    const intent = result.intent as { rationale: string };
    expect(intent.rationale).toContain("target=120 probability=0.6 benchmark=SPY");
  });
});
