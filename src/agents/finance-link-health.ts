/**
 * Is the finance plane wired end to end?
 *
 * Every layer of it can be correct on its own and still not work together: bars are collected and
 * filed, positions are recorded and projected, calls are settled and read back — and each of those
 * was true on the day a position was still being valued at the price it was bought at, because
 * nothing re-priced it from the bars being collected every day. That was found by comparing three
 * books by hand, not by anything the system said. This is that comparison, so the plane reports
 * its own wiring instead of waiting to be audited.
 *
 * Read-only. Nothing here writes a ledger, a mark, or a slot, and every count says which book it
 * came from — a zero read from the wrong directory and a zero read from an empty one are the same
 * number, and every count here is worthless if that cannot be told apart.
 */

import fs from "node:fs/promises";
import { readFinanceAccountTradingBook } from "./finance-account-trading-book.js";
import { reconcileFinanceBrokerHistory } from "./finance-alpaca-history-reconciliation.js";
import { createAlpacaSafetyReadTransport } from "./finance-alpaca-safety-transport.js";
import { readFinanceBarLedger } from "./finance-bar-ledger.js";
import { readFinanceBrokerReconciliation } from "./finance-broker-reconciliation.js";
import { resolveFinanceCredentialEnv } from "./finance-credential-env.js";
import {
  FINANCE_TRADING_WEEKDAYS,
  financeCycleSlotKey,
  financeCycleSlotsForVenue,
  financeEtClock,
  isFinanceCycleSlotDue,
} from "./finance-cycle-schedule.js";
import {
  financeUsEquitySessionBounds,
  isFinanceUsEquitySessionDate,
} from "./finance-history-coverage.js";
import {
  readFinanceDynamicIntradayExitTargets,
  readFinanceRetiredIntradayExitTargets,
} from "./finance-intraday-position.js";
import { DEFAULT_OUTCOME_HORIZON_DAYS } from "./finance-outcome-backfill.js";
import {
  readFinanceAccountPositionLedger,
  readFinancePositionLedger,
} from "./finance-position-ledger.js";
import { READINESS_BAR_ORIGIN } from "./finance-rule-readiness-state.js";
import { financeSchedulerPidPresent, readFinanceSchedulerPid } from "./finance-scheduler-lock.js";
import {
  inspectFinanceSchedulerProgress,
  readFinanceSchedulerState,
} from "./finance-scheduler-state.js";
import {
  financeResearchSamplesPath,
  financeResearchScoredPath,
  resolveFinanceStateDir,
  type FinanceStateDirSource,
} from "./finance-state-dir.js";
import { readFinanceStrategyRuleLedger } from "./finance-strategy-rule-ledger.js";
import type { FinanceUncachedFetch } from "./finance-write-transport.js";

export const FINANCE_LINK_HEALTH_SCHEMA = "lcx_finance_link_health_v1" as const;

export type FinanceLinkHealthSeverity = "error" | "warn" | "info";

export type FinanceLinkHealthCheck = Readonly<{
  id: string;
  severity: FinanceLinkHealthSeverity;
  ok: boolean;
  summary: string;
  detail: unknown;
}>;

export type FinanceLinkHealth = Readonly<{
  schemaVersion: typeof FINANCE_LINK_HEALTH_SCHEMA;
  ok: boolean;
  directory: string;
  resolvedFrom: FinanceStateDirSource;
  errorCount: number;
  warningCount: number;
  checks: readonly FinanceLinkHealthCheck[];
  nextAction: string;
}>;

/** How one open position is priced, against the day the bar book has reached. */
type MarkVerdict = Readonly<{
  instrument: string;
  markAt: string | null;
  markDate: string | null;
  latestBarDate: string | null;
  verdict: "current" | "stale" | "ahead_of_data" | "unmarked";
}>;

/** Read a JSON-lines file, keeping "absent" distinct from "present but empty". */
async function readLineCount(file: string): Promise<{ present: boolean; lines: number }> {
  try {
    const text = await fs.readFile(file, "utf8");
    return {
      present: true,
      lines: text.split("\n").filter((line) => line.trim().length > 0).length,
    };
  } catch {
    return { present: false, lines: 0 };
  }
}

function dayOf(instant: string): string {
  return instant.slice(0, 10);
}

function calendarDaysBehind(later: string, earlier: string): number {
  const ms = Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.round(ms / 86_400_000) : Number.NaN;
}

/**
 * Venue positions, or a reason they could not be read.
 *
 * A failure here must not be mistaken for agreement, so the caller is told which it is.
 */
async function readVenuePositions(
  keyId: string,
  secret: string,
  read: FinanceUncachedFetch,
): Promise<
  { ok: true; accountId: string; bySymbol: Map<string, number> } | { ok: false; reason: string }
> {
  try {
    const signal = AbortSignal.timeout(15_000);
    const get = async (endpoint: string) => {
      const response = await read(`https://paper-api.alpaca.markets/v2/${endpoint}`, {
        headers: {
          "APCA-API-KEY-ID": keyId,
          "APCA-API-SECRET-KEY": secret,
          accept: "application/json",
        },
        signal,
      });
      if (response.status !== 200) {
        throw new Error("venue unavailable");
      }
      return JSON.parse(response.body) as unknown;
    };
    const account = await get("account");
    if (
      !account ||
      typeof account !== "object" ||
      !("id" in account) ||
      typeof account.id !== "string" ||
      !account.id.trim()
    ) {
      throw new Error("account identity");
    }
    const parsed = await get("positions");
    if (!Array.isArray(parsed)) {
      throw new Error("positions list");
    }
    const bySymbol = new Map<string, number>();
    for (const position of parsed) {
      if (
        !position ||
        typeof position !== "object" ||
        typeof position.symbol !== "string" ||
        !position.symbol.trim() ||
        (typeof position.qty !== "number" &&
          (typeof position.qty !== "string" || !position.qty.trim()))
      ) {
        throw new Error("position row");
      }
      const qty = Number(position.qty);
      let symbol = position.symbol.trim().toUpperCase();
      if (position.asset_class === "crypto" && /^[A-Z0-9]+USD$/.test(symbol)) {
        symbol = `${symbol.slice(0, -3)}/USD`;
      }
      if (!Number.isFinite(qty) || bySymbol.has(symbol)) {
        throw new Error("quantity or duplicate");
      }
      if (qty !== 0) {
        bySymbol.set(symbol, qty);
      }
    }
    return { ok: true, accountId: account.id, bySymbol };
  } catch {
    return { ok: false, reason: "account_or_positions_unavailable_or_invalid" };
  }
}

export async function readFinanceLinkHealth(
  options: Readonly<{
    directory?: string;
    asOf?: string;
    schedulerAt?: Date;
    env?: NodeJS.ProcessEnv;
    read?: FinanceUncachedFetch;
    /** Configured trading venue; non-Alpaca books are not read through Alpaca credentials. */
    venue?: string;
  }> = {},
): Promise<FinanceLinkHealth> {
  const state = resolveFinanceStateDir({ directory: options.directory, env: options.env });
  const directory = state.directory;
  const observedAt = options.schedulerAt ?? new Date();
  // The plane schedules and trades on the New York session day. UTC advances four or five
  // hours earlier, so using `toISOString()` here makes bars and research calls look one day
  // older between 20:00 and midnight ET. An explicit asOf remains a caller-declared day.
  const today = options.asOf?.slice(0, 10) ?? financeEtClock(observedAt).date;
  const checks: FinanceLinkHealthCheck[] = [];

  // 1. Which book. Every count below is meaningless without it.
  checks.push({
    id: "state_root",
    severity: "info",
    ok: true,
    summary: `finance state read from ${directory} (${state.source})`,
    detail: { directory, resolvedFrom: state.source },
  });

  // 2. The bars: what the plane is actually measuring, and how old the newest measurement is.
  const bars = await readFinanceBarLedger(directory);
  const latestByInstrument = new Map<string, { date: string; close: number }>();
  for (const bar of bars.bars) {
    const current = latestByInstrument.get(bar.instrument);
    if (current === undefined || bar.date > current.date) {
      latestByInstrument.set(bar.instrument, { date: bar.date, close: bar.close });
    }
  }
  const newestBarDate = [...latestByInstrument.values()]
    .map((item) => item.date)
    .toSorted()
    .at(-1);
  const barAge =
    newestBarDate === undefined ? Number.NaN : calendarDaysBehind(today, newestBarDate);
  checks.push({
    id: "bar_supply",
    severity: bars.bars.length === 0 ? "error" : barAge > 4 ? "warn" : "info",
    ok: bars.bars.length > 0 && barAge <= 4,
    summary:
      bars.bars.length === 0
        ? "no bars in the book: nothing to measure, price, or settle against"
        : `${latestByInstrument.size} instrument(s), newest bar ${newestBarDate}, ${barAge} calendar day(s) behind ${today}`,
    detail: {
      instrumentCount: latestByInstrument.size,
      barCount: bars.bars.length,
      newestBarDate: newestBarDate ?? null,
      barAgeDays: Number.isFinite(barAge) ? barAge : null,
      collapsedRepeats: bars.collapsedRepeats,
      // A book with years of cross-source history can carry hundreds of thousands of
      // conflicting instrument/date pairs. The full list made this diagnostic alone exceed
      // the scheduler's 1 MiB child-output cap, so a completed cycle was unreadable. Keep the
      // exact count and a bounded sample; `bar_source_consistency` already reports the total.
      divergentDateCount: bars.divergentDates.length,
      divergentDates: bars.divergentDates.slice(0, 20),
      ...(bars.divergentDates.length > 20
        ? { omittedDivergentDates: bars.divergentDates.length - 20 }
        : {}),
    },
  });
  // Rule readiness evaluates against one declared basis (READINESS_BAR_ORIGIN) and only its
  // own same-basis `divergentDates` feed `rule.barConflicts`; cross-source price differences
  // are reported separately and never withhold a window. Checking the all-source union here
  // counted 307778 cross-source price differences as "conflicts" and claimed readiness was
  // withheld — false: readiness reads sina alone and its own conflict count is 0. Measure the
  // same basis readiness measures, and report cross-source spread separately so the two are
  // not conflated again.
  const readinessBars = await readFinanceBarLedger(directory, {
    source: { origin: READINESS_BAR_ORIGIN },
  });
  // `bars` is read without a source filter, so its `divergentDates` is the all-source union:
  // same-basis conflicts plus ordinary cross-source price spread.
  const allSourceDivergent = bars.divergentDates.length;
  checks.push({
    id: "bar_source_consistency",
    severity: readinessBars.divergentDates.length > 0 ? "warn" : "info",
    ok: readinessBars.divergentDates.length === 0,
    summary:
      readinessBars.divergentDates.length === 0
        ? `no same-basis (${READINESS_BAR_ORIGIN}) close conflicts in the readiness window` +
          (allSourceDivergent > 0
            ? `; ${allSourceDivergent} all-source price difference(s) are expected and do not withhold readiness`
            : "")
        : `${readinessBars.divergentDates.length} same-basis close conflict(s) under ${READINESS_BAR_ORIGIN}; rule-readiness windows are withheld`,
    detail: {
      conflictCount: readinessBars.divergentDates.length,
      basis: READINESS_BAR_ORIGIN,
      allSourceDivergentDates: allSourceDivergent,
    },
  });

  // 3. The rule universe: what the plane is allowed to trade.
  const rules = await readFinanceStrategyRuleLedger(directory);
  const universe = new Set<string>();
  for (const rule of rules.ledger.rules) {
    if (rule.state !== "active") {
      continue;
    }
    for (const instrument of rule.instruments) {
      universe.add(instrument.trim().toUpperCase());
    }
  }
  checks.push({
    id: "rule_universe",
    severity: universe.size === 0 ? "warn" : "info",
    ok: universe.size > 0,
    summary:
      universe.size === 0
        ? "no active rule declares any instrument: the day run will refuse, the night run will still settle"
        : `${universe.size} instrument(s) under an active rule`,
    detail: {
      activeRuleCount: rules.ledger.rules.filter((rule) => rule.state === "active").length,
      instruments: [...universe].toSorted(),
      databasePresent: rules.databasePresent,
    },
  });

  // 4. Held outside the universe, and held with nothing to price it from. Both were silent.
  const held = (await readFinancePositionLedger(directory)).ledger.positions.filter(
    (position) => position.quantity !== 0,
  );
  const orphanHoldings = held
    .filter((position) => !universe.has(position.instrument))
    .map((position) => position.instrument);
  const unpriceableHoldings = held
    .filter((position) => !latestByInstrument.has(position.instrument))
    .map((position) => position.instrument);
  checks.push({
    id: "orphan_holdings",
    severity: orphanHoldings.length > 0 ? "error" : "info",
    ok: orphanHoldings.length === 0,
    summary:
      orphanHoldings.length === 0
        ? "every open position is inside the rule universe"
        : `${orphanHoldings.join(", ")} appear outside active rule declarations in the receipt projection; current account and managed-exit coverage must be checked`,
    detail: { orphanHoldings, heldCount: held.length, scope: "unscoped_receipt_projection" },
  });
  checks.push({
    id: "unpriceable_holdings",
    severity: unpriceableHoldings.length > 0 ? "error" : "info",
    ok: unpriceableHoldings.length === 0,
    summary:
      unpriceableHoldings.length === 0
        ? "every open position has bars to be priced from"
        : `${unpriceableHoldings.join(", ")} held with no bars: its mark can never be refreshed`,
    detail: { unpriceableHoldings },
  });

  // 5. Marks: priced with which day, and is that day one the book actually has?
  const marks = held.flatMap<MarkVerdict>((position) => {
    const bar = latestByInstrument.get(position.instrument);
    const markAt = position.markPriceAt;
    if (position.markPrice === undefined || markAt === undefined) {
      return [
        {
          instrument: position.instrument,
          markAt: null,
          markDate: null,
          latestBarDate: bar?.date ?? null,
          verdict: "unmarked",
        },
      ];
    }
    const markDate = dayOf(markAt);
    let verdict: MarkVerdict["verdict"];
    if (bar === undefined) {
      verdict = "stale";
    } else if (markDate < bar.date) {
      verdict = "stale";
    } else if (markDate > bar.date) {
      // A mark dated after the newest bar claims a price the book has no data for. That is the
      // shape a fill takes: traded at a historical close, stamped with the moment it was placed.
      verdict = "ahead_of_data";
    } else {
      verdict = "current";
    }
    return [
      {
        instrument: position.instrument,
        markAt,
        markDate,
        latestBarDate: bar?.date ?? null,
        verdict,
      },
    ];
  });
  const staleMarks = marks.filter((mark) => mark.verdict === "stale");
  const aheadMarks = marks.filter((mark) => mark.verdict === "ahead_of_data");
  checks.push({
    id: "mark_freshness",
    severity: staleMarks.length > 0 ? "error" : aheadMarks.length > 0 ? "warn" : "info",
    ok: staleMarks.length === 0,
    summary:
      staleMarks.length > 0
        ? `${staleMarks.map((mark) => mark.instrument).join(", ")} priced from a day the bar book has already moved past`
        : aheadMarks.length > 0
          ? `${aheadMarks.map((mark) => mark.instrument).join(", ")} priced from a day the bar book has no data for (a fill stamp, not a close)`
          : `every open position priced at its latest bar date${newestBarDate ? ` (${newestBarDate})` : ""}`,
    detail: { marks, staleCount: staleMarks.length, aheadOfDataCount: aheadMarks.length },
  });

  // 6. Settlement supply: are recorded calls being scored, or only ever recorded?
  //
  // A recorded call with no result is the normal state of a call still inside its horizon, not a
  // fault: it settles when it matures. Saying otherwise has this check call the loop broken every
  // day for a month after any call is recorded, which is how an actual break goes unnoticed — the
  // one report that matters arrives in a stream of reports that never did. What is worth
  // reporting is a call that is past its horizon and still has no result.
  const samples = await readLineCount(financeResearchSamplesPath(directory));
  const scored = await readLineCount(financeResearchScoredPath(directory));
  const sampleRows: {
    instrument: string;
    direction: string;
    asOf: string;
    horizonDays: number;
    lastPrice: number;
  }[] = [];
  try {
    const text = await fs.readFile(financeResearchSamplesPath(directory), "utf8");
    for (const line of text.split("\n")) {
      if (line.trim().length === 0) {
        continue;
      }
      const row = JSON.parse(line) as {
        instrument?: unknown;
        direction?: unknown;
        asOf?: unknown;
        horizonDays?: unknown;
        lastPrice?: unknown;
      };
      const horizonDays = Number(row.horizonDays);
      sampleRows.push({
        instrument: typeof row.instrument === "string" ? row.instrument.trim().toUpperCase() : "",
        direction: typeof row.direction === "string" ? row.direction.trim().toLowerCase() : "",
        asOf: typeof row.asOf === "string" ? row.asOf : "",
        horizonDays: Number.isFinite(horizonDays) ? horizonDays : DEFAULT_OUTCOME_HORIZON_DAYS,
        lastPrice: Number(row.lastPrice),
      });
    }
  } catch {
    sampleRows.length = 0;
  }

  // Only what settlement would actually score. A call the gate declined is reported and never
  // scored, so counting it as an unsettled result would report a refusal as a break — the exact
  // confusion the settlement itself refuses to make.
  const dueDates = sampleRows
    .filter(
      (row) =>
        (row.direction === "buy" || row.direction === "sell") &&
        Number.isFinite(row.lastPrice) &&
        row.lastPrice > 0 &&
        Number.isFinite(Date.parse(row.asOf)),
    )
    .map((row) => ({
      instrument: row.instrument,
      dueDay: dayOf(new Date(Date.parse(row.asOf) + row.horizonDays * 86_400_000).toISOString()),
    }));
  const matured = dueDates.filter((entry) => entry.dueDay <= today);
  const waiting = dueDates.filter((entry) => entry.dueDay > today);
  const earliestDue = waiting.map((entry) => entry.dueDay).toSorted()[0];
  // Refusals, not bets. They are recorded and never scored, so without this the count of calls
  // waiting to settle looks like calls went missing.
  const declinedCount = sampleRows.filter(
    (row) => row.direction !== "buy" && row.direction !== "sell",
  ).length;
  // A due day that landed on a market holiday has no bar to settle against until the next
  // session trades; the settlement owner keeps those calls pending on purpose. Counting them
  // as missing results made the detector report a false break every holiday weekend
  // (2026-12-27: 10 calls due 2026-12-25, Christmas, reported "with no result").
  // A session date only yields a settlement bar once it has closed. Before today's close,
  // calls due on or after today are still waiting for a completed session, not missing results.
  const etClock = financeEtClock(observedAt);
  const todayBounds = financeUsEquitySessionBounds(etClock.date);
  const todayClosed = todayBounds !== undefined && etClock.minutes >= todayBounds.closeMinute;
  const lastSettleableDay = todayClosed
    ? today
    : new Date(Date.parse(`${today}T00:00:00.000Z`) - 86_400_000).toISOString().slice(0, 10);
  const sessionBetween = (
    dueDay: string,
    endDay: string,
  ): "session" | "no_completed_session" | "calendar_unverified" => {
    const start = Date.parse(`${dueDay}T00:00:00.000Z`);
    const end = Date.parse(`${endDay}T00:00:00.000Z`);
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      return "calendar_unverified";
    }
    if (start > end) {
      return "no_completed_session";
    }
    const days = Math.min(60, Math.floor((end - start) / 86_400_000));
    let unverified = false;
    for (let i = 0; i <= days; i += 1) {
      const date = new Date(start + i * 86_400_000).toISOString().slice(0, 10);
      const session = isFinanceUsEquitySessionDate(date);
      if (session === true) {
        return "session";
      }
      if (session === undefined) {
        unverified = true;
      }
    }
    return unverified ? "calendar_unverified" : "no_completed_session";
  };
  const states = matured.map((entry) => ({
    entry,
    between: sessionBetween(entry.dueDay, lastSettleableDay),
  }));
  const awaitingNextSession = states
    .filter(({ between }) => between === "no_completed_session")
    .map(({ entry }) => entry);
  const calendarUnverifiedCount = states.filter(
    ({ between }) => between === "calendar_unverified",
  ).length;
  const settleableMatured = matured.length - awaitingNextSession.length;
  // Maturity is compared by day and settlement accumulates, so this counts calls that are due and
  // unaccounted for — not a per-call reconciliation.
  const unsettled = Math.max(0, settleableMatured - scored.lines);
  // An unverified calendar year cannot be dismissed as "awaiting the next session": doing so
  // would absorb every matured call once the offline holiday table expires and keep this check
  // green forever. Fail loud, matching finance-scheduler-health and scheduler_slots.
  const ok = unsettled === 0 && calendarUnverifiedCount === 0;
  checks.push({
    id: "settlement_supply",
    severity: ok ? "info" : "warn",
    ok,
    summary:
      calendarUnverifiedCount > 0
        ? `${calendarUnverifiedCount} matured call(s) fall in an unverified exchange calendar year; settlement supply cannot be verified`
        : unsettled > 0
          ? `${settleableMatured} call(s) past their horizon, ${scored.lines} scored: ${unsettled} with no result`
          : matured.length === 0
            ? `${samples.lines} recorded: ${waiting.length} inside their horizon${earliestDue ? `, earliest settles ${earliestDue}` : ""}${declinedCount > 0 ? `, ${declinedCount} declined rather than bet` : ""} — nothing due yet`
            : awaitingNextSession.length > 0
              ? `${matured.length} call(s) past their calendar horizon, ${scored.lines} scored, ${awaitingNextSession.length} awaiting the next trading session — nothing missing`
              : `${samples.lines} recorded, ${scored.lines} settled${declinedCount > 0 ? `, ${declinedCount} declined rather than bet` : ""}`,
    detail: {
      samplesFile: financeResearchSamplesPath(directory),
      scoredFile: financeResearchScoredPath(directory),
      samplesPresent: samples.present,
      scoredPresent: scored.present,
      sampleCount: samples.lines,
      scoredCount: scored.lines,
      maturedCount: matured.length,
      awaitingNextSessionCount: awaitingNextSession.length,
      calendarUnverifiedCount,
      waitingCount: waiting.length,
      declinedCount,
      earliestDueDay: earliestDue,
    },
  });

  // 6b. Whether what is being settled is what is being traded. A reflection loop can run
  //     perfectly over a set of instruments the plane never touches: the samples are recorded by
  //     hand, so the hit rate they produce says nothing about the book the rules actually run.
  //
  //     Why, is not a missing setting. Of the two original sources, analyst targets do not exist
  //     for an ETF, so the traded universe had nothing that could speak about it: measured as "no
  //     source expressed a direction" for TLT, GLD and EEM. A macro source was added for exactly
  //     this and does speak for all eight. Chart structure does not — with the macro source
  //     disabled, SPY, TLT, GLD and DBC were each sampled as "no source expressed a direction".
  //
  //     A macro source was added for exactly the instruments with no analysts, and it does speak
  //     for all eight: measured, every one of them now expresses a direction from it. Whether
  //     that is enough is still open — the run that measured it also recorded lastPrice 0 for all
  //     eight, and the price adapter then answered `budget_exhausted`, so the chart source had
  //     nothing to compute on. Before the macro source existed, SPY was sampled as "1 distinct
  //     source(s) support buy, 2 required", and that one source could only have been the chart:
  //     so the chart does speak for ETFs when it has data. Read a refusal here with that in mind.
  //     What would close this for certain is a second source that speaks about ETFs; what would
  //     fake it is lowering the count fusion insists on.
  const sampleUniverse = [
    ...new Set(sampleRows.map((row) => row.instrument).filter((name) => name.length > 0)),
  ].toSorted();
  const insideUniverse = sampleUniverse.filter((instrument) => universe.has(instrument));
  const outsideUniverse = sampleUniverse.filter((instrument) => !universe.has(instrument));
  // With no active rule there is no universe to be outside of, and "every call is outside it"
  // would then be true of every call and say nothing. An empty rule book is `rule_universe`'s
  // finding to make; this one compares, and there is nothing to compare against.
  const nothingToCompare = universe.size === 0;
  checks.push({
    id: "sample_universe_overlap",
    severity:
      !nothingToCompare && sampleUniverse.length > 0 && insideUniverse.length === 0
        ? "warn"
        : "info",
    ok: !(!nothingToCompare && sampleUniverse.length > 0 && insideUniverse.length === 0),
    summary: nothingToCompare
      ? `no active rule universe to compare ${sampleUniverse.length} recorded instrument(s) against`
      : sampleUniverse.length === 0
        ? "no recorded calls to compare against the rule universe"
        : insideUniverse.length === 0
          ? `every recorded call (${outsideUniverse.join(", ")}) is outside the rule universe: the track record being settled is not the book being traded`
          : `${insideUniverse.length} of ${sampleUniverse.length} recorded instrument(s) are inside the rule universe`,
    detail: {
      sampleInstruments: sampleUniverse,
      insideUniverse,
      outsideUniverse,
      universeInstruments: [...universe].toSorted(),
    },
  });

  // Attempt markers cannot establish that the latest day and night cycles succeeded.
  let schedulerState: ReturnType<typeof readFinanceSchedulerState> | undefined;
  let schedulerError: string | undefined;
  try {
    schedulerState = readFinanceSchedulerState(directory);
  } catch (error) {
    schedulerError = String(error);
  }
  const lastFired = schedulerState?.lastFired ?? {};
  const lastSucceeded = schedulerState?.lastSucceeded ?? {};
  const schedulerPresent = Object.keys(lastFired).length > 0;
  const recordedStatus = schedulerState?.lastRun?.status;
  const latestStatus = typeof recordedStatus === "string" ? recordedStatus : undefined;
  const lastStatus = schedulerState?.lastStatus ?? {};
  const schedulerClock = financeEtClock(observedAt);
  // A verified exchange holiday has no due slots (the resident scheduler skips them too);
  // an unverified calendar year stays due rather than declaring the loop healthy by silence.
  const sessionDateVerified = isFinanceUsEquitySessionDate(schedulerClock.date) !== false;
  const slots = financeCycleSlotsForVenue(options.venue);
  const dueSlots = slots.filter((slot) =>
    slot.phase !== undefined
      ? isFinanceCycleSlotDue(slot, schedulerClock, lastFired)
      : sessionDateVerified &&
        FINANCE_TRADING_WEEKDAYS.includes(schedulerClock.weekday) &&
        schedulerClock.minutes >= slot.hour * 60 + slot.minute,
  );
  const unresolvedDueSlots = dueSlots.filter((slot) => {
    const key = financeCycleSlotKey(slot);
    return (
      lastFired[key] !== schedulerClock.date ||
      lastSucceeded[key] !== schedulerClock.date ||
      lastStatus[key] !== "succeeded"
    );
  });
  const lastRunDate =
    typeof schedulerState?.lastRun?.firedAt === "string" &&
    Number.isFinite(Date.parse(schedulerState.lastRun.firedAt))
      ? financeEtClock(new Date(schedulerState.lastRun.firedAt)).date
      : undefined;
  const latestRunUnsuccessful =
    dueSlots.length > 0 &&
    latestStatus !== undefined &&
    latestStatus !== "succeeded" &&
    (lastRunDate === undefined || lastRunDate === schedulerClock.date);
  const slotsSucceeded = unresolvedDueSlots.length === 0 && !latestRunUnsuccessful;
  const schedulerClockTime = `${String(Math.floor(schedulerClock.minutes / 60)).padStart(2, "0")}:${String(schedulerClock.minutes % 60).padStart(2, "0")}`;
  checks.push({
    id: "scheduler_slots",
    severity: slotsSucceeded ? "info" : "warn",
    ok: slotsSucceeded,
    summary: schedulerError
      ? `scheduler state unreadable: ${schedulerError}`
      : slotsSucceeded
        ? dueSlots.length === 0
          ? `no finance cycle slot is due yet (${schedulerClock.date} ${schedulerClockTime} ET); this is not a freshness check`
          : `all due finance cycle slots succeeded (${dueSlots.map((slot) => slot.mode).join(", ")}); this is not a freshness check`
        : `scheduler success unverified for due slot(s) ${unresolvedDueSlots.map((slot) => slot.mode).join(", ")}: day attempted ${lastFired.day ?? "never"}, succeeded ${lastSucceeded.day ?? "unknown"}, status ${lastStatus.day ?? "unknown"}; night attempted ${lastFired.night ?? "never"}, succeeded ${lastSucceeded.night ?? "unknown"}, status ${lastStatus.night ?? "unknown"}; latest status ${latestStatus ?? "unknown"}`,
    detail: {
      schedulerPresent,
      lastFired,
      lastSucceeded,
      lastStatus,
      latestStatus,
      nightEverFired: lastFired.night !== undefined,
      schedulerClock,
      dueSlots: dueSlots.map((slot) => slot.mode),
      unresolvedDueSlots: unresolvedDueSlots.map((slot) => slot.mode),
      lastRunDate: lastRunDate ?? null,
      latestRunUnsuccessful,
      schedulerError,
    },
  });

  // Scheduling deadlines do not establish that a resident execution loop is configured.
  try {
    const pid = readFinanceSchedulerPid(directory);
    const present = pid !== null && financeSchedulerPidPresent(pid);
    const progress = inspectFinanceSchedulerProgress(
      directory,
      pid,
      present,
      (options.schedulerAt ?? new Date()).getTime(),
    );
    const responsive = progress.status === "responsive";
    const placementEnabled = responsive ? progress.placementEnabled : undefined;
    const intradayEnabled =
      progress.intraday !== null &&
      typeof progress.intraday === "object" &&
      "enabled" in progress.intraday &&
      progress.intraday.enabled;
    // `intradayControllerPolicyStatus` is an Alpaca-only projection: for any non-Alpaca venue
    // (moomoo) it is deliberately "not_applicable", and the binding authorization lives in the
    // general `executionPolicyStatus`. Treating "not_applicable" as a failure reported the
    // moomoo scheduler as unready on every check. Fall back to the general policy when the
    // controller projection does not apply to this venue.
    const rawPolicyStatus = intradayEnabled
      ? progress.intradayControllerPolicyStatus
      : progress.executionPolicyStatus;
    const policyStatus =
      rawPolicyStatus === "not_applicable" ? progress.executionPolicyStatus : rawPolicyStatus;
    const policyCurrent =
      policyStatus === "current" ||
      policyStatus === "until_revoked" ||
      policyStatus === "not_required";
    checks.push({
      id: "scheduler_execution_loop",
      severity: responsive && placementEnabled === true && policyCurrent ? "info" : "warn",
      ok: responsive && placementEnabled === true && policyCurrent,
      summary: !responsive
        ? `resident scheduler execution unverified: ${progress.status}`
        : !placementEnabled
          ? "resident scheduler responsive in preview mode; placement is disabled"
          : !policyCurrent
            ? `resident scheduler responsive but ${intradayEnabled ? "intraday controller" : "execution"} policy ${policyStatus}; placement readiness unverified`
            : "resident scheduler responsive with placement enabled; this does not verify a broker fill",
      detail: { pid, processPresent: present, progress, executionHealthVerified: false },
    });
  } catch {
    checks.push({
      id: "scheduler_execution_loop",
      severity: "warn",
      ok: false,
      summary: "resident scheduler ownership unreadable; execution is unverified",
      detail: { executionHealthVerified: false },
    });
  }

  // 7. The book the system thinks it holds, against the book the venue actually holds.
  //
  // These diverge silently: an order placed against the venue that never filled, or a fill
  // the ledger never heard about, leaves two books that disagree with nothing comparing them.
  // Invisible until someone opens the broker and asks why the positions do not match - which
  // is exactly how this was found.
  //
  // Runs only when credentials exist, and reports when it does not: "not checked" and
  // "checked and fine" must not look the same.
  let credentialEnv: NodeJS.ProcessEnv = {};
  let credentialStoreUnavailable = false;
  try {
    credentialEnv = resolveFinanceCredentialEnv({
      ...(options.env ?? process.env),
      LCX_FINANCE_STATE_DIR: directory,
    });
  } catch {
    credentialStoreUnavailable = true;
  }
  const configuredVenue = options.venue?.trim();
  const alpacaVenue =
    configuredVenue === undefined ||
    configuredVenue === "paper" ||
    configuredVenue.startsWith("alpaca");
  const alpacaKeyId = credentialEnv.ALPACA_API_KEY_ID?.trim() ?? "";
  const alpacaSecret = credentialEnv.ALPACA_API_SECRET_KEY?.trim() ?? "";
  if (!alpacaVenue) {
    // A moomoo cycle must not report "no Alpaca credentials" as a venue failure. Its own
    // reconciliation owns account parity; this Alpaca-only reader is not applicable.
    checks.push({
      id: "venue_ledger_parity",
      severity: "info",
      ok: true,
      summary: `venue parity is owned by ${configuredVenue} reconciliation; Alpaca read skipped`,
      detail: { checked: false, reason: "venue_not_alpaca", venue: configuredVenue },
    });
    const orphanIndex = checks.findIndex((check) => check.id === "orphan_holdings");
    if (orphanIndex >= 0) {
      checks[orphanIndex] = {
        id: "orphan_holdings",
        severity: "info",
        ok: true,
        summary: `${configuredVenue} holdings are not read by this Alpaca-scoped check`,
        detail: {
          scope: "venue_not_checked",
          venue: configuredVenue,
          unscopedReceiptOrphanHoldings: orphanHoldings,
          unscopedReceiptHeldCount: held.length,
        },
      };
    }
  } else if (alpacaKeyId.length === 0 || alpacaSecret.length === 0) {
    checks.push({
      id: "venue_ledger_parity",
      severity: "error",
      ok: false,
      summary: credentialStoreUnavailable
        ? "venue not checked: finance credential store unavailable"
        : "venue not checked: no Alpaca credentials configured for this finance root",
      detail: {
        checked: false,
        reason: credentialStoreUnavailable ? "credential_store_unavailable" : "no_credentials",
      },
    });
  } else {
    const venuePositions = await readVenuePositions(
      alpacaKeyId,
      alpacaSecret,
      options.read ?? createAlpacaSafetyReadTransport(),
    );
    if (!venuePositions.ok) {
      checks.push({
        id: "venue_ledger_parity",
        severity: "error",
        ok: false,
        summary: "venue not checked: " + venuePositions.reason,
        detail: { checked: false, reason: venuePositions.reason },
      });
    } else {
      // Raw receipts include internal Paper and positions already closed by broker-native exits.
      // Entry membership also differs from an owned dynamic/retired rule's exit authority.
      const currentOutside = [...venuePositions.bySymbol].filter(
        ([symbol]) => !universe.has(symbol),
      );
      let managedExitReadFailed = false;
      let managedTargets: Awaited<ReturnType<typeof readFinanceDynamicIntradayExitTargets>> = [];
      if (currentOutside.length) {
        try {
          const [dynamic, retired] = await Promise.all([
            readFinanceDynamicIntradayExitTargets(directory, venuePositions.accountId, []),
            readFinanceRetiredIntradayExitTargets(directory, venuePositions.accountId),
          ]);
          managedTargets = [...dynamic, ...retired];
        } catch {
          managedExitReadFailed = true;
        }
      }
      const managed = currentOutside
        .filter(([symbol, quantity]) =>
          managedTargets.some(
            (target) =>
              target.contract.eligibility.automatedPaperPlacementAllowed &&
              target.instrument === symbol &&
              Math.abs(target.quantity - quantity) <= 1e-6,
          ),
        )
        .map(([symbol]) => symbol);
      const unmanaged = currentOutside
        .filter(([symbol]) => !managed.includes(symbol))
        .map(([symbol]) => symbol);
      const orphanIndex = checks.findIndex((check) => check.id === "orphan_holdings");
      checks[orphanIndex] = {
        id: "orphan_holdings",
        severity: unmanaged.length ? "error" : "info",
        ok: unmanaged.length === 0,
        summary: unmanaged.length
          ? `${unmanaged.join(", ")} current account holding(s) lack verified rule or owned-exit coverage`
          : managed.length
            ? `current account holdings are covered; ${managed.join(", ")} retain their original owned exit outside entry declarations`
            : "every current account holding is inside the active rule universe",
        detail: {
          scope: "verified_venue_account",
          heldCount: venuePositions.bySymbol.size,
          orphanHoldings: unmanaged,
          managedExitInstruments: managed,
          managedExitReadFailed,
          unscopedReceiptOrphanHoldings: orphanHoldings,
          unscopedReceiptHeldCount: held.length,
        },
      };
      const economic = await readFinanceBrokerReconciliation(directory, venuePositions.accountId);
      checks.push({
        id: "broker_economic_reconciliation",
        severity: economic.ok ? "info" : "error",
        ok: economic.ok,
        summary: economic.ok
          ? "broker activities, fees and positions reconciled"
          : `broker economic reconciliation ${String(economic.reason)}`,
        detail: { status: economic.reason, snapshot: economic.snapshot },
      });
      const scoped = await readFinanceAccountPositionLedger(directory, {
        accountId: venuePositions.accountId,
        venue: "alpaca:paper",
      });
      let historicalProjection:
        | Awaited<ReturnType<typeof reconcileFinanceBrokerHistory>>
        | undefined;
      let accountBook: Awaited<ReturnType<typeof readFinanceAccountTradingBook>> | undefined;
      try {
        accountBook = await readFinanceAccountTradingBook({
          directory,
          accountId: venuePositions.accountId,
          venue: "alpaca:paper",
        });
        historicalProjection = accountBook.brokerHistory;
      } catch {
        // Raw broker history remains useful even when an older page is malformed. Keep the
        // parity check conservative and expose the missing projection in the detail below.
      }
      const ledgerBySymbol = new Map(
        scoped.ledger.positions
          .filter((p) => p.quantity !== 0)
          .map((p) => [p.instrument.toUpperCase(), p.quantity]),
      );
      const baselineBySymbol = new Map(
        (accountBook?.positions ?? [])
          .filter((position) => position.quantity !== 0)
          .map((position) => [position.instrument.toUpperCase(), position.quantity]),
      );
      const useBrokerBaseline = accountBook?.brokerBaselineUsable === true;
      const effectiveBySymbol = useBrokerBaseline ? baselineBySymbol : ledgerBySymbol;
      const historyKnown = useBrokerBaseline || scoped.historyStatus !== "missing";
      const onlyLedger = [...effectiveBySymbol.entries()]
        .filter(([symbol, qty]) => qty !== 0 && !venuePositions.bySymbol.has(symbol))
        .map(([symbol]) => symbol);
      const onlyVenue = [...venuePositions.bySymbol.keys()].filter(
        (symbol) => !effectiveBySymbol.has(symbol),
      );
      const mismatch = [...effectiveBySymbol.entries()]
        .filter(([symbol, qty]) => {
          const venueQty = venuePositions.bySymbol.get(symbol);
          return venueQty !== undefined && Math.abs(venueQty - qty) > 1e-6;
        })
        .map(([symbol]) => symbol);
      const divergent = onlyLedger.length + onlyVenue.length + mismatch.length;
      const unmatchedHistoricalFills = historicalProjection?.unmatchedFillCount ?? null;
      const historicalBySymbol = new Map(
        (historicalProjection?.positions ?? [])
          .filter((position) => position.quantity !== 0)
          .map((position) => [position.instrument.toUpperCase(), position.quantity]),
      );
      const onlyVenueInHistory = [...venuePositions.bySymbol.entries()]
        .filter(([symbol]) => !historicalBySymbol.has(symbol))
        .map(([symbol]) => symbol);
      const onlyHistory = [...historicalBySymbol.entries()]
        .filter(([symbol]) => !venuePositions.bySymbol.has(symbol))
        .map(([symbol]) => symbol);
      const historyMismatch = [...historicalBySymbol.entries()]
        .filter(([symbol, quantity]) => {
          const venueQuantity = venuePositions.bySymbol.get(symbol);
          return venueQuantity !== undefined && Math.abs(venueQuantity - quantity) > 1e-6;
        })
        .map(([symbol]) => symbol);
      const brokerBaselineUsable = accountBook?.brokerBaselineUsable === true;
      const brokerBaselineMatchesVenue =
        brokerBaselineUsable &&
        onlyVenueInHistory.length === 0 &&
        onlyHistory.length === 0 &&
        historyMismatch.length === 0;
      checks.push({
        id: "broker_history_baseline",
        severity: brokerBaselineMatchesVenue
          ? accountBook?.historicalOnlyInstruments.length
            ? "warn"
            : "info"
          : accountBook === undefined || !brokerBaselineUsable
            ? "warn"
            : "error",
        ok: brokerBaselineMatchesVenue,
        summary:
          accountBook === undefined
            ? "broker history baseline unavailable; no historical position baseline was accepted"
            : !brokerBaselineUsable
              ? `broker history is ${historicalProjection?.historyStatus ?? "unavailable"}; baseline is not usable`
              : brokerBaselineMatchesVenue
                ? accountBook.historicalOnlyInstruments.length > 0
                  ? `broker history matches current venue positions; ${accountBook.historicalOnlyInstruments.length} instrument(s) remain historical-only outside LCX receipts`
                  : "broker history baseline matches current venue positions"
                : `broker history baseline disagrees with venue: history only [${onlyHistory.join(", ")}], venue only [${onlyVenueInHistory.join(", ")}], quantity differs [${historyMismatch.join(", ")}]`,
        detail: {
          baselineSource: accountBook?.baselineSource ?? "unavailable",
          brokerBaselineUsable,
          brokerBaselineMatchesVenue,
          historicalOnlyInstruments: accountBook?.historicalOnlyInstruments ?? [],
          onlyHistory,
          onlyVenue: onlyVenueInHistory,
          mismatch: historyMismatch,
          historyStatus: historicalProjection?.historyStatus ?? null,
          positionsReconciled: historicalProjection?.positionsReconciled ?? false,
          positionBaselineUsable: historicalProjection?.positionBaselineUsable ?? false,
          baselineAppliedFeeCount: historicalProjection?.baselineAppliedFeeCount ?? null,
          orderAllocatedFeeCount: historicalProjection?.orderAllocatedFeeCount ?? null,
          appliedFeeCount: historicalProjection?.appliedFeeCount ?? null,
          unappliedFeeCount: historicalProjection?.unappliedFeeCount ?? null,
        },
      });
      checks.push({
        id: "execution_receipt_coverage",
        severity:
          historicalProjection === undefined ||
          historicalProjection.unmatchedFillCount > 0 ||
          !historicalProjection.positionsReconciled
            ? "warn"
            : "info",
        ok:
          historicalProjection !== undefined &&
          historicalProjection.unmatchedFillCount === 0 &&
          historicalProjection.positionsReconciled,
        summary:
          historicalProjection === undefined
            ? "LCX receipt coverage has no broker-history evidence to compare"
            : historicalProjection.unmatchedFillCount > 0
              ? `${historicalProjection.unmatchedFillCount} broker fill(s) remain historical-only; no LCX receipt was inferred`
              : !historicalProjection.positionsReconciled
                ? "broker position baseline is usable, but fee/order reconciliation remains incomplete"
                : "all reconciled broker fills have matching LCX receipts",
        detail: {
          executionReceiptCount: scoped.receipts.length,
          brokerFillCount: historicalProjection?.brokerFillCount ?? null,
          matchedReceiptCount: historicalProjection?.matchedReceiptCount ?? null,
          unmatchedFillCount: historicalProjection?.unmatchedFillCount ?? null,
          positionsReconciled: historicalProjection?.positionsReconciled ?? false,
          baselineAppliedFeeCount: historicalProjection?.baselineAppliedFeeCount ?? null,
          orderAllocatedFeeCount: historicalProjection?.orderAllocatedFeeCount ?? null,
          appliedFeeCount: historicalProjection?.appliedFeeCount ?? null,
          unappliedFeeCount: historicalProjection?.unappliedFeeCount ?? null,
          historicalOnlyInstruments: accountBook?.historicalOnlyInstruments ?? [],
        },
      });
      checks.push({
        id: "venue_ledger_parity",
        severity: divergent > 0 || !historyKnown ? "error" : "info",
        ok: divergent === 0 && historyKnown,
        summary: !historyKnown
          ? "account-scoped execution history missing; cannot claim broker parity"
          : divergent === 0
            ? useBrokerBaseline
              ? `venue and broker-history account baseline agree on ${venuePositions.bySymbol.size} position(s)`
              : `venue and account-scoped execution ledger agree on ${venuePositions.bySymbol.size} position(s)`
            : "venue and ledger disagree: in ledger only [" +
              onlyLedger.join(", ") +
              "], at venue only [" +
              onlyVenue.join(", ") +
              "], quantity differs [" +
              mismatch.join(", ") +
              "]" +
              (unmatchedHistoricalFills === null
                ? ""
                : `; broker history has ${unmatchedHistoricalFills} fill(s) without an LCX receipt`),
        detail: {
          checked: true,
          venue: "alpaca:paper",
          accountIdentityVerified: true,
          historyStatus: scoped.historyStatus,
          baselineSource: accountBook?.baselineSource ?? "unavailable",
          brokerBaselineUsable: useBrokerBaseline,
          excludedReceiptCount: scoped.excludedReceiptCount,
          unassignedReceiptCount: scoped.unassignedReceiptCount,
          venueCount: venuePositions.bySymbol.size,
          ledgerCount: effectiveBySymbol.size,
          executionLedgerCount: ledgerBySymbol.size,
          brokerBaselineCount: baselineBySymbol.size,
          onlyLedger,
          onlyVenue,
          mismatch,
          historicalProjection: historicalProjection
            ? {
                historyStatus: historicalProjection.historyStatus,
                positionsReconciled: historicalProjection.positionsReconciled,
                feesInterpreted: historicalProjection.feesInterpreted,
                brokerFillCount: historicalProjection.brokerFillCount,
                matchedReceiptCount: historicalProjection.matchedReceiptCount,
                unmatchedFillCount: historicalProjection.unmatchedFillCount,
                baselineAppliedFeeCount: historicalProjection.baselineAppliedFeeCount,
                orderAllocatedFeeCount: historicalProjection.orderAllocatedFeeCount,
                appliedFeeCount: historicalProjection.appliedFeeCount,
                unappliedFeeCount: historicalProjection.unappliedFeeCount,
                assetFeeAdjustedInstruments: historicalProjection.assetFeeAdjustedInstruments,
                positions: historicalProjection.positions,
                warnings: historicalProjection.warnings,
              }
            : null,
        },
      });
    }
  }

  const errors = checks.filter((check) => check.severity === "error");
  const warnings = checks.filter((check) => check.severity === "warn");

  return Object.freeze({
    schemaVersion: FINANCE_LINK_HEALTH_SCHEMA,
    ok: errors.length === 0,
    directory,
    resolvedFrom: state.source,
    errorCount: errors.length,
    warningCount: warnings.length,
    checks: Object.freeze(checks),
    nextAction:
      errors.length > 0
        ? `Fix the ${errors.length} failing check(s): ${errors.map((check) => check.id).join(", ")}.`
        : warnings.length > 0
          ? `Wiring holds; ${warnings.map((check) => check.id).join(", ")} still worth reading.`
          : "Wiring holds end to end.",
  });
}
