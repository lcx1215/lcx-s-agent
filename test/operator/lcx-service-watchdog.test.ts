import { describe, expect, it } from "vitest";
import { decideWatchdogAction } from "../../scripts/operator/lcx-service-watchdog.js";

describe("decideWatchdogAction", () => {
  const base = { pidAlive: true, portHolderPid: null, lastRelaunchAt: null, now: 1_000_000 };

  it("does nothing while the recorded process is alive", () => {
    expect(decideWatchdogAction(base)).toBe("ok");
  });

  it("relaunches when the process is dead and nothing holds the port", () => {
    expect(decideWatchdogAction({ ...base, pidAlive: false })).toBe("relaunch");
  });

  it("adopts a live port holder instead of spawning a colliding second copy", () => {
    // The stale pid file plus a live listener is the EADDRINUSE crash-loop shape; the
    // watchdog must take over the recorded pid, not fight for the port.
    expect(decideWatchdogAction({ ...base, pidAlive: false, portHolderPid: 4242 })).toBe("adopt");
  });

  it("backs off inside the relaunch window so a crash-looping service is not hammered", () => {
    expect(
      decideWatchdogAction({
        ...base,
        pidAlive: false,
        lastRelaunchAt: 1_000_000 - 60_000,
        now: 1_000_000,
        backoffMs: 5 * 60 * 1000,
      }),
    ).toBe("backoff");
  });

  it("relaunches again once the backoff window has passed", () => {
    expect(
      decideWatchdogAction({
        ...base,
        pidAlive: false,
        lastRelaunchAt: 1_000_000 - 6 * 60 * 1000,
        now: 1_000_000,
        backoffMs: 5 * 60 * 1000,
      }),
    ).toBe("relaunch");
  });

  it("treats a live port holder as more urgent than the backoff window", () => {
    // Adoption is bookkeeping, not a spawn: it stays safe even inside the backoff.
    expect(
      decideWatchdogAction({
        ...base,
        pidAlive: false,
        portHolderPid: 77,
        lastRelaunchAt: 1_000_000 - 60_000,
        now: 1_000_000,
      }),
    ).toBe("adopt");
  });
});
