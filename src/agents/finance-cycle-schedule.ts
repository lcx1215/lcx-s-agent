/**
 * Wall-clock scheduling for the unattended finance cycle.
 *
 * Kept free of I/O and of the operator script so it can be tested directly: the two decisions
 * that matter are "what time is it in the market's time zone" and "is this slot due", and both
 * are easy to get wrong in a way that only shows up months later (DST, weekends, double-fire).
 *
 * Scheduling is expressed in America/New_York wall clock and resolved through `Intl`, so DST
 * transitions are the runtime's problem rather than a hard-coded UTC offset.
 */

import { isFinanceUsEquitySessionDate } from "./finance-history-coverage.js";

export const FINANCE_MARKET_TZ = "America/New_York";

export const FINANCE_TRADING_WEEKDAYS = Object.freeze(["Mon", "Tue", "Wed", "Thu", "Fri"]);

export type FinanceCycleSlot = Readonly<{
  mode: "day" | "night";
  hour: number;
  minute: number;
}>;

/**
 * `day` runs at 10:00 ET, thirty minutes into the cash session: quoted spreads are widest right
 * after the open and narrow through the first half hour, so a rebalance placed at 09:30 paid the
 * worst spread of the day on every order (2026-11-24 execution review). 10:00 still leaves the
 * whole session for fills. `night` sits after the close, which is where matured outcomes are settled.
 */
export const DEFAULT_FINANCE_CYCLE_SLOTS: readonly FinanceCycleSlot[] = Object.freeze([
  Object.freeze({ mode: "day", hour: 10, minute: 0 }),
  Object.freeze({ mode: "night", hour: 17, minute: 30 }),
]);

export type FinanceEtClock = Readonly<{
  /** Calendar date in the market time zone, `YYYY-MM-DD`. */
  date: string;
  /** Short weekday in the market time zone, e.g. `Mon`. */
  weekday: string;
  /** Minutes past midnight in the market time zone. */
  minutes: number;
}>;

/**
 * Verified exchange-closed ET dates for the moment `at`, in the shape the thinking-cycle
 * planner consumes. An unverified calendar year contributes nothing (the planner treats the
 * date as trading rather than reporting a false holiday).
 */
export function financeClosedDatesFor(at: Date): readonly string[] {
  const clock = financeEtClock(at);
  return isFinanceUsEquitySessionDate(clock.date) === false ? [clock.date] : [];
}

export function financeEtClock(at: Date, timeZone: string = FINANCE_MARKET_TZ): FinanceEtClock {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    weekday: "short",
  }).formatToParts(at);
  const value = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  // `hour12: false` renders midnight as "24" in some ICU versions; normalise it.
  const hour = Number(value("hour")) % 24;
  return {
    date: `${value("year")}-${value("month")}-${value("day")}`,
    weekday: value("weekday"),
    minutes: hour * 60 + Number(value("minute")),
  };
}

/**
 * The regular US equity session close as a UTC instant for a market-local calendar day.
 *
 * Daily history is sometimes available for the current date while its bar is still forming. A
 * consumer must not label that partial bar as a completed close; resolve 16:00 New York with the
 * IANA timezone database rather than assuming a fixed UTC offset across daylight-saving time.
 * Early-close holidays are intentionally not inferred here; callers that need an exact holiday
 * close need an exchange calendar.
 */
export function financeUsEquityLocalTimeInstant(date: string, minutes: number): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) {
    return undefined;
  }
  if (!Number.isInteger(minutes) || minutes < 0 || minutes >= 24 * 60) {
    return undefined;
  }
  const midnight = Date.parse(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) {
    return undefined;
  }
  const [year, month, day] = date.split("-").map(Number);
  const utcNoon = Date.UTC(year, month - 1, day, 12);
  const easternAtNoon = financeEtClock(new Date(utcNoon));
  if (easternAtNoon.date !== date) {
    return undefined;
  }
  const easternAsUtc = Date.UTC(
    year,
    month - 1,
    day,
    Math.floor(easternAtNoon.minutes / 60),
    easternAtNoon.minutes % 60,
  );
  const easternOffsetMs = easternAsUtc - utcNoon;
  const timestamp =
    Date.UTC(year, month - 1, day, Math.floor(minutes / 60), minutes % 60) - easternOffsetMs;
  const resolved = financeEtClock(new Date(timestamp));
  if (resolved.date !== date || resolved.minutes !== minutes) {
    return undefined;
  }
  return new Date(timestamp).toISOString();
}

export function financeUsEquityRegularCloseInstant(date: string): string | undefined {
  return financeUsEquityLocalTimeInstant(date, 16 * 60);
}

/** Whether a US equity EOD bar may be treated as complete at the supplied instant. */
export function isFinanceUsEquityDailyBarComplete(date: string, asOf: string): boolean {
  const asOfMs = Date.parse(asOf);
  if (!Number.isFinite(asOfMs) || financeUsEquityRegularCloseInstant(date) === undefined) {
    return false;
  }
  const marketDate = financeEtClock(new Date(asOfMs)).date;
  if (date < marketDate) {
    return true;
  }
  if (date > marketDate) {
    return false;
  }
  const close = financeUsEquityRegularCloseInstant(date);
  return close !== undefined && Date.parse(close) <= asOfMs;
}

/**
 * Resolve the latest published exchange session, retaining the conservative 16:00 ET cutoff.
 * Early-close bars are admitted after 16:00 too; closed dates never stand in for a session.
 */
export function latestCompletedWeekdaySessionDate(asOf: string): string {
  const asOfMs = Date.parse(asOf.trim());
  if (!asOf.trim() || !Number.isFinite(asOfMs)) {
    throw new Error("referenceAsOf must be an ISO timestamp");
  }
  const clock = financeEtClock(new Date(asOfMs));
  const isWeekday = FINANCE_TRADING_WEEKDAYS.includes(clock.weekday);
  const regularSessionClosed = clock.minutes >= 16 * 60;
  let cursor = Date.parse(`${clock.date}T00:00:00.000Z`);
  if (!isWeekday || !regularSessionClosed) {
    cursor -= 86_400_000;
  }
  for (let attempts = 0; attempts < 7; attempts += 1) {
    const candidate = new Date(cursor);
    const date = candidate.toISOString().slice(0, 10);
    const session = isFinanceUsEquitySessionDate(date);
    if (session === undefined) {
      throw new Error("exchange calendar year unverified");
    }
    if (session) {
      return date;
    }
    cursor -= 86_400_000;
  }
  throw new Error("unable to resolve latest completed weekday session");
}

/**
 * A slot is due when it is a trading weekday, the market's wall clock has reached the slot, and
 * the slot has not already fired on that market date.
 *
 * The "same date" guard is what makes a restart safe: without it, every process start would
 * replay every slot whose time of day has already passed.
 */
export function isFinanceCycleSlotDue(
  slot: FinanceCycleSlot,
  clock: FinanceEtClock,
  lastFired: Readonly<Record<string, string>>,
): boolean {
  if (!FINANCE_TRADING_WEEKDAYS.includes(clock.weekday)) {
    return false;
  }
  // A verified exchange holiday (e.g. Christmas 2026-12-25) is not a trading day: firing the
  // cycle anyway spent a research/API budget and recorded a "succeeded" day whose intents were
  // all refused against a closed market. An unverified calendar year (undefined) stays due so
  // the loop keeps running rather than silently stopping when the table runs out.
  if (isFinanceUsEquitySessionDate(clock.date) === false) {
    return false;
  }
  if (clock.minutes < slot.hour * 60 + slot.minute) {
    return false;
  }
  return lastFired[slot.mode] !== clock.date;
}

/**
 * Whether a universe snapshot's declared completed-session date is current for `now`.
 * Freshness must follow the completed session, not the snapshot file's mtime: a refresh
 * that happens intraday declares the prior session and stays mtime-young while the next
 * day cycle already requires a newer completed session. Comparing the declared date
 * makes an intraday refresh a no-op and a post-close refresh the one that advances it.
 */
export function universeSnapshotSessionIsCurrent(sessionDate: unknown, nowIso: string): boolean {
  if (typeof sessionDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(sessionDate)) {
    return false;
  }
  try {
    return sessionDate === latestCompletedWeekdaySessionDate(nowIso);
  } catch {
    return false;
  }
}
