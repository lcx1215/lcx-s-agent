/**
 * Wire headlines as a bounded, ranked block for the research committee.
 *
 * The annotation pass labels every fetched headline and scores a few with clef, but a
 * side file nobody reads changes no decision. This is the reader half of that loop: it
 * takes the most recent annotation artifact, applies the same freshness rule as the
 * opportunity context, and returns the headlines a reader should see first.
 *
 * Three properties keep the block from becoming an unseen second source:
 *
 *  - **Advisory, never evidence.** A headline cannot satisfy a source gate; the block
 *    says so, and the committee still has to verify anything it uses against the cited
 *    source and timestamp.
 *  - **Ranked, never filtered.** Every kept headline stays in the artifact; this reader
 *    only reorders by the independent relevance model's `market_moving` probability.
 *  - **Stale means absent.** An old annotation set contributes nothing, so a weekend
 *    headline cannot look like Monday's news.
 */

import fs from "node:fs";
import path from "node:path";
import { NEWS_ANNOTATION_SCHEMA } from "./finance-news-annotation.js";

export const FINANCE_NEWS_CONTEXT_SCHEMA = "lcx_finance_news_context_v1" as const;
export const FINANCE_NEWS_CONTEXT_BOUNDARY = "news_headlines_advisory_only" as const;
export const FINANCE_NEWS_ANNOTATION_LATEST = "world-annotations-latest.json";

const DEFAULT_MAX_AGE_HOURS = 36;
const DEFAULT_MAX_ITEMS = 5;
const DATED_ANNOTATION_FILE = /^world-annotations-\d{4}-\d{2}-\d{2}\.json$/u;

export type FinanceNewsHighlight = Readonly<{
  headline: string;
  /** clef's choice for this headline; null when it was not scored. */
  relevance: string | null;
  /** clef's probability of `market_moving`; null when it was not scored. */
  marketMovingProbability: number | null;
  /** The local classifier's topic label; null when it was not labelled. */
  label: string | null;
}>;

export type FinanceNewsContext = Readonly<{
  schemaVersion: typeof FINANCE_NEWS_CONTEXT_SCHEMA;
  boundary: typeof FINANCE_NEWS_CONTEXT_BOUNDARY;
  asOf: string;
  entries: readonly FinanceNewsHighlight[];
}>;

type AnnotationRecord = Readonly<{
  headline: string;
  label: string | null;
  relevance: string | null;
  marketMovingProbability: number | null;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAnnotation(entry: unknown): AnnotationRecord | null {
  if (!isRecord(entry) || typeof entry.headline !== "string" || entry.headline.trim() === "") {
    return null;
  }
  const probabilities = isRecord(entry.clefProbabilities) ? entry.clefProbabilities : null;
  const probability = probabilities?.market_moving;
  return {
    headline: entry.headline,
    label: typeof entry.label === "string" && entry.label.trim() !== "" ? entry.label : null,
    relevance:
      typeof entry.clefChoice === "string" && entry.clefChoice.trim() !== ""
        ? entry.clefChoice
        : null,
    marketMovingProbability:
      typeof probability === "number" && Number.isFinite(probability) ? probability : null,
  };
}

function parseArtifact(
  raw: unknown,
): { asOf: string; annotations: readonly AnnotationRecord[] } | null {
  if (!isRecord(raw) || raw.schemaVersion !== NEWS_ANNOTATION_SCHEMA) {
    return null;
  }
  if (typeof raw.asOf !== "string" || !Number.isFinite(Date.parse(raw.asOf))) {
    return null;
  }
  if (!Array.isArray(raw.annotations)) {
    return null;
  }
  const annotations = raw.annotations
    .map(parseAnnotation)
    .filter((entry): entry is AnnotationRecord => entry !== null);
  return { asOf: raw.asOf, annotations };
}

function readArtifact(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  } catch {
    return null;
  }
}

/** Newest dated annotation file, used when the latest pointer has not been written. */
function latestDatedAnnotationPath(directory: string): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(directory).filter((name) => DATED_ANNOTATION_FILE.test(name));
  } catch {
    return null;
  }
  return names.length === 0 ? null : path.join(directory, names.toSorted().at(-1)!);
}

/**
 * The most recent usable annotation artifact.
 *
 * The pointer is preferred because it is written by the same pass that wrote the dated
 * file; the dated scan is a bootstrap for the first run after this reader existed.
 */
export function readLatestNewsAnnotationArtifact(
  directory: string,
): { asOf: string; annotations: readonly AnnotationRecord[] } | null {
  const fromPointer = parseArtifact(
    readArtifact(path.join(directory, FINANCE_NEWS_ANNOTATION_LATEST)),
  );
  if (fromPointer !== null) {
    return fromPointer;
  }
  const dated = latestDatedAnnotationPath(directory);
  return dated === null ? null : parseArtifact(readArtifact(dated));
}

/**
 * Bounded, ranked headlines for a run at `asOf`.
 *
 * Returns an empty list when no artifact exists or the newest one is older than the
 * freshness window: silence here is honest, not a gap to fill with an old headline.
 */
export function readLatestNewsHighlights(params: {
  directory: string;
  asOf: string;
  maxAgeHours?: number;
  maxItems?: number;
}): readonly FinanceNewsHighlight[] {
  const artifact = readLatestNewsAnnotationArtifact(params.directory);
  if (artifact === null) {
    return [];
  }
  const ageHours = (Date.parse(params.asOf) - Date.parse(artifact.asOf)) / 3_600_000;
  if (!Number.isFinite(ageHours) || ageHours > (params.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS)) {
    return [];
  }
  const maxItems = Math.max(0, params.maxItems ?? DEFAULT_MAX_ITEMS);
  const ordered = artifact.annotations.toSorted((left, right) => {
    const leftProbability = left.marketMovingProbability ?? 0;
    const rightProbability = right.marketMovingProbability ?? 0;
    return rightProbability - leftProbability;
  });
  const seen = new Set<string>();
  const highlights: FinanceNewsHighlight[] = [];
  for (const entry of ordered) {
    const key = entry.headline.trim();
    if (key === "" || seen.has(key)) {
      continue;
    }
    seen.add(key);
    highlights.push({
      headline: entry.headline,
      relevance: entry.relevance,
      marketMovingProbability: entry.marketMovingProbability,
      label: entry.label,
    });
    if (highlights.length >= maxItems) {
      break;
    }
  }
  return highlights;
}

/** Reviewer-facing wrapper; used when the block travels inside a packet. */
export function buildFinanceNewsContext(params: {
  directory: string;
  asOf: string;
  maxAgeHours?: number;
  maxItems?: number;
}): FinanceNewsContext | undefined {
  const entries = readLatestNewsHighlights(params);
  if (entries.length === 0) {
    return undefined;
  }
  const artifact = readLatestNewsAnnotationArtifact(params.directory);
  return {
    schemaVersion: FINANCE_NEWS_CONTEXT_SCHEMA,
    boundary: FINANCE_NEWS_CONTEXT_BOUNDARY,
    asOf: artifact?.asOf ?? params.asOf,
    entries,
  };
}
