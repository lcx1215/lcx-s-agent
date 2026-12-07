import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  emitCrossAssetCandidate,
  emitOptionsCandidate,
  emitPairCandidate,
  type EmitModelInvoker,
} from "./finance-candidate-research-emit.js";
import type { FinanceMarketCollectionItem } from "./finance-market-collection-registry.js";
import { readFinancePortfolioCandidateLedger } from "./finance-portfolio-candidate-ledger.js";

const directories: string[] = [];
async function storeDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "candidate-emit-"));
  directories.push(directory);
  return directory;
}
afterAll(async () => {
  await Promise.all(directories.map((d) => fs.rm(d, { recursive: true, force: true })));
});

const emitYes: EmitModelInvoker = async (prompt: string) => {
  if (prompt.includes("pair")) {
    return JSON.stringify({
      emit: true,
      targets: [
        { instrument: "AAA", weight: 0.5, stance: "accumulate" },
        { instrument: "BBB", weight: 0.5, stance: "reduce" },
      ],
      rationale: "spread extreme",
    });
  }
  if (prompt.includes("options")) {
    return JSON.stringify({
      emit: true,
      targets: [{ instrument: "AAPL261218C00150000", weight: 0.3, stance: "accumulate" }],
      rationale: "IV rich call",
    });
  }
  return JSON.stringify({
    emit: true,
    targets: [{ instrument: "BTC", weight: 0.2, stance: "accumulate" }],
    rationale: "crypto tilt",
  });
};

const emitNo: EmitModelInvoker = async () =>
  JSON.stringify({ emit: false, reason: "not justified by evidence" });

function pairObservations(): { timestamp: string; priceA: number; priceB: number }[] {
  const obs: { timestamp: string; priceA: number; priceB: number }[] = [];
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  let seed = 12345;
  const rand = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  let y = 0;
  for (let i = 0; i < 40; i += 1) {
    const spread = i === 39 ? 5 : 0.6 * y + (rand() - 0.5) * 2;
    y = spread;
    obs.push({
      timestamp: new Date(base + i * 86_400_000).toISOString(),
      priceA: 100 + spread,
      priceB: 100,
    });
  }
  return obs;
}

function optionRows(): FinanceMarketCollectionItem[] {
  const ts = "2026-12-01T00:00:00.000Z";
  const make = (strike: number): FinanceMarketCollectionItem =>
    ({
      sourceTimestamp: ts,
      sourceUrlOrArtifact: "provider:test/options_chain",
      providerName: "test",
      data: {
        details: {
          contract_type: "call",
          ticker: "AAPL",
          strike_price: strike,
          expiration_date: "2026-12-18",
          implied_volatility: 0.3,
          open_interest: 1000,
        },
        last_quote: { bid: 5, ask: 5.5 },
      },
    }) as unknown as FinanceMarketCollectionItem;
  return [make(140), make(150), make(160)];
}

describe("pair candidate emission (③)", () => {
  it("runs the real diagnostic and emits a two-leg candidate through the tool", async () => {
    const directory = await storeDirectory();
    const out = await emitPairCandidate({
      directory,
      strategyId: "pair-arb",
      evidenceReceiptId: "ev-pair",
      invokeModel: emitYes,
      pair: {
        pairId: "AAA-BBB",
        instrumentA: "AAA",
        instrumentB: "BBB",
        relationshipRationale: "cointegrated basket",
        sourceRef: "test",
        construction: "fixed_spread",
        hedgeRatio: 1,
        lookbackWindow: 30,
        observations: pairObservations(),
      },
    });
    expect(out.emitted).toBe(true);
    expect(out.diagnostic?.latestObservationZScore).toBeGreaterThan(2);
    const read = await readFinancePortfolioCandidateLedger(directory);
    expect(read.candidates).toHaveLength(1);
    expect(read.candidates[0].strategyId).toBe("pair-arb");
    expect(read.candidates[0].basis).toBe("price_strategy");
    const legs = read.candidates[0].targets.map((t) => t.instrument).toSorted();
    expect(legs).toEqual(["AAA", "BBB"]);
    const a = read.candidates[0].targets.find((t) => t.instrument === "AAA")!;
    const b = read.candidates[0].targets.find((t) => t.instrument === "BBB")!;
    expect(a.stance).toBe("accumulate");
    expect(b.stance).toBe("reduce");
  });

  it("refuses to emit when no model invoker is supplied", async () => {
    const directory = await storeDirectory();
    const out = await emitPairCandidate({
      directory,
      strategyId: "pair-arb",
      evidenceReceiptId: "ev-pair",
      pair: {
        pairId: "AAA-BBB",
        instrumentA: "AAA",
        instrumentB: "BBB",
        relationshipRationale: "cointegrated basket",
        sourceRef: "test",
        construction: "fixed_spread",
        hedgeRatio: 1,
        lookbackWindow: 30,
        observations: pairObservations(),
      },
    });
    expect(out.emitted).toBe(false);
    expect(String(out.reason)).toMatch(/no model/i);
  });

  it("does not emit when the model declines", async () => {
    const directory = await storeDirectory();
    const out = await emitPairCandidate({
      directory,
      strategyId: "pair-arb",
      evidenceReceiptId: "ev-pair",
      invokeModel: emitNo,
      pair: {
        pairId: "AAA-BBB",
        instrumentA: "AAA",
        instrumentB: "BBB",
        relationshipRationale: "cointegrated basket",
        sourceRef: "test",
        construction: "fixed_spread",
        hedgeRatio: 1,
        lookbackWindow: 30,
        observations: pairObservations(),
      },
    });
    expect(out.emitted).toBe(false);
  });
});

describe("options candidate emission (④)", () => {
  it("runs the real chain summary and emits an OCC-symbol candidate (19 chars)", async () => {
    const directory = await storeDirectory();
    const out = await emitOptionsCandidate({
      directory,
      strategyId: "options-gamma",
      evidenceReceiptId: "ev-opt",
      invokeModel: emitYes,
      rows: optionRows(),
      options: {
        asOf: "2026-12-01T00:00:00.000Z",
        underlyingSpot: 150,
        underlyingSpotAt: "2026-12-01T00:00:00.000Z",
      },
    });
    expect(out.emitted).toBe(true);
    expect(out.summary?.status).toBe("usable");
    const read = await readFinancePortfolioCandidateLedger(directory);
    expect(read.candidates).toHaveLength(1);
    expect(read.candidates[0].targets[0].instrument).toBe("AAPL261218C00150000");
  });

  it("refuses an emit decision whose only target had an illegal stance", async () => {
    const directory = await storeDirectory();
    const out = await emitOptionsCandidate({
      directory,
      strategyId: "options-gamma",
      evidenceReceiptId: "ev-opt",
      invokeModel: async () =>
        JSON.stringify({
          emit: true,
          targets: [{ instrument: "AAPL261218C00150000", weight: 0.3, stance: "buy" }],
          rationale: "wrong vocabulary",
        }),
      rows: optionRows(),
      options: {
        asOf: "2026-12-01T00:00:00.000Z",
        underlyingSpot: 150,
        underlyingSpotAt: "2026-12-01T00:00:00.000Z",
      },
    });
    expect(out.emitted).toBe(false);
    expect(String(out.reason)).toMatch(/no valid target/i);
    const read = await readFinancePortfolioCandidateLedger(directory);
    expect(read.candidates).toHaveLength(0);
  });

  it("reports a ledger rejection instead of claiming an emission", async () => {
    const directory = await storeDirectory();
    const out = await emitOptionsCandidate({
      directory,
      strategyId: "options-gamma",
      evidenceReceiptId: "ev-opt",
      invokeModel: async () =>
        JSON.stringify({
          emit: true,
          targets: [{ instrument: "AAPL261218C00150000", weight: 1.5, stance: "accumulate" }],
          rationale: "oversized",
        }),
      rows: optionRows(),
      options: {
        asOf: "2026-12-01T00:00:00.000Z",
        underlyingSpot: 150,
        underlyingSpotAt: "2026-12-01T00:00:00.000Z",
      },
    });
    expect(out.emitted).toBe(false);
    expect(String(out.reason)).toMatch(/candidate ledger rejected/i);
    expect(out.toolResult?.ok).toBe(false);
  });

  it("gives the model the legal stance vocabulary, concrete contracts and the trend side", async () => {
    let prompt = "";
    const out = await emitOptionsCandidate({
      directory: await storeDirectory(),
      strategyId: "options-gamma",
      evidenceReceiptId: "ev-opt",
      invokeModel: async (input: string) => {
        prompt = input;
        return JSON.stringify({ emit: false, reason: "capture only" });
      },
      rows: optionRows(),
      options: {
        asOf: "2026-12-01T00:00:00.000Z",
        underlyingSpot: 150,
        underlyingSpotAt: "2026-12-01T00:00:00.000Z",
      },
      direction: { lookbackReturn: 0.05, side: "call" },
    });
    expect(out.emitted).toBe(false);
    expect(prompt).toContain('stance MUST be one of "accumulate" | "reduce" | "neutral"');
    expect(prompt).toContain("directional side is CALL");
    expect(prompt).toContain("AAPL");
  });

  it("refuses when the chain is insufficient (no eligible contracts)", async () => {
    const directory = await storeDirectory();
    const out = await emitOptionsCandidate({
      directory,
      strategyId: "options-gamma",
      evidenceReceiptId: "ev-opt",
      invokeModel: emitYes,
      rows: [],
      options: {
        asOf: "2026-12-01T00:00:00.000Z",
        underlyingSpot: 150,
        underlyingSpotAt: "2026-12-01T00:00:00.000Z",
      },
    });
    expect(out.emitted).toBe(false);
    expect(out.summary?.status).toBe("insufficient");
  });
});

describe("cross-asset candidate emission (⑤)", () => {
  it("emits a crypto spot candidate from a Deribit-derived snapshot", async () => {
    const directory = await storeDirectory();
    const out = await emitCrossAssetCandidate({
      directory,
      strategyId: "cross-asset",
      evidenceReceiptId: "ev-crypto",
      invokeModel: emitYes,
      snapshots: [{ instrument: "BTC", markPrice: 60_000, openInterest: 100 }],
    });
    expect(out.emitted).toBe(true);
    const read = await readFinancePortfolioCandidateLedger(directory);
    expect(read.candidates).toHaveLength(1);
    expect(read.candidates[0].targets[0].instrument).toBe("BTC");
  });

  it("refuses when no snapshots are supplied", async () => {
    const directory = await storeDirectory();
    const out = await emitCrossAssetCandidate({
      directory,
      strategyId: "cross-asset",
      evidenceReceiptId: "ev-crypto",
      invokeModel: emitYes,
      snapshots: [],
    });
    expect(out.emitted).toBe(false);
  });
});
