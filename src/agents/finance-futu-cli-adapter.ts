/**
 * Read-only real-time market data adapter backed by the official `futu` CLI.
 *
 * The CLI owns its OAuth login and quote permissions; this module never reads token files
 * and never places orders. Missing binary, `not logged in`, or `permissions.quote === false`
 * are reported as explicit errors in the refresh receipt's `sourceAttempts`, never as
 * "no data", so a caller can distinguish an unauthenticated source from a quiet market.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { FinanceDataGatewayObservationInput } from "./finance-data-gateway.js";
import type {
  FinanceRealtimeSourceAdapter,
  FinanceRealtimeSourceRequest,
} from "./finance-realtime-source-registry.js";

const execFileAsync = promisify(execFile);

export type FutuCliRunResult = Readonly<{ stdout: string; stderr: string }>;
export type FutuCliRunner = (
  args: readonly string[],
  timeoutMs: number,
) => Promise<FutuCliRunResult>;

export type FutuCliAuthStatus = Readonly<{
  tokenStatus: string;
  quotePermission: boolean;
  tradePermission: boolean;
  /** ISO expiry from `token.expires_at`, or null when the CLI does not report it. */
  expiresAt: string | null;
}>;

export type FutuCliAuthCache = {
  current?: Readonly<{ checkedAt: number; status: FutuCliAuthStatus }>;
};

const AUTH_CHECK_CACHE_MS = 30_000;
const AUTH_REFRESH_MARGIN_MS = 10 * 60_000;

// Open-ended key sets: the CLI may rename fields between versions, so recognition is by
// canonical concept rather than one exact wire name. Unknown names still fail explicitly.
const PRICE_KEYS = [
  "last_price",
  "lastPrice",
  "last",
  "price",
  "current_price",
  "currentPrice",
  "current",
  "close",
  "trade_price",
  "tradePrice",
  "mark_price",
  "markPrice",
  "last_done",
  "lastDone",
  "value",
] as const;
const TIME_KEYS = [
  "data_time",
  "update_time",
  "updateTime",
  "quote_time",
  "quoteTime",
  "timestamp",
  "time",
  "as_of",
  "asOf",
  "last_done_time",
  "lastDoneTime",
  "trade_time",
  "tradeTime",
] as const;
const CURRENCY_KEYS = [
  "currency",
  "quoteCurrency",
  "quote_currency",
  "currency_code",
  "currencyCode",
  "ccy",
] as const;
const SYMBOL_KEYS = ["code", "symbol", "instrument", "stock_code"] as const;

// Fallback table when the CLI omits `currency`. Extendable at runtime via
// `LCX_FUTU_MARKET_CURRENCY` (JSON object of MARKET -> ISO-4217), so a new market never
// requires a code change and is never silently guessed as USD.
const DEFAULT_MARKET_CURRENCY: Readonly<Record<string, string>> = {
  US: "USD",
  HK: "HKD",
  CN: "CNY",
  SH: "CNY",
  SZ: "CNY",
  SG: "SGD",
  MY: "MYR",
  JP: "JPY",
  AU: "AUD",
  CA: "CAD",
  KR: "KRW",
  TW: "TWD",
  UK: "GBP",
  LSE: "GBP",
  DE: "EUR",
  FR: "EUR",
};

function resolveMarketCurrency(market: string): string | undefined {
  let overrides: Record<string, unknown> = {};
  const raw = process.env.LCX_FUTU_MARKET_CURRENCY?.trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        overrides = parsed as Record<string, unknown>;
      }
    } catch {
      throw new Error("LCX_FUTU_MARKET_CURRENCY must be a JSON object of MARKET -> ISO currency");
    }
  }
  const override = overrides[market];
  if (typeof override === "string" && override.trim()) {
    return override.trim().toUpperCase();
  }
  return DEFAULT_MARKET_CURRENCY[market];
}

// Local pacing for the CLI subprocess: the HTTP quota guard only governs `ApiFetch`, so a
// continuously running heartbeat plus research plus 8788 calls needs its own conservative
// ceiling before an unpublished vendor limit turns into a burst of failures.
const FUTU_CLI_COOLDOWN_MS = 15 * 60_000;
const FUTU_LIMIT_PATTERN = /PERMISSION_DENIED|RATE_LIMIT|too many requests|\b429\b|daily limit/i;
const futuCooldowns = new Map<string, number>();
let futuLastDispatchAtMs = 0;
let futuDayCalls = 0;
let futuDayKey = "";

function resolveFutuCliMinIntervalMs(): number {
  const raw = process.env.LCX_FUTU_CLI_MIN_INTERVAL_MS?.trim();
  if (!raw) {
    return 1_001;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("LCX_FUTU_CLI_MIN_INTERVAL_MS must be a non-negative number");
  }
  return value;
}

function resolveFutuCliMaxDayCalls(): number {
  const raw = process.env.LCX_FUTU_CLI_MAX_DAY_CALLS?.trim();
  if (!raw) {
    return 500;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("LCX_FUTU_CLI_MAX_DAY_CALLS must be a positive integer");
  }
  return value;
}

function defaultRunner(binary: string): FutuCliRunner {
  return async (args, timeoutMs) => {
    const now = Date.now();
    const utcDay = new Date(now).toISOString().slice(0, 10);
    if (utcDay !== futuDayKey) {
      futuDayKey = utcDay;
      futuDayCalls = 0;
    }
    const maxDayCalls = resolveFutuCliMaxDayCalls();
    if (futuDayCalls >= maxDayCalls) {
      throw new Error(
        `futu CLI local day budget exhausted (${maxDayCalls} calls on ${utcDay}); raise LCX_FUTU_CLI_MAX_DAY_CALLS only with evidence of a higher vendor limit`,
      );
    }
    const waitMs = Math.max(0, futuLastDispatchAtMs + resolveFutuCliMinIntervalMs() - now);
    if (waitMs > 0) {
      await delay(waitMs);
    }
    futuLastDispatchAtMs = Date.now();
    futuDayCalls += 1;
    const { stdout, stderr } = await execFileAsync(binary, [...args, "--source", "skill"], {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      env: process.env,
    });
    return { stdout, stderr };
  };
}

export function resolveFutuCliBinary(binary?: string): string | undefined {
  if (binary?.trim()) {
    return binary.trim();
  }
  if (process.env.FUTU_CLI_BIN?.trim()) {
    return process.env.FUTU_CLI_BIN.trim();
  }
  const installed = join(homedir(), ".futu", "bin", "futu");
  return existsSync(installed) ? installed : undefined;
}

/**
 * Accept any `MARKET.CODE` without a market whitelist; bare US tickers are qualified as
 * `US.<TICKER>` under the system's declared `us_equity` scope. New markets need no code change.
 */
export function toFutuCliSymbol(instrument: string, assetClass: string): string | undefined {
  const raw = instrument.trim().toUpperCase();
  if (!raw) {
    return undefined;
  }
  if (/^[A-Z]{2,8}\.[A-Z0-9][A-Z0-9._-]*$/.test(raw)) {
    return raw;
  }
  if (assetClass.trim().toLowerCase() === "us_equity" && /^[A-Z][A-Z0-9.-]*$/.test(raw)) {
    return `US.${raw}`;
  }
  return undefined;
}

function parseJsonValue(stdout: string): unknown {
  const text = stdout.trim();
  if (!text) {
    throw new Error("futu CLI returned no JSON output");
  }
  // `futu quote` returns a top-level array; `futu auth status` returns an object.
  try {
    return JSON.parse(text) as unknown;
  } catch {
    const start = text.indexOf("{");
    if (start < 0) {
      throw new Error("futu CLI returned no JSON object or array");
    }
    return JSON.parse(text.slice(start)) as unknown;
  }
}

export async function readFutuCliAuthStatus(runner: FutuCliRunner): Promise<FutuCliAuthStatus> {
  const { stdout, stderr } = await runner(["auth", "status", "--format", "json"], 10_000);
  let parsed: unknown;
  try {
    parsed = parseJsonValue(stdout);
  } catch {
    throw new Error(
      `futu auth status returned unreadable JSON: ${(stdout || stderr).trim().slice(0, 200)}`,
    );
  }
  const record = parsed as {
    token?: { status?: unknown; expires_at?: unknown };
    permissions?: { quote?: unknown; trade?: unknown };
  };
  const tokenStatus = typeof record.token?.status === "string" ? record.token.status : "unknown";
  const expiresRaw = Number(record.token?.expires_at);
  const expiresAt =
    Number.isFinite(expiresRaw) && expiresRaw > 0
      ? new Date(expiresRaw < 1e11 ? expiresRaw * 1000 : expiresRaw).toISOString()
      : null;
  if (tokenStatus !== "logged in") {
    throw new Error(
      `futu CLI is not logged in (token status: ${tokenStatus}${expiresAt ? `, expired ${expiresAt}` : ""}); run "futu auth login" before real-time quotes`,
    );
  }
  if (record.permissions?.quote !== true) {
    throw new Error(
      'futu CLI account has no quote permission; run "futu auth login" with quote scope',
    );
  }
  return {
    tokenStatus,
    quotePermission: true,
    tradePermission: record.permissions.trade === true,
    expiresAt,
  };
}

/**
 * Keep the CLI token valid without manual re-login every two hours. `futu auth status` refreshes
 * a near-expiry token; `auth login --reuse-token --no-browser` is non-interactive while a valid
 * token exists. If neither restores quote permission, fail explicitly instead of serving stale or
 * empty quotes.
 */
export async function ensureFutuCliAuth(
  runner: FutuCliRunner,
  options: { now?: () => number; cache?: FutuCliAuthCache } = {},
): Promise<FutuCliAuthStatus> {
  const now = options.now ?? (() => Date.now());
  const cache = options.cache;
  const cached = cache?.current;
  if (
    cached &&
    now() - cached.checkedAt < AUTH_CHECK_CACHE_MS &&
    (!cached.status.expiresAt ||
      Date.parse(cached.status.expiresAt) - now() > AUTH_REFRESH_MARGIN_MS)
  ) {
    return cached.status;
  }
  let status: FutuCliAuthStatus | undefined;
  try {
    status = await readFutuCliAuthStatus(runner);
  } catch (error) {
    if (cache) {
      cache.current = undefined;
    }
    // `auth status` can itself refresh an expired token; only escalate to a reuse-token
    // exchange when the status check did not restore a usable session.
    try {
      await runner(["auth", "login", "--reuse-token", "--no-browser"], 30_000);
      status = await readFutuCliAuthStatus(runner);
    } catch {
      throw error;
    }
  }
  if (status.expiresAt && Date.parse(status.expiresAt) - now() <= AUTH_REFRESH_MARGIN_MS) {
    try {
      await runner(["auth", "login", "--reuse-token", "--no-browser"], 30_000);
      status = await readFutuCliAuthStatus(runner);
    } catch {
      throw new Error(
        `futu CLI token is near expiry (${status.expiresAt}) and automatic refresh failed; run "futu auth login" manually`,
      );
    }
  }
  if (cache) {
    cache.current = { checkedAt: now(), status };
  }
  return status;
}

type QuoteRecord = Readonly<{ record: Record<string, unknown>; session: string | null }>;

function hasPositivePrice(record: Record<string, unknown>): boolean {
  return PRICE_KEYS.some((key) => {
    const value = Number(record[key]);
    return Number.isFinite(value) && value > 0;
  });
}

function collectQuoteRecords(
  value: unknown,
  depth = 0,
  session: string | null = null,
): QuoteRecord[] {
  if (depth > 6 || value === null || typeof value !== "object") {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectQuoteRecords(item, depth + 1, session));
  }
  const record = value as Record<string, unknown>;
  const out: QuoteRecord[] = [];
  if (
    hasPositivePrice(record) ||
    TIME_KEYS.some((key) => normalizeFutuTimestamp(record[key]) !== undefined) ||
    SYMBOL_KEYS.some((key) => typeof record[key] === "string")
  ) {
    out.push({ record, session });
  }
  for (const [key, nested] of Object.entries(record)) {
    if (nested && typeof nested === "object") {
      const nextSession = /market|session|pre|after|overnight|extended/i.test(key) ? key : session;
      out.push(...collectQuoteRecords(nested, depth + 1, nextSession));
    }
  }
  return out;
}

function recordMatchesSymbol(record: Record<string, unknown>, symbol: string): boolean {
  return SYMBOL_KEYS.some((key) => {
    const value = record[key];
    return typeof value === "string" && value.trim().toUpperCase() === symbol.toUpperCase();
  });
}

function pickQuoteRecord(parsed: unknown, symbol: string): QuoteRecord | undefined {
  const candidates = collectQuoteRecords(parsed)
    .map((entry) => {
      const hasPrice = hasPositivePrice(entry.record);
      const hasTime = TIME_KEYS.some(
        (key) => normalizeFutuTimestamp(entry.record[key]) !== undefined,
      );
      const score =
        (recordMatchesSymbol(entry.record, symbol) ? 8 : 0) +
        (hasPrice && hasTime ? 4 : hasPrice ? 2 : 0) +
        (entry.session === null ? 1 : 0);
      return { ...entry, hasPrice, hasTime, score };
    })
    .filter((entry) => entry.hasPrice)
    .toSorted((left, right) => right.score - left.score);
  return candidates[0];
}

function pick(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null && record[key] !== "") {
      return record[key];
    }
  }
  return undefined;
}

function normalizeFutuTimestamp(raw: unknown): string | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e11 ? raw * 1000 : raw;
    const date = new Date(ms);
    return Number.isFinite(date.getTime()) && ms < 8.64e15 ? date.toISOString() : undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d{10,13}$/.test(trimmed)) {
      return normalizeFutuTimestamp(Number(trimmed));
    }
    // Only accept unambiguous timestamps with an explicit timezone or Z; a local wall-clock
    // string without a zone must never be guessed into an observation timestamp.
    const normalized = trimmed.replace(
      /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))$/,
      "$1T$2",
    );
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(normalized)) {
      const date = new Date(normalized);
      return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
    }
  }
  return undefined;
}

export function parseFutuQuoteObservation(
  stdout: string,
  symbol: string,
): { price: number; quoteTimestamp: string; currency: string; session: string | null } {
  let parsed: unknown;
  try {
    parsed = parseJsonValue(stdout);
  } catch {
    throw new Error(`futu quote ${symbol} returned unreadable JSON`);
  }
  const selected = pickQuoteRecord(parsed, symbol);
  if (!selected) {
    throw new Error(`futu quote ${symbol} returned no usable price field`);
  }
  const price = Number(pick(selected.record, PRICE_KEYS));
  const quoteTimestamp = normalizeFutuTimestamp(pick(selected.record, TIME_KEYS));
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`futu quote ${symbol} returned an invalid price`);
  }
  if (!quoteTimestamp) {
    throw new Error(`futu quote ${symbol} returned no timezone-qualified timestamp`);
  }
  const currencyRaw = pick(selected.record, CURRENCY_KEYS);
  let currency: string | undefined;
  if (typeof currencyRaw === "string" && currencyRaw.trim()) {
    const explicit = currencyRaw.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(explicit)) {
      throw new Error(`futu quote ${symbol} returned an unrecognized currency: ${explicit}`);
    }
    currency = explicit;
  } else {
    const market = symbol.includes(".") ? symbol.slice(0, symbol.indexOf(".")).toUpperCase() : "";
    currency = market ? resolveMarketCurrency(market) : undefined;
    if (!currency) {
      throw new Error(
        `futu quote ${symbol} returned no currency and market ${market || "unknown"} has no declared currency; set LCX_FUTU_MARKET_CURRENCY`,
      );
    }
  }
  return { price, quoteTimestamp, currency, session: selected.session };
}

export function createFutuCliQuoteAdapter(
  options: {
    binary?: string;
    runner?: FutuCliRunner;
    timeoutMs?: number;
  } = {},
): FinanceRealtimeSourceAdapter {
  const binary = resolveFutuCliBinary(options.binary);
  const runner = options.runner ?? (binary ? defaultRunner(binary) : undefined);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const authCache: FutuCliAuthCache = {};
  return {
    id: "futu_cli_quote",
    providerName: "futu-cli-quote",
    providerRole: "primary_market_data",
    priority: 1,
    sampleRequest: { instrument: "AAPL", assetClass: "us_equity" },
    supports: (request: FinanceRealtimeSourceRequest) =>
      toFutuCliSymbol(request.instrument, request.assetClass) !== undefined,
    collect: async (request, signal): Promise<FinanceDataGatewayObservationInput> => {
      if (signal.aborted) {
        throw new Error("futu CLI adapter cancelled before dispatch");
      }
      if (!runner) {
        throw new Error(
          "futu CLI binary is not installed at ~/.futu/bin/futu (or FUTU_CLI_BIN); install the official futu CLI before requesting real-time quotes",
        );
      }
      await ensureFutuCliAuth(runner, { cache: authCache });
      const symbol = toFutuCliSymbol(request.instrument, request.assetClass);
      if (!symbol) {
        throw new Error(`instrument ${request.instrument} is not a supported futu CLI symbol`);
      }
      const cooldownUntil = futuCooldowns.get(symbol) ?? 0;
      if (Date.now() < cooldownUntil) {
        throw new Error(
          `futu CLI ${symbol} is in local cooldown until ${new Date(cooldownUntil).toISOString()} after a quote permission or rate limit`,
        );
      }
      let stdout: string;
      let stderr: string;
      try {
        ({ stdout, stderr } = await runner(["quote", symbol, "--format", "json"], timeoutMs));
      } catch (error) {
        if (FUTU_LIMIT_PATTERN.test((error as Error).message)) {
          futuCooldowns.set(symbol, Date.now() + FUTU_CLI_COOLDOWN_MS);
        }
        throw error;
      }
      if (signal.aborted) {
        throw new Error("futu CLI adapter cancelled after dispatch");
      }
      let observation: ReturnType<typeof parseFutuQuoteObservation>;
      try {
        observation = parseFutuQuoteObservation(stdout, symbol);
      } catch (error) {
        const hint = stderr.trim().slice(0, 200);
        if (FUTU_LIMIT_PATTERN.test(hint)) {
          futuCooldowns.set(symbol, Date.now() + FUTU_CLI_COOLDOWN_MS);
        }
        throw new Error(
          hint ? `${(error as Error).message}; stderr: ${hint}` : (error as Error).message,
          { cause: error },
        );
      }
      futuCooldowns.delete(symbol);
      return {
        providerName: "futu-cli-quote",
        providerRole: "primary_market_data",
        sourceFamily: "market_data_api",
        observedAt: request.asOf,
        timezone: "UTC",
        delayStatus: "realtime",
        fields: [
          {
            name: "last_price",
            value: observation.price,
            currency: observation.currency,
            adjusted: false,
            fieldDefinition: `realtime last price from futu-cli-quote${observation.session ? ` (${observation.session})` : ""}`,
            sourceTimestamp: observation.quoteTimestamp,
            sourceUrlOrArtifact: `futu-cli:quote:${symbol}${observation.session ? `:${observation.session}` : ""}`,
          },
        ],
      };
    },
  };
}
