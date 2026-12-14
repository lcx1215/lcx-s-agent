/**
 * Composite intraday bar sync: moomoo first, Twelve Data when the venue refuses.
 *
 * The moomoo history-kline endpoint allows 100 reads/day and the monitor needs one read
 * per instrument per closed bar, so the venue quota is spent long before the session ends.
 * Twelve Data carries a separate 800/day pool and already has a declared quota policy, so
 * it can keep the monitor fed after moomoo stops answering. Order matters: the venue's own
 * data stays primary, and the fallback only runs when moomoo reports "no usable bars".
 *
 * Both sources write the same `finance_intraday_ledger` with the same bar keys, so the
 * monitor's `syncStart` resume logic works across a mid-session source switch without
 * replaying or double-counting bars (`conflictPolicy: "skip"` on both).
 */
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
 * Try Twelve Data first, fall back to moomoo only when Twelve Data refuses.
 *
 * Order is the opposite of data authority on purpose. The monitor sweeps ~74 instruments
 * per tick, and each moomoo kline read spawns a fresh Python/OpenD bridge process — several
 * seconds apiece even when the venue quota is spent. A whole sweep then overran the tick
 * cadence and the loop stalled mid-sweep (2026-12-11 11:31 ET: one tick, no second). Twelve
 * Data answers over plain HTTPS in ~1.7 s and has a wider daily pool, so it keeps the sweep
 * moving; moomoo stays the fallback for the data it alone can serve (OCC options) and for
 * days Twelve Data is exhausted. Both write the same ledger keys, so a mid-session switch
 * never replays or double-counts a bar.
 */
export async function syncIntradayBarsWithFallback(options: IntradayBarSyncOptions) {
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
  } catch (error) {
    if (!(error instanceof TwelveDataIntradayBarsUnavailableError)) {
      throw error;
    }
    options.signal?.throwIfAborted();
    const utcDay = new Date().toISOString().slice(0, 10);
    if (moomooRefusedOn === utcDay) {
      // Already refused this session: degrade immediately instead of paying a bridge launch.
      throw error;
    }
    try {
      return await syncMoomooIntradayBars(options);
    } catch (fallbackError) {
      if (fallbackError instanceof MoomooIntradayBarsUnavailableError) {
        moomooRefusedOn = utcDay;
        throw fallbackError;
      }
      throw error;
    }
  }
}
