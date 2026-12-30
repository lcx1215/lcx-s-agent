/**
 * Research conclusion -> execution intent.
 *
 * This is the hop that was missing: everything downstream (run authorization,
 * risk budget, the venue adapter, the receipt) already existed, but nothing
 * turned a conclusion into an orderable intent, so the system could execute and
 * could judge, yet could not decide.
 *
 * The governing rule is that an order path is never inferred. Every refusal
 * below exists because the alternative would be to guess: an unnamed instrument
 * guessed from context, a direction guessed from tone, a size guessed from
 * "this feels like a normal trade". Refusing is cheap; a guess that reaches a
 * venue is not.
 *
 * One judgement call is made here rather than left open, marked DECISION below.
 * It is reversible and should be overruled by the owner if wrong.
 */

import type {
  FinanceDecisionReference,
  FinanceExecutionIntent,
  FinanceOrderSide,
} from "./finance-execution-adapter.js";
import { financeContractMultiplier } from "./finance-instrument-contract.js";
import {
  DEFAULT_FINANCE_CLASS_RULES,
  classifyFinanceStrategy,
  type FinanceStrategyClass,
} from "./finance-mandate.js";
import { calculateFinancePositionSize } from "./finance-position-sizing.js";
import {
  US_EQUITY_PRICE_POLICY_VERSION,
  type UsEquityPriceNormalizationProvenance,
} from "./finance-us-equity-price-normalization.js";

/** Marketable limit offset for 23/5 extended/overnight sessions, where market orders are illegal. */
export const FINANCE_EXTENDED_HOURS_MARKETABLE_LIMIT_BPS = 20;

export type FinanceConclusionDirection = "buy" | "sell" | "hold" | "avoid";

export type FinanceResearchConclusion = Readonly<{
  conclusionId: string;
  /** Optional upstream source key; absent callers retain only the conclusion id in the intent. */
  decisionRef?: FinanceDecisionReference;
  instrument?: string;
  direction?: FinanceConclusionDirection;
  /** 0..1. Absent is treated as unknown, not as maximum conviction. */
  conviction?: number;
  /** Why this trade, in the researcher's own words. Required: it becomes the rationale. */
  thesis?: string;
  assetClass?: string;
  /** Intended holding period in days; drives class selection. */
  horizonDays?: number;
  /** Price at which the thesis is wrong. Required for stop-driven classes. */
  invalidationPrice?: number;
  /** Non-price condition that invalidates the thesis. Required for class C. */
  invalidationCondition?: string;
  /**
   * Target price retained as candidate evidence for pre-review venue normalization and coherence.
   * It is never an execution-intent target. No reward/risk ratio floor is enforced here.
   */
  targetPrice?: number;
  /** Host-bound audit provenance for prices normalized before review; never model authority. */
  priceNormalization?: UsEquityPriceNormalizationProvenance;
}>;

export type FinanceIntentCompilationResult = Readonly<
  | { ok: true; intent: FinanceExecutionIntent; notes: readonly string[] }
  | { ok: false; refusals: readonly string[]; notes?: readonly string[] }
>;

export type CompileExecutionIntentParams = Readonly<{
  conclusion: FinanceResearchConclusion;
  /** Observed price and the time it belongs to. "Now" is never assumed. */
  market: { referencePrice: number; referencePriceAt: string };
  /** Trusted controller-derived US trading session for 23/5 orders. */
  session?: FinanceExecutionIntent["session"];
  /** Account equity in the same currency as the reference price. */
  equity: number;
  /** Existing position in this instrument, if any. */
  existingPosition?: { quantity: number; unrealizedFraction: number };
  /** Trusted controller flag permitting a pre-budgeted add to an underwater position. */
  plannedScaleIn?: boolean;
  /** The explicit authorization that admitted this run. Empty means unauthorized. */
  runAuthorizationId: string;
  /** Minimum conviction to act. Defaults per class below. */
  minConviction?: number;
  /**
   * Trusted controller-only multiplier in (0, 1] applied to the class risk fraction.
   * It can only shrink the planned risk; the model never supplies it.
   */
  riskFractionMultiplier?: number;
  /**
   * Model-proposed risk fraction of equity, already judged by the host. It replaces
   * the class default as the base and is clamped to the class maximum; the edge
   * multiplier still applies on top. Absent keeps the class default.
   */
  riskFractionOverride?: number;
  strategyClass?: FinanceStrategyClass;
  /** Trusted controller-only exact quantity, used to close an observed position without re-sizing. */
  quantityOverride?: number;
  /** Trusted entry notional headroom; never resizes an exact closing quantity. */
  maxEntryNotional?: number;
  /** Trusted controller notional ceiling for either order side. */
  maxAuthorizedNotional?: number;
  /**
   * Trusted controller offset for a marketable limit order, in bps beyond the side's touch
   * (buy: above the ask, sell: below the bid). Absent keeps a market order. A market order can
   * fill anywhere in a gap; a marketable limit fills like one in a normal market and refuses to
   * chase a bad print (2026-11-24 execution review). Exact closing quantities stay market orders
   * so an exit is never left behind by its own price cap.
   */
  marketableLimitBps?: number;
}>;

/** Round a marketable limit away from the touch to the venue tick (cent above $1). */
export function marketableLimitPrice(reference: number, side: "buy" | "sell", bps: number): number {
  const tick = reference >= 1 ? 0.01 : 0.0001;
  const raw = reference * (side === "buy" ? 1 + bps / 10_000 : 1 - bps / 10_000);
  const ticks = side === "buy" ? Math.ceil(raw / tick - 1e-9) : Math.floor(raw / tick + 1e-9);
  return Number((ticks * tick).toFixed(tick === 0.01 ? 2 : 4));
}

const DEFAULT_MIN_CONVICTION: Record<FinanceStrategyClass, number> = {
  A: 0.6,
  B: 0.6,
  C: 0.5,
  D: 0.5,
};

export function compileExecutionIntent(
  params: CompileExecutionIntentParams,
): FinanceIntentCompilationResult {
  const { market, equity } = params;
  const conclusion = params.conclusion;
  const refusals: string[] = [];
  const notes: string[] = [];
  const strategyClass =
    params.strategyClass ??
    classifyFinanceStrategy({
      assetClass: conclusion.assetClass ?? "",
      ...(conclusion.horizonDays !== undefined
        ? { holdingPeriodDays: conclusion.horizonDays }
        : {}),
    });
  const priceNormalization = conclusion.priceNormalization;
  if (
    priceNormalization &&
    (priceNormalization.policyVersion !== US_EQUITY_PRICE_POLICY_VERSION ||
      priceNormalization.instrument !== conclusion.instrument?.trim().toUpperCase() ||
      priceNormalization.normalized.stopPrice !== conclusion.invalidationPrice ||
      priceNormalization.normalized.targetPrice !== conclusion.targetPrice)
  ) {
    refusals.push("refuse: normalized price provenance does not match this candidate and quote");
  }
  const decisionRef: FinanceDecisionReference | undefined = conclusion.decisionRef
    ? { ...conclusion.decisionRef, id: conclusion.decisionRef.id.trim() }
    : undefined;

  if (!conclusion.conclusionId.trim()) {
    refusals.push("refuse: conclusion needs an id; the intent id derives from it");
  }
  if (conclusion.decisionRef !== undefined && !decisionRef?.id) {
    refusals.push("refuse: decision reference needs a stable source id");
  }

  if (!params.runAuthorizationId.trim()) {
    refusals.push("refuse: no run authorization; an unauthorized run produces no order");
  }

  const instrument = conclusion.instrument?.trim().toUpperCase();
  if (!instrument) {
    refusals.push("refuse: the conclusion names no instrument");
  }

  // A direction is either stated or absent. Tone is not evidence.
  if (conclusion.direction !== "buy" && conclusion.direction !== "sell") {
    refusals.push(
      `refuse: no directional call (got ${conclusion.direction ?? "none"}); hold and avoid are not orders`,
    );
  }

  if (!Number.isFinite(market.referencePrice) || market.referencePrice <= 0) {
    refusals.push("refuse: reference price is missing or not positive");
  }
  if (!market.referencePriceAt.trim()) {
    refusals.push("refuse: reference price carries no timestamp");
  }
  if (!Number.isFinite(equity) || equity <= 0) {
    refusals.push("refuse: equity is missing or not positive");
  }

  if (strategyClass === "unknown") {
    refusals.push("refuse: strategy class cannot be determined from the conclusion");
  }

  // Trusted controller input only. A multiplier above one would widen risk, and a
  // non-finite one would silently produce a NaN size, so both are refused loudly.
  const riskFractionMultiplier = params.riskFractionMultiplier ?? 1;
  if (
    !Number.isFinite(riskFractionMultiplier) ||
    riskFractionMultiplier <= 0 ||
    riskFractionMultiplier > 1
  ) {
    refusals.push("refuse: risk fraction multiplier must be finite and within (0, 1]");
  }
  const riskFractionOverride = params.riskFractionOverride;
  if (
    riskFractionOverride !== undefined &&
    (!Number.isFinite(riskFractionOverride) ||
      riskFractionOverride <= 0 ||
      riskFractionOverride > 1)
  ) {
    refusals.push("refuse: proposed risk fraction must be finite and within (0, 1]");
  }

  if (refusals.length > 0 || strategyClass === "unknown" || !instrument) {
    return { ok: false, refusals };
  }

  const classRules = DEFAULT_FINANCE_CLASS_RULES[strategyClass];
  // The proposal replaces the class default as the base, never exceeds the class
  // maximum, and the measured-edge multiplier still shrinks it.
  const proposedBase = Math.min(
    riskFractionOverride ?? classRules.maxRiskPerTradeFraction,
    classRules.maxRiskPerTradeFraction,
  );
  const riskFraction = proposedBase * riskFractionMultiplier;
  const riskFractionSource =
    riskFractionOverride === undefined
      ? "declared class fraction"
      : riskFractionOverride > classRules.maxRiskPerTradeFraction
        ? `proposed ${(riskFractionOverride * 100).toFixed(2)}% clamped to the class maximum`
        : `proposed ${(riskFractionOverride * 100).toFixed(2)}%`;
  // Keep the legacy note verbatim when nothing conditioned the size, and say what
  // actually moved it when something did.
  const riskFractionNoteSuffix = () =>
    riskFractionOverride === undefined && riskFractionMultiplier === 1
      ? ""
      : ` (${riskFractionSource}${riskFractionMultiplier === 1 ? "" : ` x ${riskFractionMultiplier} measured-edge`})`;
  // One option contract controls 100 shares, so every price-based size must divide by the
  // contract multiplier. Without it a $5 premium against a $20k budget compiled to 4,000
  // contracts instead of 40. Equities keep multiplier 1 and the arithmetic is unchanged.
  const unitMultiplier = financeContractMultiplier(instrument);
  const minConviction = params.minConviction ?? DEFAULT_MIN_CONVICTION[strategyClass];
  const conviction = conclusion.conviction;
  if (conviction === undefined || !Number.isFinite(conviction)) {
    refusals.push("refuse: the conclusion states no conviction; refusing rather than assuming");
  } else if (conviction < minConviction) {
    refusals.push(
      `refuse: conviction ${conviction} is below the ${minConviction} floor for class ${strategyClass}`,
    );
  }

  if (!conclusion.thesis?.trim()) {
    refusals.push("refuse: the conclusion gives no thesis; an order needs a stated reason");
  }

  // `targetPrice` was declared here as "used only to check reward against risk", asked for by the
  // research prompt and parsed by the intake -- and then read by nothing at all, so a target on the
  // wrong side of the entry compiled into an order. A target that sits below a long entry (or above
  // a short one) is incoherent in the same way a stop on the wrong side is, so it is refused here.
  //
  // No reward/risk *ratio* floor is enforced. That is a strategy judgement, and inventing one here
  // would launder a guess into an enforced decision -- the same reason `classifyFinanceStrategy`
  // refuses instead of guessing a class.
  const target = conclusion.targetPrice;
  if (target !== undefined && (!Number.isFinite(target) || target <= 0)) {
    refusals.push("refuse: target price must be positive and finite");
  }
  if (
    target !== undefined &&
    Number.isFinite(target) &&
    (conclusion.direction === "buy" || conclusion.direction === "sell")
  ) {
    const targetOnWrongSide =
      conclusion.direction === "buy"
        ? target <= market.referencePrice
        : target >= market.referencePrice;
    if (targetOnWrongSide) {
      refusals.push(
        `refuse: a ${conclusion.direction} at ${market.referencePrice} with a target at ${target} is on the wrong side`,
      );
    }
  }

  // DECISION - the averaging-down boundary.
  //
  // The question was how to tell legitimate tranching from averaging down. The
  // test chosen is not "is this a tranche" but "is there already a losing
  // position in this name": adding to a position that is underwater in the same
  // direction is the behaviour that destroys accounts, while building a planned
  // position in a name with no losing exposure is ordinary execution. This lets
  // class C build a position over time without being refused for it, while still
  // catching the real thing. A pre-budgeted scale-in is allowed through this
  // compiler, but remains subject to the separate account and risk caps.
  const existing = params.existingPosition;
  if (
    existing &&
    existing.quantity !== 0 &&
    existing.unrealizedFraction < 0 &&
    conclusion.direction === (existing.quantity > 0 ? "buy" : "sell")
  ) {
    if (params.plannedScaleIn !== true) {
      refusals.push(
        "refuse: adding to an existing losing position (averaging down) without a pre-budgeted scale-in plan",
      );
    } else {
      notes.push("planned scale-in accepted; aggregate account and instrument caps still apply");
    }
  }

  // Sizing. Stop-driven classes risk the distance to the stop; classes without a
  // price stop risk the whole position, which is deliberately more conservative
  // rather than pretending a missing stop is a tight one.
  let quantity = 0;
  if (params.quantityOverride !== undefined) {
    if (!Number.isFinite(params.quantityOverride) || params.quantityOverride <= 0) {
      refusals.push("refuse: quantity override must be positive and finite");
    } else {
      quantity = params.quantityOverride;
      notes.push(
        "trusted controller exact-quantity override; risk budget and account gates still apply",
      );
    }
  } else if (classRules.stopLossKind === "structural") {
    const stop = conclusion.invalidationPrice;
    if (stop === undefined || !Number.isFinite(stop) || stop <= 0) {
      refusals.push(`refuse: class ${strategyClass} sizes from a price stop and none was given`);
    } else {
      const distance = Math.abs(market.referencePrice - stop);
      // `Math.abs` above erases the sign, so a stop on the wrong side of the entry -- one that is
      // already breached -- used to size and emit an order anyway. Measured at a reference price of
      // 100: a long with a stop at 110 compiled to qty=100 with a "sized from stop distance 10"
      // note, and a short with a stop at 90 did the same. A breached stop is not a tight stop, and
      // the size it produces is not a small position: it is a position sized from a distance that
      // cannot be travelled. The zero-distance case below was already handled; the sign was not.
      const stopOnWrongSide =
        conclusion.direction === "buy"
          ? stop > market.referencePrice
          : stop < market.referencePrice;
      if (stopOnWrongSide) {
        refusals.push(
          `refuse: a ${conclusion.direction} at ${market.referencePrice} with a stop at ${stop} is on the wrong side; the stop is already breached`,
        );
      } else if (distance === 0) {
        refusals.push("refuse: stop distance is zero; size would be unbounded");
      } else {
        try {
          // The sizing helper works in underlying units; a contract carries `unitMultiplier`
          // of them, so the contract count is the share size divided by that multiplier.
          quantity = Math.floor(
            calculateFinancePositionSize({
              side: conclusion.direction === "buy" ? "buy" : "sell",
              entryPrice: market.referencePrice,
              stopPrice: stop,
              riskBudget: equity * riskFraction,
            }).quantity / unitMultiplier,
          );
        } catch (error) {
          refusals.push(
            `refuse: invalid position size: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        // Boundary (2026-11-12 independent review): this sizing is GROSS of costs. Commission,
        // spread, slippage and financing are not in the compiled intent; the executed book
        // accounts for them afterwards through `netPnlAfterCashFlows`. The research ask's
        // "positive net returns after attributable costs" is a target for the evaluation
        // layer, not a property of this compiler. A directional hit rate here is not alpha.
        notes.push(
          `sized from stop distance ${distance.toFixed(4)} at ${(riskFraction * 100).toFixed(2)}% planned risk${riskFractionNoteSuffix()}; costs excluded and gap loss is not capped`,
        );
      }
    }
  } else {
    if (!conclusion.invalidationCondition?.trim()) {
      refusals.push(
        `refuse: class ${strategyClass} needs a stated invalidation condition in place of a price stop`,
      );
    } else {
      quantity = Math.floor((equity * riskFraction) / (market.referencePrice * unitMultiplier));
      notes.push(
        `sized on full position at risk (no price stop) at ${(riskFraction * 100).toFixed(2)}% of equity${riskFractionNoteSuffix()}`,
      );
      // A conclusion for a condition-driven class may still carry an invalidation price. It is not
      // this class's stop, and carrying it as one would contradict both the note above and the
      // class's own rule ("leaves the stop off when the class uses a condition instead of a price").
      // Saying so out loud keeps it from being silently dropped.
      if (conclusion.invalidationPrice !== undefined) {
        notes.push(
          "note: an invalidation price was supplied, but this class stops on its stated condition; it is not carried as a stop price",
        );
      }
    }
  }

  if (params.maxAuthorizedNotional !== undefined && params.quantityOverride === undefined) {
    if (!Number.isFinite(params.maxAuthorizedNotional) || params.maxAuthorizedNotional < 0) {
      refusals.push("refuse: authorized order notional must be finite and nonnegative");
    } else if (Number.isFinite(market.referencePrice) && market.referencePrice > 0) {
      const bounded = Math.min(
        quantity,
        Math.floor(params.maxAuthorizedNotional / (market.referencePrice * unitMultiplier)),
      );
      if (bounded < quantity) {
        notes.push(
          `order size reduced from ${quantity} to ${bounded} within controller authorization ${params.maxAuthorizedNotional}`,
        );
      }
      quantity = bounded;
    }
  } else if (params.maxAuthorizedNotional !== undefined) {
    if (
      !Number.isFinite(params.maxAuthorizedNotional) ||
      params.maxAuthorizedNotional < 0 ||
      quantity * market.referencePrice * unitMultiplier > params.maxAuthorizedNotional
    ) {
      refusals.push("refuse: exact quantity exceeds controller authorized order notional");
    }
  }

  if (
    params.maxEntryNotional !== undefined &&
    params.quantityOverride === undefined &&
    conclusion.direction === "buy"
  ) {
    if (!Number.isFinite(params.maxEntryNotional) || params.maxEntryNotional < 0) {
      refusals.push("refuse: entry notional headroom must be finite and nonnegative");
    } else if (Number.isFinite(market.referencePrice) && market.referencePrice > 0) {
      const bounded = Math.min(
        quantity,
        Math.floor(params.maxEntryNotional / (market.referencePrice * unitMultiplier)),
      );
      if (bounded < quantity) {
        notes.push(
          `entry size reduced from ${quantity} to ${bounded} within supplied notional headroom ${params.maxEntryNotional}`,
        );
      }
      quantity = bounded;
    }
  }

  // 23/5 venue rule (NYSE Arca Rule 7.34-E(T)(c), moomoo OpenAPI): market orders are
  // RTH-only; any ETH/OVERNIGHT/ALL session must be a limit order. An exact-quantity
  // controller override must not suppress this conversion, otherwise every derived
  // exit in the extended/overnight sessions compiles to an unplaceable market order.
  const extendedSession = params.session !== undefined && params.session !== "rth";
  const effectiveMarketableLimitBps =
    params.marketableLimitBps ??
    (extendedSession ? FINANCE_EXTENDED_HOURS_MARKETABLE_LIMIT_BPS : undefined);
  let limitPrice: number | undefined;
  if (
    effectiveMarketableLimitBps !== undefined &&
    (params.quantityOverride === undefined || extendedSession) &&
    refusals.length === 0
  ) {
    const bps = effectiveMarketableLimitBps;
    if (!Number.isFinite(bps) || bps < 0 || bps > 300) {
      refusals.push("refuse: marketable limit offset must be between 0 and 300 bps");
    } else if (Number.isFinite(market.referencePrice) && market.referencePrice > 0) {
      const limitSide = conclusion.direction === "buy" ? "buy" : "sell";
      limitPrice = marketableLimitPrice(market.referencePrice, limitSide, bps);
      // The safety gate prices a buy at its limit, so size it there too. An exact
      // quantity override was already checked against the ceilings above; do not
      // silently resize it here.
      if (
        params.quantityOverride === undefined &&
        limitSide === "buy" &&
        limitPrice > market.referencePrice
      ) {
        const ceilings = [params.maxAuthorizedNotional, params.maxEntryNotional].filter(
          (value): value is number => value !== undefined && Number.isFinite(value) && value >= 0,
        );
        for (const ceiling of ceilings) {
          const bounded = Math.min(quantity, Math.floor(ceiling / limitPrice));
          if (bounded < quantity) {
            notes.push(
              `order size reduced from ${quantity} to ${bounded} so the marketable limit ${limitPrice} stays within ${ceiling}`,
            );
            quantity = bounded;
          }
        }
      }
    }
  }

  if (quantity <= 0 && refusals.length === 0) {
    refusals.push("refuse: computed size rounds to zero; refusing rather than trading a token");
  }

  if (refusals.length > 0) {
    // Failed sizing still carries its computed bounds; notes never grant an intent.
    return { ok: false, refusals, ...(notes.length ? { notes } : {}) };
  }

  const side: FinanceOrderSide = conclusion.direction === "buy" ? "buy" : "sell";
  return {
    ok: true,
    notes,
    intent: {
      intentId: `intent:${conclusion.conclusionId}`,
      ...(decisionRef === undefined ? {} : { decisionRef }),
      instrument,
      ...(params.session === undefined ? {} : { session: params.session }),
      side,
      ...(limitPrice === undefined
        ? { orderType: "market" as const }
        : { orderType: "limit" as const, limitPrice }),
      quantity,
      referencePrice: market.referencePrice,
      referencePriceAt: market.referencePriceAt,
      runAuthorizationId: params.runAuthorizationId,
      // Only a structural stop is a stop. Emitting one for a condition-driven class produced an
      // intent whose note said "no price stop" while it carried a stop at the price it never sized
      // from -- measured with a class-C conclusion supplying both a condition and a price.
      ...(classRules.stopLossKind === "structural" && conclusion.invalidationPrice !== undefined
        ? { stopPrice: conclusion.invalidationPrice }
        : {}),
      ...(priceNormalization === undefined ? {} : { priceNormalization }),
      rationale: conclusion.thesis ?? "",
    },
  };
}
