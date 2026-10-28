import {
  financeReadFailureDiagnostic,
  type FinanceReadFailureDiagnostic,
} from "./finance-alpaca-safety-transport.js";
import { FinanceHttpBodyAbortError } from "./finance-http-body.js";
/** Working sell stops reserve inventory; they are neither new entry orders nor free inventory. */
export type FinanceProtectiveOrder = Readonly<{
  id: string;
  quantity: number;
  stopPrice: number;
  /** Missing is the legacy stop-order representation. */
  orderType?: "stop" | "stop_limit";
  limitPrice?: number;
}>;

export function classifyFinanceProtectionOrders(
  orders: readonly Record<string, unknown>[],
  positions: ReadonlyMap<string, number>,
  now = Date.now(),
) {
  const reserved = new Map<string, number>();
  /** Buy-to-cover stops reserve short inventory; kept separate from long sell stops. */
  const reservedBuy = new Map<string, number>();
  const protective: (FinanceProtectiveOrder & {
    instrument: string;
    orderType: "stop" | "stop_limit";
  })[] = [];
  const protectiveBuy: (FinanceProtectiveOrder & {
    instrument: string;
    orderType: "stop" | "stop_limit";
  })[] = [];
  const unresolved: string[] = [];
  const seen = new Set<string>();
  for (const order of orders) {
    const id = typeof order.id === "string" ? order.id : "";
    const rawInstrument = typeof order.symbol === "string" ? order.symbol : "";
    // Broker crypto orders may use BTCUSD while the position owner supplies BTC/USD.
    // An exact holding wins; resolve an alias only against an existing position.
    const cryptoInstrument = /^[A-Z0-9]+USD$/.test(rawInstrument)
      ? `${rawInstrument.slice(0, -3)}/USD`
      : "";
    const instrument =
      !positions.has(rawInstrument) && positions.has(cryptoInstrument)
        ? cryptoInstrument
        : rawInstrument;
    const qty = Number(order.qty),
      filled = Number(order.filled_qty),
      stop = Number(order.stop_price),
      orderType = order.type,
      limit =
        order.limit_price === undefined || order.limit_price === null
          ? undefined
          : Number(order.limit_price);
    const held = positions.get(instrument);
    // A sell stop protects a long; a buy stop protects a short. The sign of the held
    // quantity decides which one this order can be; anything else stays unresolved.
    const isLongProtection = order.side === "sell" && held !== undefined && held > 0;
    const isShortProtection = order.side === "buy" && held !== undefined && held < 0;
    if (
      ![order.qty, order.filled_qty, order.stop_price].every(
        (value) => typeof value === "number" || (typeof value === "string" && value.trim() !== ""),
      ) ||
      !id.trim() ||
      seen.has(id) ||
      !instrument ||
      (!isLongProtection && !isShortProtection) ||
      (orderType !== "stop" && orderType !== "stop_limit") ||
      (orderType === "stop" && limit !== undefined) ||
      (orderType === "stop_limit" &&
        (!(
          typeof order.limit_price === "number" ||
          (typeof order.limit_price === "string" && order.limit_price.trim() !== "")
        ) ||
          !Number.isFinite(limit) ||
          limit! <= 0 ||
          (isLongProtection ? limit! > stop : limit! < stop))) ||
      order.status !== "new" ||
      order.time_in_force !== "gtc" ||
      !Number.isFinite(qty) ||
      qty <= 0 ||
      filled !== 0 ||
      !Number.isFinite(stop) ||
      stop <= 0 ||
      (order.expires_at !== undefined &&
        (typeof order.expires_at !== "string" || !(Date.parse(order.expires_at) > now))) ||
      (order.legs !== undefined &&
        order.legs !== null &&
        (!Array.isArray(order.legs) || order.legs.length !== 0))
    ) {
      unresolved.push(id || "missing-order-id");
      continue;
    }
    seen.add(id);
    const target = isShortProtection ? reservedBuy : reserved;
    const total = (target.get(instrument) ?? 0) + qty;
    const capacity = isShortProtection ? Math.abs(held) : held;
    if (!Number.isFinite(capacity) || total > capacity + 1e-10) {
      unresolved.push(id);
      continue;
    }
    target.set(instrument, total);
    (isShortProtection ? protectiveBuy : protective).push({
      id,
      instrument,
      quantity: qty,
      stopPrice: stop,
      orderType,
      ...(orderType === "stop_limit" ? { limitPrice: limit! } : {}),
    });
  }
  // Order validity alone says nothing about holdings with no recognized stop.
  // This is observed order coverage, not a guarantee of exit price or loss.
  const coverage = [...positions].map(([instrument, held]) => {
    const size = Math.abs(held);
    const supported = Number.isFinite(held) && held !== 0;
    const reservedForSide =
      held > 0
        ? (reserved.get(instrument) ?? 0)
        : held < 0
          ? (reservedBuy.get(instrument) ?? 0)
          : 0;
    const recognizedStopQuantity = supported ? Math.min(size, reservedForSide) : 0;
    const uncoveredQuantity = supported ? Math.max(0, size - recognizedStopQuantity) : null;
    return {
      instrument,
      positionQuantity: Number.isFinite(held) ? held : null,
      recognizedStopQuantity,
      uncoveredQuantity,
      status: !supported
        ? ("unsupported_position" as const)
        : uncoveredQuantity === 0
          ? ("covered" as const)
          : recognizedStopQuantity > 0
            ? ("partial" as const)
            : ("no_recognized_stop" as const),
    };
  });
  return { reserved, reservedBuy, protective, protectiveBuy, unresolved, coverage };
}

export function planFinanceProtectedReduction(input: {
  /** Absolute size of the position being reduced, never a signed holding. */
  positionQuantity: number;
  reduceQuantity: number;
  /** The reducing order's side; sell exits a long, buy covers a short. */
  side?: "sell" | "buy";
  protective: readonly FinanceProtectiveOrder[];
}) {
  const side = input.side ?? "sell";
  const reserved = input.protective.reduce((sum, order) => sum + order.quantity, 0);
  if (
    !Number.isFinite(input.positionQuantity) ||
    !Number.isFinite(input.reduceQuantity) ||
    input.reduceQuantity <= 0 ||
    input.reduceQuantity > input.positionQuantity ||
    reserved > input.positionQuantity ||
    input.protective.some(
      (order) =>
        !order.id.trim() ||
        !Number.isFinite(order.quantity) ||
        order.quantity <= 0 ||
        !Number.isFinite(order.stopPrice) ||
        order.stopPrice <= 0 ||
        ![undefined, "stop", "stop_limit"].includes(order.orderType) ||
        ((order.orderType ?? "stop") === "stop" && order.limitPrice !== undefined) ||
        ((order.orderType ?? "stop") === "stop_limit" &&
          (!Number.isFinite(order.limitPrice) ||
            order.limitPrice! <= 0 ||
            // A sell stop-limit must not chase below its trigger; a buy-to-cover
            // stop-limit must not cap below its trigger.
            (side === "buy"
              ? order.limitPrice! < order.stopPrice
              : order.limitPrice! > order.stopPrice))),
    )
  ) {
    throw new Error("invalid protected reduction");
  }
  const free = input.positionQuantity - reserved;
  return {
    status:
      input.reduceQuantity <= free ? ("ready" as const) : ("protection_change_required" as const),
    freeQuantity: free,
    requestedQuantity: input.reduceQuantity,
    remainingQuantity: input.positionQuantity - input.reduceQuantity,
    // Cancellation acknowledgement is not cancellation completion. The controller must
    // re-read fills/positions and re-size, rather than reuse this pre-cancellation amount.
    conflictingOrderIds:
      input.reduceQuantity > free ? input.protective.map((order) => order.id) : [],
    requiresTerminalCancellationAndFreshPosition: input.reduceQuantity > free,
  };
}

export const FINANCE_PROTECTED_REDUCTION_STAGES = [
  "read_protection",
  "cancel_protection",
  "verify_cancellation",
  "verify_position",
  "execute_reduction",
  /** Historical long-only name, retained so persisted receipts still parse. */
  "execute_sell",
  "validate_fill",
  "verify_rejected_position",
  "verify_remaining_position",
  "restore_protection",
] as const;
export type FinanceProtectedReductionDiagnostic = Readonly<{
  stage: (typeof FINANCE_PROTECTED_REDUCTION_STAGES)[number];
  cancellationConfirmed: boolean;
  /** The reduce-side callback was entered; this does not attest an HTTP submission. */
  sellExecutionEntered: boolean;
  /** Which order reduced the position. Absent only on historical long-only receipts. */
  reductionSide?: "sell" | "buy";
  filledQuantity?: number;
  protectionRestored: boolean;
  readFailure?: FinanceReadFailureDiagnostic;
  cancelled?: boolean;
  /** Host request invocation, never broker acceptance or fill confirmation. */
  orderRequestState?: "not_started" | "invoked" | "unknown";
}>;

/** Bounded host observations only; raw errors remain transient causes. */
export class FinanceProtectedReductionError extends Error {
  readonly diagnostic: FinanceProtectedReductionDiagnostic;
  constructor(message: string, cause: unknown, diagnostic: FinanceProtectedReductionDiagnostic) {
    super(message, { cause });
    if (
      !FINANCE_PROTECTED_REDUCTION_STAGES.includes(diagnostic.stage) ||
      typeof diagnostic.cancellationConfirmed !== "boolean" ||
      typeof diagnostic.sellExecutionEntered !== "boolean" ||
      typeof diagnostic.protectionRestored !== "boolean" ||
      (diagnostic.reductionSide !== undefined &&
        !["sell", "buy"].includes(diagnostic.reductionSide)) ||
      (diagnostic.orderRequestState !== undefined &&
        !["not_started", "invoked", "unknown"].includes(diagnostic.orderRequestState)) ||
      (diagnostic.filledQuantity !== undefined &&
        (!Number.isFinite(diagnostic.filledQuantity) || diagnostic.filledQuantity < 0))
    ) {
      throw new Error("invalid protected reduction diagnostic");
    }
    const pending: unknown[] = [cause];
    let cancelled = false;
    for (let n = 0; pending.length && n < 8; n++) {
      const item = pending.shift();
      if (
        item instanceof FinanceHttpBodyAbortError ||
        (item instanceof Error && ["AbortError", "TimeoutError"].includes(item.name))
      ) {
        cancelled = true;
      }
      if (item && typeof item === "object" && "cause" in item) {
        pending.push(item.cause);
      }
    }
    this.name = "FinanceProtectedReductionError";
    this.diagnostic = Object.freeze({
      stage: diagnostic.stage,
      cancellationConfirmed: diagnostic.cancellationConfirmed,
      sellExecutionEntered: diagnostic.sellExecutionEntered,
      ...(diagnostic.reductionSide === undefined
        ? {}
        : { reductionSide: diagnostic.reductionSide }),
      ...(diagnostic.filledQuantity === undefined
        ? {}
        : { filledQuantity: diagnostic.filledQuantity }),
      protectionRestored: diagnostic.protectionRestored,
      ...(cause !== undefined ? { readFailure: financeReadFailureDiagnostic(cause) } : {}),
      ...(cancelled ? { cancelled: true } : {}),
      ...(diagnostic.orderRequestState ? { orderRequestState: diagnostic.orderRequestState } : {}),
    });
  }
}

/** Runs inside the shared execution account lock and after its durable claim.
 * Whole-position coverage by one or more stops is supported: every stop is read,
 * cancelled and verified before the reducing order, then any remainder is re-armed
 * as one merged stop at the tightest cancelled stop price. A sell exits a long and
 * cancels sell stops; a buy covers a short and cancels buy-to-cover stops. Partial or
 * ambiguous books remain unresolved. */
export async function executeFinanceProtectedReduction<
  T extends { filledQuantity: number },
>(options: {
  instrument: string;
  /** Absolute position size, never a signed holding. */
  positionQuantity: number;
  reduceQuantity: number;
  /** The reducing order's side; defaults to the long-only sell path. */
  side?: "sell" | "buy";
  protections: readonly FinanceProtectiveOrder[];
  signal: AbortSignal;
  readStop: (id: string) => Promise<{
    id: string;
    status: string;
    filledQuantity: number;
    quantity: number;
    stopPrice: number;
    orderType?: "stop" | "stop_limit";
    limitPrice?: number;
    instrument: string;
  }>;
  cancelStop: (id: string) => Promise<void>;
  readPosition: () => Promise<number>;
  execute: () => Promise<T>;
  isDefinitelyRejected?: (error: unknown) => boolean;
  describeOrderRequestState?: (
    error: unknown,
  ) => FinanceProtectedReductionDiagnostic["orderRequestState"];
  restoreProtection: (
    quantity: number,
    stopPrice: number,
    orderType: "stop" | "stop_limit",
    limitPrice?: number,
  ) => Promise<void>;
}) {
  const { protections, signal } = options;
  const side = options.side ?? "sell";
  if (
    !protections.length ||
    new Set(protections.map((order) => order.id)).size !== protections.length ||
    protections.reduce((sum, order) => sum + order.quantity, 0) !== options.positionQuantity
  ) {
    throw new Error("protected reduction requires whole-position protection coverage");
  }
  planFinanceProtectedReduction({
    positionQuantity: options.positionQuantity,
    reduceQuantity: options.reduceQuantity,
    side,
    protective: protections,
  });
  // A single merged stop is restored deliberately: the venue protection identity is
  // fixed per intent, so re-arming several orders would collide with its client id.
  // A long keeps the highest stop; a short keeps the lowest buy-to-cover trigger.
  const tightest = protections.reduce((best, order) =>
    (side === "buy" ? order.stopPrice < best.stopPrice : order.stopPrice > best.stopPrice)
      ? order
      : best,
  );
  const tightestType = tightest.orderType ?? "stop";
  let stage: FinanceProtectedReductionDiagnostic["stage"] = "read_protection";
  let cancellationConfirmed = false,
    sellExecutionEntered = false,
    protectionRestored = false;
  let filledQuantity: number | undefined;
  let orderRequestState: FinanceProtectedReductionDiagnostic["orderRequestState"] = "not_started";
  const failure = (message: string, cause?: unknown) =>
    new FinanceProtectedReductionError(message, cause, {
      stage,
      cancellationConfirmed,
      sellExecutionEntered,
      reductionSide: side,
      filledQuantity,
      protectionRestored,
      orderRequestState,
    });
  const step = async <R>(
    next: FinanceProtectedReductionDiagnostic["stage"],
    work: () => Promise<R>,
  ): Promise<R> => {
    stage = next;
    try {
      return await work();
    } catch (error) {
      if (error instanceof FinanceProtectedReductionError) {
        throw error;
      }
      throw failure(
        error instanceof Error ? error.message : "protected reduction operation failed",
        error,
      );
    }
  };
  const verify = (
    stop: Awaited<ReturnType<typeof options.readStop>>,
    protection: FinanceProtectiveOrder,
  ) => {
    if (
      stop.id !== protection.id ||
      stop.instrument !== options.instrument ||
      stop.quantity !== protection.quantity ||
      stop.stopPrice !== protection.stopPrice ||
      (stop.orderType ?? "stop") !== (protection.orderType ?? "stop") ||
      stop.limitPrice !== protection.limitPrice ||
      stop.filledQuantity !== 0
    ) {
      throw failure("protection changed or filled during reduction");
    }
  };
  for (const protection of protections) {
    const initial = await step("read_protection", async () => {
      signal.throwIfAborted();
      return options.readStop(protection.id);
    });
    verify(initial, protection);
    if (initial.status !== "new") {
      throw failure("protective stop not ready for cancellation");
    }
  }
  for (const protection of protections) {
    await step("cancel_protection", () => options.cancelStop(protection.id));
  }
  for (const protection of protections) {
    for (;;) {
      const stop = await step("verify_cancellation", async () => {
        signal.throwIfAborted();
        return options.readStop(protection.id);
      });
      verify(stop, protection);
      if (stop.status === "canceled") {
        break;
      }
      if (!["new", "pending_cancel"].includes(stop.status)) {
        throw failure("protective cancellation unresolved");
      }
      await step(
        "verify_cancellation",
        () =>
          new Promise<void>((resolve, reject) => {
            const abort = () => {
              clearTimeout(timer);
              reject(signal.reason);
            };
            const timer = setTimeout(() => {
              signal.removeEventListener("abort", abort);
              resolve();
            }, 100);
            signal.addEventListener("abort", abort, { once: true });
            if (signal.aborted) {
              abort();
            }
          }),
      );
    }
  }
  cancellationConfirmed = true;
  const before = await step("verify_position", options.readPosition);
  if (before !== options.positionQuantity) {
    throw failure("position changed during protective cancellation");
  }
  let result: T;
  try {
    stage = "execute_reduction";
    signal.throwIfAborted();
    sellExecutionEntered = true;
    orderRequestState = "unknown";
    result = await options.execute();
  } catch (error) {
    orderRequestState = options.describeOrderRequestState?.(error) ?? "unknown";
    if (options.isDefinitelyRejected?.(error)) {
      const rejectedPosition = await step("verify_rejected_position", async () => {
        signal.throwIfAborted();
        return options.readPosition();
      });
      if (rejectedPosition !== before) {
        throw failure("rejected sell position changed", error);
      }
      await step("restore_protection", () =>
        options.restoreProtection(before, tightest.stopPrice, tightestType, tightest.limitPrice),
      );
      protectionRestored = true;
      throw error;
    }
    // The sell may have filled. Re-arming the old quantity would risk a short position.
    throw failure("protected reduction outcome requires reconciliation", error);
  }
  stage = "validate_fill";
  const remaining = before - result.filledQuantity;
  if (
    !Number.isFinite(remaining) ||
    remaining < 0 ||
    result.filledQuantity < 0 ||
    result.filledQuantity > options.reduceQuantity
  ) {
    throw failure("invalid protected reduction fill");
  }
  filledQuantity = result.filledQuantity;
  if ((await step("verify_remaining_position", options.readPosition)) !== remaining) {
    throw failure("post-reduction position requires reconciliation");
  }
  if (remaining > 0) {
    await step("restore_protection", async () => {
      signal.throwIfAborted();
      await options.restoreProtection(
        remaining,
        tightest.stopPrice,
        tightestType,
        tightest.limitPrice,
      );
    });
    protectionRestored = true;
  }
  return result;
}
