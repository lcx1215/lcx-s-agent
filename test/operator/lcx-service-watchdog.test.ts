import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  decideWatchdogAction,
  describeLaunchFailure,
  isLaunchctlTimeout,
  launchdDomainTarget,
  launchdRestartArgs,
  readLogTail,
} from "../../scripts/operator/lcx-service-watchdog.js";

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

  it("does not judge a booting process hung, even with no liveness evidence", () => {
    // Verified 2026-10-24: the deploy-restarted scheduler was killed 11s after boot
    // because its predecessor had deleted progress.json and cold tsx imports had not
    // finished, and the relaunch path could not revive it. A freshly born process
    // must get its boot grace before any hung verdict.
    expect(
      decideWatchdogAction({
        ...base,
        stalled: true,
        processBornAtMs: 1_000_000 - 11_000,
        bootGraceMs: 3 * 60 * 1000,
      }),
    ).toBe("ok");
  });

  it("still judges a process hung once the boot grace has passed", () => {
    expect(
      decideWatchdogAction({
        ...base,
        stalled: true,
        processBornAtMs: 1_000_000 - 4 * 60 * 1000,
        bootGraceMs: 3 * 60 * 1000,
      }),
    ).toBe("restart");
  });

  it("judges a process hung with no birth evidence, as before", () => {
    expect(decideWatchdogAction({ ...base, stalled: true })).toBe("restart");
  });
});

describe("describeLaunchFailure", () => {
  it("reports a launch that survived the observation window as taken", () => {
    expect(describeLaunchFailure({ pid: 1234 })).toBeNull();
  });

  it("names the spawn error when the program could not be executed", () => {
    expect(describeLaunchFailure({ pid: -1, spawnError: "Error: spawn EACCES" })).toContain(
      "spawn EACCES",
    );
  });

  it("names the exit code and the service's own last words", () => {
    // The failure mode this exists for: pid exists, child died at once, stderr used to
    // be discarded, so the log said "relaunched" while the service stayed down.
    const failure = describeLaunchFailure({
      pid: 98331,
      exitedEarly: { code: 126, signal: null },
      stderrTail: "/bin/sh: tsx: Operation not permitted",
    });
    expect(failure).toContain("code 126");
    expect(failure).toContain("Operation not permitted");
  });

  it("distinguishes a signal death", () => {
    expect(
      describeLaunchFailure({ pid: 7, exitedEarly: { code: null, signal: "SIGKILL" } }),
    ).toContain("signal SIGKILL");
  });
});

describe("isLaunchctlTimeout", () => {
  it("recognises our own wait expiring while launchd starts the job", () => {
    // Verified 2026-10-26: `kickstart` blocks until the job runs, so a cold tsx boot
    // outlived the 5s wait twice and both were reported as "launch did not take" even
    // though the scheduler came up healthy and recorded the deployed commit.
    const timeout: NodeJS.ErrnoException & { killed?: boolean } = new Error(
      "spawnSync /bin/launchctl ETIMEDOUT",
    );
    timeout.code = "ETIMEDOUT";
    timeout.killed = true;
    expect(isLaunchctlTimeout(timeout)).toBe(true);
    expect(isLaunchctlTimeout(Object.assign(new Error("killed"), { killed: true }))).toBe(true);
  });

  it("keeps a real launch failure reportable", () => {
    // A missing launchctl or an unknown label must still fail the deploy, not be
    // excused as a timeout that the identity wait will paper over.
    const missing: NodeJS.ErrnoException = new Error("spawn /bin/launchctl ENOENT");
    missing.code = "ENOENT";
    expect(isLaunchctlTimeout(missing)).toBe(false);
    expect(
      isLaunchctlTimeout(Object.assign(new Error("Could not find service"), { status: 113 })),
    ).toBe(false);
    expect(isLaunchctlTimeout("ETIMEDOUT")).toBe(false);
  });
});

describe("launchdDomainTarget", () => {
  it("addresses the label in the current user's login session", () => {
    // The restart must go to the same domain the plists were bootstrapped into;
    // a wrong domain turns "restart" into a silent no-op.
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    expect(launchdDomainTarget("ai.lcx.finance.scheduler")).toBe(
      `gui/${uid}/ai.lcx.finance.scheduler`,
    );
  });
});

describe("launchdRestartArgs", () => {
  const label = "ai.lcx.finance.scheduler";
  const target = launchdDomainTarget(label);

  it("uses the plain form for a service that has liveness evidence", () => {
    // The forced form starts a replacement while the old process may still hold the
    // scheduler lock; an evidenced process must get the plain, non-destructive form.
    expect(launchdRestartArgs(label, true)).toEqual(["kickstart", target]);
  });

  it("forces the replacement when launchd runs a job with no liveness evidence", () => {
    // Verified 2026-10-24: a hung scheduler kept launchd reporting "running" while
    // plain kickstart was a no-op, leaving the book stopped for an hour.
    expect(launchdRestartArgs(label, false)).toEqual(["kickstart", "-k", target]);
  });
});

describe("readLogTail", () => {
  it("returns the last non-empty lines instead of the whole log", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-log-tail-"));
    const file = path.join(directory, "service.err.log");
    try {
      fs.writeFileSync(file, ["one", "", "two", "three", ""].join("\n"));
      expect(readLogTail(file, 2)).toBe("two | three");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("returns nothing for a missing or empty log", () => {
    expect(readLogTail(undefined)).toBeUndefined();
    expect(readLogTail("/nonexistent/lcx.log")).toBeUndefined();
  });

  it("excludes lines another writer appended before this launch", () => {
    // The scheduler's error log is also fed by launchd's own failing exec attempts;
    // without the offset those foreign lines were reported as this child's last words.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-log-offset-"));
    const file = path.join(directory, "service.err.log");
    try {
      const foreign = "launchd: Operation not permitted\n";
      fs.writeFileSync(file, foreign);
      const offset = fs.statSync(file).size;
      fs.appendFileSync(file, "Error: finance scheduler lock exists\n");
      expect(readLogTail(file, 6, offset)).toBe("Error: finance scheduler lock exists");
      expect(readLogTail(file, 6, fs.statSync(file).size)).toBeUndefined();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
