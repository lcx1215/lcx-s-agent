/**
 * Frequent mark writer for the position ledger.
 *
 * Why this exists: a mark was only appended when an order filled (the daily cycle) or when an
 * operator ran the mark script by hand, so every open position stayed valued at its last trade
 * price — sometimes from the previous session. The trading book then compared itself against
 * broker equity with a stale mark on every run, and the "position value" alert that fired on
 * every run stopped being read.
 *
 * Ownership stays where it already is: `finance-position-ledger.ts` owns which instruments are
 * open and how one mark is appended idempotently. This module only observes prices from an
 * independent market data feed and hands them over, plus two rules that owner does not hold:
 *
 * - A price is the last *trade*, never the broker's own `current_price`. Valuing from the broker
 *   would make the ledger's value check compare the broker against itself.
 * - A mark never moves backwards in time. A trade printed at 19:59:57 cannot replace the 20:00:00
 *   mark already in effect just because the writer ran later; replaying the same session's close
 *   is a skip, not a new observation.
 *
 * Marking is diagnostic-grade: every failure below returns an `unavailable` receipt with its
 * cause instead of throwing, because a missing or slow price source must not stop a trading
 * loop. Only cancellation propagates.
 */

import { resolveFinanceCredentialEnv } from "./finance-credential-env.js";
import {
  markFinanceAccountPositions,
  readFinanceAccountPositionLedger,
  readFinancePositionLedger,
  type FinancePositionMark,
} from "./finance-position-ledger.js";
import {
  createFinanceUncachedFetch,
  type FinanceUncachedFetch,
} from "./finance-write-transport.js";

export const FINANCE_MARK_DATA_HOST = "https://data.alpaca.markets";

/** Alpaca accepts a comma-separated symbol list; this keeps one request inside a sane URL. */
const SYMBOLS_PER_REQUEST = 100;

/**
 * The ledger itself refuses a record dated implausibly far in the future. Checking here as well
 * keeps one bad row from making the whole pass unavailable: the ledger throws, and this module
 * would otherwise report the batch as failed after it had already written the good marks.
 */
const FUTURE_TOLERANCE_MS = 5 * 60_000;

/** One market data read timeout. A slow snapshot is a missing observation, not a false price. */
const QUOTE_READ_TIMEOUT_MS = 30_000;

export type FinanceMarkQuoteRead = Readonly<{
  quotes: readonly FinancePositionMark[];
  /** Instruments whose snapshot carried no usable last trade. */
  missing: readonly string[];
  /** Instruments this endpoint cannot price (crypto pairs). */
  unsupported: readonly string[];
}>;

export type FinancePositionMarkingOutcome = Readonly<{
  status: "marked" | "no_open_positions" | "unavailable";
  openInstruments: readonly string[];
  quotes: Readonly<{
    found: number;
    missing: readonly string[];
    unsupported: readonly string[];
  }>;
  marked: readonly { instrument: string; price: number; at: string; appended: boolean }[];
  /** Prices older than the mark already in effect; replaying them would move the book back. */
  skippedOlderMarks: readonly { instrument: string; at: string; recordedAt: string }[];
  missingQuote: readonly string[];
  ignoredInstruments: readonly string[];
  rejected: readonly { instrument: string; reason: string }[];
  /** Present only when `status` is `unavailable`; names the layer that degraded. */
  diagnostic?: string;
}>;

/**
 * One uncached read transport per state directory, reused across passes.
 *
 * `createFinanceUncachedFetch` builds its own undici agent per instance. The resident scheduler
 * calls this pass every five minutes for the life of the process, so creating a transport per
 * call would open sockets this module never closes. Keyed by directory because the transport
 * carries per-book configuration, and two books must not share one.
 */
const defaultReaders = new Map<string, FinanceUncachedFetch>();

function defaultRead(directory: string): FinanceUncachedFetch {
  let reader = defaultReaders.get(directory);
  if (reader === undefined) {
    reader = createFinanceUncachedFetch({ directory });
    defaultReaders.set(directory, reader);
  }
  return reader;
}

function emptyOutcome(
  status: FinancePositionMarkingOutcome["status"],
): FinancePositionMarkingOutcome {
  return Object.freeze({
    status,
    openInstruments: Object.freeze([]),
    quotes: Object.freeze({ found: 0, missing: Object.freeze([]), unsupported: Object.freeze([]) }),
    marked: Object.freeze([]),
    skippedOlderMarks: Object.freeze([]),
    missingQuote: Object.freeze([]),
    ignoredInstruments: Object.freeze([]),
    rejected: Object.freeze([]),
  });
}

/**
 * Alpaca data credentials from the dedicated finance store. Absent is `undefined` rather than an
 * empty header pair, so the caller reports "credentials unavailable" instead of sending a
 * request the venue can only answer with 401.
 */
export function resolveFinanceMarkHeaders(
  env: NodeJS.ProcessEnv,
): Record<string, string> | undefined {
  const keyId = String(env.ALPACA_API_KEY_ID ?? "").trim();
  const secret = String(env.ALPACA_API_SECRET_KEY ?? "").trim();
  if (!keyId || !secret) {
    return undefined;
  }
  return {
    "APCA-API-KEY-ID": keyId,
    "APCA-API-SECRET-KEY": secret,
    accept: "application/json",
  };
}

/**
 * Read the last trade for each instrument in as few requests as the API allows.
 *
 * `latestTrade.p` rather than the quote midpoint: the stored book values a position at a traded
 * price, and an IEX quote outside regular hours can be dollars wide, which would make the mark a
 * spread artefact.
 */
export async function readFinancePositionMarkQuotes(
  instruments: readonly string[],
  params: Readonly<{
    feed: "iex" | "sip";
    headers: Record<string, string>;
    read: FinanceUncachedFetch;
    signal?: AbortSignal;
  }>,
): Promise<FinanceMarkQuoteRead> {
  const quotes: FinancePositionMark[] = [];
  const missing: string[] = [];
  const unsupported: string[] = [];
  const equities: string[] = [];
  for (const instrument of instruments) {
    // The stocks snapshot endpoint does not price crypto pairs, and a fabricated price here
    // would be a mark with no observation behind it.
    if (instrument.includes("/")) {
      unsupported.push(instrument);
      continue;
    }
    equities.push(instrument);
  }
  for (let index = 0; index < equities.length; index += SYMBOLS_PER_REQUEST) {
    params.signal?.throwIfAborted();
    const chunk = equities.slice(index, index + SYMBOLS_PER_REQUEST);
    const url =
      `${FINANCE_MARK_DATA_HOST}/v2/stocks/snapshots` +
      `?symbols=${encodeURIComponent(chunk.join(","))}&feed=${params.feed}`;
    const response = await params.read(url, {
      headers: params.headers,
      signal: params.signal ?? AbortSignal.timeout(QUOTE_READ_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      throw new Error(`mark snapshot read failed: HTTP ${response.status}`);
    }
    const payload = JSON.parse(response.body) as Record<
      string,
      { latestTrade?: { p?: unknown; t?: unknown } } | undefined
    >;
    for (const instrument of chunk) {
      const trade = payload[instrument]?.latestTrade;
      const price = Number(trade?.p);
      const rawAt = trade?.t;
      // A trade with no price or no time is not a mark; it is reported, not approximated.
      if (
        !Number.isFinite(price) ||
        price <= 0 ||
        typeof rawAt !== "string" ||
        !Number.isFinite(Date.parse(rawAt))
      ) {
        missing.push(instrument);
        continue;
      }
      quotes.push({
        instrument,
        price,
        // The API reports nanoseconds; the ledger's key is millisecond precision, and a mark
        // must have exactly one representation of its instant.
        at: new Date(Date.parse(rawAt)).toISOString(),
      });
    }
  }
  return Object.freeze({
    quotes: Object.freeze(quotes),
    missing: Object.freeze(missing),
    unsupported: Object.freeze(unsupported),
  });
}

/**
 * Mark every open position of one account and return a receipt.
 *
 * Never throws except on cancellation: the caller may run this from a resident loop, where a
 * failed price read is a recorded degradation rather than a reason to stop.
 */
export async function runFinancePositionMarkingPass(
  directory: string,
  params: Readonly<{
    accountId: string;
    venue: string;
    feed: "iex" | "sip";
    signal?: AbortSignal;
    read?: FinanceUncachedFetch;
    headers?: Record<string, string>;
    now?: Date;
  }>,
): Promise<FinancePositionMarkingOutcome> {
  params.signal?.throwIfAborted();
  if (!params.accountId.trim() || !params.venue.trim()) {
    return Object.freeze({
      ...emptyOutcome("unavailable"),
      diagnostic: "position marking requires an explicit account and venue scope",
    });
  }
  const now = params.now ?? new Date();
  const headers =
    params.headers ??
    resolveFinanceMarkHeaders(
      resolveFinanceCredentialEnv({
        ...process.env,
        LCX_FINANCE_STATE_DIR: directory,
      }),
    );
  if (headers === undefined) {
    return Object.freeze({
      ...emptyOutcome("unavailable"),
      diagnostic: "Alpaca market data credentials are unavailable",
    });
  }
  const read = params.read ?? defaultRead(directory);
  try {
    // The account scope owns "which instruments this book holds"; the unscoped ledger owns
    // "which mark is currently in effect for an instrument". They are read separately on
    // purpose: `readFinanceAccountPositionLedger` deliberately omits unscoped marks, because a
    // simulated venue's fill price must never value a real paper account's position.
    const scoped = await readFinanceAccountPositionLedger(
      directory,
      { accountId: params.accountId, venue: params.venue },
      params.signal ? { signal: params.signal } : {},
    );
    const openInstruments = scoped.ledger.positions
      .filter((position) => Math.abs(position.quantity) > 1e-9)
      .map((position) => position.instrument)
      .toSorted();
    if (openInstruments.length === 0) {
      return emptyOutcome("no_open_positions");
    }
    const priced = await readFinancePositionLedger(
      directory,
      params.signal ? { signal: params.signal } : {},
    );
    const observed = await readFinancePositionMarkQuotes(openInstruments, {
      feed: params.feed,
      headers,
      read,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    const recordedAt = new Map(
      priced.ledger.positions.map((position) => [position.instrument, position.markPriceAt]),
    );
    const eligible: FinancePositionMark[] = [];
    const skippedOlderMarks: { instrument: string; at: string; recordedAt: string }[] = [];
    const rejected: { instrument: string; reason: string }[] = [];
    for (const quote of observed.quotes) {
      if (Date.parse(quote.at) > now.getTime() + FUTURE_TOLERANCE_MS) {
        rejected.push({ instrument: quote.instrument, reason: "mark_dated_in_the_future" });
        continue;
      }
      const effective = recordedAt.get(quote.instrument);
      if (effective !== undefined && Date.parse(effective) >= Date.parse(quote.at)) {
        skippedOlderMarks.push({
          instrument: quote.instrument,
          at: quote.at,
          recordedAt: effective,
        });
        continue;
      }
      eligible.push(quote);
    }
    const written = await markFinanceAccountPositions(directory, {
      accountId: params.accountId,
      venue: params.venue,
      quotes: eligible,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    params.signal?.throwIfAborted();
    return Object.freeze({
      status: "marked" as const,
      openInstruments: Object.freeze(openInstruments),
      quotes: Object.freeze({
        found: observed.quotes.length,
        missing: observed.missing,
        unsupported: observed.unsupported,
      }),
      marked: Object.freeze(
        written.marked.map((item) => ({
          instrument: item.instrument,
          price: item.price,
          at: item.at,
          appended: item.appended,
        })),
      ),
      skippedOlderMarks: Object.freeze(skippedOlderMarks),
      missingQuote: written.missingQuote,
      ignoredInstruments: written.ignoredInstruments,
      rejected: Object.freeze([
        ...rejected,
        ...written.rejected.map((item) => ({ instrument: item.instrument, reason: item.reason })),
      ]),
    });
  } catch (error) {
    params.signal?.throwIfAborted();
    return Object.freeze({
      ...emptyOutcome("unavailable"),
      diagnostic: error instanceof Error ? error.message : String(error),
    });
  }
}
