import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { readFinanceDailyDecisionHistory } from "./finance-daily-decision-history.js";
import {
  commitFinanceSchedulerDatabaseState,
  FINANCE_SCHEDULER_DATABASE,
} from "./finance-scheduler-ledger.js";
let directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "daily-history-"));
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));
const asOf = "2026-09-21T19:30:00.000Z";
const cutoff = "2026-09-22T19:30:00.000Z";
function run(runId: string, accountId = "account", completedAt = "2026-09-21T19:31:00.000Z") {
  return {
    runId,
    mode: "day",
    firedAt: asOf,
    completedAt,
    outputTruncated: false,
    execution: { placementEnabled: true, venue: "alpaca" },
    stdout: JSON.stringify({
      mode: "day",
      asOf,
      positionBook: { source: "controller_account", accountId },
      ruleIds: ["daily-trend"],
      tradeDecisionReview: {
        status: "completed",
        candidateInputs: [
          {
            candidateId: "candidate",
            instrument: "SPY",
            side: "buy",
            targetWeight: 0.4,
            currentWeight: 0.1,
            notional: 1000,
          },
        ],
        decisions: [
          {
            candidateId: "candidate",
            decision: "approve",
            rationale: "Previous evidence supported the candidate.",
          },
        ],
      },
      placed: [{ instrument: "SPY", quantity: 2, notional: 500 }],
      refusals: ["SPY: remainder unfilled", "QQQ: unrelated"],
    }),
  };
}
function read() {
  return readFinanceDailyDecisionHistory({
    directory,
    accountId: "account",
    asOf: cutoff,
    instruments: ["SPY"],
  });
}
it("retains scoped prior intent and reported partial placement, excludes foreign/future/truncated runs", () => {
  commitFinanceSchedulerDatabaseState(directory, "{}", [
    run("accepted"),
    run("foreign", "other"),
    run("future", "account", cutoff),
    { ...run("truncated"), outputTruncated: true },
  ]);
  expect(read()).toMatchObject({
    status: "observed",
    excludedRuns: 3,
    entries: [
      {
        runId: "accepted",
        decision: "approve",
        proposedNotional: 1000,
        reportedPlacement: { quantity: 2, notional: 500 },
        refusals: ["SPY: remainder unfilled"],
      },
    ],
  });
  expect(read().entries[0].sourceRef).toMatch(/^[a-f0-9]{64}$/);
});
it("bounds recent journal reads and output while exposing incomplete coverage", () => {
  commitFinanceSchedulerDatabaseState(
    directory,
    "{}",
    Array.from({ length: 30 }, (_, i) => run(`run-${i}`)),
  );
  expect(read()).toMatchObject({
    status: "observed",
    scannedRuns: 24,
    earlierHistoryMayBeOmitted: true,
    omittedCandidates: 16,
  });
  expect(read().entries).toHaveLength(8);
  expect(read().entries[0].runId).toBe("run-29");
});
it("returns unavailable on corruption, never partial trustworthy history", () => {
  commitFinanceSchedulerDatabaseState(directory, "{}", [run("accepted")]);
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(path.join(directory, FINANCE_SCHEDULER_DATABASE));
  db.exec("UPDATE scheduler_runs SET body='{}'");
  db.close();
  expect(read()).toMatchObject({
    status: "unavailable",
    reason: "scheduler_history_unverified",
    entries: [],
  });
});
