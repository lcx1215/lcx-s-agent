/**
 * World opportunities, as context for a trade reviewer.
 *
 * The scan already finds candidates; this is the wire that lets a reviewer see them.
 * Three rules decide the shape, and they exist because the alternative is an opinion
 * dressed as evidence:
 *
 *  - **Context, never authority.** The block is labelled and rendered as background. It
 *    cannot satisfy the two-source rule, cannot raise a conviction, and cannot approve
 *    an order: the reviewer's own gates stay exactly where they were.
 *  - **Only declared proxies.** An instrument is matched to a topic through the table
 *    below, which lists funds whose stated objective IS that exposure (GLD holds gold,
 *    USO holds WTI futures, TLT holds long Treasuries). Nothing is inferred from a name,
 *    a correlation or a hunch; adding an entry is a review decision, not a runtime guess.
 *  - **Stale means absent.** A scan older than the freshness window contributes no
 *    entries. Saying "the world scan is 40 hours old" is honest; letting a two-day-old
 *    spread look current is not.
 */

import fs from "node:fs";
import path from "node:path";
import type { WorldOpportunity } from "./finance-world-opportunity.js";

export const FINANCE_WORLD_OPPORTUNITY_CONTEXT_SCHEMA = "lcx_finance_world_opportunity_context_v1";
export const FINANCE_WORLD_OPPORTUNITY_BOUNDARY = "world_context_only_no_directive";

/**
 * Topic id → instruments whose stated objective is that exposure.
 *
 * Deliberately short. Each line is a fund fact, not a forecast: GLD's objective is the
 * gold price, USO's is WTI futures, FXE's is the euro. Anything indirect (an energy
 * equity sector fund, a miner, a broker) is excluded on purpose, because "energy stocks
 * are affected by crude" is an opinion and this block must not smuggle one in.
 */
export const WORLD_TOPIC_PROXY_INSTRUMENTS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    gold: ["GLD", "IAU"],
    wti: ["USO"],
    brent: ["BNO"],
    btc: ["IBIT", "GBTC"],
    eurusd: ["FXE"],
    usdjpy: ["FXY"],
    broad_dollar: ["UUP"],
    us_rates_10y: ["TLT", "IEF"],
    us_curve: ["TLT"],
    us_breakeven: ["TIP"],
    hy_credit: ["HYG", "JNK"],
    vix: ["VXX", "UVXY"],
    industrial_metals: ["CPER"],
  });

export type FinanceWorldOpportunityContextEntry = Readonly<{
  instrument: string;
  topicId: string;
  kind: WorldOpportunity["kind"];
  strength: WorldOpportunity["strength"];
  label: string;
  falsifier: string;
  nextCheck: string;
  coverageConfidence?: "high" | "low";
}>;

export type FinanceWorldOpportunityContext = Readonly<{
  schemaVersion: typeof FINANCE_WORLD_OPPORTUNITY_CONTEXT_SCHEMA;
  boundary: typeof FINANCE_WORLD_OPPORTUNITY_BOUNDARY;
  asOf: string;
  entries: readonly FinanceWorldOpportunityContextEntry[];
  /** Present when the scan exists but could not be used, so silence is explained. */
  note?: string;
}>;

const DEFAULT_MAX_AGE_HOURS = 36;
const DEFAULT_MAX_PER_INSTRUMENT = 2;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The persisted scan, or null when none exists (a first run is not an error). */
export function readLatestWorldOpportunities(
  directory: string,
): { asOf: string; opportunities: readonly WorldOpportunity[] } | null {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(directory, "world-opportunities-latest.json"), "utf8"),
    );
    if (
      isRecord(parsed) &&
      typeof parsed.asOf === "string" &&
      Array.isArray(parsed.opportunities)
    ) {
      return {
        asOf: parsed.asOf,
        opportunities: parsed.opportunities as readonly WorldOpportunity[],
      };
    }
  } catch {
    // No scan yet is the honest first run.
  }
  return null;
}

/**
 * Build the reviewer-facing block for the instruments in one review packet.
 *
 * Returns undefined when no scan exists at all: injecting "no world context" into every
 * packet would train the reader to ignore the section. When a scan exists but is stale,
 * the block is returned with no entries and a note, because that is a fact about our
 * coverage rather than an absence of the feature.
 */
export function buildFinanceWorldOpportunityContext(params: {
  directory: string;
  instruments: readonly string[];
  asOf: string;
  maxAgeHours?: number;
  maxPerInstrument?: number;
}): FinanceWorldOpportunityContext | undefined {
  const latest = readLatestWorldOpportunities(params.directory);
  if (latest === null) {
    return undefined;
  }
  const base = {
    schemaVersion: FINANCE_WORLD_OPPORTUNITY_CONTEXT_SCHEMA,
    boundary: FINANCE_WORLD_OPPORTUNITY_BOUNDARY,
    asOf: latest.asOf,
  } as const;
  const ageHours = (Date.parse(params.asOf) - Date.parse(latest.asOf)) / 3_600_000;
  const maxAgeHours = params.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS;
  if (!Number.isFinite(ageHours) || ageHours > maxAgeHours) {
    return {
      ...base,
      entries: [],
      note: `world scan is ${Number.isFinite(ageHours) ? Math.round(ageHours) : "an unknown number of"} hours old; not used`,
    };
  }
  const wanted = new Set(params.instruments.map((instrument) => instrument.toUpperCase()));
  const maxPerInstrument = params.maxPerInstrument ?? DEFAULT_MAX_PER_INSTRUMENT;
  const entries: FinanceWorldOpportunityContextEntry[] = [];
  const perInstrument = new Map<string, number>();
  for (const opportunity of latest.opportunities) {
    for (const topicId of opportunity.topics ?? []) {
      for (const instrument of WORLD_TOPIC_PROXY_INSTRUMENTS[topicId] ?? []) {
        if (!wanted.has(instrument)) {
          continue;
        }
        const used = perInstrument.get(instrument) ?? 0;
        if (used >= maxPerInstrument) {
          continue;
        }
        perInstrument.set(instrument, used + 1);
        entries.push({
          instrument,
          topicId,
          kind: opportunity.kind,
          strength: opportunity.strength,
          label: opportunity.label,
          falsifier: opportunity.falsifier,
          nextCheck: opportunity.nextCheck,
          ...(opportunity.coverage ? { coverageConfidence: opportunity.coverage.confidence } : {}),
        });
      }
    }
  }
  return { ...base, entries };
}
