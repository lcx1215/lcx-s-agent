/**
 * Paper -> live promotion gate (the missing evidence contract).
 *
 * `finance-paper-promotion.ts` documented the net-trade promotion as
 * "unavailable": `readFinancePaperPromotions` returned `[]` and
 * `latestFinancePaperPromotion` returned `null`, so the live venue's only
 * requirement was the environment arm switch. This operator supplies the
 * evidence side of that contract:
 *
 *   measure the paper track -> check the published thresholds -> record a promotion
 *
 * Only a recorded promotion lets `finance-execution-adapter.ts` admit a live
 * venue. A paper track that has not earned money after costs simply produces
 * nothing here, and live stays closed.
 *
 * Boundaries:
 * - Read-only unless `--apply`; it never places, arms, or changes a rule.
 * - Idempotent: an existing promotion for the same venue is not duplicated.
 * - `unknown` evidence (null return/drawdown) is never promoted. "Cannot tell"
 *   must not become "qualified".
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-finance-promote-paper.ts [--json]
 *        [--apply] [--directory <state/finance>] [--venue moomoo:paper]
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendFinancePaperEconomicsPromotion,
  readFinancePaperEconomicsPromotions,
} from "../../src/agents/finance-paper-promotion.js";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";
import { evaluateMoomooPaperEconomics, type Economics } from "./lcx-moomoo-paper-economics.ts";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

export type PromotionAction =
  | "dry_run"
  | "already_promoted"
  | "not_qualified"
  | "insufficient_evidence"
  | "promoted";

export type PromotionResult = {
  schemaVersion: "lcx_finance_paper_promotion_run_v1";
  at: string;
  boundary: "paper_economics_promotion_gate";
  venue: string;
  action: PromotionAction;
  verdict: string;
  evidence: {
    sessions: number;
    fills: number;
    totalReturnPct: number | null;
    maxDrawdownPct: number | null;
  };
  checks: Array<{ name: string; ok: boolean; detail: string }>;
  promotionId: string | null;
  applied: boolean;
  liveTouched: false;
};

export async function runPaperPromotion(options: {
  directory: string;
  apply?: boolean;
  now?: Date;
  venue?: string;
  economics?: Economics;
}): Promise<PromotionResult> {
  const at = (options.now ?? new Date()).toISOString();
  const venue = options.venue ?? "moomoo:paper";
  const economics =
    options.economics ?? evaluateMoomooPaperEconomics({ directory: options.directory, venue });
  const evidence = {
    sessions: economics.window.sessions,
    fills: economics.trades.fills,
    totalReturnPct: economics.equity.totalReturnPct,
    maxDrawdownPct: economics.equity.maxDrawdownPct,
  };
  const base = {
    schemaVersion: "lcx_finance_paper_promotion_run_v1" as const,
    at,
    boundary: "paper_economics_promotion_gate" as const,
    venue,
    verdict: economics.promotionReadiness.verdict,
    evidence,
    checks: economics.promotionReadiness.checks,
    liveTouched: false as const,
  };

  // "Cannot tell" must never read as "qualified": a null return or drawdown
  // means the window has not been measured, not that it broke even.
  if (evidence.totalReturnPct === null || evidence.maxDrawdownPct === null) {
    return {
      ...base,
      action: "insufficient_evidence",
      promotionId: null,
      applied: false,
    };
  }

  const existing = readFinancePaperEconomicsPromotions(options.directory).some(
    (promotion) => promotion.venue === venue,
  );
  if (existing) {
    return { ...base, action: "already_promoted", promotionId: null, applied: false };
  }

  if (economics.promotionReadiness.verdict !== "ready") {
    return { ...base, action: "not_qualified", promotionId: null, applied: false };
  }

  if (!options.apply) {
    return { ...base, action: "dry_run", promotionId: null, applied: false };
  }

  const promotionId = `paper-economics:${venue}:${at}`;
  await appendFinancePaperEconomicsPromotion(options.directory, {
    promotionId,
    at,
    venue,
    evidence: {
      sessions: evidence.sessions,
      fills: evidence.fills,
      totalReturnPct: evidence.totalReturnPct,
      maxDrawdownPct: evidence.maxDrawdownPct,
    },
    thresholds: {
      minFills: economics.thresholds.minFills,
      minSessions: economics.thresholds.minSessions,
      minNetReturnPct: economics.thresholds.minNetReturnPct,
      maxDrawdownPct: economics.thresholds.maxDrawdownPct,
    },
    executionEligible: true,
    basis: `paper economics: ${evidence.fills} fills over ${evidence.sessions} sessions, return ${evidence.totalReturnPct.toFixed(4)}%, max drawdown ${evidence.maxDrawdownPct.toFixed(2)}%`,
  });

  return { ...base, action: "promoted", promotionId, applied: true };
}

type CliOptions = { json: boolean; apply: boolean; directory?: string; venue?: string };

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
    } else if (arg === "--venue") {
      options.venue = args[++index];
    } else if (arg === "--help" || arg === "-h") {
      throw new Error(
        [
          "Usage: node --import tsx scripts/operator/lcx-finance-promote-paper.ts [--json] [--apply]",
          "       [--directory <state/finance>] [--venue moomoo:paper]",
          "",
          "Records a paper->live economics promotion when the paper track qualifies.",
          "Never arms live, places an order, or changes a strategy rule.",
        ].join("\n"),
      );
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function render(result: PromotionResult): string {
  const lines = [
    `venue: ${result.venue}`,
    `action: ${result.action}`,
    `verdict: ${result.verdict}`,
    `evidence: ${result.evidence.fills} fills / ${result.evidence.sessions} sessions`,
    `return: ${result.evidence.totalReturnPct ?? "?"}%  drawdown: ${result.evidence.maxDrawdownPct ?? "?"}%`,
  ];
  for (const check of result.checks) {
    lines.push(`  [${check.ok ? "ok  " : "FAIL"}] ${check.name}: ${check.detail}`);
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const directory = options.directory?.trim() || resolveFinanceStateDir().directory;
  const result = await runPaperPromotion({
    directory,
    apply: options.apply,
    ...(options.venue === undefined ? {} : { venue: options.venue }),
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
