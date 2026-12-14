import fs from "node:fs/promises";
import { financeBarLedgerExists, readFinanceBarLedger } from "./finance-bar-ledger.js";
import { readFinancePositionLedger } from "./finance-position-ledger.js";
import {
  buildFinanceRuleReadiness,
  parseFinanceReadinessThresholds,
  type FinanceRuleReadiness,
  type FinanceReadinessBarConflict,
  type FinanceReadinessBar,
  type FinanceReadinessThresholds,
} from "./finance-rule-readiness.js";
import { financePositionLedgerPath, financeReadinessThresholdsPath } from "./finance-state-dir.js";
import type { FinanceStrategyRule } from "./finance-strategy-rule-ledger.js";

/**
 * The bar ledger is append-only and can hold observations from more than one price basis.
 * A forward-adjusted series and an unadjusted series disagree on every historical date by
 * exactly the corporate-action factor; that is a *basis* difference, not two contradictory
 * observations of the same fact. Mixing them makes trend/volatility math meaningless, so
 * readiness declares the basis this system's rules were actually calibrated on.
 *
 * This is NOT a quality judgement about sources and NOT a relaxed gate: every excluded
 * cross-source disagreement stays reported in `sourceSelection.allSourcesDivergentDates`
 * and is surfaced as `crossSourceDivergentDates` below. Only `divergentDates` (same-basis
 * conflicts) feeds `rule.barConflicts`. If the declared basis is absent from a book, the
 * reader falls back to the unfiltered ledger rather than reporting an empty book as calm.
 */
export const READINESS_BAR_ORIGIN = "sina-us-eod-history";

/** A verified read shared only within one observation, never across books or cutoffs. */
export type FinancePositionLedgerObservation = Readonly<{
  directory: string;
  asOf: string;
  read: () => ReturnType<typeof readFinancePositionLedger>;
}>;

export type FinanceRuleReadinessState = Readonly<{
  readiness: FinanceRuleReadiness;
  dataStores: Readonly<{
    bars: Readonly<{
      kind: "sqlite";
      present: boolean;
      recordCount: number;
      instrumentCount: number;
      newestMarketDate: string | null;
      /** Basis declared for this read; null means the unfiltered ledger was used. */
      declaredOrigin: string | null;
      /** Cross-basis disagreements, reported even though they no longer block readiness. */
      crossSourceDivergentDates: number;
    }>;
    positions: Readonly<{
      kind: "sqlite";
      present: boolean;
      recordCount: number;
      markCount: number;
      newestMarkAt: string | null;
    }>;
  }>;
  thresholdsFile: string;
  thresholdsDeclared: boolean;
  thresholdsError: string | null;
  markSource: "finance_position_ledger" | null;
  barSource: "finance_bar_ledger" | null;
}>;

/**
 * Read the canonical local evidence used to decide whether strategy rules are paper-ready.
 *
 * This is the sole I/O adapter for readiness. The projection remains pure in
 * `finance-rule-readiness.ts`; operator, tool and scheduler callers share this adapter so a bar
 * book cannot be considered by one entry point and silently ignored by another.
 */
export async function readFinanceRuleReadinessState(params: {
  directory: string;
  asOf: string;
  rules: readonly FinanceStrategyRule[];
  positionObservation?: FinancePositionLedgerObservation;
}): Promise<FinanceRuleReadinessState> {
  const thresholdsFile = financeReadinessThresholdsPath(params.directory);
  let thresholds: FinanceReadinessThresholds | null = null;
  let thresholdsError: string | null = null;
  let thresholdsDeclared = false;
  try {
    const raw = await fs.readFile(thresholdsFile, "utf8");
    let value: unknown;
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      thresholdsError = `${thresholdsFile} is not valid JSON`;
    }
    if (thresholdsError === null) {
      const parsed = parseFinanceReadinessThresholds(value, thresholdsFile);
      if (parsed.ok) {
        thresholds = parsed.thresholds;
        thresholdsDeclared = true;
      } else {
        thresholdsError = parsed.error;
      }
    }
  } catch {
    // An absent declaration is not an I/O failure. It leaves readiness unjudgeable.
  }

  let marks: Awaited<ReturnType<typeof readFinancePositionLedger>>["marks"] = [];
  let positionRecordCount = 0;
  let positionDatabasePresent = false;
  let markSource: FinanceRuleReadinessState["markSource"] = null;
  try {
    const [positions, databasePresent] = await Promise.all([
      params.positionObservation?.directory === params.directory &&
      params.positionObservation.asOf === params.asOf
        ? params.positionObservation.read()
        : readFinancePositionLedger(params.directory, { asOf: params.asOf }),
      fs.access(financePositionLedgerPath(params.directory)).then(
        () => true,
        () => false,
      ),
    ]);
    marks = positions.marks;
    positionRecordCount = positions.recordCount;
    positionDatabasePresent = databasePresent;
    markSource = "finance_position_ledger";
  } catch {
    // Missing or unreadable evidence is represented as unavailable, never as a passing zero.
  }

  let bars: readonly FinanceReadinessBar[] = [];
  let barConflicts: readonly FinanceReadinessBarConflict[] = [];
  let barRecordCount = 0;
  let instrumentCount = 0;
  let newestMarketDate: string | null = null;
  let barDatabasePresent = false;
  let barSource: FinanceRuleReadinessState["barSource"] = null;
  let declaredBarOrigin: string | null = null;
  let crossSourceDivergentDates = 0;
  try {
    barDatabasePresent = await financeBarLedgerExists(params.directory);
    if (barDatabasePresent) {
      const basisRead = await readFinanceBarLedger(params.directory, {
        asOf: params.asOf,
        source: { origin: READINESS_BAR_ORIGIN },
      });
      // An absent declared basis is NOT a calm book. Fall back to the unfiltered ledger so a
      // brand-new book (or a renamed source) still reports its real conflicts instead of an
      // empty window that would read as "nothing adverse happened".
      const ledger =
        basisRead.sourceSelection?.matchedRecordCount === 0
          ? await readFinanceBarLedger(params.directory, { asOf: params.asOf })
          : basisRead;
      declaredBarOrigin = ledger.sourceSelection ? READINESS_BAR_ORIGIN : null;
      crossSourceDivergentDates = ledger.sourceSelection?.allSourcesDivergentDateCount ?? 0;
      barRecordCount = ledger.recordCount;
      const instruments = new Set<string>();
      for (const bar of ledger.bars) {
        instruments.add(bar.instrument);
        if (newestMarketDate === null || bar.date > newestMarketDate) {
          newestMarketDate = bar.date;
        }
      }
      instrumentCount = instruments.size;
      barConflicts = ledger.divergentDates.flatMap((conflict) => {
        const separator = conflict.lastIndexOf("@");
        return separator < 1
          ? []
          : [{ instrument: conflict.slice(0, separator), at: conflict.slice(separator + 1) }];
      });
      bars = ledger.bars.map((bar) => ({
        instrument: bar.instrument,
        at: bar.date,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        sampleCount: bar.sampleCount,
      }));
      barSource = "finance_bar_ledger";
    }
  } catch {
    // See marks above: evidence failure must not be reinterpreted as calm market evidence.
  }

  return Object.freeze({
    readiness: buildFinanceRuleReadiness({
      rules: params.rules,
      marks,
      bars,
      barConflicts,
      asOf: params.asOf,
      ...(thresholds === null ? {} : { thresholds }),
    }),
    dataStores: {
      bars: {
        kind: "sqlite" as const,
        present: barDatabasePresent,
        recordCount: barRecordCount,
        instrumentCount,
        newestMarketDate,
        declaredOrigin: declaredBarOrigin,
        crossSourceDivergentDates,
      },
      positions: {
        kind: "sqlite" as const,
        present: positionDatabasePresent,
        recordCount: positionRecordCount,
        markCount: marks.length,
        newestMarkAt:
          marks
            .map((mark) => mark.at)
            .toSorted()
            .at(-1) ?? null,
      },
    },
    thresholdsFile,
    thresholdsDeclared,
    thresholdsError,
    markSource,
    barSource,
  });
}

/** Stable JSON projection shared by operator and Agent tool surfaces. */
export function financeRuleReadinessSection(
  state: FinanceRuleReadinessState,
): Record<string, unknown> {
  const { readiness } = state;
  return {
    readiness: {
      asOf: readiness.asOf,
      ruleCount: readiness.ruleCount,
      markCount: readiness.markCount,
      markSource: state.markSource,
      barCount: readiness.barCount,
      barSource: state.barSource,
      barConflicts: readiness.barConflicts,
      // Declaring one price basis is not hiding the others: report both the basis used and
      // how many cross-basis disagreements were set aside from the readiness conflict count.
      declaredBarOrigin: state.dataStores.bars.declaredOrigin,
      crossSourceDivergentDates: state.dataStores.bars.crossSourceDivergentDates,
      thresholdsFile: state.thresholdsFile,
      thresholdsDeclared: state.thresholdsDeclared,
      thresholdsError: state.thresholdsError,
      declaredThresholds: readiness.declaredThresholds,
      requiredAdversity: [...readiness.requiredAdversity],
      rules: readiness.rules.map((entry) => ({
        ruleId: entry.ruleId,
        state: entry.state,
        since: entry.since,
        elapsedDays: entry.elapsedDays,
        observationCount: entry.observationCount,
        barConflicts: entry.barConflicts,
        ...(entry.barWindowNote === null ? {} : { barWindowNote: entry.barWindowNote }),
        covered: [...entry.covered],
        uncovered: [...entry.uncovered],
        durationMet: entry.durationMet,
        ready: entry.ready,
        readyUnavailableReason: entry.readyUnavailableReason,
        adversity: entry.adversity.map((item) => ({
          kind: item.kind,
          observed: item.observed,
          basis: item.basis,
          detail: { ...item.detail },
          unavailableReason: item.unavailableReason,
        })),
      })),
      interpretationBoundary: readiness.interpretationBoundary,
      advice: readiness.advice,
    },
    dataStores: state.dataStores,
  };
}
