import { describe, expect, it, vi } from "vitest";
import {
  createAlpacaNewsWire,
  matchNewsToTopic,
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
