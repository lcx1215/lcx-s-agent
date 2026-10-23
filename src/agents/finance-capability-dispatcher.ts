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
import { summarizeEvidence } from "./finance-evidence-summary.js";
import type { FinanceMarketCollectionReceipt } from "./finance-market-collection-registry.js";
import { runFinanceRealtimeRefresh } from "./finance-realtime-source-registry.js";
import type { FinanceTradeDecisionReviewRequest } from "./finance-trade-decision-review.js";
import type {
  FinanceTradeReviewEvidenceRequest,
  FinanceTradeReviewEvidenceScope,
  FinanceTradeReviewToolEvidence,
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
  /** Interpretation metadata the caller folds into the shared evidence summary shape. */
  priority: Readonly<Record<string, unknown>>;
  /**
   * A capability whose evidence needs a bespoke summary supplies it here; when absent the
   * caller builds the generic summary from `output` + `priority`. This is what lets the
   * summary-heavy capabilities move behind the dispatcher without changing their output.
   */
  summary?: string;
  /** A capability whose evidence boundary differs from recorded history supplies it here. */
  boundary?: FinanceTradeReviewToolEvidence["boundary"];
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
    if (request.action === "realtime_refresh" && !scope.realtimeRefreshAdapters?.length) {
      throw new Error("realtime refresh outside host tool scope");
    }
  }
}

/**
 * Read the system's own recorded outcomes for the candidate's instrument.
 *
 * This is memory the packet does not otherwise carry: `decisionHistory` holds daily
 * cycle decisions, `accountEconomics` holds account-level marks, and the 3,975 intraday
 * outcomes sat unread by the reviewer. Bounded to the most recent signals, projected
 * to the facts that can change a judgement (what was decided, what happened, why) —
 * never the full review receipts, which are large and mostly restate the packet.
 */
async function runLedgerRead(
  request: Extract<FinanceTradeReviewEvidenceRequest, { action: "ledger_read" }>,
  ctx: FinanceCapabilityContext,
): Promise<FinanceCapabilityResult> {
  const candidate = ctx.packet.candidates.find((item) => item.candidateId === request.candidateId)!;
  return runLedgerReadForInstrument({
    instrument: candidate.instrument,
    directory: ctx.scope.directory,
    asOf: ctx.packet.asOf,
    signal: ctx.signal,
  });
}

/**
 * Read the system's own recorded intraday outcomes for one instrument.
 *
 * Extracted from the dispatcher route so the research tool belt can offer the same
 * read-only, account-scoped, historical evidence without re-implementing the mapping.
 * The dispatcher wrapper preserves the original `candidateId` lookup exactly, so the
 * review evidence the model sees is unchanged.
 */
export async function runLedgerReadForInstrument(params: {
  instrument: string;
  directory: string;
  asOf: string;
  signal: AbortSignal;
}): Promise<FinanceCapabilityResult> {
  const { instrument, directory, asOf, signal } = params;
  // Lazy import: an eager dispatcher -> intraday-ledger edge formed a module-init cycle
  // (trade-review-evidence -> dispatcher -> intraday-ledger -> trade-review-evidence) that
  // hit a top-level TDZ on FINANCE_TRADE_REVIEW_MAX_MODEL_CALLS in the night cycle.
  // A dynamic import breaks the cycle without changing what this route does.
  const { readFinanceIntradayDecisions, readFinanceIntradayOutcomes } =
    await import("./finance-intraday-control-ledger.js");
  const decisions = await readFinanceIntradayDecisions(directory, {
    instrument,
    asOf,
  });
  const recent = decisions.slice(-OUTCOME_LEDGER_MAX_SIGNALS);
  const outcomes = await readFinanceIntradayOutcomes(
    directory,
    recent.map((decision) => decision.input.signalId),
    { asOf },
  );
  signal.throwIfAborted();
  const entries = recent
    .map((decision) => {
      const outcome = outcomes.get(decision.input.signalId);
      return {
        signalId: decision.input.signalId,
        action: decision.input.action,
        referencePriceAt: decision.input.referencePriceAt,
        // No recorded outcome means the signal never reached a terminal state — that is
        // an absence, not a refusal, and it must not read as one.
        status: outcome?.status ?? "not_recorded",
        reasons: (outcome?.reasons ?? []).slice(0, 2),
      };
    })
    .toReversed();
  return {
    status: "completed",
    output: {
      instrument,
      recordedSignalCount: decisions.length,
      returnedCount: entries.length,
      entries,
      boundary:
        "recorded_intraday_outcomes_historical_account_scoped_not_current_quote_or_net_profit",
    },
    sourceRef: `intraday-outcomes:${instrument}:${asOf}`,
    priority: {
      interpretation: "recorded_intraday_outcomes_historical_not_current_facts",
      ...(entries.length === 0
        ? {
            note: `no recorded intraday outcomes for ${instrument} before the packet cutoff`,
          }
        : {}),
    },
  };
}

/** Keep the evidence small: the reviewer needs the recent shape, not the full history. */
const OUTCOME_LEDGER_MAX_SIGNALS = 8;

/**
 * Research/night-audit realtime evidence, read under the packet cutoff.
 *
 * The refresh is bound to `packet.asOf` and deliberately never `live_now`: the review
 * must not see prices from after the decision it is reviewing. `scope.realtimeAssetClass`
 * is host-declared because candidate packets carry no asset class. A `blocked` refresh is
 * reported as unavailable rather than thrown, so the reviewer sees an honest gap instead
 * of a silent absence.
 */
async function runRealtimeRefresh(
  request: Extract<FinanceTradeReviewEvidenceRequest, { action: "realtime_refresh" }>,
  ctx: FinanceCapabilityContext,
): Promise<FinanceCapabilityResult> {
  const { scope, packet, signal } = ctx;
  const candidate = packet.candidates.find((item) => item.candidateId === request.candidateId)!;
  const receipt = await runFinanceRealtimeRefresh({
    request: {
      instrument: candidate.instrument,
      assetClass: scope.realtimeAssetClass ?? "us_equity",
      useCase: "finance_research_run",
      asOf: packet.asOf,
    },
    adapters: scope.realtimeRefreshAdapters ?? [],
    maxSources: 2,
    timeoutMs: 12_000,
    signal,
  });
  signal.throwIfAborted();
  return {
    status: receipt.status === "blocked" ? "unavailable" : "completed",
    output: receipt,
    sourceRef: `realtime-refresh:${candidate.instrument}:${packet.asOf}`,
    priority: {
      interpretation: "realtime_refresh_research_only_not_execution_quote",
      selectedSourceIds: receipt.selectedSourceIds,
      missingEvidence: receipt.missingEvidence,
    },
  };
}

/**
 * Public-news evidence for one candidate, read through the registered collection tool.
 *
 * The scope gate already proved the tool exists. This route keeps the exact summary and
 * boundary the inline branch used, so moving it behind the dispatcher does not change the
 * evidence the model sees.
 */
async function runMarketCollection(
  request: Extract<FinanceTradeReviewEvidenceRequest, { action: "market_collection" }>,
  ctx: FinanceCapabilityContext,
): Promise<FinanceCapabilityResult> {
  const { scope, packet, signal } = ctx;
  const candidate = packet.candidates.find((item) => item.candidateId === request.candidateId)!;
  let output: unknown = { reason: "public_news_unavailable" };
  let status: FinanceCapabilityResult["status"] = "unavailable";
  let sourceRef = "gdelt_public_news_titles";
  let summary = summarizeEvidence(output, {});
  try {
    const result = await scope.marketCollectionTool!.execute(
      "trade-review-public-news",
      {
        instrument: candidate.instrument,
        assetClass: "us_equity",
        collection: "news",
        seriesId: request.keyword ?? candidate.instrument,
        asOf: packet.asOf,
        sourceIds: ["gdelt_public_news_titles"],
        limit: 2,
        maxSources: 1,
        timeoutMs: 10000,
        liveFetch: true,
        writeReceipt: true,
      },
      signal,
    );
    signal.throwIfAborted();
    const receipt = result.details as FinanceMarketCollectionReceipt & {
      receiptPath?: string;
    };
    output = receipt;
    if (
      receipt.request.instrument !== candidate.instrument ||
      receipt.request.asOf !== packet.asOf ||
      receipt.request.collection !== "news" ||
      receipt.selectedSourceIds.length !== 1 ||
      !receipt.selectedSourceIds.every((id) => id === "gdelt_public_news_titles")
    ) {
      throw new Error("public_news_source_scope_mismatch");
    }
    const item = receipt.records[0];
    if (
      receipt.status === "ready" &&
      item &&
      item.collection === "news" &&
      Number.isFinite(Date.parse(item.sourceTimestamp)) &&
      Date.parse(item.sourceTimestamp) <= Date.parse(packet.asOf) &&
      typeof item.data.title === "string" &&
      typeof item.data.url === "string"
    ) {
      sourceRef = receipt.receiptPath ?? sourceRef;
      summary = summarizeEvidence(
        {},
        {
          title: item.data.title.slice(0, 240),
          titleTruncated: item.data.title.length > 240,
          url: item.data.url.length <= 300 ? item.data.url : undefined,
          urlOmitted: item.data.url.length > 300,
          sourceTimestamp: item.sourceTimestamp,
          delayStatus: item.delayStatus,
          returnedRecords: receipt.records.length,
          omittedRecords: receipt.records.length - 1,
          receiptStatus: receipt.status,
        },
      );
      status = "completed";
    } else {
      summary = summarizeEvidence(
        {},
        { reason: "public_news_missing_or_outside_cutoff", receiptStatus: receipt.status },
      );
    }
  } catch (error) {
    signal.throwIfAborted();
    summary = summarizeEvidence(
      {},
      {
        reason:
          error instanceof Error && error.message === "public_news_source_scope_mismatch"
            ? error.message
            : "public_news_unavailable",
      },
    );
  }
  return {
    status,
    output,
    sourceRef,
    priority: {},
    summary,
    boundary: "public_news_research_only_not_verified_event_or_execution_quote",
  };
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
    case "ledger_read":
      return runLedgerRead(request, ctx);
    case "realtime_refresh":
      return runRealtimeRefresh(request, ctx);
    case "market_collection":
      return runMarketCollection(request, ctx);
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
  const candidate = ctx.packet.candidates.find((item) => item.candidateId === request.candidateId)!;
  return runChartAnalysisForInstrument({
    instrument: candidate.instrument,
    source: request.source,
    directory: ctx.scope.directory,
    asOf: ctx.packet.asOf,
    signal: ctx.signal,
  });
}

/**
 * Chart/pattern analysis over verified ledger history, keyed by instrument.
 *
 * Extracted from the dispatcher route so the research tool belt can offer the same
 * read-only, cutoff-bound chart evidence. The dispatcher wrapper preserves the original
 * `candidateId` lookup exactly, so review evidence is unchanged.
 */
export async function runChartAnalysisForInstrument(params: {
  instrument: string;
  /** System provenance filter (HistorySourceSchema); the research tool belt omits it. */
  source?: { origin: string; sourceUrlOrArtifact: string };
  directory: string;
  asOf: string;
  signal: AbortSignal;
}): Promise<FinanceCapabilityResult> {
  const { instrument, source, directory, asOf, signal } = params;
  const barTool = createFinanceBarLedgerTool();
  signal.throwIfAborted();
  const read = await barTool.execute(
    "dispatch-chart-bars",
    {
      action: "read",
      directory,
      instrument,
      asOf,
      limit: CHART_ANALYSIS_MAX_BARS,
      ...(source ? { source } : {}),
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
      priority: {
        interpretation:
          details.chartBarsUnavailableReason ??
          "no exchange-aggregated bars available for chart analysis",
      },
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
      instrument,
      bars: chartBars,
      ...(source ? { source } : {}),
    },
    signal,
  );
  signal.throwIfAborted();
  return {
    status: "completed",
    output: analysis.details,
    sourceRef: details.headRef,
    priority: {
      interpretation: "recorded_chart_structure_not_fresh_quote",
      verifiedBarCount: chartBars.length,
    },
  };
}
