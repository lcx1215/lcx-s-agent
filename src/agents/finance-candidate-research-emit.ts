/**
 * Research-side candidate emission for pair / options / cross-asset sleeves.
 *
 * This is the producer half the daily cycle consumes: the operator reads the
 * append-only candidate ledger (`readFinancePortfolioCandidateLedger`) and feeds
 * `researchCandidates` into `runFinanceDailyCycle`. Nothing populated that ledger
 * for these sleeves before — the single-instrument research turn only emitted
 * `business_value` candidates through a different builder. These three functions
 * are the wake-up: each runs the *real* analytical module already proven in this
 * repo, asks the model to judge (never hard-codes a strategy), and records the
 * candidate through the generic `finance_portfolio_candidate` tool — the same
 * sink the model uses when it emits on its own. The system still enforces the
 * budget envelope, business-value evidence and risk gates at composition time.
 *
 * Design constraints (do not erode):
 *  - No strategy is hardcoded. The model freely chooses weights, stances and
 *    whether to emit at all. The only guards are *structural*: a pair candidate
 *    must reference exactly the two diagnosed legs with opposed stances; an
 *    options/cross-asset target must survive the tool's own identifier + schema
 *    checks. Thresholds (z-score extremity, IV richness, crypto tilt) are left to
 *    the model — that is the "flexible, not frozen" boundary the harness wants.
 *  - Each function is an independent build. Pair is network-free (it takes
 *    observations). Options and cross-asset take already-fetched source rows so
 *    the caller owns the data plumbing (the Deribit / options-chain adapters
 *    already exist); the emitter only judges and records.
 */

import type { FinanceMarketCollectionItem } from "./finance-market-collection-registry.js";
import {
  summarizeFinanceOptionsChain,
  type FinanceOptionsChainSummary,
  type FinanceOptionsChainSummaryOptions,
} from "./finance-options-evidence.js";
import {
  diagnosePairSpread,
  type PairSpreadDiagnostics,
  type PairSpreadDiagnosticsParams,
} from "./quant-math-pair-spread.js";
import { createFinancePortfolioCandidateTool } from "./tools/finance-portfolio-candidate-tool.js";

export type EmitModelInvoker = (prompt: string, signal?: AbortSignal) => Promise<string>;

type CandidateTarget = {
  instrument: string;
  weight: number;
  stance: "accumulate" | "reduce" | "neutral";
};

type EmitDecision = {
  emit: boolean;
  targets?: CandidateTarget[];
  rationale?: string;
  reason?: string;
};

/**
 * Parse the model's decision. Tolerant of code fences and surrounding prose so a
 * research model that explains before answering is not misread as a refusal.
 */
function parseEmitDecision(text: string): EmitDecision {
  const cleaned = text
    .replace(/```(?:json)?/gi, "")
    .replace(/```/g, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    return { emit: false, reason: "model returned no machine-readable decision" };
  }
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
    const emit = parsed.emit === true;
    const targets = Array.isArray(parsed.targets)
      ? (parsed.targets as unknown[]).filter(
          (t): t is CandidateTarget =>
            !!t &&
            typeof t === "object" &&
            typeof (t as CandidateTarget).instrument === "string" &&
            typeof (t as CandidateTarget).weight === "number" &&
            ((t as CandidateTarget).stance === "accumulate" ||
              (t as CandidateTarget).stance === "reduce" ||
              (t as CandidateTarget).stance === "neutral"),
        )
      : [];
    return {
      emit,
      targets: emit ? targets : undefined,
      rationale: typeof parsed.rationale === "string" ? parsed.rationale : undefined,
      reason: typeof parsed.reason === "string" ? parsed.reason : undefined,
    };
  } catch {
    return { emit: false, reason: "model decision was not valid JSON" };
  }
}

function buildPairPrompt(diagnostic: PairSpreadDiagnostics): string {
  return [
    "You are a pair / statistical-arbitrage research analyst. A spread diagnostic has been",
    "computed (research-only; it produces no signal on its own). Decide whether the current",
    "spread extreme justifies emitting a two-leg portfolio candidate into a budgeted sleeve.",
    "",
    "Diagnostic (source evidence — numbers only, you interpret):",
    "- pairId: " + diagnostic.pairId,
    "- instrumentA: " + diagnostic.instrumentA,
    "- instrumentB: " + diagnostic.instrumentB,
    "- construction: " +
      diagnostic.construction.kind +
      (diagnostic.construction.hedgeRatio !== undefined
        ? ` hedgeRatio=${diagnostic.construction.hedgeRatio}`
        : ""),
    "- latestObservationZScore: " + diagnostic.latestObservationZScore.toFixed(3),
    "- stationarity: " + diagnostic.stationarityTest.status,
    "- ar1HalfLifeObservations: " + (diagnostic.ar1Decay.halfLifeObservations ?? "null"),
    "- observations: " + diagnostic.observations,
    "- limitations: " + diagnostic.limitations.join("; "),
    "",
    "Emit only if the spread is genuinely extreme AND mean-reverting (negative ar1 / assessed",
    "stationarity). A long-spread candidate accumulates the cheaper leg and reduces the richer",
    "leg; a short-spread candidate does the opposite. weights in [0,1], the two legs must be",
    "exactly instrumentA and instrumentB with opposed stances, and weights should sum to ~1.",
    "",
    'Reply with JSON only: {"emit": boolean, "targets": [{"instrument","weight","stance"}], "rationale": string}.',
    'If not emitting, reply {"emit": false, "reason": string}.',
  ].join("\n");
}

function buildOptionsPrompt(summary: FinanceOptionsChainSummary): string {
  return [
    "You are an options research analyst. A research-only options-chain summary has been",
    "computed. Decide whether to emit an option-structure candidate (e.g. a long option leg,",
    "or a spread) into a budgeted sleeve.",
    "",
    "Chain summary (source evidence — you interpret):",
    "- status: " + summary.status,
    "- underlyingSpot: " + summary.underlyingSpot,
    "- eligibleContracts: " + summary.eligibleContracts,
    "- medianImpliedVolatility: " + (summary.medianImpliedVolatility ?? "null"),
    "- medianSpreadPct: " + (summary.medianSpreadPct ?? "null"),
    "- putCallOpenInterestRatio: " + (summary.putCallOpenInterestRatio ?? "null"),
    "- openInterestWeightedGamma: " + (summary.openInterestWeightedGamma ?? "null"),
    "- warnings: " + summary.warnings.join("; "),
    "",
    "Use OCC option symbols (root + YYMMDD + C/P + zero-padded strike*1000), e.g.",
    "AAPL261218C00150000. Emit only if the chain is usable and the structure is justified by",
    "the evidence (IV richness, skew, gamma). weights in [0,1].",
    "",
    'Reply with JSON only: {"emit": boolean, "targets": [{"instrument","weight","stance"}], "rationale": string}.',
    'If not emitting, reply {"emit": false, "reason": string}.',
  ].join("\n");
}

function buildCrossAssetPrompt(
  snapshots: ReadonlyArray<{ instrument: string; markPrice: number; openInterest: number }>,
): string {
  const lines = snapshots
    .map((s) => `- ${s.instrument}: mark=${s.markPrice} openInterest=${s.openInterest}`)
    .join("\n");
  return [
    "You are a cross-asset research analyst. A public crypto snapshot (Deribit) has been",
    "gathered. Decide whether to emit a cross-asset tilt candidate (a spot or perpetual",
    "position) into a budgeted sleeve.",
    "",
    "Snapshot (source evidence — you interpret):",
    lines,
    "",
    "Emit only if the evidence supports a directional or hedge tilt. Use the exact instrument",
    "names above (e.g. BTC, ETH, or a Deribit instrument name). weights in [0,1].",
    "",
    'Reply with JSON only: {"emit": boolean, "targets": [{"instrument","weight","stance"}], "rationale": string}.',
    'If not emitting, reply {"emit": false, "reason": string}.',
  ].join("\n");
}

function validatePairTargets(
  targets: CandidateTarget[] | undefined,
  instrumentA: string,
  instrumentB: string,
): targets is [CandidateTarget, CandidateTarget] {
  if (!Array.isArray(targets) || targets.length !== 2) {
    return false;
  }
  const set = new Set(targets.map((t) => t.instrument));
  if (set.size !== 2 || !set.has(instrumentA) || !set.has(instrumentB)) {
    return false;
  }
  const a = targets.find((t) => t.instrument === instrumentA)!;
  const b = targets.find((t) => t.instrument === instrumentB)!;
  // Opposed stances: one accumulate, one reduce. neutral on either side is not a pair leg.
  const opposed =
    (a.stance === "accumulate" && b.stance === "reduce") ||
    (a.stance === "reduce" && b.stance === "accumulate");
  if (!opposed) {
    return false;
  }
  if (a.weight < 0 || a.weight > 1 || b.weight < 0 || b.weight > 1) {
    return false;
  }
  return true;
}

async function recordViaTool(input: {
  strategyId: string;
  evidenceReceiptId: string;
  targets: CandidateTarget[];
  rationale?: string;
  directory?: string;
}): Promise<Record<string, unknown>> {
  const result = await createFinancePortfolioCandidateTool().execute("call", {
    strategyId: input.strategyId,
    basis: "price_strategy",
    evidenceReceiptId: input.evidenceReceiptId,
    targets: input.targets,
    ...(input.rationale === undefined ? {} : { rationale: input.rationale }),
    ...(input.directory === undefined ? {} : { directory: input.directory }),
  });
  return result.details as Record<string, unknown>;
}

export type PairEmitOutcome = {
  emitted: boolean;
  reason?: string;
  diagnostic?: PairSpreadDiagnostics;
  toolResult?: Record<string, unknown>;
};

/** ③ Pair / stat-arb sleeve. Network-free: caller supplies price observations. */
export async function emitPairCandidate(params: {
  strategyId: string;
  evidenceReceiptId: string;
  pair: PairSpreadDiagnosticsParams;
  directory?: string;
  invokeModel?: EmitModelInvoker;
  signal?: AbortSignal;
}): Promise<PairEmitOutcome> {
  const diagnostic = diagnosePairSpread(params.pair);
  if (diagnostic.stationarityTest.status === "not_assessed") {
    return {
      emitted: false,
      reason: `pair diagnostic not assessed: ${diagnostic.stationarityTest.reason}`,
      diagnostic,
    };
  }
  if (params.invokeModel === undefined) {
    return { emitted: false, reason: "no model invoker available", diagnostic };
  }
  const decision = parseEmitDecision(
    await params.invokeModel(buildPairPrompt(diagnostic), params.signal),
  );
  if (!decision.emit) {
    return { emitted: false, reason: decision.reason, diagnostic };
  }
  if (!validatePairTargets(decision.targets, diagnostic.instrumentA, diagnostic.instrumentB)) {
    return {
      emitted: false,
      reason:
        "model emitted structurally invalid pair targets (must be the two legs, opposed stances)",
      diagnostic,
    };
  }
  const toolResult = await recordViaTool({
    strategyId: params.strategyId,
    evidenceReceiptId: params.evidenceReceiptId,
    targets: decision.targets,
    rationale: decision.rationale,
    directory: params.directory,
  });
  return { emitted: true, diagnostic, toolResult };
}

export type OptionsEmitOutcome = {
  emitted: boolean;
  reason?: string;
  summary?: FinanceOptionsChainSummary;
  toolResult?: Record<string, unknown>;
};

/** ④ Options sleeve. Caller supplies the fetched chain rows + spot; the tool validates OCC symbols. */
export async function emitOptionsCandidate(params: {
  strategyId: string;
  evidenceReceiptId: string;
  rows: readonly FinanceMarketCollectionItem[];
  options: FinanceOptionsChainSummaryOptions;
  directory?: string;
  invokeModel?: EmitModelInvoker;
  signal?: AbortSignal;
}): Promise<OptionsEmitOutcome> {
  const summary = summarizeFinanceOptionsChain(params.rows, params.options);
  if (summary.status !== "usable") {
    return { emitted: false, reason: `options chain ${summary.status}`, summary };
  }
  if (params.invokeModel === undefined) {
    return { emitted: false, reason: "no model invoker available", summary };
  }
  const decision = parseEmitDecision(
    await params.invokeModel(buildOptionsPrompt(summary), params.signal),
  );
  if (!decision.emit) {
    return { emitted: false, reason: decision.reason, summary };
  }
  const toolResult = await recordViaTool({
    strategyId: params.strategyId,
    evidenceReceiptId: params.evidenceReceiptId,
    targets: decision.targets ?? [],
    rationale: decision.rationale,
    directory: params.directory,
  });
  return { emitted: true, summary, toolResult };
}

export type CrossAssetEmitOutcome = {
  emitted: boolean;
  reason?: string;
  toolResult?: Record<string, unknown>;
};

/** ⑤ Cross-asset sleeve. Caller supplies the Deribit-derived snapshot; the model judges the tilt. */
export async function emitCrossAssetCandidate(params: {
  strategyId: string;
  evidenceReceiptId: string;
  snapshots: ReadonlyArray<{ instrument: string; markPrice: number; openInterest: number }>;
  directory?: string;
  invokeModel?: EmitModelInvoker;
  signal?: AbortSignal;
}): Promise<CrossAssetEmitOutcome> {
  if (params.snapshots.length === 0) {
    return { emitted: false, reason: "no cross-asset snapshots supplied" };
  }
  if (params.invokeModel === undefined) {
    return { emitted: false, reason: "no model invoker available" };
  }
  const decision = parseEmitDecision(
    await params.invokeModel(buildCrossAssetPrompt(params.snapshots), params.signal),
  );
  if (!decision.emit) {
    return { emitted: false, reason: decision.reason };
  }
  const toolResult = await recordViaTool({
    strategyId: params.strategyId,
    evidenceReceiptId: params.evidenceReceiptId,
    targets: decision.targets ?? [],
    rationale: decision.rationale,
    directory: params.directory,
  });
  return { emitted: true, toolResult };
}
