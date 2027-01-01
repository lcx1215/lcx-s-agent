import {
  financeBacktestActivationIssue,
  readLatestFinanceBacktestRecordForRule,
} from "./finance-backtest-engine.js";
import {
  validateFinanceDailyStrategyDeclaration,
  validateFinanceRelationFollowDeclaration,
} from "./finance-daily-strategy.js";
import {
  FINANCE_INTRADAY_RULE_FORMS,
  validateFinanceIntradayRuleDeclaration,
} from "./finance-intraday-paper.js";
import {
  activateFinanceStrategyRule,
  readFinanceStrategyRuleLedger,
  type FinanceStrategyRule,
} from "./finance-strategy-rule-ledger.js";

/** Dispatch by implemented form, never by a frozen list of strategy identities. */
export function validateFinanceStrategyImplementation(rule: FinanceStrategyRule) {
  if (FINANCE_INTRADAY_RULE_FORMS.some((form) => form === rule.form)) {
    return {
      owner: "finance-intraday-paper",
      contract: validateFinanceIntradayRuleDeclaration(rule),
      boundary: "native_contract_validation_not_replay_profitability_or_order_authority",
    };
  }
  if (rule.form === "cross_asset_trend") {
    return {
      owner: "finance-daily-strategy",
      contract: validateFinanceDailyStrategyDeclaration(rule),
      boundary: "native_contract_validation_not_replay_profitability_or_order_authority",
    };
  }
  if (rule.form === "relation_lead_lag_follow") {
    return {
      owner: "finance-daily-strategy",
      contract: validateFinanceRelationFollowDeclaration(rule),
      boundary: "native_contract_validation_not_replay_profitability_or_order_authority",
    };
  }
  throw new Error(
    `strategy ${rule.ruleId}: implementation missing for ${rule.form}/${rule.formVersion}; implement and validate its native execution owner before activation; no fallback to another method`,
  );
}

/** Original operator activation: validate the actual declaration, then append the existing event. */
export async function activateImplementedFinanceStrategyRule(
  directory: string,
  input: unknown,
  options: {
    /**
     * Required to activate a rule whose latest tagged backtest record shows a measured loser
     * (non-positive CAGR, or a multiple-testing verdict saying the apparent edge is noise).
     * A rule with NO backtest record on file is never blocked by this option being absent —
     * see financeBacktestActivationIssue's doc comment for exactly what counts as a loser.
     * This is deliberately a free-text reason, not a boolean: a silent bypass flag would
     * recreate the exact hole this gate exists to close.
     */
    backtestOverrideReason?: string;
  } = {},
) {
  if (
    !input ||
    typeof input !== "object" ||
    !("ruleId" in input) ||
    typeof input.ruleId !== "string"
  ) {
    throw new Error("activation requires a declared rule identity");
  }
  const read = await readFinanceStrategyRuleLedger(directory);
  const rule = read.ledger.rules.find((item) => item.ruleId === input.ruleId);
  if (!rule || rule.state === "retired") {
    throw new Error("activation requires an existing non-retired declaration");
  }
  validateFinanceStrategyImplementation(rule);
  const record = await readLatestFinanceBacktestRecordForRule(directory, rule.ruleId);
  if (record) {
    const issue = financeBacktestActivationIssue(record);
    if (issue && !options.backtestOverrideReason?.trim()) {
      throw new Error(
        `activation refused: ${issue}; this rule has a measured losing/unestablished backtest ` +
          `on file. Pass backtestOverrideReason to activate anyway, or declare a changed rule ` +
          `that a fresh backtest supports.`,
      );
    }
  }
  return activateFinanceStrategyRule(directory, input);
}
