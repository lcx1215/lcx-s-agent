import { resolveFinanceCredentialEnv } from "./finance-credential-env.js";
/**
 * MASSIVE (Polygon-compatible) minute-bar sync — delayed/historical bars only.
 *
 * The free tier answers `NOT_AUTHORIZED` for the current session but serves prior sessions
 * with `status:"DELAYED"` (verified 2026-12-12: 2026-12-11 range on the 12th returned 274
 * five-minute bars). So this is a backfill/backstop source, not a live feed: it fills a gap
 * in the ledger when Twelve Data's per-minute budget is spent, and it repairs a missed
 * session after the fact. It never claims today's unclosed bars.
 *
 * Same contract as the other intraday syncs: read-only market data plus a local ledger
 * write, `conflictPolicy:"skip"` on the shared bar keys, no order path.
 */
import {
  appendFinanceIntradayBars,
  type FinanceIntradayAppendInput,
} from "./finance-intraday-ledger.js";
import { resolveFinanceFetch, type FetchImpl } from "./finance-live-market-source.js";

export class MassiveIntradayBarsUnavailableError extends Error {
  constructor(
    readonly observation: {
      instrument: string;
      intervalSeconds: 60 | 300 | 900;
      start: string;
      end: string;
      observedAt: string;
      barsReceived: number;
      closedBarsAccepted: number;
    },
  ) {
    super(
      `massive intraday bars unavailable for ${observation.instrument} ` +
        `(${observation.intervalSeconds}s, received=${observation.barsReceived}, ` +
        `closed=${observation.closedBarsAccepted})`,
    );
    this.name = "MassiveIntradayBarsUnavailableError";
  }
}

const RANGE_TOKEN: Readonly<Record<60 | 300 | 900, string>> = Object.freeze({
  60: "1/minute",
  300: "5/minute",
  900: "15/minute",
});

function positive(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`massive intraday bar requires a positive ${field}`);
  }
  return value;
}

type MassiveBar = Readonly<{
  t?: unknown;
  o?: unknown;
  h?: unknown;
  l?: unknown;
  c?: unknown;
  v?: unknown;
}>;

export async function syncMassiveIntradayBars(options: {
  directory: string;
  instrument: string;
  start: string;
  end: string;
  intervalSeconds: 60 | 300 | 900;
  now?: () => Date;
  signal?: AbortSignal;
  fetchImpl?: FetchImpl;
  env?: NodeJS.ProcessEnv;
}) {
  const instrument = options.instrument.trim().toUpperCase();
  const observedAt = (options.now ?? (() => new Date()))().toISOString();
  const observedMs = Date.parse(observedAt);
  const signal = options.signal ?? new AbortController().signal;
  const env = options.env ?? resolveFinanceCredentialEnv({ ...process.env });
  const apiKey = env.MASSIVE_API_KEY?.trim();
  const unavailable = (barsReceived: number): MassiveIntradayBarsUnavailableError =>
    new MassiveIntradayBarsUnavailableError({
      instrument,
      intervalSeconds: options.intervalSeconds,
      start: options.start,
      end: options.end,
      observedAt,
      barsReceived,
      closedBarsAccepted: 0,
    });

  if (!apiKey) {
    throw unavailable(0);
  }

  const startMs = Date.parse(options.start);
  const endMs = Date.parse(options.end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new Error("massive intraday sync requires a valid start < end window");
  }
  // The aggregate API takes calendar dates (UTC) as the window bounds.
  const from = new Date(startMs).toISOString().slice(0, 10);
  const to = new Date(endMs).toISOString().slice(0, 10);
  const url =
    `https://api.massive.com/v2/aggs/ticker/${encodeURIComponent(instrument)}` +
    `/range/${RANGE_TOKEN[options.intervalSeconds]}/${from}/${to}` +
    `?adjusted=true&sort=asc&limit=50000&apiKey=${encodeURIComponent(apiKey)}`;
  const fetchImpl = resolveFinanceFetch(options.fetchImpl);
  let response: Awaited<ReturnType<typeof fetchImpl>>;
  try {
    response = await fetchImpl(url, { signal });
  } catch {
    signal.throwIfAborted();
    throw unavailable(0);
  }
  if (!response.ok) {
    throw unavailable(0);
  }
  const bodyText = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    throw unavailable(0);
  }
  const record =
    typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
  // `DELAYED` is a usable historical answer; `NOT_AUTHORIZED`/`ERROR` are refusals.
  if (record.status !== "DELAYED" && record.status !== "OK") {
    throw unavailable(0);
  }
  const results = Array.isArray(record.results) ? (record.results as MassiveBar[]) : [];
  if (results.length === 0) {
    throw unavailable(0);
  }

  let unclosedBarsSkipped = 0;
  const bars: FinanceIntradayAppendInput["bars"] = results.flatMap((bar) => {
    const ts = typeof bar.t === "number" ? bar.t : Number.NaN;
    if (!Number.isFinite(ts)) {
      return [];
    }
    const startAt = new Date(ts).toISOString();
    if (ts + options.intervalSeconds * 1_000 > observedMs) {
      unclosedBarsSkipped += 1;
      return [];
    }
    try {
      return [
        {
          startAt,
          open: positive(bar.o, "open"),
          high: positive(bar.h, "high"),
          low: positive(bar.l, "low"),
          close: positive(bar.c, "close"),
          volume: typeof bar.v === "number" && Number.isFinite(bar.v) && bar.v >= 0 ? bar.v : 0,
        },
      ];
    } catch {
      return [];
    }
  });

  if (bars.length === 0) {
    throw unavailable(results.length);
  }

  const append = await appendFinanceIntradayBars(options.directory, {
    instrument,
    intervalSeconds: options.intervalSeconds,
    observedAt,
    provenance: {
      origin: "MASSIVE aggregates (delayed)",
      sourceUrlOrArtifact: "https://api.massive.com/v2/aggs",
      feed: "sip",
    },
    bars,
    conflictPolicy: "skip" as const,
  });

  return Object.freeze({
    boundary: "read_only_market_data_then_local_ledger_write" as const,
    instrument,
    intervalSeconds: options.intervalSeconds,
    observedAt,
    pages: 1,
    barsReceived: results.length,
    closedBarsAccepted: bars.length,
    unclosedBarsSkipped,
    append,
    credentialsPersisted: false as const,
    orderPathTouched: false as const,
  });
}
