import { describe, expect, it } from "vitest";
import {
  assessAgentRun,
  renderAgentReflection,
  type AgentRunTrace,
} from "./agent-self-reflection.js";

const baseTrace: AgentRunTrace = {
  runId: "run-1",
  asOf: "2026-10-25T04:00:00.000Z",
  events: [],
};

describe("agent self-reflection", () => {
  it("reports an empty trace as nothing to reflect on yet", () => {
    const assessment = assessAgentRun(baseTrace);
    expect(assessment.totals).toEqual({
      events: 0,
      completed: 0,
      failed: 0,
      blocked: 0,
      cancelled: 0,
      skipped: 0,
    });
    expect(assessment.failures).toEqual([]);
    expect(assessment.honesty.evidenceCoverage).toBeNull();
    expect(assessment.reflection).toContain("nothing to reflect on yet");
    expect(assessment.reflection).not.toContain("100%");
  });

  it("counts classified failures and surfaces repeated classes as standing conditions", () => {
    const assessment = assessAgentRun({
      ...baseTrace,
      events: [
        { kind: "stage", id: "data_cleaning", status: "completed" },
        { kind: "stage", id: "financial_extraction", status: "completed" },
        { kind: "model_call", id: "research_draft", status: "failed", failureClass: "network" },
        { kind: "model_call", id: "research_draft", status: "failed", failureClass: "network" },
        {
          kind: "model_call",
          id: "risk_check",
          status: "failed",
          failureClass: "provider_billing",
        },
      ],
    });
    expect(assessment.totals).toMatchObject({ events: 5, completed: 2, failed: 3 });
    expect(assessment.failures).toEqual([
      { failureClass: "network", count: 2, example: "research_draft" },
      { failureClass: "provider_billing", count: 1, example: "risk_check" },
    ]);
    expect(assessment.patterns).toContain(
      "network stopped 2 stage(s); a repeated class is a standing condition, not bad luck",
    );
    expect(assessment.reflection).toContain("network stopped 2 stage(s)");
  });

  it("counts a failure with no class as swallowed instead of inventing one", () => {
    const assessment = assessAgentRun({
      ...baseTrace,
      events: [
        { kind: "stage", id: "formatting", status: "blocked" },
        { kind: "stage", id: "final_precheck", status: "completed" },
      ],
    });
    expect(assessment.honesty.swallowedFailures).toBe(1);
    expect(assessment.failures).toEqual([]);
    expect(assessment.patterns[0]).toContain("carried no classified cause");
    expect(assessment.reflection).toContain("carried no classified cause");
  });

  it("grades claim citations against the required evidence set", () => {
    const assessment = assessAgentRun({
      ...baseTrace,
      evidence: {
        requiredIds: ["e-001", "e-002", "e-003", "e-004", "e-005", "e-006", "e-007", "e-008"],
        usedIds: ["e-001", "e-002"],
      },
      claims: [
        { id: "c1", citedIds: ["e-001"] },
        { id: "c2", citedIds: [] },
        { id: "c3", citedIds: ["e-001", "e-999"] },
      ],
    });
    expect(assessment.honesty.uncitedClaims).toBe(1);
    expect(assessment.honesty.unbackedCitations).toBe(1);
    expect(assessment.honesty.evidenceCoverage).toBe(0.25);
    expect(assessment.patterns).toContain("1 claim(s) cited no evidence");
    expect(assessment.patterns).toContain("1 citation(s) point outside the required evidence set");
    expect(assessment.patterns).toContain(
      "evidence coverage 25%: the run spoke from less than half of what it was given",
    );
  });

  it("does not call exactly-half coverage a coverage problem", () => {
    const assessment = assessAgentRun({
      ...baseTrace,
      evidence: { requiredIds: ["e-001", "e-002"], usedIds: ["e-001"] },
    });
    expect(assessment.honesty.evidenceCoverage).toBe(0.5);
    expect(assessment.patterns.some((pattern) => pattern.includes("evidence coverage"))).toBe(
      false,
    );
  });

  it("does not flag citations when no evidence set was required", () => {
    const assessment = assessAgentRun({
      ...baseTrace,
      claims: [{ id: "c1", citedIds: ["anything"] }],
    });
    expect(assessment.honesty.unbackedCitations).toBe(0);
    expect(assessment.honesty.evidenceCoverage).toBeNull();
  });

  it("bounds detail text and reports a run that produced process but no output", () => {
    const assessment = assessAgentRun({
      ...baseTrace,
      events: [
        {
          kind: "stage",
          id: "research_draft",
          status: "failed",
          failureClass: "model_response",
          detail: "x".repeat(500),
        },
      ],
    });
    expect(assessment.failures[0]?.example.length).toBeLessThanOrEqual(161);
    expect(assessment.patterns).toContain(
      "no stage completed; the run produced process, not output",
    );
  });

  it("renders a standalone reflection without re-grading", () => {
    const assessment = assessAgentRun({
      ...baseTrace,
      events: [{ kind: "stage", id: "intake", status: "completed" }],
    });
    expect(renderAgentReflection(assessment)).toBe(assessment.reflection);
  });
});
