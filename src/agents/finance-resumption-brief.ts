/**
 * Resumption / catch-up brief.
 *
 * When the resident finance process restarts, or when it detects that it has been
 * silent longer than a freshness window (the operator stepped away, a crash, a
 * weekend, a market-hours gap), it must re-ground itself before it can think or
 * trade again. This module answers the three questions a human asks on returning
 * to the desk:
 *
 *   1. What do I hold?        -> holdings (position ledger + broker reconciliation)
 *   2. What is the market now? -> last-known price per holding (from ledger marks)
 *   3. What happened while I was away? -> intraday decisions, daily runs, daily
 *      decision history that landed inside the absence window.
 *
 * Design constraints (match the repo philosophy):
 * - Read-only observation. It writes only its own brief files. It never changes a
 *   gate, an order, a position, or any other owner's state. The scheduler wires it
 *   as "produce a brief, do not auto-inject" — the brief is evidence, not a command.
 * - Local and free. Every read is from an already-owned ledger. It never calls a
 *   live market/quote API, so it cannot burn source budget or be blocked by a
 *   vendor access limit.
 * - Fail-closed but audible. A missing or stale ledger becomes a staleness flag
 *   and an open question, never a thrown error that would take down the loop.
 */
import fs from "node:fs";
import path from "node:path";
import { latestCompletedWeekdaySessionDate } from "./finance-cycle-schedule.js";
import { readFinanceDailyDecisionHistory } from "./finance-daily-decision-history.js";
import { readFinanceIntradayDecisions } from "./finance-intraday-control-ledger.js";
import {
  readFinanceLatestBrokerReconciliations,
  projectFinancePositions,
  readFinancePositionLedger,
} from "./finance-position-ledger.js";
import { readFinanceSchedulerDatabaseRuns } from "./finance-scheduler-ledger.js";
import { FINANCE_SCHEDULER_LOCK } from "./finance-scheduler-lock.js";

export const FINANCE_RESUMPTION_BRIEF_SCHEMA_VERSION = "lcx_finance_resumption_brief_v1" as const;

/**
 * A silent interval longer than this forces a fresh brief even if the session date
 * has not advanced. Six hours covers "stepped away for lunch/a meeting" without
 * spamming the file on every idle tick (the loop ticks every minute).
 */
export const FINANCE_RESUMPTION_BRIEF_MAX_GAP_MS = 6 * 60 * 60 * 1000;

const LATEST_POINTER = "resumption-brief-latest.json";

/**
 * Keep the most recent brief pairs. The scheduler can write one per cycle, so an
 * unbounded directory accumulates hundreds of near-identical files and makes a
 * manual read of the state dir slower without adding evidence beyond the recent
 * history. The latest pointer is never pruned.
 */
const RESUMPTION_BRIEF_RETENTION = 40;

/**
 * Bound the detail kept in the JSON brief. Measured 2026-11-09: one real brief held 4,510
 * intraday decisions (455 KB) and 41 such files occupied 27 MB, while the Markdown view
 * renders only the first 12 and no reader ever opens the full JSON array. Keep the newest
 * bounded detail and expose the true total as an explicit count — "how many happened" is a
 * fact that must not disappear with the truncation.
 */
const RESUMPTION_BRIEF_MAX_INTRADAY_DECISIONS = 200;

function pruneFinanceResumptionBriefs(directory: string): void {
  const stamps = fs
    .readdirSync(directory)
    .map((name) => name.match(/^resumption-brief-(\d+)(?:\.json|\.md)$/)?.[1])
    .filter((stamp): stamp is string => stamp !== undefined)
    .map(Number);
  const keep = new Set(
    [...new Set(stamps)].toSorted((a, b) => b - a).slice(0, RESUMPTION_BRIEF_RETENTION),
  );
  for (const name of fs.readdirSync(directory)) {
    const match = name.match(/^resumption-brief-(\d+)(?:\.json|\.md)$/);
    if (!match || keep.has(Number(match[1]))) {
      continue;
    }
    fs.rmSync(path.join(directory, name), { force: true });
  }
}

export type FinanceResumptionTrigger = "startup" | "gap" | "forced";

export type FinanceResumptionBriefPosition = Readonly<{
  instrument: string;
  quantity: number;
  averageCost: number;
  markPrice?: number;
  markPriceAt?: string;
}>;

export type FinanceResumptionHoldings = Readonly<{
  positionCount: number;
  positions: readonly FinanceResumptionBriefPosition[];
  /** Instruments holding an open quantity but no usable mark, per the ledger projection. */
  instrumentsWithoutMark: readonly string[];
  brokerReconciliation?:
    | {
        accountId: string;
        venue: string;
        observedAt?: string;
        superseded: boolean;
      }
    | { unavailable: true; reason: string };
  note?: string;
}>;

export type FinanceResumptionMarketState = Readonly<{
  asOf?: string;
  perInstrument: readonly {
    instrument: string;
    lastKnownPrice?: number;
    priceAt?: string;
    source: "position_ledger_mark" | "unknown";
  }[];
  note?: string;
}>;

export type FinanceResumptionEvents = Readonly<{
  intradayDecisions: readonly {
    instrument: string;
    sessionDate: string;
    decisionAt?: string;
    action?: string;
  }[];
  dailyRuns: readonly {
    mode: string;
    firedAt?: string;
    completedAt?: string;
  }[];
  dailyDecisions: readonly {
    asOf?: string;
    instrument?: string;
    decision?: string;
  }[];
  /** Older intraday detail omitted by the 200-entry bound. Absent on legacy briefs. */
  omittedIntradayDecisions?: number;
  note?: string;
}>;

export type FinanceResumptionAbsence = Readonly<{
  detectedAt: string;
  estimatedStartAt: string;
  durationMs: number;
  trigger: FinanceResumptionTrigger;
  basis: "previous_brief" | "last_progress" | "unknown";
}>;

export type FinanceResumptionBrief = Readonly<{
  schemaVersion: typeof FINANCE_RESUMPTION_BRIEF_SCHEMA_VERSION;
  generatedAt: string;
  directory: string;
  boundary: "read_only_observation_no_authority";
  trigger: FinanceResumptionTrigger;
  absence: FinanceResumptionAbsence;
  holdings: FinanceResumptionHoldings;
  marketState: FinanceResumptionMarketState;
  eventsDuringAbsence: FinanceResumptionEvents;
  freshness: {
    holdingsAt?: string;
    marketStateAt?: string;
    reconciledAt?: string;
    stalenessFlags: readonly string[];
  };
  openQuestions: readonly string[];
}>;

type ResumptionLatestPointer = {
  schemaVersion: typeof FINANCE_RESUMPTION_BRIEF_SCHEMA_VERSION;
  generatedAt: string;
  absenceStartedAt: string;
  sessionDate: string;
};

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readResumptionLatestPointer(directory: string): ResumptionLatestPointer | null {
  try {
    const raw = fs.readFileSync(path.join(directory, LATEST_POINTER), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      isObjectRecord(parsed) &&
      parsed.schemaVersion === FINANCE_RESUMPTION_BRIEF_SCHEMA_VERSION &&
      typeof parsed.generatedAt === "string" &&
      typeof parsed.absenceStartedAt === "string" &&
      typeof parsed.sessionDate === "string"
    ) {
      return {
        schemaVersion: FINANCE_RESUMPTION_BRIEF_SCHEMA_VERSION,
        generatedAt: parsed.generatedAt,
        absenceStartedAt: parsed.absenceStartedAt,
        sessionDate: parsed.sessionDate,
      };
    }
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return null;
    }
    return null;
  }
}

function readLastProgressAt(directory: string): string | null {
  try {
    const raw = fs.readFileSync(
      path.join(directory, FINANCE_SCHEDULER_LOCK, "progress.json"),
      "utf8",
    );
    const parsed: unknown = JSON.parse(raw);
    if (isObjectRecord(parsed) && typeof parsed.observedAt === "string") {
      return parsed.observedAt;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Decide whether a fresh brief is due. Used by the scheduler's idle loop so the
 * brief regenerates on a real discontinuity (process restart, long silence, or a
 * new trading session) rather than on every tick.
 */
export function isResumptionBriefDue(params: {
  directory: string;
  now: string;
  sessionDate: string;
}): boolean {
  const latest = readResumptionLatestPointer(params.directory);
  if (!latest) {
    return true;
  }
  const nowMs = Date.parse(params.now);
  const generatedMs = Date.parse(latest.generatedAt);
  if (!Number.isFinite(nowMs) || !Number.isFinite(generatedMs)) {
    return true;
  }
  if (nowMs - generatedMs > FINANCE_RESUMPTION_BRIEF_MAX_GAP_MS) {
    return true;
  }
  // A new completed weekday session means a fresh trading day started while away.
  if (latest.sessionDate !== params.sessionDate) {
    return true;
  }
  return false;
}

async function summarizeHoldings(
  directory: string,
  signal: AbortSignal,
  staleness: string[],
  openQuestions: string[],
  scope: { accountId?: string; venue?: string } = {},
): Promise<{ holdings: FinanceResumptionHoldings; accountId?: string }> {
  try {
    const read = await readFinancePositionLedger(directory, { signal });
    // The resumption brief answers "what do I hold" for the active book. Without an
    // explicit scope it keeps the legacy all-account view; with one it never mixes
    // an Alpaca holding into a moomoo brief (or the reverse).
    const receipts =
      scope.accountId === undefined && scope.venue === undefined
        ? read.receipts
        : read.receipts.filter(
            (receipt) =>
              (scope.accountId === undefined || receipt.accountId === scope.accountId) &&
              (scope.venue === undefined || receipt.venue === scope.venue),
          );
    const projected =
      receipts === read.receipts
        ? read.ledger
        : projectFinancePositions({ receipts, marks: read.marks });
    // A resumption brief answers "what do I hold", so flat (quantity 0) ledger
    // rows are history, not holdings; what-happened covers recent activity.
    const positions = projected.positions
      .filter((position) => position.quantity !== 0)
      .map((position) => ({
        instrument: position.instrument,
        quantity: position.quantity,
        averageCost: position.averageCost,
        ...(typeof position.markPrice === "number" ? { markPrice: position.markPrice } : {}),
        ...(typeof position.markPriceAt === "string" ? { markPriceAt: position.markPriceAt } : {}),
      }));
    const broker = await summarizeBrokerReconciliation(directory, signal, staleness, scope);
    if (projected.instrumentsWithoutMark.length > 0) {
      staleness.push("holdings_without_mark");
    }
    const accountId = read.receipts.find((receipt) => receipt.accountId?.trim())?.accountId;
    const note =
      positions.length === 0 ? "No open positions in the ledger; holdings are flat." : undefined;
    return {
      holdings: {
        positionCount: positions.length,
        positions: Object.freeze(positions),
        instrumentsWithoutMark: Object.freeze([...projected.instrumentsWithoutMark]),
        ...(broker ? { brokerReconciliation: broker } : {}),
        ...(note ? { note } : {}),
      },
      ...(accountId ? { accountId } : {}),
    };
  } catch (error) {
    openQuestions.push(
      `holdings_unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
    staleness.push("holdings_unavailable");
    return {
      holdings: {
        positionCount: 0,
        positions: Object.freeze([]),
        instrumentsWithoutMark: Object.freeze([]),
        brokerReconciliation: { unavailable: true, reason: "position ledger unreadable" },
      },
    };
  }
}

async function summarizeBrokerReconciliation(
  directory: string,
  signal: AbortSignal,
  staleness: string[],
  scope: { accountId?: string; venue?: string } = {},
): Promise<FinanceResumptionHoldings["brokerReconciliation"] | undefined> {
  try {
    const latest = await readFinanceLatestBrokerReconciliations(directory, {
      signal,
      ...(scope.accountId !== undefined && scope.venue !== undefined
        ? { scope: { accountId: scope.accountId, venue: scope.venue } }
        : {}),
    });
    if (latest.records.length === 0) {
      staleness.push("broker_reconciliation_missing");
      return { unavailable: true, reason: "no broker reconciliation on record" };
    }
    const record = latest.records[0];
    const snapshot = record.snapshot as Record<string, unknown> | undefined;
    const observedAt = typeof snapshot?.observedAt === "string" ? snapshot.observedAt : undefined;
    if (record.superseded) {
      staleness.push("broker_reconciliation_superseded");
    }
    return {
      accountId: record.accountId,
      venue: record.venue,
      ...(observedAt ? { observedAt } : {}),
      superseded: record.superseded,
    };
  } catch (error) {
    staleness.push("broker_reconciliation_unavailable");
    return { unavailable: true, reason: error instanceof Error ? error.message : String(error) };
  }
}

function summarizeMarketState(
  holdings: FinanceResumptionHoldings,
  staleness: string[],
): FinanceResumptionMarketState {
  const perInstrument: FinanceResumptionMarketState["perInstrument"] = holdings.positions.map(
    (position) => ({
      instrument: position.instrument,
      ...(typeof position.markPrice === "number" ? { lastKnownPrice: position.markPrice } : {}),
      ...(typeof position.markPriceAt === "string" ? { priceAt: position.markPriceAt } : {}),
      source: typeof position.markPrice === "number" ? "position_ledger_mark" : "unknown",
    }),
  );
  const marketStateAt = holdings.positions
    .map((position) => position.markPriceAt)
    .filter((value): value is string => typeof value === "string")
    .toSorted()
    .at(-1);
  const note =
    perInstrument.length > 0 && perInstrument.every((row) => row.source === "unknown")
      ? "No mark price on record for any holding; last-known market state is unavailable."
      : undefined;
  if (note) {
    staleness.push("market_state_unknown");
  }
  return {
    ...(marketStateAt ? { asOf: marketStateAt } : {}),
    perInstrument: Object.freeze(perInstrument),
    ...(note ? { note } : {}),
  };
}

async function summarizeEvents(
  directory: string,
  absenceStart: string,
  generatedAt: string,
  accountId: string | undefined,
  staleness: string[],
  openQuestions: string[],
): Promise<FinanceResumptionEvents> {
  const intradayDecisions: FinanceResumptionEvents["intradayDecisions"][number][] = [];
  try {
    // The reader's `asOf` is an upper bound ("state as of this moment"), so the
    // absence window is bounded here: read up to now, keep what happened since
    // the estimated absence start.
    const decisions = await readFinanceIntradayDecisions(directory, {
      asOf: generatedAt,
    });
    for (const decision of decisions) {
      if (decision.recordedAt < absenceStart) {
        continue;
      }
      intradayDecisions.push({
        instrument: decision.input.instrument,
        sessionDate: decision.input.sessionDate,
        decisionAt: decision.recordedAt,
        action: decision.input.action,
      });
    }
  } catch (error) {
    openQuestions.push(
      `intraday_decisions_unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const dailyRuns: FinanceResumptionEvents["dailyRuns"][number][] = [];
  try {
    const runs = readFinanceSchedulerDatabaseRuns(directory);
    for (const mode of ["day", "night"] as const) {
      const entry = isObjectRecord(runs) ? runs[mode] : undefined;
      if (isObjectRecord(entry)) {
        dailyRuns.push({
          mode,
          ...(typeof entry.firedAt === "string" ? { firedAt: entry.firedAt } : {}),
          ...(typeof entry.completedAt === "string" ? { completedAt: entry.completedAt } : {}),
        });
      }
    }
  } catch (error) {
    openQuestions.push(
      `scheduler_runs_unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const dailyDecisions: FinanceResumptionEvents["dailyDecisions"][number][] = [];
  try {
    // The daily history is per-account and its `asOf` cutoff EXCLUDES entries
    // completed at or after it; reading up to now and keeping entries completed
    // since the absence start yields exactly the window, whatever its length.
    const history = readFinanceDailyDecisionHistory({
      directory,
      asOf: generatedAt,
      maximumEntries: 8,
      ...(accountId ? { accountId } : {}),
    });
    if ("status" in history && history.status === "unavailable") {
      openQuestions.push(
        `daily_decision_history_unavailable: ${
          typeof history.reason === "string" ? history.reason : "unknown reason"
        }`,
      );
    } else {
      const entries = (history as { entries?: unknown[] }).entries ?? [];
      for (const entry of entries) {
        if (!isObjectRecord(entry) || typeof entry.completedAt !== "string") {
          continue;
        }
        if (entry.completedAt < absenceStart) {
          continue;
        }
        dailyDecisions.push({
          ...(typeof entry.asOf === "string" ? { asOf: entry.asOf } : {}),
          ...(typeof entry.instrument === "string" ? { instrument: entry.instrument } : {}),
          ...(typeof entry.decision === "string" ? { decision: entry.decision } : {}),
        });
      }
    }
  } catch (error) {
    openQuestions.push(
      `daily_decision_history_unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const note =
    intradayDecisions.length === 0 && dailyDecisions.length === 0
      ? "No intraday decisions or daily decisions recorded during the absence window."
      : undefined;
  if (note) {
    staleness.push("no_events_during_absence");
  }
  const totalIntradayDecisions = intradayDecisions.length;
  const retainedIntradayDecisions = intradayDecisions.slice(
    0,
    RESUMPTION_BRIEF_MAX_INTRADAY_DECISIONS,
  );
  return {
    intradayDecisions: Object.freeze(retainedIntradayDecisions),
    ...(totalIntradayDecisions > retainedIntradayDecisions.length
      ? {
          omittedIntradayDecisions: totalIntradayDecisions - retainedIntradayDecisions.length,
        }
      : {}),
    dailyRuns: Object.freeze(dailyRuns),
    dailyDecisions: Object.freeze(dailyDecisions),
    ...(note ? { note } : {}),
  };
}

/**
 * Build the brief. Resilient by design: any single read failure degrades one
 * section and is recorded as an open question; the function never throws.
 */
export async function buildFinanceResumptionBrief(params: {
  directory: string;
  signal: AbortSignal;
  trigger: FinanceResumptionTrigger;
  asOf?: string;
  /** Scope the "what do I hold" answer to the active account/venue; omitted keeps legacy all-account. */
  accountId?: string;
  venue?: string;
}): Promise<FinanceResumptionBrief> {
  const generatedAt = params.asOf?.trim() || new Date().toISOString();
  const staleness: string[] = [];
  const openQuestions: string[] = [];

  const latest = readResumptionLatestPointer(params.directory);
  const lastProgressAt = readLastProgressAt(params.directory);
  let estimatedStartAt: string;
  let basis: FinanceResumptionAbsence["basis"];
  if (latest) {
    estimatedStartAt = latest.absenceStartedAt;
    basis = "previous_brief";
  } else if (lastProgressAt) {
    estimatedStartAt = lastProgressAt;
    basis = "last_progress";
  } else {
    estimatedStartAt = generatedAt;
    basis = "unknown";
  }
  const startMs = Date.parse(estimatedStartAt);
  const nowMs = Date.parse(generatedAt);
  const durationMs =
    Number.isFinite(startMs) && Number.isFinite(nowMs) ? Math.max(0, nowMs - startMs) : 0;
  if (basis === "unknown") {
    staleness.push("absence_start_unknown");
  }

  const { holdings, accountId } = await summarizeHoldings(
    params.directory,
    params.signal,
    staleness,
    openQuestions,
    {
      ...(params.accountId === undefined ? {} : { accountId: params.accountId }),
      ...(params.venue === undefined ? {} : { venue: params.venue }),
    },
  );
  const marketState = summarizeMarketState(holdings, staleness);
  const events = await summarizeEvents(
    params.directory,
    estimatedStartAt,
    generatedAt,
    accountId,
    staleness,
    openQuestions,
  );

  const reconciledAt =
    isObjectRecord(holdings.brokerReconciliation) &&
    !("unavailable" in holdings.brokerReconciliation)
      ? holdings.brokerReconciliation.observedAt
      : undefined;

  return Object.freeze({
    schemaVersion: FINANCE_RESUMPTION_BRIEF_SCHEMA_VERSION,
    generatedAt,
    directory: params.directory,
    boundary: "read_only_observation_no_authority",
    trigger: params.trigger,
    absence: Object.freeze({
      detectedAt: generatedAt,
      estimatedStartAt,
      durationMs,
      trigger: params.trigger,
      basis,
    }),
    holdings,
    marketState,
    eventsDuringAbsence: events,
    freshness: {
      ...(reconciledAt ? { reconciledAt } : {}),
      ...(marketState.asOf ? { marketStateAt: marketState.asOf } : {}),
      stalenessFlags: Object.freeze([...staleness]),
    },
    openQuestions: Object.freeze([...openQuestions]),
  });
}

/** Render a concise human-readable summary for an operator returning to the desk. */
export function renderResumptionBriefMarkdown(brief: FinanceResumptionBrief): string {
  const lines: string[] = [];
  lines.push(`# Resumption brief — ${brief.generatedAt}`);
  lines.push("");
  lines.push(`- Trigger: ${brief.trigger}`);
  lines.push(
    `- Absence: ~${(brief.absence.durationMs / 3_600_000).toFixed(1)}h (since ${brief.absence.estimatedStartAt}, basis=${brief.absence.basis})`,
  );
  lines.push("");
  lines.push("## Holdings");
  if (brief.holdings.positionCount === 0) {
    lines.push("- Flat — no open positions in the ledger.");
  } else {
    for (const position of brief.holdings.positions) {
      const mark =
        typeof position.markPrice === "number"
          ? `last=${position.markPrice}${position.markPriceAt ? ` @ ${position.markPriceAt}` : ""}`
          : "no mark";
      lines.push(
        `- ${position.instrument}: qty=${position.quantity} avgCost=${position.averageCost} ${mark}`,
      );
    }
    if (brief.holdings.instrumentsWithoutMark.length > 0) {
      lines.push(`- No mark: ${brief.holdings.instrumentsWithoutMark.join(", ")}`);
    }
  }
  const broker = brief.holdings.brokerReconciliation;
  if (broker && "unavailable" in broker) {
    lines.push(`- Broker reconciliation: unavailable (${broker.reason})`);
  } else if (broker) {
    lines.push(
      `- Broker reconciliation: ${broker.accountId} @ ${broker.observedAt ?? "unknown"}${broker.superseded ? " (superseded)" : ""}`,
    );
  }
  lines.push("");
  lines.push("## Market state (last known)");
  if (brief.marketState.perInstrument.length === 0) {
    lines.push("- No holdings to price.");
  } else {
    for (const row of brief.marketState.perInstrument) {
      lines.push(
        `- ${row.instrument}: ${typeof row.lastKnownPrice === "number" ? row.lastKnownPrice : "unknown"}${row.priceAt ? ` @ ${row.priceAt}` : ""}`,
      );
    }
  }
  lines.push("");
  lines.push("## What happened while away");
  const intradayTotal =
    brief.eventsDuringAbsence.intradayDecisions.length +
    (brief.eventsDuringAbsence.omittedIntradayDecisions ?? 0);
  if (intradayTotal > 0) {
    lines.push(`- Intraday decisions: ${intradayTotal}`);
    for (const decision of brief.eventsDuringAbsence.intradayDecisions.slice(0, 12)) {
      lines.push(
        `  - ${decision.instrument} ${decision.sessionDate}${decision.action ? ` ${decision.action}` : ""}`,
      );
    }
  }
  if (brief.eventsDuringAbsence.dailyRuns.length > 0) {
    lines.push("- Scheduled runs:");
    for (const run of brief.eventsDuringAbsence.dailyRuns) {
      lines.push(
        `  - ${run.mode}: fired ${run.firedAt ?? "unknown"}${run.completedAt ? `, completed ${run.completedAt}` : ""}`,
      );
    }
  }
  if (brief.eventsDuringAbsence.dailyDecisions.length > 0) {
    lines.push(`- Daily decisions: ${brief.eventsDuringAbsence.dailyDecisions.length}`);
  }
  if (brief.eventsDuringAbsence.note) {
    lines.push(`- ${brief.eventsDuringAbsence.note}`);
  }
  lines.push("");
  if (brief.freshness.stalenessFlags.length > 0) {
    lines.push(`Staleness: ${brief.freshness.stalenessFlags.join(", ")}`);
  }
  if (brief.openQuestions.length > 0) {
    lines.push("Open questions:");
    for (const question of brief.openQuestions) {
      lines.push(`- ${question}`);
    }
  }
  lines.push("");
  lines.push("Boundary: read-only observation, no trading or gate authority.");
  return lines.join("\n");
}

/**
 * Persist the brief (JSON canonical + Markdown human view) and refresh the latest
 * pointer. Failures throw — the caller wraps this so a write error never breaks
 * the scheduler loop.
 */
export function writeFinanceResumptionBrief(
  directory: string,
  brief: FinanceResumptionBrief,
): { jsonPath: string; markdownPath: string; latestPath: string } {
  const stamp = String(Date.parse(brief.generatedAt));
  const jsonPath = path.join(directory, `resumption-brief-${stamp}.json`);
  const markdownPath = path.join(directory, `resumption-brief-${stamp}.md`);
  const latestPath = path.join(directory, LATEST_POINTER);

  const jsonTmp = `${jsonPath}.tmp`;
  fs.writeFileSync(jsonTmp, `${JSON.stringify(brief, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(jsonTmp, jsonPath);

  const mdTmp = `${markdownPath}.tmp`;
  fs.writeFileSync(mdTmp, renderResumptionBriefMarkdown(brief), { mode: 0o600 });
  fs.renameSync(mdTmp, markdownPath);

  const pointer: ResumptionLatestPointer = {
    schemaVersion: FINANCE_RESUMPTION_BRIEF_SCHEMA_VERSION,
    generatedAt: brief.generatedAt,
    absenceStartedAt: brief.absence.estimatedStartAt,
    sessionDate: latestCompletedWeekdaySessionDate(brief.generatedAt),
  };
  const latestTmp = `${latestPath}.tmp`;
  fs.writeFileSync(latestTmp, `${JSON.stringify(pointer, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(latestTmp, latestPath);

  try {
    pruneFinanceResumptionBriefs(directory);
  } catch {
    // Retention is best-effort: a successful brief write must not be reported as
    // failed because an older file could not be removed.
  }

  return { jsonPath, markdownPath, latestPath };
}

export function readFinanceResumptionBriefLatest(
  directory: string,
): ResumptionLatestPointer | null {
  return readResumptionLatestPointer(directory);
}
