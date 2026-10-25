/**
 * One financial news wire, fetched once per run, matched to topics locally.
 *
 * Why a wire instead of a query per topic: the public search endpoints (GDELT, Google
 * News, Yahoo) are either unreachable from this host or answer 429 to a shared exit IP,
 * and nineteen paced queries cost three minutes to collect almost nothing. A licensed
 * wire — Alpaca's news API, which this account already holds keys for — returns fifty
 * timestamped, URL-bearing headlines in one request. Matching them to topics here is
 * cheaper, faster, and gives a stronger signal: "no headline mentions this topic" now
 * means the wire did not mention it, not that our fetch failed.
 *
 * Every item keeps its provider, timestamp and URL, so a reader can check the claim.
 */

export const NEWS_WIRE_SCHEMA = "lcx_news_wire_v1";

export type NewsWireItem = Readonly<{
  id: string;
  headline: string;
  summary?: string;
  createdAt: string;
  symbols: readonly string[];
  url: string;
  provider: string;
}>;

export type NewsWireFetch = (
  params: { limit: number; signal: AbortSignal },
  fetchImpl: typeof fetch,
) => Promise<readonly NewsWireItem[]>;

export type NewsWireCredentials = Readonly<{
  apiKeyId?: string;
  apiSecretKey?: string;
  /** Overridable for tests and for a proxy-specific base URL. */
  baseUrl?: string;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Alpaca's news API: licensed, timestamped, symbol-tagged, no free-text search. */
export function createAlpacaNewsWire(credentials: NewsWireCredentials = {}): NewsWireFetch {
  return async ({ limit, signal }, fetchImpl) => {
    const apiKeyId = credentials.apiKeyId?.trim();
    const apiSecretKey = credentials.apiSecretKey?.trim();
    if (!apiKeyId || !apiSecretKey) {
      throw new Error("news wire needs Alpaca API credentials");
    }
    const base = credentials.baseUrl ?? "https://data.alpaca.markets";
    const url = `${base}/v1beta1/news?limit=${Math.min(Math.max(limit, 1), 50)}`;
    const response = await fetchImpl(url, {
      headers: {
        "APCA-API-KEY-ID": apiKeyId,
        "APCA-API-SECRET-KEY": apiSecretKey,
        "User-Agent": "LCX Agent research-only",
      },
      signal,
    });
    // status is the one field every fetch implementation here provides.
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`alpaca news wire http status ${response.status}`);
    }
    // The finance fetch returns a minimal response with text() rather than a standard
    // Response, so decode the body here instead of assuming json() exists.
    const body = await response.text();
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      throw new Error("alpaca news wire returned a non-JSON body");
    }
    if (!isRecord(payload) || !Array.isArray(payload.news)) {
      throw new Error("alpaca news wire returned no news array");
    }
    const items: NewsWireItem[] = [];
    for (const entry of payload.news) {
      if (!isRecord(entry)) {
        continue;
      }
      const headline = typeof entry.headline === "string" ? entry.headline.trim() : "";
      const createdAt = typeof entry.created_at === "string" ? entry.created_at : "";
      if (headline.length === 0 || createdAt.length === 0) {
        // A headline without a time cannot be weighed against a print, so it is dropped
        // rather than given a made-up timestamp.
        continue;
      }
      const symbols = Array.isArray(entry.symbols)
        ? entry.symbols.filter((symbol): symbol is string => typeof symbol === "string")
        : [];
      items.push({
        id:
          typeof entry.id === "number" ? String(entry.id) : `${createdAt}:${headline.slice(0, 40)}`,
        headline,
        ...(typeof entry.summary === "string" && entry.summary.length > 0
          ? { summary: entry.summary }
          : {}),
        createdAt,
        symbols,
        url: typeof entry.url === "string" ? entry.url : "",
        provider: "alpaca-news",
      });
    }
    if (items.length === 0) {
      throw new Error("alpaca news wire returned no usable headline");
    }
    return items;
  };
}

/**
 * Words that appear in almost every financial headline. Keeping them would make every
 * topic match every item, which is worse than no signal: it would mark a genuinely
 * uncovered move as covered and hide the one opportunity worth finding.
 */
const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "are",
  "was",
  "has",
  "have",
  "its",
  "out",
  "news",
  "outlook",
  "market",
  "markets",
  "price",
  "prices",
  "rate",
  "rates",
  "dollar",
  "exchange",
  "index",
  "policy",
  "demand",
  "stocks",
  "shares",
  "company",
  "group",
  "reports",
  "data",
  "level",
  "levels",
  "spread",
  "spreads",
]);

/** Words a headline must share with a topic to count as coverage of that topic. */
export function newsMatchKeywords(topic: {
  label: string;
  newsQueries: readonly string[];
}): readonly string[] {
  const words = new Set<string>();
  for (const text of [topic.label, ...topic.newsQueries]) {
    for (const word of text.toLowerCase().split(/[^a-z0-9]+/)) {
      if (word.length < 3 || STOP_WORDS.has(word)) {
        continue;
      }
      words.add(word);
    }
  }
  return [...words];
}

/**
 * Which wire items speak about this topic.
 *
 * A single shared keyword is enough: "crude" in a headline is coverage of crude even if
 * the word "price" is absent. The match is deliberately generous because a false positive
 * costs one citation, while a false negative would make an under-covered move look
 * covered — the exact error the opportunity scan must not make.
 */
export function matchNewsToTopic(
  items: readonly NewsWireItem[],
  topic: { label: string; newsQueries: readonly string[]; seriesIds?: readonly string[] },
): readonly NewsWireItem[] {
  const keywords = newsMatchKeywords(topic);
  if (keywords.length === 0) {
    return [];
  }
  const symbolHints = new Set((topic.seriesIds ?? []).map((seriesId) => seriesId.toLowerCase()));
  return items.filter((item) => {
    // Two separate channels, deliberately:
    //  - a series id is an identifier, so it may match the symbol list or the headline;
    //  - a topic word is a claim about a subject, so it must appear in the HEADLINE.
    // Mixing them made "BTC/USD" in a symbol list match every FX topic through "usd",
    // which is the same false positive that hides a genuinely uncovered move.
    const headline = item.headline.toLowerCase();
    const symbols = item.symbols.join(" ").toLowerCase();
    if (
      [...symbolHints].some(
        (hint) => hint.length >= 3 && (symbols.includes(hint) || headline.includes(hint)),
      )
    ) {
      return true;
    }
    return keywords.some((keyword) => headline.includes(keyword));
  });
}
