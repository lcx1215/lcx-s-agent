/**
 * Shared gate that turns freshly-read portfolio candidates into the set the daily cycle may
 * compose, and explains every rejection.
 *
 * The generic candidate path lets the model name *any* instrument — a US equity, an OCC option,
 * or a crypto/derivative name. moomoo places US equities and US listed options; Alpaca's wired
 * adapter and the local paper simulator are equity-only; crypto/forex have no placement adapter.
 * This module is the honest seam: it keeps a candidate whose instruments the selected venue can
 * place, and drops the rest with a *named* warning instead of silently handing an OCC/crypto
 * symbol to a venue that cannot place it and watching it fail downstream.
 *
 * Extracted from the daily-cycle operator so the exact same decision is unit-tested end-to-end
 * (candidate lands in the ledger → read back → dropped with a warning) and the operator does not
 * carry a duplicated copy of the rule.
 */

import type { FinancePortfolioCandidate } from "./finance-portfolio-composition.js";
import {
  assertInstrumentVenueSupported,
  UnsupportedVenueError,
} from "./finance-venue-execution-router.js";

export type ResearchCandidateFilterOptions = {
  /** The venue the run will actually place through (e.g. "alpaca", "paper", "moomoo"). */
  venue: string;
};

export type FilteredResearchCandidates = {
  /** Candidates whose every target instrument the selected venue can place. */
  candidates: FinancePortfolioCandidate[];
  /** One line per dropped candidate, naming *why* it was excluded. */
  warnings: string[];
};

/**
 * Keep only the candidates the run may compose: every target instrument must be supported by the
 * selected venue. Each rejection is recorded as a warning so an operator can read back *which*
 * instruments were refused and why, rather than seeing a silently shorter candidate set.
 */
export function filterResearchCandidatesForVenue(
  candidates: readonly FinancePortfolioCandidate[],
  options: ResearchCandidateFilterOptions,
): FilteredResearchCandidates {
  const warnings: string[] = [];
  const kept: FinancePortfolioCandidate[] = [];

  for (const candidate of candidates) {
    // Drop candidates whose instrument class the selected venue cannot place, with a clear warning
    // driven by the SAME `UnsupportedVenueError` the execution router throws in `selectVenueAdapter`
    // — instead of silently handing an OCC/crypto symbol to a venue that cannot place it.
    // (Trend sleeves are separate budget envelopes with their own strategy ids, so a research
    // candidate is never a trend sleeve; excluding by strategy-id collision would be dead code.)
    const unsupported: Array<{ instrument: string; reason: string }> = [];
    for (const target of candidate.targets) {
      try {
        assertInstrumentVenueSupported(target.instrument, options.venue);
      } catch (error) {
        if (error instanceof UnsupportedVenueError) {
          unsupported.push({ instrument: error.instrument, reason: error.reason });
          continue;
        }
        throw error;
      }
    }
    if (unsupported.length > 0) {
      warnings.push(
        `candidate ${candidate.strategyId} dropped: instruments not supported by venue ${options.venue} (${unsupported
          .map((entry) => entry.instrument)
          .join(",")}); ${unsupported.map((entry) => entry.reason).join("; ")}`,
      );
      continue;
    }
    kept.push(candidate);
  }

  return Object.freeze({ candidates: kept, warnings });
}
