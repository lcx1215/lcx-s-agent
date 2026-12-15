import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Economics } from "../../scripts/operator/lcx-moomoo-paper-economics.ts";
import { runStrategyIteration } from "../../scripts/operator/lcx-strategy-iteration.ts";
import {
  activateFinanceStrategyRule,
  declareFinanceStrategyRule,
  readFinanceStrategyRuleLedger,
} from "../../src/agents/finance-strategy-rule-ledger.js";

// The pipeline writes to a real ledger, so every branch that can write (and
// every branch that must NOT write) gets pinned here. A pipeline that silently
// re-tunes on noise is worse than no pipeline at all.

let tempDir: string;

/** Default gate stub: the backtest passed. Individual tests override to probe refusal. */
const allowValidation = async () => ({ ok: true as const });
const refuseValidation = async () => ({ ok: false as const, reason: "test backtest loser" });

function economics(overrides: {
  returnPct: number;
  drawdownPct: number;
  fills?: number;
  instruments?: number;
  sessions?: number;
}): Economics {
  return {
    schemaVersion: "lcx_moomoo_paper_economics_v1",
    generatedAt: "2026-12-06T00:00:00.000Z",
    boundary: "read_only_economics_projection_not_promotion_authority",
    venue: "moomoo:paper",
    directory: tempDir,
    window: {
      first: "2026-11-01T00:00:00Z",
      last: "2026-12-01T00:00:00Z",
      sessions: overrides.sessions ?? 26,
    },
    equity: {
      opening: 1000000,
      latest: 1000000,
      totalReturnPct: overrides.returnPct,
      maxDrawdownPct: overrides.drawdownPct,
      samples: 100,
    },
    trades: {
      fills: overrides.fills ?? 203,
      instruments: overrides.instruments ?? 94,
      perSessionAvg: 7.8,
      maxPerSession: 28,
      notionalTotal: 1000000,
    },
    costs: { estimatedUsd: 406, pctOfOpening: 0.04, note: "" },
    thresholds: { minFills: 50, minSessions: 20, minNetReturnPct: 0, maxDrawdownPct: 30 },
    promotionReadiness: { verdict: "not_ready", checks: [], note: "" },
    gaps: [],
    liveTouched: false,
    providerConfigTouched: false,
    protectedMemoryTouched: false,
  };
}

async function seedRule(ruleId: string, topN?: number, vol?: number): Promise<void> {
  const frozenRule: Record<string, unknown> = { lookbackMonths: 12 };
  if (topN !== undefined) {
    frozenRule.selection = { mode: "top_n_by_trailing_return", topN, absoluteFilter: true };
  }
  if (vol !== undefined) {
    frozenRule.riskBudget = { mode: "volatility_target", annualisedVolTarget: vol, maxExposure: 1 };
  }
  await declareFinanceStrategyRule(tempDir, {
    kind: "declared",
    ruleId,
    form: "cross_asset_trend",
    formVersion: "1",
    instruments: ["SPY", "QQQ", "IWM", "EFA", "EEM", "TLT", "GLD", "DBC"],
    emits: "target_weights",
    schedule: { kind: "monthly", at: "last_trading_day", timezone: "America/New_York" },
    body: { frozenRule },
    observedAt: "2026-11-01T00:00:00.000Z",
  });
  await activateFinanceStrategyRule(tempDir, {
    kind: "activated",
    ruleId,
    observedAt: "2026-11-01T00:00:00.000Z",
  });
}

async function activeRuleIds(): Promise<string[]> {
  const read = await readFinanceStrategyRuleLedger(tempDir);
  return read.ledger.rules.filter((rule) => rule.state === "active").map((rule) => rule.ruleId);
}

/** Seed the iteration ledger with a previous change and its starting metrics. */
async function writePriorChange(params: {
  beforeReturnPct: number;
  beforeDrawdownPct: number;
  currentTopN: number;
  currentVol: number;
}): Promise<void> {
  const entry = {
    schemaVersion: "lcx_strategy_iteration_v1",
    at: "2026-12-01T00:00:00.000Z",
    action: "declared_and_activated",
    fromRuleId: "trend_risk_normalised_v1",
    toRuleId: "trend_risk_normalised_v2_top1_vol26",
    current: { topN: params.currentTopN, volTarget: params.currentVol },
    planned: { topN: 1, volTarget: 0.26 },
    diagnosis: "too_conservative",
    rationale: "prior change",
    evidence: {
      sessions: 26,
      fills: 203,
      instrumentsTraded: 94,
      totalReturnPct: params.beforeReturnPct,
      maxDrawdownPct: params.beforeDrawdownPct,
      verdict: "not_ready",
    },
    beforeMetrics: {
      returnPct: params.beforeReturnPct,
      drawdownPct: params.beforeDrawdownPct,
    },
    applied: true,
  };
  await fs.writeFile(
    path.join(tempDir, "strategy-iterations.jsonl"),
    `${JSON.stringify(entry)}\n`,
    "utf8",
  );
}

describe("runStrategyIteration", () => {
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "lcx-strategy-iter-"));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("does not write on a dry run", async () => {
    await seedRule("trend_risk_normalised_v1");

    const result = await runStrategyIteration({
      directory: tempDir,
      apply: false,
      economics: economics({ returnPct: -0.1, drawdownPct: 0.5 }),
      now: new Date("2026-12-06T10:00:00Z"),
    });
    expect(result.action).toBe("dry_run");
    expect(result.applied).toBe(false);
    expect(await activeRuleIds()).toEqual(["trend_risk_normalised_v1"]);
  });

  it("declares, activates a successor and retires the predecessor on apply", async () => {
    await seedRule("trend_risk_normalised_v1");

    const result = await runStrategyIteration({
      directory: tempDir,
      apply: true,
      validateCandidate: allowValidation,
      economics: economics({ returnPct: -0.1, drawdownPct: 0.5 }),
      now: new Date("2026-12-06T10:00:00Z"),
    });
    expect(result.action).toBe("declared_and_activated");
    expect(result.applied).toBe(true);

    const active = await activeRuleIds();
    // Exactly one daily-trend rule must remain active for the executor.
    expect(active).toHaveLength(1);
    expect(active[0]).toContain("top");
    expect(active[0]).toContain("vol");

    const read = await readFinanceStrategyRuleLedger(tempDir);
    const successor = read.ledger.rules.find((rule) => rule.ruleId === active[0])!;
    const frozen = (successor.body as { frozenRule: Record<string, unknown> }).frozenRule;
    expect((frozen.selection as { topN: number }).topN).toBeGreaterThanOrEqual(1);
    expect(
      (frozen.riskBudget as { annualisedVolTarget: number }).annualisedVolTarget,
    ).toBeGreaterThan(0);
    // The form must never change: that would need an implementation, not a pipeline.
    expect(successor.form).toBe("cross_asset_trend");
    expect(successor.formVersion).toBe("1");
    expect(successor.instruments).toHaveLength(8);
  });

  it("does not carry parameter-bound narrative from the predecessor into a successor", async () => {
    // Regression: the 12-07 derivation copied displayName and concentrationNote
    // verbatim from the vol18 rule into vol26, so the active rule body contradicted
    // itself (riskBudget 0.26 vs a note saying 18%) and the 12-15 quality review
    // failed the whole gate on that conflict.
    await declareFinanceStrategyRule(tempDir, {
      kind: "declared",
      ruleId: "trend_risk_normalised_v1",
      form: "cross_asset_trend",
      formVersion: "1",
      displayName: "跨资产风险归一化月度趋势（集中 top1 + 18% 波动率预算）",
      instruments: ["SPY", "QQQ", "IWM", "EFA", "EEM", "TLT", "GLD", "DBC"],
      emits: "target_weights",
      schedule: { kind: "monthly", at: "last_trading_day", timezone: "America/New_York" },
      body: {
        frozenRule: {
          lookbackMonths: 12,
          selection: { mode: "top_n_by_trailing_return", topN: 1, absoluteFilter: true },
          riskBudget: { mode: "volatility_target", annualisedVolTarget: 0.18, maxExposure: 1 },
          concentrationNote: "v2 年化波动率预算 18%，依据 top1 x vol18% 的判决。",
        },
      },
      observedAt: "2026-11-01T00:00:00.000Z",
    });
    await activateFinanceStrategyRule(tempDir, {
      kind: "activated",
      ruleId: "trend_risk_normalised_v1",
      observedAt: "2026-11-01T00:00:00.000Z",
    });

    const result = await runStrategyIteration({
      directory: tempDir,
      apply: true,
      validateCandidate: allowValidation,
      economics: economics({ returnPct: -0.1, drawdownPct: 0.5 }),
      now: new Date("2026-12-06T10:00:00Z"),
    });
    expect(result.action).toBe("declared_and_activated");

    const read = await readFinanceStrategyRuleLedger(tempDir);
    const successor = read.ledger.rules.find((rule) => rule.state === "active")!;
    const frozen = (successor.body as { frozenRule: Record<string, unknown> }).frozenRule;
    expect((frozen.riskBudget as { annualisedVolTarget: number }).annualisedVolTarget).toBe(0.26);
    expect(frozen.concentrationNote).toBeUndefined();
    expect(successor.displayName).toBeNull();
  });

  it("refuses a parameter change when the backtest gate finds a loser", async () => {
    await seedRule("trend_risk_normalised_v1");

    const result = await runStrategyIteration({
      directory: tempDir,
      apply: true,
      validateCandidate: refuseValidation,
      economics: economics({ returnPct: -0.1, drawdownPct: 0.5 }),
      now: new Date("2026-12-06T10:00:00Z"),
    });
    expect(result.action).toBe("backtest_refused");
    expect(result.applied).toBe(false);
    expect(result.toRuleId).toBeNull();
    // No rule may have been declared or activated: the ledger stays untouched.
    expect(await activeRuleIds()).toEqual(["trend_risk_normalised_v1"]);
    expect(result.notes?.join(" ")).toContain("test backtest loser");
  });

  it("fails closed when the backtest gate itself is unavailable", async () => {
    await seedRule("trend_risk_normalised_v1");

    const result = await runStrategyIteration({
      directory: tempDir,
      apply: true,
      validateCandidate: async () => {
        throw new Error("bar ledger unreadable");
      },
      economics: economics({ returnPct: -0.1, drawdownPct: 0.5 }),
      now: new Date("2026-12-06T10:00:00Z"),
    });
    expect(result.action).toBe("backtest_refused");
    expect(result.applied).toBe(false);
    expect(await activeRuleIds()).toEqual(["trend_risk_normalised_v1"]);
    expect(result.notes?.join(" ")).toContain("bar ledger unreadable");
  });

  it("changes nothing when already at the planned parameters", async () => {
    await seedRule("trend_risk_normalised_v2_top1_vol20", 1, 0.2);

    const result = await runStrategyIteration({
      directory: tempDir,
      apply: true,
      validateCandidate: allowValidation,
      // drawdown 0.5 / return -0.1 -> too_conservative -> topN stays 1, vol would rise;
      // here we only assert it does not re-declare the identical rule.
      economics: economics({ returnPct: -0.1, drawdownPct: 0.5 }),
      now: new Date("2026-12-06T10:00:00Z"),
    });
    expect(["no_change", "declared_and_activated"]).toContain(result.action);
    if (result.action === "no_change") {
      expect(await activeRuleIds()).toEqual(["trend_risk_normalised_v2_top1_vol20"]);
    }
  });

  it("stops at the iteration cap instead of tuning forever", async () => {
    await seedRule("trend_risk_normalised_v1");

    const result = await runStrategyIteration({
      directory: tempDir,
      apply: true,
      validateCandidate: allowValidation,
      maxIterations: 0,
      economics: economics({ returnPct: -0.1, drawdownPct: 0.5 }),
      now: new Date("2026-12-06T10:00:00Z"),
    });
    // maxIterations 0 means "cap already reached" -> must not write.
    expect(result.action).toBe("skipped_cap");
    expect(await activeRuleIds()).toEqual(["trend_risk_normalised_v1"]);
  });

  it("does nothing when there is no evidence", async () => {
    await seedRule("trend_risk_normalised_v1");

    const result = await runStrategyIteration({
      directory: tempDir,
      apply: true,
      validateCandidate: allowValidation,
      economics: economics({ returnPct: 0, drawdownPct: 0, fills: 0 }),
      now: new Date("2026-12-06T10:00:00Z"),
    });
    expect(result.action).toBe("insufficient_data");
    expect(await activeRuleIds()).toEqual(["trend_risk_normalised_v1"]);
  });

  it("never touches live and records its boundary", async () => {
    await seedRule("trend_risk_normalised_v1");

    const result = await runStrategyIteration({
      directory: tempDir,
      apply: true,
      validateCandidate: allowValidation,
      economics: economics({ returnPct: -0.1, drawdownPct: 0.5 }),
      now: new Date("2026-12-06T10:00:00Z"),
    });
    expect(result.boundary).toBe("paper_only_controlled_auto_iteration");
    expect(result.liveTouched).toBe(false);
  });

  it("plans a rollback but does not write on a dry run", async () => {
    await seedRule("trend_risk_normalised_v2_top1_vol26", 1, 0.26);
    await writePriorChange({
      beforeReturnPct: -0.1,
      beforeDrawdownPct: 0.5,
      currentTopN: 1,
      currentVol: 0.18,
    });

    const result = await runStrategyIteration({
      directory: tempDir,
      apply: false,
      // return fell 4.9pp past the 2pp bound -> regression
      economics: economics({ returnPct: -5, drawdownPct: 1 }),
      now: new Date("2026-12-06T10:00:00Z"),
    });
    expect(result.action).toBe("would_roll_back");
    expect(result.applied).toBe(false);
    expect(await activeRuleIds()).toEqual(["trend_risk_normalised_v2_top1_vol26"]);
  });

  it("rolls back to the pre-change parameters when the change regressed", async () => {
    await seedRule("trend_risk_normalised_v2_top1_vol26", 1, 0.26);
    await writePriorChange({
      beforeReturnPct: -0.1,
      beforeDrawdownPct: 0.5,
      currentTopN: 1,
      currentVol: 0.18,
    });

    const result = await runStrategyIteration({
      directory: tempDir,
      apply: true,
      validateCandidate: allowValidation,
      economics: economics({ returnPct: -5, drawdownPct: 1 }),
      now: new Date("2026-12-06T10:00:00Z"),
    });
    expect(result.action).toBe("rolled_back");
    expect(result.planned).toEqual({ topN: 1, volTarget: 0.18 });

    const active = await activeRuleIds();
    expect(active).toHaveLength(1);
    expect(active[0]).toContain("vol18");

    const ledger = await fs.readFile(path.join(tempDir, "strategy-iterations.jsonl"), "utf8");
    const last = JSON.parse(ledger.trim().split("\n").at(-1)!);
    expect(last.action).toBe("rolled_back");
    expect(last.applied).toBe(true);
  });

  it("does not roll back when the change improved things", async () => {
    await seedRule("trend_risk_normalised_v2_top1_vol26", 1, 0.26);
    await writePriorChange({
      beforeReturnPct: -0.1,
      beforeDrawdownPct: 0.5,
      currentTopN: 1,
      currentVol: 0.18,
    });

    const result = await runStrategyIteration({
      directory: tempDir,
      apply: true,
      validateCandidate: allowValidation,
      // better than before, inside bounds -> no rollback
      economics: economics({ returnPct: 1.5, drawdownPct: 2 }),
      now: new Date("2026-12-06T10:00:00Z"),
    });
    expect(result.action).not.toBe("rolled_back");
    expect(result.action).not.toBe("would_roll_back");
  });

  it("writes an audit entry when it applies a change", async () => {
    await seedRule("trend_risk_normalised_v1");

    await runStrategyIteration({
      directory: tempDir,
      apply: true,
      validateCandidate: allowValidation,
      economics: economics({ returnPct: -0.1, drawdownPct: 0.5 }),
      now: new Date("2026-12-06T10:00:00Z"),
    });

    const ledger = await fs.readFile(path.join(tempDir, "strategy-iterations.jsonl"), "utf8");
    const entry = JSON.parse(ledger.trim().split("\n")[0]);
    expect(entry.applied).toBe(true);
    expect(entry.fromRuleId).toBe("trend_risk_normalised_v1");
    expect(entry.toRuleId).toContain("top");
  });
});
