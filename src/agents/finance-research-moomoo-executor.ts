/**
 * Moomoo placement executor for the model->mandate research bridge.
 *
 * The bridge (finance-research-execution-bridge.ts) owns all model-vs-controller separation and
 * the mandate gate. This module is ONLY the final venue dispatcher: it takes the bridge's already-
 * judged placement request and hands it to the Moomoo run adapter. The decisive logic stays shared;
 * venue appears here and nowhere upstream.
 *
 * Authority boundary (controller-owned, never from model JSON):
 *   - mode is pinned to "paper". The Moomoo LIVE account has an unresolved broker-side accinfo
 *     network fault; this executor cannot arm or select it. A separate, explicitly authorised
 *     change is required to add a live dispatcher.
 *   - readiness/bridge are injected by the controller (tests pass fakes; production passes none).
 *   - Every refusal from the run adapter is returned verbatim; nothing is widened or retried here.
 */

import type { MoomooBridge } from "./finance-moomoo-bridge.js";
import type { MoomooReadinessConfig } from "./finance-moomoo-readiness.js";
import { runFinanceMoomooOrder, type FinanceMoomooRunRequest } from "./finance-moomoo-run.js";
import type {
  FinanceResearchPlacementExecutor,
  FinanceResearchPlacementResult,
} from "./finance-research-execution-bridge.js";

export type FinanceResearchMoomooExecutorOptions = Readonly<{
  /** Controller-injected bridge. Omitted = the run adapter creates a real client on first use. */
  bridge?: MoomooBridge;
  /** Controller-injected readiness probes. Omitted = real probes. */
  readiness?: MoomooReadinessConfig;
  /** Credential/state root, forwarded to the run adapter. */
  credentialStateDirectory?: string;
}>;

/**
 * Build a bridge placement executor pinned to Moomoo PAPER.
 *
 * The returned function matches FinanceResearchPlacementExecutor exactly, so it can be injected
 * as control.placementExecutor with control.mode = "paper". The bridge then flips `execute` on
 * (mode==="paper" && placementExecutor!==undefined) and dispatches through this function.
 */
export function createFinanceResearchMoomooPaperExecutor(
  options: FinanceResearchMoomooExecutorOptions = {},
): FinanceResearchPlacementExecutor {
  return async (request): Promise<FinanceResearchPlacementResult> => {
    // The bridge request omits mode/strategyClass-minConviction from the alpaca type; the Moomoo
    // request accepts them. Everything the mandate already judged is forwarded unchanged.
    const moomooRequest: FinanceMoomooRunRequest = {
      ...request,
      mode: "paper",
      ...(options.credentialStateDirectory === undefined
        ? {}
        : { credentialStateDirectory: options.credentialStateDirectory }),
      ...(options.bridge === undefined ? {} : { bridge: options.bridge }),
      ...(options.readiness === undefined ? {} : { readiness: options.readiness }),
    };
    const result = await runFinanceMoomooOrder(moomooRequest);
    // FinanceMoomooRunResult and FinanceResearchPlacementResult are structurally identical;
    // this explicit reconstruction keeps the contract stable if either type diverges later.
    return result.ok
      ? { ok: true, receipt: result.receipt, notes: result.notes }
      : { ok: false, stage: result.stage, refusals: result.refusals };
  };
}
