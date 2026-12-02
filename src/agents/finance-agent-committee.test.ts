import { describe, expect, it, vi } from "vitest";
import {
  buildFinanceCommitteeContext,
  evaluateFinanceCommitteeCoverage,
  runFinanceCommittee,
} from "./finance-agent-committee.js";
import type { LogicalAgentModelAdapter } from "./logical-agent-model-router.js";
import { LogicalAgentPool } from "./logical-agent-pool.js";

const input = {
  ask: "分析一个有时间戳证据的组合风险候选方案",
  asOf: "2026-09-07T10:00:00+08:00",
  decisionMode: "conditional_trade_candidate" as const,
  evidence: [
    {
      id: "e1",
      text: "公开材料中的风险事实",
      source: "test-source",
      timestamp: "2026-09-07T09:00:00+08:00",
    },
  ],
  userConstraints: { horizon: "quarter", maxDrawdown: "bounded" },
};

describe("finance agent committee", () => {
  it("does not dispatch research roles after the caller cancels", async () => {
    const controller = new AbortController();
    controller.abort(new Error("caller cancelled"));
    const executor = vi.fn(async () => ({ output: {}, sideEffects: [] }));
    const result = await runFinanceCommittee({ input, signal: controller.signal, executor });
    expect(executor).not.toHaveBeenCalled();
    expect(result.execution.status).not.toBe("completed");
  });

  it.each([false, true])(
    "allows long model calls and a bounded fallback chain (fallback=%s)",
    async (useFallback) => {
      vi.useFakeTimers();
      try {
        const adapter: LogicalAgentModelAdapter = {
          id: "slow-fixture",
          provider: "local-fixture",
          modelId: "fixture",
          mode: "deterministic",
          capabilities: ["json"],
          requiredTools: [],
          requiredSideEffects: ["local_compute"],
          invoke: async () =>
            new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 31_000)),
        };
        const pending = runFinanceCommittee({
          input,
          modelRouting: {
            revision: "slow-fixture",
            adapters: [
              adapter,
              {
                ...adapter,
                id: "slow-primary",
                invoke: async () =>
                  new Promise((_resolve, reject) =>
                    setTimeout(() => reject(new Error("recoverable")), 50_000),
                  ),
              },
            ],
            defaultPolicy: {
              primary: useFallback ? "slow-primary" : adapter.id,
              fallback: useFallback ? [adapter.id] : [],
              requiredCapabilities: ["json"],
              maxInputBytes: 64_000,
              timeoutMs: 60_000,
            },
          },
          executor: async ({ modelSlot, signal }) => ({
            output: await modelSlot.invoke({}, signal),
            sideEffects: [],
          }),
        });
        await vi.runAllTimersAsync();
        expect((await pending).execution.status).toBe("completed");
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it.each([1, 2] as const)(
    "runs independent roles with %i slots while preserving dependencies",
    async (maxConcurrency) => {
      vi.useFakeTimers();
      let active = 0;
      let peak = 0;
      const completed = new Set<string>();
      try {
        const pending = runFinanceCommittee({
          input,
          maxConcurrency,
          executor: async ({ task }) => {
            for (const dependency of task.dependsOn ?? []) {
              expect(completed.has(dependency)).toBe(true);
            }
            active++;
            peak = Math.max(peak, active);
            await new Promise((resolve) => setTimeout(resolve, 10));
            active--;
            completed.add(task.id);
            return { output: { role: task.agentId }, sideEffects: [] };
          },
        });
        await vi.runAllTimersAsync();
        expect((await pending).execution.status).toBe("completed");
        // Since 2026-11-08 only the two producer lanes remain, and `research_draft`
        // depends on `data_cleaning`, so the plan is serial regardless of maxConcurrency.
        expect(peak).toBe(1);
        expect(completed.size).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("prepares producer inputs without claiming a complete committee review", async () => {
    const result = await runFinanceCommittee({
      input,
      executor: ({ task }) => ({ output: task.agentId, sideEffects: [] }),
    });
    expect(result.execution.status).toBe("completed");
    expect(result.purpose).toBe("producer_preparation");
    expect(result.execution.tasks.map((task) => task.agentId)).toEqual([
      "data_cleaning",
      "research_draft",
    ]);
    expect(result.coverage.equivalenceStatus).toBe("not_ready");
    expect(result.coverage.missingRequiredLanes).toContain("final_precheck");
  });

  it("builds one immutable fact packet shared by every role", () => {
    const context = buildFinanceCommitteeContext(input);
    expect(context.schemaVersion).toBe("lcx_finance_committee_context_v1");
    expect(context.decisionMode).toBe("conditional_trade_candidate");
    expect(context.evidence[0]).toEqual(input.evidence[0]);
    expect(() => {
      (context.userConstraints as Record<string, unknown>).horizon = "changed";
    }).toThrow();
  });

  it("runs the two-lane producer plan with shared context and does not claim review coverage", async () => {
    const observedContexts: unknown[] = [];
    const result = await runFinanceCommittee({
      input,
      pool: new LogicalAgentPool({ maxConcurrency: 2 }),
      executor: ({ task, sharedContext, dependencyResults }) => {
        observedContexts.push(sharedContext);
        return {
          output: {
            agentId: task.agentId,
            dependencyCount: Object.keys(dependencyResults).length,
          },
          sideEffects: [],
        };
      },
      runId: "finance-committee-test",
    });

    expect(result.execution.status).toBe("completed");
    // A two-lane producer is a draft, not a committee verdict: it must never claim
    // equivalence with the retired ten-stage review.
    expect(result.coverage.equivalenceStatus).toBe("not_ready");
    expect(result.coverage.equivalenceClaim).toBe("not_claimed");
    expect(result.coverage.missingRequiredLanes).toContain("final_precheck");
    expect(observedContexts).toHaveLength(2);
    expect(
      observedContexts.every(
        (context) =>
          (context as { schemaVersion: string }).schemaVersion ===
          "lcx_finance_committee_context_v1",
      ),
    ).toBe(true);
  });

  it("withholds the verdict for a missing required lane, but not for the advisory one", () => {
    const planOf = (agentIds: readonly string[]) => ({
      tasks: agentIds.map((agentId) => ({ agentId, status: "completed" })),
    });

    // Every required lane completed, the adversarial round skipped. The verdict still holds, and
    // the skipped lane is still named — so the relaxation does not hide what was not done.
    const advisorySkipped = evaluateFinanceCommitteeCoverage(
      planOf([
        "evidence_integrity",
        "financial_extraction",
        "portfolio_exposure",
        "risk_check",
        "research_draft",
        "final_precheck",
      ]) as never,
    );
    expect(advisorySkipped.equivalenceStatus).toBe("committee_candidate");
    expect(advisorySkipped.missingLanes).toEqual(["adversarial_challenge"]);
    expect(advisorySkipped.missingRequiredLanes).toEqual([]);

    // A missing *required* lane still withholds it, so this is a narrowing of what is demanded
    // rather than a blanket opening of the gate.
    const requiredSkipped = evaluateFinanceCommitteeCoverage(
      planOf(["evidence_integrity", "research_draft"]) as never,
    );
    expect(requiredSkipped.equivalenceStatus).toBe("not_ready");
    expect(requiredSkipped.missingRequiredLanes).toContain("risk_check");
    expect(requiredSkipped.missingLanes).toContain("adversarial_challenge");
  });

  it("routes the production committee owner through an injected role policy", async () => {
    const adapter: LogicalAgentModelAdapter = {
      id: "committee-test-adapter",
      provider: "local-fixture",
      modelId: "committee-fixture-v1",
      mode: "deterministic",
      capabilities: ["json"],
      requiredTools: [],
      requiredSideEffects: ["local_compute"],
      invoke: async ({ payload }) => payload,
    };
    const result = await runFinanceCommittee({
      input,
      modelRouting: {
        revision: "committee-test-v1",
        adapters: [adapter],
        defaultPolicy: {
          primary: adapter.id,
          requiredCapabilities: ["json"],
          maxInputBytes: 64_000,
          timeoutMs: 1_000,
        },
      },
      executor: async ({ modelSlot, signal, task }) => ({
        output: await modelSlot.invoke({ taskId: task.id }, signal),
        sideEffects: [],
      }),
      runId: "finance-committee-routed",
    });

    expect(result.execution.status).toBe("completed");
    expect(result.execution.tasks).toHaveLength(2);
    expect(
      result.execution.tasks.every(
        (task) =>
          task.modelCalls?.length === 1 &&
          task.modelCalls[0]?.adapterId === adapter.id &&
          task.modelCalls[0]?.evidence === "not-observed",
      ),
    ).toBe(true);
  });

  it("has no purpose knob: the two-lane producer is the only plan", async () => {
    // Subtraction 2026-11-08: `purpose` had exactly one legal value and used to default to
    // the ten-stage `full_review` plan, so a forgotten argument could spend the whole model
    // budget on a review nobody read. The parameter is gone from the type entirely; this
    // pins the only remaining plan.
    const result = await runFinanceCommittee({
      input,
      executor: ({ task }) => ({ output: task.agentId, sideEffects: [] }),
    });
    expect(result.purpose).toBe("producer_preparation");
    expect(result.execution.tasks).toHaveLength(2);
    expect(result.execution.tasks.map((task) => task.agentId)).toEqual([
      "data_cleaning",
      "research_draft",
    ]);
  });
});
