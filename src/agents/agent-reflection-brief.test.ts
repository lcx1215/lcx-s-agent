import { describe, expect, it } from "vitest";
import { buildAgentReflectionBrief } from "./agent-reflection-brief.js";
import type { AgentSelfAssessment } from "./agent-self-reflection.js";
import { buildFinanceConclusionPrompt } from "./finance-research-conclusion-prompt.js";

const empty: AgentSelfAssessment = {
  scope: "agent_run_self_assessment_v1",
  runId: "run-empty",
  asOf: "2026-10-25T00:00:00.000Z",
  totals: { events: 0, completed: 0, failed: 0, blocked: 0, cancelled: 0, skipped: 0 },
  failures: [],
  honesty: {
    swallowedFailures: 0,
    uncitedClaims: 0,
    unbackedCitations: 0,
    evidenceCoverage: null,
  },
  patterns: [],
  reflection: "nothing to reflect on yet",
};

const full: AgentSelfAssessment = {
  scope: "agent_run_self_assessment_v1",
  runId: "run-42",
  asOf: "2026-10-25T00:00:00.000Z",
  totals: { events: 10, completed: 6, failed: 3, blocked: 0, cancelled: 0, skipped: 1 },
  failures: [
    { failureClass: "provider_quota", count: 2, example: "research_draft" },
    { failureClass: "network", count: 1, example: "evidence_batch_extract_1" },
  ],
  honesty: {
    swallowedFailures: 1,
    uncitedClaims: 3,
    unbackedCitations: 2,
    evidenceCoverage: 0.4,
  },
  patterns: [
    "3 claim(s) cited no evidence",
    "evidence coverage 40%: the run spoke from less than half of what it was given",
    "2 citation(s) point outside the required evidence set",
    "a fourth pattern that should not fit the default budget",
  ],
  reflection: "long prose",
};

describe("agent reflection brief", () => {
  it("stays silent on a first run instead of inventing a baseline", () => {
    expect(buildAgentReflectionBrief(empty)).toEqual({ text: "", omitted: 0 });
  });

  it("reports counts, failure classes and honesty facts, and says it is not instructions", () => {
    const brief = buildAgentReflectionBrief(full);
    expect(brief.text).toContain(
      "Previous run run-42: 10 event(s), 6 completed, 3 failed, 1 skipped.",
    );
    expect(brief.text).toContain("provider_quota×2");
    expect(brief.text).toContain("Honesty: 1 failure(s) were recorded without a classified cause.");
    expect(brief.text).toContain("Honesty: 3 claim(s) cited no evidence.");
    expect(brief.text).toContain(
      "Honesty: 2 citation(s) pointed outside the evidence the run was given.",
    );
    expect(brief.text).toContain("Honesty: the run spoke from 40% of the evidence it was given.");
    expect(brief.text).toContain("Observed: 3 claim(s) cited no evidence.");
    expect(brief.text).toContain("not instructions");
    // A brief that told the model how much to move would be steering, not reporting.
    expect(brief.text).not.toMatch(/increase|decrease|lower your|raise your/i);
  });

  it("drops whole lines to fit the budget and says how many it dropped", () => {
    const brief = buildAgentReflectionBrief(full, { maxChars: 200 });
    expect(brief.text.length).toBeLessThanOrEqual(200);
    expect(brief.omitted).toBeGreaterThan(0);
    // Never a half sentence: every kept line ends with its full stop.
    for (const line of brief.text.split("\n")) {
      expect(line.endsWith(".")).toBe(true);
    }
  });

  it("reaches the conclusion prompt as a labelled, bounded block", () => {
    const brief = buildAgentReflectionBrief(full).text;
    const prompt = buildFinanceConclusionPrompt({
      instrument: "SPY",
      assetClass: "us_equity",
      availableSources: [{ sourceId: "fred-macro-series", description: "official levels" }],
      question: "where next",
      priorRunReflection: brief,
    });
    expect(prompt).toContain("How the previous run went (facts, not instructions):");
    expect(prompt).toContain("Previous run run-42");
    // The rules still follow the block, so the injection cannot displace them.
    expect(prompt.indexOf("How the previous run went")).toBeLessThan(
      prompt.indexOf("Rules the checker enforces"),
    );
    const without = buildFinanceConclusionPrompt({
      instrument: "SPY",
      assetClass: "us_equity",
      availableSources: [{ sourceId: "fred-macro-series", description: "official levels" }],
    });
    expect(without).not.toContain("How the previous run went");
  });
});
