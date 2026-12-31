/**
 * The twenty-four hour thinking cycle: which reasoning happens when, what it consumes,
 * and what it leaves for the next phase.
 *
 * The system already runs the phases; what it lacked was one place that says how they
 * hand off, and a check that the hand-off actually happened. Without that, every phase
 * can succeed on its own and the day still adds up to nothing — the overnight scan
 * writes candidates nobody reads, research writes theses the reviewer never sees, and
 * the night reflection describes a run that has already been forgotten.
 *
 * Two rules shape this file:
 *
 *  - **It reads artifacts, it does not judge them.** A step is `done` because its output
 *    exists and is from today, never because a log line said so.
 *  - **A missing hand-off is a gap, not a warning.** If the scan is newer than the
 *    research, the research did not consume it, and that is reported as a defect in the
 *    chain rather than as a note about freshness.
 */

import fs from "node:fs";
import path from "node:path";
import { FINANCE_TRADING_WEEKDAYS, financeEtClock } from "./finance-cycle-schedule.js";
import { financeResearchScoredPath, financeThesisLedgerPath } from "./finance-state-dir.js";
import { readLatestWorldOpportunities } from "./finance-world-opportunity-context.js";
import type { WorldOpportunity } from "./finance-world-opportunity.js";

export const FINANCE_THINKING_CYCLE_SCHEMA = "lcx_finance_thinking_cycle_v1";

export type FinanceThinkingPhase =
  | "premarket"
  | "cash_session"
  | "after_close"
  | "night"
  | "closed";

export type FinanceThinkingArtifactKey =
  | "world_scan"
  | "world_opportunities"
  | "premarket_research"
  | "thesis_ledger"
  | "scored_samples"
  | "agent_reflection";

export type FinanceThinkingStep = Readonly<{
  id: string;
  phase: FinanceThinkingPhase;
  title: string;
  /** What this step reasons about, in one line. */
  thinking: string;
  consumes: readonly FinanceThinkingArtifactKey[];
  produces: readonly FinanceThinkingArtifactKey[];
  /** Steps that need a cash session: skipped on weekends and market holidays. */
  weekdaysOnly: boolean;
}>;

/**
 * The day, in the order the system actually reasons.
 *
 * Phase boundaries are the ones the scheduler already uses: premarket research at
 * 00:00 ET, the cash session 09:30-16:00, the night review at 17:30. The world scan
 * runs in the idle window, which is why it is a premarket consumer rather than its own
 * phase.
 */
export const FINANCE_THINKING_STEPS: readonly FinanceThinkingStep[] = Object.freeze([
  {
    id: "overnight_world_scan",
    phase: "premarket",
    title: "Understand the world while the market is closed",
    thinking:
      "Collect levels and headlines for every watched topic, then report where a move, a narrative or a spread disagrees with itself.",
    consumes: [],
    produces: ["world_scan", "world_opportunities"],
    weekdaysOnly: false,
  },
  {
    id: "premarket_research",
    phase: "premarket",
    title: "Research the day's question with the full committee",
    thinking:
      "Read the overnight candidates as open questions, gather evidence, and produce theses with falsifiers.",
    consumes: ["world_opportunities"],
    produces: ["premarket_research", "thesis_ledger"],
    weekdaysOnly: false,
  },
  {
    id: "intraday_review",
    phase: "cash_session",
    title: "Review each signal against the theses and the book",
    thinking:
      "Challenge the exact candidate: is the mechanism supported, is the thesis still valid, do costs erase the edge.",
    consumes: ["thesis_ledger", "world_opportunities"],
    produces: [],
    weekdaysOnly: true,
  },
  {
    id: "night_review",
    phase: "night",
    title: "Settle, score and reflect on the day",
    thinking:
      "Score what happened against what was claimed, tune only what the record supports, and state how the run itself went.",
    consumes: ["premarket_research", "thesis_ledger"],
    produces: ["scored_samples", "agent_reflection"],
    weekdaysOnly: true,
  },
]);

const ARTIFACT_FILES: Readonly<
  Record<Exclude<FinanceThinkingArtifactKey, "premarket_research">, string>
> = Object.freeze({
  world_scan: "world-research-latest.json",
  world_opportunities: "world-opportunities-latest.json",
  thesis_ledger: "finance-theses.jsonl",
  scored_samples: "research-scored.jsonl",
  agent_reflection: "agent-self-reflection-latest.json",
});

/** Resolve an artifact to a path. `premarket_research` is per ET date. */
export function financeThinkingArtifactPath(
  directory: string,
  key: FinanceThinkingArtifactKey,
  etDate: string,
): string {
  if (key === "premarket_research") {
    return path.join(directory, `premarket-research-${etDate}.json`);
  }
  if (key === "thesis_ledger") {
    return financeThesisLedgerPath(directory);
  }
  if (key === "scored_samples") {
    return financeResearchScoredPath(directory);
  }
  return path.join(directory, ARTIFACT_FILES[key]);
}

export type FinanceThinkingArtifactState = Readonly<{
  key: FinanceThinkingArtifactKey;
  exists: boolean;
  /** Minutes since the artifact was last written; null when absent. */
  ageMinutes: number | null;
  /** Written on this ET date, which is what "the step ran today" means. */
  today: boolean;
  /**
   * A JSON artifact that cannot be parsed is not evidence that the step ran: a truncated
   * write and a finished write look identical to stat(). The filesystem time is only a
   * fallback, and the fallback is named.
   */
  readable: boolean;
  /** Which clock the timestamp came from. */
  timeSource: "content" | "mtime";
  /** The artifact own claim about when it was produced, when it makes one. */
  asOf?: string;
  /**
   * A finished receipt that ran but produced no candidate (e.g. model payment
   * required). `exists` stays false — a failed run is not an output — but the
   * reason is kept so diagnostics do not mislabel it as "missing/never ran".
   */
  failureReason?: string;
}>;

export type FinanceThinkingStepState = Readonly<{
  id: string;
  phase: FinanceThinkingPhase;
  title: string;
  thinking: string;
  status: "done" | "due" | "pending" | "missed" | "skipped";
  consumes: readonly FinanceThinkingArtifactState[];
  produces: readonly FinanceThinkingArtifactState[];
}>;

export type FinanceThinkingPlan = Readonly<{
  schemaVersion: typeof FINANCE_THINKING_CYCLE_SCHEMA;
  etDate: string;
  weekday: string;
  minutes: number;
  phase: FinanceThinkingPhase;
  steps: readonly FinanceThinkingStepState[];
  /** Broken hand-offs, stated as defects rather than as freshness notes. */
  gaps: readonly string[];
  nextStep: string | null;
  /**
   * Questions the overnight scan hands to the day. Carried in the plan rather than
   * appended to the research ask: the ask also feeds target extraction and the
   * slow-research classification, so writing prose into it would change what the run
   * researches. A phase that wants them reads this field.
   */
  openQuestions: readonly Readonly<{
    id: string;
    kind: WorldOpportunity["kind"];
    label: string;
    falsifier: string;
    nextCheck: string;
  }>[];
}>;

const PHASE_START_MINUTES: Readonly<Record<FinanceThinkingPhase, number>> = Object.freeze({
  premarket: 0,
  cash_session: 9 * 60 + 30,
  after_close: 16 * 60,
  night: 17 * 60 + 30,
  closed: 24 * 60,
});

export function financeThinkingPhaseOf(minutes: number): FinanceThinkingPhase {
  if (minutes < PHASE_START_MINUTES.cash_session) {
    return "premarket";
  }
  if (minutes < PHASE_START_MINUTES.after_close) {
    return "cash_session";
  }
  if (minutes < PHASE_START_MINUTES.night) {
    return "after_close";
  }
  return "night";
}

function artifactState(
  directory: string,
  key: FinanceThinkingArtifactKey,
  etDate: string,
  atMs: number,
): FinanceThinkingArtifactState {
  const file = financeThinkingArtifactPath(directory, key, etDate);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return {
      key,
      exists: false,
      ageMinutes: null,
      today: false,
      readable: true,
      timeSource: "mtime",
    };
  }
  // Ledgers are append-only JSONL and can be large; their mtime is the honest signal.
  // Small JSON artifacts state their own time, and that is the stronger one: a copied
  // file keeps the old content but gets a new mtime.
  let readable = true;
  let asOf: string | undefined;
  if (file.endsWith(".json")) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (
        key === "premarket_research" &&
        typeof parsed === "object" &&
        parsed !== null &&
        (parsed as Record<string, unknown>).schemaVersion === PREMARKET_RESEARCH_ATTEMPT_SCHEMA
      ) {
        // The scheduler writes this marker when it spawns the research child, before the
        // child has produced anything: it records an attempt, not an output. Only a
        // receipt whose answer decision is candidate_for_review counts as the step's
        // artifact, or exists=true sits beside "did not produce its output" (2026-12-16..19:
        // five attempts a day, every one return_failed_reason).
        return premarketResearchReceiptState(
          directory,
          etDate,
          atMs,
          parsed as Record<string, unknown>,
        );
      }
      if (typeof parsed === "object" && parsed !== null) {
        const record = parsed as Record<string, unknown>;
        const candidate = [record.asOf, record.startedAt, record.generatedAt].find(
          (value): value is string =>
            typeof value === "string" && Number.isFinite(Date.parse(value)),
        );
        if (candidate !== undefined) {
          asOf = candidate;
        }
      }
    } catch {
      // A truncated write is a failed step, not a finished one.
      readable = false;
    }
  }
  const effectiveMs = asOf === undefined ? stat.mtimeMs : Date.parse(asOf);
  const ageMinutes = Math.max(0, Math.round((atMs - effectiveMs) / 60_000));
  const writtenDate = financeEtClock(new Date(effectiveMs)).date;
  return {
    key,
    exists: true,
    ageMinutes,
    today: writtenDate === etDate,
    readable,
    timeSource: asOf === undefined ? "mtime" : "content",
    ...(asOf === undefined ? {} : { asOf }),
  };
}

/** The attempt marker the scheduler writes before spawning the research child. */
const PREMARKET_RESEARCH_ATTEMPT_SCHEMA = "lcx_premarket_research_attempt_v1";

/**
 * Whether this ET date's premarket research actually produced an output.
 *
 * Reads the attempt marker's latest captured stdout receipt (written by the scheduler's
 * research child) and accepts only an answer decision of candidate_for_review — the
 * runner's own success value. A missing, unparseable or failed receipt is reported as no
 * artifact, so the plan never shows a research output that a failed run did not make.
 */
/** Pull the most specific failure reason from a finished-but-failed receipt. */
function extractPremarketFailureReason(record: Record<string, unknown>): string | undefined {
  const committee = record.committee;
  if (typeof committee === "object" && committee !== null) {
    const model = (committee as Record<string, unknown>).model;
    if (typeof model === "object" && model !== null) {
      const roles = (model as Record<string, unknown>).roleStatuses;
      if (Array.isArray(roles)) {
        for (const role of roles) {
          if (typeof role === "object" && role !== null) {
            const error = (role as Record<string, unknown>).error;
            if (typeof error === "string" && error.trim().length > 0) {
              return error.trim();
            }
          }
        }
      }
    }
  }
  // A thrown FinanceResearchRunFailure is emitted in compact form as
  // { status: "failed", answerDecision: "return_failed_reason", failure: { reason, ... } }
  // with no committee block. Read its reason so a completed-but-failed run is still
  // distinguished from a genuinely missing artifact.
  const failure = record.failure;
  if (typeof failure === "object" && failure !== null) {
    const reason = (failure as Record<string, unknown>).reason;
    if (typeof reason === "string" && reason.trim().length > 0) {
      return reason.trim();
    }
  }
  // Do not fall back to the bare decision token ("return_failed_reason"): it is a
  // machine state, not a human-readable cause. Only a concrete error earns a
  // failureReason; otherwise the generic gap text stays honest.
  return undefined;
}

function premarketResearchReceiptState(
  directory: string,
  etDate: string,
  atMs: number,
  attempt: Record<string, unknown>,
): FinanceThinkingArtifactState {
  const absent: FinanceThinkingArtifactState = {
    key: "premarket_research",
    exists: false,
    ageMinutes: null,
    today: false,
    readable: true,
    timeSource: "mtime",
  };
  const attempts =
    typeof attempt.attempts === "number" &&
    Number.isSafeInteger(attempt.attempts) &&
    attempt.attempts > 0
      ? attempt.attempts
      : 1;
  // Read the newest *completed* attempt, not blindly the highest number. The
  // scheduler bumps `attempts` when it spawns a child, whose stdout is empty until
  // it finishes; reading that in-flight file hides the previous attempt's real
  // receipt (2026-12-22: attempt-2 was 0 bytes while attempt-1 held the failure).
  let record: Record<string, unknown> | undefined;
  for (let index = attempts; index >= 1; index -= 1) {
    const stdoutPath = path.join(
      directory,
      `premarket-research-${etDate}.attempt-${index}.stdout.json`,
    );
    let receipt: unknown;
    try {
      receipt = JSON.parse(fs.readFileSync(stdoutPath, "utf8"));
    } catch {
      continue;
    }
    if (typeof receipt === "object" && receipt !== null && !Array.isArray(receipt)) {
      record = receipt as Record<string, unknown>;
      break;
    }
  }
  if (record === undefined) {
    return absent;
  }
  if (record.answerDecision !== "candidate_for_review") {
    // The run finished but produced no candidate. Keep exists=false (a failed run
    // is not an output) while recording why, so the gap can say "failed" rather
    // than the misleading "missing or older than the scan".
    const reason = extractPremarketFailureReason(record);
    return reason ? { ...absent, failureReason: reason } : absent;
  }
  const asOf =
    typeof attempt.startedAt === "string" && Number.isFinite(Date.parse(attempt.startedAt))
      ? attempt.startedAt
      : undefined;
  const effectiveMs = asOf === undefined ? atMs : Date.parse(asOf);
  const ageMinutes = Math.max(0, Math.round((atMs - effectiveMs) / 60_000));
  const writtenDate = financeEtClock(new Date(effectiveMs)).date;
  return {
    key: "premarket_research",
    exists: true,
    ageMinutes,
    today: writtenDate === etDate,
    readable: true,
    timeSource: asOf === undefined ? "mtime" : "content",
    ...(asOf === undefined ? {} : { asOf }),
  };
}

/**
 * Plan the cycle for one moment: which phase, which steps are done, and which hand-offs
 * are broken.
 *
 * `holidays` is injectable so a test can describe a closed weekday without a calendar.
 */
export function planFinanceThinkingCycle(params: {
  directory: string;
  at: Date;
  /** ET dates the cash session is closed; the scheduler passes the market calendar. */
  closedDates?: readonly string[];
  /** Steps the resident profile deliberately does not run; reported `skipped`, not `missed`. */
  disabledSteps?: readonly string[];
}): FinanceThinkingPlan {
  const clock = financeEtClock(params.at);
  const atMs = params.at.getTime();
  const weekday = FINANCE_TRADING_WEEKDAYS.includes(clock.weekday);
  const closedDates = params.closedDates ?? [];
  const tradingDay = weekday && !closedDates.includes(clock.date);
  const phase = financeThinkingPhaseOf(clock.minutes);
  const disabledSteps = new Set(params.disabledSteps ?? []);
  const stateOf = (key: FinanceThinkingArtifactKey) =>
    artifactState(params.directory, key, clock.date, atMs);

  const steps: FinanceThinkingStepState[] = [];
  for (const step of FINANCE_THINKING_STEPS) {
    const consumes = step.consumes.map(stateOf);
    const produces = step.produces.map(stateOf);
    const phaseStarted = clock.minutes >= PHASE_START_MINUTES[step.phase];
    const phaseEnded = clock.minutes >= nextPhaseStart(step.phase);
    let status: FinanceThinkingStepState["status"];
    if (disabledSteps.has(step.id)) {
      // A lane the deployment turned off on purpose is not a broken hand-off. Marking it
      // `missed` would inject a permanent false gap into every later research run.
      status = "skipped";
    } else if (step.weekdaysOnly && !tradingDay) {
      // The market is shut: there is no review or settlement to do, and saying "missed"
      // would be a false alarm every weekend.
      status = "skipped";
    } else if (produces.length > 0 && produces.every((entry) => entry.today && entry.readable)) {
      status = "done";
    } else if (phaseEnded) {
      status = "missed";
    } else if (phaseStarted) {
      status = "due";
    } else {
      status = "pending";
    }
    steps.push({
      id: step.id,
      phase: step.phase,
      title: step.title,
      thinking: step.thinking,
      status,
      consumes,
      produces,
    });
  }

  const gaps = chainGaps({
    directory: params.directory,
    etDate: clock.date,
    atMs,
    steps,
    disabledSteps,
  });
  const nextStep =
    steps.find((step) => step.status === "due")?.id ??
    steps.find((step) => step.status === "pending")?.id ??
    null;
  return {
    schemaVersion: FINANCE_THINKING_CYCLE_SCHEMA,
    etDate: clock.date,
    weekday: clock.weekday,
    minutes: clock.minutes,
    phase,
    steps,
    gaps,
    nextStep,
    openQuestions: disabledSteps.has("overnight_world_scan")
      ? // World research is off: the last opportunities file is a frozen snapshot, not a
        // fresh scan. Continuing to hand its questions to research would launder stale
        // themes as current evidence.
        []
      : selectOpenQuestions(
          readLatestWorldOpportunities(params.directory)?.opportunities ?? [],
        ).map((opportunity) => ({
          id: opportunity.id,
          kind: opportunity.kind,
          label: opportunity.label,
          falsifier: opportunity.falsifier,
          nextCheck: opportunity.nextCheck,
        })),
  };
}

function nextPhaseStart(phase: FinanceThinkingPhase): number {
  switch (phase) {
    case "premarket":
      return PHASE_START_MINUTES.cash_session;
    case "cash_session":
      return PHASE_START_MINUTES.after_close;
    case "after_close":
      return PHASE_START_MINUTES.night;
    default:
      return Number.POSITIVE_INFINITY;
  }
}

/**
 * Hand-offs that did not happen.
 *
 * These are the failures that look like success: every phase ran, every log line is
 * green, and the output of one phase was never read by the next.
 */
function chainGaps(params: {
  directory: string;
  etDate: string;
  atMs: number;
  steps: readonly FinanceThinkingStepState[];
  disabledSteps: ReadonlySet<string>;
}): string[] {
  const gaps: string[] = [];
  const scan = params.steps
    .find((step) => step.id === "overnight_world_scan")
    ?.produces.find((entry) => entry.key === "world_opportunities");
  const research = params.steps
    .find((step) => step.id === "premarket_research")
    ?.produces.find((entry) => entry.key === "premarket_research");
  if (scan?.exists === true && !params.disabledSteps.has("premarket_research")) {
    const scanFile = financeThinkingArtifactPath(
      params.directory,
      "world_opportunities",
      params.etDate,
    );
    const researchFile = financeThinkingArtifactPath(
      params.directory,
      "premarket_research",
      params.etDate,
    );
    const scanMs = fs.statSync(scanFile).mtimeMs;
    const researchMs = research?.exists === true ? fs.statSync(researchFile).mtimeMs : null;
    if (researchMs === null || researchMs < scanMs) {
      // Distinguish "ran but failed" from "never ran / stale": a finished receipt
      // with a failure reason is not a missing artifact (2026-12-22: a payment-
      // required failure was reported as "artifact missing or older than scan").
      if (research?.failureReason) {
        gaps.push(
          `research ran but produced no candidate: ${research.failureReason}. ` +
            "The overnight scan therefore has no research output to take up.",
        );
      } else {
        gaps.push(
          "the overnight scan has not been taken up by research: the research artifact is missing or older than the scan",
        );
      }
    }
  }
  const reflection = params.steps
    .find((step) => step.id === "night_review")
    ?.produces.find((entry) => entry.key === "agent_reflection");
  if (
    !params.disabledSteps.has("night_review") &&
    reflection?.exists === true &&
    !reflection.today
  ) {
    gaps.push(
      `the night review has not reflected today: the newest self-assessment is ${reflection.ageMinutes ?? "?"} minutes old`,
    );
  }
  for (const step of params.steps) {
    for (const produced of step.produces) {
      if (produced.exists && !produced.readable) {
        gaps.push(
          `${step.id} wrote ${produced.key}, but it cannot be parsed: a truncated or corrupt artifact is not a finished step`,
        );
      }
      if (produced.exists) {
        const file = financeThinkingArtifactPath(params.directory, produced.key, params.etDate);
        try {
          // A claim about the future is a clock or a fixture problem either way, and it
          // matters more than the mtime because the content time is what the plan trusts.
          const claimedMs =
            produced.asOf === undefined ? fs.statSync(file).mtimeMs : Date.parse(produced.asOf);
          const skewMs = claimedMs - params.atMs;
          if (skewMs > 5 * 60_000) {
            gaps.push(
              `${produced.key} carries a timestamp in the future by ${Math.round(skewMs / 60_000)} minutes`,
            );
          }
        } catch {
          // Disappeared between the two reads; the missing-output path covers it.
        }
      }
    }
    if (step.status === "missed") {
      gaps.push(`${step.id} did not produce its output before its phase ended`);
    }
  }
  return gaps;
}

/** A compact line for `--status`; the full plan stays available as JSON. */
export function renderFinanceThinkingCycle(plan: FinanceThinkingPlan): string {
  const counts = new Map<string, number>();
  for (const step of plan.steps) {
    counts.set(step.status, (counts.get(step.status) ?? 0) + 1);
  }
  const summary = [...counts.entries()].map(([status, count]) => `${status}=${count}`).join(" ");
  return `thinking: phase=${plan.phase} etDate=${plan.etDate} ${plan.nextStep ? `next=${plan.nextStep}` : "next=none"} ${summary} openQuestions=${plan.openQuestions.length} gaps=${plan.gaps.length}`;
}

const NEWS_BASED_OPPORTUNITY_KINDS: ReadonlySet<WorldOpportunity["kind"]> = new Set([
  "unpriced_move",
  "narrative_without_tape",
]);
const OPEN_QUESTIONS_TOKEN = "{{OPEN_QUESTIONS}}";

/**
 * Candidates worth spending the committee on.
 *
 * A candidate built from silence is only usable when the wire was wide enough to notice;
 * one built from a series does not depend on the wire at all.
 */
// Default budget for the overnight open-question hand-off into the research ask.
// The standing lens now leads with four US equity/sector topics (us_large_cap,
// us_tech, us_earnings_revisions, us_sector_rotation), so a cap of 3 could surface
// at most three questions and starve the US mandate whenever macro also signals.
// 6 bounds the hand-off to the six highest-signal questions, leaving room for all
// four US topics plus context, with headroom for future US topics. Selection stays
// signal-driven (score-ranked opportunities), so this bounds, never forces, which
// topics appear.
const DEFAULT_MAX_OPEN_QUESTIONS = 6;
// Injected lines are `- <label>. Falsifier: <falsifier>` (~130 bytes for the US
// lens, up to ~250 for spread/stale views). Six generous lines exceed 700, and the
// old cap silently dropped the tail lines — a coverage-loss defect. 1500 fits six
// generous lines with margin, so the US mandate is never truncated by byte budget.
const DEFAULT_MAX_BYTES = 1500;

export function selectOpenQuestions(
  opportunities: readonly WorldOpportunity[],
  maxItems = DEFAULT_MAX_OPEN_QUESTIONS,
): readonly WorldOpportunity[] {
  return opportunities
    .filter((opportunity) => {
      const confidence = opportunity.coverage?.confidence;
      if (confidence === "low") {
        return false;
      }
      if (confidence === "high") {
        return true;
      }
      return !NEWS_BASED_OPPORTUNITY_KINDS.has(opportunity.kind);
    })
    .slice(0, maxItems);
}

/**
 * Fill the operator's research ask with the overnight questions, when the ask opts in.
 *
 * Opt-in by placeholder on purpose: the ask file is the operator's text and this
 * function must never append prose to it. A template that does not contain
 * `{{OPEN_QUESTIONS}}` is returned byte-for-byte, so target extraction from the ask
 * cannot be disturbed by a section nobody asked for.
 */
export function composeResearchAskWithOpenQuestions(params: {
  ask: string;
  opportunities: readonly WorldOpportunity[];
  /** Falsifiable clues mined from our own scored outcomes; context only, never directives. */
  selfClues?: readonly Readonly<{ label: string; falsifier: string }>[];
  maxItems?: number;
  maxBytes?: number;
}): { ask: string; injected: boolean; used: number; reason?: string } {
  if (!params.ask.includes(OPEN_QUESTIONS_TOKEN)) {
    return {
      ask: params.ask,
      injected: false,
      used: 0,
      reason: "ask has no {{OPEN_QUESTIONS}} placeholder",
    };
  }
  const maxItems = params.maxItems ?? DEFAULT_MAX_OPEN_QUESTIONS;
  const maxBytes = params.maxBytes ?? DEFAULT_MAX_BYTES;
  const usable = selectOpenQuestions(params.opportunities, maxItems);
  const lines: string[] = [];
  let bytes = 0;
  const append = (line: string): boolean => {
    if (bytes + Buffer.byteLength(line, "utf8") > maxBytes) {
      return false;
    }
    lines.push(line);
    bytes += Buffer.byteLength(line, "utf8");
    return true;
  };
  for (const opportunity of usable.slice(0, maxItems)) {
    if (!append(`- ${opportunity.label}. Falsifier: ${opportunity.falsifier}`)) {
      break;
    }
  }
  for (const clue of (params.selfClues ?? []).slice(0, maxItems)) {
    if (
      lines.length >= maxItems ||
      !append(`- [own-trade] ${clue.label}. Falsifier: ${clue.falsifier}`)
    ) {
      break;
    }
  }
  const block =
    lines.length === 0
      ? "- none: the last overnight scan produced no candidate that survived its own coverage check."
      : lines.join("\n");
  return {
    ask: params.ask.replaceAll(OPEN_QUESTIONS_TOKEN, block),
    injected: true,
    used: lines.length,
  };
}
