import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { parseFinanceDailyDecisionRun } from "./finance-daily-decision-record.js";
import {
  claimDueFinanceSchedulerWakes,
  commitFinanceSchedulerDatabaseState,
  completeFinanceSchedulerWake,
  FINANCE_SCHEDULER_DATABASE,
  readFinanceSchedulerDatabaseResearchRuns,
  readFinanceSchedulerWakes,
  requestFinanceSchedulerWake,
} from "./finance-scheduler-ledger.js";

let directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-run-history-"));
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

it("reads bounded day/night history in original sequence order and exposes older runs", () => {
  const absent = path.join(directory, "absent");
  expect(readFinanceSchedulerDatabaseResearchRuns(absent)).toEqual({
    runs: [],
    olderRunsMayExist: false,
  });
  expect(fs.existsSync(absent)).toBe(false);
  expect(() => readFinanceSchedulerDatabaseResearchRuns(absent, 33)).toThrow("history limit");
  const originals = Array.from({ length: 34 }, (_, index) => ({
    runId: `run-${index}`,
    mode: index % 2 === 0 ? "day" : "night",
    // Sequence, rather than completion time or mode, determines continuation search order.
    completedAt: new Date(Date.UTC(2026, 8, 22, 12, 34 - index)).toISOString(),
  }));
  commitFinanceSchedulerDatabaseState(directory, "{}", originals);
  const page = readFinanceSchedulerDatabaseResearchRuns(directory);
  expect(page.olderRunsMayExist).toBe(true);
  expect(page.runs.map((entry) => entry.run)).toEqual(originals.toReversed().slice(0, 16));
  expect(page.runs[0].ref).toBe(
    createHash("sha256").update(JSON.stringify(originals[33])).digest("hex"),
  );
  const maximumPage = readFinanceSchedulerDatabaseResearchRuns(directory, 32);
  expect(maximumPage.runs).toHaveLength(32);
  expect(maximumPage.olderRunsMayExist).toBe(true);
});

it("verifies state, returned rows and the extra sentinel instead of hiding corrupt history", () => {
  commitFinanceSchedulerDatabaseState(directory, "{}", [
    { runId: "older", mode: "day" },
    { runId: "latest", mode: "night" },
  ]);
  expect(readFinanceSchedulerDatabaseResearchRuns(directory, 2).olderRunsMayExist).toBe(false);
  const { DatabaseSync } = requireNodeSqlite();
  const filename = path.join(directory, FINANCE_SCHEDULER_DATABASE);
  const mutate = (sql: string) => {
    const db = new DatabaseSync(filename);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  };
  mutate("UPDATE scheduler_runs SET digest='corrupt' WHERE sequence=1");
  // The older row is only the sentinel here, but still must be verified.
  expect(() => readFinanceSchedulerDatabaseResearchRuns(directory, 1)).toThrow("corrupt");
  const olderBody = JSON.stringify({ runId: "older", mode: "day" });
  const digest = createHash("sha256").update(olderBody).digest("hex");
  const db = new DatabaseSync(filename);
  try {
    db.prepare("UPDATE scheduler_runs SET digest=? WHERE sequence=1").run(digest);
  } finally {
    db.close();
  }
  mutate("UPDATE scheduler_runs SET body='{}' WHERE sequence=2");
  expect(() => readFinanceSchedulerDatabaseResearchRuns(directory, 1)).toThrow("corrupt");
  const repair = new DatabaseSync(filename);
  try {
    repair
      .prepare("UPDATE scheduler_runs SET body=? WHERE sequence=2")
      .run(JSON.stringify({ runId: "latest", mode: "night" }));
  } finally {
    repair.close();
  }
  mutate("UPDATE scheduler_states SET digest='corrupt'");
  expect(() => readFinanceSchedulerDatabaseResearchRuns(directory, 1)).toThrow("corrupt");
});

it("retains an idempotent agent wake until it is due and claimed", () => {
  const requestedAt = "2026-11-02T12:00:00.000Z";
  const wake = requestFinanceSchedulerWake(directory, {
    mode: "maintenance",
    reason: "refresh marks before the close",
    dueAt: "2026-11-02T19:45:00.000Z",
    wakeId: "wake:close-marks",
    requestedAt,
  });
  expect(wake).toMatchObject({
    wakeId: "wake:close-marks",
    mode: "maintenance",
    dueAt: "2026-11-02T19:45:00.000Z",
    attempts: 0,
    completedAt: null,
  });
  // Repeating the same request is a no-op, not a second wake.
  expect(
    requestFinanceSchedulerWake(directory, {
      mode: "maintenance",
      reason: "refresh marks before the close",
      dueAt: "2026-11-02T19:45:00.000Z",
      wakeId: "wake:close-marks",
      requestedAt,
    }).wakeId,
  ).toBe("wake:close-marks");
  expect(() =>
    requestFinanceSchedulerWake(directory, {
      mode: "day",
      reason: "different work under the same id",
      wakeId: "wake:close-marks",
      requestedAt,
    }),
  ).toThrow("identity conflict");
  expect(claimDueFinanceSchedulerWakes(directory, { now: "2026-11-02T19:00:00.000Z" })).toEqual([]);
  const claimed = claimDueFinanceSchedulerWakes(directory, { now: "2026-11-02T19:46:00.000Z" });
  expect(claimed.map((entry) => entry.wakeId)).toEqual(["wake:close-marks"]);
  // A live claim is not reclaimed inside the stale window.
  expect(claimDueFinanceSchedulerWakes(directory, { now: "2026-11-02T19:50:00.000Z" })).toEqual([]);
  expect(readFinanceSchedulerWakes(directory)[0]).toMatchObject({
    wakeId: "wake:close-marks",
    claimedAt: "2026-11-02T19:46:00.000Z",
    completedAt: null,
  });
});

it("claims only requested wake modes so a phase gate cannot defer maintenance wakes", () => {
  const now = "2026-12-27T16:00:00.000Z"; // Sunday, market closed
  requestFinanceSchedulerWake(directory, {
    mode: "day",
    reason: "new risk cycle",
    dueAt: now,
    wakeId: "wake:day",
    requestedAt: now,
  });
  requestFinanceSchedulerWake(directory, {
    mode: "maintenance",
    reason: "book observation",
    dueAt: now,
    wakeId: "wake:maintenance",
    requestedAt: now,
  });
  expect(
    claimDueFinanceSchedulerWakes(directory, { now, modes: ["maintenance"] }).map((w) => w.wakeId),
  ).toEqual(["wake:maintenance"]);
  expect(readFinanceSchedulerWakes(directory).map((w) => [w.wakeId, w.claimedAt])).toEqual([
    ["wake:day", null],
    ["wake:maintenance", now],
  ]);
  expect(() =>
    claimDueFinanceSchedulerWakes(directory, { now, modes: ["bogus" as "day"] }),
  ).toThrow("unsupported");
});

it("completes a wake once and defers a failed wake without spinning", () => {
  const now = "2026-11-03T14:00:00.000Z";
  requestFinanceSchedulerWake(directory, {
    mode: "night",
    reason: "review the close",
    dueAt: now,
    wakeId: "wake:night-review",
    requestedAt: now,
  });
  claimDueFinanceSchedulerWakes(directory, { now });
  const firstFailure = completeFinanceSchedulerWake(directory, {
    wakeId: "wake:night-review",
    ok: false,
    detail: "research unavailable",
    now,
  });
  expect(firstFailure).toMatchObject({
    attempts: 1,
    completedAt: null,
    outcome: JSON.stringify({ ok: false, detail: "research unavailable", at: now }),
  });
  expect(Date.parse(firstFailure.dueAt)).toBe(Date.parse(now) + 30 * 60 * 1_000);
  expect(claimDueFinanceSchedulerWakes(directory, { now: "2026-11-03T14:20:00.000Z" })).toEqual([]);
  const retried = claimDueFinanceSchedulerWakes(directory, { now: "2026-11-03T14:31:00.000Z" });
  expect(retried.map((entry) => entry.wakeId)).toEqual(["wake:night-review"]);
  const secondFailure = completeFinanceSchedulerWake(directory, {
    wakeId: "wake:night-review",
    ok: false,
    now: "2026-11-03T14:31:00.000Z",
  });
  expect(secondFailure.attempts).toBe(2);
  expect(secondFailure.completedAt).toBeNull();
  const terminal = completeFinanceSchedulerWake(directory, {
    wakeId: "wake:night-review",
    ok: false,
    now: "2026-11-03T15:00:00.000Z",
  });
  expect(terminal).toMatchObject({ attempts: 3, completedAt: "2026-11-03T15:00:00.000Z" });
  // Already terminal: a duplicate completion does not re-run or rewrite it.
  expect(
    completeFinanceSchedulerWake(directory, {
      wakeId: "wake:night-review",
      ok: true,
      now: "2026-11-03T15:05:00.000Z",
    }).completedAt,
  ).toBe("2026-11-03T15:00:00.000Z");
});

it("bounds the pending wake queue", () => {
  for (let index = 0; index < 16; index += 1) {
    requestFinanceSchedulerWake(directory, {
      mode: "maintenance",
      reason: `pending ${index}`,
      wakeId: `wake:pending-${index}`,
      requestedAt: "2026-11-02T12:00:00.000Z",
      dueAt: "2026-11-09T12:00:00.000Z",
    });
  }
  expect(() =>
    requestFinanceSchedulerWake(directory, {
      mode: "maintenance",
      reason: "one too many",
      wakeId: "wake:pending-16",
      requestedAt: "2026-11-02T12:00:00.000Z",
      dueAt: "2026-11-09T12:00:00.000Z",
    }),
  ).toThrow("wake queue is full");
});

it("bounds wake horizon and reason", () => {
  expect(() =>
    requestFinanceSchedulerWake(directory, {
      mode: "day",
      reason: "x".repeat(501),
      requestedAt: "2026-11-02T12:00:00.000Z",
    }),
  ).toThrow("1-500 characters");
  expect(() =>
    requestFinanceSchedulerWake(directory, {
      mode: "day",
      reason: "too far out",
      dueAt: "2026-11-10T12:00:00.000Z",
      requestedAt: "2026-11-02T12:00:00.000Z",
    }),
  ).toThrow("7-day horizon");
  expect(() =>
    requestFinanceSchedulerWake(directory, {
      mode: "intraday" as never,
      reason: "unsupported mode",
    }),
  ).toThrow("supported mode");
});

it("reads a moomoo day decision report instead of only accepting the alpaca venue literal", () => {
  const firedAt = "2026-11-16T14:30:00.000Z";
  const report = {
    mode: "day",
    asOf: firedAt,
    positionBook: { source: "controller_account", accountId: "2942168" },
    ruleIds: ["trend_risk_normalised_v1"],
    tradeDecisionReview: {
      status: "completed",
      candidateInputs: [
        {
          candidateId: "candidate-1",
          instrument: "SPY",
          side: "buy",
          targetWeight: 0.04,
          currentWeight: 0,
          notional: 38000,
        },
      ],
      decisions: [],
    },
    placed: [],
    refusals: [],
  };
  const parsed = parseFinanceDailyDecisionRun({
    runId: "moomoo-day",
    mode: "day",
    firedAt,
    completedAt: "2026-11-16T14:35:00.000Z",
    outputTruncated: false,
    stdout: JSON.stringify(report),
    execution: { placementEnabled: true, venue: "moomoo:paper" },
  });
  expect(parsed?.report.positionBook.accountId).toBe("2942168");
});
