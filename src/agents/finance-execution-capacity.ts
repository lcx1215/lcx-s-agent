import type { FinanceDailyAccountBook } from "./finance-daily-cycle.js";

export function freshExecutionCapacity(
  account: FinanceDailyAccountBook,
  accountId: string,
  asOfMs: number,
): NonNullable<FinanceDailyAccountBook["executionCapacity"]> | undefined {
  const capacity = account.executionCapacity;
  const reconciliation = account.reconciliation;
  if (
    !capacity ||
    !reconciliation ||
    !Number.isFinite(asOfMs) ||
    !Array.isArray(reconciliation.quarantinedInstruments) ||
    capacity.source !== "controller_account_safety_facts" ||
    capacity.accountId !== accountId ||
    account.accountId !== accountId ||
    // The capacity snapshot must belong to this exact account and venue. There is no
    // separate "venue must be alpaca:paper" pin: a moomoo:live account book carries
    // the same controller-owned safety facts and must not lose capacity by broker.
    capacity.venue !== account.venue ||
    capacity.observedAt !== account.observedAt ||
    capacity.expiresAt !== account.expiresAt ||
    !Number.isFinite(Date.parse(account.observedAt)) ||
    !Number.isFinite(Date.parse(account.expiresAt)) ||
    Date.parse(account.observedAt) > asOfMs ||
    Date.parse(account.expiresAt) <= asOfMs ||
    typeof capacity.policyPlanId !== "string" ||
    !capacity.policyPlanId.trim() ||
    typeof capacity.policyRevision !== "string" ||
    !capacity.policyRevision.trim() ||
    !Number.isFinite(capacity.grossExposure) ||
    capacity.grossExposure < 0 ||
    !Number.isFinite(capacity.maxGrossExposure) ||
    capacity.maxGrossExposure <= 0 ||
    !Number.isFinite(capacity.uncertaintyReserve) ||
    capacity.uncertaintyReserve < 0 ||
    (capacity.availableCash !== undefined &&
      (!Number.isFinite(capacity.availableCash) || capacity.availableCash < 0)) ||
    // Buying power and its policy fraction are a pair: half of it cannot be priced.
    (capacity.buyingPower === undefined) !==
      (capacity.buyingPowerUtilizationFraction === undefined) ||
    (capacity.buyingPower !== undefined &&
      (!Number.isFinite(capacity.buyingPower) || capacity.buyingPower < 0)) ||
    (capacity.buyingPowerUtilizationFraction !== undefined &&
      (!Number.isFinite(capacity.buyingPowerUtilizationFraction) ||
        capacity.buyingPowerUtilizationFraction <= 0 ||
        capacity.buyingPowerUtilizationFraction > 1)) ||
    capacity.uncertaintyReserve !== reconciliation.uncertaintyReserve ||
    (reconciliation.status === "ready"
      ? reconciliation.historyStatus !== "reconciled" ||
        capacity.uncertaintyReserve !== 0 ||
        reconciliation.quarantinedInstruments.length !== 0
      : reconciliation.status !== "restricted" ||
        reconciliation.historyStatus !== "unresolved" ||
        capacity.uncertaintyReserve <= 0 ||
        reconciliation.quarantinedInstruments.length === 0)
  ) {
    return undefined;
  }
  return capacity;
}

/**
 * Cash-equivalent budget the capacity authorizes. Margin mode uses the policy-bounded
 * share of observed buying power; fully-funded mode keeps the stricter observed cash.
 * `undefined` means no cash basis was observed, so callers keep their previous bound.
 *
 * Single source of truth: the daily cycle and the intraday entry/exit paths must size
 * from the same number, otherwise one path silently undoes the other's authorization.
 */
export function capacityFundingBudget(
  capacity: NonNullable<FinanceDailyAccountBook["executionCapacity"]>,
): number | undefined {
  if (capacity.buyingPower !== undefined && capacity.buyingPowerUtilizationFraction !== undefined) {
    return capacity.buyingPower * capacity.buyingPowerUtilizationFraction;
  }
  return capacity.availableCash;
}

/**
 * Derive the per-order and per-instrument ceilings from the account itself instead of a
 * frozen dollar constant: no single order may exceed the account's equity. The real bound
 * stays the account's own room (gross cap plus `capacityFundingBudget`), and the strategy's
 * target decides how much of that room to use. An invalid equity keeps the declared caps as
 * a fallback rather than silently removing the ceiling.
 */
export type FinanceCapitalCapFractions = Readonly<{
  /** Per-order ceiling as a share of equity (0 < f <= 1). */
  order?: number;
  /** Per-instrument ceiling as a share of equity (0 < f <= 1). */
  instrument?: number;
}>;

function usableFraction(fraction: number | undefined): number | undefined {
  return fraction !== undefined && Number.isFinite(fraction) && fraction > 0 && fraction <= 1
    ? fraction
    : undefined;
}

export function accountCeilingCaps<
  T extends { maxOrderNotional: number; maxInstrumentNotional: number },
>(caps: T, equity: number, fractions?: FinanceCapitalCapFractions): T {
  if (!Number.isFinite(equity) || equity <= 0) {
    return caps;
  }
  // Without a declared fraction the ceiling stays the whole equity, which is the old
  // behaviour; with one, the ceiling moves with the account instead of with a startup
  // constant, which is what lets the same policy run on a 1M paper book and on live.
  const order = usableFraction(fractions?.order);
  const instrument = usableFraction(fractions?.instrument);
  return {
    ...caps,
    maxOrderNotional: order === undefined ? equity : equity * order,
    maxInstrumentNotional: instrument === undefined ? equity : equity * instrument,
  };
}
