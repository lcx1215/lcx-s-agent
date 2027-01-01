import { parseFinanceRiskBudget, parseFinanceSelection } from "./finance-risk-budget.js";
import type { FinanceStrategyRule } from "./finance-strategy-rule-ledger.js";

export const FINANCE_DAILY_VOLATILITY_LOOKBACK_CLOSES = 253;

/**
 * Which universe the declaration authorises.
 *
 * - `declared` (default): the rule's own `instruments` list is binding. A deployment that trades
 *   anything else has no authority for those trades.
 * - `validated_system_selection`: the rule authorises the operator's validated universe snapshot.
 *   The snapshot is the system's own instrument choice, recorded with its selection receipt, so
 *   the choice is auditable instead of a silent override of the declaration.
 */
export type FinanceUniversePolicy =
  | Readonly<{ mode: "declared" }>
  | Readonly<{ mode: "validated_system_selection" }>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function parseFinanceUniversePolicy(value: unknown, ruleId: string): FinanceUniversePolicy {
  if (value === undefined) {
    return { mode: "declared" };
  }
  if (!isRecord(value)) {
    throw new Error(`strategy ${ruleId}: universePolicy must be an object`);
  }
  if (value.mode === "declared" || value.mode === "validated_system_selection") {
    return { mode: value.mode };
  }
  throw new Error(
    `strategy ${ruleId}: universePolicy.mode must be "declared" or "validated_system_selection"`,
  );
}

/** Read the policy straight from a rule record, without binding the rest of its declaration. */
export function readFinanceDailyUniversePolicy(
  rule: Pick<FinanceStrategyRule, "ruleId" | "body">,
): FinanceUniversePolicy {
  const frozen = rule.body?.frozenRule;
  return parseFinanceUniversePolicy(
    isRecord(frozen) ? frozen.universePolicy : undefined,
    rule.ruleId,
  );
}

export type FinanceRelationFollowDeclaration = Readonly<{
  form: "relation_lead_lag_follow";
  formVersion: "1";
  ruleId: string;
  leader: string;
  follower: string;
  lagSessions: number;
  instruments: readonly string[];
  universePolicy: FinanceUniversePolicy;
}>;

export type FinanceBoundDailyStrategy =
  | ReturnType<typeof validateFinanceDailyStrategyDeclaration>
  | FinanceRelationFollowDeclaration;

export function isFinanceRelationFollowDeclaration(
  declaration: FinanceBoundDailyStrategy,
): declaration is FinanceRelationFollowDeclaration {
  return declaration.form === "relation_lead_lag_follow";
}

/** Bind an active daily rule to its declared native executor (no substitution of methods). */
export function bindFinanceDailyRule(
  rules: readonly Pick<
    FinanceStrategyRule,
    "ruleId" | "state" | "form" | "formVersion" | "emits" | "schedule" | "body" | "instruments"
  >[],
): FinanceBoundDailyStrategy {
  const active = rules.filter((rule) => rule.state === "active");
  if (active.length !== 1) {
    throw new Error(
      "daily execution requires exactly one active strategy; multiple strategies need an explicit portfolio composition",
    );
  }
  const rule = active[0];
  if (rule.form === "relation_lead_lag_follow") {
    return validateFinanceRelationFollowDeclaration(rule);
  }
  return validateFinanceDailyStrategyDeclaration(rule);
}

/** Trend-only binder retained for callers whose contract is explicitly monthly trend. */
export function bindFinanceDailyStrategy(
  rules: readonly Pick<
    FinanceStrategyRule,
    "ruleId" | "state" | "form" | "formVersion" | "emits" | "schedule" | "body" | "instruments"
  >[],
) {
  const active = rules.filter((rule) => rule.state === "active");
  if (active.length !== 1) {
    throw new Error(
      "daily trend execution requires exactly one active strategy; multiple strategies need an explicit portfolio composition",
    );
  }
  return validateFinanceDailyStrategyDeclaration(active[0]);
}

/**
 * Native declaration validation for a long-only lead-lag follower: no shorts, no leverage,
 * one declared follower, and one explicit leader lag. The signal reads only completed bars.
 */
export function validateFinanceRelationFollowDeclaration(
  rule: Pick<
    FinanceStrategyRule,
    "ruleId" | "form" | "formVersion" | "emits" | "schedule" | "body" | "instruments"
  >,
): FinanceRelationFollowDeclaration {
  if (
    rule.form !== "relation_lead_lag_follow" ||
    rule.formVersion !== "1" ||
    rule.emits !== "target_weights"
  ) {
    throw new Error(
      `strategy ${rule.ruleId}: no daily executor for ${rule.form}/${rule.formVersion}`,
    );
  }
  if (rule.schedule.kind !== "daily") {
    throw new Error(`strategy ${rule.ruleId}: lead-lag follower requires daily signal schedule`);
  }
  const frozen = rule.body.frozenRule;
  if (!isRecord(frozen)) {
    throw new Error(`strategy ${rule.ruleId}: frozenRule is required`);
  }
  const leader = frozen.leader;
  const follower = frozen.follower;
  const lagSessions = frozen.lagSessions;
  if (
    typeof leader !== "string" ||
    !leader.trim() ||
    typeof follower !== "string" ||
    !follower.trim() ||
    !Number.isInteger(lagSessions) ||
    (lagSessions as number) < 1 ||
    (lagSessions as number) > 10
  ) {
    throw new Error(
      `strategy ${rule.ruleId}: frozenRule requires leader, follower and lagSessions 1..10`,
    );
  }
  if (!rule.instruments.includes(follower) || !rule.instruments.includes(leader)) {
    throw new Error(
      `strategy ${rule.ruleId}: leader and follower must both be declared instruments`,
    );
  }
  return {
    form: "relation_lead_lag_follow",
    formVersion: "1",
    ruleId: rule.ruleId,
    leader,
    follower,
    lagSessions: lagSessions as number,
    instruments: [...rule.instruments],
    universePolicy: parseFinanceUniversePolicy(frozen.universePolicy, rule.ruleId),
  };
}

/** Long-only decision from the leader's already completed bar; never uses the current bar. */
export function financeLeadLagFollowDecision(params: {
  leaderCloses: readonly number[];
  lagSessions: number;
}): { holdFollower: boolean } {
  const { leaderCloses, lagSessions } = params;
  const end = leaderCloses.length - 1; // last completed bar
  const prior = end - lagSessions;
  if (prior < 0) {
    return { holdFollower: false };
  }
  const now = leaderCloses[end];
  const before = leaderCloses[prior];
  if (!(now > 0) || !(before > 0)) {
    return { holdFollower: false };
  }
  return { holdFollower: now / before - 1 > 0 };
}

/** Native form/body/timing validation; inspecting a draft does not activate it. */
export function validateFinanceDailyStrategyDeclaration(
  rule: Pick<
    FinanceStrategyRule,
    "ruleId" | "form" | "formVersion" | "emits" | "schedule" | "body" | "instruments"
  >,
) {
  if (
    rule.form !== "cross_asset_trend" ||
    rule.formVersion !== "1" ||
    rule.emits !== "target_weights"
  ) {
    throw new Error(
      `strategy ${rule.ruleId}: no daily executor for ${rule.form}/${rule.formVersion}; refusing to substitute trend logic`,
    );
  }
  const frozen = rule.body.frozenRule;
  const lookback =
    frozen && typeof frozen === "object" && "lookbackMonths" in frozen
      ? frozen.lookbackMonths
      : undefined;
  if (
    typeof lookback !== "number" ||
    !Number.isSafeInteger(lookback) ||
    lookback < 1 ||
    lookback > 120
  ) {
    throw new Error(
      `strategy ${rule.ruleId}: lookbackMonths must be an explicit integer from 1 to 120`,
    );
  }
  // Optional sizing/selection. Absent means the historical behaviour (all instruments with a
  // positive trend, inverse-volatility weights summing to the invested fraction), so an
  // existing declaration keeps its exact meaning. Present means the rule states a drawdown
  // budget or a ranking, and the executor must honour it rather than normalise to fully
  // invested.
  const frozenRecord =
    frozen && typeof frozen === "object" ? (frozen as Record<string, unknown>) : {};
  const selection = parseFinanceSelection(
    frozenRecord.selection,
    rule.ruleId,
    rule.instruments.length,
  );
  const riskBudget = parseFinanceRiskBudget(frozenRecord.riskBudget, rule.ruleId);
  // The universe is the third declared dimension: a fixed list or the system's validated
  // selection. Absent means `declared`, so an existing rule keeps the exact authority it wrote.
  const universePolicy = parseFinanceUniversePolicy(frozenRecord.universePolicy, rule.ruleId);
  if (
    rule.schedule.kind !== "monthly" ||
    rule.schedule.at !== "last_trading_day" ||
    rule.schedule.timezone !== "America/New_York"
  ) {
    throw new Error(
      `strategy ${rule.ruleId}: daily trend executor requires New York month-end signal timing`,
    );
  }
  return {
    ruleId: rule.ruleId,
    form: "cross_asset_trend" as const,
    formVersion: rule.formVersion,
    lookbackMonths: lookback,
    instruments: [...rule.instruments],
    universePolicy,
    ...(selection === undefined ? {} : { selection }),
    ...(riskBudget === undefined ? {} : { riskBudget }),
  };
}

/** A missing month is missing evidence, not permission to use a different horizon. */
export function financeMonthlyTrendReturn(
  months: readonly { date: string; close: number }[],
  anchor: { date: string; close: number },
  lookbackMonths: number,
): number | undefined {
  if (!Number.isSafeInteger(lookbackMonths) || lookbackMonths < 1 || lookbackMonths > 120) {
    throw new Error("invalid monthly trend lookback");
  }
  const target = new Date(`${anchor.date.slice(0, 7)}-01T00:00:00Z`);
  target.setUTCMonth(target.getUTCMonth() - lookbackMonths);
  const month = target.toISOString().slice(0, 7);
  const prior = months.find((row) => row.date.slice(0, 7) === month);
  if (
    !prior ||
    !Number.isFinite(prior.close) ||
    prior.close <= 0 ||
    !Number.isFinite(anchor.close) ||
    anchor.close <= 0
  ) {
    return undefined;
  }
  return anchor.close / prior.close - 1;
}

/** Shared with research evidence so review can inspect the same volatility the engine sizes on. */
export function annualisedVol(dailyCloses: readonly number[]): number {
  if (dailyCloses.length < 30) {
    return Number.NaN;
  }
  const returns: number[] = [];
  for (let index = 1; index < dailyCloses.length; index += 1) {
    const previous = dailyCloses[index - 1];
    const current = dailyCloses[index];
    if (previous && current && previous > 0) {
      returns.push(Math.log(current / previous));
    }
  }
  if (returns.length < 30) {
    return Number.NaN;
  }
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance =
    returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (returns.length - 1);
  return Math.sqrt(variance * 252);
}
