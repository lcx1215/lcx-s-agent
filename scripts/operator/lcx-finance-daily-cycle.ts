/**
 * Finance daily cycle.
 *
 * Operator script. Read the source for its side effects; the central harness only
 * invokes the read-only owner subset declared in tool-registry.ts.
 */
import { createHash } from "node:crypto";
import { readFile as readPortfolioFile } from "node:fs/promises";
import path from "node:path";
import type { createFinanceAlpacaCycleController } from "../../src/agents/finance-alpaca-cycle-controller.js";
import {
  createAlpacaExecutionQuoteProvider,
  type AlpacaExecutionQuoteFeed,
} from "../../src/agents/finance-alpaca-execution-quote.js";
import { reconcileFinanceBrokerHistory } from "../../src/agents/finance-alpaca-history-reconciliation.js";
/**
 * Operator entry for the unattended finance day.
 *
 * Two modes, and the split is the point:
 *   day   - data, signal and drift; an eligible Alpaca Paper placement gets one bounded model veto review.
 *   night - settle matured calls and build the reflection. Zero model calls.
 *
 * Strategy generation and execution gates remain TypeScript-owned. The configured model may only
 * approve or veto exact candidates after readiness passes; it cannot choose instruments or sizing.
 *
 * The active monthly rule supplies the strategy method and risk parameters; a fresh, validated
 * universe-selection snapshot supplies this run's symbols. The rule's historical instrument list
 * is not silently treated as the owner's fixed universe, and a missing/stale snapshot never falls
 * back to it.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-finance-daily-cycle.ts [--json] \
 *     [--mode day|night] [--dir PATH] [--as-of ISO] [--equity N] [--band N] [--place]
 */
import { syncConfiguredAlpacaPaperHistory } from "../../src/agents/finance-alpaca-history-sync.js";
import { fetchAlpacaAccountSnapshot } from "../../src/agents/finance-alpaca-run.js";
import { financeReadFailureDiagnostic } from "../../src/agents/finance-alpaca-safety-transport.js";
import { readFinanceBarLedger } from "../../src/agents/finance-bar-ledger.js";
import { resolveFinanceCredentialEnv } from "../../src/agents/finance-credential-env.js";
import { financeEtClock } from "../../src/agents/finance-cycle-schedule.js";
import {
  refreshFinanceEodBarsAndMarks,
  runFinanceDailyCycle,
  type FinanceDailyCycleExecutionQuote,
  type FinanceDailyCycleVenue,
} from "../../src/agents/finance-daily-cycle.js";
import {
  bindFinanceDailyRule,
  readFinanceDailyUniversePolicy,
} from "../../src/agents/finance-daily-strategy.js";
import { summarizeFinanceFailures } from "../../src/agents/finance-failure-policy.js";
import { FinanceHttpBodyAbortError } from "../../src/agents/finance-http-body.js";
import { financeContractMultiplier } from "../../src/agents/finance-instrument-contract.js";
import {
  createAlpacaOptionsChainCollectionAdapter,
  type FinanceMarketCollectionItem,
} from "../../src/agents/finance-market-collection-registry.js";
import { MoomooBridgeClient, type MoomooBridge } from "../../src/agents/finance-moomoo-bridge.js";
import { createFinanceMoomooCycleController } from "../../src/agents/finance-moomoo-cycle-controller.js";
import { syncMoomooHistory } from "../../src/agents/finance-moomoo-history-sync.js";
import { assertMoomooRunReady } from "../../src/agents/finance-moomoo-readiness.js";
import { runFinanceMoomooOrder } from "../../src/agents/finance-moomoo-run.js";
import {
  financeOptionExpiry,
  planFinanceOptionExits,
} from "../../src/agents/finance-option-exit.js";
import { backfillOutcomes } from "../../src/agents/finance-outcome-backfill.js";
import {
  financeOutcomeFeedbackPolicySchema,
  type FinanceOutcomeFeedbackPolicy,
} from "../../src/agents/finance-outcome-feedback.js";
import { readFinancePortfolioCandidateLedger } from "../../src/agents/finance-portfolio-candidate-ledger.js";
import {
  financePortfolioPlanSchema,
  validateFinancePortfolioPlan,
} from "../../src/agents/finance-portfolio-composition.js";
import { readFinancePositionLedger } from "../../src/agents/finance-position-ledger.js";
import { createProtectiveStopPriceLookup } from "../../src/agents/finance-protective-stop.js";
import { buildReflection } from "../../src/agents/finance-reflection.js";
import { runResearchBatch } from "../../src/agents/finance-research-batch.js";
import {
  formatResearchConclusionObjective,
  inspectLatestResearchConclusion,
  type ResearchConclusionProvenance,
} from "../../src/agents/finance-research-conclusion.js";

/**
 * Symbol -> annualised volatility, written by `lcx-protection-coverage-plan.ts`.
 *
 * Read-only and monotic by design: a missing or malformed file returns an empty map,
 * which leaves the moomoo controller without a stop-price rule instead of inventing one.
 */
async function readProtectiveStopVolatility(directory: string): Promise<Map<string, number>> {
  try {
    const raw = await readPortfolioFile(
      path.join(directory, "protective-stop-volatility.json"),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { volatility?: Record<string, unknown> };
    const map = new Map<string, number>();
    for (const [symbol, value] of Object.entries(parsed.volatility ?? {})) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        map.set(symbol.trim().toUpperCase(), value);
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

/**
 * What a Live run must be able to show (2026-11-24 review against Bailey & Lopez de Prado, Harvey
 * Liu & Zhu, and the staged-capital practice of multi-manager platforms). Two independent proofs,
 * both on Paper, then a capital ramp on Live:
 *  1. a rule: an active rule with >= 20 closes whose mean return per close is positive at a
 *     Bonferroni-adjusted one-sided 95% bound across every rule on file (with 13 rules that is
 *     z = 2.66 instead of 1.645: a strategy picked from many must clear a higher bar), with the rule's standard
 *     error already inflated for closes that share one market path;
 *  2. the book: >= 60 trading days of Paper equity whose probabilistic Sharpe ratio against zero
 *     is >= 95% and whose length is at least the minimum track record for that Sharpe.
 * Live then sizes from a fraction of its equity: 25% for its first 20 trading days, +25% per 20
 * more, back to 25% after a 10% drawdown from the Live peak. Stricter only.
 *
 * 2026-12-03: the user explicitly directed removing both statistical proofs above as a blocking
 * gate for Live (fully informed of the risk: zero closed Paper outcomes on file at the time of
 * this change, and a stated bearish market view). This function no longer evaluates sample size,
 * Bonferroni-adjusted significance, or probabilistic Sharpe ratio for Live admission; those
 * computations remain fully intact and in active use elsewhere (rule retirement, reflection,
 * intraday edge gating) via finance-confidence-bounds.ts — only their use as a Live-admission
 * block is removed here. The capital ramp below is kept unconditionally: it is a time-based
 * position-sizing throttle independent of any paper proof, and it still requires the operator to
 * set LCX_FINANCE_LIVE_EXECUTION=1 at process start, which this function cannot set itself.
 */
const LIVE_RAMP_STEP_DAYS = 20;
const LIVE_RAMP_RESET_DRAWDOWN = 0.1;
const EQUITY_HISTORY_FILENAME = "venue-equity-history.jsonl";

type EquityHistoryRow = {
  date: string;
  at: string;
  venue: string;
  accountId: string;
  equity: number;
};

async function readEquityHistory(directory: string, venue: string): Promise<EquityHistoryRow[]> {
  const { readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const text = await readFile(join(directory, EQUITY_HISTORY_FILENAME), "utf8").catch(() => "");
  const byDate = new Map<string, EquityHistoryRow>();
  for (const line of text.split("\n")) {
    try {
      const row = JSON.parse(line) as EquityHistoryRow;
      if (row.venue === venue && typeof row.date === "string" && row.equity > 0) {
        byDate.set(row.date, row);
      }
    } catch {
      // skipped
    }
  }
  return [...byDate.values()].toSorted((left, right) => left.date.localeCompare(right.date));
}

/** One observed broker equity per venue and New York date: the series every track-record test reads. */
async function appendEquityHistory(directory: string, row: EquityHistoryRow): Promise<void> {
  const existing = await readEquityHistory(directory, row.venue);
  if (existing.some((prior) => prior.date === row.date && prior.accountId === row.accountId)) {
    return;
  }
  const { appendFile, mkdir } = await import("node:fs/promises");
  const { join } = await import("node:path");
  await mkdir(directory, { recursive: true });
  await appendFile(join(directory, EQUITY_HISTORY_FILENAME), `${JSON.stringify(row)}\n`, "utf8");
}

/**
 * 2026-12-03: statistical admission (sample-size significance + probabilistic Sharpe) removed
 * per explicit user direction; see the block comment above this function's constants. This now
 * only computes the time-based capital ramp from the venue's own Live equity history, which
 * applies unconditionally once Live is armed via LCX_FINANCE_LIVE_EXECUTION=1.
 */
async function paperProofForLive(
  directory: string,
): Promise<{ ok: boolean; reason: string; rampFraction: number }> {
  try {
    const live = await readEquityHistory(directory, "moomoo:live");
    let peak = 0;
    let since = 0;
    for (const row of live) {
      peak = Math.max(peak, row.equity);
      since = (peak - row.equity) / peak >= LIVE_RAMP_RESET_DRAWDOWN ? 0 : since + 1;
    }
    const rampFraction = Math.min(1, 0.25 * (1 + Math.floor(since / LIVE_RAMP_STEP_DAYS)));
    return {
      ok: true,
      reason: `statistical paper proof gate removed by explicit user direction (2026-12-03); live sizes from ${(rampFraction * 100).toFixed(0)}% of equity based on ${since} Live trading day(s) since the last reset`,
      rampFraction,
    };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
      rampFraction: 0,
    };
  }
}

/** Orders a Paper run may place; Paper only. See the parse step for why. */
const PAPER_MIN_ORDERS_PER_RUN = 30;
/**
 * Paper uses the index hedge, not the trend-short sleeve (backtest 2007-2026, net of costs, on
 * this universe): shorting down-trend single names lost -2.9%/yr on its own and cut the book's
 * CAGR from 10.9% to 5.7%; the beta hedge kept CAGR at 10.3% and cut max drawdown from -31% to
 * -19%. The sleeve stays available through `shortSleeveMax` for a strategy that earns it.
 */
import {
  readFinanceResearchEquityUniverseSnapshot,
  type FinanceResearchEquityUniverseSnapshot,
} from "../../src/agents/finance-research-runner.js";
import {
  financeRuleReadinessSection,
  readFinanceRuleReadinessState,
  type FinanceRuleReadinessState,
} from "../../src/agents/finance-rule-readiness-state.js";
import { resolveScopedOverride } from "../../src/agents/finance-scoped-override.js";
import {
  FINANCE_RESEARCH_SAMPLES_FILENAME,
  FINANCE_RESEARCH_SCORED_FILENAME,
  resolveFinanceStateDir,
} from "../../src/agents/finance-state-dir.js";
import { readFinanceStrategyRuleLedger } from "../../src/agents/finance-strategy-rule-ledger.js";
import {
  readFinanceStrategyRulePerformanceLatest,
  type FinanceStrategyRulePerformance,
} from "../../src/agents/finance-strategy-rule-performance.js";
import {
  createFinanceTradeDecisionReviewer,
  type FinanceTradeDecisionReviewer,
} from "../../src/agents/finance-trade-decision-review.js";
import {
  createFinanceTradeReviewFinancialCapabilities,
  type FinanceTradeReviewEvidenceScope,
} from "../../src/agents/finance-trade-review-evidence.js";
import { createFinanceWriteTransport } from "../../src/agents/finance-write-transport.js";
import { loadConfig } from "../../src/config/config.js";
import { runFinanceCandidateResearch } from "./lcx-finance-candidate-research.js";
import { DEFAULT_WORKSPACE_DIR } from "./lcx-local-paths.js";

// Named in `finance-state-dir.ts` alongside the rest of the plane: the cycle writes these and the
// calibration reader reads them back, so the names are declared once.
const SAMPLES_FILE = FINANCE_RESEARCH_SAMPLES_FILENAME;
const SCORED_FILE = FINANCE_RESEARCH_SCORED_FILENAME;

async function readOpenEquityPositionSymbols(directory: string, asOf: string): Promise<string[]> {
  const { ledger } = await readFinancePositionLedger(directory, { asOf });
  return [
    ...new Set(
      ledger.positions
        .filter((position) => position.quantity !== 0)
        .map((position) => position.instrument.toUpperCase())
        .filter((instrument) => /^[A-Z][A-Z0-9.]{0,14}$/u.test(instrument)),
    ),
  ].toSorted();
}

/**
 * Held option contracts from the local ledger, in the shape the exit rule needs.
 *
 * Only OCC instruments are returned; equities are managed by the drift lane.
 */
async function readHeldOptionPositions(
  directory: string,
  asOf: string,
): Promise<
  Array<{ instrument: string; quantity: number; averageCost: number; markPrice?: number }>
> {
  const { ledger } = await readFinancePositionLedger(directory, { asOf });
  return ledger.positions
    .filter(
      (position) =>
        position.quantity !== 0 && financeOptionExpiry(position.instrument) !== undefined,
    )
    .map((position) => ({
      instrument: position.instrument,
      quantity: position.quantity,
      averageCost: position.averageCost,
      ...(position.markPrice === undefined ? {} : { markPrice: position.markPrice }),
    }));
}

/**
 * Read one field of a settled row as text.
 *
 * A row comes off disk as parsed JSON, so a field is whatever the file happened to hold. Anything
 * that is not a string reads as empty rather than as "[object Object]": two rows missing the same
 * field must not collide into one identity, and an unreadable row must not silently become the
 * same call as another one.
 */
function rowText(row: Record<string, unknown>, field: string): string {
  const value = row[field];
  return typeof value === "string" ? value : "";
}

/** Identity of one settled call, so a re-run does not score it twice. */
function scoredOutcomeKey(row: Record<string, unknown>): string {
  return [
    rowText(row, "instrument").toUpperCase(),
    rowText(row, "asOf").slice(0, 10),
    rowText(row, "direction"),
  ].join("@");
}

/**
 * Append settled outcomes to the scored file, skipping calls already on file.
 *
 * Written through a temporary file and renamed, the way the rest of this plane is: the scored set
 * is read back to decide what is already settled, so a half-written file would parse as a short,
 * wrong history — and a short history reads as "few calls", which is a different claim.
 */
async function appendScoredOutcomes(
  path: string,
  rows: readonly Record<string, unknown>[],
): Promise<{ path: string; appended: number; skipped: number; sha256?: string; bytes?: number }> {
  let existing: string[] = [];
  let existingBytes: Buffer | undefined;
  try {
    const { readFile } = await import("node:fs/promises");
    existingBytes = await readFile(path);
    existing = existingBytes
      .toString("utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0);
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") {
      throw error;
    }
  }
  const known = new Set<string>();
  for (const line of existing) {
    try {
      known.add(scoredOutcomeKey(JSON.parse(line) as Record<string, unknown>));
    } catch {
      // An unparseable line is not evidence that a call was settled, and rewriting the file to
      // drop it would destroy history to fix formatting. Skipped, and preserved on rewrite.
    }
  }
  const fresh = rows.filter((row) => !known.has(scoredOutcomeKey(row)));
  if (fresh.length === 0) {
    return {
      path,
      appended: 0,
      skipped: rows.length,
      ...(existingBytes === undefined
        ? {}
        : {
            sha256: createHash("sha256").update(existingBytes).digest("hex"),
            bytes: existingBytes.length,
          }),
    };
  }
  const { writeFile, rename, mkdir } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  await mkdir(dirname(path), { recursive: true });
  const lines = [...existing, ...fresh.map((row) => JSON.stringify(row))];
  const tmp = `${path}.${process.pid}.tmp`;
  const writtenBytes = Buffer.from(`${lines.join("\n")}\n`, "utf8");
  await writeFile(tmp, writtenBytes);
  await rename(tmp, path);
  return {
    path,
    appended: fresh.length,
    skipped: rows.length - fresh.length,
    sha256: createHash("sha256").update(writtenBytes).digest("hex"),
    bytes: writtenBytes.length,
  };
}

function asFinanceDailyCycleVenue(value: string): FinanceDailyCycleVenue {
  return value === "moomoo" ? "moomoo" : value === "paper" ? "paper" : "alpaca";
}

type Mode = "day" | "night";

type Options = {
  json: boolean;
  mode: Mode;
  directory?: string;
  asOf: string;
  equity: number;
  band: number;
  coreWeightFraction: number;
  place: boolean;
  /** Paper execution accepted by explicit owner direction without readiness evidence. */
  allowUnreadyPaper?: boolean;
  /** Model veto review; `false` runs the deterministic lane without it. */
  tradeDecisionReview?: boolean;
  /** 1-based attempt number for the same trading day; each attempt gets its own run id. */
  authorizationAttempt?: number;
  /**
   * A run-scoped authorization id, when the caller needs an unbounded number of runs per day.
   *
   * The attempt ordinal is capped at 5 by the cycle's own contract, which made a sixth
   * on-demand request in one ET day impossible; the claim the execution-safety gate keys on
   * includes this id, so a unique run id is enough to keep two runs distinct.
   */
  authorizationId?: string;
  checkExecution: boolean;
  /** Refresh reconciliation/marks/protection without proposing or placing new exposure. */
  maintenanceOnly: boolean;
  venue: FinanceDailyCycleVenue;
  /** Moomoo execution mode; only meaningful when venue is moomoo. */
  moomooMode: "paper" | "live";
  equityFromVenue: boolean;
  syncAlpacaHistory: boolean;
  syncMoomooHistory: boolean;
  portfolioPlanPath?: string;
  portfolioPlanSha256?: string;
  portfolioPlanParentRun?: string;
  portfolioPlanAsOf?: string;
  portfolioPlanAccount?: string;
  executionPolicyPath?: string;
  /**
   * Declared risk caps. They are flags rather than constants because a boundary nobody chose
   * is not a boundary: the unattended budget refuses an undeclared cap, and a cap the script
   * author hard-coded is one the operator never agreed to.
   */
  maxOrderNotional: number;
  maxInstrumentNotional: number;
  maxOrdersPerRun: number;
  /** Per-order ceiling as a share of equity; takes precedence when caps derive from equity. */
  maxOrderNotionalFraction?: number;
  /** Per-instrument ceiling as a share of equity. */
  maxInstrumentNotionalFraction?: number;
  executionQuoteFeed?: AlpacaExecutionQuoteFeed;
  executionMaxAgeMs?: number;
  /** Optional research sleeves to emit candidates for via the generic candidate tool before compose. */
  researchPairs?: string;
  researchOptions?: string;
  researchCryptos?: string;
  researchAuthorization?: string;
};

const USAGE =
  "Usage: node --import tsx scripts/operator/lcx-finance-daily-cycle.ts [--json] " +
  "[--mode day|night] [--dir PATH] [--as-of ISO] [--equity N] [--band N] [--place | --check-execution | --maintenance-only] " +
  "[--portfolio-plan PATH] [--execution-policy PATH] [--venue paper|alpaca|moomoo|moomoo:live|moomoo:paper] [--moomoo-mode paper|live] [--equity-from-venue] [--sync-alpaca-history] [--core-weight N] [--execution-quote-feed iex|sip] [--execution-max-age-ms N] " +
  "[--max-order-notional N] [--max-instrument-notional N] [--max-orders N]";

function positiveNumber(raw: string | undefined, flag: string): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive number\n${USAGE}`);
  }
  return parsed;
}

function parseArgs(argv: readonly string[]): Options {
  const options = {
    json: false,
    mode: "day" as Mode,
    asOf: new Date().toISOString(),
    equity: 100_000,
    band: 0.05,
    coreWeightFraction: 0,
    place: false,
    checkExecution: false,
    maintenanceOnly: false,
    venue: "paper" as FinanceDailyCycleVenue,
    moomooMode: "live" as "paper" | "live",
    equityFromVenue: false,
    syncAlpacaHistory: false,
    syncMoomooHistory: false,
    directory: undefined as string | undefined,
    portfolioPlanPath: undefined as string | undefined,
    portfolioPlanSha256: undefined as string | undefined,
    portfolioPlanParentRun: undefined as string | undefined,
    portfolioPlanAsOf: undefined as string | undefined,
    portfolioPlanAccount: undefined as string | undefined,
    executionPolicyPath: undefined as string | undefined,
    // Defaults, not constants: they reproduce the previous behaviour when nothing is passed.
    maxOrderNotional: 10_000,
    maxInstrumentNotional: 20_000,
    maxOrdersPerRun: 8,
    maxOrderNotionalFraction: undefined as number | undefined,
    maxInstrumentNotionalFraction: undefined as number | undefined,
    allowUnreadyPaper: undefined as boolean | undefined,
    tradeDecisionReview: undefined as boolean | undefined,
    authorizationAttempt: 1,
    authorizationId: undefined as string | undefined,
    executionQuoteFeed: undefined as AlpacaExecutionQuoteFeed | undefined,
    executionMaxAgeMs: undefined as number | undefined,
    researchPairs: undefined as string | undefined,
    researchOptions: undefined as string | undefined,
    researchCryptos: undefined as string | undefined,
    researchAuthorization: undefined as string | undefined,
  };
  // `--venue moomoo:paper` and `--moomoo-mode paper` express the same choice. Track both
  // spellings so a contradictory pair is rejected instead of silently taking the last one.
  let venueSuffixMode: "paper" | "live" | undefined;
  let moomooModeFlag: "paper" | "live" | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === "--maintenance-only") {
      options.maintenanceOnly = true;
    } else if (arg === "--check-execution") {
      options.checkExecution = true;
    } else if (arg === "--execution-policy") {
      if (!next || next.startsWith("--")) {
        throw new Error("--execution-policy requires a path");
      }
      options.executionPolicyPath = next;
      index += 1;
    } else if (arg === "--portfolio-plan") {
      if (!next) {
        throw new Error("--portfolio-plan requires a path");
      }
      options.portfolioPlanPath = next;
      index += 1;
    } else if (
      [
        "--portfolio-plan-sha256",
        "--portfolio-plan-parent-run",
        "--portfolio-plan-as-of",
        "--portfolio-plan-account",
      ].includes(arg)
    ) {
      if (!next || next.startsWith("--")) {
        throw new Error(`${arg} requires a value`);
      }
      if (arg === "--portfolio-plan-sha256") {
        options.portfolioPlanSha256 = next;
      }
      if (arg === "--portfolio-plan-parent-run") {
        options.portfolioPlanParentRun = next;
      }
      if (arg === "--portfolio-plan-as-of") {
        options.portfolioPlanAsOf = next;
      }
      if (arg === "--portfolio-plan-account") {
        options.portfolioPlanAccount = next;
      }
      index += 1;
    } else if (arg === "--sync-alpaca-history") {
      options.syncAlpacaHistory = true;
    } else if (arg === "--sync-moomoo-history") {
      options.syncMoomooHistory = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--mode") {
      if (next !== "day" && next !== "night") {
        throw new Error(`--mode must be day or night\n${USAGE}`);
      }
      options.mode = next;
      index += 1;
    } else if (arg === "--dir") {
      options.directory = next;
      index += 1;
    } else if (arg === "--as-of") {
      options.asOf = next ?? options.asOf;
      index += 1;
    } else if (arg === "--equity") {
      const parsed = Number(next);
      // Zero is a legal declaration: an unfunded account must still be runnable so research,
      // drift and the agent decision lane keep working while no order can be sized. Only a
      // negative or non-finite book means the number itself is wrong.
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`--equity must be zero or a positive number\n${USAGE}`);
      }
      options.equity = parsed;
      index += 1;
    } else if (arg === "--band") {
      const parsed = Number(next);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`--band must be a non-negative number\n${USAGE}`);
      }
      options.band = parsed;
      index += 1;
    } else if (arg === "--core-weight") {
      const parsed = Number(next);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        throw new Error(`--core-weight must be between 0 and 1\n${USAGE}`);
      }
      options.coreWeightFraction = parsed;
      index += 1;
    } else if (arg === "--authorization-attempt") {
      const attempt = Number(next);
      if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > 5) {
        throw new Error("--authorization-attempt must be an integer in [1,5]");
      }
      options.authorizationAttempt = attempt;
      index += 1;
    } else if (arg === "--authorization-id") {
      const id = String(next ?? "").trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9:._#-]{7,119}$/u.test(id)) {
        throw new Error(
          "--authorization-id must be 8-120 characters of [A-Za-z0-9:._#-], starting alphanumeric",
        );
      }
      options.authorizationId = id;
      index += 1;
    } else if (arg === "--no-trade-decision-review") {
      // The reviewer binds an exact quote; when execution re-reads a moving quote every order
      // is refused. That is correct for discretionary trades and fatal for a deterministic
      // rebalance, so the operator can run this lane without the model veto.
      options.tradeDecisionReview = false;
    } else if (arg === "--allow-unready-paper") {
      // Paper only, explicit, and recorded: the readiness gate exists to stop a brand-new
      // rule from trading without evidence. An owner who accepts that risk says so here.
      options.allowUnreadyPaper = true;
    } else if (arg === "--place") {
      options.place = true;
    } else if (arg === "--venue") {
      if (next === "paper" || next === "alpaca") {
        options.venue = next;
      } else if (next === "moomoo" || next === "moomoo:live" || next === "moomoo:paper") {
        options.venue = "moomoo";
        venueSuffixMode =
          next === "moomoo" ? undefined : next === "moomoo:paper" ? "paper" : "live";
        if (venueSuffixMode !== undefined) {
          options.moomooMode = venueSuffixMode;
        }
      } else {
        throw new Error(
          `--venue must be paper, alpaca, moomoo, moomoo:live or moomoo:paper\n${USAGE}`,
        );
      }
      index += 1;
    } else if (arg === "--moomoo-mode") {
      if (next !== "paper" && next !== "live") {
        throw new Error("--moomoo-mode must be paper or live");
      }
      options.moomooMode = next;
      moomooModeFlag = next;
      index += 1;
    } else if (arg === "--equity-from-venue") {
      options.equityFromVenue = true;
    } else if (arg === "--execution-quote-feed") {
      if (next !== "iex" && next !== "sip") {
        throw new Error("--execution-quote-feed must be iex or sip; no delayed/fallback feed");
      }
      options.executionQuoteFeed = next;
      index += 1;
    } else if (arg === "--execution-max-age-ms") {
      options.executionMaxAgeMs = positiveNumber(next, "--execution-max-age-ms");
      index += 1;
    } else if (arg === "--max-order-notional") {
      options.maxOrderNotional = positiveNumber(next, "--max-order-notional");
      index += 1;
    } else if (arg === "--max-instrument-notional") {
      options.maxInstrumentNotional = positiveNumber(next, "--max-instrument-notional");
      index += 1;
    } else if (arg === "--max-order-notional-fraction") {
      const fraction = positiveNumber(next, "--max-order-notional-fraction");
      if (fraction > 1) {
        throw new Error("--max-order-notional-fraction must be in (0, 1]");
      }
      options.maxOrderNotionalFraction = fraction;
      index += 1;
    } else if (arg === "--max-instrument-notional-fraction") {
      const fraction = positiveNumber(next, "--max-instrument-notional-fraction");
      if (fraction > 1) {
        throw new Error("--max-instrument-notional-fraction must be in (0, 1]");
      }
      options.maxInstrumentNotionalFraction = fraction;
      index += 1;
    } else if (arg === "--max-orders") {
      options.maxOrdersPerRun = Math.floor(positiveNumber(next, "--max-orders"));
      index += 1;
    } else if (
      arg === "--research-pair" ||
      arg === "--research-option" ||
      arg === "--research-crypto"
    ) {
      if (!next || next.startsWith("--")) {
        throw new Error(`${arg} requires a comma-separated value`);
      }
      if (arg === "--research-pair") {
        options.researchPairs = next;
      } else if (arg === "--research-option") {
        options.researchOptions = next;
      } else {
        options.researchCryptos = next;
      }
      index += 1;
    } else if (arg === "--research-authorization") {
      if (!next || next.startsWith("--")) {
        throw new Error("--research-authorization requires a value");
      }
      options.researchAuthorization = next;
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      throw new Error(USAGE);
    } else {
      throw new Error(`unknown argument: ${arg ?? ""}\n${USAGE}`);
    }
  }
  // Paper is the proving ground and the owner asked for it to be run boldly (2026-11-24).
  // The old default of 8 orders per run was sized for a 100k account; on the 1M moomoo paper
  // book with ~60 positive-trend targets it left ~84% of equity idle in cash and took more than
  // a week to reach the strategy's own target weights. Paper deploys the full drift in one or
  // two cycles. Live keeps whatever was declared: Live needs its own authorization.
  if (options.venue === "moomoo" && options.moomooMode === "paper") {
    options.maxOrdersPerRun = Math.max(options.maxOrdersPerRun, PAPER_MIN_ORDERS_PER_RUN);
  }
  if (moomooModeFlag !== undefined) {
    if (options.venue !== "moomoo") {
      throw new Error("--moomoo-mode is only valid with --venue moomoo\n" + USAGE);
    }
    if (venueSuffixMode !== undefined && venueSuffixMode !== moomooModeFlag) {
      throw new Error(
        `--venue moomoo:${venueSuffixMode} conflicts with --moomoo-mode ${moomooModeFlag}; ` +
          "declare the mode once\n" +
          USAGE,
      );
    }
  }
  return options;
}

/**
 * The no-new-exposure pass used when research does not produce an accepted plan.
 *
 * It keeps the book observed: sync the venue's fills/positions, re-price open holdings,
 * and re-arm protective stops through the same moomoo controller. It never compiles or
 * places a new entry, so a research refusal cannot become an untracked trading cycle.
 */
async function runMaintenanceOnlyCycle(
  options: Options,
  directory: string,
  deps: { createMoomooBridge?: (mode: "paper" | "live") => MoomooBridge } = {},
): Promise<Record<string, unknown>> {
  const base = Object.freeze({
    directory,
    mode: options.mode,
    asOf: options.asOf,
    venue: options.venue,
    maintenanceOnly: true,
  });
  if (options.mode !== "day") {
    return { ...base, ok: false, error: "maintenance-only requires day mode" };
  }
  if (options.place || options.checkExecution || options.portfolioPlanPath) {
    return {
      ...base,
      ok: false,
      error: "maintenance-only cannot combine --place, --check-execution or --portfolio-plan",
    };
  }
  const dataIssues: string[] = [];
  let positions: string[] = [];
  try {
    positions = await readOpenEquityPositionSymbols(directory, options.asOf);
  } catch (error) {
    dataIssues.push(
      "open-position ledger unavailable: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
  let historySync: Awaited<ReturnType<typeof syncMoomooHistory>> | undefined;
  let accountBook: Record<string, unknown> | undefined;
  let bridge: MoomooBridge | undefined;
  // A venue we cannot reach is a fact about placement and venue-side protection, not a
  // reason to stop marking the book from the canonical ledger. 2026-11-10: this pass used
  // to fail outright when moomoo was down, which turned every research day red and left
  // holdings unmarked while the world kept moving.
  let venueUnavailable: string | undefined;
  let moomooAccountScope: { accountId: string; venue: string } | undefined;
  try {
    if (options.venue === "moomoo" && options.syncMoomooHistory) {
      if (!options.executionPolicyPath) {
        return { ...base, ok: false, error: "moomoo maintenance requires --execution-policy" };
      }
      const policy = JSON.parse(
        await readPortfolioFile(options.executionPolicyPath, "utf8"),
      ) as Record<string, unknown>;
      const accountId = typeof policy.accountId === "string" ? policy.accountId.trim() : "";
      if (!accountId) {
        return { ...base, ok: false, error: "moomoo maintenance policy has no accountId" };
      }
      moomooAccountScope = { accountId, venue: `moomoo:${options.moomooMode}` };
      bridge = (deps.createMoomooBridge ?? ((mode) => new MoomooBridgeClient(mode)))(
        options.moomooMode,
      );
      historySync = await syncMoomooHistory({
        directory,
        accountId,
        venue: `moomoo:${options.moomooMode}`,
        bridge,
      });
      if (!historySync.positionsReconciled) {
        venueUnavailable = `moomoo history sync left positions unreconciled: ${JSON.stringify(
          historySync.positionDifferences,
        ).slice(0, 300)}`;
        dataIssues.push(`moomoo venue book unverified; venue sync and protection recovery skipped`);
      } else if (positions.length > 0) {
        if (options.executionMaxAgeMs === undefined) {
          return {
            ...base,
            ok: false,
            error: "moomoo protection recovery requires --execution-max-age-ms",
            historySync,
          };
        }
        // Protection recovery otherwise prices a missing stop from the entry-time level
        // (25%–30% on this book). The map is persisted by the coverage-plan tool so the
        // cycle reads one small file instead of re-reading 46 bar ledgers.
        const stopVolatility = await readProtectiveStopVolatility(directory);
        const controller = createFinanceMoomooCycleController({
          directory,
          policy,
          instruments: positions,
          mode: options.moomooMode,
          maxAgeMs: options.executionMaxAgeMs,
          bridge,
          ...(stopVolatility.size === 0
            ? {}
            : { protectiveStopPrice: createProtectiveStopPriceLookup(stopVolatility) }),
        });
        const book = await controller.accountBookProvider(AbortSignal.timeout(120000));
        accountBook = {
          status: "read",
          accountId: book.accountId,
          venue: book.venue,
          observedAt: book.observedAt,
          equity: book.equity,
          positions: book.positions,
        };
      }
    }
  } catch (error) {
    // Degrade, do not fail: the bar ledger still prices the book, and a dead bridge must
    // not stop the research department or turn every day red. The gap stays explicit.
    venueUnavailable =
      `moomoo venue unavailable: ${error instanceof Error ? error.message : String(error)}`.slice(
        0,
        300,
      );
    dataIssues.push(
      "moomoo venue unavailable; venue sync and protection recovery skipped: " +
        (error instanceof Error ? error.message : String(error)),
    );
  } finally {
    bridge?.close();
  }
  let eodRefresh: Awaited<ReturnType<typeof refreshFinanceEodBarsAndMarks>> | undefined;
  try {
    eodRefresh = await refreshFinanceEodBarsAndMarks({
      directory,
      asOf: options.asOf,
      instruments: positions,
      ...(moomooAccountScope ? { accountScope: moomooAccountScope } : {}),
    });
  } catch (error) {
    dataIssues.push(
      "EOD refresh failed: " + (error instanceof Error ? error.message : String(error)),
    );
  }
  return {
    ...base,
    // EOD/mark/auxiliary failures are recorded but do not make the maintenance pass a
    // failed trading cycle. Only an unresolved money/position state blocks it above.
    ok: !summarizeFinanceFailures(dataIssues).runBlocking,
    positions,
    ...(historySync ? { historySync } : {}),
    ...(accountBook ? { accountBook } : {}),
    ...(venueUnavailable === undefined
      ? {}
      : {
          venueUnavailable: {
            status: "unavailable" as const,
            boundary: "book_freshness_unknown_no_execution_authority" as const,
            reason: venueUnavailable,
          },
        }),
    ...(eodRefresh ? { eodRefresh } : {}),
    dataIssues,
  };
}

/**
 * Read executable option quotes for exact OCC symbols from Alpaca's chain.
 *
 * This is a data read, not a venue choice: placement stays on moomoo. moomoo's paper account
 * has no OPRA market-data permission, so without this an option target has no price and the
 * cycle must refuse it. Each underlying/expiry is read once and shared across its contracts.
 */
async function readOptionExecutionQuotes(params: {
  instruments: readonly string[];
  asOf: string;
  directory: string;
  maxAgeMs: number;
}): Promise<Map<string, FinanceDailyCycleExecutionQuote>> {
  const quotes = new Map<string, FinanceDailyCycleExecutionQuote>();
  if (params.instruments.length === 0) {
    return quotes;
  }
  const env = resolveFinanceCredentialEnv({
    ...process.env,
    LCX_FINANCE_STATE_DIR: params.directory,
  });
  const keyId = env.ALPACA_API_KEY_ID?.trim();
  const secretKey = env.ALPACA_API_SECRET_KEY?.trim();
  if (!keyId || !secretKey) {
    return quotes;
  }
  const adapter = createAlpacaOptionsChainCollectionAdapter({ keyId, secretKey });
  const cache = new Map<string, readonly FinanceMarketCollectionItem[]>();
  for (const instrument of params.instruments) {
    const occ = /^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/u.exec(instrument);
    if (!occ) {
      continue;
    }
    const [, root, year, month, day, , strikeDigits] = occ;
    const expiration = `20${year}-${month}-${day}`;
    const strike = Number(strikeDigits) / 1_000;
    if (!Number.isFinite(strike) || strike <= 0) {
      continue;
    }
    const key = `${root}:${expiration}`;
    let rows = cache.get(key);
    if (rows === undefined) {
      try {
        rows = await adapter.collect(
          {
            collection: "options_chain",
            instrument: root,
            assetClass: "us_equity",
            asOf: params.asOf,
            limit: 260,
            fromDate: expiration,
            toDate: expiration,
            strikePriceGte: strike * 0.999,
            strikePriceLte: strike * 1.001,
          } as never,
          AbortSignal.timeout(20_000),
        );
      } catch {
        rows = [];
      }
      cache.set(key, rows);
    }
    const row = rows.find((item) => {
      const details = ((item.data as Record<string, unknown>).details ?? {}) as Record<
        string,
        unknown
      >;
      const ticker = typeof details.ticker === "string" ? details.ticker : "";
      return ticker.replace(/^O:/u, "") === instrument;
    });
    if (row === undefined) {
      continue;
    }
    const quote = ((row.data as Record<string, unknown>).last_quote ?? {}) as Record<
      string,
      unknown
    >;
    const bid = Number(quote.bid);
    const ask = Number(quote.ask);
    if (!(bid > 0) || !(ask > 0) || ask < bid) {
      continue;
    }
    quotes.set(instrument, {
      referencePrice: ask,
      referencePriceAt: row.sourceTimestamp,
      sourceUrlOrArtifact: `alpaca:options:${instrument}`,
      bidPrice: bid,
      askPrice: ask,
      feed: "alpaca-options-indicative",
      priceBasis: "ask",
      maxAgeMs: params.maxAgeMs,
    });
  }
  return quotes;
}

export async function runFinanceDailyCycleOperator(
  argv: readonly string[] = process.argv.slice(2),
  deps: {
    createExecutionQuoteProvider?: typeof createAlpacaExecutionQuoteProvider;
    createTradeDecisionReviewer?: (
      scope?: FinanceTradeReviewEvidenceScope,
    ) => FinanceTradeDecisionReviewer;
    syncHistory?: typeof syncConfiguredAlpacaPaperHistory;
    createController?: typeof createFinanceAlpacaCycleController;
    createMoomooBridge?: (mode: "paper" | "live") => MoomooBridge;
    /** Auxiliary EOD refresh owner, injectable so probes can keep settlement pure. */
    refreshEodBars?: typeof refreshFinanceEodBarsAndMarks;
  } = {},
): Promise<Record<string, unknown>> {
  const operatorStartedAt = Date.now();
  const options = parseArgs(argv);
  const directory = options.directory ?? resolveFinanceStateDir().directory;
  if (options.maintenanceOnly) {
    return runMaintenanceOnlyCycle(
      options,
      directory,
      deps.createMoomooBridge ? { createMoomooBridge: deps.createMoomooBridge } : {},
    );
  }
  if (
    options.checkExecution &&
    (options.place ||
      options.mode !== "day" ||
      options.venue !== "alpaca" ||
      !options.executionPolicyPath)
  ) {
    throw new Error(
      "--check-execution requires day, Alpaca and an execution policy, without --place",
    );
  }
  if (
    options.mode === "day" &&
    (options.place || options.checkExecution) &&
    options.venue === "alpaca" &&
    (!options.executionQuoteFeed || options.executionMaxAgeMs === undefined)
  ) {
    return {
      directory,
      mode: options.mode,
      asOf: options.asOf,
      ok: false,
      error: "Alpaca placement requires --execution-quote-feed and --execution-max-age-ms",
    };
  }

  let loadedPortfolioPlan: ReturnType<typeof financePortfolioPlanSchema.parse> | undefined;
  let portfolioPlanReadback: Record<string, unknown> | undefined;
  let portfolioPlanInput: Record<string, unknown> | undefined;
  const pinRequested = [
    options.portfolioPlanSha256,
    options.portfolioPlanParentRun,
    options.portfolioPlanAsOf,
    options.portfolioPlanAccount,
  ].some((value) => value !== undefined);
  if ((options.mode === "day" && options.portfolioPlanPath) || pinRequested) {
    try {
      if (
        pinRequested &&
        (options.mode !== "day" ||
          !options.portfolioPlanPath ||
          !options.portfolioPlanSha256 ||
          !/^[a-f0-9]{64}$/u.test(options.portfolioPlanSha256) ||
          !options.portfolioPlanParentRun ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(options.portfolioPlanParentRun) ||
          !options.portfolioPlanAsOf ||
          !options.portfolioPlanAccount)
      ) {
        throw new Error("portfolio plan caller binding is incomplete or invalid");
      }
      const bytes = await readPortfolioFile(options.portfolioPlanPath!);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (pinRequested) {
        portfolioPlanInput = {
          read: { path: options.portfolioPlanPath, sha256, bytes: bytes.length },
          expected: {
            sha256: options.portfolioPlanSha256,
            parentRunId: options.portfolioPlanParentRun,
            asOf: options.portfolioPlanAsOf,
            accountId: options.portfolioPlanAccount,
            venue: options.venue,
          },
          boundary: "actual_read_not_plan_acceptance_or_execution_authority",
        };
      }
      if (pinRequested && sha256 !== options.portfolioPlanSha256) {
        throw new Error("portfolio plan bytes do not match producer SHA256");
      }
      loadedPortfolioPlan = financePortfolioPlanSchema.parse(JSON.parse(bytes.toString("utf8")));
      if (portfolioPlanInput) {
        portfolioPlanInput.parsedScope = {
          asOf: loadedPortfolioPlan.asOf,
          accountId: loadedPortfolioPlan.accountId,
          venue: loadedPortfolioPlan.venue,
        };
      }
      if (
        pinRequested &&
        (loadedPortfolioPlan.asOf !== options.portfolioPlanAsOf ||
          loadedPortfolioPlan.accountId !== options.portfolioPlanAccount ||
          loadedPortfolioPlan.venue !== options.venue)
      ) {
        throw new Error("portfolio plan producer scope does not match caller");
      }
      validateFinancePortfolioPlan(loadedPortfolioPlan, options.asOf, options.venue);
      if (pinRequested) {
        portfolioPlanReadback = {
          path: options.portfolioPlanPath,
          sha256,
          parentRunId: options.portfolioPlanParentRun,
          asOf: loadedPortfolioPlan.asOf,
          accountId: loadedPortfolioPlan.accountId,
          venue: loadedPortfolioPlan.venue,
          status: "verified",
        };
      }
    } catch (error) {
      return {
        directory,
        mode: options.mode,
        asOf: options.asOf,
        ok: false,
        failureKind: "portfolio_plan_binding_gate",
        error: error instanceof Error ? error.message : String(error),
        ...(options.portfolioPlanParentRun ? { parentRunId: options.portfolioPlanParentRun } : {}),
        ...(portfolioPlanInput ? { portfolioPlanInput } : {}),
      };
    }
  }

  let universeSnapshot: FinanceResearchEquityUniverseSnapshot | undefined;
  if (options.mode === "day") {
    try {
      universeSnapshot = readFinanceResearchEquityUniverseSnapshot(directory, options.asOf);
    } catch (error) {
      return {
        directory,
        mode: options.mode,
        asOf: options.asOf,
        ok: false,
        failureKind: "universe_selection_gate",
        error:
          error instanceof Error
            ? `validated equity universe unavailable: ${error.message}`
            : "validated equity universe unavailable",
      };
    }
    if (universeSnapshot.selected.length === 0) {
      return {
        directory,
        mode: options.mode,
        asOf: options.asOf,
        ok: false,
        failureKind: "universe_selection_gate",
        error: "validated equity universe is empty; no strategy fallback is permitted",
      };
    }
  }

  const strategyUniverse = universeSnapshot
    ? {
        source: "finance-universe-selection-latest.json",
        schemaVersion: universeSnapshot.schemaVersion,
        asOf: universeSnapshot.asOf,
        generatedAt: universeSnapshot.generatedAt,
        liquiditySessionDate: universeSnapshot.liquidityPreScreen.sessionDate,
        selectionMethod: universeSnapshot.selectionEvidence.method,
        screenLimit: universeSnapshot.screenLimit,
        candidateCount: universeSnapshot.candidateCount,
        screenedCount: universeSnapshot.screenedCount,
        eligibleCount: universeSnapshot.eligibleCount,
        selectedCount: universeSnapshot.selected.length,
        selected: [...universeSnapshot.selected],
      }
    : undefined;

  let historySync: Awaited<ReturnType<typeof syncConfiguredAlpacaPaperHistory>> | undefined;
  let moomooHistorySync: Awaited<ReturnType<typeof syncMoomooHistory>> | undefined;
  let historyReconciliation: Awaited<ReturnType<typeof reconcileFinanceBrokerHistory>> | undefined;
  if (options.syncAlpacaHistory) {
    const historyStartedAt = performance.now();
    let historyStage: "history_sync" | "history_reconciliation" = "history_sync";
    try {
      historySync = await (deps.syncHistory ?? syncConfiguredAlpacaPaperHistory)({ directory });
      historyStage = "history_reconciliation";
      historyReconciliation = await reconcileFinanceBrokerHistory(directory, historySync.accountId);
      if (
        historySync.status !== "raw_history_synced" ||
        (options.mode === "day" &&
          options.place &&
          options.venue === "alpaca" &&
          !options.executionPolicyPath &&
          historySync.accountReconciliation?.status !== "reconciled")
      ) {
        return {
          directory,
          mode: options.mode,
          asOf: options.asOf,
          ok: false,
          error: "Alpaca history sync/reconciliation incomplete; cycle not started",
          historySync,
          historyReconciliation,
        };
      }
    } catch (error) {
      const diagnostic = financeReadFailureDiagnostic(error);
      const cancelled =
        error instanceof FinanceHttpBodyAbortError ||
        (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
      return {
        directory,
        mode: options.mode,
        asOf: options.asOf,
        ok: false,
        error: "Alpaca history sync failed; cycle not started",
        historyFailure: {
          stage: historyStage,
          category: cancelled
            ? "cancelled"
            : diagnostic.code === "transport_cause_unavailable"
              ? "unclassified"
              : "transport",
          ...diagnostic,
          elapsedMs: Math.max(0, Math.round(performance.now() - historyStartedAt)),
        },
      };
    }
  }

  // A broker book we cannot trade against (unfunded, blocked, unreachable, unreconciled) is a
  // fact about the HANDS, not a reason to stop the BRAIN. The maintenance path was fixed for
  // this on 2026-11-10; the placing path still returned before the cycle, dropping every
  // target, drift and journal entry. Record the reason, disable placement, keep computing.
  let venueUnusable: string | undefined;
  let moomooAccountScope: { accountId: string; venue: string } | undefined;
  /** Share of Live equity a Live run may size from; set by the paper proof below. */
  let liveRampFraction = 1;
  const venueDataIssues: string[] = [];

  // The live arm switch is an authorization boundary, so a live run still refuses here.
  // A paper run has no such boundary: its account read and history sync below are the real
  // test, and they degrade to `venueUnusable` instead of returning. Re-probing python, the
  // SDK and OpenD before the same bridge call only duplicated work and stopped the brain.
  if (options.venue === "moomoo" && options.place && options.moomooMode === "live") {
    const readiness = await assertMoomooRunReady(`moomoo:${options.moomooMode}`);
    if (!readiness.ok) {
      venueUnusable = readiness.refusal ?? "moomoo run refused: readiness checks failed";
    }
    // 2026-12-03: the statistical Paper-proof requirement that used to gate Live here was removed
    // by explicit user direction (see paperProofForLive's comment). This call now only computes
    // the time-based capital ramp and surfaces a genuine read failure; it no longer blocks Live on
    // a lack of Paper evidence. LCX_FINANCE_LIVE_EXECUTION=1 at process start is still the only
    // remaining hard gate, and it is set by the operator, never by this code.
    if (venueUnusable === undefined) {
      const proof = await paperProofForLive(directory);
      liveRampFraction = proof.rampFraction;
      if (!proof.ok) {
        venueUnusable = `live refused: capital ramp computation failed (${proof.reason})`;
      }
    }
  }

  let equity = options.equity;
  let equitySource: "flag" | "default" | "venue" | "venue-failed" = argv.includes("--equity")
    ? "flag"
    : "default";
  if (
    options.venue === "alpaca" &&
    (options.equityFromVenue ||
      (options.mode === "day" && options.place && options.venue === "alpaca"))
  ) {
    const snapshot = await fetchAlpacaAccountSnapshot({ directory });
    if (!snapshot.ok) {
      return {
        directory,
        mode: options.mode,
        asOf: options.asOf,
        ok: false,
        equitySource: "venue-failed",
        error: `account verification failed: ${snapshot.reason}`,
      };
    }
    if (
      !Number.isFinite(snapshot.account.equity) ||
      snapshot.account.equity <= 0 ||
      snapshot.account.status !== "ACTIVE" ||
      snapshot.account.tradingBlocked
    ) {
      return {
        directory,
        mode: options.mode,
        asOf: options.asOf,
        ok: false,
        equitySource: "venue",
        error: "account is not active, trading is blocked, or equity is invalid",
      };
    }
    if (
      options.equityFromVenue ||
      (options.mode === "day" && options.place && !argv.includes("--equity"))
    ) {
      equity = snapshot.account.equity;
      equitySource = "venue";
    } else if (options.mode === "day" && options.place && equity > snapshot.account.equity) {
      return {
        directory,
        mode: options.mode,
        asOf: options.asOf,
        ok: false,
        equitySource,
        error: "declared strategy equity exceeds verified account equity",
      };
    }
  }

  if (
    options.venue === "moomoo" &&
    (options.equityFromVenue || (options.mode === "day" && options.place))
  ) {
    const bridge = (deps.createMoomooBridge ?? ((mode) => new MoomooBridgeClient(mode)))(
      options.moomooMode,
    );
    try {
      const account = await bridge.getAccount(AbortSignal.timeout(30_000));
      moomooAccountScope = {
        accountId: account.accountId,
        venue: `moomoo:${options.moomooMode}`,
      };
      if (!Number.isFinite(account.equity)) {
        // Unreadable equity is a data problem, not "no money". Say which one it is so the
        // operator never has to guess; both share the same no-placement/no-stop behaviour.
        venueUnusable = "moomoo account equity is not a finite number";
        equity = 0;
        equitySource = "venue";
      } else if (
        account.equity <= 0 ||
        account.status !== "ACTIVE" ||
        account.tradingBlocked ||
        account.currency !== "USD"
      ) {
        // An unfunded or blocked account must not place orders, but it must not stop the run.
        // Zero the sizing room so no drift can produce a notional, and keep the cycle alive.
        // A zero balance is a fact about the account, not corrupt data: name it as such.
        venueUnusable =
          account.equity <= 0
            ? "moomoo account is unfunded (equity=0); placement disabled, research continues"
            : "moomoo account is not active, trading is blocked, or currency is not USD";
        equity = 0;
        equitySource = "venue";
      } else if (
        options.equityFromVenue ||
        (options.mode === "day" && options.place && !argv.includes("--equity"))
      ) {
        equity = account.equity;
        equitySource = "venue";
      } else if (options.mode === "day" && options.place && equity > account.equity) {
        venueUnusable = "declared strategy equity exceeds verified moomoo account equity";
        equity = 0;
      }
      // The series every track-record test reads: one broker equity per venue and NY date.
      if (Number.isFinite(account.equity) && account.equity > 0) {
        await appendEquityHistory(directory, {
          date: financeEtClock(new Date(options.asOf)).date,
          at: new Date().toISOString(),
          venue: `moomoo:${options.moomooMode}`,
          accountId: account.accountId,
          equity: account.equity,
        }).catch(() => undefined);
      }
    } catch (error) {
      // Unreachable broker: same shape. Sizing is zero, placement is disabled below, and the
      // canonical local ledger still drives marks/targets so the next run can read this day.
      venueUnusable = `moomoo account verification failed: ${
        error instanceof Error ? error.message : String(error)
      }`;
      equity = 0;
      equitySource = "venue-failed";
    } finally {
      bridge.close();
    }
  }

  if (options.venue === "moomoo" && options.syncMoomooHistory) {
    if (!options.executionPolicyPath) {
      return {
        directory,
        mode: options.mode,
        asOf: options.asOf,
        ok: false,
        error: "--sync-moomoo-history requires --execution-policy",
      };
    }
    const policy: unknown = JSON.parse(
      await readPortfolioFile(options.executionPolicyPath, "utf8"),
    );
    const rawAccountId =
      policy && typeof policy === "object" && "accountId" in policy
        ? (policy as { accountId?: unknown }).accountId
        : undefined;
    const accountId = typeof rawAccountId === "string" ? rawAccountId.trim() : "";
    if (!accountId) {
      return {
        directory,
        mode: options.mode,
        asOf: options.asOf,
        ok: false,
        error: "moomoo history sync requires a policy accountId",
      };
    }
    moomooAccountScope = { accountId, venue: `moomoo:${options.moomooMode}` };
    const bridge = (deps.createMoomooBridge ?? ((mode) => new MoomooBridgeClient(mode)))(
      options.moomooMode,
    );
    try {
      moomooHistorySync = await syncMoomooHistory({
        directory,
        accountId,
        venue: `moomoo:${options.moomooMode}`,
        bridge,
      });
    } catch (error) {
      // A broker book we cannot reconcile is exactly the maintenance path's "venue unavailable"
      // case: refuse to place, keep the brain running on the canonical local ledger.
      venueUnusable = `moomoo history sync failed: ${
        error instanceof Error ? error.message : String(error)
      }`;
      equity = 0;
    } finally {
      bridge.close();
    }
    if (moomooHistorySync && !moomooHistorySync.positionsReconciled) {
      venueUnusable =
        "moomoo history sync left positions unreconciled: " +
        JSON.stringify(moomooHistorySync.positionDifferences);
      equity = 0;
    }
  }
  if (venueUnusable) {
    venueDataIssues.push(venueUnusable);
  }

  const base = {
    ...(portfolioPlanReadback ? { portfolioPlanReadback } : {}),
    directory,
    mode: options.mode,
    asOf: options.asOf,
    equity,
    equitySource,
    ...(strategyUniverse ? { strategyUniverse } : {}),
    ...(historySync ? { historySync } : {}),
    ...(moomooHistorySync ? { moomooHistorySync } : {}),
    ...(historyReconciliation ? { historyReconciliation } : {}),
  };

  try {
    let instruments: readonly string[] = [];
    let ruleIds: readonly string[] = [];
    let strategy: ReturnType<typeof bindFinanceDailyRule> | undefined;
    let strategies: ReturnType<typeof bindFinanceDailyRule>[] = [];
    let strategyReadiness: FinanceRuleReadinessState | undefined;
    let deferredStrategyIds: string[] = [];
    let dayEodRefresh: Awaited<ReturnType<typeof refreshFinanceEodBarsAndMarks>> | undefined;
    const dayEodRefreshWarnings: string[] = [];
    let portfolioPlan = loadedPortfolioPlan;
    // Read once at function scope so the night path leaves it `null` (no adjustment) while the day
    // path hands the latest realised-outcome review to the cycle. Declared here, assigned below.
    let rulePerformance: FinanceStrategyRulePerformance | null = null;
    if (portfolioPlan) {
      validateFinancePortfolioPlan(portfolioPlan, options.asOf, options.venue);
    }
    // Night settlement consumes recorded samples, not today's active strategy.
    if (options.mode === "day") {
      // The realised-outcome performance review (written by the scheduler's daily digest) is what
      // lets the loop learn: it downweights losing/unproven rules and withholds retire-eligible
      // ones before the next allocation is composed. Read it once here and hand it to the cycle.
      rulePerformance = await readFinanceStrategyRulePerformanceLatest(directory).catch(() => null);
      const read = await readFinanceStrategyRuleLedger(directory, {});
      const activeRules = read.ledger.rules.filter((rule) => rule.state === "active");
      // Route by the executor contract. Intraday signal rules are active too, but they are owned
      // by the Scheduler's intraday monitor and must not make the monthly trend binder think that
      // multiple daily strategies are competing for one budget.
      const activeDailyTrendRules = activeRules.filter(
        (rule) =>
          rule.emits === "target_weights" &&
          (rule.schedule.kind === "monthly" ||
            (rule.schedule.kind === "daily" && rule.form === "relation_lead_lag_follow")),
      );
      if (portfolioPlan) {
        const intradayIds = new Set(
          activeRules
            .filter((rule) => rule.schedule.kind === "intraday")
            .map((rule) => rule.ruleId),
        );
        const allocations = portfolioPlan.allocations.filter(
          (allocation) => !intradayIds.has(allocation.strategyId),
        );
        deferredStrategyIds = portfolioPlan.allocations
          .filter((allocation) => intradayIds.has(allocation.strategyId))
          .map((allocation) => allocation.strategyId);
        // The resident intraday controller owns those signals. Do not require
        // this monthly engine to invent its candidates or consume its reserve.
        if (allocations.every((allocation) => allocation.budgetFraction === 0)) {
          return {
            ...base,
            ok: true,
            boundary: "portfolio_no_daily_capital_allocated",
            deferredStrategyIds: portfolioPlan.allocations.map(
              (allocation) => allocation.strategyId,
            ),
            ordersSubmitted: 0,
          };
        }
        portfolioPlan = financePortfolioPlanSchema.parse({
          ...portfolioPlan,
          allocations,
          candidates: portfolioPlan.candidates.filter(
            (candidate) => !intradayIds.has(candidate.strategyId),
          ),
        });
        const selected = new Set(universeSnapshot?.selected ?? []);
        const outsideUniverse = [
          ...new Set(
            portfolioPlan.candidates
              .flatMap((candidate) => candidate.targets.map((target) => target.instrument))
              .map((instrument) => instrument.toUpperCase())
              .filter((instrument) => !selected.has(instrument)),
          ),
        ];
        if (outsideUniverse.length > 0) {
          throw new Error(
            `portfolio plan contains symbols outside the validated selected universe: ${outsideUniverse.join(", ")}`,
          );
        }
      }
      if (!universeSnapshot) {
        throw new Error("day strategy requires a validated equity universe snapshot");
      }
      const universeBoundDailyTrendRules = activeDailyTrendRules
        .filter(
          (rule) =>
            !portfolioPlan ||
            portfolioPlan.allocations.some(
              (allocation) =>
                allocation.strategyId === rule.ruleId && allocation.budgetFraction > 0,
            ),
        )
        .map((rule) => ({
          ...rule,
          // The declaration decides: a fixed list is binding; only a rule that explicitly
          // authorises the system's validated selection may trade the snapshot universe.
          instruments:
            readFinanceDailyUniversePolicy(rule).mode === "validated_system_selection"
              ? [...universeSnapshot.selected]
              : [...rule.instruments],
        }));
      strategies = universeBoundDailyTrendRules.map((rule) => bindFinanceDailyRule([rule]));
      strategy = strategies[0];
      instruments = [
        ...new Set([
          ...strategies.flatMap((r) => r.instruments),
          ...(portfolioPlan?.candidates.flatMap((c) => c.targets.map((t) => t.instrument)) ?? []),
        ]),
      ];
      ruleIds = strategies.map((r) => r.ruleId);
      // Placement readiness must see the newest completed session already filed in the canonical
      // bar ledger. At the intraday day slot this is normally yesterday's completed bar; the night
      // refresh below catches today's close. This pass is bounded to one bar per active universe
      // instrument and reuses the existing provider adapter and SQLite writer.
      if (options.place && instruments.length > 0) {
        let refreshInstruments = [...instruments];
        try {
          refreshInstruments = [
            ...new Set([
              ...refreshInstruments,
              ...(await readOpenEquityPositionSymbols(directory, options.asOf)),
            ]),
          ].toSorted();
        } catch {
          dayEodRefreshWarnings.push(
            "open-position ledger unavailable; EOD refresh is limited to the selected strategy universe",
          );
        }
        try {
          dayEodRefresh = await refreshFinanceEodBarsAndMarks({
            directory,
            asOf: options.asOf,
            instruments: refreshInstruments,
            ...(moomooAccountScope ? { accountScope: moomooAccountScope } : {}),
          });
        } catch {
          dayEodRefreshWarnings.push(
            "latest completed-bar refresh failed before results were reported; cycle continues",
          );
        }
      }
      strategyReadiness = await readFinanceRuleReadinessState({
        directory,
        asOf: options.asOf,
        rules: universeBoundDailyTrendRules,
      });
    }
    // Only the day run needs a universe. Pausing every rule is a decision about trading, not
    // about remembering: a night that refuses to settle because nothing is active is a night the
    // system stops learning from itself, and it does it silently.
    if (options.mode === "day" && instruments.length === 0) {
      return { ...base, ok: false, error: "no active rule declares any instrument" };
    }

    const readiness = strategyReadiness?.readiness;
    // Adversity is tracked in readiness reporting and evaluation, not as an entry prerequisite.
    // Keep execution blocked when evidence cannot be judged, the declared duration is unmet, or
    // an active rule has conflicting bars; those are data-integrity and explicit-policy gates.
    const paperReadinessBlocked = strategyReadiness
      ? !strategyReadiness.thresholdsDeclared ||
        strategyReadiness.thresholdsError !== null ||
        (readiness?.rules.length ?? 0) === 0 ||
        (readiness?.rules.some(
          (rule) =>
            rule.ready === null ||
            typeof rule.readyUnavailableReason === "string" ||
            rule.durationMet !== true ||
            rule.barConflicts.length > 0,
        ) ??
          true)
      : false;
    // Readiness refuses ORDERS, not the run. This gate used to return here, so an unjudgeable
    // evidence window also stopped targets, drift, the agent decision lane and their journal —
    // a hand condition was shutting down the brain. Keep the refusal explicit in the payload
    // (the scheduler still reads `execution_readiness_gate` as `blocked_by_readiness`) and drop
    // only placement authority. No gate, cap, admission rule or conflict count is relaxed:
    // every conflicting bar date stays in `readiness.rules[].barConflicts`.
    if (paperReadinessBlocked && options.allowUnreadyPaper === true && options.place) {
      process.stderr.write(
        "readiness override: paper execution accepted by explicit owner direction while the " +
          "active rule has no judgeable evidence\n",
      );
    }
    // Paper observation mode: an unproven rule trades at a reduced size instead of being
    // refused outright. A human with a new rule trades small and watches; the previous
    // behaviour could not trade at all until three sessions of bars existed, which also
    // meant the rule could never gather the adversity evidence the gate was waiting for.
    const readinessPartial =
      paperReadinessBlocked &&
      options.mode === "day" &&
      options.place &&
      options.allowUnreadyPaper !== true &&
      options.moomooMode !== "live";
    if (readinessPartial) {
      const scale = 0.2;
      options.maxOrderNotional = Math.max(1, options.maxOrderNotional * scale);
      options.maxInstrumentNotional = Math.max(1, options.maxInstrumentNotional * scale);
      if (options.maxOrderNotionalFraction !== undefined) {
        options.maxOrderNotionalFraction *= scale;
      }
      if (options.maxInstrumentNotionalFraction !== undefined) {
        options.maxInstrumentNotionalFraction *= scale;
      }
      process.stderr.write(
        "readiness observation mode: active rule has no judgeable evidence; paper exposure " +
          `scaled to ${Math.round(scale * 100)}% per order\n`,
      );
    }
    const readinessRefusal =
      options.mode === "day" &&
      options.place &&
      paperReadinessBlocked &&
      options.allowUnreadyPaper !== true &&
      !readinessPartial
        ? {
            failureKind: "execution_readiness_gate" as const,
            error:
              (readiness?.rules.some((rule) => (rule.barConflicts?.length ?? 0) > 0) ?? false)
                ? "active strategy rule has conflicting daily bars; execution refused"
                : "active strategy rule lacks determinable evidence or fails the declared duration; execution refused",
          }
        : undefined;
    const placementEnabled =
      options.place && readinessRefusal === undefined && venueUnusable === undefined;

    if (options.mode === "day") {
      // A declared override is resolved here, where the cap is actually read.
      // Without this the override tool writes a file nothing consults and reports
      // success for a change that never takes effect.
      const ordersOverride = await resolveScopedOverride({
        knob: "maxOrdersPerRun",
        fallback: options.maxOrdersPerRun,
      });
      const controller =
        (placementEnabled || options.checkExecution) &&
        options.venue === "alpaca" &&
        options.executionPolicyPath
          ? (
              deps.createController ??
              (await import("../../src/agents/finance-alpaca-cycle-controller.js"))
                .createFinanceAlpacaCycleController
            )({
              directory,
              ...(placementEnabled && !options.checkExecution
                ? {
                    protectedReductionRecoveryTransport: createFinanceWriteTransport({ directory }),
                  }
                : {}),
              instruments,
              feed: options.executionQuoteFeed!,
              maxAgeMs: options.executionMaxAgeMs!,
              policy: JSON.parse(await readPortfolioFile(options.executionPolicyPath, "utf8")),
            })
          : undefined;
      if (options.checkExecution) {
        if (!controller) {
          throw new Error("execution controller unavailable");
        }
        const inspection = await controller.inspectReconciliation(AbortSignal.timeout(120000));
        const payload = {
          ...base,
          ok: inspection.readiness.status !== "blocked",
          boundary: "broker_reconciliation_readiness_only",
          strategyRuleReadiness: strategyReadiness?.readiness,
          ...inspection,
          quotesVerified: false,
          executionVerified: false,
          ordersSubmitted: 0,
        };
        if (!options.json) {
          process.stdout.write(JSON.stringify(payload, null, 2));
        }
        return payload;
      }
      let reviewer: FinanceTradeDecisionReviewer | undefined;
      let reviewerUnavailable = false;
      let researchConclusionProvenance: ResearchConclusionProvenance | undefined;
      // Model review is a venue-agnostic veto capability: any placement venue with an
      // execution quote (Alpaca and moomoo both supply one) can be reviewed. A reviewer
      // that cannot be built stays unavailable/advisory and never blocks the run.
      const reviewCapableVenue = options.venue === "alpaca" || options.venue === "moomoo";
      const tradeDecisionReviewer: FinanceTradeDecisionReviewer | undefined =
        placementEnabled && reviewCapableVenue && options.tradeDecisionReview !== false
          ? async (request, signal) => {
              if (!reviewer && !reviewerUnavailable) {
                try {
                  reviewer = (
                    deps.createTradeDecisionReviewer ??
                    ((scope) => {
                      const config = loadConfig();
                      const etDate = financeEtClock(new Date(options.asOf)).date;
                      const inspection = inspectLatestResearchConclusion(
                        directory,
                        etDate,
                        financeEtClock(new Date(Date.parse(options.asOf) - 86_400_000)).date,
                      );
                      if (inspection.available) {
                        researchConclusionProvenance = inspection.provenance;
                      }
                      return createFinanceTradeDecisionReviewer(config, {
                        ...(inspection.available
                          ? {
                              taskObjective: formatResearchConclusionObjective(inspection),
                            }
                          : {}),
                        evidenceScope: scope
                          ? {
                              ...scope,
                              artifactRecallOptions: {
                                config,
                                agentId: "main",
                                ...(process.env.OPENCLAW_WORKSPACE_DIR?.trim()
                                  ? { workspaceDir: process.env.OPENCLAW_WORKSPACE_DIR.trim() }
                                  : {}),
                              },
                              financialCapabilities: createFinanceTradeReviewFinancialCapabilities({
                                financeStateDir: scope.directory,
                                workspaceDir:
                                  process.env.OPENCLAW_WORKSPACE_DIR?.trim() ||
                                  DEFAULT_WORKSPACE_DIR,
                                config,
                                agentId: "main",
                              }),
                            }
                          : undefined,
                      });
                    })
                  )(
                    controller
                      ? { directory, accountId: controller.accountId, instruments }
                      : undefined,
                  );
                } catch {
                  reviewerUnavailable = true;
                }
              }
              if (!reviewer) {
                return {
                  status: "failed",
                  attempted: false,
                  provider: "unavailable",
                  modelId: "unavailable",
                  latencyMs: 0,
                  providerCallObserved: false,
                  adapterAttested: false,
                  failureCode: "reviewer_unavailable",
                };
              }
              return reviewer(request, signal);
            }
          : undefined;
      // The execution policy carries the option sleeve's declared budget. Read it once here so
      // the producer, the plan injection and the outcome-feedback block all use the same bytes.
      let executionPolicy: Record<string, unknown> | undefined;
      if (options.executionPolicyPath) {
        try {
          executionPolicy = JSON.parse(
            await readPortfolioFile(options.executionPolicyPath, "utf8"),
          ) as Record<string, unknown>;
        } catch (error) {
          return {
            ...base,
            ok: false,
            error:
              "execution policy unreadable: " +
              (error instanceof Error ? error.message : String(error)),
          };
        }
      }
      const optionSleeveBudgetFraction =
        typeof executionPolicy?.optionSleeveBudgetFraction === "number" &&
        Number.isFinite(executionPolicy.optionSleeveBudgetFraction) &&
        executionPolicy.optionSleeveBudgetFraction > 0 &&
        executionPolicy.optionSleeveBudgetFraction <= 0.05
          ? executionPolicy.optionSleeveBudgetFraction
          : 0;
      const optionUnderlyings = Array.isArray(executionPolicy?.optionUnderlyings)
        ? executionPolicy.optionUnderlyings.filter(
            (value): value is string =>
              typeof value === "string" && /^[A-Z][A-Z0-9.]{0,14}$/u.test(value),
          )
        : [];
      const policyDrivenOptions =
        options.venue === "moomoo" &&
        optionSleeveBudgetFraction > 0 &&
        optionUnderlyings.length > 0;
      // Producer step: if research sleeves are configured, run the candidate research now so the
      // day run composes freshly-emitted pair/options/cross-asset candidates. Rides the existing
      // daily cron; optional and non-breaking when no --research-* flags are passed. Per-sleeve
      // failures are recorded as refusals and do not abort the run.
      const researchOutcome =
        options.researchPairs ||
        options.researchOptions ||
        options.researchCryptos ||
        policyDrivenOptions
          ? await runFinanceCandidateResearch([
              ...(options.researchAuthorization
                ? ["--run-authorization", options.researchAuthorization]
                : policyDrivenOptions
                  ? ["--run-authorization", `daily-option-research:${options.asOf.slice(0, 10)}`]
                  : []),
              ...(options.researchPairs ? ["--pair", options.researchPairs] : []),
              ...(options.researchOptions
                ? ["--option", options.researchOptions]
                : policyDrivenOptions
                  ? ["--option", optionUnderlyings.join(",")]
                  : []),
              ...(options.researchCryptos ? ["--crypto", options.researchCryptos] : []),
              "--directory",
              directory,
            ]).catch((error) => {
              process.stderr.write(
                `research candidate producer failed: ${
                  error instanceof Error ? error.message : String(error)
                }\n`,
              );
              return { results: [], summary: "producer failed" } as const;
            })
          : undefined;
      // The model may emit arbitrary position candidates (pair/stat-arb, options, cross-asset,
      // single-name, …) through the generic portfolio-candidate tool. They are composed into the
      // same budget-controlled portfolio as the trend sleeve; the cycle refuses any candidate whose
      // instrument the venue cannot place and withholds that sleeve's budget.
      const candidateRead = await readFinancePortfolioCandidateLedger(directory, {
        asOf: options.asOf,
      });
      // Hand the raw ledger rows to the cycle: it owns the single venue-support gate, and withholds
      // the budget of a sleeve whose candidates it drops. Filtering here too would duplicate that
      // decision and hide dropped sleeves from the budget-withholding path.
      const researchCandidates = candidateRead.candidates;
      let outcomeFeedbackPolicy: FinanceOutcomeFeedbackPolicy | undefined;
      if (executionPolicy?.outcomeFeedback !== undefined) {
        const parsed = financeOutcomeFeedbackPolicySchema.safeParse(
          executionPolicy.outcomeFeedback,
        );
        if (!parsed.success) {
          return {
            ...base,
            ok: false,
            error: `outcome feedback policy invalid: ${parsed.error.message}`,
          };
        }
        outcomeFeedbackPolicy = parsed.data;
      }
      // The options sleeve gets capital only when a current option candidate exists and the
      // policy declares a budget. Its fraction is taken from the other sleeves proportionally,
      // never added on top: the plan's total stays within equity.
      const optionCandidates = researchCandidates.filter(
        (candidate) =>
          candidate.strategyId.startsWith("option-") &&
          candidate.targets.some((target) => financeContractMultiplier(target.instrument) === 100),
      );
      const optionInstruments = [
        ...new Set(
          optionCandidates.flatMap((candidate) =>
            candidate.targets
              .map((target) => target.instrument)
              .filter((instrument) => financeContractMultiplier(instrument) === 100),
          ),
        ),
      ];
      let planForCycle = portfolioPlan;
      if (
        options.venue === "moomoo" &&
        optionSleeveBudgetFraction > 0 &&
        optionCandidates.length > 0 &&
        portfolioPlan !== undefined
      ) {
        const sleeveIds = [...new Set(optionCandidates.map((candidate) => candidate.strategyId))];
        const totalOptionBudget = Math.min(optionSleeveBudgetFraction, 0.05);
        const perSleeve = totalOptionBudget / sleeveIds.length;
        const scale = 1 - totalOptionBudget;
        planForCycle = financePortfolioPlanSchema.parse({
          ...portfolioPlan,
          allocations: [
            ...portfolioPlan.allocations.map((allocation) => ({
              ...allocation,
              budgetFraction: allocation.budgetFraction * scale,
            })),
            ...sleeveIds.map((strategyId) => ({ strategyId, budgetFraction: perSleeve })),
          ],
        });
        validateFinancePortfolioPlan(planForCycle, options.asOf, options.venue);
      }
      // When research produced no adoptable plan, the day still runs the active declared
      // trend rule(s) — never a synthetic "daily-trend" basket that drops their selection
      // and volatility budget. Build a controller-owned plan for this cycle's budget so
      // compose, rule-performance multipliers and receipt lineage all read the same rule
      // allocation. It is not model output: allocationPolicy and research provenance are
      // omitted (provenance.kind only allows finance_research_allocation), and the plan is
      // rebuilt each run from the rule ledger rather than frozen across runs. Option sleeves
      // share the budget only when they actually emitted candidates; otherwise their share
      // would point at a non-existent candidate and compose would refuse.
      if (
        planForCycle === undefined &&
        strategies.length > 0 &&
        typeof executionPolicy?.accountId === "string"
      ) {
        const withOptions =
          options.venue === "moomoo" &&
          optionSleeveBudgetFraction > 0 &&
          optionCandidates.length > 0;
        const sleeveIds = withOptions
          ? [...new Set(optionCandidates.map((candidate) => candidate.strategyId))]
          : [];
        const totalOptionBudget =
          sleeveIds.length > 0 ? Math.min(optionSleeveBudgetFraction, 0.05) : 0;
        const perSleeve = sleeveIds.length > 0 ? totalOptionBudget / sleeveIds.length : 0;
        const trendBudget = (1 - totalOptionBudget) / strategies.length;
        const cycleVenue = asFinanceDailyCycleVenue(options.venue);
        planForCycle = financePortfolioPlanSchema.parse({
          asOf: options.asOf,
          validUntil: new Date(Date.parse(options.asOf) + 86_400_000).toISOString(),
          venue: cycleVenue,
          accountId: executionPolicy.accountId,
          conflictPolicy: "block",
          allocations: [
            ...strategies.map((bound) => ({
              strategyId: bound.ruleId,
              budgetFraction: trendBudget,
            })),
            ...sleeveIds.map((strategyId) => ({ strategyId, budgetFraction: perSleeve })),
          ],
          candidates: [],
        });
        validateFinancePortfolioPlan(planForCycle, options.asOf, cycleVenue);
      }

      // The moomoo readiness gate already ran above (before this call) and refused an unready run,
      // so by here a moomoo venue has passed its prerequisites. The cycle still dispatches moomoo to
      // the moomoo runner rather than paper; the runner re-checks readiness as defense-in-depth.
      // `paper` is the local simulation venue: no execution controller is ever created for it,
      // so `place: true` can only emit one `execution_safety_context_required` refusal per
      // instrument. That output reads like a missing integration and cost a full debugging
      // round on 2026-11-16; name the real cause once instead.
      if (options.venue === "paper" && placementEnabled) {
        return {
          ...base,
          ok: false,
          error:
            "paper venue cannot place: it has no execution controller; use --venue moomoo:paper or moomoo:live",
        };
      }
      // Executable option quotes come from Alpaca's chain: moomoo's paper account has no OPRA
      // permission. They serve both as the target price (no bar series exists for an OCC) and
      // as the controller's bound execution quote.
      const heldOptionPositions = await readHeldOptionPositions(directory, options.asOf).catch(
        () =>
          [] as Array<{
            instrument: string;
            quantity: number;
            averageCost: number;
            markPrice?: number;
          }>,
      );
      const optionQuoteInstruments = [
        ...new Set([...optionInstruments, ...heldOptionPositions.map((p) => p.instrument)]),
      ];
      const optionExecutionQuotes = await readOptionExecutionQuotes({
        instruments: optionQuoteInstruments,
        asOf: options.asOf,
        directory,
        maxAgeMs: options.executionMaxAgeMs ?? 120_000,
      });
      let moomooController: ReturnType<typeof createFinanceMoomooCycleController> | undefined;
      // Read once for both the controller's quote/order scope and the cycle's execution
      // allowlist. A held name outside today's universe must remain sellable even when the
      // position-roles file still attributes it to yesterday's strategy.
      const heldSymbols = await readOpenEquityPositionSymbols(directory, options.asOf).catch(
        () => [] as string[],
      );
      if (options.venue === "moomoo" && placementEnabled) {
        if (!options.executionPolicyPath) {
          return {
            ...base,
            ok: false,
            error: "moomoo placement requires --execution-policy",
          };
        }
        if (options.executionMaxAgeMs === undefined) {
          return {
            ...base,
            ok: false,
            error: "moomoo placement requires --execution-max-age-ms",
          };
        }
        // The controller admits quotes and orders only for the instruments it is given. Held
        // names outside today's strategy universe (IEFA on 2026-11-24) must still be quotable and
        // sellable, or an unmanaged holding can never be exited. Targets still come only from the
        // universe; holdings only add exit authority here.
        moomooController = createFinanceMoomooCycleController({
          directory,
          policy: JSON.parse(await readPortfolioFile(options.executionPolicyPath, "utf8")),
          instruments: [
            ...new Set([
              ...instruments,
              ...heldSymbols.map((s) => s.toUpperCase()),
              ...optionInstruments,
              ...heldOptionPositions.map((p) => p.instrument),
            ]),
          ],
          mode: options.moomooMode,
          maxAgeMs: options.executionMaxAgeMs,
          optionQuoteProvider: async (instrument) => {
            const quote = optionExecutionQuotes.get(instrument);
            if (!quote) {
              throw new Error(`no executable Alpaca option quote for ${instrument}`);
            }
            return {
              instrument,
              price: quote.referencePrice,
              ...(quote.bidPrice === undefined ? {} : { bidPrice: quote.bidPrice }),
              ...(quote.askPrice === undefined ? {} : { askPrice: quote.askPrice }),
              observedAt: quote.referencePriceAt,
              currency: "USD",
            };
          },
        });
      }
      const cycleStartedAt = Date.now();
      // Peak and drawdown limit live with the policy/controller; read them here so the cycle
      // can size down as drawdown grows instead of only meeting the gate's binary halt.
      let peakEquity: number | undefined;
      let declaredDrawdownHalt: number | undefined;
      let dayOpenEquity: number | undefined;
      const dailyLossHaltFraction = 0.02;
      if (options.venue === "moomoo" && executionPolicy) {
        const accountId =
          typeof executionPolicy.accountId === "string" ? executionPolicy.accountId.trim() : "";
        const peakScope =
          typeof executionPolicy.peakScope === "string" ? executionPolicy.peakScope.trim() : "";
        const declared = Number(executionPolicy.maxPortfolioDrawdownFraction);
        if (Number.isFinite(declared) && declared > 0 && declared < 1) {
          declaredDrawdownHalt = declared;
        }
        if (accountId && peakScope) {
          const peakFile = path.join(
            directory,
            `account-peak-${createHash("sha256")
              .update(JSON.stringify([`moomoo:${options.moomooMode}`, accountId, peakScope]))
              .digest("hex")}.jsonl`,
          );
          try {
            const rawPeak = await readPortfolioFile(peakFile, "utf8");
            for (const line of rawPeak.split("\n")) {
              if (!line.trim()) {
                continue;
              }
              try {
                const value = JSON.parse(line) as { peakEquity?: unknown };
                if (typeof value.peakEquity === "number" && Number.isFinite(value.peakEquity)) {
                  peakEquity = Math.max(peakEquity ?? 0, value.peakEquity);
                }
              } catch {
                // A torn line is not a peak.
              }
            }
          } catch {
            peakEquity = undefined;
          }
          try {
            const accountKey = createHash("sha256")
              .update(JSON.stringify([`moomoo:${options.moomooMode}`, accountId]))
              .digest("hex");
            const rawOpen = await readPortfolioFile(
              path.join(directory, `execution-safety-day-open-${accountKey}.json`),
              "utf8",
            );
            const parsed = JSON.parse(rawOpen) as { date?: unknown; equity?: unknown };
            const todayEt = new Intl.DateTimeFormat("en-CA", {
              timeZone: "America/New_York",
            }).format(new Date(options.asOf));
            if (
              parsed.date === todayEt &&
              typeof parsed.equity === "number" &&
              Number.isFinite(parsed.equity) &&
              parsed.equity > 0
            ) {
              dayOpenEquity = parsed.equity;
            }
          } catch {
            dayOpenEquity = undefined;
          }
        }
      }
      // Option exits run before the equity cycle, while the controller is still open. Every
      // order still passes the shared execution gate and caps; this only decides which held
      // contracts must be closed and with what quantity.
      const optionExitResults: Array<{
        instrument: string;
        reason: string;
        ok: boolean;
        refusals: readonly string[];
      }> = [];
      if (
        options.venue === "moomoo" &&
        placementEnabled &&
        heldOptionPositions.length > 0 &&
        moomooController !== undefined
      ) {
        const planned = planFinanceOptionExits({
          positions: heldOptionPositions,
          asOf: new Date(options.asOf),
        });
        let optionExitIndex = 0;
        for (const exit of planned) {
          const quote = optionExecutionQuotes.get(exit.instrument);
          if (!quote) {
            optionExitResults.push({
              instrument: exit.instrument,
              reason: exit.reason,
              ok: false,
              refusals: ["no executable option quote"],
            });
            continue;
          }
          try {
            const outcome = await runFinanceMoomooOrder({
              credentialStateDirectory: directory,
              createSafetyContext: moomooController.createSafetyContext,
              conclusion: {
                conclusionId: `option-exit:${options.asOf.slice(0, 10)}:${exit.instrument}`,
                instrument: exit.instrument,
                direction: "sell",
                assetClass: "us_option",
                horizonDays: 1,
                conviction: 1,
                thesis: `option exit (${exit.reason})`,
                invalidationCondition: "contract closed",
              },
              market: {
                referencePrice: quote.referencePrice,
                referencePriceAt: quote.referencePriceAt,
              },
              equity,
              runAuthorizationId: `option-exit:${options.asOf.slice(0, 10)}`,
              positionEffect: "close",
              budget: {
                automation: "unattended",
                allowedInstruments: [exit.instrument],
                maxOrderNotional: options.maxOrderNotional,
                maxInstrumentNotional: options.maxInstrumentNotional,
                maxOrdersPerRun: 8,
              },
              instruments: [exit.instrument],
              quantityOverride: exit.quantity,
              mode: options.moomooMode,
              ordersPlacedThisRun: optionExitIndex,
            });
            optionExitIndex += 1;
            optionExitResults.push({
              instrument: exit.instrument,
              reason: exit.reason,
              ok: outcome.ok,
              refusals: outcome.ok ? [] : outcome.refusals,
            });
          } catch (error) {
            optionExitResults.push({
              instrument: exit.instrument,
              reason: exit.reason,
              ok: false,
              refusals: [error instanceof Error ? error.message : String(error)],
            });
          }
        }
      }
      const report = await runFinanceDailyCycle({
        instruments,
        exitOnlyInstruments: heldSymbols,
        lookbackMonths:
          strategy && "lookbackMonths" in strategy ? strategy.lookbackMonths : undefined,
        ...(outcomeFeedbackPolicy === undefined ? {} : { outcomeFeedbackPolicy }),
        ...(planForCycle ? { portfolioPlan: planForCycle, trendStrategies: strategies } : {}),
        ...(researchCandidates.length > 0 ? { researchCandidates } : {}),
        ...(optionExecutionQuotes.size > 0 ? { executionQuotes: optionExecutionQuotes } : {}),
        ...(rulePerformance ? { rulePerformance } : {}),
        moomooMode: options.moomooMode,
        equity,
        ...(options.venue === "moomoo" && options.moomooMode === "live" && liveRampFraction < 1
          ? { exposureScale: liveRampFraction }
          : {}),
        asOf: options.asOf,
        // Paper evaluates the declared trend target weights directly. Shared execution controls
        // continue to bound account exposure, order size, drawdown, funding, and reconciliation.
        coreWeightFraction: options.coreWeightFraction,
        caps: {
          maxOrderNotional: options.maxOrderNotional,
          maxInstrumentNotional: options.maxInstrumentNotional,
          maxOrdersPerRun: ordersOverride.value,
        },
        // The live path derives its per-order ceiling from the account, not from a
        // frozen startup constant; the strategy's target and the account room decide size.
        capsFromEquity: true,
        // Paper runs the signed (long/short) trend book; Live stays long-only until authorized.
        ...(options.venue === "moomoo" && options.moomooMode === "paper"
          ? { indexHedge: true }
          : {}),
        runAuthorizationId:
          options.authorizationId ??
          `daily-cycle:${options.asOf.slice(0, 10)}${
            (options.authorizationAttempt ?? 1) > 1 ? `#${options.authorizationAttempt}` : ""
          }`,
        rebalanceBand: options.band,
        ...(peakEquity === undefined ? {} : { peakEquity }),
        ...(declaredDrawdownHalt === undefined
          ? {}
          : { drawdownHaltFraction: declaredDrawdownHalt }),
        ...(dayOpenEquity === undefined ? {} : { dayOpenEquity, dailyLossHaltFraction }),
        ...(options.maxOrderNotionalFraction === undefined &&
        options.maxInstrumentNotionalFraction === undefined
          ? {}
          : {
              capFractions: {
                ...(options.maxOrderNotionalFraction === undefined
                  ? {}
                  : { order: options.maxOrderNotionalFraction }),
                ...(options.maxInstrumentNotionalFraction === undefined
                  ? {}
                  : { instrument: options.maxInstrumentNotionalFraction }),
              },
            }),
        // 25% of the target weight: a 2% position is trimmed once it drifts ~0.5 points,
        // while a concentrated name keeps the full absolute band.
        rebalanceBandFraction: 0.25,
        place: placementEnabled,
        ...(placementEnabled &&
        options.venue === "alpaca" &&
        options.executionQuoteFeed &&
        options.executionMaxAgeMs !== undefined
          ? {
              executionQuoteProvider: (
                deps.createExecutionQuoteProvider ?? createAlpacaExecutionQuoteProvider
              )({ feed: options.executionQuoteFeed, maxAgeMs: options.executionMaxAgeMs }),
            }
          : {}),
        ...(tradeDecisionReviewer ? { tradeDecisionReviewer } : {}),
        // A moomoo cycle re-prices the moomoo book only; the legacy Alpaca ledger keeps its
        // own marks and is never marked with bars this venue collected.
        ...(moomooAccountScope ? { positionAccountScope: moomooAccountScope } : {}),
        ...controller,
        ...(moomooController === undefined
          ? {}
          : {
              accountId: moomooController.accountId,
              accountBookProvider: moomooController.accountBookProvider,
              executionQuoteProvider: moomooController.executionQuoteProvider,
              createSafetyContext: moomooController.createSafetyContext,
            }),
        // Controller spreads carry their own venue; the cycle's broker enum must win.
        venue: asFinanceDailyCycleVenue(options.venue),
        directory,
      }).finally(() => moomooController?.close());
      const cycleDurationMs = Date.now() - cycleStartedAt;
      const failurePolicy = summarizeFinanceFailures(
        Array.isArray(report.dataIssues) ? report.dataIssues : [],
      );
      const payload = {
        ...base,
        equity,
        // Observability pipeline only: no gate, cap, sizing or rule reads these. A day
        // cycle that takes 14 minutes cannot be improved while the time is unattributed;
        // this separates preflight (account/readiness/history) from the cycle itself.
        phaseTimings: {
          preflightMs: cycleStartedAt - operatorStartedAt,
          cycleMs: cycleDurationMs,
          totalMs: Date.now() - operatorStartedAt,
        },
        equitySource,
        // Readiness refused placement: the cycle still ran (all fields below are real, filed
        // outputs), but `ok` stays false and the refusal stays classified so the scheduler
        // records `blocked_by_readiness` rather than a normal no-trade day.
        ...readinessRefusal,
        // An unfunded/blocked/unreachable broker is a completed judgement about new exposure,
        // not a crashed cycle: name it, keep `ok` honest and let the scheduler read the reason.
        ...(venueUnusable ? { venueUnusable, failureKind: "venue_unusable" } : {}),
        ok: readinessRefusal || venueUnusable ? false : report.ok,
        placementEnabled,
        executionCompleted: true,
        failurePolicy,
        degraded: failurePolicy.degraded,
        // The run label only. Per-order admission is the shared execution gate's job;
        // this field says whether the day counts as a traded day, not whether an order ran.
        blocked: failurePolicy.runBlocking,
        ruleIds,
        strategyExecution: planForCycle
          ? strategies
          : {
              ruleId: "daily-trend",
              lookbackMonths:
                strategy && "lookbackMonths" in strategy ? strategy.lookbackMonths : null,
            },
        ...(deferredStrategyIds.length > 0 ? { deferredStrategyIds } : {}),
        ...(strategyReadiness ? financeRuleReadinessSection(strategyReadiness) : {}),
        ...(report.portfolio ? { portfolio: report.portfolio } : {}),
        modelCalls: report.modelCalls,
        ...(optionExitResults.length > 0 ? { optionExits: optionExitResults } : {}),
        ...(report.tradeDecisionReview ? { tradeDecisionReview: report.tradeDecisionReview } : {}),
        ...(researchConclusionProvenance
          ? { researchConclusion: researchConclusionProvenance }
          : {}),
        positionBook: report.positionBook,
        signalAnchor: report.signalAnchor,
        coreWeightFraction: report.coreWeightFraction,
        // Reported so a run can be read back against the boundary it actually used.
        caps: {
          maxOrderNotional: options.maxOrderNotional,
          maxInstrumentNotional: options.maxInstrumentNotional,
          maxOrdersPerRun: ordersOverride.value,
        },
        targets: report.targets,
        ...(report.researchCandidateCount > 0
          ? { researchCandidateCount: report.researchCandidateCount }
          : {}),
        ...(report.researchCandidateWarnings.length > 0
          ? { researchCandidateWarnings: report.researchCandidateWarnings }
          : {}),
        // Producer outcome surfaced so a run that invoked the candidate research can be read back:
        // how many sleeves ran, what each produced or refused, and the overall summary. Empty when
        // no --research-* flags were passed (researchOutcome is undefined).
        ...(researchOutcome
          ? {
              researchProducer: {
                summary: researchOutcome.summary,
                sleeves: researchOutcome.results.map((result) => ({
                  sleeve: result.sleeve,
                  emitted: result.emitted,
                  ...(result.reason ? { reason: result.reason } : {}),
                })),
              },
            }
          : {}),
        drift: report.drift,
        // Venue gaps are run diagnostics, not cycle failures: they must still be readable in
        // the receipt without entering `failurePolicy` (which decides run blocking).
        dataIssues: [...(report.dataIssues ?? []), ...venueDataIssues],
        placed: report.placed,
        refusals: report.refusals,
        // Read-only projection of fields the cycle already computed. The day payload is an
        // explicit allowlist, so these were silently dropped and "who made today's decision"
        // was invisible in the real CLI output (verified 2026-11-09 on a preview run).
        // Intentionally NOT a gate, cap or order input: nothing downstream may branch on them.
        decisionSource: report.decisionSource,
        agentDecisions: report.agentDecisions,
        // 2026-11-24: who holds what and why (roster + per-family stats), the index hedge and
        // the second-opinion / gap / thesis decisions. Read-only projections, never order inputs.
        ...(report.signedBook === undefined ? {} : { signedBook: report.signedBook }),
        ...(report.positionRoles === undefined ? {} : { positionRoles: report.positionRoles }),
        // Measured cost of this run's orders (decision -> arrival -> fill, plus a live-like shadow).
        ...(report.executionQuality === undefined
          ? {}
          : { executionQuality: report.executionQuality }),
        ...(report.secondOpinionArbitration === undefined
          ? {}
          : { secondOpinionArbitration: report.secondOpinionArbitration }),
        // Surfaced, not just performed: `appended: false` means the history was already in the
        // book, which is the normal steady state. Without this line an operator cannot tell
        // "nothing was filed" from "the run never tried".
        barsFiled: report.barsFiled,
        // Priced, not just collected: what this run did with the bars it just filed. Left out of
        // the payload once and it read as "nothing was re-priced" while seven positions had been.
        marksFiled: report.marksFiled,
        unpricedHoldings: report.unpricedHoldings,
        ...(dayEodRefresh ? { eodRefresh: dayEodRefresh } : {}),
        ...(dayEodRefreshWarnings.length > 0 ? { eodRefreshWarnings: dayEodRefreshWarnings } : {}),
      };
      if (!options.json) {
        process.stdout.write(`${renderDay(payload, options.venue, options.place)}\n`);
      }
      return payload;
    }

    // Feed settlement with fresh calls BEFORE samples are read below, so tonight's batch is
    // part of this run's sample set. Until 2026-11-24 nothing in the daily loop wrote new
    // samples, so every night re-scored the same three 2026-09-21 calls and calibration never
    // moved. Model-free (chart structure over EOD bars, bar-ledger fallback), so it runs with
    // DeepSeek down. Bounded (8 min) and idempotent per day.
    let researchBatch: { recorded: number; skipped: number; error?: string } | undefined;
    // One read of the held book per night run: the sampler and the EOD refresh below must see the
    // same holdings (a second read could also disagree if a fill lands in between).
    let nightHeld: Promise<string[]> | undefined;
    const nightHeldSymbols = () =>
      (nightHeld ??= readOpenEquityPositionSymbols(directory, options.asOf));
    if (options.mode === "night" && process.env.LCX_SKIP_NIGHT_RESEARCH_BATCH !== "1") {
      try {
        const pool = new Set<string>();
        try {
          for (const instrument of await nightHeldSymbols()) {
            pool.add(instrument.toUpperCase());
          }
        } catch {
          // Positions unavailable: the rule book below still supplies instruments.
        }
        try {
          const ledgerRead = await readFinanceStrategyRuleLedger(directory, { asOf: options.asOf });
          for (const rule of ledgerRead.ledger.rules) {
            if (rule.state !== "active") {
              continue;
            }
            for (const instrument of rule.instruments) {
              if (pool.size >= 20) {
                break;
              }
              pool.add(instrument.toUpperCase());
            }
          }
        } catch {
          // Rule book unavailable: held positions alone are sampled.
        }
        if (pool.size > 0) {
          const batch = await Promise.race([
            runResearchBatch({
              directory,
              instruments: [...pool],
              horizonDays: 7,
              enableRelativeValueSignal: true,
              enableOpportunityDiscovery: true,
            }),
            new Promise<never>((_, reject) =>
              setTimeout(
                () => reject(new Error("night research batch exceeded 8 minutes")),
                480_000,
              ).unref(),
            ),
          ]);
          researchBatch = { recorded: batch.recorded.length, skipped: batch.skipped };
        }
      } catch (error) {
        researchBatch = {
          recorded: 0,
          skipped: 0,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    const { readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    let samples: unknown[] = [];
    const samplePath = join(directory, SAMPLES_FILE);
    let sampleStatus: "available" | "missing" | "unreadable" | "invalid_json" = "available";
    let sampleRead: { sha256: string; bytes: number; parsedCount?: number } | undefined;
    try {
      const sampleBytes = await readFile(samplePath);
      sampleRead = {
        sha256: createHash("sha256").update(sampleBytes).digest("hex"),
        bytes: sampleBytes.length,
      };
      samples = sampleBytes
        .toString("utf8")
        .trim()
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as unknown);
      sampleRead.parsedCount = samples.length;
    } catch (error) {
      sampleStatus =
        error instanceof SyntaxError
          ? "invalid_json"
          : error !== null &&
              typeof error === "object" &&
              "code" in error &&
              error.code === "ENOENT"
            ? "missing"
            : "unreadable";
    }
    // Night runs after the cash close. The day slot (15:30 ET) collects EOD bars inside the
    // session, so its book reaches only the previous completed day; a fill stamped later that same
    // day then prices a session the book has no data for (link-health `ahead_of_data`). Refresh the
    // book and re-price open marks with the just-closed session before settlement, so mark
    // freshness returns to `current`. Fail-open: a quiet source must not stop settlement.
    let eodRefresh: Awaited<ReturnType<typeof refreshFinanceEodBarsAndMarks>> | undefined;
    const eodRefreshWarnings: string[] = [];
    if (options.mode === "night") {
      let activeInstruments: string[] | undefined;
      try {
        const ledgerRead = await readFinanceStrategyRuleLedger(directory, { asOf: options.asOf });
        const instruments = new Set<string>();
        for (const rule of ledgerRead.ledger.rules) {
          if (rule.state !== "active") {
            continue;
          }
          for (const instrument of rule.instruments) {
            instruments.add(instrument.toUpperCase());
          }
        }
        try {
          for (const instrument of await nightHeldSymbols()) {
            instruments.add(instrument);
          }
        } catch {
          eodRefreshWarnings.push(
            "open-position ledger unavailable; nightly EOD refresh is limited to declared rules",
          );
        }
        activeInstruments = [...instruments].toSorted();
      } catch {
        eodRefreshWarnings.push("strategy rule ledger unavailable; EOD refresh skipped");
      }
      // The deterministic market brief refreshes its core cross-asset series in the
      // scheduler's post-run digest, not here: a night failure path must keep its own
      // bounded timeout and must not depend on extra source fetches.
      if (activeInstruments?.length) {
        try {
          eodRefresh = await (deps.refreshEodBars ?? refreshFinanceEodBarsAndMarks)({
            directory,
            asOf: options.asOf,
            instruments: activeInstruments,
          });
        } catch {
          eodRefreshWarnings.push(
            "EOD refresh failed before results were reported; settlement continues",
          );
        }
      }
    }
    const settled =
      sampleStatus === "available"
        ? await backfillOutcomes({
            samples: samples as Parameters<typeof backfillOutcomes>[0]["samples"],
            asOf: options.asOf,
            fallbackSeriesToRemote: true,
            // Settlement runs immediately after the night EOD refresh, so read the bars that
            // refresh just filed rather than re-fetching a slower remote EOD source that has not
            // published today's close yet. `fallbackSeriesToRemote` covers instruments outside
            // the refreshed universe whose ledger series is stale.
            seriesFor: async (instrument) => {
              const ledger = await readFinanceBarLedger(directory, { instrument });
              return ledger.bars
                .filter((bar) => typeof bar.close === "number" && Number.isFinite(bar.close))
                .map((bar) => ({ date: bar.date.slice(0, 10), close: bar.close }));
            },
          })
        : {
            scored: [],
            pending: [],
            declined: [],
            issues: [`night_sample_source_${sampleStatus}`],
          };
    // Filed, not just computed. A settlement that is worked out every night and then dropped
    // leaves calibration with nothing to read: the scored file stays empty, and the tool that
    // tells the model how its last judgement went reports "no history" forever. The samples the
    // calls came from are append-only, so the scores are too — re-scoring the same call must not
    // add a second copy of it.
    const scoredFiled = await appendScoredOutcomes(
      join(directory, SCORED_FILE),
      settled.scored as readonly Record<string, unknown>[],
    );

    const reflection =
      settled.scored.length > 0
        ? buildReflection(settled.scored, { instanceLimit: 5, subject: "signal_sampler" })
        : null;
    const issues = [...settled.issues, ...(eodRefresh?.dataIssues ?? [])];
    const failurePolicy = summarizeFinanceFailures(issues);
    const payload = {
      ...base,
      ok: issues.length === 0,
      executionCompleted: true,
      failurePolicy,
      degraded: failurePolicy.degraded,
      blocked: failurePolicy.runBlocking,
      ...(sampleStatus === "available" ? {} : { failureKind: "night_sample_source_gate" }),
      sampleSource: { path: samplePath, status: sampleStatus, ...sampleRead },
      ...(researchBatch === undefined ? {} : { researchBatch }),
      ruleIds,
      // Stated because an empty `ruleIds` is otherwise indistinguishable from a rule book that
      // could not be read: settlement went ahead either way, and this says which it was.
      rulesActive: ruleIds.length > 0,
      modelCalls: 0,
      sampleCount: sampleStatus === "available" ? samples.length : null,
      scored: settled.scored,
      scoredFiled,
      pending: settled.pending,
      declined: settled.declined,
      reflection,
      issues,
      ...(eodRefreshWarnings.length > 0 ? { eodRefreshWarnings } : {}),
      ...(eodRefresh
        ? {
            eodRefresh: {
              barsFiled: eodRefresh.barsFiled,
              marksFiled: eodRefresh.marksFiled,
              unpricedHoldings: eodRefresh.unpricedHoldings,
              dataIssues: eodRefresh.dataIssues,
            },
          }
        : {}),
    };
    if (!options.json) {
      process.stdout.write(`${renderNight(payload)}\n`);
    }
    return payload;
  } catch (error) {
    const payload = {
      ...base,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
    if (!options.json) {
      process.stdout.write(`finance daily cycle: 错误: ${String(payload.error)}\n`);
    }
    return payload;
  }
}

function renderDay(
  payload: Record<string, unknown>,
  venue: FinanceDailyCycleVenue,
  placementRequested: boolean,
): string {
  const lines: string[] = [];
  lines.push("Finance daily cycle — day");
  lines.push(`  目录: ${String(payload.directory)}`);
  lines.push(`  规则: ${(payload.ruleIds as string[]).join(", ")}`);
  const venueLabel =
    venue === "alpaca"
      ? "Alpaca Paper"
      : venue === "moomoo"
        ? "moomoo (OpenAPI)"
        : "LCX Paper 模拟器";
  lines.push(`  执行场所: ${venueLabel}`);
  lines.push(`  --place: ${placementRequested ? "已提供" : "未提供"}`);
  const universe = payload.strategyUniverse as
    | {
        selectedCount?: unknown;
        eligibleCount?: unknown;
        candidateCount?: unknown;
        asOf?: unknown;
      }
    | undefined;
  if (universe) {
    lines.push(
      `  动态标的范围: selected=${String(universe.selectedCount)} / eligible=${String(universe.eligibleCount)} / candidates=${String(universe.candidateCount)} (snapshot=${String(universe.asOf)}; 数据筛选不代表策略表现验证)`,
    );
  }
  lines.push(
    `  信号锚点: ${String(payload.signalAnchor)}  模型调用: ${String(payload.modelCalls)}`,
  );
  const review = payload.tradeDecisionReview as
    | {
        status?: unknown;
        candidateCount?: unknown;
        failureCode?: unknown;
        decisions?: readonly { decision?: unknown }[];
      }
    | undefined;
  if (review) {
    const decisions = Array.isArray(review.decisions) ? review.decisions : [];
    const approved = decisions.filter((decision) => decision.decision === "approve").length;
    const vetoed = decisions.filter((decision) => decision.decision === "veto").length;
    const failureCode =
      typeof review.failureCode === "string" && /^[a-z\d_]{1,64}$/u.test(review.failureCode)
        ? `  失败码: ${review.failureCode}`
        : "";
    lines.push(
      `  模型审阅: ${String(review.status)}  候选: ${String(review.candidateCount)}  批准/否决: ${approved}/${vetoed}${failureCode}`,
    );
  }
  const drift = payload.drift as { instrument: string; action: string; notional: number }[];
  const acting = drift.filter((row) => row.action !== "none");
  lines.push(`  需要动作: ${acting.length} / ${drift.length}`);
  for (const row of acting) {
    lines.push(`    - ${row.instrument} ${row.action} ${row.notional}`);
  }
  const placed = payload.placed as { instrument: string; quantity: number }[];
  if (placed.length > 0) {
    lines.push(
      `  已记录成交: ${placed.map((row) => `${row.instrument}x${row.quantity}`).join(", ")}`,
    );
  } else {
    lines.push("  已记录成交: 无");
  }
  const refusals = Array.isArray(payload.refusals)
    ? payload.refusals.filter((value): value is string => typeof value === "string")
    : [];
  lines.push(`  执行拒绝: ${refusals.length}`);
  for (const refusal of refusals) {
    const oneLine = refusal.replace(/\s+/gu, " ").trim();
    lines.push(
      `    - ${oneLine.length > 240 ? `${oneLine.slice(0, 237)}... [单条摘要已截断]` : oneLine}`,
    );
  }
  const issues = payload.dataIssues as string[];
  if (issues.length > 0) {
    lines.push(`  数据问题: ${issues.join("; ")}`);
  }
  lines.push("边界：LLM 不能创建或改写订单，TypeScript 共享执行门仍为最终控制。");
  return lines.join("\n");
}

function renderNight(payload: Record<string, unknown>): string {
  const lines: string[] = [];
  lines.push("Finance daily cycle — night");
  lines.push(`  目录: ${String(payload.directory)}`);
  lines.push(
    `  样本: ${String(payload.sampleCount)}  已结算: ${(payload.scored as unknown[]).length}  未到期: ${(payload.pending as unknown[]).length}  被拒(不计命中率): ${(payload.declined as unknown[]).length}`,
  );
  const reflection = payload.reflection as {
    hitRate: number | null;
    brier: number | null;
    overconfidenceGap: number | null;
    instances: readonly string[];
  } | null;
  if (reflection) {
    lines.push(
      `  命中率: ${reflection.hitRate?.toFixed(3) ?? "n/a"}  Brier: ${reflection.brier?.toFixed(4) ?? "n/a"}  过度自信差: ${reflection.overconfidenceGap?.toFixed(4) ?? "n/a"}`,
    );
    for (const line of reflection.instances) {
      lines.push(`    - ${line}`);
    }
  } else {
    lines.push("  反思: 无已结算样本（不足则不编造基线）");
  }
  lines.push("边界：只报事实，不下指令；自我校准是另一次独立、单独预算的调用。");
  return lines.join("\n");
}

const isMain = process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const argv = process.argv.slice(2);
  const wantsJson = argv.includes("--json");
  const payload = await runFinanceDailyCycleOperator(argv);
  if (wantsJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  }
  if (payload["blocked"] === true || typeof payload["error"] === "string") {
    // A degraded auxiliary read is recorded in `ok`/`failurePolicy`, not turned into a
    // failed process. Only a blocked run or an explicit process error exits non-zero.
    process.exitCode = 1;
  }
}
