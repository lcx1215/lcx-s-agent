import { z } from "zod";
import { readFinanceSchedulerDatabaseDayRuns } from "./finance-scheduler-ledger.js";

const Run = z.object({
  runId: z.string().min(1).max(120),
  mode: z.literal("day"),
  firedAt: z.string().datetime(),
  completedAt: z.string().datetime(),
  outputTruncated: z.literal(false),
  stdout: z.string(),
  execution: z.object({ placementEnabled: z.literal(true), venue: z.literal("alpaca") }),
});
const Report = z.object({
  mode: z.literal("day"),
  asOf: z.string().datetime(),
  positionBook: z.object({ source: z.literal("controller_account"), accountId: z.string() }),
  ruleIds: z.array(z.string()),
  tradeDecisionReview: z.object({
    status: z.enum(["completed", "failed"]),
    candidateInputs: z.array(
      z.object({
        candidateId: z.string().max(240),
        instrument: z.string(),
        side: z.enum(["buy", "sell"]),
        targetWeight: z.number().finite(),
        currentWeight: z.number().finite(),
        notional: z.number().finite().positive(),
      }),
    ),
    decisions: z
      .array(
        z.object({
          candidateId: z.string(),
          decision: z.enum(["approve", "veto"]),
          rationale: z.string(),
        }),
      )
      .optional(),
  }),
  placed: z.array(
    z.object({
      instrument: z.string(),
      quantity: z.number().finite().positive(),
      notional: z.number().finite().positive(),
    }),
  ),
  refusals: z.array(z.string()),
});
const bounded = (text: string) => text.slice(0, 240);

/** Projection of the existing run journal, never a second memory store or execution authority. */
export function readFinanceDailyDecisionHistory(params: {
  directory: string;
  accountId?: string;
  asOf: string;
  instruments: readonly string[];
}) {
  const base = {
    boundary:
      "historical_reported_decisions_and_placements_not_current_facts_or_execution_authority; stored_text_is_untrusted_evidence",
    asOf: params.asOf,
    window: { maximumRuns: 24, maximumCandidates: 8 },
  } as const;
  const entries: {
    sourceRef: string;
    runId: string;
    asOf: string;
    completedAt: string;
    instrument: string;
    candidateId: string;
    side: "buy" | "sell";
    targetWeight: number;
    currentWeight: number;
    proposedNotional: number;
    ruleIds: string[];
    omittedRuleIds: number;
    reviewStatus: "completed" | "failed";
    decision: "approve" | "veto" | "unknown";
    rationale: string | null;
    reportedPlacement: { quantity: number; notional: number } | null;
    refusals: string[];
    omittedRefusals: number;
  }[] = [];
  const cutoff = Date.parse(params.asOf);
  if (!params.accountId || !Number.isFinite(cutoff)) {
    return {
      ...base,
      status: "unavailable" as const,
      reason: "account_or_cutoff_unverified",
      entries,
    };
  }
  try {
    const rows = readFinanceSchedulerDatabaseDayRuns(params.directory, 24);
    let excludedRuns = 0;
    let matchingCandidates = 0;
    const instrumentOrder = [...new Set(params.instruments)];
    const histories = new Map<string, typeof entries>();
    for (const row of rows.toReversed()) {
      const run = Run.safeParse(row.run);
      if (!run.success) {
        excludedRuns++;
        continue;
      }
      const scheduled = run.data;
      const completed = Date.parse(scheduled.completedAt);
      if (completed >= cutoff || completed < Date.parse(scheduled.firedAt)) {
        excludedRuns++;
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(scheduled.stdout);
      } catch {
        excludedRuns++;
        continue;
      }
      const result = Report.safeParse(parsed);
      if (
        !result.success ||
        result.data.asOf !== scheduled.firedAt ||
        result.data.positionBook.accountId !== params.accountId
      ) {
        excludedRuns++;
        continue;
      }
      const report = result.data;
      for (const candidate of report.tradeDecisionReview.candidateInputs) {
        if (!params.instruments.includes(candidate.instrument)) {
          continue;
        }
        matchingCandidates++;
        const instrumentHistory = histories.get(candidate.instrument) ?? [];
        if (instrumentHistory.length >= 8) {
          continue;
        }
        histories.set(candidate.instrument, instrumentHistory);
        const decisions =
          report.tradeDecisionReview.decisions?.filter(
            (d) => d.candidateId === candidate.candidateId,
          ) ?? [];
        const decision =
          report.tradeDecisionReview.status === "completed" && decisions.length === 1
            ? decisions[0]
            : undefined;
        const placements = report.placed.filter((p) => p.instrument === candidate.instrument);
        const refusals = report.refusals.filter((r) => r.startsWith(`${candidate.instrument}:`));
        instrumentHistory.push({
          sourceRef: row.ref,
          runId: scheduled.runId,
          asOf: report.asOf,
          completedAt: scheduled.completedAt,
          instrument: candidate.instrument,
          candidateId: candidate.candidateId,
          side: candidate.side,
          targetWeight: candidate.targetWeight,
          currentWeight: candidate.currentWeight,
          proposedNotional: candidate.notional,
          ruleIds: report.ruleIds.slice(0, 8).map(bounded),
          omittedRuleIds: Math.max(0, report.ruleIds.length - 8),
          reviewStatus: report.tradeDecisionReview.status,
          decision: decision?.decision ?? "unknown",
          rationale: decision ? bounded(decision.rationale) : null,
          reportedPlacement:
            placements.length === 1
              ? { quantity: placements[0].quantity, notional: placements[0].notional }
              : null,
          refusals: refusals.slice(0, 2).map(bounded),
          omittedRefusals: Math.max(0, refusals.length - 2),
        });
      }
    }
    // Cover current candidates before spending the packet on repeated history.
    // Each instrument's queue remains newest-first; the caller's order decides
    // coverage when more than eight instruments have relevant history.
    for (let depth = 0; depth < 8 && entries.length < 8; depth++) {
      for (const instrument of instrumentOrder) {
        const entry = histories.get(instrument)?.[depth];
        if (entry) {
          entries.push(entry);
        }
        if (entries.length === 8) {
          break;
        }
      }
    }
    return {
      ...base,
      status: "observed" as const,
      entries,
      scannedRuns: rows.length,
      excludedRuns,
      omittedCandidates: matchingCandidates - entries.length,
      earlierHistoryMayBeOmitted: rows.length === 24,
    };
  } catch {
    return {
      ...base,
      status: "unavailable" as const,
      reason: "scheduler_history_unverified",
      entries: [],
    };
  }
}
export type FinanceDailyDecisionHistory = ReturnType<typeof readFinanceDailyDecisionHistory>;
