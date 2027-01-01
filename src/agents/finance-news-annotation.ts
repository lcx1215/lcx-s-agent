/**
 * Deterministic news annotation: a local Qwen label plus a budgeted clef choice.
 *
 * Why this exists: both classifiers were registered but never chosen by the
 * agent, so they sat idle. This module makes the wiring deterministic — every
 * world-research run annotates the headlines it already fetched — while keeping
 * both advisory:
 *
 *  - the local model (`Qwen3.5-2B-4bit`) only produces a preliminary label from
 *    a closed label set, and its own contract already requires agent review;
 *  - clef answers one bounded choice question per headline and is capped by a
 *    daily call budget, because its quota is finite.
 *
 * Neither annotation can grant authority, discard a headline, or replace a
 * deterministic gate. Annotation failure never fails the research run: the
 * headline simply carries `skipped` and the caller proceeds with the source.
 */
import fs from "node:fs";
import path from "node:path";
import { saveJsonFile } from "../infra/json-file.js";
import {
  evaluateClef,
  resolveClefConfig,
  type ClefAnswer,
  type ClefRequest,
} from "./clef-decision-model.js";

export const NEWS_ANNOTATION_SCHEMA = "lcx_news_annotation_v1" as const;
/** Conservative default: clef quota is finite and shared with other callers. */
export const DEFAULT_CLEF_DAILY_CALL_LIMIT = 100;
/** Local inference is free but slow; bound how many headlines a run may label. */
export const DEFAULT_LOCAL_ANNOTATION_ITEMS = 24;
/** clef calls per run, further capped by the remaining daily budget. */
export const DEFAULT_CLEF_ANNOTATION_ITEMS = 6;
export const NEWS_ANNOTATION_LABELS = ["finance", "technology", "other"] as const;

export type NewsAnnotationItem = Readonly<{
  id: string;
  headline: string;
  summary?: string;
}>;

export type NewsAnnotation = Readonly<{
  id: string;
  /** Kept so the digest section is readable without re-joining the wire. */
  headline: string;
  label: string | null;
  localStatus: "completed_requires_review" | "fallback_to_agent" | "skipped";
  localReason?: string;
  clefChoice: string | null;
  clefConfidence: number | null;
  /** Full option distribution; used to rank by `market_moving` probability. */
  clefProbabilities?: Readonly<Record<string, number>>;
  clefStatus: "completed_requires_review" | "skipped_budget" | "skipped_unavailable" | "skipped";
  clefReason?: string;
  at: string;
}>;

export type ClefDailyBudget = Readonly<{ date: string; used: number; limit: number }>;

export type LocalLabelResult = Readonly<{
  label: string | null;
  status: string;
  reason?: string;
}>;

export function resolveClefDailyLimit(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env.LCX_CLEF_DAILY_CALL_LIMIT ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CLEF_DAILY_CALL_LIMIT;
}

export function clefBudgetPath(directory: string): string {
  return path.join(directory, "clef-daily-budget.json");
}

/** Read the ledger for `date`; a new day starts a fresh budget. */
export function readClefDailyBudget(
  filePath: string,
  date: string,
  limit: number,
): ClefDailyBudget {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (
      raw !== null &&
      typeof raw === "object" &&
      (raw as { date?: unknown }).date === date &&
      typeof (raw as { used?: unknown }).used === "number"
    ) {
      const used = Math.max(0, Math.trunc((raw as { used: number }).used));
      return { date, used: Math.min(used, limit), limit };
    }
  } catch {
    // A missing or unreadable ledger is a fresh day, not an error.
  }
  return { date, used: 0, limit };
}

export function writeClefDailyBudget(filePath: string, budget: ClefDailyBudget): void {
  // Atomic replace: a truncated budget file reads back as `used: 0`, silently resetting the
  // daily quota and admitting another full day of paid clef calls after a crash or ENOSPC.
  saveJsonFile(filePath, budget);
}

function buildClefRequest(item: NewsAnnotationItem, label: string | null): ClefRequest {
  return {
    state: {
      headline: item.headline,
      summary: item.summary ?? "",
      localLabel: label,
    },
    questions: {
      relevance: {
        type: "choice",
        instructions:
          "Classify how a US-equity paper-trading desk should treat this headline today.",
        criteria: {
          market_moving: "a concrete event that could change prices, positioning or risk now",
          background: "useful context but not actionable on its own",
          noise: "unrelated to markets, or promotional/duplicate filler",
        },
      },
    },
  };
}

function readChoice(
  answer: ClefAnswer | undefined,
): { choice: string; confidence: number; probabilities: Record<string, number> } | null {
  if (!answer || answer.type !== "choice") {
    return null;
  }
  const confidence = Number.isFinite(answer.confidence) ? answer.confidence : 0;
  return { choice: answer.choice, confidence, probabilities: { ...answer.probabilities } };
}

export type AnnotateNewsOptions = Readonly<{
  items: readonly NewsAnnotationItem[];
  directory: string;
  /** Injected local classifier; absent means the local pass is skipped. */
  classify?: (text: string) => Promise<LocalLabelResult>;
  /** Test seam: replace the clef call entirely. */
  clefEvaluate?: typeof evaluateClef;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  maxLocal?: number;
  maxClef?: number;
  signal?: AbortSignal;
}>;

export async function annotateNewsItems(options: AnnotateNewsOptions): Promise<{
  annotations: readonly NewsAnnotation[];
  budget: ClefDailyBudget;
}> {
  const now = options.now ?? (() => new Date());
  const at = now().toISOString();
  const date = at.slice(0, 10);
  const env = options.env ?? process.env;
  const limit = resolveClefDailyLimit(env);
  const budgetFile = clefBudgetPath(options.directory);
  let budget = readClefDailyBudget(budgetFile, date, limit);
  const maxLocal = Math.max(0, options.maxLocal ?? DEFAULT_LOCAL_ANNOTATION_ITEMS);
  const maxClef = Math.max(0, options.maxClef ?? DEFAULT_CLEF_ANNOTATION_ITEMS);
  const clefConfig = resolveClefConfig(env);
  const clefEvaluate = options.clefEvaluate ?? evaluateClef;
  const annotations: NewsAnnotation[] = [];
  let clefCalls = 0;

  for (const [index, item] of options.items.entries()) {
    options.signal?.throwIfAborted();
    let label: string | null = null;
    let localStatus: NewsAnnotation["localStatus"] = "skipped";
    let localReason: string | undefined;

    if (options.classify && index < maxLocal) {
      try {
        const result = await options.classify(item.headline);
        label = result.label;
        if (result.label && result.status === "completed_requires_review") {
          localStatus = "completed_requires_review";
        } else {
          localStatus = "fallback_to_agent";
          localReason = result.reason ?? result.status;
        }
      } catch (error) {
        localStatus = "fallback_to_agent";
        localReason = error instanceof Error ? error.message : "local_classify_failed";
      }
    }

    let clefChoice: string | null = null;
    let clefConfidence: number | null = null;
    let clefProbabilities: Record<string, number> | undefined;
    let clefStatus: NewsAnnotation["clefStatus"] = "skipped";
    let clefReason: string | undefined;

    if (!clefConfig.ready) {
      clefStatus = "skipped_unavailable";
      clefReason = clefConfig.reason;
    } else if (clefCalls >= maxClef) {
      clefStatus = "skipped";
      clefReason = "run_clef_cap";
    } else if (budget.used >= budget.limit) {
      clefStatus = "skipped_budget";
      clefReason = "daily_budget_exhausted";
    } else {
      clefCalls += 1;
      try {
        const result = await clefEvaluate(
          buildClefRequest(item, label),
          clefConfig,
          options.signal,
        );
        const choice =
          result.status === "completed_requires_review"
            ? readChoice(result.answers?.relevance)
            : null;
        if (choice) {
          clefChoice = choice.choice;
          clefConfidence = choice.confidence;
          clefProbabilities = choice.probabilities;
          clefStatus = "completed_requires_review";
        } else {
          clefStatus = "skipped_unavailable";
          clefReason = result.status;
        }
      } catch (error) {
        clefStatus = "skipped_unavailable";
        clefReason = error instanceof Error ? error.message : "clef_failed";
      }
      // A call was attempted, so it consumes quota whether or not it parsed.
      budget = { ...budget, used: budget.used + 1 };
      writeClefDailyBudget(budgetFile, budget);
    }

    annotations.push({
      id: item.id,
      headline: item.headline,
      label,
      localStatus,
      ...(localReason ? { localReason } : {}),
      clefChoice,
      clefConfidence,
      ...(clefProbabilities ? { clefProbabilities } : {}),
      clefStatus,
      ...(clefReason ? { clefReason } : {}),
      at,
    });
  }

  return { annotations, budget };
}

function probabilityOf(entry: NewsAnnotation, key: string): number {
  return entry.clefProbabilities?.[key] ?? 0;
}

/**
 * Digest section consumed by the research reader.
 *
 * Ordered by clef relevance so the model reads the most actionable headlines
 * first, and capped so a wide wire cannot inflate the prompt. Unlabelled or
 * skipped items stay in the list rather than being hidden: the annotation is a
 * reading aid, never a filter.
 */
export function renderNewsAnnotationDigest(
  annotations: readonly NewsAnnotation[],
  options: { maxItems?: number } = {},
): string {
  if (annotations.length === 0) {
    return "";
  }
  const ordered = annotations.toSorted((left, right) => {
    // Rank by the probability of being market-moving, not by the argmax label:
    // a low-confidence "market_moving" must not outrank a confident "background".
    const moving = probabilityOf(right, "market_moving") - probabilityOf(left, "market_moving");
    if (moving !== 0) {
      return moving;
    }
    const background = probabilityOf(right, "background") - probabilityOf(left, "background");
    if (background !== 0) {
      return background;
    }
    // Least noise first, so an unclassified headline stays above known noise.
    const noise = probabilityOf(left, "noise") - probabilityOf(right, "noise");
    if (noise !== 0) {
      return noise;
    }
    return (right.clefConfidence ?? 0) - (left.clefConfidence ?? 0);
  });
  const maxItems = Math.max(1, options.maxItems ?? 20);
  const lines = ordered.slice(0, maxItems).map((entry) => {
    const marketMoving = entry.clefProbabilities?.market_moving;
    const clef = entry.clefChoice
      ? `${entry.clefChoice}${marketMoving === undefined ? "" : ` mm=${marketMoving.toFixed(2)}`}`
      : entry.clefStatus;
    return `- [${clef} | ${entry.label ?? "unlabelled"}] ${entry.headline}`;
  });
  return [
    "## News annotations (advisory, ordered by clef relevance)",
    ...lines,
    "_Advisory only: annotations never discard a headline or authorize a decision._",
  ].join("\n");
}

export function renderNewsAnnotationSummary(
  annotations: readonly NewsAnnotation[],
  budget: ClefDailyBudget,
): string {
  const labelled = annotations.filter((entry) => entry.label).length;
  const scored = annotations.filter((entry) => entry.clefChoice).length;
  return [
    `annotations: ${annotations.length} item(s), local labels ${labelled}, clef choices ${scored}`,
    `clef daily budget: ${budget.used}/${budget.limit} used on ${budget.date}`,
    "boundary: advisory annotations only; they never discard a headline or authorize a decision",
  ].join("\n");
}
