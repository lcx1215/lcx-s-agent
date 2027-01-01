/**
 * Single orchestration entry for active opportunity discovery.
 *
 * The three discovery scanners (`scanPairOpportunities`, `scanMarketAnomalies`,
 * `scanStatisticalRelations`) are pure compute kernels. They deliberately do NOT own artifact
 * files, switches, or injection paths -- one pipeline owns that, so the system cannot drift into
 * parallel discovery workflows with three different freshness rules and three different outputs.
 *
 * One artifact (`finance-discovery-latest.json`), one night-batch switch
 * (`enableOpportunityDiscovery`), one premarket evidence entry, and one instrument-scoped reader
 * for the high-frequency intraday review. The on-demand research tool
 * (`finance_discover_opportunities`) calls the same kernels.
 *
 * Boundary: open questions with falsifiers, never directions, never execution authority.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { scanMarketAnomalies, type MarketAnomaly } from "./finance-market-anomaly-scan.js";
import { scanPairOpportunities, type PairOpportunity } from "./finance-pair-opportunity-scan.js";
import type { RelativeValueBar } from "./finance-relative-value-signal.js";
import {
  scanStatisticalRelations,
  type StatisticalFinding,
} from "./finance-statistical-relation-scan.js";

export const FINANCE_DISCOVERY_SCHEMA = "lcx_finance_discovery_v1" as const;
export const FINANCE_DISCOVERY_BOUNDARY = "opportunity_candidates_not_orders" as const;
export const FINANCE_DISCOVERY_ARTIFACT = "finance-discovery-latest.json" as const;
export const FINANCE_DISCOVERY_CONTEXT_SCHEMA = "lcx_finance_discovery_context_v1" as const;

export type FinanceDiscovery = Readonly<{
  schemaVersion: typeof FINANCE_DISCOVERY_SCHEMA;
  asOf: string;
  boundary: typeof FINANCE_DISCOVERY_BOUNDARY;
  executionAuthority: "none";
  poolSize: number;
  pairs: readonly PairOpportunity[];
  anomalies: readonly MarketAnomaly[];
  relations: readonly StatisticalFinding[];
  /** Shared bar-ledger/cost plane declared by the latest canonical backtest record. */
  evidencePlaneRef?: Readonly<{
    dataFingerprint: string;
    costBps: number;
    backtestRecordId: string;
  }>;
  /** Set when the persisted artifact is too old to describe today's market. */
  note?: string;
}>;

export type FinanceDiscoveryContext = Readonly<{
  schemaVersion: typeof FINANCE_DISCOVERY_CONTEXT_SCHEMA;
  boundary: typeof FINANCE_DISCOVERY_BOUNDARY;
  instrument: string;
  asOf: string;
  pairs: readonly PairOpportunity[];
  anomalies: readonly MarketAnomaly[];
  relations: readonly StatisticalFinding[];
  notes: readonly string[];
}>;

/** Run all three kernels once over the same pool. Pure, deterministic, no I/O. */
export function runOpportunityDiscovery(
  pool: ReadonlyMap<string, readonly RelativeValueBar[]>,
  asOf: string,
): FinanceDiscovery {
  const options = { observedAt: asOf };
  return {
    schemaVersion: FINANCE_DISCOVERY_SCHEMA,
    asOf,
    boundary: FINANCE_DISCOVERY_BOUNDARY,
    executionAuthority: "none",
    poolSize: pool.size,
    pairs: scanPairOpportunities(pool, options),
    anomalies: scanMarketAnomalies(pool, options),
    relations: scanStatisticalRelations(pool, options),
  };
}

/** Read the single persisted artifact, enforcing one freshness rule for every consumer. */
export function readOpportunityDiscovery(params: {
  directory: string;
  at: string;
  maxAgeHours?: number;
}): FinanceDiscovery | undefined {
  const file = join(params.directory, FINANCE_DISCOVERY_ARTIFACT);
  if (!existsSync(file)) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    (parsed as { schemaVersion?: unknown }).schemaVersion !== FINANCE_DISCOVERY_SCHEMA ||
    typeof (parsed as { asOf?: unknown }).asOf !== "string" ||
    !Array.isArray((parsed as { pairs?: unknown }).pairs) ||
    !Array.isArray((parsed as { anomalies?: unknown }).anomalies) ||
    !Array.isArray((parsed as { relations?: unknown }).relations)
  ) {
    return undefined;
  }
  const base = parsed as FinanceDiscovery;
  const ageHours = (Date.parse(params.at) - Date.parse(base.asOf)) / 3_600_000;
  const maxAgeHours = params.maxAgeHours ?? 24;
  if (!Number.isFinite(ageHours) || ageHours < 0 || ageHours > maxAgeHours) {
    return {
      ...base,
      pairs: [],
      anomalies: [],
      relations: [],
      note: !Number.isFinite(ageHours)
        ? "discovery artifact has an unreadable timestamp; not used"
        : ageHours < 0
          ? "discovery artifact is newer than the requested as-of; not used"
          : `discovery artifact is ${Math.round(ageHours)} hours old; not used`,
    };
  }
  return base;
}

/** Instrument-scoped projection of the single discovery artifact for the intraday reviewer. */
export function discoveryContextForInstrument(
  discovery: FinanceDiscovery,
  instrument: string,
  maxItemsPerLayer = 3,
): FinanceDiscoveryContext {
  const name = instrument.trim().toUpperCase();
  return {
    schemaVersion: FINANCE_DISCOVERY_CONTEXT_SCHEMA,
    boundary: FINANCE_DISCOVERY_BOUNDARY,
    instrument: name,
    asOf: discovery.asOf,
    pairs: discovery.pairs
      .filter((p) => p.longLeg === name || p.shortLeg === name)
      .slice(0, maxItemsPerLayer),
    anomalies: discovery.anomalies
      .filter((a) => a.instruments.includes(name))
      .slice(0, maxItemsPerLayer),
    relations: discovery.relations
      .filter((f) => f.instruments.includes(name))
      .slice(0, maxItemsPerLayer),
    notes: discovery.note ? [discovery.note] : [],
  };
}
