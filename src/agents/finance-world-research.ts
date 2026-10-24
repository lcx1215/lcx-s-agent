/**
 * Understand the world while the US market is closed.
 *
 * The intraday universe is eighty US equity ETFs; the questions that matter at night
 * and on weekends are usually not in it — where the euro and the yen are going, what
 * gold and crude are doing, what bitcoin is doing. This module gathers those from the
 * same registered sources the research pipeline uses (GDELT news, FRED official
 * series, Binance public crypto history) and writes a cited digest: every record
 * carries its provider, timestamp and URL, and an asset no registered source can
 * speak about is recorded as a gap, never filled with invention.
 *
 * The digest is deliberately collection-level: it does not run the model committee.
 * The LLM synthesis layer reads this artifact; faking a verdict here would put a
 * confident number where evidence should be.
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

export const WORLD_RESEARCH_SCHEMA = "lcx_world_research_v1";

export type WorldResearchAsset = Readonly<{
  id: string;
  label: string;
  assetClass: string;
  /** FRED series for official macro levels; absent for assets with no registered series source. */
  seriesId?: string;
  /** Instrument passed to the crypto eod adapter. */
  instrument?: string;
  /** Keyword for the news adapters. */
  newsKeyword: string;
}>;

export const WORLD_RESEARCH_ASSETS: readonly WorldResearchAsset[] = Object.freeze([
  {
    id: "eurusd",
    label: "EUR/USD",
    assetClass: "fx",
    seriesId: "DEXUSEU",
    newsKeyword: "euro dollar exchange rate",
  },
  {
    id: "usdjpy",
    label: "USD/JPY",
    assetClass: "fx",
    seriesId: "DEXJPUS",
    newsKeyword: "yen dollar exchange rate",
  },
  {
    id: "gold",
    label: "Gold (XAU/USD)",
    assetClass: "commodity",
    // No live public FRED gold series remains (GOLDPMGBD228NLBM was discontinued and
    // answers 400), and the paid metal sources are not registered here. The price view
    // is therefore an honest gap served by news only, not a dead series call.
    newsKeyword: "gold price outlook",
  },
  {
    id: "wti",
    label: "WTI crude oil",
    assetClass: "commodity",
    seriesId: "DCOILWTICO",
    newsKeyword: "crude oil price",
  },
  {
    id: "btc",
    label: "BTC/USD",
    assetClass: "crypto",
    instrument: "BTC/USD",
    newsKeyword: "bitcoin",
  },
]);

export type WorldResearchCitation = Readonly<{
  provider: string;
  sourceTimestamp: string;
  urlOrArtifact: string;
  summary: string;
}>;

export type WorldResearchAssetDigest = Readonly<{
  asset: WorldResearchAsset;
  citations: readonly WorldResearchCitation[];
  /** Why an expected view is missing: honest gaps, never filled. */
  gaps: readonly string[];
}>;

export type WorldResearchResult = Readonly<{
  schemaVersion: typeof WORLD_RESEARCH_SCHEMA;
  boundary: "world_research_collection_only_no_verdict";
  asOf: string;
  assets: readonly WorldResearchAssetDigest[];
  trace: AgentRunTrace;
  assessment: AgentSelfAssessment;
}>;

const MAX_SUMMARY = 200;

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

/**
 * Collect the world digest. The collector is injected so tests can stub the network;
 * production passes a function bound to the registered adapters.
 */
export async function collectWorldResearch(params: {
  asOf: string;
  collect: WorldResearchCollector;
  signal: AbortSignal;
  assets?: readonly WorldResearchAsset[];
  /** Spacing between requests; public news endpoints rate-limit aggressively. */
  requestSpacingMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<WorldResearchResult> {
  const assets = params.assets ?? WORLD_RESEARCH_ASSETS;
  const spacingMs = params.requestSpacingMs ?? 11_000;
  const sleep = params.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const digests: WorldResearchAssetDigest[] = [];
  const traceEvents: AgentRunTrace["events"][number][] = [];
  let requestIndex = 0;
  for (const asset of assets) {
    const citations: WorldResearchCitation[] = [];
    const gaps: string[] = [];
    const requests: FinanceMarketCollectionRequest[] = [
      {
        instrument: asset.newsKeyword,
        assetClass: asset.assetClass,
        collection: "news",
        asOf: params.asOf,
        limit: 10,
      },
    ];
    if (asset.seriesId) {
      requests.push({
        instrument: asset.seriesId,
        assetClass: asset.assetClass,
        collection: "macro_series",
        asOf: params.asOf,
        seriesId: asset.seriesId,
      });
    }
    if (asset.instrument) {
      requests.push({
        instrument: asset.instrument,
        assetClass: "crypto",
        collection: "eod_history",
        asOf: params.asOf,
      });
    }
    for (const request of requests) {
      // Public news endpoints rate-limit hard (GDELT answers 429 past one request per
      // five seconds); the digest is a nightly job, so pacing costs nothing and the
      // throttle costs everything.
      if (requestIndex > 0 && spacingMs > 0) {
        await sleep(spacingMs);
      }
      requestIndex += 1;
      try {
        const receipt = await params.collect(request, params.signal);
        citations.push(...citationsFrom(receipt));
        if (receipt.records.length === 0) {
          // No records is a coverage fact, not a hidden failure: it is skipped and the
          // gap says why, so the reflection never counts it as a swallowed stop.
          gaps.push(emptyViewGap(request, receipt));
          traceEvents.push({
            kind: "tool_call",
            id: `${asset.id}:${request.collection}`,
            status: "skipped",
            detail: emptyViewGap(request, receipt),
          });
        } else {
          traceEvents.push({
            kind: "tool_call",
            id: `${asset.id}:${request.collection}`,
            status: "completed",
          });
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        gaps.push(`${request.collection}: ${reason.slice(0, 160)}`);
        traceEvents.push({
          kind: "tool_call",
          id: `${asset.id}:${request.collection}`,
          status: "failed",
          ...(classifyTraceReason(reason) ? { failureClass: classifyTraceReason(reason) } : {}),
          detail: reason.slice(0, 160),
        });
      }
    }
    digests.push({ asset, citations, gaps });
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
    assets: digests,
    trace,
    assessment: assessAgentRun(trace),
  };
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

/** Production collector bound to the registered adapters, filtered to world sources. */
export function createWorldResearchCollector(
  adapters: readonly FinanceMarketCollectionAdapter[],
): WorldResearchCollector {
  const usable = adapters.filter((adapter) => WORLD_RESEARCH_ADAPTER_IDS.includes(adapter.id));
  return (request, signal) =>
    runFinanceMarketCollectionRefresh({
      request,
      adapters: usable,
      signal,
      timeoutMs: 20_000,
    });
}
