// GATE (memory/finance-system-map.md G7): broker vs ledger reconciliation. Positions must match
// exactly; cash within max($1, 1bp equity). Reconcile from the ledger's lifetime fills, never from
// the bridge's rolling window alone; every break keeps its first-seen time.
/**
 * Moomoo broker-history sync.
 *
 * Mirrors `finance-alpaca-history-sync.ts` but for moomoo: it pulls a broker snapshot (account +
 * positions) through the Python bridge and writes it into the universal `finance_broker_history`
 * sink with `venue: "moomoo:live"` (or `moomoo:paper`). The reconciliation engine reads that sink
 * account-by-account, so a moomoo account is reconciled independently of the alpaca:paper account
 * — exactly the per-account isolation that prevents the cross-account confusion seen before.
 *
 * Each sync writes the account/position snapshot, appends one execution receipt for every
 * broker deal that is not already represented in the account ledger, compares the resulting
 * ledger positions to the broker snapshot, and persists that reconciliation. A broker deal is
 * never invented as a fill: its quantity, price, time and order identity come from OpenD.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { resolveProcessScopedMap } from "../shared/process-scoped-map.js";
import { reconcileFinanceBrokerActivities } from "./finance-broker-reconciliation.js";
import {
  FINANCE_EXECUTION_RECEIPT_SCHEMA,
  type FinanceExecutionReceipt,
} from "./finance-execution-adapter.js";
import {
  buildMoomooSnapshotPayload,
  fromMoomooCode,
  mapMoomooDealsToActivities,
  MoomooBridgeClient,
  type MoomooBridge,
  type MoomooDeal,
  type MoomooOpenOrder,
  type MoomooPosition,
} from "./finance-moomoo-bridge.js";
import { isMoomooProtectiveOrder, signedMoomooPositionQuantity } from "./finance-moomoo-orders.js";
import {
  appendFinanceBrokerHistory,
  appendFinanceExecutionReceipt,
  readFinanceAccountPositionLedger,
  reduceFinanceBrokerHistoryRecords,
} from "./finance-position-ledger.js";

const activeSyncs = resolveProcessScopedMap<true>(Symbol.for("lcx.moomooHistoryActiveSyncs"));

export type MoomooHistoryOptions = {
  directory: string;
  accountId: string;
  /** Defaults to `"moomoo:live"`. Pass `"moomoo:paper"` for a simulation account. */
  venue?: string;
  /** Inject a bridge (tests). When omitted, a real `MoomooBridgeClient` is created on use. */
  bridge?: MoomooBridge;
  signal?: AbortSignal;
  /**
   * Declares that the deal window covers the account's whole life. The bridge currently reads
   * a bounded recent window, so this defaults to false and the activity history stays unresolved.
   * Position reconciliation does not depend on this claim.
   */
  completeFromInception?: boolean;
};

export type MoomooPositionDifference = Readonly<{
  instrument: string;
  ledgerQuantity: number;
  brokerQuantity: number;
}>;

export type MoomooHistoryReceipt = {
  syncId: string;
  accountId: string;
  venue: string;
  status: "raw_history_synced";
  positionsReconciled: boolean;
  positionCount: number;
  fillsRecorded: number;
  positionDifferences: readonly MoomooPositionDifference[];
  activityHistory: Readonly<{
    completeFromInception: boolean;
    status: "reconciled" | "unresolved";
    issues: readonly string[];
    differences: readonly {
      instrument: string;
      historicalQuantity: number;
      brokerQuantity: number;
      unexplainedQuantity: number;
    }[];
    cashDifference: number;
    /**
     * Why the reported cash differs from cash reconstructed from activities.
     * `initial_funding_anchor` means the book has no fills and no activity cash: the gap is the
     * account's starting deposit, not an unexplained mismatch. It is informational and never a
     * reason to block trading.
     */
    cashBasis: "initial_funding_anchor" | "activity_reconciled" | "unresolved";
    /** Cash gap that activities do not explain once the funding anchor is accounted for. */
    unexplainedCashDifference: number;
    /** Tolerance verdict and break age; see CASH_TOLERANCE_MIN_USD. */
    tolerance: Readonly<{
      cashToleranceUsd: number;
      cashWithinTolerance: boolean;
      quantityBreaks: number;
      material: boolean;
      status: "within_tolerance" | "break";
      breakFirstSeenAt?: string;
      breakAgeDays?: number;
      activitySource: "position_ledger_lifetime" | "bridge_window";
      /**
       * True when the break is cash-only (no position quantity mismatch), no new fill was
       * recorded this sync, and it is not the initial-funding anchor case. The moomoo bridge
       * (`python/moomoo_bridge.py`) exposes no dividend/interest/fee query (only
       * get_account/get_positions/get_deals/get_quote/get_klines/get_open_orders), so a cash
       * movement from a held position (dividend, broker interest, a simulated fee) that this
       * system never ordered is structurally invisible to `activitiesFromReceipts` and will show
       * up here forever, not because reconciliation is broken but because there is nothing to
       * read it from. This never changes trading/blocking behavior; it only explains the shape.
       */
      cashGapLikelyNonTradeEvent: boolean;
    }>;
  }>;
};

const CASH_BASELINE_SCHEMA = "lcx_moomoo_cash_baseline_v1" as const;

/** One explicit opening balance per account/venue; never inferred again once recorded. */
function cashBaselinePath(directory: string, accountId: string, venue: string): string {
  const account = accountId.replaceAll(/[^A-Za-z0-9._-]/gu, "_").slice(0, 80);
  const scopedVenue = venue.replaceAll(/[^A-Za-z0-9._-]/gu, "_");
  return path.join(directory, `moomoo-cash-baseline-${scopedVenue}-${account}.json`);
}

async function readCashBaseline(params: {
  directory: string;
  accountId: string;
  venue: string;
}): Promise<number | undefined> {
  try {
    const parsed: unknown = JSON.parse(
      await fs.readFile(cashBaselinePath(params.directory, params.accountId, params.venue), "utf8"),
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const record = parsed as Record<string, unknown>;
    if (
      record.schemaVersion !== CASH_BASELINE_SCHEMA ||
      record.accountId !== params.accountId ||
      record.venue !== params.venue ||
      typeof record.openingCash !== "number" ||
      !Number.isFinite(record.openingCash)
    ) {
      return undefined;
    }
    return record.openingCash;
  } catch {
    // A missing, unreadable or foreign baseline is not evidence of one.
    return undefined;
  }
}

async function writeCashBaseline(params: {
  directory: string;
  accountId: string;
  venue: string;
  openingCash: number;
}): Promise<void> {
  const filename = cashBaselinePath(params.directory, params.accountId, params.venue);
  try {
    await fs.writeFile(
      filename,
      `${JSON.stringify({
        schemaVersion: CASH_BASELINE_SCHEMA,
        accountId: params.accountId,
        venue: params.venue,
        openingCash: params.openingCash,
        establishedAt: new Date().toISOString(),
        basis: "initial_funding_anchor",
      })}\n`,
      { mode: 0o600, flag: "wx" },
    );
  } catch (error) {
    // A concurrent writer that won the race recorded the same observation; the reader
    // below re-reads it on the next sync. Any other failure must stay visible.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
}

export async function syncMoomooHistory(
  options: MoomooHistoryOptions,
): Promise<MoomooHistoryReceipt> {
  const venue = options.venue ?? "moomoo:live";
  if (!options.accountId.trim()) {
    throw new Error("moomoo history requires an accountId");
  }
  options.signal?.throwIfAborted();
  await fs.mkdir(options.directory, { recursive: true, mode: 0o700 });
  const lockKey = path.join(await fs.realpath(options.directory), "moomoo-history-sync");
  // Reject local overlap consistently across module copies and directory aliases.
  if (activeSyncs.has(lockKey)) {
    throw new Error("moomoo history sync already in progress");
  }
  activeSyncs.set(lockKey, true);
  try {
    // A dedicated SQLite write transaction supplies the cross-process OS lock. It survives
    // suspension without age-based eviction and releases automatically on exit.
    const { DatabaseSync } = requireNodeSqlite();
    const lock = new DatabaseSync(`${lockKey}.sqlite`);
    try {
      lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE;");
      return await syncMoomooHistoryOnTurn(options, venue);
    } finally {
      lock.close();
    }
  } finally {
    activeSyncs.delete(lockKey);
  }
}

function canonicalInstrument(value: string): string {
  return fromMoomooCode(value);
}

/**
 * The same coverage shape Alpaca reconciliation publishes, so one compressed
 * context reader sees both venues. A long is covered when its recognized sell
 * stops reach the full quantity; an unprotected short is reported, not hidden.
 */
function moomooProtectionCoverage(
  positions: readonly MoomooPosition[],
  orders: readonly MoomooOpenOrder[],
): {
  coverage: {
    instrument: string;
    brokerQuantity: number;
    recognizedStopQuantity: number;
    uncoveredQuantity: number;
  }[];
  protective: MoomooOpenOrder[];
  working: MoomooOpenOrder[];
} {
  const protective = orders.filter(isMoomooProtectiveOrder);
  const working = orders.filter((order) => !isMoomooProtectiveOrder(order));
  const coverage = positions.map((position) => {
    const instrument = canonicalInstrument(position.symbol);
    const brokerQuantity = signedMoomooPositionQuantity(position);
    const recognizedStopQuantity =
      brokerQuantity > 0
        ? protective
            .filter((order) => order.instrument.trim().toUpperCase() === instrument)
            .reduce((sum, order) => sum + Math.max(0, order.quantity), 0)
        : 0;
    return {
      instrument,
      brokerQuantity,
      recognizedStopQuantity,
      uncoveredQuantity: Math.max(0, brokerQuantity - recognizedStopQuantity),
    };
  });
  return { coverage, protective, working };
}

const EMPTY_PROTECTION = { coverage: [], protective: [], working: [] } as ReturnType<
  typeof moomooProtectionCoverage
>;

function receiptOrderId(receipt: FinanceExecutionReceipt, venue: string): string | undefined {
  const terminalOrderId = receipt.fill.terminalOrderIdentity?.orderId;
  if (terminalOrderId?.trim()) {
    return terminalOrderId.trim();
  }
  const prefix = `${venue}:`;
  if (!receipt.fill.venueRef.startsWith(prefix)) {
    return undefined;
  }
  return receipt.fill.venueRef.slice(prefix.length).split(":")[0] || undefined;
}

function comparePositions(
  ledgerPositions: readonly { instrument: string; quantity: number }[],
  brokerPositions: readonly MoomooPosition[],
): MoomooPositionDifference[] {
  const ledger = new Map<string, number>();
  for (const position of ledgerPositions) {
    // The ledger must speak one instrument form; a legacy `US.AAPL` entry next to `AAPL`
    // is a representation mismatch, not a hidden zero position.
    const instrument = position.instrument.trim().toUpperCase();
    ledger.set(instrument, (ledger.get(instrument) ?? 0) + position.quantity);
  }
  const broker = new Map<string, number>();
  for (const position of brokerPositions) {
    const instrument = canonicalInstrument(position.symbol);
    broker.set(instrument, (broker.get(instrument) ?? 0) + signedMoomooPositionQuantity(position));
  }
  const differences: MoomooPositionDifference[] = [];
  for (const instrument of new Set([...ledger.keys(), ...broker.keys()])) {
    const ledgerQuantity = ledger.get(instrument) ?? 0;
    const brokerQuantity = broker.get(instrument) ?? 0;
    if (Math.abs(ledgerQuantity - brokerQuantity) > 1e-6) {
      differences.push({ instrument, ledgerQuantity, brokerQuantity });
    }
  }
  return differences.toSorted((left, right) => left.instrument.localeCompare(right.instrument));
}

async function appendMissingDealReceipts(params: {
  directory: string;
  accountId: string;
  venue: string;
  deals: readonly MoomooDeal[];
  recordedByOrder: ReadonlyMap<string, number>;
  signal: AbortSignal;
}): Promise<number> {
  const recorded = new Map(params.recordedByOrder);
  let appended = 0;
  for (const deal of params.deals) {
    if (!deal.orderId.trim() || !Number.isFinite(deal.quantity) || deal.quantity <= 0) {
      throw new Error("moomoo deal has no order identity or positive quantity");
    }
    if (!Number.isFinite(deal.price) || deal.price <= 0) {
      throw new Error("moomoo deal has no positive fill price");
    }
    const already = recorded.get(deal.orderId) ?? 0;
    const delta = deal.quantity - already;
    if (delta <= 1e-9) {
      continue;
    }
    const terminal = deal.status === "FILLED_ALL";
    const receipt: FinanceExecutionReceipt = {
      schemaVersion: FINANCE_EXECUTION_RECEIPT_SCHEMA,
      receiptId: `broker-fill:${params.venue}:${deal.dealId}:${delta}`,
      accountId: params.accountId,
      intentId: `broker-fill:${deal.orderId}`,
      runAuthorizationId: "broker-history-sync",
      adapterId: "moomoo-history-sync",
      adapterKind: "venue",
      venue: params.venue,
      // Store the same canonical form the compiler and system receipts use, so a later
      // sell nets against the entry instead of creating a mirrored ghost position.
      instrument: canonicalInstrument(deal.code),
      side: deal.side,
      orderType: deal.orderType ?? "limit",
      quantity: delta,
      referencePrice: deal.price,
      referencePriceAt: deal.tradedAt,
      notional: delta * deal.price,
      fill: {
        filledQuantity: delta,
        fillPrice: deal.price,
        filledAt: deal.tradedAt,
        venueRef: `${params.venue}:${deal.orderId}`,
        ...(terminal
          ? { terminalOrderIdentity: { orderId: deal.orderId, terminal: true as const } }
          : {}),
      },
      // A broker-history fill is observed, not authorized by a live run.
      executionAuthority: "none",
      recordedAt: deal.tradedAt,
    };
    await appendFinanceExecutionReceipt(params.directory, receipt);
    recorded.set(deal.orderId, already + delta);
    appended += 1;
  }
  return appended;
}

/**
 * Reconciliation tolerance and break aging (2026-11-24), the way fund operations run a daily
 * three-way reconciliation: positions must match exactly; cash may differ by rounding up to
 * max($1, 1 bp of equity) and is then "within tolerance", logged, not a break. Anything larger is
 * a break whose first-seen time is kept, so its age is a fact rather than a fresh surprise every
 * day. The US fund industry's NAV-error materiality line (0.5% of NAV) is reported alongside.
 */
const CASH_TOLERANCE_MIN_USD = 1;
const CASH_TOLERANCE_EQUITY_FRACTION = 0.0001;
const MATERIAL_EQUITY_FRACTION = 0.005;

type ReconciliationBreakState = Record<
  string,
  { firstSeenAt: string; lastSeenAt: string; amount: number }
>;

async function ageReconciliationBreak(params: {
  directory: string;
  key: string;
  isBreak: boolean;
  amount: number;
  observedAt: string;
}): Promise<{ firstSeenAt: string; ageDays: number } | undefined> {
  const { readFile, writeFile, mkdir } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const file = join(params.directory, "reconciliation-breaks.json");
  let state: ReconciliationBreakState = {};
  try {
    state = JSON.parse(await readFile(file, "utf8")) as ReconciliationBreakState;
  } catch {
    state = {};
  }
  const prior = state[params.key];
  if (!params.isBreak) {
    if (prior !== undefined) {
      delete state[params.key];
      await mkdir(params.directory, { recursive: true });
      await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    }
    return undefined;
  }
  const firstSeenAt = prior?.firstSeenAt ?? params.observedAt;
  state[params.key] = { firstSeenAt, lastSeenAt: params.observedAt, amount: params.amount };
  await mkdir(params.directory, { recursive: true });
  await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  return {
    firstSeenAt,
    ageDays: Number(
      ((Date.parse(params.observedAt) - Date.parse(firstSeenAt)) / 86_400_000).toFixed(2),
    ),
  };
}

/**
 * Every fill this account has ever made, as broker activities: the position ledger already holds
 * one receipt per fill (system orders and every deal the bridge ever reported, deduplicated by
 * order). The bridge itself only reads a rolling 7-day window, so reconciling from that window
 * alone made a position reconcile on the day it was bought and turn into an "unexplained"
 * position plus a six-figure cash gap a week later, when its buy slid out of the window
 * (measured 2026-11-23: $5.94 unexplained at 09:41 ET, $137,829 at 17:31 ET, same account).
 */
function activitiesFromReceipts(
  receipts: readonly {
    receiptId: string;
    instrument: string;
    side: string;
    fill: { filledQuantity: number; fillPrice: number; filledAt: string };
  }[],
): Record<string, unknown>[] {
  return receipts
    .filter((receipt) => receipt.fill.filledQuantity > 0 && receipt.fill.fillPrice > 0)
    .map((receipt) => ({
      id: `receipt:${receipt.receiptId}`,
      activity_type: "FILL",
      type: "fill",
      side: receipt.side,
      symbol: canonicalInstrument(receipt.instrument),
      qty: String(receipt.fill.filledQuantity),
      price: String(receipt.fill.fillPrice),
      transaction_time: receipt.fill.filledAt,
    }));
}

async function syncMoomooHistoryOnTurn(
  options: MoomooHistoryOptions,
  venue: string,
): Promise<MoomooHistoryReceipt> {
  const signal = options.signal ?? AbortSignal.timeout(120_000);
  const mode = venue.endsWith(":live") ? "live" : "paper";
  const ownsBridge = options.bridge === undefined;
  const bridge: MoomooBridge = options.bridge ?? new MoomooBridgeClient(mode);
  try {
    return await syncMoomooHistoryWithBridge(options, venue, bridge, signal);
  } finally {
    if (ownsBridge) {
      bridge.close();
    }
  }
}

// The moomoo bridge's `getDeals` reads a bounded 30-day order window. A full round trip
// (buy + sell, net zero position difference) completed while sync was offline longer than that
// window leaves no position difference and no fill in `getDeals`, yet its realized cash impact
// still creates a cash break. Only call such a break "likely non-trade" when the deal window is
// proven to cover the whole interval since the previous sync.
const DEAL_WINDOW_COVERAGE_DAYS = 29; // 30-day bridge window minus a 1-day safety margin

async function dealWindowCoversPreviousSync(params: {
  directory: string;
  accountId: string;
  venue: string;
  asOf: string;
  signal: AbortSignal;
}): Promise<boolean> {
  try {
    const previous = await reduceFinanceBrokerHistoryRecords(
      params.directory,
      params.accountId,
      params.venue,
      undefined as string | undefined,
      (latest, record) => {
        if (!record.body.query.startsWith("reconciliation:")) {
          return latest;
        }
        const observedAt = record.body.payload[0]?.observedAt;
        return typeof observedAt === "string" ? observedAt : latest;
      },
      { streams: ["reconciliation"], signal: params.signal },
    );
    const lastSyncAt = previous.value;
    if (lastSyncAt === undefined) {
      return false;
    }
    const gapMs = Date.parse(params.asOf) - Date.parse(lastSyncAt);
    if (!Number.isFinite(gapMs) || gapMs < 0) {
      return false;
    }
    return gapMs <= DEAL_WINDOW_COVERAGE_DAYS * 86_400_000;
  } catch {
    // Reporting-only diagnostic: never let a history read failure block history sync.
    return false;
  }
}

async function syncMoomooHistoryWithBridge(
  options: MoomooHistoryOptions,
  venue: string,
  bridge: MoomooBridge,
  signal: AbortSignal,
): Promise<MoomooHistoryReceipt> {
  const account = await bridge.getAccount(signal);
  if (account.accountId !== options.accountId) {
    throw new Error("moomoo history account identity mismatch");
  }
  const positions = await bridge.getPositions(signal);
  const deals = await bridge.getDeals(signal);
  // Protection is perception, not the money baseline. A failed open-order read
  // degrades that section instead of discarding a verified position snapshot.
  let protection = EMPTY_PROTECTION;
  let protectionStatus: "observed" | "unavailable" = "unavailable";
  try {
    protection = moomooProtectionCoverage(positions, await bridge.getOpenOrders(signal));
    protectionStatus = "observed";
  } catch {
    protectionStatus = "unavailable";
  }
  const syncId = randomUUID();
  await appendFinanceBrokerHistory(
    options.directory,
    {
      kind: "broker_history",
      accountId: options.accountId,
      venue,
      query: `moomoo_snapshot:${new Date().toISOString()}`,
      cursor: "",
      payload: buildMoomooSnapshotPayload(account, positions),
    },
    { signal },
  );
  // Deals are written to the SAME `activities:` stream the Alpaca path uses, so
  // `reconcileFinanceBrokerActivities` reconciles moomoo without a parallel mechanism.
  const activities = mapMoomooDealsToActivities(deals);
  if (activities.length > 0) {
    await appendFinanceBrokerHistory(
      options.directory,
      {
        kind: "broker_history",
        accountId: options.accountId,
        venue,
        query: "activities:moomoo",
        cursor: "",
        payload: activities,
      },
      { signal },
    );
  }
  const ledgerBefore = await readFinanceAccountPositionLedger(
    options.directory,
    { accountId: options.accountId, venue },
    { signal },
  );
  const recordedByOrder = new Map<string, number>();
  for (const receipt of ledgerBefore.receipts) {
    const orderId = receiptOrderId(receipt, venue);
    if (orderId) {
      recordedByOrder.set(
        orderId,
        (recordedByOrder.get(orderId) ?? 0) + receipt.fill.filledQuantity,
      );
    }
  }
  const fillsRecorded = await appendMissingDealReceipts({
    directory: options.directory,
    accountId: options.accountId,
    venue,
    deals,
    recordedByOrder,
    signal,
  });
  const ledgerAfter = await readFinanceAccountPositionLedger(
    options.directory,
    { accountId: options.accountId, venue },
    { signal },
  );
  const positionDifferences = comparePositions(ledgerAfter.ledger.positions, positions);
  const positionsReconciled = positionDifferences.length === 0;
  // Reconcile from the whole recorded life of the account, not the bridge's 7-day window.
  const lifetimeActivities = activitiesFromReceipts(ledgerAfter.receipts);
  const reconciliationInput = {
    positions: positions.map((position) => ({
      symbol: canonicalInstrument(position.symbol),
      qty: signedMoomooPositionQuantity(position),
    })),
    cash: account.cash,
    completeFromInception: options.completeFromInception ?? false,
    activities: lifetimeActivities.length > 0 ? lifetimeActivities : activities,
  };
  const cashTolerance = Math.max(
    CASH_TOLERANCE_MIN_USD,
    Math.abs(account.equity) * CASH_TOLERANCE_EQUITY_FRACTION,
  );
  const activityHistory = reconcileFinanceBrokerActivities({
    ...reconciliationInput,
    cashToleranceUsd: cashTolerance,
  });
  const observedAt = new Date().toISOString();
  // A freshly funded paper account has no activity history to reconstruct cash from: every
  // reported dollar is the starting deposit. Classifying that as an unexplained difference would
  // make the book permanently "unreconciled", so the anchor is named explicitly. It is persisted
  // once, so the first later fill does not turn the same opening deposit into a permanent gap.
  const initialFundingAnchor =
    !(options.completeFromInception ?? false) &&
    fillsRecorded === 0 &&
    positions.length === 0 &&
    activityHistory.differences.length === 0 &&
    Math.abs(activityHistory.cashDifference - account.cash) <= 0.01;
  let openingCash = await readCashBaseline({
    directory: options.directory,
    accountId: options.accountId,
    venue,
  });
  if (openingCash === undefined && initialFundingAnchor) {
    openingCash = account.cash;
    await writeCashBaseline({
      directory: options.directory,
      accountId: options.accountId,
      venue,
      openingCash,
    });
  }
  const reconciled =
    openingCash === undefined
      ? activityHistory
      : reconcileFinanceBrokerActivities({
          ...reconciliationInput,
          openingCash,
          cashToleranceUsd: cashTolerance,
        });
  const cashBasis: "initial_funding_anchor" | "activity_reconciled" | "unresolved" =
    reconciled.status === "reconciled"
      ? initialFundingAnchor
        ? "initial_funding_anchor"
        : "activity_reconciled"
      : "unresolved";
  const unexplainedCashDifference = reconciled.cashDifference;
  const quantityBreaks = reconciled.differences.length + positionDifferences.length;
  const cashWithinTolerance =
    Number.isFinite(unexplainedCashDifference) &&
    Math.abs(unexplainedCashDifference) <= cashTolerance;
  const reconciliationBreak = quantityBreaks > 0 || !cashWithinTolerance;
  // See the field doc on MoomooHistoryReceipt: a pure-cash break with zero quantity breaks and
  // zero fills recorded this sync cannot come from a mis-recorded trade (there is no new trade),
  // and it is not the first-funding anchor. The bridge has no dividend/interest/fee read, so this
  // is the signature of a non-trade cash movement the system cannot see, not a code defect.
  // However, `getDeals` reads only a bounded 30-day window. If this sync was offline longer than
  // that window, a completed round trip (buy + sell, net zero position difference) can fall
  // entirely outside `getDeals`, leaving fillsRecorded === 0 while its realized cash impact
  // creates the break. Only label the diagnostic when the deal window is proven to cover the
  // whole span since the previous sync; otherwise leave it false (unknown).
  const dealWindowCoversSinceLastSync = await dealWindowCoversPreviousSync({
    directory: options.directory,
    accountId: options.accountId,
    venue,
    asOf: observedAt,
    signal,
  });
  const cashGapLikelyNonTradeEvent =
    reconciliationBreak &&
    quantityBreaks === 0 &&
    fillsRecorded === 0 &&
    cashBasis !== "initial_funding_anchor" &&
    dealWindowCoversSinceLastSync;
  const breakAge = await ageReconciliationBreak({
    directory: options.directory,
    key: `${venue}:${options.accountId}`,
    isBreak: reconciliationBreak,
    amount: unexplainedCashDifference,
    observedAt,
  }).catch(() => undefined);
  const tolerance = {
    cashToleranceUsd: Number(cashTolerance.toFixed(2)),
    cashWithinTolerance,
    quantityBreaks,
    material:
      Math.abs(unexplainedCashDifference) > Math.abs(account.equity) * MATERIAL_EQUITY_FRACTION ||
      quantityBreaks > 0,
    status: reconciliationBreak ? ("break" as const) : ("within_tolerance" as const),
    ...(breakAge === undefined
      ? {}
      : { breakFirstSeenAt: breakAge.firstSeenAt, breakAgeDays: breakAge.ageDays }),
    activitySource:
      lifetimeActivities.length > 0
        ? ("position_ledger_lifetime" as const)
        : ("bridge_window" as const),
    cashGapLikelyNonTradeEvent,
  };
  await appendFinanceBrokerHistory(
    options.directory,
    {
      kind: "broker_history",
      accountId: options.accountId,
      venue,
      query: `reconciliation:${observedAt}`,
      cursor: "",
      payload: [
        {
          ...reconciled,
          accountId: options.accountId,
          venue,
          cash: account.cash,
          equity: account.equity,
          positions,
          positionDifferences,
          positionsReconciled,
          protection: {
            status: protectionStatus,
            coverage: protection.coverage,
            protective: protection.protective.map((order) => ({
              id: order.orderId,
              instrument: order.instrument,
              side: order.side,
              quantity: order.quantity,
              ...(order.orderType === undefined ? {} : { orderType: order.orderType }),
              ...(order.stopPrice === undefined ? {} : { stopPrice: order.stopPrice }),
            })),
          },
          openOrders: protection.working.map((order) => ({
            id: order.orderId,
            instrument: order.instrument,
            side: order.side,
            quantity: order.quantity,
            ...(order.orderType === undefined ? {} : { orderType: order.orderType }),
            ...(order.stopPrice === undefined ? {} : { stopPrice: order.stopPrice }),
          })),
          observedAt,
          syncId,
          fillsRecorded,
          cashBasis,
          unexplainedCashDifference,
          tolerance,
        },
      ],
    },
    { signal },
  );
  return {
    syncId,
    accountId: options.accountId,
    venue,
    status: "raw_history_synced",
    positionsReconciled,
    positionCount: positions.length,
    fillsRecorded,
    positionDifferences,
    activityHistory: {
      completeFromInception: options.completeFromInception ?? false,
      status: reconciled.status,
      issues: reconciled.issues,
      differences: reconciled.differences,
      cashDifference: reconciled.cashDifference,
      cashBasis,
      unexplainedCashDifference,
      tolerance,
    },
  };
}
