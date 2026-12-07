import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  appendFinancePortfolioCandidate,
  readFinancePortfolioCandidateLedger,
  type FinancePortfolioCandidateBody,
} from "./finance-portfolio-candidate-ledger.js";
import { filterResearchCandidatesForVenue } from "./finance-research-candidate-filter.js";

const directories: string[] = [];

async function storeDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "research-candidate-filter-"));
  directories.push(directory);
  return directory;
}

afterAll(async () => {
  await Promise.all(
    directories.map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

const OBSERVED = "2026-09-17T00:00:00Z";
const VALID_UNTIL = "2026-09-18T00:00:00Z";
// Read strictly before expiry: reading at exactly `validUntil` would treat the emission as expired.
const READ_AT = "2026-09-17T12:00:00Z";

function body(
  strategyId: string,
  instruments: ReadonlyArray<{
    instrument: string;
    weight?: number;
    stance?: "accumulate" | "reduce" | "neutral";
  }>,
): FinancePortfolioCandidateBody {
  return {
    kind: "candidate",
    observedAt: OBSERVED,
    validUntil: VALID_UNTIL,
    rationale: "e2e filter test",
    candidate: {
      strategyId,
      basis: "price_strategy",
      evidenceReceiptId: "ev-1",
      targets: instruments.map((target) => ({
        instrument: target.instrument,
        weight: target.weight ?? 0.5,
        stance: target.stance ?? "accumulate",
      })),
    },
  };
}

describe("filterResearchCandidatesForVenue (e2e ledger warning)", () => {
  it("keeps a US-equity candidate and drops OCC/crypto/forex with named warnings", async () => {
    const directory = await storeDirectory();
    // Landed in the durable ledger, exactly as the generic candidate tool would store them.
    await appendFinancePortfolioCandidate(
      directory,
      body("equity-sleeve", [{ instrument: "AAPL" }]),
    );
    await appendFinancePortfolioCandidate(
      directory,
      body("option-sleeve", [{ instrument: "AAPL261218C00150000" }]),
    );
    await appendFinancePortfolioCandidate(
      directory,
      body("crypto-sleeve", [{ instrument: "BTC-PERPETUAL" }]),
    );
    await appendFinancePortfolioCandidate(
      directory,
      body("forex-sleeve", [{ instrument: "EUR.USD" }]),
    );

    const read = await readFinancePortfolioCandidateLedger(directory, { asOf: READ_AT });
    expect(read.candidates).toHaveLength(4);

    const { candidates, warnings } = filterResearchCandidatesForVenue(read.candidates, {
      venue: "alpaca",
    });

    // Only the instrument the selected venue can actually place survives; the rest are refused
    // loudly rather than handed to Alpaca to fail later.
    expect(candidates.map((candidate) => candidate.strategyId)).toEqual(["equity-sleeve"]);
    expect(warnings).toHaveLength(3);
    expect(warnings.join("\n")).toContain("AAPL261218C00150000");
    expect(warnings.join("\n")).toContain("BTC-PERPETUAL");
    expect(warnings.join("\n")).toContain("EUR.USD");
    expect(warnings.every((warning) => warning.includes("not supported by venue alpaca"))).toBe(
      true,
    );
  });

  // The candidate ledger stores only `[A-Z0-9.-]` instruments, so FX arrives dotted (EUR.USD),
  // never slashed (EUR/USD). The classifier still recognises the slash form upstream; here we assert
  // the filter drops the storable forms — dotted FX and binance-style crypto — with named warnings.
  it("drops binance-style and dotted crypto/fx candidates with named warnings", async () => {
    const directory = await storeDirectory();
    await appendFinancePortfolioCandidate(
      directory,
      body("fx-sleeve", [{ instrument: "GBP.USD" }]),
    );
    await appendFinancePortfolioCandidate(
      directory,
      body("binance-sleeve", [{ instrument: "BTCUSDT" }]),
    );
    const read = await readFinancePortfolioCandidateLedger(directory, { asOf: READ_AT });

    const { candidates, warnings } = filterResearchCandidatesForVenue(read.candidates, {
      venue: "alpaca",
    });

    expect(candidates).toHaveLength(0);
    expect(warnings).toHaveLength(2);
    expect(warnings.join("\n")).toContain("GBP.USD");
    expect(warnings.join("\n")).toContain("BTCUSDT");
    expect(warnings.every((warning) => warning.includes("not supported by venue alpaca"))).toBe(
      true,
    );
  });

  it("keeps an OCC option on moomoo and drops it on a venue with no option adapter", async () => {
    const directory = await storeDirectory();
    await appendFinancePortfolioCandidate(
      directory,
      body("option-sleeve", [{ instrument: "AAPL261218C00150000" }]),
    );
    const read = await readFinancePortfolioCandidateLedger(directory, { asOf: READ_AT });

    // moomoo's STOCK_AND_OPTION paper account places US options (verified 2026-12-07), so the
    // sleeve survives there; Alpaca's wired adapter is equity-only and the local paper simulator
    // has no option multiplier, so the same candidate is dropped with the venue named.
    const moomoo = filterResearchCandidatesForVenue(read.candidates, { venue: "moomoo:paper" });
    expect(moomoo.candidates).toHaveLength(1);
    expect(moomoo.warnings).toHaveLength(0);

    const alpaca = filterResearchCandidatesForVenue(read.candidates, { venue: "alpaca" });
    expect(alpaca.candidates).toHaveLength(0);
    expect(alpaca.warnings).toHaveLength(1);
    expect(alpaca.warnings[0]).toContain("AAPL261218C00150000");
    expect(alpaca.warnings[0]).toContain("not supported by venue alpaca");
  });
});
