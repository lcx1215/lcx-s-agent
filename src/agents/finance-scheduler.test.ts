import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("./finance-scheduler-process.js", () => ({
  DEFAULT_FINANCE_CYCLE_TIMEOUT_MS: 900000,
  runFinanceCycleProcess: mocks.run,
}));
vi.mock("../config/config.js", () => ({
  // The scheduler graph reaches config for its state dir as well; a mock without it
  // fails the whole file at import time, which is how this suite silently stopped
  // running ("no tests") while the rest of the repo stayed green (2026-10-24).
  STATE_DIR: path.join(os.tmpdir(), "lcx-vitest-scheduler-state"),
  loadConfig: () => {
    throw new Error("unexpected config read");
  },
}));
import {
  cycleOutputSucceeded,
  parseFinanceSchedulerArgs,
  financeDayRetryEligibility,
  resolvePortfolioStrategyIds,
  runFinanceScheduler,
} from "../../scripts/operator/lcx-finance-scheduler.js";
import { enqueueFinanceIntent, readPendingFinanceIntent } from "./finance-intent-queue.js";
import { readFinancePaperPromotions } from "./finance-paper-promotion.js";
import { financePortfolioPlanSchema } from "./finance-portfolio-composition.js";
import {
  financeResearchPortfolioContextSchema,
  type FinanceResearchPortfolioContext,
} from "./finance-research-portfolio-plan.js";
import { readFinanceSchedulerState } from "./finance-scheduler-state.js";
import { financeResearchScoredPath } from "./finance-state-dir.js";
import {
  activateFinanceStrategyRule,
  declareFinanceStrategyRule,
  retireFinanceStrategyRule,
} from "./finance-strategy-rule-ledger.js";
let root: string;
/** Safely in the past relative to the suite's fake clock, so no future-observation guard fires. */
const PAST = "2026-09-17T00:00:00Z";
const AFTER = "2026-09-22T19:30:00Z";
const researchContext: FinanceResearchPortfolioContext = {
  accountId: "fixture-account",
  venue: "alpaca",
  validityMinutes: 60,
  conflictPolicy: "block",
  activeStrategyIds: ["fixture-strategy"],
  requiredInstruments: ["AAPL"],
};
function writeResearchContext(): string {
  const filename = path.join(root, "context.json");
  fs.writeFileSync(
    filename,
    JSON.stringify(financeResearchPortfolioContextSchema.parse(researchContext)),
  );
  return filename;
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "finance-scheduler-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-22T19:30:00Z"));
  mocks.run.mockReset().mockResolvedValue({
    exitCode: 0,
    signal: null,
    status: "succeeded",
    ok: true,
    stdout: '{"ok":true}',
    stderr: "",
    outputTruncated: false,
  });
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});
describe("durable scheduler claims on the unified lifecycle", () => {
  it("requires JSON success, not merely exit zero", async () => {
    expect(cycleOutputSucceeded('{"ok":true}')).toBe(true);
    for (const stdout of ['{"ok":false}', "{}", "not json"]) {
      expect(cycleOutputSucceeded(stdout)).toBe(false);
    }
    mocks.run.mockResolvedValue({
      exitCode: 0,
      status: "succeeded",
      ok: true,
      stdout: '{"ok":false}',
      stderr: "",
    });
    expect(await runFinanceScheduler(["--once", "day", "--dir", root])).toBe(1);
    const state = readFinanceSchedulerState(root);
    expect(state.lastFired.day).toBe("2026-09-22");
    expect(state.lastSucceeded.day).toBeUndefined();
    expect(state.lastStatus.day).toBe("failed");
    expect(await runFinanceScheduler(["--once", "day", "--dir", root])).toBe(1);
    expect(mocks.run).toHaveBeenCalledTimes(1);
  });
  it.each(["rejected", "candidate"])(
    "runs the rule lane without adopting unaccepted research %s",
    async (status) => {
      const contextPath = writeResearchContext();
      mocks.run
        .mockResolvedValueOnce({
          exitCode: 0,
          status: "succeeded",
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            status,
            portfolioPlanWritten: "wrong-plan.json",
            placed: [{}],
          }),
          stderr: "",
          outputTruncated: false,
        })
        .mockResolvedValueOnce({
          exitCode: 0,
          status: "succeeded",
          ok: true,
          stdout: JSON.stringify({ ok: true }),
          stderr: "",
          outputTruncated: false,
        });
      expect(
        await runFinanceScheduler([
          "--once",
          "day",
          "--dir",
          root,
          "--research-portfolio-context",
          contextPath,
          "--research-ask",
          "Review opportunities",
        ]),
      ).toBe(0);
      // Research preflight plus the deterministic rule lane. The unaccepted research
      // output is never adopted and no child carries a portfolio plan.
      expect(mocks.run).toHaveBeenCalledTimes(2);
      const ruleLaneArgs: readonly string[] = mocks.run.mock.calls[1][0].argv;
      expect(ruleLaneArgs).not.toContain("--maintenance-only");
      expect(ruleLaneArgs).not.toContain("--portfolio-plan");
      const state = readFinanceSchedulerState(root);
      expect(state.lastSucceeded.day).toBe("2026-09-22");
      expect(state.lastStatus.day).toBe("succeeded");
      expect(state.lastRun?.execution).toMatchObject({
        outcome: "preview_only",
        reportedPlacements: null,
      });
      expect(state.lastRun?.researchPlanRefresh).toMatchObject({ ok: false, planPath: null });
    },
  );
  it("runs the trading cycle after an accepted research plan", async () => {
    const contextPath = writeResearchContext();
    const planPath = path.join(root, "research-portfolio-plan-latest.json");
    const plan = financePortfolioPlanSchema.parse({
      asOf: "2026-09-22T19:30:00.000Z",
      validUntil: "2026-09-22T20:30:00.000Z",
      venue: "alpaca",
      accountId: "fixture-account",
      conflictPolicy: "block",
      allocations: [{ strategyId: "fixture-strategy", budgetFraction: 0.4 }],
      candidates: [],
    });
    const bytes = JSON.stringify(plan);
    fs.writeFileSync(planPath, bytes);
    const writeReceipt = {
      path: planPath,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      asOf: plan.asOf,
      accountId: plan.accountId,
      venue: plan.venue,
    };
    mocks.run.mockImplementationOnce(async ({ argv }: { argv: readonly string[] }) => {
      const handoffPath = argv[argv.indexOf("--controller-handoff") + 1];
      const handoffBytes = fs.readFileSync(handoffPath);
      const controllerHandoff = {
        ...JSON.parse(handoffBytes.toString("utf8")),
        producer: {
          path: handoffPath,
          sha256: createHash("sha256").update(handoffBytes).digest("hex"),
          bytes: handoffBytes.length,
        },
      };
      return {
        exitCode: 0,
        status: "succeeded",
        ok: true,
        stdout: JSON.stringify({
          status: "candidate",
          controllerHandoff,
          plan: { asOf: "2026-09-22T19:30:00.000Z" },
          gates: ["source", "committee", "quality", "module_execution"].map((id) => ({
            id,
            passed: true,
          })),
          portfolioPlanWritten: planPath,
          portfolioPlanWrite: writeReceipt,
        }),
        stderr: "",
        outputTruncated: false,
      };
    });
    expect(
      await runFinanceScheduler([
        "--once",
        "day",
        "--dir",
        root,
        "--research-portfolio-context",
        contextPath,
        "--research-ask",
        "Review opportunities",
      ]),
    ).toBe(0);
    expect(mocks.run).toHaveBeenCalledTimes(2);
    const researchArgs: readonly string[] = mocks.run.mock.calls[0][0].argv;
    const frozenContextPath = researchArgs[researchArgs.indexOf("--portfolio-context") + 1];
    expect(frozenContextPath).not.toBe(contextPath);
    expect(JSON.parse(fs.readFileSync(frozenContextPath, "utf8"))).toEqual({
      ...researchContext,
      allocationPolicy: "until_replaced_v1",
    });
    const executionArgs: readonly string[] = mocks.run.mock.calls[1][0].argv;
    expect(executionArgs).toContain(path.join(root, "research-portfolio-plan-latest.json"));
    expect(executionArgs[executionArgs.indexOf("--portfolio-plan-sha256") + 1]).toBe(
      writeReceipt.sha256,
    );
    expect(executionArgs[executionArgs.indexOf("--portfolio-plan-account") + 1]).toBe(
      plan.accountId,
    );
    expect(executionArgs[executionArgs.indexOf("--portfolio-plan-as-of") + 1]).toBe(plan.asOf);
    expect(readFinanceSchedulerState(root).lastSucceeded.day).toBe("2026-09-22");
  });
  it.each([
    { body: undefined, reason: "controller_evidence_read_failed" },
    { body: "{invalid", reason: "controller_evidence_invalid_scope" },
    {
      body: JSON.stringify({ ...researchContext, venue: "live" }),
      reason: "controller_evidence_invalid_scope",
    },
  ])(
    "refuses invalid research context before child dispatch: $reason $body",
    async ({ body, reason }) => {
      const contextPath = path.join(root, "context.json");
      if (body !== undefined) {
        fs.writeFileSync(contextPath, body);
      }
      expect(
        await runFinanceScheduler([
          "--once",
          "day",
          "--dir",
          root,
          "--research-portfolio-context",
          contextPath,
          "--research-ask",
          "Review opportunities",
        ]),
      ).toBe(1);
      // Invalid controller evidence is not a research verdict. A maintenance pass
      // would read the same evidence that just failed, so no child is dispatched.
      expect(mocks.run).not.toHaveBeenCalled();
      const state = readFinanceSchedulerState(root);
      expect(state.lastSucceeded.day).toBeUndefined();
      expect(state.lastRun?.execution).toMatchObject({ outcome: "not_run", blockReason: reason });
    },
  );
  it("preserves old interrupted claim without dispatch", async () => {
    fs.writeFileSync(
      path.join(root, "daily-cycle-2026-09-22-day.json"),
      JSON.stringify({ status: "started" }),
    );
    expect(await runFinanceScheduler(["--once", "day", "--dir", root])).toBe(1);
    expect(mocks.run).not.toHaveBeenCalled();
  });
  it("recovers a stale running attempt from an earlier day and runs today", async () => {
    // reconcileStaleSchedulerRunningState: a prior-ET-date "running" is a crash leftover. It is
    // marked interrupted (never replayed) and today's slot runs; an unresolved order from that
    // attempt is still held by the execution-safety journal, not by the scheduler.
    fs.writeFileSync(
      path.join(root, "daily-cycle-scheduler.json"),
      JSON.stringify({
        lastFired: { day: "2026-09-21" },
        lastStatus: { day: "running" },
        lastSucceeded: {},
      }),
    );
    expect(await runFinanceScheduler(["--once", "day", "--dir", root])).toBe(0);
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(readFinanceSchedulerState(root).lastFired.day).not.toBe("2026-09-21");
  });
  it("forwards explicit quote authorization through the unified argument parser and cycle", async () => {
    const flags = ["--execution-quote-feed", "sip", "--execution-max-age-ms", "1500"];
    expect(parseFinanceSchedulerArgs(["--loop", ...flags]).extraArgs).toEqual(flags);
    expect(await runFinanceScheduler(["--once", "day", "--dir", root, ...flags])).toBe(0);
    expect(mocks.run.mock.calls[0][0].argv).toEqual(
      expect.arrayContaining([...flags, "--dir", root]),
    );
    expect(() =>
      parseFinanceSchedulerArgs(["--loop", "--execution-quote-feed", "delayed"]),
    ).toThrow();
    expect(() => parseFinanceSchedulerArgs(["--loop", "--execution-max-age-ms", "0"])).toThrow();
  });
  it("uses --place as the only placement switch while retaining intraday scope and caps", () => {
    const boundedAlpacaPlacement = [
      "--place",
      "--venue",
      "alpaca",
      "--execution-policy",
      path.join(root, "policy.json"),
      "--execution-quote-feed",
      "iex",
      "--execution-max-age-ms",
      "30000",
      "--max-order-notional",
      "1000",
      "--max-instrument-notional",
      "5000",
      "--max-orders",
      "8",
    ];
    const withoutLegacySwitch = parseFinanceSchedulerArgs([
      "--loop",
      "--intraday-monitor",
      ...boundedAlpacaPlacement,
    ]);
    expect(withoutLegacySwitch.intraday).toMatchObject({
      place: true,
      placementRequested: true,
      placementEligibility: "eligibility_missing",
    });

    const withLegacySwitch = parseFinanceSchedulerArgs([
      "--loop",
      "--intraday-monitor",
      "--intraday-place",
      ...boundedAlpacaPlacement,
    ]);
    expect(withLegacySwitch.intraday).toMatchObject({
      place: true,
      placementRequested: true,
    });

    expect(() =>
      parseFinanceSchedulerArgs(["--loop", "--intraday-monitor", "--intraday-place"]),
    ).toThrow("--intraday-place requires the shared --place authorization");
    expect(parseFinanceSchedulerArgs(["--loop", "--intraday-monitor"]).intraday).toMatchObject({
      place: false,
      placementRequested: false,
    });
  });
  it("allows only one concurrent owner to dispatch", async () => {
    let release!: () => void;
    mocks.run.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              exitCode: 0,
              status: "succeeded",
              ok: true,
              stdout: '{"ok":true}',
              stderr: "",
            });
        }),
    );
    const first = runFinanceScheduler(["--once", "day", "--dir", root]);
    await expect(runFinanceScheduler(["--once", "day", "--dir", root])).rejects.toThrow(
      "lock exists",
    );
    // Startup work (progress heartbeat, catch-up brief) runs between the lock and the
    // cycle dispatch, so `release` exists only after the first owner actually dispatched.
    await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledOnce(), { timeout: 5_000 });
    release();
    expect(await first).toBe(0);
    expect(mocks.run).toHaveBeenCalledTimes(1);
  });
  it("dispatches directional tuning without promoting a paper execution gate", async () => {
    fs.writeFileSync(
      financeResearchScoredPath(root),
      Array.from({ length: 5 }, () => JSON.stringify({ conviction: 0.7, outcome: 1 })).join("\n") +
        "\n",
    );
    mocks.run.mockResolvedValue({
      exitCode: 0,
      signal: null,
      status: "succeeded",
      ok: true,
      stdout: JSON.stringify({
        ok: true,
        scoredFiled: { appended: 1, skipped: 0 },
        reflection: {},
        pending: [],
        declined: [],
        issues: [],
      }),
      stderr: "",
      outputTruncated: false,
    });

    expect(await runFinanceScheduler(["--once", "night", "--dir", root])).toBe(0);
    expect(readFinancePaperPromotions(root)).toHaveLength(0);
    expect(readFinanceSchedulerState(root).lastRun?.tuningLifecycle).toMatchObject({
      ok: true,
      status: "completed",
      result: {
        paperExecutionPromotion: {
          status: "blocked",
          reason: "directional_forecast_outcomes_are_not_net_trade_pnl",
        },
      },
    });
  });
});

describe("research ask file argument", () => {
  function scratch(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "lcx-ask-"));
  }

  it("reads the ask from a file and retains the path for detached respawn", () => {
    const dir = scratch();
    const askFile = path.join(dir, "ask.md");
    const contextFile = path.join(dir, "context.json");
    fs.writeFileSync(askFile, "  file objective  \n");
    fs.writeFileSync(contextFile, "{}");
    const options = parseFinanceSchedulerArgs([
      "--loop",
      "--dir",
      dir,
      "--research-portfolio-context",
      contextFile,
      "--research-ask-file",
      askFile,
    ]);
    expect(options.researchPlan).toEqual({
      contextPath: contextFile,
      ask: "file objective",
      askFile,
    });
  });

  it("rejects an unreadable ask file instead of running without the objective", () => {
    const dir = scratch();
    expect(() =>
      parseFinanceSchedulerArgs([
        "--loop",
        "--dir",
        dir,
        "--research-portfolio-context",
        path.join(dir, "context.json"),
        "--research-ask-file",
        path.join(dir, "missing.md"),
      ]),
    ).toThrow(/--research-ask-file is unreadable/);
  });

  it("rejects supplying both the inline ask and a file", () => {
    const dir = scratch();
    const askFile = path.join(dir, "ask.md");
    fs.writeFileSync(askFile, "file objective");
    expect(() =>
      parseFinanceSchedulerArgs([
        "--loop",
        "--dir",
        dir,
        "--research-portfolio-context",
        path.join(dir, "context.json"),
        "--research-ask",
        "inline objective",
        "--research-ask-file",
        askFile,
      ]),
    ).toThrow(/only one of --research-ask and --research-ask-file/);
  });
});

describe("portfolio strategy resolution against the controller ledger", () => {
  const basis = {
    form: "cross_asset_trend",
    instruments: ["SPY"],
    emits: "target_weights",
    schedule: { kind: "monthly", at: "last_trading_day", timezone: "America/New_York" },
    body: { question: "resolver fixture" },
  } as const;
  const declare = (ruleId: string) =>
    declareFinanceStrategyRule(root, { ...basis, kind: "declared", ruleId, observedAt: PAST });
  const activate = (ruleId: string, at = PAST) =>
    activateFinanceStrategyRule(root, {
      kind: "activated",
      ruleId,
      reason: "fixture",
      observedAt: at,
    });

  it("keeps a declaration the ledger already confirms", async () => {
    await declare("rule_a");
    await activate("rule_a");
    const resolution = await resolvePortfolioStrategyIds(root, ["rule_a"], AFTER);
    expect(resolution.ids).toEqual(["rule_a"]);
    expect(resolution.substitutions).toEqual([]);
  });

  it("re-points a retired declaration to the one same-form successor", async () => {
    await declare("rule_a");
    await activate("rule_a");
    await declare("rule_b");
    await activate("rule_b", "2026-09-18T00:00:00Z");
    await retireFinanceStrategyRule(root, {
      kind: "retired",
      ruleId: "rule_a",
      reason: "superseded",
      observedAt: "2026-09-18T00:00:00Z",
    });
    const resolution = await resolvePortfolioStrategyIds(root, ["rule_a"], AFTER);
    expect(resolution.ids).toEqual(["rule_b"]);
    expect(resolution.substitutions).toHaveLength(1);
    expect(resolution.substitutions[0]).toMatchObject({
      declared: "rule_a",
      resolved: "rule_b",
      form: "cross_asset_trend",
    });
  });

  it("refuses to guess between two same-form successors", async () => {
    await declare("rule_a");
    await activate("rule_a");
    for (const ruleId of ["rule_b", "rule_c"]) {
      await declare(ruleId);
      await activate(ruleId, "2026-09-18T00:00:00Z");
    }
    await retireFinanceStrategyRule(root, {
      kind: "retired",
      ruleId: "rule_a",
      reason: "superseded",
      observedAt: "2026-09-18T00:00:00Z",
    });
    const resolution = await resolvePortfolioStrategyIds(root, ["rule_a"], AFTER);
    // The declared id stands, so the research child's activation gate refuses with its
    // own reason instead of the scheduler trading an unconfirmed rule.
    expect(resolution.ids).toEqual(["rule_a"]);
    expect(resolution.substitutions).toEqual([]);
  });

  it("leaves an unknown id to the consumer's own refusal", async () => {
    const resolution = await resolvePortfolioStrategyIds(root, ["never_declared"], AFTER);
    expect(resolution.ids).toEqual(["never_declared"]);
    expect(resolution.substitutions).toEqual([]);
  });
});

describe("autonomous retry of a day attempt that died before the venue", () => {
  const state = (overrides: Record<string, unknown> = {}) => ({
    lastFired: { day: "2026-12-08" },
    lastSucceeded: {},
    lastStatus: { day: "failed" },
    lastRun: {
      mode: "day",
      etDate: "2026-12-08",
      status: "failed",
      runId: "run-1",
      firedAt: "2026-12-08T15:00:02.000Z",
      completedAt: "2026-12-08T15:02:02.000Z",
      execution: { outcome: "maintenance", reportedPlacements: null, refusalCount: 0 },
      ...overrides,
    },
  });
  const later = Date.parse("2026-12-08T15:30:00.000Z");

  it("retries once when the recorded attempt stopped before placement", () => {
    const eligibility = financeDayRetryEligibility(state(), "2026-12-08", later);
    expect(eligibility).toMatchObject({
      allowed: true,
      attempt: 2,
      reason: "previous_attempt_failed_before_the_venue",
    });
  });

  it("refuses when the attempt may have reached the venue", () => {
    for (const execution of [
      { reportedPlacements: 1 },
      { reportedPlacements: [] },
      { reportedPlacements: null, outcome: "unknown" },
    ]) {
      expect(financeDayRetryEligibility(state({ execution }), "2026-12-08", later).allowed).toBe(
        execution.reportedPlacements === null,
      );
    }
    // No execution receipt at all is unknown, not proof of no placement.
    expect(
      financeDayRetryEligibility(state({ execution: undefined }), "2026-12-08", later),
    ).toMatchObject({ allowed: false, reason: "previous_attempt_may_have_placed" });
  });

  it("uses one retry only, and not before the delay has elapsed", () => {
    expect(
      financeDayRetryEligibility(state({ researchAttempt: 2 }), "2026-12-08", later),
    ).toMatchObject({ allowed: false, reason: "retry_already_used" });
    expect(
      financeDayRetryEligibility(state(), "2026-12-08", Date.parse("2026-12-08T15:03:00.000Z")),
    ).toMatchObject({ allowed: false, reason: "retry_delay_not_elapsed" });
  });

  it("never retries a day that succeeded or a different ET date", () => {
    expect(
      financeDayRetryEligibility(
        { ...state(), lastStatus: { day: "succeeded" } },
        "2026-12-08",
        later,
      ),
    ).toMatchObject({ allowed: false });
    expect(financeDayRetryEligibility(state(), "2026-12-09", later)).toMatchObject({
      allowed: false,
      reason: "previous_run_not_this_day",
    });
  });
});

describe("on-demand rebalance intents", () => {
  it("runs a queued intent today even though the day slot already completed", async () => {
    // 2026-12-08: the day's slot had already been consumed, so any later request had to wait
    // for the next ET day. A queued intent is the resident's own request and carries no new
    // market view, so it runs now and skips the research preflight.
    fs.writeFileSync(
      path.join(root, "daily-cycle-scheduler.json"),
      JSON.stringify({
        lastFired: { day: "2026-09-22", night: "2026-09-21" },
        lastStatus: { day: "succeeded", night: "succeeded" },
        lastSucceeded: { day: "2026-09-22" },
      }),
    );
    mocks.run.mockResolvedValue({
      exitCode: 0,
      signal: null,
      status: "succeeded",
      ok: true,
      stdout: JSON.stringify({ ok: true, placed: [{ instrument: "SPY" }, { instrument: "QQQ" }] }),
      stderr: "",
      outputTruncated: false,
    });
    const queued = enqueueFinanceIntent(root, {
      kind: "rebalance",
      reason: "owner asked for the book to be back on target",
      requestedBy: "test",
      authorizationAttempt: 2,
    });
    expect(await runFinanceScheduler(["--once", "day", "--dir", root])).toBe(0);
    expect(mocks.run).toHaveBeenCalledOnce();
    const argv = mocks.run.mock.calls[0][0].argv as string[];
    // Deterministic lane: no portfolio plan, its own authorization attempt.
    expect(argv).not.toContain("--portfolio-plan");
    // The attempt is resolved against the receipts already filed today, so a repeat request
    // cannot collide with the claim an earlier attempt holds.
    const idIndex = argv.indexOf("--authorization-id");
    expect(idIndex).toBeGreaterThan(-1);
    expect(argv[idIndex + 1]).toContain("daily-cycle:2026-09-22#intent-");
    // The intent left the queue with its outcome, so it cannot be replayed.
    expect(readPendingFinanceIntent(root)).toBeUndefined();
    const consumed = fs.readdirSync(path.join(root, "intents", "consumed"));
    expect(consumed).toHaveLength(1);
    const receipt = JSON.parse(
      fs.readFileSync(path.join(root, "intents", "consumed", consumed[0]), "utf8"),
    );
    expect(receipt.outcome).toMatchObject({ status: "completed", placements: 2 });
    expect(queued.intentId).toBe(receipt.intentId);
  });

  it("does not run the day cycle a second time when nothing is queued", async () => {
    fs.writeFileSync(
      path.join(root, "daily-cycle-scheduler.json"),
      JSON.stringify({
        lastFired: { day: "2026-09-22" },
        lastStatus: { day: "succeeded" },
        lastSucceeded: { day: "2026-09-22" },
      }),
    );
    // Refused, not run: the slot is spent and nothing asked for another attempt.
    expect(await runFinanceScheduler(["--once", "day", "--dir", root])).toBe(1);
    expect(mocks.run).not.toHaveBeenCalled();
  });
});

describe("research intents", () => {
  it("runs the preflight for a research request and the deterministic lane for a rebalance", async () => {
    fs.writeFileSync(
      path.join(root, "daily-cycle-scheduler.json"),
      JSON.stringify({
        lastFired: { day: "2026-09-22" },
        lastStatus: { day: "succeeded" },
        lastSucceeded: { day: "2026-09-22" },
      }),
    );
    const contextPath = writeResearchContext();
    enqueueFinanceIntent(root, {
      kind: "rebalance",
      reason: "rebalance only",
      requestedBy: "test",
    });
    expect(
      await runFinanceScheduler([
        "--once",
        "day",
        "--dir",
        root,
        "--research-portfolio-context",
        contextPath,
        "--research-ask",
        "objective",
      ]),
    ).toBe(0);
    // A rebalance never spends a research child: the first child is the placing cycle.
    expect(mocks.run.mock.calls[0][0].argv).toEqual(
      expect.arrayContaining(["--mode", "day", "--authorization-id"]),
    );
    expect(JSON.stringify(mocks.run.mock.calls[0][0].argv)).not.toContain("finance-research-run");
  });
});
