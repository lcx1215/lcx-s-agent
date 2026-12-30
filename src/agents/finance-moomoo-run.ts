import { financeEtClock, financeUsEquityPhaseOfClock } from "./finance-cycle-schedule.js";
/**
 * Moomoo venue call site: conclusion -> readiness gate -> compiled intent -> moomoo order -> receipt.
 *
 * Same shape and same gates as `runFinancePaperOrder` / `runFinanceAlpacaOrder` (the compiler
 * still sizes from a declared stop; the placement guard still enforces the declared budget). The
 * two differences are the adapter and the readiness gate:
 *
 * 1. **Readiness runs before anything else.** A moomoo order goes through a Python OpenAPI bridge
 *    that needs `python3`, the `moomoo` SDK and a reachable, logged-in OpenD gateway. An unready
 *    run is refused here with a named list of missing prerequisites, never by a mid-flight stack
 *    trace and never by silently falling back to the paper simulator.
 * 2. **The arm switch still wins.** `mode` defaults to `"live"` (moomoo is a real broker), and the
 *    shared execution gate refuses a live venue unless `LCX_FINANCE_LIVE_EXECUTION=1`. A
 *    `moomoo:paper` run is never gated by the arm switch but still needs the SDK and OpenD.
 *
 * No fill is invented: the receipt comes from the bridge payload through the adapter.
 */
import {
  placeFinanceOrder,
  type FinanceExecutionReceipt,
  type FinanceExecutionResearchLineage,
  type FinanceExecutionTargetWeightAuthorization,
  type FinanceRiskBudget,
} from "./finance-execution-adapter.js";
import type { FinanceExecutionSafetyContextFactory } from "./finance-execution-safety.js";
import {
  compileExecutionIntent,
  type FinanceIntentCompilationResult,
  type FinanceResearchConclusion,
} from "./finance-intent-compiler.js";
import type { FinanceStrategyClass } from "./finance-mandate.js";
import {
  MoomooBridgeClient,
  financeMoomooSessionForObservation,
  type MoomooBridge,
  type MoomooTradingSession,
} from "./finance-moomoo-bridge.js";
import { createMoomooExecutionAdapter } from "./finance-moomoo-execution-adapter.js";
import { assertMoomooRunReady, type MoomooReadinessConfig } from "./finance-moomoo-readiness.js";
import { assertNotPlacedToday, markPlaced } from "./finance-order-day-guard.js";
import { appendFinanceExecutionReceipt } from "./finance-position-ledger.js";
import { resolveFinanceStateDir } from "./finance-state-dir.js";

export const FINANCE_MOOMOO_ADAPTER_ID = "moomoo-venue";

export type FinanceMoomooRunRequest = Readonly<{
  /** Controller-owned book; credential reads and the receipt ledger use the same root. */
  credentialStateDirectory?: string;
  createSafetyContext?: FinanceExecutionSafetyContextFactory;
  conclusion: FinanceResearchConclusion;
  /** Controller-only audit ancestry; it does not change the compiled order or authorize it. */
  researchLineage?: FinanceExecutionResearchLineage;
  /** Controller-only capital boundary; never accepted from model output. */
  targetWeightAuthorization?: FinanceExecutionTargetWeightAuthorization;
  /** Observed price and the time it belongs to. "Now" is never assumed. */
  market: { referencePrice: number; referencePriceAt: string };
  /** Trusted controller override for the US session; absent derives from the observed price time. */
  session?: MoomooTradingSession;
  /** Account equity in the same currency as the reference price. */
  equity: number;
  /** The explicit authorization that admitted this run. Empty is refused. */
  runAuthorizationId: string;
  /** Controller-owned realized-outcome adjustment; <= 1 and applied to the risk fraction. */
  riskFractionMultiplier?: number;
  /** `open` on a sell opens a short; `close` on a buy covers one. Absent keeps long-only. */
  positionEffect?: "open" | "close";
  /** Required, never defaulted. An `unattended` budget must declare every cap. */
  budget: FinanceRiskBudget;
  /** Instruments the adapter admits. An empty list admits nothing. */
  instruments: readonly string[];
  strategyClass?: FinanceStrategyClass;
  minConviction?: number;
  /**
   * Trusted controller-only exact quantity, used to close an observed position without
   * re-sizing it from a risk fraction. This is what every intraday exit, stop, target, and
   * short cover depends on: "sell exactly what is held", not "sell a freshly computed
   * fraction". `compileExecutionIntent` has supported this since it was written; the Alpaca
   * run request has always passed it through. It was never wired here, which is harmless for
   * the daily cycle (target-weight rebalancing never needs an exact-quantity close) but was a
   * real gap blocking the intraday engine's exits from moving to moomoo (2026-12-03).
   */
  quantityOverride?: number;
  committedInstrumentNotional?: number;
  ordersPlacedThisRun?: number;
  /**
   * Controller-only entry notional ceiling. Shrinks a paper-mode buy inside the declared
   * headroom instead of compiling above it and being refused by the execution budget
   * after the model review. Absent keeps the previous sizing.
   */
  maxEntryNotional?: number;
  recordedAt?: string;
  /** `"live"` (default) or `"paper"`. Live must be armed via LCX_FINANCE_LIVE_EXECUTION=1. */
  mode?: "paper" | "live";
  /** Injectable readiness probes (tests). Real probes run when omitted. */
  readiness?: MoomooReadinessConfig;
  /** Inject a bridge (tests). When omitted, the adapter creates a real client on first use. */
  bridge?: MoomooBridge;
  /** Controller-owned marketable-limit offset; absent keeps market orders. */
  marketableLimitBps?: number;
}>;

export type FinanceMoomooRunResult = Readonly<
  | { ok: true; receipt: FinanceExecutionReceipt; notes: readonly string[] }
  | {
      ok: false;
      /** `readiness` is distinct so a caller can tell "not wired yet" from "wired but refused". */
      stage: "readiness" | "compile" | "place";
      refusals: readonly string[];
    }
>;

/**
 * Pure preflight: no provider calls, safety reservations, or execution authority. Mirrors
 * `compileFinanceAlpacaOrderIntent` in finance-alpaca-run.ts -- extracted out of
 * `runFinanceMoomooOrder` (2026-12-04) so the intraday engine's venue-agnostic preflight check
 * (Milestone B of the Alpaca->moomoo migration) has a moomoo-side compiler to call, the same
 * way it already calls the Alpaca one. Zero behavior change: this is the exact same compile
 * step `runFinanceMoomooOrder` already ran inline, now also reachable on its own.
 *
 * Unlike the Alpaca compiler, this has no venue-specific stop-tick/minimum-distance check --
 * moomoo's own order-placement path does not impose one (see `finance-moomoo-execution-adapter.ts`)
 * and none is invented here.
 */
export function compileFinanceMoomooOrderIntent(
  request: FinanceMoomooRunRequest,
): FinanceIntentCompilationResult {
  // NYSE Arca Rule 7.34-E(T)(b)(1): an order without a session designation is rejected.
  // Refusing here prevents a closed/pause observation from silently defaulting to RTH
  // in the Python bridge and dispatching a stale-hours order.
  const observedAt = Date.parse(request.market.referencePriceAt);
  const clock = Number.isFinite(observedAt) ? financeEtClock(new Date(observedAt)) : undefined;
  const phase = clock ? financeUsEquityPhaseOfClock(clock) : undefined;
  if (phase === "closed" || phase === "maintenance_pause") {
    return {
      ok: false,
      refusals: [
        "refuse: US market is closed or in the 20:00-21:00 ET maintenance pause at the observed quote time; no order session",
      ],
    };
  }
  const session =
    request.session ?? financeMoomooSessionForObservation(request.market.referencePriceAt);
  if (session === undefined) {
    return {
      ok: false,
      refusals: ["refuse: no US order session for the observed quote time"],
    };
  }
  return compileExecutionIntent({
    conclusion: request.conclusion,
    market: request.market,
    session,
    equity: request.equity,
    ...(request.maxEntryNotional === undefined
      ? {}
      : { maxEntryNotional: request.maxEntryNotional }),
    ...(request.targetWeightAuthorization === undefined
      ? {}
      : { maxAuthorizedNotional: request.targetWeightAuthorization.maxOrderNotional }),
    runAuthorizationId: request.runAuthorizationId,
    ...(request.strategyClass === undefined ? {} : { strategyClass: request.strategyClass }),
    ...(request.minConviction === undefined ? {} : { minConviction: request.minConviction }),
    ...(request.quantityOverride === undefined
      ? {}
      : { quantityOverride: request.quantityOverride }),
    ...(request.riskFractionMultiplier === undefined
      ? {}
      : { riskFractionMultiplier: request.riskFractionMultiplier }),
    ...(request.marketableLimitBps === undefined
      ? {}
      : { marketableLimitBps: request.marketableLimitBps }),
  });
}

export async function runFinanceMoomooOrder(
  request: FinanceMoomooRunRequest,
): Promise<FinanceMoomooRunResult> {
  if (request.conclusion.conclusionId.trim().length === 0) {
    return Object.freeze({
      ok: false,
      stage: "compile",
      refusals: Object.freeze(["refuse: conclusion needs an id; the intent id derives from it"]),
    });
  }

  if (!request.createSafetyContext) {
    return Object.freeze({
      ok: false,
      stage: "place",
      // The sole trigger is an absent factory on the request. This is a wiring fact about
      // the caller, not a statement about whether any controller facts exist or are trusted.
      refusals: [
        "execution_safety_context_required: caller did not provide a controller safety-context factory",
      ],
    });
  }

  const mode = request.mode ?? "live";
  const venue = `moomoo:${mode}`;
  // Startup guard BEFORE compile/placement: an unready moomoo run must never reach the bridge.
  const readiness = await assertMoomooRunReady(venue, request.readiness ?? {});
  if (!readiness.ok) {
    return Object.freeze({
      ok: false,
      stage: "readiness",
      refusals: Object.freeze([readiness.refusal ?? `moomoo run refused: ${venue} is not ready`]),
    });
  }

  const compiled = compileFinanceMoomooOrderIntent(request);
  if (!compiled.ok) {
    return Object.freeze({ ok: false, stage: "compile", refusals: compiled.refusals });
  }

  const intent = Object.freeze({
    ...compiled.intent,
    ...(request.positionEffect === undefined ? {} : { positionEffect: request.positionEffect }),
    ...(request.researchLineage === undefined ? {} : { researchLineage: request.researchLineage }),
    ...(request.targetWeightAuthorization === undefined
      ? {}
      : { targetWeightAuthorization: Object.freeze({ ...request.targetWeightAuthorization }) }),
  });

  // One bridge per order, closed as soon as the order is filed. The bridge owns a Python
  // child process; letting the adapter create one lazily and never closing it leaked one
  // interpreter per order in a multi-order cycle.
  const ownedBridge: MoomooBridge | undefined =
    request.bridge === undefined ? new MoomooBridgeClient(mode) : undefined;
  const adapter = createMoomooExecutionAdapter({
    id: FINANCE_MOOMOO_ADAPTER_ID,
    instruments: request.instruments,
    mode,
    ...(request.credentialStateDirectory === undefined
      ? {}
      : { credentialStateDirectory: request.credentialStateDirectory }),
    ...(ownedBridge === undefined && request.bridge === undefined
      ? {}
      : { bridge: ownedBridge ?? request.bridge }),
  });

  // The compiled intent always carries the instrument; a guard keyed on `undefined` would never
  // match, so the value is taken from the compiled intent rather than the looser conclusion type.
  const instrument = compiled.intent.instrument;
  const day = (request.recordedAt ?? new Date().toISOString()).slice(0, 10);
  const guard = await assertNotPlacedToday({
    instrument,
    day,
    // Prove the earlier order's outcome before treating it as a reason to refuse. Without
    // the directory the guard cannot see the receipt and keeps its conservative refusal.
    ...(request.credentialStateDirectory === undefined
      ? {}
      : { settlementDirectory: request.credentialStateDirectory }),
  });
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
  }).finally(() => ownedBridge?.close());

  if (placed.status !== "placed" || placed.receipt === undefined) {
    return Object.freeze({ ok: false, stage: "place", refusals: placed.refusalReasons });
  }

  // Filed before the caller sees the result: a receipt returned to a caller that then forgets it is
  // a receipt that never existed. The same root holds credentials, the receipt and the marks.
  const ledgerDirectory = request.credentialStateDirectory ?? resolveFinanceStateDir().directory;
  await appendFinanceExecutionReceipt(ledgerDirectory, placed.receipt);

  await markPlaced({
    instrument,
    day,
    receiptId: placed.receipt.receiptId,
    venue,
    route: "finance-moomoo-run",
  });

  return Object.freeze({ ok: true, receipt: placed.receipt, notes: compiled.notes });
}
