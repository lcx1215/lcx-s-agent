/**
 * Option exit rules.
 *
 * The research side of this system can propose option trades, and the venue accepts
 * option orders, but nothing decided when to close one: a bought contract would sit
 * until expiration because the equity drift only manages equity targets. That is the
 * same "position that cannot be closed" defect the equity book had, one asset class over.
 *
 * This module owns only the decision. It never sizes, prices, or places an order; the
 * caller keeps the existing gate, caps, and ask/bid handling.
 */

export type FinanceOptionPosition = Readonly<{
  instrument: string;
  /** Positive long contracts, negative short contracts. */
  quantity: number;
  /** Premium paid per contract. */
  averageCost?: number;
  /** Current premium per contract. */
  markPrice?: number;
}>;

export type FinanceOptionExitRules = Readonly<{
  /** Close when this many calendar days or fewer remain before expiry. */
  minDaysToExpiry: number;
  /** Close at or below this loss fraction (0.5 = -50%). */
  stopLossFraction: number;
  /** Close at or above this gain fraction (1.0 = +100%). */
  takeProfitFraction: number;
}>;

export const DEFAULT_FINANCE_OPTION_EXIT_RULES: FinanceOptionExitRules = Object.freeze({
  minDaysToExpiry: 5,
  stopLossFraction: 0.5,
  takeProfitFraction: 1,
});

export type FinanceOptionExit = Readonly<{
  instrument: string;
  /** Contracts to close, always positive. */
  quantity: number;
  reason: "expiry" | "stop_loss" | "take_profit";
  /** Absent when a reason does not need a measured figure. */
  detail?: Readonly<{ daysToExpiry?: number; pnlFraction?: number }>;
}>;

const OCC = /^([A-Z]{1,6})\s{0,6}(\d{6})[CP]\d{1,8}$/u;

/**
 * Expiry date of an OCC contract, or `undefined` for anything that is not one.
 *
 * The date is YYMMDD in the contract's own terms; a two-digit year is read as 20YY,
 * which is unambiguous for the contracts this system trades.
 */
export function financeOptionExpiry(instrument: string): Date | undefined {
  const match = OCC.exec(instrument.trim().toUpperCase());
  if (match === null) {
    return undefined;
  }
  const stamp = match[2];
  const year = 2000 + Number(stamp.slice(0, 2));
  const month = Number(stamp.slice(2, 4));
  const day = Number(stamp.slice(4, 6));
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return undefined;
  }
  const expiry = new Date(Date.UTC(year, month - 1, day));
  return Number.isFinite(expiry.getTime()) ? expiry : undefined;
}

function calendarDaysBetween(from: Date, to: Date): number {
  const start = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  const end = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  return Math.round((end - start) / 86_400_000);
}

/**
 * Which held options must be closed, and why.
 *
 * A position with no expiry, no premium, or no mark is left alone: a missing number is
 * a data gap, and an exit decided on a gap is worse than no exit. Equity instruments are
 * ignored here — the equity drift owns them.
 */
export function planFinanceOptionExits(params: {
  positions: readonly FinanceOptionPosition[];
  asOf: Date;
  rules?: FinanceOptionExitRules;
}): readonly FinanceOptionExit[] {
  const rules = params.rules ?? DEFAULT_FINANCE_OPTION_EXIT_RULES;
  if (
    !Number.isFinite(rules.minDaysToExpiry) ||
    !Number.isFinite(rules.stopLossFraction) ||
    !Number.isFinite(rules.takeProfitFraction) ||
    rules.stopLossFraction <= 0 ||
    rules.takeProfitFraction <= 0
  ) {
    return Object.freeze([]);
  }
  const exits: FinanceOptionExit[] = [];
  for (const position of params.positions) {
    if (!Number.isFinite(position.quantity) || position.quantity === 0) {
      continue;
    }
    const expiry = financeOptionExpiry(position.instrument);
    if (expiry === undefined) {
      continue;
    }
    const quantity = Math.abs(position.quantity);
    const daysToExpiry = calendarDaysBetween(params.asOf, expiry);
    if (daysToExpiry <= rules.minDaysToExpiry) {
      exits.push({
        instrument: position.instrument,
        quantity,
        reason: "expiry",
        detail: { daysToExpiry },
      });
      continue;
    }
    const cost = position.averageCost;
    const mark = position.markPrice;
    if (cost === undefined || mark === undefined || !Number.isFinite(cost) || cost <= 0) {
      continue;
    }
    // A short option's gain is the mirror of a long's, so the sign flips with the book.
    const direction = position.quantity > 0 ? 1 : -1;
    const pnlFraction = ((mark - cost) / cost) * direction;
    if (pnlFraction <= -rules.stopLossFraction) {
      exits.push({
        instrument: position.instrument,
        quantity,
        reason: "stop_loss",
        detail: { pnlFraction, daysToExpiry },
      });
      continue;
    }
    if (pnlFraction >= rules.takeProfitFraction) {
      exits.push({
        instrument: position.instrument,
        quantity,
        reason: "take_profit",
        detail: { pnlFraction, daysToExpiry },
      });
    }
  }
  return Object.freeze(exits);
}
