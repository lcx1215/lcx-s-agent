import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readFinancePortfolioCandidateLedger } from "../finance-portfolio-candidate-ledger.js";
import { createFinancePortfolioCandidateTool } from "./finance-portfolio-candidate-tool.js";

const directories: string[] = [];

async function storeDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portfolio-candidate-tool-"));
  directories.push(directory);
  return directory;
}

afterAll(async () => {
  await Promise.all(
    directories.map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function act(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await createFinancePortfolioCandidateTool().execute("call", params);
  return result.details as Record<string, unknown>;
}

describe("finance_portfolio_candidate", () => {
  it("emits a price_strategy candidate and persists it to the ledger", async () => {
    const directory = await storeDirectory();
    const out = await act({
      directory,
      strategyId: "pair-arb",
      basis: "price_strategy",
      evidenceReceiptId: "ev-1",
      targets: [{ instrument: "AAPL", weight: 0.5, stance: "accumulate" }],
      rationale: "spread reversion",
    });
    expect(out.ok).toBe(true);
    expect(out.appended).toBe(true);
    expect(out.strategyId).toBe("pair-arb");
    const read = await readFinancePortfolioCandidateLedger(directory);
    expect(read.candidates).toHaveLength(1);
    expect(read.candidates[0].strategyId).toBe("pair-arb");
    expect(read.candidates[0].targets[0].instrument).toBe("AAPL");
  });

  it("refuses business_value basis without a valueAssessment", async () => {
    const directory = await storeDirectory();
    const out = await act({
      directory,
      strategyId: "value-sleeve",
      basis: "business_value",
      evidenceReceiptId: "ev-2",
      targets: [{ instrument: "MSFT", weight: 0.4, stance: "accumulate" }],
    });
    expect(out.ok).toBe(false);
    expect(String(out.reason)).toMatch(/business_value/);
  });

  it("refuses a malformed targets array", async () => {
    const directory = await storeDirectory();
    const out = await act({
      directory,
      strategyId: "some-sleeve",
      basis: "price_strategy",
      evidenceReceiptId: "ev-3",
      targets: [] as unknown as Array<{ instrument: string; weight: number; stance: string }>,
    });
    expect(out.ok).toBe(false);
  });

  it("emits a two-leg pair candidate (long/short legs share one sleeve)", async () => {
    // Proves the pair-trade research side is awake through the generic tool: no hardcoded
    // pair emitter, just two targets with opposed stances under one budgeted sleeve.
    const directory = await storeDirectory();
    const out = await act({
      directory,
      strategyId: "pair-arb",
      basis: "price_strategy",
      evidenceReceiptId: "ev-pair",
      targets: [
        { instrument: "AAPL", weight: 0.5, stance: "accumulate" },
        { instrument: "MSFT", weight: 0.5, stance: "reduce" },
      ],
      rationale: "pairs spread reversion",
    });
    expect(out.ok).toBe(true);
    expect(out.targetCount).toBe(2);
    const read = await readFinancePortfolioCandidateLedger(directory);
    expect(read.candidates).toHaveLength(1);
    expect(read.candidates[0].targets.map((t) => t.instrument).toSorted()).toEqual([
      "AAPL",
      "MSFT",
    ]);
  });

  it("emits an OCC option symbol candidate (long option leg)", async () => {
    // Proves the options research gap (OCC symbol length) is closed: AAPL261218C00150000 = 19 chars,
    // previously rejected by the 15-char instrument cap.
    const directory = await storeDirectory();
    const out = await act({
      directory,
      strategyId: "options-gamma",
      basis: "price_strategy",
      evidenceReceiptId: "ev-opt",
      targets: [{ instrument: "AAPL261218C00150000", weight: 0.3, stance: "accumulate" }],
      rationale: "gamma scalping structure",
    });
    expect(out.ok).toBe(true);
    const read = await readFinancePortfolioCandidateLedger(directory);
    expect(read.candidates[0].targets[0].instrument).toBe("AAPL261218C00150000");
  });

  it("emits a cross-asset crypto spot candidate", async () => {
    // Proves the cross-asset research side is awake through the generic tool.
    const directory = await storeDirectory();
    const out = await act({
      directory,
      strategyId: "cross-asset",
      basis: "price_strategy",
      evidenceReceiptId: "ev-crypto",
      targets: [{ instrument: "BTC", weight: 0.2, stance: "accumulate" }],
      rationale: "crypto spot tilt",
    });
    expect(out.ok).toBe(true);
    const read = await readFinancePortfolioCandidateLedger(directory);
    expect(read.candidates[0].targets[0].instrument).toBe("BTC");
  });
});
