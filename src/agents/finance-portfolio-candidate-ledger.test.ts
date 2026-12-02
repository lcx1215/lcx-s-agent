import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  appendFinancePortfolioCandidate,
  readFinancePortfolioCandidateLedger,
  type FinancePortfolioCandidateBody,
} from "./finance-portfolio-candidate-ledger.js";

const directories: string[] = [];

async function storeDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "portfolio-candidate-ledger-"));
  directories.push(directory);
  return directory;
}

afterAll(async () => {
  await Promise.all(
    directories.map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

const PAST = "2026-09-17T00:00:00Z";
const LATER = "2026-09-17T12:00:00Z";

function candidateBody(
  overrides: Partial<FinancePortfolioCandidateBody> = {},
): FinancePortfolioCandidateBody {
  return {
    kind: "candidate",
    observedAt: PAST,
    validUntil: "2026-09-18T00:00:00Z",
    rationale: "test emission",
    candidate: {
      strategyId: "pair-arb",
      basis: "price_strategy",
      evidenceReceiptId: "ev-1",
      targets: [{ instrument: "AAPL", weight: 0.5, stance: "accumulate" }],
    },
    ...overrides,
  };
}

describe("finance_portfolio_candidate_ledger", () => {
  it("appends a candidate and reads it back as the current emission", async () => {
    const directory = await storeDirectory();
    const append = await appendFinancePortfolioCandidate(directory, candidateBody());
    expect(append.appended).toBe(true);
    expect(append.record.body.candidate.strategyId).toBe("pair-arb");
    const read = await readFinancePortfolioCandidateLedger(directory, { asOf: LATER });
    expect(read.candidates).toHaveLength(1);
    expect(read.candidates[0].strategyId).toBe("pair-arb");
    expect(read.candidates[0].targets[0].instrument).toBe("AAPL");
    expect(read.recordCount).toBe(1);
    expect(read.headRef).toBe(append.record.ref);
  });

  it("is idempotent for an identical emission", async () => {
    const directory = await storeDirectory();
    const first = await appendFinancePortfolioCandidate(directory, candidateBody());
    const second = await appendFinancePortfolioCandidate(directory, candidateBody());
    expect(second.appended).toBe(false);
    expect(second.record.ref).toBe(first.record.ref);
    expect(second.recordCount).toBe(1);
  });

  it("keeps the latest non-expired emission per strategy id", async () => {
    const directory = await storeDirectory();
    await appendFinancePortfolioCandidate(directory, candidateBody({ observedAt: PAST }));
    const newer = await appendFinancePortfolioCandidate(
      directory,
      candidateBody({
        observedAt: LATER,
        candidate: {
          strategyId: "pair-arb",
          basis: "price_strategy",
          evidenceReceiptId: "ev-2",
          targets: [{ instrument: "MSFT", weight: 0.3, stance: "reduce" }],
        },
      }),
    );
    expect(newer.appended).toBe(true);
    const read = await readFinancePortfolioCandidateLedger(directory, {
      asOf: "2026-09-17T20:00:00Z",
    });
    expect(read.candidates).toHaveLength(1);
    expect(read.candidates[0].targets[0].instrument).toBe("MSFT");
  });

  it("drops expired emissions as of asOf", async () => {
    const directory = await storeDirectory();
    await appendFinancePortfolioCandidate(
      directory,
      candidateBody({ validUntil: "2026-09-17T06:00:00Z" }),
    );
    const read = await readFinancePortfolioCandidateLedger(directory, {
      asOf: "2026-09-18T00:00:00Z",
    });
    expect(read.candidates).toHaveLength(0);
    expect(read.recordCount).toBe(1);
  });

  it("returns empty when no database is present", async () => {
    const directory = await storeDirectory();
    const read = await readFinancePortfolioCandidateLedger(directory, { asOf: LATER });
    expect(read.candidates).toHaveLength(0);
    expect(read.databasePresent).toBe(false);
  });
});
