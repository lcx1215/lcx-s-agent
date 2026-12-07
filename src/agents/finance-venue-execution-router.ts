/**
 * Venue execution router — the honest seam between "what instrument is this" and "which adapter
 * places it".
 *
 * This module does NOT place orders and does NOT fabricate a venue client. It is the skeleton the
 * execution gate uses to turn an instrument into a concrete, already-registered adapter, and to
 * refuse clearly when the system has no live adapter for that instrument class:
 *
 *  - `assertInstrumentVenueSupported` throws `UnsupportedVenueError` for a crypto name or an FX
 *    pair (no execution adapter at all), and for an instrument class the caller's concrete venue
 *    has no wired adapter for (an OCC option outside moomoo).
 *  - `selectVenueAdapter` then picks the registered adapter whose broker matches the instrument's
 *    required venue; if none is registered it throws `VenueAdapterNotWiredError` rather than
 *    silently defaulting to the wrong broker.
 *
 * Real placement stays the job of the selected `FinanceExecutionAdapter.execute`. Nothing here
 * touches a credential, a network, or a price.
 */

import type { FinanceExecutionAdapter } from "./finance-execution-adapter.js";
import { routeFinanceInstrument } from "./finance-instrument-classifier.js";
import { venueBroker } from "./finance-venue.js";

/** Thrown when an instrument's class has no execution adapter wired in the current system. */
export class UnsupportedVenueError extends Error {
  readonly instrument: string;
  readonly instrumentClass: string;
  readonly requiredVenue: string;
  readonly reason: string;
  constructor(args: {
    instrument: string;
    instrumentClass: string;
    requiredVenue: string;
    reason: string;
  }) {
    super(
      `unsupported venue for ${args.instrument}: ${args.reason} (class=${args.instrumentClass}, requiredVenue=${args.requiredVenue})`,
    );
    this.name = "UnsupportedVenueError";
    this.instrument = args.instrument;
    this.instrumentClass = args.instrumentClass;
    this.requiredVenue = args.requiredVenue;
    this.reason = args.reason;
  }
}

/** Thrown when an instrument is supported in principle but no matching adapter is registered. */
export class VenueAdapterNotWiredError extends Error {
  readonly instrument: string;
  readonly requiredVenue: string;
  constructor(args: { instrument: string; requiredVenue: string }) {
    super(
      `no execution adapter registered for venue ${args.requiredVenue} (instrument ${args.instrument}); the adapter must be wired before placement`,
    );
    this.name = "VenueAdapterNotWiredError";
    this.instrument = args.instrument;
    this.requiredVenue = args.requiredVenue;
  }
}

/**
 * Instrument classes each run venue can actually place through a wired adapter today.
 *
 * `paper` is the local simulator (equities only — it has no option multiplier). Alpaca's wired
 * adapter is equity-only. moomoo's paper account places US options through its STOCK_AND_OPTION
 * account (verified 2026-12-07: a real AAPL call was accepted and cancelled). This table is about
 * the wired adapters, not about what each broker sells. A broker absent here is not filtered —
 * only the venues listed are asserted against.
 */
const VENUE_PLACEABLE_INSTRUMENT_CLASSES: Readonly<Record<string, readonly string[]>> = {
  paper: ["us_equity"],
  alpaca: ["us_equity"],
  moomoo: ["us_equity", "option_occ"],
};

/**
 * Refuse an instrument the current system cannot place — globally (crypto/forex) or on the venue
 * the run will actually use (an OCC option outside moomoo). Returns the route when supported.
 */
export function assertInstrumentVenueSupported(instrument: string, venue?: string) {
  const route = routeFinanceInstrument(instrument);
  if (!route.supported) {
    throw new UnsupportedVenueError({
      instrument,
      instrumentClass: route.instrumentClass,
      requiredVenue: route.requiredVenue,
      reason: route.reason,
    });
  }
  if (venue !== undefined && venue.length > 0) {
    const broker = venueBroker(venue);
    const placeable = VENUE_PLACEABLE_INSTRUMENT_CLASSES[broker];
    if (placeable !== undefined && !placeable.includes(route.instrumentClass)) {
      throw new UnsupportedVenueError({
        instrument,
        instrumentClass: route.instrumentClass,
        requiredVenue: route.requiredVenue,
        reason: `${route.instrumentClass} is placeable only through ${route.requiredVenue}, not ${broker}`,
      });
    }
  }
  return route;
}

/**
 * Resolve the registered adapter that should place `instrument`. Asserts the instrument is even
 * placeable, then matches the adapter whose broker equals the instrument's required venue. Throws
 * (never silently defaults) when nothing matches.
 */
export function selectVenueAdapter(
  instrument: string,
  adapters: readonly FinanceExecutionAdapter[],
): FinanceExecutionAdapter {
  const route = assertInstrumentVenueSupported(instrument);
  const adapter = adapters.find(
    (candidate) => venueBroker(candidate.venue) === route.requiredVenue,
  );
  if (adapter === undefined) {
    throw new VenueAdapterNotWiredError({
      instrument,
      requiredVenue: route.requiredVenue,
    });
  }
  return adapter;
}

export type VenueSelectionAttempt =
  | { ok: true; adapter: FinanceExecutionAdapter }
  | {
      ok: false;
      instrument: string;
      /** Distinguishes "no adapter exists for this class" from "class supported but none registered". */
      code: "unsupported_venue" | "adapter_not_wired";
      reason: string;
    };

/**
 * Non-throwing twin of `selectVenueAdapter`. The execution path prefers this so a refused instrument
 * becomes a readable, structured warning (naming the missing venue or unwired adapter) instead of an
 * opaque stack trace. Re-throws only on an unexpected error.
 */
export function trySelectVenueAdapter(
  instrument: string,
  adapters: readonly FinanceExecutionAdapter[],
): VenueSelectionAttempt {
  try {
    return { ok: true, adapter: selectVenueAdapter(instrument, adapters) };
  } catch (error) {
    if (error instanceof UnsupportedVenueError) {
      return {
        ok: false,
        instrument,
        code: "unsupported_venue",
        reason: error.message,
      };
    }
    if (error instanceof VenueAdapterNotWiredError) {
      return {
        ok: false,
        instrument,
        code: "adapter_not_wired",
        reason: error.message,
      };
    }
    throw error;
  }
}
