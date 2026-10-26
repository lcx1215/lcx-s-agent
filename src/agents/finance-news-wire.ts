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

/** One source's outcome, so a reader can tell "nothing happened" from "we could not look". */
export type NewsWireSourceStatus = Readonly<{
  provider: string;
  status: "ok" | "failed";
  count: number;
  error?: string;
}>;

export type NewsWireResult = Readonly<{
  items: readonly NewsWireItem[];
  sources: readonly NewsWireSourceStatus[];
  /** Headlines kept after the pool budget; never more than `poolBudget`. */
  pooled: number;
  poolBudget: number;
}>;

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
 * Words that appear in almost every financial headline, and time words that appear in
 * almost every headline of any kind. Keeping them would make every topic match every
 * item, which is worse than no signal: it would mark a genuinely uncovered move as
 * covered and hide the one opportunity worth finding. `year` is here because
 * "10-year" would otherwise match "30 years ago".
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
  "dollars",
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
  "year",
  "years",
  "month",
  "months",
  "week",
  "weeks",
  "day",
  "days",
  "quarter",
  "quarters",
  "today",
  "yesterday",
  "week",
  "annual",
  "quarterly",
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
  // Whole-word matching. Substring matching let "year" (from "10-year") hit "30 years
  // ago" and "gold" hit "golden"; a wider pool makes that mistake cheaper to make and
  // more expensive to keep, because every false positive marks an uncovered move as
  // covered.
  const keywordPatterns = keywords.map(
    (keyword) => new RegExp(`\\b${keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "u"),
  );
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
    return keywordPatterns.some((pattern) => pattern.test(headline));
  });
}

/** Decode the handful of entities that actually appear in RSS titles. */
function decodeEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function tagText(block: string, tag: string): string | undefined {
  const match = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i"));
  return match?.[1] === undefined ? undefined : decodeEntities(match[1]);
}

/**
 * Parse RSS items out of a feed body.
 *
 * Deliberately small: a full XML parser would be a dependency for four tags, and a
 * malformed item should drop out rather than fail the feed. An item with no usable date
 * is dropped, because an undated headline cannot be weighed against a print.
 */
export function parseRssNewsItems(body: string, provider: string): readonly NewsWireItem[] {
  const items: NewsWireItem[] = [];
  for (const match of body.matchAll(/<item[\s>][\s\S]*?<\/item>/gi)) {
    const block = match[0];
    const headline = tagText(block, "title");
    const rawDate = tagText(block, "pubDate") ?? tagText(block, "dc:date");
    if (headline === undefined || headline.length === 0 || rawDate === undefined) {
      continue;
    }
    const parsed = Date.parse(rawDate);
    if (!Number.isFinite(parsed)) {
      continue;
    }
    items.push({
      id: `${provider}:${new Date(parsed).toISOString()}:${headline.slice(0, 48)}`,
      headline,
      createdAt: new Date(parsed).toISOString(),
      symbols: [],
      url: tagText(block, "link") ?? "",
      provider,
    });
  }
  return items;
}

/**
 * The source pool, declared rather than hardcoded at the call site.
 *
 * A pool is not a budget. Fetching four hundred headlines costs four small HTTP reads
 * and no tokens at all: the token cost is decided later, by how many of them reach a
 * prompt. So the pool is allowed to be generous while every consumer keeps its own hard
 * ceiling, and `maxPoolItems` is the backstop that stops a misconfigured fifty-source
 * list from becoming an unbounded fetch.
 */
export type NewsWireSourceSpec = Readonly<{
  provider: string;
  url: string;
  maxItems: number;
}>;

/**
 * Default RSS wires.
 *
 * `reuters-business` and `imf-news` were removed on 2026-10-26: direct probes
 * returned HTTP 404 (Reuters served a WordPress error page, not a feed) and
 * HTTP 403 (IMF), so both had been contributing zero headlines while costing two
 * failed fetches per research run. This is recorded rather than silently dropped
 * so the removal stays auditable; re-add them if the providers restore feeds.
 */
export const DEFAULT_NEWS_WIRE_SOURCES: readonly NewsWireSourceSpec[] = Object.freeze([
  {
    provider: "cnbc-top",
    url: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
    maxItems: 60,
  },
  {
    provider: "cnbc-markets",
    url: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258",
    maxItems: 60,
  },
  {
    provider: "fed-press",
    url: "https://www.federalreserve.gov/feeds/press_all.xml",
    maxItems: 30,
  },
  {
    provider: "ecb-press",
    url: "https://www.ecb.europa.eu/rss/press.html",
    maxItems: 30,
  },
  {
    provider: "marketwatch-top",
    url: "https://feeds.marketwatch.com/marketwatch/topstories/",
    maxItems: 40,
  },
  {
    provider: "ft-world",
    url: "https://www.ft.com/rss/home",
    maxItems: 30,
  },
]);

/**
 * Resolve the pool from the environment.
 *
 * `LCX_NEWS_WIRE_SOURCES` replaces the default list when it parses as an array of
 * `{provider,url,maxItems}`. Replacing rather than extending is deliberate: an operator
 * who wants a different pool should get exactly that pool, not a union they did not ask
 * for. An invalid value falls back to the default and is reported by the caller.
 */
export function resolveNewsWireSources(env: Record<string, string | undefined>): {
  sources: readonly NewsWireSourceSpec[];
  overridden: boolean;
} {
  const raw = env.LCX_NEWS_WIRE_SOURCES?.trim();
  if (!raw) {
    return { sources: DEFAULT_NEWS_WIRE_SOURCES, overridden: false };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return { sources: DEFAULT_NEWS_WIRE_SOURCES, overridden: false };
    }
    const sources: NewsWireSourceSpec[] = [];
    for (const entry of parsed) {
      if (typeof entry !== "object" || entry === null) {
        continue;
      }
      const record = entry as { provider?: unknown; url?: unknown; maxItems?: unknown };
      if (typeof record.provider !== "string" || typeof record.url !== "string") {
        continue;
      }
      sources.push({
        provider: record.provider,
        url: record.url,
        maxItems:
          typeof record.maxItems === "number" && record.maxItems > 0
            ? Math.min(Math.floor(record.maxItems), 100)
            : 30,
      });
    }
    if (sources.length === 0) {
      return { sources: DEFAULT_NEWS_WIRE_SOURCES, overridden: false };
    }
    return { sources, overridden: true };
  } catch {
    // An unparseable override is not a reason to fetch nothing.
    return { sources: DEFAULT_NEWS_WIRE_SOURCES, overridden: false };
  }
}

/** A public RSS feed as a wire source. */
export function createRssNewsWire(options: {
  provider: string;
  url: string;
  /** Feeds are unpaginated; the cap keeps one noisy feed from swamping the wire. */
  maxItems?: number;
}): NewsWireFetch {
  return async ({ signal }, fetchImpl) => {
    const response = await fetchImpl(options.url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; LCX Agent research-only)" },
      signal,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`${options.provider} http status ${response.status}`);
    }
    const items = parseRssNewsItems(await response.text(), options.provider);
    if (items.length === 0) {
      throw new Error(`${options.provider} returned no dated item`);
    }
    return items.slice(0, options.maxItems ?? 40);
  };
}

/** Same headline twice is the same story; compare on a normalised form. */
function headlineKey(headline: string): string {
  return headline
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 120);
}

export function dedupeNewsItems(items: readonly NewsWireItem[]): readonly NewsWireItem[] {
  const seen = new Set<string>();
  const kept: NewsWireItem[] = [];
  for (const item of items) {
    const key = headlineKey(item.headline);
    if (key.length === 0 || seen.has(key)) {
      continue;
    }
    seen.add(key);
    kept.push(item);
  }
  return kept;
}

/**
 * A wire made of several sources.
 *
 * Each source succeeds or fails on its own: a feed that is down must not cost the
 * others' headlines, and the failure has to be visible in `sources` rather than folded
 * into a smaller item count. Only when every source fails does this throw, because then
 * there is genuinely no wire.
 */
export function createNewsWireChain(
  sources: readonly Readonly<{ provider: string; fetch: NewsWireFetch }>[],
  options: { limit?: number; maxPoolItems?: number } = {},
): (params: { signal: AbortSignal }, fetchImpl: typeof fetch) => Promise<NewsWireResult> {
  const poolBudget = options.maxPoolItems ?? 400;
  return async ({ signal }, fetchImpl) => {
    const settled = await Promise.all(
      sources.map(async (source) => {
        try {
          const items = await source.fetch({ limit: options.limit ?? 50, signal }, fetchImpl);
          return { provider: source.provider, status: "ok" as const, count: items.length, items };
        } catch (error) {
          return {
            provider: source.provider,
            status: "failed" as const,
            count: 0,
            items: [] as readonly NewsWireItem[],
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
    const statuses: NewsWireSourceStatus[] = settled.map((entry) => ({
      provider: entry.provider,
      status: entry.status,
      count: entry.count,
      ...("error" in entry && entry.error !== undefined
        ? { error: entry.error.slice(0, 120) }
        : {}),
    }));
    // The pool budget bounds the FETCH, not the prompt. Order is source order, so an
    // operator ordering their pool gets exactly that order in what survives.
    const items = dedupeNewsItems(settled.flatMap((entry) => entry.items)).slice(0, poolBudget);
    if (items.length === 0) {
      throw new Error(
        `news wire collected nothing: ${statuses
          .map(
            (entry) => `${entry.provider}=${entry.status}${entry.error ? `(${entry.error})` : ""}`,
          )
          .join(", ")}`,
      );
    }
    return { items, sources: statuses, pooled: items.length, poolBudget };
  };
}
