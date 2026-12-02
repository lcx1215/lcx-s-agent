import { describe, expect, it } from "vitest";
import type { FinanceExecutionAdapter } from "./finance-execution-adapter.js";
import {
  assertInstrumentVenueSupported,
  selectVenueAdapter,
  trySelectVenueAdapter,
  UnsupportedVenueError,
  VenueAdapterNotWiredError,
} from "./finance-venue-execution-router.js";

function fakeAdapter(venue: string, instruments: readonly string[]): FinanceExecutionAdapter {
  return {
    id: venue,
    venue,
    kind: "venue",
    orderTypes: ["market", "limit"],
    instruments,
    credentialsAuthority: "external",
    execute: async () => ({
      filledQuantity: 0,
      fillPrice: 0,
      filledAt: "2026-09-17T00:00:00Z",
      venueRef: venue,
    }),
  };
}

describe("finance_venue_execution_router", () => {
  it("passes a US-equity instrument and returns its route", () => {
    const route = assertInstrumentVenueSupported("AAPL");
    expect(route.instrumentClass).toBe("us_equity");
    expect(route.requiredVenue).toBe("moomoo");
    expect(route.supported).toBe(true);
  });

  it("throws UnsupportedVenueError for an OCC option, naming the required venue", () => {
    expect(() => assertInstrumentVenueSupported("AAPL261218C00150000")).toThrow(
      UnsupportedVenueError,
    );
    try {
      assertInstrumentVenueSupported("AAPL261218C00150000");
    } catch (error) {
      expect(error).toBeInstanceOf(UnsupportedVenueError);
      const typed = error as UnsupportedVenueError;
      expect(typed.instrumentClass).toBe("option_occ");
      expect(typed.requiredVenue).toBe("deribit");
    }
  });

  it("throws UnsupportedVenueError for crypto and forex names", () => {
    expect(() => assertInstrumentVenueSupported("BTC-PERPETUAL")).toThrow(UnsupportedVenueError);
    expect(() => assertInstrumentVenueSupported("EUR.USD")).toThrow(UnsupportedVenueError);
  });

  it("selects the registered moomoo adapter for a US equity", () => {
    const moomoo = fakeAdapter("moomoo:live", ["AAPL"]);
    const chosen = selectVenueAdapter("AAPL", [moomoo]);
    expect(chosen.id).toBe("moomoo:live");
  });

  it("refuses a crypto instrument before any adapter lookup", () => {
    const moomoo = fakeAdapter("moomoo:live", ["AAPL"]);
    expect(() => selectVenueAdapter("BTC-PERPETUAL", [moomoo])).toThrow(UnsupportedVenueError);
  });

  it("throws VenueAdapterNotWiredError when no adapter matches the required venue", () => {
    // AAPL is supported in principle, but only an alpaca adapter is registered — there is no
    // moomoo adapter to place it, so the router refuses rather than silently defaulting.
    const alpaca = fakeAdapter("alpaca", ["AAPL"]);
    expect(() => selectVenueAdapter("AAPL", [alpaca])).toThrow(VenueAdapterNotWiredError);
  });

  describe("trySelectVenueAdapter (non-throwing)", () => {
    it("returns the adapter on success", () => {
      const moomoo = fakeAdapter("moomoo:live", ["AAPL"]);
      const attempt = trySelectVenueAdapter("AAPL", [moomoo]);
      expect(attempt.ok).toBe(true);
      if (attempt.ok) {
        expect(attempt.adapter.id).toBe("moomoo:live");
      }
    });

    it("surfaces an unsupported instrument as a readable, structured warning", () => {
      const moomoo = fakeAdapter("moomoo:live", ["AAPL"]);
      const attempt = trySelectVenueAdapter("AAPL261218C00150000", [moomoo]);
      expect(attempt.ok).toBe(false);
      if (!attempt.ok) {
        expect(attempt.code).toBe("unsupported_venue");
        expect(attempt.instrument).toBe("AAPL261218C00150000");
        expect(attempt.reason).toContain("deribit");
      }
    });

    it("surfaces an unwired adapter as a readable, structured warning", () => {
      const alpaca = fakeAdapter("alpaca", ["AAPL"]);
      const attempt = trySelectVenueAdapter("AAPL", [alpaca]);
      expect(attempt.ok).toBe(false);
      if (!attempt.ok) {
        expect(attempt.code).toBe("adapter_not_wired");
        expect(attempt.reason).toContain("no execution adapter registered for venue moomoo");
      }
    });
  });
});
