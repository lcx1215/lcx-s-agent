import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FINANCE_ALPHA_LIFECYCLE_SCHEMA } from "./finance-alpha-lifecycle.js";
import { FINANCE_BACKTEST_RECORD_SCHEMA } from "./finance-backtest-engine.js";
import { inspectFinanceEvidencePlane } from "./finance-evidence-plane.js";
import { buildSelfClues, writeSelfClues } from "./finance-self-clue-mining.js";

describe("inspectFinanceEvidencePlane", () => {
  const dirs: string[] = [];
  const makeDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-plane-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("projects four desks on the same plane and reports linkage from real artifacts", async () => {
    const dir = makeDir();
    const now = "2026-12-31T12:00:00.000Z";
    fs.mkdirSync(path.join(dir, "backtest-records"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "backtest-records", "latest.json"),
      `${JSON.stringify({
        schemaVersion: FINANCE_BACKTEST_RECORD_SCHEMA,
        recordId: "rec-1",
        recordedAt: now,
        dataFingerprint: "2016-02-02..2026-12-29:2737:SPY,QQQ",
        costModel: { turnoverCostBps: 10, shortBorrowAnnualBps: 0 },
        verdict: { winnerTrialId: "spy_buy_and_hold", selectionLikelyNoise: false },
      })}\n`,
    );
    fs.writeFileSync(
      path.join(dir, "finance-discovery-latest.json"),
      `${JSON.stringify({
        schemaVersion: "lcx_finance_discovery_v1",
        asOf: now,
        boundary: "opportunity_candidates_not_orders",
        executionAuthority: "none",
        poolSize: 20,
        pairs: [],
        anomalies: [],
        relations: [{ id: "relation:1" }],
        evidencePlaneRef: {
          dataFingerprint: "2016-02-02..2026-12-29:2737:SPY,QQQ",
          costBps: 10,
          backtestRecordId: "rec-1",
        },
      })}\n`,
    );
    writeSelfClues(dir, buildSelfClues(dir, new Date(now)));
    fs.writeFileSync(
      path.join(dir, "finance-alpha-lifecycle.jsonl"),
      `${JSON.stringify({
        schemaVersion: FINANCE_ALPHA_LIFECYCLE_SCHEMA,
        at: now,
        alphaId: "self:EEM",
        kind: "self_clue",
        action: "activated",
        reason: "material scored-outcome skew",
        evidenceSha256: "abc",
        evidencePlane: { dataFingerprint: "2016-02-02..2026-12-29:2737:SPY,QQQ", costBps: 10 },
      })}\n`,
    );
    fs.writeFileSync(
      path.join(dir, "strategy-rule-performance-latest.json"),
      `${JSON.stringify({
        schemaVersion: "lcx_finance_strategy_rule_performance_v1",
        asOf: now,
        boundary: "actual_outcomes_rule_attribution_proxy_not_execution_authority",
        executionAuthority: "none",
        rules: [
          {
            ruleId: "trend_risk_normalised_v3_top1_vol26",
            state: "active",
            sampleSize: 5,
            backtestEvidence: {
              recordId: "rec-1",
              dataFingerprint: "2016-02-02..2026-12-29:2737:SPY,QQQ",
              costBps: 10,
            },
          },
        ],
      })}\n`,
    );
    const plane = await inspectFinanceEvidencePlane(dir, now);
    expect(plane.executionAuthority).toBe("none");
    expect(plane.backtest?.recordId).toBe("rec-1");
    expect(plane.statistics?.relations).toBe(1);
    expect(plane.alpha.active).toBe(1);
    expect(plane.strategy.linkedBacktestRules).toBe(1);
    expect(plane.linkage).toEqual({
      statisticsToAlpha: "linked",
      alphaToBacktest: "linked",
      backtestToStrategy: "linked",
      strategyToStatistics: "linked",
    });
  });
});
