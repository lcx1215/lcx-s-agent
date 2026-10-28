import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  nextEdgeRetirementStreak,
  runFinanceIntradayEdgeRetirement,
  type EdgeRetirementFeedback,
} from "./finance-intraday-edge-retirement.js";
import type { retireFinanceStrategyRule } from "./finance-strategy-rule-ledger.js";

const directories: string[] = [];

async function storeDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "edge-retirement-"));
  directories.push(directory);
  return directory;
}

afterAll(async () => {
  await Promise.all(
    directories.map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

const rules = [{ ruleId: "r1", form: "intraday_opening_range_breakout", state: "active" }] as const;

const method = (overrides: Record<string, unknown> = {}) => ({
  ruleId: "r1",
  declarationRef: "d".repeat(64),
  activationRef: "a".repeat(64),
  matchedLotCount: 40,
  fullyClosedEntryCount: 20,
  netPnlMean: -5,
  netPnlStandardError: 1,
  netPnlWinRate: 0.2,
  netMatchedPnl: -200,
  edgeTrend: "decaying",
  ...overrides,
});

const feedback = (overrides: Record<string, unknown> = {}) =>
  ({
    status: "present",
    accounts: [{ methodPerformance: { methods: [method(overrides)] } }],
  }) as unknown as EdgeRetirementFeedback;

function retireRecorder() {
  const calls: Array<{ directory: string; input: Record<string, unknown> }> = [];
  const retire = (async (directory: string, input: Record<string, unknown>) => {
    calls.push({ directory, input });
    return { appended: true } as unknown as Awaited<ReturnType<typeof retireFinanceStrategyRule>>;
  }) as unknown as typeof retireFinanceStrategyRule;
  return { calls, retire };
}

describe("edge retirement loop", () => {
  it("counts consecutive blocked evaluations and resets on one clear night", () => {
    expect(nextEdgeRetirementStreak({ previous: 0, blocked: true })).toEqual({
      streak: 1,
      retire: false,
    });
    expect(nextEdgeRetirementStreak({ previous: 4, blocked: true })).toEqual({
      streak: 5,
      retire: true,
    });
    expect(nextEdgeRetirementStreak({ previous: 4, blocked: false })).toEqual({
      streak: 0,
      retire: false,
    });
    expect(() => nextEdgeRetirementStreak({ previous: 0, blocked: true, retireAfter: 0 })).toThrow(
      "invalid retirement streak",
    );
  });

  it("retires only after the streak threshold and records the evidence", async () => {
    const directory = await storeDirectory();
    const { calls, retire } = retireRecorder();
    for (let attempt = 1; attempt <= 4; attempt++) {
      const result = await runFinanceIntradayEdgeRetirement({
        directory,
        asOf: `2026-10-2${attempt}T21:00:00Z`,
        readActiveRules: async () => rules,
        readFeedback: async () => feedback(),
        retire,
      });
      expect(result.retired).toEqual([]);
    }
    const fifth = await runFinanceIntradayEdgeRetirement({
      directory,
      asOf: "2026-10-25T21:00:00Z",
      readActiveRules: async () => rules,
      readFeedback: async () => feedback(),
      retire,
    });
    expect(fifth.retired).toEqual(["r1"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toMatchObject({ kind: "retired", ruleId: "r1" });
    expect(String(calls[0]?.input.reason)).toContain(
      "automatic edge retirement after 5 consecutive blocked evaluations",
    );
  });

  it("does not count a night without a measured cohort", async () => {
    const directory = await storeDirectory();
    const { calls, retire } = retireRecorder();
    const result = await runFinanceIntradayEdgeRetirement({
      directory,
      asOf: "2026-10-25T21:00:00Z",
      readActiveRules: async () => rules,
      readFeedback: async () => ({ status: "absent" }) as EdgeRetirementFeedback,
      retire,
    });
    expect(result).toMatchObject({ retired: [], skipped: ["r1"] });
    expect(calls).toHaveLength(0);
  });
});
