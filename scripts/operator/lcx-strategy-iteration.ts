/**
 * Strategy self-iteration pipeline (paper-only, controlled).
 *
 * This is the missing edge of the loop the owner asked for: the system can
 * already propose a strategy, run it on paper and evaluate the result, but
 * nothing turned that evaluation back into parameters. `lcx-strategy-iteration-plan.ts`
 * only *plans*; this file *acts*, and it acts on a pipeline rather than on one
 * hand-tuned experiment:
 *
 *   measure -> diagnose -> (cooldown/cap check) -> declare -> activate -> retire old -> ledger
 *
 * Hard boundaries (these are not tunable by this pipeline):
 * - Only `selection` and `riskBudget` change. form, formVersion, emits,
 *   schedule, lookbackMonths and instruments are copied byte-for-byte from the
 *   current rule, so the form gate and every execution gate stay untouched.
 * - Paper venue only. No live authority is created or consumed here.
 * - Default is dry-run. `--apply` is required to write.
 * - Cooldown + hard cap stop the loop from thrashing parameters on noise.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-strategy-iteration.ts [--json]
 *        [--apply] [--directory <state/finance>] [--cooldown-days N] [--max-iterations N]
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateCandidateForActivation } from "../../src/agents/finance-backtest-lab.js";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";
import { activateImplementedFinanceStrategyRule } from "../../src/agents/finance-strategy-implementation.js";
import {
  declareFinanceStrategyRule,
  readFinanceStrategyRuleLedger,
  retireFinanceStrategyRule,
  type FinanceStrategyRule,
} from "../../src/agents/finance-strategy-rule-ledger.js";
import { evaluateMoomooPaperEconomics, type Economics } from "./lcx-moomoo-paper-economics.ts";
import {
  planStrategyIteration,
  type StrategyIterationPlan,
} from "./lcx-strategy-iteration-plan.ts";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

/** The only rule family this pipeline is allowed to evolve. */
export const ITERATION_RULE_PREFIX = "trend_risk_normalised";
export const ITERATION_LEDGER_FILENAME = "strategy-iterations.jsonl";

/** Guard rails that keep auto-iteration from thrashing on noise. */
export const PIPELINE_LIMITS = Object.freeze({
  /**
   * Minimum calendar days between two applied changes. Calendar days, not
   * sessions: a weekend must not count as "time to change parameters", and a
   * session count would need a trading calendar this file does not own.
   */
  cooldownDays: 7,
  /** Hard stop after this many applied changes; a human must review. */
  maxIterations: 10,
});

/**
 * When a change counts as a regression and must be moved back.
 *
 * Without these bounds the pipeline can only move forward: it would keep
 * re-tuning a strategy that is getting worse, because "diagnose" always finds
 * something to change. Rollback is the difference between iterating and drifting.
 */
export const REGRESSION_BOUNDS = Object.freeze({
  /** Return falling by more than this (percentage points) is a regression. */
  returnDropPct: 2,
  /** Drawdown rising by more than this (percentage points) is a regression. */
  drawdownRisePct: 10,
});

export type IterationAction =
  | "dry_run"
  | "no_change"
  | "skipped_cooldown"
  | "skipped_cap"
  | "insufficient_data"
  | "declared_and_activated"
  /** The previous change made things worse; parameters were moved back. */
  | "rolled_back"
  /** Regression detected but the change is not applied (dry run). */
  | "would_roll_back"
  /** Fresh backtest measured the successor as a loser; no parameter change was made. */
  | "backtest_refused";

type CurrentParams = { topN: number | null; volTarget: number | null };

type IterationLedgerEntry = {
  schemaVersion: "lcx_strategy_iteration_v1";
  at: string;
  action: IterationAction;
  fromRuleId: string | null;
  toRuleId: string | null;
  current: CurrentParams;
  planned: { topN: number; volTarget: number } | null;
  diagnosis: string;
  rationale: string;
  evidence: StrategyIterationPlan["evidence"];
  /**
   * The measurements that existed *before* this change. The next run compares
   * against them to decide whether the change helped or hurt — without this a
   * pipeline can only ever move forward, never back.
   */
  beforeMetrics: { returnPct: number | null; drawdownPct: number | null };
  applied: boolean;
};

export type StrategyIterationResult = {
  schemaVersion: "lcx_strategy_iteration_v1";
  at: string;
  boundary: "paper_only_controlled_auto_iteration";
  action: IterationAction;
  fromRuleId: string | null;
  toRuleId: string | null;
  current: CurrentParams;
  planned: { topN: number; volTarget: number } | null;
  diagnosis: string;
  rationale: string;
  evidence: StrategyIterationPlan["evidence"];
  appliedIterations: number;
  applied: boolean;
  notes: string[];
  liveTouched: false;
};

function readParams(rule: FinanceStrategyRule | undefined): CurrentParams {
  if (!rule) {
    return { topN: null, volTarget: null };
  }
  const frozen = (rule.body as { frozenRule?: Record<string, unknown> } | undefined)?.frozenRule;
  const selection = frozen?.selection as { topN?: unknown } | undefined;
  const risk = frozen?.riskBudget as { annualisedVolTarget?: unknown } | undefined;
  const topN = typeof selection?.topN === "number" ? selection.topN : null;
  const volTarget = typeof risk?.annualisedVolTarget === "number" ? risk.annualisedVolTarget : null;
  return { topN, volTarget };
}

/** Active daily-trend rules are the only ones the daily executor binds. */
function activeDailyTrendRules(rules: readonly FinanceStrategyRule[]): FinanceStrategyRule[] {
  return rules.filter(
    (rule) =>
      rule.state === "active" &&
      rule.schedule.kind === "monthly" &&
      rule.emits === "target_weights" &&
      rule.ruleId.startsWith(ITERATION_RULE_PREFIX),
  );
}

async function readAppliedIterations(directory: string): Promise<number> {
  const filename = path.join(directory, ITERATION_LEDGER_FILENAME);
  try {
    const text = await fs.readFile(filename, "utf8");
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as { applied?: boolean };
        } catch {
          return { applied: false };
        }
      })
      .filter((entry) => entry.applied === true).length;
  } catch {
    return 0;
  }
}

/**
 * Most recent applied change, with the measurements it started from.
 *
 * This is what makes rollback possible: the next run compares today's numbers
 * against `beforeMetrics` to decide whether the change helped or hurt.
 */
async function readLastAppliedEntry(directory: string): Promise<IterationLedgerEntry | null> {
  const filename = path.join(directory, ITERATION_LEDGER_FILENAME);
  try {
    const text = await fs.readFile(filename, "utf8");
    const applied = text
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as IterationLedgerEntry;
        } catch {
          return null;
        }
      })
      .filter((entry): entry is IterationLedgerEntry => entry !== null && entry.applied);
    return applied.at(-1) ?? null;
  } catch {
    return null;
  }
}

async function lastAppliedAt(directory: string): Promise<string | null> {
  const filename = path.join(directory, ITERATION_LEDGER_FILENAME);
  try {
    const text = await fs.readFile(filename, "utf8");
    const applied = text
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as { applied?: boolean; at?: string };
        } catch {
          return { applied: false };
        }
      })
      .filter((entry) => entry.applied === true && typeof entry.at === "string");
    return applied.at(-1)?.at ?? null;
  } catch {
    return null;
  }
}

/**
 * Copy the current rule and change ONLY selection/riskBudget.
 *
 * Every other field is carried through untouched, except two declaration-time
 * narrative fields that embed the predecessor's concrete parameter values:
 * `displayName` and `frozenRule.concentrationNote`. Copying them verbatim into a
 * successor whose parameters differ makes the rule body contradict itself — the
 * 2026-12-15 quality review flagged `riskBudget.annualisedVolTarget=0.26`
 * against a copied note that still said "年化波动率预算 18%" and failed the
 * whole quality gate. Narrative that names parameter values is not carried
 * over; the successor's own provenance notes record the derivation instead.
 *
 * If a future edit starts rewriting form or schedule here, the pipeline has
 * silently gained authority it was never granted — that is the failure mode
 * this function's shape prevents by construction.
 */
function buildSuccessorDeclaration(
  current: FinanceStrategyRule,
  planned: { topN: number; volTarget: number },
  observedAt: string,
): Record<string, unknown> {
  const frozen = (current.body as { frozenRule?: Record<string, unknown> }).frozenRule ?? {};
  const frozenRest = { ...frozen };
  delete frozenRest.concentrationNote;
  const suffix = `top${planned.topN}_vol${Math.round(planned.volTarget * 100)}`;
  const baseId = current.ruleId.replace(/_top\d+_vol\d+$/u, "");
  const ruleId = `${baseId}_${suffix}`;
  return {
    kind: "declared",
    ruleId,
    form: current.form,
    // formVersion is `string | null` on the ledger type; the declaration schema
    // accepts a string or nothing, never null. displayName is intentionally not
    // carried over: it may embed the predecessor's parameter values.
    ...(typeof current.formVersion === "string" ? { formVersion: current.formVersion } : {}),
    instruments: [...current.instruments],
    emits: current.emits,
    schedule: { ...current.schedule },
    body: {
      ...current.body,
      frozenRule: {
        ...frozenRest,
        selection: {
          mode: "top_n_by_trailing_return",
          topN: planned.topN,
          absoluteFilter: true,
        },
        riskBudget: {
          mode: "volatility_target",
          annualisedVolTarget: planned.volTarget,
          maxExposure: 1,
        },
      },
    },
    provenance: {
      origin: "lcx-strategy-iteration pipeline",
      notes: `Derived from ${current.ruleId} by the automatic iteration pipeline; only selection/riskBudget changed.`,
    },
    observedAt,
  };
}

/** Backtest gate result. `ok:false` carries the reason the parameter change was refused. */
export type CandidateValidation = Readonly<{ ok: boolean; reason?: string }>;

export async function runStrategyIteration(options: {
  directory: string;
  apply?: boolean;
  now?: Date;
  cooldownDays?: number;
  maxIterations?: number;
  economics?: Economics;
  /**
   * Injectable backtest gate. Production uses the real full-history validation; tests
   * inject a controlled verdict so the gate's accept/refuse branches are deterministic
   * without needing a populated bar ledger.
   */
  validateCandidate?: (params: {
    ruleId: string;
    candidateId: string;
    topN: number;
    volTarget: number;
    at: string;
  }) => Promise<CandidateValidation>;
}): Promise<StrategyIterationResult> {
  const at = (options.now ?? new Date()).toISOString();
  const notes: string[] = [];
  const read = await readFinanceStrategyRuleLedger(options.directory);
  const currentRules = activeDailyTrendRules(read.ledger.rules);
  const currentRule = currentRules[0];
  const current = readParams(currentRule);

  // Judge the current parameters on the current parameters' own results.
  //
  // The cut is the rule's own declared activation instant (`activeObservedAt`),
  // not a wall-clock write time: the ledger type documents that only the
  // observed clocks are replay-safe. If the rule went live five minutes ago,
  // there is no evidence about it yet, and the correct action is "do nothing"
  // rather than "re-tune it using the previous rule's history".
  const ruleActiveAt = currentRule?.activeObservedAt ?? currentRule?.startObservedAt ?? null;
  const lastAt = await lastAppliedAt(options.directory);
  const economics =
    options.economics ??
    evaluateMoomooPaperEconomics({
      directory: options.directory,
      ...(ruleActiveAt === null ? {} : { since: ruleActiveAt }),
    });
  const plan = planStrategyIteration({
    economics,
    ...(current.topN === null ? {} : { currentTopN: current.topN }),
    ...(current.volTarget === null ? {} : { currentVolTarget: current.volTarget }),
  });

  const base = {
    schemaVersion: "lcx_strategy_iteration_v1" as const,
    at,
    boundary: "paper_only_controlled_auto_iteration" as const,
    fromRuleId: currentRule?.ruleId ?? null,
    current,
    diagnosis: plan.diagnosis,
    rationale: plan.rationale,
    evidence: plan.evidence,
    liveTouched: false as const,
  };

  if (plan.next === null) {
    // "Nothing planned" has two very different causes: no evidence at all, and
    // evidence that says "hold" (working, with no current parameters to keep).
    // Reporting the second as insufficient_data would make a healthy strategy
    // look unmeasured — and would hide it from every consumer of this action.
    const noEvidence = plan.diagnosis === "insufficient_data";
    return {
      ...base,
      action: noEvidence ? "insufficient_data" : "no_change",
      toRuleId: noEvidence ? null : (currentRule?.ruleId ?? null),
      planned: null,
      appliedIterations: await readAppliedIterations(options.directory),
      applied: false,
      notes: [
        noEvidence ? "no evidence to iterate on" : "diagnosis says hold; no parameters to change",
      ],
    };
  }

  const planned = {
    topN: plan.next.selection.topN,
    volTarget: plan.next.riskBudget.annualisedVolTarget,
  };

  // Regression check: did the last change make things worse? If so, move back
  // before planning another move forward. A pipeline that only ever moves
  // forward drifts; rollback is what makes iteration safe.
  const lastEntry = await readLastAppliedEntry(options.directory);
  if (
    lastEntry !== null &&
    lastEntry.beforeMetrics.returnPct !== null &&
    economics.equity.totalReturnPct !== null &&
    economics.trades.fills > 0 &&
    lastEntry.current.topN !== null &&
    lastEntry.current.volTarget !== null
  ) {
    const returnDrop = lastEntry.beforeMetrics.returnPct - economics.equity.totalReturnPct;
    const drawdownRise =
      (economics.equity.maxDrawdownPct ?? 0) - (lastEntry.beforeMetrics.drawdownPct ?? 0);
    const regressed =
      returnDrop > REGRESSION_BOUNDS.returnDropPct ||
      drawdownRise > REGRESSION_BOUNDS.drawdownRisePct;

    if (regressed && currentRule !== undefined) {
      const rollbackParams = {
        topN: lastEntry.current.topN,
        volTarget: lastEntry.current.volTarget,
      };
      if (!options.apply) {
        return {
          ...base,
          action: "would_roll_back",
          toRuleId: null,
          planned: rollbackParams,
          appliedIterations: await readAppliedIterations(options.directory),
          applied: false,
          notes: [
            `regression: return ${returnDrop.toFixed(2)}pp drop, drawdown ${drawdownRise.toFixed(2)}pp rise; pass --apply to roll back`,
          ],
        };
      }
      const declaration = buildSuccessorDeclaration(currentRule, rollbackParams, at);
      await declareFinanceStrategyRule(options.directory, declaration);
      const successorId = String(declaration.ruleId);
      await activateImplementedFinanceStrategyRule(options.directory, {
        kind: "activated",
        ruleId: successorId,
        reason: `automatic rollback: return dropped ${returnDrop.toFixed(2)}pp / drawdown rose ${drawdownRise.toFixed(2)}pp since ${lastEntry.fromRuleId}`,
        observedAt: at,
      });
      await retireFinanceStrategyRule(options.directory, {
        kind: "retired",
        ruleId: currentRule.ruleId,
        reason: `superseded by rollback ${successorId}`,
        observedAt: at,
      });
      const entry: IterationLedgerEntry = {
        schemaVersion: "lcx_strategy_iteration_v1",
        at,
        action: "rolled_back",
        fromRuleId: currentRule.ruleId,
        toRuleId: successorId,
        current,
        planned: rollbackParams,
        diagnosis: plan.diagnosis,
        rationale: `rollback: return dropped ${returnDrop.toFixed(2)}pp, drawdown rose ${drawdownRise.toFixed(2)}pp`,
        evidence: plan.evidence,
        beforeMetrics: {
          returnPct: economics.equity.totalReturnPct,
          drawdownPct: economics.equity.maxDrawdownPct,
        },
        applied: true,
      };
      await fs.mkdir(options.directory, { recursive: true });
      await fs.appendFile(
        path.join(options.directory, ITERATION_LEDGER_FILENAME),
        `${JSON.stringify(entry)}\n`,
        "utf8",
      );
      return {
        ...base,
        action: "rolled_back",
        toRuleId: successorId,
        planned: rollbackParams,
        appliedIterations: await readAppliedIterations(options.directory),
        applied: true,
        notes: [`rolled back to topN=${rollbackParams.topN}, vol=${rollbackParams.volTarget}`],
      };
    }
  }

  // Already at the planned parameters: changing nothing is the correct action,
  // and re-declaring the same numbers every night would only pollute the ledger.
  if (current.topN === planned.topN && current.volTarget === planned.volTarget) {
    return {
      ...base,
      action: "no_change",
      toRuleId: currentRule?.ruleId ?? null,
      planned,
      appliedIterations: await readAppliedIterations(options.directory),
      applied: false,
      notes: ["already at planned parameters"],
    };
  }

  const appliedCount = await readAppliedIterations(options.directory);
  if (appliedCount >= (options.maxIterations ?? PIPELINE_LIMITS.maxIterations)) {
    return {
      ...base,
      action: "skipped_cap",
      toRuleId: null,
      planned,
      appliedIterations: appliedCount,
      applied: false,
      notes: [
        `iteration cap ${options.maxIterations ?? PIPELINE_LIMITS.maxIterations} reached; human review required`,
      ],
    };
  }

  const cooldownDays = options.cooldownDays ?? PIPELINE_LIMITS.cooldownDays;
  if (lastAt !== null && appliedCount > 0) {
    const elapsedDays = (Date.parse(at) - Date.parse(lastAt)) / 86_400_000;
    if (Number.isFinite(elapsedDays) && elapsedDays < cooldownDays) {
      return {
        ...base,
        action: "skipped_cooldown",
        toRuleId: null,
        planned,
        appliedIterations: appliedCount,
        applied: false,
        notes: [
          `cooldown: ${cooldownDays} days required, ${elapsedDays.toFixed(1)} elapsed since ${lastAt}`,
        ],
      };
    }
  }

  if (!options.apply) {
    return {
      ...base,
      action: "dry_run",
      toRuleId: null,
      planned,
      appliedIterations: appliedCount,
      applied: false,
      notes: ["dry-run: pass --apply to declare and activate"],
    };
  }

  if (!currentRule) {
    return {
      ...base,
      action: "insufficient_data",
      toRuleId: null,
      planned,
      appliedIterations: appliedCount,
      applied: false,
      notes: ["no active daily-trend rule to iterate from"],
    };
  }

  // BACKTEST GATE: before declaring a new parameter set, validate it against the
  // benchmark on the full local history and persist the ruleId-tagged record. The
  // activation call below already reads that record and refuses a measured loser;
  // running the validation here is what makes this path always carry evidence
  // (the old iteration never produced a backtest record for its successors).
  // A backtest infrastructure failure is NOT silently treated as a pass — that
  // would recreate the exact "switch with no evidence" hole. It refuses the change.
  let validationIssue: string | undefined;
  try {
    const successorRuleId = String(buildSuccessorDeclaration(currentRule, planned, at).ruleId);
    const candidateId = successorRuleId.slice(successorRuleId.lastIndexOf("_") + 1);
    const validate =
      options.validateCandidate ??
      (async (params: {
        ruleId: string;
        candidateId: string;
        topN: number;
        volTarget: number;
        at: string;
      }): Promise<CandidateValidation> => {
        const validation = await validateCandidateForActivation({
          directory: options.directory,
          ruleId: params.ruleId,
          candidateId: params.candidateId,
          topN: params.topN,
          volTarget: params.volTarget,
          now: () => new Date(params.at),
        });
        const ruleTrial = validation.record.trials.find(
          (trial) => trial.trialId === params.candidateId,
        );
        const benchmark = validation.record.trials.find(
          (trial) => trial.trialId === "spy_buy_and_hold",
        );
        if (!ruleTrial || !benchmark) {
          return { ok: false, reason: "backtest record missing its rule or benchmark trial" };
        }
        if (!(ruleTrial.metric.cagr > 0)) {
          return {
            ok: false,
            reason: `non-positive CAGR ${(ruleTrial.metric.cagr * 100).toFixed(2)}%`,
          };
        }
        if (!(ruleTrial.metric.sharpe > benchmark.metric.sharpe)) {
          return {
            ok: false,
            reason: `Sharpe ${ruleTrial.metric.sharpe.toFixed(3)} does not beat benchmark ${benchmark.metric.sharpe.toFixed(3)}`,
          };
        }
        if (validation.record.verdict?.selectionLikelyNoise === true) {
          return { ok: false, reason: "winner selection likely noise (PBO >= 0.5)" };
        }
        return { ok: true };
      });
    const verdict = await validate({
      ruleId: successorRuleId,
      candidateId,
      topN: planned.topN,
      volTarget: planned.volTarget,
      at,
    });
    if (!verdict.ok) {
      validationIssue = verdict.reason ?? "backtest gate refused without a reason";
    }
  } catch (error) {
    validationIssue = `backtest validation unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (validationIssue !== undefined) {
    return {
      ...base,
      action: "backtest_refused",
      toRuleId: null,
      planned,
      appliedIterations: await readAppliedIterations(options.directory),
      applied: false,
      notes: [`backtest gate refused the parameter change: ${validationIssue}`],
    };
  }

  // declare -> activate -> retire, in that order: the executor requires exactly
  // one active daily-trend rule, so the successor must be live before the
  // predecessor is retired.
  const declaration = buildSuccessorDeclaration(currentRule, planned, at);
  await declareFinanceStrategyRule(options.directory, declaration);
  const successorId = String(declaration.ruleId);
  await activateImplementedFinanceStrategyRule(options.directory, {
    kind: "activated",
    ruleId: successorId,
    reason: `automatic paper iteration: ${plan.diagnosis} -> topN=${planned.topN}, vol=${planned.volTarget}`,
    observedAt: at,
  });
  await retireFinanceStrategyRule(options.directory, {
    kind: "retired",
    ruleId: currentRule.ruleId,
    reason: `superseded by ${successorId} via automatic paper iteration`,
    observedAt: at,
  });

  const entry: IterationLedgerEntry = {
    schemaVersion: "lcx_strategy_iteration_v1",
    at,
    action: "declared_and_activated",
    fromRuleId: currentRule.ruleId,
    toRuleId: successorId,
    current,
    planned,
    diagnosis: plan.diagnosis,
    rationale: plan.rationale,
    evidence: plan.evidence,
    // Snapshot the numbers this change starts from, so the next run can tell
    // whether the change helped or hurt and roll it back if needed.
    beforeMetrics: {
      returnPct: economics.equity.totalReturnPct,
      drawdownPct: economics.equity.maxDrawdownPct,
    },
    applied: true,
  };
  await fs.mkdir(options.directory, { recursive: true });
  await fs.appendFile(
    path.join(options.directory, ITERATION_LEDGER_FILENAME),
    `${JSON.stringify(entry)}\n`,
    "utf8",
  );

  notes.push(`declared ${successorId}, activated it, retired ${currentRule.ruleId}`);
  return {
    ...base,
    action: "declared_and_activated",
    toRuleId: successorId,
    planned,
    appliedIterations: appliedCount + 1,
    applied: true,
    notes,
  };
}

type CliOptions = {
  json: boolean;
  apply: boolean;
  directory?: string;
  cooldownDays?: number;
  maxIterations?: number;
};

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = { json: false, apply: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--apply") {
      options.apply = true;
    } else if (arg === "--directory") {
      options.directory = args[++index];
    } else if (arg === "--cooldown-days") {
      const value = Number(args[++index]);
      if (Number.isSafeInteger(value) && value >= 0) {
        options.cooldownDays = value;
      }
    } else if (arg === "--max-iterations") {
      const value = Number(args[++index]);
      if (Number.isSafeInteger(value) && value > 0) {
        options.maxIterations = value;
      }
    } else if (arg === "--help" || arg === "-h") {
      throw new Error(
        [
          "Usage: node --import tsx scripts/operator/lcx-strategy-iteration.ts [--json] [--apply]",
          "       [--directory <state/finance>] [--cooldown-days N] [--max-iterations N]",
          "",
          "Paper-only controlled strategy self-iteration.",
          "Changes only selection/riskBudget; never form, venue, or execution gates.",
          "Dry-run unless --apply.",
        ].join("\n"),
      );
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function render(result: StrategyIterationResult): string {
  const lines = [
    `action: ${result.action}`,
    `rule: ${result.fromRuleId ?? "?"} -> ${result.toRuleId ?? "(unchanged)"}`,
    `current: topN=${result.current.topN ?? "?"}, vol=${result.current.volTarget ?? "?"}`,
    `planned: ${result.planned ? `topN=${result.planned.topN}, vol=${result.planned.volTarget}` : "(none)"}`,
    `diagnosis: ${result.diagnosis}`,
    `rationale: ${result.rationale}`,
    `applied iterations: ${result.appliedIterations}`,
  ];
  for (const note of result.notes) {
    lines.push(`  note: ${note}`);
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const directory = options.directory?.trim() || resolveFinanceStateDir().directory;
  const result = await runStrategyIteration({
    directory,
    apply: options.apply,
    ...(options.cooldownDays === undefined ? {} : { cooldownDays: options.cooldownDays }),
    ...(options.maxIterations === undefined ? {} : { maxIterations: options.maxIterations }),
  });
  process.stdout.write(
    options.json ? `${JSON.stringify(result, null, 2)}\n` : `${render(result)}\n`,
  );
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  await main();
}

export { SCRIPT_DIR };
