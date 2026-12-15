import {
  appendFinanceIntradayBars,
  type FinanceIntradayAppendInput,
} from "./finance-intraday-ledger.js";
/**
 * COHERENCE GATE: see ops/architecture/SYSTEM-COHERENCE-CONTRACT.md before changing
 * venue / schema / status handling. Verify a path is active vs legacy with a live read.
 *
 * Moomoo-backed minute-bar sync for the resident intraday monitor.
 *
 * Alpaca was retired as a venue (2026-11-16, owner decision) and its market-data
 * endpoint now returns HTTP 401. The intraday monitor's default bar source was
 * `syncAlpacaIntradayBars`, so after the switch to moomoo every tick pulled from a
 * dead endpoint and no decision was ever produced. This module is the moomoo
 * replacement, injected into `runFinanceIntradayMonitorTick` via its `sync` seam.
 *
 * Data path: MoomooBridgeClient (official Python SDK over OpenD) -> whitelisted
 * bar fields -> the same `finance_intraday_ledger` the monitor already reads.
 * It is read-only market data plus a local ledger write: no order, no credential
 * persistence, no execution authority.
 */
import { MoomooBridgeClient } from "./finance-moomoo-bridge.js";

export type MoomooIntradayFeed = "iex" | "sip";

/**
 * The broker caps history-kline reads at 100/day with a rolling release. Once it says the
 * allowance is spent, retrying every tick only burns bridge round-trips (2026-12-10: 896
 * failed ticks). Remember the UTC day that was refused in-process so subsequent ticks
 * degrade immediately; a process restart clears this, and if the broker still has no
 * allowance the next real read re-arms it. This is a request throttle, not a trade gate —
 * no order path reads it.
 */
let historyQuotaExhaustedOn: string | undefined;
const HISTORY_QUOTA_TOKENS = ["额度不足", "quota", "limit exceeded", "100/100"];
function isHistoryQuotaRefusal(message: string): boolean {
  const lower = message.toLowerCase();
  return HISTORY_QUOTA_TOKENS.some((token) => lower.includes(token.toLowerCase()));
}

export class MoomooIntradayBarsUnavailableError extends Error {
  constructor(
    readonly observation: {
      instrument: string;
      intervalSeconds: 60 | 300 | 900;
      feed: MoomooIntradayFeed;
      start: string;
      end: string;
      observedAt: string;
      barsReceived: number;
      closedBarsAccepted: number;
    },
  ) {
    super(
      `moomoo intraday bars unavailable for ${observation.instrument} ` +
        `(${observation.intervalSeconds}s, received=${observation.barsReceived}, ` +
        `closed=${observation.closedBarsAccepted})`,
    );
    this.name = "MoomooIntradayBarsUnavailableError";
  }
}

function positive(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`moomoo intraday bar requires a positive ${field}`);
  }
  return value;
}

/**
 * Pull minute bars through the moomoo bridge and append them to the intraday
 * ledger. The signature mirrors `syncAlpacaIntradayBars` so the monitor can take
 * it through `options.sync` without any change to the monitor itself.
 */
export async function syncMoomooIntradayBars(options: {
  directory: string;
  instrument: string;
  start: string;
  end: string;
  intervalSeconds: 60 | 300 | 900;
  feed: MoomooIntradayFeed;
  now?: () => Date;
  signal?: AbortSignal;
  /** Injectable bridge for tests; production uses the real OpenD client. */
  client?: Pick<MoomooBridgeClient, "getKlines" | "close">;
}) {
  const instrument = options.instrument.trim().toUpperCase();
  const observedAt = (options.now ?? (() => new Date()))().toISOString();
  const observedMs = Date.parse(observedAt);
  const signal = options.signal ?? new AbortController().signal;
  const client = options.client ?? new MoomooBridgeClient("paper");
  const ownsClient = options.client === undefined;

  try {
    const utcDay = observedAt.slice(0, 10);
    let response: Awaited<ReturnType<MoomooBridgeClient["getKlines"]>>;
    if (historyQuotaExhaustedOn === utcDay) {
      // Same UTC day already refused allowance: degrade without another bridge call.
      throw new MoomooIntradayBarsUnavailableError({
        instrument,
        intervalSeconds: options.intervalSeconds,
        feed: options.feed,
        start: options.start,
        end: options.end,
        observedAt,
        barsReceived: 0,
        closedBarsAccepted: 0,
      });
    }
    try {
      response = await client.getKlines(
        instrument,
        options.start,
        options.end,
        options.intervalSeconds,
        signal,
      );
    } catch (error) {
      // The venue quota / OpenD failure arrives as a plain bridge RuntimeError, not as
      // this module's typed "no bars" error. The monitor's degradation path recognises
      // only the typed class, so an unwrapped quota refusal aborted the whole tick
      // (2026-12-10: 896 `tick failed` from the 100/day history-kline cap). Carry the
      // cause into the typed observation so the tick degrades instead of crashing.
      // Abort is never swallowed: it must still stop the resident.
      if (signal.aborted) {
        throw error;
      }
      if (error instanceof Error && isHistoryQuotaRefusal(error.message)) {
        historyQuotaExhaustedOn = utcDay;
      }
      throw new MoomooIntradayBarsUnavailableError({
        instrument,
        intervalSeconds: options.intervalSeconds,
        feed: options.feed,
        start: options.start,
        end: options.end,
        observedAt,
        barsReceived: 0,
        closedBarsAccepted: 0,
      });
    }
    signal.throwIfAborted();

    // Only keep bars whose interval has fully closed at observation time; an
    // in-progress bar has a close price that will still move.
    let unclosedBarsSkipped = 0;
    const bars: FinanceIntradayAppendInput["bars"] = response.bars.flatMap((bar) => {
      if (typeof bar.startAt !== "string" || !Number.isFinite(Date.parse(bar.startAt))) {
        throw new Error("moomoo intraday bar requires a native startAt timestamp");
      }
      const barStart = Date.parse(bar.startAt);
      if (barStart + options.intervalSeconds * 1_000 > observedMs) {
        unclosedBarsSkipped += 1;
        return [];
      }
      return [
        {
          startAt: new Date(barStart).toISOString(),
          open: positive(bar.open, "open"),
          high: positive(bar.high, "high"),
          low: positive(bar.low, "low"),
          close: positive(bar.close, "close"),
          volume:
            typeof bar.volume === "number" && Number.isFinite(bar.volume) && bar.volume >= 0
              ? bar.volume
              : (() => {
                  throw new Error("moomoo intraday bar requires non-negative volume");
                })(),
        },
      ];
    });

    if (bars.length === 0) {
      throw new MoomooIntradayBarsUnavailableError({
        instrument,
        intervalSeconds: options.intervalSeconds,
        feed: options.feed,
        start: options.start,
        end: options.end,
        observedAt,
        barsReceived: response.bars.length,
        closedBarsAccepted: 0,
      });
    }

    const append = await appendFinanceIntradayBars(options.directory, {
      instrument,
      intervalSeconds: options.intervalSeconds,
      observedAt,
      provenance: {
        origin: "moomoo OpenD market data",
        sourceUrlOrArtifact: "moomoo://OpenD/request_history_kline",
        feed: options.feed,
      },
      bars,
      // No revisionPolicy: `alpaca_same_feed_cumulative_v1` is Alpaca-specific
      // cumulative-merge semantics and must not be asserted for moomoo data.
      // `skip` on conflict: the bars Alpaca filed for the same key stay the recorded series.
      // Throwing here aborted the whole tick, so after the 2026-12-07 provider switch SPY,
      // GLD and CAT failed every tick with `conflicting intraday bar for …` and the lane
      // could not evaluate a series it already held.
      conflictPolicy: "skip" as const,
    });

    return Object.freeze({
      boundary: "read_only_market_data_then_local_ledger_write" as const,
      instrument,
      intervalSeconds: options.intervalSeconds,
      observedAt,
      pages: 1,
      barsReceived: response.bars.length,
      closedBarsAccepted: bars.length,
      unclosedBarsSkipped,
      append,
      credentialsPersisted: false as const,
      orderPathTouched: false as const,
    });
  } finally {
    // The short-lived bridge process must go away even on a failed tick;
    // otherwise a resident loop leaks one OpenD connection per minute.
    if (ownsClient) {
      client.close();
    }
  }
}
