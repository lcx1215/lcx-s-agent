import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildFinanceContextPack,
  compactFinanceContextPack,
  deriveVacantStrategyForms,
  FINANCE_CONTEXT_PACK_SCHEMA,
} from "./finance-context-pack.js";
import type { FinanceOutcomeFeedback } from "./finance-outcome-feedback.js";
import { appendFinanceBrokerHistory } from "./finance-position-ledger.js";
import type { FinanceStrategyRule } from "./finance-strategy-rule-ledger.js";
import {
  activateFinanceStrategyRule,
  declareFinanceStrategyRule,
} from "./finance-strategy-rule-ledger.js";
import { appendFinanceTradeJournal } from "./finance-trade-journal.js";
import { createOpenClawTools } from "./openclaw-tools.js";

let directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "finance-context-pack-"));
});
afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

const noOutcome: FinanceOutcomeFeedback = {
  schemaVersion: "lcx_finance_outcome_feedback_v1",
  status: "read",
  basis: "gross_fill_price_only",
  closedOutcomeCount: 0,
  netRealizedPnl: 0,
  winningCount: 0,
  losingCount: 0,
  consecutiveLosses: 0,
  riskMultiplier: 1,
  reason: "no_closed_outcomes",
  recent: [],
  boundary: "actual_realized_price_pnl_not_fees_or_forward_return",
  executionAuthority: "none",
};

describe("finance context pack", () => {
  it("renders a bounded pack and keeps money mismatch visible", () => {
    const pack = compactFinanceContextPack(
      {
        schemaVersion: FINANCE_CONTEXT_PACK_SCHEMA,
        asOf: "2026-11-02T12:00:00.000Z",
        accountId: "A1",
        venue: "moomoo:paper",
        boundary: "compressed_state_not_execution_authority",
        executionAuthority: "none",
        account: { status: "observed", equity: 100_000, cash: 80_000, grossExposure: 20_000 },
        positions: [{ instrument: "AAPL", quantity: 10, averageCost: 100, markPrice: 101 }],
        protection: {
          status: "observed",
          coveredQuantity: 10,
          uncoveredQuantity: 0,
          orderIds: ["stop-1"],
        },
        openOrders: [],
        unresolvedClaims: [],
        outcome: noOutcome,
        activeRules: [{ ruleId: "trend", instruments: ["AAPL"] }],
        strategyRuleCounts: { declared: 0, active: 1, retired: 0 },
        vacantStrategyForms: [],
        recentRuns: [],
        lesson: null,
        priorThought: {
          at: "2026-11-01T15:00:00.000Z",
          instrument: "AAPL",
          side: "buy",
          status: "filled",
          thesis: "prior momentum thesis",
        },
        expectations: [
          {
            instrument: "AAPL",
            claim: "AAPL should re-rate higher on services margin",
            variantView: "market is pricing hardware cyclicality only",
            invalidation: "services margin falls below 30%",
            horizon: "swing",
            validUntil: "2026-12-31T00:00:00.000Z",
          },
        ],
        moneyReconciliation: {
          status: "unresolved",
          blocking: true,
          reason: "cash_difference",
          cashDifference: 1,
        },
        nextActions: ["reconcile money before increasing exposure"],
        unavailable: [],
      },
      1_000,
    );
    expect(pack.text.length).toBeLessThanOrEqual(1_001);
    expect(pack.text).toContain("money: UNRESOLVED blocking: cash_difference");
    expect(pack.text).toContain("AAPL qty=10");
    expect(pack.text).toContain("prior momentum thesis");
    expect(pack.text).toContain("open expectations");
    expect(pack.text).toContain("re-rate higher");
  });

  it("shows the last actions and where each one stands, capped at five", () => {
    const pack = compactFinanceContextPack(
      {
        schemaVersion: FINANCE_CONTEXT_PACK_SCHEMA,
        asOf: "2026-11-02T12:00:00.000Z",
        accountId: "A1",
        venue: "moomoo:paper",
        boundary: "compressed_state_not_execution_authority",
        executionAuthority: "none",
        account: { status: "observed", equity: 100_000, cash: 80_000, grossExposure: 20_000 },
        positions: [{ instrument: "AAPL", quantity: 10, averageCost: 100, markPrice: 101 }],
        lastActions: [
          {
            at: "2026-11-01T14:00:00.000Z",
            instrument: "AAPL",
            side: "buy",
            quantity: 10,
            price: 100,
            nowQuantity: 10,
            sinceFraction: 0.01,
          },
          {
            at: "2026-10-30T14:00:00.000Z",
            instrument: "SPY",
            side: "buy",
            quantity: 3,
            price: 500,
            nowQuantity: 0,
          },
          // Beyond the cap: these must not reach the prompt.
          ...Array.from({ length: 5 }, (_, index) => ({
            at: `2026-10-2${index}T14:00:00.000Z`,
            instrument: `OLD${index}`,
            side: "buy",
            quantity: 1,
            price: 10,
            nowQuantity: 0,
          })),
        ],
        protection: { status: "unavailable", reason: "no scoped broker protection observation" },
        openOrders: [],
        unresolvedClaims: [],
        outcome: noOutcome,
        activeRules: [],
        strategyRuleCounts: { declared: 0, active: 0, retired: 0 },
        vacantStrategyForms: [],
        recentRuns: [],
        lesson: null,
        moneyReconciliation: { status: "unavailable", blocking: "unknown", reason: "no read" },
        nextActions: [],
        unavailable: [],
      },
      8_000,
    );
    expect(pack.text).toContain("last actions");
    expect(pack.text).toContain("AAPL buy 10@100 → now 10 held 1.0% vs fill");
    expect(pack.text).toContain("SPY buy 3@500 → now flat");
    expect(pack.text).not.toContain("OLD4");
    expect(pack.lastActions).toHaveLength(7);
  });

  it("degrades to an unavailable pack without throwing on an empty state dir", async () => {
    const pack = await buildFinanceContextPack({
      directory,
      accountId: "A1",
      venue: "moomoo",
      moomooMode: "paper",
      asOf: new Date().toISOString(),
      maxChars: 2_000,
    });
    expect(pack.schemaVersion).toBe(FINANCE_CONTEXT_PACK_SCHEMA);
    expect(pack.account.status).toBe("unavailable");
    // An unread book is unknown, never "not blocking": the two facts lead to opposite actions.
    expect(pack.moneyReconciliation).toMatchObject({
      status: "unavailable",
      blocking: "unknown",
    });
    expect(pack.text).toContain("blocking=unknown");
    expect(pack.text.length).toBeLessThanOrEqual(2_001);
    expect(pack.executionAuthority).toBe("none");
  });

  it("reads the persisted self-assessment reflection, not only top-level lesson fields", async () => {
    // Wiring 2026-11-07: `lcx-agent-reflect.ts` persists
    // `{ schemaVersion, etDate, assessment: { reflection } }`. readLesson used to inspect
    // only top-level lesson/summary/reflection, so the reflection never reached the pack.
    fs.writeFileSync(
      path.join(directory, "agent-self-reflection-latest.json"),
      `${JSON.stringify({
        schemaVersion: "lcx_agent_self_reflection_v1",
        etDate: "2026-11-06",
        assessment: {
          scope: "agent_run_self_assessment_v1",
          totals: { events: 3 },
          reflection: "research draft failed on provider_payment_required; cut paid review calls",
        },
      })}\n`,
    );
    const pack = await buildFinanceContextPack({
      directory,
      accountId: "A1",
      venue: "moomoo",
      moomooMode: "paper",
      asOf: new Date().toISOString(),
      maxChars: 20_000,
    });
    expect(pack.lesson).toContain("provider_payment_required");
    expect(pack.text).toContain("provider_payment_required");
  });

  it("does not block on a fresh account's initial funding anchor", async () => {
    await appendFinanceBrokerHistory(directory, {
      kind: "broker_history",
      accountId: "A1",
      venue: "moomoo:paper",
      query: "reconciliation:2026-11-02T12:00:00.000Z",
      cursor: "",
      payload: [
        {
          status: "unresolved",
          issues: ["history_not_complete_from_inception", "cash_difference"],
          differences: [],
          cashBasis: "initial_funding_anchor",
          cashDifference: 1_000_000,
          observedAt: "2026-11-02T11:59:00.000Z",
        },
      ],
    });
    const pack = await buildFinanceContextPack({
      directory,
      accountId: "A1",
      venue: "moomoo",
      moomooMode: "paper",
      asOf: "2026-11-02T12:00:00.000Z",
      maxChars: 2_000,
    });
    expect(pack.moneyReconciliation).toMatchObject({
      status: "explained",
      blocking: false,
      reason: expect.stringContaining("initial funding anchor"),
    });
  });

  it("registers the compressed context and durable wake tools", () => {
    const names = createOpenClawTools().map((tool) => tool.name);
    expect(names).toContain("finance_context_pack");
    expect(names).toContain("finance_wake");
  });

  it("exposes what an active strategy rule does and where it came from", async () => {
    await declareFinanceStrategyRule(directory, {
      kind: "declared",
      ruleId: "research_trend_rule",
      form: "cross_asset_trend",
      instruments: ["SPY"],
      emits: "target_weights",
      schedule: { kind: "daily" },
      body: { lookbackMonths: 12 },
      provenance: {
        origin: "verified_finance_research",
        invalidationConditions: ["12-month trend turns negative"],
      },
      observedAt: "2026-11-01T00:00:00.000Z",
    });
    await activateFinanceStrategyRule(directory, {
      kind: "activated",
      ruleId: "research_trend_rule",
      observedAt: "2026-11-02T00:00:00.000Z",
    });
    const pack = await buildFinanceContextPack({
      directory,
      accountId: "A1",
      venue: "moomoo",
      moomooMode: "paper",
      asOf: "2026-11-02T12:00:00.000Z",
      maxChars: 2_000,
    });
    expect(pack.activeRules).toEqual([
      {
        ruleId: "research_trend_rule",
        instruments: ["SPY"],
        form: "cross_asset_trend",
        emits: "target_weights",
        scheduleKind: "daily",
        origin: "verified_finance_research",
        invalidationConditionCount: 1,
        performance: {
          sampleSize: 0,
          realizedPnl: 0,
          evidenceStrength: "insufficient",
          suggestedAction: "observe",
          suggestedWeightMultiplier: 1,
        },
      },
    ]);
    expect(pack.text).toContain("form=cross_asset_trend");
    expect(pack.text).toContain("origin=verified_finance_research");
    expect(pack.text).toContain("strategy rules: declared=0 active=1 retired=0");
    expect(pack.text).toContain("rule outcome attribution: unattributedPnl=0");
  });

  it("reads the latest journaled prior thought into the pack", async () => {
    await appendFinanceTradeJournal(directory, {
      accountId: "A1",
      venue: "moomoo:paper",
      instrument: "AAPL",
      side: "buy",
      status: "filled",
      thesis: "prior thesis from the journal",
      at: "2026-11-01T15:00:00.000Z",
    });
    const pack = await buildFinanceContextPack({
      directory,
      accountId: "A1",
      venue: "moomoo",
      moomooMode: "paper",
      asOf: "2026-11-02T12:00:00.000Z",
      maxChars: 2_000,
    });
    expect(pack.priorThought).toMatchObject({
      instrument: "AAPL",
      side: "buy",
      thesis: "prior thesis from the journal",
    });
    expect(pack.text).toContain("prior thesis from the journal");
  });

  it("does not block on a cash-only non-material reconciliation gap when positions reconcile", async () => {
    await appendFinanceBrokerHistory(directory, {
      kind: "broker_history",
      accountId: "A1",
      venue: "moomoo:paper",
      query: "reconciliation:2026-11-02T12:00:00.000Z",
      cursor: "",
      payload: [
        {
          status: "unresolved",
          issues: ["cash_difference"],
          differences: [],
          positionDifferences: [],
          positionsReconciled: true,
          cashBasis: "unresolved",
          cashDifference: 3_120.432,
          tolerance: {
            cashToleranceUsd: 99.64,
            cashWithinTolerance: false,
            quantityBreaks: 0,
            material: false,
            cashGapLikelyNonTradeEvent: true,
          },
          observedAt: "2026-11-02T11:59:00.000Z",
        },
      ],
    });
    const pack = await buildFinanceContextPack({
      directory,
      accountId: "A1",
      venue: "moomoo",
      moomooMode: "paper",
      asOf: "2026-11-02T12:00:00.000Z",
      maxChars: 2_000,
    });
    expect(pack.moneyReconciliation).toMatchObject({
      status: "explained",
      blocking: false,
      cashDifference: 3_120.432,
    });
  });

  it("does not ask to restore protective stops on moomoo paper, where native stops are refused", async () => {
    for (const targetVenue of ["moomoo:paper", "moomoo:live"] as const) {
      await appendFinanceBrokerHistory(directory, {
        kind: "broker_history",
        accountId: "A1",
        venue: targetVenue,
        query: `reconciliation:protection-${targetVenue}`,
        cursor: "",
        payload: [
          {
            status: "reconciled",
            differences: [],
            positionsReconciled: true,
            observedAt: "2026-11-02T11:59:00.000Z",
            protection: {
              status: "observed",
              coverage: [{ instrument: "AAPL", recognizedStopQuantity: 0, uncoveredQuantity: 10 }],
              protective: [],
            },
          },
        ],
      });
      const pack = await buildFinanceContextPack({
        directory,
        accountId: "A1",
        venue: targetVenue,
        asOf: "2026-11-02T12:00:00.000Z",
        maxChars: 2_000,
      });
      expect(pack.protection).toMatchObject({ status: "observed", uncoveredQuantity: 10 });
      const asksRestore = pack.nextActions.some((action) =>
        action.includes("restore protective stop"),
      );
      expect(asksRestore).toBe(targetVenue === "moomoo:live");
      expect(pack.text.includes("refuses native stop orders")).toBe(targetVenue === "moomoo:paper");
    }
  });

  it("still blocks when a cash difference accompanies position or material quantity breaks", async () => {
    for (const override of [
      {
        positionDifferences: [{ instrument: "AAPL", ledgerQuantity: 0, brokerQuantity: 5 }],
        positionsReconciled: false,
        tolerance: { quantityBreaks: 1, material: true },
      },
      {
        positionDifferences: [],
        positionsReconciled: true,
        tolerance: { quantityBreaks: 0, material: true },
      },
      {
        positionDifferences: [],
        positionsReconciled: true,
        tolerance: undefined,
      },
      {
        positionDifferences: [],
        positionsReconciled: undefined,
        tolerance: { quantityBreaks: 0, material: false },
      },
    ]) {
      await appendFinanceBrokerHistory(directory, {
        kind: "broker_history",
        accountId: "A1",
        venue: "moomoo:paper",
        query: `reconciliation:${JSON.stringify(override.tolerance)}`,
        cursor: "",
        payload: [
          {
            status: "unresolved",
            issues: ["cash_difference"],
            differences: [],
            cashBasis: "unresolved",
            cashDifference: 5_000,
            observedAt: new Date().toISOString(),
            ...override,
          },
        ],
      });
      const pack = await buildFinanceContextPack({
        directory,
        accountId: "A1",
        venue: "moomoo",
        moomooMode: "paper",
        asOf: new Date(Date.now() + 1_000).toISOString(),
        maxChars: 2_000,
      });
      expect(pack.moneyReconciliation).toMatchObject({
        status: "unresolved",
        blocking: true,
      });
    }
  });
});

function strategyRule(params: {
  ruleId: string;
  form: string;
  state: FinanceStrategyRule["state"];
  retirementReason?: string;
}): FinanceStrategyRule {
  return {
    ruleId: params.ruleId,
    state: params.state,
    form: params.form,
    formVersion: "1",
    displayName: null,
    instruments: ["AAPL"],
    emits: "target_weights",
    schedule: { kind: "monthly" },
    body: {},
    provenance: null,
    declaredAt: "2026-10-01T00:00:00.000Z",
    activatedAt: params.state === "active" ? "2026-10-02T00:00:00.000Z" : null,
    retiredAt: params.state === "retired" ? "2026-11-01T00:00:00.000Z" : null,
    startObservedAt: "2026-10-01T00:00:00.000Z",
    activeObservedAt: params.state === "active" ? "2026-10-02T00:00:00.000Z" : null,
    transitions:
      params.retirementReason === undefined
        ? []
        : ([
            {
              body: {
                kind: "retired",
                ruleId: params.ruleId,
                reason: params.retirementReason,
                observedAt: "2026-11-01T00:00:00.000Z",
              },
            },
          ] as unknown as FinanceStrategyRule["transitions"]),
  } as unknown as FinanceStrategyRule;
}

describe("deriveVacantStrategyForms", () => {
  it("reports a form whose every rule is retired, with the latest retirement reason", () => {
    const vacant = deriveVacantStrategyForms([
      strategyRule({
        ruleId: "trend-v1",
        form: "cross_asset_trend",
        state: "retired",
        retirementReason: "net -100 across 10 closed outcomes",
      }),
      strategyRule({
        ruleId: "trend-v2",
        form: "cross_asset_trend",
        state: "retired",
        retirementReason: "net -50 across 12 closed outcomes",
      }),
      strategyRule({ ruleId: "intraday-a", form: "intraday_or", state: "active" }),
    ]);
    expect(vacant).toEqual([
      {
        form: "cross_asset_trend",
        retiredRuleIds: ["trend-v1", "trend-v2"],
        lastRetirementReason: "net -50 across 12 closed outcomes",
      },
    ]);
  });

  it("does not report a form that still has an active rule", () => {
    const vacant = deriveVacantStrategyForms([
      strategyRule({ ruleId: "trend-v1", form: "cross_asset_trend", state: "retired" }),
      strategyRule({ ruleId: "trend-v2", form: "cross_asset_trend", state: "active" }),
    ]);
    expect(vacant).toEqual([]);
  });

  it("does not report a form that has never had a rule retired", () => {
    const vacant = deriveVacantStrategyForms([
      strategyRule({ ruleId: "trend-v1", form: "cross_asset_trend", state: "active" }),
    ]);
    expect(vacant).toEqual([]);
  });
});
