/**
 * Composite intraday bar sync: Alpaca first, Twelve Data next, moomoo last.
 *
 * The venue's own history-kline endpoint allows 100 reads/day with a seven-day release,
 * which is structurally too small for one read per instrument per closed bar. Twelve Data's
 * free tier is 8 calls/min and 760 calls/day, still short of a full 76-instrument sweep.
 * Alpaca's governed public data API allows 200 calls/min with no daily cap, is already
 * read-only market data with declared credentials, and has a complete adapter in this
 * repo (`syncAlpacaIntradayBars`). It carries the session; the other two remain fallbacks
 * for the data they alone can serve (OCC options on moomoo) and for an Alpaca outage.
 *
 * All three write the same `finance_intraday_ledger` with the same bar keys, so the
 * monitor's `syncStart` resume logic works across a mid-session source switch without
 * replaying or double-counting bars (`conflictPolicy: "skip"` on all three).
 */
import {
  syncAlpacaIntradayBars,
  AlpacaIntradayBarsUnavailableError,
  AlpacaIntradayTransportError,
} from "./finance-alpaca-intraday.js";
import { syncMoomooIntradayBars, type MoomooIntradayFeed } from "./finance-moomoo-intraday.js";
import { MoomooIntradayBarsUnavailableError } from "./finance-moomoo-intraday.js";
import {
  syncTwelveDataIntradayBars,
  TwelveDataIntradayBarsUnavailableError,
} from "./finance-twelvedata-intraday.js";

/**
 * Moomoo is a per-instrument Python/OpenD launch, so a refused read costs seconds. Once it
 * refuses in a session there is no reason to ask again the same UTC day: the venue quota is
 * a daily cap and the bridge failure is not transient. Remembering that turns 66 fallbacks
 * per sweep back into instant degradations (2026-12-11: without this, the sweep stalled for
 * ~20 minutes and only 5 of 74 symbols refreshed past 11:50 ET).
 */
let moomooRefusedOn: string | undefined;

export type IntradayBarSyncOptions = Readonly<{
  directory: string;
  instrument: string;
  start: string;
  end: string;
  intervalSeconds: 60 | 300 | 900;
  feed: MoomooIntradayFeed;
  now?: () => Date;
  signal?: AbortSignal;
}>;

/**
 * Try Alpaca first, then Twelve Data, then moomoo.
 *
 * Alpaca answers over plain HTTPS at 200 calls/min with no daily cap, so a sweep of ~74
 * instruments does not stall on a per-source day budget (the 2026-12-10 moomoo 100/day
 * cap and the 2026-12-11 Twelve Data 760/day shortfall both stalled the loop). Twelve Data
 * is the second HTTPS source; moomoo is last because a refused read spawns a fresh
 * Python/OpenD bridge process and its quota is already spent. Once moomoo refuses in a
 * session there is no reason to ask again that UTC day. All three write the same ledger
 * keys, so a mid-session switch never replays or double-counts a bar.
 */
export async function syncIntradayBarsWithFallback(options: IntradayBarSyncOptions) {
  try {
    return await syncAlpacaIntradayBars({
      directory: options.directory,
      instrument: options.instrument,
      start: options.start,
      end: options.end,
      intervalSeconds: options.intervalSeconds,
      feed: options.feed,
      ...(options.now ? { now: options.now } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (
      !(error instanceof AlpacaIntradayBarsUnavailableError) &&
      !(error instanceof AlpacaIntradayTransportError)
    ) {
      throw error;
    }
    options.signal?.throwIfAborted();
    try {
      return await syncTwelveDataIntradayBars({
        directory: options.directory,
        instrument: options.instrument,
        start: options.start,
        end: options.end,
        intervalSeconds: options.intervalSeconds,
        ...(options.now ? { now: options.now } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (twelveError) {
      if (!(twelveError instanceof TwelveDataIntradayBarsUnavailableError)) {
        throw twelveError;
      }
      options.signal?.throwIfAborted();
      const utcDay = new Date().toISOString().slice(0, 10);
      if (moomooRefusedOn === utcDay) {
        // Already refused this session: degrade without another bridge launch.
        throw twelveError;
      }
      try {
        return await syncMoomooIntradayBars(options);
      } catch (fallbackError) {
        if (fallbackError instanceof MoomooIntradayBarsUnavailableError) {
          moomooRefusedOn = utcDay;
          throw fallbackError;
        }
        throw twelveError;
      }
    }
  }
}
