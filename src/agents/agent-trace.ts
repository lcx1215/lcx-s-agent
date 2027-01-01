/**
 * The trace is the common currency of the learning loop.
 *
 * One type, `AgentRunTrace`, is produced from three sources and consumed by two
 * consumers, so the loop has a single shape to reason about:
 *
 *   research receipt ─┐
 *   cycle record ─────┼─→ AgentRunTrace ─→ assessAgentRun (reflection)
 *   synthetic drill ──┘                └─→ eval graders (regression)
 *
 * The failure-class vocabulary is the one the research child already classifies
 * terminal causes into; a receipt that does not say why something stopped produces
 * an unclassified failure, which the reflection counts as swallowed rather than
 * guessing. Extraction is defensive throughout: a receipt of any shape yields a
 * trace, and a receipt of no recognisable shape yields an empty one.
 */

import type { AgentFailureClass, AgentRunTrace, AgentTraceEvent } from "./agent-self-reflection.js";

export type { AgentFailureClass, AgentRunTrace, AgentTraceEvent };

const MAX_EVENTS = 512;
const MAX_REASON = 160;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bounded(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  const trimmed = value.trim();
  return trimmed.length > MAX_REASON ? `${trimmed.slice(0, MAX_REASON)}…` : trimmed;
}

/**
 * Map a free-text reason onto the shared vocabulary, conservatively: anything that
 * does not name a provider condition stays unclassified, because a guessed class is
 * worse than an admitted gap — it makes a swallowed failure look understood.
 */
export function classifyTraceReason(reason: unknown): AgentFailureClass | undefined {
  const text = typeof reason === "string" ? reason : "";
  if (/\b402\b|payment[_ -]?required|billing|insufficient[_ -]?balance/i.test(text)) {
    return "provider_billing";
  }
  if (/\b429\b|rate[_ -]?limit|quota|budget[_ -]?exhausted/i.test(text)) {
    return "provider_quota";
  }
  if (/\b(?:401|403)\b|unauthori[sz]ed|forbidden/i.test(text)) {
    return "provider_access";
  }
  if (/timeout|timed[ _-]?out|etimedout|deadline exceeded/i.test(text)) {
    return "timeout";
  }
  if (
    /fetch failed|econnreset|econnrefused|enotfound|eai_again|socket hang up|transport/i.test(text)
  ) {
    return "network";
  }
  if (/tool|argument|schema/i.test(text)) {
    return "tool_misuse";
  }
  return undefined;
}

function gateEvent(gate: Record<string, unknown>): AgentTraceEvent {
  const id = typeof gate.id === "string" ? gate.id : "gate";
  const reason = bounded(gate.reason);
  if (gate.passed === true) {
    return { kind: "gate", id, status: "completed" };
  }
  return {
    kind: "gate",
    id,
    status: "failed",
    ...(classifyTraceReason(reason) ? { failureClass: classifyTraceReason(reason) } : {}),
    ...(reason ? { detail: reason } : {}),
  };
}

/**
 * Build a trace from a finance research run receipt (the artifact
 * `lcx-finance-research-run --json --write` leaves behind). Reads gates, committee
 * lane coverage, batch job outcomes and quality stages; ignores everything else.
 */
export function buildAgentRunTraceFromReceipt(receipt: unknown): AgentRunTrace {
  const events: AgentTraceEvent[] = [];
  let runId = "unknown";
  let asOf = "unknown";
  if (!isRecord(receipt)) {
    return { runId, asOf, events };
  }
  if (typeof receipt.runId === "string") {
    runId = receipt.runId;
  }
  // A failed run's compact receipt carries the classified failure directly; without
  // this the trace of exactly the runs that matter would be empty.
  const failure = isRecord(receipt.failure) ? receipt.failure : undefined;
  if (failure) {
    if (typeof failure.runId === "string") {
      runId = failure.runId;
    }
    const reason = bounded(failure.reason);
    events.push({
      kind: "stage",
      id: "run",
      status: "failed",
      ...(typeof failure.failureClass === "string"
        ? { failureClass: failure.failureClass as AgentFailureClass }
        : {}),
      ...(typeof failure.enteredStage === "string"
        ? { detail: `${failure.enteredStage}: ${reason}`.slice(0, MAX_REASON) }
        : reason
          ? { detail: reason }
          : {}),
    });
  }
  const quality = isRecord(receipt.quality) ? receipt.quality : undefined;
  if (quality && typeof quality.runId === "string") {
    runId = quality.runId;
  }
  const batch = isRecord(receipt.batch) ? receipt.batch : undefined;
  if (batch && typeof batch.asOf === "string") {
    asOf = batch.asOf;
  } else if (typeof receipt.asOf === "string") {
    asOf = receipt.asOf;
  } else if (isRecord(receipt.request) && typeof receipt.request.asOf === "string") {
    asOf = receipt.request.asOf;
  }
  // The operator receipt's correlationId is the only run identifier when the child did
  // not emit a top-level runId; without it every night's self-assessment records
  // runId="unknown" and cannot be joined back to the research run it graded.
  if (runId === "unknown" && batch && typeof batch.correlationId === "string") {
    runId = batch.correlationId;
  }
  for (const gate of Array.isArray(receipt.gates) ? receipt.gates : []) {
    if (isRecord(gate)) {
      events.push(gateEvent(gate));
    }
  }
  const committee = isRecord(receipt.committee) ? receipt.committee : undefined;
  const committeeModel = committee && isRecord(committee.model) ? committee.model : undefined;
  // The research child records the classified provider error in `committee.model.roleStatuses`
  // even when it has no top-level `failure` block (observed 2026-12-29: role error
  // "model routing failed: provider_payment_required"). Ignoring it made every nightly
  // self-assessment report swallowed failures and "cannot tell a provider stop from a bug".
  const roleErrors = new Map<string, { failureClass?: AgentFailureClass; detail?: string }>();
  for (const role of Array.isArray(committeeModel?.roleStatuses)
    ? committeeModel.roleStatuses
    : []) {
    if (!isRecord(role) || role.status !== "failed") {
      continue;
    }
    const reason = bounded(role.error);
    const classified = classifyTraceReason(reason);
    const info = {
      ...(classified ? { failureClass: classified } : {}),
      ...(reason ? { detail: reason } : {}),
    };
    const id =
      typeof role.taskId === "string"
        ? role.taskId
        : typeof role.role === "string"
          ? role.role
          : undefined;
    if (id !== undefined) {
      roleErrors.set(id, info);
      if (!events.some((event) => event.id === id)) {
        events.push({ kind: "model_call", id, status: "failed", ...info });
      }
    }
  }
  const coverage = committee && isRecord(committee.coverage) ? committee.coverage : undefined;
  if (coverage) {
    for (const lane of [
      ...(Array.isArray(coverage.missingLanes) ? coverage.missingLanes : []),
      ...(Array.isArray(coverage.missingRequiredLanes) ? coverage.missingRequiredLanes : []),
    ]) {
      if (typeof lane === "string" && !events.some((event) => event.id === lane)) {
        // An exact role error is evidence; a lane with no recorded error stays
        // unclassified rather than borrowing a cause from another lane.
        const info = roleErrors.get(lane);
        events.push({
          kind: "model_call",
          id: lane,
          status: "failed",
          ...(info?.failureClass ? { failureClass: info.failureClass } : {}),
          ...(info?.detail ? { detail: info.detail } : {}),
        });
      }
    }
  }
  if (batch) {
    for (const job of Array.isArray(batch.jobs) ? batch.jobs : []) {
      if (!isRecord(job) || typeof job.targetId !== "string") {
        continue;
      }
      const status = job.status;
      const eventStatus =
        status === "completed" || status === "succeeded"
          ? "completed"
          : status === "failed"
            ? "failed"
            : status === "blocked"
              ? "blocked"
              : undefined;
      if (eventStatus === undefined) {
        continue;
      }
      const apiCalls = Array.isArray(job.apiCalls) ? job.apiCalls : [];
      const failedCall = apiCalls.find(
        (call) => isRecord(call) && (call.ok === false || typeof call.error === "string"),
      );
      const reason = isRecord(failedCall) ? bounded(failedCall.error ?? failedCall.reason) : "";
      events.push({
        kind: "tool_call",
        id: job.targetId,
        status: eventStatus,
        ...(eventStatus !== "completed" && classifyTraceReason(reason)
          ? { failureClass: classifyTraceReason(reason) }
          : {}),
        ...(eventStatus !== "completed" && reason ? { detail: reason } : {}),
      });
    }
  }
  if (quality) {
    for (const attempt of Array.isArray(quality.attempts) ? quality.attempts : []) {
      if (!isRecord(attempt)) {
        continue;
      }
      for (const stage of Array.isArray(attempt.stages) ? attempt.stages : []) {
        if (!isRecord(stage) || typeof stage.taskId !== "string") {
          continue;
        }
        const status = stage.status;
        if (status !== "completed" && status !== "failed" && status !== "blocked") {
          continue;
        }
        const reason = bounded(stage.error);
        events.push({
          kind: "stage",
          id: stage.taskId,
          status,
          ...(status !== "completed" && classifyTraceReason(reason)
            ? { failureClass: classifyTraceReason(reason) }
            : {}),
          ...(status !== "completed" && reason ? { detail: reason } : {}),
        });
      }
    }
  }
  return { runId, asOf, events: events.slice(0, MAX_EVENTS) };
}

/** Build a trace from a scheduler cycle record (the `lastRun` shape). */
export function buildAgentRunTraceFromCycleRecord(record: unknown): AgentRunTrace {
  if (!isRecord(record)) {
    return { runId: "unknown", asOf: "unknown", events: [] };
  }
  const runId = typeof record.runId === "string" ? record.runId : "unknown";
  const asOf = typeof record.completedAt === "string" ? record.completedAt : "unknown";
  const events: AgentTraceEvent[] = [];
  const mode = typeof record.mode === "string" ? record.mode : "cycle";
  const status = record.status;
  if (status === "failed") {
    const failure = isRecord(record.researchFailure) ? record.researchFailure : undefined;
    const reason = bounded(failure?.reason);
    events.push({
      kind: "stage",
      id: `${mode}_cycle`,
      status: "failed",
      ...(typeof failure?.failureClass === "string"
        ? { failureClass: failure.failureClass as AgentFailureClass }
        : {}),
      ...(reason ? { detail: reason } : {}),
    });
  } else if (status === "succeeded" || status === "completed") {
    events.push({ kind: "stage", id: `${mode}_cycle`, status: "completed" });
  }
  const review = isRecord(record.nightReview) ? record.nightReview : undefined;
  if (review) {
    events.push(
      review.ok === true
        ? { kind: "gate", id: "night_review", status: "completed" }
        : { kind: "gate", id: "night_review", status: "failed" },
    );
  }
  const refresh = isRecord(record.researchPlanRefresh) ? record.researchPlanRefresh : undefined;
  if (refresh && refresh.ok === false) {
    events.push({ kind: "gate", id: "research_plan_refresh", status: "failed" });
  }
  return { runId, asOf, events };
}
