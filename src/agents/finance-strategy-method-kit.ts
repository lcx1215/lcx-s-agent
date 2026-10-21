import {
  buildFinanceStrategyCatalogPrompt,
  FINANCE_STRATEGY_METHOD_CATALOG,
  FINANCE_STRATEGY_METHOD_CONTRACTS,
  FINANCE_STRATEGY_METHODS,
  STRATEGY_METHOD_IDS,
  type StrategyMethodId,
} from "./finance-strategy-method-catalog.js";

/**
 * Compact, executable form of the trader-strategy-lab material.
 *
 * This is a research contract for model prompts and review gates. It is not a
 * trading signal, a broker instruction, or a claim about any manager's private
 * process.
 */

export const FINANCE_STRATEGY_METHOD_KIT_SCHEMA_VERSION =
  "lcx_finance_strategy_method_kit_v3" as const;

/** Shared decision practice for the original research/review workflow, never a signal or authority. */
export const FINANCE_TRADER_DECISION_WORKFLOW = [
  "Trader decision workflow: observe -> form a setup -> challenge it -> plan -> decide -> review actual results. Current evidence dominates; recall an earlier episode only for a concrete decision-changing doubt, never a mandatory history scan. Existing budgets apply.",
  "Primary economic objective: make money over time. Pursue evidence-supported opportunities with favorable expected net economics after attributable costs, within the declared strategy, capital and execution-risk limits. Use actual net outcomes to improve choices; do not require a minimum profit history, test result or elapsed period for an otherwise supported decision. Profit is a goal, not a guarantee or quota; do not force activity, invent costs or bypass existing authorization and execution gates.",
  "Choose a supported mechanism for this instrument/horizon. Compare contrary sources by time, feed and provenance; explain a justified source choice or remaining doubt. Do not require identical numbers, average incompatible histories, or invent probabilities and resolved facts.",
  "Plan why act now, what invalidates the setup, and which supplied stop, exit and holding horizon apply. Consider supported costs and exposure. Host sizing, capital and execution gates remain authoritative; no invented permissions or guaranteed target.",
  "Return the original approve/veto contract with a concise evidence-based rationale. Old approval/refusal and past wins/losses do not predict the next trade or impose a standing veto. Missing auxiliary data alone is not a veto. Use the original strategyReassessment for a contradicted mechanism, never silently activate a replacement.",
  "Original execution, reconciliation and feedback owners record outcomes. Distinguish judgment, fills, fees and market results; revise only when relevant new evidence warrants it. No forced activity, recurring broad retrospective, new authority or profit proof.",
].join("\n");

export type FinanceStrategyMethodKit = Readonly<{
  schemaVersion: typeof FINANCE_STRATEGY_METHOD_KIT_SCHEMA_VERSION;
  selectedModules: readonly StrategyMethodId[];
  taskScope: "research" | "backtest";
  rules: Readonly<Partial<Record<StrategyMethodId, readonly string[]>>>;
  requiredOutputChecks: readonly string[];
  catalog: typeof FINANCE_STRATEGY_METHOD_CATALOG;
  prompt: string;
}>;

export type FinanceStrategyMethodKitModelContext = Readonly<
  Pick<
    FinanceStrategyMethodKit,
    "schemaVersion" | "selectedModules" | "taskScope" | "rules" | "requiredOutputChecks"
  >
>;

export function toFinanceStrategyMethodKitModelContext(
  kit: FinanceStrategyMethodKit,
): FinanceStrategyMethodKitModelContext {
  return Object.freeze({
    schemaVersion: kit.schemaVersion,
    selectedModules: kit.selectedModules,
    taskScope: kit.taskScope,
    rules: kit.rules,
    requiredOutputChecks: kit.requiredOutputChecks,
  });
}

const M01_RULES = Object.freeze([
  "Freeze the question, universe, horizon and information cutoff; freeze baseline and costs when testing a strategy.",
  "Use point-in-time evidence and report source timestamps; do not fill missing values with a convenient proxy.",
  "When testing a strategy, separate train/validation/out-of-sample windows and record failed or neutral trials; do not select parameters after seeing the full result.",
  "Treat a local receipt or a plausible explanation as method evidence, not as proof of alpha or model learning.",
  "Track platform, data, model/token, commission, spread/slippage and financing costs separately; without a complete realized net-cost ledger, do not claim operating-cost or living-expense coverage.",
] as const);

const M02_RULES = Object.freeze([
  "For a transparent trend diagnostic, use the prior completed close versus a fixed 200-session moving average; apply the decision on the next session.",
  "Keep same-universe buy-and-hold as the core baseline; compare any lower-turnover trend overlay against buy-and-hold and cash with the same entry, exit, and turnover costs.",
  "Report CAGR, volatility, maximum drawdown, turnover, worst daily loss, and results by at least three non-overlapping periods.",
  "Stress cost and parameter ranges; a result that survives only one asset, period, or optimistic cost stays research-only.",
] as const);

const M12_RULES = Object.freeze([
  "Check common factor exposure and breadth before treating several assets as independent diversification.",
  "Use a simple risk gate when breadth weakens; explain the trade-off between drawdown reduction and missed rebound rather than calling it a hedge.",
  "Surface concentration, liquidity, financing, borrow, gap, and exit-day limits even when the test is long-only and unlevered.",
] as const);

const M11_RULES = Object.freeze([
  "For Gamma Scalping, study a long-gamma option position with a mechanical delta hedge. Target hedge shares = -option delta times contracts times contract multiplier; rebalance the residual portfolio delta using a predeclared share band, lot size and inventory limit, not a forecast of tops or bottoms.",
  "An at-the-money long straddle is not exactly delta-neutral, and gamma peaks near, not necessarily exactly at, the strike. Compute both option legs and the initial hedge rather than assuming zero delta.",
  "Continuous delta hedging does not eliminate gamma P&L. Under zero rates/dividends and fixed implied volatility, local long-option hedged P&L is approximately 0.5 * Gamma * (dS)^2 + Theta * dt, or 0.5 * Gamma * S^2 * (realized variance - implied variance) * dt; this is an approximation, not a profit guarantee.",
  "Use a gamma-weighted variance comparison with a matching horizon; a low IV percentile or an unweighted realized volatility greater than IV is not sufficient evidence of a net edge. Separate gamma/theta, residual delta, vega repricing, financing/borrow, transaction costs and approximation error.",
  "Keep option mark change, hedge cash flows and hedge mark-to-market in one self-financing ledger. Hedge-account gains alone are not gamma gains; losses on a short stock hedge in a trend must be evaluated together with the long options.",
  "Freeze hedge policy before testing. Include both option entry/exit spreads, commissions, contract multipliers, stock spread/slippage, borrowing and financing, lot rounding and inventory limits. Stress flat, oscillating, trending, gap and IV-crush paths, and compare the same straddle without hedging under the same costs.",
  "Use docs/experiments/research/gamma-scalping/README.md and replayGammaScalping in src/agents/finance-gamma-scalping-replay.ts for an explicitly synthetic European, non-dividend teaching replay only. It is not a broker capability or a market backtest; do not infer American exercise, dividends, quote freshness, borrow availability or execution permission from it.",
  "Without synchronous option/underlying quotes, Greeks, IV history, expiry/style/multiplier, fresh borrow and funding evidence, and an authorized options-plus-hedge adapter, retain research_only. Existing equity Paper authority does not authorize option legs, short stock, or Live execution.",
] as const);

const M13_RULES = Object.freeze([
  "Treat a commodity pair as a testable relative-value hypothesis, not an arbitrage: state the physical or market mechanism that could repair the spread and what could permanently change it.",
  "Separate same-underlying calendar spreads from cross-commodity pairs; map each exchange, contract month, unit, multiplier, expiry, and roll before comparing prices.",
  "Choose an industrial formula, fixed spread, ratio, or residual for its economic meaning; explain scale sensitivity and any rolling hedge-ratio estimation window.",
  "Use only supplied, synchronized, timestamped observations with known source and contract mapping. If these are absent, name the missing data and do not invent a series.",
  "When quant_lab is available, use pair_spread_diagnostics for supplied aligned series; its z-score, AR(1), and ADF are limited diagnostics, not proof of cointegration, convergence, or profit.",
  "If quant_lab is available, use pair_spread_reversion_replay only for a frozen fixed-spread hypothesis with synchronized observations, caller-chosen entry/exit/stop/holding thresholds, and both exact contract legs explicitly matched to instrument, exchange, month, integer quantity, multiplier, currency, commission per side, full quoted bid-ask width, per-side slippage, and initial margin. Never fill missing inputs with guessed or zero values; if the action is unavailable, say the replay could not run and list the missing capability or inputs.",
  "Interpret replay entries and exits as next-observation close proxies, not executable fills. Read resolved-event net P&L separately from open censored positions, their entry costs, and last-observation mark-to-market; it excludes rolls, order-book fills, legging, and portfolio risk, and proves neither convergence nor profitability.",
  "Report the replay's fixed event policy: first threshold touch while armed, no overlapping events, and rearm only after the absolute z-score moves back inside the entry threshold. Do not present that rule as an empirically selected optimum.",
  "Before discussing a candidate, require event-based recovery rates and holding-time distributions including maximum adverse excursion, timeouts, failed years, and regime changes.",
  "Model both legs at the next tradable time with integer lots, multipliers, commissions, bid-ask, slippage, margin, rolls, capacity, and legging risk; a close-price spread curve is not a net backtest.",
  "For a later question about the soybean-oil/palm-oil pair, retrieve docs/experiments/research/commodity-pair-y2501-p2501/README.md as one exact-contract failure case; do not generalize its single maturity or assumed execution costs to other pairs or periods.",
  "For multiple delivery-month evidence, retrieve docs/experiments/research/commodity-pair-y-maturity-panel/README.md; it is a fixed-rule robustness panel with overlapping May/September lifecycles, not a portfolio result or a clean preregistered out-of-sample claim.",
  "If the work has only a diagnostic or historical association, keep it research-only and state that no pair selection, signal, contract-level backtest, or execution was established.",
] as const);

const REQUIRED_OUTPUT_CHECKS = Object.freeze([
  "source facts versus research inference",
  "current data timestamp and coverage",
  "thesis and counter-thesis",
  "catalyst or observable follow-up",
  "invalidation and stop conditions",
  "net-cost result versus a simple baseline",
  "uncertainties, missing evidence, and research-only boundary",
] as const);

const METHOD_MATCHERS: readonly Readonly<{
  method: StrategyMethodId;
  pattern: RegExp;
}>[] = Object.freeze([
  { method: "M02", pattern: /趋势|均线|动量|突破|trend|moving average|momentum/iu },
  {
    method: "M03",
    pattern:
      /宏观|增长|通胀|通货膨胀|利率|收益率曲线|汇率|外汇|macro|inflation|yield|fx|currency/iu,
  },
  {
    method: "M04",
    pattern: /复制|产品筛选|跟踪误差|基金暴露|replicat|tracking error|fund exposure/iu,
  },
  {
    method: "M05",
    pattern:
      /股票多空|相对价值|质量|价值|基本面|财报|分析师|多头|空头|equity long|fundamental|relative value/iu,
  },
  {
    method: "M06",
    pattern:
      /短期反向|短期反转|反向|流动性冲击|盘口|订单流|短线|reversal|order flow|liquidity shock/iu,
  },
  {
    method: "M07",
    pattern: /封闭式基金|折价|NAV|净值折价|催化剂|回购|要约|清算|closed-end|discount|catalyst/iu,
  },
  {
    method: "M08",
    pattern: /信用|可转债|资本结构|回收率|违约|credit|convertible|capital structure|recovery/iu,
  },
  {
    method: "M09",
    pattern:
      /指数事件|指数调入|调入调出|成分|ETF|交易所基金|公司行动|指数|index event|rebalance|corporate action/iu,
  },
  {
    method: "M10",
    pattern: /尾部|保险预算|尾部保护|期权|期权保护|保护成本|tail risk|insurance|put hedge/iu,
  },
  {
    method: "M11",
    pattern:
      /波动率|隐含波动|波动率曲面|Greeks|希腊值|动态对冲|波动收割|伽马|跨式|gamma[\s-]*scalp(?:ing)?|delta[\s-]*(?:hedg(?:e|ing)|neutral)|long[\s-]*straddle|volatility|implied vol|surface/iu,
  },
  {
    method: "M12",
    pattern:
      /暴露|敞口|广度|分散|组合|风险|回撤|拥挤|融资|保证金|流动性|exposure|breadth|diversif|portfolio|risk|drawdown|crowding|financing/iu,
  },
  {
    method: "M13",
    pattern:
      /商品.{0,16}(?:套利|价差|配对|价比|相对价值|相关性)|(?:套利|价差|配对|价比|相对价值).{0,16}(?:商品|期货|品种)|商品期货|跨品种|跨商品|期货配对|豆油.{0,12}(?:棕榈油|棕油)|(?:棕榈油|棕油).{0,12}豆油|螺纹.{0,12}热卷|热卷.{0,12}螺纹|commodity spread|commodity pairs?|futures spread|pairs trading/iu,
  },
]);

const BASE_RULES: Partial<Record<StrategyMethodId, readonly string[]>> = Object.freeze({
  M01: M01_RULES,
  M02: M02_RULES,
  M11: M11_RULES,
  M12: M12_RULES,
  M13: M13_RULES,
});

export function selectFinanceStrategyMethodIds(ask: string): readonly StrategyMethodId[] {
  const backtest = /回测|策略测试|策略检验|backtest|strategy test/iu.test(ask);
  const selected = new Set<StrategyMethodId>(["M01"]);
  if (backtest) {
    selected.add("M02");
    selected.add("M12");
  }
  for (const matcher of METHOD_MATCHERS) {
    if (matcher.pattern.test(ask)) {
      selected.add(matcher.method);
    }
  }
  return Object.freeze(STRATEGY_METHOD_IDS.filter((method) => selected.has(method)));
}

function buildMethodRules(method: StrategyMethodId): readonly string[] {
  const contract = FINANCE_STRATEGY_METHOD_CONTRACTS[method];
  return Object.freeze([
    ...(BASE_RULES[method] ?? []),
    `Mechanism: ${contract.mechanism}`,
    `Inputs: ${contract.inputs.join("; ")}`,
    `Workflow: ${contract.workflow.join("; ")}`,
    `Trigger: ${contract.trigger}`,
    `Invalidation: ${contract.invalidation.join("; ")}`,
    `Minimum evidence: ${contract.minimumEvidence.join("; ")}`,
  ]);
}

export function buildFinanceStrategyMethodKit(ask: string): FinanceStrategyMethodKit {
  const backtest = /回测|策略测试|策略检验|backtest|strategy test/iu.test(ask);
  const selectedModules = selectFinanceStrategyMethodIds(ask);
  const checks = backtest
    ? REQUIRED_OUTPUT_CHECKS
    : REQUIRED_OUTPUT_CHECKS.filter(
        (check) => check !== "net-cost result versus a simple baseline",
      );
  const rules = Object.freeze(
    Object.fromEntries(selectedModules.map((method) => [method, buildMethodRules(method)])),
  ) as Partial<Record<StrategyMethodId, readonly string[]>>;
  const prompt = [
    "Apply the executable trader-strategy method kit below as a review discipline, not as a promise of returns.",
    FINANCE_TRADER_DECISION_WORKFLOW,
    buildFinanceStrategyCatalogPrompt(),
    "Foreground method contracts for this task:",
    ...selectedModules.flatMap((method) => [
      `${method} ${FINANCE_STRATEGY_METHODS.find((item) => item.id === method)?.name ?? method}:`,
      ...(rules[method] ?? []).map((rule) => `- ${rule}`),
    ]),
    "Apply strategy metrics, cost tests and validation windows only when actually testing a strategy. Missing optional analyses must not block a factual answer.",
    "For analytical conclusions, use the applicable checks below; factual extraction does not require inventing a thesis, catalyst or forecast:",
    ...checks.map((check) => `- ${check}`),
    "Keep executionAuthority=none and do not turn a backtest or candidate into an order.",
  ].join("\n");
  return Object.freeze({
    schemaVersion: FINANCE_STRATEGY_METHOD_KIT_SCHEMA_VERSION,
    selectedModules,
    taskScope: backtest ? "backtest" : "research",
    rules,
    requiredOutputChecks: Object.freeze(checks),
    catalog: FINANCE_STRATEGY_METHOD_CATALOG,
    prompt,
  });
}
