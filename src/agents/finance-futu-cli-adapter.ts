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

const FUTU_MARKET_PREFIXES = ["US", "HK", "CN", "SG", "MY", "JP"] as const;
const PRICE_KEYS = [
  "last",
  "lastPrice",
  "last_price",
  "price",
  "current",
  "currentPrice",
  "current_price",
  "close",
] as const;
const TIME_KEYS = [
  "data_time",
  "updateTime",
  "update_time",
  "quoteTime",
  "quote_time",
  "timestamp",
  "time",
  "asOf",
  "as_of",
] as const;
const CURRENCY_KEYS = ["currency", "quoteCurrency", "quote_currency"] as const;
// `futu quote` omits `currency` on standard equity responses; derive it from the MARKET.CODE
// prefix instead of defaulting every symbol to USD (which would mislabel HK.00700 as USD).
const MARKET_CURRENCY: Readonly<Record<string, string>> = {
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
};

function defaultRunner(binary: string): FutuCliRunner {
  return async (args, timeoutMs) => {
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

/** `MARKET.CODE` for the futu CLI; bare US tickers are qualified as `US.<TICKER>`. */
export function toFutuCliSymbol(instrument: string, assetClass: string): string | undefined {
  const raw = instrument.trim().toUpperCase();
  if (!raw) {
    return undefined;
  }
  const dot = raw.indexOf(".");
  if (dot > 0) {
    const prefix = raw.slice(0, dot);
    if ((FUTU_MARKET_PREFIXES as readonly string[]).includes(prefix) && raw.length > dot + 1) {
      return raw;
    }
    return undefined;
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

function firstRecordWithPrice(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 4 || value === null || typeof value !== "object") {
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstRecordWithPrice(item, depth + 1);
      if (found) {
        return found;
      }
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (PRICE_KEYS.some((key) => Number.isFinite(Number(record[key])) && Number(record[key]) > 0)) {
    return record;
  }
  for (const nested of Object.values(record)) {
    const found = firstRecordWithPrice(nested, depth + 1);
    if (found) {
      return found;
    }
  }
  return undefined;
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
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d{10,13}$/.test(trimmed)) {
      return normalizeFutuTimestamp(Number(trimmed));
    }
    // Only accept unambiguous ISO timestamps with an explicit timezone or Z; a local
    // wall-clock string without a zone must never be guessed into an observation timestamp.
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
      const date = new Date(trimmed);
      return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
    }
  }
  return undefined;
}

export function parseFutuQuoteObservation(
  stdout: string,
  symbol: string,
): { price: number; quoteTimestamp: string; currency: string } {
  let parsed: unknown;
  try {
    parsed = parseJsonValue(stdout);
  } catch {
    throw new Error(`futu quote ${symbol} returned unreadable JSON`);
  }
  const record = firstRecordWithPrice(parsed);
  if (!record) {
    throw new Error(`futu quote ${symbol} returned no usable price field`);
  }
  const price = Number(pick(record, PRICE_KEYS));
  const quoteTimestamp = normalizeFutuTimestamp(pick(record, TIME_KEYS));
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`futu quote ${symbol} returned an invalid price`);
  }
  if (!quoteTimestamp) {
    throw new Error(`futu quote ${symbol} returned no timezone-qualified timestamp`);
  }
  const currencyRaw = pick(record, CURRENCY_KEYS);
  const market = symbol.includes(".") ? symbol.slice(0, symbol.indexOf(".")).toUpperCase() : "";
  const currency =
    typeof currencyRaw === "string" && currencyRaw.trim()
      ? currencyRaw.trim().toUpperCase()
      : MARKET_CURRENCY[market];
  if (!currency) {
    throw new Error(
      `futu quote ${symbol} returned no currency and market ${market || "unknown"} has no declared currency`,
    );
  }
  return { price, quoteTimestamp, currency };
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
      const { stdout, stderr } = await runner(["quote", symbol, "--format", "json"], timeoutMs);
      if (signal.aborted) {
        throw new Error("futu CLI adapter cancelled after dispatch");
      }
      let observation: ReturnType<typeof parseFutuQuoteObservation>;
      try {
        observation = parseFutuQuoteObservation(stdout, symbol);
      } catch (error) {
        const hint = stderr.trim().slice(0, 200);
        throw new Error(
          hint ? `${(error as Error).message}; stderr: ${hint}` : (error as Error).message,
          { cause: error },
        );
      }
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
            fieldDefinition: "realtime last price from futu-cli-quote",
            sourceTimestamp: observation.quoteTimestamp,
            sourceUrlOrArtifact: `futu-cli:quote:${symbol}`,
          },
        ],
      };
    },
  };
}
