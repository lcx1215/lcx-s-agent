import { describe, expect, it, vi } from "vitest";

const remoteCollect = vi.fn(async () => [{ data: { date: "2026-02-02", close: 120 } }]);
vi.mock("./finance-free-market-collection-adapters.js", () => ({
  createChinaReachableUsEodHistoryCollectionAdapter: () => ({ collect: remoteCollect }),
}));

import { backfillOutcomes, type Bar, type ResearchSample } from "./finance-outcome-backfill.js";

const SERIES: readonly Bar[] = [
  { date: "2026-01-02", close: 100 },
  { date: "2026-01-20", close: 110 },
  { date: "2026-02-02", close: 120 },
  { date: "2026-03-02", close: 60 },
];

const seriesFor = async () => SERIES;

const sample = (overrides: Partial<ResearchSample> = {}): ResearchSample => ({
  asOf: "2026-01-02T14:00:00.000Z",
  instrument: "SPY",
  direction: "buy",
  conviction: 0.6,
  lastPrice: 100,
  horizonDays: 30,
  ...overrides,
});

describe("backfillOutcomes", () => {
  it("settles a matured buy and reports the signed move", async () => {
    const result = await backfillOutcomes({
      samples: [sample()],
      asOf: "2026-03-10T00:00:00.000Z",
      seriesFor,
    });
    expect(result.scored).toHaveLength(1);
    // dueAt = 2026-02-01, first bar at/after is 2026-02-02 @ 120 -> +20%
    expect(result.scored[0].movePct).toBeCloseTo(20, 4);
    expect(result.scored[0].outcome).toBe(1);
  });

  it("flips the sign for a sell", async () => {
    const result = await backfillOutcomes({
      samples: [sample({ direction: "sell" })],
      asOf: "2026-03-10T00:00:00.000Z",
      seriesFor,
    });
    expect(result.scored[0].movePct).toBeCloseTo(-20, 4);
    expect(result.scored[0].outcome).toBe(0);
  });

  it("never scores a refused call as a loss", async () => {
    // The gate declined to bet. Counting that as wrong would drag the hit rate down
    // for a reason unrelated to judgement.
    const result = await backfillOutcomes({
      samples: [sample({ direction: "none", conviction: 0 })],
      asOf: "2026-03-10T00:00:00.000Z",
      seriesFor,
    });
    expect(result.scored).toHaveLength(0);
    expect(result.declined).toHaveLength(1);
    expect(result.declined[0].instrument).toBe("SPY");
  });

  it("keeps unmatured calls pending instead of settling them early", async () => {
    const result = await backfillOutcomes({
      samples: [sample({ asOf: "2026-03-01T14:00:00.000Z" })],
      asOf: "2026-03-10T00:00:00.000Z",
      seriesFor,
    });
    expect(result.scored).toHaveLength(0);
    expect(result.pending).toHaveLength(1);
  });

  it("treats a horizon beyond the data as pending, not as a settled loss", async () => {
    const result = await backfillOutcomes({
      samples: [sample({ horizonDays: 900 })],
      asOf: "2026-03-10T00:00:00.000Z",
      seriesFor,
    });
    expect(result.scored).toHaveLength(0);
    expect(result.pending).toHaveLength(1);
  });

  it("reports an unusable entry price instead of guessing", async () => {
    const result = await backfillOutcomes({
      samples: [sample({ lastPrice: 0 })],
      asOf: "2026-03-10T00:00:00.000Z",
      seriesFor,
    });
    expect(result.scored).toHaveLength(0);
    expect(result.issues.join(" ")).toContain("lastPrice");
  });

  it("survives an unreadable price source", async () => {
    const result = await backfillOutcomes({
      samples: [sample()],
      asOf: "2026-03-10T00:00:00.000Z",
      seriesFor: async () => {
        throw new Error("source down");
      },
    });
    expect(result.scored).toHaveLength(0);
    expect(result.issues.join(" ")).toContain("source down");
  });

  it("rejects an unparseable asOf rather than silently settling nothing", async () => {
    const result = await backfillOutcomes({
      samples: [sample()],
      asOf: "not-a-date",
      seriesFor,
    });
    expect(result.issues.join(" ")).toContain("asOf");
  });

  it("keeps a matured call pending when its first exit bar is after this run's cutoff", async () => {
    const result = await backfillOutcomes({
      samples: [sample()],
      asOf: "2026-02-01T23:00:00.000Z",
      seriesFor,
    });
    expect(result.scored).toEqual([]);
    expect(result.pending).toEqual([{ instrument: "SPY", dueAt: "2026-02-01T14:00:00.000Z" }]);
    expect(result.issues.join(" ")).toContain("after settlement cutoff");
    const later = await backfillOutcomes({
      samples: [sample()],
      asOf: "2026-02-02T23:00:00.000Z",
      seriesFor,
    });
    expect(later.scored[0]).toMatchObject({ instrument: "SPY", outcome: 1, movePct: 20 });
  });
});

describe("backfillOutcomes fallback to remote EOD", () => {
  it("uses a supplied series that reaches the exit day without calling the remote adapter", async () => {
    remoteCollect.mockClear();
    const result = await backfillOutcomes({
      samples: [sample()],
      asOf: "2026-03-10T00:00:00.000Z",
      seriesFor: async () => SERIES,
      fallbackSeriesToRemote: true,
    });
    expect(result.scored).toHaveLength(1);
    expect(result.issues).toEqual([]);
    expect(remoteCollect).not.toHaveBeenCalled();
  });

  it("falls back to the remote adapter when the supplied series is stale", async () => {
    remoteCollect.mockClear();
    const result = await backfillOutcomes({
      samples: [sample()],
      asOf: "2026-03-10T00:00:00.000Z",
      seriesFor: async () => [{ date: "2026-01-02", close: 100 }],
      fallbackSeriesToRemote: true,
    });
    expect(result.scored).toHaveLength(1);
    expect(result.scored[0].movePct).toBeCloseTo(20, 4);
    expect(remoteCollect).toHaveBeenCalledTimes(1);
  });

  it("does not touch the remote adapter when fallback is not opted in", async () => {
    remoteCollect.mockClear();
    const result = await backfillOutcomes({
      samples: [sample()],
      asOf: "2026-03-10T00:00:00.000Z",
      seriesFor: async () => [{ date: "2026-01-02", close: 100 }],
    });
    expect(result.scored).toHaveLength(0);
    expect(result.pending).toHaveLength(1);
    expect(remoteCollect).not.toHaveBeenCalled();
  });
});

describe("backfillOutcomes against the market", () => {
  const bars: Record<string, readonly Bar[]> = {
    SPY: [
      { date: "2026-01-02", close: 100 },
      { date: "2026-02-02", close: 110 },
    ],
    XLF: [
      { date: "2026-01-02", close: 50 },
      { date: "2026-02-02", close: 54 },
    ],
    XLP: [
      { date: "2026-01-02", close: 80 },
      { date: "2026-02-02", close: 80 },
    ],
  };
  const byName = async (instrument: string) => bars[instrument] ?? [];
  const call = (instrument: string, direction: string, lastPrice: number): ResearchSample => ({
    asOf: "2026-01-02T22:00:00.000Z",
    instrument,
    direction,
    conviction: 0.4,
    lastPrice,
    lastPriceDate: "2026-01-02",
    horizonDays: 30,
  });

  it("calls a buy that rose less than the market wrong", async () => {
    const result = await backfillOutcomes({
      samples: [call("XLF", "buy", 50)],
      asOf: "2026-03-10T00:00:00.000Z",
      seriesFor: byName,
    });
    // XLF +8%, SPY +10%: up in absolute terms, but it lagged the market.
    expect(result.scored[0]).toMatchObject({
      outcome: 0,
      movePct: 8,
      excessMovePct: -2,
      outcomeBasis: "excess_vs_benchmark",
      benchmark: "SPY",
    });
  });

  it("calls a sell on a flat name in a rising market right", async () => {
    const result = await backfillOutcomes({
      samples: [call("XLP", "sell", 80)],
      asOf: "2026-03-10T00:00:00.000Z",
      seriesFor: byName,
    });
    expect(result.scored[0]).toMatchObject({ outcome: 1, movePct: 0, excessMovePct: 10 });
  });

  it("scores the benchmark itself on its absolute move", async () => {
    const result = await backfillOutcomes({
      samples: [call("SPY", "buy", 100)],
      asOf: "2026-03-10T00:00:00.000Z",
      seriesFor: byName,
    });
    expect(result.scored[0]).toMatchObject({ outcome: 1, outcomeBasis: "absolute" });
  });

  it("keeps a call pending rather than scoring it absolutely when benchmark bars are missing", async () => {
    const result = await backfillOutcomes({
      samples: [call("XLF", "buy", 50)],
      asOf: "2026-03-10T00:00:00.000Z",
      seriesFor: async (instrument) => (instrument === "SPY" ? [] : byName(instrument)),
    });
    expect(result.scored).toHaveLength(0);
    expect(result.pending).toHaveLength(1);
  });
});
