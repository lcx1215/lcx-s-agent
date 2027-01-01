/**
 * Append-only lifecycle ledger for alpha hypotheses (context-only, no execution authority).
 *
 * Strategy rules already have an append-only ledger whose retirement is terminal and whose
 * successor is a new declaration under a new id. Alpha hypotheses are different: a scored
 * skew can vanish in one window and reappear on fresh data. This ledger records when a
 * hypothesis becomes active, when it is retired because current data no longer supports it,
 * and when it is reinstated — never on stale evidence, only when a new evidence hash arrives.
 *
 * Reinstatement here only re-admits the hypothesis as a research open question. Promoting
 * it to a strategy still requires the full-history backtest gate in `lcx-strategy-iteration`.
 */

import fs from "node:fs";
import path from "node:path";

export const FINANCE_ALPHA_LIFECYCLE_SCHEMA = "lcx_finance_alpha_lifecycle_v1" as const;
export const FINANCE_ALPHA_LIFECYCLE_FILENAME = "finance-alpha-lifecycle.jsonl" as const;
const MAX_ENTRIES = 2_000;

export type AlphaLifecycleAction = "activated" | "retired" | "reinstated";

export type AlphaLifecycleEntry = Readonly<{
  schemaVersion: typeof FINANCE_ALPHA_LIFECYCLE_SCHEMA;
  at: string;
  alphaId: string;
  kind: "self_clue" | "relation_candidate";
  action: AlphaLifecycleAction;
  reason: string;
  evidenceSha256: string;
  /** The shared statistics/backtest plane current at the moment of this decision. */
  evidencePlane?: Readonly<{
    dataFingerprint: string;
    costBps: number;
    backtestRecordId?: string;
    discoveryAsOf?: string;
  }>;
}>;

export type AlphaLifecycleResult = Readonly<{
  activated: readonly string[];
  retired: readonly string[];
  reinstated: readonly string[];
  skipped: readonly string[];
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read the append-only ledger and project each alpha id's latest state. */
export function readAlphaLifecycle(directory: string): Map<string, AlphaLifecycleEntry> {
  const latest = new Map<string, AlphaLifecycleEntry>();
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(directory, FINANCE_ALPHA_LIFECYCLE_FILENAME), "utf8");
  } catch {
    return latest;
  }
  for (const line of raw
    .split("\n")
    .filter((item) => item.trim().length > 0)
    .slice(-MAX_ENTRIES)) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (
        isRecord(parsed) &&
        parsed.schemaVersion === FINANCE_ALPHA_LIFECYCLE_SCHEMA &&
        typeof parsed.alphaId === "string" &&
        typeof parsed.action === "string" &&
        typeof parsed.evidenceSha256 === "string" &&
        typeof parsed.at === "string" &&
        typeof parsed.reason === "string" &&
        (parsed.evidencePlane === undefined || isRecord(parsed.evidencePlane))
      ) {
        latest.set(parsed.alphaId, parsed as unknown as AlphaLifecycleEntry);
      }
    } catch {
      // One malformed append must not erase earlier lifecycle evidence.
    }
  }
  return latest;
}

/** Reconcile current active alpha hypotheses against the ledger; append only state changes. */
export function reconcileAlphaLifecycle(params: {
  directory: string;
  active: readonly Readonly<{
    id: string;
    evidenceSha256: string;
    kind?: "self_clue" | "relation_candidate";
  }>[];
  at?: string;
  evidencePlane?: AlphaLifecycleEntry["evidencePlane"];
}): AlphaLifecycleResult {
  const at = params.at ?? new Date().toISOString();
  const prior = readAlphaLifecycle(params.directory);
  const activeById = new Map(params.active.map((item) => [item.id, item]));
  const transitions: AlphaLifecycleEntry[] = [];
  const activated: string[] = [];
  const retired: string[] = [];
  const reinstated: string[] = [];
  const skipped: string[] = [];

  const make = (
    alphaId: string,
    action: AlphaLifecycleAction,
    reason: string,
    evidenceSha256: string,
    kind: AlphaLifecycleEntry["kind"] = "self_clue",
  ): AlphaLifecycleEntry => ({
    schemaVersion: FINANCE_ALPHA_LIFECYCLE_SCHEMA,
    at,
    alphaId,
    kind,
    action,
    reason,
    evidenceSha256,
    ...(params.evidencePlane ? { evidencePlane: params.evidencePlane } : {}),
  });

  for (const [alphaId, item] of activeById) {
    const previous = prior.get(alphaId);
    const kind = item.kind ?? "self_clue";
    if (previous === undefined) {
      transitions.push(
        make(
          alphaId,
          "activated",
          kind === "relation_candidate"
            ? "relation strategy passed the backtest DSR/PBO gate"
            : "material scored-outcome skew observed on current history",
          item.evidenceSha256,
          kind,
        ),
      );
      activated.push(alphaId);
    } else if (previous.action === "retired") {
      if (item.evidenceSha256 === previous.evidenceSha256) {
        skipped.push(alphaId);
        continue;
      }
      transitions.push(
        make(
          alphaId,
          "reinstated",
          "new scored evidence hash after retirement; context-only re-admission",
          item.evidenceSha256,
          kind,
        ),
      );
      reinstated.push(alphaId);
    }
  }
  for (const [alphaId, previous] of prior) {
    if (previous.action === "retired" || activeById.has(alphaId)) {
      continue;
    }
    transitions.push(
      make(
        alphaId,
        "retired",
        "no longer satisfies materiality/falsifier conditions on current scored history",
        previous.evidenceSha256,
      ),
    );
    retired.push(alphaId);
  }
  if (transitions.length > 0) {
    fs.appendFileSync(
      path.join(params.directory, FINANCE_ALPHA_LIFECYCLE_FILENAME),
      `${transitions.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      { mode: 0o600 },
    );
  }
  return Object.freeze({
    activated: Object.freeze(activated),
    retired: Object.freeze(retired),
    reinstated: Object.freeze(reinstated),
    skipped: Object.freeze(skipped),
  });
}
