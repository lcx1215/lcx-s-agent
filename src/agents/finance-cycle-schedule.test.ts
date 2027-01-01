import { describe, expect, it } from "vitest";
import {
  DEFAULT_FINANCE_CYCLE_SLOTS,
  FINANCE_235_LIVE_CYCLE_SLOTS,
  financeClosedDatesFor,
  financeCycleSlotKey,
  financeCycleSlotsForVenue,
  financeEtClock,
  financeUsEquityMarketPhase,
  financeUsEquityNewRiskPhaseIssue,
  financeUsEquityPhaseOfClock,
  financeUsEquityRegularCloseInstant,
  financeUsEquityTradeDate,
  financeUsEquityTradeDateOfClock,
  isFinanceUsEquityDailyBarComplete,
  isFinanceCycleSlotDue,
  latestCompletedWeekdaySessionDate,
  universeSnapshotSessionIsCurrent,
  type FinanceCycleSlot,
} from "./finance-cycle-schedule.js";

const DAY_SLOT = DEFAULT_FINANCE_CYCLE_SLOTS.find(
  (slot) => slot.mode === "day",
) as FinanceCycleSlot;
const NIGHT_SLOT = DEFAULT_FINANCE_CYCLE_SLOTS.find(
  (slot) => slot.mode === "night",
) as FinanceCycleSlot;

describe("financeEtClock", () => {
  it("renders an instant as America/New_York wall clock", () => {
    // 2026-09-21 is a Monday, still in EDT (UTC-4).
    expect(financeEtClock(new Date("2026-09-21T19:30:00Z"))).toEqual({
      date: "2026-09-21",
      weekday: "Mon",
      minutes: 15 * 60 + 30,
    });
  });

  it("follows DST instead of a fixed UTC offset", () => {
    // Same UTC wall time, four months earlier: January is EST (UTC-5), so 19:30Z is 14:30.
    const winter = financeEtClock(new Date("2026-01-21T19:30:00Z"));
    expect(winter.minutes).toBe(14 * 60 + 30);
    expect(winter.weekday).toBe("Wed");
  });

  it("normalises midnight to zero minutes", () => {
    // Guard against `hour12: false` rendering midnight as 24 and producing 1440.
    expect(financeEtClock(new Date("2026-09-21T04:30:00Z")).minutes).toBe(30);
  });
});

describe("US equity regular close clock", () => {
  it("resolves summer and winter closes across the DST boundary", () => {
    expect(financeUsEquityRegularCloseInstant("2026-09-18")).toBe("2026-09-18T20:00:00.000Z");
    expect(financeUsEquityRegularCloseInstant("2026-01-21")).toBe("2026-01-21T21:00:00.000Z");
    expect(financeUsEquityRegularCloseInstant("2026-11-02")).toBe("2026-11-02T21:00:00.000Z");
  });

  it("admits today's bar only after the regular close and rejects invalid clocks", () => {
    expect(isFinanceUsEquityDailyBarComplete("2026-09-22", "2026-09-22T19:59:59.000Z")).toBe(false);
    expect(isFinanceUsEquityDailyBarComplete("2026-09-22", "2026-09-22T20:00:00.000Z")).toBe(true);
    expect(isFinanceUsEquityDailyBarComplete("2026-09-23", "not-a-date")).toBe(false);
    expect(isFinanceUsEquityDailyBarComplete("2026-02-30", "2026-09-23T20:00:00.000Z")).toBe(false);
  });
});

describe("latest completed weekday session", () => {
  it.each([
    ["2026-09-08T15:00:00.000Z", "2026-09-04"],
    ["2026-09-07T22:00:00.000Z", "2026-09-04"],
    ["2026-07-05T22:00:00.000Z", "2026-07-02"],
    ["2025-01-09T22:00:00.000Z", "2025-01-08"],
    ["2026-01-02T15:00:00.000Z", "2025-12-31"],
  ])("skips exchange closures at %s", (asOf, expected) => {
    expect(latestCompletedWeekdaySessionDate(asOf)).toBe(expected);
  });

  it("refuses an unverified calendar year", () => {
    expect(() => latestCompletedWeekdaySessionDate("2029-06-05T22:00:00Z")).toThrow("calendar");
  });

  it("uses the previous weekday before close and the current weekday after close", () => {
    expect(latestCompletedWeekdaySessionDate("2026-09-24T19:59:00.000Z")).toBe("2026-09-23");
    expect(latestCompletedWeekdaySessionDate("2026-09-24T20:01:00.000Z")).toBe("2026-09-24");
  });

  it("backs over weekends and rejects invalid timestamps", () => {
    expect(latestCompletedWeekdaySessionDate("2026-09-26T18:00:00.000Z")).toBe("2026-09-25");
    expect(() => latestCompletedWeekdaySessionDate("not-a-date")).toThrow("ISO timestamp");
  });
});

describe("isFinanceCycleSlotDue", () => {
  const mondayAfternoon: Parameters<typeof isFinanceCycleSlotDue>[1] = {
    date: "2026-09-21",
    weekday: "Mon",
    minutes: 15 * 60 + 30,
  };

  it("starts day research at cash open without waiting for the afternoon", () => {
    expect(isFinanceCycleSlotDue(DAY_SLOT, { ...mondayAfternoon, minutes: 9 * 60 + 59 }, {})).toBe(
      false,
    );
    expect(isFinanceCycleSlotDue(DAY_SLOT, { ...mondayAfternoon, minutes: 10 * 60 }, {})).toBe(
      true,
    );
  });

  it("is due on a trading weekday once the slot time is reached", () => {
    expect(isFinanceCycleSlotDue(DAY_SLOT, mondayAfternoon, {})).toBe(true);
  });

  it("reports verified exchange-closed dates for the thinking cycle", () => {
    expect(financeClosedDatesFor(new Date("2026-12-25T16:00:00Z"))).toEqual(["2026-12-25"]);
    expect(financeClosedDatesFor(new Date("2026-12-28T16:00:00Z"))).toEqual([]);
    expect(financeClosedDatesFor(new Date("2029-01-02T16:00:00Z"))).toEqual([]);
  });

  it("does not fire on a verified exchange holiday but still fires for an unverified year", () => {
    const christmas = {
      date: "2026-12-25",
      weekday: "Fri",
      minutes: 10 * 60 + 30,
    };
    expect(isFinanceCycleSlotDue(DAY_SLOT, christmas, {})).toBe(false);
    const unverifiedYear = {
      date: "2029-01-02",
      weekday: "Tue",
      minutes: 10 * 60 + 30,
    };
    expect(isFinanceCycleSlotDue(DAY_SLOT, unverifiedYear, {})).toBe(true);
  });

  it("is not due on a weekend even when the time has passed", () => {
    const saturday = { ...mondayAfternoon, date: "2026-09-26", weekday: "Sat" };
    expect(isFinanceCycleSlotDue(DAY_SLOT, saturday, {})).toBe(false);
  });

  it("is not due before the slot time on the same day", () => {
    const early = { ...mondayAfternoon, minutes: 9 * 60 };
    expect(isFinanceCycleSlotDue(DAY_SLOT, early, {})).toBe(false);
  });

  it("is not due twice on the same market date", () => {
    // This is what makes a restart safe: without it, every process start replays the slot.
    expect(isFinanceCycleSlotDue(DAY_SLOT, mondayAfternoon, { day: "2026-09-21" })).toBe(false);
  });

  it("is due again on the next market date", () => {
    const tuesday = { ...mondayAfternoon, date: "2026-09-22", weekday: "Tue" };
    expect(isFinanceCycleSlotDue(DAY_SLOT, tuesday, { day: "2026-09-21" })).toBe(true);
  });

  it("keeps the night slot due after only the day slot has fired", () => {
    const late = { ...mondayAfternoon, minutes: 17 * 60 + 30 };
    // Per-mode keying: recording `day` must not consume `night`.
    expect(isFinanceCycleSlotDue(NIGHT_SLOT, late, { day: "2026-09-21" })).toBe(true);
    expect(
      isFinanceCycleSlotDue(NIGHT_SLOT, late, { day: "2026-09-21", night: "2026-09-21" }),
    ).toBe(false);
  });

  it("fires at most once per market date when swept across a whole day", () => {
    const lastFired: Record<string, string> = {};
    let fires = 0;
    for (let minutes = 0; minutes < 24 * 60; minutes += 1) {
      const clock = { date: "2026-09-21", weekday: "Mon", minutes };
      if (!isFinanceCycleSlotDue(DAY_SLOT, clock, lastFired)) {
        continue;
      }
      lastFired[DAY_SLOT.mode] = clock.date;
      fires += 1;
    }
    expect(fires).toBe(1);
  });
});

describe("universeSnapshotSessionIsCurrent", () => {
  const nowAfterClose = "2026-11-19T21:00:00.000Z";
  const nowIntraday = "2026-11-19T15:00:00.000Z";

  it("accepts a snapshot whose session matches the latest completed session after close", () => {
    expect(universeSnapshotSessionIsCurrent("2026-11-19", nowAfterClose)).toBe(true);
  });

  it("treats an intraday snapshot of the prior session as current until the next close", () => {
    // At 10:00 ET the previous weekday session (11-18) is the latest completed one.
    expect(universeSnapshotSessionIsCurrent("2026-11-18", nowIntraday)).toBe(true);
    expect(universeSnapshotSessionIsCurrent("2026-11-19", nowIntraday)).toBe(false);
  });

  it("flags a snapshot whose session has fallen behind", () => {
    expect(universeSnapshotSessionIsCurrent("2026-11-17", nowAfterClose)).toBe(false);
  });

  it("rejects missing or malformed session dates", () => {
    expect(universeSnapshotSessionIsCurrent(undefined, nowAfterClose)).toBe(false);
    expect(universeSnapshotSessionIsCurrent("garbage", nowAfterClose)).toBe(false);
    expect(universeSnapshotSessionIsCurrent("2026-11-19T00:00:00Z", nowAfterClose)).toBe(false);
  });

  it("keeps a Friday snapshot current across the weekend", () => {
    const fridayClose = "2026-11-20T21:00:00.000Z";
    const saturday = "2026-11-21T15:00:00.000Z";
    expect(universeSnapshotSessionIsCurrent("2026-11-20", saturday)).toBe(true);
    expect(universeSnapshotSessionIsCurrent("2026-11-20", fridayClose)).toBe(true);
  });
});

describe("financeUsEquityMarketPhase (23/5 diagnostic)", () => {
  const phase = (iso: string) => financeUsEquityMarketPhase(new Date(iso));

  it("keeps the regular session and the two resident slots unchanged", () => {
    expect(phase("2026-12-28T15:00:00.000Z")).toBe("regular_session"); // Mon 10:00 ET
    expect(phase("2026-12-28T22:30:00.000Z")).toBe("global_afterhours"); // Mon 17:30 ET
    expect(phase("2026-12-28T13:00:00.000Z")).toBe("global_premarket"); // Mon 08:00 ET
  });

  it("names the daily 20:00-21:00 ET pause and the 21:00 ET overnight open", () => {
    expect(phase("2026-12-29T01:30:00.000Z")).toBe("maintenance_pause"); // Mon 20:30 ET
    expect(phase("2026-12-29T02:00:00.000Z")).toBe("global_overnight"); // Mon 21:00 ET
    expect(phase("2026-12-29T03:00:00.000Z")).toBe("global_overnight"); // Mon 22:00 ET
    expect(phase("2026-12-29T07:00:00.000Z")).toBe("global_overnight"); // Tue 02:00 ET
  });

  it("opens the trading week Sunday 21:00 ET and closes Friday 20:00 ET", () => {
    expect(phase("2026-12-28T01:30:00.000Z")).toBe("maintenance_pause"); // Sun 20:30 ET daily pause before weekly open
    expect(phase("2026-12-28T02:30:00.000Z")).toBe("global_overnight"); // Sun 21:30 ET
    expect(phase("2026-12-26T15:00:00.000Z")).toBe("closed"); // Sat 10:00 ET
    expect(phase("2026-12-26T03:00:00.000Z")).toBe("closed"); // Fri 22:00 ET
  });

  it("honours exchange holidays by day while opening Mon-Thu holiday evenings", () => {
    expect(phase("2026-12-25T15:00:00.000Z")).toBe("closed"); // Fri Christmas 10:00 ET
    expect(phase("2026-11-26T15:00:00.000Z")).toBe("closed"); // Thu Thanksgiving 10:00 ET
    expect(phase("2026-11-27T03:00:00.000Z")).toBe("global_overnight"); // Thu Thanksgiving 22:00 ET
    expect(phase("2026-11-27T15:00:00.000Z")).toBe("regular_session"); // Fri 10:00 ET
    expect(phase("2026-11-27T18:00:00.000Z")).toBe("global_afterhours"); // Fri 13:00 ET early close
  });

  it("does not open the evening before a verified exchange holiday", () => {
    // Nasdaq FAQ: a Mon-Thu holiday opens at 21:00 ET on the holiday evening, so the
    // preceding evening has no session because its trade date is the holiday itself.
    expect(phase("2028-07-04T00:30:00.000Z")).toBe("closed"); // Mon 2028-07-03 20:30 ET (no open tonight)
    expect(phase("2028-07-04T01:00:00.000Z")).toBe("closed"); // Mon 2028-07-03 21:00 ET (Tue 07-04 holiday)
    expect(phase("2028-07-04T14:00:00.000Z")).toBe("closed"); // Tue 2028-07-04 10:00 ET
    expect(phase("2028-07-05T01:00:00.000Z")).toBe("global_overnight"); // Tue 07-04 21:00 ET opens
    expect(phase("2028-07-05T06:00:00.000Z")).toBe("global_overnight"); // Wed 07-05 02:00 ET
    expect(phase("2026-12-25T02:00:00.000Z")).toBe("closed"); // Thu 12-24 21:00 ET (Fri Christmas)
    expect(phase("2026-12-25T07:00:00.000Z")).toBe("closed"); // Fri Christmas 02:00 ET
    expect(phase("2027-01-19T01:30:00.000Z")).toBe("maintenance_pause"); // Mon MLK 20:30 ET daily pause before open
    expect(phase("2027-01-19T02:00:00.000Z")).toBe("global_overnight"); // Mon MLK 21:00 ET opens
    expect(phase("2027-01-19T07:00:00.000Z")).toBe("global_overnight"); // Tue after MLK 02:00 ET
  });
});

describe("23/5 trade-date attribution, phase gate and slot dedup", () => {
  it("attributes 21:00-00:00 ET global-session activity to the next calendar day", () => {
    expect(financeUsEquityTradeDate(new Date("2026-12-28T02:00:00.000Z"))).toBe("2026-12-28"); // Sun 21:00 ET
    expect(financeUsEquityTradeDate(new Date("2026-12-29T04:59:00.000Z"))).toBe("2026-12-29"); // Mon 23:59 ET
    expect(financeUsEquityTradeDate(new Date("2026-12-29T05:00:00.000Z"))).toBe("2026-12-29"); // Tue 00:00 ET
    expect(financeUsEquityTradeDate(new Date("2026-12-29T07:00:00.000Z"))).toBe("2026-12-29"); // Tue 02:00 ET
    expect(financeUsEquityTradeDate(new Date("2026-11-27T03:00:00.000Z"))).toBe("2026-11-27"); // Thu Thanksgiving 22:00 ET
  });

  it("keeps the ET calendar date for maintenance pause, regular session and closed phases", () => {
    expect(financeUsEquityTradeDate(new Date("2026-12-29T01:30:00.000Z"))).toBe("2026-12-28"); // Mon 20:30 ET
    expect(financeUsEquityTradeDate(new Date("2026-12-28T15:00:00.000Z"))).toBe("2026-12-28"); // Mon 10:00 ET
    expect(financeUsEquityTradeDate(new Date("2026-12-28T22:30:00.000Z"))).toBe("2026-12-28"); // Mon 17:30 ET
    expect(financeUsEquityTradeDate(new Date("2026-12-26T03:00:00.000Z"))).toBe("2026-12-25"); // Fri 22:00 ET closed
  });

  it("permits 23/5 new-risk phases and refuses only the pause and closure", () => {
    expect(financeUsEquityNewRiskPhaseIssue("regular_session")).toBeNull();
    expect(financeUsEquityNewRiskPhaseIssue("global_afterhours")).toBeNull();
    expect(financeUsEquityNewRiskPhaseIssue("global_overnight")).toBeNull();
    expect(financeUsEquityNewRiskPhaseIssue("global_premarket")).toBeNull();
    expect(financeUsEquityNewRiskPhaseIssue("maintenance_pause")).toBe("maintenance_pause");
    expect(financeUsEquityNewRiskPhaseIssue("closed")).toBe("closed");
  });

  it("attributes 21:00-00:00 ET to the next trade date in diagnostics", () => {
    const mondayOvernight: Parameters<typeof isFinanceCycleSlotDue>[1] = {
      date: "2026-12-28",
      weekday: "Mon",
      minutes: 21 * 60,
    };
    expect(financeUsEquityPhaseOfClock(mondayOvernight)).toBe("global_overnight");
    expect(financeUsEquityTradeDateOfClock(mondayOvernight)).toBe("2026-12-29");
    // Dedup stays on the ET calendar date: writing a next-day key into lastFired would
    // let a 21:00-00:00 ET late recovery re-fire the same slot repeatedly on the same night.
    expect(
      isFinanceCycleSlotDue(
        DAY_SLOT,
        { ...mondayOvernight, minutes: 21 * 60 + 30 },
        { day: "2026-12-28" },
      ),
    ).toBe(false);
  });

  describe("23/5 live slots (paper stays RTH-only)", () => {
    it("keeps paper on the two regular-session slots and enables 23/5 only on live", () => {
      expect(financeCycleSlotsForVenue("moomoo:paper")).toBe(DEFAULT_FINANCE_CYCLE_SLOTS);
      expect(financeCycleSlotsForVenue("alpaca:paper")).toBe(DEFAULT_FINANCE_CYCLE_SLOTS);
      expect(financeCycleSlotsForVenue("moomoo:live")).toBe(FINANCE_235_LIVE_CYCLE_SLOTS);
      expect(financeCycleSlotsForVenue("moomoo")).toBe(FINANCE_235_LIVE_CYCLE_SLOTS);
      expect(new Set(FINANCE_235_LIVE_CYCLE_SLOTS.map(financeCycleSlotKey)).size).toBe(
        FINANCE_235_LIVE_CYCLE_SLOTS.length,
      );
    });

    it("fires in every 23/5 phase and never in the 20:00-21:00 pause or weekend closure", () => {
      const cases = [
        { at: "2026-12-28T03:00:00Z", id: "overnight_early" }, // Sun 22:00 ET (week opens)
        { at: "2026-12-29T07:00:00Z", id: "overnight_late" }, // Mon 02:00 ET
        { at: "2026-12-29T12:00:00Z", id: "premarket" }, // Mon 07:00 ET
        { at: "2026-12-29T15:00:00Z", id: "day" }, // Mon 10:00 ET
        { at: "2026-12-29T22:30:00Z", id: "night" }, // Mon 17:30 ET
        { at: "2026-12-29T23:30:00Z", id: "afterhours" }, // Mon 18:30 ET
        { at: "2026-12-30T03:00:00Z", id: "overnight_early" }, // Mon 22:00 ET
      ];
      for (const { at, id } of cases) {
        const clock = financeEtClock(new Date(at));
        // A late start can owe earlier slots in the same phase (e.g. 17:30 night + 18:30
        // afterhours at 18:30 ET); each named slot must be due, never in pause/closure.
        expect(
          FINANCE_235_LIVE_CYCLE_SLOTS.filter((slot) => isFinanceCycleSlotDue(slot, clock, {})).map(
            financeCycleSlotKey,
          ),
          `at=${at}`,
        ).toContain(id);
      }
      // Mon 20:30 ET pause and Fri 22:00 ET / Sat 10:00 ET closure admit no slot.
      for (const at of ["2026-12-29T01:30:00Z", "2026-12-26T03:00:00Z", "2026-12-27T15:00:00Z"]) {
        const clock = financeEtClock(new Date(at));
        expect(
          FINANCE_235_LIVE_CYCLE_SLOTS.filter((slot) => isFinanceCycleSlotDue(slot, clock, {})),
          `at=${at}`,
        ).toEqual([]);
      }
    });

    it("dedups each live slot independently by ET calendar date", () => {
      const clock = financeEtClock(new Date("2026-12-30T03:00:00Z")); // Tue 22:00 ET
      const afterFirst = FINANCE_235_LIVE_CYCLE_SLOTS.filter((slot) =>
        isFinanceCycleSlotDue(slot, clock, { overnight_early: clock.date }),
      ).map(financeCycleSlotKey);
      expect(afterFirst).toEqual([]);
      const overnightSlot = FINANCE_235_LIVE_CYCLE_SLOTS.find(
        (slot) => financeCycleSlotKey(slot) === "overnight_early",
      ) as FinanceCycleSlot;
      expect(isFinanceCycleSlotDue(overnightSlot, clock, { day: clock.date })).toBe(true);
    });
  });
});
