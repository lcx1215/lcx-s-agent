import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLatestNewsHighlights } from "./finance-news-annotation-context.js";
import { newsHighlightInstruction } from "./finance-research-runner.js";

/**
 * The annotation block is prompt text, and the text is the safety property: a headline
 * that reads like evidence will be treated as evidence. These cases pin the silence,
 * the bound, the ranking metadata, and the advisory wording.
 */
describe("news highlight instruction", () => {
  const created: string[] = [];
  afterEach(() => {
    for (const directory of created.splice(0)) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  const highlight = (headline: string, probability: number | null = 0.5) => ({
    headline,
    relevance: probability === null ? null : "market_moving",
    marketMovingProbability: probability,
    label: "finance",
  });

  it("stays silent when there is nothing to read", () => {
    expect(newsHighlightInstruction({})).toBe("");
    expect(newsHighlightInstruction({ financeNewsHighlights: [] })).toBe("");
    expect(newsHighlightInstruction({ financeNewsHighlights: "not a list" })).toBe("");
    expect(newsHighlightInstruction({ financeNewsHighlights: [{ notAHeadline: true }] })).toBe("");
  });

  it("states that headlines are advisory and cannot satisfy a source gate", () => {
    const block = newsHighlightInstruction({
      financeNewsHighlights: [highlight("Fed holds rates steady")],
    });
    expect(block).toContain("reading order, not findings");
    expect(block).toContain("advisory context");
    expect(block).toContain("cannot satisfy a source gate");
    expect(block).toContain("verified against the cited source and its timestamp");
    expect(block).toContain(
      "[market_moving | market_moving p=0.50 | finance] Fed holds rates steady",
    );
  });

  it("keeps its own order and bounds the list to five", () => {
    const block = newsHighlightInstruction({
      financeNewsHighlights: [
        highlight("one", 0.9),
        highlight("two", 0.8),
        highlight("three", 0.7),
        highlight("four", 0.6),
        highlight("five", 0.5),
        highlight("six", 0.4),
        highlight("", 0.3),
      ],
    });
    expect(block.match(/^- /gm)).toHaveLength(5);
    expect(block.indexOf("one")).toBeLessThan(block.indexOf("two"));
    expect(block).not.toContain("six");
  });

  it("renders an unscored headline honestly instead of inventing a probability", () => {
    const block = newsHighlightInstruction({
      financeNewsHighlights: [highlight("Not scored", null)],
    });
    expect(block).toContain("[unclassified | finance] Not scored");
    expect(block).not.toContain("p=");
  });

  it("ends the loop: the artifact the writer leaves is the block the reader renders", () => {
    // The reader and the writer are separate modules by design; this is the one case
    // that fails if either side renames the artifact or drops the ranking fields.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "news-highlight-loop-"));
    created.push(directory);
    fs.writeFileSync(
      path.join(directory, "world-annotations-latest.json"),
      `${JSON.stringify({
        schemaVersion: "lcx_news_annotation_v1",
        asOf: "2026-10-26T07:11:55.516Z",
        boundary: "advisory_annotations_only",
        annotations: [
          {
            id: "a",
            headline: "A concrete event moved the index",
            label: "finance",
            localStatus: "completed_requires_review",
            clefChoice: "market_moving",
            clefConfidence: 0.2,
            clefProbabilities: { market_moving: 0.74, background: 0.18, noise: 0.08 },
            clefStatus: "completed_requires_review",
            at: "2026-10-26T07:12:00.000Z",
          },
          {
            id: "b",
            headline: "Filler nobody acts on",
            label: "other",
            localStatus: "skipped",
            clefChoice: null,
            clefConfidence: null,
            clefStatus: "skipped",
            at: "2026-10-26T07:12:00.000Z",
          },
        ],
      })}\n`,
    );
    const highlights = readLatestNewsHighlights({
      directory,
      asOf: "2026-10-26T09:00:00.000Z",
    });
    const block = newsHighlightInstruction({ financeNewsHighlights: highlights });
    expect(block).toContain(
      "[market_moving | market_moving p=0.74 | finance] A concrete event moved the index",
    );
    // An unscored headline still travels, ranked last and honest about being unscored.
    expect(block).toContain("[unclassified | other] Filler nobody acts on");
    expect(block.indexOf("A concrete event")).toBeLessThan(block.indexOf("Filler nobody acts on"));
  });
});
