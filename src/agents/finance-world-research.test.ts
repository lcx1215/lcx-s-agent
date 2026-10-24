import { describe, expect, it } from "vitest";
import type { FinanceMarketCollectionReceipt } from "./finance-market-collection-registry.js";
import {
  collectWorldResearch,
  WORLD_RESEARCH_ASSETS,
  type WorldResearchCollector,
} from "./finance-world-research.js";

function receipt(
  records: number,
  provider = "gdelt-public-news-titles",
): FinanceMarketCollectionReceipt {
  return {
    schemaVersion:
      "lcx_finance_market_collection_v1" as unknown as FinanceMarketCollectionReceipt["schemaVersion"],
    refreshId: "r1",
    boundary: "finance_market_collection_research_only",
    request: {
      instrument: "x",
      assetClass: "fx",
      collection: "news",
      asOf: "2026-10-25T00:00:00.000Z",
    },
    status: "ready",
    records: Array.from({ length: records }, (_, index) => ({
      itemId: `i${index}`,
      collection: "news" as const,
      providerName: provider,
      providerRole: "cross_check_market_data" as const,
      sourceFamily: "public_web" as const,
      sourceTimestamp: "2026-10-24T20:00:00.000Z",
      observedAt: "2026-10-25T00:00:00.000Z",
      delayStatus: "delayed" as const,
      sourceUrlOrArtifact: `https://example.test/${index}`,
      data: { title: `World observation ${index}` },
    })),
    sourceAttempts: [],
    selectedSourceIds: [],
    missingEvidence: [],
    requiredNextSteps: [],
    adaptersCalled: true,
  } as unknown as FinanceMarketCollectionReceipt;
}

describe("world research", () => {
  it("collects citations for every asset and records gaps honestly", async () => {
    const calls: string[] = [];
    const collect: WorldResearchCollector = async (request) => {
      calls.push(`${request.instrument}:${request.collection}`);
      // News answers for everything; the series only answers for the first asset.
      if (request.collection === "news") {
        return receipt(2);
      }
      return request.instrument === "DEXUSEU" ? receipt(1, "fred-macro-series") : receipt(0);
    };
    const result = await collectWorldResearch({
      asOf: "2026-10-25T00:00:00.000Z",
      collect,
      signal: new AbortController().signal,
      requestSpacingMs: 0,
    });
    expect(result.assets).toHaveLength(WORLD_RESEARCH_ASSETS.length);
    const eurusd = result.assets.find((entry) => entry.asset.id === "eurusd")!;
    expect(eurusd.citations.length).toBe(3);
    expect(eurusd.citations[2]?.provider).toBe("fred-macro-series");
    expect(eurusd.gaps).toEqual([]);
    const usdjpy = result.assets.find((entry) => entry.asset.id === "usdjpy")!;
    expect(usdjpy.citations.length).toBe(2);
    expect(usdjpy.gaps).toEqual(["macro_series: no registered source supports this request"]);
    // BTC asks for crypto eod history in addition to news.
    expect(calls).toContain("BTC/USD:eod_history");
    expect(calls).toContain("euro dollar exchange rate:news");
    // The collection run is graded by the same agent self-reflection.
    expect(result.assessment.totals.events).toBe(result.trace.events.length);
    expect(result.assessment.honesty.swallowedFailures).toBe(0);
    expect(result.boundary).toBe("world_research_collection_only_no_verdict");
  });

  it("turns a throwing source into a classified gap, not a crash", async () => {
    const collect: WorldResearchCollector = async (request) => {
      if (request.collection === "news") {
        return receipt(1);
      }
      throw new Error("429 rate limit");
    };
    const result = await collectWorldResearch({
      asOf: "2026-10-25T00:00:00.000Z",
      collect,
      signal: new AbortController().signal,
      requestSpacingMs: 0,
    });
    const usdjpy = result.assets.find((entry) => entry.asset.id === "usdjpy")!;
    expect(usdjpy.gaps[0]).toContain("429 rate limit");
    const event = result.trace.events.find((entry) => entry.id === "usdjpy:macro_series");
    expect(event).toMatchObject({ status: "failed", failureClass: "provider_quota" });
    expect(result.assessment.failures[0]?.failureClass).toBe("provider_quota");
  });

  it("surfaces the adapter's own error instead of a bare no-records", async () => {
    const collect: WorldResearchCollector = async (request) => {
      if (request.collection === "news") {
        return receipt(1);
      }
      return {
        ...receipt(0, "fred-macro-series"),
        sourceAttempts: [
          {
            adapterId: "fred_macro_series",
            providerName: "fred-macro-series",
            providerRole: "official_or_issuer_reference" as const,
            priority: 10,
            status: "failed" as const,
            recordCount: 0,
            latencyMs: 5,
            error: "429 rate limit",
          },
        ],
      } as unknown as FinanceMarketCollectionReceipt;
    };
    const result = await collectWorldResearch({
      asOf: "2026-10-25T00:00:00.000Z",
      collect,
      signal: new AbortController().signal,
      requestSpacingMs: 0,
    });
    const usdjpy = result.assets.find((entry) => entry.asset.id === "usdjpy")!;
    expect(usdjpy.gaps).toEqual(["macro_series: fred-macro-series: 429 rate limit"]);
  });

  it("paces requests so public news endpoints are not throttled", async () => {
    const seen: number[] = [];
    const started = Date.now();
    const collect: WorldResearchCollector = async () => {
      seen.push(Date.now() - started);
      return receipt(1);
    };
    await collectWorldResearch({
      asOf: "2026-10-25T00:00:00.000Z",
      collect,
      signal: new AbortController().signal,
      requestSpacingMs: 5_500,
      assets: [WORLD_RESEARCH_ASSETS[0]],
    });
    // One news request plus one macro request: the second must wait for the spacing.
    expect(seen).toHaveLength(2);
    expect(seen[1] - seen[0]).toBeGreaterThanOrEqual(5_000);
  });
});
