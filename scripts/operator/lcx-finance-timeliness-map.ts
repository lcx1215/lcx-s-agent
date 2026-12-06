/**
 * Finance artifact timeliness map: answer "which产物 has what shelf life, and what
 * should the system do when it expires" from the real constants, not hardcoded
 * numbers that drift from the implementation.
 *
 * owner 2026-12-05: 「系统产生的交易思考，断言，产物，都可能会具有时效性，
 * 要让系统知道什么时候不用或者删除清理」.
 *
 * Critical semantics:
 * - This is a READ-ONLY audit surface. It imports the live thresholds from the
 *   owning modules so the map cannot disagree with the implementation.
 * - Expiry has three DISTINCT actions: withhold (stop feeding decisions, keep
 *   audit trail), supersede (append correction, never overwrite), delete
 *   (IRREVERSIBLE — operator only). This tool never deletes or rewrites business
 *   state; it only reports which action each artifact class calls for.
 * - "readable" is NOT "still valid". A thesis/claim that can be read is not
 *   necessarily current. The map makes the check explicit.
 * - It writes only its own receipt under the workspace log dir.
 */

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FINANCE_BAR_CLOSE_DIVERGENCE_TOLERANCE } from "../../src/agents/finance-bar-ledger.js";
// path is used by the main-module guard below; no SCRIPT_DIR needed here.
import { DEFAULT_CLAIM_HORIZON_DAYS } from "../../src/agents/finance-claim-ledger.js";
import { DEFAULT_OUTCOME_HORIZON_DAYS } from "../../src/agents/finance-outcome-backfill.js";
import { DEFAULT_WORKSPACE_LOG_DIR } from "./lcx-local-paths.ts";

const LATEST_PATH = path.join(DEFAULT_WORKSPACE_LOG_DIR, "lcx-finance-timeliness-map-latest.json");

type Action = "withhold" | "supersede" | "operator_only_delete";
type ThresholdSource = "imported_live_constant" | "source_literal_audit_required";

type TimelinessEntry = {
  artifact: string;
  kind: "trading_thought" | "assertion" | "observation" | "snapshot" | "memory" | "calibration";
  shelfLife: string;
  threshold: number | null;
  unit: string;
  thresholdSource: ThresholdSource;
  source: string;
  decisionRule: string;
  expiredAction: Action;
  readSideCheck: "enforced" | "write_only" | "not_a_time_rule" | "audit_only";
  gap: string | null;
};

const UNIVERSE_STALE_MS = 7 * 24 * 60 * 60 * 1000;
const UNIVERSE_SNAPSHOT_MS = 2 * 60 * 60 * 1000;

export type TimelinessThresholds = {
  claimDays: number;
  outcomeDays: number;
  divergenceTolerance: number;
  universeStaleMs: number;
  universeSnapshotMs: number;
};

const LIVE_THRESHOLDS: TimelinessThresholds = {
  claimDays: DEFAULT_CLAIM_HORIZON_DAYS,
  outcomeDays: DEFAULT_OUTCOME_HORIZON_DAYS,
  divergenceTolerance: FINANCE_BAR_CLOSE_DIVERGENCE_TOLERANCE,
  universeStaleMs: UNIVERSE_STALE_MS,
  universeSnapshotMs: UNIVERSE_SNAPSHOT_MS,
};

export function buildEntries(
  thresholds: TimelinessThresholds = LIVE_THRESHOLDS,
): TimelinessEntry[] {
  return [
    {
      artifact: "thesis",
      kind: "trading_thought",
      shelfLife: "per-item applicability.validUntil",
      threshold: null,
      unit: "ISO timestamp on each thesis",
      thresholdSource: "source_literal_audit_required",
      source:
        "src/agents/finance-thesis-ledger.ts:682 (write); finance-thesis-decision-context.ts:83-94 (read)",
      decisionRule:
        "validUntil after observedAt at write; at read, expired theses are withheld from every decision surface and counted in excludedThesisCount",
      expiredAction: "withhold",
      readSideCheck: "enforced",
      gap: null,
    },
    {
      artifact: "claim",
      kind: "assertion",
      shelfLife: "horizonDays from claimedAt, then settlement",
      threshold: thresholds.claimDays,
      unit: "days",
      thresholdSource: "imported_live_constant",
      source: "src/agents/finance-claim-ledger.ts:30,179",
      decisionRule:
        "claim stays pending until claimedAt + horizonDays, then settles on price lookup; unreadable price keeps it pending (not 'no move')",
      expiredAction: "supersede",
      readSideCheck: "enforced",
      gap: null,
    },
    {
      artifact: "outcome_sample",
      kind: "observation",
      shelfLife: "horizonDays from referencePriceAt",
      threshold: thresholds.outcomeDays,
      unit: "days",
      thresholdSource: "imported_live_constant",
      source: "src/agents/finance-reflection-cycle.ts:72,82",
      decisionRule:
        "score only after horizon; 0 settlement in month one is normal waiting, not failure",
      expiredAction: "withhold",
      readSideCheck: "enforced",
      gap: null,
    },
    {
      artifact: "bar_price_divergence",
      kind: "calibration",
      shelfLife: "not time-based; difference tolerance",
      threshold: thresholds.divergenceTolerance,
      unit: "relative close difference (vendor-basis)",
      thresholdSource: "imported_live_constant",
      source: "src/agents/finance-bar-ledger.ts:174",
      decisionRule:
        "differences within tolerance are vendor noise, not source disagreement; pass 0 for exact",
      expiredAction: "withhold",
      readSideCheck: "not_a_time_rule",
      gap: null,
    },
    {
      artifact: "runtime_artifact_file",
      kind: "snapshot",
      shelfLife: "older than 7 days is stale",
      threshold: thresholds.universeStaleMs,
      unit: "ms",
      thresholdSource: "source_literal_audit_required",
      source: "scripts/operator/lcx-universe-index.ts:25,1035",
      decisionRule: "stale files are flagged as cleanup candidates, never auto-deleted",
      expiredAction: "operator_only_delete",
      readSideCheck: "audit_only",
      gap: "literal duplicated here; verify against source before relying on the number",
    },
    {
      artifact: "latest_snapshot",
      kind: "snapshot",
      shelfLife: "older than 2 hours is stale",
      threshold: thresholds.universeSnapshotMs,
      unit: "ms",
      thresholdSource: "source_literal_audit_required",
      source: "scripts/operator/lcx-universe-index.ts:1042",
      decisionRule: "stale snapshot means 'cannot claim current state', not 'state is bad'",
      expiredAction: "withhold",
      readSideCheck: "audit_only",
      gap: "literal duplicated here; verify against source before relying on the number",
    },
    {
      artifact: "memory_recall",
      kind: "memory",
      shelfLife: "temporal decay in retrieval ranking",
      threshold: null,
      unit: "retrieval score",
      thresholdSource: "source_literal_audit_required",
      source: "src/memory/temporal-decay.ts",
      decisionRule: "older memory ranks lower; not a business validity signal",
      expiredAction: "withhold",
      readSideCheck: "audit_only",
      gap: "affects recall order only, not business artifact validity",
    },
  ];
}

function summarize(entries: TimelinessEntry[]) {
  return {
    total: entries.length,
    importedLive: entries.filter((e) => e.thresholdSource === "imported_live_constant").length,
    sourceLiteral: entries.filter((e) => e.thresholdSource === "source_literal_audit_required")
      .length,
    withGaps: entries.filter((e) => e.gap !== null).length,
    actions: {
      withhold: entries.filter((e) => e.expiredAction === "withhold").length,
      supersede: entries.filter((e) => e.expiredAction === "supersede").length,
      operator_only_delete: entries.filter((e) => e.expiredAction === "operator_only_delete")
        .length,
    },
  };
}

async function main(): Promise<void> {
  const entries = buildEntries();
  const receipt = {
    schemaVersion: "lcx_finance_timeliness_map_v1",
    runId: `timeliness-${createHash("sha256")
      .update(`${Date.now()}-${process.pid}`)
      .digest("hex")
      .slice(0, 16)}`,
    checkedAt: new Date().toISOString(),
    boundary: "local_timeliness_audit_only",
    businessStateTouched: false,
    filesDeleted: 0,
    filesRewritten: 0,
    systemAutoDeleteAllowed: false,
    principle:
      "readable is not still valid; withhold by default, supersede to correct, delete only by operator",
    entries,
    summary: summarize(entries),
  };
  await fs.mkdir(path.dirname(LATEST_PATH), { recursive: true });
  await fs.writeFile(LATEST_PATH, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  await main();
}
