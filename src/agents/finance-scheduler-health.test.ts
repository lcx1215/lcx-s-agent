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

  it("does not flag a weekend gap when Friday's session is the most recent success", () => {
    // 2026-12-05 is a Saturday; the most recent trading session is Friday 12-04.
    const status = evaluateFinanceSchedulerHealth({
      lastSucceeded: { day: "2026-12-04", night: "2026-12-04" },
      now: new Date("2026-12-05T18:00:00.000Z"),
    });
    expect(status.ok).toBe(true);
  });
});
