/**
 * Time-aware, instrument-aware cash reconciliation.
 *
 * The naive `brokerCash - Σ(fill cash)` model silently mis-reconciles three real cases
 * the system must survive once it trades a live broker:
 *
 *  1. Contracts. One option contract controls 100 shares, so a $5 premium is $500 of
 *     cash, not $5. Futures carry their own multiplier. Cash flow must use the contract
 *     multiplier, or every option trade manufactures a 100x drift.
 *  2. Shorts. A sell-to-open is a cash inflow and a negative position; a buy-to-cover is
 *     an outflow. Side-based cash flow is correct only once the signed-quantity
 *     convention is explicit — the same convention the position ledger already uses.
 *  3. Time lag. A fill recorded at T is not in a broker snapshot taken before T, and a
 *     fill that settles at T+1 is not in `cash` yet. Comparing a snapshot against fills
 *     that happened after it, or against unsettled proceeds, manufactures a false drift.
 *
 * This module aligns the receipt window to the snapshot, applies the multiplier, and
 * separates the residual into: explained by recorded adjustments, explained by broker
 * fees, explained by broker-reported unsettled cash, explained by non-trade cash flows
 * (dividends, interest, financing, transfers), pending (fills after the snapshot),
 * or a genuine unexplained drift. It never invents a fill, a fee or a settlement.
 *
 * Fees are the one input that cannot be inferred from a single snapshot: a paper venue
 * recognizes a FEE activity without debiting it, a real venue debits it. `feeTreatment`
 * makes that a declared fact instead of a hard-coded assumption, and when the evidence
 * does not settle it the module reports both residuals rather than picking one.
 */
import { financeContractMultiplier } from "./finance-instrument-contract.js";

export type CashReconciliationReceipt = Readonly<{
  instrument: string;
  side: "buy" | "sell";
  /** Filled quantity in contracts/shares (the ledger's native unit). */
  quantity: number;
  /** Per-unit fill price (per share for options; the multiplier supplies the contract size). */
  price: number;
  /** Fill time; receipts after the snapshot window are excluded as pending. */
  filledAt: string;
}>;

export type CashReconciliationAdjustment = Readonly<{ cashDelta: number }>;

/**
 * A non-trade cash movement the broker reported: a dividend, interest, borrow/financing
 * charge, or a deposit/withdrawal.
 *
 * `fee` is deliberately a kind here so the vocabulary is complete, but `reconcileCash`
 * refuses it: commissions reach the model through `brokerFees` plus `feeTreatment`, which
 * carry the debit convention. Accepting a fee as an ordinary flow would let a caller count
 * the same commission twice and still reconcile.
 */
export type FinanceCashFlowKind = "dividend" | "interest" | "financing" | "transfer" | "fee";

export type FinanceCashFlow = Readonly<{
  kind: FinanceCashFlowKind;
  /** Signed as the broker reported it: positive credits cash, negative debits it. */
  amount: number;
  /** Broker activity id, when the caller has one; it is what proves no flow was counted twice. */
  activityId?: string;
  /** Absent for account-level flows such as margin interest or a transfer. */
  instrument?: string;
}>;

/**
 * Whether this venue actually takes fees out of cash, and if so whether this book already
 * accounted for them.
 *
 * `debited`              — a real venue: `brokerCash` already reflects the fee, so the model
 *                          subtracts it.
 * `not_debited`          — the paper venue reports FEE activities but leaves cash untouched.
 * `already_in_adjustments` — the fee was debited, but the recorded reconciliation adjustments
 *                          were derived from broker cash and therefore already contain it.
 *                          Subtracting it again would manufacture a residual equal to the fee.
 * `unknown`              — the evidence does not settle it; both residuals are reported rather
 *                          than one being picked silently.
 */
export type CashFeeTreatment = "debited" | "not_debited" | "already_in_adjustments" | "unknown";

export type CashReconciliationInput = Readonly<{
  brokerCash: number | null;
  /** Snapshot time; receipts filled after this are not yet in `brokerCash`. */
  brokerObservedAt: string | null;
  declaredBaseline: number;
  receipts: readonly CashReconciliationReceipt[];
  adjustments?: readonly CashReconciliationAdjustment[];
  /** Broker-reported cash not yet settled; added to `brokerCash` when present. */
  brokerUnsettledCash?: number | null;
  /** Broker-reported commissions/fees for the window, as a positive magnitude. */
  brokerFees?: number | null;
  /**
   * Whether those fees were taken out of `brokerCash`. Defaults to `debited`, which is what a
   * real venue does; a paper venue that only recognizes fees must say `not_debited`.
   */
  feeTreatment?: CashFeeTreatment;
  /** Dividends, interest, financing charges and transfers; never a fill and never a fee. */
  cashFlows?: readonly FinanceCashFlow[];
  /** Evaluation time; defaults to `brokerObservedAt`. */
  asOf?: string | null;
  /** Absolute tolerance for "reconciled". Default 1. */
  tolerance?: number;
}>;

export type CashReconciliationClassification =
  | "reconciled"
  | "pending_settlement"
  | "unexplained_drift"
  | "no_broker_cash";

export type CashReconciliation = Readonly<{
  windowEnd: string | null;
  includedReceipts: number;
  /** Fills after the snapshot window, excluded from the cash flow (not a drift). */
  pendingReceipts: number;
  buyCash: number;
  sellCash: number;
  netCashFlow: number;
  /** Gross traded notional (multiplier-aware) for context, always non-negative. */
  tradedNotional: number;
  /** Non-trade cash the broker reported, by kind. `net` is their signed sum. */
  cashFlows: Readonly<{
    dividend: number;
    interest: number;
    financing: number;
    transfer: number;
    net: number;
  }>;
  impliedStartingCash: number | null;
  cashDrift: number | null;
  recordedAdjustments: number;
  brokerFees: number;
  /** The convention this reconciliation applied to `brokerFees`. */
  feeTreatment: CashFeeTreatment;
  /** The part of the drift no recorded adjustment, fee or unsettled cash explains. */
  unexplained: number | null;
  /**
   * Present only when `feeTreatment` is `unknown` and fees are non-zero: the residual the other
   * convention would produce. Reporting both is what keeps an unproven convention from being
   * decided by whichever arithmetic happens to be hard-coded.
   */
  unexplainedUnderAlternateFeeTreatment?: number;
  classification: CashReconciliationClassification;
  reasons: readonly string[];
}>;

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function parseTime(value: string | null | undefined): number | null {
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Decide how a fee should enter the model, from evidence rather than from a venue name.
 *
 * Call this with the residual of the same reconciliation run **without** a fee term. Three
 * shapes are distinguishable:
 *
 *  - the residual is already zero, so the fee is inside the recorded adjustments (or there is
 *    no fee to explain) — subtracting it again would create a residual equal to the fee;
 *  - the residual is exactly `-fees`, so the venue debited fees this book never recorded;
 *  - the broker itself says it recognizes fees without debiting them.
 *
 * Anything else stays `unknown`, and `reconcileCash` then reports both residuals instead of
 * choosing one.
 */
export function resolveCashFeeTreatment(params: {
  /** Broker-reported fee cash for the window, positive magnitude. */
  brokerFees: number;
  /** `unexplained` from the same reconciliation run with no fee term. `null` when unknown. */
  residualWithoutFee: number | null;
  /** Broker's own confirmation that it recognized fees without debiting them. */
  brokerReportsFeesNotDebited: boolean | null;
  tolerance?: number;
}): { treatment: CashFeeTreatment; reason: string } {
  const tolerance = params.tolerance ?? 1;
  const fees = Number.isFinite(params.brokerFees) ? Math.abs(params.brokerFees) : 0;
  const residual = params.residualWithoutFee;
  if (fees <= tolerance) {
    return { treatment: "not_debited", reason: "no fee cash in this window" };
  }
  if (residual === null) {
    return { treatment: "unknown", reason: "no residual to test the fee convention against" };
  }
  if (params.brokerReportsFeesNotDebited === true) {
    return {
      treatment: "not_debited",
      reason: "the broker confirms it recognized these fees without debiting cash",
    };
  }
  if (Math.abs(residual) <= tolerance) {
    return {
      treatment: "already_in_adjustments",
      reason:
        "cash already matches without a fee term, so the recorded adjustments contain the fee; " +
        "subtracting it again would manufacture a residual equal to it",
    };
  }
  if (Math.abs(residual + fees) <= tolerance) {
    return {
      treatment: "debited",
      reason:
        "the residual is exactly the fee cash, so this venue debited fees the book did not record",
    };
  }
  return {
    treatment: "unknown",
    reason: `neither convention explains the residual ${residual} against fees ${fees}`,
  };
}

export function reconcileCash(input: CashReconciliationInput): CashReconciliation {
  const tolerance = input.tolerance ?? 1;
  const windowEnd = input.asOf ?? input.brokerObservedAt ?? null;
  const windowEndMs = parseTime(windowEnd);

  let buyCash = 0;
  let sellCash = 0;
  let tradedNotional = 0;
  let includedReceipts = 0;
  let pendingReceipts = 0;

  for (const receipt of input.receipts) {
    const quantity = Number(receipt.quantity);
    const price = Number(receipt.price);
    if (!Number.isFinite(quantity) || !Number.isFinite(price) || quantity === 0) {
      continue;
    }
    const filledMs = parseTime(receipt.filledAt);
    // A fill that happened after the snapshot cannot be in that snapshot's cash. Counting
    // it would make a legitimate settlement lag look like an unexplained drift.
    if (windowEndMs !== null && filledMs !== null && filledMs > windowEndMs) {
      pendingReceipts += 1;
      continue;
    }
    const notional = Math.abs(quantity) * price * financeContractMultiplier(receipt.instrument);
    tradedNotional += notional;
    includedReceipts += 1;
    if (receipt.side === "buy") {
      buyCash += notional;
    } else {
      sellCash += notional;
    }
  }

  const netCashFlow = sellCash - buyCash;
  const brokerCash = Number.isFinite(input.brokerCash) ? (input.brokerCash as number) : null;
  const unsettled = Number.isFinite(input.brokerUnsettledCash)
    ? (input.brokerUnsettledCash as number)
    : 0;
  const fees = Number.isFinite(input.brokerFees) ? Math.abs(input.brokerFees as number) : 0;
  const feeTreatment = input.feeTreatment ?? "debited";
  const recordedAdjustments = round(
    (input.adjustments ?? []).reduce(
      (sum, adjustment) => sum + Number(adjustment.cashDelta ?? 0),
      0,
    ),
    2,
  );
  const cashFlowTotals = { dividend: 0, interest: 0, financing: 0, transfer: 0, net: 0 };
  for (const flow of input.cashFlows ?? []) {
    const amount = Number(flow.amount);
    if (!Number.isFinite(amount) || amount === 0) {
      continue;
    }
    if (flow.kind === "fee") {
      // Loud on purpose: fees travel through `brokerFees` + `feeTreatment` so their debit
      // convention is explicit. Summing them here as well would double-count them.
      throw new Error(
        "reconcileCash received a fee cash flow; report commissions through brokerFees",
      );
    }
    cashFlowTotals[flow.kind] += amount;
    cashFlowTotals.net += amount;
  }
  for (const key of ["dividend", "interest", "financing", "transfer", "net"] as const) {
    cashFlowTotals[key] = round(cashFlowTotals[key], 2);
  }

  const reasons: string[] = [];
  if (brokerCash === null) {
    reasons.push("broker cash unavailable");
    return {
      windowEnd,
      includedReceipts,
      pendingReceipts,
      buyCash: round(buyCash, 2),
      sellCash: round(sellCash, 2),
      netCashFlow: round(netCashFlow, 2),
      tradedNotional: round(tradedNotional, 2),
      cashFlows: cashFlowTotals,
      impliedStartingCash: null,
      cashDrift: null,
      recordedAdjustments,
      brokerFees: round(fees, 2),
      feeTreatment,
      unexplained: null,
      classification: "no_broker_cash",
      reasons,
    };
  }

  // Unsettled cash belongs to this account; ignoring it would understate the cash the
  // account actually controls.
  const effectiveBrokerCash = brokerCash + unsettled;
  const impliedStartingCash = round(effectiveBrokerCash - netCashFlow, 2);
  const cashDrift = round(impliedStartingCash - input.declaredBaseline, 2);
  /**
   * The modelled cash path: declared baseline, plus what the fills moved, plus the non-trade
   * flows the broker reported, plus the corrections recorded here, minus fees **when this
   * venue actually debits them**. `unexplained` is what the broker's cash has that this path
   * cannot account for, so a real venue's commissions stop showing up as a phantom withdrawal
   * and a paper venue's un-debited fees stop showing up as one either.
   */
  const expectedCash = (debited: boolean) =>
    round(
      input.declaredBaseline +
        netCashFlow +
        cashFlowTotals.net +
        recordedAdjustments -
        (debited ? fees : 0),
      2,
    );
  const unexplainedFor = (debited: boolean) =>
    round(effectiveBrokerCash - expectedCash(debited), 2);
  const unexplained = unexplainedFor(feeTreatment === "debited");
  const alternateUnexplained =
    feeTreatment === "unknown" && fees > 0 ? unexplainedFor(true) : undefined;

  let classification: CashReconciliationClassification;
  if (Math.abs(unexplained) <= tolerance) {
    classification = "reconciled";
  } else if (pendingReceipts > 0) {
    // The residual is consistent with fills that have not reached the snapshot yet.
    classification = "pending_settlement";
    reasons.push(`${pendingReceipts} fill(s) after the snapshot window are not yet in broker cash`);
  } else if (unsettled !== 0 && Math.abs(unexplained) <= Math.abs(unsettled) + tolerance) {
    classification = "pending_settlement";
    reasons.push("residual is within broker-reported unsettled cash");
  } else if (alternateUnexplained !== undefined && Math.abs(alternateUnexplained) <= tolerance) {
    // The residual is exactly the fees under the other convention. This is not a drift in the
    // book, but the venue's debit convention is still unproven, so it is not "reconciled" either.
    classification = "unexplained_drift";
    reasons.push(
      `fees ${round(fees, 2)} explain the residual only if this venue debits them; ` +
        "the debit convention is unproven for this account",
    );
  } else {
    classification = "unexplained_drift";
    reasons.push(`unexplained cash drift ${unexplained}`);
  }

  return {
    windowEnd,
    includedReceipts,
    pendingReceipts,
    buyCash: round(buyCash, 2),
    sellCash: round(sellCash, 2),
    netCashFlow: round(netCashFlow, 2),
    tradedNotional: round(tradedNotional, 2),
    cashFlows: cashFlowTotals,
    impliedStartingCash,
    cashDrift,
    recordedAdjustments,
    brokerFees: round(fees, 2),
    feeTreatment,
    unexplained,
    ...(alternateUnexplained === undefined
      ? {}
      : { unexplainedUnderAlternateFeeTreatment: alternateUnexplained }),
    classification,
    reasons,
  };
}
