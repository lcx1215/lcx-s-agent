// GATE (memory/finance-system-map.md G2 G7 G8): account facts, quotes and unknown-order resolution
// for moomoo. Its instrument set must include every holding, or a held name can never be exited.
// Resolution confirms only an unambiguous terminal broker order; it never writes the position ledger.
/**
 * Moomoo daily-cycle controller.
 *
 * The Alpaca controller owns Alpaca paper account, quote, reconciliation and recovery
 * adapters. This module is the moomoo equivalent for the daily cycle's minimum safe loop:
 *
 *  - account book: broker positions read through the moomoo bridge;
 *  - execution quote: a live moomoo quote bound to the exact instrument/side that
 *    compiled the order;
 *  - safety facts: a fresh account snapshot, broker positions, working orders and the
 *    bound quote, so the shared execution gate can admit or refuse the order;
 *  - policy: a controller-owned moomoo policy file, never model output.
 *
 * It deliberately does not invent reconciliation evidence. An identity mismatch blocks
 * the book rather than being flattened into "ready". A working order is not a holding:
 * it belongs to the per-order gate, which refuses a new order on that instrument and
 * leaves every other instrument tradable. A short position is different — this book
 * cannot represent one, so the run refuses by name instead of silently reading it as flat.
 * The moomoo adapter's terminal identity requirement still applies.
 */
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type {
  FinanceDailyAccountBook,
  FinanceDailyCycleExecutionQuote,
  FinanceDailyCycleExecutionQuoteProvider,
  FinanceDailyCycleParams,
} from "./finance-daily-cycle.js";
import type { FinanceExecutionFill, FinanceExecutionReceipt } from "./finance-execution-adapter.js";
import {
  createFinanceExecutionSafetyContext,
  FinanceExecutionSafetyFactsError,
  readFinanceExecutionSafetyClaims,
  reconcileFinanceExecutionClaims,
  type FinanceExecutionSafetyClaim,
  type FinanceExecutionSafetyContextFactory,
  type FinanceExecutionSafetyFacts,
  type FinanceExecutionSafetyPolicy,
} from "./finance-execution-safety.js";
import { classifyFinanceInstrument as classifyFinanceContractInstrument } from "./finance-instrument-contract.js";
import {
  fromMoomooCode,
  MoomooBridgeClient,
  type MoomooBridge,
  type MoomooDeal,
  type MoomooOpenOrder,
  type MoomooQuote,
} from "./finance-moomoo-bridge.js";
import {
  isMoomooProtectiveOrder,
  isMoomooWorkingOrder,
  signedMoomooPositionQuantity,
} from "./finance-moomoo-orders.js";
import { financeOutcomeFeedbackPolicySchema } from "./finance-outcome-feedback.js";
import { readFinanceAccountPositionLedger } from "./finance-position-ledger.js";

export const financeMoomooCyclePolicySchema = z
  .object({
    schemaVersion: z.literal("lcx_moomoo_cycle_policy_v1"),
    accountId: z.string().trim().min(1),
    planId: z.string().trim().min(1),
    revision: z.string().trim().min(1),
    peakEquity: z.number().positive().finite(),
    peakScope: z.string().trim().min(1),
    unhedged: z.literal(true),
    maxPortfolioDrawdownFraction: z.number().min(0).lt(1),
    maxGrossExposure: z.number().positive().finite(),
    maxGrossExposureEquityMultiple: z.number().positive().finite().optional(),
    /** Require a venue-side stop for every long entry and full stop coverage for held longs. */
    requireProtectiveStop: z.boolean().optional(),
    /** Policy-owned thresholds for the realized-outcome risk multiplier. */
    outcomeFeedback: financeOutcomeFeedbackPolicySchema.optional(),
    /**
     * Capital declared for research option sleeves, as a fraction of equity. 0/absent keeps
     * options research-only. The daily cycle splits this across current `option-*` candidates
     * and scales the other sleeves down by the same amount, so the total stays within 1.
     */
    optionSleeveBudgetFraction: z.number().min(0).max(0.05).optional(),
    /** Underlyings the options research sleeve may propose; absent means no option research. */
    optionUnderlyings: z
      .array(
        z
          .string()
          .trim()
          .regex(/^[A-Z][A-Z0-9.]{0,14}$/u),
      )
      .max(10)
      .optional(),
    marginAuthorization: z
      .object({
        riskModel: z.literal("margin_unhedged_spot"),
        buyingPowerUtilizationFraction: z.number().gt(0).lte(1),
      })
      .strict()
      .optional(),
    shortAuthorization: z
      .object({ enabled: z.literal(true) })
      .strict()
      .optional(),
    authorizationMode: z.enum(["until_expiry", "until_revoked"]),
    expiresAt: z.string().datetime().optional(),
  })
  .strict();

/** Broker states after which an order's dealt quantity can no longer change. */
const MOOMOO_TERMINAL_ORDER_STATUSES = new Set([
  "FILLED_ALL",
  "CANCELLED_PART",
  "CANCELLED_ALL",
  "FILL_CANCELLED",
  "FAILED",
  "DELETED",
  "DISABLED",
  "TIMEOUT",
]);

/**
 * Resolve an unknown or reserved claim from the broker's own order history (2026-11-25).
 *
 * moomoo assigns no client order id, so the order is identified the way an operations desk
 * would: same instrument and side, placed no earlier than two minutes before the claim's quote,
 * no larger than the claimed quantity, terminal at the broker, and not already the fill of another
 * confirmed claim. Exactly one such order resolves the claim; zero or several leave it blocked.
 * Before this, moomoo had no resolver at all, so every uncertain order (BRK.B, IEFA) locked the
 * account until a person retired the claim by hand.
 */
export function resolveMoomooClaimFromDeals(params: {
  claim: Readonly<FinanceExecutionSafetyClaim>;
  deals: readonly MoomooDeal[];
  venue: string;
  usedOrderIds: ReadonlySet<string>;
}): FinanceExecutionFill | undefined {
  const intent = params.claim.binding?.intent;
  if (!intent) {
    return undefined;
  }
  const after = Date.parse(intent.referencePriceAt) - 2 * 60_000;
  const candidates = params.deals.filter(
    (deal) =>
      fromMoomooCode(deal.code) === intent.instrument.trim().toUpperCase() &&
      deal.side === intent.side &&
      Number.isFinite(Date.parse(deal.tradedAt)) &&
      Date.parse(deal.tradedAt) >= after &&
      deal.quantity > 0 &&
      deal.quantity <= intent.quantity &&
      deal.price > 0 &&
      !params.usedOrderIds.has(deal.orderId),
  );
  const orderIds = new Set(candidates.map((deal) => deal.orderId));
  if (orderIds.size !== 1) {
    return undefined;
  }
  const deal = candidates.at(-1) as MoomooDeal;
  if (!MOOMOO_TERMINAL_ORDER_STATUSES.has(String(deal.status ?? "").toUpperCase())) {
    return undefined;
  }
  return Object.freeze({
    filledQuantity: deal.quantity,
    fillPrice: deal.price,
    filledAt: deal.tradedAt,
    venueRef: `${params.venue}:${deal.orderId}`,
    terminalOrderIdentity: Object.freeze({ orderId: deal.orderId, terminal: true as const }),
  });
}

export type FinanceMoomooCycleController = Readonly<{
  accountId: string;
  venue: string;
  accountBookProvider: NonNullable<FinanceDailyCycleParams["accountBookProvider"]>;
  executionQuoteProvider: FinanceDailyCycleExecutionQuoteProvider;
  createSafetyContext: FinanceExecutionSafetyContextFactory;
  executionPolicyExpiresAt: string | null;
  executionPolicyAuthorizationMode: "until_expiry" | "until_revoked";
  close: () => void;
}>;

export function createFinanceMoomooCycleController(options: {
  directory: string;
  policy: unknown;
  instruments: readonly string[];
  mode: "paper" | "live";
  maxAgeMs: number;
  bridge?: MoomooBridge;
  /**
   * Read-only option quotes (Alpaca's chain), keyed by OCC. moomoo's paper account has no
   * OPRA market-data permission, so `getQuote` cannot answer for an option. Absent means
   * options are refused with a named reason rather than silently priced from the stock.
   */
  optionQuoteProvider?: (instrument: string, signal: AbortSignal) => Promise<MoomooQuote>;
  /**
   * Protective stop price for an uncovered position, evaluated against the current mark.
   *
   * Recovery otherwise falls back to the last receipt or claim price, which is the entry-time
   * level: on this book that is 25%–30% below entry, so the "protection" would exist without
   * protecting anything. Returning `undefined` keeps the fallback order intact.
   */
  protectiveStopPrice?: (input: {
    instrument: string;
    quantity: number;
    markPrice: number;
  }) => number | undefined;
  now?: () => number;
}): FinanceMoomooCycleController {
  const policy = financeMoomooCyclePolicySchema.parse(options.policy);
  const policyExpiresAt =
    policy.authorizationMode === "until_revoked" ? null : (policy.expiresAt ?? null);
  // moomoo places US equities and US listed options. Crypto/forex still have no adapter here.
  const instruments = new Set(
    options.instruments.filter(
      (instrument) =>
        classifyFinanceContractInstrument(instrument) === "option" ||
        /^[A-Z][A-Z0-9.]{0,14}$/.test(instrument),
    ),
  );
  // moomoo cannot attach a protective stop to an option. Requiring stops therefore
  // withholds option instruments from this controller instead of throwing: throwing here
  // bricked every cycle for a configuration the policy schema accepts, and equities — the
  // 98% of the book that can be protected — went untraded because 2% could not be.
  const optionsWithheldForStops = new Set<string>();
  if (policy.requireProtectiveStop === true) {
    const optionInstruments = [...instruments].filter(
      (instrument) => classifyFinanceContractInstrument(instrument) === "option",
    );
    for (const instrument of optionInstruments) {
      instruments.delete(instrument);
      optionsWithheldForStops.add(instrument);
    }
  }
  if (
    !instruments.size ||
    !Number.isFinite(options.maxAgeMs) ||
    options.maxAgeMs <= 0 ||
    options.maxAgeMs > 120000 ||
    (policy.authorizationMode === "until_expiry" && policyExpiresAt === null) ||
    (policyExpiresAt !== null && Date.parse(policyExpiresAt) <= Date.now())
  ) {
    throw new Error("invalid or expired moomoo daily controller configuration");
  }

  const venue = `moomoo:${options.mode}`;
  const accountId = policy.accountId;
  const bridge = options.bridge ?? new MoomooBridgeClient(options.mode);
  const ownsBridge = options.bridge === undefined;
  const now = options.now ?? Date.now;
  const peakFile = path.join(
    options.directory,
    `account-peak-${createHash("sha256")
      .update(JSON.stringify([venue, accountId, policy.peakScope]))
      .digest("hex")}.jsonl`,
  );
  const quoteBindings = new Map<
    string,
    { quote: FinanceDailyCycleExecutionQuote; raw: MoomooQuote }
  >();

  const operationExpiresAt = () => policyExpiresAt ?? new Date(now() + 5 * 60_000).toISOString();

  async function readPeak(equity: number): Promise<number> {
    let peak = policy.peakEquity;
    try {
      const raw = await fs.readFile(peakFile, "utf8");
      for (const line of raw.split("\n")) {
        if (!line.trim()) {
          continue;
        }
        try {
          const value = JSON.parse(line) as { peakEquity?: unknown };
          if (typeof value.peakEquity === "number" && Number.isFinite(value.peakEquity)) {
            peak = Math.max(peak, value.peakEquity);
          }
        } catch {
          // A truncated trailing line is not a reason to inflate or reset the peak.
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new FinanceExecutionSafetyFactsError("account_snapshot_unavailable");
      }
    }
    const observed = Math.max(peak, equity);
    if (observed > peak) {
      await fs.appendFile(
        peakFile,
        JSON.stringify({ peakEquity: observed, at: new Date(now()).toISOString() }) + "\n",
        { mode: 0o600 },
      );
    }
    return observed;
  }

  function stopsCoverPositions(
    positions: readonly { instrument: string; quantity: number }[],
    stops: readonly MoomooOpenOrder[],
  ): boolean {
    return positions.every((position) => {
      const covered = stops
        .filter((order) => fromMoomooCode(order.instrument) === position.instrument)
        .reduce((sum, order) => sum + order.quantity, 0);
      return covered + 1e-9 >= position.quantity;
    });
  }

  function latestProtectiveStopPrice(
    receipts: readonly FinanceExecutionReceipt[],
    instrument: string,
  ): number | undefined {
    let best: { at: number; price: number } | undefined;
    for (const receipt of receipts) {
      if (receipt.instrument.trim().toUpperCase() !== instrument) {
        continue;
      }
      const protection = receipt.fill.protectionOrder;
      if (!protection) {
        continue;
      }
      const price = protection.stopPrice;
      if (!Number.isFinite(price) || price <= 0) {
        continue;
      }
      const at = Date.parse(receipt.fill.filledAt) || Date.parse(receipt.recordedAt);
      if (!Number.isFinite(at)) {
        continue;
      }
      if (best === undefined || at >= best.at) {
        best = { at, price };
      }
    }
    return best?.price;
  }

  function intendedStopPrice(
    claims: Awaited<ReturnType<typeof readFinanceExecutionSafetyClaims>>,
    instrument: string,
  ): number | undefined {
    let best: { at: number; price: number } | undefined;
    for (const claim of claims) {
      if (claim.instrument.trim().toUpperCase() !== instrument) {
        continue;
      }
      if (claim.binding?.intent.side !== "buy") {
        continue;
      }
      const price = claim.binding.intent.stopPrice;
      if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
        continue;
      }
      const at = Date.parse(claim.at);
      if (!Number.isFinite(at)) {
        continue;
      }
      if (best === undefined || at >= best.at) {
        best = { at, price };
      }
    }
    return best?.price;
  }

  /**
   * Re-arm the protective stop for a held long whose venue stop disappeared (a cancelled
   * stop, a failed maintenance action, or a crash between fill and protection). The price
   * comes from the last receipt that actually carried a stop, or the uncertain execution
   * claim's original intent; it is never inferred from the current market price.
   */
  async function recoverUncoveredStops(params: {
    positions: readonly { instrument: string; quantity: number; marketValue: number }[];
    stops: readonly MoomooOpenOrder[];
    signal: AbortSignal;
  }): Promise<boolean> {
    const uncovered = params.positions
      .map((position) => {
        const covered = params.stops
          .filter((order) => fromMoomooCode(order.instrument) === position.instrument)
          .reduce((sum, order) => sum + order.quantity, 0);
        return {
          instrument: position.instrument,
          quantity: position.quantity - covered,
          // The mark belongs to the whole position, so a partially covered name keeps its
          // real reference price instead of dividing by the uncovered remainder.
          positionQuantity: position.quantity,
          marketValue: position.marketValue,
        };
      })
      .filter((position) => position.quantity > 1e-9);
    if (uncovered.length === 0) {
      return true;
    }
    if (!bridge.placeProtection) {
      return false;
    }
    let receipts: readonly FinanceExecutionReceipt[] = [];
    try {
      receipts = (
        await readFinanceAccountPositionLedger(
          options.directory,
          { accountId, venue },
          { signal: params.signal },
        )
      ).receipts;
    } catch {
      // The ledger is a diagnostic aid here; the execution claim may still carry the stop.
    }
    let claims: Awaited<ReturnType<typeof readFinanceExecutionSafetyClaims>> = [];
    try {
      claims = await readFinanceExecutionSafetyClaims({
        stateDir: options.directory,
        accountId,
        venue,
        signal: params.signal,
      });
    } catch {
      // An unreadable claim journal leaves the receipt-derived price as the only source.
    }
    for (const target of uncovered) {
      const markPrice =
        target.positionQuantity !== 0
          ? Math.abs(target.marketValue / target.positionQuantity)
          : Number.NaN;
      const proposed =
        options.protectiveStopPrice !== undefined && Number.isFinite(markPrice) && markPrice > 0
          ? options.protectiveStopPrice({
              instrument: target.instrument,
              quantity: target.quantity,
              markPrice,
            })
          : undefined;
      // A rule-derived level wins over the entry-time fallback, but only when it sits
      // strictly below the current mark: a stop at or above price is not a stop.
      const stopPrice =
        proposed !== undefined && Number.isFinite(proposed) && proposed > 0 && proposed < markPrice
          ? proposed
          : (latestProtectiveStopPrice(receipts, target.instrument) ??
            intendedStopPrice(claims, target.instrument));
      if (stopPrice === undefined) {
        return false;
      }
      const protection = await bridge.placeProtection(
        target.instrument,
        target.quantity,
        stopPrice,
        params.signal,
      );
      if (protection.quantity !== target.quantity || protection.stopPrice !== stopPrice) {
        return false;
      }
    }
    return true;
  }

  async function readAccountSnapshot(signal: AbortSignal) {
    const [account, positions, openOrders] = await Promise.all([
      bridge.getAccount(signal),
      bridge.getPositions(signal),
      bridge.getOpenOrders(signal),
    ]);
    if (account.accountId !== accountId) {
      throw new FinanceExecutionSafetyFactsError("account_snapshot_unavailable");
    }
    if (account.status !== "ACTIVE" || account.tradingBlocked) {
      throw new FinanceExecutionSafetyFactsError("account_snapshot_unavailable");
    }
    if (account.currency !== "USD" || !Number.isFinite(account.equity) || account.equity <= 0) {
      throw new FinanceExecutionSafetyFactsError("account_snapshot_unavailable");
    }
    return { account, positions, openOrders };
  }

  /**
   * Close out unknown claims against broker history before the book is read. Journal only: the
   * ledger receives the same fill through the history sync (one receipt per broker order), so
   * resolving here never double-books a position. Failure leaves the gate blocking, as before.
   */
  async function resolveUnknownClaims(signal: AbortSignal): Promise<void> {
    const claims = await readFinanceExecutionSafetyClaims({
      stateDir: options.directory,
      accountId,
      venue,
      signal,
    });
    if (!claims.some((claim) => claim.status === "unknown" || claim.status === "reserved")) {
      return;
    }
    const usedOrderIds = new Set(
      claims.flatMap((claim) =>
        claim.status === "confirmed" && claim.fill?.terminalOrderIdentity
          ? [claim.fill.terminalOrderIdentity.orderId]
          : [],
      ),
    );
    const deals = await bridge.getDeals(signal);
    await reconcileFinanceExecutionClaims({
      stateDir: options.directory,
      accountId,
      venue,
      signal,
      resolve: async (claim) =>
        claim.binding?.adapterId === "moomoo-venue"
          ? resolveMoomooClaimFromDeals({ claim, deals, venue, usedOrderIds })
          : undefined,
    });
  }

  const accountBookProvider: NonNullable<FinanceDailyCycleParams["accountBookProvider"]> = async (
    signal,
  ) => {
    // Never fatal (the gate still blocks an unresolved account), but never silent either.
    await resolveUnknownClaims(signal).catch((error: unknown) => {
      process.stderr.write(
        `moomoo unknown-claim resolution failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    });
    let snapshot = await readAccountSnapshot(signal);
    let positions: { instrument: string; quantity: number; marketValue: number }[] = [];
    let stops: MoomooOpenOrder[] = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // A working order is a fact about an order, not about what is held. It used to
      // refuse the whole book, so one resting limit order at 09:30 cost every instrument
      // the entire session. The per-order gate refuses a new order on that instrument;
      // the rest of the book stays tradable.
      // A closed option can stay in the broker's position list with quantity 0 and value 0.
      // It is not a holding: carrying it into the book failed the cycle's own snapshot
      // validation ("invalid account-bound position") and stopped the entire day.
      positions = snapshot.positions
        .filter((position) => signedMoomooPositionQuantity(position) !== 0)
        .map((position) => {
          const instrument = fromMoomooCode(position.symbol);
          const quantity = signedMoomooPositionQuantity(position);
          // Signed book (2026-11-24): a short is a negative quantity with a negative market
          // value, so the cycle sizes against what is actually owed instead of refusing the day.
          return {
            instrument,
            quantity,
            marketValue:
              quantity < 0 ? -Math.abs(position.marketValue) : Math.abs(position.marketValue),
          };
        });
      if (policy.requireProtectiveStop !== true) {
        break;
      }
      stops = snapshot.openOrders.filter(isMoomooProtectiveOrder);
      if (stopsCoverPositions(positions, stops)) {
        break;
      }
      if (attempt === 1) {
        throw new FinanceExecutionSafetyFactsError("execution_recovery_incomplete");
      }
      const recovered = await recoverUncoveredStops({ positions, stops, signal });
      if (!recovered) {
        throw new FinanceExecutionSafetyFactsError("execution_recovery_incomplete");
      }
      snapshot = await readAccountSnapshot(signal);
    }
    if (policy.requireProtectiveStop === true && !stopsCoverPositions(positions, stops)) {
      throw new FinanceExecutionSafetyFactsError("execution_recovery_incomplete");
    }
    const observedAt = new Date(now()).toISOString();
    return Object.freeze({
      accountId,
      venue,
      observedAt,
      expiresAt: new Date(now() + options.maxAgeMs).toISOString(),
      equity: snapshot.account.equity,
      // Observed broker cash from this same read: the intraday entry path bounds a buy
      // to it so an order is not sized above the cash the safety gate will require.
      ...(Number.isFinite(snapshot.account.cash) && snapshot.account.cash >= 0
        ? { availableCash: snapshot.account.cash }
        : {}),
      positions,
    }) satisfies FinanceDailyAccountBook;
  };

  const executionQuoteProvider: FinanceDailyCycleExecutionQuoteProvider = async (
    request,
    signal,
  ) => {
    if (!instruments.has(request.instrument)) {
      throw new Error("instrument outside controller universe");
    }
    const instrumentKind = classifyFinanceContractInstrument(request.instrument);
    const raw =
      instrumentKind === "option"
        ? options.optionQuoteProvider
          ? await options.optionQuoteProvider(request.instrument, signal)
          : (() => {
              throw new Error("option quote source is not configured; moomoo has no OPRA data");
            })()
        : await bridge.getQuote(request.instrument, signal);
    const observedMs = Date.parse(raw.observedAt);
    if (
      !Number.isFinite(observedMs) ||
      observedMs > now() + 5_000 ||
      now() - observedMs > options.maxAgeMs
    ) {
      throw new Error("moomoo quote is stale or not observable");
    }
    const referencePrice =
      request.side === "buy" ? (raw.askPrice ?? raw.price) : (raw.bidPrice ?? raw.price);
    if (!Number.isFinite(referencePrice) || referencePrice <= 0) {
      throw new Error("moomoo quote has no usable reference price");
    }
    const quote: FinanceDailyCycleExecutionQuote = Object.freeze({
      referencePrice,
      referencePriceAt: raw.observedAt,
      sourceUrlOrArtifact: `moomoo:quote:${raw.instrument}:${raw.observedAt}`,
      ...(raw.bidPrice === undefined ? {} : { bidPrice: raw.bidPrice }),
      ...(raw.askPrice === undefined ? {} : { askPrice: raw.askPrice }),
      feed: "moomoo-opend",
      priceBasis: request.side === "buy" ? "ask" : "bid",
      maxAgeMs: options.maxAgeMs,
    });
    quoteBindings.set(`${request.instrument}:${request.side}`, { quote, raw });
    return quote;
  };

  const createSafetyContext: FinanceExecutionSafetyContextFactory = (binding) => {
    if (optionsWithheldForStops.has(binding.intent.instrument)) {
      throw new Error(
        "moomoo protective stops are not supported for options; this option instrument is withheld while requireProtectiveStop is true",
      );
    }
    if (
      binding.adapterId !== "moomoo-venue" ||
      binding.venue !== venue ||
      !instruments.has(binding.intent.instrument)
    ) {
      throw new Error("daily execution binding mismatch");
    }
    if (
      policy.requireProtectiveStop === true &&
      binding.intent.side === "buy" &&
      (!Number.isFinite(binding.intent.stopPrice) || (binding.intent.stopPrice ?? 0) <= 0)
    ) {
      throw new Error("moomoo policy requires an explicit protective stop for a buy");
    }
    const key = `${binding.intent.instrument}:${binding.intent.side}`;
    const bound = quoteBindings.get(key);
    quoteBindings.delete(key);
    if (!bound) {
      throw new FinanceExecutionSafetyFactsError("quote_binding_missing");
    }
    const authorityExpiresAt = operationExpiresAt();
    const safetyPolicy: FinanceExecutionSafetyPolicy = Object.freeze({
      planId: policy.planId,
      revision: policy.revision,
      riskModel: policy.marginAuthorization ? "margin_unhedged_spot" : "fully_funded_unhedged_spot",
      ...(policy.marginAuthorization
        ? {
            buyingPowerUtilizationFraction:
              policy.marginAuthorization.buyingPowerUtilizationFraction,
          }
        : {}),
      ...(policy.shortAuthorization === undefined ? {} : { shortAuthorized: true }),
      authorizedSide: binding.intent.side,
      authorizedQuantity: binding.intent.quantity,
      expiresAt: authorityExpiresAt,
      maxPortfolioDrawdownFraction: policy.maxPortfolioDrawdownFraction,
      maxGrossExposure: policy.maxGrossExposure,
      ...(policy.maxGrossExposureEquityMultiple === undefined
        ? {}
        : { maxGrossExposureEquityMultiple: policy.maxGrossExposureEquityMultiple }),
      maxAccountAgeMs: options.maxAgeMs,
      maxQuoteAgeMs: options.maxAgeMs,
      maxInstrumentEvidenceAgeMs: options.maxAgeMs,
    });

    return createFinanceExecutionSafetyContext({
      stateDir: options.directory,
      accountId,
      adapterId: "moomoo-venue",
      venue,
      intent: binding.intent,
      budget: binding.budget,
      policy: safetyPolicy,
      readFacts: async (signal): Promise<FinanceExecutionSafetyFacts | undefined> => {
        let claims;
        try {
          claims = await readFinanceExecutionSafetyClaims({
            stateDir: options.directory,
            accountId,
            venue,
            signal,
          });
        } catch {
          throw new FinanceExecutionSafetyFactsError("account_snapshot_unavailable");
        }
        const snapshot = await readAccountSnapshot(signal);
        const position = snapshot.positions.find(
          (candidate) => fromMoomooCode(candidate.symbol) === binding.intent.instrument,
        );
        const positionQuantity = position ? signedMoomooPositionQuantity(position) : 0;
        const grossExposure = snapshot.positions.reduce(
          (sum, candidate) => sum + Math.abs(candidate.marketValue),
          0,
        );
        const peakEquity = await readPeak(snapshot.account.equity);
        const observedAt = new Date(now()).toISOString();
        const quoteExpiresAt = new Date(
          Date.parse(bound.quote.referencePriceAt) + options.maxAgeMs,
        ).toISOString();
        const protectiveOrders = snapshot.openOrders.filter(
          (order) =>
            order.side === "sell" &&
            isMoomooProtectiveOrder(order) &&
            fromMoomooCode(order.instrument) === binding.intent.instrument,
        );
        const reservedSellQuantity = protectiveOrders.reduce(
          (sum, order) => sum + order.quantity,
          0,
        );
        // Scoped to this order's instrument: a resting order on AAPL is a fact about an
        // AAPL order, not a reason to refuse a MSFT order. The gate's contract is
        // "a fact about this order blocks it", so the list must be that narrow.
        const workingOrderIds = snapshot.openOrders
          .filter(
            (order) =>
              isMoomooWorkingOrder(order) &&
              fromMoomooCode(order.instrument) === binding.intent.instrument,
          )
          .map((order) => order.orderId);
        const lastClaim = claims.at(-1);
        return {
          ...(lastClaim === undefined ? {} : { reconciledThroughClaimId: lastClaim.id }),
          accountId,
          adapterId: "moomoo-venue",
          venue,
          instrument: binding.intent.instrument,
          instrumentEvidence: {
            source: `moomoo:account:${venue}`,
            observedAt,
            assetType:
              classifyFinanceContractInstrument(binding.intent.instrument) === "option"
                ? "spot_option"
                : "spot_equity",
            fullyPaid: true,
            marginEnabled: false,
            hedged: false,
          },
          snapshotId: randomUUID(),
          source: `moomoo-controller:${policy.planId}:${policy.revision}:${options.mode}`,
          observedAt,
          expiresAt: new Date(now() + options.maxAgeMs).toISOString(),
          positionQuantity,
          reservedSellQuantity,
          ...(protectiveOrders.length === 0
            ? {}
            : {
                protectiveOrderIds: protectiveOrders.map((order) => order.orderId),
                protectiveOrders: protectiveOrders.map((order) => ({
                  id: order.orderId,
                  quantity: order.quantity,
                  stopPrice: order.stopPrice!,
                  orderType:
                    order.orderType === "stop_limit" ? ("stop_limit" as const) : ("stop" as const),
                  ...(order.limitPrice === undefined ? {} : { limitPrice: order.limitPrice }),
                })),
              }),
          openOrderIds: workingOrderIds,
          unresolvedOrderIds: [],
          account: {
            status: snapshot.account.status,
            tradingBlocked: snapshot.account.tradingBlocked,
            equity: snapshot.account.equity,
            availableCash: snapshot.account.cash,
            ...(snapshot.account.buyingPower === undefined
              ? {}
              : { buyingPower: snapshot.account.buyingPower }),
            peakEquity,
            currency: snapshot.account.currency,
            grossExposure,
          },
          quote: {
            source: `moomoo:quote:${bound.raw.instrument}`,
            price: bound.quote.referencePrice,
            observedAt: bound.quote.referencePriceAt,
            expiresAt: quoteExpiresAt,
            currency: bound.raw.currency,
          },
        };
      },
    });
  };

  return Object.freeze({
    accountId,
    venue,
    accountBookProvider,
    executionQuoteProvider,
    createSafetyContext,
    executionPolicyExpiresAt: policyExpiresAt,
    executionPolicyAuthorizationMode: policy.authorizationMode,
    close: () => {
      if (ownsBridge) {
        bridge.close();
      }
    },
  });
}
