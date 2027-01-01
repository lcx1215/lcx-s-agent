import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
/**
 * Moomoo OpenAPI bridge contract (TypeScript side).
 *
 * moomoo only ships an **official Python SDK** (`moomoo`, pip package `moomoo-api`) — there
 * is no first-party Node/TS client. Per the chosen integration path, the TS side talks to a
 * small Python process that wraps the official SDK and speaks newline-delimited JSON over stdio.
 *
 * This module defines:
 *  - the `MoomooBridge` interface every adapter/history-sync depends on,
 *  - `MoomooBridgeClient`, the real client that spawns `python/moomoo_bridge.py`,
 *  - pure mappers (`mapMoomooFill`, `buildMoomooSnapshotPayload`) that are unit-tested
 *    without ever touching the network.
 *
 * The OpenD path needs no app id/key: the official SDK connects to a locally logged-in
 * OpenD gateway, exactly like the official moomoo skills. Readiness gates the SDK and the
 * gateway, not an invented credential. No fill or position is ever invented; reported
 * quantities/prices come straight from the bridge payload.
 *
 * The execution environment (`SIMULATE` vs `REAL`) is carried **per request** from the
 * adapter's declared mode, never from an ambient environment variable. One switch cannot
 * silently disagree with the receipt's `moomoo:paper` / `moomoo:live` label.
 */
import fs from "node:fs";
import path from "node:path";
import {
  financeEtClock,
  financeUsEquityPhaseOfClock,
  type FinanceUsEquityMarketPhase,
} from "./finance-cycle-schedule.js";
import type {
  FinanceExecutionFill,
  FinanceExecutionIntent,
  FinanceExecutionProtection,
  MoomooTradingSession,
} from "./finance-execution-adapter.js";

export type { MoomooTradingSession } from "./finance-execution-adapter.js";
export type MoomooExecutionMode = "paper" | "live";

/** Map a 23/5 market phase to moomoo's US order session; closed/pause admits no order. */
export function financeMoomooSessionForPhase(
  phase: FinanceUsEquityMarketPhase,
): MoomooTradingSession | undefined {
  switch (phase) {
    case "regular_session":
      return "rth";
    case "global_premarket":
    case "global_afterhours":
      return "eth";
    case "global_overnight":
      return "overnight";
    case "maintenance_pause":
    case "closed":
      return undefined;
  }
}

export function financeMoomooSessionForObservation(at: string): MoomooTradingSession | undefined {
  const timestamp = Date.parse(at);
  if (!Number.isFinite(timestamp)) {
    return undefined;
  }
  return financeMoomooSessionForPhase(
    financeUsEquityPhaseOfClock(financeEtClock(new Date(timestamp))),
  );
}

/**
 * Interpreter that runs the bridge. Readiness probes use the same resolution.
 *
 * The launchd scheduler runs with Homebrew's Python on PATH, which is externally managed
 * and does not have `moomoo`. A project-local venv (ignored by git) is preferred when
 * present so the resident runtime and an interactive shell execute the same interpreter.
 */
export function resolveMoomooPython(override?: string): string {
  const explicit = override?.trim() || process.env.MOOMOO_BRIDGE_PYTHON?.trim();
  if (explicit) {
    return explicit;
  }
  const local = path.join(process.cwd(), "python", ".local", "moomoo-venv", "bin", "python");
  return fs.existsSync(local) ? local : "python3";
}

export type MoomooProtectionOrder = {
  orderId: string;
  status: string;
  quantity: number;
  stopPrice: number;
  orderType: "stop" | "stop_limit";
  limitPrice?: number;
  /**
   * Validity the venue actually accepted. A simulation account refuses multi-day orders,
   * so its stop is `day` and expires with the session; live keeps `gtc`.
   */
  timeInForce?: "gtc" | "day";
};

export type MoomooOrderResult = {
  orderId: string;
  status: string;
  filledQuantity: number;
  fillPrice: number;
  filledAt: string;
  /** True only when the venue state is final (FILLED_ALL or a confirmed cancellation). */
  terminal?: boolean;
  /** Independently submitted protective stop for a confirmed long entry. */
  protection?: MoomooProtectionOrder;
};

export type MoomooAccountSnapshot = {
  accountId: string;
  cash: number;
  equity: number;
  currency: string;
  status: string;
  tradingBlocked: boolean;
  buyingPower: number;
};

export type MoomooPosition = {
  symbol: string;
  quantity: number;
  avgPrice: number;
  /** Broker-reported market value at the snapshot instant. */
  marketValue: number;
  /** `long` or `short` when the venue reports it; absent keeps the legacy long-only read. */
  side?: string;
};

/** One executed moomoo deal (fill). */
export type MoomooDeal = {
  dealId: string;
  orderId: string;
  code: string;
  side: "buy" | "sell";
  quantity: number;
  price: number;
  tradedAt: string;
  /** Broker order type when the SDK reports it; unknown values stay absent. */
  orderType?: "market" | "limit";
  /** Raw broker order status (`FILLED_ALL`, `FILLED_PART`, ...). */
  status?: string;
};

/** A live quote from the moomoo quote context. Times are UTC ISO. */
export type MoomooQuote = {
  instrument: string;
  price: number;
  bidPrice?: number;
  askPrice?: number;
  observedAt: string;
  currency: string;
};

/**
 * A US-equity minute bar from moomoo OpenD. `startAt` is UTC ISO (the bridge
 * converts the SDK's New York-local `time_key`), matching the instant Alpaca
 * bars used to carry before that venue was retired.
 */
export type MoomooBar = {
  startAt: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

export type MoomooKlines = {
  instrument: string;
  intervalSeconds: 60 | 300 | 900;
  bars: readonly MoomooBar[];
};

/** An order still working at the venue. */
export type MoomooOpenOrder = {
  orderId: string;
  instrument: string;
  side: "buy" | "sell";
  quantity: number;
  status: string;
  /** Broker order class, so a protective stop is not mistaken for a working entry. */
  orderType?: "market" | "limit" | "stop" | "stop_limit";
  /** Trigger price for a stop order when the venue reports it. */
  stopPrice?: number;
  /** Limit price of a stop-limit order when the venue reports it. */
  limitPrice?: number;
};

/** The seam every moomoo consumer depends on. Injectable for tests. */
export interface MoomooBridge {
  placeOrder(intent: FinanceExecutionIntent, signal: AbortSignal): Promise<MoomooOrderResult>;
  /** Cancel one working order and prove its final state. */
  cancelOrder?(orderId: string, signal: AbortSignal): Promise<MoomooOrderResult>;
  /** Place a GTC 23/5-capable sell stop-limit for an existing long position. */
  placeProtection?(
    instrument: string,
    quantity: number,
    stopPrice: number,
    signal: AbortSignal,
    limitPrice?: number,
  ): Promise<MoomooProtectionOrder>;
  getAccount(signal: AbortSignal): Promise<MoomooAccountSnapshot>;
  getPositions(signal: AbortSignal): Promise<MoomooPosition[]>;
  /** Executed deals, so the account can be reconciled through the same activity stream. */
  getDeals(signal: AbortSignal): Promise<MoomooDeal[]>;
  getQuote(instrument: string, signal: AbortSignal): Promise<MoomooQuote>;
  /** Minute bars for the resident intraday monitor, replacing the retired Alpaca data source. */
  getKlines?(
    instrument: string,
    start: string,
    end: string,
    intervalSeconds: 60 | 300 | 900,
    signal: AbortSignal,
  ): Promise<MoomooKlines>;
  getOpenOrders(signal: AbortSignal): Promise<MoomooOpenOrder[]>;
  close(): void;
}

type MoomooBridgeRequest = { id: number; type: string; payload: unknown };
type MoomooBridgeResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

/** A venue terminal state that proves no fill occurred; distinct from an unresolved timeout. */
export class MoomooOrderTerminalError extends Error {
  constructor(
    readonly code: "cancelled_no_fill" | "rejected_no_fill",
    message: string,
  ) {
    super(message);
    this.name = "MoomooOrderTerminalError";
  }
}

/** The entry may have filled but the protective stop did not; this is an unresolved outcome. */
export class MoomooProtectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoomooProtectionError";
  }
}

/** The bridge can return `ok:false` with no `error` field. Reading it as a string used to
 * throw inside the stdio data handler, which is an uncaught exception that kills the whole
 * cycle process before the refusal can be recorded. This normalises the payload only: the
 * failure is still rejected and still surfaced, never swallowed. */
function bridgeError(raw: unknown): Error {
  const message =
    typeof raw === "string" && raw.trim().length > 0
      ? raw
      : `moomoo bridge returned ok:false without an error message (payload=${JSON.stringify(raw ?? null)})`;
  if (message.startsWith("MOOMOO_ORDER_CANCELLED_NO_FILL:")) {
    return new MoomooOrderTerminalError("cancelled_no_fill", message);
  }
  if (message.startsWith("MOOMOO_ORDER_REJECTED_NO_FILL:")) {
    return new MoomooOrderTerminalError("rejected_no_fill", message);
  }
  if (message.startsWith("MOOMOO_PROTECTION_FAILED:")) {
    return new MoomooProtectionError(message);
  }
  return new Error(message);
}

/**
 * Real bridge client. Spawns the official-SDK Python process and exchanges newline-delimited
 * JSON over stdio. The child inherits the environment, including OpenD host/port and the
 * optional account filter.
 */
export class MoomooBridgeClient implements MoomooBridge {
  private readonly mode: MoomooExecutionMode;
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: unknown) => void }
  >();

  constructor(mode: MoomooExecutionMode = "paper") {
    this.mode = mode;
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child) {
      return this.child;
    }
    const script =
      process.env.MOOMOO_BRIDGE_SCRIPT?.trim() ||
      path.join(process.cwd(), "python", "moomoo_bridge.py");
    const child = spawn(resolveMoomooPython(), [script], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (!child.stdout) {
      throw new Error("moomoo bridge stdout unavailable");
    }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    child.on("exit", (code) => this.onExit(code));
    this.child = child;
    return child;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) {
        continue;
      }
      let response: MoomooBridgeResponse;
      try {
        response = JSON.parse(line) as MoomooBridgeResponse;
      } catch {
        continue;
      }
      const entry = this.pending.get(response.id);
      if (!entry) {
        continue;
      }
      this.pending.delete(response.id);
      if (response.ok) {
        entry.resolve(response.result);
      } else {
        entry.reject(bridgeError(response.error));
      }
    }
  }

  private onExit(code: number | null): void {
    const error = new Error(`moomoo bridge process exited (code ${code ?? "unknown"})`);
    for (const entry of this.pending.values()) {
      entry.reject(error);
    }
    this.pending.clear();
    this.child = null;
  }

  private request(type: string, payload: unknown, signal: AbortSignal): Promise<unknown> {
    const child = this.ensureChild();
    const id = this.nextId++;
    const promise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    child.stdin.write(`${JSON.stringify({ id, type, payload } satisfies MoomooBridgeRequest)}\n`);
    const abort = () => {
      const entry = this.pending.get(id);
      if (entry) {
        this.pending.delete(id);
        entry.reject(new Error("moomoo bridge request aborted"));
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    return promise.finally(() => signal.removeEventListener("abort", abort));
  }

  async placeOrder(
    intent: FinanceExecutionIntent,
    signal: AbortSignal,
  ): Promise<MoomooOrderResult> {
    return (await this.request(
      "place_order",
      buildMoomooOrderPayload(intent, this.mode),
      signal,
    )) as MoomooOrderResult;
  }

  async cancelOrder(orderId: string, signal: AbortSignal): Promise<MoomooOrderResult> {
    return (await this.request(
      "cancel_order",
      { orderId, mode: this.mode },
      signal,
    )) as MoomooOrderResult;
  }

  async placeProtection(
    instrument: string,
    quantity: number,
    stopPrice: number,
    signal: AbortSignal,
    limitPrice?: number,
  ): Promise<MoomooProtectionOrder> {
    return (await this.request(
      "place_protection",
      {
        instrument,
        quantity,
        stopPrice,
        mode: this.mode,
        ...(limitPrice === undefined ? {} : { limitPrice }),
      },
      signal,
    )) as MoomooProtectionOrder;
  }

  async getAccount(signal: AbortSignal): Promise<MoomooAccountSnapshot> {
    return (await this.request(
      "get_account",
      { mode: this.mode },
      signal,
    )) as MoomooAccountSnapshot;
  }

  async getPositions(signal: AbortSignal): Promise<MoomooPosition[]> {
    return (await this.request("get_positions", { mode: this.mode }, signal)) as MoomooPosition[];
  }

  async getDeals(signal: AbortSignal): Promise<MoomooDeal[]> {
    return (await this.request("get_deals", { mode: this.mode }, signal)) as MoomooDeal[];
  }

  async getQuote(instrument: string, signal: AbortSignal): Promise<MoomooQuote> {
    return (await this.request(
      "get_quote",
      { instrument, mode: this.mode },
      signal,
    )) as MoomooQuote;
  }

  async getKlines(
    instrument: string,
    start: string,
    end: string,
    intervalSeconds: 60 | 300 | 900,
    signal: AbortSignal,
  ): Promise<MoomooKlines> {
    return (await this.request(
      "get_klines",
      { instrument, start, end, intervalSeconds, mode: this.mode },
      signal,
    )) as MoomooKlines;
  }

  async getOpenOrders(signal: AbortSignal): Promise<MoomooOpenOrder[]> {
    return (await this.request(
      "get_open_orders",
      { mode: this.mode },
      signal,
    )) as MoomooOpenOrder[];
  }

  close(): void {
    this.child?.stdin.end();
    this.child?.kill();
    this.child = null;
  }
}

/**
 * moomoo quotes US instruments as `US.AAPL`, while the rest of the system speaks
 * `AAPL`. Convert at the bridge boundary so an order is never sent with a code the
 * venue cannot resolve, and so reconciliation sees the same symbol the ledger holds.
 */
export function toMoomooCode(instrument: string): string {
  const normalized = instrument.trim().toUpperCase();
  // A dot alone is not a market qualifier: US share classes (BRK.B, BF.B) contain one.
  const prefix = /^(US|HK|SH|SZ|SG|JP|AU|MY|CA)\./u.exec(normalized)?.[0] ?? "US.";
  const body = normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
  // OpenD wants the strike without OCC's eight-digit padding. The Python bridge normalizes
  // this too; doing it on the TS side keeps the wire form and the receipt/claim keys identical.
  const occ = /^([A-Z]{1,6}\d{6}[CP])(\d{8})$/u.exec(body);
  return `${prefix}${occ === null ? body : `${occ[1]}${Number(occ[2])}`}`;
}

export function fromMoomooCode(code: string): string {
  const normalized = code.trim().toUpperCase();
  const stripped = normalized.startsWith("US.") ? normalized.slice(3) : normalized;
  // OpenD returns an option strike without OCC's eight-digit padding
  // (`SPY270115P730000`), while every claim/intent/ledger key uses the padded form.
  // Without this the same contract read back as two different instruments, so an option
  // fill could never resolve the claim that placed it.
  const occ = /^([A-Z]{1,6}\d{6}[CP])(\d{1,8})$/u.exec(stripped);
  return occ === null ? stripped : `${occ[1]}${occ[2].padStart(8, "0")}`;
}

/**
 * Only the fields the bridge needs, plus the one mode the adapter declared. Exported so the
 * mode/label pairing can be tested without spawning a Python process.
 */
/**
 * Venue capability, verified against moomoo SIMULATE (11-17: GTC stop-market, DAY
 * stop-market and DAY stop-limit were all refused). A stop stays in the intent as the
 * recorded risk boundary; it is simply never sent to a venue that cannot hold it.
 */
export const MOOMOO_SUPPORTS_PROTECTIVE_STOPS: Record<MoomooExecutionMode, boolean> = {
  paper: false,
  live: true,
};

export function buildMoomooOrderPayload(intent: FinanceExecutionIntent, mode: MoomooExecutionMode) {
  return {
    instrument: toMoomooCode(intent.instrument),
    ...(intent.session === undefined ? {} : { session: intent.session }),
    side: intent.side,
    orderType: intent.orderType,
    quantity: intent.quantity,
    limitPrice: intent.limitPrice,
    positionEffect: intent.positionEffect,
    mode,
    ...(MOOMOO_SUPPORTS_PROTECTIVE_STOPS[mode] ? { stopPrice: intent.stopPrice } : {}),
  };
}

/**
 * Map a moomoo order result onto the universal execution fill shape. Pure + testable: it
 * never invents a fill, and only stamps `terminalOrderIdentity` once the venue reports a
 * terminal status.
 */
export function mapMoomooProtection(
  protection: MoomooProtectionOrder,
  clientOrderId: string,
  venue: string,
): FinanceExecutionProtection {
  return {
    orderId: protection.orderId,
    clientOrderId,
    side: "sell",
    orderType: protection.orderType,
    quantity: protection.quantity,
    timeInForce: protection.timeInForce ?? "gtc",
    stopPrice: protection.stopPrice,
    ...(protection.limitPrice === undefined ? {} : { limitPrice: protection.limitPrice }),
    status: protection.status,
    venueRef: `${venue}:${protection.orderId}`,
  };
}

export function mapMoomooFill(result: MoomooOrderResult, venueRef: string): FinanceExecutionFill {
  const terminal = result.terminal ?? result.status === "filled";
  const protectionVenue = venueRef.slice(0, venueRef.lastIndexOf(":"));
  return {
    filledQuantity: result.filledQuantity,
    fillPrice: result.fillPrice,
    filledAt: result.filledAt,
    venueRef,
    ...(terminal
      ? { terminalOrderIdentity: { orderId: result.orderId, terminal: true as const } }
      : {}),
    ...(result.protection
      ? {
          protectionOrder: mapMoomooProtection(
            result.protection,
            `moomoo-protection:${result.orderId}`,
            protectionVenue,
          ),
        }
      : {}),
  };
}

/**
 * Map moomoo deals onto the Alpaca-shaped activity rows that `reconcileFinanceBrokerActivities`
 * already understands, so a moomoo account is reconciled through the SAME mechanism as Alpaca
 * instead of a parallel one. A deal becomes a `FILL`; a sell that opens a short is still a sell
 * (the accumulator books the signed quantity), so no separate short activity type is needed.
 */
export function mapMoomooDealsToActivities(
  deals: readonly MoomooDeal[],
): Record<string, unknown>[] {
  return deals.map((deal) => ({
    id: deal.dealId,
    activity_type: "FILL",
    type: "fill",
    side: deal.side,
    symbol: fromMoomooCode(deal.code),
    qty: String(deal.quantity),
    price: String(deal.price),
    transaction_time: deal.tradedAt,
    order_id: deal.orderId,
    order_status: "filled",
  }));
}

/** Build the broker-history snapshot payload consumed by `appendFinanceBrokerHistory`. */
export function buildMoomooSnapshotPayload(
  account: MoomooAccountSnapshot,
  positions: MoomooPosition[],
): Record<string, unknown>[] {
  return [
    {
      kind: "moomoo_snapshot",
      accountId: account.accountId,
      cash: account.cash,
      equity: account.equity,
      currency: account.currency,
      positions: positions.map((position) => {
        const side = position.side?.trim().toLowerCase() ?? "";
        const quantity = side.includes("short") ? -Math.abs(position.quantity) : position.quantity;
        return {
          symbol: fromMoomooCode(position.symbol),
          quantity,
          qty: quantity,
          avgPrice: position.avgPrice,
          ...(side ? { side } : {}),
        };
      }),
    },
  ];
}
