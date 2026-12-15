/**
 * Deterministic strategy iteration planner (read-only).
 *
 * The system already has every part of a self-iteration loop except the last
 * one: it can propose a strategy, run it on paper, and evaluate the result —
 * but nothing turns that evaluation back into strategy parameters. This file
 * is that missing edge, in its safest possible form: it *plans* the next
 * parameter set from real evidence and prints it. It does not declare, does
 * not activate, does not touch execution.
 *
 * Why deterministic and not model-driven: the model path is blocked by an
 * unpaid provider. A rule-based planner can still close the loop on real
 * evidence today, and later the same plan can be handed to a model as a
 * proposal rather than replacing it.
 *
 * The two knobs are the existing, already-validated declaration fields:
 *   selection  -> top_n_by_trailing_return / topN   (concentration)
 *   riskBudget -> volatility_target / annualisedVolTarget (exposure)
 * Both are optional in a rule; absent means "all positive-trend instruments at
 * inverse-vol weights", which is what produced the current 94-instrument,
 * 0.95%-drawdown book.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-strategy-iteration-plan.ts [--json]
 *        [--directory <state/finance>] [--current-topn N] [--current-vol V]
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";
import { evaluateMoomooPaperEconomics, type Economics } from "./lcx-moomoo-paper-economics.ts";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Bounds that keep a planned iteration inside sane, auditable territory. */
export const ITERATION_BOUNDS = Object.freeze({
  minTopN: 1,
  maxTopN: 20,
  minVolTarget: 0.08,
  maxVolTarget: 0.35,
  /** Below this drawdown with a non-positive return, the book is too timid. */
  timidDrawdownPct: 3,
  /** Above this drawdown, the book is taking too much risk. */
  aggressiveDrawdownPct: 20,
  /**
   * A parameter change is a decision made from past results; one or two sessions
   * cannot distinguish an edge from a single day's noise (G6). This is deliberately
   * far below the 20-session promotion threshold — iterating on Paper must stay
   * responsive — but it stops a lone lucky/unlucky session from re-tuning the book.
   * 2026-12-07 changed top1 vol18→vol26 on a single session; that is the case this
   * floor exists to prevent.
   */
  minSessions: 3,
});

export type IterationDiagnosis =
  | "too_conservative"
  | "too_aggressive"
  | "working"
  | "insufficient_data";

export type StrategyIterationPlan = {
  schemaVersion: "lcx_strategy_iteration_plan_v1";
  generatedAt: string;
  boundary: "read_only_iteration_plan_not_activation";
  venue: string;
  evidence: {
    sessions: number;
    fills: number;
    instrumentsTraded: number;
    totalReturnPct: number | null;
    maxDrawdownPct: number | null;
    verdict: string;
  };
  diagnosis: IterationDiagnosis;
  rationale: string;
  current: { topN: number | null; volTarget: number | null };
  next: {
    selection: { mode: "top_n_by_trailing_return"; topN: number; absoluteFilter: boolean };
    riskBudget: { mode: "volatility_target"; annualisedVolTarget: number; maxExposure: number };
  } | null;
  requiresActivation: true;
  notes: string[];
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Diagnose and plan the next parameter set from measured evidence.
 *
 * The rules are deliberately crude and readable: a human must be able to
 * predict what the planner will say before reading its output. A clever
 * planner nobody can audit is worse than a dumb one that can be checked.
 */
export function planStrategyIteration(input: {
  economics: Economics;
  currentTopN?: number | null;
  currentVolTarget?: number | null;
  now?: Date;
}): StrategyIterationPlan {
  const { economics } = input;
  const ret = economics.equity.totalReturnPct;
  const dd = economics.equity.maxDrawdownPct;
  const notes: string[] = [];

  const hasEvidence = economics.trades.fills > 0 && ret !== null && dd !== null;
  const enoughSessions = economics.window.sessions >= ITERATION_BOUNDS.minSessions;
  let diagnosis: IterationDiagnosis;
  let rationale: string;
  let nextTopN: number | null = null;
  let nextVol: number | null = null;

  if (!hasEvidence || !enoughSessions) {
    diagnosis = "insufficient_data";
    rationale = !hasEvidence
      ? "no fills or no equity series; nothing to iterate on yet"
      : `only ${economics.window.sessions} session(s) since activation; need ${ITERATION_BOUNDS.minSessions} before re-tuning on a single day's noise`;
    notes.push(
      `session floor ${ITERATION_BOUNDS.minSessions} keeps parameter changes from being driven by one lucky/unlucky session`,
    );
  } else if (dd < ITERATION_BOUNDS.timidDrawdownPct && ret <= 0) {
    // The book barely moved and still lost money. That is not a strategy that
    // needs tuning; it is a strategy that never took a position worth taking.
    diagnosis = "too_conservative";
    const base = input.currentTopN ?? Math.max(1, Math.round(economics.trades.instruments * 0.05));
    nextTopN = clamp(base, ITERATION_BOUNDS.minTopN, ITERATION_BOUNDS.maxTopN);
    nextVol = clamp(
      (input.currentVolTarget ?? 0.12) + 0.08,
      ITERATION_BOUNDS.minVolTarget,
      ITERATION_BOUNDS.maxVolTarget,
    );
    rationale = `drawdown ${round2(dd)}% < ${ITERATION_BOUNDS.timidDrawdownPct}% with return ${round2(ret)}%: the book never took meaningful risk, so concentrate and raise the vol budget`;
  } else if (dd > ITERATION_BOUNDS.aggressiveDrawdownPct) {
    diagnosis = "too_aggressive";
    const base = (input.currentTopN ?? 3) * 2;
    nextTopN = clamp(base, ITERATION_BOUNDS.minTopN, ITERATION_BOUNDS.maxTopN);
    nextVol = clamp(
      (input.currentVolTarget ?? 0.18) - 0.06,
      ITERATION_BOUNDS.minVolTarget,
      ITERATION_BOUNDS.maxVolTarget,
    );
    rationale = `drawdown ${round2(dd)}% > ${ITERATION_BOUNDS.aggressiveDrawdownPct}%: dilute the book and cut the vol budget`;
  } else if (ret > 0) {
    diagnosis = "working";
    nextTopN = input.currentTopN ?? null;
    nextVol = input.currentVolTarget ?? null;
    rationale = `return ${round2(ret)}% with drawdown ${round2(dd)}% inside bounds: keep the current parameters`;
    notes.push("no change planned; re-evaluate after the next settlement");
  } else {
    // Mid drawdown, non-positive return: not timid, not aggressive, still losing.
    // Hold exposure steady and gather more sessions rather than thrash.
    diagnosis = "working";
    nextTopN = input.currentTopN ?? null;
    nextVol = input.currentVolTarget ?? null;
    rationale = `return ${round2(ret)}% with drawdown ${round2(dd)}%: inside bounds but not profitable; hold parameters and collect more sessions`;
    notes.push(
      "thrashing parameters on a short losing streak is how a strategy gets curve-fit to noise",
    );
  }

  const next =
    nextTopN === null || nextVol === null
      ? null
      : {
          selection: {
            mode: "top_n_by_trailing_return" as const,
            topN: nextTopN,
            absoluteFilter: true,
          },
          riskBudget: {
            mode: "volatility_target" as const,
            annualisedVolTarget: round2(nextVol),
            maxExposure: 1,
          },
        };

  if (economics.trades.instruments > 20) {
    notes.push(
      `currently trading ${economics.trades.instruments} instruments; concentration is the lever this planner moves`,
    );
  }
  notes.push("planning only — declaring and activating remain separate, audited events");

  return {
    schemaVersion: "lcx_strategy_iteration_plan_v1",
    generatedAt: (input.now ?? new Date()).toISOString(),
    boundary: "read_only_iteration_plan_not_activation",
    venue: economics.venue,
    evidence: {
      sessions: economics.window.sessions,
      fills: economics.trades.fills,
      instrumentsTraded: economics.trades.instruments,
      totalReturnPct: ret,
      maxDrawdownPct: dd,
      verdict: economics.promotionReadiness.verdict,
    },
    diagnosis,
    rationale,
    current: {
      topN: input.currentTopN ?? null,
      volTarget: input.currentVolTarget ?? null,
    },
    next,
    requiresActivation: true,
    notes,
  };
}

type CliOptions = {
  json: boolean;
  directory?: string;
  currentTopN?: number;
  currentVol?: number;
};

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = { json: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--directory") {
      options.directory = args[++index];
    } else if (arg === "--current-topn") {
      const value = Number(args[++index]);
      if (Number.isSafeInteger(value) && value > 0) {
        options.currentTopN = value;
      }
    } else if (arg === "--current-vol") {
      const value = Number(args[++index]);
      if (Number.isFinite(value) && value > 0 && value <= 1) {
        options.currentVol = value;
      }
    } else if (arg === "--help" || arg === "-h") {
      throw new Error(
        [
          "Usage: node --import tsx scripts/operator/lcx-strategy-iteration-plan.ts [--json]",
          "       [--directory <state/finance>] [--current-topn N] [--current-vol V]",
          "",
          "Read-only deterministic strategy iteration planner.",
          "Plans the next selection/riskBudget from real paper evidence.",
          "Never declares, activates, or touches execution.",
        ].join("\n"),
      );
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function render(plan: StrategyIterationPlan): string {
  const lines = [
    `venue: ${plan.venue}`,
    `evidence: ${plan.evidence.fills} fills / ${plan.evidence.instrumentsTraded} instruments / ${plan.evidence.sessions} sessions`,
    `return: ${plan.evidence.totalReturnPct?.toFixed(4) ?? "?"}%  drawdown: ${plan.evidence.maxDrawdownPct?.toFixed(2) ?? "?"}%`,
    `diagnosis: ${plan.diagnosis}`,
    `rationale: ${plan.rationale}`,
    plan.next
      ? `next: topN=${plan.next.selection.topN}, vol=${plan.next.riskBudget.annualisedVolTarget}`
      : "next: (no change)",
  ];
  for (const note of plan.notes) {
    lines.push(`  note: ${note}`);
  }
  return lines.join("\n");
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const directory = options.directory?.trim() || resolveFinanceStateDir().directory;
  const economics = evaluateMoomooPaperEconomics({ directory });
  const plan = planStrategyIteration({
    economics,
    ...(options.currentTopN === undefined ? {} : { currentTopN: options.currentTopN }),
    ...(options.currentVol === undefined ? {} : { currentVolTarget: options.currentVol }),
  });
  process.stdout.write(options.json ? `${JSON.stringify(plan, null, 2)}\n` : `${render(plan)}\n`);
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main();
}

export { SCRIPT_DIR };
