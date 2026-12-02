/**
 * One owner for the moomoo order/position vocabulary.
 *
 * The cycle controller and the history sync each carried their own copy of "which open
 * order is protection" and "what sign does a short position have". They agreed on the day
 * they were written, which is exactly the condition under which two copies drift: adding
 * buy-to-cover protection, or a venue that reports `side: "SHORT"` in another case, would
 * change one reader and silently leave the other classifying the same order differently.
 *
 * Pure functions only: no bridge, no I/O, so both readers can depend on this without
 * pulling in each other.
 */
import type { MoomooOpenOrder, MoomooPosition } from "./finance-moomoo-bridge.js";

/**
 * A sell stop with a positive trigger is protection for a long. Anything else is a
 * working order. A buy stop is not recognised as protection yet: the book this system
 * trades is long-only, so treating one as cover would claim protection that the sizing
 * path does not model.
 */
export function isMoomooProtectiveOrder(order: {
  side: "buy" | "sell";
  orderType?: "market" | "limit" | "stop" | "stop_limit";
  stopPrice?: number;
}): boolean {
  return (
    order.side === "sell" &&
    (order.orderType === "stop" || order.orderType === "stop_limit") &&
    typeof order.stopPrice === "number" &&
    Number.isFinite(order.stopPrice) &&
    order.stopPrice > 0
  );
}

export function isMoomooWorkingOrder(order: {
  side: "buy" | "sell";
  orderType?: "market" | "limit" | "stop" | "stop_limit";
  stopPrice?: number;
}): boolean {
  return !isMoomooProtectiveOrder(order);
}

/** Moomoo reports a short position as a positive quantity plus a side label. */
export function signedMoomooPositionQuantity(position: Pick<MoomooPosition, "quantity" | "side">) {
  const side = position.side?.trim().toLowerCase() ?? "";
  return side.includes("short") ? -Math.abs(position.quantity) : position.quantity;
}

export type { MoomooOpenOrder, MoomooPosition };
