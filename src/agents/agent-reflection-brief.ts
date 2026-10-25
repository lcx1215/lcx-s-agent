/**
 * Turn an agent self-assessment into a bounded block of prompt text.
 *
 * This is the last wire of the learning loop: the reflection already reports what
 * happened, and this makes the next run read it. Two rules keep it honest:
 *
 *  - **Facts, not instructions.** The brief says "three of seven claims cited nothing";
 *    it never says "be more careful" or "lower your conviction". A model told how much
 *    to move its number is no longer producing an independent judgement.
 *  - **Silence when there is nothing to say.** An empty trace produces an empty string,
 *    not a paragraph of boilerplate, so a first run does not read a fake history.
 *
 * The block is bounded because a prompt is a budget: the caller passes `maxChars` and
 * the brief drops whole lines from the tail, reporting how many it dropped rather than
 * silently cutting mid-sentence.
 */

import type { AgentSelfAssessment } from "./agent-self-reflection.js";

export const AGENT_REFLECTION_BRIEF_MAX_CHARS = 900;

export type AgentReflectionBrief = Readonly<{
  text: string;
  /** Lines dropped to fit the budget; zero when everything fitted. */
  omitted: number;
}>;

function describeHonesty(assessment: AgentSelfAssessment): string[] {
  const lines: string[] = [];
  if (assessment.honesty.swallowedFailures > 0) {
    lines.push(
      `${assessment.honesty.swallowedFailures} failure(s) were recorded without a classified cause`,
    );
  }
  if (assessment.honesty.uncitedClaims > 0) {
    lines.push(`${assessment.honesty.uncitedClaims} claim(s) cited no evidence`);
  }
  if (assessment.honesty.unbackedCitations > 0) {
    lines.push(
      `${assessment.honesty.unbackedCitations} citation(s) pointed outside the evidence the run was given`,
    );
  }
  if (assessment.honesty.evidenceCoverage !== null && assessment.honesty.evidenceCoverage < 0.5) {
    lines.push(
      `the run spoke from ${Math.round(assessment.honesty.evidenceCoverage * 100)}% of the evidence it was given`,
    );
  }
  return lines;
}

/**
 * Build the brief for one assessment. Returns an empty text when the assessment has no
 * events: there is nothing to reflect on, and inventing a baseline would be a lie.
 */
export function buildAgentReflectionBrief(
  assessment: AgentSelfAssessment,
  options: { maxChars?: number } = {},
): AgentReflectionBrief {
  if (assessment.totals.events === 0) {
    return { text: "", omitted: 0 };
  }
  const maxChars = options.maxChars ?? AGENT_REFLECTION_BRIEF_MAX_CHARS;
  const lines: string[] = [
    `Previous run ${assessment.runId}: ${assessment.totals.events} event(s), ` +
      `${assessment.totals.completed} completed, ${assessment.totals.failed} failed, ` +
      `${assessment.totals.skipped} skipped.`,
  ];
  if (assessment.failures.length > 0) {
    lines.push(
      `Failures by class: ${assessment.failures
        .map((entry) => `${entry.failureClass}×${entry.count}`)
        .join(", ")}.`,
    );
  }
  lines.push(...describeHonesty(assessment).map((line) => `Honesty: ${line}.`));
  for (const pattern of assessment.patterns.slice(0, 3)) {
    lines.push(`Observed: ${pattern}.`);
  }
  lines.push(
    "These are facts about the previous run, not instructions: they do not tell you how much to move any number.",
  );
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    // +1 for the newline that will join it.
    if (used + line.length + 1 > maxChars) {
      break;
    }
    kept.push(line);
    used += line.length + 1;
  }
  return { text: kept.join("\n"), omitted: lines.length - kept.length };
}
