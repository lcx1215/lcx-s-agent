import { randomUUID } from "node:crypto";
import {
  ApiCallError,
  apiSourceErrorText,
  runApiSourceCall,
  type ApiSourceGovernanceRegistry,
  type ApiCallReceipt,
  type ApiTransportOptions,
} from "./api-call-contract.js";
import { financeReuseTimestamp } from "./finance-cache-provenance.js";
import { resolveFinanceCredentialEnv } from "./finance-credential-env.js";
import {
  FINANCE_LIVE_NOW_MAX_FUTURE_SKEW_MINUTES,
  type FinanceAsOfMode,
  type FinanceDataDelayStatus,
  type FinanceDataProviderRole,
  type FinanceDataSourceFamily,
} from "./finance-data-gateway.js";
import { createDeepseekSearchAdapter } from "./finance-deepseek-search-source.js";
import { createDeribitPublicCollectionAdapters } from "./finance-deribit-collection.js";
import { financeEodSessionDate } from "./finance-eod-session-date.js";
import {
  createBinancePublicEodHistoryCollectionAdapter,
  createFredPublicIndexHistoryCollectionAdapter,
  createGoogleNewsRssCollectionAdapter,
  createGdeltPublicNewsCollectionAdapter,
  createYahooPublicEodHistoryCollectionAdapter,
  createYahooFinanceRssCollectionAdapter,
  createChinaReachableUsEodHistoryCollectionAdapter,
} from "./finance-free-market-collection-adapters.js";
import { createGdeltNewsTitlesAdapter } from "./finance-gdelt-news-titles.js";
import { resolveFinanceFetch, type FetchImpl } from "./finance-live-market-source.js";
import { assessFinanceNewsEntity } from "./finance-news-entity.js";
import {
  financeProviderId,
  financeSourceQuotaRejectedBeforeDispatch,
  mapFinanceSourceLanes,
} from "./finance-source-scheduler.js";
import { createSecAnnualOperatingStatementsAdapter } from "./finance-us-equity-source-adapters.js";

export {
  createBinancePublicEodHistoryCollectionAdapter,
  createFredPublicIndexHistoryCollectionAdapter,
  createFmpFreeBasicEodCollectionAdapter,
  createFmpFreeBasicProfileCollectionAdapter,
  createGoogleNewsRssCollectionAdapter,
  createGdeltPublicNewsCollectionAdapter,
  createYahooPublicEodHistoryCollectionAdapter,
  createYahooFinanceRssCollectionAdapter,
  createChinaReachableUsEodHistoryCollectionAdapter,
} from "./finance-free-market-collection-adapters.js";

import { createRegisteredCapabilityAdapters } from "./finance-registered-capability-adapters.js";

const SEC_USER_AGENT = "LCX Agent research-only contact=local";

export const FINANCE_MARKET_COLLECTION_SCHEMA_VERSION = "lcx_finance_market_collection_v1" as const;
export const FINANCE_MARKET_COLLECTION_MAX_RECORDS = 260;
export const FINANCE_EOD_HISTORY_MAX_RECORDS = 280;

export const FINANCE_MARKET_COLLECTION_KINDS = [
  "news",
  "options_chain",
  "dividends",
  "splits",
  "macro_series",
  "sec_filings",
  "company_profile",
  "eod_history",
  "financial_statements",
  "earnings",
  "analyst_estimates",
  "ownership",
  "etf_holdings",
  "market_reference",
  "valuation",
  "technical_indicators",
  "event_calendar",
  "transcripts",
  "bulk_dataset",
] as const;
export type FinanceMarketCollectionKind = (typeof FINANCE_MARKET_COLLECTION_KINDS)[number];

export type FinanceMarketCollectionRequest = Readonly<{
  instrument: string;
  assetClass: string;
  collection: FinanceMarketCollectionKind;
  asOf: string;
  asOfMode?: FinanceAsOfMode;
  seriesId?: string;
  fromDate?: string;
  toDate?: string;
  /** Options only: keep the limited page on contracts near the underlying's price. */
  strikePriceGte?: number;
  strikePriceLte?: number;
  limit?: number;
}>;

export type FinanceMarketCollectionItem = Readonly<{
  itemId: string;
  collection: FinanceMarketCollectionKind;
  providerName: string;
  providerRole: FinanceDataProviderRole;
  sourceFamily: FinanceDataSourceFamily;
  sourceTimestamp: string;
  observedAt: string;
  delayStatus: FinanceDataDelayStatus;
  sourceUrlOrArtifact: string;
  data: Readonly<Record<string, unknown>>;
}>;

export type FinanceMarketCollectionAdapter = Readonly<{
  id: string;
  providerName: string;
  providerRole: FinanceDataProviderRole;
  priority: number;
  /** Representative discovery request; does not override a user request. */
  sampleRequest?: Pick<
    FinanceMarketCollectionRequest,
    "instrument" | "assetClass" | "collection" | "seriesId"
  >;
  /** Opaque identity of the actual read endpoint, query and authorization; no raw material. */
  accessScopeForRequest?: (request: FinanceMarketCollectionRequest) => string;
  /** Read-only preflight; dispatch still rechecks the shared quota and access gates. */
  unavailableForRequest?: (
    request: FinanceMarketCollectionRequest,
    signal: AbortSignal,
  ) => Promise<ApiCallError | undefined>;
  supports: (request: FinanceMarketCollectionRequest) => boolean;
  collect: (
    request: FinanceMarketCollectionRequest,
    signal: AbortSignal,
  ) => Promise<readonly FinanceMarketCollectionItem[]>;
}>;

export type FinanceMarketCollectionAttempt = Readonly<{
  adapterId: string;
  providerName: string;
  providerRole: FinanceDataProviderRole;
  priority: number;
  status: "succeeded" | "failed";
  recordCount: number;
  latencyMs: number;
  error?: string;
  apiCalls?: readonly ApiCallReceipt[];
}>;

export type FinanceMarketCollectionReceipt = Readonly<{
  schemaVersion: typeof FINANCE_MARKET_COLLECTION_SCHEMA_VERSION;
  refreshId: string;
  boundary: "finance_market_collection_research_only";
  request: FinanceMarketCollectionRequest;
  status: "ready" | "needs_review" | "blocked";
  records: readonly FinanceMarketCollectionItem[];
  sourceAttempts: readonly FinanceMarketCollectionAttempt[];
  selectedSourceIds: readonly string[];
  missingEvidence: readonly string[];
  requiredNextSteps: readonly string[];
  adaptersCalled: boolean;
  notTouched: readonly string[];
}>;

export type FinanceMarketCollectionRegistryInspection = Readonly<{
  schemaVersion: typeof FINANCE_MARKET_COLLECTION_SCHEMA_VERSION;
  boundary: "finance_market_collection_registry_local_only";
  request: FinanceMarketCollectionRequest;
  candidateAdapters: readonly Readonly<{
    id: string;
    providerName: string;
    providerRole: FinanceDataProviderRole;
    priority: number;
  }>[];
  noNetworkCalled: true;
}>;

export type FinanceMarketCollectionRegistryOptions = Readonly<{
  fetchImpl?: FetchImpl;
  /** Optional evidence sink; receives credential-redacted provider bodies. */
  captureRawResponse?: (
    response: Readonly<{
      adapterId: string;
      sourceUrlOrArtifact: string;
      observedAt: string;
      httpStatus: number;
      body: string;
    }>,
  ) => Promise<string>;
  massiveApiKey?: string;
  finnhubApiKey?: string;
  fredApiKey?: string;
  fmpApiKey?: string;
  alphaVantageApiKey?: string;
  coinGeckoApiKey?: string;
  twelveDataApiKey?: string;
  alpacaApiKeyId?: string;
  alpacaApiSecretKey?: string;
  alpacaDataFeed?: string;
  /** Yahoo public endpoints are opt-in because automated traffic may be rejected. */
  includeYahooPublicSources?: boolean;
  /** DeepSeek's own Search API; absent means the source is not offered. */
  deepseekSearchApiKey?: string;
  deepseekSearchBaseUrl?: string;
  additionalAdapters?: readonly FinanceMarketCollectionAdapter[];
}>;

class FinanceMarketCollectionAdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FinanceMarketCollectionAdapterError";
  }
}

function requiredText(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`${label} required`);
  }
  return normalized;
}

function textValue(value: unknown): string {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : "";
}

function assertIsoTimestamp(value: string, label: string): string {
  const normalized = requiredText(value, label);
  if (!Number.isFinite(Date.parse(normalized))) {
    throw new Error(`${label} must be an ISO timestamp`);
  }
  return normalized;
}

function assertIsoDate(value: string | undefined, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const normalized = requiredText(value, label);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(normalized) || !Number.isFinite(Date.parse(normalized))) {
    throw new Error(`${label} must be YYYY-MM-DD`);
  }
  return normalized;
}

function normalizeRequest(request: FinanceMarketCollectionRequest): FinanceMarketCollectionRequest {
  const limit = request.limit ?? 20;
  const maxRecords =
    request.collection === "eod_history"
      ? FINANCE_EOD_HISTORY_MAX_RECORDS
      : FINANCE_MARKET_COLLECTION_MAX_RECORDS;
  if (!Number.isInteger(limit) || limit <= 0 || limit > maxRecords) {
    throw new Error(`limit must be an integer between 1 and ${maxRecords}`);
  }
  return {
    instrument: requiredText(request.instrument, "instrument"),
    assetClass: requiredText(request.assetClass, "assetClass"),
    collection: request.collection,
    asOf: assertIsoTimestamp(request.asOf, "asOf"),
    ...(request.asOfMode === undefined ? {} : { asOfMode: request.asOfMode }),
    seriesId: request.seriesId?.trim() || undefined,
    fromDate: assertIsoDate(request.fromDate, "fromDate"),
    toDate: assertIsoDate(request.toDate, "toDate"),
    ...normalizedStrikeWindow(request),
    limit,
  };
}

/**
 * A 260-record page cannot hold every strike of every expiry (SPY lists daily expirations with
 * hundreds of strikes), so an options request may name a strike window. Without it the page is
 * truncated at the lowest strikes and the near-the-money contracts never reach the summariser.
 */
function normalizedStrikeWindow(request: FinanceMarketCollectionRequest): {
  strikePriceGte?: number;
  strikePriceLte?: number;
} {
  const gte = request.strikePriceGte;
  const lte = request.strikePriceLte;
  if (gte !== undefined && (!Number.isFinite(gte) || gte <= 0)) {
    throw new Error("strikePriceGte must be a positive number");
  }
  if (lte !== undefined && (!Number.isFinite(lte) || lte <= 0)) {
    throw new Error("strikePriceLte must be a positive number");
  }
  if (gte !== undefined && lte !== undefined && gte > lte) {
    throw new Error("strikePriceGte must not exceed strikePriceLte");
  }
  return {
    ...(gte === undefined ? {} : { strikePriceGte: gte }),
    ...(lte === undefined ? {} : { strikePriceLte: lte }),
  };
}

function historicalMacroVintageVerified(
  record: FinanceMarketCollectionItem,
  request: FinanceMarketCollectionRequest,
): boolean {
  if (request.collection !== "macro_series" || request.asOfMode === "live_now") {
    return true;
  }
  // Older collectors stamped observedAt from the requested asOf. That field alone
  // cannot authenticate an archived capture, including when reusing cached receipts.
  if (record.providerName !== "fred-macro-series") {
    return false;
  }
  const vintageDay = new Date(Date.parse(request.asOf) - 86_400_000).toISOString().slice(0, 10);
  const start = record.data.realtime_start;
  const end = record.data.realtime_end;
  return (
    typeof start === "string" &&
    typeof end === "string" &&
    /^\d{4}-\d{2}-\d{2}$/u.test(start) &&
    /^\d{4}-\d{2}-\d{2}$/u.test(end) &&
    Number.isFinite(Date.parse(start)) &&
    Number.isFinite(Date.parse(end)) &&
    start <= vintageDay &&
    end >= vintageDay
  );
}

function collectionRecordInRequestWindow(
  record: FinanceMarketCollectionItem,
  request: FinanceMarketCollectionRequest,
): boolean {
  const sourceTimestamp =
    typeof record.sourceTimestamp === "string" ? Date.parse(record.sourceTimestamp) : Number.NaN;
  const observedAt =
    typeof record.observedAt === "string" ? Date.parse(record.observedAt) : Number.NaN;
  const asOf = Date.parse(request.asOf);
  const liveNow = request.asOfMode === "live_now";
  // A record fetched *for* a historical `asOf` carries a provider timestamp at
  // (or just after) fetch time, not at `asOf`. Bounding it by a bare `asOf`
  // therefore rejected every record an adapter stamped from a live response, so
  // `ready` was unreachable even when the adapter succeeded and the data was
  // genuinely in window (measured: `sourceTimestamp` 1.4s after `asOf`).
  // Apply the same skew tolerance live-now mode and the other window guards
  // already use; anything further ahead than that is still future data and is
  // still rejected.
  // An adapter with no provider timestamp of its own stamps `sourceTimestamp`
  // with the fetch time, which is always slightly later than a historical
  // `asOf`. Bounding that by a bare `asOf` made `ready` unreachable even when
  // the adapter succeeded and the data was genuinely in window (measured skew on
  // a live `company_profile` fetch: 1.41s), which silently starved research.
  // Grant the skew tolerance only to those records. A record carrying a real
  // provider timestamp stays bounded by `asOf`, so lookahead is still rejected.
  const hasOwnProviderTimestamp = record.sourceTimestamp !== record.observedAt;
  const futureTimestampLimit = liveNow
    ? Date.now() + FINANCE_LIVE_NOW_MAX_FUTURE_SKEW_MINUTES * 60_000
    : asOf + (hasOwnProviderTimestamp ? 0 : FINANCE_LIVE_NOW_MAX_FUTURE_SKEW_MINUTES * 60_000);
  /**
   * `observedAt` is when *we* fetched, so for a historical `asOf` it is always later: bounding it
   * by `asOf` excluded every record an adapter had stamped with the real fetch time, making a
   * source that returned valid in-window data unusable. Only in live-now mode does an implausible
   * `observedAt` mean something (clock skew), so only there is it bounded.
   */
  const observedAtLimit = liveNow ? futureTimestampLimit : Number.POSITIVE_INFINITY;
  if (
    !Number.isFinite(sourceTimestamp) ||
    !Number.isFinite(observedAt) ||
    !Number.isFinite(asOf) ||
    sourceTimestamp > futureTimestampLimit ||
    observedAt > observedAtLimit
  ) {
    return false;
  }
  // Keep source/asOf authenticity checks independent of the daily session's local date.
  const date =
    request.collection === "eod_history"
      ? financeEodSessionDate(sourceTimestamp, record.data.date, record.data.timezoneOffsetMinutes)
      : new Date(sourceTimestamp).toISOString().slice(0, 10);
  if (date === undefined) {
    return false;
  }
  return (
    (request.fromDate === undefined || date >= request.fromDate) &&
    (request.toDate === undefined || date <= request.toDate)
  );
}

function errorText(error: unknown): string {
  return apiSourceErrorText(error);
}

function isUsEquity(assetClass: string): boolean {
  return ["common_stock", "equity", "stock", "us_equity"].includes(assetClass.trim().toLowerCase());
}

function isMacroSeries(request: FinanceMarketCollectionRequest): boolean {
  return request.collection === "macro_series";
}

function parseFiniteNumber(value: unknown, label: string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) {
    throw new FinanceMarketCollectionAdapterError(`${label} must be a finite number`);
  }
  return parsed;
}

function isoEpoch(value: unknown, label: string): string {
  const parsed = parseFiniteNumber(value, label);
  const milliseconds =
    parsed > 100_000_000_000_000
      ? parsed / 1_000_000
      : parsed > 10_000_000_000
        ? parsed
        : parsed * 1_000;
  const timestamp = new Date(milliseconds).toISOString();
  if (!Number.isFinite(Date.parse(timestamp))) {
    throw new FinanceMarketCollectionAdapterError(`${label} must be a valid epoch`);
  }
  return timestamp;
}

function isoDate(value: unknown, label: string): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  const parsed = Date.parse(normalized);
  if (!normalized || !Number.isFinite(parsed)) {
    throw new FinanceMarketCollectionAdapterError(`${label} must be a date`);
  }
  return new Date(parsed).toISOString();
}

function sourceTimestamp(value: unknown, fallback: string): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return isoEpoch(value, "source timestamp");
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      return isoEpoch(numeric, "source timestamp");
    }
  }
  return fallback;
}

async function fetchJson(
  fetchImpl: FetchImpl,
  url: string,
  headers: Record<string, string> = {},
): Promise<unknown> {
  let response: { ok: boolean; status: number; text: () => Promise<string> };
  try {
    response = await fetchImpl(url, { headers });
  } catch (error) {
    if (error instanceof ApiCallError) {
      throw error;
    }
    throw new FinanceMarketCollectionAdapterError(
      `source request failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!response.ok) {
    throw new FinanceMarketCollectionAdapterError(`source http status ${response.status}`);
  }
  const body = (await response.text()).trim();
  if (!body) {
    throw new FinanceMarketCollectionAdapterError("source returned an empty body");
  }
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new FinanceMarketCollectionAdapterError("source returned invalid JSON");
  }
}

function resultsFromPayload(payload: unknown, label: string): Readonly<Record<string, unknown>>[] {
  const results = (payload as { results?: unknown })?.results;
  if (!Array.isArray(results)) {
    throw new FinanceMarketCollectionAdapterError(`${label} response has no results array`);
  }
  return results.filter(
    (result): result is Readonly<Record<string, unknown>> =>
      typeof result === "object" && result !== null && !Array.isArray(result),
  );
}

function apiUrl(baseUrl: string, params: Record<string, string | number>): string {
  const url = new URL(baseUrl);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

function safeMassiveUrl(baseUrl: string, params: Record<string, string | number>): string {
  return apiUrl(baseUrl, params);
}

function massiveUrlWithKey(
  baseUrl: string,
  params: Record<string, string | number>,
  apiKey: string,
): string {
  return apiUrl(baseUrl, { ...params, apiKey });
}

function buildItem(
  request: FinanceMarketCollectionRequest,
  params: {
    itemId: string;
    providerName: string;
    providerRole: FinanceDataProviderRole;
    sourceFamily: FinanceDataSourceFamily;
    sourceTimestamp: string;
    delayStatus: FinanceDataDelayStatus;
    sourceUrlOrArtifact: string;
    data: Readonly<Record<string, unknown>>;
  },
): FinanceMarketCollectionItem {
  return {
    itemId: params.itemId,
    collection: request.collection,
    providerName: params.providerName,
    providerRole: params.providerRole,
    sourceFamily: params.sourceFamily,
    sourceTimestamp: params.sourceTimestamp,
    observedAt: new Date().toISOString(),
    delayStatus: params.delayStatus,
    sourceUrlOrArtifact: params.sourceUrlOrArtifact,
    data: params.data,
  };
}

function massMarketRequest(request: FinanceMarketCollectionRequest): boolean {
  return isUsEquity(request.assetClass) && !isMacroSeries(request);
}

export function createMassiveNewsCollectionAdapter(options: {
  apiKey: string;
  fetchImpl?: FetchImpl;
}): FinanceMarketCollectionAdapter {
  const apiKey = requiredText(options.apiKey, "Massive apiKey");
  return {
    id: "massive_us_equity_news",
    providerName: "massive-us-equity-news",
    providerRole: "primary_market_data",
    priority: 10,
    supports: (request) => massMarketRequest(request) && request.collection === "news",
    collect: async (request) => {
      const baseUrl = "https://api.massive.com/v2/reference/news";
      const params = {
        ticker: request.instrument.toUpperCase(),
        limit: request.limit ?? 20,
        order: "desc",
        sort: "published_utc",
      };
      const payload = await fetchJson(
        resolveFinanceFetch(options.fetchImpl),
        massiveUrlWithKey(baseUrl, params, apiKey),
      );
      const sourceUrlOrArtifact = safeMassiveUrl(baseUrl, params);
      const records = resultsFromPayload(payload, "Massive news");
      return records.slice(0, request.limit).map((record, index) =>
        buildItem(request, {
          itemId: textValue(record.id) || `${request.instrument.toUpperCase()}-news-${index}`,
          providerName: "massive-us-equity-news",
          providerRole: "primary_market_data",
          sourceFamily: "market_data_api",
          sourceTimestamp: sourceTimestamp(record.published_utc, request.asOf),
          delayStatus: "delayed",
          sourceUrlOrArtifact,
          data: record,
        }),
      );
    },
  };
}

export function createFinnhubNewsCollectionAdapter(options: {
  apiKey: string;
  fetchImpl?: FetchImpl;
}): FinanceMarketCollectionAdapter {
  const apiKey = requiredText(options.apiKey, "Finnhub apiKey");
  return {
    id: "finnhub_us_equity_news",
    providerName: "finnhub-us-equity-news",
    providerRole: "cross_check_market_data",
    priority: 20,
    supports: (request) => massMarketRequest(request) && request.collection === "news",
    collect: async (request) => {
      const fromDate = request.fromDate ?? request.asOf.slice(0, 10);
      const toDate = request.toDate ?? fromDate;
      const baseUrl = "https://finnhub.io/api/v1/company-news";
      const params = {
        symbol: request.instrument.toUpperCase(),
        from: fromDate,
        to: toDate,
      };
      const payload = await fetchJson(
        resolveFinanceFetch(options.fetchImpl),
        apiUrl(baseUrl, { ...params, token: apiKey }),
      );
      if (!Array.isArray(payload)) {
        throw new FinanceMarketCollectionAdapterError("Finnhub news response has no array");
      }
      const sourceUrlOrArtifact = apiUrl(baseUrl, params);
      return payload
        .filter(
          (record): record is Readonly<Record<string, unknown>> =>
            typeof record === "object" && record !== null && !Array.isArray(record),
        )
        .slice(0, request.limit)
        .map((record, index) =>
          buildItem(request, {
            itemId:
              textValue(record.id) || `${request.instrument.toUpperCase()}-finnhub-news-${index}`,
            providerName: "finnhub-us-equity-news",
            providerRole: "cross_check_market_data",
            sourceFamily: "market_data_api",
            sourceTimestamp: sourceTimestamp(record.datetime, request.asOf),
            delayStatus: "delayed",
            sourceUrlOrArtifact,
            data: record,
          }),
        );
    },
  };
}

type MassiveOptionRecord = Readonly<Record<string, unknown>>;

export function createMassiveOptionsChainCollectionAdapter(options: {
  apiKey: string;
  fetchImpl?: FetchImpl;
}): FinanceMarketCollectionAdapter {
  const apiKey = requiredText(options.apiKey, "Massive apiKey");
  return {
    id: "massive_us_equity_options_chain",
    providerName: "massive-us-equity-options-chain",
    providerRole: "primary_market_data",
    priority: 10,
    supports: (request) => massMarketRequest(request) && request.collection === "options_chain",
    collect: async (request) => {
      const baseUrl = `https://api.massive.com/v3/snapshot/options/${encodeURIComponent(request.instrument.toUpperCase())}`;
      const params: Record<string, string | number> = {
        limit: request.limit ?? 20,
        order: "asc",
        sort: "ticker",
      };
      if (request.toDate) {
        params.expiration_date = request.toDate;
      }
      const payload = await fetchJson(
        resolveFinanceFetch(options.fetchImpl),
        massiveUrlWithKey(baseUrl, params, apiKey),
      );
      const sourceUrlOrArtifact = safeMassiveUrl(baseUrl, params);
      const records = resultsFromPayload(payload, "Massive options chain") as MassiveOptionRecord[];
      return records.slice(0, request.limit).map((record, index) => {
        const details = (record.details ?? {}) as Record<string, unknown>;
        const quote = (record.last_quote ?? {}) as Record<string, unknown>;
        const trade = (record.last_trade ?? {}) as Record<string, unknown>;
        const day = (record.day ?? {}) as Record<string, unknown>;
        return buildItem(request, {
          itemId:
            textValue(details.ticker) || `${request.instrument.toUpperCase()}-option-${index}`,
          providerName: "massive-us-equity-options-chain",
          providerRole: "primary_market_data",
          sourceFamily: "market_data_api",
          sourceTimestamp: sourceTimestamp(
            quote.last_updated ??
              trade.sip_timestamp ??
              day.last_updated ??
              record.fmv_last_updated,
            request.asOf,
          ),
          delayStatus: "delayed",
          sourceUrlOrArtifact,
          data: record,
        });
      });
    },
  };
}

/**
 * Alpaca options chain — a READ-ONLY market-data source.
 *
 * This adapter exists because moomoo's paper account has no OPRA option market-data
 * permission, so `get_option_chain` returns "无权限获取美国市场期权行情". Alpaca's data API
 * answers with what the option analysis needs: `impliedVolatility`, `greeks` and a
 * two-sided `latestQuote`. Open interest is not in the snapshot, so the contracts endpoint
 * is read as a second call and merged by ticker; a contract without OI stays `null` and is
 * filtered out downstream rather than being guessed.
 *
 * It carries NO execution meaning. Where an option is *placed* is decided by
 * `routeFinanceInstrument` (moomoo today, another venue tomorrow); this adapter only
 * supplies evidence. Do not read a data dependency here as a venue commitment.
 */
export function createAlpacaOptionsChainCollectionAdapter(options: {
  keyId: string;
  secretKey: string;
  feed?: string;
  fetchImpl?: FetchImpl;
}): FinanceMarketCollectionAdapter {
  const keyId = requiredText(options.keyId, "Alpaca key id");
  const secretKey = requiredText(options.secretKey, "Alpaca secret key");
  // `ALPACA_DATA_FEED` defaults to `iex`, which is a STOCK feed and is rejected by the options
  // snapshot endpoint. Options accept only `opra` (needs a signed OPRA agreement) and
  // `indicative` (free); anything else falls back to `indicative` instead of sending a 400.
  const requestedFeed = options.feed?.trim().toLowerCase();
  const feed = requestedFeed === "opra" ? "opra" : "indicative";
  const headers = { "APCA-API-KEY-ID": keyId, "APCA-API-SECRET-KEY": secretKey };
  return {
    id: "alpaca_us_equity_options_chain",
    providerName: "alpaca-us-equity-options-chain",
    providerRole: "primary_market_data",
    priority: 12,
    supports: (request) => massMarketRequest(request) && request.collection === "options_chain",
    collect: async (request) => {
      const underlying = request.instrument.toUpperCase();
      // Alpaca caps one snapshot page at 1000 contracts. Without a lower expiry bound the page
      // is filled by the nearest expirations (SPY lists daily), so a 30-60 DTE window would
      // never be reached. `request.fromDate` is the caller's tradeable window start.
      const limit = Math.min(request.limit ?? 50, 1_000);
      const asOfDate = /^\d{4}-\d{2}-\d{2}/u.test(request.asOf)
        ? request.asOf.slice(0, 10)
        : undefined;
      const expirationFrom = request.fromDate ?? asOfDate;
      const snapshotBase = `https://data.alpaca.markets/v1beta1/options/snapshots/${encodeURIComponent(underlying)}`;
      const snapshotParams: Record<string, string | number> = { limit, feed };
      if (expirationFrom !== undefined) {
        snapshotParams.expiration_date_gte = expirationFrom;
      }
      if (request.toDate !== undefined) {
        snapshotParams.expiration_date_lte = request.toDate;
      }
      if (request.strikePriceGte !== undefined) {
        snapshotParams.strike_price_gte = request.strikePriceGte;
      }
      if (request.strikePriceLte !== undefined) {
        snapshotParams.strike_price_lte = request.strikePriceLte;
      }
      const snapshotPayload = (await fetchJson(
        resolveFinanceFetch(options.fetchImpl),
        apiUrl(snapshotBase, snapshotParams),
        headers,
      )) as { snapshots?: Record<string, unknown> };
      const snapshots = snapshotPayload.snapshots ?? {};

      // Open interest lives on the contracts endpoint, not the snapshot. Ask for the same
      // window and merge by ticker; a failure here degrades OI to null (filtered later)
      // rather than losing the quotes and IV that are already in hand.
      const openInterestByTicker = new Map<string, number>();
      try {
        const contractsBase = "https://paper-api.alpaca.markets/v2/options/contracts";
        const contractParams: Record<string, string | number> = {
          underlying_symbols: underlying,
          limit: 1_000,
          status: "active",
        };
        if (expirationFrom !== undefined) {
          contractParams.expiration_date_gte = expirationFrom;
        }
        if (request.toDate) {
          contractParams.expiration_date_lte = request.toDate;
        }
        if (request.strikePriceGte !== undefined) {
          contractParams.strike_price_gte = request.strikePriceGte;
        }
        if (request.strikePriceLte !== undefined) {
          contractParams.strike_price_lte = request.strikePriceLte;
        }
        const contractsPayload = (await fetchJson(
          resolveFinanceFetch(options.fetchImpl),
          apiUrl(contractsBase, contractParams),
          headers,
        )) as { option_contracts?: readonly Record<string, unknown>[] };
        for (const contract of contractsPayload.option_contracts ?? []) {
          const symbol = textValue(contract.symbol);
          const oi = Number(contract.open_interest);
          if (symbol && Number.isFinite(oi)) {
            openInterestByTicker.set(symbol, oi);
          }
        }
      } catch {
        // OI is optional evidence; its absence must not void the chain.
      }

      const items: FinanceMarketCollectionItem[] = [];
      for (const [ticker, raw] of Object.entries(snapshots)) {
        const snapshot = (raw ?? {}) as Record<string, unknown>;
        const quote = (snapshot.latestQuote ?? {}) as Record<string, unknown>;
        const trade = (snapshot.latestTrade ?? {}) as Record<string, unknown>;
        const day = (snapshot.dailyBar ?? {}) as Record<string, unknown>;
        const greeks = (snapshot.greeks ?? {}) as Record<string, unknown>;
        const openInterest = openInterestByTicker.get(ticker);
        items.push(
          buildItem(request, {
            itemId: ticker,
            providerName: "alpaca-us-equity-options-chain",
            providerRole: "primary_market_data",
            sourceFamily: "market_data_api",
            sourceTimestamp: sourceTimestamp(
              quote.t ?? trade.t ?? day.t ?? snapshot.updatedAt,
              request.asOf,
            ),
            delayStatus: "delayed",
            sourceUrlOrArtifact: `alpaca:options:${underlying}:${ticker}`,
            data: {
              details: {
                ticker,
                contract_type: optionRightFromTicker(ticker),
                strike_price: optionStrikeFromTicker(ticker),
                expiration_date: optionExpiryFromTicker(ticker),
                implied_volatility: snapshot.impliedVolatility,
                open_interest: openInterest === undefined ? null : openInterest,
              },
              greeks,
              last_quote: { bid: quote.bp, ask: quote.ap, last_updated: quote.t },
            },
          }),
        );
      }
      return items.slice(0, limit);
    },
  };
}

/**
 * Nasdaq public option-chain endpoint — keyless, delayed, quotes only.
 *
 * Alpaca's options snapshot is retired (401) and MASSIVE's needs a paid plan, so the options
 * plane had no working chain source (2026-12-12: MASSIVE snapshot NOT_AUTHORIZED, Alpaca 401,
 * moomoo "no US options quote permission"). Nasdaq's public JSON answers without a key over
 * plain HTTPS (verified from this host: 200, ~1750 contracts for SPY). It carries
 * bid/ask/last/volume/open interest per strike but NOT implied volatility or greeks; those are
 * reported null rather than fabricated — a chain with real quotes and no greeks is still more
 * than the empty chain the plane had.
 *
 * The endpoint splits ETFs (`assetclass=etf`) from single stocks (`assetclass=stocks`) and the
 * request does not distinguish them, so this tries `etf` first and retries `stocks` only when
 * the first returns no strikes.
 */
export function createNasdaqOptionsChainCollectionAdapter(
  options: { fetchImpl?: FetchImpl } = {},
): FinanceMarketCollectionAdapter {
  const providerName = "nasdaq-us-equity-options-chain";
  const fetchRows = async (
    underlying: string,
    assetClass: "etf" | "stocks",
    limit: number,
  ): Promise<readonly Record<string, unknown>[]> => {
    const url =
      `https://api.nasdaq.com/api/quote/${encodeURIComponent(underlying)}/option-chain` +
      `?assetclass=${assetClass}&limit=${limit}`;
    const payload = (await fetchJson(resolveFinanceFetch(options.fetchImpl), url, {
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
    })) as { data?: { table?: { rows?: readonly Record<string, unknown>[] } } };
    return payload.data?.table?.rows ?? [];
  };
  return {
    id: "nasdaq_us_equity_options_chain",
    providerName,
    providerRole: "cross_check_market_data",
    priority: 11,
    supports: (request) => massMarketRequest(request) && request.collection === "options_chain",
    collect: async (request) => {
      const underlying = request.instrument.toUpperCase();
      const limit = Math.min(request.limit ?? 50, 2_000);
      const asOfDate = /^\d{4}-\d{2}-\d{2}/u.test(request.asOf)
        ? request.asOf.slice(0, 10)
        : new Date().toISOString().slice(0, 10);
      let rows = await fetchRows(underlying, "etf", limit);
      if (!rows.some((row) => nasdaqNumber(row.strike) !== null)) {
        rows = await fetchRows(underlying, "stocks", limit);
      }
      const items: FinanceMarketCollectionItem[] = [];
      for (const row of rows) {
        const strike = nasdaqNumber(row.strike);
        const expiry = nasdaqExpiryToIso(textValue(row.expiryDate), asOfDate);
        if (strike === null || strike <= 0 || expiry === undefined) {
          continue;
        }
        for (const side of ["call", "put"] as const) {
          const prefix = side === "call" ? "c_" : "p_";
          const bid = nasdaqNumber(row[`${prefix}Bid`]);
          const ask = nasdaqNumber(row[`${prefix}Ask`]);
          const last = nasdaqNumber(row[`${prefix}Last`]);
          const openInterest = nasdaqNumber(row[`${prefix}Openinterest`]);
          if (bid === null && ask === null && last === null) {
            continue;
          }
          const ticker = nasdaqOccTicker(underlying, expiry, side, strike);
          items.push(
            buildItem(request, {
              itemId: ticker,
              providerName,
              providerRole: "cross_check_market_data",
              sourceFamily: "market_data_api",
              sourceTimestamp: sourceTimestamp(request.asOf, request.asOf),
              delayStatus: "delayed",
              sourceUrlOrArtifact: `nasdaq:options:${underlying}:${ticker}`,
              data: {
                details: {
                  ticker,
                  contract_type: side,
                  strike_price: strike,
                  expiration_date: expiry,
                  implied_volatility: null,
                  open_interest: openInterest,
                },
                greeks: null,
                last_quote: { bid, ask, last, last_updated: request.asOf },
              },
            }),
          );
        }
      }
      return items.slice(0, limit);
    },
  };
}

/** Nasdaq prints `--` and empty strings for "no quote"; neither is zero. */
function nasdaqNumber(value: unknown): number | null {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "" || text === "--") {
    return null;
  }
  const parsed = Number(text.replace(/,/gu, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

const NASDAQ_MONTHS: Readonly<Record<string, number>> = Object.freeze({
  Jan: 1,
  Feb: 2,
  Mar: 3,
  Apr: 4,
  May: 5,
  Jun: 6,
  Jul: 7,
  Aug: 8,
  Sep: 9,
  Oct: 10,
  Nov: 11,
  Dec: 12,
});

/** Nasdaq prints `Dec 14` without a year; roll forward when that date is already past. */
function nasdaqExpiryToIso(label: string, asOfDate: string): string | undefined {
  const match = /^([A-Z][a-z]{2})\s+(\d{1,2})$/u.exec(label.trim());
  if (match === null) {
    return undefined;
  }
  const month = NASDAQ_MONTHS[match[1]];
  const day = Number(match[2]);
  if (month === undefined || !Number.isInteger(day) || day < 1 || day > 31) {
    return undefined;
  }
  const asOfYear = Number(asOfDate.slice(0, 4));
  const asOfMonth = Number(asOfDate.slice(5, 7));
  const asOfDay = Number(asOfDate.slice(8, 10));
  if (!Number.isFinite(asOfYear) || !Number.isFinite(asOfMonth) || !Number.isFinite(asOfDay)) {
    return undefined;
  }
  const year =
    month < asOfMonth || (month === asOfMonth && day < asOfDay) ? asOfYear + 1 : asOfYear;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Build the OCC symbol Nasdaq's own drill-down URL uses: `SPY261218C00600000`. */
function nasdaqOccTicker(
  underlying: string,
  expiryIso: string,
  side: "call" | "put",
  strike: number,
): string {
  const yy = expiryIso.slice(2, 4);
  const mm = expiryIso.slice(5, 7);
  const dd = expiryIso.slice(8, 10);
  const strikePart = String(Math.round(strike * 1_000)).padStart(8, "0");
  return `${underlying}${yy}${mm}${dd}${side === "call" ? "C" : "P"}${strikePart}`;
}

/** `AAPL261211C00345000` -> `call`; anything else -> undefined (the row is then dropped). */
function optionRightFromTicker(ticker: string): "call" | "put" | undefined {
  const match = /^[A-Z]{1,6}\d{6}([CP])\d{8}$/u.exec(ticker);
  return match === null ? undefined : match[1] === "C" ? "call" : "put";
}

/** `AAPL261211C00345000` -> 345 (OCC strike is price*1000, zero-padded to eight digits). */
function optionStrikeFromTicker(ticker: string): number | undefined {
  const match = /^[A-Z]{1,6}\d{6}[CP](\d{8})$/u.exec(ticker);
  if (match === null) {
    return undefined;
  }
  const strike = Number(match[1]) / 1_000;
  return Number.isFinite(strike) && strike > 0 ? strike : undefined;
}

/** `AAPL261211C00345000` -> `2026-12-11`. */
function optionExpiryFromTicker(ticker: string): string | undefined {
  const match = /^[A-Z]{1,6}(\d{6})[CP]\d{8}$/u.exec(ticker);
  if (match === null) {
    return undefined;
  }
  const raw = match[1];
  const year = 2_000 + Number(raw.slice(0, 2));
  const month = Number(raw.slice(2, 4));
  const day = Number(raw.slice(4, 6));
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return undefined;
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function createMassiveCorporateActionAdapter(options: {
  apiKey: string;
  fetchImpl?: FetchImpl;
  kind: "dividends" | "splits";
}): FinanceMarketCollectionAdapter {
  const apiKey = requiredText(options.apiKey, "Massive apiKey");
  const isDividend = options.kind === "dividends";
  return {
    id: `massive_us_equity_${options.kind}`,
    providerName: `massive-us-equity-${options.kind}`,
    providerRole: "official_or_issuer_reference",
    priority: 10,
    supports: (request) => massMarketRequest(request) && request.collection === options.kind,
    collect: async (request) => {
      const baseUrl = isDividend
        ? "https://api.massive.com/v3/reference/dividends"
        : "https://api.massive.com/stocks/v1/splits";
      const dateKey = isDividend ? "ex_dividend_date" : "execution_date";
      const params = {
        ticker: request.instrument.toUpperCase(),
        limit: request.limit ?? 20,
        order: "desc",
        sort: dateKey,
      };
      const payload = await fetchJson(
        resolveFinanceFetch(options.fetchImpl),
        massiveUrlWithKey(baseUrl, params, apiKey),
      );
      const sourceUrlOrArtifact = safeMassiveUrl(baseUrl, params);
      const records = resultsFromPayload(payload, `Massive ${options.kind}`);
      return records.slice(0, request.limit).map((record, index) =>
        buildItem(request, {
          itemId:
            textValue(record.id) || `${request.instrument.toUpperCase()}-${options.kind}-${index}`,
          providerName: `massive-us-equity-${options.kind}`,
          providerRole: "official_or_issuer_reference",
          sourceFamily: "official_filing",
          sourceTimestamp: sourceTimestamp(record[dateKey], request.asOf),
          delayStatus: "official_lagged",
          sourceUrlOrArtifact,
          data: record,
        }),
      );
    },
  };
}

export function createMassiveDividendsCollectionAdapter(options: {
  apiKey: string;
  fetchImpl?: FetchImpl;
}): FinanceMarketCollectionAdapter {
  return createMassiveCorporateActionAdapter({ ...options, kind: "dividends" });
}

export function createMassiveSplitsCollectionAdapter(options: {
  apiKey: string;
  fetchImpl?: FetchImpl;
}): FinanceMarketCollectionAdapter {
  return createMassiveCorporateActionAdapter({ ...options, kind: "splits" });
}

function macroItem(
  request: FinanceMarketCollectionRequest,
  params: Omit<Parameters<typeof buildItem>[1], "itemId"> & { itemId: string },
): FinanceMarketCollectionItem {
  return buildItem(request, params);
}

function blsObservationDate(year: unknown, period: unknown): string {
  const yearText = textValue(year);
  const periodText = textValue(period);
  if (periodText === "M13") {
    return isoDate(`${yearText}-12-31`, "BLS annual-average observation date");
  }
  if (/^M(?:0[1-9]|1[0-2])$/u.test(periodText)) {
    return isoDate(`${yearText}-${periodText.slice(1)}-01`, "BLS observation date");
  }
  if (
    periodText === "Q01" ||
    periodText === "Q02" ||
    periodText === "Q03" ||
    periodText === "Q04"
  ) {
    const month = (Number(periodText.slice(2)) - 1) * 3 + 1;
    return isoDate(`${yearText}-${String(month).padStart(2, "0")}-01`, "BLS observation date");
  }
  throw new FinanceMarketCollectionAdapterError(
    `unsupported BLS observation period: ${periodText}`,
  );
}

export function createBlsMacroSeriesCollectionAdapter(
  options: {
    fetchImpl?: FetchImpl;
  } = {},
): FinanceMarketCollectionAdapter {
  return {
    id: "bls_public_macro_series",
    providerName: "bls-public-macro-series",
    providerRole: "official_or_issuer_reference",
    priority: 10,
    // The generic macro heartbeat uses FRED's GDP ID; BLS needs its own native series.
    sampleRequest: {
      instrument: "CPI",
      assetClass: "macro",
      collection: "macro_series",
      seriesId: "CUUR0000SA0",
    },
    supports: (request) =>
      isMacroSeries(request) &&
      Boolean(request.seriesId ?? request.instrument) &&
      !["debt_to_penny", "avg_interest_rates"].includes(request.seriesId ?? request.instrument),
    collect: async (request) => {
      const seriesId = requiredText(request.seriesId ?? request.instrument, "BLS seriesId");
      const baseUrl = `https://api.bls.gov/publicAPI/v2/timeseries/data/${encodeURIComponent(seriesId)}`;
      const sourceUrlOrArtifact = baseUrl;
      const payload = (await fetchJson(
        resolveFinanceFetch(options.fetchImpl),
        sourceUrlOrArtifact,
      )) as {
        status?: string;
        Results?: { series?: Array<{ seriesID?: string; data?: Array<Record<string, unknown>> }> };
      };
      if (payload.status && payload.status !== "REQUEST_SUCCEEDED") {
        throw new FinanceMarketCollectionAdapterError(`BLS request status ${payload.status}`);
      }
      const series = payload.Results?.series?.[0];
      const data = series?.data ?? [];
      if (data.length === 0) {
        throw new FinanceMarketCollectionAdapterError(
          `BLS returned no observations for ${seriesId}`,
        );
      }
      return data.slice(0, request.limit).map((record, index) =>
        macroItem(request, {
          itemId: `${series?.seriesID ?? seriesId}-${textValue(record.year) || "unknown"}-${textValue(record.period) || index}`,
          providerName: "bls-public-macro-series",
          providerRole: "official_or_issuer_reference",
          sourceFamily: "official_macro_data",
          sourceTimestamp: blsObservationDate(record.year, record.period),
          delayStatus: "official_lagged",
          sourceUrlOrArtifact,
          data: { seriesId: series?.seriesID ?? seriesId, ...record },
        }),
      );
    },
  };
}

export function createTreasuryDebtCollectionAdapter(
  options: {
    fetchImpl?: FetchImpl;
  } = {},
): FinanceMarketCollectionAdapter {
  return {
    id: "treasury_fiscal_debt_to_penny",
    providerName: "treasury-fiscal-debt-to-penny",
    providerRole: "official_or_issuer_reference",
    priority: 20,
    supports: (request) =>
      isMacroSeries(request) && (request.seriesId ?? request.instrument) === "debt_to_penny",
    collect: async (request) => {
      const baseUrl =
        "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/debt_to_penny";
      const params = { "page[size]": request.limit ?? 20, sort: "-record_date" };
      const sourceUrlOrArtifact = safeMassiveUrl(baseUrl, params);
      const payload = (await fetchJson(
        resolveFinanceFetch(options.fetchImpl),
        sourceUrlOrArtifact,
      )) as {
        data?: Array<Record<string, unknown>>;
      };
      const data = payload.data ?? [];
      if (data.length === 0) {
        throw new FinanceMarketCollectionAdapterError(
          "Treasury debt_to_penny returned no observations",
        );
      }
      return data.slice(0, request.limit).map((record, index) =>
        macroItem(request, {
          itemId: `debt_to_penny-${textValue(record.record_date) || index}`,
          providerName: "treasury-fiscal-debt-to-penny",
          providerRole: "official_or_issuer_reference",
          sourceFamily: "official_macro_data",
          sourceTimestamp: isoDate(record.record_date, "Treasury record date"),
          delayStatus: "official_lagged",
          sourceUrlOrArtifact,
          data: record,
        }),
      );
    },
  };
}

export function createTreasuryAverageInterestRatesCollectionAdapter(
  options: {
    fetchImpl?: FetchImpl;
  } = {},
): FinanceMarketCollectionAdapter {
  return {
    id: "treasury_fiscal_average_interest_rates",
    providerName: "treasury-fiscal-average-interest-rates",
    providerRole: "official_or_issuer_reference",
    priority: 21,
    supports: (request) =>
      isMacroSeries(request) && (request.seriesId ?? request.instrument) === "avg_interest_rates",
    collect: async (request) => {
      const baseUrl =
        "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/avg_interest_rates";
      const params = { "page[size]": request.limit ?? 20, sort: "-record_date" };
      const sourceUrlOrArtifact = safeMassiveUrl(baseUrl, params);
      const payload = (await fetchJson(
        resolveFinanceFetch(options.fetchImpl),
        sourceUrlOrArtifact,
      )) as {
        data?: Array<Record<string, unknown>>;
      };
      const data = payload.data ?? [];
      if (data.length === 0) {
        throw new FinanceMarketCollectionAdapterError(
          "Treasury avg_interest_rates returned no observations",
        );
      }
      return data.slice(0, request.limit).map((record, index) =>
        macroItem(request, {
          itemId: `avg_interest_rates-${textValue(record.record_date) || index}-${textValue(record.security_desc) || "unknown"}`,
          providerName: "treasury-fiscal-average-interest-rates",
          providerRole: "official_or_issuer_reference",
          sourceFamily: "official_macro_data",
          sourceTimestamp: isoDate(record.record_date, "Treasury interest-rate record date"),
          delayStatus: "official_lagged",
          sourceUrlOrArtifact,
          data: record,
        }),
      );
    },
  };
}

type SecRecentFilings = Readonly<{
  accessionNumber?: unknown[];
  filingDate?: unknown[];
  reportDate?: unknown[];
  acceptanceDateTime?: unknown[];
  form?: unknown[];
  primaryDocument?: unknown[];
  primaryDocDescription?: unknown[];
  act?: unknown[];
  fileNumber?: unknown[];
  filmNumber?: unknown[];
}>;

type SecSubmissionsPayload = Readonly<{
  cik?: unknown;
  name?: unknown;
  tickers?: unknown[];
  filings?: { recent?: SecRecentFilings };
}>;

type SecTickerRecord = Readonly<{
  cik_str?: unknown;
  ticker?: unknown;
}>;

async function resolveSecCikForFilings(instrument: string, fetchImpl: FetchImpl): Promise<string> {
  const symbol = instrument.trim().toUpperCase();
  if (/^\d{1,10}$/u.test(symbol)) {
    return symbol.padStart(10, "0");
  }
  try {
    const payload = (await fetchJson(fetchImpl, "https://www.sec.gov/files/company_tickers.json", {
      "User-Agent": SEC_USER_AGENT,
    })) as Record<string, SecTickerRecord>;
    const match = Object.values(payload).find(
      (record) => textValue(record.ticker).toUpperCase() === symbol,
    );
    const cik = match?.cik_str;
    if (cik !== undefined && /^\d{1,10}$/u.test(textValue(cik))) {
      return textValue(cik).padStart(10, "0");
    }
  } catch {
    // The SEC www host can reject automated requests while the official EDGAR
    // search index and data.sec.gov remain available. Fall through below.
  }
  const searchUrl = `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(symbol)}&forms=10-K&from=0&size=100`;
  const searchPayload = (await fetchJson(fetchImpl, searchUrl, {
    "User-Agent": SEC_USER_AGENT,
  })) as {
    hits?: { hits?: Array<{ _source?: { ciks?: unknown; display_names?: unknown } }> };
  };
  const marker = `(${symbol})`;
  const hit = searchPayload.hits?.hits?.find((candidate) =>
    (Array.isArray(candidate._source?.display_names) ? candidate._source.display_names : []).some(
      (name) => typeof name === "string" && name.toUpperCase().includes(marker),
    ),
  );
  const ciks = hit && Array.isArray(hit._source?.ciks) ? hit._source.ciks : [];
  const cik = ciks.find(
    (candidate): candidate is string =>
      typeof candidate === "string" && /^\d{1,10}$/u.test(candidate),
  );
  if (!cik) {
    throw new FinanceMarketCollectionAdapterError(
      `SEC EDGAR search index has no CIK for ${symbol}`,
    );
  }
  return cik.padStart(10, "0");
}

function filingArchiveUrl(cik: string, accessionNumber: string, primaryDocument: string): string {
  const accessionPath = accessionNumber.replace(/-/gu, "");
  return `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accessionPath}/${encodeURIComponent(primaryDocument)}`;
}

export function createSecFilingsCollectionAdapter(
  options: {
    fetchImpl?: FetchImpl;
  } = {},
): FinanceMarketCollectionAdapter {
  return {
    id: "sec_edgar_filings",
    providerName: "sec-edgar-filings",
    providerRole: "official_or_issuer_reference",
    priority: 12,
    supports: (request) => isUsEquity(request.assetClass) && request.collection === "sec_filings",
    collect: async (request) => {
      const fetchImpl = resolveFinanceFetch(options.fetchImpl);
      const cik = await resolveSecCikForFilings(request.instrument, fetchImpl);
      const submissionsUrl = `https://data.sec.gov/submissions/CIK${cik}.json`;
      const payload = (await fetchJson(fetchImpl, submissionsUrl, {
        "User-Agent": SEC_USER_AGENT,
      })) as SecSubmissionsPayload;
      const recent = payload.filings?.recent;
      if (!recent) {
        throw new FinanceMarketCollectionAdapterError(
          `SEC submissions has no recent filings for ${request.instrument.toUpperCase()}`,
        );
      }
      const rowCount = Math.max(
        recent.accessionNumber?.length ?? 0,
        recent.filingDate?.length ?? 0,
        recent.form?.length ?? 0,
      );
      const sourceUrlOrArtifact = submissionsUrl;
      const limit = request.limit ?? 20;
      return Array.from({ length: Math.min(rowCount, limit) }, (_, index) => {
        const accessionNumber = textValue(recent.accessionNumber?.[index]);
        const primaryDocument = textValue(recent.primaryDocument?.[index]);
        const filingDate = textValue(recent.filingDate?.[index]);
        const form = textValue(recent.form?.[index]);
        const data = {
          cik,
          issuerName: textValue(payload.name),
          form,
          filingDate,
          reportDate: textValue(recent.reportDate?.[index]),
          acceptanceDateTime: textValue(recent.acceptanceDateTime?.[index]),
          accessionNumber,
          primaryDocument,
          primaryDocDescription: textValue(recent.primaryDocDescription?.[index]),
          act: textValue(recent.act?.[index]),
          fileNumber: textValue(recent.fileNumber?.[index]),
          filmNumber: textValue(recent.filmNumber?.[index]),
        };
        return buildItem(request, {
          itemId: `${cik}-${accessionNumber || filingDate || index}`,
          providerName: "sec-edgar-filings",
          providerRole: "official_or_issuer_reference",
          sourceFamily: "official_filing",
          sourceTimestamp: isoDate(data.acceptanceDateTime || filingDate, "SEC filing date"),
          delayStatus: "official_lagged",
          sourceUrlOrArtifact:
            accessionNumber && primaryDocument
              ? filingArchiveUrl(cik, accessionNumber, primaryDocument)
              : sourceUrlOrArtifact,
          data,
        });
      });
    },
  };
}

/** FRED answers 400 when a series has no ALFRED archive to pin realtime_start/end to. */
function fredVintageRejected(error: unknown): boolean {
  if (error instanceof ApiCallError) {
    return error.httpStatus === 400;
  }
  if (error instanceof FinanceMarketCollectionAdapterError) {
    return error.message.includes("http status 400") || error.message.startsWith("FRED 400");
  }
  return false;
}

export function createFredMacroSeriesCollectionAdapter(options: {
  apiKey: string;
  fetchImpl?: FetchImpl;
}): FinanceMarketCollectionAdapter {
  const apiKey = requiredText(options.apiKey, "FRED apiKey");
  const foreignSeries = new Set([
    "debt_to_penny",
    "avg_interest_rates",
    "CUUR0000SA0",
    "CUSR0000SA0",
  ]);
  return {
    id: "fred_macro_series",
    providerName: "fred-macro-series",
    providerRole: "official_or_issuer_reference",
    priority: 30,
    supports: (request) =>
      isMacroSeries(request) &&
      Boolean(request.seriesId ?? request.instrument) &&
      !foreignSeries.has(request.seriesId ?? request.instrument),
    collect: async (request) => {
      const seriesId = requiredText(request.seriesId ?? request.instrument, "FRED seriesId");
      if (foreignSeries.has(seriesId)) {
        throw new FinanceMarketCollectionAdapterError(
          "source-native series requires its declared provider; no implicit FRED substitution",
        );
      }
      const baseUrl = "https://api.stlouisfed.org/fred/series/observations";
      // FRED defaults to today's revised vintage. A historical replay must request what
      // was available then. Use the prior UTC day because FRED vintages have day precision.
      const vintageDate = new Date(Date.parse(request.asOf) - 86_400_000)
        .toISOString()
        .slice(0, 10);
      const observationEnd =
        request.toDate && request.toDate < request.asOf.slice(0, 10)
          ? request.toDate
          : request.asOf.slice(0, 10);
      const readObservations = async (withVintage: boolean) => {
        const params = {
          series_id: seriesId,
          ...(withVintage ? { realtime_start: vintageDate, realtime_end: vintageDate } : {}),
          ...(request.fromDate ? { observation_start: request.fromDate } : {}),
          observation_end: observationEnd,
          file_type: "json",
          sort_order: "desc",
          limit: request.limit ?? 20,
        };
        const sourceUrlOrArtifact = safeMassiveUrl(baseUrl, params);
        const payload = (await fetchJson(
          resolveFinanceFetch(options.fetchImpl),
          apiUrl(baseUrl, { ...params, api_key: apiKey }),
        )) as {
          observations?: Array<Record<string, unknown>>;
          error_code?: string;
          error_message?: string;
        };
        if (payload.error_code) {
          throw new FinanceMarketCollectionAdapterError(
            `FRED ${payload.error_code}: ${payload.error_message ?? "request failed"}`,
          );
        }
        return { payload, sourceUrlOrArtifact };
      };
      const withVintage = request.asOfMode !== "live_now";
      let read: Awaited<ReturnType<typeof readObservations>>;
      try {
        read = await readObservations(withVintage);
      } catch (error) {
        // ALFRED — the vintage archive behind realtime_start/end — does not hold every
        // FRED series. For those the API answers 400 and tells the caller to drop the
        // realtime bounds; read the current vintage instead of failing the provider.
        // Measured 2026-12-19: one series without an ALFRED archive (SP500) returned 400,
        // tripped the shared circuit breaker, and cost all thirteen FRED series of the
        // world run — only that one actually lacked a vintage.
        if (!withVintage || !fredVintageRejected(error)) {
          throw error;
        }
        read = await readObservations(false);
      }
      const data = read.payload.observations ?? [];
      if (data.length === 0) {
        throw new FinanceMarketCollectionAdapterError(
          `FRED returned no observations for ${seriesId}`,
        );
      }
      return data.slice(0, request.limit).map((record, index) =>
        macroItem(request, {
          itemId: `${seriesId}-${textValue(record.date) || index}`,
          providerName: "fred-macro-series",
          providerRole: "official_or_issuer_reference",
          sourceFamily: "official_macro_data",
          sourceTimestamp: isoDate(record.date, "FRED observation date"),
          delayStatus: "official_lagged",
          sourceUrlOrArtifact: read.sourceUrlOrArtifact,
          data: { seriesId, ...record },
        }),
      );
    },
  };
}

function roleRank(role: FinanceDataProviderRole): number {
  return role === "primary_market_data" ? 0 : role === "cross_check_market_data" ? 1 : 2;
}

function orderedAdapters(
  request: FinanceMarketCollectionRequest,
  adapters: readonly FinanceMarketCollectionAdapter[],
): FinanceMarketCollectionAdapter[] {
  return adapters
    .filter((adapter) => adapter.supports(request))
    .toSorted(
      (left, right) =>
        roleRank(left.providerRole) - roleRank(right.providerRole) ||
        left.priority - right.priority ||
        left.id.localeCompare(right.id),
    );
}

function validateAdapters(adapters: readonly FinanceMarketCollectionAdapter[]): void {
  const ids = new Set<string>();
  for (const [index, adapter] of adapters.entries()) {
    requiredText(adapter.id, `adapters[${index}].id`);
    requiredText(adapter.providerName, `adapters[${index}].providerName`);
    if (ids.has(adapter.id)) {
      throw new Error(`duplicate finance market collection adapter id: ${adapter.id}`);
    }
    ids.add(adapter.id);
  }
}

export function inspectFinanceMarketCollectionRegistry(
  request: FinanceMarketCollectionRequest,
  adapters: readonly FinanceMarketCollectionAdapter[],
): FinanceMarketCollectionRegistryInspection {
  const normalizedRequest = normalizeRequest(request);
  validateAdapters(adapters);
  return {
    schemaVersion: FINANCE_MARKET_COLLECTION_SCHEMA_VERSION,
    boundary: "finance_market_collection_registry_local_only",
    request: normalizedRequest,
    candidateAdapters: orderedAdapters(normalizedRequest, adapters).map((adapter) => ({
      id: adapter.id,
      providerName: adapter.providerName,
      providerRole: adapter.providerRole,
      priority: adapter.priority,
    })),
    noNetworkCalled: true,
  };
}

async function collectWithTimeout(
  adapter: FinanceMarketCollectionAdapter,
  request: FinanceMarketCollectionRequest,
  options: ApiTransportOptions,
  onCollect: () => void,
  onUnavailable: () => void,
): Promise<readonly FinanceMarketCollectionItem[]> {
  return runApiSourceCall(
    {
      ...options,
      provider: adapter.providerName,
      source: adapter.id,
      operation: "collect",
    },
    async (signal) => {
      const unavailable = await adapter.unavailableForRequest?.(request, signal);
      if (unavailable) {
        onUnavailable();
        throw unavailable;
      }
      onCollect();
      return adapter.collect(request, signal);
    },
  );
}

export async function runFinanceMarketCollectionRefresh(options: {
  request: FinanceMarketCollectionRequest;
  adapters: readonly FinanceMarketCollectionAdapter[];
  maxSources?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  correlationId?: string;
  retry?: ApiTransportOptions["retry"];
  sourceGovernance?: ApiSourceGovernanceRegistry;
  beforeHttpDispatch?: ApiTransportOptions["beforeHttpDispatch"];
  cacheMaxAgeMs?: number;
  maxSourceConcurrency?: number;
}): Promise<FinanceMarketCollectionReceipt> {
  const request = normalizeRequest(options.request);
  validateAdapters(options.adapters);
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("timeoutMs must be a positive number");
  }
  const candidates = orderedAdapters(request, options.adapters);
  if (
    options.maxSources !== undefined &&
    (!Number.isInteger(options.maxSources) || options.maxSources <= 0)
  ) {
    throw new Error("maxSources must be a positive integer");
  }
  const excluded = new Set<string>();
  const select = () => {
    const available = candidates.filter((adapter) => !excluded.has(adapter.id));
    if (options.maxSources === undefined) {
      return available;
    }
    // A provider's endpoint aliases must not occupy every bounded source slot:
    // one entitlement/quota failure would otherwise hide an available independent
    // provider. Keep the best-ranked endpoint first, then diversify before adding
    // further endpoints from that provider. Roles and evidence checks stay intact.
    const providers = new Set<string>();
    const first: FinanceMarketCollectionAdapter[] = [];
    const remaining: FinanceMarketCollectionAdapter[] = [];
    for (const adapter of available) {
      const provider = financeProviderId(adapter.id);
      if (providers.has(provider)) {
        remaining.push(adapter);
      } else {
        providers.add(provider);
        first.push(adapter);
      }
    }
    return [...first, ...remaining].slice(0, options.maxSources);
  };
  let selected = select();
  const sourceAttempts: FinanceMarketCollectionAttempt[] = [];
  const records: FinanceMarketCollectionItem[] = [];
  let adaptersCalled = false;
  const correlationId = options.correlationId ?? randomUUID();
  const attempted = new Set<string>();
  while (true) {
    const pending = selected.filter((adapter) => !attempted.has(adapter.id));
    if (!pending.length) {
      break;
    }
    pending.forEach((adapter) => attempted.add(adapter.id));
    const results = await mapFinanceSourceLanes(
      pending,
      async (adapter) => {
        const sourceAttempts: FinanceMarketCollectionAttempt[] = [];
        const records: FinanceMarketCollectionItem[] = [];
        const apiCalls: ApiCallReceipt[] = [];
        const startedAt = Date.now();
        let preflightRejected = false;
        try {
          const collected = await collectWithTimeout(
            adapter,
            request,
            {
              timeoutMs,
              cacheMaxAgeMs: options.cacheMaxAgeMs,
              signal: options.signal,
              correlationId,
              retry: options.retry,
              beforeHttpDispatch: options.beforeHttpDispatch,
              ...(() => {
                const governance = options.sourceGovernance?.forSource(adapter.id);
                return governance
                  ? {
                      rateLimiter: governance.rateLimiter,
                      circuitBreaker: governance.circuitBreaker,
                    }
                  : {};
              })(),
              onReceipt: (receipt) => apiCalls.push(receipt),
            },
            () => {
              adaptersCalled = true;
            },
            () => {
              preflightRejected = true;
            },
          );
          const reusedAt = financeReuseTimestamp(apiCalls, request.asOf);
          records.push(
            ...collected.map((rawItem) => {
              const item =
                rawItem.collection === "news"
                  ? {
                      ...rawItem,
                      data: {
                        ...rawItem.data,
                        entityMatch: assessFinanceNewsEntity(request.instrument, rawItem.data),
                      },
                    }
                  : rawItem;
              return reusedAt
                ? {
                    ...item,
                    observedAt: reusedAt,
                    sourceTimestamp:
                      item.sourceTimestamp === request.asOf ? reusedAt : item.sourceTimestamp,
                  }
                : item;
            }),
          );
          sourceAttempts.push({
            adapterId: adapter.id,
            providerName: adapter.providerName,
            providerRole: adapter.providerRole,
            priority: adapter.priority,
            status: "succeeded",
            recordCount: collected.length,
            latencyMs: Math.max(0, Date.now() - startedAt),
            apiCalls: [...apiCalls],
          });
        } catch (error) {
          sourceAttempts.push({
            adapterId: adapter.id,
            providerName: adapter.providerName,
            providerRole: adapter.providerRole,
            priority: adapter.priority,
            status: "failed",
            recordCount: 0,
            latencyMs: Math.max(0, Date.now() - startedAt),
            apiCalls: [...apiCalls],
            error: errorText(error),
          });
        }
        return { sourceAttempts, records, preflightRejected };
      },
      options.maxSourceConcurrency,
    );
    for (const result of results) {
      sourceAttempts.push(...result.sourceAttempts);
      records.push(...result.records);
      for (const attempt of result.sourceAttempts) {
        if (result.preflightRejected || financeSourceQuotaRejectedBeforeDispatch(attempt)) {
          excluded.add(attempt.adapterId);
        }
      }
    }
    selected = select();
  }
  const failedAttempts = sourceAttempts.filter((attempt) => attempt.status === "failed");
  const invalidRecordCount = records.filter(
    (record) => !collectionRecordInRequestWindow(record, request),
  ).length;
  const unverifiedVintageCount = records.filter(
    (record) => !historicalMacroVintageVerified(record, request),
  ).length;
  const baseReceipt = {
    schemaVersion: FINANCE_MARKET_COLLECTION_SCHEMA_VERSION,
    refreshId: `${request.collection}:${request.instrument}:${request.asOf}`,
    boundary: "finance_market_collection_research_only" as const,
    request,
    records,
    sourceAttempts,
    selectedSourceIds: selected.map((adapter) => adapter.id),
    adaptersCalled,
    notTouched: [
      "provider_config",
      "external_channel_sender",
      "protected_memory",
      "trading_execution",
      "wallet_or_order_authority",
    ],
  };
  if (records.length === 0) {
    return {
      ...baseReceipt,
      status: "blocked",
      missingEvidence: ["successful_finance_market_collection"],
      requiredNextSteps: ["inspect_source_attempt_failures", "retry_with_healthy_adapter"],
    };
  }
  const invalidEvidence =
    invalidRecordCount > 0 ? ["timestamped_records_within_requested_window"] : [];
  // Relaxed gate (owner decision, 2026-09-19).
  //
  // Requiring *zero* failed source attempts made `ready` unreachable on this
  // machine: some providers are permanently unreachable here (yahoo is blocked at
  // the network layer, others return quota/403/429), so every run was forced to
  // `needs_review` and the model never received evidence — the gate was silently
  // starving research instead of protecting it.
  //
  // A failed attempt at a secondary provider is therefore now environmental
  // noise, reported in `sourceAttempts` and in `requiredNextSteps` but no longer
  // blocking. Data-quality conditions still gate:
  //   1. at least one *selected* source actually succeeded, and
  //   2. no out-of-window records (a real data-quality defect, not environment), and
  //   3. historical macro values have a provider vintage covering the requested cutoff.
  const succeededSourceIds = new Set(
    sourceAttempts.filter((attempt) => attempt.status === "succeeded").map((a) => a.adapterId),
  );
  const anySelectedSucceeded = selected.some((adapter) => succeededSourceIds.has(adapter.id));
  return {
    ...baseReceipt,
    status:
      records.length > 0 &&
      anySelectedSucceeded &&
      invalidRecordCount === 0 &&
      unverifiedVintageCount === 0
        ? "ready"
        : "needs_review",
    missingEvidence: [
      ...(anySelectedSucceeded ? [] : ["successful_finance_market_collection"]),
      ...invalidEvidence,
      ...(unverifiedVintageCount > 0 ? ["point_in_time_macro_vintage"] : []),
    ],
    requiredNextSteps: [
      ...(failedAttempts.length > 0 ? ["inspect_source_attempt_failures"] : []),
      ...(invalidRecordCount > 0 ? ["inspect_out_of_window_collection_records"] : []),
      ...(unverifiedVintageCount > 0
        ? ["obtain_macro_vintage_available_before_asof_or_use_live_now_for_current_research"]
        : []),
    ],
  };
}

export function resolveFinanceMarketCollectionRegistryOptionsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): FinanceMarketCollectionRegistryOptions {
  if (env === process.env) {
    env = resolveFinanceCredentialEnv(env);
  }
  return {
    alphaVantageApiKey: env.ALPHA_VANTAGE_API_KEY?.trim() || undefined,
    coinGeckoApiKey: env.COINGECKO_API_KEY?.trim() || undefined,
    massiveApiKey: env.MASSIVE_API_KEY?.trim() || undefined,
    finnhubApiKey: env.FINNHUB_API_KEY?.trim() || undefined,
    fredApiKey: env.FRED_API_KEY?.trim() || undefined,
    fmpApiKey: env.FMP_API_KEY?.trim() || undefined,
    deepseekSearchApiKey:
      env.DEEPSEEK_SEARCH_API_KEY?.trim() || env.DEEPSEEK_API_KEY?.trim() || undefined,
    deepseekSearchBaseUrl: env.DEEPSEEK_SEARCH_BASE_URL?.trim() || undefined,
    twelveDataApiKey: env.TWELVE_DATA_API_KEY?.trim() || undefined,
    alpacaApiKeyId: env.ALPACA_API_KEY_ID?.trim() || undefined,
    alpacaApiSecretKey: env.ALPACA_API_SECRET_KEY?.trim() || undefined,
    alpacaDataFeed: env.ALPACA_DATA_FEED?.trim() || "iex",
    includeYahooPublicSources: env.LCX_ENABLE_YAHOO_PUBLIC_SOURCES === "1",
  };
}

export function createFinanceMarketCollectionRegistry(
  options: FinanceMarketCollectionRegistryOptions = {},
): readonly FinanceMarketCollectionAdapter[] {
  const adapters: FinanceMarketCollectionAdapter[] = [
    ...createRegisteredCapabilityAdapters(options),
    ...createDeribitPublicCollectionAdapters({
      fetchImpl: options.fetchImpl,
      captureRawResponse: options.captureRawResponse,
    }),
    createBinancePublicEodHistoryCollectionAdapter({ fetchImpl: options.fetchImpl }),
    createFredPublicIndexHistoryCollectionAdapter({ fetchImpl: options.fetchImpl }),
    createBlsMacroSeriesCollectionAdapter({ fetchImpl: options.fetchImpl }),
    createTreasuryDebtCollectionAdapter({ fetchImpl: options.fetchImpl }),
    createTreasuryAverageInterestRatesCollectionAdapter({ fetchImpl: options.fetchImpl }),
    createSecFilingsCollectionAdapter({ fetchImpl: options.fetchImpl }),
    createSecAnnualOperatingStatementsAdapter({ fetchImpl: options.fetchImpl }),
    createGdeltPublicNewsCollectionAdapter({ fetchImpl: options.fetchImpl }),
    createGdeltNewsTitlesAdapter({ fetchImpl: options.fetchImpl }),
    // Additive news source, never a replacement: GDELT stays above it.
    ...(options.deepseekSearchApiKey?.trim()
      ? [
          createDeepseekSearchAdapter({
            apiKey: options.deepseekSearchApiKey,
            baseUrl: options.deepseekSearchBaseUrl,
            fetchImpl: options.fetchImpl,
          }),
        ]
      : []),
    createGoogleNewsRssCollectionAdapter({ fetchImpl: options.fetchImpl }),
    // Unconditional, unlike the Yahoo sources: Yahoo answers 403 to every
    // mainland-China source IP, so on such a host this is the only adapter that
    // can return US equity end-of-day bars at all.
    createChinaReachableUsEodHistoryCollectionAdapter({ fetchImpl: options.fetchImpl }),
  ];
  if (options.includeYahooPublicSources) {
    adapters.push(
      createYahooPublicEodHistoryCollectionAdapter({ fetchImpl: options.fetchImpl }),
      createYahooFinanceRssCollectionAdapter({ fetchImpl: options.fetchImpl }),
    );
  }
  if (options.alpacaApiKeyId?.trim() && options.alpacaApiSecretKey?.trim()) {
    // Read-only options evidence. Placement stays wherever `routeFinanceInstrument` says
    // (moomoo today); using Alpaca for the chain is a data choice, not a venue choice.
    adapters.push(
      createAlpacaOptionsChainCollectionAdapter({
        keyId: options.alpacaApiKeyId,
        secretKey: options.alpacaApiSecretKey,
        ...(options.alpacaDataFeed === undefined ? {} : { feed: options.alpacaDataFeed }),
        fetchImpl: options.fetchImpl,
      }),
    );
  }
  // Keyless, delayed options quotes. Registered unconditionally: it is the only options chain
  // source that answers without a paid plan or a venue options permission (2026-12-12), and a
  // provider that is entitled may still fail, so it belongs in the fallback order.
  adapters.push(createNasdaqOptionsChainCollectionAdapter({ fetchImpl: options.fetchImpl }));
  if (options.massiveApiKey?.trim()) {
    adapters.push(
      createMassiveNewsCollectionAdapter({
        apiKey: options.massiveApiKey,
        fetchImpl: options.fetchImpl,
      }),
      createMassiveOptionsChainCollectionAdapter({
        apiKey: options.massiveApiKey,
        fetchImpl: options.fetchImpl,
      }),
      createMassiveDividendsCollectionAdapter({
        apiKey: options.massiveApiKey,
        fetchImpl: options.fetchImpl,
      }),
      createMassiveSplitsCollectionAdapter({
        apiKey: options.massiveApiKey,
        fetchImpl: options.fetchImpl,
      }),
    );
  }
  if (options.finnhubApiKey?.trim()) {
    adapters.push(
      createFinnhubNewsCollectionAdapter({
        apiKey: options.finnhubApiKey,
        fetchImpl: options.fetchImpl,
      }),
    );
  }
  if (options.fredApiKey?.trim()) {
    adapters.push(
      createFredMacroSeriesCollectionAdapter({
        apiKey: options.fredApiKey,
        fetchImpl: options.fetchImpl,
      }),
    );
  }
  adapters.push(...(options.additionalAdapters ?? []));
  // Removed at the owner (2026-12-04): every FMP endpoint answered 402 on this account, and
  // Yahoo's EOD endpoint answers 403 from a mainland host. Their remaining jobs are covered by
  // Alpaca/Massive/Twelve Data/Sina (EOD), Alpha Vantage/Finnhub/SEC (fundamentals) and
  // Massive/Finnhub/GDELT/Google/Yahoo RSS (news). The Yahoo RSS news adapter is kept: it
  // answers 200.
  return adapters.filter(
    (adapter) => !adapter.id.startsWith("fmp_") && adapter.id !== "yahoo_public_eod_history",
  );
}
