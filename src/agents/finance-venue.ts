/**
 * Finance venue grammar — the single place that classifies a venue string.
 *
 * A venue is `<broker>:<mode>` (`alpaca:paper`, `moomoo:live`, …) or the legacy
 * bare `paper`. Classification is pure so the execution gate, capacity checks and
 * ledger agree on one definition; a new broker must not be silently reclassified
 * by a stray string comparison in a single module.
 *
 * The predicates are written as the exact De Morgan form of the original inline
 * check (`venue !== "paper" && !venue.endsWith(":paper")`). They are intentionally
 * case-sensitive and fail closed: an empty, malformed or unknown venue counts as
 * live, so it still needs the arm switch (`LCX_FINANCE_LIVE_EXECUTION=1`).
 */

export function isPaperVenue(venue: string): boolean {
  return venue === "paper" || venue.endsWith(":paper");
}

export function isLiveVenue(venue: string): boolean {
  return !isPaperVenue(venue);
}

/** Broker segment of a venue (`alpaca:paper` → `alpaca`). Never invents a mode. */
export function venueBroker(venue: string): string {
  const separator = venue.indexOf(":");
  return separator < 0 ? venue : venue.slice(0, separator);
}

/**
 * Canonical venue scope used by the daily cycle and its ledger readers.
 *
 * A cycle-level venue is the broker name (`alpaca`, `moomoo`, `paper`); the ledger
 * scope is a concrete venue with a mode (`alpaca:paper`, `moomoo:paper`). Keeping the
 * mapping here prevents each consumer from inventing its own default mode.
 */
export function financeCycleVenueScope(venue: string, moomooMode?: "paper" | "live"): string {
  if (venue === "moomoo") {
    return `moomoo:${moomooMode ?? "live"}`;
  }
  if (venue === "alpaca") {
    return "alpaca:paper";
  }
  return venue;
}
