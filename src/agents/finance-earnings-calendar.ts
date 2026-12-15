/**
 * Earnings dates from Finnhub, used to keep new exposure away from a scheduled report.
 *
 * A position opened the day before an earnings release is not the same trade as one opened
 * in a quiet window: the report is a gap risk the price-based rules cannot see. Finnhub's
 * free tier answers `/calendar/earnings` with `{symbol, date, hour}` (verified 2026-12-12:
 * CCL 2026-12-18, DRI, ...), which is enough to refuse or defer new entries inside the
 * window. This module only supplies the dates; the policy that uses them lives with the
 * candidate filter so the rule is visible where the decision is made.
 *
 * Cached for a day: the calendar changes slowly and the free tier is rate-limited.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { resolveFinanceCredentialEnv } from "./finance-credential-env.js";
import { resolveFinanceFetch, type FetchImpl } from "./finance-live-market-source.js";
import { resolveFinanceStateDir } from "./finance-state-dir.js";

export type FinanceEarningsDate = Readonly<{ date: string; hour?: string }>;

const CACHE_FILENAME = "earnings-calendar-cache.json";
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60_000;

/** Cached rows carry `symbol` so one window fetch can serve every requested ticker. */
type CachedEarningsRow = FinanceEarningsDate & { symbol: string };
type CacheFile = Record<string, { fetchedAt: string; dates: readonly CachedEarningsRow[] }>;

async function readCache(file: string): Promise<CacheFile> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as CacheFile) : {};
  } catch {
    return {};
  }
}

function dayOf(value: string): string | undefined {
  return /^\d{4}-\d{2}-\d{2}/u.test(value) ? value.slice(0, 10) : undefined;
}

/**
 * Read upcoming earnings dates per symbol within `[from, to]` (UTC days, inclusive).
 * Symbols absent from the answer map to an empty list: "no report scheduled in this window"
 * is a real answer, not a failure. A provider refusal leaves the cache untouched so the next
 * pass retries instead of treating an outage as "no earnings".
 */
export async function readFinanceEarningsCalendar(options: {
  directory: string;
  from: string;
  to: string;
  symbols: readonly string[];
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
  maxAgeMs?: number;
}): Promise<Map<string, readonly FinanceEarningsDate[]>> {
  const result = new Map<string, readonly FinanceEarningsDate[]>();
  const symbols = [...new Set(options.symbols.map((s) => s.trim().toUpperCase()))].filter(Boolean);
  if (symbols.length === 0) {
    return result;
  }
  const from = dayOf(options.from);
  const to = dayOf(options.to);
  if (from === undefined || to === undefined || to < from) {
    return result;
  }
  const stateDir = resolveFinanceStateDir({ directory: options.directory }).directory;
  const cacheFile = path.join(stateDir, CACHE_FILENAME);
  const cache = await readCache(cacheFile);
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const now = Date.now();
  // One cache entry covers the whole window: a date read for one window is still valid for
  // another as long as it is fresh, so the key includes the window bounds.
  const cacheKey = `${from}..${to}`;
  const entry = cache[cacheKey];
  const fetchedAt = entry ? Date.parse(entry.fetchedAt) : Number.NaN;
  const fresh = entry !== undefined && Number.isFinite(fetchedAt) && now - fetchedAt < maxAgeMs;
  let bySymbol: Map<string, readonly FinanceEarningsDate[]> | undefined;
  if (fresh && Array.isArray(entry.dates)) {
    const decoded = new Map<string, readonly FinanceEarningsDate[]>();
    let malformed = false;
    for (const row of entry.dates) {
      // Content written by this module always has `symbol`; a cache from an older schema must
      // not be trusted with a missing identity. Invalidate it so the network path rebuilds it.
      if (typeof row.symbol !== "string" || typeof row.date !== "string") {
        malformed = true;
        break;
      }
      const symbol = row.symbol.trim().toUpperCase();
      if (!symbol) {
        continue;
      }
      const list = decoded.get(symbol) ?? [];
      decoded.set(symbol, [...list, { date: row.date, ...(row.hour ? { hour: row.hour } : {}) }]);
    }
    if (!malformed) {
      bySymbol = decoded;
    }
  }
  if (bySymbol === undefined) {
    const env = options.env ?? resolveFinanceCredentialEnv({ ...process.env });
    const apiKey = env.FINNHUB_API_KEY?.trim();
    if (!apiKey) {
      return result;
    }
    const url =
      `https://finnhub.io/api/v1/calendar/earnings?from=${from}&to=${to}` +
      `&token=${encodeURIComponent(apiKey)}`;
    try {
      const response = await resolveFinanceFetch(options.fetchImpl)(url, {
        signal: options.signal ?? new AbortController().signal,
      });
      if (!response.ok) {
        return result;
      }
      const payload = JSON.parse(await response.text()) as {
        earningsCalendar?: readonly Record<string, unknown>[];
      };
      const rows: CachedEarningsRow[] = [];
      const fetched = new Map<string, readonly FinanceEarningsDate[]>();
      for (const row of payload.earningsCalendar ?? []) {
        const symbol = typeof row.symbol === "string" ? row.symbol.trim().toUpperCase() : "";
        const date = typeof row.date === "string" ? dayOf(row.date) : undefined;
        if (!symbol || date === undefined) {
          continue;
        }
        const hour = typeof row.hour === "string" && row.hour ? row.hour : undefined;
        rows.push({ symbol, date, ...(hour ? { hour } : {}) });
        const list = fetched.get(symbol) ?? [];
        fetched.set(symbol, [...list, { date, ...(hour ? { hour } : {}) }]);
      }
      cache[cacheKey] = { fetchedAt: new Date().toISOString(), dates: rows };
      bySymbol = fetched;
      try {
        await fs.writeFile(cacheFile, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
      } catch {
        // Cache write failure only costs a refetch; it must not fail the caller.
      }
    } catch {
      return result;
    }
  }
  for (const symbol of symbols) {
    result.set(symbol, bySymbol.get(symbol) ?? []);
  }
  return result;
}

/**
 * True when a report is scheduled within `windowDays` calendar days of `asOf` (inclusive of
 * the as-of day). Used to keep new exposure out of the earnings gap; existing positions keep
 * their own exit owner.
 */
export function hasEarningsWithin(
  dates: readonly FinanceEarningsDate[],
  asOf: string,
  windowDays: number,
): FinanceEarningsDate | undefined {
  const asOfMs = Date.parse(asOf);
  if (!Number.isFinite(asOfMs)) {
    return undefined;
  }
  const asOfDay = new Date(asOfMs).toISOString().slice(0, 10);
  const limitMs = asOfMs + windowDays * 86_400_000;
  const limitDay = new Date(limitMs).toISOString().slice(0, 10);
  return dates.find((entry) => entry.date >= asOfDay && entry.date <= limitDay);
}
