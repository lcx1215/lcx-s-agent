/**
 * Read the newest genuine LLM research conclusion for the direct approval seat.
 *
 * A receipt can exist when the provider was unpaid or unreachable; in that case the
 * research child writes a deterministic market-regime brief, not a model conclusion.
 * Only adapter-attested real model inference with a delivered answer is handed to the
 * approval seat as context, so a fallback brief can never be mistaken for the model's
 * own market view. This module never grants execution authority.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MAX_CONCLUSION_CHARS = 1200;
const MIN_CONCLUSION_CHARS = 40;
const DETERMINISTIC_BRIEF_PREFIX = "market regime brief asOf=";

/** Initial attempt + 5 bounded quota-resume attempts (30/60/120/240 min backoff). */
export const FINANCE_RESEARCH_QUOTA_MAX_ATTEMPTS = 6;

export type ResearchConclusionProvenance = Readonly<{
  etDate: string;
  attempt: number;
  sha256: string;
  chars: number;
  evidence: "committee_real_model_inference" | "quality_real_model_inference";
}>;

export type ResearchConclusionReason =
  | "no_receipt"
  | "unattested_inference"
  | "no_llm_answer"
  | "fallback_brief_only";

export type ResearchConclusionInspection =
  | Readonly<{
      available: true;
      text: string;
      provenance: ResearchConclusionProvenance;
    }>
  | Readonly<{ available: false; reason: ResearchConclusionReason }>;

function attemptFile(directory: string, etDate: string, attempt: number): string {
  return path.join(directory, `premarket-research-${etDate}.attempt-${attempt}.stdout.json`);
}

function stateAttemptCount(directory: string, etDate: string, attemptLimit: number): number {
  try {
    const state = JSON.parse(
      fs.readFileSync(path.join(directory, `premarket-research-${etDate}.json`), "utf8"),
    ) as { attempts?: unknown };
    if (typeof state.attempts === "number" && Number.isFinite(state.attempts)) {
      return Math.min(attemptLimit, Math.max(1, Math.floor(state.attempts)));
    }
  } catch {
    // Missing state is not proof of a smaller attempt space: scan the full bounded range.
  }
  return attemptLimit;
}

/**
 * Inspect the newest attested LLM conclusion across the current and optional prior ET date.
 * Rejects deterministic fallback briefs even when a receipt exists, and reports bounded
 * provenance so operators can see which conclusion reached the approval seat.
 */
export function inspectLatestResearchConclusion(
  directory: string,
  etDate: string,
  priorEtDate?: string,
  attemptLimit: number = FINANCE_RESEARCH_QUOTA_MAX_ATTEMPTS,
): ResearchConclusionInspection {
  const dates = priorEtDate && priorEtDate !== etDate ? [etDate, priorEtDate] : [etDate];
  const limit = Math.min(
    FINANCE_RESEARCH_QUOTA_MAX_ATTEMPTS,
    Math.max(1, Math.floor(attemptLimit)),
  );
  let sawReceipt = false;
  let sawAttested = false;
  let sawFallbackBrief = false;
  for (const date of dates) {
    for (let attempt = stateAttemptCount(directory, date, limit); attempt >= 1; attempt -= 1) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(
          fs.readFileSync(attemptFile(directory, date, attempt), "utf8"),
        ) as Record<string, unknown>;
      } catch {
        continue;
      }
      sawReceipt = true;
      const committeeAttested =
        (parsed.committee as { model?: { realModelInferenceObserved?: unknown } } | undefined)
          ?.model?.realModelInferenceObserved === true;
      const quality = parsed.quality as
        | {
            realModelInferenceObserved?: unknown;
            execution?: { realModelInferenceObserved?: unknown };
            finalArtifact?: { answer?: unknown };
          }
        | undefined;
      const qualityAttested =
        quality?.execution?.realModelInferenceObserved === true ||
        quality?.realModelInferenceObserved === true;
      if (!committeeAttested && !qualityAttested) {
        continue;
      }
      sawAttested = true;
      const usage = parsed.usage as { llmAnswerDelivered?: unknown } | undefined;
      // `llmAnswerDelivered` is false only when the research runner produced no direct
      // answer; an attested role call alone is not an LLM market conclusion.
      if (usage?.llmAnswerDelivered === false) {
        continue;
      }
      const direct = parsed.directAnswer as { answer?: unknown; boundary?: unknown } | undefined;
      const quarterly = parsed.quarterlyOutput as { directAnswer?: unknown } | undefined;
      const qualityArtifact = quality?.finalArtifact as { answer?: unknown } | undefined;
      const raw =
        (typeof direct?.answer === "string" ? direct.answer : undefined) ??
        (typeof quarterly?.directAnswer === "string" ? quarterly.directAnswer : undefined) ??
        (typeof qualityArtifact?.answer === "string" ? qualityArtifact.answer : undefined);
      const text = typeof raw === "string" ? raw.trim() : "";
      const deterministic = (parsed.deterministicBrief as { text?: unknown } | undefined)?.text;
      const isDeterministic =
        (typeof deterministic === "string" && text === deterministic.trim()) ||
        text.startsWith(DETERMINISTIC_BRIEF_PREFIX) ||
        direct?.boundary === "deterministic_brief";
      if (isDeterministic && text.length > 0) {
        sawFallbackBrief = true;
      }
      if (text.length < MIN_CONCLUSION_CHARS || isDeterministic) {
        continue;
      }
      return {
        available: true,
        text: text.slice(0, MAX_CONCLUSION_CHARS),
        provenance: {
          etDate: date,
          attempt,
          sha256: createHash("sha256").update(text).digest("hex"),
          chars: text.length,
          evidence: qualityAttested
            ? "quality_real_model_inference"
            : "committee_real_model_inference",
        },
      };
    }
  }
  return {
    available: false,
    reason: !sawReceipt
      ? "no_receipt"
      : !sawAttested
        ? "unattested_inference"
        : sawFallbackBrief
          ? "fallback_brief_only"
          : "no_llm_answer",
  };
}

/** Single objective wording for every approval seat that consumes research as context. */
export function formatResearchConclusionObjective(
  inspection: Extract<ResearchConclusionInspection, { available: true }>,
): string {
  const { provenance, text } = inspection;
  return (
    `LLM research conclusion (context only, no execution authority; ` +
    `etDate=${provenance.etDate}, attempt=${provenance.attempt}, ` +
    `sha256=${provenance.sha256.slice(0, 12)}):\n${text}`
  );
}
