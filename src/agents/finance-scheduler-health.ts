import { latestCompletedWeekdaySessionDate } from "./finance-cycle-schedule.js";
// GATE (memory/finance-system-map.md section 7): read-only watchdog, no scheduling of its own.
// AWS Quick has no standing permission to run itself on a timer against this repo (org policy),
// so this exists to make "is the resident scheduler actually producing results" a 2-second,
// unambiguous answer for whichever human or agent looks next -- instead of the 2026-11-25..12-02
// outage, which ran silently for a full week because nothing compared "last successful cycle"
// against "how long ago that should have been". It is meant to be run by hand or at the start of
// a session, not wired into the resident process's own hot path.
import { isFinanceUsEquitySessionDate } from "./finance-history-coverage.js";

export type FinanceSchedulerHealthMode = "day" | "night";

export type FinanceSchedulerHealthStatus = Readonly<{
  ok: boolean;
  asOf: string;
  /** The most recent trading-session date whose cycles should already have run. */
  expectedSessionDate: string;
  modes: Readonly<
    Record<
      FinanceSchedulerHealthMode,
      Readonly<{
        lastSucceeded: string | null;
        /** Trading sessions between the last success and expectedSessionDate, inclusive of the gap. */
        missedTradingDays: number;
        /** True when the recorded success fell on a verified exchange holiday or weekend. */
        nonTradingSessionSuccess: boolean;
        /** True when the recorded success is not a verified trading-session date. */
        invalidLastSucceeded: boolean;
        ok: boolean;
      }>
    >
  >;
  /** Human-readable summary of the worst finding, or null when both modes are current. */
  reason: string | null;
}>;

/** Trading sessions strictly after `lastSucceeded` and up to and including `through`. */
function tradingDaysBetween(lastSucceeded: string | null, through: string): number {
  if (lastSucceeded !== null && lastSucceeded >= through) {
    return 0;
  }
  let count = 0;
  let cursor = Date.parse(`${through}T00:00:00.000Z`);
  // Bounded walk: a year of calendar days is far more than enough slack for a watchdog that
  // exists to catch days to weeks of silence, and caps the cost of a corrupted/ancient timestamp.
  for (let steps = 0; steps < 366; steps += 1) {
    const date = new Date(cursor).toISOString().slice(0, 10);
    if (lastSucceeded !== null && date <= lastSucceeded) {
      break;
    }
    if (isFinanceUsEquitySessionDate(date)) {
      count += 1;
    }
    cursor -= 86_400_000;
  }
  return count;
}

/**
 * A mode is unhealthy once it has missed more than `maxMissedTradingDays` sessions. The default
 * of 1 means: if yesterday's session closed and this mode has not succeeded since, that is
 * still normal (today's attempt may simply not have run yet); two or more missed sessions means
 * something is actually stuck, not just mid-cycle.
 */
export function evaluateFinanceSchedulerHealth(params: {
  lastSucceeded: Readonly<{ day?: string; night?: string }>;
  now?: Date;
  maxMissedTradingDays?: number;
}): FinanceSchedulerHealthStatus {
  const now = params.now ?? new Date();
  const maxMissed = params.maxMissedTradingDays ?? 1;
  const expectedSessionDate = latestCompletedWeekdaySessionDate(now.toISOString());
  const modes = (["day", "night"] as const).map((mode) => {
    const recorded = params.lastSucceeded[mode] ?? null;
    // A success stamped on a verified exchange closure (e.g. 2026-12-25 Christmas, before
    // the holiday-slot guard was deployed) is not evidence that any trading session succeeded.
    // Crediting it hid a timed-out 2026-12-24 day cycle behind `missedTradingDays: 0`.
    const sessionStatus = recorded === null ? null : isFinanceUsEquitySessionDate(recorded);
    const nonTradingSessionSuccess = sessionStatus === false;
    // Only an ISO date verified as a trading session may be compared lexicographically in
    // tradingDaysBetween. A corrupted string such as "junk" sorts after every ISO date and
    // used to break the walk immediately with missedTradingDays=0, reporting false green.
    const invalidLastSucceeded = recorded !== null && sessionStatus !== true;
    // Keep the recorded date visible for diagnosis, but do not fabricate a 366-day
    // "missed sessions" count from an invalid timestamp: the state proves no verified
    // trading-session success, not a full year of silence.
    const missedTradingDays = invalidLastSucceeded
      ? 0
      : tradingDaysBetween(recorded, expectedSessionDate);
    return [
      mode,
      {
        lastSucceeded: recorded,
        missedTradingDays,
        nonTradingSessionSuccess,
        invalidLastSucceeded,
        ok: !invalidLastSucceeded && missedTradingDays <= maxMissed,
      },
    ] as const;
  });
  const modeMap = Object.fromEntries(modes) as FinanceSchedulerHealthStatus["modes"];
  const worst = modes.find(([, detail]) => !detail.ok);
  const worstReason =
    worst === undefined
      ? null
      : worst[1].nonTradingSessionSuccess
        ? `${worst[0]} last succeeded on non-trading session ${params.lastSucceeded[worst[0]]}; ` +
          `no verified trading-session success through ${expectedSessionDate}`
        : worst[1].invalidLastSucceeded
          ? `${worst[0]} has invalid lastSucceeded ${JSON.stringify(worst[1].lastSucceeded)}; ` +
            `no verified trading-session success through ${expectedSessionDate}`
          : `${worst[0]} has not succeeded since ${worst[1].lastSucceeded ?? "never"}; ` +
            `${worst[1].missedTradingDays} trading session(s) missed through ${expectedSessionDate}`;
  return Object.freeze({
    ok: worst === undefined,
    asOf: now.toISOString(),
    expectedSessionDate,
    modes: modeMap,
    reason: worstReason,
  });
}
