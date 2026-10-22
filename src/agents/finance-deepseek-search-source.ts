import { createHash } from "node:crypto";
import { resolveFinanceFetch, type FetchImpl } from "./finance-live-market-source.js";
import type {
  FinanceMarketCollectionAdapter,
  FinanceMarketCollectionItem,
} from "./finance-market-collection-registry.js";

/**
 * DeepSeek's own Search API (opened 2026-10-17) as a read-only news source.
 *
 * Additive on purpose: GDELT stays registered, so a DeepSeek outage or a missing key
 * cannot silently remove the only public-news source. Search is billed per successful
 * request, so this asks for a bounded `count` and never downloads page content
 * (`need_content: false`); the model-readable `summary` is the research evidence.
 *
 * Deliberate boundary: results are research evidence, never an execution quote. A result
 * published after the packet cutoff is dropped, because it cannot be evidence for a
 * decision that was already made.
 */
export function createDeepseekSearchAdapter(
  options: { fetchImpl?: FetchImpl; apiKey?: string; baseUrl?: string } = {},
): FinanceMarketCollectionAdapter {
  const apiKey = options.apiKey?.trim();
  const baseUrl = (options.baseUrl?.trim() || "https://api.deepseek.com").replace(/\/+$/u, "");
  return {
    id: "deepseek_web_search",
    providerName: "deepseek-web-search",
    providerRole: "cross_check_market_data",
    priority: 31,
    sampleRequest: {
      instrument: "AAPL",
      assetClass: "us_equity",
      collection: "news",
      seriesId: "Apple",
    },
    // No key means the source is not offered at all, rather than failing every request.
    supports: (request) => request.collection === "news" && Boolean(apiKey),
    collect: async (request, signal) => {
      if (!apiKey) {
        throw new Error("DeepSeek search requires an API key");
      }
      const asOf = Date.parse(request.asOf);
      if (!Number.isFinite(asOf)) {
        throw new Error("DeepSeek search requires a valid asOf");
      }
      const query = (request.seriesId?.trim() || request.instrument).slice(0, 128);
      if (!query) {
        throw new Error("DeepSeek search requires a bounded query");
      }
      const endpoint = `${baseUrl}/v1/tools/search`;
      const response = await resolveFinanceFetch(options.fetchImpl)(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          query,
          count: Math.min(Math.max(request.limit ?? 5, 1), 50),
          need_content: false,
        }),
        signal,
      });
      // `resolveFinanceFetch` already throws on a non-OK status (one owner, no double guard).
      const body = await response.text();
      const sha256 = createHash("sha256").update(body).digest("hex");
      const parsed = JSON.parse(body) as { results?: unknown };
      const results = Array.isArray(parsed.results) ? parsed.results : [];
      const records: FinanceMarketCollectionItem[] = [];
      const seen = new Set<string>();
      for (const raw of results) {
        if (!raw || typeof raw !== "object") {
          continue;
        }
        const item = raw as Record<string, unknown>;
        const url = typeof item.url === "string" ? item.url : "";
        const title = typeof item.title === "string" ? item.title : "";
        if (!/^https?:\/\//iu.test(url) || !title || seen.has(url)) {
          continue;
        }
        const published = typeof item.date === "string" ? Date.parse(item.date) : Number.NaN;
        if (Number.isFinite(published) && published > asOf) {
          continue;
        }
        const sourceTimestamp = Number.isFinite(published)
          ? new Date(published).toISOString()
          : request.asOf;
        seen.add(url);
        records.push({
          itemId: `deepseek-search:${sha256.slice(0, 16)}:${records.length}`,
          collection: "news",
          providerName: "deepseek-web-search",
          providerRole: "cross_check_market_data",
          sourceFamily: "market_data_api",
          sourceTimestamp,
          observedAt: request.asOf,
          delayStatus: "delayed",
          sourceUrlOrArtifact: url,
          data: {
            title,
            url,
            snippet: typeof item.snippet === "string" ? item.snippet : "",
            summary: typeof item.summary === "string" ? item.summary : "",
            siteName: typeof item.site_name === "string" ? item.site_name : null,
            authority: typeof item.authority === "number" ? item.authority : null,
            rerankScore: typeof item.rerank_score === "number" ? item.rerank_score : null,
            query,
            searchResponseSha256: sha256,
            boundary: "deepseek_web_search_research_evidence_not_execution_quote",
          },
        });
      }
      if (!records.length) {
        throw new Error(
          "No DeepSeek search results before the cutoff; this does not establish absence of news",
        );
      }
      return records
        .toSorted((a, b) => b.sourceTimestamp.localeCompare(a.sourceTimestamp))
        .slice(0, request.limit ?? 20);
    },
  };
}
