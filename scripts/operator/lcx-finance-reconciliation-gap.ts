/**
 * Broker-vs-ledger reconciliation gap: the one surface that says whether the local book
 * still matches the broker, which positions exist only on one side, and how far the
 * local cash flow is from the broker's cash.
 *
 * The local ledger may be fed by several brokers at once (alpaca:paper today, moomoo:live
 * later). Each account is reconciled independently: its local positions and cash flow are
 * compared against THAT account's own broker snapshot, never the single newest snapshot
 * regardless of owner. A phantom position or a manual-reconciliation cash drift is visible
 * per account instead of silent and cross-contaminated.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-finance-reconciliation-gap.ts --json [--dir PATH]
 */

import fs from "node:fs";
import path from "node:path";
import {
  reconcileCash,
  resolveCashFeeTreatment,
  type CashFeeTreatment,
  type FinanceCashFlow,
} from "../../src/agents/finance-cash-reconciliation.js";
import {
  classifyFinanceInstrument,
  financeContractMultiplier,
} from "../../src/agents/finance-instrument-contract.js";
import {
  projectFinancePositions,
  readFinanceAccountCashFlows,
  readFinancePositionLedger,
  type FinancePositionLedgerRead,
} from "../../src/agents/finance-position-ledger.js";
import { FINANCE_POSITION_LEDGER_FILENAME } from "../../src/agents/finance-state-dir.js";
import { requireNodeSqlite } from "../../src/memory/sqlite.js";

const USAGE =
  "Usage: node --import tsx scripts/operator/lcx-finance-reconciliation-gap.ts [--json] [--dir PATH]";
const LATEST_BASENAME = "reconciliation-gap-latest.json";
/** A snapshot older than this is not trusted for a cash-drift verdict (covers weekends). */
const SNAPSHOT_MAX_AGE_MS = 72 * 60 * 60 * 1000;

type Options = Readonly<{ directory: string; json: boolean; help: boolean }>;

function parseArgs(argv: readonly string[]): Options {
  let directory = path.resolve(process.cwd(), "state", "finance");
  let json = false;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dir") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--dir requires a path");
      }
      directory = path.resolve(value);
      index += 1;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { directory, json, help };
}

type BrokerSnapshot = Readonly<{
  accountId: string;
  venue: string;
  observedAt: string | null;
  equity: number | null;
  cash: number | null;
  status: string | null;
  quantities: ReadonlyMap<string, number>;
  issues: readonly string[];
  /** Broker-reported cash not yet settled; null when the broker does not expose it. */
  unsettledCash: number | null;
  /** Broker-reported fees already debited; null when unknown. */
  fees: number | null;
  /** The broker's own verdict that it recognized fees without debiting them. */
  feesNotDebited: boolean | null;
  /** Broker account currency; null when the snapshot does not carry it. */
  currency: string | null;
}>;

/**
 * Read every broker history row, group by (venue, accountId), and keep the latest snapshot
 * per account. A single ledger may be fed by several brokers; reconciliation compares each
 * account's local book against THAT account's broker snapshot, not the single newest row.
 *
 * Only `reconciliation:` rows are snapshots. An `activities:` page appended after the last
 * snapshot carries no account cash or quantities, so accepting it would silently replace a
 * real snapshot with an empty one and report "no broker cash" for an account that has it.
 */
function readBrokerSnapshots(directory: string): readonly BrokerSnapshot[] {
  const { DatabaseSync } = requireNodeSqlite();
  const dbPath = path.join(directory, FINANCE_POSITION_LEDGER_FILENAME);
  if (!fs.existsSync(dbPath)) {
    return [];
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT sequence, body FROM finance_broker_history ORDER BY sequence")
      .all() as Array<{ sequence: number; body: string }>;
    const latest = new Map<string, { sequence: number; snapshot: BrokerSnapshot }>();
    for (const row of rows) {
      const root = JSON.parse(row.body);
      const body = root?.body ?? root;
      if (typeof body?.query !== "string" || !body.query.startsWith("reconciliation:")) {
        continue;
      }
      const accountId = String(body?.accountId ?? "");
      const venue = String(body?.venue ?? "");
      if (!accountId || !venue) {
        continue;
      }
      const entry = Array.isArray(body?.payload) ? body.payload[0] : undefined;
      if (!entry) {
        continue;
      }
      const quantities = new Map<string, number>();
      for (const q of entry.quantities ?? []) {
        const instrument = typeof q.instrument === "string" ? q.instrument : undefined;
        const quantity = Number(q.quantity);
        if (instrument && Number.isFinite(quantity)) {
          quantities.set(instrument, quantity);
        }
      }
      const snapshot: BrokerSnapshot = {
        accountId,
        venue,
        observedAt: entry.observedAt ?? entry.accountObservation?.observedAt ?? null,
        // alpaca snapshots nest account facts under accountObservation; moomoo writes them at
        // the top level. Read both, or a moomoo account with real cash/equity is reported as
        // `no_broker_cash` — the same "unreadable is not absent" trap the ledger reader guards.
        equity: Number.isFinite(entry.accountObservation?.equity)
          ? entry.accountObservation.equity
          : Number.isFinite(entry.equity)
            ? entry.equity
            : null,
        cash: Number.isFinite(entry.accountObservation?.cash)
          ? entry.accountObservation.cash
          : Number.isFinite(entry.cash)
            ? entry.cash
            : null,
        status: typeof entry.status === "string" ? entry.status : null,
        unsettledCash: Number.isFinite(entry.accountObservation?.unsettledCash)
          ? entry.accountObservation.unsettledCash
          : null,
        fees: Array.isArray(entry.fees)
          ? entry.fees.reduce(
              (sum: number, fee: { cash?: unknown }) => sum + Number(fee?.cash ?? 0),
              0,
            )
          : null,
        feesNotDebited:
          typeof entry.feeNonDebitExplained === "boolean" ? entry.feeNonDebitExplained : null,
        currency:
          typeof entry.accountObservation?.currency === "string"
            ? entry.accountObservation.currency
            : null,
        quantities,
        issues: Array.isArray(entry.issues) ? entry.issues.map(String) : [],
      };
      const key = `${venue}|${accountId}`;
      const prev = latest.get(key);
      if (prev === undefined || row.sequence > prev.sequence) {
        latest.set(key, { sequence: row.sequence, snapshot });
      }
    }
    return [...latest.values()].map((item) => item.snapshot);
  } finally {
    db.close();
  }
}

/**
 * Per-account declared starting cash. A single global baseline cannot represent two real
 * broker accounts, so the baseline is resolved per account:
 *   1. `LCX_FINANCE_STARTING_CASH_MAP` (JSON) keyed by accountId, `${venue}:${accountId}`, or venue
 *   2. else the global `LCX_FINANCE_STARTING_CASH`
 *   3. else the account's recorded opening balance (`moomoo-cash-baseline-<venue>-<account>.json`,
 *      written once by the moomoo history sync); the 1M moomoo paper book was being judged
 *      against a 100k baseline and every return derived from it was off by 10x
 *   4. else the legacy default of 100000
 */
function recordedOpeningCash(
  directory: string | undefined,
  accountId: string,
  venue: string,
): number | undefined {
  if (directory === undefined) {
    return undefined;
  }
  const account = accountId.replaceAll(/[^A-Za-z0-9._-]/gu, "_").slice(0, 80);
  const scopedVenue = venue.replaceAll(/[^A-Za-z0-9._-]/gu, "_");
  try {
    const record = JSON.parse(
      fs.readFileSync(
        path.join(directory, `moomoo-cash-baseline-${scopedVenue}-${account}.json`),
        "utf8",
      ),
    ) as { accountId?: unknown; openingCash?: unknown };
    return record.accountId === accountId &&
      typeof record.openingCash === "number" &&
      Number.isFinite(record.openingCash) &&
      record.openingCash > 0
      ? record.openingCash
      : undefined;
  } catch {
    return undefined;
  }
}

function resolveStartingCash(accountId: string, venue: string, directory?: string): number {
  const mapRaw = process.env.LCX_FINANCE_STARTING_CASH_MAP;
  if (mapRaw) {
    try {
      const map = JSON.parse(mapRaw) as Record<string, unknown>;
      for (const candidate of [accountId, `${venue}:${accountId}`, venue]) {
        const value = map[candidate];
        if (typeof value === "number" && Number.isFinite(value)) {
          return value;
        }
      }
    } catch {
      // Malformed map: fall through to the simpler env / default.
    }
  }
  const raw = process.env.LCX_FINANCE_STARTING_CASH;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return recordedOpeningCash(directory, accountId, venue) ?? 100_000;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

type Row = Readonly<{
  instrument: string;
  kind: ReturnType<typeof classifyFinanceInstrument>;
  multiplier: number;
  localQuantity: number;
  brokerQuantity: number;
  delta: number;
  classification: "matched" | "local_only" | "broker_only" | "quantity_mismatch";
}>;

type AccountReconciliation = Readonly<{
  accountId: string;
  venue: string;
  broker: {
    observedAt: string | null;
    status: string | null;
    equity: number | null;
    cash: number | null;
    issues: readonly string[];
  };
  local: {
    nonzeroPositions: number;
    recordCount: number;
    realizedPnl: number;
    unrealizedPnl: number;
  };
  cashReconciliation: {
    buyCash: number;
    sellCash: number;
    netCashFlow: number;
    brokerCash: number | null;
    impliedStartingCash: number | null;
    declaredBaseline: number;
    cashDrift: number | null;
    recordedCashAdjustments: number;
    brokerFees: number;
    /** How the broker's fees entered the model, decided from evidence, not from a venue name. */
    feeTreatment: CashFeeTreatment;
    feeTreatmentReason: string;
    /** Dividends, interest and financing the broker reported, as modelled into cash. */
    cashFlows: {
      dividend: number;
      interest: number;
      financing: number;
      transfer: number;
      net: number;
    };
    /**
     * Deposits/withdrawals the broker reported but this model leaves out of the drift: the
     * declared baseline already anchors cash at the book's start, and the paper account's own
     * funding journal entry is exactly that baseline. Adding both would double count it.
     */
    capitalTransfersExcluded: number;
    unrecordedCashDrift: number | null;
    /** reconciled | pending_settlement | unexplained_drift | no_broker_cash */
    classification: string;
    /** Fills after the snapshot window, excluded from the cash flow (not a drift). */
    pendingReceipts: number;
    interpretation: string;
  };
  positionValueReconciliation: {
    openCost: number;
    realizedPnl: number;
    unrealizedPnl: number;
    /** Ledger position value at marks: openCost + unrealizedPnl. */
    atMarks: number;
    /** Broker-implied position value: brokerEquity - brokerCash. */
    fromBroker: number | null;
    gap: number | null;
    /** The gap this book accepts before calling the two valuations different. */
    tolerance: number;
    /** Newest mark held for an open position. Marks are written on fills, not on a clock. */
    marksObservedAt: string | null;
    /** Snapshot time minus that mark's time; how far apart the two valuations are. */
    markAgeMs: number | null;
    classification:
      | "matched"
      | "position_mismatch"
      | "stale_marks"
      | "marks_predate_snapshot"
      | "unknown";
  };
  snapshotFreshness: {
    observedAt: string | null;
    ageMs: number | null;
    status: "fresh" | "stale" | "unknown";
    currency: string | null;
  };
  byClassification: {
    matched: number;
    local_only: number;
    broker_only: number;
    quantity_mismatch: number;
  };
  rows: readonly Row[];
  alert: { level: "critical" | "ok"; reasons: readonly string[] };
  manualReconciliations: readonly {
    instrument: string;
    delta: number;
    reason: string;
    at: string;
  }[];
}>;

async function reconcileOneAccount(
  ledger: FinancePositionLedgerRead,
  broker: BrokerSnapshot,
  accountCashFlows: readonly FinanceCashFlow[],
  directory?: string,
): Promise<AccountReconciliation> {
  const acctReceipts = ledger.receipts.filter(
    (receipt) => receipt.accountId === broker.accountId && receipt.venue === broker.venue,
  );
  const acctAdjustments = ledger.adjustments.filter(
    (adjustment) => adjustment.accountId === broker.accountId && adjustment.venue === broker.venue,
  );
  const acctLedger = projectFinancePositions({
    receipts: acctReceipts,
    marks: ledger.marks,
    adjustments: acctAdjustments,
  });

  // Position-value cross-check: the broker's own equity minus cash is the market value of
  // its positions. The ledger's value at marks is openCost + unrealizedPnl. When the two
  // disagree, the ledger's marks are stale (a time lag), NOT missing cash — so a cash drift
  // is a consequence of stale valuation, not a phantom withdrawal. Signed quantity x
  // contract multiplier makes this correct for shorts and options/futures alike.
  let openCost = 0;
  let realizedPnl = 0;
  let unrealizedPnl = 0;
  for (const position of acctLedger.positions) {
    const multiplier = financeContractMultiplier(position.instrument);
    openCost += Number(position.quantity) * Number(position.averageCost) * multiplier;
    realizedPnl += Number(position.realizedPnl ?? 0);
    unrealizedPnl += Number(position.unrealizedPnl ?? 0);
  }
  const positionValueAtMarks = round(openCost + unrealizedPnl, 2);
  const positionValueFromBroker =
    broker.equity !== null && broker.cash !== null ? round(broker.equity - broker.cash, 2) : null;
  const positionValueGap =
    positionValueFromBroker === null
      ? null
      : round(positionValueFromBroker - positionValueAtMarks, 2);
  // A fresh ledger compared to a stale snapshot manufactures a drift. Report the snapshot age
  // instead of blaming the book, and refuse to model a non-USD account as USD.
  const observedMs = broker.observedAt === null ? null : Date.parse(broker.observedAt);
  const snapshotAgeMs =
    observedMs === null || !Number.isFinite(observedMs) ? null : Date.now() - observedMs;
  const snapshotFreshness: "fresh" | "stale" | "unknown" =
    snapshotAgeMs === null ? "unknown" : snapshotAgeMs > SNAPSHOT_MAX_AGE_MS ? "stale" : "fresh";

  const localNonzero = acctLedger.positions.filter(
    (position) => Math.abs(Number(position.quantity)) > 1e-9,
  );
  const localQty = new Map(
    localNonzero.map((position) => [position.instrument, Number(position.quantity)]),
  );
  // Only instruments either side actually holds. The broker's activity projection lists every
  // symbol it has ever traded, and the ledger keeps a flat row for each closed position, so the
  // naive union reported 69 "matched positions" for a book holding five — an inflated count
  // that reads as broad agreement and hides how little was compared.
  const instruments = new Set(
    [...new Set([...localQty.keys(), ...broker.quantities.keys()])].filter(
      (instrument) =>
        Math.abs(localQty.get(instrument) ?? 0) > 1e-9 ||
        Math.abs(broker.quantities.get(instrument) ?? 0) > 1e-9,
    ),
  );
  const rows: Row[] = [...instruments]
    .map((instrument): Row => {
      const localQuantity = localQty.get(instrument) ?? 0;
      const brokerQuantity = broker.quantities.get(instrument) ?? 0;
      const delta = round(localQuantity - brokerQuantity, 4);
      const classification: Row["classification"] =
        Math.abs(delta) < 1e-6
          ? "matched"
          : Math.abs(brokerQuantity) < 1e-9
            ? "local_only"
            : Math.abs(localQuantity) < 1e-9
              ? "broker_only"
              : "quantity_mismatch";
      return {
        instrument,
        kind: classifyFinanceInstrument(instrument),
        multiplier: financeContractMultiplier(instrument),
        localQuantity: round(localQuantity, 4),
        brokerQuantity: round(brokerQuantity, 4),
        delta,
        classification,
      };
    })
    .toSorted(
      (a, b) =>
        Number(a.classification === "matched") - Number(b.classification === "matched") ||
        a.instrument.localeCompare(b.instrument),
    );

  const byClassification = {
    matched: rows.filter((row) => row.classification === "matched").length,
    local_only: rows.filter((row) => row.classification === "local_only").length,
    broker_only: rows.filter((row) => row.classification === "broker_only").length,
    quantity_mismatch: rows.filter((row) => row.classification === "quantity_mismatch").length,
  };
  // A value gap is only "stale marks" when the positions themselves agree. If a local-only or
  // broker-only position exists, its own notional explains the gap, and calling it stale marks
  // would send the operator to refresh prices instead of reconciling a phantom position.
  const positionMismatchCount = byClassification.local_only + byClassification.broker_only;
  // A fixed $1 tolerance calls normal mark rounding on a six-figure book "stale marks".
  // Scale it: 0.1% of the position value, floored at $50.
  const positionValueTolerance = Math.max(50, Math.abs(positionValueAtMarks) * 0.001);
  // The comparison is only evidence of a book error when both sides are valued at the same
  // time. Marks are written when a fill happens, so between fills they are the last trade price
  // while the broker values the book with live quotes; on a $200k short book a 0.5% move is
  // $1,000 and says nothing about the book. Reporting that as critical every run is how an
  // alert stops being read, so the mark's age is reported and the day it belongs to decides
  // whether the gap can be attributed to a basis mismatch.
  const marksObservedAt =
    acctLedger.positions
      .flatMap((position) => (position.markPriceAt === undefined ? [] : [position.markPriceAt]))
      .toSorted()
      .at(-1) ?? null;
  const snapshotDay = broker.observedAt?.slice(0, 10) ?? null;
  const marksPredateSnapshotDay =
    marksObservedAt !== null &&
    snapshotDay !== null &&
    marksObservedAt.slice(0, 10) !== snapshotDay;
  const markAgeMs =
    marksObservedAt === null || broker.observedAt === null
      ? null
      : Date.parse(broker.observedAt) - Date.parse(marksObservedAt);
  const positionValueClassification:
    | "matched"
    | "position_mismatch"
    | "stale_marks"
    | "marks_predate_snapshot"
    | "unknown" =
    positionValueGap === null
      ? "unknown"
      : Math.abs(positionValueGap) <= positionValueTolerance
        ? "matched"
        : positionMismatchCount > 0
          ? "position_mismatch"
          : marksPredateSnapshotDay
            ? "marks_predate_snapshot"
            : "stale_marks";

  const declaredBaseline = resolveStartingCash(broker.accountId, broker.venue, directory);
  // Contract-aware and time-aware: option premiums are multiplied by the contract size,
  // and fills that happened after the snapshot window are excluded (they are pending, not
  // a drift). This replaces the old naive `quantity * price` cash loop.
  const cashBase = {
    brokerCash: broker.cash,
    brokerObservedAt: broker.observedAt,
    declaredBaseline,
    receipts: acctReceipts.map((receipt) => ({
      instrument: receipt.instrument,
      side: receipt.side,
      quantity: Number(receipt.fill?.filledQuantity ?? receipt.quantity ?? 0),
      price: Number(receipt.fill?.fillPrice ?? receipt.referencePrice ?? 0),
      filledAt: receipt.fill?.filledAt ?? receipt.recordedAt,
    })),
    adjustments: acctAdjustments.map((adjustment) => ({
      cashDelta: Number((adjustment as { cashDelta?: number }).cashDelta ?? 0),
    })),
    brokerUnsettledCash: broker.unsettledCash,
    // Transfers are reported but not modelled into the drift: the declared baseline already
    // anchors cash at the book's start, and the account's own funding journal entry is that
    // baseline. Counting both would manufacture a drift equal to the funding. Fees travel
    // through `brokerFees` + `feeTreatment` instead, so they are filtered out here: passing one
    // as an ordinary flow would let the same commission be counted twice.
    cashFlows: accountCashFlows.filter((flow) => flow.kind !== "transfer" && flow.kind !== "fee"),
  } as const;
  // Fees are the one term whose sign the evidence has to settle: a real venue debits them, the
  // paper venue only recognizes them, and a reconciliation plug may already contain them. Probe
  // the residual without a fee term, then let the evidence pick the treatment. Passing a fee
  // without deciding this is how the same $24 was reported as a phantom drift in both directions.
  const probe = reconcileCash({ ...cashBase, brokerFees: 0 });
  const feeDecision = resolveCashFeeTreatment({
    brokerFees: broker.fees ?? 0,
    residualWithoutFee: probe.unexplained,
    brokerReportsFeesNotDebited: broker.feesNotDebited,
  });
  const cash = reconcileCash({
    ...cashBase,
    brokerFees: broker.fees ?? 0,
    feeTreatment: feeDecision.treatment,
  });
  const capitalTransfersExcluded = round(
    accountCashFlows
      .filter((flow) => flow.kind === "transfer")
      .reduce((sum, flow) => sum + Number(flow.amount), 0),
    2,
  );
  const brokerCash = broker.cash;

  const reasons: string[] = [];
  if (snapshotFreshness === "stale" && snapshotAgeMs !== null) {
    reasons.push(
      `broker snapshot is ${Math.round(snapshotAgeMs / 3_600_000)}h old; ` +
        `a cash drift against it is not reliable`,
    );
  }
  if (broker.currency !== null && broker.currency !== "USD") {
    reasons.push(`broker currency ${broker.currency} is not USD; multi-currency is not modeled`);
  }
  if (byClassification.local_only > 0) {
    reasons.push(`${byClassification.local_only} local-only position(s)`);
  }
  if (byClassification.broker_only > 0) {
    reasons.push(`${byClassification.broker_only} broker-only position(s)`);
  }
  if (byClassification.quantity_mismatch > 0) {
    reasons.push(`${byClassification.quantity_mismatch} quantity mismatch(es)`);
  }
  if (positionValueClassification === "position_mismatch" && positionValueGap !== null) {
    reasons.push(
      `position value gap ${positionValueGap} is explained by ${positionMismatchCount} unmatched ` +
        `position(s); reconcile local-only/broker-only positions before trusting cash drift`,
    );
  } else if (positionValueClassification === "stale_marks" && positionValueGap !== null) {
    reasons.push(
      `position value gap ${positionValueGap}: ledger marks are stale vs broker equity (refresh marks)`,
    );
  }
  // `marks_predate_snapshot` is deliberately not a critical reason. It says the two sides are
  // valued on different days, which no mark this system can write would fix between fills; the
  // gap and the mark's timestamp are still reported so a reader can judge it.
  if (
    cash.classification === "unexplained_drift" &&
    cash.unexplained !== null &&
    (positionValueClassification === "matched" ||
      positionValueClassification === "marks_predate_snapshot")
  ) {
    reasons.push(`unexplained cash drift ${cash.unexplained}`);
  }

  return {
    accountId: broker.accountId,
    venue: broker.venue,
    broker: {
      observedAt: broker.observedAt,
      status: broker.status,
      equity: broker.equity,
      cash: brokerCash,
      issues: broker.issues,
    },
    local: {
      nonzeroPositions: localNonzero.length,
      recordCount: acctReceipts.length + acctAdjustments.length,
      realizedPnl: round(realizedPnl, 2),
      unrealizedPnl: round(unrealizedPnl, 2),
    },
    cashReconciliation: {
      buyCash: cash.buyCash,
      sellCash: cash.sellCash,
      netCashFlow: cash.netCashFlow,
      brokerCash,
      impliedStartingCash: cash.impliedStartingCash,
      declaredBaseline,
      cashDrift: cash.cashDrift,
      recordedCashAdjustments: cash.recordedAdjustments,
      brokerFees: cash.brokerFees,
      feeTreatment: cash.feeTreatment,
      feeTreatmentReason: feeDecision.reason,
      cashFlows: cash.cashFlows,
      capitalTransfersExcluded,
      unrecordedCashDrift: cash.unexplained,
      classification: cash.classification,
      pendingReceipts: cash.pendingReceipts,
      interpretation:
        "Contract-aware (option premiums x contract multiplier) and time-aware (fills after the " +
        "broker snapshot are pending, not drift). unrecordedCashDrift is what recorded adjustments, " +
        "broker fees, non-trade cash flows and unsettled cash do NOT explain; classification says " +
        "whether that residual is reconciled, pending settlement, or a genuine unexplained drift. " +
        "feeTreatment records whether the broker's fees were subtracted, already inside the " +
        "recorded adjustments, or not debited at all, and feeTreatmentReason says why.",
    },
    positionValueReconciliation: {
      openCost: round(openCost, 2),
      realizedPnl: round(realizedPnl, 2),
      unrealizedPnl: round(unrealizedPnl, 2),
      atMarks: positionValueAtMarks,
      fromBroker: positionValueFromBroker,
      gap: positionValueGap,
      tolerance: round(positionValueTolerance, 2),
      /** Newest mark the ledger holds for an open position; marks are written on fills. */
      marksObservedAt,
      markAgeMs,
      classification: positionValueClassification,
    },
    snapshotFreshness: {
      observedAt: broker.observedAt,
      ageMs: snapshotAgeMs,
      status: snapshotFreshness,
      currency: broker.currency,
    },
    byClassification,
    rows,
    alert: { level: reasons.length > 0 ? "critical" : "ok", reasons },
    manualReconciliations: acctAdjustments.map((adjustment) => ({
      instrument: adjustment.instrument,
      delta: adjustment.quantityDelta,
      reason: adjustment.reason,
      at: adjustment.recordedAt,
    })),
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  const brokers = readBrokerSnapshots(options.directory);
  if (brokers.length === 0) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, boundary: "research_only", error: "broker_snapshot_missing" })}\n`,
    );
    process.exitCode = 1;
    return;
  }

  // Read the ledger once and reconcile each broker account independently from the same stream.
  const ledger = await readFinancePositionLedger(options.directory);

  const accounts: Record<string, AccountReconciliation> = {};
  const manualReconciliations: { instrument: string; delta: number; reason: string; at: string }[] =
    [];
  let anyCritical = false;
  const aggregateReasons: string[] = [];
  for (const broker of brokers) {
    // The broker's own non-trade cash (dividends, interest, financing, transfers). Read through
    // the verified history reader so a tampered activity page fails here instead of quietly
    // shrinking the cash this reconciliation claims to explain.
    const cashFlowRead = await readFinanceAccountCashFlows(
      options.directory,
      { accountId: broker.accountId, venue: broker.venue },
      broker.observedAt === null ? {} : { through: broker.observedAt },
    );
    const reconciliation = await reconcileOneAccount(
      ledger,
      broker,
      cashFlowRead.cashFlows,
      options.directory,
    );
    const key = `${broker.venue}|${broker.accountId}`;
    accounts[key] = reconciliation;
    manualReconciliations.push(...reconciliation.manualReconciliations);
    if (reconciliation.alert.level === "critical") {
      anyCritical = true;
      for (const reason of reconciliation.alert.reasons) {
        aggregateReasons.push(`${key} ${reason}`);
      }
    }
  }

  const receipt = {
    ok: true,
    boundary: "research_only",
    directory: options.directory,
    observedAt: new Date().toISOString(),
    accounts,
    accountCount: brokers.length,
    alert: { level: anyCritical ? "critical" : "ok", reasons: aggregateReasons },
    manualReconciliations,
    liveTouched: false,
    providerConfigTouched: false,
    protectedMemoryTouched: false,
  };

  const latestPath = path.join(options.directory, LATEST_BASENAME);
  try {
    fs.writeFileSync(latestPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  } catch (error) {
    (receipt as { latestWriteError?: string }).latestWriteError = String(error).slice(0, 300);
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
    return;
  }
  for (const [key, account] of Object.entries(accounts)) {
    process.stdout.write(
      `${key}: equity=${account.broker.equity} cash=${account.broker.cash} ` +
        `matched=${account.byClassification.matched} local-only=${account.byClassification.local_only} ` +
        `broker-only=${account.byClassification.broker_only} mismatch=${account.byClassification.quantity_mismatch} ` +
        `unrecordedDrift=${account.cashReconciliation.unrecordedCashDrift} ` +
        `fees=${account.cashReconciliation.brokerFees}(${account.cashReconciliation.feeTreatment}) ` +
        `posValueGap=${account.positionValueReconciliation.gap}(${account.positionValueReconciliation.classification})\n`,
    );
  }
  process.stdout.write(
    anyCritical ? "reconciliation: critical\n" : "reconciliation: all accounts ok\n",
  );
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`reconciliation gap failed: ${message}\n`);
  process.stdout.write(
    `${JSON.stringify({ ok: false, boundary: "research_only", error: message })}\n`,
  );
  process.exitCode = 1;
}
