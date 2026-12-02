import {
  createPaperExecutionAdapter,
  placeFinanceOrder,
  type FinanceExecutionResearchLineage,
  type FinanceExecutionTargetWeightAuthorization,
  type FinanceExecutionReceipt,
  type FinanceRiskBudget,
} from "./finance-execution-adapter.js";
import type { FinanceExecutionSafetyContextFactory } from "./finance-execution-safety.js";
import {
  compileExecutionIntent,
  type FinanceResearchConclusion,
} from "./finance-intent-compiler.js";
import type { FinanceStrategyClass } from "./finance-mandate.js";
import { assertNotPlacedToday, markPlaced } from "./finance-order-day-guard.js";
import { appendFinanceExecutionReceipt } from "./finance-position-ledger.js";
import { resolveFinanceStateDir } from "./finance-state-dir.js";

/**
 * The missing call site: conclusion -> compiled intent -> paper fill -> receipt.
 *
 * Every element already existed (intake, compiler, execution adapter, paper venue) but
 * nothing chained them, so the system could judge and could execute yet never decided.
 * This wires them together and owns nothing else: no model call, no prediction, no
 * market data. Risk control stays where it belongs -- inside the compiler (sizing from a
 * declared stop) and the placement guard (declared budget caps).
 *
 * A fill is also filed into the position ledger here, for the same reason the day guard
 * lives here: this is the single point every paper route passes through. A receipt that
 * exists only in the caller's memory is lost, and the ledger then describes a book that
 * was never traded - the system would size against positions it does not hold. Filing is
 * keyed by receipt id, so a caller that also files cannot double-count.
 *
 * One order per instrument per day is enforced here rather than in any caller. This is
 * the single point every paper route passes through, so a guard here covers all of
 * them; a guard held by one caller would leave the others free to double up, and two
 * routes cannot see each other's orders.
 *
 * "Paper" means the fill is simulated at the intent's own reference price and labelled
 * `venueRef: paper:...`, so no downstream consumer can mistake it for a market
 * observation. It does not relax any gate: placement still requires `live_execution`
 * mode and an explicit run authorization.
 */

export const FINANCE_PAPER_ADAPTER_ID = "paper";

export type FinancePaperRunRequest = Readonly<{
  createSafetyContext?: FinanceExecutionSafetyContextFactory;
  conclusion: FinanceResearchConclusion;
  /** Controller-only audit ancestry; it does not change the compiled order or authorize it. */
  researchLineage?: FinanceExecutionResearchLineage;
  /** Controller-only capital boundary; never accepted from model output. */
  targetWeightAuthorization?: FinanceExecutionTargetWeightAuthorization;
  /** Observed price and the time it belongs to. "Now" is never assumed. */
  market: { referencePrice: number; referencePriceAt: string };
  /** Account equity in the same currency as the reference price. */
  equity: number;
  /** The explicit authorization that admitted this run. Empty is refused. */
  runAuthorizationId: string;
  /** Controller-owned realized-outcome adjustment; <= 1 and applied to the risk fraction. */
  riskFractionMultiplier?: number;
  /**
   * Required, never defaulted. A budget is a boundary someone chose; inheriting one
   * silently would be the opposite of a control. An `unattended` budget must declare
   * every cap or placement refuses it.
   */
  budget: FinanceRiskBudget;
  /** Instruments the paper adapter admits. An empty list admits nothing. */
  instruments: readonly string[];
  slippageBps?: number;
  strategyClass?: FinanceStrategyClass;
  minConviction?: number;
  committedInstrumentNotional?: number;
  ordersPlacedThisRun?: number;
  recordedAt?: string;
}>;

export type FinancePaperRunResult = Readonly<
  | { ok: true; receipt: FinanceExecutionReceipt; notes: readonly string[] }
  | { ok: false; stage: "compile" | "place"; refusals: readonly string[] }
>;

export async function runFinancePaperOrder(
  request: FinancePaperRunRequest,
): Promise<FinancePaperRunResult> {
  if (request.conclusion.conclusionId.trim().length === 0) {
    return {
      ok: false,
      stage: "compile",
      refusals: Object.freeze(["refuse: conclusion needs an id; the intent id derives from it"]),
    };
  }

  if (!request.createSafetyContext) {
    return {
      ok: false,
      stage: "place",
      // The sole trigger is an absent factory on the request. This is a wiring fact about
      // the caller, not a statement about whether any controller facts exist or are trusted.
      refusals: [
        "execution_safety_context_required: caller did not provide a controller safety-context factory",
      ],
    };
  }

  const compiled = compileExecutionIntent({
    conclusion: request.conclusion,
    market: request.market,
    equity: request.equity,
    ...(request.targetWeightAuthorization === undefined
      ? {}
      : { maxAuthorizedNotional: request.targetWeightAuthorization.maxOrderNotional }),
    runAuthorizationId: request.runAuthorizationId,
    ...(request.strategyClass === undefined ? {} : { strategyClass: request.strategyClass }),
    ...(request.minConviction === undefined ? {} : { minConviction: request.minConviction }),
    ...(request.riskFractionMultiplier === undefined
      ? {}
      : { riskFractionMultiplier: request.riskFractionMultiplier }),
  });
  if (!compiled.ok) {
    return Object.freeze({ ok: false, stage: "compile", refusals: compiled.refusals });
  }

  const intent = Object.freeze({
    ...compiled.intent,
    ...(request.researchLineage === undefined ? {} : { researchLineage: request.researchLineage }),
    ...(request.targetWeightAuthorization === undefined
      ? {}
      : { targetWeightAuthorization: Object.freeze({ ...request.targetWeightAuthorization }) }),
  });

  const adapter = createPaperExecutionAdapter({
    id: FINANCE_PAPER_ADAPTER_ID,
    instruments: request.instruments,
    ...(request.slippageBps === undefined ? {} : { slippageBps: request.slippageBps }),
  });

  // The compiled intent always carries the instrument; the conclusion type allows it
  // to be absent, and a guard keyed on `undefined` would silently never match.
  const instrument = compiled.intent.instrument;
  const day = (request.recordedAt ?? new Date().toISOString()).slice(0, 10);
  const guard = await assertNotPlacedToday({ instrument, day });
  if (!guard.ok) {
    return Object.freeze({
      ok: false,
      stage: "place",
      refusals: Object.freeze([
        "refuse: " +
          instrument +
          " already placed today by " +
          guard.existing.route +
          " (receipt " +
          guard.existing.receiptId +
          "); a second order for the same instrument and day is not taken",
      ]),
    });
  }

  const placed = await placeFinanceOrder({
    mode: "live_execution",
    safetyContext: request.createSafetyContext?.({
      intent,
      budget: request.budget,
      adapterId: adapter.id,
      venue: adapter.venue,
    }),
    intent,
    budget: request.budget,
    adapters: [adapter],
    executionAdapterId: adapter.id,
    committedInstrumentNotional: request.committedInstrumentNotional ?? 0,
    ordersPlacedThisRun: request.ordersPlacedThisRun ?? 0,
    ...(request.recordedAt === undefined ? {} : { recordedAt: request.recordedAt }),
  });

  if (placed.status !== "placed" || placed.receipt === undefined) {
    return Object.freeze({ ok: false, stage: "place", refusals: placed.refusalReasons });
  }

  // Filed before the caller sees the result: a receipt returned to a caller that then
  // forgets it is a receipt that never existed.
  await appendFinanceExecutionReceipt(resolveFinanceStateDir().directory, placed.receipt);

  await markPlaced({
    instrument,
    day,
    receiptId: placed.receipt.receiptId,
    venue: "paper",
    route: "finance-paper-run",
  });

  return Object.freeze({
    ok: true,
    receipt: placed.receipt,
    notes: compiled.notes,
  });
}
