import { describe, expect, it, vi } from "vitest";
import {
  createAlpacaNewsWire,
  createNewsWireChain,
  DEFAULT_NEWS_WIRE_SOURCES,
  matchNewsToTopic,
  resolveNewsWireSources,
  newsMatchKeywords,
  type NewsWireItem,
} from "./finance-news-wire.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const credentials = { apiKeyId: "key", apiSecretKey: "secret" };

describe("alpaca news wire", () => {
  it("maps a page of headlines and keeps provider, time and url", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        news: [
          {
            id: 1,
            headline: "OPEC compliance improves as crude shipments fall",
            created_at: "2026-10-25T06:00:00Z",
            symbols: ["XOM"],
            url: "https://example.test/1",
          },
          {
            id: 2,
            headline: "Yen weakens past 158 as the BOJ holds",
            created_at: "2026-10-25T05:00:00Z",
            symbols: [],
            url: "https://example.test/2",
            summary: "Policy unchanged",
          },
        ],
      }),
    ) as unknown as typeof fetch;
    const items = await createAlpacaNewsWire(credentials)(
      { limit: 50, signal: AbortSignal.timeout(5_000) },
      fetchImpl,
    );
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      provider: "alpaca-news",
      createdAt: "2026-10-25T06:00:00Z",
      url: "https://example.test/1",
    });
    expect(items[1]?.summary).toBe("Policy unchanged");
  });

  it("drops a headline with no time instead of inventing one", async () => {
    const fetchImpl = (async () =>
      jsonResponse({
        news: [
          { headline: "no timestamp", symbols: [] },
          { headline: "has one", created_at: "2026-10-25T06:00:00Z", symbols: [] },
        ],
      })) as unknown as typeof fetch;
    const items = await createAlpacaNewsWire(credentials)(
      { limit: 10, signal: AbortSignal.timeout(5_000) },
      fetchImpl,
    );
    expect(items.map((item) => item.headline)).toEqual(["has one"]);
  });

  it("fails loudly on a rejected key or an empty page", async () => {
    const unauthorized = (async () =>
      jsonResponse({ message: "forbidden" }, 403)) as unknown as typeof fetch;
    await expect(
      createAlpacaNewsWire(credentials)(
        { limit: 10, signal: AbortSignal.timeout(5_000) },
        unauthorized,
      ),
    ).rejects.toThrow(/http status 403/);
    const empty = (async () => jsonResponse({ news: [] })) as unknown as typeof fetch;
    await expect(
      createAlpacaNewsWire(credentials)({ limit: 10, signal: AbortSignal.timeout(5_000) }, empty),
    ).rejects.toThrow(/no usable headline/);
    await expect(
      createAlpacaNewsWire({})({ limit: 10, signal: AbortSignal.timeout(5_000) }, unauthorized),
    ).rejects.toThrow(/credentials/);
  });
});

describe("news to topic matching", () => {
  const items: NewsWireItem[] = [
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
      headline: "Yen weakens past 158 as the BOJ holds policy",
      createdAt: "2026-10-25T05:00:00Z",
      symbols: [],
      url: "https://example.test/2",
      provider: "alpaca-news",
    },
    {
      id: "3",
      headline: "Chipmaker raises guidance on datacenter demand",
      createdAt: "2026-10-25T04:00:00Z",
      symbols: ["NVDA"],
      url: "https://example.test/3",
      provider: "alpaca-news",
    },
  ];

  it("matches a topic by its own words, not by generic ones", () => {
    const crude = matchNewsToTopic(items, {
      label: "WTI crude oil",
      newsQueries: ["crude oil price"],
    });
    expect(crude.map((item) => item.id)).toEqual(["1"]);
    const yen = matchNewsToTopic(items, {
      label: "USD/JPY",
      newsQueries: ["yen dollar exchange rate"],
    });
    expect(yen.map((item) => item.id)).toEqual(["2"]);
    // "market" and "outlook" are deliberately not keywords: they would match everything.
    expect(newsMatchKeywords({ label: "market outlook", newsQueries: [] })).toEqual([]);
  });

  it("uses a series id as a symbol hint", () => {
    const matched = matchNewsToTopic(items, {
      label: "Ten-year yield",
      newsQueries: [],
      seriesIds: ["DGS10"],
    });
    expect(matched).toEqual([]);
    const bySymbol = matchNewsToTopic(
      [{ ...items[2], headline: "DGS10 prints higher", symbols: [] }],
      { label: "Ten-year yield", newsQueries: [], seriesIds: ["DGS10"] },
    );
    expect(bySymbol).toHaveLength(1);
  });
});

describe("pool budget", () => {
  /** A source that always answers with `count` dated headlines. */
  function stubSource(provider: string, count: number) {
    return {
      provider,
      fetch: (async () =>
        Array.from({ length: count }, (_, item) => ({
          id: `${provider}-${item}`,
          headline: `headline ${provider} ${item}`,
          createdAt: "2026-10-25T06:00:00Z",
          symbols: [],
          url: "",
          provider,
        }))) as never,
    };
  }

  it("caps the pool no matter how many sources are declared", async () => {
    const sources = Array.from({ length: 8 }, (_, index) => stubSource(`feed-${index}`, 20));
    const chain = createNewsWireChain(sources, { maxPoolItems: 25 });
    const result = await chain({ signal: AbortSignal.timeout(5_000) }, (async () => {
      throw new Error("unused");
    }) as unknown as typeof fetch);
    // Eight sources offered 160 headlines; the pool budget keeps 25.
    expect(result.pooled).toBe(25);
    expect(result.items).toHaveLength(25);
    expect(result.poolBudget).toBe(25);
    // Every source is still reported, so a widened pool never hides a dead feed.
    expect(result.sources).toHaveLength(8);
  });

  it("defaults the pool to a bounded number when the operator says nothing", async () => {
    const result = await createNewsWireChain([stubSource("one", 500)])(
      { signal: AbortSignal.timeout(5_000) },
      (async () => {
        throw new Error("unused");
      }) as unknown as typeof fetch,
    );
    expect(result.pooled).toBe(400);
    expect(result.poolBudget).toBe(400);
  });
});

describe("declared pool", () => {
  it("ships a pool wider than what the first run used, with per-source caps", () => {
    expect(DEFAULT_NEWS_WIRE_SOURCES.length).toBeGreaterThan(5);
    for (const spec of DEFAULT_NEWS_WIRE_SOURCES) {
      expect(spec.provider.length).toBeGreaterThan(0);
      expect(spec.url.startsWith("https://")).toBe(true);
      expect(spec.maxItems).toBeGreaterThan(0);
      expect(spec.maxItems).toBeLessThanOrEqual(100);
    }
  });

  it("lets an operator replace the pool and clamps their per-source cap", () => {
    const replaced = resolveNewsWireSources({
      LCX_NEWS_WIRE_SOURCES: JSON.stringify([
        { provider: "mine", url: "https://example.test/feed", maxItems: 9_999 },
        { provider: "second", url: "https://example.test/two" },
        { nope: true },
      ]),
    });
    expect(replaced.overridden).toBe(true);
    expect(replaced.sources).toHaveLength(2);
    expect(replaced.sources[0]?.maxItems).toBe(100);
    expect(replaced.sources[1]?.maxItems).toBe(30);
  });

  it("falls back to the declared pool when the override is unusable", () => {
    for (const raw of [undefined, "", "not json", "{}", "[]", '{"a":1}']) {
      const resolved = resolveNewsWireSources({ LCX_NEWS_WIRE_SOURCES: raw });
      expect(resolved.overridden).toBe(false);
      expect(resolved.sources).toEqual(DEFAULT_NEWS_WIRE_SOURCES);
    }
  });
});
