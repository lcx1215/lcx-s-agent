import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFinanceBars, closeFinanceBarLedger } from "./finance-bar-ledger.js";
import {
  appendFinanceIntradayDecision,
  closeFinanceIntradayControlLedger,
  type FinanceIntradayDecisionInput,
} from "./finance-intraday-control-ledger.js";
import {
  buildFinanceNightReviewEvidence,
  writeFinanceNightReviewEvidence,
} from "./finance-night-review-context.js";
import {
  buildFinanceReflectionCycle,
  readLatestFinanceReflection,
  renderFinanceTrackRecord,
} from "./finance-reflection-cycle.js";
import type { ReflectionSummary } from "./finance-reflection.js";

const DAY_MS = 24 * 60 * 60 * 1_000;
const HASH = "a".repeat(64);

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "finance-reflection-cycle-"));
});

afterEach(async () => {
  closeFinanceIntradayControlLedger(directory);
  closeFinanceBarLedger(directory);
  await rm(directory, { recursive: true, force: true });
});

const decision = (
  signalId: string,
  overrides: Partial<FinanceIntradayDecisionInput> = {},
): FinanceIntradayDecisionInput => ({
  signalId,
  instrument: "SPY",
  sessionDate: "2026-10-01",
  action: "buy",
  reason: "opening_range_breakout",
  referencePrice: 100,
  referencePriceAt: new Date(Date.now() - 40 * DAY_MS).toISOString(),
  datasetHeadRef: HASH,
  strategyRule: "test-rule",
  ...overrides,
});

const seedBars = async (instrument: string, bars: readonly { date: string; close: number }[]) => {
  await appendFinanceBars(directory, {
    instrument,
    derivation: "ohlcv",
    provenance: { origin: "test" },
    observedAt: new Date().toISOString(),
    bars: bars.map((bar) => ({
      date: bar.date,
      open: bar.close,
      high: bar.close,
      low: bar.close,
      close: bar.close,
    })),
  });
};

const dayFromNow = (days: number): string =>
  new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);

describe("buildFinanceReflectionCycle", () => {
  it("scores due decisions even when every newer record is still inside its horizon", async () => {
    // Two decisions from 40 days ago (due) recorded FIRST, then three from yesterday
    // (inside the 30-day horizon). limit=2 is smaller than the record count: a newest-N
    // window over ALL decisions would pick the two freshest records — both unsettled —
    // and score nothing, on every run, for as long as the decision rate keeps the
    // window shorter than the horizon.
    const matured = new Date(Date.now() - 40 * DAY_MS).toISOString();
    await appendFinanceIntradayDecision(
      directory,
      decision("sig-matured-win", { referencePriceAt: matured }),
    );
    await appendFinanceIntradayDecision(
      directory,
      decision("sig-matured-loss", { referencePriceAt: matured, action: "sell" }),
    );
    const fresh = new Date(Date.now() - 1 * DAY_MS).toISOString();
    await appendFinanceIntradayDecision(
      directory,
      decision("sig-fresh-1", { referencePriceAt: fresh }),
    );
    await appendFinanceIntradayDecision(
      directory,
      decision("sig-fresh-2", { referencePriceAt: fresh }),
    );
    await appendFinanceIntradayDecision(
      directory,
      decision("sig-fresh-3", { referencePriceAt: fresh }),
    );
    // One bar after the matured decisions' due date (matured + 30d ≈ 10 days ago).
    await seedBars("SPY", [{ date: dayFromNow(5), close: 110 }]);

    const cycle = await buildFinanceReflectionCycle({
      directory,
      asOf: new Date().toISOString(),
      limit: 2,
    });

    expect(cycle.considered).toBe(2);
    expect(cycle.scored).toBe(2);
    // buy at 100 -> 110 wins; sell at 100 -> 110 loses.
    expect(cycle.reflection.samples).toBe(2);
    expect(cycle.reflection.hitRate).toBeCloseTo(0.5, 6);
    expect(cycle.issues).toEqual([]);
  });

  it("keeps limit as a bound on the due window", async () => {
    const matured = new Date(Date.now() - 40 * DAY_MS).toISOString();
    for (const signalId of ["sig-a", "sig-b", "sig-c", "sig-d", "sig-e"]) {
      await appendFinanceIntradayDecision(
        directory,
        decision(signalId, { referencePriceAt: matured }),
      );
    }
    await seedBars("SPY", [{ date: dayFromNow(5), close: 110 }]);

    const cycle = await buildFinanceReflectionCycle({
      directory,
      asOf: new Date().toISOString(),
      limit: 2,
    });

    expect(cycle.considered).toBe(2);
    expect(cycle.scored).toBe(2);
  });

  it("reports a missing price series as an issue instead of scoring a miss", async () => {
    // The module's stated boundary: an unscored sample must not enter the hit rate as
    // a loss. A due decision whose instrument has no bars is a data gap, not a wrong
    // call.
    await appendFinanceIntradayDecision(directory, decision("sig-no-bars"));
    await seedBars("QQQ", [{ date: dayFromNow(5), close: 500 }]);

    const cycle = await buildFinanceReflectionCycle({
      directory,
      asOf: new Date().toISOString(),
    });

    expect(cycle.scored).toBe(0);
    expect(cycle.issues.join(" ")).toContain("no price series");
  });
});

const SAMPLE_REFLECTION: ReflectionSummary = Object.freeze({
  scope: "forecast_directional_accuracy_only",
  instrument: null,
  samples: 12,
  hitRate: 0.5,
  meanClaimed: 1,
  brier: 0.5,
  overconfidenceGap: 0.5,
  instances: Object.freeze(["2026-10-01 claimed 1.00 buy, price moved +2.00% -> right"]),
});

const persistEvidence = async (etDate: string, reflection: unknown): Promise<void> => {
  const evidence = await buildFinanceNightReviewEvidence({
    directory,
    asOf: `${etDate}T08:00:00.000Z`,
    etDate,
    settlement: {
      scoredFiled: { appended: 3, skipped: 0 },
      reflection,
      pending: [],
      declined: [],
      issues: [],
    },
  });
  await writeFinanceNightReviewEvidence(
    join(directory, `night-review-evidence-${etDate}.json`),
    evidence,
  );
};

describe("readLatestFinanceReflection", () => {
  it("reports absent when no evidence file exists", async () => {
    const latest = readLatestFinanceReflection(directory);
    expect(latest.status).toBe("absent");
    expect(latest.etDate).toBeNull();
    expect(latest.reflection).toBeNull();
    // The absent state renders as "no scored history", never as a number.
    expect(renderFinanceTrackRecord(latest)).toContain("no scored history yet");
  });

  it("reads back a reflection the night review persisted", async () => {
    // Store-then-read through the real evidence writer: this is the contract the
    // scheduler now relies on — a produced reflection must survive the night.
    await persistEvidence("2026-10-21", SAMPLE_REFLECTION);

    const latest = readLatestFinanceReflection(directory);
    expect(latest.status).toBe("present");
    expect(latest.etDate).toBe("2026-10-21");
    expect(latest.reflection?.samples).toBe(12);
    expect(latest.reflection?.hitRate).toBe(0.5);
    expect(renderFinanceTrackRecord(latest)).toContain("50.0%");
  });

  it("reads the latest of several nights", async () => {
    await persistEvidence("2026-10-20", { ...SAMPLE_REFLECTION, samples: 4, hitRate: 0.25 });
    await persistEvidence("2026-10-21", SAMPLE_REFLECTION);

    const latest = readLatestFinanceReflection(directory);
    expect(latest.etDate).toBe("2026-10-21");
    expect(latest.reflection?.samples).toBe(12);
  });

  it("treats a null reflection as absent, not as a zero record", async () => {
    // Pre-wiring nights wrote reflection: null. That means "nothing scored yet", which
    // is the absent state — reading it as a real record with samples 0 would invent a
    // baseline.
    await persistEvidence("2026-10-21", null);
    const latest = readLatestFinanceReflection(directory);
    expect(latest.status).toBe("absent");
  });

  it("reports malformed when the reflection fails validation", async () => {
    // A record that exists but is not a ReflectionSummary is a data gap: rendering it
    // would put an unvalidated number in front of the model.
    await writeFile(
      join(directory, "night-review-evidence-2026-10-21.json"),
      JSON.stringify([
        {
          id: "finance-night:settlement:2026-10-21",
          source: "finance-night-settlement",
          timestamp: "2026-10-21T21:36:17.890Z",
          text: JSON.stringify({
            reflection: { scope: "forecast_directional_accuracy_only", samples: "many" },
          }),
        },
      ]),
      "utf8",
    );
    const latest = readLatestFinanceReflection(directory);
    expect(latest.status).toBe("malformed");
    expect(latest.etDate).toBe("2026-10-21");
    expect(renderFinanceTrackRecord(latest)).toContain("unknown");
  });
});
