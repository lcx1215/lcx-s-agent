/**
 * Portfolio-level risk budgeting for a declared daily strategy.
 *
 * Why this exists: the daily trend executor normalises every sleeve weight so the book is
 * always fully invested. A trend signal can only move capital between the core and tactical
 * sleeves, so the form can never reduce total exposure — and a strategy that cannot reduce
 * exposure cannot honour a drawdown budget. The composition layer already keeps unused
 * weight as cash (`composeFinancePortfolioTargets` → `unallocatedCashWeight`); what was
 * missing was a target computation that ever produced unused weight.
 *
 * Measured motivation (2026-11-15, 26-ETF ledger, 2017-04 → 2026-11, 5 bp per side):
 * a top-1 12-month dual-momentum book ran at CAGR 16.6% with a −38.9% drawdown, which is
 * outside a 30% budget. Scaling its exposure by an 18% annualised volatility target kept
 * 12.0% CAGR at a −22.1% drawdown. A drawdown-triggered throttle did not help (−38.9% →
 * −35.3%) because it reacts after the loss; a volatility budget de-risks before it.
 *
 * Boundaries that are deliberate, not omissions:
 * - Exposure is capped at `maxExposure` and never levered: a cash account cannot borrow, so
 *   a risk budget may only scale down.
 * - The volatility estimate is historical and equal-weighted across the selected basket. It
 *   is an ex-ante input, not a forecast, and it does not model correlation changes.
 * - This module returns weights. It grants no execution authority and reads no venue.
 */

export type FinanceRiskBudgetDeclaration = Readonly<{
  mode: "volatility_target";
  /** Annualised portfolio volatility the exposure is scaled to. */
  annualisedVolTarget: number;
  /** Hard cap on total exposure; 1 means "never lever". */
  maxExposure: number;
}>;

export type FinanceSelectionDeclaration = Readonly<{
  mode: "top_n_by_trailing_return";
  /** Number of instruments kept by trailing return. */
  topN: number;
  /** Keep only instruments whose trailing return is positive. */
  absoluteFilter: boolean;
}>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A malformed declaration is refused, never defaulted: silently falling back to "no budget"
 * would trade at full exposure while the rule claims a 30% drawdown limit.
 */
export function parseFinanceRiskBudget(
  value: unknown,
  ruleId: string,
): FinanceRiskBudgetDeclaration | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new Error(`strategy ${ruleId}: riskBudget must be an object`);
  }
  if (value.mode !== "volatility_target") {
    throw new Error(
      `strategy ${ruleId}: riskBudget.mode must be "volatility_target"; no other sizing mode is implemented`,
    );
  }
  const target = value.annualisedVolTarget;
  if (typeof target !== "number" || !Number.isFinite(target) || target <= 0 || target > 1) {
    throw new Error(
      `strategy ${ruleId}: riskBudget.annualisedVolTarget must be a fraction in (0, 1]`,
    );
  }
  const maxExposure = value.maxExposure ?? 1;
  if (
    typeof maxExposure !== "number" ||
    !Number.isFinite(maxExposure) ||
    maxExposure <= 0 ||
    maxExposure > 1
  ) {
    throw new Error(`strategy ${ruleId}: riskBudget.maxExposure must be a fraction in (0, 1]`);
  }
  return { mode: "volatility_target", annualisedVolTarget: target, maxExposure };
}

export function parseFinanceSelection(
  value: unknown,
  ruleId: string,
  instrumentCount: number,
): FinanceSelectionDeclaration | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new Error(`strategy ${ruleId}: selection must be an object`);
  }
  if (value.mode !== "top_n_by_trailing_return") {
    throw new Error(
      `strategy ${ruleId}: selection.mode must be "top_n_by_trailing_return"; no other selection mode is implemented`,
    );
  }
  const topN = value.topN;
  if (typeof topN !== "number" || !Number.isSafeInteger(topN) || topN < 1) {
    throw new Error(`strategy ${ruleId}: selection.topN must be a positive integer`);
  }
  if (topN > instrumentCount) {
    throw new Error(
      `strategy ${ruleId}: selection.topN ${topN} exceeds the ${instrumentCount} declared instruments`,
    );
  }
  const absoluteFilter = value.absoluteFilter ?? true;
  if (typeof absoluteFilter !== "boolean") {
    throw new Error(`strategy ${ruleId}: selection.absoluteFilter must be a boolean`);
  }
  return { mode: "top_n_by_trailing_return", topN, absoluteFilter };
}

/** Annualised volatility of an equal-weighted basket, from the shortest common return tail. */
export function financeBasketAnnualisedVol(
  closesByInstrument: readonly (readonly number[])[],
): number {
  const usable = closesByInstrument.filter((closes) => closes.length >= 31);
  if (usable.length === 0) {
    return Number.NaN;
  }
  const shortest = Math.min(...usable.map((closes) => closes.length));
  const returns = usable.map((closes) => {
    const tail = closes.slice(closes.length - shortest);
    const out: number[] = [];
    for (let index = 1; index < tail.length; index += 1) {
      const previous = tail[index - 1];
      const current = tail[index];
      out.push(previous > 0 && current > 0 ? current / previous - 1 : 0);
    }
    return out;
  });
  const length = returns[0].length;
  if (length < 30) {
    return Number.NaN;
  }
  const basket: number[] = [];
  for (let index = 0; index < length; index += 1) {
    basket.push(returns.reduce((sum, series) => sum + series[index], 0) / returns.length);
  }
  const mean = basket.reduce((sum, value) => sum + value, 0) / basket.length;
  const variance =
    basket.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (basket.length - 1);
  return Math.sqrt(variance * 252);
}

/**
 * Total exposure implied by a volatility target.
 *
 * A non-finite or zero volatility is missing evidence about the risk being sized, so it
 * refuses (exposure 0) instead of assuming a number. Trading a full position on an
 * unmeasurable volatility is the failure this function exists to prevent.
 */
export function financeRiskBudgetExposure(params: {
  basketAnnualisedVol: number;
  budget: FinanceRiskBudgetDeclaration;
}): number {
  const vol = params.basketAnnualisedVol;
  if (!Number.isFinite(vol) || vol <= 0) {
    return 0;
  }
  return Math.min(params.budget.maxExposure, params.budget.annualisedVolTarget / vol);
}

/** Weights for the selected basket at a given total exposure; the remainder stays cash. */
export function financeRiskBudgetedWeights(params: {
  selectedIndexes: readonly number[];
  instrumentCount: number;
  exposure: number;
}): number[] {
  const weights = Array.from({ length: params.instrumentCount }, () => 0);
  if (params.selectedIndexes.length === 0) {
    return weights;
  }
  const perInstrument = params.exposure / params.selectedIndexes.length;
  for (const index of params.selectedIndexes) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= params.instrumentCount) {
      throw new Error("selected instrument index outside the declared universe");
    }
    weights[index] = perInstrument;
  }
  return weights;
}

/** Keep the `topN` highest scores; ties fall back to declaration order, never to randomness. */
export function selectFinanceTopN<T extends { index: number; score: number }>(params: {
  candidates: readonly T[];
  selection: FinanceSelectionDeclaration;
}): T[] {
  const filtered = params.selection.absoluteFilter
    ? params.candidates.filter((candidate) => candidate.score > 0)
    : [...params.candidates];
  return filtered
    .toSorted((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, params.selection.topN);
}
