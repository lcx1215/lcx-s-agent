import { describe, expect, it } from "vitest";
import { isLiveVenue, isPaperVenue, venueBroker } from "./finance-venue.js";

describe("finance venue grammar", () => {
  it("treats the bare simulator and any :paper suffix as paper", () => {
    for (const venue of ["paper", "alpaca:paper", "moomoo:paper"]) {
      expect(isPaperVenue(venue)).toBe(true);
      expect(isLiveVenue(venue)).toBe(false);
    }
  });

  it("treats a real-money or unknown broker venue as live", () => {
    for (const venue of ["alpaca:live", "moomoo:live", "moomoo", "some-new-broker:live"]) {
      expect(isLiveVenue(venue)).toBe(true);
      expect(isPaperVenue(venue)).toBe(false);
    }
  });

  it("fails closed: an empty, whitespace or mis-cased venue is live", () => {
    // Preserves the original inline check exactly; a malformed venue must still be
    // armed rather than silently escaping the live-execution gate.
    for (const venue of ["", "   ", "PAPER", "Alpaca:Paper"]) {
      expect(isLiveVenue(venue)).toBe(true);
    }
  });

  it("extracts the broker segment without inventing a mode", () => {
    expect(venueBroker("alpaca:paper")).toBe("alpaca");
    expect(venueBroker("moomoo:live")).toBe("moomoo");
    expect(venueBroker("paper")).toBe("paper");
    expect(venueBroker("moomoo")).toBe("moomoo");
  });
});
