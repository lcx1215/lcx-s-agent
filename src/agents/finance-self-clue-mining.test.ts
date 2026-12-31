import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSelfClues,
  FINANCE_SELF_CLUES_SCHEMA,
  mineSelfClues,
  readSelfClues,
  writeSelfClues,
} from "./finance-self-clue-mining.js";
import { composeResearchAskWithOpenQuestions } from "./finance-thinking-cycle.js";

describe("finance-self-clue-mining", () => {
  const dirs: string[] = [];
  const makeDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-self-clues-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits falsifiable clues only for material enough samples, never directives", () => {
    const scored = Array.from({ length: 20 }, (_, index) => ({
      instrument: "QQQ",
      asOf: `2026-12-${String(index + 1).padStart(2, "0")}T22:00:00.000Z`,
      outcome: index === 0 ? 1 : 0,
      excessMovePct: -2.2 + (index % 3) * 0.2,
    }));
    scored.push(
      { instrument: "TINY", asOf: "2026-12-01T22:00:00.000Z", outcome: 1, excessMovePct: 9 },
      { instrument: "TINY", asOf: "2026-12-02T22:00:00.000Z", outcome: 0, excessMovePct: -9 },
    );
    const result = mineSelfClues({
      scored,
      journal: [{ status: "filled" }, { status: "refused" }],
      asOf: "2026-12-31T00:00:00.000Z",
      horizonDays: 1,
    });
    expect(result.schemaVersion).toBe(FINANCE_SELF_CLUES_SCHEMA);
    expect(result.executionAuthority).toBe("none");
    expect(result.journalContext).toEqual({ filled: 1, refused: 1 });
    expect(result.multipleTesting.method).toBe("benjamini_hochberg");
    expect(result.multipleTesting.instrumentsTested).toBe(1);
    expect(result.validation.method).toBe("non_overlapping_horizon_holdout");
    expect(result.independentBlocks).toBe(20);
    expect(result.clues).toHaveLength(1);
    expect(result.clues[0].id).toBe("self:QQQ");
    expect(result.clues[0].evidenceSha256).toMatch(/^[a-f\d]{64}$/);
    expect(result.clues[0].label).toContain("n=14 blocks");
    expect(result.clues[0].holdout.agrees).toBe(true);
    expect(result.clues[0].falsifier).toContain("no predictive edge");
    expect(result.clues[0].nextCheck).toContain("lcx-backtest-lab");
  });

  it("reads the artifact with a freshness boundary and rejects malformed shapes", () => {
    const dir = makeDir();
    fs.writeFileSync(
      path.join(dir, "research-scored.jsonl"),
      `${JSON.stringify({ instrument: "EEM", asOf: "2026-12-01T00:00:00.000Z", outcome: 1, excessMovePct: 2 })}\n`,
    );
    const clues = buildSelfClues(dir, new Date("2026-12-31T00:00:00.000Z"));
    writeSelfClues(dir, clues);
    expect(readSelfClues({ directory: dir, at: "2026-12-31T01:00:00.000Z" })?.clues).toEqual([]);
    expect(readSelfClues({ directory: dir, at: "2027-01-05T00:00:00.000Z" })?.note).toContain(
      "freshness window",
    );
    fs.writeFileSync(path.join(dir, "finance-self-clues-latest.json"), '{"schemaVersion":"bad"}\n');
    expect(readSelfClues({ directory: dir, at: "2026-12-31T01:00:00.000Z" })).toBeUndefined();
  });

  it("applies BH-FDR across the whole eligible instrument family", () => {
    const scored = Array.from({ length: 20 }, (_, index) => [
      {
        instrument: "STRONG",
        asOf: `2026-11-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
        outcome: 1,
        excessMovePct: 3.5 + (index % 3) * 0.2,
      },
      {
        instrument: "WEAK",
        asOf: `2026-11-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
        outcome: 1,
        excessMovePct: index % 2 === 0 ? 0.15 : -0.15,
      },
    ]).flat();
    const result = mineSelfClues({
      scored,
      journal: [],
      asOf: "2026-12-31T00:00:00.000Z",
      horizonDays: 1,
    });
    expect(result.multipleTesting.instrumentsTested).toBe(2);
    expect(result.clues.map((clue) => clue.id)).toEqual(["self:STRONG"]);
    expect(result.clues[0].evidence.join(" ")).toContain("BH-FDR q=");
  });

  it("rejects an in-sample skew that reverses on the untouched chronological holdout", () => {
    const scored = Array.from({ length: 20 }, (_, index) => ({
      instrument: "TLT",
      asOf: `2026-12-${String(index + 1).padStart(2, "0")}T22:00:00.000Z`,
      outcome: index < 14 ? 0 : 1,
      excessMovePct: (index < 14 ? 3.0 : -2.0) + (index % 3) * 0.2,
    }));
    const result = mineSelfClues({
      scored,
      journal: [],
      asOf: "2026-12-31T00:00:00.000Z",
      horizonDays: 1,
    });
    expect(result.multipleTesting.adjustedSignificant).toBe(1);
    expect(result.validation.holdoutSurvivors).toBe(0);
    expect(result.clues).toEqual([]);
  });

  it("refuses inference when overlapping rows collapse to too few independent horizon blocks", () => {
    const scored = Array.from({ length: 40 }, (_, index) => ({
      instrument: "QQQ",
      asOf: `2026-12-${String((index % 20) + 1).padStart(2, "0")}T22:00:00.000Z`,
      outcome: 1,
      excessMovePct: 4.0 + (index % 3) * 0.1,
    }));
    // 20 overlapping daily snapshots of one 30-day horizon = 1 independent block.
    const result = mineSelfClues({ scored, journal: [], asOf: "2026-12-31T00:00:00.000Z" });
    expect(result.sampleSize).toBe(40);
    expect(result.independentBlocks).toBe(1);
    expect(result.validation.reason).toBe("insufficient_independent_blocks");
    expect(result.clues).toEqual([]);
  });

  it("injects own-trade open questions into the research ask without changing the no-clue path", () => {
    const ask = "Study the market.\n{{OPEN_QUESTIONS}}\nStay objective.";
    const without = composeResearchAskWithOpenQuestions({ ask, opportunities: [] });
    expect(without.ask).toContain("none: the last overnight scan");
    const withClues = composeResearchAskWithOpenQuestions({
      ask,
      opportunities: [],
      selfClues: [{ label: "QQQ skew", falsifier: "regime shift" }],
    });
    expect(withClues.used).toBe(1);
    expect(withClues.ask).toContain("- [own-trade] QQQ skew. Falsifier: regime shift");
  });
});
