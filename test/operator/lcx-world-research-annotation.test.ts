import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runWorldResearchOnce } from "../../scripts/operator/lcx-world-research.js";
import { readLatestNewsHighlights } from "../../src/agents/finance-news-annotation-context.js";

/**
 * The annotation loop only closes if the writer and the reader agree on one artifact.
 *
 * Measured 2026-10-26: the annotation pass wrote its digest into a markdown file that
 * nothing reads, and a dated JSON that nothing reads either, so the whole pass — local
 * inference plus budgeted clef calls — changed no decision. These cases pin both halves
 * against the real writer, not a re-implementation of it.
 */
const dirs: string[] = [];

function makeDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "world-annotations-"));
  dirs.push(directory);
  return directory;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of dirs.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const wireResult = {
  items: [
    {
      id: "news-1",
      headline: "Regulator opens a probe into the largest index funds",
      symbols: ["spy", "IVV"],
      publishedAt: "2026-10-26T06:50:00.000Z",
      provider: "alpaca-news",
      url: "https://example.invalid/news-1",
    },
  ],
  sources: [{ provider: "alpaca-news", status: "ok" as const, items: 1 }],
  pooledItems: 1,
  poolBudget: 40,
};

async function run(directory: string) {
  return runWorldResearchOnce({
    directory,
    asOf: "2026-10-26T07:00:00.000Z",
    topics: [
      { id: "us_rates_10y", label: "US 10Y", kind: "macro", seriesIds: ["DGS10"], newsQueries: [] },
    ],
    collect: async () =>
      ({
        request: {
          itemId: "fixture",
          collection: "treasury_series",
          providerRole: "official_macro",
          sourceFamily: "official_api",
          sourceTimestamp: "2026-10-26T00:00:00.000Z",
          observedAt: "2026-10-26T07:00:00.000Z",
          delayStatus: "delayed",
          sourceUrlOrArtifact: "fixture://dgs10",
        },
        records: [],
        issues: [],
        status: "ok",
      }) as never,
    newsWire: async () => wireResult as never,
    classify: async () => ({ label: "finance", status: "completed_requires_review" }),
  });
}

describe("world research annotation wiring", () => {
  it("writes an annotation pointer the reader can find without the ET date", async () => {
    const directory = makeDirectory();
    await run(directory);

    const pointer = path.join(directory, "world-annotations-latest.json");
    expect(fs.existsSync(pointer)).toBe(true);
    const artifact = JSON.parse(fs.readFileSync(pointer, "utf8")) as {
      schemaVersion: string;
      asOf: string;
      annotations: readonly { headline: string }[];
    };
    expect(artifact.schemaVersion).toBe("lcx_news_annotation_v1");
    expect(artifact.asOf).toBe("2026-10-26T07:00:00.000Z");
    expect(artifact.annotations.map((entry) => entry.headline)).toEqual([
      "Regulator opens a probe into the largest index funds",
    ]);
  });

  it("hands the reader the annotated headlines the pass produced", async () => {
    const directory = makeDirectory();
    await run(directory);

    const highlights = readLatestNewsHighlights({
      directory,
      asOf: "2026-10-26T09:00:00.000Z",
    });
    expect(highlights.map((entry) => entry.headline)).toEqual([
      "Regulator opens a probe into the largest index funds",
    ]);
    expect(highlights[0].label).toBe("finance");
  });

  it("still writes the pointer when the local classifier is unavailable", async () => {
    const directory = makeDirectory();
    const annotated = await runWorldResearchOnce({
      directory,
      asOf: "2026-10-26T07:00:00.000Z",
      topics: [
        {
          id: "us_rates_10y",
          label: "US 10Y",
          kind: "macro",
          seriesIds: ["DGS10"],
          newsQueries: [],
        },
      ],
      collect: async () =>
        ({
          request: {
            itemId: "fixture",
            collection: "treasury_series",
            providerRole: "official_macro",
            sourceFamily: "official_api",
            sourceTimestamp: "2026-10-26T00:00:00.000Z",
            observedAt: "2026-10-26T07:00:00.000Z",
            delayStatus: "delayed",
            sourceUrlOrArtifact: "fixture://dgs10",
          },
          records: [],
          issues: [],
          status: "ok",
        }) as never,
      newsWire: async () => wireResult as never,
      classify: async () => {
        throw new Error("local classifier down");
      },
    });
    expect(annotated.annotationsPath).toBeDefined();
    const highlights = readLatestNewsHighlights({
      directory,
      asOf: "2026-10-26T09:00:00.000Z",
    });
    // Degradation is recorded per headline, never by dropping the artifact: the headline
    // still reaches the reading list, just without a local label.
    expect(highlights).toHaveLength(1);
    expect(highlights[0].label).toBeNull();
  });

  it("keeps the annotation section in the digest a human opens", async () => {
    const directory = makeDirectory();
    const written = await run(directory);
    const digest = fs.readFileSync(written.digestPath, "utf8");
    expect(digest).toContain("## News annotations (advisory, ordered by clef relevance)");
    expect(digest).toContain("Regulator opens a probe into the largest index funds");
  });
});
