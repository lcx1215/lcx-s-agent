import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FINANCE_NEWS_ANNOTATION_LATEST,
  FINANCE_NEWS_CONTEXT_BOUNDARY,
  buildFinanceNewsContext,
  readLatestNewsHighlights,
} from "./finance-news-annotation-context.js";

/**
 * The annotation pass only changes a decision if a reader opens its artifact. These
 * cases pin the three properties that keep the reader honest: ranked not filtered,
 * bounded, and stale means absent.
 */
describe("finance news annotation context", () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "news-context-"));
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function annotation(overrides: Record<string, unknown>) {
    return {
      id: "n1",
      headline: "Headline",
      label: "finance",
      localStatus: "completed_requires_review",
      clefChoice: "background",
      clefConfidence: 0.4,
      clefProbabilities: { market_moving: 0.2, background: 0.6, noise: 0.2 },
      clefStatus: "completed_requires_review",
      at: "2026-10-26T07:12:00.000Z",
      ...overrides,
    };
  }

  function writeArtifact(
    asOf: string,
    annotations: readonly Record<string, unknown>[],
    file = FINANCE_NEWS_ANNOTATION_LATEST,
  ): void {
    fs.writeFileSync(
      path.join(directory, file),
      `${JSON.stringify({
        schemaVersion: "lcx_news_annotation_v1",
        asOf,
        boundary: "advisory_annotations_only",
        summary: "annotations: test",
        annotations,
      })}\n`,
    );
  }

  it("orders by market-moving probability and keeps unscored headlines last", () => {
    writeArtifact("2026-10-26T07:00:00.000Z", [
      annotation({ id: "low", headline: "Background item" }),
      annotation({
        id: "high",
        headline: "Most market-moving item",
        clefChoice: "market_moving",
        clefProbabilities: { market_moving: 0.74, background: 0.2, noise: 0.06 },
      }),
      annotation({
        id: "unscored",
        headline: "Not scored by clef",
        clefChoice: null,
        clefConfidence: null,
        clefProbabilities: undefined,
        clefStatus: "skipped",
      }),
    ]);
    const highlights = readLatestNewsHighlights({
      directory,
      asOf: "2026-10-26T09:00:00.000Z",
    });
    expect(highlights.map((entry) => entry.headline)).toEqual([
      "Most market-moving item",
      "Background item",
      "Not scored by clef",
    ]);
    expect(highlights[0].marketMovingProbability).toBeCloseTo(0.74);
    expect(highlights[0].relevance).toBe("market_moving");
    expect(highlights[2].marketMovingProbability).toBeNull();
  });

  it("bounds the list without dropping the artifact itself", () => {
    writeArtifact(
      "2026-10-26T07:00:00.000Z",
      Array.from({ length: 12 }, (_, index) =>
        annotation({
          id: `n${index}`,
          headline: `Headline ${index}`,
          clefProbabilities: { market_moving: index / 100, background: 0.1, noise: 0.1 },
        }),
      ),
    );
    const highlights = readLatestNewsHighlights({
      directory,
      asOf: "2026-10-26T09:00:00.000Z",
    });
    expect(highlights).toHaveLength(5);
    expect(highlights[0].headline).toBe("Headline 11");
  });

  it("treats a stale annotation set as absent rather than as today's news", () => {
    writeArtifact("2026-10-20T07:00:00.000Z", [annotation({})]);
    expect(readLatestNewsHighlights({ directory, asOf: "2026-10-26T09:00:00.000Z" })).toEqual([]);
  });

  it("stays silent with no artifact, an unreadable one, or a foreign schema", () => {
    expect(readLatestNewsHighlights({ directory, asOf: "2026-10-26T09:00:00.000Z" })).toEqual([]);
    fs.writeFileSync(path.join(directory, FINANCE_NEWS_ANNOTATION_LATEST), "{not json");
    expect(readLatestNewsHighlights({ directory, asOf: "2026-10-26T09:00:00.000Z" })).toEqual([]);
    fs.writeFileSync(
      path.join(directory, FINANCE_NEWS_ANNOTATION_LATEST),
      JSON.stringify({ schemaVersion: "something_else", asOf: "2026-10-26T07:00:00.000Z" }),
    );
    expect(readLatestNewsHighlights({ directory, asOf: "2026-10-26T09:00:00.000Z" })).toEqual([]);
  });

  it("falls back to the newest dated artifact when no pointer exists yet", () => {
    writeArtifact(
      "2026-10-26T07:00:00.000Z",
      [annotation({ headline: "Dated only" })],
      "world-annotations-2026-10-26.json",
    );
    writeArtifact(
      "2026-10-25T07:00:00.000Z",
      [annotation({ headline: "Older dated" })],
      "world-annotations-2026-10-25.json",
    );
    const highlights = readLatestNewsHighlights({
      directory,
      asOf: "2026-10-26T09:00:00.000Z",
    });
    expect(highlights.map((entry) => entry.headline)).toEqual(["Dated only"]);
  });

  it("exposes the block with its advisory boundary and the artifact's own as-of", () => {
    writeArtifact("2026-10-26T07:00:00.000Z", [annotation({})]);
    const context = buildFinanceNewsContext({ directory, asOf: "2026-10-26T09:00:00.000Z" })!;
    expect(context.boundary).toBe(FINANCE_NEWS_CONTEXT_BOUNDARY);
    expect(context.asOf).toBe("2026-10-26T07:00:00.000Z");
    expect(context.entries).toHaveLength(1);
    expect(
      buildFinanceNewsContext({
        directory: path.join(directory, "absent"),
        asOf: "2026-10-26T09:00:00.000Z",
      }),
    ).toBeUndefined();
  });
});
