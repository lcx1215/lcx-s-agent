import { resolveFinanceCredentialEnv } from "./finance-credential-env.js";
/**
 * Twelve Data minute-bar sync for the resident intraday monitor.
 *
 * Why this exists: the moomoo history-kline endpoint is capped at 100 reads/day with a
 * seven-day release, and the intraday monitor asks for one read per instrument per closed
 * bar (76 instruments x ~78 five-minute bars/day). That cap is structurally too small, so
 * the monitor spent 2026-12-10 failing every tick. Twelve Data's free tier is 8 calls/min
 * and 800 calls/day on a separate quota pool, and the repo already declares that policy in
 * `finance-source-quota-policy.ts`; `resolveFinanceFetch` enforces it. This adapter gives
 * the monitor a second, independent bar source instead of loosening any trade gate.
 *
 * It is read-only market data plus a local ledger write: no order, no credential
 * persistence, no execution authority.
 */
import {
  appendFinanceIntradayBars,
  type FinanceIntradayAppendInput,
} from "./finance-intraday-ledger.js";
import { resolveFinanceFetch, type FetchImpl } from "./finance-live-market-source.js";

export class TwelveDataIntradayBarsUnavailableError extends Error {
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
      `twelve data intraday bars unavailable for ${observation.instrument} ` +
        `(${observation.intervalSeconds}s, received=${observation.barsReceived}, ` +
        `closed=${observation.closedBarsAccepted})`,
    );
    this.name = "TwelveDataIntradayBarsUnavailableError";
  }
}

const INTERVAL_TOKEN: Readonly<Record<60 | 300 | 900, string>> = Object.freeze({
  60: "1min",
  300: "5min",
  900: "15min",
});

/**
 * The governed fetch waits up to 26 hours for a slot rather than refusing, and the
 * declared Twelve Data policy is 8 calls/min with a 7.5 s minimum gap. With 76 monitor
 * instruments that turns one tick into a ~9.5 minute stall. So this module keeps its own
 * cheap budget and degrades immediately once the window is spent, leaving the waiting
 * behaviour for the rare single call that races the boundary. Limits sit below the
 * declared policy so the guard is a backstop, not the primary throttle.
 */
/**
 * Twelve Data's free tier allows 8 requests/minute with a 7.5 s minimum gap, so 8 x 7.5 s
 * exactly fills the minute. The governor enforces the same 8/min, so staying at 8 lets one
 * tick refresh eight instruments without tripping the guard; the ninth waits and is refused.
 */
export const TWELVE_DATA_INTRADAY_BUDGET_PER_MINUTE = 8;
const TWELVE_DATA_MAX_PER_DAY = 760;
let budgetMinute = -1;
let budgetMinuteUsed = 0;
let budgetDay = "";
let budgetDayUsed = 0;

function takeBudgetSlot(nowMs: number): boolean {
  const minute = Math.floor(nowMs / 60_000);
  const day = new Date(nowMs).toISOString().slice(0, 10);
  if (minute !== budgetMinute) {
    budgetMinute = minute;
    budgetMinuteUsed = 0;
  }
  if (day !== budgetDay) {
    budgetDay = day;
    budgetDayUsed = 0;
  }
  if (budgetMinuteUsed >= TWELVE_DATA_INTRADAY_BUDGET_PER_MINUTE) {
    return false;
  }
  if (budgetDayUsed >= TWELVE_DATA_MAX_PER_DAY) {
    return false;
  }
  budgetMinuteUsed += 1;
  budgetDayUsed += 1;
  return true;
}

/**
 * Twelve Data answers `datetime` in the exchange's own wall clock (`America/New_York` for
 * US equities), not UTC. Resolve the instant through `Intl` so a DST boundary is the
 * runtime's problem rather than a fixed offset assumption.
 */
export function twelveDataNyLocalToUtcIso(local: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/u.exec(local.trim());
  if (!match) {
    throw new Error(`twelve data datetime is not a NY local timestamp: ${local}`);
  }
  const [, y, mo, d, hh, mm, ss] = match;
  const wall = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(hh),
    Number(mm),
    Number(ss ?? 0),
  );
  let guess = wall;
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  // Two passes settle DST: the first corrects the offset at the guessed instant, the
  // second re-reads it at the corrected instant.
  for (let pass = 0; pass < 2; pass += 1) {
    const parts = format.formatToParts(new Date(guess));
    const value = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
    const rendered = Date.UTC(
      value("year"),
      value("month") - 1,
      value("day"),
      value("hour") % 24,
      value("minute"),
      value("second"),
    );
    guess += wall - rendered;
  }
  return new Date(guess).toISOString();
}

type TwelveDataValue = Readonly<{
  datetime?: unknown;
  open?: unknown;
  high?: unknown;
  low?: unknown;
  close?: unknown;
  volume?: unknown;
}>;

function positive(value: unknown, field: string): number {
  const parsed = typeof value === "string" ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`twelve data intraday bar requires a positive ${field}`);
  }
  return parsed;
}

function nonNegative(value: unknown): number {
  const parsed = typeof value === "string" ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isFinite(parsed) || parsed < 0) {
    return 0;
  }
  return parsed;
}

/**
 * Pull minute bars from Twelve Data and append them to the same intraday ledger the moomoo
 * sync writes. Signature mirrors `syncMoomooIntradayBars` so the monitor can take it
 * through `options.sync` without any change.
 */
export async function syncTwelveDataIntradayBars(options: {
  directory: string;
  instrument: string;
  start: string;
  end: string;
  intervalSeconds: 60 | 300 | 900;
  now?: () => Date;
  signal?: AbortSignal;
  /** Injectable fetch for tests; production uses the governed native fetch. */
  fetchImpl?: FetchImpl;
  /** Injectable credential env for tests; production reads the finance store. */
  env?: NodeJS.ProcessEnv;
}) {
  const instrument = options.instrument.trim().toUpperCase();
  const observedAt = (options.now ?? (() => new Date()))().toISOString();
  const observedMs = Date.parse(observedAt);
  const signal = options.signal ?? new AbortController().signal;
  const env = options.env ?? resolveFinanceCredentialEnv({ ...process.env });
  const apiKey = env.TWELVE_DATA_API_KEY?.trim();
  const unavailable = (barsReceived: number): TwelveDataIntradayBarsUnavailableError =>
    new TwelveDataIntradayBarsUnavailableError({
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
  if (!takeBudgetSlot(observedMs)) {
    // Budget spent for this minute/day: degrade without touching the network so the
    // monitor tick keeps its 60 s cadence instead of stalling on the quota guard.
    throw unavailable(0);
  }

  const startMs = Date.parse(options.start);
  const endMs = Date.parse(options.end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new Error("twelve data intraday sync requires a valid start < end window");
  }
  // Twelve Data bounds a single response; request the whole window and let `outputsize`
  // cover a full session of five-minute bars (78) with generous headroom.
  const params = new URLSearchParams({
    symbol: instrument,
    interval: INTERVAL_TOKEN[options.intervalSeconds],
    start_date: new Date(startMs).toISOString().slice(0, 19).replace("T", " "),
    end_date: new Date(endMs).toISOString().slice(0, 19).replace("T", " "),
    outputsize: "5000",
    timezone: "UTC",
    apikey: apiKey,
  });
  const url = `https://api.twelvedata.com/time_series?${params.toString()}`;
  const fetchImpl = resolveFinanceFetch(options.fetchImpl);
  let response: Awaited<ReturnType<typeof fetchImpl>>;
  try {
    response = await fetchImpl(url, { signal });
  } catch {
    // The governed fetch raises `ApiCallError` for a quota refusal, a 4xx/5xx and a
    // transport failure. None of those are this module's typed "no bars" error, so an
    // unwrapped one would escape the monitor's degradation path and abort the tick.
    // Abort must still propagate: it is how the resident stops.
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
  const values = Array.isArray(record.values) ? (record.values as TwelveDataValue[]) : [];
  if (values.length === 0) {
    // An error body (`code`/`message`) is a refusal, not an empty series.
    throw unavailable(0);
  }

  let unclosedBarsSkipped = 0;
  const bars: FinanceIntradayAppendInput["bars"] = values.flatMap((value) => {
    const raw = typeof value.datetime === "string" ? value.datetime : "";
    if (!raw) {
      return [];
    }
    let startAt: string;
    try {
      // `timezone=UTC` makes `datetime` UTC already; the NY conversion is only needed when
      // the provider ignores the parameter. Detect by shape: UTC answers carry no suffix,
      // so treat the declared timezone contract as authoritative and normalise to ISO.
      startAt = new Date(`${raw.replace(" ", "T")}Z`).toISOString();
    } catch {
      return [];
    }
    const barStart = Date.parse(startAt);
    if (!Number.isFinite(barStart)) {
      return [];
    }
    if (barStart + options.intervalSeconds * 1_000 > observedMs) {
      unclosedBarsSkipped += 1;
      return [];
    }
    try {
      return [
        {
          startAt,
          open: positive(value.open, "open"),
          high: positive(value.high, "high"),
          low: positive(value.low, "low"),
          close: positive(value.close, "close"),
          volume: nonNegative(value.volume),
        },
      ];
    } catch {
      return [];
    }
  });

  if (bars.length === 0) {
    throw unavailable(values.length);
  }

  const append = await appendFinanceIntradayBars(options.directory, {
    instrument,
    intervalSeconds: options.intervalSeconds,
    observedAt,
    provenance: {
      origin: "Twelve Data time_series",
      sourceUrlOrArtifact: "https://api.twelvedata.com/time_series",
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
    barsReceived: values.length,
    closedBarsAccepted: bars.length,
    unclosedBarsSkipped,
    append,
    credentialsPersisted: false as const,
    orderPathTouched: false as const,
  });
}
