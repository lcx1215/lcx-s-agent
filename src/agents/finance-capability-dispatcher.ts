/**
 * One entry for every review evidence capability.
 *
 * Before this module, each capability's scope check and execution lived inline in the
 * review executor, and new capabilities had to be threaded through a union whose type
 * narrowing broke when a variant's fields collided with another's. The dispatcher owns
 * three things in one place:
 *
 * 1. **Scope validation** — candidate existence, instrument scope, account and time
 *    window are judged once, here, for every capability. A capability that skips this
 *    check is a capability that can be asked about something outside the review.
 * 2. **Routing** — `dispatchFinanceCapability` maps a request to its executor. New
 *    capabilities register here; they do not grow the executor's inline branches.
 * 3. **The verified-history contract** — a capability that needs prices receives bars
 *    read from the ledger under the packet's cutoff, never prices supplied by the
 *    request. A request cannot substitute its own market data.
 *
 * Migration status: `chart_analysis` is the first dispatcher-native capability. The
 * pre-existing actions (the five math wrappers, quant_lab, artifact_*, broker feedback,
 * market collection, financial_capability) still execute inline in the review executor
 * but their scope validation already routes through `assertFinanceCapabilityScope` here.
 * Moving their execution is follow-up work, tracked in the capability audit.
 */

import { z } from "zod";
import type { FinanceTradeDecisionReviewRequest } from "./finance-trade-decision-review.js";
import type {
  FinanceTradeReviewEvidenceRequest,
  FinanceTradeReviewEvidenceScope,
} from "./finance-trade-review-evidence.js";
import { createFinanceBarLedgerTool } from "./tools/finance-bar-ledger-tool.js";
import { createFinanceChartAnalysisTool } from "./tools/finance-chart-analysis-tool.js";

/** Completed-bar ceiling the chart tool accepts; above it the request is refused, not truncated. */
export const CHART_ANALYSIS_MAX_BARS = 250;

export type FinanceCapabilityContext = Readonly<{
  scope: FinanceTradeReviewEvidenceScope;
  packet: FinanceTradeDecisionReviewRequest;
  signal: AbortSignal;
}>;

export type FinanceCapabilityResult = Readonly<{
  status: "completed" | "unavailable";
  output: unknown;
  /** Provenance of what was read: ledger head ref, receipt path, or the stated gap. */
  sourceRef: string;
  summary: string;
}>;

/**
 * The single scope gate for every capability request. Moved verbatim from the review
 * executor so validation has exactly one owner; the executor calls this before dispatch.
 */
export function assertFinanceCapabilityScope(
  requests: readonly FinanceTradeReviewEvidenceRequest[],
  scope: FinanceTradeReviewEvidenceScope,
  packet: FinanceTradeDecisionReviewRequest,
  financialCapabilities?: ReadonlyMap<string, { moduleIds: readonly string[] }>,
): void {
  if (
    !scope.directory ||
    !scope.accountId ||
    scope.accountId.length > 240 ||
    !Number.isFinite(Date.parse(packet.asOf))
  ) {
    throw new Error("invalid host evidence scope");
  }
  for (const request of requests) {
    const candidate = packet.candidates.find((item) => item.candidateId === request.candidateId);
    if (
      !candidate ||
      !scope.instruments.includes(candidate.instrument) ||
      (request.action === "pair_spread_diagnostics" &&
        request.instrumentB &&
        (request.instrumentB === candidate.instrument ||
          !scope.instruments.includes(request.instrumentB)))
    ) {
      throw new Error("evidence request outside host candidate/instrument scope");
    }
    if (
      request.action === "financial_capability" &&
      !financialCapabilities?.get(request.toolName)?.moduleIds.includes(request.moduleId)
    ) {
      throw new Error("financial capability outside host tool/module scope");
    }
    if (request.action === "market_collection" && !scope.marketCollectionTool) {
      throw new Error("market collection outside host tool scope");
    }
  }
}

/**
 * Route one capability request to its executor.
 *
 * An unrouted action is a programming error, not a model error: the union already
 * accepted it, so somebody added a schema without an executor — the exact failure the
 * old inline design made easy. Throw loudly instead of silently returning nothing.
 */
export async function dispatchFinanceCapability(
  request: FinanceTradeReviewEvidenceRequest,
  ctx: FinanceCapabilityContext,
): Promise<FinanceCapabilityResult> {
  switch (request.action) {
    case "chart_analysis":
      return runChartAnalysis(request, ctx);
    default:
      throw new Error(`capability ${request.action} has no dispatcher route yet`);
  }
}

/**
 * Chart/pattern analysis over verified ledger history.
 *
 * Bars come from the bar ledger under the packet cutoff and are converted by the ledger
 * tool into the chart tool's closed input shape — including its provenance fields, which
 * the chart tool requires for supplied bars. When the series contains point-derived bars
 * (no true high/low), the ledger tool says so and this route reports `unavailable` with
 * that reason rather than analysing a range nobody observed.
 */
async function runChartAnalysis(
  request: Extract<FinanceTradeReviewEvidenceRequest, { action: "chart_analysis" }>,
  ctx: FinanceCapabilityContext,
): Promise<FinanceCapabilityResult> {
  const { scope, packet, signal } = ctx;
  const candidate = packet.candidates.find((item) => item.candidateId === request.candidateId)!;
  const barTool = createFinanceBarLedgerTool();
  signal.throwIfAborted();
  const read = await barTool.execute(
    "dispatch-chart-bars",
    {
      action: "read",
      directory: scope.directory,
      instrument: candidate.instrument,
      asOf: packet.asOf,
      limit: CHART_ANALYSIS_MAX_BARS,
      ...(request.source ? { source: request.source } : {}),
    },
    signal,
  );
  signal.throwIfAborted();
  const details = read.details as Record<string, unknown> & {
    chartBars?: unknown;
    chartBarsUnavailableReason?: string | null;
    headRef?: string;
  };
  if (details.ok !== true || typeof details.headRef !== "string") {
    throw new Error("recorded daily history missing");
  }
  if (!Array.isArray(details.chartBars) || details.chartBars.length === 0) {
    return {
      status: "unavailable",
      output: { reason: "chart_bars_unavailable" },
      sourceRef: details.headRef,
      summary:
        details.chartBarsUnavailableReason ??
        "no exchange-aggregated bars available for chart analysis",
    };
  }
  const chartBars = z
    .array(
      z.object({
        date: z.string(),
        open: z.number(),
        high: z.number(),
        low: z.number(),
        close: z.number(),
        volume: z.number().nullish(),
      }),
    )
    .max(CHART_ANALYSIS_MAX_BARS)
    .parse(details.chartBars);
  const chart = createFinanceChartAnalysisTool();
  const analysis = await chart.execute(
    "dispatch-chart-analysis",
    {
      instrument: candidate.instrument,
      bars: chartBars,
      ...(request.source ? { source: request.source } : {}),
    },
    signal,
  );
  signal.throwIfAborted();
  const output = analysis.details as Record<string, unknown>;
  return {
    status: "completed",
    output,
    sourceRef: details.headRef,
    summary: `chart analysis over ${chartBars.length} verified bars through ${details.headRef.slice(0, 12)}`,
  };
}
