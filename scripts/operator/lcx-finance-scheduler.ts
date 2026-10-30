/**
 * Standalone weekday finance scheduler. Daily and actionable intraday Alpaca Paper candidates
 * receive bounded configured-provider veto review; model output never replaces execution gates.
 * Scheduling uses America/New_York wall clock.
 *
 * --once day|night | --loop | --detach | --status
 * --dir PATH pins the book for all child processes.
 * --cycle-timeout-ms N bounds each cycle (default 15 minutes).
 * --place, --venue paper|alpaca, --equity-from-venue and the --max-* caps are
 * forwarded unchanged. Scheduling does not grant additional execution authority.
 *
 * lastFired is an attempt marker, not success. A failed/interrupted attempt is
 * never automatically replayed after execution starts. A proven preflight-only failure
 * gets one delayed retry inside the day window; unknown outcomes require reconciliation.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createFinanceAlpacaCycleController,
  financeAlpacaCyclePolicySchema,
} from "../../src/agents/finance-alpaca-cycle-controller.js";
import { syncConfiguredAlpacaPaperHistory } from "../../src/agents/finance-alpaca-history-sync.js";
import { syncAlpacaIntradayBars } from "../../src/agents/finance-alpaca-intraday.js";
import {
  createFinanceAlpacaMarketSessionResolver,
  financeAlpacaMarketSessionIssue,
} from "../../src/agents/finance-alpaca-market-calendar.js";
import {
  createAlpacaPaperOrderStream,
  type AlpacaPaperOrderStreamStatus,
} from "../../src/agents/finance-alpaca-order-stream.js";
import {
  FinanceAccountReadError,
  financeReadFailureDiagnostic,
} from "../../src/agents/finance-alpaca-safety-transport.js";
import { caseflowFingerprint } from "../../src/agents/finance-caseflow.js";
import { resolveFinanceCredentialEnv } from "../../src/agents/finance-credential-env.js";
import {
  DEFAULT_FINANCE_CYCLE_SLOTS,
  FINANCE_MARKET_TZ,
  FINANCE_TRADING_WEEKDAYS,
  financeEtClock,
  isFinanceCycleSlotDue,
  latestCompletedWeekdaySessionDate,
} from "../../src/agents/finance-cycle-schedule.js";
import { FINANCE_RISK_BUDGET_ANY_INSTRUMENT } from "../../src/agents/finance-execution-adapter.js";
import { FinanceExecutionSafetyFactsError } from "../../src/agents/finance-execution-safety.js";
import { runFinanceHistoricalPositionMaintenance } from "../../src/agents/finance-historical-position-maintenance.js";
import { initializeFinanceIntradayControlLedger } from "../../src/agents/finance-intraday-control-ledger.js";
import { runFinanceIntradayEdgeRetirement } from "../../src/agents/finance-intraday-edge-retirement.js";
import { executeFinanceIntradayDecision } from "../../src/agents/finance-intraday-execution.js";
import { readFinanceIntradayLedger } from "../../src/agents/finance-intraday-ledger.js";
import {
  resolveFinanceIntradayCashSession,
  runFinanceIntradayMonitorTick,
} from "../../src/agents/finance-intraday-monitor.js";
import {
  FINANCE_INTRADAY_RULE_FORMS,
  financeIntradayExecutionUniverse,
  resolveFinanceIntradayActiveRuleContract,
  type FinanceIntradayActiveRuleContract,
  type FinanceIntradayMonitorScope,
} from "../../src/agents/finance-intraday-paper.js";
import {
  readFinanceDynamicIntradayExitTargets,
  readFinanceIntradayOwnedPositions,
  readFinanceRetiredIntradayExitTargets,
} from "../../src/agents/finance-intraday-position.js";
import {
  buildFinanceBrokerAccountResearchEvidence,
  buildFinanceNightReviewEvidence,
  writeFinanceNightReviewEvidence,
  type FinanceNightSettlementSummary,
} from "../../src/agents/finance-night-review-context.js";
import { captureFinancePaperEconomicWindow } from "../../src/agents/finance-paper-economic-window.js";
import {
  FINANCE_RESEARCH_PORTFOLIO_PLAN_FILENAME,
  financePortfolioPlanSchema,
  validateFinancePortfolioPlan,
  type FinancePortfolioPlanVenue,
} from "../../src/agents/finance-portfolio-composition.js";
import { readFinancePositionRecords } from "../../src/agents/finance-position-ledger.js";
import { runFinancePositionMarkingPass } from "../../src/agents/finance-position-marking.js";
import { createFinanceRealtimeSourceRegistry } from "../../src/agents/finance-realtime-source-registry.js";
import { buildFinanceReflectionCycle } from "../../src/agents/finance-reflection-cycle.js";
import { buildFinanceHistoricalResearchFeedback } from "../../src/agents/finance-research-evidence.js";
import {
  financeResearchPortfolioAbstentionSchema,
  financeResearchPortfolioContextSchema,
  financeScheduledResearchHandoffSchema,
  financeResearchControllerHandoffSchema,
  type FinanceResearchControllerHandoff,
} from "../../src/agents/finance-research-portfolio-plan.js";
import {
  readFinanceResearchEquityUniverseSnapshot,
  type FinanceResearchEquityUniverseSnapshot,
} from "../../src/agents/finance-research-runner.js";
import { recordFinanceIntradayResult } from "../../src/agents/finance-result-recording.js";
import {
  buildFinanceResumptionBrief,
  isResumptionBriefDue,
  writeFinanceResumptionBrief,
} from "../../src/agents/finance-resumption-brief.js";
import { readFinanceSchedulerDatabaseRuns } from "../../src/agents/finance-scheduler-ledger.js";
import {
  acquireFinanceSchedulerLock,
  FINANCE_SCHEDULER_LOCK,
  financeSchedulerPidPresent,
  readFinanceSchedulerPid,
} from "../../src/agents/finance-scheduler-lock.js";
import {
  DEFAULT_FINANCE_CYCLE_TIMEOUT_MS,
  runFinanceCycleProcess,
  type FinanceCycleProcessResult,
} from "../../src/agents/finance-scheduler-process.js";
import { createFinanceSchedulerReconciliationWake } from "../../src/agents/finance-scheduler-reconciliation-wake.js";
import {
  FINANCE_SCHEDULER_TICK_MS,
  FINANCE_SCHEDULER_INTRADAY_MONITOR_STATUSES,
  normalizeFinanceSchedulerIntradayLastTick,
  type FinanceSchedulerCycleStage,
  type FinanceSchedulerIntradayLastTick,
  inspectFinanceSchedulerProgress,
  readFinanceSchedulerPolicyAuthorization,
  readFinanceSchedulerState,
  writeFinanceSchedulerState,
  type SchedulerState,
  initializeFinanceSchedulerDatabase,
} from "../../src/agents/finance-scheduler-state.js";
import { runFinanceSourceHeartbeat } from "../../src/agents/finance-source-heartbeat.js";
import {
  FINANCE_DAILY_CYCLE_RUNS_FILENAME,
  FINANCE_RESEARCH_SAMPLES_FILENAME,
  resolveFinanceStateDir,
  type FinanceStateDir,
} from "../../src/agents/finance-state-dir.js";
import { readFinanceStrategyRuleLedger } from "../../src/agents/finance-strategy-rule-ledger.js";
import {
  composeResearchAskWithOpenQuestions,
  planFinanceThinkingCycle,
  renderFinanceThinkingCycle,
} from "../../src/agents/finance-thinking-cycle.js";
import { createFinanceTradeDecisionReviewer } from "../../src/agents/finance-trade-decision-review.js";
import {
  createFinanceTradeReviewFinancialCapabilities,
  createFinanceTradeReviewMarketCollectionTool,
  type FinanceTradeReviewEvidenceScope,
} from "../../src/agents/finance-trade-review-evidence.js";
import { runFinanceTuningLifecycle } from "../../src/agents/finance-tuning-lifecycle.js";
import { FINANCE_UNIVERSE_SELECTION_SNAPSHOT_FILENAME } from "../../src/agents/finance-universe-selection.js";
import { readLatestWorldOpportunities } from "../../src/agents/finance-world-opportunity-context.js";
import { createFinanceWriteTransport } from "../../src/agents/finance-write-transport.js";
import { buildDetachedServeEnv } from "../../src/cli/serve-detach.js";
import { loadConfig } from "../../src/config/config.js";
import { applyConfigEnvVars } from "../../src/config/env-vars.js";
import { killProcessTree } from "../../src/process/kill-tree.js";
import { readResearchReceipt, reflectOnResearchRun } from "./lcx-agent-reflect.js";
import { DEFAULT_WORKSPACE_DIR } from "./lcx-local-paths.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CYCLE_SCRIPT = path.join(REPO_ROOT, "scripts", "operator", "lcx-finance-daily-cycle.ts");
const RESEARCH_SCRIPT = path.join(REPO_ROOT, "scripts", "operator", "lcx-finance-research-run.ts");
const UNIVERSE_SELECTION_SCRIPT = path.join(
  REPO_ROOT,
  "scripts",
  "operator",
  "lcx-finance-universe-select.ts",
);
const RUNS_LOG = FINANCE_DAILY_CYCLE_RUNS_FILENAME;
const UNIVERSE_SELECTION_RUNS_LOG = "finance-universe-selection-runs.jsonl";
/** Keep the five-minute reconciliation evidence fresh without coupling it to a trade slot. */
export const FINANCE_IDLE_RECONCILIATION_INTERVAL_MS = 4 * 60_000;
type Mode = "day" | "night";

type ResearchPlanConfig = Readonly<{
  contextPath: string;
  ask: string;
  /**
   * Set when the ask was read from a file. Detached re-spawns then pass this path
   * instead of the text, so a launchd argument list never carries the prompt and a
   * later file edit needs only a process restart, not a job re-registration.
   */
  askFile?: string;
}>;

type IntradayMonitorConfig = Readonly<{
  place: boolean;
  placementRequested: boolean;
  placementEligibility:
    | "not_requested"
    | "eligibility_missing"
    | "paper_contract_only"
    | "paper_execution_eligible"
    | "eligibility_invalid"
    | "explicit_diagnostic_only"
    | "instrument_scope_mismatch"
    | "universe_unavailable"
    | "active_rule_unavailable"
    | "controller_unavailable";
  instrumentSource: "explicit" | "active_rule" | "system_universe";
  instruments: readonly string[];
  executionInstruments: readonly string[];
  intervalSeconds: 60 | 300 | 900;
  feed: "iex" | "sip";
  openingRangeBars: number;
  rewardRisk: number;
  strategyContract?: FinanceIntradayActiveRuleContract;
  /** Every active intraday rule; at most one long and one short share this tick. */
  strategyContracts?: readonly FinanceIntradayActiveRuleContract[];
  scope?: FinanceIntradayMonitorScope;
}>;

type SchedulerOptions = {
  command: "once" | "loop" | "detach" | "status";
  mode?: Mode;
  directory?: string;
  timeoutMs: number;
  extraArgs: string[];
  sourceHeartbeatEnabled: boolean;
  intraday?: IntradayMonitorConfig;
  researchPlan?: ResearchPlanConfig;
  json: boolean;
};

export function parseFinanceSchedulerArgs(argv: readonly string[]): SchedulerOptions {
  let command: SchedulerOptions["command"] | undefined;
  let json = false;
  let mode: Mode | undefined;
  let directory: string | undefined;
  let timeoutMs = DEFAULT_FINANCE_CYCLE_TIMEOUT_MS;
  const extraArgs: string[] = [];
  let sourceHeartbeatEnabled = true;
  const seen = new Set<string>();
  let intradayEnabled = false;
  let legacyIntradayPlace = false;
  let intradayInstruments: string[] = [];
  let intradayInstrumentsProvided = false;
  let intradayActiveRule = false;
  let intradayIntervalSeconds: 60 | 300 | 900 = 300;
  let intradayFeed: "iex" | "sip" = "iex";
  let intradayOpeningRangeBars = 6;
  let intradayRewardRisk = 2;
  let researchContextPath: string | undefined;
  let researchAsk: string | undefined;
  let researchAskFile: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (seen.has(arg)) {
      throw new Error(`duplicate argument: ${arg}`);
    }
    seen.add(arg);
    if (["--once", "--loop", "--detach", "--status"].includes(arg)) {
      if (command) {
        throw new Error("choose exactly one of --once, --loop, --detach, --status");
      }
      command = arg.slice(2) as SchedulerOptions["command"];
      if (arg === "--once") {
        const value = argv[++i];
        if (value !== "day" && value !== "night") {
          throw new Error("--once requires day or night");
        }
        mode = value;
      }
    } else if (arg === "--no-source-heartbeat") {
      sourceHeartbeatEnabled = false;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--intraday-monitor") {
      intradayEnabled = true;
    } else if (arg === "--intraday-place") {
      // Keep old supervisor invocations parseable, but do not make this a second
      // order-placement switch. The shared --place flag is the only authority.
      legacyIntradayPlace = true;
    } else if (arg === "--intraday-active-rule") {
      intradayActiveRule = true;
    } else if (
      arg === "--place" ||
      arg === "--equity-from-venue" ||
      arg === "--sync-alpaca-history"
    ) {
      extraArgs.push(arg);
    } else if (
      [
        "--dir",
        "--portfolio-plan",
        "--execution-policy",
        "--venue",
        "--cycle-timeout-ms",
        "--max-order-notional",
        "--max-instrument-notional",
        "--max-orders",
        "--core-weight",
        "--execution-quote-feed",
        "--execution-max-age-ms",
        "--intraday-instruments",
        "--intraday-interval-seconds",
        "--intraday-feed",
        "--intraday-opening-range-bars",
        "--intraday-reward-risk",
        "--research-portfolio-context",
        "--research-ask",
        "--research-ask-file",
      ].includes(arg)
    ) {
      const value = argv[++i];
      if (!value?.trim() || value.startsWith("--")) {
        throw new Error(`${arg} requires a value`);
      }
      if (arg === "--dir") {
        directory = value;
      } else if (arg === "--research-portfolio-context") {
        researchContextPath = path.resolve(value);
      } else if (arg === "--research-ask") {
        researchAsk = value;
      } else if (arg === "--research-ask-file") {
        researchAskFile = path.resolve(value);
      } else if (arg === "--intraday-instruments") {
        intradayInstrumentsProvided = true;
        intradayInstruments = [
          ...new Set(
            value
              .split(",")
              .map((item) => item.trim().toUpperCase())
              .filter(Boolean),
          ),
        ];
      } else if (arg === "--intraday-feed") {
        if (value !== "iex" && value !== "sip") {
          throw new Error("--intraday-feed must be iex or sip");
        }
        intradayFeed = value;
      } else if (arg === "--intraday-interval-seconds") {
        const interval = Number(value);
        if (interval !== 60 && interval !== 300 && interval !== 900) {
          throw new Error("--intraday-interval-seconds must be 60, 300, or 900");
        }
        intradayIntervalSeconds = interval;
      } else if (arg === "--intraday-opening-range-bars") {
        const count = Number(value);
        if (!Number.isInteger(count) || count < 2 || count > 12) {
          throw new Error("--intraday-opening-range-bars must be an integer in [2,12]");
        }
        intradayOpeningRangeBars = count;
      } else if (arg === "--intraday-reward-risk") {
        const ratio = Number(value);
        if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 10) {
          throw new Error("--intraday-reward-risk must be in (0,10]");
        }
        intradayRewardRisk = ratio;
      } else if (arg === "--portfolio-plan" || arg === "--execution-policy") {
        // Detached children change cwd; bind the caller's plan before spawning.
        extraArgs.push(arg, path.resolve(value));
      } else if (arg === "--venue") {
        if (value !== "paper" && value !== "alpaca") {
          throw new Error("--venue must be paper or alpaca");
        }
        extraArgs.push(arg, value);
      } else if (arg === "--core-weight") {
        const fraction = Number(value);
        if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
          throw new Error("--core-weight must be between 0 and 1");
        }
        extraArgs.push(arg, value);
      } else if (arg === "--execution-quote-feed") {
        if (value !== "iex" && value !== "sip") {
          throw new Error("--execution-quote-feed must be iex or sip");
        }
        extraArgs.push(arg, value);
      } else {
        const number = Number(value);
        if (
          !Number.isFinite(number) ||
          number <= 0 ||
          ((arg === "--max-orders" || arg === "--cycle-timeout-ms") &&
            !Number.isSafeInteger(number)) ||
          (arg === "--cycle-timeout-ms" && number > 2_147_483_647)
        ) {
          throw new Error(`invalid positive value for ${arg}`);
        }
        if (arg === "--cycle-timeout-ms") {
          timeoutMs = number;
        } else {
          extraArgs.push(arg, value);
        }
      }
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!command) {
    throw new Error("usage: --once day|night | --loop | --detach | --status");
  }
  if (json && command !== "status") {
    throw new Error("--json requires --status");
  }
  if (intradayActiveRule && intradayInstrumentsProvided) {
    throw new Error("choose either --intraday-active-rule or --intraday-instruments, not both");
  }
  if (intradayActiveRule && !intradayEnabled) {
    throw new Error("--intraday-active-rule requires --intraday-monitor");
  }
  if (intradayInstrumentsProvided && !intradayEnabled) {
    throw new Error("--intraday-instruments requires --intraday-monitor");
  }
  if (intradayInstrumentsProvided && intradayInstruments.length === 0) {
    throw new Error("--intraday-instruments must contain at least one symbol");
  }
  if (researchAsk && researchAskFile) {
    throw new Error("use only one of --research-ask and --research-ask-file");
  }
  if (researchAskFile) {
    try {
      researchAsk = fs.readFileSync(researchAskFile, "utf8").trim();
    } catch (error) {
      throw new Error(
        `--research-ask-file is unreadable: ${researchAskFile} (${error instanceof Error ? error.message : String(error)})`,
        { cause: error },
      );
    }
    if (!researchAsk) {
      throw new Error(`--research-ask-file is empty: ${researchAskFile}`);
    }
  }
  if (Boolean(researchContextPath) !== Boolean(researchAsk)) {
    throw new Error(
      "research plan refresh requires both --research-portfolio-context and --research-ask",
    );
  }
  if (researchContextPath && extraArgs.includes("--portfolio-plan")) {
    throw new Error("automatic research plan refresh cannot combine a static --portfolio-plan");
  }
  if (legacyIntradayPlace && !intradayEnabled) {
    throw new Error("--intraday-place requires --intraday-monitor");
  }
  const placementEnabled = extraArgs.includes("--place");
  if (intradayEnabled && legacyIntradayPlace && !placementEnabled) {
    throw new Error("--intraday-place requires the shared --place authorization");
  }
  if (intradayEnabled && placementEnabled) {
    if (extraArgs[extraArgs.indexOf("--venue") + 1] !== "alpaca") {
      throw new Error("intraday placement requires --venue alpaca (paper account only)");
    }
    const missingCaps = [
      "--max-order-notional",
      "--max-instrument-notional",
      "--max-orders",
    ].filter((flag) => !extraArgs.includes(flag));
    if (missingCaps.length) {
      throw new Error(`intraday placement requires ${missingCaps.join(", ")}`);
    }
  }
  // Night settlement and read-only status do not need daytime execution inputs.
  if (
    command !== "status" &&
    !(command === "once" && mode === "night") &&
    extraArgs.includes("--place") &&
    extraArgs[extraArgs.indexOf("--venue") + 1] === "alpaca"
  ) {
    const required = ["--execution-policy", "--execution-quote-feed", "--execution-max-age-ms"];
    const missing = required.filter((flag) => !extraArgs.includes(flag));
    if (missing.length) {
      throw new Error(`Alpaca scheduler placement requires ${missing.join(", ")}`);
    }
    const maxAgeMs = Number(extraArgs[extraArgs.indexOf("--execution-max-age-ms") + 1]);
    if (maxAgeMs > 120000) {
      throw new Error("Alpaca execution quote age must not exceed 120000 ms");
    }
  }
  return {
    command,
    mode,
    directory,
    timeoutMs,
    extraArgs,
    sourceHeartbeatEnabled,
    json,
    ...(intradayEnabled
      ? {
          intraday: {
            place: placementEnabled,
            placementRequested: placementEnabled,
            placementEligibility: placementEnabled ? "eligibility_missing" : "not_requested",
            instrumentSource: intradayActiveRule
              ? "active_rule"
              : intradayInstrumentsProvided
                ? "explicit"
                : "system_universe",
            instruments: Object.freeze(intradayInstruments),
            executionInstruments: Object.freeze([]),
            intervalSeconds: intradayIntervalSeconds,
            feed: intradayFeed,
            openingRangeBars: intradayOpeningRangeBars,
            rewardRisk: intradayRewardRisk,
          },
        }
      : {}),
    ...(researchContextPath && researchAsk
      ? {
          researchPlan: {
            contextPath: researchContextPath,
            ask: researchAsk,
            ...(researchAskFile ? { askFile: researchAskFile } : {}),
          },
        }
      : {}),
  };
}

/** Exit zero alone does not establish that the cycle accepted its inputs. */
/** Storage success and research acceptance are separate observations. */
export function inspectFinanceResearchControllerHandoff(
  value: unknown,
  expected: FinanceResearchControllerHandoff | undefined,
): boolean {
  const parsed = financeResearchControllerHandoffSchema.safeParse(value);
  return Boolean(
    expected &&
    parsed.success &&
    caseflowFingerprint(parsed.data) === caseflowFingerprint(expected),
  );
}

export function inspectFinanceResearchReceiptPersistence(stdout: string): boolean {
  try {
    const summary = JSON.parse(stdout) as {
      status?: string;
      plan?: { asOf?: string };
      written?: { datedPath?: string };
    };
    const receiptPath = summary.written?.datedPath;
    if (!receiptPath || !summary.plan?.asOf) {
      return false;
    }
    const stat = fs.statSync(receiptPath);
    if (!stat.isFile() || stat.size > 20 * 1024 * 1024) {
      return false;
    }
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as {
      schemaVersion?: string;
      status?: string;
      plan?: { asOf?: string };
    };
    return (
      receipt.schemaVersion === "lcx_finance_research_run_v1" &&
      receipt.status === summary.status &&
      receipt.plan?.asOf === summary.plan.asOf
    );
  } catch {
    return false;
  }
}

export function cycleOutputSucceeded(stdout: string): boolean {
  try {
    const payload: unknown = JSON.parse(stdout);
    return (
      typeof payload === "object" && payload !== null && (payload as { ok?: unknown }).ok === true
    );
  } catch {
    return false;
  }
}

type PinnedNightSettlement = FinanceNightSettlementSummary & {
  sampleSource?: Readonly<{
    path: string;
    status: "available" | "invalid_json";
    sha256: string;
    bytes: number;
    parsedCount?: number;
  }>;
};

function parseNightSettlement(stdout: string, directory?: string): PinnedNightSettlement {
  const payload = JSON.parse(stdout) as Record<string, unknown>;
  const scoredFiled = payload.scoredFiled as Record<string, unknown> | undefined;
  if (
    !scoredFiled ||
    !Number.isSafeInteger(scoredFiled.appended) ||
    !Number.isSafeInteger(scoredFiled.skipped) ||
    !Array.isArray(payload.pending) ||
    !Array.isArray(payload.declined) ||
    !Array.isArray(payload.issues)
  ) {
    throw new Error("night settlement output is missing its durable feedback summary");
  }
  const hasSourceWrite =
    Object.hasOwn(scoredFiled, "sha256") || Object.hasOwn(scoredFiled, "bytes");
  if (
    hasSourceWrite &&
    (typeof scoredFiled.path !== "string" ||
      !scoredFiled.path.trim() ||
      typeof scoredFiled.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(scoredFiled.sha256) ||
      !Number.isSafeInteger(scoredFiled.bytes) ||
      Number(scoredFiled.bytes) < 0)
  ) {
    throw new Error("night settlement scored source write metadata is invalid");
  }
  const sampleSource = payload.sampleSource as Record<string, unknown> | undefined;
  const hasSourceRead =
    sampleSource !== null &&
    typeof sampleSource === "object" &&
    ["sha256", "bytes", "parsedCount"].some((key) => Object.hasOwn(sampleSource, key));
  if (
    hasSourceRead &&
    (typeof sampleSource.path !== "string" ||
      !sampleSource.path.trim() ||
      (directory !== undefined &&
        path.resolve(sampleSource.path) !==
          path.resolve(directory, FINANCE_RESEARCH_SAMPLES_FILENAME)) ||
      (sampleSource.status !== "available" && sampleSource.status !== "invalid_json") ||
      typeof sampleSource.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(sampleSource.sha256) ||
      !Number.isSafeInteger(sampleSource.bytes) ||
      Number(sampleSource.bytes) < 0 ||
      (sampleSource.status === "available"
        ? !Number.isSafeInteger(sampleSource.parsedCount) ||
          Number(sampleSource.parsedCount) < 0 ||
          sampleSource.parsedCount !== payload.sampleCount
        : sampleSource.parsedCount !== undefined || payload.sampleCount !== null))
  ) {
    throw new Error("night settlement sample source read metadata is invalid");
  }
  return Object.freeze({
    ...(hasSourceRead
      ? {
          sampleSource: Object.freeze({
            path: sampleSource.path as string,
            status: sampleSource.status as "available" | "invalid_json",
            sha256: sampleSource.sha256 as string,
            bytes: Number(sampleSource.bytes),
            ...(sampleSource.status === "available"
              ? { parsedCount: Number(sampleSource.parsedCount) }
              : {}),
          }),
        }
      : {}),
    scoredFiled: Object.freeze({
      appended: Number(scoredFiled.appended),
      skipped: Number(scoredFiled.skipped),
      ...(hasSourceWrite
        ? {
            sourceWrite: Object.freeze({
              path: scoredFiled.path as string,
              sha256: scoredFiled.sha256 as string,
              bytes: Number(scoredFiled.bytes),
            }),
          }
        : {}),
    }),
    reflection: payload.reflection,
    pending: Object.freeze([...payload.pending]),
    declined: Object.freeze([...payload.declined]),
    issues: Object.freeze([...payload.issues]),
  });
}

/** A missing forecast stream must not suppress independently gated portfolio research. */
function unavailableNightSampleSettlement(
  result: FinanceCycleProcessResult,
  directory: string,
  asOf: string,
): FinanceNightSettlementSummary | undefined {
  if (
    result.ok ||
    result.status !== "failed" ||
    result.signal !== null ||
    !Number.isSafeInteger(result.exitCode) ||
    Number(result.exitCode) <= 0 ||
    result.outputTruncated
  ) {
    return undefined;
  }
  try {
    const payload = JSON.parse(result.stdout) as Record<string, unknown>;
    const source = payload.sampleSource as Record<string, unknown> | undefined;
    if (
      payload.ok !== false ||
      payload.mode !== "night" ||
      payload.directory !== directory ||
      payload.asOf !== asOf ||
      payload.failureKind !== "night_sample_source_gate" ||
      !source ||
      source.path !== path.join(directory, FINANCE_RESEARCH_SAMPLES_FILENAME) ||
      !["missing", "unreadable", "invalid_json"].includes(String(source.status)) ||
      payload.sampleCount !== null ||
      !Array.isArray(payload.scored) ||
      payload.scored.length !== 0 ||
      payload.reflection !== null ||
      !Array.isArray(payload.issues) ||
      !payload.issues.includes(`night_sample_source_${String(source.status)}`) ||
      payload.issues.some((issue) => issue !== `night_sample_source_${String(source.status)}`)
    ) {
      return undefined;
    }
    const settlement = parseNightSettlement(result.stdout, directory);
    return settlement.scoredFiled.appended === 0 &&
      settlement.scoredFiled.skipped === 0 &&
      settlement.pending.length === 0 &&
      settlement.declined.length === 0
      ? settlement
      : undefined;
  } catch {
    return undefined;
  }
}

/** Research egress is child-local; trading retains its independently configured route. */
export function financeResearchProcessEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv | undefined {
  const declared = env.LCX_FINANCE_RESEARCH_HTTP_PROXY;
  if (declared === undefined) {
    return undefined;
  }
  const proxy = declared.trim();
  if (proxy) {
    const parsed = new URL(proxy);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error("research proxy must be an HTTP(S) URL without credentials");
    }
  }
  return { ...env, LCX_FINANCE_HTTP_PROXY: proxy };
}

type NightResearchAcceptance = {
  ok: boolean;
  expectedAsOf: string;
  failedReasons: string[];
};

function inspectNightResearchAcceptance(
  result: FinanceCycleProcessResult,
  expectedAsOf: string,
): NightResearchAcceptance {
  const failedReasons: string[] = [];
  if (
    !result.ok ||
    result.status !== "succeeded" ||
    result.exitCode !== 0 ||
    result.signal ||
    result.outputTruncated
  ) {
    failedReasons.push("night_review_process_not_completed");
  }
  try {
    const payload: unknown = JSON.parse(result.stdout);
    if (!isObjectRecord(payload)) {
      failedReasons.push("night_review_summary_invalid_shape");
    } else {
      if (
        payload.schemaVersion !== "lcx_finance_research_operator_v1" ||
        payload.boundary !== "local_finance_research_run_only"
      ) {
        failedReasons.push("night_review_summary_contract_conflict");
      }
      if (payload.status !== "candidate" || payload.answerDecision !== "candidate_for_review") {
        failedReasons.push("night_review_candidate_not_accepted");
      }
      if (!isObjectRecord(payload.plan) || payload.plan.asOf !== expectedAsOf) {
        failedReasons.push("night_review_as_of_conflict");
      }
      const gates: unknown[] = Array.isArray(payload.gates) ? payload.gates : [];
      for (const id of ["source", "committee", "quality", "module_execution"]) {
        const matching = gates.filter((gate) => isObjectRecord(gate) && gate.id === id);
        if (matching.length === 0) {
          failedReasons.push(`night_review_gate_missing:${id}`);
        } else if (matching.length !== 1) {
          failedReasons.push(`night_review_gate_ambiguous:${id}`);
        } else if (!isObjectRecord(matching[0]) || matching[0].passed !== true) {
          failedReasons.push(`night_review_gate_not_passed:${id}`);
        }
      }
      if (gates.some((gate) => !isObjectRecord(gate) || gate.passed !== true)) {
        failedReasons.push("night_review_gate_invalid_or_not_passed");
      }
    }
  } catch {
    failedReasons.push("night_review_summary_invalid_json");
  }
  return { ok: failedReasons.length === 0, expectedAsOf, failedReasons };
}

async function runNightResearchReview(params: {
  context: CycleContext;
  attempt: { firedAt: string; etDate: string };
  settlement: FinanceNightSettlementSummary;
}): Promise<FinanceCycleProcessResult & { acceptance: NightResearchAcceptance }> {
  let reviewAsOf = new Date().toISOString();
  // Close the learning loop before reviewing: score settled decisions and build a
  // reflection. `backfillOutcomes` had no caller, so the reflection tool always answered
  // "no samples" and every night review was a first review. A gap here must never stop
  // settlement or review, so failures are reported and execution continues.
  //
  // The reflection is then carried into the evidence file through the settlement summary:
  // that file is the ledger the next consumer reads. Building a statistic and dropping it
  // on the floor would close the loop and immediately forget it.
  let reflection: unknown = null;
  try {
    const cycle = await buildFinanceReflectionCycle({
      directory: params.context.root.directory,
      asOf: reviewAsOf,
    });
    reflection = cycle.reflection;
    process.stderr.write(
      `[${new Date().toISOString()}] night reflection considered=${cycle.considered} scored=${cycle.scored} pending=${cycle.pending} declined=${cycle.declined} samples=${cycle.reflection.samples}\n`,
    );
  } catch (error) {
    process.stderr.write(
      `night reflection unavailable: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  // The loop's action half: a rule that stays blocked for several consecutive nights is
  // retired with its evidence instead of being re-evaluated forever. It only appends a
  // retirement; exits keep working through the retired-exit lane.
  try {
    const retirement = await runFinanceIntradayEdgeRetirement({
      directory: params.context.root.directory,
      asOf: reviewAsOf,
    });
    if (retirement.retired.length > 0) {
      process.stderr.write(
        `[${new Date().toISOString()}] intraday edge retirement retired=${retirement.retired.join(",")} ` +
          `evaluated=${retirement.evaluated} skipped=${retirement.skipped.length}\n`,
      );
    }
  } catch (error) {
    process.stderr.write(
      `intraday edge retirement unavailable: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  try {
    const accountId = params.context.intradayController?.accountId;
    if (accountId) {
      const economics = await captureFinancePaperEconomicWindow({
        directory: params.context.root.directory,
        accountId,
        sessionDate: params.attempt.etDate,
        signal: params.context.signal,
      });
      process.stderr.write(
        `[${new Date().toISOString()}] night account economics=${economics.status}\n`,
      );
      params.context.signal.throwIfAborted();
      reviewAsOf = new Date().toISOString();
    }
    const evidencePath = path.join(
      params.context.root.directory,
      `night-review-evidence-${params.attempt.etDate}.json`,
    );
    const evidence = await buildFinanceNightReviewEvidence({
      directory: params.context.root.directory,
      asOf: reviewAsOf,
      etDate: params.attempt.etDate,
      settlement:
        reflection === null
          ? params.settlement
          : Object.freeze({ ...params.settlement, reflection }),
      includeResearchScope: true,
      preferredAccountId: params.context.intradayController?.accountId,
      researchWorkspaceDir: process.env.OPENCLAW_WORKSPACE_DIR?.trim() || DEFAULT_WORKSPACE_DIR,
    });
    await writeFinanceNightReviewEvidence(evidencePath, evidence);
    const result = await runScheduledCycleProcess(params.context, "night_review", {
      argv: [
        "--import",
        "tsx",
        RESEARCH_SCRIPT,
        "--live",
        "--workflow-models",
        "--native-tools",
        // Same guard-rails as the day research run: this uses the same script and the
        // same module executor, so it must not keep the old 160/48 quotas that starved a
        // 20-job batch. Budgets are runaway guards, not plans.
        "--max-api-calls",
        "512",
        "--max-model-calls",
        "256",
        "--run-timeout-ms",
        "1800000",
        "--max-concurrency",
        "8",
        "--max-sources-per-job",
        "6",
        "--retry-attempts",
        "2",
        "--execute-modules",
        "--write",
        "--scheduler-summary",
        "--decision-mode",
        "research_only",
        "--as-of",
        reviewAsOf,
        "--ask",
        `Night review of net profit, missed opportunities, premature exits, winner retention, portfolio risk and fresh news. Follow the profitReview questions and evidence boundaries in controller evidence. Propose validated experiments, never silently change execution authority or risk limits. Reassess the active evidence and invalidations for: ${params.context.options.researchPlan!.ask}`,
        "--controller-research-scope",
        "--controller-evidence",
        evidencePath,
        "--persist-theses",
        "--finance-state-dir",
        params.context.root.directory,
      ],
      cwd: REPO_ROOT,
      env: financeResearchProcessEnv(),
      // The research script's own budget is 30 min (--run-timeout-ms 1800000), but the
      // cycle-level timeout (15 min in the plist) killed it first, so every night review
      // ended in SIGTERM with no receipt. Give the review at least its own budget plus
      // overhead so the timeout stops being the binding constraint.
      timeoutMs: Math.max(params.context.options.timeoutMs, 2_100_000),
      signal: params.context.signal,
    });
    // Close the agent-level loop too: grade how the run itself went and persist the
    // assessment next to the forecast reflection, so the next consumer reads the same
    // artifact an operator-triggered reflect would write. A gap here must never stop
    // the review, so failures are reported and execution continues.
    try {
      const reflected = reflectOnResearchRun({
        receipt: readResearchReceipt(result.stdout),
        persistDirectory: params.context.root.directory,
        etDate: params.attempt.etDate,
      });
      process.stderr.write(
        `[${new Date().toISOString()}] agent self-reflection events=${reflected.assessment.totals.events} completed=${reflected.assessment.totals.completed} failed=${reflected.assessment.totals.failed} swallowed=${reflected.assessment.honesty.swallowedFailures}\n`,
      );
    } catch (error) {
      process.stderr.write(
        `agent self-reflection unavailable: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    return { ...result, acceptance: inspectNightResearchAcceptance(result, reviewAsOf) };
  } catch (error) {
    return {
      acceptance: {
        ok: false,
        expectedAsOf: reviewAsOf,
        failedReasons: ["night_review_preparation_failed"],
      },
      exitCode: null,
      signal: null,
      status: "failed",
      ok: false,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
      outputTruncated: false,
    };
  }
}

type DayResearchPreflightResult = FinanceCycleProcessResult & {
  portfolioScope?: { accountId: string; venue: FinancePortfolioPlanVenue };
  controllerEvidenceStatus?: "invalid_scope" | "invalid_config" | "read_failed";
  feedback?: Record<string, unknown>;
  controllerHandoff?: FinanceResearchControllerHandoff;
};

function failedDayResearchPreflight(
  controllerEvidenceStatus: "invalid_scope" | "invalid_config" | "read_failed",
  error: unknown,
): DayResearchPreflightResult {
  return {
    exitCode: null,
    signal: null,
    status: "failed",
    ok: false,
    stdout: "",
    stderr: `day controller evidence ${controllerEvidenceStatus}: ${error instanceof Error ? error.message : String(error)}`,
    outputTruncated: false,
    controllerEvidenceStatus,
  };
}

/** Legacy plans predate `allocationPolicy`; both sides compare under today's default. */
const DEFAULT_FINANCE_ALLOCATION_POLICY = "until_replaced_v1" as const;

function withAllocationPolicy(value: unknown): unknown {
  return isObjectRecord(value) && value.allocationPolicy === undefined
    ? { ...value, allocationPolicy: DEFAULT_FINANCE_ALLOCATION_POLICY }
    : value;
}

/** Consume only the indexed latest day diagnostic; malformed optional input never replays old runs. */
export function readFinanceScheduledResearchFeedback(params: {
  directory: string;
  asOf: string;
  ask: string;
  portfolioContext: unknown;
  signal: AbortSignal;
}) {
  params.signal.throwIfAborted();
  const omitted = (reason: string) => ({
    status: "omitted",
    reason,
    boundary: "historical_research_diagnostic_only_no_authority",
  });
  const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
  try {
    const day = readFinanceSchedulerDatabaseRuns(params.directory)?.day;
    if (!isObjectRecord(day)) {
      return omitted("no_prior_day_receipt");
    }
    const refresh = isObjectRecord(day.researchPlanRefresh) ? day.researchPlanRefresh : {};
    const processResult = isObjectRecord(refresh.processResult) ? refresh.processResult : {};
    if (
      typeof processResult.stdout !== "string" ||
      Buffer.byteLength(processResult.stdout, "utf8") > 2_097_152
    ) {
      return omitted("prior_summary_missing_or_oversize");
    }
    const summary: unknown = JSON.parse(processResult.stdout);
    const written =
      isObjectRecord(summary) && isObjectRecord(summary.written) ? summary.written : {};
    if (
      typeof written.datedPath !== "string" ||
      typeof written.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(written.sha256)
    ) {
      return omitted("prior_receipt_missing_hash");
    }
    const hostRoot = fs.realpathSync(
      path.join(
        process.env.OPENCLAW_WORKSPACE_DIR?.trim() || DEFAULT_WORKSPACE_DIR,
        "state",
        "finance-research-runs",
      ),
    );
    const filename = fs.realpathSync(written.datedPath);
    const relative = path.relative(hostRoot, filename);
    if (
      !relative ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      !/^\d{4}-\d{2}-\d{2}[/\\]\d{4}-\d{2}-\d{2}T[\d-]+Z(?:__[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})?__finance-research-run\.json$/u.test(
        relative,
      )
    ) {
      return omitted("prior_receipt_outside_host_archive");
    }
    let bytes: Buffer;
    const descriptor = fs.openSync(filename, "r");
    try {
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile() || stat.size > 8_388_608) {
        return omitted("prior_receipt_oversize_or_not_file");
      }
      const buffer = Buffer.alloc(8_388_609);
      let length = 0;
      while (length < buffer.length) {
        params.signal.throwIfAborted();
        const count = fs.readSync(descriptor, buffer, length, buffer.length - length, null);
        if (count === 0) {
          break;
        }
        length += count;
      }
      bytes = buffer.subarray(0, length);
    } finally {
      fs.closeSync(descriptor);
    }
    if (bytes.length > 8_388_608 || hash(bytes) !== written.sha256) {
      return omitted("prior_receipt_hash_mismatch");
    }
    const receipt: unknown = JSON.parse(bytes.toString("utf8"));
    if (!isObjectRecord(receipt) || !isObjectRecord(receipt.plan)) {
      return omitted("prior_receipt_invalid_plan");
    }
    const plan = receipt.plan;
    const sourceAt = typeof plan.asOf === "string" ? Date.parse(plan.asOf) : NaN;
    const currentAt = Date.parse(params.asOf);
    if (
      plan.asOf !== day.firedAt ||
      !Number.isFinite(sourceAt) ||
      !Number.isFinite(currentAt) ||
      sourceAt > currentAt ||
      currentAt - sourceAt > 96 * 60 * 60_000
    ) {
      return omitted("prior_receipt_time_mismatch_or_stale");
    }
    if (
      typeof plan.ask !== "string" ||
      hash(plan.ask.trim()) !== hash(params.ask.trim()) ||
      caseflowFingerprint(withAllocationPolicy(plan.portfolioContext)) !==
        caseflowFingerprint(withAllocationPolicy(params.portfolioContext))
    ) {
      return omitted("prior_receipt_task_or_portfolio_scope_mismatch");
    }
    params.signal.throwIfAborted();
    return buildFinanceHistoricalResearchFeedback({
      receipt,
      sourceRef: relative,
      sourceSha256: written.sha256,
    });
  } catch {
    params.signal.throwIfAborted();
    return omitted("prior_receipt_unavailable_or_invalid");
  }
}

async function runDayResearchPreflight(params: {
  context: CycleContext;
  attempt: { firedAt: string; etDate: string; runId: string };
  portfolioPlanPath: string;
}): Promise<DayResearchPreflightResult> {
  let contextContents: string;
  try {
    contextContents = fs.readFileSync(params.context.options.researchPlan!.contextPath, "utf8");
  } catch (error) {
    return failedDayResearchPreflight("read_failed", error);
  }
  let portfolioContext: ReturnType<typeof financeResearchPortfolioContextSchema.parse>;
  try {
    portfolioContext = financeResearchPortfolioContextSchema.parse(JSON.parse(contextContents));
    // Only a loaded reader that understands the new policy may opt its child in.
    // Old resident schedulers launching new research code keep their timed format.
    portfolioContext.allocationPolicy ??= "until_replaced_v1";
  } catch (error) {
    return failedDayResearchPreflight("invalid_scope", error);
  }
  const evidencePath = path.join(
    params.context.root.directory,
    `day-research-controller-evidence-${params.attempt.etDate}-${params.attempt.runId}.json`,
  );
  const frozenContextPath = path.join(
    params.context.root.directory,
    `day-research-portfolio-context-${params.attempt.etDate}-${params.attempt.runId}.json`,
  );
  let historicalFeedback: Record<string, unknown> | undefined;
  let controllerHandoff: FinanceResearchControllerHandoff;
  try {
    const accountEvidence = await buildFinanceBrokerAccountResearchEvidence({
      directory: params.context.root.directory,
      asOf: params.attempt.firedAt,
      accountId: portfolioContext.accountId,
      venue: portfolioContext.venue === "alpaca" ? "alpaca:paper" : "paper",
      researchWorkspaceDir: process.env.OPENCLAW_WORKSPACE_DIR?.trim() || DEFAULT_WORKSPACE_DIR,
    });
    historicalFeedback = readFinanceScheduledResearchFeedback({
      directory: params.context.root.directory,
      asOf: params.attempt.firedAt,
      ask: params.context.options.researchPlan!.ask,
      portfolioContext,
      signal: params.context.signal,
    });
    const feedbackEvidence = {
      id: `finance-research-feedback:${params.attempt.runId}`,
      source: "finance-historical-research-feedback",
      timestamp: params.attempt.firedAt,
      text: JSON.stringify(historicalFeedback),
    };
    await writeFinanceNightReviewEvidence(
      evidencePath,
      historicalFeedback.status === "present"
        ? [accountEvidence, feedbackEvidence]
        : [accountEvidence],
    );
    // Bind the child to the same parsed account scope used for its evidence.
    // The operator's source file may change while evidence is being assembled.
    fs.writeFileSync(frozenContextPath, `${JSON.stringify(portfolioContext)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    const inputPin = (filename: string) => {
      const bytes = fs.readFileSync(filename);
      return {
        path: filename,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
      };
    };
    const handoff = financeScheduledResearchHandoffSchema.parse({
      schemaVersion: "finance_scheduled_research_handoff_v1",
      sourceScope: {
        runId: params.attempt.runId,
        accountId: portfolioContext.accountId,
        venue: portfolioContext.venue,
        asOf: params.attempt.firedAt,
      },
      inputs: {
        controllerEvidence: inputPin(evidencePath),
        portfolioContext: inputPin(frozenContextPath),
      },
    });
    const handoffPath = path.join(
      params.context.root.directory,
      `day-research-handoff-${params.attempt.etDate}-${params.attempt.runId}.json`,
    );
    const handoffBytes = Buffer.from(`${JSON.stringify(handoff)}\n`);
    fs.writeFileSync(handoffPath, handoffBytes, { mode: 0o600, flag: "wx" });
    controllerHandoff = {
      ...handoff,
      producer: {
        path: handoffPath,
        sha256: createHash("sha256").update(handoffBytes).digest("hex"),
        bytes: handoffBytes.length,
      },
    };
  } catch (error) {
    params.context.signal.throwIfAborted();
    return failedDayResearchPreflight("read_failed", error);
  }
  let researchEnv: NodeJS.ProcessEnv | undefined;
  try {
    researchEnv = financeResearchProcessEnv();
  } catch (error) {
    return failedDayResearchPreflight("invalid_config", error);
  }
  try {
    const result = await runScheduledCycleProcess(params.context, "research_preflight", {
      argv: [
        "--import",
        "tsx",
        RESEARCH_SCRIPT,
        "--live",
        "--workflow-models",
        "--native-tools",
        // Same guard-rails as the day research run: this uses the same script and the
        // same module executor, so it must not keep the old 160/48 quotas that starved a
        // 20-job batch. Budgets are runaway guards, not plans.
        "--max-api-calls",
        "512",
        "--max-model-calls",
        "256",
        "--run-timeout-ms",
        "1800000",
        "--max-concurrency",
        "8",
        "--max-sources-per-job",
        "6",
        "--retry-attempts",
        "2",
        "--execute-modules",
        "--write",
        "--scheduler-summary",
        "--decision-mode",
        "strategy_candidate",
        "--as-of",
        params.attempt.firedAt,
        "--ask",
        params.context.options.researchPlan!.ask,
        "--controller-evidence",
        evidencePath,
        "--portfolio-context",
        frozenContextPath,
        "--controller-handoff",
        controllerHandoff.producer.path,
        "--controller-handoff-sha256",
        controllerHandoff.producer.sha256,
        "--portfolio-plan-out",
        params.portfolioPlanPath,
        "--persist-theses",
        "--finance-state-dir",
        params.context.root.directory,
      ],
      cwd: REPO_ROOT,
      env: researchEnv,
      timeoutMs: params.context.options.timeoutMs,
      signal: params.context.signal,
    });
    return {
      ...result,
      feedback: historicalFeedback,
      controllerHandoff,
      portfolioScope: { accountId: portfolioContext.accountId, venue: portfolioContext.venue },
    };
  } catch (error) {
    if (error instanceof SchedulerProgressBeforeDispatchError) {
      return failedDayResearchPreflight("read_failed", error);
    }
    throw error;
  }
}

function runNightTuning(params: {
  directory: string;
  firedAt: string;
  settlement: FinanceNightSettlementSummary;
}) {
  if (params.settlement.scoredFiled.appended === 0) {
    return Object.freeze({ ok: true, status: "no_new_scored_outcomes", result: null });
  }
  try {
    return Object.freeze({
      ok: true,
      status: "completed",
      result: runFinanceTuningLifecycle({
        directory: params.directory,
        generatedAt: params.firedAt,
        ...(params.settlement.scoredFiled.sourceWrite
          ? { expectedSource: params.settlement.scoredFiled.sourceWrite }
          : {}),
      }),
    });
  } catch (error) {
    return Object.freeze({
      ok: false,
      status: "failed",
      result: null,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Process completion and trading outcomes are different evidence. */
export function describeFinanceCycleExecution(stdout: string, args: readonly string[], mode: Mode) {
  const placementEnabled = mode === "day" && args.includes("--place");
  const venueIndex = args.indexOf("--venue");
  const venue = venueIndex >= 0 ? (args[venueIndex + 1] ?? "unknown") : "paper";
  let payload: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(stdout);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      payload = value as Record<string, unknown>;
    }
  } catch {
    /* Missing output is unknown, not an empty trading result. */
  }
  const reportedPlacements = Array.isArray(payload.placed) ? payload.placed.length : null;
  const refusals = Array.isArray(payload.refusals) ? payload.refusals : [];
  const intents = Array.isArray(payload.drift)
    ? payload.drift.filter(
        (row: unknown) =>
          row !== null &&
          typeof row === "object" &&
          "action" in row &&
          ["buy", "sell"].includes(String(row.action)),
      ).length
    : null;
  const review =
    payload.tradeDecisionReview !== null && typeof payload.tradeDecisionReview === "object"
      ? (payload.tradeDecisionReview as Record<string, unknown>)
      : undefined;
  const reviewDecisions: Record<string, unknown>[] = Array.isArray(review?.decisions)
    ? review.decisions.filter(
        (decision: unknown): decision is Record<string, unknown> =>
          decision !== null && typeof decision === "object" && !Array.isArray(decision),
      )
    : [];
  const approvedCount = reviewDecisions.filter(
    (decision) => decision.decision === "approve",
  ).length;
  const vetoedCount = reviewDecisions.filter((decision) => decision.decision === "veto").length;
  const tradeDecisionReview = review
    ? {
        status:
          review.status === "completed" ||
          review.status === "failed" ||
          review.status === "not_needed"
            ? review.status
            : "unknown",
        candidateCount:
          Number.isSafeInteger(review.candidateCount) && Number(review.candidateCount) >= 0
            ? Number(review.candidateCount)
            : null,
        modelCalls:
          Number.isSafeInteger(review.modelCalls) && Number(review.modelCalls) >= 0
            ? Number(review.modelCalls)
            : null,
        approvedCount,
        vetoedCount,
        ...(typeof review.provider === "string" ? { provider: review.provider } : {}),
        ...(typeof review.modelId === "string" ? { modelId: review.modelId } : {}),
        ...(typeof review.latencyMs === "number" && Number.isFinite(review.latencyMs)
          ? { latencyMs: review.latencyMs }
          : {}),
        ...(typeof review.providerCallObserved === "boolean"
          ? { providerCallObserved: review.providerCallObserved }
          : {}),
        ...(typeof review.adapterAttested === "boolean"
          ? { adapterAttested: review.adapterAttested }
          : {}),
        ...(typeof review.requestIdSha256 === "string"
          ? { requestIdSha256: review.requestIdSha256 }
          : {}),
        ...(typeof review.failureCode === "string" ? { failureCode: review.failureCode } : {}),
      }
    : null;
  const reviewFailed = review?.status === "failed";
  const allCandidatesVetoed =
    review?.status === "completed" &&
    Number.isSafeInteger(review.candidateCount) &&
    Number(review.candidateCount) > 0 &&
    vetoedCount === Number(review.candidateCount);
  // Readiness is a strategy diagnostic, not proof that this cycle's execution was blocked.
  // New cycle payloads identify the actual refusal explicitly; recognize the former error text
  // only for receipts written before `failureKind` existed.
  const legacyReadinessBlock =
    payload.ok === false &&
    typeof payload.error === "string" &&
    payload.error.includes(
      "active strategy rule is not paper-ready under the declared readiness evidence",
    );
  const readinessBlocked =
    payload.failureKind === "execution_readiness_gate" || legacyReadinessBlock;
  const outcome = readinessBlocked
    ? "blocked_by_readiness"
    : mode === "night"
      ? payload.ok === true
        ? "settlement"
        : "failed_or_unknown"
      : !placementEnabled
        ? payload.ok === true
          ? "preview_only"
          : "failed_or_unknown"
        : reportedPlacements !== null && reportedPlacements > 0
          ? refusals.length > 0
            ? "blocked_or_partial"
            : "placement_reported"
          : allCandidatesVetoed
            ? "model_vetoed"
            : refusals.length > 0
              ? "blocked_or_partial"
              : reviewFailed
                ? "model_review_failed"
                : payload.ok !== true
                  ? "failed_or_unknown"
                  : intents === 0
                    ? "no_trade"
                    : "not_executed";
  return {
    placementEnabled,
    venue,
    outcome,
    reportedPlacements,
    tradeIntentCount: intents,
    refusalCount: refusals.length,
    ...(readinessBlocked ? { blockReason: "paper_readiness_not_met" } : {}),
    tradeDecisionReview,
  };
}

type AccountReconciliationObservation =
  | { source: "idle" | "stream"; phase: "started"; observedAt: string }
  | {
      source: "idle" | "stream";
      phase: "readback";
      observedAt: string;
      readiness: string;
      /** Why the gate reached this status; a bare status cannot be acted on. */
      reasons?: readonly string[];
      issues?: readonly string[];
    }
  | { source: "idle" | "stream"; phase: "failed"; observedAt: string; error: unknown };

type CycleContext = {
  root: FinanceStateDir;
  options: SchedulerOptions;
  signal: AbortSignal;
  intradayController?: ReturnType<typeof createFinanceAlpacaCycleController>;
  resolveMarketSession?: ReturnType<typeof createFinanceAlpacaMarketSessionResolver>;
  lastIdleReconciliationAtMs?: number;
  lastHistoricalMaintenanceAtMs?: number;
  historicalMaintenance?: {
    observedAt: string;
    status: string;
    decisionCount: number;
    unknownCount: number;
  };
  reconciliationWake?: ReturnType<typeof createFinanceSchedulerReconciliationWake>;
  observeAccountReconciliation?: (observation: AccountReconciliationObservation) => void;
  sourceHeartbeatInFlight?: boolean;
  positionMarkingInFlight?: boolean;
  lastPositionMarkingAtMs?: number;
  lastIntradayTick?: FinanceSchedulerIntradayLastTick | null;
  pendingIntradayInstruments?: readonly string[];
  progressPhase?: "idle" | "cycle";
  progressCycleStage?: FinanceSchedulerCycleStage;
  progressObservedAt?: string;
};

type UniverseSelectionReceipt = Readonly<{
  schemaVersion: "lcx_finance_universe_selection_attempt_v1";
  runId: string;
  attemptedAt: string;
  completedAt: string;
  status: "started" | "selected" | "failed";
  processStatus: string;
  exitCode: number | null;
  snapshotRef?: string;
  generatedAt?: string;
  selectedCount?: number;
  error?: string;
}>;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertUniverseSnapshotNotSupersededByFailure(
  directory: string,
  snapshot: FinanceResearchEquityUniverseSnapshot,
): void {
  let contents: string;
  try {
    contents = fs.readFileSync(path.join(directory, UNIVERSE_SELECTION_RUNS_LOG), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      // The selector may have been run independently for a first-run bootstrap. The shared
      // snapshot reader has already validated source evidence and freshness in this case.
      return;
    }
    throw error;
  }

  const lastLine = contents
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  if (!lastLine) {
    return;
  }

  let value: unknown;
  try {
    value = JSON.parse(lastLine);
  } catch {
    throw new Error("latest universe selection attempt receipt is unreadable");
  }
  if (
    !isObjectRecord(value) ||
    value.schemaVersion !== "lcx_finance_universe_selection_attempt_v1" ||
    typeof value.runId !== "string" ||
    typeof value.completedAt !== "string" ||
    (value.status !== "started" && value.status !== "selected" && value.status !== "failed")
  ) {
    throw new Error("latest universe selection attempt receipt is invalid");
  }

  const completedAtMs = Date.parse(value.completedAt);
  const snapshotGeneratedAtMs = Date.parse(snapshot.generatedAt);
  if (!Number.isFinite(completedAtMs) || !Number.isFinite(snapshotGeneratedAtMs)) {
    throw new Error("latest universe selection attempt or snapshot timestamp is invalid");
  }
  if (value.status === "started") {
    throw new Error("latest universe selector attempt did not complete with a selected receipt");
  }
  if (value.status === "failed") {
    if (completedAtMs >= snapshotGeneratedAtMs) {
      throw new Error("latest universe selector attempt failed at or after the persisted snapshot");
    }
    // A separately produced, validated snapshot newer than the failed scheduler attempt may
    // bootstrap/recover monitoring; the failed attempt still takes precedence over its old data.
    return;
  }
  if (
    typeof value.snapshotRef !== "string" ||
    value.snapshotRef !== caseflowFingerprint(snapshot) ||
    value.generatedAt !== snapshot.generatedAt ||
    value.selectedCount !== snapshot.selected.length
  ) {
    throw new Error("latest universe selection receipt does not bind the current snapshot");
  }
}

function preserveUniverseSnapshot(
  directory: string,
  runId: string,
  suffix: "previous" | "unaccepted" | "unreceipted",
): string | undefined {
  const snapshotPath = path.join(directory, FINANCE_UNIVERSE_SELECTION_SNAPSHOT_FILENAME);
  try {
    fs.lstatSync(snapshotPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }

  const backupPath = path.join(directory, `finance-universe-selection-${runId}-${suffix}.json`);
  try {
    fs.lstatSync(backupPath);
    throw new Error(`universe snapshot backup already exists: ${path.basename(backupPath)}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  fs.renameSync(snapshotPath, backupPath);
  return backupPath;
}

function replaceIntradaySystemUniverse(
  context: CycleContext,
  snapshot?: FinanceResearchEquityUniverseSnapshot,
): void {
  const current = context.options.intraday;
  if (!current || current.instrumentSource !== "system_universe") {
    return;
  }

  const contracts =
    current.strategyContracts ??
    (current.strategyContract ? [current.strategyContract] : ([] as const));

  if (!snapshot || contracts.length === 0) {
    const nextIntraday = {
      ...current,
      // Retain the last observed symbols for non-execution monitoring, but remove
      // the snapshot binding and all entry placement authority until a fresh read.
      executionInstruments: [],
      place: false,
      placementEligibility: current.placementRequested
        ? contracts.some((contract) => contract.eligibility.status === "paper_contract_only")
          ? "paper_contract_only"
          : "universe_unavailable"
        : "not_requested",
    } satisfies IntradayMonitorConfig;
    delete nextIntraday.scope;
    context.options = { ...context.options, intraday: nextIntraday };
    context.intradayController = undefined;
    return;
  }

  const dynamicUniverse = contracts.some(
    (contract) => contract.paperUniverseScope === "fresh_us_equity_selection_v1",
  );
  const executionCandidates = Object.freeze([
    ...new Set(
      contracts.flatMap((contract) =>
        financeIntradayExecutionUniverse(contract, snapshot.selected),
      ),
    ),
  ]);
  const eligibleContracts = contracts.filter(
    (contract) => contract.eligibility.automatedPaperPlacementAllowed,
  );
  const executionBindingUnchanged =
    JSON.stringify([...executionCandidates].toSorted()) ===
    JSON.stringify([...current.executionInstruments].toSorted());
  const keepPlacement =
    current.placementRequested &&
    (dynamicUniverse || executionBindingUnchanged) &&
    eligibleContracts.length > 0 &&
    executionCandidates.length > 0;
  const placementEligibility: IntradayMonitorConfig["placementEligibility"] =
    !current.placementRequested
      ? "not_requested"
      : eligibleContracts.length === 0
        ? contracts[0].eligibility.status
        : executionCandidates.length === 0
          ? "instrument_scope_mismatch"
          : !dynamicUniverse && !executionBindingUnchanged
            ? "universe_unavailable"
            : eligibleContracts[0].eligibility.status;

  context.options = {
    ...context.options,
    intraday: {
      ...current,
      instruments: snapshot.selected,
      executionInstruments: keepPlacement ? executionCandidates : [],
      place: keepPlacement,
      placementEligibility,
      scope: {
        kind: "system_universe",
        universeSnapshotRef: caseflowFingerprint(snapshot),
        selectedInstruments: snapshot.selected,
      },
    },
  };
  context.intradayController = undefined;
  try {
    context.intradayController = createIntradayControllerForOptions(
      context.root.directory,
      context.options,
    );
  } catch (error) {
    context.options = {
      ...context.options,
      intraday: {
        ...context.options.intraday!,
        place: false,
        executionInstruments: [],
        placementEligibility: "controller_unavailable",
      },
    };
    process.stderr.write(
      `intraday system-universe controller refresh failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

async function refreshFinanceUniverseSelection(params: {
  context: CycleContext;
  attempt: { runId: string; firedAt: string };
}): Promise<UniverseSelectionReceipt> {
  const startedAt = new Date().toISOString();
  let completedAt = startedAt;
  let processResult: FinanceCycleProcessResult = {
    exitCode: null,
    signal: null,
    status: "spawn_error",
    ok: false,
    stdout: "",
    stderr: "",
    outputTruncated: false,
  };
  let snapshotForRuntime: FinanceResearchEquityUniverseSnapshot | undefined;
  let snapshotRef: string | undefined;
  let generatedAt: string | undefined;
  let selectedCount: number | undefined;
  let error: string | undefined;
  let status: UniverseSelectionReceipt["status"] = "failed";
  let startedReceiptPersisted = false;
  try {
    const startedReceipt: UniverseSelectionReceipt = Object.freeze({
      schemaVersion: "lcx_finance_universe_selection_attempt_v1",
      runId: params.attempt.runId,
      attemptedAt: startedAt,
      completedAt: startedAt,
      status: "started",
      processStatus: "running",
      exitCode: null,
    });
    fs.appendFileSync(
      path.join(params.context.root.directory, UNIVERSE_SELECTION_RUNS_LOG),
      `${JSON.stringify(startedReceipt)}\n`,
    );
    startedReceiptPersisted = true;
    preserveUniverseSnapshot(params.context.root.directory, params.attempt.runId, "previous");
    processResult = await runScheduledCycleProcess(params.context, "universe_selection", {
      argv: [
        "--import",
        "tsx",
        UNIVERSE_SELECTION_SCRIPT,
        "--json",
        "--write-snapshot",
        "--dir",
        params.context.root.directory,
      ],
      cwd: REPO_ROOT,
      timeoutMs: Math.min(params.context.options.timeoutMs, 15 * 60_000),
      signal: params.context.signal,
    });
    completedAt = new Date().toISOString();
    if (params.context.signal.aborted) {
      throw new Error("selector cancelled before snapshot acceptance");
    }
    const payload = JSON.parse(processResult.stdout) as Record<string, unknown>;
    if (!processResult.ok || payload.snapshotPersisted !== true) {
      throw new Error("selector did not confirm atomic snapshot persistence");
    }
    const snapshot = readFinanceResearchEquityUniverseSnapshot(
      params.context.root.directory,
      completedAt,
    );
    const generatedAtMs = Date.parse(snapshot.generatedAt);
    if (
      !Number.isFinite(generatedAtMs) ||
      payload.generatedAt !== snapshot.generatedAt ||
      JSON.stringify(payload.selected) !== JSON.stringify(snapshot.selected) ||
      generatedAtMs < Date.parse(startedAt) ||
      generatedAtMs > Date.parse(completedAt) + 1_000
    ) {
      throw new Error("persisted universe snapshot is not from this selector attempt");
    }
    snapshotRef = caseflowFingerprint(snapshot);
    generatedAt = snapshot.generatedAt;
    selectedCount = snapshot.selected.length;
    snapshotForRuntime = snapshot;
    status = "selected";
  } catch (failure) {
    completedAt = new Date().toISOString();
    error = failure instanceof Error ? failure.message : String(failure);
  }
  if (status === "selected" && snapshotForRuntime) {
    const selectedReceipt: UniverseSelectionReceipt = Object.freeze({
      schemaVersion: "lcx_finance_universe_selection_attempt_v1",
      runId: params.attempt.runId,
      attemptedAt: startedAt,
      completedAt,
      status,
      processStatus: processResult.status,
      exitCode: processResult.exitCode,
      ...(snapshotRef ? { snapshotRef } : {}),
      ...(generatedAt ? { generatedAt } : {}),
      ...(selectedCount === undefined ? {} : { selectedCount }),
    });
    try {
      fs.appendFileSync(
        path.join(params.context.root.directory, UNIVERSE_SELECTION_RUNS_LOG),
        `${JSON.stringify(selectedReceipt)}\n`,
      );
      replaceIntradaySystemUniverse(params.context, snapshotForRuntime);
      return selectedReceipt;
    } catch (writeError) {
      status = "failed";
      error = `universe selection receipt append failed: ${writeError instanceof Error ? writeError.message : String(writeError)}`;
      snapshotForRuntime = undefined;
      completedAt = new Date().toISOString();
      process.stderr.write(`${error}\n`);
      try {
        preserveUniverseSnapshot(
          params.context.root.directory,
          params.attempt.runId,
          "unreceipted",
        );
      } catch (preserveError) {
        process.stderr.write(
          `unreceipted universe snapshot could not be quarantined: ${preserveError instanceof Error ? preserveError.message : String(preserveError)}\n`,
        );
      }
    }
  } else if (startedReceiptPersisted) {
    try {
      preserveUniverseSnapshot(params.context.root.directory, params.attempt.runId, "unaccepted");
    } catch (preserveError) {
      error = `${error ?? "selector did not produce an accepted snapshot"}; unaccepted snapshot could not be quarantined: ${preserveError instanceof Error ? preserveError.message : String(preserveError)}`;
      process.stderr.write(`${error}\n`);
    }
  }

  replaceIntradaySystemUniverse(params.context);
  const receipt: UniverseSelectionReceipt = Object.freeze({
    schemaVersion: "lcx_finance_universe_selection_attempt_v1",
    runId: params.attempt.runId,
    attemptedAt: startedAt,
    completedAt,
    status: "failed",
    processStatus: processResult.status,
    exitCode: processResult.exitCode,
    ...(snapshotRef ? { snapshotRef } : {}),
    ...(generatedAt ? { generatedAt } : {}),
    ...(selectedCount === undefined ? {} : { selectedCount }),
    ...(error ? { error } : {}),
  });
  try {
    fs.appendFileSync(
      path.join(params.context.root.directory, UNIVERSE_SELECTION_RUNS_LOG),
      `${JSON.stringify(receipt)}\n`,
    );
  } catch (writeError) {
    process.stderr.write(
      `universe selection receipt append failed: ${writeError instanceof Error ? writeError.message : String(writeError)}\n`,
    );
  }
  return receipt;
}

/** Recover free source data independently of account settlement; never replay execution. */
export async function recoverFinanceUniverseIfNeeded(
  context: CycleContext,
): Promise<UniverseSelectionReceipt | undefined> {
  if (context.signal.aborted || context.options.intraday?.instrumentSource !== "system_universe") {
    return undefined;
  }
  const now = new Date().toISOString();
  try {
    const snapshot = readFinanceResearchEquityUniverseSnapshot(context.root.directory, now);
    assertUniverseSnapshotNotSupersededByFailure(context.root.directory, snapshot);
    return undefined;
  } catch {
    // Freshness/source validation remains authoritative. Selection supplies new facts,
    // not permission to reuse stale facts or approve a trade.
  }
  try {
    const lastLine = fs
      .readFileSync(path.join(context.root.directory, UNIVERSE_SELECTION_RUNS_LOG), "utf8")
      .trim()
      .split("\n")
      .at(-1);
    if (lastLine) {
      const last: unknown = JSON.parse(lastLine);
      if (
        !isObjectRecord(last) ||
        last.schemaVersion !== "lcx_finance_universe_selection_attempt_v1" ||
        typeof last.attemptedAt !== "string" ||
        !Number.isFinite(Date.parse(last.attemptedAt)) ||
        !["started", "selected", "failed"].includes(String(last.status))
      ) {
        throw new Error("latest universe recovery attempt receipt is invalid");
      }
      // Unknown children still require reconciliation. A terminal failure may
      // recover on the same data session after a durable one-hour cooldown:
      // completed-session identity can remain unchanged all weekend and must not
      // suppress recovery when a network outage ends before Monday's close.
      if (last.status === "started" || Date.parse(last.attemptedAt) > Date.parse(now)) {
        return undefined;
      }
      if (last.status === "failed") {
        if (
          typeof last.completedAt !== "string" ||
          !Number.isFinite(Date.parse(last.completedAt)) ||
          Date.parse(last.completedAt) < Date.parse(last.attemptedAt) ||
          !["succeeded", "failed", "timed_out", "cancelled", "spawn_error"].includes(
            String(last.processStatus),
          )
        ) {
          throw new Error("terminal universe failure cannot be verified");
        }
        if (Date.parse(now) - Date.parse(last.completedAt) < 60 * 60_000) {
          return undefined;
        }
      } else if (
        latestCompletedWeekdaySessionDate(last.attemptedAt) ===
        latestCompletedWeekdaySessionDate(now)
      ) {
        return undefined;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      process.stderr.write(
        "universe recovery blocked: latest selection attempt cannot be verified\n",
      );
      return undefined;
    }
  }
  try {
    return await refreshFinanceUniverseSelection({
      context,
      attempt: { runId: randomUUID(), firedAt: now },
    });
  } finally {
    if (!context.signal.aborted) {
      writeSchedulerProgress(context, "idle");
    }
  }
}

/**
 * Resolve the active intraday contracts. A long and a short rule may coexist; each
 * direction is admitted at most once, and all must share this scheduler's data contract.
 * A surplus or incompatible rule is skipped with a recorded reason instead of disabling
 * every direction: an ambiguous activation is a bookkeeping problem, not grounds to stop
 * monitoring the rules that do resolve.
 */
export type FinanceIntradayRuleSkip = Readonly<{ ruleId: string; reason: string }>;

export async function resolveActiveIntradayRules(
  directory: string,
  config: Pick<
    IntradayMonitorConfig,
    "openingRangeBars" | "rewardRisk" | "intervalSeconds" | "feed"
  >,
): Promise<
  Readonly<{
    contracts: readonly FinanceIntradayActiveRuleContract[];
    skipped: readonly FinanceIntradayRuleSkip[];
  }>
> {
  const { ledger } = await readFinanceStrategyRuleLedger(directory);
  const activeIntradayRules = ledger.rules.filter(
    (rule) =>
      rule.state === "active" && FINANCE_INTRADAY_RULE_FORMS.some((form) => form === rule.form),
  );
  if (activeIntradayRules.length === 0) {
    throw new Error(
      "active intraday rule resolution requires one long and at most one short rule; found 0",
    );
  }
  const skipped: FinanceIntradayRuleSkip[] = [];
  const compatible = activeIntradayRules
    .map((rule) => resolveFinanceIntradayActiveRuleContract(rule))
    .filter((contract) => {
      if (contract.intervalSeconds === config.intervalSeconds && contract.feed === config.feed) {
        return true;
      }
      skipped.push(Object.freeze({ ruleId: contract.ruleId, reason: "incompatible_parameters" }));
      return false;
    });
  const contracts: FinanceIntradayActiveRuleContract[] = [];
  for (const direction of ["long", "short"] as const) {
    const [admitted, ...duplicates] = compatible
      .filter((contract) => contract.direction === direction)
      .toSorted((left, right) => left.ruleId.localeCompare(right.ruleId));
    if (admitted) {
      contracts.push(admitted);
    }
    for (const duplicate of duplicates) {
      skipped.push(Object.freeze({ ruleId: duplicate.ruleId, reason: "duplicate_direction" }));
    }
  }
  if (contracts.length === 0) {
    throw new Error(
      `active intraday rule resolution found no compatible rule; skipped=${skipped
        .map((entry) => `${entry.ruleId}:${entry.reason}`)
        .join(",")}`,
    );
  }
  return Object.freeze({ contracts: Object.freeze(contracts), skipped: Object.freeze(skipped) });
}

/** The primary (long-first) contract, retained for callers that run a single rule. */
export async function resolveActiveIntradayRule(
  directory: string,
  config: Pick<
    IntradayMonitorConfig,
    "openingRangeBars" | "rewardRisk" | "intervalSeconds" | "feed"
  >,
): Promise<FinanceIntradayActiveRuleContract> {
  return (await resolveActiveIntradayRules(directory, config)).contracts[0];
}

function numericExtra(args: readonly string[], flag: string): number {
  const index = args.indexOf(flag);
  return index < 0 ? Number.NaN : Number(args[index + 1]);
}

function createIntradayTradeDecisionReviewer(
  taskObjective?: string,
  evidenceScope?: FinanceTradeReviewEvidenceScope,
) {
  try {
    // Scope the existing shared model budget and tool loop to one candidate.
    const config = loadConfig();
    const financialCapabilities = evidenceScope
      ? createFinanceTradeReviewFinancialCapabilities({
          financeStateDir: evidenceScope.directory,
          workspaceDir: process.env.OPENCLAW_WORKSPACE_DIR?.trim() || DEFAULT_WORKSPACE_DIR,
          config,
          agentId: "main",
        })
      : undefined;
    return createFinanceTradeDecisionReviewer(config, {
      taskObjective,
      evidenceScope: evidenceScope
        ? {
            ...evidenceScope,
            financialCapabilities,
            marketCollectionTool: createFinanceTradeReviewMarketCollectionTool(
              process.env.OPENCLAW_WORKSPACE_DIR?.trim() || DEFAULT_WORKSPACE_DIR,
            ),
            // Realtime research evidence for the review, bound to the packet cutoff by
            // the dispatcher. Adapters report their own unavailability when unkeyed.
            realtimeRefreshAdapters: createFinanceRealtimeSourceRegistry(),
            realtimeAssetClass: "us_equity",
            artifactRecallOptions: {
              config,
              agentId: "main",
              ...(process.env.OPENCLAW_WORKSPACE_DIR?.trim()
                ? { workspaceDir: process.env.OPENCLAW_WORKSPACE_DIR.trim() }
                : {}),
            },
          }
        : undefined,
    });
  } catch {
    return undefined;
  }
}

function writeSchedulerProgress(
  context: CycleContext,
  phase: "idle" | "cycle",
  cycleStage?: FinanceSchedulerCycleStage,
  preserveCycleDeadline = false,
) {
  const filename = path.join(context.root.directory, FINANCE_SCHEDULER_LOCK, "progress.json");
  const temporary = `${filename}.tmp`;
  const now = new Date().toISOString();
  const observedAt =
    preserveCycleDeadline && phase === "cycle" && context.progressPhase === "cycle"
      ? (context.progressObservedAt ?? now)
      : now;
  const args = context.options.extraArgs;
  const venueIndex = args.indexOf("--venue");
  const venue = venueIndex < 0 ? "paper" : args[venueIndex + 1];
  const policyIndex = args.indexOf("--execution-policy");
  const executionPolicyAuthorization =
    venue === "alpaca"
      ? readFinanceSchedulerPolicyAuthorization(policyIndex < 0 ? undefined : args[policyIndex + 1])
      : { authorizationMode: "unknown" as const, expiresAt: null };
  const intradayLastTick = context.options.intraday
    ? normalizeFinanceSchedulerIntradayLastTick(context.lastIntradayTick, {
        instruments: context.options.intraday.instruments,
        nowMs: Date.now(),
        intervalSeconds: context.options.intraday.intervalSeconds,
      })
    : null;
  fs.writeFileSync(
    temporary,
    JSON.stringify({
      pid: process.pid,
      observedAt,
      phase,
      ...(cycleStage ? { cycleStage } : {}),
      timeoutMs: context.options.timeoutMs,
      accountWork: context.reconciliationWake
        ? { ...context.reconciliationWake.getStatus(), observedAt: now }
        : null,
      historicalMaintenance: context.historicalMaintenance ?? null,
      placementEnabled: args.includes("--place"),
      venue,
      executionPolicyAuthorizationMode:
        executionPolicyAuthorization.authorizationMode === "unknown"
          ? null
          : executionPolicyAuthorization.authorizationMode,
      executionPolicyExpiresAt: executionPolicyAuthorization.expiresAt,
      intradayControllerPolicyAuthorizationMode:
        context.intradayController?.executionPolicyAuthorizationMode ?? null,
      intradayControllerPolicyExpiresAt:
        context.intradayController?.executionPolicyExpiresAt ?? null,
      intraday: context.options.intraday
        ? {
            enabled: true,
            placementEnabled: context.options.intraday.place,
            placementRequested: context.options.intraday.placementRequested,
            placementEligibility: context.options.intraday.placementEligibility,
            instrumentSource: context.options.intraday.instrumentSource,
            instruments: context.options.intraday.instruments,
            universeStatus:
              context.options.intraday.instrumentSource !== "system_universe"
                ? "not_applicable"
                : context.options.intraday.scope?.universeSnapshotRef
                  ? "validated"
                  : "unavailable",
            universeSnapshotRef: context.options.intraday.scope?.universeSnapshotRef ?? null,
            executionInstruments: context.options.intraday.executionInstruments,
            lastTick: intradayLastTick,
            intervalSeconds: context.options.intraday.intervalSeconds,
            feed: context.options.intraday.feed,
          }
        : { enabled: false },
      researchPlanRefresh: context.options.researchPlan
        ? { enabled: true, contextPath: context.options.researchPlan.contextPath }
        : { enabled: false },
      nightReview: context.options.researchPlan
        ? { enabled: true, moduleExecution: true, newsReview: true }
        : { enabled: false },
    }),
  );
  fs.renameSync(temporary, filename);
  context.progressPhase = phase;
  context.progressCycleStage = cycleStage;
  context.progressObservedAt = observedAt;
}

/** Each bounded child owns a fresh progress deadline; elapsed prior stages do not count as a stall. */
class SchedulerProgressBeforeDispatchError extends Error {
  constructor(error: unknown) {
    super(
      `scheduler progress before dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function runScheduledCycleProcess(
  context: CycleContext,
  stage: FinanceSchedulerCycleStage,
  options: Parameters<typeof runFinanceCycleProcess>[0],
): Promise<FinanceCycleProcessResult> {
  try {
    writeSchedulerProgress(context, "cycle", stage);
  } catch (error) {
    throw new SchedulerProgressBeforeDispatchError(error);
  }
  if (context.options.command !== "loop" || !context.options.intraday || stage === "execution") {
    const work = () => runFinanceCycleProcess(options);
    return stage === "execution" && context.reconciliationWake
      ? context.reconciliationWake.run(work)
      : work();
  }
  // Research has no placement authority. Keep the existing resident trading tick
  // alive while it waits, with at most one trading tick in flight. Before handing
  // off to any next stage (especially daily execution), join that tick completely.
  let tradingTick: Promise<void> | undefined;
  let handoffRequested = false;
  const timer = setInterval(() => {
    if (tradingTick || context.signal.aborted) {
      return;
    }
    tradingTick = runTradingTick(context, () => handoffRequested)
      .catch((error: unknown) => {
        process.stderr.write(
          `intraday tick during ${stage} failed: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      })
      .finally(() => {
        tradingTick = undefined;
      });
  }, FINANCE_SCHEDULER_TICK_MS);
  try {
    return await runFinanceCycleProcess(options);
  } finally {
    clearInterval(timer);
    // Join the current operation before execution, not unstarted discovery work.
    handoffRequested = true;
    await tradingTick;
  }
}

/**
 * Keep provider liveness evidence fresh without making the heartbeat a scheduler single point of
 * failure. The heartbeat owns its durable due time and diagnostic quota lane; this loop only wakes
 * it up, so a 60-second scheduler tick does not mean a 60-second API fanout.
 */
async function heartbeat(context: CycleContext): Promise<void> {
  if (context.signal.aborted) {
    return;
  }
  try {
    const result = await runFinanceSourceHeartbeat({
      directory: context.root.directory,
      signal: context.signal,
      timeoutMs: Math.min(context.options.timeoutMs, 20_000),
      maxSourceConcurrency: 4,
    });
    if (result.checkedProviders.length > 0) {
      process.stdout.write(
        `source-heartbeat checked=${result.checkedProviders.length} ` +
          `healthy=${result.healthyCount} degraded=${result.degradedCount} ` +
          `unhealthy=${result.unhealthyCount}\n`,
      );
    }
  } catch (error) {
    // Source health is diagnostic evidence, not permission to stop scheduled research or trading.
    process.stderr.write(
      `source-heartbeat unavailable: ${error instanceof Error ? error.message : "unknown error"}\n`,
    );
  }
}

/** Retry only a terminal, controller-recorded preflight failure with no execution dispatch. */
export function financeResearchPreflightRetryDue(state: SchedulerState, at: Date): boolean {
  const clock = financeEtClock(at);
  const run = state.lastRun;
  if (
    !FINANCE_TRADING_WEEKDAYS.includes(clock.weekday) ||
    clock.minutes < 9 * 60 + 30 ||
    clock.minutes >= 16 * 60 ||
    state.lastFired.day !== clock.date ||
    state.lastSucceeded.day === clock.date ||
    state.lastStatus.day !== "failed" ||
    !run ||
    run.mode !== "day" ||
    run.etDate !== clock.date ||
    run.status !== "failed" ||
    run.researchAttempt !== 1 ||
    run.ok !== false ||
    !isObjectRecord(run.execution) ||
    run.execution.outcome !== "not_run" ||
    !["research_plan_not_accepted", "controller_evidence_read_failed"].includes(
      String(run.execution.blockReason),
    ) ||
    !isObjectRecord(run.researchPlanRefresh) ||
    run.researchPlanRefresh.ok !== false ||
    typeof run.completedAt !== "string"
  ) {
    return false;
  }
  const completedAt = Date.parse(run.completedAt);
  return Number.isFinite(completedAt) && at.getTime() - completedAt >= 10 * 60_000;
}

/**
 * Read the classified failure out of a research child's JSON stdout. The child already
 * classifies its terminal cause (`provider_billing`, `provider_quota`, `network`, ...);
 * the scheduler used to discard it, so a quota stop looked like any other failed cycle.
 * Bounded and total: a malformed or oversize body yields undefined, never a throw.
 */
export function readFinanceResearchFailure(stdout: unknown):
  | {
      failureClass: string;
      enteredStage?: string;
      runId?: string;
    }
  | undefined {
  if (typeof stdout !== "string" || stdout.trim().length === 0) {
    return undefined;
  }
  if (Buffer.byteLength(stdout, "utf8") > 2_097_152) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isObjectRecord(parsed) || !isObjectRecord(parsed.failure)) {
    return undefined;
  }
  const failure = parsed.failure;
  if (typeof failure.failureClass !== "string" || failure.failureClass.length === 0) {
    return undefined;
  }
  return {
    failureClass: failure.failureClass,
    ...(typeof failure.enteredStage === "string" ? { enteredStage: failure.enteredStage } : {}),
    ...(typeof failure.runId === "string" ? { runId: failure.runId } : {}),
  };
}

/**
 * Failure classes that mean "the provider is not admitting us right now" rather than
 * "this research is wrong". They pause the cycle instead of failing it: the same ET
 * date, the same plan and the same ask are replayed once the provider lets us back in.
 */
const FINANCE_RESEARCH_QUOTA_FAILURE_CLASSES = Object.freeze([
  "provider_billing",
  "provider_quota",
]);

/** Backoff before each quota resume: 30 min, then doubling, capped at four hours. */
const FINANCE_RESEARCH_QUOTA_RESUME_DELAYS_MS = Object.freeze([
  30 * 60_000,
  60 * 60_000,
  120 * 60_000,
  240 * 60_000,
]);
const FINANCE_RESEARCH_QUOTA_MAX_ATTEMPTS = FINANCE_RESEARCH_QUOTA_RESUME_DELAYS_MS.length + 1;

/**
 * A day cycle that stopped on provider billing/quota resumes itself when the provider
 * admits us again: same ET date, same plan, bounded attempts, exponential backoff.
 * The model-level checkpoint is deliberately fresh per invocation, so the durable
 * "train of thought" is the persisted plan plus the thesis ledger, never replayed
 * stages. The previous attempt must have dispatched nothing (`not_run`), so a resume
 * can never repeat a possible venue action.
 */
export function financeResearchQuotaResumeDue(state: SchedulerState, at: Date): boolean {
  const clock = financeEtClock(at);
  if (!FINANCE_TRADING_WEEKDAYS.includes(clock.weekday)) {
    return false;
  }
  if (clock.minutes < 9 * 60 + 30 || clock.minutes >= 16 * 60) {
    return false;
  }
  if (state.lastFired.day !== clock.date || state.lastSucceeded.day === clock.date) {
    return false;
  }
  if (state.lastStatus.day !== "failed") {
    return false;
  }
  const run = state.lastRun;
  if (!isObjectRecord(run)) {
    return false;
  }
  if (run.mode !== "day" || run.etDate !== clock.date) {
    return false;
  }
  if (run.status !== "failed" || run.ok !== false) {
    return false;
  }
  const execution = isObjectRecord(run.execution) ? run.execution : undefined;
  if (execution?.outcome !== "not_run") {
    return false;
  }
  const failure = isObjectRecord(run.researchFailure) ? run.researchFailure : undefined;
  if (!failure || !FINANCE_RESEARCH_QUOTA_FAILURE_CLASSES.includes(String(failure.failureClass))) {
    return false;
  }
  const attempt = typeof run.researchAttempt === "number" ? run.researchAttempt : 1;
  if (attempt >= FINANCE_RESEARCH_QUOTA_MAX_ATTEMPTS) {
    return false;
  }
  const completedAt =
    typeof run.completedAt === "string" ? Date.parse(run.completedAt) : Number.NaN;
  if (!Number.isFinite(completedAt)) {
    return false;
  }
  const delay =
    FINANCE_RESEARCH_QUOTA_RESUME_DELAYS_MS[
      Math.min(attempt, FINANCE_RESEARCH_QUOTA_RESUME_DELAYS_MS.length) - 1
    ];
  return at.getTime() - completedAt >= delay;
}

/** Night settlement owns this bounded data-only catch-up; trading stays session-gated. */
export async function captureFinanceIntradayCloseBars(options: {
  directory: string;
  sessionDate: string;
  intraday?: { feed: "iex" | "sip"; intervalSeconds: 60 | 300 | 900 };
  resolveMarketSession?: ReturnType<typeof createFinanceAlpacaMarketSessionResolver>;
  signal: AbortSignal;
  now?: () => Date;
  readLedger?: typeof readFinanceIntradayLedger;
  sync?: typeof syncAlpacaIntradayBars;
}) {
  const now = options.now ?? (() => new Date());
  const results: { instrument: string; status: string; reason?: string }[] = [];
  let targetCount = 0;
  let scope:
    | { feed: string; intervalSeconds: number; calendarRef: string; closeAt: string }
    | undefined;
  const receipt = (status: string, reason?: string) => ({
    schemaVersion: "lcx_finance_intraday_close_capture_v1" as const,
    observedAt: now().toISOString(),
    sessionDate: options.sessionDate,
    boundary: "market_data_only_no_execution" as const,
    ...(scope ? { scope } : {}),
    targetCount,
    unprocessedCount: Math.max(0, targetCount - results.length),
    status,
    ...(reason ? { reason } : {}),
    results,
  });
  if (!options.intraday) {
    return receipt("skipped", "intraday_not_configured");
  }
  if (options.signal.aborted) {
    return receipt("skipped", "cancelled");
  }
  if (!options.resolveMarketSession) {
    return receipt("unavailable", "market_calendar_unavailable");
  }
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]);
  const read = options.readLedger ?? readFinanceIntradayLedger;
  try {
    const session = await options.resolveMarketSession(options.sessionDate, signal);
    if (signal.aborted) {
      return receipt("unavailable", "cancelled_or_timeout");
    }
    if (!session) {
      return receipt("skipped", "market_closed");
    }
    if (
      session.date !== options.sessionDate ||
      financeAlpacaMarketSessionIssue(session, { asOf: now().toISOString() }) !== null
    ) {
      return receipt("unavailable", "invalid_market_calendar");
    }
    if (now().getTime() < Date.parse(session.closeAt)) {
      return receipt("skipped", "session_not_closed");
    }
    const { feed, intervalSeconds } = options.intraday;
    scope = { feed, intervalSeconds, calendarRef: session.calendarRef, closeAt: session.closeAt };
    const lastStart = new Date(Date.parse(session.closeAt) - intervalSeconds * 1000).toISOString();
    const prior = await read(options.directory, { feed });
    if (signal.aborted) {
      return receipt("unavailable", "cancelled_or_timeout");
    }
    // Ledger membership survives the night universe refresh; never infer targets from its replacement.
    const original = prior.bars.filter(
      (bar) =>
        bar.intervalSeconds === intervalSeconds &&
        bar.startAt >= session.openAt &&
        bar.startAt < session.closeAt,
    );
    const instruments = [...new Set(original.map((bar) => bar.instrument))].toSorted();
    targetCount = instruments.length;
    const present = new Set(
      original.filter((bar) => bar.startAt === lastStart).map((bar) => bar.instrument),
    );
    for (const instrument of instruments.slice(0, 128)) {
      if (signal.aborted) {
        break;
      }
      if (present.has(instrument)) {
        results.push({ instrument, status: "already_complete" });
        continue;
      }
      try {
        await (options.sync ?? syncAlpacaIntradayBars)({
          directory: options.directory,
          instrument,
          start: lastStart,
          end: session.closeAt,
          intervalSeconds,
          feed,
          signal,
          now,
        });
        results.push({ instrument, status: "pending_readback" });
      } catch {
        results.push({
          instrument,
          status: "unavailable",
          reason: signal.aborted ? "cancelled_or_timeout" : "last_bar_sync_failed",
        });
      }
    }
    if (results.some((result) => result.status === "pending_readback")) {
      const after = await read(options.directory, { feed });
      const accepted = new Set(
        after.bars
          .filter(
            (bar) =>
              bar.intervalSeconds === intervalSeconds &&
              bar.startAt === lastStart &&
              bar.endAt === session.closeAt,
          )
          .map((bar) => bar.instrument),
      );
      for (const result of results) {
        if (result.status === "pending_readback") {
          result.status = accepted.has(result.instrument) ? "captured" : "unavailable";
          if (result.status === "unavailable") {
            result.reason = "last_bar_missing_after_sync";
          }
        }
      }
    }
    const incomplete =
      signal.aborted || instruments.length > 128 || results.some((r) => r.status === "unavailable");
    return receipt(
      incomplete ? "partial" : "completed",
      signal.aborted
        ? "cancelled_or_timeout"
        : instruments.length > 128
          ? "instrument_limit_128"
          : undefined,
    );
  } catch {
    return receipt(
      "unavailable",
      signal.aborted ? "cancelled_or_timeout" : "close_capture_read_failed",
    );
  }
}

async function fire(context: CycleContext, mode: Mode): Promise<boolean> {
  if (context.signal.aborted) {
    return false;
  }
  const directory = context.root.directory;
  const startedAt = Date.now();
  const state = readFinanceSchedulerState(directory);
  const firedEtDate = financeEtClock(new Date(startedAt)).date;
  const quotaResumeDue =
    mode === "day" &&
    Boolean(context.options.researchPlan) &&
    financeResearchQuotaResumeDue(state, new Date(startedAt));
  const retryDue =
    mode === "day" &&
    Boolean(context.options.researchPlan) &&
    (financeResearchPreflightRetryDue(state, new Date(startedAt)) || quotaResumeDue);
  // A resume continues the same day's attempt count; the preflight retry only ever
  // follows attempt 1, so both paths land on the same numbering.
  const priorResearchAttempt =
    isObjectRecord(state.lastRun) &&
    state.lastRun.mode === mode &&
    state.lastRun.etDate === firedEtDate &&
    typeof state.lastRun.researchAttempt === "number"
      ? state.lastRun.researchAttempt
      : 0;
  const attempt = {
    ...(mode === "day" && context.options.researchPlan
      ? {
          researchAttempt: retryDue
            ? Math.min(priorResearchAttempt + 1, FINANCE_RESEARCH_QUOTA_MAX_ATTEMPTS)
            : 1,
        }
      : {}),
    runId: randomUUID(),
    firedAt: new Date(startedAt).toISOString(),
    etDate: firedEtDate,
    mode,
    directory,
    rootSource: context.root.source,
    timeoutMs: context.options.timeoutMs,
  };
  const legacyClaim = path.join(directory, `daily-cycle-${attempt.etDate}-${mode}.json`);
  if (
    fs.existsSync(legacyClaim) ||
    (state.lastFired[mode] === attempt.etDate && !retryDue) ||
    state.lastStatus[mode] === "running"
  ) {
    process.stderr.write("cycle blocked: existing attempt requires reconciliation before replay\n");
    return false;
  }
  // Persist before spawning, for both scheduled and manual attempts. A crash is
  // uncertain execution, not permission to repeat a possible venue action.
  state.lastFired[mode] = attempt.etDate;
  state.lastStatus[mode] = "running";
  state.lastRun = { ...attempt, status: "running" };
  writeFinanceSchedulerState(directory, state);
  let dayPreflightProgressFailure: { error: unknown } | undefined;
  try {
    writeSchedulerProgress(context, "cycle");
  } catch (error) {
    if (mode !== "day" || !context.options.researchPlan) {
      throw error;
    }
    dayPreflightProgressFailure = { error };
  }
  const portfolioPlanPath = path.join(directory, FINANCE_RESEARCH_PORTFOLIO_PLAN_FILENAME);
  const research =
    mode === "day" && context.options.researchPlan
      ? dayPreflightProgressFailure
        ? failedDayResearchPreflight("read_failed", dayPreflightProgressFailure.error)
        : await runDayResearchPreflight({
            context,
            attempt,
            portfolioPlanPath,
          })
      : undefined;
  const researchPayload = (() => {
    if (!research?.ok) {
      return undefined;
    }
    try {
      const payload = JSON.parse(research.stdout) as {
        status?: unknown;
        portfolioPlanWritten?: unknown;
        portfolioPlanWrite?: {
          path?: unknown;
          sha256?: unknown;
          asOf?: unknown;
          accountId?: unknown;
          venue?: unknown;
        };
        portfolioPlan?: unknown;
        portfolioAbstention?: unknown;
        controllerHandoff?: unknown;
        plan?: { asOf?: unknown };
        gates?: { id?: unknown; passed?: unknown }[];
      };
      if (
        payload.status !== "candidate" ||
        !inspectFinanceResearchControllerHandoff(
          payload.controllerHandoff,
          research.controllerHandoff,
        ) ||
        payload.plan?.asOf !== attempt.firedAt ||
        !Array.isArray(payload.gates) ||
        !payload.gates.every((gate) => gate?.passed === true) ||
        !["source", "committee", "quality", "module_execution"].every((id) =>
          payload.gates?.some((gate) => gate.id === id && gate.passed === true),
        )
      ) {
        return undefined;
      }
      return payload;
    } catch {
      return undefined;
    }
  })();
  const planWrite = researchPayload?.portfolioPlanWrite;
  const producerPlanBound =
    planWrite?.path === portfolioPlanPath &&
    typeof planWrite.sha256 === "string" &&
    /^[a-f0-9]{64}$/u.test(planWrite.sha256) &&
    planWrite.asOf === attempt.firedAt &&
    research?.portfolioScope !== undefined &&
    planWrite.accountId === research.portfolioScope.accountId &&
    planWrite.venue === research.portfolioScope.venue;
  const researchAbstention = (() => {
    if (
      !researchPayload ||
      !producerPlanBound ||
      researchPayload.portfolioPlanWritten !== portfolioPlanPath ||
      researchPayload.portfolioPlan !== undefined
    ) {
      return undefined;
    }
    try {
      const abstention = financeResearchPortfolioAbstentionSchema.parse(
        researchPayload.portfolioAbstention,
      );
      const bytes = fs.readFileSync(portfolioPlanPath);
      if (createHash("sha256").update(bytes).digest("hex") !== planWrite?.sha256) {
        return undefined;
      }
      const plan = financePortfolioPlanSchema.parse(JSON.parse(bytes.toString("utf8")));
      validateFinancePortfolioPlan(plan, attempt.firedAt, research.portfolioScope?.venue ?? "");
      if (
        plan.asOf !== attempt.firedAt ||
        plan.accountId !== research.portfolioScope?.accountId ||
        plan.venue !== research.portfolioScope?.venue ||
        plan.candidates.length !== 0 ||
        plan.allocations.some((allocation) => allocation.budgetFraction !== 0)
      ) {
        return undefined;
      }
      return abstention;
    } catch {
      return undefined;
    }
  })();
  const researchAccepted =
    research === undefined ||
    (researchPayload !== undefined &&
      researchPayload.portfolioAbstention === undefined &&
      researchPayload.portfolioPlan === undefined &&
      researchPayload.portfolioPlanWritten === portfolioPlanPath &&
      producerPlanBound);
  const result = researchAccepted
    ? await runScheduledCycleProcess(context, "execution", {
        argv: [
          "--import",
          "tsx",
          CYCLE_SCRIPT,
          "--json",
          "--mode",
          mode,
          "--dir",
          directory,
          ...(research
            ? [
                "--portfolio-plan",
                portfolioPlanPath,
                "--portfolio-plan-sha256",
                String(planWrite?.sha256),
                "--portfolio-plan-parent-run",
                attempt.runId,
                "--portfolio-plan-as-of",
                attempt.firedAt,
                "--portfolio-plan-account",
                String(planWrite?.accountId),
              ]
            : []),
          // Night mode must not place orders, but it still needs the venue equity:
          // nightly settlement/tuning/reflection are priced against the real account,
          // and stripping --equity-from-venue silently fell back to the $100k default.
          // Keep the read-only equity flag in both modes; strip only --place at night.
          ...context.options.extraArgs.filter((arg) => mode === "day" || arg !== "--place"),
        ],
        cwd: REPO_ROOT,
        timeoutMs: context.options.timeoutMs,
        signal: context.signal,
      })
    : research;
  let cycleAccepted = researchAccepted && result.ok && cycleOutputSucceeded(result.stdout);
  let settlement: PinnedNightSettlement | undefined;
  let nightSettlementFailure: { status: "invalid"; reason: string } | undefined;
  if (mode === "night" && cycleAccepted) {
    try {
      settlement = parseNightSettlement(result.stdout, directory);
    } catch (error) {
      cycleAccepted = false;
      nightSettlementFailure = {
        status: "invalid",
        reason: (error instanceof Error ? error.message : String(error)).slice(0, 500),
      };
    }
  }
  const intradayCloseCapture = settlement
    ? await captureFinanceIntradayCloseBars({
        directory,
        sessionDate: attempt.etDate,
        intraday: context.options.intraday,
        resolveMarketSession: context.resolveMarketSession,
        signal: context.signal,
      })
    : undefined;
  const universeSelection =
    mode === "night" && !context.signal.aborted
      ? await refreshFinanceUniverseSelection({ context, attempt })
      : undefined;
  const tuningLifecycle = settlement
    ? runNightTuning({ directory, firedAt: attempt.firedAt, settlement })
    : undefined;
  const reviewSettlement = nightSettlementFailure
    ? undefined
    : (settlement ??
      (mode === "night"
        ? unavailableNightSampleSettlement(result, directory, attempt.firedAt)
        : undefined));
  const nightReview =
    reviewSettlement && context.options.researchPlan
      ? await runNightResearchReview({
          context,
          attempt,
          settlement: reviewSettlement,
        })
      : undefined;
  const nightReviewAccepted = nightReview === undefined || nightReview.acceptance.ok;
  // A night-review timeout is a diagnostic gap, not a trading halt (repo contract,
  // failure isolation): the review process was killed before its own budget, so the
  // cycle's settlement/universe/tuning work is still valid. Record the degradation on
  // the receipt but do not fail the whole cycle for a slow auxiliary read.
  const nightReviewTimedOut =
    nightReview !== undefined && !nightReview.acceptance.ok && nightReview.status === "timed_out";
  // Classify the research stop so the state can tell a quota pause from a quality
  // refusal. The night review is recorded but not auto-resumed: replaying a night
  // cycle re-runs settlement, universe selection and tuning, which needs its own
  // per-mode replay-safety analysis before it may repeat.
  const researchFailure =
    (research ? readFinanceResearchFailure(research.stdout) : undefined) ??
    (nightReview ? readFinanceResearchFailure(nightReview.stdout) : undefined);
  const accepted =
    researchAbstention !== undefined ||
    (cycleAccepted &&
      (tuningLifecycle?.ok ?? true) &&
      (nightReviewAccepted || nightReviewTimedOut));
  const record = {
    ...attempt,
    ...result,
    ok: accepted,
    cycleExitCode: result.exitCode,
    exitCode: !accepted && result.exitCode === 0 ? 2 : result.exitCode,
    status: result.ok && !accepted ? ("failed" as const) : result.status,
    durationMs: Date.now() - startedAt,
    completedAt: new Date().toISOString(),
    execution: researchAccepted
      ? describeFinanceCycleExecution(result.stdout, context.options.extraArgs, mode)
      : {
          ...describeFinanceCycleExecution("", context.options.extraArgs, mode),
          outcome: "not_run",
          blockReason: researchAbstention
            ? "research_no_allocation"
            : research?.controllerEvidenceStatus === "invalid_scope"
              ? "controller_evidence_invalid_scope"
              : research?.controllerEvidenceStatus === "invalid_config"
                ? "controller_evidence_invalid_config"
                : research?.controllerEvidenceStatus === "read_failed"
                  ? "controller_evidence_read_failed"
                  : "research_plan_not_accepted",
        },
    ...(research
      ? {
          researchPlanRefresh: {
            ok: researchAccepted || researchAbstention !== undefined,
            status: research.status,
            exitCode: research.exitCode,
            planPath: researchAccepted || researchAbstention ? portfolioPlanPath : null,
            ...((researchAccepted || researchAbstention) && planWrite
              ? { portfolioPlanWrite: planWrite }
              : {}),
            ...(research.controllerEvidenceStatus
              ? { controllerEvidenceStatus: research.controllerEvidenceStatus }
              : {}),
            ...(researchAbstention ? { abstention: researchAbstention } : {}),
            ...(research.feedback ? { feedback: research.feedback } : {}),
            processResult: research,
          },
        }
      : {}),
    ...(nightReview
      ? {
          nightReview: {
            ok: nightReviewAccepted,
            degraded: nightReviewTimedOut,
            acceptance: nightReview.acceptance,
            status: nightReview.status,
            exitCode: nightReview.exitCode,
            evidencePath: path.join(directory, `night-review-evidence-${attempt.etDate}.json`),
            receiptPersisted: inspectFinanceResearchReceiptPersistence(nightReview.stdout),
            processResult: nightReview,
          },
        }
      : {}),
    ...(researchFailure ? { researchFailure } : {}),
    ...(intradayCloseCapture ? { intradayCloseCapture } : {}),
    ...(universeSelection ? { universeSelection } : {}),
    ...(tuningLifecycle ? { tuningLifecycle } : {}),
    ...(settlement?.sampleSource ? { nightSampleSourceRead: settlement.sampleSource } : {}),
    ...(nightSettlementFailure ? { nightSettlementFailure } : {}),
  };

  if (record.ok) {
    state.lastSucceeded[mode] = attempt.etDate;
  }
  state.lastStatus[mode] = record.status;
  state.lastRun = record;
  writeFinanceSchedulerState(directory, state);
  fs.appendFileSync(path.join(directory, RUNS_LOG), `${JSON.stringify(record)}\n`);
  process.stdout.write(
    `[${record.firedAt}] ${mode} status=${record.status} execution=${record.execution.outcome} venue=${record.execution.venue} exit=${record.exitCode} ${record.durationMs}ms\n`,
  );
  if (!record.ok) {
    process.stderr.write(`${record.status}: ${record.stderr.slice(0, 2000)}\n`);
  }
  return record.ok;
}

export async function runFinanceRetiredIntradayExitTick(context: CycleContext): Promise<void> {
  const args = context.options.extraArgs;
  if (
    context.options.intraday?.placementRequested &&
    context.options.intraday.instrumentSource !== "explicit" &&
    context.resolveMarketSession
  ) {
    try {
      // Only stock target discovery is skipped; the account/maintenance lanes run separately.
      const session = await resolveFinanceIntradayCashSession({
        resolveMarketSession: context.resolveMarketSession,
        signal: context.signal,
      });
      if (session.status !== "cash_session_open") {
        process.stdout.write(
          `[${new Date().toISOString()}] retired intraday monitor=${session.status}\n`,
        );
        return;
      }
      const policyIndex = args.indexOf("--execution-policy");
      if (policyIndex < 0 || !args[policyIndex + 1]) {
        throw new Error("retired exits require an execution policy");
      }
      const policy: unknown = JSON.parse(fs.readFileSync(args[policyIndex + 1], "utf8"));
      const parsedPolicy = financeAlpacaCyclePolicySchema.parse(policy);
      const retiredTargets = await readFinanceRetiredIntradayExitTargets(
        context.root.directory,
        parsedPolicy.accountId,
      );
      const dynamicTargets =
        context.options.intraday?.instrumentSource === "system_universe" &&
        context.options.intraday.strategyContract
          ? await readFinanceDynamicIntradayExitTargets(
              context.root.directory,
              parsedPolicy.accountId,
              context.options.intraday.scope?.kind === "system_universe"
                ? context.options.intraday.instruments
                : [],
            )
          : [];
      const targets = [...retiredTargets, ...dynamicTargets];
      for (const target of targets) {
        if (context.signal.aborted) {
          break;
        }
        let exitController: ReturnType<typeof createFinanceAlpacaCycleController>;
        let result: Awaited<ReturnType<typeof runFinanceIntradayMonitorTick>>;
        try {
          exitController = createFinanceAlpacaCycleController({
            directory: context.root.directory,
            ...(args.includes("--place")
              ? {
                  protectedReductionRecoveryTransport: createFinanceWriteTransport({
                    directory: context.root.directory,
                  }),
                }
              : {}),
            policy,
            instruments: [target.instrument],
            feed: target.contract.feed,
            maxAgeMs: numericExtra(args, "--execution-max-age-ms"),
          });
          result = await runFinanceIntradayMonitorTick({
            directory: context.root.directory,
            accountId: exitController.accountId,
            instrument: target.instrument,
            exitOnly: true,
            intervalSeconds: target.contract.intervalSeconds,
            feed: target.contract.feed,
            openingRangeBars: target.contract.openingRangeBars,
            rewardRisk: target.contract.rewardRisk,
            strategyContract: target.contract,
            scope:
              context.options.intraday?.instrumentSource === "system_universe" &&
              target.contract.paperUniverseScope === "fresh_us_equity_selection_v1"
                ? { kind: "managed_position_exit" }
                : { kind: "strategy_universe" },
            resolveMarketSession: context.resolveMarketSession,
            signal: context.signal,
          });
        } catch (error) {
          if (context.signal.aborted) {
            throw error;
          }
          // A target's preparation failure must not starve unrelated owned exits.
          // Execution stays outside this catch so an unknown order still stops the cycle.
          process.stderr.write(
            `[${new Date().toISOString()}] retired intraday ${target.instrument} monitor failed: ${error instanceof Error ? error.message : String(error)}\n`,
          );
          continue;
        }
        if ("decision" in result && "outcome" in result && result.outcome) {
          const artifactEvidence = await recordFinanceIntradayResult({
            workspaceDir: process.env.OPENCLAW_WORKSPACE_DIR?.trim() || DEFAULT_WORKSPACE_DIR,
            directory: context.root.directory,
            accountId: exitController.accountId,
            venue: "alpaca:paper",
            decision: result.decision,
            outcome: result.outcome,
            signal: context.signal,
          });
          if (artifactEvidence.status === "unavailable") {
            process.stderr.write(`finance result recording gap: ${artifactEvidence.reason}\n`);
          }
        }
        if (
          (result.status === "decision_recorded" ||
            result.status === "decision_pending_execution") &&
          result.decision.input.action === "sell"
        ) {
          const execution = await executeFinanceIntradayDecision({
            directory: context.root.directory,
            decision: result.decision,
            controller: exitController,
            caps: {
              maxOrderNotional: numericExtra(args, "--max-order-notional"),
              maxInstrumentNotional: numericExtra(args, "--max-instrument-notional"),
              maxOrdersPerRun: numericExtra(args, "--max-orders"),
            },
            capsFromEquity: true,
            signal: context.signal,
          });
          {
            const artifactEvidence = await recordFinanceIntradayResult({
              workspaceDir: process.env.OPENCLAW_WORKSPACE_DIR?.trim() || DEFAULT_WORKSPACE_DIR,
              directory: context.root.directory,
              accountId: exitController.accountId,
              venue: "alpaca:paper",
              decision: result.decision,
              outcome: execution.outcome,
              signal: context.signal,
            });
            if (artifactEvidence.status === "unavailable") {
              process.stderr.write(`finance result recording gap: ${artifactEvidence.reason}\n`);
            }
          }
          process.stdout.write(
            `[${new Date().toISOString()}] retired intraday ${target.instrument} execution=${execution.status}\n`,
          );
        } else {
          process.stdout.write(
            `[${new Date().toISOString()}] retired intraday ${target.instrument} monitor=${result.status}\n`,
          );
        }
      }
    } catch (error) {
      process.stderr.write(
        `retired intraday exit cycle failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }
}

/** Last skip notice written by the resident loop; suppresses unchanged repeats only. */
let lastIntradaySkipNotice: string | undefined;

async function resolveIntradayRuntimeOptions(
  directory: string,
  options: SchedulerOptions,
): Promise<SchedulerOptions> {
  let runtimeOptions = options;
  if (options.command === "loop" && options.intraday) {
    let contracts: readonly FinanceIntradayActiveRuleContract[] = [];
    try {
      const resolved = await resolveActiveIntradayRules(directory, options.intraday);
      contracts = resolved.contracts;
      // A skipped rule is a durable fact about today's activation, not a silent downgrade;
      // repeat the notice only when the set changes so a resident loop stays readable.
      const notice = resolved.skipped.map((entry) => `${entry.ruleId}:${entry.reason}`).join(",");
      if (notice && notice !== lastIntradaySkipNotice) {
        process.stdout.write(
          `[${new Date().toISOString()}] intraday strategy rules skipped ${notice}\n`,
        );
      }
      lastIntradaySkipNotice = notice || undefined;
    } catch (error) {
      process.stderr.write(
        `intraday strategy resolution unavailable; monitoring and placement disabled: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      runtimeOptions = {
        ...options,
        intraday: {
          ...options.intraday,
          instruments: [],
          executionInstruments: [],
          place: false,
          placementEligibility: "active_rule_unavailable",
          strategyContract: undefined,
          strategyContracts: undefined,
          scope: undefined,
        },
      };
    }
    const strategyContract = contracts[0];
    if (strategyContract) {
      const union = (lists: readonly (readonly string[])[]) =>
        Object.freeze([
          ...new Set(lists.flatMap((list) => list.map((instrument) => instrument.toUpperCase()))),
        ]);
      let instruments: readonly string[] = [];
      let executionInstruments: readonly string[] = [];
      let scope: FinanceIntradayMonitorScope | undefined;
      let universeUnavailable = false;
      if (options.intraday.instrumentSource === "active_rule") {
        instruments = union(contracts.map((contract) => contract.instruments));
        executionInstruments = instruments;
        scope = { kind: "strategy_universe" };
      } else if (options.intraday.instrumentSource === "explicit") {
        instruments = options.intraday.instruments;
        scope = { kind: "explicit_diagnostic" };
      } else {
        try {
          const snapshot = readFinanceResearchEquityUniverseSnapshot(
            directory,
            new Date().toISOString(),
          );
          assertUniverseSnapshotNotSupersededByFailure(directory, snapshot);
          instruments = snapshot.selected;
          // Placement follows the union of every contract's own Paper universe; each
          // contract still filters its entries inside the monitor.
          executionInstruments = union(
            contracts.map((contract) =>
              financeIntradayExecutionUniverse(contract, snapshot.selected),
            ),
          );
          scope = {
            kind: "system_universe",
            universeSnapshotRef: caseflowFingerprint(snapshot),
            selectedInstruments: snapshot.selected,
          };
        } catch (error) {
          universeUnavailable = true;
          // Preserve the last observed symbols for monitor-only work. The missing scope
          // and empty executionInstruments below keep them out of entry authority.
          instruments = options.intraday.instruments;
          process.stderr.write(
            `intraday system universe unavailable; no static fallback candidates: ${error instanceof Error ? error.message : String(error)}\n`,
          );
        }
      }
      const eligibleContracts = contracts.filter(
        (contract) => contract.eligibility.automatedPaperPlacementAllowed,
      );
      const placementEligibility = !options.intraday.placementRequested
        ? "not_requested"
        : options.intraday.instrumentSource === "explicit"
          ? "explicit_diagnostic_only"
          : universeUnavailable
            ? "universe_unavailable"
            : options.intraday.instrumentSource === "system_universe" &&
                executionInstruments.length === 0
              ? "instrument_scope_mismatch"
              : (eligibleContracts[0] ?? contracts[0]).eligibility.status;
      const place =
        options.intraday.placementRequested &&
        options.intraday.instrumentSource !== "explicit" &&
        !universeUnavailable &&
        executionInstruments.length > 0 &&
        eligibleContracts.length > 0;
      runtimeOptions = {
        ...options,
        intraday: {
          ...options.intraday,
          // Analytical parameters belong to the validated active declaration. Feed and
          // interval stay bound to the original scheduler/data contract above.
          openingRangeBars: strategyContract.openingRangeBars,
          rewardRisk: strategyContract.rewardRisk,
          instruments,
          executionInstruments: place ? executionInstruments : [],
          place,
          placementEligibility,
          strategyContract,
          strategyContracts: contracts,
          ...(scope ? { scope } : {}),
        },
      };
    }
  }
  return runtimeOptions;
}

function createIntradayControllerForOptions(directory: string, options: SchedulerOptions) {
  if (options.command !== "loop" || !options.intraday?.place) {
    return undefined;
  }
  const args = options.extraArgs;
  return createFinanceAlpacaCycleController({
    directory,
    protectedReductionRecoveryTransport: createFinanceWriteTransport({ directory }),
    instruments: options.intraday.executionInstruments,
    feed: args[args.indexOf("--execution-quote-feed") + 1] as "iex" | "sip",
    maxAgeMs: numericExtra(args, "--execution-max-age-ms"),
    policy: JSON.parse(fs.readFileSync(args[args.indexOf("--execution-policy") + 1], "utf8")),
  });
}

/** Refresh the active binding before admitting this tick's new entry candidates. */
async function refreshActiveIntradayBinding(context: CycleContext): Promise<void> {
  if (
    context.options.intraday?.instrumentSource !== "active_rule" &&
    context.options.intraday?.instrumentSource !== "system_universe"
  ) {
    return;
  }
  const next = await resolveIntradayRuntimeOptions(context.root.directory, context.options);
  if (JSON.stringify(next.intraday) === JSON.stringify(context.options.intraday)) {
    return;
  }
  // Drop the old controller before assembling the replacement: a failed refresh
  // must never keep the retired universe executable.
  context.intradayController = undefined;
  context.options = next;
  try {
    context.intradayController = createIntradayControllerForOptions(context.root.directory, next);
  } catch (error) {
    context.options = {
      ...next,
      intraday: {
        ...next.intraday!,
        place: false,
        executionInstruments: [],
        placementEligibility: "controller_unavailable",
      },
    };
    process.stderr.write(
      `intraday controller refresh failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

function buildIntradayLastTickCandidate(
  instrument: string,
  observedAt: string,
  result: Record<string, unknown>,
): Record<string, unknown> {
  const decisionInput =
    isObjectRecord(result.decision) && isObjectRecord(result.decision.input)
      ? result.decision.input
      : undefined;
  const signal = isObjectRecord(result.signal) ? result.signal : decisionInput;
  const reportedInstrument = typeof signal?.instrument === "string" ? signal.instrument : undefined;
  const symbolMatches = reportedInstrument === undefined || reportedInstrument === instrument;
  const status = FINANCE_SCHEDULER_INTRADAY_MONITOR_STATUSES.some(
    (candidate) => candidate === result.status,
  )
    ? result.status
    : "invalid_result";
  return {
    instrument,
    observedAt,
    monitorStatus: symbolMatches ? status : "invalid_result",
    ...(!symbolMatches
      ? { reason: "monitor_result_invalid" }
      : {
          ...(typeof result.reason === "string" ? { reason: result.reason } : {}),
          ...(signal &&
          (signal.action === "buy" || signal.action === "sell" || signal.action === "hold")
            ? { action: signal.action }
            : {}),
          ...(typeof signal?.reason === "string" ? { reason: signal.reason } : {}),
          ...(typeof signal?.referencePriceAt === "string"
            ? { referenceTime: signal.referencePriceAt }
            : {}),
          ...(isObjectRecord(result.outcome) && typeof result.outcome.status === "string"
            ? { outcomeStatus: result.outcome.status }
            : {}),
        }),
  };
}

export async function reconcileResidentAlpacaAccount(
  context: CycleContext,
  source: "idle" | "stream",
) {
  context.lastIdleReconciliationAtMs = Date.now();
  context.observeAccountReconciliation?.({
    source,
    phase: "started",
    observedAt: new Date().toISOString(),
  });
  try {
    let readiness: string;
    let accountId: string;
    let reasons: readonly string[] = [];
    let issues: readonly string[] = [];
    let differences: readonly { instrument: string; unexplainedQuantity: number }[] = [];
    if (context.intradayController) {
      const refreshed = await context.intradayController.inspectReconciliation(context.signal);
      readiness = refreshed.readiness.status;
      reasons = refreshed.readiness.reasons;
      issues = refreshed.issues ?? [];
      differences = refreshed.differences ?? [];
      accountId = context.intradayController.accountId;
    } else {
      const refreshed = await syncConfiguredAlpacaPaperHistory({
        directory: context.root.directory,
        signal: context.signal,
      });
      readiness = refreshed.accountReconciliation.status;
      issues = refreshed.accountReconciliation.issues;
      differences = refreshed.accountReconciliation.differences;
      accountId = refreshed.accountId;
    }
    context.signal.throwIfAborted();
    context.observeAccountReconciliation?.({
      source,
      phase: "readback",
      observedAt: new Date().toISOString(),
      readiness,
      reasons,
      issues,
    });
    const detail = [
      reasons.length > 0 ? `reasons=${reasons.join(",")}` : "",
      issues.length > 0 ? `issues=${issues.join(",")}` : "",
      differences.length > 0
        ? `differences=${differences
            .map((row) => `${row.instrument}:${row.unexplainedQuantity}`)
            .join(",")}`
        : "",
    ]
      .filter(Boolean)
      .join(" ");
    process.stdout.write(
      `[${new Date().toISOString()}] ${source} broker reconciliation=${readiness} account=${accountId}${detail ? ` ${detail}` : ""}\n`,
    );
    await maintainAfterSuccessfulReconciliation(context, readiness);
    return readiness;
  } catch (error) {
    context.observeAccountReconciliation?.({
      source,
      phase: "failed",
      observedAt: new Date().toISOString(),
      error,
    });
    throw error;
  }
}

async function maintainAfterSuccessfulReconciliation(context: CycleContext, readiness: string) {
  const now = Date.now();
  if (
    (readiness !== "reconciled" && readiness !== "ready") ||
    context.signal.aborted ||
    (context.lastHistoricalMaintenanceAtMs !== undefined &&
      now - context.lastHistoricalMaintenanceAtMs < FINANCE_IDLE_RECONCILIATION_INTERVAL_MS)
  ) {
    return;
  }
  // Both stream and idle readbacks share the account lane. Mark before awaiting
  // so failed maintenance cannot become a hot loop on frequent stream events.
  context.lastHistoricalMaintenanceAtMs = now;
  try {
    // The scheduler already owns its process lock and the account lane here.
    // Resume one bounded journal projection batch, without scheduling a model run.
    initializeFinanceSchedulerDatabase(context.root.directory);
  } catch {
    process.stderr.write(
      "scheduler decision history maintenance unavailable; history remains unverified\n",
    );
  }
  try {
    await runHistoricalMaintenanceAfterReconciliation(context);
  } catch {
    context.historicalMaintenance = {
      observedAt: new Date().toISOString(),
      status: context.signal.aborted ? "cancelled" : "unavailable",
      decisionCount: 0,
      unknownCount: 0,
    };
    if (!context.signal.aborted) {
      process.stderr.write(
        "historical position maintenance unavailable; durable recovery remains owned by maintenance\n",
      );
    }
  }
}

async function runHistoricalMaintenanceAfterReconciliation(context: CycleContext): Promise<void> {
  const args = context.options.extraArgs;
  const value = (flag: string) => {
    const index = args.indexOf(flag);
    return index < 0 ? undefined : args[index + 1];
  };
  const policyPath = value("--execution-policy");
  const authorization = readFinanceSchedulerPolicyAuthorization(policyPath);
  const maxOrderNotional = numericExtra(args, "--max-order-notional");
  const maxInstrumentNotional = numericExtra(args, "--max-instrument-notional");
  const maxOrdersPerRun = numericExtra(args, "--max-orders");
  const maxAgeMs = numericExtra(args, "--execution-max-age-ms");
  const feed = value("--execution-quote-feed");
  if (
    context.signal.aborted ||
    !args.includes("--place") ||
    value("--venue") !== "alpaca" ||
    !policyPath ||
    authorization.authorizationMode === "unknown" ||
    (authorization.expiresAt !== null && Date.parse(authorization.expiresAt) <= Date.now()) ||
    ![maxOrderNotional, maxInstrumentNotional, maxOrdersPerRun, maxAgeMs].every(
      (cap) => Number.isFinite(cap) && cap > 0,
    ) ||
    !Number.isSafeInteger(maxOrdersPerRun) ||
    (feed !== "iex" && feed !== "sip")
  ) {
    context.historicalMaintenance = {
      observedAt: new Date().toISOString(),
      status: "not_authorized",
      decisionCount: 0,
      unknownCount: 0,
    };
    return;
  }
  const policy: unknown = JSON.parse(fs.readFileSync(policyPath, "utf8"));
  const result = await runFinanceHistoricalPositionMaintenance({
    directory: context.root.directory,
    policy,
    budget: {
      automation: "unattended",
      allowedInstruments: [FINANCE_RISK_BUDGET_ANY_INSTRUMENT],
      maxOrderNotional,
      maxInstrumentNotional,
      maxOrdersPerRun,
    },
    feed,
    maxAgeMs,
    signal: context.signal,
  });
  context.historicalMaintenance = {
    observedAt: result.observedAt,
    status: result.status,
    decisionCount: result.decisions.length,
    unknownCount: result.decisions.filter((decision) => decision.status === "unknown").length,
  };
}

async function runTradingTick(context: CycleContext, shouldYield?: () => boolean): Promise<void> {
  const work = () => runTradingTickOnAccountLane(context, shouldYield);
  return context.reconciliationWake ? context.reconciliationWake.run(work) : work();
}

async function reconcileIdleAccountIfDue(context: CycleContext): Promise<void> {
  const args = context.options.extraArgs;
  const venueIndex = args.indexOf("--venue");
  const idleReconciliationEnabled =
    args.includes("--sync-alpaca-history") && venueIndex >= 0 && args[venueIndex + 1] === "alpaca";
  const now = Date.now();
  if (
    !context.signal.aborted &&
    idleReconciliationEnabled &&
    (context.lastIdleReconciliationAtMs === undefined ||
      now - context.lastIdleReconciliationAtMs >= FINANCE_IDLE_RECONCILIATION_INTERVAL_MS)
  ) {
    // Record the attempt time before awaiting so a failing broker cannot turn the
    // one-minute scheduler heartbeat into an unbounded retry loop. The next
    // bounded attempt happens after the same interval; placement still performs
    // its own fresh reconciliation immediately before any order.
    try {
      await reconcileResidentAlpacaAccount(context, "idle");
    } catch (error) {
      if (!context.signal.aborted) {
        process.stderr.write(
          `[${new Date().toISOString()}] idle broker reconciliation failed: ${error instanceof FinanceAccountReadError ? JSON.stringify(error.diagnostic) : error instanceof FinanceExecutionSafetyFactsError ? error.category : JSON.stringify(financeReadFailureDiagnostic(error))}\n`,
        );
      }
    }
  }
}

/** Keep owned-position monitoring ahead of discovery, including when a slow scan crosses a bar. */
export async function* financeIntradayMonitorOrder(options: {
  instruments: readonly string[];
  intervalSeconds: number;
  readOwnedInstruments: () => Promise<readonly string[]>;
  onBarChange?: () => Promise<void>;
  signal: AbortSignal;
  now?: () => number;
  /** Yield only between completed operations; the caller retains the queue. */
  shouldYield?: () => boolean;
  onYield?: (pending: readonly string[]) => void;
}): AsyncGenerator<string> {
  const allowed = new Set(options.instruments);
  let pending = [...allowed];
  let observedBar: number | undefined;
  let dispatched = 0;
  const now = options.now ?? Date.now;
  while (pending.length && !options.signal.aborted) {
    const bar = Math.floor(now() / (options.intervalSeconds * 1_000));
    if (bar !== observedBar) {
      if (observedBar !== undefined) {
        // Out-of-universe and retired holdings retain their original exit owner.
        await options.onBarChange?.();
      }
      if (options.signal.aborted) {
        return;
      }
      const owned = await options.readOwnedInstruments();
      if (options.signal.aborted) {
        return;
      }
      // Revisit owned positions once per bar: a prior hold/refusal must not make
      // them wait for an entire universe scan after pre-close becomes actionable.
      pending = [...new Set([...owned.filter((symbol) => allowed.has(symbol)), ...pending])];
      observedBar = bar;
    }
    // Keep one initial operation for owned-position monitoring. A due phase or
    // finished research child can then reclaim scheduling without aborting a trade.
    if (dispatched > 0 && options.shouldYield?.()) {
      options.onYield?.([...pending]);
      return;
    }
    const instrument = pending.shift();
    if (instrument !== undefined) {
      dispatched++;
      yield instrument;
    }
  }
}

async function runTradingTickOnAccountLane(
  context: CycleContext,
  shouldYield?: () => boolean,
): Promise<void> {
  await refreshActiveIntradayBinding(context);
  await reconcileIdleAccountIfDue(context);
  await runFinanceRetiredIntradayExitTick(context);
  if (context.options.intraday) {
    const executionInstruments = new Set(context.options.intraday.executionInstruments);
    // Process executable instruments before spending this tick on research monitoring.
    const instruments = context.options.intraday.instruments.toSorted(
      (left, right) =>
        Number(executionInstruments.has(right)) - Number(executionInstruments.has(left)),
    );
    // Resume deferred discovery before starting a new sweep; the generator still
    // places current owned positions first and the refreshed universe remains binding.
    const remaining =
      context.pendingIntradayInstruments?.filter((symbol) => instruments.includes(symbol)) ?? [];
    let yielded = false;
    const monitorOrder = financeIntradayMonitorOrder({
      instruments: [...new Set([...remaining, ...instruments])],
      shouldYield,
      onYield: (pending) => {
        yielded = true;
        context.pendingIntradayInstruments = pending;
      },
      intervalSeconds: context.options.intraday.intervalSeconds,
      signal: context.signal,
      onBarChange: () => runFinanceRetiredIntradayExitTick(context),
      readOwnedInstruments: async () => {
        if (!context.intradayController) {
          return [];
        }
        const records = await readFinancePositionRecords(context.root.directory);
        const book = await readFinanceIntradayOwnedPositions({
          directory: context.root.directory,
          accountId: context.intradayController.accountId,
          receipts: records.receipts,
        });
        return book.positions.filter((position) => position.quantity > 0).map((p) => p.instrument);
      },
    });
    for await (const instrument of monitorOrder) {
      if (context.signal.aborted) {
        break;
      }
      // A slow multi-symbol scan must not starve the original periodic account reader.
      await reconcileIdleAccountIfDue(context);
      if (context.signal.aborted) {
        break;
      }
      let observedAt: string;
      let monitorReturned = false;
      let executionStarted = false;
      let progressCandidate: Record<string, unknown> | undefined;
      try {
        const result = await runFinanceIntradayMonitorTick({
          directory: context.root.directory,
          ...(context.intradayController
            ? { accountId: context.intradayController.accountId }
            : {}),
          instrument,
          intervalSeconds: context.options.intraday.intervalSeconds,
          feed: context.options.intraday.feed,
          openingRangeBars: context.options.intraday.openingRangeBars,
          rewardRisk: context.options.intraday.rewardRisk,
          strategyContract: context.options.intraday.strategyContract!,
          strategyContracts: context.options.intraday.strategyContracts ?? [
            context.options.intraday.strategyContract!,
          ],
          scope: context.options.intraday.scope!,
          ...(context.resolveMarketSession
            ? { resolveMarketSession: context.resolveMarketSession }
            : {}),
          signal: context.signal,
        });
        if (
          context.intradayController &&
          "decision" in result &&
          "outcome" in result &&
          result.outcome
        ) {
          const artifactEvidence = await recordFinanceIntradayResult({
            workspaceDir: process.env.OPENCLAW_WORKSPACE_DIR?.trim() || DEFAULT_WORKSPACE_DIR,
            directory: context.root.directory,
            accountId: context.intradayController.accountId,
            venue: "alpaca:paper",
            decision: result.decision,
            outcome: result.outcome,
            signal: context.signal,
          });
          if (artifactEvidence.status === "unavailable") {
            process.stderr.write(`finance result recording gap: ${artifactEvidence.reason}\n`);
          }
        }
        monitorReturned = true;
        observedAt = new Date().toISOString();
        progressCandidate = buildIntradayLastTickCandidate(
          instrument,
          observedAt,
          result as unknown as Record<string, unknown>,
        );
        context.lastIntradayTick = normalizeFinanceSchedulerIntradayLastTick(progressCandidate, {
          instruments: context.options.intraday.instruments,
          nowMs: Date.now(),
          intervalSeconds: context.options.intraday.intervalSeconds,
        });
        if (
          result.status === "decision_recorded" ||
          result.status === "decision_pending_execution"
        ) {
          if (result.status === "decision_recorded") {
            process.stdout.write(
              `[${new Date().toISOString()}] intraday ${instrument} action=${result.signal.action} reason=${result.signal.reason} signal=${result.signal.signalId}\n`,
            );
          }
          if (
            context.options.intraday.place &&
            context.intradayController &&
            executionInstruments.has(instrument)
          ) {
            executionStarted = true;
            const execution = await executeFinanceIntradayDecision({
              directory: context.root.directory,
              decision: result.decision,
              controller: context.intradayController,
              caps: {
                maxOrderNotional: numericExtra(context.options.extraArgs, "--max-order-notional"),
                maxInstrumentNotional: numericExtra(
                  context.options.extraArgs,
                  "--max-instrument-notional",
                ),
                maxOrdersPerRun: numericExtra(context.options.extraArgs, "--max-orders"),
              },
              capsFromEquity: true,
              tradeDecisionReviewer: createIntradayTradeDecisionReviewer(
                context.options.researchPlan?.ask,
                {
                  directory: context.root.directory,
                  accountId: context.intradayController.accountId,
                  instruments: context.options.intraday.executionInstruments,
                },
              ),
              signal: context.signal,
            });
            {
              const artifactEvidence = await recordFinanceIntradayResult({
                workspaceDir: process.env.OPENCLAW_WORKSPACE_DIR?.trim() || DEFAULT_WORKSPACE_DIR,
                directory: context.root.directory,
                accountId: context.intradayController.accountId,
                venue: "alpaca:paper",
                decision: result.decision,
                outcome: execution.outcome,
                signal: context.signal,
              });
              if (artifactEvidence.status === "unavailable") {
                process.stderr.write(`finance result recording gap: ${artifactEvidence.reason}\n`);
              }
            }
            context.lastIntradayTick = normalizeFinanceSchedulerIntradayLastTick(
              {
                ...progressCandidate,
                executionStatus: execution.status,
                ...(isObjectRecord(execution.outcome) &&
                typeof execution.outcome.status === "string"
                  ? { outcomeStatus: execution.outcome.status }
                  : {}),
              },
              {
                instruments: context.options.intraday.instruments,
                nowMs: Date.now(),
                intervalSeconds: context.options.intraday.intervalSeconds,
              },
            );
            const tradeDecisionReview =
              "tradeDecisionReview" in execution ? execution.tradeDecisionReview : undefined;
            const reviewStatus = tradeDecisionReview
              ? `${tradeDecisionReview.status}/${tradeDecisionReview.decision?.decision ?? tradeDecisionReview.failureCode ?? "unknown"}`
              : "not_reached";
            process.stdout.write(
              `[${new Date().toISOString()}] intraday ${instrument} execution=${execution.status} modelReview=${reviewStatus}${tradeDecisionReview ? ` latencyMs=${tradeDecisionReview.latencyMs}` : ""}\n`,
            );
          }
        }
      } catch (error) {
        if (!monitorReturned) {
          observedAt = new Date().toISOString();
          context.lastIntradayTick = normalizeFinanceSchedulerIntradayLastTick(
            {
              instrument,
              observedAt,
              monitorStatus: "tick_failed",
              reason: "monitor_tick_failed",
            },
            {
              instruments: context.options.intraday.instruments,
              nowMs: Date.now(),
              intervalSeconds: context.options.intraday.intervalSeconds,
            },
          );
        } else if (executionStarted && progressCandidate) {
          context.lastIntradayTick = normalizeFinanceSchedulerIntradayLastTick(
            { ...progressCandidate, executionStatus: "failed" },
            {
              instruments: context.options.intraday.instruments,
              nowMs: Date.now(),
              intervalSeconds: context.options.intraday.intervalSeconds,
            },
          );
        }
        process.stderr.write(
          `[${new Date().toISOString()}] intraday ${instrument} tick failed: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      } finally {
        // A many-symbol sweep can exceed the idle progress deadline. Publish only
        // after a symbol finishes; an in-flight monitor or order must still stall
        // if it hangs. Concurrent research keeps its own cycle-stage deadline.
        if (context.progressPhase === "idle" && !context.signal.aborted) {
          writeSchedulerProgress(context, "idle");
        }
      }
    }
    if (!yielded) {
      context.pendingIntradayInstruments = undefined;
    }
  }
}

function scheduledCycleDue(context: CycleContext): boolean {
  const clock = financeEtClock(new Date());
  const state = readFinanceSchedulerState(context.root.directory);
  return DEFAULT_FINANCE_CYCLE_SLOTS.some(
    (slot) =>
      isFinanceCycleSlotDue(slot, clock, state.lastFired) ||
      (slot.mode === "day" &&
        Boolean(context.options.researchPlan) &&
        financeResearchPreflightRetryDue(state, new Date())),
  );
}

/**
 * Produce a resumption / catch-up brief on startup and on a detected gap, without
 * ever changing trading or gate state. The brief is read-only evidence: it records
 * holdings, last-known market state, and what happened during the absence window so
 * the operator (human or automated) can re-ground the system before thinking again.
 * It is deliberately not injected into any research or decision cycle.
 */
async function maybeRunResumptionBrief(
  context: CycleContext,
  trigger: "startup" | "gap",
): Promise<void> {
  if (context.signal.aborted) {
    return;
  }
  try {
    const now = new Date().toISOString();
    const sessionDate = latestCompletedWeekdaySessionDate(now);
    const due =
      trigger === "startup" ||
      isResumptionBriefDue({ directory: context.root.directory, now, sessionDate });
    if (!due) {
      return;
    }
    const brief = await buildFinanceResumptionBrief({
      directory: context.root.directory,
      signal: context.signal,
      trigger,
    });
    const { markdownPath } = writeFinanceResumptionBrief(context.root.directory, brief);
    process.stderr.write(
      `resumption brief (${trigger}): ${brief.holdings.positionCount} holdings, ` +
        `${brief.openQuestions.length} open questions, absence ${brief.absence.durationMs}ms -> ${markdownPath}\n`,
    );
  } catch (error) {
    process.stderr.write(
      `resumption brief skipped: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

/**
 * How often the resident loop refreshes ledger marks.
 *
 * Five minutes matches the intraday monitor's slowest cadence and keeps the append-only ledger
 * to a few hundred rows a day per holding. The pass is idempotent on an unchanged tape, so a
 * faster cadence would add api calls without adding observations.
 */
const FINANCE_POSITION_MARK_INTERVAL_MS = 300_000;

/**
 * Account and feed for the mark pass, taken from the same policy the cycle uses. A marking run
 * must never value a book the scheduler is not authorized to trade.
 */
function resolveFinancePositionMarking(
  options: SchedulerOptions,
): { accountId: string; feed: "iex" | "sip" } | undefined {
  const policyIndex = options.extraArgs.indexOf("--execution-policy");
  const policyPath = policyIndex < 0 ? undefined : options.extraArgs[policyIndex + 1];
  if (policyPath === undefined) {
    return undefined;
  }
  let accountId: string;
  try {
    accountId = financeAlpacaCyclePolicySchema.parse(
      JSON.parse(fs.readFileSync(policyPath, "utf8")),
    ).accountId;
  } catch (error) {
    process.stderr.write(
      `position marking skipped: policy unreadable (${error instanceof Error ? error.message : String(error)})\n`,
    );
    return undefined;
  }
  const quoteFeedIndex = options.extraArgs.indexOf("--execution-quote-feed");
  const declaredFeed = quoteFeedIndex < 0 ? undefined : options.extraArgs[quoteFeedIndex + 1];
  return {
    accountId,
    feed: options.intraday?.feed ?? (declaredFeed === "sip" ? "sip" : "iex"),
  };
}

/**
 * Refresh marks off the scheduler's own critical path.
 *
 * Marks were only written when an order filled, so an open position kept its entry price until
 * the next fill and every valuation read looked stale. This pass runs in flight, like the source
 * heartbeat: a failed price read is diagnostic degradation, never a reason to hold the trading
 * loop.
 */
function startPositionMarkingIfDue(context: CycleContext): void {
  if (context.positionMarkingInFlight) {
    return;
  }
  const nowMs = Date.now();
  if (
    context.lastPositionMarkingAtMs !== undefined &&
    nowMs - context.lastPositionMarkingAtMs < FINANCE_POSITION_MARK_INTERVAL_MS
  ) {
    return;
  }
  const config = resolveFinancePositionMarking(context.options);
  if (config === undefined) {
    return;
  }
  context.positionMarkingInFlight = true;
  // Record the attempt, not the outcome: a degraded read still costs a request, and retrying
  // on the next 60s tick would turn one outage into a request storm.
  context.lastPositionMarkingAtMs = nowMs;
  void runFinancePositionMarkingPass(context.root.directory, {
    accountId: config.accountId,
    venue: "alpaca:paper",
    feed: config.feed,
    signal: context.signal,
  }).then(
    (outcome) => {
      context.positionMarkingInFlight = false;
      if (outcome.status === "unavailable") {
        process.stderr.write(`position marking degraded: ${outcome.diagnostic ?? "unavailable"}\n`);
      }
    },
    (error: unknown) => {
      context.positionMarkingInFlight = false;
      if (context.signal.aborted) {
        return;
      }
      process.stderr.write(
        `position marking failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    },
  );
}

async function tick(context: CycleContext): Promise<void> {
  await runTradingTick(context, () => scheduledCycleDue(context));
  for (const slot of DEFAULT_FINANCE_CYCLE_SLOTS) {
    if (context.signal.aborted) {
      break;
    }
    // Re-read time and state after each cycle; a long day cycle can cross midnight.
    const clock = financeEtClock(new Date());
    const state = readFinanceSchedulerState(context.root.directory);
    if (
      isFinanceCycleSlotDue(slot, clock, state.lastFired) ||
      (slot.mode === "day" &&
        context.options.researchPlan &&
        financeResearchPreflightRetryDue(state, new Date()))
    ) {
      await fire(context, slot.mode);
    }
  }
  // Recovery has its existing bounded child and must not delay an already-due phase.
  await recoverFinanceUniverseIfNeeded(context);
  // Marks are the input to every valuation read, and the book only ever refreshed them on a
  // fill. Refresh them here on an interval, in flight, so a slow price source cannot delay the
  // next trading decision.
  startPositionMarkingIfDue(context);
  // Diagnostic provider probes must not hold the resident scheduling loop open. A
  // degraded source may take several bounded timeout batches, but that work is independent
  // of the next scheduler tick and trading decision.
  if (context.options.sourceHeartbeatEnabled && !context.sourceHeartbeatInFlight) {
    context.sourceHeartbeatInFlight = true;
    void heartbeat(context).then(
      () => {
        context.sourceHeartbeatInFlight = false;
      },
      (error: unknown) => {
        context.sourceHeartbeatInFlight = false;
        process.stderr.write(
          `source-heartbeat task failed: ${error instanceof Error ? error.message : "unknown error"}\n`,
        );
      },
    );
  }
}

async function detach(root: FinanceStateDir, options: SchedulerOptions): Promise<void> {
  fs.mkdirSync(root.directory, { recursive: true });
  const log = fs.openSync(path.join(root.directory, "daily-cycle-scheduler.log"), "a", 0o600);
  try {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        fileURLToPath(import.meta.url),
        "--loop",
        "--dir",
        root.directory,
        "--cycle-timeout-ms",
        String(options.timeoutMs),
        ...(!options.sourceHeartbeatEnabled ? ["--no-source-heartbeat"] : []),
        ...(options.intraday
          ? [
              "--intraday-monitor",
              ...(options.intraday.instrumentSource === "active_rule"
                ? ["--intraday-active-rule"]
                : options.intraday.instrumentSource === "explicit"
                  ? ["--intraday-instruments", options.intraday.instruments.join(",")]
                  : []),
              "--intraday-interval-seconds",
              String(options.intraday.intervalSeconds),
              "--intraday-feed",
              options.intraday.feed,
              "--intraday-opening-range-bars",
              String(options.intraday.openingRangeBars),
              "--intraday-reward-risk",
              String(options.intraday.rewardRisk),
            ]
          : []),
        ...(options.researchPlan
          ? [
              "--research-portfolio-context",
              options.researchPlan.contextPath,
              // Pass the path when the ask came from a file: the prompt text never
              // enters an argument list, and the detached child re-reads the file.
              ...(options.researchPlan.askFile
                ? ["--research-ask-file", options.researchPlan.askFile]
                : ["--research-ask", options.researchPlan.ask]),
            ]
          : []),
        ...options.extraArgs,
      ],
      {
        cwd: REPO_ROOT,
        detached: true,
        stdio: ["ignore", log, log, "ipc"],
        env: buildDetachedServeEnv(),
      },
    );
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (child.pid) {
          killProcessTree(child.pid);
        }
        onError(new Error("scheduler startup timed out; inspect daily-cycle-scheduler.log"));
      }, 10_000);
      const cleanup = () => {
        clearTimeout(timer);
        child.removeListener("error", onError);
        child.removeListener("exit", onExit);
        child.removeListener("message", onMessage);
        if (child.connected) {
          child.disconnect();
        }
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onExit = (code: number | null) => {
        cleanup();
        reject(
          new Error(`scheduler exited before ready (${code}); inspect daily-cycle-scheduler.log`),
        );
      };
      const onMessage = (message: unknown) => {
        if (
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === "finance-scheduler-ready"
        ) {
          cleanup();
          resolve();
        }
      };
      child.once("error", onError);
      child.once("exit", onExit);
      child.on("message", onMessage);
    });
    child.unref();
    process.stdout.write(`detached scheduler ready pid=${child.pid}\n`);
  } finally {
    fs.closeSync(log);
  }
}

const RUNTIME_IDENTITY_FILE = "runtime-identity.json";

/**
 * Record what this process actually loaded. "Committed" and "running" are separate
 * evidence layers; without this file the only way to compare them is guesswork.
 * Best effort: a missing git worktree or a read-only state directory must not stop
 * an otherwise valid run, so failures are reported and ignored.
 */
/** Current checkout commit; null when the deployment has no readable git worktree. */
function readCurrentGitHead(): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Paths whose changes require restarting the scheduler. Unrelated commits must not
 * report drift: a check that always fires is a check nobody reads.
 */
const SCHEDULER_RELEVANT_PATHS = [
  "scripts/operator/lcx-finance-scheduler.ts",
  "scripts/operator/lcx-finance-daily-cycle.ts",
  "src/agents",
  "src/infra",
  "ops/prompts",
] as const;

/** Commits since `from` that touched scheduler-relevant paths; null when unknown. */
function countRelevantCommits(from: string): number | null {
  try {
    const out = execFileSync(
      "git",
      ["rev-list", "--count", `${from}..HEAD`, "--", ...SCHEDULER_RELEVANT_PATHS],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 4000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    const count = Number(out);
    return Number.isSafeInteger(count) ? count : null;
  } catch {
    return null;
  }
}

const UNIVERSE_SELECT_SCRIPT = path.join(
  REPO_ROOT,
  "scripts",
  "operator",
  "lcx-finance-universe-select.ts",
);

const UNIVERSE_REFRESH_GUARD_FILE = "universe-refresh.json";
const UNIVERSE_REFRESH_SCRIPT_NAME = "lcx-finance-universe-select.ts";
/**
 * A refresh that is still running after this window cannot be healthy. It would hold
 * the cross-process guard forever and block every later refresh.
 */
const UNIVERSE_REFRESH_STALL_MS = 30 * 60 * 1000;
const UNIVERSE_REFRESH_STOP_GRACE_MS = 1_000;

/** The refresh this scheduler owns; cleaned up on child exit and on shutdown. */
let universeRefresh: { pid: number; directory: string } | null = null;

type UniverseRefreshGuard = { pid: number; startedAtMs: number };

function readUniverseRefreshGuard(directory: string): UniverseRefreshGuard | null {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(directory, UNIVERSE_REFRESH_GUARD_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      process.stderr.write(
        `universe refresh guard unreadable: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    return null;
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) {
      return null;
    }
    const pid = (value as { pid?: unknown }).pid;
    const startedAt = (value as { startedAt?: unknown }).startedAt;
    if (
      typeof pid === "number" &&
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      typeof startedAt === "string" &&
      Number.isFinite(Date.parse(startedAt))
    ) {
      return { pid, startedAtMs: Date.parse(startedAt) };
    }
  } catch {
    // Unparsable: treated as absent rather than blocking every future refresh.
  }
  return null;
}

function clearUniverseRefreshGuard(directory: string, pid: number): void {
  const guard = readUniverseRefreshGuard(directory);
  // A later refresh owns the guard now; only its owner may remove it.
  if (guard && guard.pid !== pid) {
    return;
  }
  try {
    fs.rmSync(path.join(directory, UNIVERSE_REFRESH_GUARD_FILE), { force: true });
  } catch (error) {
    process.stderr.write(
      `universe refresh guard not cleared: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

function writeUniverseRefreshGuard(directory: string, pid: number): void {
  try {
    fs.writeFileSync(
      path.join(directory, UNIVERSE_REFRESH_GUARD_FILE),
      `${JSON.stringify({ pid, schedulerPid: process.pid, startedAt: new Date().toISOString() })}\n`,
      { mode: 0o600 },
    );
  } catch (error) {
    process.stderr.write(
      `universe refresh guard not written: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

/** Command line of a live pid; null when the process is gone or unreadable. */
function processCommandLine(pid: number): string | null {
  try {
    if (process.platform === "linux") {
      return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
    }
    return execFileSync("/bin/ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

/**
 * A crashed scheduler leaves its guard behind. The pid may since have been reused by
 * an unrelated process, so identity is proven before anything is killed.
 */
function isUniverseRefreshProcess(pid: number): boolean {
  return processCommandLine(pid)?.includes(UNIVERSE_REFRESH_SCRIPT_NAME) ?? false;
}

function childPid(child: { pid?: number }): number | null {
  const pid = child.pid;
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Terminate the refresh this scheduler owns. `killProcessTree` sends SIGTERM to the
 * detached group and escalates to SIGKILL after the grace period, but its escalation
 * timer is unref'd: this process must stay alive through the grace for the escalation
 * to happen at all. That is exactly the "SIGTERM ignored, orphan keeps running" case
 * the refresh children produced.
 */
async function stopUniverseRefresh(): Promise<void> {
  const active = universeRefresh;
  universeRefresh = null;
  if (!active) {
    return;
  }
  killProcessTree(active.pid, { graceMs: UNIVERSE_REFRESH_STOP_GRACE_MS });
  const deadline = Date.now() + UNIVERSE_REFRESH_STOP_GRACE_MS + 100;
  while (Date.now() < deadline && financeSchedulerPidPresent(active.pid)) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  clearUniverseRefreshGuard(active.directory, active.pid);
  process.stderr.write(`universe refresh stopped pid=${active.pid}\n`);
}

/**
 * The universe snapshot is produced by a standalone CLI that the resident chain never
 * called, so the file was absent and both intraday scanning and research fell back to
 * no candidates. Refresh it once per ET date, detached, like premarket research.
 *
 * Detached means the process outlives the tick that started it, so without a guard the
 * stale check spawned one more child on every tick: 38 orphans were observed. Three
 * layers now keep it single-flight: this process's registry, a cross-process guard, and
 * the snapshot mtime.
 */
function startUniverseRefreshIfStale(root: FinanceStateDir): void {
  const directory = root.directory;
  // Our own child is still running: every later tick must not add another. The child's
  // own exit event clears this, so no liveness probe is needed for our own spawn.
  if (universeRefresh) {
    return;
  }
  const guard = readUniverseRefreshGuard(directory);
  if (guard) {
    if (financeSchedulerPidPresent(guard.pid)) {
      if (Date.now() - guard.startedAtMs < UNIVERSE_REFRESH_STALL_MS) {
        // A predecessor's refresh is still working; let it finish.
        return;
      }
      if (isUniverseRefreshProcess(guard.pid)) {
        process.stderr.write(
          `universe refresh stalled pid=${guard.pid} ageMs=${Date.now() - guard.startedAtMs}; recycling\n`,
        );
        killProcessTree(guard.pid, { graceMs: UNIVERSE_REFRESH_STOP_GRACE_MS });
      } else {
        // The pid was reused by an unrelated process; never kill a stranger.
        process.stderr.write(
          `universe refresh guard pid=${guard.pid} is not this refresh; clearing\n`,
        );
      }
    }
    clearUniverseRefreshGuard(directory, guard.pid);
  }
  const latest = path.join(directory, FINANCE_UNIVERSE_SELECTION_SNAPSHOT_FILENAME);
  try {
    const ageMs = Date.now() - fs.statSync(latest).mtimeMs;
    if (ageMs < 20 * 60 * 60 * 1000) {
      return;
    }
  } catch {
    // Absent: refresh below.
  }
  const log = fs.openSync(path.join(directory, "universe-select.log"), "a", 0o600);
  try {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        UNIVERSE_SELECT_SCRIPT,
        "--dir",
        root.directory,
        "--write-snapshot",
        // Without its own receipt the new snapshot would not bind to the latest selection
        // attempt, and the resident intraday chain would refuse it as unreceipted.
        "--write-receipt",
        "--json",
      ],
      { cwd: REPO_ROOT, detached: true, stdio: ["ignore", log, log] },
    );
    let registeredPid: number | null = null;
    const release = () => {
      const pid = registeredPid;
      registeredPid = null;
      if (pid === null) {
        return;
      }
      if (universeRefresh?.pid === pid) {
        universeRefresh = null;
        clearUniverseRefreshGuard(directory, pid);
      }
    };
    // Attach before validating the pid: a fork failure emits 'error' asynchronously, and
    // an emitter without a listener would take down the resident scheduler.
    child.once("exit", release);
    child.once("error", (error: Error) => {
      process.stderr.write(`universe refresh child failed: ${error.message}\n`);
      release();
    });
    const pid = childPid(child);
    if (pid === null) {
      throw new Error("universe refresh spawn returned no pid");
    }
    registeredPid = pid;
    universeRefresh = { pid, directory };
    writeUniverseRefreshGuard(directory, pid);
    child.unref();
    process.stderr.write(`universe refresh started pid=${pid}\n`);
  } catch (error) {
    process.stderr.write(
      `universe refresh not started: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  } finally {
    // The child inherited this descriptor; the parent's copy would leak per spawn.
    fs.closeSync(log);
  }
}

const PREMARKET_RESEARCH_SCRIPT = path.join(
  REPO_ROOT,
  "scripts",
  "operator",
  "lcx-finance-research-run.ts",
);

const WORLD_RESEARCH_SCRIPT = path.join(REPO_ROOT, "scripts", "operator", "lcx-world-research.ts");

/** ET date whose world digest this process already started; survives a failed marker write. */
let worldResearchStartedDate: string | null = null;

/**
 * Understand the world while the US market is closed.
 *
 * The intraday universe is US equity ETFs; the questions that matter at night and on
 * weekends — euro, yen, gold, crude, bitcoin — are not in it. This spawns the
 * collection-level world digest once per ET date, but only outside the cash session,
 * so it never competes with trading for the same sources. A failed start is reported
 * and does not affect scheduling; the next tick retries.
 */
function startWorldResearch(root: FinanceStateDir, options: SchedulerOptions): void {
  // Same honest gate as premarket research: with no research plan configured the
  // system is not doing research at all, so idle-time world gathering is moot.
  if (!options.researchPlan?.ask) {
    return;
  }
  const clock = financeEtClock(new Date());
  const idleWindow =
    !FINANCE_TRADING_WEEKDAYS.includes(clock.weekday) ||
    clock.minutes < 9 * 60 + 30 ||
    clock.minutes >= 16 * 60;
  if (!idleWindow) {
    return;
  }
  const etDate = clock.date;
  if (worldResearchStartedDate === etDate) {
    return;
  }
  const marker = path.join(root.directory, `world-research-${etDate}.json`);
  if (fs.existsSync(marker)) {
    return;
  }
  const log = fs.openSync(path.join(root.directory, "world-research.log"), "a", 0o600);
  try {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", WORLD_RESEARCH_SCRIPT, "--dir", root.directory],
      {
        cwd: REPO_ROOT,
        detached: true,
        stdio: ["ignore", log, log],
      },
    );
    // A fork failure arrives as an asynchronous 'error' event; without a listener it
    // crashes the scheduler.
    child.once("error", (error: Error) => {
      process.stderr.write(`world research child failed: ${error.message}\n`);
    });
    const pid = childPid(child);
    if (pid === null) {
      throw new Error("world research spawn returned no pid");
    }
    child.unref();
    worldResearchStartedDate = etDate;
    process.stderr.write(`world research started pid=${pid} etDate=${etDate}\n`);
  } catch (error) {
    process.stderr.write(
      `world research not started: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  } finally {
    // The child inherited this descriptor; the parent's copy would leak per spawn.
    fs.closeSync(log);
  }
}

/** ET date whose research this process already started; survives a failed marker write. */
let premarketResearchStartedDate: string | null = null;

export const PREMARKET_RESEARCH_ATTEMPT_SCHEMA = "lcx_premarket_research_attempt_v1";

/**
 * One premarket attempt as the scheduler knows it.
 *
 * `attempts` counts spawns, not completions. `outcome` is filled on the next tick by
 * reading the attempt's captured stdout, because the child is detached: the parent
 * never waits for it, so the only honest record of how it ended is what it printed.
 */
export type PremarketResearchAttempt = Readonly<{
  schemaVersion: typeof PREMARKET_RESEARCH_ATTEMPT_SCHEMA;
  etDate: string;
  attempts: number;
  startedAt: string;
  pid: number | null;
  /** `receipt` means the child produced a research receipt; `failed` means it aborted. */
  outcome?: "receipt" | "failed";
  failureClass?: string;
  completedAt?: string;
}>;

function premarketAttemptStdoutPath(directory: string, etDate: string, attempt: number): string {
  return path.join(directory, `premarket-research-${etDate}.attempt-${attempt}.stdout.json`);
}

/**
 * Read one attempt's captured stdout. A compact failure is the only shape that
 * qualifies for a resume: the child writes a receipt only after the research ran, so
 * "failed" proves nothing downstream (theses, strategy drafts) was persisted.
 */
function readPremarketAttemptOutcome(
  directory: string,
  etDate: string,
  attempt: number,
): Pick<PremarketResearchAttempt, "outcome" | "failureClass" | "completedAt"> | null {
  const file = premarketAttemptStdoutPath(directory, etDate, attempt);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // Still running, or the file was never written: no outcome yet, not a failure.
    return null;
  }
  if (!isObjectRecord(parsed)) {
    return null;
  }
  const completedAt = fs.statSync(file).mtime.toISOString();
  const failure = isObjectRecord(parsed.failure) ? parsed.failure : undefined;
  if (failure !== undefined) {
    return {
      outcome: "failed",
      ...(typeof failure.failureClass === "string" ? { failureClass: failure.failureClass } : {}),
      completedAt,
    };
  }
  if (typeof parsed.runId === "string" || typeof parsed.status === "string") {
    return { outcome: "receipt", completedAt };
  }
  return null;
}

/** The persisted attempt record for one ET date, with its outcome refreshed from stdout. */
export function readPremarketResearchAttempt(
  directory: string,
  etDate: string,
): PremarketResearchAttempt | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      fs.readFileSync(path.join(directory, `premarket-research-${etDate}.json`), "utf8"),
    );
  } catch {
    return null;
  }
  if (!isObjectRecord(parsed)) {
    return null;
  }
  const attempts = typeof parsed.attempts === "number" ? parsed.attempts : 1;
  const startedAt = typeof parsed.startedAt === "string" ? parsed.startedAt : "";
  const outcome = readPremarketAttemptOutcome(directory, etDate, attempts);
  return {
    schemaVersion: PREMARKET_RESEARCH_ATTEMPT_SCHEMA,
    etDate,
    attempts,
    startedAt,
    pid: typeof parsed.pid === "number" ? parsed.pid : null,
    ...outcome,
  };
}

/**
 * A premarket run that stopped because the provider was not admitting us is replayed
 * on the same ET date: premarket research is read-only (it can write a thesis, but only
 * after a receipt exists, and a quota stop happens before any receipt), so a resume
 * cannot repeat a venue action or a persisted thesis. Bounded attempts, exponential
 * backoff, and only for the classes that mean "ask again later".
 */
export function premarketResearchResumeDue(record: PremarketResearchAttempt, at: Date): boolean {
  if (record.attempts >= FINANCE_RESEARCH_QUOTA_MAX_ATTEMPTS) {
    return false;
  }
  if (record.outcome !== "failed") {
    return false;
  }
  if (!FINANCE_RESEARCH_QUOTA_FAILURE_CLASSES.includes(String(record.failureClass))) {
    return false;
  }
  const endedAt = Date.parse(record.completedAt ?? record.startedAt);
  if (!Number.isFinite(endedAt)) {
    return false;
  }
  const delay =
    FINANCE_RESEARCH_QUOTA_RESUME_DELAYS_MS[
      Math.min(record.attempts, FINANCE_RESEARCH_QUOTA_RESUME_DELAYS_MS.length) - 1
    ];
  return at.getTime() - endedAt >= delay;
}

function writePremarketResearchAttempt(directory: string, record: PremarketResearchAttempt): void {
  fs.writeFileSync(
    path.join(directory, `premarket-research-${record.etDate}.json`),
    `${JSON.stringify(record)}\n`,
    { mode: 0o600 },
  );
}

/**
 * Research is the input the intraday chain was missing: with an empty thesis ledger
 * the reviewer can only see price structure. Run it once per ET date, detached, so a
 * long research cycle never blocks or delays a trading tick. A failed start is
 * reported and does not affect scheduling. A run that stopped on provider billing or
 * quota is replayed under the same bounded backoff the day cycle uses.
 */
export function startPremarketResearch(root: FinanceStateDir, options: SchedulerOptions): void {
  const plan = options.researchPlan;
  if (!plan?.ask) {
    return;
  }
  const etDate = financeEtClock(new Date()).date;
  // The overnight scan asks the day a question. Opt-in: only an ask file that contains
  // the placeholder is filled, so an operator who never asked for this keeps their text
  // byte-for-byte and the target extraction from the ask is untouched.
  const composed = composeResearchAskWithOpenQuestions({
    ask: plan.ask,
    opportunities: readLatestWorldOpportunities(root.directory)?.opportunities ?? [],
  });
  // The day plan is rewritten every tick, before any early return: it is the one place
  // that says which thinking is due and which hand-off is still open. Writing it only
  // when a research run starts would leave it missing exactly when it is needed — on a
  // day whose research already ran.
  try {
    fs.writeFileSync(
      path.join(root.directory, `thinking-cycle-${etDate}.json`),
      `${JSON.stringify(planFinanceThinkingCycle({ directory: root.directory, at: new Date() }), null, 2)}\n`,
      { mode: 0o600 },
    );
  } catch (error) {
    process.stderr.write(
      `thinking cycle not recorded: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  // The same plan carries the overnight questions, so the child reads them from it
  // directly rather than from a second file that could disagree with the first.
  const thinkingCyclePath = path.join(root.directory, `thinking-cycle-${etDate}.json`);
  const thinkingCycleReadable = fs.existsSync(thinkingCyclePath);
  const record = readPremarketResearchAttempt(root.directory, etDate);
  if (record === null && premarketResearchStartedDate === etDate) {
    // In-process guard for a failed marker write: nothing durable says we started.
    return;
  }
  if (record !== null && !premarketResearchResumeDue(record, new Date())) {
    return;
  }
  const attempt = (record?.attempts ?? 0) + 1;
  const stdoutPath = premarketAttemptStdoutPath(root.directory, etDate, attempt);
  const capture = fs.openSync(stdoutPath, "w", 0o600);
  const log = fs.openSync(path.join(root.directory, "premarket-research.log"), "a", 0o600);
  const args = [
    "--import",
    "tsx",
    PREMARKET_RESEARCH_SCRIPT,
    "--ask",
    composed.ask,
    "--as-of",
    new Date().toISOString(),
    // Only when the plan is on disk: a missing file would abort the child, and a run that
    // never starts is worse than a run that starts without the questions.
    ...(thinkingCycleReadable ? ["--open-questions", thinkingCyclePath] : []),
    "--finance-state-dir",
    root.directory,
    "--live",
    "--workflow-models",
    "--native-tools",
    "--write",
    "--persist-theses",
    // The summary alone cannot explain a committee or quality gate failure.
    "--json",
    // Source attempts, not model calls: 20 jobs needed 49 dispatches against a 48
    // budget, so 12 dispatches were rejected and 7 jobs failed, which turned the whole
    // batch into "partial" and failed the committee gate.
    // Bounds, not quotas. A fixed 48-call / 160-dispatch budget starved a 20-job batch
    // that needed 49 dispatches, and the model — not our guess — should decide when the
    // evidence is sufficient. These ceilings only stop a runaway run.
    "--max-api-calls",
    "512",
    "--max-model-calls",
    "256",
    "--run-timeout-ms",
    "1800000",
    "--max-concurrency",
    "8",
    // Sources per job and retries are also guards: 2 sources left cross-checks thin and
    // a single retry turned ordinary network jitter into a failed job.
    "--max-sources-per-job",
    "6",
    "--retry-attempts",
    "2",
    ...(plan.contextPath
      ? ["--portfolio-context", plan.contextPath, "--decision-mode", "strategy_candidate"]
      : []),
  ];
  try {
    const child = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      detached: true,
      // stdout carries the single JSON object that says how the run ended; capturing it
      // per attempt is what lets the next tick decide whether a resume is safe.
      stdio: ["ignore", capture, log],
    });
    // A fork failure arrives as an asynchronous 'error' event (also in the test double
    // that returns no pid); without a listener it crashes the scheduler.
    child.once("error", (error: Error) => {
      process.stderr.write(`premarket research child failed: ${error.message}\n`);
    });
    const pid = childPid(child);
    if (pid === null) {
      throw new Error("premarket research spawn returned no pid");
    }
    child.unref();
    premarketResearchStartedDate = etDate;
    process.stderr.write(
      `premarket research started pid=${pid} etDate=${etDate} attempt=${attempt}\n`,
    );
    // The record is the cross-restart guard. A failure to record it must not be
    // reported as a failed start, and the in-process date still prevents a duplicate.
    try {
      writePremarketResearchAttempt(root.directory, {
        schemaVersion: PREMARKET_RESEARCH_ATTEMPT_SCHEMA,
        etDate,
        attempts: attempt,
        startedAt: new Date().toISOString(),
        pid,
      });
    } catch (error) {
      process.stderr.write(
        `premarket research marker not written: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  } catch (error) {
    process.stderr.write(
      `premarket research not started: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  } finally {
    // Same descriptor rule as the universe refresh: the child holds the duplicate.
    fs.closeSync(capture);
    fs.closeSync(log);
  }
}

function writeFinanceRuntimeIdentity(directory: string, options: SchedulerOptions): void {
  const gitHead = readCurrentGitHead();
  const plan = options.researchPlan;
  const identity = {
    schemaVersion: "lcx_finance_runtime_identity_v1",
    pid: process.pid,
    startedAt: new Date().toISOString(),
    gitHead,
    researchAsk: plan
      ? {
          source: plan.askFile ? "file" : "inline",
          file: plan.askFile ?? null,
          chars: plan.ask.length,
          sha256: createHash("sha256").update(plan.ask).digest("hex"),
        }
      : null,
  };
  try {
    fs.writeFileSync(
      path.join(directory, RUNTIME_IDENTITY_FILE),
      `${JSON.stringify(identity, null, 2)}\n`,
    );
  } catch (error) {
    process.stderr.write(
      `runtime identity not recorded: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

/** Compares the recorded process identity with the commit currently checked out. */
function inspectFinanceRuntimeIdentity(directory: string) {
  const currentGitHead = readCurrentGitHead();
  let recorded: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(directory, RUNTIME_IDENTITY_FILE), "utf8"),
    );
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      recorded = parsed as Record<string, unknown>;
    }
  } catch {
    return {
      recorded: null,
      summary: null,
      currentGitHead,
      relevantCommits: null,
      commitDrift: "unrecorded" as const,
    };
  }
  const recordedHead = recorded && typeof recorded.gitHead === "string" ? recorded.gitHead : null;
  // Drift means "a change that needs a restart", not "HEAD moved": commits that
  // never touched this service must stay silent.
  const relevantCommits = recordedHead ? countRelevantCommits(recordedHead) : null;
  return {
    recorded,
    // Typed projection for human-readable output: the raw record is `unknown`
    // and must never be interpolated directly.
    summary: recorded
      ? {
          pid: typeof recorded.pid === "number" ? recorded.pid : null,
          startedAt: typeof recorded.startedAt === "string" ? recorded.startedAt : null,
          gitHead: recordedHead,
        }
      : null,
    currentGitHead,
    relevantCommits,
    commitDrift:
      recordedHead === null || currentGitHead === null || relevantCommits === null
        ? ("unknown" as const)
        : relevantCommits === 0
          ? ("none" as const)
          : ("behind" as const),
  };
}

export function inspectFinanceSchedulerStatus(root: FinanceStateDir, at = new Date()) {
  const state = readFinanceSchedulerState(root.directory);
  const clock = financeEtClock(at);
  const pid = readFinanceSchedulerPid(root.directory);
  const processPresent = pid !== null && financeSchedulerPidPresent(pid);
  const lockPresent = fs.existsSync(path.join(root.directory, FINANCE_SCHEDULER_LOCK));
  return {
    boundary: "read_only_finance_scheduler_status",
    observedAt: at.toISOString(),
    timezone: FINANCE_MARKET_TZ,
    clock,
    root,
    pid,
    processPresent,
    lockPresent,
    // A PID/lock is not proof of identity, heartbeat or successful work.
    ownerObservation: processPresent
      ? lockPresent
        ? "process_and_lock_present"
        : "legacy_or_unlocked_process"
      : lockPresent
        ? "lock_requires_reconciliation"
        : "no_process_observed",
    progress: inspectFinanceSchedulerProgress(root.directory, pid, processPresent, at.getTime()),
    runtimeIdentity: inspectFinanceRuntimeIdentity(root.directory),
    executionHealthVerified: false,
    slots: DEFAULT_FINANCE_CYCLE_SLOTS.map((slot) => ({
      mode: slot.mode,
      scheduledTime: `${String(slot.hour).padStart(2, "0")}:${String(slot.minute).padStart(2, "0")}`,
      status:
        state.lastStatus[slot.mode] === "running" && state.lastFired[slot.mode] !== clock.date
          ? "reconciliation_required"
          : state.lastFired[slot.mode] === clock.date
            ? (state.lastStatus[slot.mode] ??
              (state.lastSucceeded[slot.mode] === clock.date
                ? "succeeded"
                : "attempted_outcome_unknown"))
            : !FINANCE_TRADING_WEEKDAYS.includes(clock.weekday)
              ? "outside_schedule"
              : isFinanceCycleSlotDue(slot, clock, state.lastFired)
                ? "due_unattempted"
                : "not_due",
      researchRetryDue: slot.mode === "day" && financeResearchPreflightRetryDue(state, at),
      quotaResumeDue: slot.mode === "day" && financeResearchQuotaResumeDue(state, at),
      researchFailureClass:
        slot.mode === "day" && isObjectRecord(state.lastRun?.researchFailure)
          ? String(state.lastRun.researchFailure.failureClass)
          : null,
      attemptedDate: state.lastFired[slot.mode] ?? null,
      succeededDate: state.lastSucceeded[slot.mode] ?? null,
    })),
    lastRun: state.lastRun
      ? {
          runId: state.lastRun.runId,
          mode: state.lastRun.mode,
          status: state.lastRun.status,
          firedAt: state.lastRun.firedAt,
          exitCode: state.lastRun.exitCode,
          durationMs: state.lastRun.durationMs,
          execution: state.lastRun.execution ?? { outcome: "unknown_legacy_run" },
        }
      : null,
    // The 24-hour thinking cycle: which phase we are in, which step is due, and which
    // hand-off between phases did not happen.
    thinking: planFinanceThinkingCycle({ directory: root.directory, at }),
    // Premarket research runs detached once per ET date, so its state is only visible
    // here if it is read back: attempts, how the last one ended, and whether a quota
    // resume is pending.
    premarket: (() => {
      const attempt = readPremarketResearchAttempt(root.directory, clock.date);
      if (attempt === null) {
        return {
          etDate: clock.date,
          attempts: 0,
          outcome: "not_started",
          failureClass: null,
          resumeDue: false,
        };
      }
      return {
        etDate: clock.date,
        attempts: attempt.attempts,
        outcome: attempt.outcome ?? "running",
        failureClass: attempt.failureClass ?? null,
        resumeDue: premarketResearchResumeDue(attempt, at),
      };
    })(),
  };
}

function status(root: FinanceStateDir, configError: string | null, json: boolean): void {
  const report = { ...inspectFinanceSchedulerStatus(root), configError };
  process.stdout.write(
    json
      ? `${JSON.stringify(report, null, 2)}\n`
      : [
          `tz=${report.timezone}`,
          `et now: ${report.clock.date} ${report.clock.weekday} ${report.clock.minutes} min past midnight`,
          `pid file: ${report.pid ?? "(none)"}; process present: ${report.processPresent}`,
          `lock present: ${report.lockPresent}; owner observation: ${report.ownerObservation}`,
          `finance root: ${root.directory} (${root.source})`,
          `progress: ${JSON.stringify(report.progress)}`,
          `runtime identity: ${
            report.runtimeIdentity.summary
              ? `pid=${report.runtimeIdentity.summary.pid ?? "unknown"} startedAt=${report.runtimeIdentity.summary.startedAt ?? "unknown"} git=${report.runtimeIdentity.summary.gitHead ?? "unknown"}`
              : "unrecorded"
          }; current git=${report.runtimeIdentity.currentGitHead ?? "unknown"}; relevantCommits=${report.runtimeIdentity.relevantCommits ?? "unknown"}; drift=${report.runtimeIdentity.commitDrift}`,
          ...(configError ? [`config unavailable: ${configError}`] : []),
          ...report.slots.map(
            (slot) =>
              `${slot.mode} ${slot.scheduledTime}: ${slot.status}; attempted=${slot.attemptedDate}; succeeded=${slot.succeededDate}` +
              (slot.researchRetryDue ? "; preflight-retry=due" : "") +
              (slot.quotaResumeDue ? "; quota-resume=due" : "") +
              (slot.researchFailureClass ? `; research-failure=${slot.researchFailureClass}` : ""),
          ),
          `lastRun: ${JSON.stringify(report.lastRun)}`,
          renderFinanceThinkingCycle(report.thinking),
          `premarket: etDate=${report.premarket.etDate} attempts=${report.premarket.attempts} outcome=${report.premarket.outcome}` +
            (report.premarket.failureClass ? `; failure=${report.premarket.failureClass}` : "") +
            (report.premarket.resumeDue ? "; resume=due" : ""),
          "Process presence is not proof of healthy scheduling; running without an owner requires reconciliation.",
        ].join("\n") + "\n",
  );
}

export async function runFinanceScheduler(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  const options = parseFinanceSchedulerArgs(argv);
  let configError: string | null = null;
  if (!options.directory) {
    try {
      applyConfigEnvVars(loadConfig());
    } catch (error) {
      configError = String(error);
    }
  }
  const root = resolveFinanceStateDir({ directory: options.directory });
  if (options.command === "status") {
    status(root, configError, options.json);
    return 0;
  }
  if (configError) {
    throw new Error(
      `cannot resolve configured finance book: ${configError}; supply --dir explicitly`,
    );
  }
  if (options.command === "detach") {
    await detach(root, options);
    return 0;
  }
  const runtimeOptions = await resolveIntradayRuntimeOptions(root.directory, options);
  const controller = new AbortController();
  // A new run owns its own detached children. The cross-process guards, not module
  // state from an earlier run in this process, decide whether one is still alive.
  universeRefresh = null;
  premarketResearchStartedDate = null;
  worldResearchStartedDate = null;
  let signalExitCode = 0;
  const onTerm = () => {
    signalExitCode = 143;
    controller.abort();
  };
  const onInt = () => {
    signalExitCode = 130;
    controller.abort();
  };
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);
  let release: (() => void) | undefined;
  let orderStream: ReturnType<typeof createAlpacaPaperOrderStream> | undefined;
  let reconciliationWake: ReturnType<typeof createFinanceSchedulerReconciliationWake> | undefined;
  try {
    release = acquireFinanceSchedulerLock(root.directory);
    writeFinanceRuntimeIdentity(root.directory, options);
    // Universe first: research and intraday scanning both consume it.
    startUniverseRefreshIfStale(root);
    startPremarketResearch(root, options);
    startWorldResearch(root, options);
    initializeFinanceSchedulerDatabase(root.directory);
    if (runtimeOptions.command === "loop" && runtimeOptions.intraday) {
      // The writer may start outside market hours, before its first outcome is recorded.
      initializeFinanceIntradayControlLedger(root.directory);
    }
    const intradayController = createIntradayControllerForOptions(root.directory, runtimeOptions);
    const resolveMarketSession =
      runtimeOptions.intraday &&
      (runtimeOptions.command === "loop" ||
        (runtimeOptions.command === "once" && runtimeOptions.mode === "night"))
        ? createFinanceAlpacaMarketSessionResolver({ directory: root.directory })
        : undefined;
    const context: CycleContext = {
      root,
      options: runtimeOptions,
      signal: controller.signal,
      intradayController,
      resolveMarketSession,
    };
    // Heartbeat before anything slow: the watchdog judges liveness by the mtimes of
    // progress.json and the log, and a graceful predecessor deletes progress.json on
    // the way out while this process's own output may not reach the launchd log.
    // Writing it here means a booting scheduler is never mistaken for a hung one.
    // A write failure is recorded and never fatal: a scheduler that refuses to boot
    // because its heartbeat file is unwritable would turn a local disk fault into a
    // stopped book (the cycle path records the same fault as a retryable failure).
    try {
      writeSchedulerProgress(context, "idle");
    } catch (error) {
      process.stderr.write(
        `startup progress write failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    // Re-ground the operator on startup: record holdings, last-known market state,
    // and what happened while the process was away. Read-only; never trades.
    await maybeRunResumptionBrief(context, "startup");
    const venueIndex = runtimeOptions.extraArgs.indexOf("--venue");
    if (
      runtimeOptions.command === "loop" &&
      runtimeOptions.extraArgs.includes("--sync-alpaca-history") &&
      venueIndex >= 0 &&
      runtimeOptions.extraArgs[venueIndex + 1] === "alpaca"
    ) {
      let streamStatus: AlpacaPaperOrderStreamStatus | undefined;
      const reconciliation = {
        lastSource: null as "idle" | "stream" | null,
        lastAttemptAt: null as string | null,
        lastReadbackAt: null as string | null,
        lastSucceededAt: null as string | null,
        lastReadinessStatus: null as string | null,
        lastReadinessReasons: null as readonly string[] | null,
        lastReconciliationIssues: null as readonly string[] | null,
        lastErrorCode: null as string | null,
        lastFailure: null as
          | FinanceAccountReadError["diagnostic"]
          | ReturnType<typeof financeReadFailureDiagnostic>
          | null,
      };
      const writeStreamStatus = () => {
        const filename = path.join(root.directory, "alpaca-order-stream-latest.json");
        const temporary = `${filename}.tmp`;
        try {
          fs.writeFileSync(
            temporary,
            JSON.stringify({
              schemaVersion: "lcx_alpaca_order_stream_observation_v1",
              pid: process.pid,
              observedAt: new Date().toISOString(),
              venue: "alpaca:paper",
              boundary: "event_hint_only_rest_reconciliation_owns_account_facts",
              stream: streamStatus ?? { state: "unavailable" },
              reconciliation,
            }),
            { mode: 0o600 },
          );
          fs.renameSync(temporary, filename);
        } catch {
          process.stderr.write("Alpaca stream observation persistence failed\n");
        }
      };
      context.observeAccountReconciliation = (observation) => {
        reconciliation.lastSource = observation.source;
        if (observation.phase === "started") {
          reconciliation.lastAttemptAt = observation.observedAt;
          reconciliation.lastReadinessStatus = "pending";
        } else if (observation.phase === "readback") {
          reconciliation.lastReadbackAt = observation.observedAt;
          reconciliation.lastReadinessStatus = observation.readiness;
          reconciliation.lastReadinessReasons = observation.reasons ?? [];
          reconciliation.lastReconciliationIssues = observation.issues ?? [];
          if (observation.readiness === "ready" || observation.readiness === "reconciled") {
            reconciliation.lastSucceededAt = observation.observedAt;
          }
          reconciliation.lastErrorCode = null;
          reconciliation.lastFailure = null;
        } else {
          const error = observation.error;
          reconciliation.lastReadinessStatus = "unavailable";
          reconciliation.lastErrorCode =
            error instanceof FinanceExecutionSafetyFactsError
              ? error.category
              : error instanceof FinanceAccountReadError
                ? "account_read_failed"
                : "reconciliation_failed";
          reconciliation.lastFailure =
            error instanceof FinanceAccountReadError
              ? error.diagnostic
              : financeReadFailureDiagnostic(error);
        }
        writeStreamStatus();
      };
      context.reconciliationWake = reconciliationWake = createFinanceSchedulerReconciliationWake({
        signal: controller.signal,
        onStateChange: () => {
          try {
            writeSchedulerProgress(
              context,
              context.progressPhase ?? "idle",
              context.progressCycleStage,
              true,
            );
          } catch (error) {
            throw new SchedulerProgressBeforeDispatchError(error);
          }
        },
        reconcile: async () => {
          await reconcileResidentAlpacaAccount(context, "stream");
        },
        onError: (error) => {
          reconciliation.lastErrorCode =
            error instanceof SchedulerProgressBeforeDispatchError
              ? "progress_observation_failed"
              : error instanceof FinanceExecutionSafetyFactsError
                ? error.category
                : error instanceof FinanceAccountReadError
                  ? "account_read_failed"
                  : "reconciliation_failed";
          reconciliation.lastFailure =
            error instanceof FinanceAccountReadError
              ? error.diagnostic
              : financeReadFailureDiagnostic(error);
          reconciliation.lastReadinessStatus = "unavailable";
          writeStreamStatus();
          process.stderr.write(
            "Alpaca stream reconciliation failed; periodic readback remains enabled\n",
          );
        },
      });
      try {
        const env = resolveFinanceCredentialEnv({
          ...process.env,
          LCX_FINANCE_STATE_DIR: root.directory,
        });
        orderStream = createAlpacaPaperOrderStream({
          credentials: {
            keyId: env.ALPACA_API_KEY_ID ?? "",
            secret: env.ALPACA_API_SECRET_KEY ?? "",
          },
          signal: controller.signal,
          onWake: () => context.reconciliationWake?.request(),
          onStatus: (status) => {
            streamStatus = status;
            writeStreamStatus();
          },
        });
        orderStream.start();
      } catch {
        reconciliation.lastErrorCode = "stream_unavailable";
        writeStreamStatus();
        process.stderr.write("Alpaca stream unavailable; periodic readback remains enabled\n");
      }
    }
    if (options.command === "once") {
      const ok = await fire(context, options.mode!);
      return signalExitCode || (ok ? 0 : 1);
    }
    process.stdout.write(
      `scheduler pid=${process.pid} tz=${FINANCE_MARKET_TZ} root=${root.directory} timeoutMs=${runtimeOptions.timeoutMs}\n`,
    );
    if (process.connected) {
      process.send?.({ type: "finance-scheduler-ready" });
    }
    while (!controller.signal.aborted) {
      writeSchedulerProgress(context, "idle");
      try {
        await tick(context);
      } catch (error) {
        if (controller.signal.aborted) {
          break;
        }
        throw error;
      }
      // Daily work must not depend on a restart: this process can run for days, and a
      // start-only trigger means research and the universe snapshot never refresh.
      // Both helpers are idempotent per ET date / staleness window.
      startUniverseRefreshIfStale(root);
      startPremarketResearch(root, runtimeOptions);
      startWorldResearch(root, runtimeOptions);
      if (controller.signal.aborted) {
        break;
      }
      // A heartbeat write failure is a local fault to record, never a reason to stop
      // the loop: the book must keep trading while the operator investigates the disk.
      try {
        writeSchedulerProgress(context, "idle");
      } catch (error) {
        process.stderr.write(
          `idle progress write failed: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
      // Detect a gap (long silence or a new session) and refresh the catch-up brief.
      await maybeRunResumptionBrief(context, "gap");
      try {
        await delay(FINANCE_SCHEDULER_TICK_MS, undefined, { signal: controller.signal });
      } catch (error) {
        if (!controller.signal.aborted) {
          throw error;
        }
      }
    }
    return signalExitCode;
  } finally {
    try {
      // Detached refresh children do not die with their parent. Leaving them behind is
      // what accumulated 38 orphans; stop the one this process owns before releasing.
      await stopUniverseRefresh();
      controller.abort();
      await orderStream?.close();
      await reconciliationWake?.flush();
    } finally {
      try {
        release?.();
      } finally {
        process.removeListener("SIGTERM", onTerm);
        process.removeListener("SIGINT", onInt);
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void runFinanceScheduler()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${String(error)}\n`);
      process.exitCode = 1;
    });
}
