/**
 * One pass over a pool of instruments, recording what the signals said.
 *
 * Shared by the operator script and the agent tool on purpose. Two copies of a
 * sampler would drift, and then the script and the tool would disagree about
 * what the system believed on a given day - which is worse than either being
 * wrong, because the disagreement is invisible until someone compares them.
 *
 * Breadth is the point: a low-frequency judgement on one symbol needs years to
 * produce a usable sample, while the same judgement across forty symbols
 * produces a comparable number of observations in weeks.
 *
 * Deliberately deterministic - no model is called. Fifty instruments through a
 * model would be slow and rate-limited, and the resulting samples would not be
 * repeatable, so a calibration number computed over them would measure the
 * model's mood rather than the signal's accuracy.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { readFinanceBarLedger, type FinanceBar } from "./finance-bar-ledger.js";
import { chartStructureSignal, computeChartStructure } from "./finance-chart-structure.js";
import { resolveFinanceCredentialEnv } from "./finance-credential-env.js";
import {
  defaultEvidenceWindow,
  parseAvPublishedAgeDays,
  type NewsItem,
} from "./finance-evidence-window.js";
import { createFmpFreeBasicEodCollectionAdapter } from "./finance-free-market-collection-adapters.js";
import { analystTargetSignal } from "./finance-fundamental-signal.js";
import {
  insiderPeriodAgeDays,
  insiderSentimentSignal,
  type InsiderSentimentPeriod,
} from "./finance-insider-signal.js";
import {
  MACRO_LOOKBACK_OBSERVATIONS,
  createPublicFredMacroSeriesSupplier,
  macroRouteFor,
  macroTrendSignal,
  type MacroObservation,
} from "./finance-macro-signal.js";
import { createFinanceMarketCollectionRegistry } from "./finance-market-collection-registry.js";
import {
  createFredMacroSeriesCollectionAdapter,
  runFinanceMarketCollectionRefresh,
} from "./finance-market-collection-registry.js";
import { newsSentimentSignal, scoreHeadline } from "./finance-news-sentiment-signal.js";
import { createRegisteredCapabilityAdapters } from "./finance-registered-capability-adapters.js";
import {
  relativeValueSpreadSignal,
  type RelativeValueBar,
  type RelativeValuePeer,
} from "./finance-relative-value-signal.js";
import { fuseSignals, type FinanceSignal } from "./finance-signal-fusion.js";
import { financeResearchSamplesPath, resolveFinanceStateDir } from "./finance-state-dir.js";
import { readFinanceStrategyRuleLedger } from "./finance-strategy-rule-ledger.js";
import { createFinanceUncachedFetch } from "./finance-write-transport.js";

export type BatchRecord = Readonly<{
  asOf: string;
  instrument: string;
  direction: string;
  conviction: number;
  agreement: number;
  sources: readonly string[];
  lastPrice: number;
  /** EOD date only. This is not an intraday observation or an execution quote. */
  lastPriceDate?: string;
  lastPriceSource?: string;
  /** Where the price came from: a live provider, the bar book, or nowhere. */
  priceSource: "live_eod" | "bar_ledger" | "none";
  target: number | null;
  refusals?: readonly string[];
  /** Settlement horizon in calendar days; absent means the backfill default (30). */
  horizonDays?: number;
  /** Signal configuration used for this sample; lets an enabled batch avoid inheriting a default-mode sample. */
  signalConfig?: "default" | "relative-value";
}>;

export const DEFAULT_POOL = [
  "AAPL",
  "MSFT",
  "NVDA",
  "AMZN",
  "GOOGL",
  "META",
  "TSLA",
  "AVGO",
  "JPM",
  "V",
  "MA",
  "UNH",
  "XOM",
  "JNJ",
  "PG",
  "HD",
  "MRK",
  "ABBV",
  "CVX",
  "LLY",
  "PEP",
  "KO",
  "BAC",
  "PFE",
  "TMO",
  "COST",
  "WMT",
  "DIS",
  "CSCO",
  "MCD",
  "ABT",
  "DHR",
  "VZ",
  "ADBE",
  "NFLX",
  "CRM",
  "AMD",
  "INTC",
  "QCOM",
  "TXN",
] as const;

/**
 * The instruments an active rule actually trades.
 *
 * Sampling a hard-coded pool while trading a different one produces a track
 * record that cannot be used: the calibration numbers then describe symbols the
 * system never trades, so a threshold derived from them is derived from the
 * wrong universe. Link health flags this as `sample_universe_overlap`. Reading
 * the rule ledger means the two cannot drift apart.
 *
 * Falls back to an empty list, and callers keep their own fallback, so a ledger
 * that cannot be read never silently becomes "sample nothing".
 */
async function activeRuleInstruments(directory?: string): Promise<string[]> {
  try {
    const state = resolveFinanceStateDir({ directory });
    const read = (await readFinanceStrategyRuleLedger(state.directory, {})) as {
      ledger?: { rules?: readonly unknown[] };
    };
    const out = new Set<string>();
    for (const row of read.ledger?.rules ?? []) {
      const rule = row as { state?: unknown; instruments?: unknown };
      if (rule.state !== "active" || !Array.isArray(rule.instruments)) {
        continue;
      }
      for (const symbol of rule.instruments) {
        if (typeof symbol === "string" && symbol.trim().length > 0) {
          out.add(symbol.trim().toUpperCase());
        }
      }
    }
    return [...out];
  } catch {
    return [];
  }
}

/**
 * Provider keys must not reach a log through an error message, because a fetch
 * error can carry the request URL - and these URLs carry the key.
 */
function scrub(text: string): string {
  return text
    .replace(/apikey=[^&\s"']+/giu, "apikey=***")
    .replace(/token=[^&\s"']+/giu, "token=***");
}

function keyFrom(env: Record<string, unknown>, name: string): string {
  const value = env[name];
  return typeof value === "string" ? value : "";
}

/**
 * Keys already recorded, as instrument|day.
 *
 * When `signalConfig` is `"relative-value"`, only samples recorded with that same signal
 * configuration count as already sampled: a symbol recorded earlier on the same day by the
 * default-mode `finance_research_batch_run` tool (which has no relative-value opt-in) must not
 * stop the nightly enabled batch from collecting that symbol with the relative-value reading.
 * Omitting `signalConfig` keeps the original behavior -- every priced sample counts -- so
 * default-mode callers remain idempotent against both default and enabled samples.
 */
export function recordedKeys(
  path: string,
  options: { signalConfig?: "default" | "relative-value" } = {},
): Set<string> {
  if (!existsSync(path)) {
    return new Set();
  }
  return new Set(
    readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .flatMap((line) => {
        try {
          const row = JSON.parse(line) as {
            instrument?: unknown;
            asOf?: unknown;
            lastPrice?: unknown;
            signalConfig?: unknown;
          };
          // A sample with no price is not an observation that has been taken, it is an
          // observation that failed -- recorded while a provider was refusing this symbol,
          // carrying `lastPrice: 0`. Treating it as "already sampled" freezes that failure
          // permanently: every later run skips it, and the loop never recovers even after
          // the cause is fixed. Idempotency protects against counting the same observation
          // twice; it must not protect a blank one.
          if (
            typeof row.instrument === "string" &&
            typeof row.asOf === "string" &&
            Number(row.lastPrice) > 0 &&
            (options.signalConfig !== "relative-value" || row.signalConfig === "relative-value")
          ) {
            return [row.instrument.toUpperCase() + "|" + row.asOf.slice(0, 10)];
          }
          return [];
        } catch {
          return [];
        }
      }),
  );
}

/**
 * Macro series from FRED: the keyed adapter when a key is configured, the public CSV endpoint
 * otherwise.
 *
 * It used to be absent without a key, and that absence was silent by design -- "an instrument then
 * has one fewer source". But the key is a *supply* detail, not a statement about the series: FRED
 * serves these series without one, over the same host and path the repo already reads for index
 * history. So "no key" was costing every instrument a source while looking like nothing at all.
 *
 * What it must never do is fall back to a number that looks like the series: an unreadable endpoint
 * throws, and the caller's "macro leg failed" warning names the instrument.
 */
function defaultMacroFor(
  env: Record<string, unknown>,
): ((seriesId: string) => Promise<readonly MacroObservation[]>) | undefined {
  const apiKey = keyFrom(env, "FRED_API_KEY");
  if (apiKey.length === 0) {
    return createPublicFredMacroSeriesSupplier();
  }
  const adapter = createFredMacroSeriesCollectionAdapter({ apiKey });
  return async (seriesId) => {
    const rows = await adapter.collect(
      {
        collection: "macro_series",
        instrument: seriesId,
        seriesId,
        assetClass: "macro",
        asOf: new Date().toISOString(),
        limit: MACRO_LOOKBACK_OBSERVATIONS + 1,
      } as never,
      AbortSignal.timeout(30_000),
    );
    return (Array.isArray(rows) ? rows : []).flatMap((row) => {
      const data = (row as { data?: Record<string, unknown> }).data ?? {};
      const date = typeof data.date === "string" ? data.date : "";
      const value = Number(data.value);
      return date.length > 0 && Number.isFinite(value) ? [{ date, value }] : [];
    });
  };
}

export type NewsReading = Readonly<{ sourceId: string; items: readonly NewsItem[] }>;

/**
 * Turn Finnhub company-news rows into NewsItems. Pure so the mapping is testable without network.
 * Finnhub supplies headlines and summaries but no sentiment score, so the existing auditable
 * `scoreHeadline` lexicon supplies one; `newsSentimentSignal` still caps its confidence at the
 * news ceiling and `summarizeNewsCohort` still refuses thin/neutral cohorts. Rows without a usable
 * timestamp or without any lexicon hit are dropped, never given a neutral 0 (silence is not a vote).
 */
export function finnhubNewsItems(rows: readonly unknown[], asOfMs: number): readonly NewsItem[] {
  const items: NewsItem[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) {
      continue;
    }
    const r = row as { datetime?: unknown; headline?: unknown; summary?: unknown };
    const publishedSec = Number(r.datetime);
    if (!Number.isFinite(publishedSec) || publishedSec <= 0) {
      continue;
    }
    const ageDays = (asOfMs - publishedSec * 1000) / 86_400_000;
    if (!Number.isFinite(ageDays) || ageDays < 0) {
      continue;
    }
    const headline = typeof r.headline === "string" ? r.headline : "";
    const summary = typeof r.summary === "string" ? r.summary : "";
    const score = scoreHeadline(headline + " " + summary);
    if (score !== undefined) {
      items.push({ ageDays, score });
    }
  }
  return items;
}

/**
 * News sentiment for the batch. Finnhub company-news is the primary source: it is covered by the
 * configured FINNHUB_API_KEY and returns real headlines (verified 2026-12-25), whereas Alpha
 * Vantage NEWS_SENTIMENT is a premium endpoint that returns no `feed` on the free key -- leaving
 * the news source silent in every real sample (0/389 through 2026-12-24) despite the signal and
 * its cohort logic being complete. Alpha Vantage is kept as a fallback when no Finnhub key exists.
 *
 * Finnhub news and Finnhub insider sentiment are two distinct observations (headline tone vs.
 * monthly insider buying), each with its own sourceId, not one dataset counted twice.
 *
 * The cohort logic is not here and must not be duplicated here: `summarizeNewsCohort` already
 * windows by days, weights by recency and refuses thin cohorts. This only supplies the items;
 * `newsSentimentSignal` turns them into a source fusion can count. Absent without any key, which
 * leaves the instrument with one fewer source -- never with a fabricated one.
 */
function defaultNewsFor(
  env: Record<string, unknown>,
): ((instrument: string) => Promise<NewsReading>) | undefined {
  const finnhubKey = keyFrom(env, "FINNHUB_API_KEY");
  const avKey = keyFrom(env, "ALPHA_VANTAGE_API_KEY");
  if (finnhubKey.length === 0 && avKey.length === 0) {
    return undefined;
  }
  return async (instrument) => {
    const fetchImpl = createFinanceUncachedFetch();
    const asOfMs = Date.now();
    if (finnhubKey.length > 0) {
      const to = new Date(asOfMs).toISOString().slice(0, 10);
      const from = new Date(asOfMs - 120 * 86_400_000).toISOString().slice(0, 10);
      const url =
        "https://finnhub.io/api/v1/company-news?symbol=" +
        encodeURIComponent(instrument) +
        "&from=" +
        from +
        "&to=" +
        to +
        "&token=" +
        encodeURIComponent(finnhubKey);
      const response = await fetchImpl(url, { headers: {} });
      const payload = JSON.parse(response.body) as unknown;
      return {
        sourceId: "finnhub-us-equity-news",
        items: finnhubNewsItems(Array.isArray(payload) ? payload : [], asOfMs),
      };
    }
    const url =
      "https://www.alphavantage.co/query?function=NEWS_SENTIMENT&tickers=" +
      encodeURIComponent(instrument) +
      "&limit=50&apikey=" +
      encodeURIComponent(avKey);
    const response = await fetchImpl(url, { headers: {} });
    const payload = JSON.parse(response.body) as {
      feed?: Array<{
        overall_sentiment_score?: number;
        ticker_sentiment?: Array<{ ticker?: string; ticker_sentiment_score?: string }>;
        time_published?: unknown;
      }>;
    };
    const items: NewsItem[] = [];
    for (const item of Array.isArray(payload.feed) ? payload.feed : []) {
      const match = (item.ticker_sentiment ?? []).find((entry) => entry.ticker === instrument);
      const raw = Number(match?.ticker_sentiment_score ?? item.overall_sentiment_score);
      // An article with no usable timestamp is dropped, not counted as fresh.
      const ageDays = parseAvPublishedAgeDays(item.time_published, asOfMs);
      if (Number.isFinite(raw) && ageDays !== null) {
        items.push({ ageDays, score: raw });
      }
    }
    return { sourceId: "alpha-vantage-news-sentiment", items };
  };
}

/**
 * Insider sentiment from Finnhub's monthly mspr series (free tier: verified 2026-12-12,
 * AAPL returned month-by-month `{year, month, change, mspr}`). The signal generator existed
 * but was never wired into the batch, so insider flow was a capability the plane owned and
 * never used. Returns the latest month only: mspr is a monthly aggregate, and an older month
 * would describe a regime the price bars no longer match.
 */
function defaultInsiderFor(
  env: Record<string, unknown>,
): ((instrument: string) => Promise<InsiderSentimentPeriod | undefined>) | undefined {
  const apiKey = keyFrom(env, "FINNHUB_API_KEY");
  if (apiKey.length === 0) {
    return undefined;
  }
  return async (instrument) => {
    const fetchImpl = createFinanceUncachedFetch();
    const to = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - 120 * 86_400_000).toISOString().slice(0, 10);
    const url =
      "https://finnhub.io/api/v1/stock/insider-sentiment?symbol=" +
      encodeURIComponent(instrument) +
      "&from=" +
      from +
      "&to=" +
      to +
      "&token=" +
      encodeURIComponent(apiKey);
    const response = await fetchImpl(url, { headers: {} });
    const payload = JSON.parse(response.body) as {
      data?: Array<{ year?: unknown; month?: unknown; change?: unknown; mspr?: unknown }>;
    };
    const rows = Array.isArray(payload.data) ? payload.data : [];
    const nowMs = Date.now();
    const candidates = rows.flatMap((row) => {
      const year = Number(row.year);
      const month = Number(row.month);
      const mspr = Number(row.mspr);
      if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(mspr)) {
        return [];
      }
      const change = Number(row.change);
      const period: InsiderSentimentPeriod = {
        year,
        month,
        mspr,
        change: Number.isFinite(change) ? change : 0,
      };
      // The newest row is often the month still in progress; its mspr is a partial
      // aggregate. Skip months whose end is in the future and take the latest closed
      // month, otherwise insiderSentimentSignal would silence this whole source.
      const ageDays = insiderPeriodAgeDays(period, nowMs);
      if (ageDays === null || ageDays < 0) {
        return [];
      }
      return [period];
    });
    const latest = candidates
      .toSorted((left, right) => left.year * 100 + left.month - (right.year * 100 + right.month))
      .at(-1);
    return latest === undefined ? undefined : latest;
  };
}

/**
 * Bars the system already recorded, used when a live provider will not serve the instrument.
 *
 * This is the loop reading back what it persisted. Free tiers are entitled to a subset of symbols
 * -- FMP answers HTTP 402 "Premium Query Parameter" for QQQ/GLD/TLT while serving SPY, and Alpaca
 * answers 200 with `bars: null` for the same instruments -- and a provider refusing a symbol is
 * not the same fact as the instrument having no price history. The bar book holds thousands of
 * bars for all of them. Sampling only from the network threw that away and reported `lastPrice: 0`,
 * which downstream reads as "no opinion" rather than "we did not look in our own book".
 */
function defaultBarFor(
  directory: string | undefined,
  instruments: readonly string[],
): (instrument: string) => Promise<readonly FinanceBar[]> {
  const root = resolveFinanceStateDir({ directory }).directory;
  let snapshot: Promise<Map<string, FinanceBar[]>> | undefined;
  return async (instrument) => {
    // One lazy verified snapshot per batch, shared even when several providers
    // refuse their symbols. Never retain it across independent sampling runs.
    snapshot ??= readFinanceBarLedger(root, { instruments })
      .then((ledger) => {
        const byInstrument = new Map<string, FinanceBar[]>();
        for (const bar of ledger.bars) {
          const rows = byInstrument.get(bar.instrument) ?? [];
          rows.push(bar);
          byInstrument.set(bar.instrument, rows);
        }
        return byInstrument;
      })
      .catch(() => new Map<string, FinanceBar[]>());
    // An unreadable book is a missing source, never a price.
    return (await snapshot).get(instrument) ?? [];
  };
}

/**
 * Dated close history for every instrument in the batch, keyed by instrument -- the "peer pool"
 * the relative-value (pairs) signal aligns by session date and correlates against.
 *
 * Deliberately built by calling the SAME `barFor` the price leg already uses, once per
 * instrument, rather than opening a second, independent `readFinanceBarLedger` read: `barFor`'s
 * default implementation caches one lazy snapshot behind a closure, so routing through it here
 * costs nothing extra once that snapshot is resolved, and a caller-injected test double for
 * `barFor` (bypassing the ledger entirely) is honoured for this too, rather than silently falling
 * back to a real disk read underneath an otherwise fully mocked batch.
 *
 * Dates are kept (not stripped) so the signal aligns shared sessions by date, never by position:
 * a live `eod_history` that includes the just-closed session and a peer still read from the bar
 * ledger have different row counts and would otherwise be mispaired.
 */
async function defaultPeerBars(
  barFor: (instrument: string) => Promise<readonly FinanceBar[]>,
  instruments: readonly string[],
): Promise<ReadonlyMap<string, readonly RelativeValueBar[]>> {
  const out = new Map<string, readonly RelativeValueBar[]>();
  for (const instrument of instruments) {
    const bars = (await barFor(instrument))
      .filter((bar) => Number(bar.close) > 0 && typeof bar.date === "string")
      .toSorted((a, b) => a.date.localeCompare(b.date));
    if (bars.length > 0) {
      out.set(
        instrument,
        bars.map((bar) => ({ date: bar.date, close: bar.close })),
      );
    }
  }
  return out;
}

/** Preserve the selected bar's own provenance; collection timestamps are not close-price times. */
export function researchPricedRows(
  records: readonly { data?: Record<string, unknown>; sourceUrlOrArtifact?: unknown }[],
) {
  return records
    .flatMap((record) => {
      const row = record.data ?? {};
      if (
        typeof row.date !== "string" ||
        !Number.isFinite(Number(row.close)) ||
        Number(row.close) <= 0
      ) {
        return [];
      }
      return [
        {
          date: row.date,
          close: Number(row.close),
          volume: Number(row.volume ?? 0),
          sourceUrlOrArtifact:
            typeof record.sourceUrlOrArtifact === "string" ? record.sourceUrlOrArtifact : undefined,
        },
      ];
    })
    .toSorted((a, b) => a.date.localeCompare(b.date));
}

async function collectOne(params: {
  instrument: string;
  asOf: string;
  /**
   * Every registered EOD adapter, not one chosen here.
   *
   * The sampler used to hard-code FMP alone. FMP's free tier answers HTTP 402
   * "Premium Query Parameter" for QQQ/GLD/TLT while serving SPY, so sampling read as
   * "these instruments have no price" when the real answer was "this provider is not
   * entitled to them". The registry already ranks `china_reachable_us_eod_history`
   * (priority 10) above FMP (40) and it serves all of them; bypassing the registry threw
   * that away. Selection belongs to the registry, which orders by priority and support.
   */
  eodAdapters: readonly ReturnType<typeof createFmpFreeBasicEodCollectionAdapter>[];
  targetAdapters: ReturnType<typeof createRegisteredCapabilityAdapters>;
  /** Bars already in the book, used when no provider will serve this instrument. */
  barFor?: (instrument: string) => Promise<readonly FinanceBar[]>;
  /**
   * Macro series supplier, injectable so sampling is testable without the network. Absent when no
   * macro provider is configured, in which case the instrument simply gets no macro source — the
   * same answer as a series that cannot be read.
   */
  macroFor?: (seriesId: string) => Promise<readonly MacroObservation[]>;
  /**
   * News supplier. Unlike `macroFor` there is no public fallback: news sentiment needs a keyed
   * Alpha Vantage API, so this is absent unless one is configured, and the instrument then has
   * one fewer source. Injectable so sampling is testable without the network.
   */
  newsFor?: (instrument: string) => Promise<NewsReading>;
  /**
   * Insider sentiment supplier (Finnhub monthly mspr). The signal generator already existed but
   * was never wired into the batch, so the plane only ever had price/macro/analyst sources.
   * Absent without a key; the instrument then simply has one fewer source.
   */
  insiderFor?: (instrument: string) => Promise<InsiderSentimentPeriod | undefined>;
  /**
   * Dated close history for every instrument in the batch (including this one; the signal excludes
   * self-pairing on its own). Absent means no relative-value reading for this instrument.
   */
  peerBars?: ReadonlyMap<string, readonly RelativeValueBar[]>;
  warn: (message: string) => void;
}): Promise<BatchRecord> {
  const { instrument, asOf } = params;
  const signals: FinanceSignal[] = [];
  let lastPrice = 0;
  let lastPriceDate: string | undefined;
  let lastPriceSource: string | undefined;
  let target: number | null = null;
  let priceSource: "live_eod" | "bar_ledger" | "none" = "none";
  // The dated closes actually used to price this instrument (live EOD, or bar-ledger fallback),
  // plus the price leg's provenance id so a relative-value reading shares chart structure's source
  // identity rather than pretending to be an independent second source from the same EOD feed.
  let instrumentBars: readonly RelativeValueBar[] = [];
  let priceSourceId: string | undefined;

  type PricedRow = { date: string; close: number; volume: number; sourceUrlOrArtifact?: string };
  const applyBars = (rows: readonly PricedRow[], sourceId: string): void => {
    if (rows.length === 0) {
      return;
    }
    const closes = rows.map((row) => row.close);
    // Kept regardless of what happens below: a relative-value read only needs dated price levels,
    // not the chart-structure read that follows.
    instrumentBars = rows.map((row) => ({ date: row.date, close: row.close }));
    priceSourceId = sourceId;
    const volumes = rows.map((row) => row.volume);
    lastPrice = closes[closes.length - 1] ?? 0;
    lastPriceDate = rows.at(-1)?.date;
    lastPriceSource = rows.at(-1)?.sourceUrlOrArtifact;
    if (lastPrice <= 0) {
      return;
    }
    const structure = computeChartStructure(closes);
    if (!structure) {
      return;
    }
    const recentVolume = volumes.slice(-10).reduce((a, b) => a + b, 0) / 10;
    const priorVolume = volumes.slice(-20, -10).reduce((a, b) => a + b, 0) / 10;
    const ratio = priorVolume > 0 ? recentVolume / priorVolume : 1;
    signals.push(
      chartStructureSignal(structure, {
        sourceId,
        observedAt: asOf,
        baseConfidence: ratio >= 1.1 ? 0.7 : ratio >= 0.9 ? 0.6 : 0.5,
        ref: "trend=" + structure.trend + " volumeRatio=" + ratio.toFixed(2),
      }),
    );
  };

  try {
    const result = await runFinanceMarketCollectionRefresh({
      request: {
        collection: "eod_history",
        instrument,
        assetClass: "us_equity",
        asOf,
        limit: 250,
        fromDate: new Date(Date.parse(asOf) - 400 * 86_400_000).toISOString().slice(0, 10),
        toDate: asOf.slice(0, 10),
      } as never,
      adapters: params.eodAdapters,
    });
    // Name the provider that actually answered. A signal claiming "fmp-eod-structure" when
    // another adapter served it would credit the wrong source and, worse, make two
    // independent-looking sources out of one.
    const servedBy =
      (result.records ?? [])
        .map((r) => (r as { providerName?: unknown }).providerName)
        .find((name): name is string => typeof name === "string" && name.length > 0) ??
      "unknown-eod";
    const rows = researchPricedRows(result.records ?? []);
    applyBars(rows, servedBy + "-eod-structure");
    if (lastPrice > 0) {
      priceSource = "live_eod";
    }
  } catch (error) {
    // Reported, not swallowed: a leg that fails for every instrument looks
    // exactly like a quiet market, and silence is the one failure this loop
    // cannot afford.
    params.warn("leg failed for " + instrument + ": " + scrub(String(error)).slice(0, 120));
  }

  // Fall back to the book only when no provider would serve the instrument. This is the
  // persisted-data leg of the loop, and it is deliberately second: a live close is fresher
  // than one already in the book, and using the book while a provider is merely slow would
  // quietly make every sample stale.
  if (lastPrice <= 0 && params.barFor !== undefined) {
    const bars = (await params.barFor(instrument))
      .filter((bar) => Number(bar.close) > 0 && typeof bar.date === "string")
      .toSorted((a, b) => a.date.localeCompare(b.date));
    if (bars.length > 0) {
      applyBars(
        bars.map((bar) => ({
          date: bar.date,
          close: bar.close,
          volume: Number(bar.volume ?? 0),
        })),
        "bar-ledger-eod-structure",
      );
    }
    if (lastPrice > 0) {
      priceSource = "bar_ledger";
      params.warn(
        "no provider would serve " +
          instrument +
          "; priced from " +
          bars.length +
          " bars already in the book, newest " +
          bars[bars.length - 1].date,
      );
    }
  }

  try {
    const result = await runFinanceMarketCollectionRefresh({
      request: {
        collection: "analyst_estimates",
        instrument,
        assetClass: "us_equity",
        asOf,
        limit: 3,
      } as never,
      adapters: params.targetAdapters,
    });
    const first = (result.records ?? [])[0] as
      | { data?: Record<string, number | string> }
      | undefined;
    const data = first?.data ?? {};
    if (lastPrice > 0 && Number(data.lastMonthAvgPriceTarget) > 0) {
      target = Number(data.lastMonthAvgPriceTarget);
      signals.push(
        analystTargetSignal(
          {
            currentPrice: lastPrice,
            avgTarget: target,
            analystCount: Number(data.lastMonthCount ?? 0),
            window: "lastMonth",
          },
          { observedAt: asOf },
        ),
      );
    }
  } catch (error) {
    params.warn("target leg failed for " + instrument + ": " + scrub(String(error)).slice(0, 120));
  }

  // Macro: the source that exists for instruments with no analysts. An ETF has no price targets,
  // so without this every instrument the rules trade could only ever be sampled as a refusal.
  const route = macroRouteFor(instrument);
  if (params.macroFor !== undefined && route !== undefined) {
    try {
      const observations = await params.macroFor(route.seriesId);
      const signal = macroTrendSignal({ route, observations, observedAt: asOf });
      // A series that has not moved is not a view, and neither is one that could not be read. Both
      // come back undefined and contribute nothing, rather than becoming a direction.
      if (signal !== undefined) {
        signals.push(signal);
      }
    } catch (error) {
      params.warn("macro leg failed for " + instrument + ": " + scrub(String(error)).slice(0, 120));
    }
  }

  // Insider flow: management buying their own stock is a view the price, macro and analyst
  // sources do not contain. Only a non-`hold` reading is pushed — the generator already
  // returns hold inside its deadband, and a hold adds a source without adding information.
  if (params.insiderFor !== undefined) {
    try {
      const period = await params.insiderFor(instrument);
      if (period !== undefined) {
        // mspr is a monthly aggregate, so the window is a month: a 30-day horizon gives a
        // 120-day lookback, which admits the current and previous month without reaching
        // into a stale regime.
        const signal = insiderSentimentSignal(period, {
          observedAt: asOf,
          window: defaultEvidenceWindow({ horizonDays: 30 }),
        });
        if (signal.direction !== "hold") {
          signals.push(signal);
        }
      }
    } catch (error) {
      params.warn(
        "insider leg failed for " + instrument + ": " + scrub(String(error)).slice(0, 120),
      );
    }
  }

  // News: a third independent source, and the only one that reacts to events rather than to
  // price or to a published series. It is also the weakest, and says nothing at all on a thin
  // or neutral cohort.
  if (params.newsFor !== undefined) {
    try {
      const reading = await params.newsFor(instrument);
      const signal = newsSentimentSignal({
        sourceId: reading.sourceId,
        items: reading.items,
        observedAt: asOf,
      });
      if (signal !== undefined) {
        signals.push(signal);
      }
    } catch (error) {
      params.warn("news leg failed for " + instrument + ": " + scrub(String(error)).slice(0, 120));
    }
  }

  // Relative value (statistical arbitrage): does this instrument stand abnormally far from its
  // most tightly correlated peer in the batch? One more reading for the same fusion gate below --
  // never a separate decision path, and bound to the price leg's own `sourceId` so `fuseSignals`
  // cannot count this and chart structure (two transformations of the same EOD feed) as two
  // independent sources. Never pushed when it has nothing to say (a correlated peer inside its
  // normal spread, or a non-stationary spread, returns `hold`).
  if (params.peerBars !== undefined && instrumentBars.length > 0 && priceSourceId !== undefined) {
    try {
      const peers: RelativeValuePeer[] = [...params.peerBars.entries()].map(
        ([peerInstrument, bars]) => ({ instrument: peerInstrument, bars }),
      );
      const signal = relativeValueSpreadSignal(instrument, instrumentBars, peers, {
        observedAt: asOf,
        sourceId: priceSourceId,
      });
      if (signal.direction !== "hold") {
        signals.push(signal);
      }
    } catch (error) {
      params.warn(
        "relative-value leg failed for " + instrument + ": " + scrub(String(error)).slice(0, 120),
      );
    }
  }

  const fused = fuseSignals(signals, { minSources: 2, minAgreement: 0.6 });
  if (!fused.ok) {
    return {
      asOf,
      instrument,
      direction: "none",
      conviction: 0,
      agreement: 0,
      sources: [],
      lastPrice,
      lastPriceDate,
      lastPriceSource,
      priceSource,
      target,
      refusals: [...fused.refusals],
    };
  }
  return {
    asOf,
    instrument,
    direction: fused.conclusion.direction,
    conviction: Number(fused.conclusion.conviction.toFixed(4)),
    agreement: Number(fused.conclusion.agreement.toFixed(4)),
    sources: fused.conclusion.evidence.map((e) => e.sourceId),
    lastPrice,
    lastPriceDate,
    lastPriceSource,
    priceSource,
    target,
  };
}

export async function runResearchBatch(
  params: {
    instruments?: readonly string[];
    recordPath?: string;
    /** Finance state directory. Defaults the same way every other finance reader does. */
    directory?: string;
    env?: NodeJS.ProcessEnv;
    /** Macro series supplier. Defaults to FRED when a key is configured, otherwise no macro source. */
    macroFor?: (seriesId: string) => Promise<readonly MacroObservation[]>;
    /** News supplier. Defaults to Alpha Vantage when a key is configured, otherwise no news source. */
    newsFor?: (instrument: string) => Promise<NewsReading>;
    /** Insider sentiment supplier. Defaults to Finnhub when a key is configured, otherwise no insider source. */
    insiderFor?: (instrument: string) => Promise<InsiderSentimentPeriod | undefined>;
    /** Bars already in the book. Defaults to the finance bar ledger; the last resort when no provider serves an instrument. */
    barFor?: (instrument: string) => Promise<readonly FinanceBar[]>;
    /**
     * Explicit override for the relative-value (pairs) source's dated peer pool. Takes precedence
     * over `enableRelativeValueSignal` when supplied.
     */
    peerBars?: ReadonlyMap<string, readonly RelativeValueBar[]>;
    /**
     * Turns the relative-value reading on, built from the same `barFor` the price leg already
     * uses (default false: every existing caller keeps its exact current behavior and I/O
     * pattern unless it opts in).
     */
    enableRelativeValueSignal?: boolean;
    warn?: (message: string) => void;
    /** Stamped on every record so settlement can score a shorter horizon than the default. */
    horizonDays?: number;
  } = {},
): Promise<{
  asOf: string;
  recordPath: string;
  universeSource: string;
  requested: number;
  recorded: readonly BatchRecord[];
  skipped: number;
}> {
  const env = (resolveFinanceCredentialEnv(params.env ?? process.env) ?? {}) as Record<
    string,
    unknown
  >;
  const fmpKey = keyFrom(env, "FMP_API_KEY");
  // Resolved, not relative. `state/finance/...` is the right book only while the caller happens
  // to be started from the repository root: a scheduler starts elsewhere and would write a second
  // samples file next to the first, and the night run would settle the empty one.
  const recordPath =
    params.recordPath ??
    financeResearchSamplesPath(resolveFinanceStateDir({ directory: params.directory }).directory);
  const ruleUniverse = await activeRuleInstruments(params.directory);
  const pool = ruleUniverse.length > 0 ? ruleUniverse : [...DEFAULT_POOL];
  const requested = (params.instruments ?? pool)
    .map((value) => value.trim().toUpperCase())
    .filter((value) => value.length > 0);

  const asOf = new Date().toISOString();
  // The whole registry, so the sampler uses what the system already has rather than one
  // adapter it happens to hold a key for. `runFinanceMarketCollectionRefresh` filters by
  // `supports()` and orders by priority.
  const eodAdapters = createFinanceMarketCollectionRegistry({
    fmpApiKey: keyFrom(env, "FMP_API_KEY"),
    alphaVantageApiKey: keyFrom(env, "ALPHA_VANTAGE_API_KEY"),
    massiveApiKey: keyFrom(env, "MASSIVE_API_KEY"),
    finnhubApiKey: keyFrom(env, "FINNHUB_API_KEY"),
    twelveDataApiKey: keyFrom(env, "TWELVE_DATA_API_KEY"),
    fredApiKey: keyFrom(env, "FRED_API_KEY"),
  });
  const targetAdapters = createRegisteredCapabilityAdapters({ fmpApiKey: fmpKey }).filter(
    (a) => a.id === "finnhub_stock_price_target",
  );

  const signalConfig: "default" | "relative-value" =
    params.enableRelativeValueSignal === true || params.peerBars !== undefined
      ? "relative-value"
      : "default";
  // Idempotent per instrument and day WITHIN the same signal configuration: a retry, a cron
  // overlap, or a re-run after a partial failure must not double-count an observation, but a
  // default-mode sample written earlier today by the tool must not prevent the nightly
  // relative-value batch from collecting that instrument with the richer signal set.
  const seen = recordedKeys(recordPath, { signalConfig });
  const day = asOf.slice(0, 10);
  const todo = requested.filter((symbol) => !seen.has(symbol + "|" + day));
  const skipped = requested.length - todo.length;

  const warn =
    params.warn ??
    ((message: string) => {
      try {
        process.stderr.write(message + "\n");
      } catch {
        // A logging failure must never stop sampling.
      }
    });

  const barFor = params.barFor ?? defaultBarFor(params.directory, todo);
  // Opt-in only, same precedent as macroFor/newsFor/insiderFor: absent (the default) means the
  // relative-value source is simply not present for this batch, not a forced extra read for
  // every existing caller that has never heard of it. `enableRelativeValueSignal: true` builds
  // the peer pool from the very `barFor` this batch is already paying for -- no second read.
  const peerBars =
    params.peerBars ??
    (params.enableRelativeValueSignal ? await defaultPeerBars(barFor, todo) : undefined);
  const recorded: BatchRecord[] = [];
  for (const instrument of todo) {
    const record = await collectOne({
      instrument,
      asOf,
      eodAdapters,
      targetAdapters,
      macroFor: params.macroFor ?? defaultMacroFor(env),
      newsFor: params.newsFor ?? defaultNewsFor(env),
      insiderFor: params.insiderFor ?? defaultInsiderFor(env),
      barFor,
      warn,
      peerBars,
    });
    recorded.push({
      ...record,
      ...(params.horizonDays !== undefined && params.horizonDays > 0
        ? { horizonDays: params.horizonDays }
        : {}),
      signalConfig,
    });
  }

  if (recorded.length > 0) {
    mkdirSync(dirname(recordPath), { recursive: true });
    appendFileSync(recordPath, recorded.map((r) => JSON.stringify(r)).join("\n") + "\n");
  }

  return {
    asOf,
    recordPath,
    universeSource: ruleUniverse.length > 0 ? "active_rule" : "fallback_pool",
    requested: requested.length,
    recorded,
    skipped,
  };
}
