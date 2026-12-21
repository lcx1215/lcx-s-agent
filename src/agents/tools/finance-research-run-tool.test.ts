import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeOriginalCaseflow } from "../../../test/fixtures/lcx-waterflow-caseflow-probe.js";
import {
  registerAgentRunContext,
  clearAgentRunContext,
  resetAgentRunContextForTest,
} from "../../infra/agent-events.js";
import * as authProfiles from "../auth-profiles.js";
import { buildFinanceHistoricalResearchFeedback } from "../finance-research-evidence.js";
import { runFinanceResearchRun } from "../finance-research-runner.js";
import { createFinanceResearchRunTool } from "./finance-research-run-tool.js";

const roots: string[] = [];
const input = { ask: "比较股票与国债的风险，列出缺失证据", asOf: "2026-09-11T00:00:00.000Z" };
const fixtureConfig = {
  agents: { defaults: { model: { primary: "provider/current" } } },
  models: {
    providers: {
      provider: {
        baseUrl: "https://provider.invalid",
        api: "openai-completions" as const,
        models: [
          {
            id: "current",
            name: "current",
            reasoning: false,
            input: ["text" as const],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 32000,
            maxTokens: 8192,
          },
        ],
      },
    },
  },
};
async function workspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lcx-research-tool-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetAgentRunContextForTest();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("platform-independent finance workflow tool", () => {
  it("returns original bounded Quality feedback and supports a diagnostic-dependent stop", async () => {
    const root = await workspace();
    const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("Network forbidden in private Quality feedback sample");
    });
    let native: Awaited<ReturnType<typeof probeOriginalCaseflow>> | undefined;
    const executeResearch = vi.fn<typeof runFinanceResearchRun>(async () => {
      if (native) {
        throw new Error("Another research call is not justified by a Quality contradiction");
      }
      native = await probeOriginalCaseflow({
        directory: root,
        caseId: "tool-quality-gap",
        fault: "quality_failure",
      });
      return native.receipt;
    });
    const hostRunId = "private-registered-finance-run";
    const hostSessionKey = "agent:private:finance-custody";
    registerAgentRunContext(hostRunId, { sessionKey: hostSessionKey });
    const tool = createFinanceResearchRunTool({
      workspaceDir: root,
      config: {},
      executeResearch,
      agentRunId: hostRunId,
      agentSessionKey: hostSessionKey,
    });
    const args = {
      ask: "Review supplied BTC evidence and retain uncertainty.",
      asOf: "2026-07-01T12:00:00.000Z",
      // Untrusted model extras must never become the host's custody identity.
      agentRunId: "forged-model-run",
      agentSessionKey: "agent:foreign:session",
      toolInvocation: { status: "observed", caller: { runId: "forged-model-run" } },
    };
    const first = await tool.execute("review-gap-first", args);
    if (!native) {
      throw new Error("original private Quality owner was not called");
    }
    const details = first.details as {
      receiptPath: string;
      receiptSha256: string;
      reviewFeedback: ReturnType<typeof buildFinanceHistoricalResearchFeedback>;
      artifact?: unknown;
      toolInvocation: {
        status: string;
        caller: { runId: string; sessionKey: string; toolCallId: string };
        native: { batchCorrelationId?: string; qualityRunId?: string };
        payloadSha256: string;
      };
    };
    const bytes = await fs.readFile(details.receiptPath);
    const receiptSha256 = createHash("sha256").update(bytes).digest("hex");
    expect(receiptSha256).toBe(details.receiptSha256);
    const written = JSON.parse(bytes.toString("utf8"));
    const { toolInvocation, ...writtenPayload } = written;
    expect(writtenPayload).toEqual(native.receipt);
    expect(toolInvocation).toEqual(details.toolInvocation);
    expect(toolInvocation).toMatchObject({
      status: "observed",
      caller: { runId: hostRunId, sessionKey: hostSessionKey, toolCallId: "review-gap-first" },
      native: {
        batchCorrelationId: native.receipt.batch?.correlationId,
        qualityRunId: native.receipt.quality?.runId,
      },
    });
    expect(toolInvocation.native.batchCorrelationId).not.toBe(hostRunId);
    expect(toolInvocation.native.qualityRunId).not.toBe(hostRunId);
    expect(toolInvocation.payloadSha256).toBe(
      createHash("sha256")
        .update(JSON.stringify(writtenPayload, null, 2) + "\n")
        .digest("hex"),
    );
    expect(details.artifact).toBeUndefined();
    const feedback = details.reviewFeedback;
    const retained = process.env.LCX_FINANCE_TOOL_FEEDBACK_PROOF_DIR;
    if (retained) {
      await fs.mkdir(retained, { recursive: true });
      await fs.writeFile(path.join(retained, "quality-source-receipt.json"), bytes);
      await fs.writeFile(
        path.join(retained, "native-tool-feedback-before-next.json"),
        JSON.stringify({ firstResult: first, qualityRequests: native.qualityRequests }, null, 2) +
          "\n",
      );
    }
    expect(feedback).toMatchObject({
      status: "present",
      sourceRef: details.receiptPath,
      sourceSha256: receiptSha256,
      failedGates: expect.arrayContaining([expect.objectContaining({ id: "quality" })]),
    });
    expect(Buffer.byteLength(JSON.stringify(feedback))).toBeLessThanOrEqual(2048);
    const gaps = feedback.qualityFeedback as string[];
    const concrete = gaps.find((gap) => gap.includes("offline_quality_contradiction"));
    expect(concrete).toBeDefined();
    const refs = feedback.qualityFeedbackRefs as { pointer: string; truncated: boolean }[];
    const stored = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    for (const [index, ref] of refs.entries()) {
      const original = ref.pointer
        .split("/")
        .slice(1)
        .reduce<unknown>((value, key) => (value as Record<string, unknown>)[key], stored);
      expect(typeof original).toBe("string");
      if (!ref.truncated) {
        expect(gaps[index]).toBe(original);
      }
    }
    const originalFeedback = native.receipt.quality?.attempts.at(-1)?.feedback ?? [];
    expect(gaps.length + Number(feedback.omittedQualityFeedback)).toBe(originalFeedback.length);
    expect(Number(feedback.omittedQualityFeedback)).toBeGreaterThan(0);
    const text = first.content.find((block) => block.type === "text");
    if (!text || text.type !== "text") {
      throw new Error("actual tool-return JSON text missing");
    }
    const returned = JSON.parse(text.text) as typeof details;
    expect(returned.reviewFeedback).toEqual(feedback);
    expect(text.text.indexOf('"reviewFeedback"')).toBeLessThan(
      text.text.indexOf('"moduleCatalog"'),
    );
    // Consume the native critical finding; repeated closure bookkeeping may be truncated.
    const nextDecision = {
      action: concrete ? "stop" : "diagnostic_unobserved",
      reason: concrete,
      requiredRepair: "Resolve the original Quality contradiction before adoption.",
      sourceSha256: returned.reviewFeedback.sourceSha256,
    };
    expect(nextDecision.action).toBe("stop");
    expect(nextDecision.reason).toBe(
      "offline_quality_contradiction: supplied evidence does not justify the draft",
    );
    expect(nextDecision.sourceSha256).toBe(receiptSha256);
    expect(executeResearch).toHaveBeenCalledTimes(1);
    expect(network).not.toHaveBeenCalled();
    if (retained) {
      await fs.mkdir(retained, { recursive: true });
      await fs.writeFile(path.join(retained, "quality-source-receipt.json"), bytes);
      await fs.writeFile(
        path.join(retained, "native-tool-feedback.json"),
        JSON.stringify(
          {
            boundary: "offline_original_quality_io_and_scripted_stop_not_natural_model_adoption",
            args,
            firstResult: first,
            sourceSha256: receiptSha256,
            qualityRequests: native.qualityRequests,
            nextDecision,
            researchCalls: executeResearch.mock.calls.length,
            networkCalls: network.mock.calls.length,
          },
          null,
          2,
        ) + "\n",
      );
    }
  });

  it("uses the canonical workflow in planning mode and saves a local receipt", async () => {
    const executeResearch = vi.fn<typeof runFinanceResearchRun>(async () =>
      runFinanceResearchRun({ input }),
    );
    const tool = createFinanceResearchRunTool({ workspaceDir: await workspace(), executeResearch });
    const result = await tool.execute("platform-a:message-1", input);
    expect(executeResearch.mock.calls[0]?.[0].liveFetch).toBe(false);
    const details = result.details as {
      status: string;
      receiptPath: string;
      externalChannelApplied: boolean;
      toolInvocation: { status: string; reason: string };
    };
    expect(details.status).toBe("planned");
    expect(details.externalChannelApplied).toBe(false);
    expect(JSON.parse(await fs.readFile(details.receiptPath, "utf8")).status).toBe("planned");
    expect(details.toolInvocation).toMatchObject({
      status: "not_observed",
      reason: "host_identity_missing_or_invalid",
    });
    expect(
      JSON.parse(await fs.readFile(details.receiptPath, "utf8")).toolInvocation,
    ).toBeUndefined();
  });

  it.each(["changes", "disappears"] as const)(
    "does not persist host custody when the host context %s during the original await",
    async (change) => {
      const root = await workspace();
      const hostRunId = `private-await-${change}`;
      const hostSessionKey = "agent:private:await-custody";
      registerAgentRunContext(hostRunId, { sessionKey: hostSessionKey });
      const executeResearch = vi.fn<typeof runFinanceResearchRun>(async (options) => {
        await Promise.resolve();
        if (change === "changes") {
          registerAgentRunContext(hostRunId, { sessionKey: "agent:foreign:changed" });
        } else {
          clearAgentRunContext(hostRunId);
        }
        return runFinanceResearchRun(options);
      });
      const tool = createFinanceResearchRunTool({
        workspaceDir: root,
        config: {},
        executeResearch,
        agentRunId: hostRunId,
        agentSessionKey: hostSessionKey,
      });
      const result = await tool.execute(`context-${change}`, input);
      const details = result.details as {
        receiptPath: string;
        toolInvocation: { status: string; reason: string };
      };
      expect(executeResearch).toHaveBeenCalledOnce();
      expect(details.toolInvocation).toMatchObject({
        status: "not_observed",
        reason: change === "changes" ? "host_context_session_changed" : "host_context_disappeared",
      });
      const receipt = JSON.parse(await fs.readFile(details.receiptPath, "utf8"));
      expect(receipt.status).toBe("planned");
      expect(receipt.toolInvocation).toBeUndefined();
    },
  );

  it("forwards explicit live budgets and the host configuration without choosing a platform model", async () => {
    const executeResearch = vi.fn<typeof runFinanceResearchRun>(async () =>
      runFinanceResearchRun({ input }),
    );
    const tool = createFinanceResearchRunTool({
      workspaceDir: await workspace(),
      config: fixtureConfig,
      executeResearch,
    });
    await tool.execute("platform-b:message-2", {
      ...input,
      live: true,
      maxModelCalls: 7,
      maxApiCalls: 9,
    });
    const [request] = executeResearch.mock.calls[0];
    expect(request.liveFetch).toBe(true);
    expect(request.allowProviderCalls).toBe(true);
    expect(request.batchOptions?.maxApiCalls).toBe(9);
    expect(request.modelRouting?.adapters.some((adapter) => adapter.modelId === "current")).toBe(
      true,
    );
    expect(request.modelRouting).toBe(request.qualityModelRouting);
  });

  it.each([true, false])(
    "uses only the trusted host agent directory (present=%s) for research authentication",
    async (hasHostDirectory) => {
      const root = await workspace();
      const agentDir = path.join(root, "named-agent");
      const store = {
        version: 1,
        profiles: {
          "provider:named": {
            type: "api_key" as const,
            provider: "provider",
            key: "named-fixture-key",
          },
        },
      };
      const before = JSON.stringify(store);
      const loader = vi
        .spyOn(authProfiles, "loadAuthProfileStoreForSecretsRuntime")
        .mockImplementation((directory) =>
          directory === agentDir ? store : { version: 1, profiles: {} },
        );
      const http = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response("", { status: 401 }));
      const executeResearch = vi.fn<typeof runFinanceResearchRun>(async (request) => {
        const adapter = request.modelRouting?.adapters.find((entry) => entry.modelId === "current");
        if (!adapter) {
          throw new Error("configured research adapter missing");
        }
        await expect(
          adapter.invoke(
            {
              callId: "named-auth",
              correlationId: "named-auth-run",
              taskId: "draft",
              role: "research_draft",
              attempt: 1,
              provider: "provider",
              modelId: "current",
              payload: {
                schemaVersion: 1,
                runId: "named-auth-run",
                attempt: 1,
                stage: "draft",
                agentId: "research_draft",
                task: "Compare supplied evidence",
                evidence: [],
                sharedContext: {},
                dependencyOutputs: {},
                repairFeedback: [],
                instructions: "Retain gaps",
              },
            },
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({ code: "provider_auth" });
        return runFinanceResearchRun({ input });
      });
      // Parameters from the model must not select an auth directory.
      const tool = createFinanceResearchRunTool({
        workspaceDir: root,
        config: fixtureConfig,
        agentDir: hasHostDirectory ? agentDir : undefined,
        executeResearch,
      });
      await tool.execute("named-auth-tool", { ...input, live: true, agentDir });
      expect(loader).toHaveBeenCalledExactlyOnceWith(hasHostDirectory ? agentDir : undefined);
      if (hasHostDirectory) {
        expect(http).toHaveBeenCalledOnce();
        const init = http.mock.calls[0]?.[1];
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer named-fixture-key");
      } else {
        expect(http).not.toHaveBeenCalled();
      }
      expect(JSON.stringify(store)).toBe(before);
    },
  );

  it("requires live evidence before dispatching module tools", async () => {
    const executeResearch = vi.fn<typeof runFinanceResearchRun>(async () =>
      runFinanceResearchRun({ input }),
    );
    const tool = createFinanceResearchRunTool({
      workspaceDir: await workspace(),
      executeResearch,
    });
    await expect(
      tool.execute("modules-without-live", { ...input, executeModules: true }),
    ).rejects.toThrow("executeModules requires live=true");
    expect(executeResearch).not.toHaveBeenCalled();
  });

  it("accepts validated explicit targets for caller-specific instruments", async () => {
    const executeResearch = vi.fn<typeof runFinanceResearchRun>(async () =>
      runFinanceResearchRun({ input }),
    );
    const tool = createFinanceResearchRunTool({
      workspaceDir: await workspace(),
      executeResearch,
    });
    const targets = [
      {
        id: "us-equity-aapl",
        instrument: "AAPL",
        assetClass: "us_equity",
        realtime: { requireOfficialReference: false },
        collections: [{ collection: "eod_history", freshnessMaxMinutes: 60 * 24 }],
      },
    ] as const;
    await tool.execute("explicit-target", { ...input, targets });
    expect(executeResearch.mock.calls[0]?.[0].input.targets).toEqual(targets);
  });

  it("forwards an explicit decision mode and rejects one outside the declared vocabulary", async () => {
    const executeResearch = vi.fn<typeof runFinanceResearchRun>(async () =>
      runFinanceResearchRun({ input }),
    );
    const tool = createFinanceResearchRunTool({
      workspaceDir: await workspace(),
      executeResearch,
    });
    await tool.execute("mode-candidate", { ...input, decisionMode: "strategy_candidate" });
    expect(executeResearch.mock.calls[0]?.[0].input.decisionMode).toBe("strategy_candidate");
    // Omitted stays omitted: the runner keeps `research_only` as its own default.
    await tool.execute("mode-default", input);
    expect(executeResearch.mock.calls[1]?.[0].input.decisionMode).toBeUndefined();
    // A genuinely unknown mode is rejected before dispatch.
    await expect(
      tool.execute("mode-invalid", { ...input, decisionMode: "unrestricted_execution" }),
    ).rejects.toThrow("decisionMode must be one of");
    expect(executeResearch).toHaveBeenCalledTimes(2);
  });

  it("accepts the declared live mode without granting execution authority", async () => {
    const executeResearch = vi.fn<typeof runFinanceResearchRun>(runFinanceResearchRun);
    const tool = createFinanceResearchRunTool({ workspaceDir: await workspace(), executeResearch });
    const result = await tool.execute("mode-live", { ...input, decisionMode: "live_execution" });
    expect(executeResearch).toHaveBeenCalledTimes(1);
    expect(executeResearch.mock.calls[0]?.[0]).toMatchObject({
      input: { decisionMode: "live_execution" },
      liveFetch: false,
      allowProviderCalls: false,
    });
    const details = result.details as { receiptPath: string; externalChannelApplied: boolean };
    const receipt = JSON.parse(await fs.readFile(details.receiptPath, "utf8"));
    expect(receipt.status).toBe("planned");
    expect(receipt.plan.decisionMode).toBe("live_execution");
    expect(receipt.plan.boundaries).toContain("no_execution_authority");
    expect(receipt.notTouched).toContain("trading_execution");
    expect(details.externalChannelApplied).toBe(false);
  });

  it("stops before execution when the platform cancels and rejects invalid budgets", async () => {
    const executeResearch = vi.fn<typeof runFinanceResearchRun>(async () =>
      runFinanceResearchRun({ input }),
    );
    const tool = createFinanceResearchRunTool({ workspaceDir: await workspace(), executeResearch });
    const controller = new AbortController();
    controller.abort(new Error("platform cancelled"));
    await expect(tool.execute("cancelled", input, controller.signal)).rejects.toThrow(
      "platform cancelled",
    );
    await expect(tool.execute("bad", { ...input, maxModelCalls: 0 })).rejects.toThrow(
      "maxModelCalls",
    );
    expect(executeResearch).not.toHaveBeenCalled();
  });

  it("propagates its total deadline to a running workflow", async () => {
    // Real timers: the abort handler writes its receipt via fs I/O, which does not
    // settle under vi.useFakeTimers() (advanceTimers flushes timers/microtasks, not
    // libuv work). With fake timers the deadline fires but the receipt never lands,
    // producing a false failure. The product path is fine (verified with real timers).
    vi.useRealTimers();
    const executeResearch = vi.fn<typeof runFinanceResearchRun>(
      async (context) =>
        new Promise((_resolve, reject) => {
          context?.signal?.addEventListener("abort", () => reject(context.signal?.reason), {
            once: true,
          });
        }),
    );
    const root = await workspace();
    const tool = createFinanceResearchRunTool({ workspaceDir: root, executeResearch });
    const execution = tool.execute("timeout", { ...input, timeoutMs: 1_000 });
    const rejection = expect(execution).rejects.toThrow("deadline exceeded");
    await rejection;
    // Give the abort-triggered fs.mkdir + writeFile one tick to settle.
    await new Promise((r) => setTimeout(r, 100));
    const files = await fs.readdir(path.join(root, "state", "finance-research-runs"));
    expect(files).toHaveLength(1);
    expect(
      JSON.parse(
        await fs.readFile(path.join(root, "state", "finance-research-runs", files[0]), "utf8"),
      ),
    ).toMatchObject({ status: "cancelled", reason: "total_deadline_exceeded" });
  });
});

it("returns a usable catalog and accepted plan so a caller can revise its composition", async () => {
  const root = await workspace();
  const executeResearch = vi.fn<typeof runFinanceResearchRun>(runFinanceResearchRun);
  const tool = createFinanceResearchRunTool({ workspaceDir: root, executeResearch });
  const initial = await tool.execute("module-discovery", input);
  const first = initial.details as {
    moduleCatalog: { id: string }[];
    orchestration: { selectionTrace: { selectionSource: string } };
    composition: { replanStatus: string; nextAction: string };
    moduleToolsDispatched: boolean;
  };
  expect(first.moduleCatalog.map((module) => module.id)).toContain("technical_timing");
  expect(first.orchestration.selectionTrace.selectionSource).toBe("rules");
  expect(first.composition).toMatchObject({
    replanStatus: "not_requested",
    nextAction: "none",
  });
  const selection = {
    moduleIds: ["technical_timing", "credit_liquidity"],
    rationale: "Examine a different mechanism after reviewing the initial plan.",
  };
  const revised = await tool.execute("module-revision", { ...input, moduleSelection: selection });
  const details = revised.details as {
    receiptPath: string;
    moduleToolsDispatched: boolean;
    orchestration: { primaryModules: string[]; selectionTrace: { selectionSource: string } };
  };
  expect(details.orchestration.primaryModules.slice(0, 2)).toEqual(selection.moduleIds);
  expect(details.orchestration.selectionTrace.selectionSource).toBe("caller_proposal");
  expect(details.moduleToolsDispatched).toBe(false);
  const saved = JSON.parse(await fs.readFile(details.receiptPath, "utf8"));
  expect(saved.plan.orchestration).toEqual(details.orchestration);
  expect(executeResearch.mock.calls[1][0]).toMatchObject({
    input: { moduleSelection: selection },
    liveFetch: false,
    allowProviderCalls: false,
  });
});

it("carries a quant_math action from the tool entry point all the way into the plan", async () => {
  // End-to-end from the REAL tool entry (the schema the model's args must pass), not a hand-built
  // plan. Before the entry schema declared `action`, additionalProperties:false rejected it and a
  // model-chosen inferential computation could never reach the module loop.
  const root = await workspace();
  const executeResearch = vi.fn<typeof runFinanceResearchRun>(runFinanceResearchRun);
  const tool = createFinanceResearchRunTool({ workspaceDir: root, executeResearch });
  const moduleSelection = {
    moduleIds: ["quant_math"],
    rationale: "check return normality",
    composition: {
      nodes: [{ id: "math", moduleId: "quant_math", dependsOn: [], action: "jarque_bera" }],
      maxReplans: 0,
    },
  };
  const result = await tool.execute("quant-action-entry", { ...input, moduleSelection });
  const details = result.details as {
    orchestration: { composition: { nodes: Array<{ moduleId: string; action?: string }> } };
  };
  expect(
    details.orchestration.composition.nodes.find((n) => n.moduleId === "quant_math")?.action,
  ).toBe("jarque_bera");
  expect(executeResearch.mock.calls[0][0]).toMatchObject({
    input: { moduleSelection },
  });
});

it("rejects an unknown module or gate override before workflow dispatch", async () => {
  const executeResearch = vi.fn<typeof runFinanceResearchRun>();
  const tool = createFinanceResearchRunTool({ workspaceDir: await workspace(), executeResearch });
  for (const moduleSelection of [
    { moduleIds: ["unregistered"], rationale: "invented tool" },
    { moduleIds: ["technical_timing"], rationale: "skip", noExecutionAuthority: false },
  ]) {
    await expect(tool.execute("invalid-proposal", { ...input, moduleSelection })).rejects.toThrow(
      "moduleSelection",
    );
  }
  expect(executeResearch).not.toHaveBeenCalled();
});

it("returns real source-failure feedback and targets for another decision without bypassing the gate", async () => {
  const executeResearch: typeof runFinanceResearchRun = async (request) =>
    runFinanceResearchRun({
      ...request,
      batchOptions: { ...request.batchOptions, realtimeAdapters: [], collectionAdapters: [] },
    });
  const tool = createFinanceResearchRunTool({
    workspaceDir: await workspace(),
    config: fixtureConfig,
    executeResearch,
  });
  const targets = [{ id: "spy", instrument: "SPY", assetClass: "us_equity" }];
  const result = await tool.execute("source-feedback", {
    ...input,
    live: true,
    targets,
    moduleSelection: {
      moduleIds: ["credit_liquidity"],
      rationale: "Check a different mechanism but preserve source requirements.",
    },
  });
  const details = result.details as {
    status: string;
    answerDecision: string;
    plannedTargets: unknown;
    gates: { id: string; passed: boolean }[];
    sourceRecovery: { entries: unknown[]; executionAuthority: string };
    moduleToolsDispatched: boolean;
  };
  expect(details.status).toBe("blocked");
  expect(details.answerDecision).toBe("return_failed_reason");
  expect(details.plannedTargets).toEqual(targets);
  expect(details.gates.find((gate) => gate.id === "source")?.passed).toBe(false);
  expect(details.sourceRecovery.entries.length).toBeGreaterThan(0);
  expect(details.sourceRecovery.executionAuthority).toBe("none");
  expect(details.moduleToolsDispatched).toBe(false);
});

it("records the underlying exception in a failed receipt instead of only workflow_failed", async () => {
  const root = await workspace();
  const executeResearch = vi.fn<typeof runFinanceResearchRun>(async () => {
    throw new Error("MODEL_AUTH_INSUFFICIENT_BALANCE: credit balance -0.67");
  });
  const tool = createFinanceResearchRunTool({
    workspaceDir: root,
    config: fixtureConfig,
    executeResearch,
  });
  await expect(tool.execute("failure-cause", input)).rejects.toThrow(
    "MODEL_AUTH_INSUFFICIENT_BALANCE",
  );
  // The catch writes the receipt before rethrowing; find it in the workspace.
  const dir = path.join(root, "state", "finance-research-runs");
  const files = await fs.readdir(dir, { recursive: true }).catch(() => [] as string[]);
  const receiptFiles = files.filter((f) => String(f).endsWith(".json"));
  expect(receiptFiles.length).toBeGreaterThan(0);
  const receipt = JSON.parse(await fs.readFile(path.join(dir, receiptFiles[0]), "utf8"));
  expect(receipt).toMatchObject({ status: "failed", reason: "workflow_failed" });
  expect(receipt.error).toContain("MODEL_AUTH_INSUFFICIENT_BALANCE");
});
import { createHash } from "node:crypto";

it("passes an explicit asOfMode through to the research input", async () => {
  const executeResearch = vi.fn<typeof runFinanceResearchRun>(async () =>
    runFinanceResearchRun({ input }),
  );
  const tool = createFinanceResearchRunTool({ workspaceDir: await workspace(), executeResearch });
  await tool.execute("platform-a:message-asofmode", {
    ...input,
    asOfMode: "live_now",
  });
  expect(executeResearch.mock.calls[0]?.[0].input.asOfMode).toBe("live_now");
});
