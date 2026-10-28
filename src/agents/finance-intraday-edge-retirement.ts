import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readFinanceBrokerProfitFeedback } from "./finance-broker-profit-feedback.js";
import { financeEdgeCohortFromMethod, shouldBlockFinanceEntry } from "./finance-intraday-edge.js";
import {
  readFinanceStrategyRuleLedger,
  retireFinanceStrategyRule,
} from "./finance-strategy-rule-ledger.js";

export const FINANCE_EDGE_RETIREMENT_SCHEMA = "lcx_finance_edge_retirement_v1" as const;
export const FINANCE_EDGE_RETIREMENT_FILENAME = "intraday-edge-retirement.json" as const;
/** Consecutive nightly blocked evaluations before the loop retires a rule. */
export const FINANCE_EDGE_RETIREMENT_STREAK = 5;

const State = z
  .object({
    schemaVersion: z.literal(FINANCE_EDGE_RETIREMENT_SCHEMA),
    rules: z.record(
      z.string(),
      z
        .object({
          blockedStreak: z.number().int().nonnegative(),
          lastEvaluatedAt: z.string(),
          lastBlocked: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();
type State = z.infer<typeof State>;

export type EdgeRetirementRule = Readonly<{ ruleId: string; form: string; state: string }>;
export type EdgeRetirementFeedback = Awaited<ReturnType<typeof readFinanceBrokerProfitFeedback>>;

/** Pure streak step: a single non-blocked evaluation resets the count. */
export function nextEdgeRetirementStreak(input: {
  previous: number;
  blocked: boolean;
  retireAfter?: number;
}): Readonly<{ streak: number; retire: boolean }> {
  const retireAfter = input.retireAfter ?? FINANCE_EDGE_RETIREMENT_STREAK;
  if (!Number.isInteger(retireAfter) || retireAfter < 1) {
    throw new Error("invalid retirement streak");
  }
  const streak = input.blocked ? input.previous + 1 : 0;
  return Object.freeze({ streak, retire: streak >= retireAfter });
}

function statePath(directory: string): string {
  return path.join(directory, FINANCE_EDGE_RETIREMENT_FILENAME);
}

function readState(directory: string): State {
  const file = statePath(directory);
  if (!fs.existsSync(file)) {
    return { schemaVersion: FINANCE_EDGE_RETIREMENT_SCHEMA, rules: {} };
  }
  return State.parse(JSON.parse(fs.readFileSync(file, "utf8")));
}

function writeState(directory: string, state: State): void {
  const file = statePath(directory);
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2));
  fs.renameSync(temporary, file);
}

/**
 * The loop's action half: a rule whose measured cohort is negative even at its optimistic
 * bound for several consecutive nightly evaluations is retired automatically, with the
 * evidence written into the retirement record. One good evaluation resets the count, so a
 * noisy night cannot kill a rule.
 *
 * Boundaries: it only appends a retirement to the append-only ledger. It never places an
 * order, never touches policy/credentials/provider config, and never retires a rule
 * without a measured cohort.
 */
export async function runFinanceIntradayEdgeRetirement(params: {
  directory: string;
  asOf: string;
  retireAfter?: number;
  readActiveRules?: (directory: string) => Promise<readonly EdgeRetirementRule[]>;
  readFeedback?: (directory: string, asOf: string) => Promise<EdgeRetirementFeedback>;
  retire?: typeof retireFinanceStrategyRule;
}): Promise<
  Readonly<{ evaluated: number; retired: readonly string[]; skipped: readonly string[] }>
> {
  const readActiveRules =
    params.readActiveRules ??
    (async (directory: string) => {
      const ledger = await readFinanceStrategyRuleLedger(directory);
      return ledger.ledger.rules
        .filter((rule) => rule.state === "active" && rule.form.startsWith("intraday_"))
        .map((rule) => ({ ruleId: rule.ruleId, form: rule.form, state: rule.state }));
    });
  const readFeedback = params.readFeedback ?? readFinanceBrokerProfitFeedback;
  const retire = params.retire ?? retireFinanceStrategyRule;

  const rules = await readActiveRules(params.directory);
  if (rules.length === 0) {
    return Object.freeze({ evaluated: 0, retired: [], skipped: [] });
  }
  const feedback = await readFeedback(params.directory, params.asOf);
  if (feedback.status !== "present" || !Array.isArray(feedback.accounts)) {
    return Object.freeze({
      evaluated: rules.length,
      retired: [],
      skipped: rules.map((rule) => rule.ruleId),
    });
  }
  const methods = feedback.accounts.flatMap((account) =>
    "methodPerformance" in account ? account.methodPerformance.methods : [],
  );
  const state = readState(params.directory);
  const retired: string[] = [];
  const skipped: string[] = [];

  for (const rule of rules) {
    const method = methods.find((candidate) => candidate.ruleId === rule.ruleId);
    if (!method) {
      skipped.push(rule.ruleId);
      continue;
    }
    const verdict = shouldBlockFinanceEntry({ cohort: financeEdgeCohortFromMethod(method) });
    const step = nextEdgeRetirementStreak({
      previous: state.rules[rule.ruleId]?.blockedStreak ?? 0,
      blocked: verdict.blocked,
      ...(params.retireAfter === undefined ? {} : { retireAfter: params.retireAfter }),
    });
    state.rules[rule.ruleId] = {
      blockedStreak: step.streak,
      lastEvaluatedAt: params.asOf,
      lastBlocked: verdict.blocked,
    };
    if (!step.retire) {
      continue;
    }
    await retire(params.directory, {
      kind: "retired",
      ruleId: rule.ruleId,
      reason: `automatic edge retirement after ${step.streak} consecutive blocked evaluations: ${verdict.reason}`,
      observedAt: params.asOf,
    });
    state.rules[rule.ruleId] = {
      blockedStreak: 0,
      lastEvaluatedAt: params.asOf,
      lastBlocked: verdict.blocked,
    };
    retired.push(rule.ruleId);
  }

  writeState(params.directory, state);
  return Object.freeze({ evaluated: rules.length, retired, skipped });
}
