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

import {
  financeUsEquitySessionBounds,
  isFinanceUsEquitySessionDate,
} from "./finance-history-coverage.js";

export const FINANCE_MARKET_TZ = "America/New_York";

export const FINANCE_TRADING_WEEKDAYS = Object.freeze(["Mon", "Tue", "Wed", "Thu", "Fri"]);

export type FinanceCycleSlot = Readonly<{
  mode: "day" | "night";
  /** Dedup key in scheduler state; defaults to `mode` for legacy slots. */
  id?: string;
  /** Required 23/5 market phase for live-only slots; legacy slots keep weekday/holiday gating. */
  phase?: FinanceUsEquityMarketPhase;
  /** Overnight spans midnight: evening (21:00-24:00) vs after-midnight (00:00-04:00). */
  overnightHalf?: "evening" | "after_midnight";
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
  Object.freeze({ mode: "day", id: "day", hour: 10, minute: 0 }),
  Object.freeze({ mode: "night", id: "night", hour: 17, minute: 30 }),
]);

/**
 * 23/5 live slots (NYSE Arca / Nasdaq, effective 2026-12-06). Each slot is pinned to the
 * market phase it may trade in, so none can fire during the 20:00-21:00 ET pause or the
 * weekend closure. moomoo paper (`SIMULATE`) rejects irregular-hours orders, so these slots
 * are used **only** on `moomoo:live`; paper keeps the two regular-session slots above.
 */
export const FINANCE_235_LIVE_CYCLE_SLOTS: readonly FinanceCycleSlot[] = Object.freeze([
  Object.freeze({
    mode: "day",
    id: "overnight_late",
    phase: "global_overnight",
    overnightHalf: "after_midnight",
    hour: 2,
    minute: 0,
  }),
  Object.freeze({ mode: "day", id: "premarket", phase: "global_premarket", hour: 7, minute: 0 }),
  Object.freeze({ mode: "day", id: "day", phase: "regular_session", hour: 10, minute: 0 }),
  Object.freeze({ mode: "night", id: "night", phase: "global_afterhours", hour: 17, minute: 30 }),
  Object.freeze({
    mode: "day",
    id: "afterhours",
    phase: "global_afterhours",
    hour: 18,
    minute: 30,
  }),
  Object.freeze({
    mode: "day",
    id: "overnight_early",
    phase: "global_overnight",
    overnightHalf: "evening",
    hour: 22,
    minute: 0,
  }),
]);

export function financeCycleSlotsForVenue(venue: string | undefined): readonly FinanceCycleSlot[] {
  return venue === "moomoo" || venue === "moomoo:live"
    ? FINANCE_235_LIVE_CYCLE_SLOTS
    : DEFAULT_FINANCE_CYCLE_SLOTS;
}

export function financeCycleSlotKey(slot: FinanceCycleSlot): string {
  return slot.id ?? slot.mode;
}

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

export type FinanceUsEquityMarketPhase =
  | "regular_session"
  | "global_afterhours"
  | "maintenance_pause"
  | "global_overnight"
  | "global_premarket"
  | "closed";

/**
 * The 23/5 US equity session phase (Nasdaq/NYSE Arca, effective 2026-12-06;
 * https://www.nasdaq.com/23-5-trading). The two resident slots stay on the regular
 * session: this classifier is diagnostic only, so an operator can tell a 23/5 global
 * session or the daily 20:00-21:00 ET industry-wide pause from a closed market.
 *
 * Trading week: Sunday 21:00 ET -> Friday 20:00 ET; 21:00-00:00 ET trades carry the
 * next calendar day's trade date; a Mon-Thu exchange holiday still opens at 21:00 ET.
 */
export function financeUsEquityMarketPhase(at: Date): FinanceUsEquityMarketPhase {
  return financeUsEquityPhaseOfClock(financeEtClock(at));
}

/** Clock-based core so scheduling and execution share one phase definition. */
export function financeUsEquityPhaseOfClock(clock: FinanceEtClock): FinanceUsEquityMarketPhase {
  const weekday = clock.weekday;
  const minutes = clock.minutes;
  const holiday = isFinanceUsEquitySessionDate(clock.date) === false;
  const tradingWeekday = FINANCE_TRADING_WEEKDAYS.includes(weekday);

  // Nasdaq FAQ: Sunday 21:00 ET opens the week; Mon-Thu 21:00 ET opens the next
  // calendar day's session, including on a verified holiday evening ("if a holiday
  // falls between Monday and Thursday, trading will commence at 9 p.m. ET on the
  // holiday evening"). Therefore the evening before a verified exchange holiday does
  // NOT open: e.g. Monday 2028-07-03 21:00 ET closes for Tuesday Independence Day,
  // and trading commences Tuesday 2028-07-04 21:00 ET. Friday/Saturday 21:00+ is
  // outside the trading week. The 20:00-21:00 ET industry-wide pause precedes the
  // same open, so both branches share one predicate.
  const nextDate = new Date(Date.parse(`${clock.date}T00:00:00.000Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);
  const opensTonight =
    weekday !== "Fri" && weekday !== "Sat" && isFinanceUsEquitySessionDate(nextDate) !== false;
  if (minutes >= 20 * 60 && minutes < 21 * 60) {
    return opensTonight ? "maintenance_pause" : "closed";
  }
  if (minutes >= 21 * 60) {
    return opensTonight ? "global_overnight" : "closed";
  }
  // 00:00-04:00 ET belongs to the global session opened the previous evening (Sun-Thu).
  if (minutes < 4 * 60) {
    return tradingWeekday && !holiday ? "global_overnight" : "closed";
  }
  if (!tradingWeekday || holiday) {
    return "closed";
  }
  if (minutes < 9 * 60 + 30) {
    return "global_premarket";
  }
  const bounds = financeUsEquitySessionBounds(clock.date);
  if (bounds && minutes >= bounds.openMinute && minutes < bounds.closeMinute) {
    return "regular_session";
  }
  return "global_afterhours";
}

/**
 * Nasdaq 23/5 trade-date attribution: 21:00-00:00 ET trades are reported with the next
 * calendar day's trade date; 00:00-20:00 ET keeps the current day. Surfaced as the
 * `marketTradeDate` diagnostic; slot deduplication uses the ET calendar date (`clock.date`).
 */
export function financeUsEquityTradeDateOfClock(clock: FinanceEtClock): string {
  if (financeUsEquityPhaseOfClock(clock) === "global_overnight" && clock.minutes >= 21 * 60) {
    return new Date(Date.parse(`${clock.date}T00:00:00.000Z`) + 86_400_000)
      .toISOString()
      .slice(0, 10);
  }
  return clock.date;
}

export function financeUsEquityTradeDate(at: Date): string {
  return financeUsEquityTradeDateOfClock(financeEtClock(at));
}

/**
 * Diagnostic-only 23/5 phase issue surfaced as `orderPhaseIssue` in resident status.
 * moomoo live supports 23/5 limit orders in overnight, premarket and afterhours
 * (verified against official OpenAPI docs on 2026-12-30); only the 20:00-21:00 ET
 * industry-wide pause and the weekend closure admit no new orders. Paper stays RTH-only
 * through its venue slot set, not through this phase diagnostic.
 */
export type FinanceUsEquityNewRiskPhaseIssue = "maintenance_pause" | "closed";

export function financeUsEquityNewRiskPhaseIssue(
  phase: FinanceUsEquityMarketPhase,
): FinanceUsEquityNewRiskPhaseIssue | null {
  switch (phase) {
    case "regular_session":
    case "global_afterhours":
    case "global_overnight":
    case "global_premarket":
      return null;
    case "maintenance_pause":
      return "maintenance_pause";
    case "closed":
      return "closed";
  }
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
  const phase = financeUsEquityPhaseOfClock(clock);
  // 23/5 phase-pinned slots: Sunday 21:00 ET and holiday evenings are open, while the
  // 20:00-21:00 ET industry-wide pause and the weekend closure are not.
  if (slot.phase !== undefined) {
    if (phase !== slot.phase || phase === "closed" || phase === "maintenance_pause") {
      return false;
    }
    if (slot.overnightHalf === "evening" && clock.minutes < 21 * 60) {
      return false;
    }
    if (slot.overnightHalf === "after_midnight" && clock.minutes >= 4 * 60) {
      return false;
    }
  } else {
    // Legacy regular-session slots keep their weekday/holiday gating unchanged.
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
  }
  if (clock.minutes < slot.hour * 60 + slot.minute) {
    return false;
  }
  return lastFired[financeCycleSlotKey(slot)] !== clock.date;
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
