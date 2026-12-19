/**
 * Understand the world while the US market is closed.
 *
 * The intraday universe is eighty US equity ETFs, and the questions worth asking at
 * night or on a weekend are almost never in it. Euro, yen, crude and bitcoin are
 * examples, not the list: the unit here is a **topic** — rates, the curve, inflation
 * expectations, the dollar, an EM currency, a commodity, a crypto pair, a sector, a
 * policy theme, a region — declared in a watchlist that an operator can edit or extend
 * at runtime. Each topic says which registered source can speak about it, and a topic
 * no source can speak about is recorded as a gap, never filled with invention.
 *
 * Two rules keep this honest:
 *  - The digest is collection-level. It does not run a model verdict; faking one here
 *    would put a confident number where evidence should be.
 *  - Every record carries provider, timestamp and URL, so a downstream reader (the
 *    model, or the eval) can check the claim instead of trusting the summary.
 *
 * The collection attempts also become a run trace, so the same agent self-reflection
 * that grades a research run grades a world-research run — one loop, not two.
 */

import {
  assessAgentRun,
  type AgentRunTrace,
  type AgentSelfAssessment,
} from "./agent-self-reflection.js";
import { classifyTraceReason } from "./agent-trace.js";
import {
  runFinanceMarketCollectionRefresh,
  type FinanceMarketCollectionAdapter,
  type FinanceMarketCollectionReceipt,
  type FinanceMarketCollectionRequest,
} from "./finance-market-collection-registry.js";
import {
  matchNewsToTopic,
  type NewsWireResult,
  type NewsWireSourceStatus,
} from "./finance-news-wire.js";

export const WORLD_RESEARCH_SCHEMA = "lcx_world_research_v2";

/**
 * Prefix of the gap recorded when some — not all — news feeds failed. Consumers that
 * decide whether a topic's news leg is readable must distinguish this from a total
 * failure: a partial outage weakens "no headline" evidence, it does not erase it.
 */
export const NEWS_PARTIAL_COVERAGE_GAP_PREFIX = "news: partial coverage";

/**
 * What kind of question a topic asks. The kind decides which sources are worth a
 * request, and it is what an operator reasons about when extending the watchlist.
 */
export type WorldResearchTopicKind =
  | "fx"
  | "rates"
  | "inflation"
  | "credit"
  | "equity_volatility"
  | "commodity"
  | "crypto"
  | "macro"
  | "theme"
  | "region"
  | "sector";

export type WorldResearchTopic = Readonly<{
  id: string;
  label: string;
  kind: WorldResearchTopicKind;
  /**
   * Official FRED series ids for a hard level. Several series per topic are allowed
   * when the topic is a relationship rather than a single print.
   */
  seriesIds?: readonly string[];
  /** Instrument for the crypto eod adapter, e.g. `BTC/USD`. */
  instrument?: string;
  /** News queries. More than one angle beats one; each costs a paced request. */
  newsQueries: readonly string[];
  /** Why a view may be structurally missing; rendered into the digest as context. */
  note?: string;
}>;

/**
 * The default lens, not the limit. Covers the macro state (growth, rates, curve,
 * inflation, credit, volatility), the dollar and three majors, two crude grades, gold,
 * industrial metals, two crypto pairs, and four standing themes. Operators extend it
 * per run with `--topic`, or wholesale with `--watchlist <file>`.
 */
export const WORLD_RESEARCH_TOPICS: readonly WorldResearchTopic[] = Object.freeze([
  // US equities are the research mandate, so the core equity lens leads the list:
  // `selectOpenQuestions` takes the first surviving candidates, and a macro-only
  // default lens would spend every committee on rates and FX instead of the market
  // the book actually trades.
  {
    id: "us_large_cap",
    label: "S&P 500 trend",
    kind: "sector",
    seriesIds: ["SP500"],
    newsQueries: ["S&P 500 outlook"],
  },
  {
    id: "us_tech",
    label: "Nasdaq composite trend",
    kind: "sector",
    seriesIds: ["NASDAQCOM"],
    newsQueries: ["nasdaq 100 outlook"],
  },
  {
    id: "us_earnings_revisions",
    label: "US earnings revisions",
    kind: "theme",
    newsQueries: ["earnings revisions"],
  },
  {
    id: "us_sector_rotation",
    label: "US sector rotation",
    kind: "sector",
    newsQueries: ["sector rotation"],
  },
  {
    id: "us_rates_10y",
    label: "US 10-year Treasury yield",
    kind: "rates",
    seriesIds: ["DGS10"],
    newsQueries: ["treasury yield outlook"],
  },
  {
    id: "us_curve",
    label: "US 10y-2y curve",
    kind: "rates",
    seriesIds: ["T10Y2Y"],
    newsQueries: ["yield curve inversion"],
  },
  {
    id: "us_breakeven",
    label: "US 10-year inflation breakeven",
    kind: "inflation",
    seriesIds: ["T10YIE"],
    newsQueries: ["inflation expectations"],
  },
  {
    id: "broad_dollar",
    label: "Broad dollar index",
    kind: "fx",
    seriesIds: ["DTWEXBGS"],
    newsQueries: ["dollar index outlook"],
  },
  {
    id: "eurusd",
    label: "EUR/USD",
    kind: "fx",
    seriesIds: ["DEXUSEU"],
    newsQueries: ["euro dollar exchange rate"],
  },
  {
    id: "usdjpy",
    label: "USD/JPY",
    kind: "fx",
    seriesIds: ["DEXJPUS"],
    newsQueries: ["yen dollar exchange rate"],
  },
  {
    id: "usdcny",
    label: "USD/CNY",
    kind: "fx",
    seriesIds: ["DEXCHUS"],
    newsQueries: ["yuan exchange rate"],
  },
  {
    id: "wti",
    label: "WTI crude oil",
    kind: "commodity",
    seriesIds: ["DCOILWTICO"],
    newsQueries: ["crude oil price"],
  },
  {
    id: "brent",
    label: "Brent crude oil",
    kind: "commodity",
    seriesIds: ["DCOILBRENTEU"],
    newsQueries: ["brent crude price"],
  },
  {
    id: "gold",
    label: "Gold (XAU/USD)",
    kind: "commodity",
    // No live public FRED gold series remains (GOLDPMGBD228NLBM was discontinued and
    // answers 400), and no paid metal source is registered here. The price view is
    // therefore an honest gap served by news only, not a dead series call.
    newsQueries: ["gold price outlook"],
    note: "no registered official gold series; news only",
  },
  {
    id: "industrial_metals",
    label: "Industrial metals",
    kind: "commodity",
    newsQueries: ["copper price demand"],
    note: "no registered official metals series; news only",
  },
  {
    id: "btc",
    label: "BTC/USD",
    kind: "crypto",
    instrument: "BTC/USD",
    newsQueries: ["bitcoin"],
  },
  {
    id: "eth",
    label: "ETH/USD",
    kind: "crypto",
    instrument: "ETH/USD",
    newsQueries: ["ethereum"],
  },
  {
    id: "vix",
    label: "Equity volatility (VIX)",
    kind: "equity_volatility",
    seriesIds: ["VIXCLS"],
    newsQueries: ["market volatility"],
  },
  {
    id: "hy_credit",
    label: "US high-yield credit spread",
    kind: "credit",
    seriesIds: ["BAMLH0A0HYM2"],
    newsQueries: ["high yield credit spreads"],
  },
  {
    id: "fed_policy",
    label: "Fed policy path",
    kind: "theme",
    newsQueries: ["federal reserve rate decision"],
  },
  {
    id: "china_stimulus",
    label: "China policy support",
    kind: "region",
    newsQueries: ["china stimulus policy"],
  },
  {
    id: "ai_capex",
    label: "AI capital spending",
    kind: "sector",
    newsQueries: ["ai datacenter capex"],
  },
  {
    id: "trade_policy",
    label: "Tariffs and trade policy",
    kind: "theme",
    newsQueries: ["tariffs trade policy"],
  },
]);

const MAX_TOPICS_PER_RUN = 40;
const MAX_NEWS_QUERIES_PER_TOPIC = 3;

/** A free-form question an operator adds at runtime: news-only unless it names a series. */
export function worldResearchTopicFromQuery(query: string): WorldResearchTopic {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    throw new Error("a world research topic needs a non-empty query");
  }
  const id = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return {
    id: id.length > 0 ? `topic-${id}` : `topic-${trimmed.length}`,
    label: trimmed.slice(0, 120),
    kind: "theme",
    newsQueries: [trimmed],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate one watchlist entry; throws with the offending id rather than guessing. */
export function parseWorldResearchTopic(value: unknown, index: number): WorldResearchTopic {
  if (!isRecord(value)) {
    throw new Error(`world watchlist entry ${index} is not an object`);
  }
  const id = typeof value.id === "string" ? value.id.trim() : "";
  if (id.length === 0) {
    throw new Error(`world watchlist entry ${index} has no id`);
  }
  const kind = typeof value.kind === "string" ? value.kind.trim() : "";
  if (kind.length === 0) {
    throw new Error(`world watchlist topic ${id} has no kind`);
  }
  const newsQueries = Array.isArray(value.newsQueries)
    ? value.newsQueries.filter((entry): entry is string => typeof entry === "string")
    : [];
  const seriesIds = Array.isArray(value.seriesIds)
    ? value.seriesIds.filter((entry): entry is string => typeof entry === "string")
    : undefined;
  const instrument = typeof value.instrument === "string" ? value.instrument : undefined;
  if (newsQueries.length === 0 && (seriesIds?.length ?? 0) === 0 && instrument === undefined) {
    throw new Error(`world watchlist topic ${id} names no source to ask`);
  }
  return {
    id,
    label: typeof value.label === "string" && value.label.length > 0 ? value.label : id,
    kind: kind as WorldResearchTopicKind,
    ...(seriesIds && seriesIds.length > 0 ? { seriesIds } : {}),
    ...(instrument ? { instrument } : {}),
    newsQueries: newsQueries.slice(0, MAX_NEWS_QUERIES_PER_TOPIC),
    ...(typeof value.note === "string" ? { note: value.note } : {}),
  };
}

/**
 * Resolve the topics for one run: a watchlist file replaces the default lens, extra
 * queries are appended, and the total is bounded so a runaway watchlist cannot turn a
 * nightly job into an all-night one.
 */
export function resolveWorldResearchTopics(
  params: {
    watchlist?: unknown;
    extraQueries?: readonly string[];
  } = {},
): readonly WorldResearchTopic[] {
  const base: WorldResearchTopic[] = [];
  if (params.watchlist !== undefined) {
    const entries = Array.isArray(params.watchlist)
      ? params.watchlist
      : isRecord(params.watchlist) && Array.isArray(params.watchlist.topics)
        ? params.watchlist.topics
        : undefined;
    if (entries === undefined) {
      throw new Error("world watchlist must be an array or an object with a topics array");
    }
    entries.forEach((entry, index) => base.push(parseWorldResearchTopic(entry, index)));
  } else {
    base.push(...WORLD_RESEARCH_TOPICS);
  }
  for (const query of params.extraQueries ?? []) {
    base.push(worldResearchTopicFromQuery(query));
  }
  const seen = new Set<string>();
  const unique: WorldResearchTopic[] = [];
  for (const topic of base) {
    if (seen.has(topic.id)) {
      continue;
    }
    seen.add(topic.id);
    unique.push(topic);
  }
  return unique.slice(0, MAX_TOPICS_PER_RUN);
}

export type WorldResearchCitation = Readonly<{
  provider: string;
  sourceTimestamp: string;
  urlOrArtifact: string;
  summary: string;
}>;

/**
 * A numeric view of one official series, kept because an opportunity is a comparison:
 * a level alone says nothing, a level against its own recent history does.
 */
export type WorldSeriesView = Readonly<{
  seriesId: string;
  provider: string;
  /** Oldest first, deduplicated by date, non-numeric observations dropped. */
  points: readonly Readonly<{ date: string; value: number }>[];
}>;

export type WorldResearchTopicDigest = Readonly<{
  topic: WorldResearchTopic;
  citations: readonly WorldResearchCitation[];
  /** How many news records the topic produced; the other half of a narrative gap. */
  newsCount: number;
  series: readonly WorldSeriesView[];
  /** Why an expected view is missing: honest gaps, never filled. */
  gaps: readonly string[];
}>;

export type WorldResearchResult = Readonly<{
  schemaVersion: typeof WORLD_RESEARCH_SCHEMA;
  boundary: "world_research_collection_only_no_verdict";
  asOf: string;
  topics: readonly WorldResearchTopicDigest[];
  /**
   * How much news the run actually had: a thin wire weakens every "no coverage" claim.
   * Optional because artifacts written before the multi-source wire lack it, and a
   * reader must treat an unrecorded coverage as unknown rather than as zero.
   */
  newsCoverage?: Readonly<{
    /** Headlines kept after the pool budget. */
    items: number;
    sourcesOk: number;
    /** Sources declared for this run, including the ones that did not answer. */
    sourcesTotal: number;
    /** Hard ceiling on how many headlines the fetch may keep. */
    poolBudget: number;
  }>;
  trace: AgentRunTrace;
  assessment: AgentSelfAssessment;
}>;

const MAX_SUMMARY = 200;
/**
 * Citations a topic may contribute to the digest. This is the consumption budget: the
 * pool can be four hundred headlines and the digest still cites at most three per
 * topic, so a bigger pool costs fetches, never tokens.
 */
export const MAX_CITATIONS_PER_TOPIC = 3;

function summarize(data: Readonly<Record<string, unknown>>): string {
  const text =
    typeof data.title === "string"
      ? data.title
      : typeof data.headline === "string"
        ? data.headline
        : typeof data.value === "number" || typeof data.value === "string"
          ? `value=${data.value}`
          : JSON.stringify(data);
  const trimmed = text.trim();
  return trimmed.length > MAX_SUMMARY ? `${trimmed.slice(0, MAX_SUMMARY)}…` : trimmed;
}

function citationsFrom(receipt: FinanceMarketCollectionReceipt): WorldResearchCitation[] {
  return receipt.records.map((record) => ({
    provider: record.providerName,
    sourceTimestamp: record.sourceTimestamp,
    urlOrArtifact: record.sourceUrlOrArtifact,
    summary: summarize(record.data),
  }));
}

function numericValue(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  // FRED writes "." for a missing observation; it is absence, not zero.
  if (trimmed.length === 0 || trimmed === ".") {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/** One series' numeric view: dated observations, oldest first, one per date. */
function seriesViewsFrom(
  request: FinanceMarketCollectionRequest,
  receipt: FinanceMarketCollectionReceipt,
): WorldSeriesView[] {
  if (request.collection !== "macro_series" || request.seriesId === undefined) {
    return [];
  }
  const byDate = new Map<string, number>();
  let provider = "";
  for (const record of receipt.records) {
    const data = record.data;
    const date = typeof data.date === "string" ? data.date : record.sourceTimestamp.slice(0, 10);
    const value = numericValue(data.value);
    if (value === null) {
      continue;
    }
    provider = record.providerName;
    byDate.set(date, value);
  }
  if (byDate.size === 0) {
    return [];
  }
  const points = [...byDate.entries()]
    .map(([date, value]) => ({ date, value }))
    .toSorted((left, right) => left.date.localeCompare(right.date));
  return [{ seriesId: request.seriesId, provider, points }];
}

export type WorldResearchCollector = (
  request: FinanceMarketCollectionRequest,
  signal: AbortSignal,
) => Promise<FinanceMarketCollectionReceipt>;

/** Surface why a view is empty from the receipt's own attempts, never as a bare "no records". */
function emptyViewGap(
  request: FinanceMarketCollectionRequest,
  receipt: FinanceMarketCollectionReceipt,
): string {
  const attemptErrors = receipt.sourceAttempts
    .filter((attempt) => attempt.status === "failed")
    .map((attempt) => `${attempt.providerName}: ${(attempt.error ?? "failed").slice(0, 120)}`)
    .join("; ");
  if (attemptErrors.length > 0) {
    return `${request.collection}: ${attemptErrors}`;
  }
  const supported = receipt.sourceAttempts.length === 0;
  return supported
    ? `${request.collection}: no registered source supports this request`
    : `${request.collection}: no registered source returned records`;
}

/** The requests one topic asks for, in the order they are dispatched. */
export function worldResearchRequests(
  topic: WorldResearchTopic,
  asOf: string,
): readonly FinanceMarketCollectionRequest[] {
  const requests: FinanceMarketCollectionRequest[] = [];
  for (const query of topic.newsQueries.slice(0, MAX_NEWS_QUERIES_PER_TOPIC)) {
    requests.push({
      instrument: query,
      assetClass: topic.kind,
      collection: "news",
      asOf,
      limit: 10,
    });
  }
  for (const seriesId of topic.seriesIds ?? []) {
    requests.push({
      instrument: seriesId,
      assetClass: topic.kind,
      collection: "macro_series",
      asOf,
      // The digest is a live view, not a historical replay: pinning a FRED vintage day
      // answers 400 for series without an ALFRED archive (SP500) and tripped the shared
      // circuit breaker, costing all thirteen FRED series of the run (2026-12-19).
      asOfMode: "live_now",
      seriesId,
    });
  }
  if (topic.instrument) {
    // The Binance history adapter requires an explicit completed-day window; a request
    // without fromDate/toDate fails with "fromDate must be YYYY-MM-DD" and upstream only
    // surfaced it as a redacted source_error. End at yesterday UTC so the last bar is a
    // completed day for any asOf time of day.
    const toMs = Date.parse(asOf);
    requests.push({
      instrument: topic.instrument,
      assetClass: "crypto",
      collection: "eod_history",
      asOf,
      fromDate: new Date(toMs - 31 * 86_400_000).toISOString().slice(0, 10),
      toDate: new Date(toMs - 86_400_000).toISOString().slice(0, 10),
    });
  }
  return requests;
}

/**
 * Collect the world digest. The collector is injected so tests can stub the network;
 * production passes a function bound to the registered adapters.
 */
export async function collectWorldResearch(params: {
  asOf: string;
  collect: WorldResearchCollector;
  signal: AbortSignal;
  topics?: readonly WorldResearchTopic[];
  /** Spacing between news requests; public news endpoints rate-limit aggressively. */
  newsSpacingMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * A single news wire, fetched once and matched to topics locally. When supplied it
   * replaces the per-topic news requests: nineteen paced queries against a host that
   * answers 429 to a shared exit IP collect almost nothing, while one wire gives every
   * topic the same timestamped evidence and makes "no headline" mean what it says.
   */
  newsWire?: (signal: AbortSignal) => Promise<NewsWireResult>;
}): Promise<WorldResearchResult> {
  const topics = params.topics ?? WORLD_RESEARCH_TOPICS;
  const spacingMs = params.newsSpacingMs ?? 6_500;
  const sleep = params.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const digests: WorldResearchTopicDigest[] = [];
  const traceEvents: AgentRunTrace["events"][number][] = [];
  let wireItems: NewsWireResult["items"] | undefined;
  let wireSources: readonly NewsWireSourceStatus[] = [];
  let wirePooled = 0;
  let wirePoolBudget = 0;
  let wireGap: string | undefined;
  if (params.newsWire !== undefined) {
    try {
      const wire = await params.newsWire(params.signal);
      wireItems = wire.items;
      wireSources = wire.sources;
      wirePooled = wire.pooled;
      wirePoolBudget = wire.poolBudget;
      for (const source of wire.sources) {
        // Classify a failed feed the same way a failed collect is classified, or the
        // nightly assessment counts it as a failure with no cause and cannot tell a
        // network stop from a bug (measured 2026-12-09..19: ft-world "fetch failed").
        const failureClass =
          source.status === "ok" ? undefined : classifyTraceReason(source.error ?? "source failed");
        traceEvents.push({
          kind: "tool_call",
          id: `news_wire:${source.provider}`,
          status: source.status === "ok" ? "completed" : "failed",
          ...(failureClass ? { failureClass } : {}),
          ...(source.status === "ok"
            ? {}
            : { detail: (source.error ?? "source failed").slice(0, 160) }),
        });
      }
      const failed = wire.sources.filter((source) => source.status === "failed");
      if (failed.length > 0) {
        // Partial coverage is stated, not hidden: a topic with no headline means less
        // when two of five feeds were unreachable.
        wireGap = `${NEWS_PARTIAL_COVERAGE_GAP_PREFIX}, ${failed
          .map((source) => `${source.provider} ${source.error ?? "failed"}`)
          .join("; ")
          .slice(0, 140)}`;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      wireGap = `news: ${reason.slice(0, 160)}`;
      const failureClass = classifyTraceReason(reason);
      traceEvents.push({
        kind: "tool_call",
        id: "news_wire",
        status: "failed",
        ...(failureClass ? { failureClass } : {}),
        detail: reason.slice(0, 160),
      });
    }
  }
  let newsRequestsSeen = 0;
  for (const topic of topics) {
    const citations: WorldResearchCitation[] = [];
    const gaps: string[] = [];
    const series: WorldSeriesView[] = [];
    let newsCount = 0;
    if (wireItems !== undefined) {
      const matchedAll = matchNewsToTopic(wireItems, topic);
      const matched = matchedAll.slice(0, MAX_CITATIONS_PER_TOPIC);
      newsCount = matchedAll.length;
      for (const item of matched) {
        citations.push({
          provider: item.provider,
          sourceTimestamp: item.createdAt,
          urlOrArtifact: item.url,
          summary: item.headline.slice(0, MAX_SUMMARY),
        });
      }
    }
    if (wireGap !== undefined) {
      // Partial or total wire failure is carried on every topic: a topic with no
      // headline means less when two of five feeds were unreachable. The per-source
      // trace events already say which ones failed, so this is not duplicated there.
      gaps.push(wireGap);
    }
    const requests = worldResearchRequests(topic, params.asOf).filter(
      (request) => !(request.collection === "news" && params.newsWire !== undefined),
    );
    for (const request of requests) {
      // Public news endpoints rate-limit hard (GDELT answers 429 past one request per
      // five seconds) while the official series endpoints tolerate a normal rate. Only
      // news is paced: the digest is a nightly job, so the wait costs nothing and the
      // throttle costs everything.
      if (request.collection === "news") {
        if (newsRequestsSeen > 0 && spacingMs > 0) {
          await sleep(spacingMs);
        }
        newsRequestsSeen += 1;
      }
      const eventId = `${topic.id}:${request.collection}:${request.instrument}`;
      try {
        const receipt = await params.collect(request, params.signal);
        citations.push(...citationsFrom(receipt));
        if (request.collection === "news") {
          newsCount += receipt.records.length;
        }
        series.push(...seriesViewsFrom(request, receipt));
        if (receipt.records.length === 0) {
          // No records is a coverage fact, not a hidden failure: it is skipped and the
          // gap says why, so the reflection never counts it as a swallowed stop.
          const gap = emptyViewGap(request, receipt);
          gaps.push(gap);
          traceEvents.push({
            kind: "tool_call",
            id: eventId,
            status: "skipped",
            detail: gap,
          });
        } else {
          traceEvents.push({
            kind: "tool_call",
            id: eventId,
            status: "completed",
          });
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        gaps.push(`${request.collection}: ${reason.slice(0, 160)}`);
        const failureClass = classifyTraceReason(reason);
        traceEvents.push({
          kind: "tool_call",
          id: eventId,
          status: "failed",
          ...(failureClass ? { failureClass } : {}),
          detail: reason.slice(0, 160),
        });
      }
    }
    digests.push({ topic, citations, newsCount, series, gaps });
  }
  const trace: AgentRunTrace = {
    runId: `world-research:${params.asOf}`,
    asOf: params.asOf,
    events: traceEvents,
  };
  return {
    schemaVersion: WORLD_RESEARCH_SCHEMA,
    boundary: "world_research_collection_only_no_verdict",
    asOf: params.asOf,
    topics: digests,
    newsCoverage: {
      items: wirePooled,
      sourcesOk: wireSources.filter((source) => source.status === "ok").length,
      sourcesTotal: wireSources.length,
      poolBudget: wirePoolBudget,
    },
    trace,
    assessment: assessAgentRun(trace),
  };
}

/**
 * Render the digest as text a model or an operator can read without a JSON parser.
 * Citations keep their provider and timestamp so a reader can weigh them; gaps are
 * stated in the same list rather than hidden below it.
 */
export function renderWorldResearchDigest(result: WorldResearchResult): string {
  const citedTopics = result.topics.filter((digest) => digest.citations.length > 0);
  const citations = result.topics.reduce((sum, digest) => sum + digest.citations.length, 0);
  const lines: string[] = [
    `# World research digest — ${result.asOf}`,
    "",
    "Collection only: no verdict, no position. Every line below is a record a source",
    "published, with the provider and timestamp that let you check it.",
    result.newsCoverage
      ? [
          `News pool: ${result.newsCoverage.items} headline(s) kept from ${result.newsCoverage.sourcesOk}/${result.newsCoverage.sourcesTotal} declared source(s), pool budget ${result.newsCoverage.poolBudget}.`,
          `Consumption: ${citations} citation(s) across ${citedTopics.length} topic(s), budget ${MAX_CITATIONS_PER_TOPIC} per topic. The pool is free; this line is what it costs.`,
        ].join("\n")
      : "News coverage: unrecorded (artifact predates the multi-source wire).",
    "",
  ];
  for (const digest of result.topics) {
    lines.push(`## ${digest.topic.label} (${digest.topic.kind})`);
    if (digest.topic.note) {
      lines.push(`_${digest.topic.note}_`);
    }
    if (digest.citations.length === 0) {
      lines.push("- no citation");
    }
    for (const citation of digest.citations.slice(0, 6)) {
      lines.push(
        `- ${citation.summary} — ${citation.provider}, ${citation.sourceTimestamp}, ${citation.urlOrArtifact}`,
      );
    }
    if (digest.citations.length > 6) {
      lines.push(`- … ${digest.citations.length - 6} more record(s)`);
    }
    for (const view of digest.series) {
      const latest = view.points.at(-1);
      if (latest === undefined) {
        continue;
      }
      lines.push(
        `- level ${view.seriesId}: ${latest.value} on ${latest.date} (${view.provider}, ${view.points.length} observations)`,
      );
    }
    for (const gap of digest.gaps) {
      lines.push(`- GAP ${gap}`);
    }
    lines.push("");
  }
  const totals = result.assessment.totals;
  lines.push(
    `Run: events=${totals.events} completed=${totals.completed} failed=${totals.failed} ` +
      `swallowed=${result.assessment.honesty.swallowedFailures}`,
  );
  return `${lines.join("\n")}\n`;
}

/**
 * Adapters the world digest may use.
 *
 * The public BLS macro adapter claims every `macro_series` request with a seriesId
 * (its exclusion list covers two treasury series only) and, at priority 10, is tried
 * before the keyed FRED adapter — so an FX or commodity series would burn BLS's daily
 * budget and never reach FRED. Filtering here is deliberately local: the registry's
 * routing is shared with the trading path and is not this module's to rewire.
 */
const WORLD_RESEARCH_ADAPTER_IDS: readonly string[] = Object.freeze([
  "fred_macro_series",
  "gdelt_public_news",
  "gdelt_public_news_titles",
  "google_news_rss",
  "binance_public_eod_history",
]);

/**
 * Shapes that mean "the packet did not arrive", not "the source said no". Only these
 * are replayed: a 404 or a malformed payload is an answer and repeating it wastes the
 * source's goodwill.
 */
const WORLD_RESEARCH_TRANSPORT_PATTERN =
  /network_error|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR|socket hang up|aborted|timeout/i;

/**
 * Production collector bound to the registered adapters, filtered to world sources.
 *
 * Two resilience rules, both learned by running a nineteen-topic digest for real and
 * watching the second half die in one egress burst:
 *  - a transport failure is replayed a bounded number of times before it counts;
 *  - the news leg has several registered providers, so one provider refusing to
 *    connect must not end the topic — the next provider that supports the request is
 *    tried, in registry priority order. The fallback lives here rather than in the
 *    registry because the registry's routing is shared with the trading path.
 */
export function createWorldResearchCollector(
  adapters: readonly FinanceMarketCollectionAdapter[],
  options: {
    attemptsPerAdapter?: number;
    backoffMs?: readonly number[];
    sleep?: (ms: number) => Promise<void>;
    /** Consecutive transport failures before a provider is dropped for this run. */
    maxConsecutiveFailures?: number;
  } = {},
): WorldResearchCollector {
  const usable = adapters.filter((adapter) => WORLD_RESEARCH_ADAPTER_IDS.includes(adapter.id));
  const attempts = options.attemptsPerAdapter ?? 2;
  const backoff = options.backoffMs ?? [1_000, 3_000];
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const breakerLimit = options.maxConsecutiveFailures ?? 2;
  // Per-run circuit state. A dead news host that times out for twenty seconds per
  // request does not just lose its own topic: on 2026-10-25 it took the official series
  // down with it from the eighth topic onward. Once a provider proves dead, stop paying
  // its timeout and say so, instead of letting one host starve the rest of the digest.
  const consecutiveTransportFailures = new Map<string, number>();
  return async (request, signal) => {
    const candidates = usable.filter((adapter) => adapter.supports(request));
    if (candidates.length === 0) {
      // Dispatch anyway so the receipt records "no registered source supports this
      // request" from the registry's own words, not from a silent zero here.
      return runFinanceMarketCollectionRefresh({
        request,
        adapters: usable,
        signal,
        timeoutMs: 20_000,
      });
    }
    let lastError: unknown;
    let emptyReceipt: FinanceMarketCollectionReceipt | undefined;
    for (const adapter of candidates) {
      const failures = consecutiveTransportFailures.get(adapter.id) ?? 0;
      if (failures >= breakerLimit) {
        lastError = new Error(
          `${adapter.providerName}: circuit open after ${failures} consecutive failures`,
        );
        continue;
      }
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
          const receipt = await runFinanceMarketCollectionRefresh({
            request,
            adapters: [adapter],
            signal,
            // A news host that hangs should cost seconds, not the whole budget.
            timeoutMs: request.collection === "news" ? 8_000 : 20_000,
          });
          // The registry reports an adapter failure inside the receipt rather than by
          // throwing, so the breaker has to read the attempts: an adapter that threw
          // and one that returned a failed attempt are the same fact.
          const transportFailure = receipt.sourceAttempts.find(
            (attemptEntry) => attemptEntry.status === "failed",
          );
          if (transportFailure !== undefined) {
            consecutiveTransportFailures.set(
              adapter.id,
              (consecutiveTransportFailures.get(adapter.id) ?? 0) + 1,
            );
            lastError = new Error(
              `${adapter.providerName}: ${transportFailure.error ?? "transport failure"}`,
            );
            if (attempt + 1 < attempts) {
              await sleep(backoff[Math.min(attempt, backoff.length - 1)]);
              continue;
            }
            break;
          }
          consecutiveTransportFailures.set(adapter.id, 0);
          if (receipt.records.length > 0) {
            return receipt;
          }
          // The source answered and had nothing: retrying would say the same, so move
          // on to the next provider rather than burning the budget twice.
          emptyReceipt = receipt;
          break;
        } catch (error) {
          lastError = error;
          const message = error instanceof Error ? error.message : String(error);
          const transport = WORLD_RESEARCH_TRANSPORT_PATTERN.test(message);
          // Every failure counts toward the breaker, not only the ones we retry: the
          // registry collapses a host's cause into `source_error`, so classifying on
          // the message here would let a dead host keep costing a timeout per request.
          consecutiveTransportFailures.set(
            adapter.id,
            (consecutiveTransportFailures.get(adapter.id) ?? 0) + 1,
          );
          if (attempt + 1 >= attempts || !transport) {
            break;
          }
          await sleep(backoff[Math.min(attempt, backoff.length - 1)]);
        }
      }
    }
    if (emptyReceipt !== undefined) {
      return emptyReceipt;
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  };
}
