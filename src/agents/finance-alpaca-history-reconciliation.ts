import {
  alpacaFillDirection,
  createFinanceCashMergerCollector,
  readAlpacaCashActivity,
  type FinanceCashMerger,
  isAlpacaTradeExecutionType,
  type AlpacaTradeExecutionType,
} from "./finance-alpaca-activity-contract.js";
import { readFinanceBrokerHistory } from "./finance-alpaca-history-sync.js";
import { caseflowFingerprint } from "./finance-caseflow.js";
import type { FinanceCashFlow } from "./finance-cash-reconciliation.js";
import type { FinanceExecutionReceipt } from "./finance-execution-adapter.js";
import { financeBrokerHistoryCoverage } from "./finance-history-sync-coverage.js";
import { readFinancePositionRecords } from "./finance-position-ledger.js";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function number(value: unknown): number | undefined {
  const candidate =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim().length > 0
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(candidate) ? candidate : undefined;
}

function positive(value: unknown): number | undefined {
  const candidate = number(value);
  return candidate !== undefined && candidate > 0 ? candidate : undefined;
}

function normalizeInstrument(value: string): string {
  const instrument = value.trim().toUpperCase();
  return /^[A-Z0-9]+USD$/u.test(instrument) && !instrument.includes("/")
    ? `${instrument.slice(0, -3)}/USD`
    : instrument;
}

function baseAsset(instrument: string): string | undefined {
  const [asset] = instrument.split("/");
  return asset && asset.length > 0 ? asset : undefined;
}

function timestamp(fact: Record<string, unknown>, allowDate: boolean): string | undefined {
  const transaction = text(fact.transaction_time);
  if (transaction && Number.isFinite(Date.parse(transaction))) {
    return new Date(transaction).toISOString();
  }
  const date = text(fact.date);
  if (allowDate && date && /^\d{4}-\d{2}-\d{2}$/u.test(date)) {
    const parsed = Date.parse(`${date}T00:00:00.000Z`);
    if (Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === date) {
      return `${date}T00:00:00.000Z`;
    }
  }
  return undefined;
}

export type FinanceBrokerFillObservation = Readonly<{
  activityId: string;
  orderId: string;
  executionType: AlpacaTradeExecutionType;
  instrument: string;
  side: "buy" | "sell";
  quantity: number;
  price: number;
  occurredAt: string;
  sourceFactRef: string;
}>;

export type FinanceBrokerFeeObservation = Readonly<{
  activityId: string;
  activityType: "FEE" | "CFEE";
  orderId?: string;
  instrument?: string;
  amount: number;
  currency: string;
  occurredAt: string;
  sourceFactRef: string;
}>;

export type FinanceBrokerPosition = Readonly<{
  instrument: string;
  quantity: number;
  averageCost: number;
  realizedPnl: number;
  appliedUsdFees: number;
}>;

export type FinanceBrokerHistoryReconciliation = Readonly<{
  accountId: string;
  venue: "alpaca:paper";
  /** Head of the same verified broker-history snapshot used for fills/fees. */
  sourceHeadRef?: string | null;
  historyStatus: "missing" | "incomplete" | "reconciled";
  positionsReconciled: boolean;
  /** True when fills and filled-order coverage are complete, even if a fee needs later allocation. */
  positionBaselineUsable: boolean;
  /** Sealed historical coverage, never a freshness claim about current broker holdings. */
  historyCoverage?: Readonly<{ from: string; through: string; accountCreatedAt: string }>;
  feesInterpreted: boolean;
  brokerFillCount: number;
  brokerFeeCount: number;
  invalidFillCount: number;
  invalidFeeCount: number;
  orderCount: number;
  filledOrderCount: number;
  ordersMissingFillActivityCount: number;
  matchedReceiptCount: number;
  unmatchedFillCount: number;
  appliedFeeCount: number;
  unappliedFeeCount: number;
  /** Fees deterministically applied to the net position baseline without an order id. */
  baselineAppliedFeeCount: number;
  /** Fees applied through an explicit order id and a matching fill. */
  orderAllocatedFeeCount: number;
  /** Instruments whose net quantity includes a deterministic account-scoped asset-fee adjustment. */
  assetFeeAdjustedInstruments: readonly string[];
  feeTotals: readonly Readonly<{ currency: string; amount: number }>[];
  positions: readonly FinanceBrokerPosition[];
  fills: readonly FinanceBrokerFillObservation[];
  fees: readonly FinanceBrokerFeeObservation[];
  /**
   * Non-trade cash decoded in the same pass: dividends, interest, financing and commissions.
   * The position projection consumes these directly, so it does not have to read the history
   * again — and so a book's income and its reconciliation cannot disagree about which
   * activities exist.
   */
  cashFlows: readonly FinanceCashFlow[];
  corporateSettlements?: readonly (FinanceCashMerger & {
    costBasis: number;
    settlementPnl: number;
    boundary: "corporate_settlement_not_order_fill_or_strategy_pnl";
  })[];
  invalidCorporateActionCount?: number;
  warnings: readonly string[];
}>;

type MutableBrokerPosition = {
  instrument: string;
  quantity: number;
  averageCost: number;
  realizedPnl: number;
  appliedUsdFees: number;
};

function round6(value: number): number {
  return Number(value.toFixed(6));
}

function applyFill(
  position: MutableBrokerPosition,
  signedQuantity: number,
  price: number,
  usdFee: number,
): void {
  const openQuantity = position.quantity;
  const fillQuantity = Math.abs(signedQuantity);
  const closing =
    Math.sign(openQuantity) === Math.sign(signedQuantity)
      ? 0
      : Math.min(Math.abs(openQuantity), Math.abs(signedQuantity));
  const closingFee = fillQuantity === 0 ? 0 : (usdFee * closing) / fillQuantity;
  const openingFee = usdFee - closingFee;
  if (closing > 0) {
    position.realizedPnl +=
      closing * (price - position.averageCost) * Math.sign(openQuantity) - closingFee;
  }
  const nextQuantity = openQuantity + signedQuantity;
  const sameSide = Math.sign(nextQuantity) === Math.sign(openQuantity) && openQuantity !== 0;
  if (nextQuantity === 0) {
    position.averageCost = 0;
  } else if (closing > 0 && sameSide) {
    // A partial close does not change the cost of the remaining quantity.
  } else if (closing === 0 && sameSide) {
    position.averageCost =
      (Math.abs(openQuantity) * position.averageCost +
        Math.abs(signedQuantity) * price +
        Math.sign(signedQuantity) * openingFee) /
      (Math.abs(openQuantity) + Math.abs(signedQuantity));
  } else {
    position.averageCost =
      price + (Math.sign(signedQuantity) * openingFee) / Math.abs(nextQuantity);
  }
  position.quantity = nextQuantity;
  position.appliedUsdFees += usdFee;
}

function parseFill(fact: Record<string, unknown>): FinanceBrokerFillObservation {
  const activityId = text(fact.id);
  const orderId = text(fact.order_id);
  const instrument = text(fact.symbol);
  const side = alpacaFillDirection(fact.side);
  const executionType = fact.type;
  const quantity = positive(fact.qty);
  const price = positive(fact.price);
  const occurredAt = timestamp(fact, false);
  if (
    !activityId ||
    !orderId ||
    !isAlpacaTradeExecutionType(executionType) ||
    !instrument ||
    side === undefined ||
    quantity === undefined ||
    price === undefined ||
    !occurredAt
  ) {
    throw new Error(
      "FILL requires id, order_id, execution type, symbol, side, qty, price and transaction_time",
    );
  }
  return {
    activityId,
    orderId,
    executionType,
    instrument: normalizeInstrument(instrument),
    side,
    quantity,
    price,
    occurredAt,
    sourceFactRef: caseflowFingerprint(fact),
  };
}

function parseFee(fact: Record<string, unknown>): FinanceBrokerFeeObservation {
  const activityId = text(fact.id);
  const activityType = text(fact.activity_type);
  const instrument = text(fact.symbol);
  const orderId = text(fact.order_id);
  const normalizedInstrument = instrument ? normalizeInstrument(instrument) : undefined;
  const description = text(fact.description)?.toLowerCase() ?? "";
  const rawQuantity = number(fact.qty);
  const nonUsdCryptoFee =
    activityType === "CFEE" &&
    (description.includes("non usd") || (rawQuantity !== undefined && rawQuantity !== 0));
  if (
    (fact.qty !== undefined && rawQuantity === undefined) ||
    (nonUsdCryptoFee && rawQuantity === undefined)
  ) {
    throw new Error("fee asset quantity unavailable");
  }
  const rawAmount = number(fact.net_amount);
  const amount = nonUsdCryptoFee
    ? Math.abs(rawQuantity!)
    : rawAmount === undefined
      ? undefined
      : Math.abs(rawAmount);
  const currency = nonUsdCryptoFee
    ? normalizedInstrument
      ? baseAsset(normalizedInstrument)
      : undefined
    : (text(fact.currency) ?? text(fact.asset));
  const occurredAt = timestamp(
    {
      ...fact,
      ...(fact.transaction_time === undefined && fact.created_at !== undefined
        ? { transaction_time: fact.created_at }
        : {}),
    },
    true,
  );
  if (
    !activityId ||
    (activityType !== "FEE" && activityType !== "CFEE") ||
    amount === undefined ||
    amount <= 0 ||
    !currency ||
    !occurredAt
  ) {
    throw new Error("fee requires id, net_amount, currency/asset and transaction_time/date");
  }
  return {
    activityId,
    activityType,
    ...(orderId ? { orderId } : {}),
    ...(normalizedInstrument ? { instrument: normalizedInstrument } : {}),
    amount,
    currency: currency.toUpperCase(),
    occurredAt,
    sourceFactRef: caseflowFingerprint(fact),
  };
}

function receiptOrderIds(receipts: readonly FinanceExecutionReceipt[]): Set<string> {
  return new Set(
    receipts.flatMap((receipt) => {
      const orderId = receipt.fill.terminalOrderIdentity?.orderId;
      return receipt.adapterKind === "venue" && orderId ? [orderId] : [];
    }),
  );
}

/**
 * Reconcile verified account-scoped Alpaca activities without turning them into execution
 * receipts. The projection is deliberately separate from the receipt chain: old fills have no
 * run authorization, but they are still useful for cost, fee and historical-position context.
 */
export async function reconcileFinanceBrokerHistory(
  directory: string,
  accountId: string,
  /** Reuse only a matching observation from this caller's current read; never cache across runs. */
  observedHistory?: Awaited<ReturnType<typeof readFinanceBrokerHistory>>,
  options: { signal?: AbortSignal; requiredThrough?: string } = {},
): Promise<FinanceBrokerHistoryReconciliation> {
  options.signal?.throwIfAborted();
  if (
    observedHistory &&
    (observedHistory.directory !== directory ||
      observedHistory.accountId !== accountId ||
      observedHistory.venue !== "alpaca:paper")
  ) {
    throw new Error("broker history observation scope mismatch");
  }
  const requiredStreams = ["orders", "activities", "sync_receipt"];
  if (
    observedHistory?.streamScope &&
    requiredStreams.some((stream) => !observedHistory.streamScope?.includes(stream))
  ) {
    throw new Error("broker history observation requires orders, activities and sync receipts");
  }
  const raw =
    observedHistory ??
    (await readFinanceBrokerHistory(directory, accountId, {
      streams: ["orders", "activities", "sync_receipt"],
      signal: options.signal,
    }));
  options.signal?.throwIfAborted();
  const activities = raw.facts.filter(({ stream }) => stream === "activities");
  const orders = raw.facts.filter(({ stream }) => stream === "orders");
  const fills: FinanceBrokerFillObservation[] = [];
  const fees: FinanceBrokerFeeObservation[] = [];
  /**
   * Non-trade cash this pass already decoded. The position projection needs exactly these to
   * attribute dividends, financing and commissions, and reading the history a second time to
   * get them doubled the cost of every book read. One pass, two products.
   */
  const cashFlows: FinanceCashFlow[] = [];
  const feeCoverageTimes: string[] = [];
  let invalidFillCount = 0;
  let invalidFeeCount = 0;
  let invalidCorporateActionCount = 0;
  const mergers = createFinanceCashMergerCollector(new Date().toISOString());
  const warnings: string[] = [
    "Broker history is account-scoped Alpaca paper evidence; it is not current account equity and does not authorize orders.",
  ];
  for (const { fact } of activities) {
    const activityType = text(fact.activity_type);
    try {
      if (activityType === "FILL") {
        fills.push(parseFill(fact));
      } else if (activityType === "FEE" || activityType === "CFEE") {
        const fee = parseFee(fact);
        fees.push(fee);
        // A native business date cannot prove occurrence before an intraday cutoff.
        feeCoverageTimes.push(
          fact.transaction_time === undefined && fact.created_at === undefined
            ? `${String(fact.date)}T23:59:59.999Z`
            : fee.occurredAt,
        );
        // `parseFee` normalizes to a positive magnitude because a fee *is* a cost; the cash
        // flow needs the broker's own sign, so the raw debit decides whether this row is a
        // charge at all. A positive `net_amount` is a correction this model does not book.
        const rawAmount = Number(fact.net_amount);
        if (Number.isFinite(rawAmount) && rawAmount < 0 && fee.currency === "USD") {
          cashFlows.push({
            kind: "fee",
            amount: -fee.amount,
            activityId: fee.activityId,
            ...(fee.instrument === undefined ? {} : { instrument: fee.instrument }),
          });
        } else if (Number.isFinite(rawAmount) && rawAmount > 0) {
          warnings.push(`${fee.activityId} fee credit is not modelled as a cash flow`);
        }
      } else if (activityType === "MA") {
        mergers.observe(fact, caseflowFingerprint(fact));
      } else {
        // Dividends, interest, financing and transfers: not a fill, but cash the projection
        // has to explain. Fees are handled above and appended from the parsed observation, so
        // the same commission cannot enter twice.
        const cash = readAlpacaCashActivity(fact);
        if (cash.ok) {
          if (cash.activity.kind !== "fee") {
            cashFlows.push({
              kind: cash.activity.kind,
              amount: cash.activity.amount,
              activityId: cash.activity.activityId,
              ...(cash.activity.instrument === undefined
                ? {}
                : { instrument: cash.activity.instrument }),
            });
          }
        } else if (cash.reason !== "not_a_cash_activity") {
          warnings.push(`${activityType || "unknown"} cash activity excluded: ${cash.reason}`);
        }
      }
    } catch (error) {
      if (activityType === "FILL") {
        invalidFillCount += 1;
      } else if (activityType === "FEE" || activityType === "CFEE") {
        invalidFeeCount += 1;
      } else if (activityType === "MA") {
        invalidCorporateActionCount += 1;
      }
      warnings.push(
        `${activityType || "unknown"} activity excluded: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  fills.sort((left, right) =>
    left.occurredAt === right.occurredAt
      ? left.activityId.localeCompare(right.activityId)
      : left.occurredAt.localeCompare(right.occurredAt),
  );
  fees.sort((left, right) =>
    left.occurredAt === right.occurredAt
      ? left.activityId.localeCompare(right.activityId)
      : left.occurredAt.localeCompare(right.occurredAt),
  );

  const feeTotals = new Map<string, number>();
  for (const fee of fees) {
    feeTotals.set(fee.currency, (feeTotals.get(fee.currency) ?? 0) + fee.amount);
  }
  const usdFeesByOrder = new Map<string, FinanceBrokerFeeObservation[]>();
  const feesByOrder = new Map<string, FinanceBrokerFeeObservation[]>();
  for (const fee of fees) {
    if (fee.orderId) {
      feesByOrder.set(fee.orderId, [...(feesByOrder.get(fee.orderId) ?? []), fee]);
    }
    if (fee.currency === "USD" && fee.orderId) {
      usdFeesByOrder.set(fee.orderId, [...(usdFeesByOrder.get(fee.orderId) ?? []), fee]);
    }
  }
  const fillsByOrder = new Map<string, FinanceBrokerFillObservation[]>();
  for (const fill of fills) {
    fillsByOrder.set(fill.orderId, [...(fillsByOrder.get(fill.orderId) ?? []), fill]);
  }
  const appliedFeeIds = new Set<string>();
  const byInstrument = new Map<string, MutableBrokerPosition>();
  const merged = mergers.finish();
  invalidCorporateActionCount += merged.issues.length;
  warnings.push(...merged.issues);
  const mergerEvents = merged.events.toSorted((a, b) =>
    (a.occurredAt ?? a.observedAt).localeCompare(b.occurredAt ?? b.observedAt),
  );
  const corporateSettlements: NonNullable<
    FinanceBrokerHistoryReconciliation["corporateSettlements"]
  >[number][] = [];
  const applyMerger = (event: FinanceCashMerger) => {
    // created_at proves posting, not effective trade time. Same-day fills need exact timing.
    const ambiguous =
      event.occurredAt === undefined
        ? event.businessDate === undefined ||
          fills.some(
            (fill) =>
              fill.instrument === event.instrument &&
              fill.occurredAt >= event.businessDate! + "T00:00:00.000Z" &&
              fill.occurredAt <= event.observedAt,
          )
        : fills.some(
            (fill) => fill.instrument === event.instrument && fill.occurredAt === event.occurredAt,
          );
    const position = byInstrument.get(event.instrument),
      removed = -event.quantity;
    if (ambiguous || !position || position.quantity < removed - 1e-10) {
      invalidCorporateActionCount++;
      warnings.push(
        `cash merger ${event.groupId}: effective timing or recorded holding unavailable; position baseline held`,
      );
      return;
    }
    const costBasis = position.averageCost * removed;
    position.quantity += event.quantity;
    if (Math.abs(position.quantity) <= 1e-10) {
      position.quantity = 0;
      position.averageCost = 0;
    }
    corporateSettlements.push({
      ...event,
      costBasis: round6(costBasis),
      settlementPnl: round6(event.cash - costBasis),
      boundary: "corporate_settlement_not_order_fill_or_strategy_pnl",
    });
    // Preserve ordinary realized trade PnL and fills; this settlement is a separate outcome.
  };
  let mergerIndex = 0;
  for (const fill of fills) {
    while (
      mergerIndex < mergerEvents.length &&
      (mergerEvents[mergerIndex].occurredAt ?? mergerEvents[mergerIndex].observedAt) <=
        fill.occurredAt
    ) {
      applyMerger(mergerEvents[mergerIndex++]);
    }
    const position = byInstrument.get(fill.instrument) ?? {
      instrument: fill.instrument,
      quantity: 0,
      averageCost: 0,
      realizedPnl: 0,
      appliedUsdFees: 0,
    };
    const orderQuantity = (fillsByOrder.get(fill.orderId) ?? []).reduce(
      (sum, item) => sum + item.quantity,
      0,
    );
    const linkedFees = feesByOrder.get(fill.orderId) ?? [];
    for (const fee of linkedFees) {
      appliedFeeIds.add(fee.activityId);
    }
    const feeRatio = orderQuantity > 0 ? fill.quantity / orderQuantity : 0;
    const usdFee =
      (usdFeesByOrder.get(fill.orderId) ?? []).reduce((sum, fee) => sum + fee.amount, 0) * feeRatio;
    const asset = baseAsset(fill.instrument);
    const assetFee =
      asset === undefined
        ? 0
        : linkedFees
            .filter((fee) => fee.currency === asset)
            .reduce((sum, fee) => sum + fee.amount, 0) * feeRatio;
    const signedQuantity =
      fill.side === "buy" ? fill.quantity - assetFee : -(fill.quantity + assetFee);
    if (!Number.isFinite(signedQuantity) || signedQuantity === 0) {
      invalidFillCount += 1;
      warnings.push(`${fill.activityId} fill quantity is fully consumed by a linked asset fee`);
      continue;
    }
    // A fee paid in the traded base asset changes the net units received or delivered.
    // Preserve cash notional by adjusting the per-unit basis before applying USD fees.
    const effectivePrice = (fill.price * fill.quantity) / Math.abs(signedQuantity);
    applyFill(position, signedQuantity, effectivePrice, usdFee);
    byInstrument.set(fill.instrument, position);
  }

  while (mergerIndex < mergerEvents.length) {
    applyMerger(mergerEvents[mergerIndex++]);
  }

  // Alpaca CFEE rows can omit order_id while still identifying the traded symbol and the fee
  // asset. Apply those fees to the account-level quantity baseline only; preserve the missing
  // order-level linkage as an explicit warning instead of manufacturing an order id.
  const unlinkedAssetFees = new Map<
    string,
    { amount: number; count: number; activityIds: string[] }
  >();
  for (const fee of fees) {
    const asset = fee.instrument ? baseAsset(fee.instrument) : undefined;
    if (!fee.orderId && asset !== undefined && fee.currency === asset) {
      const previous = unlinkedAssetFees.get(fee.instrument!);
      unlinkedAssetFees.set(fee.instrument!, {
        amount: (previous?.amount ?? 0) + fee.amount,
        count: (previous?.count ?? 0) + 1,
        activityIds: [...(previous?.activityIds ?? []), fee.activityId],
      });
    }
  }
  const assetFeeAdjustedInstruments: string[] = [];
  for (const [instrument, fee] of unlinkedAssetFees) {
    const position = byInstrument.get(instrument);
    if (!position || position.quantity === 0) {
      warnings.push(
        `${fee.count} unlinked ${baseAsset(instrument) ?? "asset"} fee(s) could not adjust ${instrument}: no open quantity baseline`,
      );
      continue;
    }
    const adjusted = position.quantity - Math.sign(position.quantity) * fee.amount;
    if (!Number.isFinite(adjusted) || Math.sign(adjusted) !== Math.sign(position.quantity)) {
      warnings.push(
        `${fee.count} unlinked asset fee(s) could not adjust ${instrument}: fee exceeds the projected quantity`,
      );
      continue;
    }
    position.quantity = adjusted;
    for (const activityId of fee.activityIds) {
      appliedFeeIds.add(activityId);
    }
    assetFeeAdjustedInstruments.push(instrument);
    warnings.push(
      `${fee.count} unlinked asset fee(s) applied to the ${instrument} quantity baseline; order-level fee linkage remains unproven`,
    );
  }

  const records = await readFinancePositionRecords(directory);
  const scopedReceipts = records.receipts.filter(
    (receipt) => receipt.accountId === accountId && receipt.venue === "alpaca:paper",
  );
  const orderIds = receiptOrderIds(scopedReceipts);
  const matchedReceiptCount = fills.filter((fill) => orderIds.has(fill.orderId)).length;
  const unmatchedFillCount = fills.length - matchedReceiptCount;

  const filledOrderIds = new Set(
    orders.flatMap(({ fact }) => {
      const id = text(fact.id);
      const filledQuantity = number(fact.filled_qty);
      const status = text(fact.status);
      return id &&
        ((filledQuantity ?? 0) > 0 || status === "filled" || status === "partially_filled")
        ? [id]
        : [];
    }),
  );
  const fillOrderIds = new Set(fills.map((fill) => fill.orderId));
  const ordersMissingFillActivityCount = [...filledOrderIds].filter(
    (orderId) => !fillOrderIds.has(orderId),
  ).length;
  const feeTotalsResult = [...feeTotals]
    .map(([currency, amount]) => ({ currency, amount: round6(amount) }))
    .toSorted((left, right) => left.currency.localeCompare(right.currency));
  const positions = [...byInstrument.values()]
    .map((position) => ({
      instrument: position.instrument,
      quantity: round6(position.quantity),
      averageCost: round6(position.averageCost),
      realizedPnl: round6(position.realizedPnl),
      appliedUsdFees: round6(position.appliedUsdFees),
    }))
    .toSorted((left, right) => left.instrument.localeCompare(right.instrument));
  const appliedFeeCount = appliedFeeIds.size;
  const unappliedFeeCount = fees.length - appliedFeeCount;
  const baselineAppliedFeeCount = [...unlinkedAssetFees.values()].reduce(
    (sum, fee) =>
      sum + fee.activityIds.filter((activityId) => appliedFeeIds.has(activityId)).length,
    0,
  );
  const orderAllocatedFeeCount = fees.filter(
    (fee) => fee.orderId !== undefined && appliedFeeIds.has(fee.activityId),
  ).length;
  const historyCoverage = financeBrokerHistoryCoverage(
    raw.latestSyncReceipt,
    accountId,
    [
      ...fills.map((fill) => fill.occurredAt),
      ...feeCoverageTimes,
      ...mergerEvents.map((event) => event.occurredAt ?? `${event.businessDate}T23:59:59.999Z`),
      ...scopedReceipts.map((receipt) => receipt.fill.filledAt),
    ],
    options.requiredThrough,
  );
  const complete = historyCoverage !== undefined;
  warnings.push(
    historyCoverage
      ? `Historical position coverage ends at ${historyCoverage.through}; current broker holdings require a fresh account reconciliation`
      : "history_not_complete_from_account_inception_through_required_cutoff",
  );
  const historyStatus =
    raw.observationCount === 0
      ? "missing"
      : complete &&
          invalidFillCount === 0 &&
          invalidFeeCount === 0 &&
          invalidCorporateActionCount === 0 &&
          ordersMissingFillActivityCount === 0 &&
          unappliedFeeCount === 0
        ? "reconciled"
        : "incomplete";
  const positionsReconciled = historyStatus === "reconciled";
  const positionBaselineUsable =
    complete &&
    invalidFeeCount === 0 &&
    invalidFillCount === 0 &&
    invalidCorporateActionCount === 0 &&
    ordersMissingFillActivityCount === 0;
  const feesInterpreted = historyStatus === "reconciled" && unappliedFeeCount === 0;
  if (unmatchedFillCount > 0) {
    warnings.push(
      `${unmatchedFillCount} broker fill(s) have no matching durable execution receipt; they remain historical projection only`,
    );
  }
  if (unappliedFeeCount > 0) {
    warnings.push(`${unappliedFeeCount} fee(s) were totaled but not allocated to a USD order fill`);
  }
  if (ordersMissingFillActivityCount > 0) {
    warnings.push(
      `${ordersMissingFillActivityCount} filled/partially-filled order(s) have no FILL activity; position projection is incomplete`,
    );
  }
  return Object.freeze({
    accountId,
    venue: "alpaca:paper",
    sourceHeadRef: raw.headRef,
    historyStatus,
    positionsReconciled,
    positionBaselineUsable,
    ...(historyCoverage ? { historyCoverage: Object.freeze(historyCoverage) } : {}),
    feesInterpreted,
    brokerFillCount: fills.length,
    brokerFeeCount: fees.length,
    invalidFillCount,
    invalidFeeCount,
    orderCount: orders.length,
    filledOrderCount: filledOrderIds.size,
    ordersMissingFillActivityCount,
    matchedReceiptCount,
    unmatchedFillCount,
    appliedFeeCount,
    unappliedFeeCount,
    baselineAppliedFeeCount,
    orderAllocatedFeeCount,
    assetFeeAdjustedInstruments: Object.freeze(assetFeeAdjustedInstruments.toSorted()),
    feeTotals: Object.freeze(feeTotalsResult),
    positions: Object.freeze(positions),
    fills: Object.freeze(fills),
    fees: Object.freeze(fees),
    cashFlows: Object.freeze(cashFlows),
    ...(corporateSettlements.length > 0
      ? { corporateSettlements: Object.freeze(corporateSettlements) }
      : {}),
    ...(invalidCorporateActionCount > 0 ? { invalidCorporateActionCount } : {}),
    warnings: Object.freeze(warnings),
  });
}
