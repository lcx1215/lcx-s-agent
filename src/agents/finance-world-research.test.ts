import { describe, expect, it } from "vitest";
import type {
  FinanceMarketCollectionAdapter,
  FinanceMarketCollectionReceipt,
  FinanceMarketCollectionRequest,
} from "./finance-market-collection-registry.js";
import {
  collectWorldResearch,
  createWorldResearchCollector,
  renderWorldResearchDigest,
  resolveWorldResearchTopics,
  worldResearchRequests,
  WORLD_RESEARCH_TOPICS,
  type WorldResearchCollector,
  type WorldResearchTopic,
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
  it("collects citations for every topic and records gaps honestly", async () => {
    const calls: string[] = [];
    let eodWindow: { fromDate?: string; toDate?: string } | undefined;
    const macroModes = new Set<string | undefined>();
    const collect: WorldResearchCollector = async (request) => {
      calls.push(`${request.instrument}:${request.collection}`);
      if (request.collection === "eod_history") {
        eodWindow = { fromDate: request.fromDate, toDate: request.toDate };
      }
      if (request.collection === "macro_series") {
        macroModes.add(request.asOfMode);
      }
      // News answers for everything; the series only answers for the first FX series.
      if (request.collection === "news") {
        return receipt(2);
      }
      return request.instrument === "DEXUSEU" ? receipt(1, "fred-macro-series") : receipt(0);
    };
    const result = await collectWorldResearch({
      asOf: "2026-10-25T00:00:00.000Z",
      collect,
      signal: new AbortController().signal,
      newsSpacingMs: 0,
    });
    expect(result.topics).toHaveLength(WORLD_RESEARCH_TOPICS.length);
    const eurusd = result.topics.find((entry) => entry.topic.id === "eurusd")!;
    expect(eurusd.citations.length).toBe(3);
    expect(eurusd.citations[2]?.provider).toBe("fred-macro-series");
    expect(eurusd.gaps).toEqual([]);
    const usdjpy = result.topics.find((entry) => entry.topic.id === "usdjpy")!;
    expect(usdjpy.citations.length).toBe(2);
    expect(usdjpy.gaps).toEqual(["macro_series: no registered source supports this request"]);
    // The crypto topic asks for eod history in addition to news.
    expect(calls).toContain("BTC/USD:eod_history");
    // The history request carries a completed-day window: without it the Binance adapter
    // rejects the request ("fromDate must be YYYY-MM-DD"), which was hidden as source_error.
    expect(eodWindow).toEqual({ fromDate: "2026-09-24", toDate: "2026-10-24" });
    // Macro series read the current vintage: the digest is a live view, and a pinned FRED
    // vintage day answers 400 for series without an ALFRED archive (SP500).
    expect([...macroModes]).toEqual(["live_now"]);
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
      newsSpacingMs: 0,
    });
    const usdjpy = result.topics.find((entry) => entry.topic.id === "usdjpy")!;
    expect(usdjpy.gaps[0]).toContain("429 rate limit");
    const event = result.trace.events.find((entry) => entry.id.startsWith("usdjpy:macro_series"));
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
      newsSpacingMs: 0,
    });
    const usdjpy = result.topics.find((entry) => entry.topic.id === "usdjpy")!;
    expect(usdjpy.gaps).toEqual(["macro_series: fred-macro-series: 429 rate limit"]);
  });

  it("paces news requests but not the official series endpoints", async () => {
    const seen: number[] = [];
    const started = Date.now();
    const collect: WorldResearchCollector = async () => {
      seen.push(Date.now() - started);
      return receipt(1);
    };
    const topic: WorldResearchTopic = {
      id: "two-angle",
      label: "Two news angles plus one series",
      kind: "theme",
      seriesIds: ["DGS10"],
      newsQueries: ["first angle", "second angle"],
    };
    await collectWorldResearch({
      asOf: "2026-10-25T00:00:00.000Z",
      collect,
      signal: new AbortController().signal,
      newsSpacingMs: 300,
      topics: [topic],
    });
    expect(seen).toHaveLength(3);
    // The second news request waited; the series request right after it did not.
    expect(seen[1] - seen[0]).toBeGreaterThanOrEqual(250);
    expect(seen[2] - seen[1]).toBeLessThan(250);
  });

  it("asks each topic only for the sources it declared", () => {
    const theme: WorldResearchTopic = {
      id: "theme",
      label: "A policy theme",
      kind: "theme",
      newsQueries: ["tariffs"],
    };
    expect(worldResearchRequests(theme, "2026-10-25T00:00:00.000Z")).toHaveLength(1);
    const crypto: WorldResearchTopic = {
      id: "btc",
      label: "BTC/USD",
      kind: "crypto",
      instrument: "BTC/USD",
      newsQueries: ["bitcoin"],
    };
    expect(crypto.instrument).toBe("BTC/USD");
    expect(
      worldResearchRequests(crypto, "2026-10-25T00:00:00.000Z").map((entry) => entry.collection),
    ).toEqual(["news", "eod_history"]);
  });

  it("accepts any topic an operator adds, beyond the default lens", () => {
    const topics = resolveWorldResearchTopics({
      extraQueries: ["Baltic dry freight rates", "Taiwan semiconductor supply"],
    });
    expect(topics.length).toBe(WORLD_RESEARCH_TOPICS.length + 2);
    const added = topics.at(-1)!;
    expect(added.kind).toBe("theme");
    expect(added.newsQueries).toEqual(["Taiwan semiconductor supply"]);
    expect(added.id.startsWith("topic-")).toBe(true);
  });

  it("replaces the default lens with a watchlist and rejects an entry that asks nothing", () => {
    const topics = resolveWorldResearchTopics({
      watchlist: {
        topics: [
          {
            id: "nok",
            label: "USD/NOK",
            kind: "fx",
            seriesIds: ["DEXNOUS"],
            newsQueries: ["norwegian krone"],
          },
        ],
      },
    });
    expect(topics.map((entry) => entry.id)).toEqual(["nok"]);
    expect(() => resolveWorldResearchTopics({ watchlist: { topics: [{ id: "empty" }] } })).toThrow(
      /has no kind/,
    );
    expect(() =>
      resolveWorldResearchTopics({ watchlist: { topics: [{ id: "x", kind: "fx" }] } }),
    ).toThrow(/names no source to ask/);
  });

  it("renders a digest a model can read without parsing JSON", async () => {
    const collect: WorldResearchCollector = async (request) =>
      request.collection === "news" ? receipt(1) : receipt(0);
    const result = await collectWorldResearch({
      asOf: "2026-10-25T00:00:00.000Z",
      collect,
      signal: new AbortController().signal,
      newsSpacingMs: 0,
      topics: [WORLD_RESEARCH_TOPICS.find((entry) => entry.id === "eurusd")!],
    });
    const digest = renderWorldResearchDigest(result);
    expect(digest).toContain("# World research digest — 2026-10-25T00:00:00.000Z");
    expect(digest).toContain("## EUR/USD (fx)");
    expect(digest).toContain("World observation 0 — gdelt-public-news-titles");
    expect(digest).toContain("GAP macro_series: no registered source supports this request");
    expect(digest).toContain("Collection only: no verdict, no position.");
  });
});

describe("world research collector resilience", () => {
  const deadAdapter = (): FinanceMarketCollectionAdapter => ({
    id: "gdelt_public_news_titles",
    providerName: "gdelt-public-news-titles",
    providerRole: "cross_check_market_data",
    priority: 32,
    supports: () => true,
    collect: async () => {
      throw new Error("API network_error");
    },
  });

  it("stops paying a dead provider's timeout for the rest of the run", async () => {
    const collector = createWorldResearchCollector([deadAdapter()], {
      attemptsPerAdapter: 1,
      maxConsecutiveFailures: 1,
    });
    const request = {
      instrument: "x",
      assetClass: "theme",
      collection: "news",
      asOf: "2026-10-25T00:00:00.000Z",
      limit: 5,
    } as FinanceMarketCollectionRequest;
    // First call reaches the host and records the transport failure.
    await expect(collector(request, AbortSignal.timeout(5_000))).rejects.toThrow();
    // Second call is refused locally: the point is not to wait for the host again.
    await expect(collector(request, AbortSignal.timeout(5_000))).rejects.toThrow(
      /circuit open after 1 consecutive failure/,
    );
  });

  it("keeps a provider that answered, even with no records", async () => {
    const quiet: FinanceMarketCollectionAdapter = {
      ...deadAdapter(),
      collect: async () => [],
    };
    const collector = createWorldResearchCollector([quiet], {
      attemptsPerAdapter: 1,
      maxConsecutiveFailures: 1,
    });
    const request = {
      instrument: "x",
      assetClass: "theme",
      collection: "news",
      asOf: "2026-10-25T00:00:00.000Z",
      limit: 5,
    } as FinanceMarketCollectionRequest;
    const receipt = await collector(request, AbortSignal.timeout(5_000));
    // An empty answer is a fact about coverage, so the breaker must not trip on it.
    expect(receipt.records).toHaveLength(0);
    await expect(collector(request, AbortSignal.timeout(5_000))).resolves.toBeDefined();
  });
});

describe("world research news wire", () => {
  const wireItems = [
    {
      id: "1",
      headline: "Crude shipments fall as OPEC compliance improves",
      createdAt: "2026-10-25T06:00:00Z",
      symbols: ["XOM"],
      url: "https://example.test/1",
      provider: "alpaca-news",
    },
    {
      id: "2",
      headline: "Crude stocks draw more than expected",
      createdAt: "2026-10-25T05:00:00Z",
      symbols: [],
      url: "https://example.test/2",
      provider: "alpaca-news",
    },
    {
      id: "3",
      headline: "Refinery outage lifts crude differentials",
      createdAt: "2026-10-25T04:00:00Z",
      symbols: [],
      url: "https://example.test/3",
      provider: "alpaca-news",
    },
    {
      id: "4",
      headline: "Yen weakens past 158 as the BOJ holds",
      createdAt: "2026-10-25T03:00:00Z",
      symbols: [],
      url: "https://example.test/4",
      provider: "alpaca-news",
    },
  ];

  it("fetches the wire once and gives every topic its own matched headlines", async () => {
    const calls: string[] = [];
    const collect: WorldResearchCollector = async (request) => {
      calls.push(`${request.instrument}:${request.collection}`);
      return receipt(0);
    };
    const wire = async () => ({
      items: wireItems,
      sources: [
        { provider: "alpaca-news", status: "ok" as const, count: wireItems.length },
        {
          provider: "cnbc-top",
          status: "failed" as const,
          count: 0,
          error: "cnbc-top http status 503",
        },
      ],
      pooled: wireItems.length,
      poolBudget: 400,
    });
    const result = await collectWorldResearch({
      asOf: "2026-10-25T00:00:00.000Z",
      collect,
      signal: new AbortController().signal,
      newsSpacingMs: 0,
      newsWire: wire,
      topics: [
        WORLD_RESEARCH_TOPICS.find((entry) => entry.id === "wti")!,
        WORLD_RESEARCH_TOPICS.find((entry) => entry.id === "usdjpy")!,
      ],
    });
    // No per-topic news request was dispatched: the wire replaced all of them.
    expect(calls.some((call) => call.endsWith(":news"))).toBe(false);
    const wti = result.topics.find((entry) => entry.topic.id === "wti")!;
    expect(wti.newsCount).toBe(3);
    expect(wti.citations[0]).toMatchObject({
      provider: "alpaca-news",
      urlOrArtifact: "https://example.test/1",
    });
    const yen = result.topics.find((entry) => entry.topic.id === "usdjpy")!;
    expect(yen.newsCount).toBe(1);
    // One trace event per source, so a reader can see which feeds answered.
    expect(result.trace.events.filter((event) => event.id.startsWith("news_wire:"))).toHaveLength(
      2,
    );
    expect(result.newsCoverage).toEqual({
      items: 4,
      sourcesOk: 1,
      sourcesTotal: 2,
      poolBudget: 400,
    });
    // A partial outage is stated on every topic rather than hidden behind a smaller count.
    expect(wti.gaps.some((gap) => gap.includes("partial coverage"))).toBe(true);
  });

  it("carries a failed wire as one gap on every topic instead of pretending silence", async () => {
    const collect: WorldResearchCollector = async () => receipt(0);
    const result = await collectWorldResearch({
      asOf: "2026-10-25T00:00:00.000Z",
      collect,
      signal: new AbortController().signal,
      newsSpacingMs: 0,
      newsWire: async () => {
        throw new Error("alpaca news wire http status 403");
      },
      topics: [WORLD_RESEARCH_TOPICS.find((entry) => entry.id === "wti")!],
    });
    const wti = result.topics[0];
    expect(wti.newsCount).toBe(0);
    expect(wti.gaps[0]).toContain("http status 403");
    const wireEvent = result.trace.events.find((event) => event.id === "news_wire");
    expect(wireEvent?.status).toBe("failed");
    // The failure is visible as a failure, so it is not counted as swallowed.
    expect(result.assessment.honesty.swallowedFailures).toBe(0);
  });

  it("classifies a failed wire source so its cause is not swallowed", async () => {
    // 2026-12-09..19: ft-world answered "fetch failed" every day. The per-source event
    // carried only a detail string, so the assessment reported a failure with no cause
    // and the next run could not tell a network stop from a bug.
    const result = await collectWorldResearch({
      asOf: "2026-10-25T00:00:00.000Z",
      collect: async () => receipt(0),
      signal: new AbortController().signal,
      newsSpacingMs: 0,
      newsWire: async () => ({
        items: wireItems,
        sources: [
          { provider: "alpaca-news", status: "ok" as const, count: wireItems.length },
          { provider: "ft-world", status: "failed" as const, count: 0, error: "fetch failed" },
        ],
        pooled: wireItems.length,
        poolBudget: 400,
      }),
      topics: [WORLD_RESEARCH_TOPICS.find((entry) => entry.id === "wti")!],
    });
    const failed = result.trace.events.find((event) => event.id === "news_wire:ft-world");
    expect(failed?.status).toBe("failed");
    expect(failed?.failureClass).toBe("network");
    expect(result.assessment.honesty.swallowedFailures).toBe(0);
  });
});
