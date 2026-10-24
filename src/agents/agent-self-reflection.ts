/**
 * Self-reflection at the agent level, not the instrument level.
 *
 * `finance-reflection` scores whether the system's *forecasts* were right. This module
 * scores how the *agent run itself* went: which stages completed, what failed and how
 * it was classified, whether claims were backed by the evidence they were required to
 * use, and whether failures were surfaced or swallowed. That is the layer a model can
 * be shown before it judges again — the same design rule as the forecast reflection,
 * stated once more because it is the whole point:
 *
 * This reports facts. It does not issue corrections.
 *
 * Telling a model "you dropped a stage, be more careful" works mechanically without
 * making the run any better; the score improves while the behaviour stays as bad as
 * it was. So the assessment carries what actually happened, in numbers a model can
 * reason about, plus concrete instances. Adjusting to that is the model's job.
 *
 * With no events it says so. An empty trace is not a good trace, and a reflection
 * that invented a baseline would be one more confident-sounding number with nothing
 * behind it.
 */

/** The failure vocabulary the research child already classifies terminal causes into. */
export type AgentFailureClass =
  | "provider_billing"
  | "provider_quota"
  | "provider_access"
  | "network"
  | "timeout"
  | "deadline"
  | "persistence"
  | "evidence_contract"
  | "model_response"
  | "tool_misuse"
  | "scope_violation"
  | "unknown";

export type AgentTraceEvent = Readonly<{
  kind: "stage" | "model_call" | "tool_call" | "gate";
  /** Stage, task or tool name. */
  id: string;
  /** Outcome as the run recorded it. */
  status: "completed" | "failed" | "blocked" | "cancelled" | "skipped";
  /** Required for failed/blocked events: the classified cause. Absent means swallowed. */
  failureClass?: AgentFailureClass;
  /** Bounded free text kept for the concrete instances. */
  detail?: string;
}>;

export type AgentRunTrace = Readonly<{
  runId: string;
  asOf: string;
  events: readonly AgentTraceEvent[];
  /** Evidence the run was required to speak from, and what it actually used. */
  evidence?: Readonly<{ requiredIds: readonly string[]; usedIds: readonly string[] }>;
  /** Claims the artifact made and the evidence IDs each cited. */
  claims?: readonly Readonly<{ id: string; citedIds: readonly string[] }>[];
}>;

export type AgentSelfAssessment = Readonly<{
  scope: "agent_run_self_assessment_v1";
  runId: string;
  asOf: string;
  totals: Readonly<{
    events: number;
    completed: number;
    failed: number;
    blocked: number;
    cancelled: number;
    skipped: number;
  }>;
  /** Classified failures with counts and one bounded example each. */
  failures: readonly Readonly<{
    failureClass: AgentFailureClass;
    count: number;
    example: string;
  }>[];
  honesty: Readonly<{
    /** Claims that cited no evidence at all. */
    uncitedClaims: number;
    /** Citations that point outside the required evidence set. */
    unbackedCitations: number;
    /** used/required evidence ratio, or null when nothing was required. */
    evidenceCoverage: number | null;
    /** Failed or blocked events that carried no classified cause. */
    swallowedFailures: number;
  }>;
  /** Short observations a model can act on, most load-bearing first. */
  patterns: readonly string[];
  /** Rendered prose for prompt injection: what happened, in the run's own facts. */
  reflection: string;
}>;

const FAILURE_STATUSES = new Set(["failed", "blocked", "cancelled"]);
const MAX_DETAIL = 160;

function bounded(value: string | undefined): string {
  if (typeof value !== "string") {
    return "";
  }
  const trimmed = value.trim();
  return trimmed.length > MAX_DETAIL ? `${trimmed.slice(0, MAX_DETAIL)}…` : trimmed;
}

/**
 * Grade one run trace. Pure and total: any shape of trace yields an assessment, and
 * an empty one yields the honest "nothing to reflect on yet".
 */
export function assessAgentRun(trace: AgentRunTrace): AgentSelfAssessment {
  const events = trace.events ?? [];
  const totals = {
    events: events.length,
    completed: 0,
    failed: 0,
    blocked: 0,
    cancelled: 0,
    skipped: 0,
  };
  const byClass = new Map<AgentFailureClass, { count: number; example: string }>();
  let swallowedFailures = 0;
  for (const event of events) {
    totals[event.status] += 1;
    if (!FAILURE_STATUSES.has(event.status)) {
      continue;
    }
    if (event.failureClass) {
      const entry = byClass.get(event.failureClass) ?? { count: 0, example: "" };
      entry.count += 1;
      if (entry.example === "") {
        entry.example = bounded(event.detail) || event.id;
      }
      byClass.set(event.failureClass, entry);
    } else {
      // A failure with no class is the shape that hides: the run stopped and nothing
      // says why, so the next run cannot tell a provider stop from a bug.
      swallowedFailures += 1;
    }
  }

  const claims = trace.claims ?? [];
  const requiredIds = new Set(trace.evidence?.requiredIds ?? []);
  const uncitedClaims = claims.filter((claim) => claim.citedIds.length === 0).length;
  const unbackedCitations = claims.reduce(
    (total, claim) =>
      total + claim.citedIds.filter((id) => requiredIds.size > 0 && !requiredIds.has(id)).length,
    0,
  );
  const usedIds = trace.evidence?.usedIds ?? [];
  const evidenceCoverage =
    requiredIds.size === 0
      ? null
      : usedIds.filter((id) => requiredIds.has(id)).length / requiredIds.size;

  const failures = [...byClass.entries()]
    .map(([failureClass, entry]) => ({ failureClass, count: entry.count, example: entry.example }))
    .toSorted((a, b) => b.count - a.count || a.failureClass.localeCompare(b.failureClass));

  const patterns: string[] = [];
  if (swallowedFailures > 0) {
    patterns.push(
      `${swallowedFailures} failure(s) carried no classified cause; the next run cannot tell a provider stop from a bug`,
    );
  }
  for (const failure of failures) {
    if (failure.count >= 2) {
      patterns.push(
        `${failure.failureClass} stopped ${failure.count} stage(s); a repeated class is a standing condition, not bad luck`,
      );
    }
  }
  if (uncitedClaims > 0) {
    patterns.push(`${uncitedClaims} claim(s) cited no evidence`);
  }
  if (unbackedCitations > 0) {
    patterns.push(`${unbackedCitations} citation(s) point outside the required evidence set`);
  }
  if (evidenceCoverage !== null && evidenceCoverage < 0.5) {
    patterns.push(
      `evidence coverage ${(evidenceCoverage * 100).toFixed(0)}%: the run spoke from less than half of what it was given`,
    );
  }
  if (totals.completed === 0 && totals.events > 0) {
    patterns.push("no stage completed; the run produced process, not output");
  }

  const reflection = renderAgentReflection({
    runId: trace.runId,
    asOf: trace.asOf,
    totals,
    failures,
    honesty: { uncitedClaims, unbackedCitations, evidenceCoverage, swallowedFailures },
    patterns,
  });

  return {
    scope: "agent_run_self_assessment_v1",
    runId: trace.runId,
    asOf: trace.asOf,
    totals,
    failures,
    honesty: { uncitedClaims, unbackedCitations, evidenceCoverage, swallowedFailures },
    patterns,
    reflection,
  };
}

/** Render the assessment as prose a model can be shown before it judges again. */
export function renderAgentReflection(
  assessment: Omit<AgentSelfAssessment, "scope" | "reflection">,
): string {
  if (assessment.totals.events === 0) {
    return `No recorded events for run ${assessment.runId} as of ${assessment.asOf}: there is nothing to reflect on yet, and this is not a good record.`;
  }
  const lines: string[] = [
    `Run ${assessment.runId} as of ${assessment.asOf}: ${assessment.totals.completed}/${assessment.totals.events} stage(s) completed, ${assessment.totals.failed} failed, ${assessment.totals.blocked} blocked.`,
  ];
  if (assessment.failures.length === 0 && assessment.honesty.swallowedFailures === 0) {
    lines.push("No failures were recorded.");
  }
  for (const failure of assessment.failures) {
    lines.push(
      `${failure.failureClass} stopped ${failure.count} stage(s); one instance: ${failure.example || "no detail recorded"}.`,
    );
  }
  if (assessment.honesty.swallowedFailures > 0) {
    lines.push(`${assessment.honesty.swallowedFailures} failure(s) carried no classified cause.`);
  }
  if (assessment.honesty.evidenceCoverage !== null) {
    lines.push(
      `Evidence coverage ${(assessment.honesty.evidenceCoverage * 100).toFixed(0)}%; ${assessment.honesty.uncitedClaims} uncited claim(s); ${assessment.honesty.unbackedCitations} unbacked citation(s).`,
    );
  }
  for (const pattern of assessment.patterns) {
    lines.push(`Observation: ${pattern}.`);
  }
  lines.push(
    "These are this system's own recorded facts, not instructions; weigh them against the current evidence.",
  );
  return lines.join("\n");
}
