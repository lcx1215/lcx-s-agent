import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildFinanceResumptionBrief,
  FINANCE_RESUMPTION_BRIEF_SCHEMA_VERSION,
  isResumptionBriefDue,
  readFinanceResumptionBriefLatest,
  writeFinanceResumptionBrief,
  type FinanceResumptionBrief,
} from "./finance-resumption-brief.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "lcx-resumption-test-"));
}

function freshBrief(
  directory: string,
  trigger: "startup" | "gap" | "forced",
): FinanceResumptionBrief {
  return {
    schemaVersion: FINANCE_RESUMPTION_BRIEF_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    directory,
    boundary: "read_only_observation_no_authority",
    trigger,
    absence: {
      detectedAt: new Date().toISOString(),
      estimatedStartAt: new Date().toISOString(),
      durationMs: 0,
      trigger,
      basis: "unknown",
    },
    holdings: { positionCount: 0, positions: [], instrumentsWithoutMark: [] },
    marketState: { perInstrument: [] },
    eventsDuringAbsence: { intradayDecisions: [], dailyRuns: [], dailyDecisions: [] },
    freshness: { stalenessFlags: [] },
    openQuestions: [],
  };
}

describe("finance-resumption-brief persistence", () => {
  let directory: string;
  beforeEach(() => {
    directory = makeTempDir();
  });
  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("round-trips a written brief through the latest pointer", () => {
    const brief = freshBrief(directory, "forced");
    const { jsonPath, markdownPath, latestPath } = writeFinanceResumptionBrief(directory, brief);
    expect(fs.existsSync(jsonPath)).toBe(true);
    expect(fs.existsSync(markdownPath)).toBe(true);
    expect(fs.existsSync(latestPath)).toBe(true);

    const latest = readFinanceResumptionBriefLatest(directory);
    expect(latest).not.toBeNull();
    expect(latest?.schemaVersion).toBe(FINANCE_RESUMPTION_BRIEF_SCHEMA_VERSION);
    expect(latest?.generatedAt).toBe(brief.generatedAt);

    const markdown = fs.readFileSync(markdownPath, "utf8");
    expect(markdown).toContain("Resumption brief");
    expect(markdown).toContain("read-only observation");
  });
});

describe("finance-resumption-brief due detection", () => {
  let directory: string;
  beforeEach(() => {
    directory = makeTempDir();
  });
  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("is due when no brief exists", () => {
    expect(
      isResumptionBriefDue({ directory, now: new Date().toISOString(), sessionDate: "2026-10-23" }),
    ).toBe(true);
  });

  it("is not due for a recent brief on the same session", () => {
    const now = new Date().toISOString();
    writeFinanceResumptionBrief(directory, freshBrief(directory, "forced"));
    expect(isResumptionBriefDue({ directory, now, sessionDate: "2026-10-23" })).toBe(false);
  });

  it("is due when the last brief is older than the gap window", () => {
    const old = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
    writeFinanceResumptionBrief(directory, {
      ...freshBrief(directory, "forced"),
      generatedAt: old,
      absence: {
        detectedAt: old,
        estimatedStartAt: old,
        durationMs: 0,
        trigger: "forced",
        basis: "unknown",
      },
    });
    expect(
      isResumptionBriefDue({ directory, now: new Date().toISOString(), sessionDate: "2026-10-23" }),
    ).toBe(true);
  });

  it("is due when a new session date has started", () => {
    writeFinanceResumptionBrief(directory, freshBrief(directory, "forced"));
    expect(
      isResumptionBriefDue({ directory, now: new Date().toISOString(), sessionDate: "2026-10-24" }),
    ).toBe(true);
  });
});

describe("finance-resumption-brief build resilience", () => {
  let directory: string;
  beforeEach(() => {
    directory = makeTempDir();
  });
  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("builds a valid brief from an empty state dir without throwing", async () => {
    const brief = await buildFinanceResumptionBrief({
      directory,
      signal: new AbortController().signal,
      trigger: "startup",
    });
    expect(brief.schemaVersion).toBe(FINANCE_RESUMPTION_BRIEF_SCHEMA_VERSION);
    expect(brief.boundary).toBe("read_only_observation_no_authority");
    expect(brief.holdings.positionCount).toBe(0);
    expect(brief.absence.basis).toBe("unknown");
    // Missing ledgers degrade to open questions, never a thrown error.
    expect(Array.isArray(brief.openQuestions)).toBe(true);
    // The build is pure; the write step persists it and refreshes the latest pointer.
    writeFinanceResumptionBrief(directory, brief);
    expect(readFinanceResumptionBriefLatest(directory)?.generatedAt).toBe(brief.generatedAt);
  });
});
