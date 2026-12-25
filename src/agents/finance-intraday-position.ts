import type { FinanceExecutionReceipt } from "./finance-execution-adapter.js";
import { readFinanceIntradayDecisions } from "./finance-intraday-control-ledger.js";
import {
  FINANCE_INTRADAY_RULE_FORMS,
  resolveFinanceIntradayActiveRuleContract,
} from "./finance-intraday-paper.js";
import {
  readFinanceOwnedProtectionExitFacts,
  type FinanceOwnedProtectionExitFact,
} from "./finance-owned-protection-exits.js";
import { projectFinancePositions, readFinancePositionRecords } from "./finance-position-ledger.js";
import { readFinanceStrategyRuleLedger } from "./finance-strategy-rule-ledger.js";

const INTRADAY_INTENT_PREFIX = "intent:intraday-";

/**
 * Keep the intraday overlay's inventory separate from core/daily positions that share the
 * same broker account. An execution receipt is the ownership boundary: the strategy
 * may close only quantities opened by its own durable signal intents.
 *
 * `venue` defaults to `"alpaca:paper"` to preserve every existing caller's behavior
 * unchanged; a moomoo-venue controller (2026-12-04, Milestone B) passes its own venue so
 * moomoo-dispatched intraday receipts are not invisible to ownership tracking.
 */
export function receiptsForIntradayStrategy(
  receipts: readonly FinanceExecutionReceipt[],
  accountId?: string,
  venue: string = "alpaca:paper",
): readonly FinanceExecutionReceipt[] {
  return receipts.filter(
    (receipt) =>
      receipt.adapterKind === "venue" &&
      receipt.venue === venue &&
      receipt.intentId.startsWith(INTRADAY_INTENT_PREFIX) &&
      (accountId === undefined || receipt.accountId === accountId),
  );
}

type OpenIntradayLot = {
  entryReceiptId: string;
  intentId: string;
  instrument: string;
  /** A short lot is opened by a sell and retired by a buy. */
  side: "long" | "short";
  quantity: number;
  fillPrice: number;
};

/** Native exits are broker facts tied to an owned entry, never manufactured execution receipts. */
export function projectFinanceIntradayOwnedPositions(
  receipts: readonly FinanceExecutionReceipt[],
  protectionExits: readonly FinanceOwnedProtectionExitFact[],
) {
  const receiptIds = new Set(receipts.map((receipt) => receipt.receiptId));
  protectionExits = protectionExits.filter((exit) => receiptIds.has(exit.entryReceiptId));
  const longLots: OpenIntradayLot[] = [];
  const shortLots: OpenIntradayLot[] = [];
  const events = [
    ...receipts.map((receipt) => ({
      kind: "receipt" as const,
      at: receipt.fill.filledAt,
      key: receipt.receiptId,
      receipt,
    })),
    ...protectionExits.flatMap((exit) =>
      exit.fills.map((fill) => ({
        kind: "protection" as const,
        at: fill.occurredAt,
        key: fill.activityId,
        exit,
        fill,
      })),
    ),
  ].toSorted(
    (left, right) =>
      Date.parse(left.at) - Date.parse(right.at) || left.key.localeCompare(right.key),
  );
  for (const event of events) {
    if (event.kind === "protection") {
      const lot = longLots.find((item) => item.entryReceiptId === event.exit.entryReceiptId);
      if (!lot || event.fill.quantity > lot.quantity + 1e-6) {
        throw new Error("owned protection fill exceeds its remaining entry lot");
      }
      lot.quantity = Math.max(0, lot.quantity - event.fill.quantity);
      continue;
    }
    const { receipt } = event;
    if (receipt.side === "buy") {
      // A buy retires an existing short first; only the remainder is a new long tranche.
      let toCover = receipt.fill.filledQuantity;
      for (const lot of shortLots) {
        if (lot.instrument !== receipt.instrument || toCover <= 1e-6) {
          continue;
        }
        const covered = Math.min(lot.quantity, toCover);
        lot.quantity -= covered;
        toCover -= covered;
      }
      if (toCover > 1e-6) {
        longLots.push({
          entryReceiptId: receipt.receiptId,
          intentId: receipt.intentId,
          instrument: receipt.instrument,
          side: "long",
          quantity: toCover,
          fillPrice: receipt.fill.fillPrice,
        });
      }
      continue;
    }
    // A sell retires an existing long first; the remainder opens a short tranche.
    let toClose = receipt.fill.filledQuantity;
    for (const lot of longLots) {
      if (lot.instrument !== receipt.instrument || toClose <= 1e-6) {
        continue;
      }
      const closed = Math.min(lot.quantity, toClose);
      lot.quantity -= closed;
      toClose -= closed;
    }
    if (toClose > 1e-6) {
      shortLots.push({
        entryReceiptId: receipt.receiptId,
        intentId: receipt.intentId,
        instrument: receipt.instrument,
        side: "short",
        quantity: toClose,
        fillPrice: receipt.fill.fillPrice,
      });
    }
  }
  const openLots = longLots.filter((lot) => lot.quantity > 1e-6);
  const openShortLots = shortLots.filter((lot) => lot.quantity > 1e-6);
  const positions = projectFinancePositions({ receipts }).positions.map((position) => {
    const exits = protectionExits.filter((exit) => exit.instrument === position.instrument);
    const quantity = Number(
      (position.quantity - exits.reduce((sum, exit) => sum + exit.filledQuantity, 0)).toFixed(6),
    );
    const remaining = openLots.filter((lot) => lot.instrument === position.instrument);
    const remainingShort = openShortLots.filter((lot) => lot.instrument === position.instrument);
    const cost = remaining.reduce((sum, lot) => sum + lot.quantity * lot.fillPrice, 0);
    const shortCost = remainingShort.reduce((sum, lot) => sum + lot.quantity * lot.fillPrice, 0);
    const shortQuantity = remainingShort.reduce((sum, lot) => sum + lot.quantity, 0);
    const averageCost =
      exits.length > 0
        ? quantity > 0
          ? cost / quantity
          : 0
        : quantity >= 0
          ? position.averageCost
          : shortQuantity > 0
            ? shortCost / shortQuantity
            : position.averageCost;
    return Object.freeze({ instrument: position.instrument, quantity, averageCost });
  });
  return Object.freeze({ positions, openLots, shortLots: openShortLots, protectionExits });
}

export async function readFinanceIntradayOwnedPositions(params: {
  directory: string;
  accountId?: string;
  instrument?: string;
  receipts: readonly FinanceExecutionReceipt[];
  /**
   * Defaults to `"alpaca:paper"` (unchanged existing behavior). Broker-native protective-stop
   * facts (`readFinanceOwnedProtectionExitFacts`) are an Alpaca-only mechanism -- moomoo paper
   * never places a native stop order (confirmed 2026-11-25: moomoo paper rejects STOP orders),
   * so a non-Alpaca venue reads zero protection exits rather than asking that Alpaca-only path
   * to validate a venue it was never built to recognize.
   */
  venue?: string;
}) {
  const venue = params.venue ?? "alpaca:paper";
  const receipts = receiptsForIntradayStrategy(params.receipts, params.accountId, venue).filter(
    (receipt) => params.instrument === undefined || receipt.instrument === params.instrument,
  );
  const protectionExits =
    params.accountId && venue === "alpaca:paper"
      ? await readFinanceOwnedProtectionExitFacts({
          directory: params.directory,
          accountId: params.accountId,
          venue,
          receipts,
        })
      : [];
  return projectFinanceIntradayOwnedPositions(receipts, protectionExits);
}

/** Discover only proven retired inventory; never borrow current strategy scope or core holdings. */
export async function readFinanceRetiredIntradayExitTargets(
  directory: string,
  accountId: string,
  venue: string = "alpaca:paper",
) {
  if (!accountId.trim()) {
    throw new Error("retired exits require an account");
  }
  const { ledger } = await readFinanceStrategyRuleLedger(directory);
  const records = await readFinancePositionRecords(directory);
  const receipts = receiptsForIntradayStrategy(records.receipts, accountId, venue);
  const decisions = await readFinanceIntradayDecisions(directory);
  const book = await readFinanceIntradayOwnedPositions({ directory, accountId, venue, receipts });
  const targets = [];
  for (const rule of ledger.rules) {
    if (
      rule.state !== "retired" ||
      !FINANCE_INTRADAY_RULE_FORMS.includes(
        rule.form as (typeof FINANCE_INTRADAY_RULE_FORMS)[number],
      )
    ) {
      continue;
    }
    const contract = resolveFinanceIntradayActiveRuleContract(rule, { allowRetiredExit: true });
    if (!contract.eligibility.automatedPaperPlacementAllowed) {
      continue;
    }
    const bound = receipts.filter((receipt) =>
      decisions.some(
        (record) =>
          receipt.intentId === `intent:${record.input.signalId}` &&
          receipt.side === record.input.action &&
          receipt.instrument === record.input.instrument &&
          record.input.strategyRule === rule.ruleId &&
          record.input.strategyBinding?.declarationRef === contract.declarationRef &&
          record.input.strategyBinding?.activationRef === contract.activationRef &&
          record.input.strategyBinding?.scope !== "explicit_diagnostic",
      ),
    );
    const boundBook = projectFinanceIntradayOwnedPositions(bound, book.protectionExits);
    for (const position of boundBook.positions) {
      if (
        position.quantity !== 0 &&
        (contract.paperUniverseScope === "fresh_us_equity_selection_v1" ||
          contract.instruments.includes(position.instrument)) &&
        position.quantity ===
          book.positions.find((p) => p.instrument === position.instrument)?.quantity
      ) {
        targets.push({
          instrument: position.instrument,
          quantity: Math.abs(position.quantity),
          contract,
        });
      }
    }
  }
  return targets;
}

/**
 * Open lots from an opted-in dynamic Paper rule remain managed after leaving the entry universe.
 *
 * The venue is the caller's: intraday receipts used to be `alpaca:paper` only (measured
 * 2026-12-06), but since the moomoo migration the active rule also fills on `moomoo:paper`
 * (2026-12-23 DELL). Keeping the venue fixed at alpaca hid every moomoo lot from its exit.
 * The account may still be `null` = "whichever account holds intraday inventory at this venue".
 */
export async function readFinanceDynamicIntradayExitTargets(
  directory: string,
  accountId: string | null,
  selectedInstruments: readonly string[],
  venue: string = "alpaca:paper",
) {
  if (accountId !== null && !accountId.trim()) {
    throw new Error("dynamic exits require an account");
  }
  const { ledger } = await readFinanceStrategyRuleLedger(directory);
  const records = await readFinancePositionRecords(directory);
  const allIntraday = records.receipts.filter(
    (receipt) =>
      receipt.adapterKind === "venue" &&
      receipt.venue === venue &&
      (accountId === null || receipt.accountId === accountId) &&
      receipt.fill.filledQuantity > 0 &&
      receipt.fill.terminalOrderIdentity?.terminal === true &&
      receipt.intentId.startsWith(INTRADAY_INTENT_PREFIX),
  );
  const decisions = await readFinanceIntradayDecisions(directory);
  const allBook = await readFinanceIntradayOwnedPositions({
    directory,
    ...(accountId === null ? {} : { accountId }),
    venue,
    receipts: allIntraday,
  });
  const selected = new Set(selectedInstruments.map((instrument) => instrument.toUpperCase()));
  const targets = [];
  for (const rule of ledger.rules) {
    if (
      rule.state !== "active" ||
      !FINANCE_INTRADAY_RULE_FORMS.includes(
        rule.form as (typeof FINANCE_INTRADAY_RULE_FORMS)[number],
      )
    ) {
      continue;
    }
    const contract = resolveFinanceIntradayActiveRuleContract(rule);
    if (contract.paperUniverseScope !== "fresh_us_equity_selection_v1") {
      continue;
    }
    const bound = allIntraday.filter((receipt) =>
      decisions.some(
        (record) =>
          receipt.intentId === `intent:${record.input.signalId}` &&
          receipt.side === record.input.action &&
          receipt.instrument === record.input.instrument &&
          record.input.strategyRule === rule.ruleId &&
          record.input.strategyBinding?.declarationRef === contract.declarationRef &&
          record.input.strategyBinding?.activationRef === contract.activationRef &&
          record.input.strategyBinding?.scope === "system_universe",
      ),
    );
    const boundBook = projectFinanceIntradayOwnedPositions(bound, allBook.protectionExits);
    for (const position of boundBook.positions) {
      if (
        position.quantity !== 0 &&
        !selected.has(position.instrument) &&
        position.quantity ===
          allBook.positions.find((item) => item.instrument === position.instrument)?.quantity
      ) {
        targets.push({
          instrument: position.instrument,
          quantity: Math.abs(position.quantity),
          contract,
        });
      }
    }
  }
  return targets;
}
