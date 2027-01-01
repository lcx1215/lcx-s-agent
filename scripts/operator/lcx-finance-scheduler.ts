/**
 * Standalone weekday finance scheduler. Daily candidates receive bounded configured-provider
 * veto review; model output never replaces execution gates.
 * Scheduling uses America/New_York wall clock.
 *
 * COHERENCE GATE: before treating any venue/schema/status mismatch as a bug, read
 * ops/architecture/SYSTEM-COHERENCE-CONTRACT.md. Alpaca is retired; verify a path is
 * active (not a compatibility layer) before changing it, and grep every sibling literal.
 *
 * --once day|night | --loop | --detach | --status
 * --dir PATH pins the book for all child processes.
 * --cycle-timeout-ms N bounds each cycle (default 25 minutes).
 * --place, --venue paper|alpaca|moomoo, --equity-from-venue and the --max-* caps are
 * forwarded unchanged. Scheduling does not grant additional execution authority.
 * moomoo placement requires --execution-policy and --execution-max-age-ms; the
 * Alpaca-only quote feed and intraday flags are not accepted for that venue.
 *
 * lastFired is an attempt marker, not success. A failed or interrupted attempt is never
 * replayed: an ET trading day dispatches exactly one day cycle. The old 10-minute delayed
 * retry was removed on 2026-11-11 (see the note above `classifyResearchFailureText`), and an
 * unknown outcome requires reconciliation before any new attempt.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FinanceCommitteeEvidence } from "../../src/agents/finance-agent-committee.js";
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
import {
  readAlphaLifecycle,
  reconcileAlphaLifecycle,
} from "../../src/agents/finance-alpha-lifecycle.js";
import { runBacktestLabProfiles } from "../../src/agents/finance-backtest-lab.js";
import { caseflowFingerprint } from "../../src/agents/finance-caseflow.js";
import { resolveFinanceCredentialEnv } from "../../src/agents/finance-credential-env.js";
import {
  FINANCE_MARKET_TZ,
  FINANCE_TRADING_WEEKDAYS,
  financeClosedDatesFor,
  financeCycleSlotKey,
  financeCycleSlotsForVenue,
  financeEtClock,
  financeUsEquityMarketPhase,
  financeUsEquityNewRiskPhaseIssue,
  financeUsEquityPhaseOfClock,
  financeUsEquityTradeDateOfClock,
  isFinanceCycleSlotDue,
  latestCompletedWeekdaySessionDate,
  universeSnapshotSessionIsCurrent,
} from "../../src/agents/finance-cycle-schedule.js";
import { refreshFinanceEodBarsAndMarks } from "../../src/agents/finance-daily-cycle.js";
import { inspectFinanceEvidencePlane } from "../../src/agents/finance-evidence-plane.js";
import { FINANCE_RISK_BUDGET_ANY_INSTRUMENT } from "../../src/agents/finance-execution-adapter.js";
import { FinanceExecutionSafetyFactsError } from "../../src/agents/finance-execution-safety.js";
import { runFutuQuoteHeartbeat } from "../../src/agents/finance-futu-quote-heartbeat.js";
import { runFinanceHistoricalPositionMaintenance } from "../../src/agents/finance-historical-position-maintenance.js";
import {
  completeFinanceIntent,
  readPendingFinanceIntent,
} from "../../src/agents/finance-intent-queue.js";
// Alpaca was retired as a venue; its market-data endpoint now returns 401. The resident
// intraday monitor's bar source is the composite sync below: Twelve Data first (fast HTTP,
// wider daily pool) with moomoo OpenD as the fallback, so a tick never pulls a dead endpoint
// and never stalls on a per-instrument bridge launch.
import { syncIntradayBarsWithFallback } from "../../src/agents/finance-intraday-bar-sync.js";
import { initializeFinanceIntradayControlLedger } from "../../src/agents/finance-intraday-control-ledger.js";
import { runFinanceIntradayEdgeRetirement } from "../../src/agents/finance-intraday-edge-retirement.js";
import { executeFinanceIntradayDecision } from "../../src/agents/finance-intraday-execution.js";
import { readFinanceIntradayLedger } from "../../src/agents/finance-intraday-ledger.js";
import {
  isIntradayMonitorDiagnosticStatus,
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
  buildFinanceMarketRegimeBrief,
  FINANCE_MARKET_REGIME_CORE_INSTRUMENTS,
  writeFinanceMarketRegimeBrief,
} from "../../src/agents/finance-market-regime-brief.js";
import { MoomooBridgeClient } from "../../src/agents/finance-moomoo-bridge.js";
import {
  createFinanceMoomooCycleController,
  financeMoomooCyclePolicySchema,
  type FinanceMoomooCycleController,
} from "../../src/agents/finance-moomoo-cycle-controller.js";
import { syncMoomooHistory } from "../../src/agents/finance-moomoo-history-sync.js";
import {
  FINANCE_NIGHT_REVIEW_CONTEXT_SCHEMA_VERSION,
  buildFinanceBrokerAccountResearchEvidence,
  buildFinanceNightReviewEvidence,
  writeFinanceNightReviewEvidence,
  type FinanceNightSettlementSummary,
} from "../../src/agents/finance-night-review-context.js";
import { readOpportunityDiscovery } from "../../src/agents/finance-opportunity-discovery.js";
import { captureFinancePaperEconomicWindow } from "../../src/agents/finance-paper-economic-window.js";
import { readPortalDecisionContext } from "../../src/agents/finance-portal-context.js";
import {
  FINANCE_RESEARCH_PORTFOLIO_PLAN_FILENAME,
  financePortfolioPlanSchema,
  validateFinancePortfolioPlan,
  type FinancePortfolioPlanVenue,
} from "../../src/agents/finance-portfolio-composition.js";
import {
  readFinancePositionLedger,
  readFinancePositionRecords,
} from "../../src/agents/finance-position-ledger.js";
import { runFinancePositionMarkingPass } from "../../src/agents/finance-position-marking.js";
import { createFinanceRealtimeSourceRegistry } from "../../src/agents/finance-realtime-source-registry.js";
import { buildFinanceReflectionCycle } from "../../src/agents/finance-reflection-cycle.js";
import {
  validateRelationFindings,
  writeRelationValidation,
} from "../../src/agents/finance-relation-strategy.js";
import {
  formatResearchConclusionObjective,
  inspectLatestResearchConclusion,
} from "../../src/agents/finance-research-conclusion.js";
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
import { runFinanceRuleOutcomeRetirement } from "../../src/agents/finance-rule-outcome-retirement.js";
import {
  claimDueFinanceSchedulerWakes,
  completeFinanceSchedulerWake,
  readFinanceSchedulerDatabaseRuns,
  type FinanceSchedulerWakeState,
} from "../../src/agents/finance-scheduler-ledger.js";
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
  type SchedulerState,
  inspectFinanceSchedulerProgress,
  readFinanceSchedulerPolicyAuthorization,
  readFinanceSchedulerState,
  reconcileStaleSchedulerRunningState,
  writeFinanceSchedulerState,
  initializeFinanceSchedulerDatabase,
} from "../../src/agents/finance-scheduler-state.js";
import {
  buildSelfClues,
  readSelfClues,
  writeSelfClues,
} from "../../src/agents/finance-self-clue-mining.js";
import { runFinanceSourceHeartbeat } from "../../src/agents/finance-source-heartbeat.js";
import {
  FINANCE_DAILY_CYCLE_RUNS_FILENAME,
  FINANCE_RESEARCH_SAMPLES_FILENAME,
  resolveFinanceStateDir,
  type FinanceStateDir,
} from "../../src/agents/finance-state-dir.js";
import { readFinanceStrategyRuleLedger } from "../../src/agents/finance-strategy-rule-ledger.js";
import {
  buildFinanceStrategyRulePerformanceFromState,
  writeFinanceStrategyRulePerformance,
  type FinanceStrategyRulePerformance,
} from "../../src/agents/finance-strategy-rule-performance.js";
import { readFinanceThesisLedger } from "../../src/agents/finance-thesis-ledger.js";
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
import { TWELVE_DATA_INTRADAY_BUDGET_PER_MINUTE } from "../../src/agents/finance-twelvedata-intraday.js";
import { FINANCE_UNIVERSE_SELECTION_SNAPSHOT_FILENAME } from "../../src/agents/finance-universe-selection.js";
import {
  applyMoomooVenueSwitch,
  readMoomooVenueSwitch,
} from "../../src/agents/finance-venue-switch.js";
import {
  financeCycleVenueScope,
  isPaperVenue,
  venueBroker,
} from "../../src/agents/finance-venue.js";
import { readLatestWorldOpportunities } from "../../src/agents/finance-world-opportunity-context.js";
import { createFinanceWriteTransport } from "../../src/agents/finance-write-transport.js";
import { buildDetachedServeEnv } from "../../src/cli/serve-detach.js";
import { loadConfig } from "../../src/config/config.js";
import { applyConfigEnvVars } from "../../src/config/env-vars.js";
import { killProcessTree } from "../../src/process/kill-tree.js";
import { isPidAlive } from "../../src/shared/pid-alive.js";
import { readResearchReceipt, reflectOnResearchRun } from "./lcx-agent-reflect.js";
import { DEFAULT_WORKSPACE_DIR } from "./lcx-local-paths.js";
import { runStrategyIteration } from "./lcx-strategy-iteration.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CYCLE_SCRIPT = path.join(REPO_ROOT, "scripts", "operator", "lcx-finance-daily-cycle.ts");
const RESEARCH_SCRIPT = path.join(REPO_ROOT, "scripts", "operator", "lcx-finance-research-run.ts");
/** Last logged diagnostic monitor status per instrument (keeps status logs non-repeating). */
const lastDiagnosticMonitorStatus = new Map<string, string>();
/**
 * Budgets for every research child (day preflight, night review, manual run).
 *
 * Declared once because all three spawn the same script with the same executor, and the
 * three copies drifted: they were raised from 48/160 to 256/512 one site at a time, so a
 * run could be limited by whichever copy its caller happened to use.
 *
 * These are runaway guards, not quotas. The 2026-10-30 run showed the binding constraint
 * was never this ceiling (124 of 512 dispatched) but the per-job reservation; see
 * `finance-run-checkpoints.ts` for that fix.
 */
// Bounded so the unattended LLM research conclusion costs a fraction of the old
// 256-call / 512-API DAG while still producing a genuine model view to feed decisions.
const FINANCE_RESEARCH_CHILD_BUDGET_ARGS = [
  "--max-api-calls",
  "64",
  "--max-model-calls",
  "12",
  "--run-timeout-ms",
  "600000",
] as const;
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
  /**
   * Run the extra night research review model lane. Off in the resident deployment: the
   * day lane already researches with the same ask, and a second nightly model call was
   * the main consumer of the cycle timeout. Settlement, tuning and reflection still run.
   */
  nightResearchReviewEnabled: boolean;
  /**
   * Run the nightly tuning proposal lifecycle. Off in the resident deployment: the loop
   * is idle (scored samples stay below the declared bucket minimum) and its proposals are
   * not auto-consumed. Keep the code for explicit manual runs.
   */
  nightTuningEnabled: boolean;
  /**
   * Retry the premarket research child after a provider-class stop. Off in the resident
   * deployment: a stopped provider does not heal within the same day, and each retry is a
   * fresh failing model call. The next scheduled day still attempts research normally.
   */
  researchResumeEnabled: boolean;
  /**
   * Run the extra premarket research child. Off in the resident deployment: the day
   * preflight runs a full research pass with the same ask and a fresher book, so the
   * premarket child was a second complete model run per trading day.
   */
  premarketResearchEnabled: boolean;
  /**
   * Run the nightly universe selection child. Off in the resident deployment: the loop's
   * staleness-driven refresh already keeps the snapshot fresh, so the night copy was a
   * duplicate full selector run.
   */
  nightUniverseRefreshEnabled: boolean;
  /**
   * Run the idle-window world research child. Off in the resident deployment: it is a
   * separate model-driven scan whose output the day research already re-derives per target.
   */
  worldResearchEnabled: boolean;
  intraday?: IntradayMonitorConfig;
  researchPlan?: ResearchPlanConfig;
  /**
   * Run the research review DAG instead of the direct-answer path.
   *
   * Off by default: the unattended lane trades from the deterministic active rule and
   * records a direct answer as delivered. On, the day preflight can produce a reviewed
   * capital plan for the day cycle to adopt, which is what the plan handoff probes and
   * an operator who wants a reviewed plan exercise.
   */
  researchFullReview?: boolean;
  json: boolean;
};

export function parseFinanceSchedulerArgs(argv: readonly string[]): SchedulerOptions {
  let command: SchedulerOptions["command"] | undefined;
  let json = false;
  let mode: Mode | undefined;
  let directory: string | undefined;
  let timeoutMs = DEFAULT_FINANCE_CYCLE_TIMEOUT_MS;
  const extraArgs: string[] = [];
  // On by default for resident continuous operation: the heartbeat owns a durable 15-minute
  // due interval (5 minutes after failure), a diagnostic quota lane and bounded concurrency,
  // so a 60-second scheduler tick does not fan out to every provider. It keeps provider and
  // OAuth liveness evidence fresh (including futu CLI) without touching any gate or order.
  // `--no-source-heartbeat` remains as the explicit opt-out.
  let sourceHeartbeatEnabled = true;
  // LLM research stays ON, but bounded to 12 model calls / 64 API calls (was 256/512),
  // and its conclusion is fed into the direct approval seat. Turning research off entirely
  // would leave only per-candidate veto with no model market view.
  let nightResearchReviewEnabled = true;
  let nightTuningEnabled = true;
  let researchResumeEnabled = true;
  let premarketResearchEnabled = true;
  let nightUniverseRefreshEnabled = true;
  let worldResearchEnabled = true;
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
  let researchFullReview = false;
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
    } else if (arg === "--source-heartbeat") {
      sourceHeartbeatEnabled = true;
    } else if (arg === "--no-source-heartbeat") {
      sourceHeartbeatEnabled = false;
    } else if (arg === "--night-research-review") {
      nightResearchReviewEnabled = true;
    } else if (arg === "--no-night-research-review") {
      nightResearchReviewEnabled = false;
    } else if (arg === "--night-tuning") {
      nightTuningEnabled = true;
    } else if (arg === "--no-night-tuning") {
      nightTuningEnabled = false;
    } else if (arg === "--research-resume") {
      researchResumeEnabled = true;
    } else if (arg === "--no-research-resume") {
      researchResumeEnabled = false;
    } else if (arg === "--premarket-research") {
      premarketResearchEnabled = true;
    } else if (arg === "--no-premarket-research") {
      premarketResearchEnabled = false;
    } else if (arg === "--night-universe-refresh") {
      nightUniverseRefreshEnabled = true;
    } else if (arg === "--no-night-universe-refresh") {
      nightUniverseRefreshEnabled = false;
    } else if (arg === "--world-research") {
      worldResearchEnabled = true;
    } else if (arg === "--no-world-research") {
      worldResearchEnabled = false;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--research-full-review") {
      researchFullReview = true;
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
      arg === "--no-trade-decision-review" ||
      arg === "--allow-unready-paper" ||
      arg === "--equity-from-venue" ||
      arg === "--sync-alpaca-history" ||
      arg === "--sync-moomoo-history"
    ) {
      // `--no-trade-decision-review` is a cycle flag the resident must be able to pass
      // through the supervisor: the day lane is a deterministic drift rebalance, and a
      // model review that binds an exact quote refuses every order once the market ticks
      // between review and dispatch (2026-12-08: 6 of 10 candidates). The flag is also
      // listed in the cycle's own argv builder, so the scheduler is only forwarding it.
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
        "--max-order-notional-fraction",
        "--max-instrument-notional-fraction",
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
        if (
          value !== "paper" &&
          value !== "alpaca" &&
          value !== "moomoo" &&
          value !== "moomoo:live" &&
          value !== "moomoo:paper"
        ) {
          throw new Error("--venue must be paper, alpaca, moomoo, moomoo:live or moomoo:paper");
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
    // Intraday placement used to be Alpaca-only because only the Alpaca controller existed.
    // Both brokers now expose the same controller seam (account facts, quote binding,
    // reconciliation, recovery), so the real invariant is the paper-only boundary, not the
    // broker name. Bare `alpaca` keeps meaning alpaca paper (financeCycleVenueScope maps it to
    // alpaca:paper); bare `moomoo` stays rejected because it defaults to the live account.
    const intradayVenueIndex = extraArgs.indexOf("--venue");
    const intradayVenue =
      intradayVenueIndex < 0 ? "paper" : (extraArgs[intradayVenueIndex + 1] ?? "");
    if (intradayVenue !== "alpaca" && !isPaperVenue(intradayVenue)) {
      throw new Error(
        `intraday placement requires a paper venue (alpaca or <broker>:paper); got ${intradayVenue || "<none>"}`,
      );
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
  if (
    command !== "status" &&
    !(command === "once" && mode === "night") &&
    extraArgs.includes("--place") &&
    extraArgs[extraArgs.indexOf("--venue") + 1] === "moomoo"
  ) {
    const required = ["--execution-policy", "--execution-max-age-ms"];
    const missing = required.filter((flag) => !extraArgs.includes(flag));
    if (missing.length) {
      throw new Error(`moomoo scheduler placement requires ${missing.join(", ")}`);
    }
    const maxAgeMs = Number(extraArgs[extraArgs.indexOf("--execution-max-age-ms") + 1]);
    if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0 || maxAgeMs > 120000) {
      throw new Error("moomoo execution quote age must be in (0,120000] ms");
    }
  }
  return {
    command,
    mode,
    directory,
    timeoutMs,
    extraArgs,
    sourceHeartbeatEnabled,
    nightResearchReviewEnabled,
    nightTuningEnabled,
    researchResumeEnabled,
    premarketResearchEnabled,
    nightUniverseRefreshEnabled,
    worldResearchEnabled,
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
    ...(researchFullReview ? { researchFullReview: true } : {}),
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

/**
 * The attempt number an on-demand intent may use today.
 *
 * The cycle derives its run authorization from `daily-cycle:<date>#<attempt>`, and the
 * execution-safety claim is keyed on that plus the intent id, so reusing an attempt number
 * makes every instrument already traded under it look like a replay
 * (`execution_safety_intent_already_claimed`, 2026-12-08 17:18). The attempt space is bounded
 * by the cycle's own [1,5] contract, so this reports exhaustion instead of guessing.
 */
export async function nextFinanceAuthorizationAttempt(
  directory: string,
  etDate: string,
  signal?: AbortSignal,
): Promise<Readonly<{ attempt: number }> | Readonly<{ exhausted: string[] }>> {
  let used: string[] = [];
  try {
    const read = await readFinancePositionLedger(directory, { signal });
    const rows: readonly { runAuthorizationId?: string }[] = read.receipts;
    used = [
      ...new Set(
        rows
          .map((receipt) => receipt.runAuthorizationId ?? "")
          .filter((id) => id.startsWith(`daily-cycle:${etDate}`))
          .map((id) => (id.includes("#") ? id.slice(id.indexOf("#") + 1) : "1")),
      ),
    ];
  } catch {
    // An unreadable ledger is not proof that an attempt is free: the caller keeps the
    // declared attempt and the safety gate refuses if it was already used.
    return Object.freeze({ attempt: 1 });
  }
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    if (!used.includes(String(attempt))) {
      return Object.freeze({ attempt });
    }
  }
  return Object.freeze({ exhausted: used });
}

/**
 * How many orders the cycle reported placing. Null (not zero) when the payload cannot be
 * read: an unreadable receipt is unknown, and the intent queue records it as such.
 */
export function financeCyclePlacementCount(stdout: string): number | null {
  try {
    const payload: unknown = JSON.parse(stdout);
    if (!isObjectRecord(payload) || !Array.isArray(payload.placed)) {
      return null;
    }
    return payload.placed.length;
  } catch {
    return null;
  }
}

export function cycleOutputSucceeded(stdout: string): boolean {
  try {
    const payload: unknown = JSON.parse(stdout);
    if (typeof payload !== "object" || payload === null) {
      return false;
    }
    const record = payload as {
      ok?: unknown;
      executionCompleted?: unknown;
      blocked?: unknown;
      error?: unknown;
    };
    if (record.ok === true) {
      return true;
    }
    // A cycle that completed with degraded/refused orders is still a completed cycle.
    // Money/position blocking is carried in `blocked`, and an actual process error is
    // carried in `error`; neither is accepted as a successful run.
    return (
      record.executionCompleted === true && record.blocked !== true && record.error === undefined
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
  /**
   * `adopted` means every review gate passed and a capital plan was produced.
   * `delivered_unreviewed` means the run returned the LLM research draft directly
   * (direct-answer mode) — a real result, but no adoption and no execution authority.
   */
  delivery?: "adopted" | "delivered_unreviewed";
};

const DELIVERED_ANSWER_BOUNDARY = "unreviewed_llm_research_only_no_execution_authority";

/**
 * Read a direct-answer payload from a research summary.
 *
 * Direct-answer runs skip the review DAG on purpose, so their `status` is
 * `needs_review`/`blocked` and their gates are not passed. That is not a failure:
 * the run still delivered the LLM research draft. Callers must keep treating
 * `status`/gates as the capital-adoption authority; this only answers
 * "did the run produce an answer?".
 */
export function readDeliveredDirectAnswer(
  payload: unknown,
): { answer: string; review: string; source: string } | undefined {
  if (!isObjectRecord(payload)) {
    return undefined;
  }
  const direct = isObjectRecord(payload.directAnswer) ? payload.directAnswer : undefined;
  if (
    !direct ||
    direct.boundary !== DELIVERED_ANSWER_BOUNDARY ||
    typeof direct.answer !== "string" ||
    !direct.answer.trim()
  ) {
    return undefined;
  }
  return {
    answer: direct.answer,
    review: typeof direct.review === "string" ? direct.review : "skipped",
    source: typeof direct.source === "string" ? direct.source : "committee_research_draft",
  };
}

export function inspectNightResearchAcceptance(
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
  let delivery: NightResearchAcceptance["delivery"] = "adopted";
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
      if (!isObjectRecord(payload.plan) || payload.plan.asOf !== expectedAsOf) {
        failedReasons.push("night_review_as_of_conflict");
      }
      if (readDeliveredDirectAnswer(payload)) {
        // Direct-answer mode skipped the review DAG by design, so status/gates are
        // expected to be un-adopted. The run still produced a research answer: record
        // it as delivered rather than reporting a review failure. Adoption is NOT
        // claimed — `delivery` carries that distinction to the caller.
        delivery = "delivered_unreviewed";
      } else {
        if (payload.status !== "candidate" || payload.answerDecision !== "candidate_for_review") {
          failedReasons.push("night_review_candidate_not_accepted");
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
    }
  } catch {
    failedReasons.push("night_review_summary_invalid_json");
  }
  return { ok: failedReasons.length === 0, expectedAsOf, failedReasons, delivery };
}

/** Declared cycle venue, used when the research context file is unavailable. */
export function declaredCycleVenue(context: CycleContext): string | undefined {
  const args = context.options.extraArgs;
  const venueArgIndex = args.indexOf("--venue");
  const venueArg = venueArgIndex < 0 ? undefined : args[venueArgIndex + 1];
  const modeIndex = args.indexOf("--moomoo-mode");
  const modeValue = modeIndex >= 0 ? args[modeIndex + 1] : undefined;
  const moomooMode = modeValue === "paper" || modeValue === "live" ? modeValue : undefined;
  if (venueArg === "moomoo" || venueArg === "moomoo:paper" || venueArg === "moomoo:live") {
    return financeCycleVenueScope(venueArg, moomooMode);
  }
  if (venueArg === "paper" || venueArg === "alpaca" || venueArg === "alpaca:paper") {
    return "alpaca:paper";
  }
  return undefined;
}

function readNightResearchScope(context: CycleContext): {
  accountId?: string;
  venue?: string;
} {
  // Never fall through to the legacy alpaca:paper scope on a moomoo cycle: an unreadable
  // context file must still use the venue the cycle itself declared.
  const fallbackVenue = declaredCycleVenue(context);
  const contextPath = context.options.researchPlan?.contextPath;
  if (!contextPath) {
    return fallbackVenue === undefined ? {} : { venue: fallbackVenue };
  }
  try {
    const parsed = financeResearchPortfolioContextSchema.parse(
      JSON.parse(fs.readFileSync(contextPath, "utf8")),
    );
    const venueArgIndex = context.options.extraArgs.indexOf("--venue");
    const venueArg = venueArgIndex < 0 ? undefined : context.options.extraArgs[venueArgIndex + 1];
    const mode =
      venueArg === "moomoo:paper"
        ? ("paper" as const)
        : venueArg === "moomoo:live"
          ? ("live" as const)
          : undefined;
    return {
      accountId: parsed.accountId,
      venue: financeCycleVenueScope(parsed.venue, mode),
    };
  } catch {
    return fallbackVenue === undefined ? {} : { venue: fallbackVenue };
  }
}

/**
 * Learning loop, independent of the LLM review.
 *
 * Scoring settled decisions and building a reflection is a pure cross-sample
 * statistic — it needs no model. It used to live at the top of
 * `runNightResearchReview`, which is gated by `nightResearchReviewEnabled`, so
 * `--no-night-research-review` silently switched the whole learning loop off:
 * the last reflection ever written was 2026-11-10 (samples=175), while night
 * settlement kept succeeding through 2026-12-04. Measured, not inferred.
 *
 * The reflection is persisted to its own file because the review is what used
 * to carry it into evidence; without the review it would otherwise be computed
 * and dropped on the floor.
 */
async function runNightLearningLoop(params: {
  context: CycleContext;
  attempt: { firedAt: string; etDate: string };
}): Promise<unknown> {
  const asOf = new Date().toISOString();
  let reflection: unknown = null;
  try {
    const cycle = await buildFinanceReflectionCycle({
      directory: params.context.root.directory,
      asOf,
    });
    reflection = cycle.reflection;
    process.stderr.write(
      `[${new Date().toISOString()}] night reflection considered=${cycle.considered} scored=${cycle.scored} pending=${cycle.pending} declined=${cycle.declined} samples=${cycle.reflection.samples}\n`,
    );
    fs.writeFileSync(
      path.join(params.context.root.directory, `night-reflection-${params.attempt.etDate}.json`),
      `${JSON.stringify(
        {
          schemaVersion: "lcx_night_reflection_v1",
          etDate: params.attempt.etDate,
          at: asOf,
          reflection,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  } catch (error) {
    process.stderr.write(
      `night reflection unavailable: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  // The loop's action half: a rule that stays blocked for several consecutive
  // nights is retired with its evidence instead of being re-evaluated forever.
  try {
    const retirement = await runFinanceIntradayEdgeRetirement({
      directory: params.context.root.directory,
      asOf,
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
  return reflection;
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
    const researchScope = readNightResearchScope(params.context);
    const preferredAccountId =
      researchScope.accountId ?? params.context.intradayController?.accountId;
    const preferredVenue = researchScope.venue ?? "alpaca:paper";
    const evidence = await buildFinanceNightReviewEvidence({
      directory: params.context.root.directory,
      asOf: reviewAsOf,
      etDate: params.attempt.etDate,
      settlement:
        reflection === null
          ? params.settlement
          : Object.freeze({ ...params.settlement, reflection }),
      includeResearchScope: true,
      ...(preferredAccountId === undefined ? {} : { preferredAccountId }),
      preferredVenue,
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
        ...FINANCE_RESEARCH_CHILD_BUDGET_ARGS,
        "--max-concurrency",
        "4",
        "--max-sources-per-job",
        "6",
        "--retry-attempts",
        "1",
        "--execute-modules",
        "--write",
        "--scheduler-summary",
        // No `--full-review` unless the caller asked for the review DAG: the unattended
        // lane runs the direct-answer path, and a plan-less answer is recorded as
        // delivered rather than forcing a review whose cost was not available. A
        // reviewed plan is still adopted whenever one is produced.
        ...(params.context.options.researchFullReview ? ["--full-review"] : []),
        "--decision-mode",
        "research_only",
        "--as-of",
        reviewAsOf,
        "--ask",
        `Night review of net profit, missed opportunities, premature exits, winner retention, portfolio risk and fresh news. Follow the profitReview questions and evidence boundaries in controller evidence. Propose validated experiments, never silently change execution authority or risk limits. Reassess the active evidence and invalidations for: ${params.context.options.researchPlan!.ask}`,
        "--controller-research-scope",
        // The controller built the evidence scope on preferredAccountId/preferredVenue;
        // hand the same scope to the child so its ledger reconstruction matches instead
        // of reading every venue unscoped.
        "--controller-venue",
        preferredVenue,
        ...(preferredAccountId === undefined
          ? []
          : ["--controller-account-id", preferredAccountId]),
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
      const receipt = readResearchReceipt(result.stdout);
      const classifiedFailure = readFinanceResearchFailure(result.stdout, result.stderr);
      // Wiring 2026-11-07: a failed research child frequently emits an empty stdout, so
      // `readResearchReceipt` returned undefined and the self-assessment claimed "no
      // recorded events" for a run that demonstrably failed — a false quiet that hid the
      // break from the next consumer. When no receipt exists, grade the failure itself.
      // A present receipt keeps the richer gate-level trace.
      const reflected = reflectOnResearchRun(
        receipt
          ? {
              receipt,
              persistDirectory: params.context.root.directory,
              etDate: params.attempt.etDate,
            }
          : {
              cycleRecord: {
                runId: `night_review:${params.attempt.etDate}`,
                completedAt: new Date().toISOString(),
                mode: "night_review",
                status: result.ok ? "completed" : "failed",
                ...(result.ok
                  ? {}
                  : {
                      researchFailure: {
                        // The child already classified its terminal cause in stdout/stderr.
                        // Read it instead of leaving the self-assessment to report an
                        // unclassified failure for a known provider stop (observed 12-14..16:
                        // three consecutive night reviews said "cannot tell provider stop
                        // from bug" while the day run carried failureClass=provider_billing).
                        ...(classifiedFailure?.failureClass
                          ? { failureClass: classifiedFailure.failureClass }
                          : {}),
                        reason: `research child ${result.status} (exit=${String(result.exitCode)})${
                          result.signal ? ` signal=${result.signal}` : ""
                        }`,
                      },
                    }),
              },
              persistDirectory: params.context.root.directory,
              etDate: params.attempt.etDate,
            },
      );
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
  /**
   * The venue book could not be synced or reconciled this run. Research still explores on
   * the last known ledger (with the gap recorded as evidence), but no placing cycle may be
   * dispatched: the account facts a placement needs were not observable. 2026-11-10: a
   * dead moomoo bridge used to abort the whole preflight, so the research department
   * stopped exploring exactly when trading was unavailable.
   */
  venueUnavailable?: true;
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
/**
 * Wiring 2026-11-07: real research receipts carry the full evidence packet and measured
 * 9.8-14.7 MB, while this reader capped them at 8 MiB. Every prior-receipt read therefore
 * returned `omitted("prior_receipt_oversize_or_not_file")` and the feedback loop never
 * reached the next run. The cap is a safety bound against a corrupt file, not a gate that
 * should exclude legitimate receipts.
 *
 * Both scheduler-owned output limits are now declared explicitly and overridable: a growing
 * artifact must be an operator decision, never another silent literal going stale. An
 * invalid or absent override falls back to the measured-safe default; 256 MiB is a hard
 * ceiling so a typo cannot allocate unbounded memory on an 8 GB host.
 */
function declaredOutputMaxBytes(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 256 * 1024 * 1024
    ? parsed
    : fallback;
}

export const FINANCE_PRIOR_RECEIPT_MAX_BYTES = declaredOutputMaxBytes(
  process.env.LCX_FINANCE_PRIOR_RECEIPT_MAX_BYTES,
  32 * 1024 * 1024,
);

export const FINANCE_SCHEDULER_STDOUT_MAX_BYTES = declaredOutputMaxBytes(
  process.env.LCX_FINANCE_SCHEDULER_STDOUT_MAX_BYTES,
  2 * 1024 * 1024,
);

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
      Buffer.byteLength(processResult.stdout, "utf8") > FINANCE_SCHEDULER_STDOUT_MAX_BYTES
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
      if (!stat.isFile() || stat.size > FINANCE_PRIOR_RECEIPT_MAX_BYTES) {
        return omitted("prior_receipt_oversize_or_not_file");
      }
      // Allocate exactly the stat'd size instead of a fixed 32 MiB buffer: large receipts
      // are common and this reader runs on an 8 GB host.
      const buffer = Buffer.alloc(stat.size);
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
    if (bytes.length > FINANCE_PRIOR_RECEIPT_MAX_BYTES || hash(bytes) !== written.sha256) {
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

/**
 * Deterministic daily iteration brief.
 *
 * The night research review used to be the only lane that asked "what did we do, what
 * happened, what was wrong". It costs model calls and was disabled. This replaces the
 * *guaranteed* part of that loop with a zero-model read over existing ledgers: the prior
 * run's outcome, the latest scored calls, and the thesis states. It carries no authority;
 * it exists so every day's research sees yesterday instead of re-deriving it.
 */
export async function readFinanceIterationBrief(directory: string, asOf: string) {
  const bounded = (value: unknown, max = 160) =>
    typeof value === "string"
      ? value.length > max
        ? `${value.slice(0, max)} [truncated]`
        : value
      : null;

  let priorRun: Record<string, unknown> | undefined;
  try {
    const lastRun = readFinanceSchedulerState(directory).lastRun as unknown as
      | Record<string, unknown>
      | undefined;
    if (lastRun && typeof lastRun === "object") {
      const execution =
        lastRun.execution && typeof lastRun.execution === "object"
          ? (lastRun.execution as Record<string, unknown>)
          : {};
      priorRun = {
        mode: bounded(lastRun.mode, 16),
        status: bounded(lastRun.status, 32),
        firedAt: bounded(lastRun.firedAt, 40),
        outcome: bounded(execution.outcome, 64),
        blockReason: bounded(execution.blockReason, 120),
      };
    }
  } catch {
    priorRun = undefined;
  }

  const scoredOutcomes: Array<Record<string, unknown>> = [];
  try {
    const raw = fs.readFileSync(path.join(directory, "research-scored.jsonl"), "utf8");
    for (const line of raw
      .split("\n")
      .filter((item) => item.trim())
      .slice(-8)) {
      try {
        const row = JSON.parse(line) as Record<string, unknown>;
        scoredOutcomes.push({
          instrument: bounded(row.instrument, 24),
          direction: bounded(row.direction, 12),
          outcome: row.outcome === 0 || row.outcome === 1 ? row.outcome : null,
          conviction: typeof row.conviction === "number" ? row.conviction : null,
          asOf: bounded(row.asOf, 40),
        });
      } catch {
        // One malformed append must not hide the other outcomes.
      }
    }
  } catch {
    // No scored file yet.
  }

  const parsedAsOf = Date.parse(asOf);
  const recentCutoffMs = (Number.isFinite(parsedAsOf) ? parsedAsOf : Date.now()) - 7 * 86_400_000;
  const projectClosed = (thesis: {
    instrument: string;
    state: string;
    claim: string;
    closedAt: string | null;
    invalidationConditions: readonly string[];
    transitions: readonly { reason: string }[];
  }) => ({
    instrument: bounded(thesis.instrument, 24),
    state: thesis.state,
    claim: bounded(thesis.claim, 160),
    closedAt: bounded(thesis.closedAt, 40),
    reason: bounded(thesis.transitions.at(-1)?.reason, 160),
    invalidationConditions: thesis.invalidationConditions
      .slice(0, 3)
      .map((condition) => bounded(condition, 120)),
  });

  let theses = {
    active: 0,
    invalidated: 0,
    realised: 0,
    recentWindowDays: 7,
    recentlyInvalidated: [] as Array<Record<string, unknown>>,
    recentlyRealised: [] as Array<Record<string, unknown>>,
    activeWatch: [] as Array<Record<string, unknown>>,
  };
  try {
    const ledger = await readFinanceThesisLedger(directory, {});
    const recentClosed = ledger.theses
      .filter(
        (thesis) =>
          thesis.state !== "active" &&
          thesis.closedAt !== null &&
          Date.parse(thesis.closedAt) >= recentCutoffMs,
      )
      .toSorted((left, right) => (right.closedAt ?? "").localeCompare(left.closedAt ?? ""));
    theses = {
      active: ledger.theses.filter((thesis) => thesis.state === "active").length,
      invalidated: ledger.theses.filter((thesis) => thesis.state === "invalidated").length,
      realised: ledger.theses.filter((thesis) => thesis.state === "realised").length,
      recentWindowDays: 7,
      recentlyInvalidated: recentClosed
        .filter((thesis) => thesis.state === "invalidated")
        .slice(0, 5)
        .map(projectClosed),
      recentlyRealised: recentClosed
        .filter((thesis) => thesis.state === "realised")
        .slice(0, 5)
        .map(projectClosed),
      activeWatch: ledger.theses
        .filter((thesis) => thesis.state === "active" && thesis.invalidationConditions.length > 0)
        .toSorted((left, right) => right.openedAt.localeCompare(left.openedAt))
        .slice(0, 3)
        .map((thesis) => ({
          instrument: bounded(thesis.instrument, 24),
          claim: bounded(thesis.claim, 160),
          invalidationConditions: thesis.invalidationConditions
            .slice(0, 3)
            .map((condition) => bounded(condition, 120)),
        })),
    };
  } catch {
    // No thesis book yet.
  }

  const hasHistory =
    priorRun !== undefined ||
    scoredOutcomes.length > 0 ||
    theses.active + theses.invalidated + theses.realised > 0;
  return {
    status: hasHistory ? "available" : "empty",
    boundary: "iteration_evidence_read_only_no_authority",
    asOf,
    priorRun: priorRun ?? null,
    scoredOutcomes,
    theses,
    guidance:
      "recentlyInvalidated are views already proven wrong. For each, state whether you retire it or replace it with a corrected claim, and why. For activeWatch, test the listed invalidation conditions against today's evidence; if one is met, correct or retire that thesis instead of carrying it forward. Never restate a falsified view as current evidence.",
  };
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
  // The ledger is the activation authority; the context file only names an instance.
  // A rotation between cycles must not be able to empty the day, and it must not be
  // applied by guessing: resolve, record, and let the child's gate refuse anything
  // the ledger does not confirm. A ledger read failure degrades to the declaration.
  const declaredStrategyIds = [...portfolioContext.activeStrategyIds];
  try {
    const resolution = await resolvePortfolioStrategyIds(
      params.context.root.directory,
      declaredStrategyIds,
      params.attempt.firedAt,
    );
    if (resolution.substitutions.length > 0) {
      portfolioContext.activeStrategyIds = [...resolution.ids];
      try {
        fs.appendFileSync(
          path.join(params.context.root.directory, "strategy-resolution.jsonl"),
          `${JSON.stringify({
            schemaVersion: "lcx_finance_portfolio_strategy_resolution_v1",
            asOf: params.attempt.firedAt,
            runId: params.attempt.runId,
            declared: declaredStrategyIds,
            resolved: [...resolution.ids],
            substitutions: [...resolution.substitutions],
          })}\n`,
          { mode: 0o600 },
        );
      } catch {
        // The resolution still binds this run; a receipt write failure is recorded by
        // the run's own output rather than turned into a second failure mode.
      }
    }
  } catch (error) {
    params.context.signal.throwIfAborted();
    process.stderr.write(
      `portfolio strategy resolution unavailable: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  const evidencePath = path.join(
    params.context.root.directory,
    `day-research-controller-evidence-${params.attempt.etDate}-${params.attempt.runId}.json`,
  );
  const frozenContextPath = path.join(
    params.context.root.directory,
    `day-research-portfolio-context-${params.attempt.etDate}-${params.attempt.runId}.json`,
  );
  // The canonical ledger venue, not the portfolio context's family name: broker history is
  // recorded under `moomoo:paper` / `moomoo:live`, and the evidence reader applies no alias.
  // A caller with no extra args (tests, an older context) means no venue override, not a crash.
  const args: readonly string[] = params.context.options.extraArgs ?? [];
  const venueIndex = args.indexOf("--venue");
  const venueValue = venueIndex < 0 ? undefined : args[venueIndex + 1];
  const modeIndex = args.indexOf("--moomoo-mode");
  const modeValue = modeIndex < 0 ? undefined : args[modeIndex + 1];
  const moomooMode =
    venueValue === "moomoo:paper" || modeValue === "paper" ? ("paper" as const) : ("live" as const);
  let historicalFeedback: Record<string, unknown> | undefined;
  let controllerHandoff: FinanceResearchControllerHandoff;
  // Book-sync degradation is recorded evidence, not a reason to stop researching.
  let bookSyncDegraded: string | undefined;
  try {
    // A research plan is only as current as the account book it reads. Reconcile the
    // moomoo fills/positions before the preflight so an overnight stop or a missed
    // fill cannot be invisible to the decision that follows.
    if (
      portfolioContext.venue === "moomoo" &&
      params.context.options.extraArgs.includes("--sync-moomoo-history")
    ) {
      const bridge = new MoomooBridgeClient(moomooMode);
      try {
        const sync = await syncMoomooHistory({
          directory: params.context.root.directory,
          accountId: portfolioContext.accountId,
          venue: `moomoo:${moomooMode}`,
          bridge,
          signal: params.context.signal,
        });
        if (!sync.positionsReconciled) {
          // Previously this aborted research. A broker book that disagrees with us is a
          // fact about placement, not about whether the world is worth exploring.
          bookSyncDegraded = `moomoo history left positions unreconciled: ${JSON.stringify(sync.positionDifferences).slice(0, 300)}`;
        }
      } catch (error) {
        params.context.signal.throwIfAborted();
        bookSyncDegraded =
          `moomoo history sync unavailable: ${error instanceof Error ? error.message : String(error)}`.slice(
            0,
            300,
          );
      } finally {
        bridge.close();
      }
    }
    const accountEvidence = await buildFinanceBrokerAccountResearchEvidence({
      directory: params.context.root.directory,
      asOf: params.attempt.firedAt,
      accountId: portfolioContext.accountId,
      venue: financeCycleVenueScope(portfolioContext.venue, moomooMode),
      researchWorkspaceDir: process.env.OPENCLAW_WORKSPACE_DIR?.trim() || DEFAULT_WORKSPACE_DIR,
    });
    historicalFeedback = readFinanceScheduledResearchFeedback({
      directory: params.context.root.directory,
      asOf: params.attempt.firedAt,
      ask: params.context.options.researchPlan!.ask,
      portfolioContext,
      signal: params.context.signal,
    });
    // Wiring 2026-11-07: an `omitted` feedback used to be dropped entirely, so the next run
    // could not tell "no prior feedback" from "feedback was never read". Both outcomes stay
    // visible now. The thinking cycle already diagnoses its own gaps (overnight scan not
    // taken up by research, stale self-assessment, premarket missed), but only its
    // `openQuestions` reached the child — the gaps were written to disk and read by nobody.
    // Carry both diagnostics in ONE read-only evidence item: the next research run sees
    // where the loop is broken without a new evidence shape or any execution authority.
    const disabledThinkingSteps = [
      ...((params.context.options.premarketResearchEnabled ?? true) ? [] : ["premarket_research"]),
      ...(params.context.options.worldResearchEnabled ? [] : ["overnight_world_scan"]),
      ...(params.context.options.nightResearchReviewEnabled ? [] : ["night_review"]),
    ];
    const thinkingAt = new Date(params.attempt.firedAt);
    const thinking = planFinanceThinkingCycle({
      directory: params.context.root.directory,
      at: thinkingAt,
      closedDates: financeClosedDatesFor(thinkingAt),
      ...(disabledThinkingSteps.length > 0 ? { disabledSteps: disabledThinkingSteps } : {}),
    });
    const feedbackEvidence = {
      id: `finance-research-feedback:${params.attempt.runId}`,
      source: "finance-historical-research-feedback",
      timestamp: params.attempt.firedAt,
      text: JSON.stringify({
        ...historicalFeedback,
        // Book freshness is a fact about placement, not about the world. The research
        // child gets the gap explicitly so an unreadable venue cannot masquerade as a
        // reconciled book, and so its theses keep accumulating while trading is down.
        bookSync:
          bookSyncDegraded === undefined
            ? { status: "reconciled" }
            : {
                status: "degraded",
                boundary: "book_freshness_unknown_no_execution_authority",
                reason: bookSyncDegraded,
              },
        thinkingCycle: {
          boundary: "thinking_cycle_diagnostic_only_no_authority",
          gaps: thinking.gaps,
          nextStep: thinking.nextStep,
          steps: thinking.steps.map((step) => ({ id: step.id, status: step.status })),
        },
        // The one read that makes iteration guaranteed rather than optional: yesterday's
        // actions, scored outcomes and thesis state travel with every research run. It is
        // assembled from existing ledgers, costs no model call, and carries no authority.
        iteration: await readFinanceIterationBrief(
          params.context.root.directory,
          params.attempt.firedAt,
        ),
      }),
    };
    // The world scan is the durable record of what the research department already learned
    // about the world (elections, company events, flows, sector rotation). It is written
    // every day but the day lane never read it, so each run restarted blind. Carry a
    // bounded digest as evidence: collection only, no verdict and no execution authority.
    const worldEvidence = (() => {
      const file = path.join(params.context.root.directory, "world-research-latest.json");
      try {
        const raw = JSON.parse(fs.readFileSync(file, "utf8")) as {
          asOf?: unknown;
          topics?: unknown;
        };
        const asOfText = typeof raw.asOf === "string" ? raw.asOf : "";
        const asOfMs = Date.parse(asOfText);
        if (
          !Number.isFinite(asOfMs) ||
          Date.parse(params.attempt.firedAt) - asOfMs > 36 * 60 * 60_000
        ) {
          return undefined;
        }
        const topics = Array.isArray(raw.topics) ? raw.topics : [];
        const lines: string[] = [];
        for (const topic of topics.slice(0, 12)) {
          const record = topic as {
            topic?: { label?: unknown };
            citations?: unknown;
            gaps?: unknown;
          };
          const label =
            typeof record.topic?.label === "string" ? record.topic.label : "world topic";
          const citations = Array.isArray(record.citations) ? record.citations.slice(0, 2) : [];
          if (citations.length === 0) {
            lines.push(`- ${label}: no citation in the scan`);
            continue;
          }
          for (const citation of citations) {
            const row = citation as {
              summary?: unknown;
              provider?: unknown;
              sourceTimestamp?: unknown;
              urlOrArtifact?: unknown;
            };
            const asText = (v: unknown, fallback = ""): string =>
              typeof v === "string" || typeof v === "number" ? String(v) : fallback;
            lines.push(
              `- ${label}: ${asText(row.summary).slice(0, 200)} — ${asText(row.provider, "unknown")}, ${asText(row.sourceTimestamp)}, ${asText(row.urlOrArtifact)}`.slice(
                0,
                420,
              ),
            );
          }
        }
        return {
          id: `finance-world-research:${asOfText}`,
          source: "finance-world-research-scan",
          timestamp: asOfText,
          text: `world research snapshot (collection only; no verdict, no position)\nasOf=${asOfText}\n${lines.join("\n")}`.slice(
            0,
            6_000,
          ),
        };
      } catch {
        return undefined;
      }
    })();
    await writeFinanceNightReviewEvidence(evidencePath, [
      accountEvidence,
      feedbackEvidence,
      ...(worldEvidence === undefined ? [] : [worldEvidence]),
    ]);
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
        ...FINANCE_RESEARCH_CHILD_BUDGET_ARGS,
        "--max-concurrency",
        "4",
        "--max-sources-per-job",
        "6",
        "--retry-attempts",
        "1",
        "--execute-modules",
        "--write",
        "--scheduler-summary",
        // Same reason as the night review: the unattended lane delivers research and
        // leaves execution to the deterministic active-rule cycle. A reviewed capital
        // plan is adopted when one is produced, never required to trade.
        ...(params.context.options.researchFullReview ? ["--full-review"] : []),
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
      ...(bookSyncDegraded === undefined ? {} : { venueUnavailable: true as const }),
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

/**
 * Paper strategy self-iteration, run after night settlement.
 *
 * Distinct from runNightTuning: tuning only *records* a calibration proposal
 * and never changes selection or an execution gate. This stage actually moves
 * the paper strategy's selection/riskBudget so the loop can close. It carries
 * its own cooldown, hard cap and audit ledger, and the pipeline can only touch
 * the paper rule family (see lcx-strategy-iteration.ts for the walls).
 *
 * A failure here must not take the night cycle down, but it must not vanish
 * either: the result is returned and written into the run receipt.
 */
/**
 * Refresh full-history backtest evidence before the night strategy-iteration gate reads it.
 * Zero model calls and zero network: local bar-ledger only, bounded to one sweep per night
 * settlement. A lab failure is returned explicitly, never treated as a passing verdict.
 */
async function runBacktestLabStage(params: { directory: string; firedAt: string }) {
  try {
    const result = await runBacktestLabProfiles({
      directory: params.directory,
      persistRecords: true,
      now: () => new Date(params.firedAt),
    });
    return Object.freeze({
      ok: true,
      status: "completed",
      savedRecords: result.totalSavedRecords,
      profiles: result.profiles.map((item) => ({
        profileId: item.profile.profileId,
        costBps: item.profile.costBps,
        benchmarkTrialId: item.profile.benchmarkTrialId,
        cumulativeTrials: item.bundle.cumulativeTrials,
        shortlist: item.reports.flatMap((report) => report.shortlist),
      })),
    });
  } catch (error) {
    return Object.freeze({
      ok: false,
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Turn tonight's statistical relation findings into concrete testable strategies and judge
 * them with the same DSR/PBO discipline as every other candidate. Passing candidates are
 * implementation requests only — this stage never declares, activates or places anything.
 */
async function runRelationValidationStage(params: { directory: string; firedAt: string }) {
  try {
    const discovery = readOpportunityDiscovery({ directory: params.directory, at: params.firedAt });
    if (discovery === undefined) {
      return Object.freeze({ ok: true, status: "skipped", reason: "no_fresh_discovery" });
    }
    const result = await validateRelationFindings({
      directory: params.directory,
      discovery,
      persistRecords: true,
      now: () => new Date(params.firedAt),
    });
    writeRelationValidation(params.directory, result);
    // Passed relation strategies enter the same alpha lifecycle ledger as self-mined clues,
    // so a relation that later fails the gate is retired by the same append-only rule.
    const existingActive = [...readAlphaLifecycle(params.directory).values()]
      .filter((entry) => entry.action !== "retired" && entry.kind === "self_clue")
      .map((entry) => ({
        id: entry.alphaId,
        kind: "self_clue" as const,
        evidenceSha256: entry.evidenceSha256,
      }));
    const lifecycle = reconcileAlphaLifecycle({
      directory: params.directory,
      active: [
        ...existingActive,
        ...result.passed.map((item) => ({
          id: `relation:${item.ruleId}`,
          kind: "relation_candidate" as const,
          evidenceSha256: createHash("sha256")
            .update(`${item.ruleId}|${item.deflatedSharpeRatio.toFixed(6)}|${item.trials}`)
            .digest("hex"),
        })),
      ],
    });
    return Object.freeze({
      ok: true,
      status: "completed",
      evaluated: result.evaluated,
      passed: result.passed.map((item) => item.ruleId),
      rejected: result.rejected.length,
      lifecycle,
    });
  } catch (error) {
    return Object.freeze({
      ok: false,
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function runStrategyIterationStage(params: { directory: string; firedAt: string }) {
  try {
    const result = await runStrategyIteration({
      directory: params.directory,
      apply: true,
      now: new Date(params.firedAt),
    });
    return Object.freeze({ ok: true, status: result.action, result });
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
export function describeFinanceCycleExecution(
  stdout: string,
  args: readonly string[],
  mode: Mode,
  /**
   * Set when the child's output was cut at the capture cap. A truncated stream cannot be
   * parsed, and reading that as `failed_or_unknown` conflates "the run did not work" with
   * "the run may well have worked and we could not read it". Measured 2026-11-10 ET day
   * slot: a cycle that exited 0 with 86 targets was recorded as a failure for this reason,
   * so `lastSucceeded.day` never advanced.
   */
  evidence: { outputTruncated?: boolean } = {},
) {
  const outputTruncated = evidence.outputTruncated === true;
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
  // An unusable broker book (unfunded, blocked, unreachable, unreconciled) disables placement
  // but does not stop the cycle: targets, drift and the journal are still computed. That is a
  // completed judgement about this run, not a crash — reading it as `failed_or_unknown` turns
  // every correct "cannot place today" refusal into a red day on the scorecard.
  const venueUnavailable = payload.failureKind === "venue_unusable";
  const outcome = outputTruncated
    ? "output_truncated"
    : venueUnavailable
      ? "venue_unavailable"
      : readinessBlocked
        ? "blocked_by_readiness"
        : mode === "night"
          ? cycleOutputSucceeded(stdout)
            ? "settlement"
            : "failed_or_unknown"
          : !placementEnabled
            ? cycleOutputSucceeded(stdout)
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
                    : !cycleOutputSucceeded(stdout)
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
    ...(readinessBlocked
      ? { blockReason: "paper_readiness_not_met" }
      : venueUnavailable
        ? { blockReason: "venue_unavailable_execution_skipped" }
        : outputTruncated
          ? { blockReason: "cycle_output_truncated_unreadable" }
          : {}),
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

type IntradayController =
  | ReturnType<typeof createFinanceAlpacaCycleController>
  | FinanceMoomooCycleController;

type CycleContext = {
  root: FinanceStateDir;
  options: SchedulerOptions;
  signal: AbortSignal;
  intradayController?: IntradayController;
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
  futuQuoteHeartbeatInFlight?: boolean;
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

/**
 * Resolve a portfolio context's declared rule ids against the controller ledger.
 *
 * The context file names rule *instances*. The lifecycle owner rotates them: on
 * 2026-12-07T22:35:58Z an automatic paper iteration activated
 * `trend_risk_normalised_v2_top1_vol26` and retired `..._vol18` in one transaction,
 * while `scheduler-research-portfolio-context.json` still named vol18. The research
 * child's own gate then refused the whole day with `portfolio strategies are not
 * active in the controller ledger`, the day degraded to a maintenance pass, and the
 * 2026-12-08 10:00 ET slot was consumed with no order considered — a routine
 * self-tuning rotation silently killed the next session.
 *
 * The activation record stays the authority: nothing is switched on here. A declared
 * id that is no longer active is re-pointed only when exactly one active rule shares
 * its declared `form` + `formVersion`, which is the same rule family the deployment
 * named; an ambiguous or absent successor keeps the declared id so the child's
 * refusal stands rather than becoming a guess.
 */
export type FinancePortfolioStrategyResolution = Readonly<{
  ids: readonly string[];
  substitutions: readonly Readonly<{
    declared: string;
    resolved: string;
    form: string;
    formVersion: string;
    reason: string;
  }>[];
}>;

export async function resolvePortfolioStrategyIds(
  directory: string,
  declaredIds: readonly string[],
  asOf: string,
): Promise<FinancePortfolioStrategyResolution> {
  const { ledger } = await readFinanceStrategyRuleLedger(directory, { asOf });
  const active = ledger.rules.filter((rule) => rule.state === "active");
  const activeById = new Map(active.map((rule) => [rule.ruleId, rule]));
  const ids: string[] = [];
  const substitutions: Array<{
    declared: string;
    resolved: string;
    form: string;
    formVersion: string;
    reason: string;
  }> = [];
  for (const declaredId of declaredIds) {
    if (activeById.has(declaredId)) {
      ids.push(declaredId);
      continue;
    }
    const declaredRule = ledger.rules.find((rule) => rule.ruleId === declaredId);
    const form = declaredRule?.form;
    const formVersion = declaredRule?.formVersion ?? null;
    const successors =
      form === undefined
        ? []
        : active.filter(
            (rule) =>
              rule.form === form &&
              (rule.formVersion ?? null) === formVersion &&
              rule.ruleId !== declaredId,
          );
    if (successors.length === 1) {
      const successor = successors[0];
      ids.push(successor.ruleId);
      substitutions.push({
        declared: declaredId,
        resolved: successor.ruleId,
        form: successor.form,
        formVersion: formVersion ?? "",
        reason: "declared rule is not active at asOf; same-form successor is active",
      });
      continue;
    }
    // Ambiguous (several same-form successors) or absent: keep the declaration so the
    // child's activation gate refuses with its own reason instead of trading a guess.
    ids.push(declaredId);
  }
  return Object.freeze({
    ids: Object.freeze(ids),
    substitutions: Object.freeze(substitutions),
  });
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

/**
 * Refresh the realised-outcome performance review for every declared strategy rule and persist
 * it. The next daily cycle reads this file and multiplies each allocation's budget by the rule's
 * `suggestedWeightMultiplier`, so a losing or unproven rule is downweighted and a retire-eligible
 * rule is withheld — without widening any allocation or deleting a rule. It is the machine's own
 * daily digestion: no external channel, no model call, just the receipt book joined to the rule
 * ledger. A failure is the caller's responsibility to swallow; this never throws into the run log.
 *
 * It returns the review so the caller can hand it to the retirement owner: this function only
 * reads and writes the review file, and deliberately does not append to the rule ledger itself.
 */
function readSchedulerPolicyAccountId(options: SchedulerOptions): string | undefined {
  const index = options.extraArgs.indexOf("--execution-policy");
  const policyPath = index < 0 ? undefined : options.extraArgs[index + 1];
  if (policyPath === undefined) {
    return undefined;
  }
  try {
    const policy: unknown = JSON.parse(fs.readFileSync(policyPath, "utf8"));
    if (policy && typeof policy === "object" && !Array.isArray(policy)) {
      const accountId = (policy as Record<string, unknown>).accountId;
      return typeof accountId === "string" && accountId.trim().length > 0
        ? accountId.trim()
        : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function digestStrategyRulePerformance(
  directory: string,
  scope: Readonly<{ accountId?: string; venue?: string }> = {},
): Promise<
  Readonly<{ directory: string; performance: FinanceStrategyRulePerformance }> | undefined
> {
  const state = resolveFinanceStateDir({ directory });
  const result = await buildFinanceStrategyRulePerformanceFromState({
    directory: state.directory,
    asOf: new Date().toISOString(),
    ...(scope.accountId === undefined ? {} : { accountId: scope.accountId }),
    ...(scope.venue === undefined ? {} : { venue: scope.venue }),
  });
  if (result.status === "unavailable") {
    return undefined;
  }
  await writeFinanceStrategyRulePerformance(state.directory, result.performance);
  return Object.freeze({ directory: state.directory, performance: result.performance });
}

/**
 * Refresh the model-independent market read from the append-only bar ledger.
 *
 * Deterministic and read-only: no provider, no LLM, no order. It runs after every cycle so the
 * book keeps an actual market observation even when research or model lanes are unavailable.
 * Refuses to overwrite the previous brief with an empty ledger read.
 */
async function digestMarketRegimeBrief(
  directory: string,
): Promise<Readonly<{ directory: string; text: string }> | undefined> {
  const state = resolveFinanceStateDir({ directory });
  const asOf = new Date().toISOString();
  // Market observation owns its own bounded refresh, independent of whether the cycle
  // declared a rule or held a position. A failure here only leaves the previous bars.
  await refreshFinanceEodBarsAndMarks({
    directory: state.directory,
    asOf,
    instruments: [...FINANCE_MARKET_REGIME_CORE_INSTRUMENTS],
  }).catch(() => undefined);
  const brief = await buildFinanceMarketRegimeBrief({
    directory: state.directory,
    asOf,
  });
  if (brief.dataQuality.barCount === 0 || brief.breadth.instruments === 0) {
    // No fresher session has been filed yet (the EOD pass may run before the new bars land).
    // Keep the previous usable brief rather than overwriting it with an all-stale cross-section.
    return undefined;
  }
  await writeFinanceMarketRegimeBrief(state.directory, brief);
  return Object.freeze({ directory: state.directory, text: brief.text });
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
  const broker = venueBroker(venue);
  const executionPolicyAuthorization =
    broker === "alpaca" || broker === "moomoo"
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

/**
 * Paper-only owner relaxation (2026-12-09): a brand-new rule must no longer be sized at 20% once
 * its evidence window is unjudgeable. The readiness gate code is NOT touched — the cycle's own
 * owner-explicit `--allow-unready-paper` flag is only forwarded for a paper day execution. Live
 * never matches: `--mode day` + a paper venue + `--place` are all required, and `moomoo:live` /
 * bare `moomoo` (live default) are not paper venues. *)
 */
export function withPaperReadinessOverride<T extends { argv: readonly string[] }>(
  stage: FinanceSchedulerCycleStage,
  options: T,
): T {
  if (stage !== "execution") {
    return options;
  }
  const argv = options.argv;
  if (!argv.includes("--mode") || argv[argv.indexOf("--mode") + 1] !== "day") {
    return options;
  }
  if (!argv.includes("--place") || argv.includes("--allow-unready-paper")) {
    return options;
  }
  const venueIndex = argv.indexOf("--venue");
  const venue = venueIndex < 0 ? "paper" : (argv[venueIndex + 1] ?? "paper");
  if (!isPaperVenue(venue)) {
    return options;
  }
  return { ...options, argv: [...argv, "--allow-unready-paper"] };
}

async function runScheduledCycleProcess(
  context: CycleContext,
  stage: FinanceSchedulerCycleStage,
  rawOptions: Parameters<typeof runFinanceCycleProcess>[0],
): Promise<FinanceCycleProcessResult> {
  const options = withPaperReadinessOverride(stage, rawOptions);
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

// The 10-minute "research failed, run the whole day cycle again" retry was removed on
// 2026-11-11. All 21 real attempts 2 ended with the identical `research_plan_not_accepted`
// failure; replaying a placing cycle also risks duplicating a venue action. Recovery of
// read-only research now belongs solely to `premarketResearchResumeDue` (bounded backoff,
// no orders). An ET trading day dispatches one day cycle, full stop.

/**
 * Read the classified failure out of a research child's JSON stdout. The child already
 * classifies its terminal cause (`provider_billing`, `provider_quota`, `network`, ...);
 * the scheduler used to discard it, so a quota stop looked like any other failed cycle.
 * Bounded and total: a malformed or oversize body yields undefined, never a throw.
 */
/**
 * Map a provider/process stop phrase to the scheduler's failure vocabulary. One table,
 * used for a committee role error and for the child's stderr alike: the compact summary
 * drops `committee`, so on 2026-11-10 a real `provider_payment_required` reached only
 * stderr and the day was reported as an unclassified research verdict with no answer.
 */
function classifyResearchFailureText(
  value: unknown,
): { failureClass: string; enteredStage?: string } | undefined {
  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }
  const text = value.slice(-4_000).toLowerCase();
  const failureClass = text.includes("provider_payment_required")
    ? "provider_billing"
    : text.includes("provider_quota") || text.includes("rate limit") || text.includes("http 429")
      ? "provider_quota"
      : text.includes("provider_auth")
        ? "provider_auth"
        : text.includes("runtime_timeout") ||
            text.includes("timed out") ||
            text.includes("deadline")
          ? "provider_unavailable"
          : undefined;
  return failureClass === undefined ? undefined : { failureClass, enteredStage: "committee" };
}

/** Reads the receipt first, then falls back to the child's stderr. Both are evidence the
 * scheduler already holds; only the receipt was consulted before. */
export function readFinanceResearchFailure(
  stdout: unknown,
  stderr?: unknown,
):
  | {
      failureClass: string;
      enteredStage?: string;
      runId?: string;
    }
  | undefined {
  return readFinanceResearchFailureFromReceipt(stdout) ?? classifyResearchFailureText(stderr);
}

function readFinanceResearchFailureFromReceipt(stdout: unknown):
  | {
      failureClass: string;
      enteredStage?: string;
      runId?: string;
    }
  | undefined {
  if (typeof stdout !== "string" || stdout.trim().length === 0) {
    return undefined;
  }
  if (Buffer.byteLength(stdout, "utf8") > FINANCE_SCHEDULER_STDOUT_MAX_BYTES) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isObjectRecord(parsed)) {
    return undefined;
  }
  if (!isObjectRecord(parsed.failure)) {
    // A receipt can fail without a top-level `failure` block: the committee records
    // each role's error instead. On 2026-11-06 the research draft returned
    // `model routing failed: provider_payment_required`, the receipt had no `failure`
    // key, and the scheduler therefore reported an unclassified day failure that
    // neither paused nor classified the provider stop. Read the role error as the
    // same evidence the top-level block would have carried.
    const committee = isObjectRecord(parsed.committee) ? parsed.committee : undefined;
    const model = isObjectRecord(committee?.model) ? committee.model : undefined;
    const roleStatuses = Array.isArray(model?.roleStatuses) ? model.roleStatuses : [];
    for (const role of roleStatuses) {
      if (!isObjectRecord(role)) {
        continue;
      }
      const classified = classifyResearchFailureText(role.error);
      if (classified !== undefined) {
        return classified;
      }
    }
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
 * Failure classes where research judged nothing because the provider or the process
 * stopped it. The deterministic rule lane remains available: it needs no model and no
 * research source, and its own readiness/funds/quote/risk gates decide the order.
 *
 * Deliberately absent: `evidence_contract`, `persistence` and `unknown`. Those mean the
 * controller evidence or the book may be unreadable, and a placing cycle would read the
 * same broken evidence — the day still gets its plan-free maintenance pass instead.
 */
const FINANCE_RESEARCH_INFRASTRUCTURE_FAILURE_CLASSES = Object.freeze([
  "provider_quota",
  "provider_billing",
  // `readFinanceResearchFailure` classifies committee role errors with this vocabulary;
  // keep the emitted names here so an auth stop or role timeout also reaches the rule lane
  // instead of being read as a research verdict with no answer.
  "provider_auth",
  "provider_access",
  "provider_unavailable",
  "network",
  "timeout",
  "deadline",
  "cancelled",
  "model_response",
]);

/**
 * True when the research child reported a classified provider/process stop, so no
 * research verdict exists and the deterministic rule lane may act.
 *
 * Two cases deliberately answer false:
 * - A parseable receipt with no classified failure is a verdict (source/committee/
 *   quality refused this research); replacing it with another lane's decision would
 *   substitute a judgement for the one the run actually made.
 * - An empty or unparseable stdout is ambiguous — a deleted evidence file, an
 *   unreadable book and a crash all look identical here, and a placing cycle would
 *   read the same broken evidence. The day still gets its plan-free maintenance pass.
 */
export function researchChildFailedOnInfrastructure(stdout: unknown, stderr?: unknown): boolean {
  const failure = readFinanceResearchFailure(stdout, stderr);
  return (
    failure !== undefined &&
    FINANCE_RESEARCH_INFRASTRUCTURE_FAILURE_CLASSES.includes(failure.failureClass)
  );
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

// Day-cycle quota resume was removed on 2026-11-11. It required `outcome === "not_run"`,
// which the rule lane made unreachable: research failures now still dispatch a placing
// cycle, and replaying one could repeat a venue action. Read-only premarket research owns
// the recharge recovery (`premarketResearchResumeDue`), which cannot duplicate an order.
// `FINANCE_RESEARCH_QUOTA_*` constants stay because that path still uses them.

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
        await (options.sync ?? syncIntradayBarsWithFallback)({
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

/**
 * Whether a day attempt that already fired today may be repeated without a human.
 *
 * `lastFired[mode] === etDate` used to remove the ET day permanently, so a failure that
 * stopped before the venue was reached cost the whole session: on 2026-12-08 the 10:00 ET
 * attempt degraded to a maintenance pass (the research child refused a rule the night
 * iteration had retired twelve hours earlier) and nothing could re-enter the trading lane
 * until the following morning — a resident that trades only when someone notices is not the
 * product. The retry below is deliberately narrow, because the guard exists for one reason:
 * never repeat a possible venue action.
 *
 * Allowed only when the recorded attempt is *provably pre-venue*: it exited failed, and its
 * execution receipt reports no placement (`reportedPlacements` null). One retry per ET date,
 * at least `retryNotBeforeMs` after the failure, and never from a money/position stop, where
 * the account facts a retry would size against are themselves unknown.
 */
export const FINANCE_DAY_RETRY_DELAY_MS = 5 * 60_000;

export function financeDayRetryEligibility(
  state: SchedulerState,
  etDate: string,
  nowMs: number,
): Readonly<{ allowed: boolean; reason: string; attempt: 1 | 2; retryOf?: string }> {
  if (state.lastStatus.day !== "failed") {
    return Object.freeze({ allowed: false, reason: "previous_attempt_not_failed", attempt: 1 });
  }
  const lastRun = state.lastRun as
    | {
        mode?: unknown;
        etDate?: unknown;
        status?: unknown;
        runId?: unknown;
        researchAttempt?: unknown;
      }
    | undefined;
  if (
    lastRun === undefined ||
    lastRun.mode !== "day" ||
    lastRun.etDate !== etDate ||
    lastRun.status !== "failed"
  ) {
    return Object.freeze({ allowed: false, reason: "previous_run_not_this_day", attempt: 1 });
  }
  if (lastRun.researchAttempt === 2) {
    // One retry. A second failure is a fact about the day, not a transient to keep poking.
    return Object.freeze({ allowed: false, reason: "retry_already_used", attempt: 2 });
  }
  const execution =
    isObjectRecord(lastRun) && isObjectRecord((lastRun as Record<string, unknown>).execution)
      ? ((lastRun as Record<string, unknown>).execution as Record<string, unknown>)
      : undefined;
  // An absent execution receipt is unknown, not "nothing was placed": a crash mid-dispatch
  // leaves no record and the venue may hold an order. Only an explicit `null` count proves
  // the attempt stopped before placement.
  if (execution?.reportedPlacements !== null) {
    return Object.freeze({
      allowed: false,
      reason: "previous_attempt_may_have_placed",
      attempt: 1,
    });
  }
  const stamp = (value: unknown): string => (typeof value === "string" ? value : "");
  const failedAtMs = Date.parse(
    stamp((lastRun as Record<string, unknown>).completedAt) ||
      stamp((lastRun as Record<string, unknown>).firedAt),
  );
  if (Number.isFinite(failedAtMs) && nowMs - failedAtMs < FINANCE_DAY_RETRY_DELAY_MS) {
    return Object.freeze({ allowed: false, reason: "retry_delay_not_elapsed", attempt: 1 });
  }
  return Object.freeze({
    allowed: true,
    reason: "previous_attempt_failed_before_the_venue",
    attempt: 2,
    ...(typeof lastRun.runId === "string" ? { retryOf: lastRun.runId } : {}),
  });
}

async function fire(context: CycleContext, mode: Mode, slotKey: string = mode): Promise<boolean> {
  if (context.signal.aborted) {
    return false;
  }
  const directory = context.root.directory;
  // Resolve a standing moomoo:paper/moomoo:live switch once per attempt, before anything reads
  // context.options.extraArgs below. This is the only place that array is reassigned for this
  // reason; every existing reader (idle reconciliation, day/night argv, research preflight venue
  // detection) already reads it fresh each call, so this is the single point of control (G4).
  // It changes which venue the next cycle targets, never whether Live is authorized -- see
  // finance-venue-switch.ts for why that boundary cannot be moved here.
  const venueSwitch = readMoomooVenueSwitch(directory);
  const switchedExtraArgs = applyMoomooVenueSwitch(context.options.extraArgs, venueSwitch);
  if (switchedExtraArgs !== context.options.extraArgs) {
    process.stderr.write(
      `moomoo venue switch applied: now ${venueSwitch!.venue} (set ${venueSwitch!.setAt} by ${venueSwitch!.setBy}: ${venueSwitch!.reason})\n`,
    );
    context.options.extraArgs = [...switchedExtraArgs];
  }
  const startedAt = Date.now();
  const state = readFinanceSchedulerState(directory);
  const firedEtDate = financeEtClock(new Date(startedAt)).date;
  const recovered = reconcileStaleSchedulerRunningState(
    state,
    firedEtDate,
    effectiveCycleSlots(context).map(financeCycleSlotKey),
  );
  if (recovered.length > 0) {
    process.stderr.write(
      `cycle recovered: stale running ${recovered
        .map((row) => `${row.mode}@${row.attemptedDate ?? "unknown"}`)
        .join(", ")}; marked interrupted before ET ${firedEtDate}\n`,
    );
    writeFinanceSchedulerState(directory, state);
  }
  const intentPending =
    mode === "day" && slotKey === "day" && readPendingFinanceIntent(directory) !== undefined;
  const retry =
    mode === "day" && slotKey === "day" && state.lastFired.day === firedEtDate
      ? financeDayRetryEligibility(state, firedEtDate, startedAt)
      : undefined;
  const attempt = {
    ...(mode === "day" && context.options.researchPlan
      ? { researchAttempt: retry?.allowed === true ? retry.attempt : 1 }
      : {}),
    ...(retry?.allowed === true && retry.retryOf !== undefined
      ? { retryOf: retry.retryOf, retryReason: retry.reason }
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
  // Three unrelated causes used to share one line ("check lastFired, running state or
  // reconciliation"), and on 2026-11-10 that sentence made an operator conclude the ET day
  // was already spent when the real cause was simply that the 09:30 slot had not arrived.
  // Name the exact cause; the refusal itself is unchanged.
  if (fs.existsSync(legacyClaim)) {
    process.stderr.write(
      `cycle blocked: legacy claim ${path.basename(legacyClaim)} exists for ET ${attempt.etDate} ${mode}; reconcile that attempt before replaying\n`,
    );
    return false;
  }
  if (state.lastFired[mode] === attempt.etDate && !(retry?.allowed === true) && !intentPending) {
    process.stderr.write(
      retry === undefined
        ? `cycle blocked: ${mode} already completed for ET ${attempt.etDate}; the next attempt is the next ET trading day\n`
        : `cycle blocked: ${mode} already fired for ET ${attempt.etDate} (retry ${retry.reason}); the next attempt is the next ET trading day\n`,
    );
    return false;
  }
  if (retry?.allowed === true) {
    // The previous attempt is recorded as failed with no placement, so re-entering is not a
    // replay. Say so in the process log; the run record carries researchAttempt=2.
    process.stderr.write(
      `cycle retry: day ${attempt.etDate} failed before the venue (${retry.reason}); one autonomous retry\n`,
    );
  }
  if (state.lastStatus[slotKey] === "running") {
    process.stderr.write(
      `cycle blocked: ${slotKey} is still marked running for ET ${state.lastFired[slotKey] ?? "unknown"}; the previous attempt must be reconciled before replay\n`,
    );
    return false;
  }
  // Persist before spawning, for both scheduled and manual attempts. A crash is
  // uncertain execution, not permission to repeat a possible venue action.
  state.lastFired[slotKey] = attempt.etDate;
  state.lastStatus[slotKey] = "running";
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
  // An on-demand rebalance request carries no new market view: it asks the deterministic
  // drift lane to bring the book back to the target the active rule already declares. It runs
  // now, not at the next slot, and skips the research preflight that would spend minutes (and
  // model budget) re-deriving a view nobody asked for.
  const pendingIntent = mode === "day" ? readPendingFinanceIntent(directory) : undefined;
  if (pendingIntent !== undefined) {
    process.stderr.write(
      `finance intent ${pendingIntent.intent.intentId}: ${pendingIntent.intent.kind}` +
        (pendingIntent.intent.kind === "rebalance"
          ? " (deterministic lane, no research)"
          : " (full decision)") +
        ` reason=${pendingIntent.intent.reason}\n`,
    );
  }
  // A rebalance request forms no new market view, so it skips the preflight; a research
  // request is exactly the opposite and must run it.
  const intentSkipsResearch = pendingIntent?.intent.kind === "rebalance";
  const research =
    mode === "day" &&
    (context.options.premarketResearchEnabled ?? true) &&
    context.options.researchPlan &&
    !intentSkipsResearch
      ? dayPreflightProgressFailure
        ? failedDayResearchPreflight("read_failed", dayPreflightProgressFailure.error)
        : await runDayResearchPreflight({
            context,
            attempt,
            portfolioPlanPath,
          })
      : undefined;
  // Direct-answer delivery is tracked separately from capital adoption: it means the run
  // produced a research answer, never that a portfolio plan exists. Keeping it out of
  // `researchAccepted` is what stops a plan-less run from entering the execution branch.
  const researchDelivered = (() => {
    if (!research?.ok) {
      return undefined;
    }
    try {
      return readDeliveredDirectAnswer(JSON.parse(research.stdout));
    } catch {
      return undefined;
    }
  })();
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
  let result: Awaited<ReturnType<typeof runScheduledCycleProcess>>;
  let maintenanceAccepted = false;
  let ruleExecutionAccepted = false;
  const maintenanceArgs = context.options.extraArgs.filter((arg) => arg !== "--place");
  // Research can end without an adoptable capital plan in several ways: it reported a
  // classified provider/process stop, delivered a direct answer instead of a reviewed
  // plan, or ran to a verdict whose gates did not pass. None of those is a trading halt —
  // the active declared rule still computes a deterministic target, and the day cycle's
  // own readiness, funds, quote, risk, deduplication and reconciliation gates decide
  // whether it becomes an order. The rule lane never receives `--portfolio-plan`, so a
  // rejected research plan on disk is never executed.
  // Excluded on purpose: an explicit reviewed abstention, a plan whose provenance did not
  // bind (researchPayload present but not accepted), and a preflight that never read the
  // account (controllerEvidenceStatus — that is an evidence failure, not a rule opportunity).
  // 2026-12-29 owner decision: the rule lane is independent of a research verdict with no
  // answer. The 2026-11-09 experiment that widened this guard was blocked by the then
  // current safety assertions; those assertions have been re-scoped to what they actually
  // protect (no rejected plan execution, no placement outside the execution gate) instead
  // of asserting that research failure silences the active rule.
  // A venue whose book could not be synced or reconciled is not usable for placement this
  // run: the account facts a placement needs were never observed. Research already ran on
  // the last known ledger, so the day degrades to maintenance instead of dispatching a
  // placing child that can only fail.
  // This is NOT "the account has no money". An underfunded but readable account passes this
  // gate and is refused later by the execution gate's buying-power check — which is exactly
  // what makes a first run with no cash a safe rehearsal instead of a silent no-op.
  const venueUsable = research?.venueUnavailable !== true;
  const ruleExecutionEligible =
    // A queued rebalance intent is the resident's own request for the deterministic lane;
    // it needs no research verdict, and waiting for one is exactly the "has to run the whole
    // thing before it may act" rigidity the owner called out on 2026-12-08.
    (intentSkipsResearch && mode === "day" && venueUsable && !context.signal.aborted) ||
    (mode === "day" &&
      venueUsable &&
      !context.signal.aborted &&
      research !== undefined &&
      !researchAccepted &&
      researchAbstention === undefined &&
      researchPayload === undefined &&
      research.controllerEvidenceStatus === undefined);
  // A queued intent gets its own run authorization in either lane: the slot attempt already
  // holds `daily-cycle:<date>`, and the execution-safety ledger must not read a deliberate
  // second request as a replay of the first one.
  // A run-scoped authorization, not the 1..5 attempt ordinal: the ordinal made a sixth
  // on-demand request in one ET day impossible, which is the opposite of "act any time".
  const intentAuthorizationArgs =
    pendingIntent === undefined
      ? []
      : [
          "--authorization-id",
          `daily-cycle:${attempt.etDate}#intent-${pendingIntent.intent.intentId.slice(0, 8)}`,
        ];
  if (researchAccepted && venueUsable) {
    result = await runScheduledCycleProcess(context, "execution", {
      argv: [
        "--import",
        "tsx",
        CYCLE_SCRIPT,
        "--json",
        "--mode",
        mode,
        "--dir",
        directory,
        ...intentAuthorizationArgs,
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
    });
  } else if (ruleExecutionEligible) {
    result = await runScheduledCycleProcess(context, "execution", {
      argv: [
        "--import",
        "tsx",
        CYCLE_SCRIPT,
        "--json",
        "--mode",
        "day",
        "--dir",
        directory,
        ...intentAuthorizationArgs,
        ...context.options.extraArgs,
      ],
      cwd: REPO_ROOT,
      timeoutMs: context.options.timeoutMs,
      signal: context.signal,
    });
    // A readiness gate refusal is a completed judgement about new exposure, not a
    // crashed cycle: the receipt states the reason and no order was sent. Counting it as
    // a failure is the "always red" symptom for a system that correctly declined.
    // The same holds when the broker book is unusable: the cycle computed targets and
    // disabled placement. Running the maintenance fallback on top would repeat a pass
    // whose only possible outcome is the same refusal.
    const ruleOutcome = describeFinanceCycleExecution(
      result.stdout,
      context.options.extraArgs,
      "day",
    ).outcome;
    ruleExecutionAccepted =
      (result.ok && cycleOutputSucceeded(result.stdout)) ||
      ruleOutcome === "blocked_by_readiness" ||
      ruleOutcome === "venue_unavailable";
    if (!ruleExecutionAccepted) {
      // A readiness refusal is a decision about new exposure, not a reason to stop
      // observing the book. Reuse the existing no-new-exposure maintenance pass.
      const maintenance = await runScheduledCycleProcess(context, "execution", {
        argv: [
          "--import",
          "tsx",
          CYCLE_SCRIPT,
          "--json",
          "--mode",
          "day",
          "--dir",
          directory,
          "--maintenance-only",
          ...maintenanceArgs,
        ],
        cwd: REPO_ROOT,
        timeoutMs: context.options.timeoutMs,
        signal: context.signal,
      });
      maintenanceAccepted = maintenance.ok && cycleOutputSucceeded(maintenance.stdout);
    }
  } else if (mode === "day" && research?.controllerEvidenceStatus === undefined) {
    // Research failed or abstained. The day still needs its book observed: history sync,
    // marks and protective-stop recovery run in a no-new-exposure pass. Skipping the
    // whole cycle here would let a research refusal also stop position maintenance.
    //
    // A preflight that never reached research (controller evidence invalid, unreadable or
    // misconfigured) is not a research verdict. A maintenance pass would read the same
    // account evidence that just failed, so it can only add a second failure — and it
    // would mark the day as attempted-with-a-cycle for a book we already know we cannot
    // read. Those failures are reported by the preflight itself.
    result = await runScheduledCycleProcess(context, "execution", {
      argv: [
        "--import",
        "tsx",
        CYCLE_SCRIPT,
        "--json",
        "--mode",
        "day",
        "--dir",
        directory,
        "--maintenance-only",
        ...maintenanceArgs,
      ],
      cwd: REPO_ROOT,
      timeoutMs: context.options.timeoutMs,
      signal: context.signal,
    });
    maintenanceAccepted = result.ok && cycleOutputSucceeded(result.stdout);
  } else {
    result = research as Awaited<ReturnType<typeof runScheduledCycleProcess>>;
  }
  // A child that could not use the broker book (unfunded, unreachable, unreconciled)
  // completed its judgement with placement disabled. Both dispatch branches need this:
  // the rule lane above accepts the same outcome, and an accepted research plan whose
  // placing child hit the venue must not turn the day red for a correct refusal.
  const executionVenueUnavailable =
    describeFinanceCycleExecution(result.stdout, context.options.extraArgs, mode, {
      outputTruncated: result.outputTruncated,
    }).outcome === "venue_unavailable";
  let cycleAccepted = researchAccepted
    ? (result.ok && cycleOutputSucceeded(result.stdout)) || executionVenueUnavailable
    : ruleExecutionEligible
      ? ruleExecutionAccepted || maintenanceAccepted
      : maintenanceAccepted;
  if (pendingIntent !== undefined) {
    // The queue is the durability: the intent leaves it only once its run has an outcome,
    // so a crash mid-run re-enters as a *running* cycle instead of a lost request.
    try {
      completeFinanceIntent(directory, pendingIntent, {
        status: cycleAccepted ? "completed" : "failed",
        runId: attempt.runId,
        placements: financeCyclePlacementCount(result.stdout),
        detail: describeFinanceCycleExecution(result.stdout, context.options.extraArgs, mode)
          .outcome,
      });
      process.stderr.write(
        `finance intent ${pendingIntent.intent.intentId}: ${cycleAccepted ? "completed" : "failed"}\n`,
      );
    } catch (error) {
      process.stderr.write(
        `finance intent ${pendingIntent.intent.intentId}: could not record its outcome (${
          error instanceof Error ? error.message : String(error)
        })\n`,
      );
    }
  }
  let settlement: PinnedNightSettlement | undefined;
  let nightSettlementFailure: { status: "invalid"; reason: string } | undefined;
  if (mode === "night" && cycleAccepted) {
    try {
      settlement = parseNightSettlement(result.stdout, directory);
    } catch (error) {
      // The night child already settled what it could and exited. A summary that cannot be
      // parsed is a degraded receipt, not a failed night: failing the whole cycle here made
      // a formatting mismatch look like a lost session. Record it, skip the follow-ups that
      // depend on the summary, and let the run stay `completed`.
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
    mode === "night" && context.options.nightUniverseRefreshEnabled && !context.signal.aborted
      ? await refreshFinanceUniverseSelection({ context, attempt })
      : undefined;
  const tuningLifecycle =
    settlement && context.options.nightTuningEnabled
      ? runNightTuning({ directory, firedAt: attempt.firedAt, settlement })
      : undefined;
  // Paper strategy self-iteration closes the loop that tuning leaves open. It is
  // gated on settlement (there must be a new outcome to learn from) but not on
  // nightTuningEnabled: the owner asked for the system to iterate its own paper
  // strategy, and that switch has been off.
  const backtestSweep =
    settlement && mode === "night"
      ? await runBacktestLabStage({ directory, firedAt: attempt.firedAt })
      : undefined;
  const relationValidation =
    settlement && mode === "night"
      ? await runRelationValidationStage({ directory, firedAt: attempt.firedAt })
      : undefined;
  const strategyIteration =
    settlement && mode === "night"
      ? await runStrategyIterationStage({ directory, firedAt: attempt.firedAt })
      : undefined;
  const reviewSettlement = nightSettlementFailure
    ? undefined
    : (settlement ??
      (mode === "night"
        ? unavailableNightSampleSettlement(result, directory, attempt.firedAt)
        : undefined));
  // The learning loop runs on every night settlement, whether or not the LLM
  // review is enabled. Reflection is a statistic, not a model call; gating it on
  // the review is what silently stopped it after 2026-11-10.
  const nightLearning =
    mode === "night" ? await runNightLearningLoop({ context, attempt }) : undefined;
  const nightReview =
    reviewSettlement && context.options.researchPlan && context.options.nightResearchReviewEnabled
      ? await runNightResearchReview({
          context,
          attempt,
          settlement: reviewSettlement,
        })
      : undefined;
  // readLatestFinanceReflection() — consumed by the execution path before it
  // decides — only reads night-review-evidence-*.json. When the LLM review lane
  // runs, runNightResearchReview writes that file with the reflection folded in.
  // It does not run when there is no research plan or the lane is disabled (the
  // production launchd plist passes --no-night-research-review), so without this
  // the reader stayed pinned to the 2026-11-10 evidence file even though the
  // learning loop kept computing a fresh reflection. Write the same file with
  // the same settlement entry id here, so both launch modes converge.
  if (nightReview === undefined && nightLearning !== undefined && reviewSettlement) {
    try {
      const evidencePath = path.join(directory, `night-review-evidence-${attempt.etDate}.json`);
      // The reader (readLatestFinanceReflection) only needs the settlement
      // entry's `text` to be JSON carrying a valid `reflection`. Reusing the
      // full buildFinanceNightReviewEvidence here would require a research
      // scope (held positions / active rules) that an empty book legitimately
      // has, so the reflection would be dropped exactly when there is least
      // data to reflect on. Keep any entries a prior writer left behind and
      // replace only the settlement entry this reader looks for.
      const existing = JSON.parse(
        await fs.promises.readFile(evidencePath, "utf8").catch(() => "[]"),
      ) as FinanceCommitteeEvidence[];
      const rest = Array.isArray(existing)
        ? existing.filter((entry) => entry?.id !== `finance-night:settlement:${attempt.etDate}`)
        : [];
      const settlementEntry = {
        id: `finance-night:settlement:${attempt.etDate}`,
        source: "finance-night-settlement",
        timestamp: new Date().toISOString(),
        text: JSON.stringify({
          schemaVersion: FINANCE_NIGHT_REVIEW_CONTEXT_SCHEMA_VERSION,
          etDate: attempt.etDate,
          ...reviewSettlement,
          reflection: nightLearning,
        }),
      };
      await writeFinanceNightReviewEvidence(evidencePath, [...rest, settlementEntry]);
    } catch (error) {
      // A reflection that cannot reach the reader is a real degradation: say so.
      process.stderr.write(
        `night reflection evidence write unavailable: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }
  // Classify the research stop so the state can tell a quota pause from a quality
  // refusal. The night review is recorded but not auto-resumed: replaying a night
  // cycle re-runs settlement, universe selection and tuning, which needs its own
  // per-mode replay-safety analysis before it may repeat.
  const researchFailure =
    (research ? readFinanceResearchFailure(research.stdout, research.stderr) : undefined) ??
    (nightReview ? readFinanceResearchFailure(nightReview.stdout, nightReview.stderr) : undefined);
  const nightReviewAccepted = nightReview === undefined || nightReview.acceptance.ok;
  // The night review is an auxiliary research lane. Its failure is recorded as a
  // degradation on the receipt, but the settlement/universe/tuning work it follows is
  // still a completed night: failing the whole cycle here was the "always red" symptom
  // for a missing model or a rejected review candidate, neither of which invalidates the
  // settled book.
  const accepted =
    researchAbstention !== undefined
      ? true
      : researchAccepted
        ? // Tuning is feedback over already-finished outcomes. A tuning proposal that cannot
          // be built or reviewed is recorded on the receipt; it never turns the day red.
          cycleAccepted
        : ruleExecutionEligible
          ? // A rule cycle that placed, or refused for a stated reason, is a completed
            // judgement; the refusal is recorded in `execution`, not hidden as a crash.
            ruleExecutionAccepted
          : // A delivered direct answer is the day's research outcome. If the maintenance
            // pass then has an auxiliary gap, record it in the receipt; it does not turn a
            // delivered answer into a failed day.
            researchDelivered !== undefined;
  /**
   * Delivered but not adopted: a direct research answer exists, yet there is no accepted
   * capital plan. Record it as `completed` rather than `succeeded` so delivery is never
   * mistaken for an adopted strategy. A night with an unparseable settlement summary is
   * the same shape: the session ran, the follow-ups were skipped.
   */
  const deliveredWithoutPlan =
    accepted &&
    (nightSettlementFailure !== undefined ||
      (researchDelivered !== undefined &&
        (!researchAccepted || !venueUsable) &&
        !ruleExecutionAccepted));
  // Research delivered while the venue was unusable is a completed exploration, not a
  // failed trade: the gap is stated in `researchBlockReason` and the execution receipt.
  const researchBlockReason = researchAbstention
    ? "research_no_allocation"
    : nightSettlementFailure !== undefined
      ? "night_settlement_summary_invalid"
      : research?.controllerEvidenceStatus === "invalid_scope"
        ? "controller_evidence_invalid_scope"
        : research?.controllerEvidenceStatus === "invalid_config"
          ? "controller_evidence_invalid_config"
          : research?.controllerEvidenceStatus === "read_failed"
            ? "controller_evidence_read_failed"
            : !venueUsable || executionVenueUnavailable
              ? "venue_unavailable_execution_skipped"
              : researchDelivered !== undefined
                ? "research_delivered_unreviewed_no_capital_plan"
                : "research_plan_not_accepted";
  const record = {
    ...attempt,
    ...result,
    ok: accepted,
    cycleExitCode: result.exitCode,
    exitCode: accepted ? 0 : !accepted && result.exitCode === 0 ? 2 : result.exitCode,
    status:
      researchAbstention !== undefined
        ? ("succeeded" as const)
        : accepted
          ? deliveredWithoutPlan || !venueUsable || executionVenueUnavailable
            ? ("completed" as const)
            : ("succeeded" as const)
          : maintenanceAccepted
            ? ("failed" as const)
            : result.ok && !accepted
              ? ("failed" as const)
              : result.status,
    durationMs: Date.now() - startedAt,
    completedAt: new Date().toISOString(),
    execution:
      researchAccepted && venueUsable
        ? describeFinanceCycleExecution(result.stdout, context.options.extraArgs, mode, {
            outputTruncated: result.outputTruncated,
          })
        : ruleExecutionEligible
          ? describeFinanceCycleExecution(result.stdout, context.options.extraArgs, mode, {
              outputTruncated: result.outputTruncated,
            })
          : maintenanceAccepted
            ? {
                ...describeFinanceCycleExecution("", maintenanceArgs, mode),
                outcome: "maintenance",
                blockReason: researchBlockReason,
              }
            : {
                ...describeFinanceCycleExecution("", context.options.extraArgs, mode),
                outcome: "not_run",
                blockReason: researchBlockReason,
              },
    ...(research
      ? {
          researchPlanRefresh: {
            // `ok` here answers "did research deliver something usable today?", not
            // "was a capital plan adopted". A delivered direct answer counts as ok.
            ok:
              researchAccepted ||
              researchAbstention !== undefined ||
              researchDelivered !== undefined,
            status: research.status,
            exitCode: research.exitCode,
            planPath: researchAccepted || researchAbstention ? portfolioPlanPath : null,
            ...((researchAccepted || researchAbstention) && planWrite
              ? { portfolioPlanWrite: planWrite }
              : {}),
            ...(researchDelivered
              ? {
                  delivery: {
                    boundary: DELIVERED_ANSWER_BOUNDARY,
                    review: researchDelivered.review,
                    source: researchDelivered.source,
                    answer: researchDelivered.answer,
                    // Explicit: a delivered answer is not an adopted capital plan.
                    adopted: false,
                  },
                }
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
            // The reviewed cycle already settled; a slow/failed review is a diagnostic
            // gap, not a reason to mark the night's settlement as failed.
            degraded: !nightReviewAccepted,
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
    ...(backtestSweep ? { backtestSweep } : {}),
    ...(relationValidation ? { relationValidation } : {}),
    ...(strategyIteration ? { strategyIteration } : {}),
    ...(nightLearning === undefined ? {} : { nightLearning }),
    ...(settlement?.sampleSource ? { nightSampleSourceRead: settlement.sampleSource } : {}),
    ...(nightSettlementFailure ? { nightSettlementFailure } : {}),
  };

  if (record.ok) {
    state.lastSucceeded[slotKey] = attempt.etDate;
  }
  state.lastStatus[slotKey] = record.status;
  state.lastRun = record;
  writeFinanceSchedulerState(directory, state);
  fs.appendFileSync(path.join(directory, RUNS_LOG), `${JSON.stringify(record)}\n`);
  // Self-digestion: every completed run refreshes the realised-outcome performance review so the
  // next cycle reads fresh per-rule weight/retire proposals. It is a diagnostic digest — a failure
  // here never marks the run failed.
  const digestVenue = financeCycleVenueScope(
    context.options.extraArgs[context.options.extraArgs.indexOf("--venue") + 1] ?? "paper",
  );
  const digestAccountId = readSchedulerPolicyAccountId(context.options);
  const digest = await digestStrategyRulePerformance(directory, {
    ...(digestAccountId === undefined ? {} : { accountId: digestAccountId }),
    ...(digestVenue === "paper" ? {} : { venue: digestVenue }),
  }).catch((error) => {
    process.stderr.write(
      `strategy rule performance digest failed (non-fatal): ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    return undefined;
  });
  // The action half of the same review: a rule that stayed negative across a repeated sample is
  // retired in the append-only ledger, which is the only thing that can honestly zero its budget
  // forever. Separate from the digest so a retirement failure cannot discard the review file, and
  // non-fatal for the same reason.
  if (digest) {
    await runFinanceRuleOutcomeRetirement(digest)
      .then((retirement) => {
        if (retirement.retired.length > 0) {
          process.stderr.write(
            `strategy rule outcome retirement: retired ${retirement.retired.join(", ")}\n`,
          );
        }
        for (const failure of retirement.failed) {
          process.stderr.write(
            `strategy rule outcome retirement failed for ${failure.ruleId} (non-fatal): ${failure.error}\n`,
          );
        }
      })
      .catch((error) => {
        process.stderr.write(
          `strategy rule outcome retirement failed (non-fatal): ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
      });
  }
  // The market read is independent of trade outcomes: it is refreshed from observed bars even
  // when the cycle traded nothing or a research/model lane was unavailable.
  await digestMarketRegimeBrief(directory)
    .then((regime) => {
      if (regime) {
        process.stdout.write(
          `market regime brief refreshed: ${regime.text.split("\n")[1] ?? "no breadth read"}\n`,
        );
      }
    })
    .catch((error) => {
      process.stderr.write(
        `market regime brief refresh failed (non-fatal): ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
    });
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
      // The retired-exit lane used to parse every policy with the Alpaca schema.
      // Under moomoo that schema rejects `lcx_moomoo_cycle_policy_v1`, so the whole
      // exit lane failed on every open session (caught by the outer try, but it
      // left retired positions unmanaged). Parse with the schema that matches the
      // declared venue; both schemas carry `accountId`.
      const venueArg = args[args.indexOf("--venue") + 1] ?? "paper";
      const broker = venueArg === "paper" ? "alpaca" : venueBroker(venueArg);
      const modeArgIndex = args.indexOf("--moomoo-mode");
      const moomooModeArg = modeArgIndex >= 0 ? args[modeArgIndex + 1] : undefined;
      const accountId =
        broker === "moomoo"
          ? financeMoomooCyclePolicySchema.parse(policy).accountId
          : financeAlpacaCyclePolicySchema.parse(policy).accountId;
      // Canonical venue label (`moomoo:paper` / `moomoo:live`), never bare `moomoo`: receipts
      // and readers scope on the broker:mode label. Split form `--venue moomoo --moomoo-mode live`
      // must not fall back to paper.
      const venueLabel =
        broker === "moomoo"
          ? venueArg === "moomoo:live" || (venueArg === "moomoo" && moomooModeArg === "live")
            ? "moomoo:live"
            : "moomoo:paper"
          : "alpaca:paper";
      const retiredTargets = await readFinanceRetiredIntradayExitTargets(
        context.root.directory,
        accountId,
        venueLabel,
      );
      const dynamicTargets =
        context.options.intraday?.instrumentSource === "system_universe" &&
        context.options.intraday.strategyContract
          ? await readFinanceDynamicIntradayExitTargets(
              context.root.directory,
              // The live controller's accountId is the venue's; `null` = whichever
              // account holds intraday inventory at this venue.
              null,
              context.options.intraday.scope?.kind === "system_universe"
                ? context.options.intraday.instruments
                : [],
              venueLabel,
            )
          : [];
      const targets = [...retiredTargets, ...dynamicTargets];
      for (const target of targets) {
        if (context.signal.aborted) {
          break;
        }
        let exitController: IntradayController;
        let result: Awaited<ReturnType<typeof runFinanceIntradayMonitorTick>>;
        try {
          // The exit must use the venue that owns the position. Under moomoo the
          // Alpaca controller would seek a 401 quote and place on the wrong book.
          exitController =
            broker === "moomoo"
              ? createFinanceMoomooCycleController({
                  directory: context.root.directory,
                  policy,
                  instruments: [target.instrument],
                  mode: venueLabel === "moomoo:live" ? "live" : "paper",
                  maxAgeMs: numericExtra(args, "--execution-max-age-ms"),
                })
              : createFinanceAlpacaCycleController({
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
            venue: venueLabel,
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
            sync: syncIntradayBarsWithFallback,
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
            venue: venueLabel,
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
            capFractions: {
              order: numericExtra(args, "--max-order-notional-fraction"),
              instrument: numericExtra(args, "--max-instrument-notional-fraction"),
            },
            signal: context.signal,
          });
          {
            const artifactEvidence = await recordFinanceIntradayResult({
              workspaceDir: process.env.OPENCLAW_WORKSPACE_DIR?.trim() || DEFAULT_WORKSPACE_DIR,
              directory: context.root.directory,
              accountId: exitController.accountId,
              venue: venueLabel,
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
      // A dynamic-universe rule (paperUniverseScope=fresh_us_equity_selection_v1)
      // cannot run under a `strategy_universe` scope: the monitor rejects that
      // combination as blocked_invalid_monitor_scope. It must take the snapshot
      // path below, which binds selectedInstruments and executionInstruments from
      // the validated universe. Without this, an active_rule + dynamic rule book
      // silently produces zero decisions forever (measured 2026-12-08).
      const hasDynamicUniverseRule = contracts.some(
        (contract) => contract.paperUniverseScope === "fresh_us_equity_selection_v1",
      );
      if (options.intraday.instrumentSource === "active_rule" && !hasDynamicUniverseRule) {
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

function createIntradayControllerForOptions(
  directory: string,
  options: SchedulerOptions,
): IntradayController | undefined {
  if (options.command !== "loop" || !options.intraday?.place) {
    return undefined;
  }
  const args = options.extraArgs;
  const venue = args[args.indexOf("--venue") + 1] ?? "paper";
  // Each venue owns its own account, quote and reconciliation seam. A moomoo cycle must
  // never inherit the Alpaca controller (it would place an Alpaca order), and an Alpaca
  // cycle must never inherit moomoo. Bare `paper` remains the legacy Alpaca alias.
  const broker = venue === "paper" ? "alpaca" : venueBroker(venue);
  if (broker === "moomoo") {
    return createFinanceMoomooCycleController({
      directory,
      instruments: options.intraday.executionInstruments,
      mode: venue === "moomoo:live" ? "live" : "paper",
      maxAgeMs: numericExtra(args, "--execution-max-age-ms"),
      policy: JSON.parse(fs.readFileSync(args[args.indexOf("--execution-policy") + 1], "utf8")),
    });
  }
  if (broker !== "alpaca") {
    process.stderr.write(
      `[scheduler] intraday controller unavailable for venue ${venue}: no controller is declared for this venue\n`,
    );
    return undefined;
  }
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
    if (context.intradayController && "inspectReconciliation" in context.intradayController) {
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
      // Diagnostics are optional evidence about why a readback reached its status. An
      // adapter that returns none has still reconciled the account; treating a missing
      // array as a failed readback would turn a healthy book into a blocked one.
      issues = refreshed.accountReconciliation.issues ?? [];
      differences = refreshed.accountReconciliation.differences ?? [];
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

/**
 * Resident reconciliation for a Moomoo paper/live account. The Alpaca path above reads its
 * controller / syncs Alpaca history; Moomoo has no stream push, so the same idle heartbeat
 * pulls broker deals into the shared ledger via syncMoomooHistory. Without this, a venue fill
 * whose terminal order identity was lost (e.g. an `unknown` safety claim) stays invisible to
 * the book until a day-cycle preflight — the operator had to reconcile it by hand.
 *
 * Emits the same AccountReconciliationObservation shape as the Alpaca path so a failure is
 * never silent, and never widens authority: it only records fills the broker already reports.
 */
export async function reconcileResidentMoomooAccount(
  context: CycleContext,
  source: "idle",
): Promise<void> {
  context.lastIdleReconciliationAtMs = Date.now();
  context.observeAccountReconciliation?.({
    source,
    phase: "started",
    observedAt: new Date().toISOString(),
  });
  try {
    const args = context.options.extraArgs;
    const modeIndex = args.indexOf("--moomoo-mode");
    const venueIndex = args.indexOf("--venue");
    const venueValue = venueIndex < 0 ? undefined : args[venueIndex + 1];
    const mode =
      venueValue === "moomoo:live" || (modeIndex >= 0 && args[modeIndex + 1] === "live")
        ? "live"
        : "paper";
    const accountId = readSchedulerPolicyAccountId(context.options);
    if (!accountId) {
      throw new Error("moomoo idle reconciliation requires a policy accountId");
    }
    const bridge = new MoomooBridgeClient(mode);
    let sync: Awaited<ReturnType<typeof syncMoomooHistory>>;
    try {
      sync = await syncMoomooHistory({
        directory: context.root.directory,
        accountId,
        venue: `moomoo:${mode}`,
        bridge,
        signal: context.signal,
      });
    } finally {
      bridge.close();
    }
    context.signal.throwIfAborted();
    const readiness = sync.positionsReconciled ? "reconciled" : "unavailable";
    context.observeAccountReconciliation?.({
      source,
      phase: "readback",
      observedAt: new Date().toISOString(),
      readiness,
      reasons: [statusReason(sync)],
      issues: sync.positionDifferences.map(
        (diff) => `${diff.instrument}:ledger=${diff.ledgerQuantity}:broker=${diff.brokerQuantity}`,
      ),
    });
    await maintainAfterSuccessfulReconciliation(context, readiness);
  } catch (error) {
    context.observeAccountReconciliation?.({
      source,
      phase: "failed",
      observedAt: new Date().toISOString(),
      error,
    });
    if (!context.signal.aborted) {
      process.stderr.write(
        `[${new Date().toISOString()}] moomoo idle reconciliation failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }
}

/** Bounded, non-sensitive reason for a moomoo history sync observation. */
function statusReason(sync: Awaited<ReturnType<typeof syncMoomooHistory>>): string {
  // MoomooHistoryReceipt.status is currently only ever "raw_history_synced" (it throws, rather
  // than returning another status literal, on failure) — see MoomooHistoryReceipt.
  return `fillsRecorded=${sync.fillsRecorded}`;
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

/**
 * Which resident idle reconciliation lane the controller args declare. Pure so the venue split
 * is testable without a live bridge: Alpaca uses its controller/stream; Moomoo uses an idle
 * history pull (it has no stream push). Both require their explicit sync opt-in.
 */
export function resolveIdleReconciliationLane(
  args: readonly string[],
): "alpaca" | "moomoo" | undefined {
  const venueIndex = args.indexOf("--venue");
  const venue = venueIndex < 0 ? undefined : args[venueIndex + 1];
  if (
    args.includes("--sync-moomoo-history") &&
    (venue === "moomoo:paper" || venue === "moomoo" || venue === "moomoo:live")
  ) {
    return "moomoo";
  }
  if (args.includes("--sync-alpaca-history") && venue === "alpaca") {
    return "alpaca";
  }
  return undefined;
}

async function reconcileIdleAccountIfDue(context: CycleContext): Promise<void> {
  const lane = resolveIdleReconciliationLane(context.options.extraArgs);
  const alpacaIdle = lane === "alpaca";
  const moomooIdle = lane === "moomoo";
  const now = Date.now();
  if (
    !context.signal.aborted &&
    (alpacaIdle || moomooIdle) &&
    (context.lastIdleReconciliationAtMs === undefined ||
      now - context.lastIdleReconciliationAtMs >= FINANCE_IDLE_RECONCILIATION_INTERVAL_MS)
  ) {
    // Record the attempt time before awaiting so a failing broker cannot turn the
    // one-minute scheduler heartbeat into an unbounded retry loop. The next
    // bounded attempt happens after the same interval; placement still performs
    // its own fresh reconciliation immediately before any order.
    if (moomooIdle) {
      // Moomoo has no stream push; its idle pull is the only resident reconciliation.
      await reconcileResidentMoomooAccount(context, "idle");
      return;
    }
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
  /**
   * Cap how many instruments one tick dispatches. The bar source has a small per-minute
   * budget (Twelve Data: ~7/min locally), so an uncapped sweep dispatches all ~74 and only
   * the first few get fresh bars; the rest degrade, and because every tick restarts at the
   * head of the list the tail never refreshes (2026-12-12: SPY refreshed 6x, tail symbols
   * starved). Capping the batch and carrying the remainder through `onYield` turns the sweep
   * into a fair rotation across ticks. 0/undefined keeps the old uncapped behaviour.
   */
  maxPerTick?: number;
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
    // Keep one initial operation for owned-position monitoring. A due phase, a full
    // per-tick batch, or a finished research child can then reclaim scheduling without
    // aborting a trade. A full batch hands the remainder back so the next tick resumes
    // from here instead of restarting at the head of the list.
    const batchFull =
      options.maxPerTick !== undefined &&
      options.maxPerTick > 0 &&
      dispatched >= options.maxPerTick;
    if (dispatched > 0 && (batchFull || options.shouldYield?.())) {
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
  // Result records must be labelled with the venue that actually produced them.
  // Hardcoding alpaca:paper here used to file moomoo paper outcomes into the
  // Alpaca learning book, silently corrupting the feedback loop.
  const tickArgs = context.options.extraArgs;
  const tickVenueArg = tickArgs[tickArgs.indexOf("--venue") + 1] ?? "paper";
  const tickVenueLabel =
    tickVenueArg === "paper"
      ? "alpaca:paper"
      : venueBroker(tickVenueArg) === "moomoo"
        ? tickVenueArg
        : "alpaca:paper";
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
      // One batch per tick, sized to the bar source's per-minute budget. An uncapped
      // sweep spent the whole budget on the head of the list and starved the tail.
      maxPerTick: TWELVE_DATA_INTRADAY_BUDGET_PER_MINUTE,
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
          venue: tickVenueLabel,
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
          venue: tickVenueLabel,
          instrument,
          muse: true,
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
          sync: syncIntradayBarsWithFallback,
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
            venue: tickVenueLabel,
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
        // Non-decision statuses used to be silent, which hid a monitor that could not
        // see its own position (DELL 2026-12-23). Log once per instrument per status.
        if (isIntradayMonitorDiagnosticStatus(result.status)) {
          if (lastDiagnosticMonitorStatus.get(instrument) !== result.status) {
            lastDiagnosticMonitorStatus.set(instrument, result.status);
            process.stdout.write(
              `[${new Date().toISOString()}] intraday ${instrument} monitorStatus=${result.status}\n`,
            );
          }
        } else {
          lastDiagnosticMonitorStatus.delete(instrument);
        }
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
              capFractions: {
                order: numericExtra(context.options.extraArgs, "--max-order-notional-fraction"),
                instrument: numericExtra(
                  context.options.extraArgs,
                  "--max-instrument-notional-fraction",
                ),
              },
              tradeDecisionReviewer: createIntradayTradeDecisionReviewer(
                [
                  context.options.researchPlan?.ask,
                  (() => {
                    const clock = financeEtClock(new Date());
                    const inspection = inspectLatestResearchConclusion(
                      context.root.directory,
                      clock.date,
                      financeEtClock(new Date(Date.now() - 86_400_000)).date,
                      FINANCE_RESEARCH_QUOTA_MAX_ATTEMPTS,
                    );
                    return inspection.available
                      ? formatResearchConclusionObjective(inspection)
                      : undefined;
                  })(),
                  readPortalDecisionContext().text,
                ]
                  .filter(
                    (part): part is string => typeof part === "string" && part.trim().length > 0,
                  )
                  .join("\n\n") || undefined,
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
                venue: tickVenueLabel,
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
            // The refusal reason lives in the outcome ledger; printing only the model
            // review status made payment look like the cause for every refusal
            // (2026-12-24: 924 of 1005 refusals were risk_budget_order_notional_exceeded).
            const refusalReasons =
              isObjectRecord(execution.outcome) && Array.isArray(execution.outcome.reasons)
                ? execution.outcome.reasons
                    .filter((reason): reason is string => typeof reason === "string")
                    .join(",")
                : "";
            process.stdout.write(
              `[${new Date().toISOString()}] intraday ${instrument} execution=${execution.status} modelReview=${reviewStatus}${tradeDecisionReview ? ` latencyMs=${tradeDecisionReview.latencyMs}` : ""}${refusalReasons ? ` reasons=${refusalReasons.slice(0, 240)}` : ""}\n`,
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

/** Effective venue after a standing moomoo switch; paper stays RTH-only, live gets 23/5 slots. */
function effectiveCycleSlots(context: CycleContext) {
  const args = applyMoomooVenueSwitch(
    context.options.extraArgs,
    readMoomooVenueSwitch(context.root.directory),
  );
  const index = args.indexOf("--venue");
  return financeCycleSlotsForVenue(index < 0 ? undefined : args[index + 1]);
}

function scheduledCycleDue(context: CycleContext): boolean {
  const clock = financeEtClock(new Date());
  const state = readFinanceSchedulerState(context.root.directory);
  const slots = effectiveCycleSlots(context);
  return slots.some(
    (slot) =>
      isFinanceCycleSlotDue(slot, clock, state.lastFired) ||
      // The pending autonomous retry is a due cycle for this guard: the intraday tick must
      // not start an order while the retrying day cycle is about to read the same book.
      (financeCycleSlotKey(slot) === "day" &&
        clock.minutes >= slot.hour * 60 + slot.minute &&
        financeDayRetryEligibility(state, clock.date, Date.now()).allowed) ||
      (financeCycleSlotKey(slot) === "day" &&
        readPendingFinanceIntent(context.root.directory) !== undefined),
  );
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
  const venueIndex = options.extraArgs.indexOf("--venue");
  const venue = venueIndex < 0 ? "paper" : (options.extraArgs[venueIndex + 1] ?? "paper");
  // This pass prices the Alpaca paper book from Alpaca bars. A moomoo book is priced
  // by the moomoo cycle/maintenance owner; mixing the two would value one venue with
  // the other venue's data.
  if (venueBroker(venue) !== "alpaca") {
    return undefined;
  }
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
/** Keep the resident process's futu CLI quote + OAuth refresh alive without a new timer. */
function startFutuQuoteHeartbeatIfDue(context: CycleContext): void {
  if (context.futuQuoteHeartbeatInFlight || context.signal.aborted) {
    return;
  }
  context.futuQuoteHeartbeatInFlight = true;
  void runFutuQuoteHeartbeat({ directory: context.root.directory })
    .then((result) => {
      context.futuQuoteHeartbeatInFlight = false;
      if (result.probed && result.state?.status === "error") {
        process.stderr.write(
          `futu-quote-heartbeat degraded: ${result.state.error ?? "unknown error"}\n`,
        );
      }
    })
    .catch((error: unknown) => {
      context.futuQuoteHeartbeatInFlight = false;
      process.stderr.write(
        `futu-quote-heartbeat unavailable: ${error instanceof Error ? error.message : "unknown error"}\n`,
      );
    });
}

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
      // One line per pass. An unchanged tape is a real result (zero appended), and without a
      // receipt the only visible states would be failure and silence — indistinguishable from
      // never having run. `unquoted` (no usable trade on the tape), `skippedOlder` (a trade
      // older than the mark in effect) and `unmarked` (open, but no eligible price this pass)
      // must stay distinct: collapsing them hides which side of the read degraded.
      process.stderr.write(
        `position marking ${outcome.status}: open=${outcome.openInstruments.length}` +
          ` observed=${outcome.quotes.found}` +
          ` unquoted=${outcome.quotes.missing.length}` +
          ` unsupported=${outcome.quotes.unsupported.length}` +
          ` appended=${outcome.marked.filter((item) => item.appended).length}` +
          ` skippedOlder=${outcome.skippedOlderMarks.length}` +
          ` unmarked=${outcome.missingQuote.length}\n`,
      );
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

/**
 * Consume durable agent wake requests. `maintenance` is the no-new-exposure book pass;
 * `day`/`night` reuse the exact scheduled-cycle path and its replay guards, so a wake
 * cannot bypass authorization, market hours, reconciliation or position risk.
 */
async function runDueFinanceWakes(context: CycleContext): Promise<void> {
  if (context.signal.aborted) {
    return;
  }
  let claimed: readonly FinanceSchedulerWakeState[];
  try {
    claimed = claimDueFinanceSchedulerWakes(context.root.directory, { limit: 2 });
  } catch (error) {
    // The wake queue is auxiliary scheduling state. A read failure must not stop
    // the fixed slots or the protection ticks.
    process.stderr.write(
      `finance wake claim failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return;
  }
  for (const wake of claimed) {
    if (context.signal.aborted) {
      break;
    }
    let ok = false;
    let detail: string | undefined;
    try {
      if (wake.mode === "maintenance") {
        const result = await runScheduledCycleProcess(context, "execution", {
          argv: [
            "--import",
            "tsx",
            CYCLE_SCRIPT,
            "--json",
            "--mode",
            "day",
            "--dir",
            context.root.directory,
            "--maintenance-only",
            ...context.options.extraArgs.filter((arg) => arg !== "--place"),
          ],
          cwd: REPO_ROOT,
          timeoutMs: context.options.timeoutMs,
          signal: context.signal,
        });
        ok = result.ok && cycleOutputSucceeded(result.stdout);
        if (!ok) {
          detail = `maintenance cycle did not complete (exit=${result.exitCode ?? "unknown"})`;
        }
      } else {
        ok = await fire(context, wake.mode);
        if (!ok) {
          detail =
            "scheduler refused the attempt; check lastFired, running state or reconciliation";
        }
      }
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    try {
      completeFinanceSchedulerWake(context.root.directory, {
        wakeId: wake.wakeId,
        ok,
        ...(detail === undefined ? {} : { detail }),
      });
    } catch (error) {
      process.stderr.write(
        `finance wake completion failed for ${wake.wakeId}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    process.stdout.write(
      `finance wake ${wake.wakeId} mode=${wake.mode} ok=${ok}${detail ? ` detail=${detail}` : ""}\n`,
    );
  }
}

async function tick(context: CycleContext): Promise<void> {
  await runTradingTick(context, () => scheduledCycleDue(context));
  // Agent-requested follow-ups are durable schedule intents, not orders. Consume them
  // before the fixed slots so a day wake becomes today's attempt and the slot dedupes
  // through the existing lastFired guard instead of firing twice.
  await runDueFinanceWakes(context);
  for (const slot of effectiveCycleSlots(context)) {
    if (context.signal.aborted) {
      break;
    }
    // Re-read time and state after each cycle; a long day cycle can cross midnight.
    const clock = financeEtClock(new Date());
    const state = readFinanceSchedulerState(context.root.directory);
    // A day attempt that died before the venue leaves lastFired at today, which the slot
    // predicate reads as "done". The slot is the only caller of fire(), so the retry has to
    // be admitted here as well — otherwise the rule that makes a lost slot recoverable would
    // never be consulted (2026-12-08: the 10:00 ET attempt degraded to maintenance and the
    // session stayed at zero until a human ran the cycle).
    const intentDue =
      financeCycleSlotKey(slot) === "day" &&
      !isFinanceCycleSlotDue(slot, clock, state.lastFired) &&
      readPendingFinanceIntent(context.root.directory) !== undefined;
    const retryDue =
      financeCycleSlotKey(slot) === "day" &&
      !isFinanceCycleSlotDue(slot, clock, state.lastFired) &&
      clock.minutes >= slot.hour * 60 + slot.minute &&
      financeDayRetryEligibility(state, clock.date, Date.now()).allowed;
    if (intentDue || retryDue || isFinanceCycleSlotDue(slot, clock, state.lastFired)) {
      await fire(context, slot.mode, financeCycleSlotKey(slot));
    }
  }
  // Recovery has its existing bounded child and must not delay an already-due phase.
  await recoverFinanceUniverseIfNeeded(context);
  // Marks are the input to every valuation read, and the book only ever refreshed them on a
  // fill. Refresh them here on an interval, in flight, so a slow price source cannot delay the
  // next trading decision.
  startPositionMarkingIfDue(context);
  startFutuQuoteHeartbeatIfDue(context);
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
  // Freshness is judged by the snapshot's completed-session date, not its file mtime.
  // An mtime-only guard drifts: a refresh triggered intraday carries the prior session's date,
  // and stays "young" for 20h while the day cycle already demands a newer completed session.
  // Compare the declared sessionDate against the latest completed session at this moment.
  try {
    const snapshot = JSON.parse(fs.readFileSync(latest, "utf8")) as {
      liquidityPreScreen?: { sessionDate?: unknown };
    };
    const sessionDate = snapshot.liquidityPreScreen?.sessionDate;
    if (universeSnapshotSessionIsCurrent(sessionDate, new Date().toISOString())) {
      return;
    }
  } catch {
    // Absent or malformed snapshot: refresh below.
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

const ARTIFACT_ARCHIVE_SCRIPT = path.join(
  REPO_ROOT,
  "scripts",
  "operator",
  "lcx-finance-artifact-archive.ts",
);
/** Weekly cadence; must stay above the 30-day settlement horizon the archiver enforces. */
const ARTIFACT_ARCHIVE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
/** Guards against re-spawning within one long-lived process; the manifest mtime guards restarts. */
let artifactArchiveStartedAtMs: number | null = null;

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
  if (!options.worldResearchEnabled) {
    return;
  }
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

/**
 * The factory's waste-recovery step: once a week, outside the cash session, move dated
 * daily artifacts into state/archive. Runs the same operator an owner can run by hand,
 * so automation and manual invocation cannot drift. The operator is dry-run by default,
 * so the child is spawned with --apply; it is idempotent and verifies every gzip before
 * removing a source. Cadence is gated by the newest archive manifest's mtime (survives a
 * restart) plus an in-process guard (prevents re-spawn within this loop). A failed start
 * is reported and never affects scheduling — the next tick retries.
 */
function startArtifactArchiveIfDue(root: FinanceStateDir): void {
  const now = Date.now();
  if (
    artifactArchiveStartedAtMs !== null &&
    now - artifactArchiveStartedAtMs < ARTIFACT_ARCHIVE_INTERVAL_MS
  ) {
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
  // Newest archive manifest is the durable "last run" record across restarts.
  const archiveDir = path.join(path.dirname(root.directory), "archive");
  let lastRunMs = 0;
  try {
    for (const entry of fs.readdirSync(archiveDir)) {
      if (!entry.startsWith("daily-manifest-") || !entry.endsWith(".json")) {
        continue;
      }
      const m = fs.statSync(path.join(archiveDir, entry)).mtimeMs;
      if (m > lastRunMs) {
        lastRunMs = m;
      }
    }
  } catch {
    // No archive dir yet: treat as never run and let the operator create it.
  }
  if (now - lastRunMs < ARTIFACT_ARCHIVE_INTERVAL_MS) {
    return;
  }
  const log = fs.openSync(path.join(root.directory, "artifact-archive.log"), "a", 0o600);
  try {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", ARTIFACT_ARCHIVE_SCRIPT, "--dir", root.directory, "--apply"],
      {
        cwd: REPO_ROOT,
        detached: true,
        stdio: ["ignore", log, log],
      },
    );
    child.once("error", (error: Error) => {
      process.stderr.write(`artifact archive child failed: ${error.message}\n`);
    });
    const pid = childPid(child);
    if (pid === null) {
      throw new Error("artifact archive spawn returned no pid");
    }
    child.unref();
    artifactArchiveStartedAtMs = now;
    process.stderr.write(`artifact archive started pid=${pid}\n`);
  } catch (error) {
    process.stderr.write(
      `artifact archive not started: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  } finally {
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
  pid?: number | null,
): Pick<PremarketResearchAttempt, "outcome" | "failureClass" | "completedAt"> | null {
  const file = premarketAttemptStdoutPath(directory, etDate, attempt);
  // A detached child that dies before it can print leaves an empty/absent stdout. Treating
  // that as "still running" kept the attempt outcome forever unset, so a recharge could
  // never resume a research day that had actually aborted at startup (measured 2026-12-14:
  // pid 58587 dead, 0-byte stdout, no completedAt for four consecutive days). A dead pid
  // distinguishes an aborted child from one that is genuinely still writing. The class is
  // deliberately NOT in FINANCE_RESEARCH_QUOTA_FAILURE_CLASSES: an abort with no receipt is
  // made visible, but it is never auto-replayed, so a crash cannot become a retry loop.
  const exitedWithoutReceipt = (): Pick<
    PremarketResearchAttempt,
    "outcome" | "failureClass" | "completedAt"
  > | null => {
    if (pid == null || isPidAlive(pid)) {
      return null;
    }
    let completedAt: string;
    try {
      completedAt = fs.statSync(file).mtime.toISOString();
    } catch {
      completedAt = new Date().toISOString();
    }
    return { outcome: "failed", failureClass: "child_exited_without_receipt", completedAt };
  };
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    // No stdout file yet: still running unless the recorded child has already exited.
    return exitedWithoutReceipt();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return exitedWithoutReceipt();
  }
  if (!isObjectRecord(parsed)) {
    return exitedWithoutReceipt();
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
  // Wiring 2026-11-11: a provider stop can leave a full `needs_review` receipt with no
  // top-level `failure` block — the committee records each role's error instead. Reading
  // only `parsed.failure` classified three consecutive quota-stopped premarket days as
  // `outcome: "receipt"`, so `premarketResearchResumeDue` never fired after a recharge.
  // Reuse the scheduler's existing role-error classifier (one failure vocabulary) rather
  // than inventing a second one. `outcome: "failed"` still means "nothing was persisted":
  // replay is allowed only when BOTH learning sections explicitly report not_eligible
  // with no results. A receipt that may have written theses stays a receipt, unchanged.
  if (premarketReceiptPersistedNothing(parsed)) {
    const classified = readFinanceResearchFailureFromReceipt(raw);
    if (
      classified !== undefined &&
      FINANCE_RESEARCH_QUOTA_FAILURE_CLASSES.includes(classified.failureClass)
    ) {
      return { outcome: "failed", failureClass: classified.failureClass, completedAt };
    }
  }
  if (typeof parsed.runId === "string" || typeof parsed.status === "string") {
    return { outcome: "receipt", completedAt };
  }
  return null;
}

/** Fail-closed proof that a receipt wrote no theses or strategy drafts, so a replay cannot
 * duplicate persisted work. Missing or unfamiliar sections are treated as "may have
 * persisted" — the conservative direction, since the caller replays only `failed`. */
function premarketReceiptPersistedNothing(parsed: Record<string, unknown>): boolean {
  for (const key of ["thesisLearning", "strategyLearning"] as const) {
    const section = parsed[key];
    if (!isObjectRecord(section) || section.status !== "not_eligible") {
      return false;
    }
    const results = section.results;
    if (Array.isArray(results) && results.length > 0) {
      return false;
    }
  }
  return true;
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
  const pid = typeof parsed.pid === "number" ? parsed.pid : null;
  const outcome = readPremarketAttemptOutcome(directory, etDate, attempts, pid);
  return {
    schemaVersion: PREMARKET_RESEARCH_ATTEMPT_SCHEMA,
    etDate,
    attempts,
    startedAt,
    pid,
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
export async function startPremarketResearch(
  root: FinanceStateDir,
  options: SchedulerOptions,
): Promise<void> {
  if (!(options.premarketResearchEnabled ?? true)) {
    return;
  }
  const plan = options.researchPlan;
  if (!plan?.ask) {
    return;
  }
  const etDate = financeEtClock(new Date()).date;
  // The overnight scan asks the day a question, joined by falsifiable clues mined from our
  // own scored outcomes. Opt-in: only an ask file that contains the placeholder is filled,
  // so an operator who never asked for this keeps their text byte-for-byte and the target
  // extraction from the ask is untouched.
  const selfClues = buildSelfClues(root.directory, new Date());
  const plane = await inspectFinanceEvidencePlane(root.directory);
  const activeRelationCandidates = [...readAlphaLifecycle(root.directory).values()]
    .filter((entry) => entry.action !== "retired" && entry.kind === "relation_candidate")
    .map((entry) => ({
      id: entry.alphaId,
      kind: "relation_candidate" as const,
      evidenceSha256: entry.evidenceSha256,
    }));
  const alphaLifecycle = reconcileAlphaLifecycle({
    directory: root.directory,
    active: [
      ...selfClues.clues.map((clue) => ({
        id: clue.id,
        evidenceSha256: clue.evidenceSha256,
      })),
      ...activeRelationCandidates,
    ],
    ...(plane.backtest
      ? {
          evidencePlane: {
            dataFingerprint: plane.backtest.dataFingerprint,
            costBps: plane.backtest.costBps,
            ...(plane.statistics ? { discoveryAsOf: plane.statistics.asOf } : {}),
            ...(plane.backtest.recordId ? { backtestRecordId: plane.backtest.recordId } : {}),
          },
        }
      : {}),
  });
  try {
    writeSelfClues(root.directory, selfClues);
  } catch (error) {
    process.stderr.write(
      `self clues not recorded: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  const composed = composeResearchAskWithOpenQuestions({
    ask: plan.ask,
    opportunities: readLatestWorldOpportunities(root.directory)?.opportunities ?? [],
    selfClues: selfClues.clues,
  });
  // The day plan is rewritten every tick, before any early return: it is the one place
  // that says which thinking is due and which hand-off is still open. Writing it only
  // when a research run starts would leave it missing exactly when it is needed — on a
  // day whose research already ran.
  // Compute the plan once: the on-disk hand-off and the child's evidence must agree.
  const thinkingPlan = planFinanceThinkingCycle({
    directory: root.directory,
    at: new Date(),
    closedDates: financeClosedDatesFor(new Date()),
  });
  try {
    fs.writeFileSync(
      path.join(root.directory, `thinking-cycle-${etDate}.json`),
      `${JSON.stringify(thinkingPlan, null, 2)}\n`,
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
  // Wiring 2026-11-07: premarket research used to receive only the plan's `openQuestions`
  // (empty when the overnight scan found no candidates), so the plan's self-diagnosed gaps
  // never reached the run that is meant to close them. Hand them over through the existing
  // `--controller-evidence` channel. Deliberately NOT folding them into the ask: that would
  // change the ask hash and break the historical-feedback match repaired in this same file.
  const premarketAsOf = new Date().toISOString();
  const premarketEvidencePath = path.join(
    root.directory,
    `premarket-thinking-evidence-${etDate}.json`,
  );
  const thinkingEvidence = [
    {
      id: `finance-thinking-cycle:${etDate}`,
      source: "finance-thinking-cycle-diagnostic",
      timestamp: premarketAsOf,
      text: JSON.stringify({
        boundary: "thinking_cycle_diagnostic_only_no_authority",
        gaps: thinkingPlan.gaps,
        nextStep: thinkingPlan.nextStep,
        steps: thinkingPlan.steps.map((step) => ({ id: step.id, status: step.status })),
      }),
    },
    ...(() => {
      // Single discovery pipeline: one artifact, one evidence entry, one freshness rule.
      // Open questions with falsifiers, never directions or execution authority.
      const discovery = readOpportunityDiscovery({
        directory: root.directory,
        at: premarketAsOf,
      });
      return discovery === undefined
        ? []
        : [
            {
              id: `finance-discovery:${etDate}`,
              source: "finance-opportunity-discovery",
              timestamp: premarketAsOf,
              text: JSON.stringify(discovery),
            },
          ];
    })(),
    ...(() => {
      const clues = readSelfClues({ directory: root.directory, at: premarketAsOf });
      return clues === undefined
        ? []
        : [
            {
              id: `finance-self-clues:${etDate}`,
              source: "finance-self-clue-mining",
              timestamp: premarketAsOf,
              text: JSON.stringify({ ...clues, alphaLifecycle }),
            },
          ];
    })(),
  ];
  fs.writeFileSync(premarketEvidencePath, `${JSON.stringify(thinkingEvidence, null, 2)}\n`, {
    mode: 0o600,
  });
  const record = readPremarketResearchAttempt(root.directory, etDate);
  if (record === null && premarketResearchStartedDate === etDate) {
    // In-process guard for a failed marker write: nothing durable says we started.
    return;
  }
  if (
    record !== null &&
    (!options.researchResumeEnabled || !premarketResearchResumeDue(record, new Date()))
  ) {
    return;
  }
  const attempt = (record?.attempts ?? 0) + 1;
  // The day preflight re-points a declared strategy id to the active same-form successor
  // before handing the context to the research child; premarket used to pass the raw
  // declared context, so the child's own gate refused after a routine rule rotation
  // (observed 2026-12-15: "portfolio strategies are not active in the controller ledger
  // at asOf: trend_risk_normalised_v2_top1_vol18" — every premarket attempt failed).
  // Resolve the same way here; an unresolvable id still falls through to the child's
  // refusal rather than a guess.
  let portfolioContextPath = plan.contextPath;
  if (portfolioContextPath) {
    try {
      const declaredContext = JSON.parse(fs.readFileSync(portfolioContextPath, "utf8")) as {
        activeStrategyIds?: unknown;
      };
      const declaredIds = Array.isArray(declaredContext.activeStrategyIds)
        ? declaredContext.activeStrategyIds.filter((id): id is string => typeof id === "string")
        : [];
      if (declaredIds.length > 0) {
        const resolution = await resolvePortfolioStrategyIds(
          root.directory,
          declaredIds,
          premarketAsOf,
        );
        if (resolution.substitutions.length > 0) {
          const resolvedPath = path.join(
            root.directory,
            `premarket-research-portfolio-context-${etDate}.json`,
          );
          fs.writeFileSync(
            resolvedPath,
            `${JSON.stringify(
              { ...declaredContext, activeStrategyIds: [...resolution.ids] },
              null,
              2,
            )}\n`,
            { mode: 0o600 },
          );
          portfolioContextPath = resolvedPath;
        }
      }
    } catch {
      // Best-effort: the child's activation gate still refuses an unconfirmed id.
    }
  }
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
    premarketAsOf,
    "--controller-evidence",
    premarketEvidencePath,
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
    ...FINANCE_RESEARCH_CHILD_BUDGET_ARGS,
    "--max-concurrency",
    "8",
    // Sources per job and retries are also guards: 2 sources left cross-checks thin and
    // a single retry turned ordinary network jitter into a failed job.
    "--max-sources-per-job",
    "6",
    "--retry-attempts",
    "2",
    ...(portfolioContextPath
      ? ["--portfolio-context", portfolioContextPath, "--decision-mode", "strategy_candidate"]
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

function readStatusVenue(directory: string): string | undefined {
  try {
    const status = JSON.parse(
      fs.readFileSync(path.join(directory, "resident-status.json"), "utf8"),
    ) as { venue?: unknown };
    return typeof status.venue === "string" ? status.venue : undefined;
  } catch {
    return undefined;
  }
}

export function inspectFinanceSchedulerStatus(root: FinanceStateDir, at = new Date()) {
  const state = readFinanceSchedulerState(root.directory);
  const clock = financeEtClock(at);
  const marketTradeDate = financeUsEquityTradeDateOfClock(clock);
  const pid = readFinanceSchedulerPid(root.directory);
  const processPresent = pid !== null && financeSchedulerPidPresent(pid);
  const lockPresent = fs.existsSync(path.join(root.directory, FINANCE_SCHEDULER_LOCK));
  return {
    boundary: "read_only_finance_scheduler_status",
    observedAt: at.toISOString(),
    timezone: FINANCE_MARKET_TZ,
    clock,
    marketSessionPhase: financeUsEquityMarketPhase(at),
    marketTradeDate,
    orderPhaseIssue: financeUsEquityNewRiskPhaseIssue(financeUsEquityPhaseOfClock(clock)),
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
    // Visibility for the approval-seat context: attested LLM conclusion provenance only,
    // never the deterministic fallback brief and never execution authority.
    researchConclusion: (() => {
      const inspection = inspectLatestResearchConclusion(
        root.directory,
        clock.date,
        financeEtClock(new Date(at.getTime() - 86_400_000)).date,
        FINANCE_RESEARCH_QUOTA_MAX_ATTEMPTS,
      );
      return inspection.available
        ? { available: true as const, ...inspection.provenance }
        : inspection;
    })(),
    alphaLifecycle: (() => {
      const entries = [...readAlphaLifecycle(root.directory).values()];
      return {
        active: entries.filter((entry) => entry.action !== "retired").length,
        retired: entries.filter((entry) => entry.action === "retired").length,
        reinstated: entries.filter((entry) => entry.action === "reinstated").length,
      };
    })(),
    executionHealthVerified: false,
    slots: financeCycleSlotsForVenue(readStatusVenue(root.directory)).map((slot) => {
      const key = financeCycleSlotKey(slot);
      return {
        mode: slot.mode,
        id: key,
        scheduledTime: `${String(slot.hour).padStart(2, "0")}:${String(slot.minute).padStart(2, "0")}`,
        status:
          state.lastStatus[key] === "running" && state.lastFired[key] !== clock.date
            ? "reconciliation_required"
            : state.lastFired[key] === clock.date
              ? (state.lastStatus[key] ??
                (state.lastSucceeded[key] === clock.date
                  ? "succeeded"
                  : "attempted_outcome_unknown"))
              : !FINANCE_TRADING_WEEKDAYS.includes(clock.weekday) && slot.phase === undefined
                ? "outside_schedule"
                : isFinanceCycleSlotDue(slot, clock, state.lastFired)
                  ? "due_unattempted"
                  : "not_due",
        researchFailureClass:
          key === "day" && isObjectRecord(state.lastRun?.researchFailure)
            ? String(state.lastRun.researchFailure.failureClass)
            : null,
        attemptedDate: state.lastFired[key] ?? null,
        succeededDate: state.lastSucceeded[key] ?? null,
      };
    }),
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
    thinking: planFinanceThinkingCycle({
      directory: root.directory,
      at,
      closedDates: financeClosedDatesFor(at),
    }),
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
    await startPremarketResearch(root, options);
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
      await startPremarketResearch(root, runtimeOptions);
      startWorldResearch(root, runtimeOptions);
      startArtifactArchiveIfDue(root);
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
      // Deliberately no resumption / catch-up brief here. It was read-only operator
      // evidence that no research or decision cycle consumed (222 runs through
      // 2026-11-14 all reported 0 holdings / 0 open questions), yet it cost a full
      // DB/ledger read on every startup and a due check every tick. Do not wire it
      // back into the loop: `lcx-finance-resumption-brief.ts` is the explicit CLI.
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
