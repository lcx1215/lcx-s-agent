import { describe, expect, it } from "vitest";
import {
  latestMoveZ,
  renderWorldOpportunities,
  scanWorldOpportunities,
} from "./finance-world-opportunity.js";
import { NEWS_PARTIAL_COVERAGE_GAP_PREFIX } from "./finance-world-research.js";
import type {
  WorldResearchResult,
  WorldResearchTopic,
  WorldResearchTopicDigest,
  WorldSeriesView,
} from "./finance-world-research.js";

function topic(id: string, label = id): WorldResearchTopic {
  return { id, label, kind: "macro", newsQueries: [`${id} news`] };
}

function dates(count: number, start = "2026-10-01"): string[] {
  const base = Date.parse(`${start}T00:00:00.000Z`);
  return Array.from({ length: count }, (_, index) =>
    new Date(base + index * 86_400_000).toISOString().slice(0, 10),
  );
}

function seriesView(
  seriesId: string,
  values: readonly number[],
  provider = "fred-macro-series",
): WorldSeriesView {
  const days = dates(values.length);
  return {
    seriesId,
    provider,
    points: values.map((value, index) => ({ date: days[index], value })),
  };
}

function digest(params: {
  id: string;
  label?: string;
  values?: readonly number[];
  series?: readonly WorldSeriesView[];
  newsCount?: number;
  gaps?: readonly string[];
}): WorldResearchTopicDigest {
  return {
    topic: topic(params.id, params.label),
    citations: [],
    newsCount: params.newsCount ?? 0,
    series:
      params.series ?? (params.values ? [seriesView(params.id.toUpperCase(), params.values)] : []),
    gaps: params.gaps ?? [],
  };
}

function resultOf(
  topics: readonly WorldResearchTopicDigest[],
  asOf = "2026-10-10T00:00:00.000Z",
  newsCoverage: { items: number; sourcesOk: number; sourcesTotal: number } = {
    items: 60,
    sourcesOk: 3,
    sourcesTotal: 4,
  },
): WorldResearchResult {
  return {
    schemaVersion: "lcx_world_research_v2",
    boundary: "world_research_collection_only_no_verdict",
    asOf,
    topics,
    newsCoverage,
    trace: { runId: "t", asOf, events: [] },
    assessment: {
      runId: "t",
      totals: { events: 0, completed: 0, failed: 0, blocked: 0, cancelled: 0, skipped: 0 },
      failures: [],
      honesty: {
        swallowedFailures: 0,
        uncitedClaims: 0,
        unbackedCitations: 0,
        evidenceCoverage: null,
      },
      patterns: [],
      reflection: "",
    },
  } as unknown as WorldResearchResult;
}

describe("world opportunity scan", () => {
  it("scores a move against the history before it, not including itself", () => {
    const flat = [100, 100.4, 99.8, 100.2, 99.9, 100.1, 100.3, 99.7];
    const z = latestMoveZ([
      ...flat.map((value, index) => ({ date: dates(9)[index], value })),
      { date: dates(9)[8], value: 130 },
    ])!;
    // 30 on a ~0.26 standard deviation is enormous; including 130 in its own baseline
    // would have cut this to roughly a third.
    expect(z).toBeGreaterThan(20);
  });

  it("flags a big move nobody wrote about, and stays silent when the news leg failed", () => {
    const values = [100, 100.4, 99.8, 100.2, 99.9, 100.1, 100.3, 99.7, 130];
    const quiet = scanWorldOpportunities(
      resultOf([digest({ id: "copper", values, newsCount: 0 })]),
    );
    expect(quiet.map((entry) => entry.kind)).toContain("unpriced_move");
    const flagged = quiet.find((entry) => entry.kind === "unpriced_move")!;
    expect(flagged.strength).toBe("moderate");
    expect(flagged.falsifier).toContain("data revision");
    expect(flagged.nextCheck).toContain("dated story");

    // The same move with a FAILED news leg is not an opportunity: our outage is not
    // the market's silence, and reading it as such would invent a gap.
    const unreadable = scanWorldOpportunities(
      resultOf([
        digest({
          id: "copper",
          values,
          newsCount: 0,
          gaps: ["news: gdelt-public-news-titles: API network_error"],
        }),
      ]),
    );
    expect(unreadable.map((entry) => entry.kind)).not.toContain("unpriced_move");
  });

  it("keeps a quiet move readable when only part of the news wire failed", () => {
    // 2026-12-09..19: one of seven feeds (ft-world) was unreachable while the other six
    // answered 155 headlines. Every topic carried the partial-coverage gap, and the old
    // prefix-only check read that as a dead news leg, so no news-based candidate could
    // fire for eleven days. Partial coverage weakens silence; it does not erase it.
    const values = [100, 100.4, 99.8, 100.2, 99.9, 100.1, 100.3, 99.7, 130];
    const partial = scanWorldOpportunities(
      resultOf([
        digest({
          id: "copper",
          values,
          newsCount: 0,
          gaps: [`${NEWS_PARTIAL_COVERAGE_GAP_PREFIX}, ft-world fetch failed`],
        }),
      ]),
    );
    expect(partial.map((entry) => entry.kind)).toContain("unpriced_move");
  });

  it("flags heavy coverage on a flat tape as an expectation gap", () => {
    const flat = [100, 100.4, 99.8, 100.2, 99.9, 100.1, 100.3, 99.7, 100.05];
    const found = scanWorldOpportunities(
      resultOf([digest({ id: "fed_policy", values: flat, newsCount: 7 })]),
    );
    const narrative = found.find((entry) => entry.kind === "narrative_without_tape")!;
    expect(narrative.label).toContain("7 stories");
    expect(narrative.falsifier).toContain("forward event");
  });

  it("flags a wide linked spread as relative value, never as executable arbitrage", () => {
    const brent = [80, 80.2, 79.9, 80.1, 80.3, 79.8, 80.0, 80.2, 88];
    const wti = [76, 76.1, 75.9, 76.2, 76.0, 75.8, 76.1, 75.9, 76];
    const found = scanWorldOpportunities(
      resultOf([digest({ id: "brent", values: brent }), digest({ id: "wti", values: wti })]),
    );
    const spread = found.find((entry) => entry.kind === "relative_value_spread")!;
    expect(spread.label).toContain("Brent minus WTI");
    expect(spread.falsifier).toContain("not simultaneous quotes");
  });

  it("flags a print older than the staleness window", () => {
    const found = scanWorldOpportunities(
      resultOf(
        [digest({ id: "usdcny", values: [7, 7.1, 7.2, 7.1, 7.05, 7.02, 7.0, 7.01] })],
        "2026-11-30T00:00:00.000Z",
      ),
      { staleDays: 10 },
    );
    const stale = found.find((entry) => entry.kind === "stale_view")!;
    expect(stale.strength).toBe("moderate");
    expect(stale.nextCheck).toContain("still publishes it");
  });

  it("flags two providers disagreeing on the same print", () => {
    const left = seriesView("DGS10", [4.1, 4.2, 4.15], "fred-macro-series");
    const right = seriesView("DGS10", [4.1, 4.2, 4.9], "another-official-source");
    const found = scanWorldOpportunities(
      resultOf([digest({ id: "us_rates_10y", series: [left, right] })]),
    );
    const disagreement = found.find((entry) => entry.kind === "source_disagreement")!;
    expect(disagreement.label).toContain("disagree");
    expect(disagreement.falsifier).toContain("revision");
  });

  it("says none rather than inventing a candidate", () => {
    const found = scanWorldOpportunities(
      resultOf([digest({ id: "quiet", values: [1, 1.01, 1.02, 1.0, 1.01, 1.02, 1.0, 1.01] })]),
    );
    expect(found).toEqual([]);
    expect(renderWorldOpportunities(found)).toContain("None.");
  });
});

describe("opportunity coverage confidence", () => {
  const values = [100, 100.4, 99.8, 100.2, 99.9, 100.1, 100.3, 99.7, 130];

  it("marks silence as weak evidence when the wire was thin", () => {
    const thin = scanWorldOpportunities(
      resultOf([digest({ id: "copper", values, newsCount: 0 })], "2026-10-10T00:00:00.000Z", {
        items: 4,
        sourcesOk: 1,
        sourcesTotal: 5,
      }),
    ).find((entry) => entry.kind === "unpriced_move")!;
    expect(thin.coverage?.confidence).toBe("low");
    expect(thin.coverage?.note).toContain("silence is weak evidence");
    expect(thin.label).toContain("(thin wire)");
  });

  it("treats silence as real when the wire was wide", () => {
    const wide = scanWorldOpportunities(
      resultOf([digest({ id: "copper", values, newsCount: 0 })], "2026-10-10T00:00:00.000Z", {
        items: 120,
        sourcesOk: 4,
        sourcesTotal: 4,
      }),
    ).find((entry) => entry.kind === "unpriced_move")!;
    expect(wide.coverage?.confidence).toBe("high");
    expect(wide.coverage?.note).toBeUndefined();
    expect(wide.label).not.toContain("thin wire");
  });
});
