import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  appendRetirement,
  findRetirement,
  parseRetirementEntry,
  readRetirements,
  type RetirementEntry,
} from "../../scripts/operator/lcx-retirement.js";

const entry: RetirementEntry = {
  retiredAt: "2026-10-22T16:40:00.000Z",
  kind: "branch",
  target: "codex/review-batch-01-20261020",
  reason: "superseded review batch; origin holds the identical tip",
  verification: "local tip sha equals origin/codex/review-batch-01-20261020 tip sha",
  result: "verified_preserved_elsewhere",
  evidence: "origin tip 16c7a30546",
};

describe("retirement ledger", () => {
  it("round-trips an entry and answers whether a target is retired", async () => {
    const directory = await mkdtemp(join(tmpdir(), "retirement-"));
    const ledger = join(directory, "ledger.jsonl");
    try {
      appendRetirement(entry, ledger);
      appendRetirement({ ...entry, target: "other" }, ledger);
      const all = readRetirements(ledger);
      expect(all).toHaveLength(2);
      expect(findRetirement("codex/review-batch-01-20261020", ledger)?.result).toBe(
        "verified_preserved_elsewhere",
      );
      expect(findRetirement("never-retired", ledger)).toBeNull();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects an entry without a proof", () => {
    // "Retired" without a verification is a claim, not a record; the ledger refuses it
    // rather than storing something a future reader cannot check.
    const { verification: _dropped, ...unproven } = entry;
    expect(parseRetirementEntry(unproven)).toBeNull();
  });

  it("rejects unknown kinds and results", () => {
    expect(parseRetirementEntry({ ...entry, kind: "vibes" })).toBeNull();
    expect(parseRetirementEntry({ ...entry, result: "probably_gone" })).toBeNull();
  });

  it("treats a malformed line as absent rather than throwing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "retirement-"));
    const ledger = join(directory, "ledger.jsonl");
    try {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(ledger, "not json\n", "utf8");
      expect(readRetirements(ledger)).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
