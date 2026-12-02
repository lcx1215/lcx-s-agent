import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Value } from "@sinclair/typebox/value";
import { afterEach, expect, it, vi } from "vitest";
import { runFinanceResearchRun } from "../finance-research-runner.js";
import { createFinanceResearchRunTool } from "./finance-research-run-tool.js";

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
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true });
  }
});

class ReachedModuleExecutor extends Error {}

it("carries a quant_lab action from the real tool entry through the runner to the module executor", async () => {
  // The missing end-to-end link: tool.execute (the schema the model's args pass) -> real runner
  // (buildPlan/parse) -> moduleExecutor. A hand-built plan proves only the second half; a mock
  // that stops at executeResearch proves only the first half. This walks the whole path with a
  // local fixture model (provider.invalid, no network/credits) and asserts the action survives.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lcx-action-e2e-"));
  roots.push(root);

  const moduleIdsWithAction: Array<Array<{ action?: string }>> = [];
  const moduleExecutor = vi.fn(
    async (params: { plan: { composition: { nodes: Array<{ action?: string }> } } }) => {
      moduleIdsWithAction.push(params.plan.composition.nodes);
      throw new ReachedModuleExecutor("stop after verifying the action reached the executor");
    },
  );
  const executeResearch = vi.fn((opts: Parameters<typeof runFinanceResearchRun>[0]) =>
    runFinanceResearchRun({ ...opts, moduleExecutor: moduleExecutor as never }),
  );
  const tool = createFinanceResearchRunTool({
    workspaceDir: root,
    executeResearch,
    config: fixtureConfig as never,
  });

  const args = {
    ask: "SPY return normality",
    asOf: "2026-09-11T00:00:00.000Z",
    live: true,
    executeModules: true,
    moduleSelection: {
      moduleIds: ["quant_math"],
      rationale: "check return normality",
      composition: {
        nodes: [{ id: "math", moduleId: "quant_math", dependsOn: [], action: "jarque_bera" }],
        maxReplans: 0,
      },
    },
  };
  // The real entry point is the tool host's schema check (tool.execute itself does not validate).
  // Without this line the test would start one layer too late — exactly the trap the
  // "real tool entry" claim fell into before.
  expect(Value.Check(tool.parameters, args)).toBe(true);

  await expect(tool.execute("action-e2e", args as never)).rejects.toThrow(ReachedModuleExecutor);

  expect(moduleExecutor).toHaveBeenCalledOnce();
  const mathNode = moduleIdsWithAction[0].find((node) => node.action !== undefined);
  expect(mathNode?.action).toBe("jarque_bera");
});
