import { describe, expect, it } from "vitest";
import { createDeepseekSearchAdapter } from "./finance-deepseek-search-source.js";
import type { FinanceMarketCollectionRequest } from "./finance-market-collection-registry.js";

const asOf = "2026-10-22T12:00:00.000Z";

const request = {
  instrument: "AAPL",
  assetClass: "us_equity",
  collection: "news",
  seriesId: "Apple",
  asOf,
  limit: 5,
} as unknown as FinanceMarketCollectionRequest;

function adapterReturning(payload: unknown, status = 200) {
  return createDeepseekSearchAdapter({
    apiKey: "test-key",
    fetchImpl: async () => new Response(JSON.stringify(payload), { status }),
  });
}

describe("deepseek search source", () => {
  it("is not offered without an API key", () => {
    expect(createDeepseekSearchAdapter({}).supports(request)).toBe(false);
  });

  it("collects structured results and drops items published after the cutoff", async () => {
    const adapter = adapterReturning({
      results: [
        {
          title: "Before cutoff",
          url: "https://example.com/a",
          summary: "supported summary",
          date: "2026-10-22T10:00:00Z",
          authority: 3,
        },
        {
          title: "After cutoff",
          url: "https://example.com/b",
          summary: "future item",
          date: "2026-10-23T00:00:00Z",
          authority: 3,
        },
      ],
    });
    const records = await adapter.collect(request, new AbortController().signal);
    expect(records).toHaveLength(1);
    expect(records[0].data.title).toBe("Before cutoff");
    expect(records[0].sourceUrlOrArtifact).toBe("https://example.com/a");
    expect(records[0].providerName).toBe("deepseek-web-search");
  });

  it("does not read an empty result as absence of news", async () => {
    const adapter = adapterReturning({ results: [] });
    await expect(adapter.collect(request, new AbortController().signal)).rejects.toThrow(
      /does not establish absence/u,
    );
  });

  it("surfaces an HTTP failure instead of returning an empty list", async () => {
    const adapter = adapterReturning({ error: { message: "rate limited" } }, 429);
    await expect(adapter.collect(request, new AbortController().signal)).rejects.toThrow(/429/u);
  });
});
