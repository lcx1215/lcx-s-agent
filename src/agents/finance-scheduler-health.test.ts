import { describe, expect, it } from "vitest";
import { evaluateFinanceSchedulerHealth } from "./finance-scheduler-health.js";

describe("evaluateFinanceSchedulerHealth", () => {
  it("is healthy the morning after yesterday's close, before today's attempt has run", () => {
    // 2026-12-02 is a Wednesday; its own session has not closed yet at 09:00 ET.
    const status = evaluateFinanceSchedulerHealth({
      lastSucceeded: { day: "2026-12-01", night: "2026-12-01" },
      now: new Date("2026-12-02T14:00:00.000Z"), // 09:00 ET
    });
    expect(status.ok).toBe(true);
    expect(status.expectedSessionDate).toBe("2026-12-01");
  });

  it("flags a mode that has not succeeded across more than one missed trading session", () => {
    const status = evaluateFinanceSchedulerHealth({
      lastSucceeded: { day: "2026-11-24", night: "2026-11-24" },
      now: new Date("2026-12-02T21:00:00.000Z"),
    });
    expect(status.ok).toBe(false);
    expect(status.modes.day.ok).toBe(false);
    expect(status.modes.day.missedTradingDays).toBeGreaterThan(1);
    expect(status.reason).toContain("day has not succeeded since 2026-11-24");
  });

  it("does not flag a single missed session as unhealthy (today's attempt still counts as due)", () => {
    // Expected session is 2026-12-02; the only missed session is 2026-12-02 itself.
    const status = evaluateFinanceSchedulerHealth({
      lastSucceeded: { day: "2026-12-01", night: "2026-12-01" },
      now: new Date("2026-12-02T21:00:00.000Z"),
    });
    expect(status.modes.day.missedTradingDays).toBe(1);
    expect(status.ok).toBe(true);
  });

  it("flags two consecutive missed sessions as unhealthy", () => {
    // Expected session is 2026-12-02; both 2026-12-01 and 2026-12-02 are missed.
    const status = evaluateFinanceSchedulerHealth({
      lastSucceeded: { day: "2026-11-30", night: "2026-11-30" },
      now: new Date("2026-12-02T21:00:00.000Z"),
    });
    expect(status.modes.day.missedTradingDays).toBe(2);
    expect(status.ok).toBe(false);
  });

  it("treats a mode that has never succeeded as maximally stale, not as healthy", () => {
    const status = evaluateFinanceSchedulerHealth({
      lastSucceeded: {},
      now: new Date("2026-12-02T21:00:00.000Z"),
    });
    expect(status.ok).toBe(false);
    expect(status.modes.day.lastSucceeded).toBeNull();
    expect(status.reason).toContain("never");
  });

  it("does not credit a holiday false-success as a successful trading session", () => {
    // 2026-12-25 is Christmas (NYSE closed); before the holiday-slot guard, both modes
    // recorded a "succeeded" attempt on that date while 12-24's day cycle timed out.
    const status = evaluateFinanceSchedulerHealth({
      lastSucceeded: { day: "2026-12-25", night: "2026-12-25" },
      now: new Date("2026-12-27T14:00:00.000Z"),
    });
    expect(status.ok).toBe(false);
    expect(status.modes.day.nonTradingSessionSuccess).toBe(true);
    expect(status.modes.day.lastSucceeded).toBe("2026-12-25");
    expect(status.modes.day.missedTradingDays).toBe(0);
    expect(status.reason).toContain("non-trading session 2026-12-25");
  });

  it("does not report false green when lastSucceeded is corrupted", () => {
    // A non-ISO string sorts after every ISO date, so tradingDaysBetween used to break
    // immediately with missedTradingDays=0 and report ok:true.
    const status = evaluateFinanceSchedulerHealth({
      lastSucceeded: { day: "junk", night: "2026-12-24" },
      now: new Date("2026-12-28T15:00:00.000Z"),
    });
    expect(status.ok).toBe(false);
    expect(status.modes.day.invalidLastSucceeded).toBe(true);
    expect(status.modes.day.nonTradingSessionSuccess).toBe(false);
    expect(status.modes.day.missedTradingDays).toBe(0);
    expect(status.modes.night.invalidLastSucceeded).toBe(false);
    expect(status.reason).toContain('invalid lastSucceeded "junk"');
  });

  it("does not flag a weekend gap when Friday's session is the most recent success", () => {
    // 2026-12-05 is a Saturday; the most recent trading session is Friday 12-04.
    const status = evaluateFinanceSchedulerHealth({
      lastSucceeded: { day: "2026-12-04", night: "2026-12-04" },
      now: new Date("2026-12-05T18:00:00.000Z"),
    });
    expect(status.ok).toBe(true);
  });
});
