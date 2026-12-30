import { describe, expect, it } from "vitest";
import {
  buildAgentRunTraceFromCycleRecord,
  buildAgentRunTraceFromReceipt,
  classifyTraceReason,
} from "./agent-trace.js";

describe("agent trace extraction", () => {
  it("classifies provider conditions and refuses to guess the rest", () => {
    expect(classifyTraceReason("HTTP 402 payment required")).toBe("provider_billing");
    expect(classifyTraceReason("429 rate limit")).toBe("provider_quota");
    expect(classifyTraceReason("401 unauthorized")).toBe("provider_access");
    expect(classifyTraceReason("request timed out")).toBe("timeout");
    expect(classifyTraceReason("source evidence is timed_out")).toBe("timeout");
    expect(classifyTraceReason("fetch failed: ECONNRESET")).toBe("network");
    expect(classifyTraceReason("tool argument rejected")).toBe("tool_misuse");
    // A committee that merely reports missing lanes is not a classified failure.
    expect(classifyTraceReason("committee status=failed; missing=risk_check")).toBeUndefined();
    expect(classifyTraceReason(undefined)).toBeUndefined();
  });

  it("classifies a committee role failure from its recorded provider error", () => {
    const trace = buildAgentRunTraceFromReceipt({
      gates: [{ id: "committee", passed: false, reason: "committee status=failed" }],
      committee: {
        coverage: { missingLanes: ["research_draft", "risk_check"] },
        model: {
          roleStatuses: [
            { taskId: "data_cleaning", status: "completed" },
            {
              taskId: "research_draft",
              status: "failed",
              error: "model routing failed: provider_payment_required",
            },
          ],
        },
      },
    });
    const byId = new Map(trace.events.map((event) => [event.id, event]));
    expect(byId.get("research_draft")).toMatchObject({
      kind: "model_call",
      status: "failed",
      failureClass: "provider_billing",
    });
    // A lane with no recorded individual error stays unclassified, not borrowed.
    expect(byId.get("risk_check")?.failureClass).toBeUndefined();
  });

  it("extracts gates, missing lanes and failed jobs from a real receipt shape", () => {
    const trace = buildAgentRunTraceFromReceipt({
      gates: [
        { id: "source", passed: true, reason: "ready=3/20" },
        { id: "committee", passed: false, reason: "committee status=failed; missing=risk_check" },
        { id: "quality", passed: false, reason: "not_run:portfolio_plan_not_accepted" },
      ],
      committee: {
        coverage: {
          completedRoleCount: 1,
          totalRoleCount: 2,
          missingLanes: ["risk_check", "research_draft"],
        },
      },
      batch: {
        asOf: "2026-10-24T04:01:05.693Z",
        status: "partial",
        jobs: [
          { targetId: "us-equity-spy", status: "completed", apiCalls: [] },
          {
            targetId: "us-equity-tlt",
            status: "failed",
            apiCalls: [{ ok: false, error: "429 rate limit" }],
          },
          { targetId: "us-equity-iwm", status: "running", apiCalls: [] },
        ],
      },
      quality: {
        runId: "quality-run-1",
        attempts: [
          {
            attempt: 1,
            stages: [
              { taskId: "data_cleaning", status: "completed" },
              { taskId: "financial_extraction", status: "failed", error: "transport reset" },
            ],
          },
        ],
      },
    });
    expect(trace.runId).toBe("quality-run-1");
    expect(trace.asOf).toBe("2026-10-24T04:01:05.693Z");
    const byId = new Map(trace.events.map((event) => [event.id, event]));
    expect(byId.get("source")).toMatchObject({ kind: "gate", status: "completed" });
    expect(byId.get("committee")).toMatchObject({ kind: "gate", status: "failed" });
    // The gate reason names no provider condition, so it stays unclassified.
    expect(byId.get("committee")?.failureClass).toBeUndefined();
    // Missing lanes are failed model calls with no invented cause.
    expect(byId.get("risk_check")).toMatchObject({ kind: "model_call", status: "failed" });
    expect(byId.get("risk_check")?.failureClass).toBeUndefined();
    // A failed job with a 429 body is classified from its own api call.
    expect(byId.get("us-equity-tlt")).toMatchObject({
      kind: "tool_call",
      status: "failed",
      failureClass: "provider_quota",
    });
    // A still-running job is not an event yet.
    expect(byId.has("us-equity-iwm")).toBe(false);
    expect(byId.get("financial_extraction")).toMatchObject({
      kind: "stage",
      status: "failed",
      failureClass: "network",
    });
  });

  it("turns a failed run's compact failure block into a classified event", () => {
    const trace = buildAgentRunTraceFromReceipt({
      schemaVersion: "lcx_finance_research_operator_v1",
      status: "failed",
      failure: {
        reason: "research_run_failed",
        failureClass: "provider_billing",
        enteredStage: "committee",
        runId: "run-9",
      },
      gates: [],
    });
    expect(trace.runId).toBe("run-9");
    expect(trace.events).toEqual([
      {
        kind: "stage",
        id: "run",
        status: "failed",
        failureClass: "provider_billing",
        detail: "committee: research_run_failed",
      },
    ]);
  });

  it("identifies a real operator receipt by correlationId and classifies timed_out gates", () => {
    const trace = buildAgentRunTraceFromReceipt({
      schemaVersion: "lcx_finance_research_operator_v1",
      status: "needs_review",
      gates: [
        {
          id: "source",
          passed: false,
          reason: "research input coverage missing; source evidence is timed_out",
        },
      ],
      batch: {
        correlationId: "finance-research:a660d85c0b4425da",
        status: "timed_out",
      },
    });
    expect(trace.runId).toBe("finance-research:a660d85c0b4425da");
    expect(trace.events).toEqual([
      {
        kind: "gate",
        id: "source",
        status: "failed",
        failureClass: "timeout",
        detail: "research input coverage missing; source evidence is timed_out",
      },
    ]);
  });

  it("stays total for receipts of no recognisable shape", () => {
    expect(buildAgentRunTraceFromReceipt(undefined).events).toEqual([]);
    expect(buildAgentRunTraceFromReceipt({}).events).toEqual([]);
    expect(buildAgentRunTraceFromReceipt({ gates: "not-an-array" }).events).toEqual([]);
    const trace = buildAgentRunTraceFromReceipt({ gates: [{ id: "g", passed: false }] });
    expect(trace.events).toEqual([{ kind: "gate", id: "g", status: "failed" }]);
  });

  it("extracts a cycle record into a trace with its classified research failure", () => {
    const trace = buildAgentRunTraceFromCycleRecord({
      runId: "cycle-1",
      completedAt: "2026-10-23T21:44:10Z",
      mode: "night",
      status: "failed",
      researchFailure: { failureClass: "provider_billing", reason: "research_run_failed" },
      nightReview: { ok: false },
      researchPlanRefresh: { ok: false },
    });
    expect(trace.runId).toBe("cycle-1");
    expect(trace.events).toEqual([
      {
        kind: "stage",
        id: "night_cycle",
        status: "failed",
        failureClass: "provider_billing",
        detail: "research_run_failed",
      },
      { kind: "gate", id: "night_review", status: "failed" },
      { kind: "gate", id: "research_plan_refresh", status: "failed" },
    ]);
    expect(buildAgentRunTraceFromCycleRecord(undefined).events).toEqual([]);
  });
});
