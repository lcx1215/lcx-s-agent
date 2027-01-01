/**
 * Moomoo venue execution adapter.
 *
 * Implements the same `FinanceExecutionAdapter` contract as the Alpaca adapter and the paper
 * adapter. Unlike the Alpaca adapter (which has its own HTTP client), a moomoo order is placed
 * through a Python process that wraps the official moomoo OpenAPI SDK — see `finance-moomoo-bridge.ts`.
 *
 * Three rules are enforced here rather than left to the caller:
 *
 * 1. **Live is the default, but the arm switch still wins.** `venue` is `moomoo:live` by
 *    default (moomoo is a real broker). `collectRefusalReasons` already refuses any live venue
 *    unless `LCX_FINANCE_LIVE_EXECUTION=1` is set, so a moomoo:live adapter cannot execute
 *    until the deployment has explicitly armed it. Paper (`moomoo:paper`) is never gated.
 * 2. **OpenD owns the connection and the login.** The adapter neither reads nor returns account
 *    secrets; the bridge inherits the OpenD host/port and an optional account filter. There is no
 *    app id/key gate on this path.
 * 3. **No fill is invented.** The reported quantity and price come from the bridge payload.
 *
 * A sell that would cancel a protective stop uses the same `executeFinanceProtectedReduction`
 * owner as the Alpaca adapter: every stop is read, cancelled and proven terminal before the
 * sell, the position is re-read, and any remainder is re-armed. The moomoo bridge supplies the
 * venue calls; it does not own a second reduction protocol.
 */
import type {
  FinanceExecutionAdapter,
  FinanceExecutionFill,
  FinanceExecutionIntent,
  FinanceOrderType,
} from "./finance-execution-adapter.js";
import { FinanceExecutionSafetyDispatchError } from "./finance-execution-safety.js";
import type { FinanceExecutionSafetyFacts } from "./finance-execution-safety.js";
import {
  type MoomooBridge,
  type MoomooOrderResult,
  type MoomooProtectionOrder,
  MoomooBridgeClient,
  MoomooOrderTerminalError,
  MoomooProtectionError,
  fromMoomooCode,
  mapMoomooFill,
  mapMoomooProtection,
} from "./finance-moomoo-bridge.js";
import {
  executeFinanceProtectedReduction,
  FinanceProtectedReductionError,
} from "./finance-protection-coordination.js";

export type MoomooExecutionAdapterOptions = {
  /** Controller-owned book; credential reads must use the same root as safety facts. */
  credentialStateDirectory?: string;
  id?: string;
  instruments: readonly string[];
  orderTypes?: readonly FinanceOrderType[];
  /** `"live"` (default) or `"paper"`. Live must be armed via LCX_FINANCE_LIVE_EXECUTION=1. */
  mode?: "paper" | "live";
  /** Inject a bridge (tests). When omitted, a real `MoomooBridgeClient` is created on first use. */
  bridge?: MoomooBridge;
};

function normalizeInstrument(value: string): string {
  return value.trim().toUpperCase();
}

function venueError(error: unknown): Error {
  if (error instanceof MoomooOrderTerminalError) {
    // The venue proved no fill occurred (confirmed cancellation or rejection). Mark it as
    // a definite venue rejection so the safety journal does not retain an uncertain claim.
    return new FinanceExecutionSafetyDispatchError({
      executionStage: "venue_response",
      httpStatus: error.code === "cancelled_no_fill" ? 409 : 422,
      cause: error,
    });
  }
  if (error instanceof MoomooProtectionError || error instanceof FinanceProtectedReductionError) {
    // The entry or exit may have filled but the protection state did not settle; this is
    // unresolved, never a success.
    return new FinanceExecutionSafetyDispatchError({
      executionStage: "unclassified",
      cause: error,
    });
  }
  return error instanceof Error ? error : new Error(String(error));
}

export function createMoomooExecutionAdapter(
  options: MoomooExecutionAdapterOptions,
): FinanceExecutionAdapter {
  const id = options.id?.trim() || "moomoo-venue";
  const mode = options.mode ?? "live";
  const orderTypes = options.orderTypes ?? (["market", "limit"] as const);
  const instruments = Object.freeze(options.instruments.map(normalizeInstrument));

  let bridge: MoomooBridge | null = null;
  function resolveBridge(): MoomooBridge {
    if (options.bridge) {
      return options.bridge;
    }
    if (bridge) {
      return bridge;
    }
    bridge = new MoomooBridgeClient(mode);
    return bridge;
  }

  return Object.freeze({
    id,
    venue: `moomoo:${mode}`,
    kind: "venue" as const,
    orderTypes: Object.freeze([...orderTypes]),
    instruments,
    credentialsAuthority: "external" as const,
    supportsProtectedReduction: true,

    execute: async (
      intent: FinanceExecutionIntent,
      signal: AbortSignal,
      facts?: FinanceExecutionSafetyFacts,
    ): Promise<FinanceExecutionFill> => {
      signal.throwIfAborted();
      const symbol = normalizeInstrument(intent.instrument);
      if (!intent.intentId.trim() || !intent.runAuthorizationId.trim()) {
        throw new Error("moomoo order requires intent identity and explicit run authorization");
      }
      if (!Number.isFinite(intent.quantity) || intent.quantity <= 0) {
        throw new Error("moomoo order requires a positive quantity");
      }
      if (!instruments.includes(symbol)) {
        throw new Error(`moomoo adapter is not declared for instrument ${symbol}`);
      }
      if (!orderTypes.includes(intent.orderType)) {
        throw new Error(`moomoo adapter does not accept order type ${intent.orderType}`);
      }
      if (intent.orderType === "limit" && intent.limitPrice === undefined) {
        throw new Error("a limit order requires limitPrice; refusing to infer one");
      }
      const client = resolveBridge();
      const protectiveOrders = facts?.protectiveOrders ?? [];
      const positionQuantity = Math.abs(facts?.positionQuantity ?? 0);
      const freeQuantity = Math.max(
        0,
        positionQuantity - Math.abs(facts?.reservedSellQuantity ?? 0),
      );
      const requiresProtectionChange =
        intent.side === "sell" && protectiveOrders.length > 0 && intent.quantity > freeQuantity;
      if (requiresProtectionChange) {
        if (!client.cancelOrder || !client.placeProtection) {
          throw new MoomooProtectionError(
            "moomoo bridge cannot cancel and restore protective stops",
          );
        }
        const canceled = new Map<string, MoomooOrderResult>();
        let restoredProtection: MoomooProtectionOrder | undefined;
        try {
          const result = await executeFinanceProtectedReduction({
            instrument: symbol,
            positionQuantity,
            reduceQuantity: intent.quantity,
            side: "sell",
            protections: protectiveOrders,
            signal,
            readStop: async (id) => {
              const protection = protectiveOrders.find((order) => order.id === id);
              if (!protection) {
                throw new MoomooProtectionError("protection identity mismatch");
              }
              const afterCancel = canceled.get(id);
              if (afterCancel) {
                if (!afterCancel.terminal) {
                  throw new MoomooProtectionError(
                    `protective stop ${id} is not terminal after cancel`,
                  );
                }
                return {
                  id,
                  instrument: symbol,
                  status: afterCancel.filledQuantity > 0 ? "filled" : "canceled",
                  filledQuantity: afterCancel.filledQuantity,
                  quantity: protection.quantity,
                  stopPrice: protection.stopPrice,
                  orderType: protection.orderType,
                  ...(protection.limitPrice === undefined
                    ? {}
                    : { limitPrice: protection.limitPrice }),
                };
              }
              const open = (await client.getOpenOrders(signal)).find(
                (order) => order.orderId === id,
              );
              if (!open) {
                throw new MoomooProtectionError(`protective stop ${id} is not observable`);
              }
              return {
                id,
                instrument: fromMoomooCode(open.instrument),
                status:
                  open.status === "submitted" ||
                  open.status === "submitting" ||
                  open.status === "waiting_submit"
                    ? "new"
                    : open.status,
                quantity: open.quantity,
                filledQuantity: 0,
                stopPrice: open.stopPrice ?? protection.stopPrice,
                orderType: open.orderType === "stop_limit" ? "stop_limit" : "stop",
                ...(open.limitPrice === undefined ? {} : { limitPrice: open.limitPrice }),
              };
            },
            cancelStop: async (id) => {
              const result = await client.cancelOrder!(id, signal);
              canceled.set(id, result);
              if (!result.terminal) {
                throw new MoomooProtectionError(
                  `protective stop ${id} is not terminal after cancel`,
                );
              }
              if (result.filledQuantity > 0) {
                throw new MoomooProtectionError(
                  `protective stop ${id} filled ${result.filledQuantity}; reconciliation required before selling`,
                );
              }
            },
            readPosition: async () => {
              const positions = await client.getPositions(signal);
              const position = positions.find(
                (candidate) => fromMoomooCode(candidate.symbol) === symbol,
              );
              return position ? Math.abs(position.quantity) : 0;
            },
            execute: () => client.placeOrder(intent, signal),
            isDefinitelyRejected: (error) => error instanceof MoomooOrderTerminalError,
            describeOrderRequestState: (error) =>
              error instanceof MoomooOrderTerminalError ? "invoked" : undefined,
            restoreProtection: async (quantity, stopPrice, orderType, limitPrice) => {
              if (orderType !== "stop_limit" || limitPrice === undefined) {
                throw new MoomooProtectionError(
                  "moomoo can only restore a 23/5 stop-limit protection",
                );
              }
              restoredProtection = await client.placeProtection!(
                symbol,
                quantity,
                stopPrice,
                signal,
                limitPrice,
              );
            },
          });
          const fill = mapMoomooFill(result, `moomoo:${mode}:${result.orderId}`);
          return restoredProtection === undefined
            ? fill
            : Object.freeze({
                ...fill,
                protectionOrder: mapMoomooProtection(
                  restoredProtection,
                  `moomoo-protection:${result.orderId}`,
                  `moomoo:${mode}`,
                ),
              });
        } catch (error) {
          throw venueError(error);
        }
      }
      try {
        const result = await client.placeOrder(intent, signal);
        return mapMoomooFill(result, `moomoo:${mode}:${result.orderId}`);
      } catch (error) {
        throw venueError(error);
      }
    },
  });
}
