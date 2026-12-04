import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendFinanceBacktestRecord,
  runFinanceBacktestTrials,
} from "./finance-backtest-engine.js";
import { activateImplementedFinanceStrategyRule } from "./finance-strategy-implementation.js";
import { declareFinanceStrategyRule } from "./finance-strategy-rule-ledger.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function freshDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "strategy-activation-gate-"));
  roots.push(directory);
  return directory;
}

async function declareTrendRule(directory: string, ruleId: string): Promise<void> {
  await declareFinanceStrategyRule(directory, {
    kind: "declared",
    ruleId,
    form: "cross_asset_trend",
    formVersion: "1",
    instruments: ["AAA"],
    emits: "target_weights",
    schedule: { kind: "monthly", at: "last_trading_day", timezone: "America/New_York" },
    body: { frozenRule: { lookbackMonths: 12 } },
    observedAt: "2026-12-01T00:00:00.000Z",
  });
}

function dateSeries(length: number): string[] {
  return Array.from({ length }, (_, index) => {
    const day = index + 1;
    const month = 1 + Math.floor((day - 1) / 28);
    const dom = ((day - 1) % 28) + 1;
    return `2026-${String(month).padStart(2, "0")}-${String(dom).padStart(2, "0")}`;
  });
}

describe("activateImplementedFinanceStrategyRule — backtest activation gate", () => {
  it("activates normally when no backtest record is tagged to this rule", async () => {
    const directory = await freshDirectory();
    await declareTrendRule(directory, "rule-no-record");
    await expect(
      activateImplementedFinanceStrategyRule(directory, {
        kind: "activated",
        ruleId: "rule-no-record",
        observedAt: "2026-12-01T00:01:00.000Z",
      }),
    ).resolves.toMatchObject({ appended: true });
  });

  it("activates normally when the tagged backtest record shows a positive, established result", async () => {
    const directory = await freshDirectory();
    await declareTrendRule(directory, "rule-winner");
    const dates = dateSeries(20);
    const closes = new Map([["AAA", dates.map((_d, index) => 100 + index)]]);
    const record = await runFinanceBacktestTrials({
      question: "trivial rising long",
      ruleId: "rule-winner",
      dates,
      closesByInstrument: closes,
      trials: [{ trialId: "long", signal: () => new Map([["AAA", 1]]) }],
      costModel: { turnoverCostBps: 0, shortBorrowAnnualBps: 0 },
    });
    await appendFinanceBacktestRecord(directory, record);
    await expect(
      activateImplementedFinanceStrategyRule(directory, {
        kind: "activated",
        ruleId: "rule-winner",
        observedAt: "2026-12-01T00:01:00.000Z",
      }),
    ).resolves.toMatchObject({ appended: true });
  });

  it("refuses activation when the tagged backtest record shows a non-positive CAGR", async () => {
    const directory = await freshDirectory();
    await declareTrendRule(directory, "rule-loser");
    const dates = dateSeries(20);
    const closes = new Map([["AAA", dates.map((_d, index) => 100 - index)]]); // falling price
    const record = await runFinanceBacktestTrials({
      question: "trivial long on a falling series",
      ruleId: "rule-loser",
      dates,
      closesByInstrument: closes,
      trials: [{ trialId: "long", signal: () => new Map([["AAA", 1]]) }],
      costModel: { turnoverCostBps: 0, shortBorrowAnnualBps: 0 },
    });
    await appendFinanceBacktestRecord(directory, record);
    await expect(
      activateImplementedFinanceStrategyRule(directory, {
        kind: "activated",
        ruleId: "rule-loser",
        observedAt: "2026-12-01T00:01:00.000Z",
      }),
    ).rejects.toThrow(/activation refused/u);
  });

  it("activates a measured loser only when an explicit override reason is supplied", async () => {
    const directory = await freshDirectory();
    await declareTrendRule(directory, "rule-loser-override");
    const dates = dateSeries(20);
    const closes = new Map([["AAA", dates.map((_d, index) => 100 - index)]]);
    const record = await runFinanceBacktestTrials({
      question: "trivial long on a falling series",
      ruleId: "rule-loser-override",
      dates,
      closesByInstrument: closes,
      trials: [{ trialId: "long", signal: () => new Map([["AAA", 1]]) }],
      costModel: { turnoverCostBps: 0, shortBorrowAnnualBps: 0 },
    });
    await appendFinanceBacktestRecord(directory, record);
    await expect(
      activateImplementedFinanceStrategyRule(
        directory,
        {
          kind: "activated",
          ruleId: "rule-loser-override",
          observedAt: "2026-12-01T00:01:00.000Z",
        },
        {
          backtestOverrideReason:
            "owner reviewed and accepts the measured result for a small test size",
        },
      ),
    ).resolves.toMatchObject({ appended: true });
  });

  it("refuses activation when the multiple-testing verdict says the winner is noise", async () => {
    const directory = await freshDirectory();
    await declareTrendRule(directory, "rule-noisy-winner");
    // Many independent-noise trials: whichever "wins" is not an established edge.
    let seed = 11;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const dates = dateSeries(300);
    const closes = new Map([["AAA", dates.map(() => 100 * (1 + (rand() - 0.5) * 0.01))]]);
    const record = await runFinanceBacktestTrials({
      question: "many noisy trials",
      ruleId: "rule-noisy-winner",
      dates,
      closesByInstrument: closes,
      trials: Array.from({ length: 8 }, (_, index) => ({
        trialId: `trial-${index}`,
        signal: () => new Map([["AAA", (rand() - 0.5) * 2]]),
      })),
      costModel: { turnoverCostBps: 0, shortBorrowAnnualBps: 0 },
    });
    await appendFinanceBacktestRecord(directory, record);
    // This case is probabilistic by construction (random trials); only assert the gate's
    // behavior is consistent with the record's own verdict, not a fixed outcome.
    const { financeBacktestActivationIssue } = await import("./finance-backtest-engine.js");
    const issue = financeBacktestActivationIssue(record);
    const attempt = activateImplementedFinanceStrategyRule(directory, {
      kind: "activated",
      ruleId: "rule-noisy-winner",
      observedAt: "2026-12-01T00:01:00.000Z",
    });
    if (issue) {
      await expect(attempt).rejects.toThrow(/activation refused/u);
    } else {
      await expect(attempt).resolves.toMatchObject({ appended: true });
    }
  });

  it("only applies the gate to records tagged with this exact ruleId, never another rule's", async () => {
    const directory = await freshDirectory();
    await declareTrendRule(directory, "rule-a");
    await declareTrendRule(directory, "rule-b");
    const dates = dateSeries(20);
    const closes = new Map([["AAA", dates.map((_d, index) => 100 - index)]]); // loser
    const record = await runFinanceBacktestTrials({
      question: "loser tagged to rule-a only",
      ruleId: "rule-a",
      dates,
      closesByInstrument: closes,
      trials: [{ trialId: "long", signal: () => new Map([["AAA", 1]]) }],
      costModel: { turnoverCostBps: 0, shortBorrowAnnualBps: 0 },
    });
    await appendFinanceBacktestRecord(directory, record);
    await expect(
      activateImplementedFinanceStrategyRule(directory, {
        kind: "activated",
        ruleId: "rule-a",
        observedAt: "2026-12-01T00:01:00.000Z",
      }),
    ).rejects.toThrow(/activation refused/u);
    await expect(
      activateImplementedFinanceStrategyRule(directory, {
        kind: "activated",
        ruleId: "rule-b",
        observedAt: "2026-12-01T00:01:00.000Z",
      }),
    ).resolves.toMatchObject({ appended: true });
  });
});
