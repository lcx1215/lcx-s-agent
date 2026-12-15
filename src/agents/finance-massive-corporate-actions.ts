/**
 * Stock splits from MASSIVE (Polygon-compatible), used to forward-adjust price series.
 *
 * The bar ledger stores unadjusted closes, so a split reads as a one-day collapse: APH
 * 2026-09-03 (1:2) showed -48.7% and CRWD 2026-07-02 (1:4) showed -74.9%. Feeding that into
 * breadth/regime makes median returns and volatility wrong, and a real crash looks identical
 * to a split until the corporate action is checked. This module supplies the authoritative
 * ratio so analysis can adjust the series instead of mistaking a split for a loss.
 *
 * Results are cached on disk for a week: splits are rare and the free MASSIVE tier is
 * 5 requests/minute, so re-querying every breadth pass would be wasteful and slow.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { resolveFinanceCredentialEnv } from "./finance-credential-env.js";
import { resolveFinanceFetch, type FetchImpl } from "./finance-live-market-source.js";
import { resolveFinanceStateDir } from "./finance-state-dir.js";

export type FinanceStockSplit = Readonly<{ executionDate: string; from: number; to: number }>;

const CACHE_FILENAME = "stock-splits-cache.json";
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

type CacheEntry = { fetchedAt: string; splits: readonly FinanceStockSplit[] };
type CacheFile = Record<string, CacheEntry>;

async function readCache(file: string): Promise<CacheFile> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as CacheFile) : {};
  } catch {
    return {};
  }
}

/**
 * Read splits for the given tickers, hitting the network only for entries absent from or
 * older than the cache. A single-ticker failure is skipped (that instrument is then adjusted
 * with no splits, i.e. left as-is) rather than failing the whole pass.
 */
export async function readFinanceStockSplits(
  tickers: readonly string[],
  options: {
    directory: string;
    fetchImpl?: FetchImpl;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    maxAgeMs?: number;
  },
): Promise<Map<string, readonly FinanceStockSplit[]>> {
  const result = new Map<string, readonly FinanceStockSplit[]>();
  const unique = [...new Set(tickers.map((ticker) => ticker.trim().toUpperCase()))].filter(Boolean);
  if (unique.length === 0) {
    return result;
  }
  const stateDir = resolveFinanceStateDir({ directory: options.directory }).directory;
  const cacheFile = path.join(stateDir, CACHE_FILENAME);
  const cache = await readCache(cacheFile);
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const now = Date.now();
  const stale: string[] = [];
  for (const ticker of unique) {
    const entry = cache[ticker];
    const fetchedAt = entry ? Date.parse(entry.fetchedAt) : Number.NaN;
    if (entry && Number.isFinite(fetchedAt) && now - fetchedAt < maxAgeMs) {
      result.set(ticker, entry.splits);
    } else {
      stale.push(ticker);
    }
  }
  if (stale.length === 0) {
    return result;
  }
  const env = options.env ?? resolveFinanceCredentialEnv({ ...process.env });
  const apiKey = env.MASSIVE_API_KEY?.trim();
  if (!apiKey) {
    return result;
  }
  const fetchImpl = resolveFinanceFetch(options.fetchImpl);
  const signal = options.signal ?? new AbortController().signal;
  let dirty = false;
  for (const ticker of stale) {
    signal.throwIfAborted();
    try {
      const url =
        `https://api.massive.com/v3/reference/splits?ticker=${encodeURIComponent(ticker)}` +
        `&limit=100&apiKey=${encodeURIComponent(apiKey)}`;
      const response = await fetchImpl(url, { signal });
      if (!response.ok) {
        continue;
      }
      const payload = JSON.parse(await response.text()) as {
        status?: unknown;
        results?: readonly Record<string, unknown>[];
      };
      if (payload.status !== "OK") {
        continue;
      }
      const splits: FinanceStockSplit[] = [];
      for (const row of payload.results ?? []) {
        const from = Number(row.split_from);
        const to = Number(row.split_to);
        const executionDate = typeof row.execution_date === "string" ? row.execution_date : "";
        if (Number.isFinite(from) && from > 0 && Number.isFinite(to) && to > 0 && executionDate) {
          splits.push({ executionDate, from, to });
        }
      }
      cache[ticker] = { fetchedAt: new Date().toISOString(), splits };
      result.set(ticker, splits);
      dirty = true;
    } catch {
      // A refusal or network fault for one ticker leaves it unadjusted, never wrongly adjusted.
    }
  }
  if (dirty) {
    try {
      await fs.writeFile(cacheFile, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
    } catch {
      // A cache write failure only costs a refetch next pass; it must not fail the analysis.
    }
  }
  return result;
}

/**
 * Forward-adjust a dated close series: every close before a split's execution date is scaled
 * by `from / to`, so the series reads as one continuous contract. Splits at or after a date
 * leave that date unchanged. This never mutates the ledger — it adjusts a copy for analysis.
 */
export function adjustClosesForSplits(
  closes: readonly { date: string; close: number }[],
  splits: readonly FinanceStockSplit[],
): readonly { date: string; close: number }[] {
  if (splits.length === 0) {
    return closes;
  }
  const ordered = [...splits].toSorted((left, right) =>
    left.executionDate.localeCompare(right.executionDate),
  );
  return closes.map((entry) => {
    let close = entry.close;
    for (const split of ordered) {
      if (entry.date < split.executionDate) {
        close *= split.from / split.to;
      }
    }
    return { date: entry.date, close };
  });
}
