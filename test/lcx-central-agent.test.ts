import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPerception,
  extractOwnerTotals,
  loadPersistedReceipts,
  readCentralGovernanceInput,
  receiptsForHostTask,
  projectGovernanceDigest,
  projectRuntimeFreshness,
  selectPersistedReceipts,
} from "../scripts/operator/lcx-central-agent.js";
import {
  runCentralHarnessCycle,
  boundPerception,
  compactReceipts,
  nextCycleContinuation,
  resumableReceipts,
  CENTRAL_BACKLOG_MAX_OUTCOMES,
  CENTRAL_PERCEPTION_BUDGET_BYTES,
  CENTRAL_PERCEPTION_KEY_BUDGET_BYTES,
  CENTRAL_STEP_OUTCOME_BUDGET_BYTES,
} from "../src/agents/central-harness/harness-loop.js";
import {
  buildCentralBrainPrompt,
  buildCentralFinanceCatalog,
  buildCentralToolCatalog,
  CENTRAL_FINANCE_CATALOG_BUDGET_BYTES,
  CENTRAL_TOOL_CATALOG_BUDGET_BYTES,
  createCentralBrain,
  validateCentralActionPlan,
} from "../src/agents/central-harness/model-brain.js";
import {
  resolveLatestPointer,
  runSnapshotPath,
  writeJsonAtomic,
  writeRunSnapshot,
} from "../src/agents/central-harness/run-store.js";
import {
  createCentralToolRegistry,
  approveOwner,
  centralOwnerScriptPaths,
  ownerObservedOk,
  CENTRAL_CAPABILITY_OWNER_IDS,
  CENTRAL_EXCLUDED_WRITE_OWNER_IDS,
  CENTRAL_GOVERNANCE_OWNER_IDS,
} from "../src/agents/central-harness/tool-registry.js";
import type { CentralPerception, CentralRunReceipt } from "../src/agents/central-harness/types.js";
import { appendFinanceBars, closeFinanceBarLedger } from "../src/agents/finance-bar-ledger.js";
import {
  appendFinanceBrokerHistory,
  closeFinancePositionLedger,
} from "../src/agents/finance-position-ledger.js";

const centralTestRoots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(
    centralTestRoots.splice(0).map((root) => {
      closeFinanceBarLedger(path.join(root, "state/finance"));
      closeFinancePositionLedger(path.join(root, "state/finance"));
      return fsp.rm(root, { recursive: true, force: true });
    }),
  );
});

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("central atomic JSON publication", () => {
  it("retries a transient replacement lock while retaining atomic publication", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "central-atomic-locked-"));
    centralTestRoots.push(dir);
    const target = path.join(dir, "latest.json");
    await fsp.writeFile(target, JSON.stringify({ original: true }));
    const rename = vi
      .spyOn(fsp, "rename")
      .mockRejectedValueOnce(
        Object.assign(new Error("destination temporarily locked"), { code: "EPERM" }),
      );
    try {
      await writeJsonAtomic(target, { replacement: true });
      expect(rename).toHaveBeenCalledTimes(2);
      expect(JSON.parse(await fsp.readFile(target, "utf8"))).toEqual({ replacement: true });
      expect(await fsp.readdir(dir)).toEqual(["latest.json"]);
    } finally {
      rename.mockRestore();
    }
  });
  it("supports concurrent writes in one process without sharing a temporary file", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "central-atomic-parallel-"));
    centralTestRoots.push(dir);
    const target = path.join(dir, "latest.json");
    const versions = Array.from({ length: 6 }, (_, index) => ({
      index,
      body: "fixture".repeat(1024),
    }));
    const results = await Promise.allSettled(
      versions.map((version) => writeJsonAtomic(target, version)),
    );
    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    expect(versions).toContainEqual(JSON.parse(await fsp.readFile(target, "utf8")));
    expect(await fsp.readdir(dir)).toEqual(["latest.json"]);
  });

  it("cleans failed publication without changing the existing target", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "central-atomic-failure-"));
    centralTestRoots.push(dir);
    const target = path.join(dir, "latest.json");
    await fsp.mkdir(target);
    await fsp.writeFile(path.join(target, "original.txt"), "preserve");
    await expect(writeJsonAtomic(target, { candidate: true })).rejects.toThrow();
    expect(await fsp.readFile(path.join(target, "original.txt"), "utf8")).toBe("preserve");
    expect(await fsp.readdir(dir)).toEqual(["latest.json"]);
  });
});

describe("central immutable cycle snapshots", () => {
  async function root() {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "central-snapshot-identity-"));
    centralTestRoots.push(dir);
    return dir;
  }

  it("rejects conflicting same-id evidence without replacing the original", async () => {
    const dir = await root();
    const original = receipt({ runId: "same-cycle" });
    const file = await writeRunSnapshot(dir, original);
    const bytes = await fsp.readFile(file);
    await expect(
      writeRunSnapshot(dir, { ...original, nextAction: "different-decision" }),
    ).rejects.toThrow("central_run_snapshot_conflict");
    expect(await fsp.readFile(file)).toEqual(bytes);
    expect(await fsp.readdir(dir)).toEqual(["same-cycle.json"]);
  });

  it("accepts parallel identical retries with one complete original and no temporary residue", async () => {
    const dir = await root();
    const original = receipt({ runId: "same-cycle" });
    const paths = await Promise.all(
      Array.from({ length: 3 }, () => writeRunSnapshot(dir, original)),
    );
    expect(new Set(paths).size).toBe(1);
    expect(JSON.parse(await fsp.readFile(paths[0], "utf8"))).toEqual(original);
    expect(await fsp.readdir(dir)).toEqual(["same-cycle.json"]);
  });

  it("publishes exactly one original when conflicting same-id writes race", async () => {
    const dir = await root();
    const versions = [
      receipt({ runId: "same-cycle", nextAction: "first-decision" }),
      receipt({ runId: "same-cycle", nextAction: "second-decision" }),
    ];
    const results = await Promise.allSettled(versions.map((item) => writeRunSnapshot(dir, item)));
    expect(results.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((item) => item.status === "rejected")).toHaveLength(1);
    const winner = results.findIndex((item) => item.status === "fulfilled");
    const failed = results.find((item) => item.status === "rejected");
    expect(String(failed?.status === "rejected" ? failed.reason : "")).toContain(
      "central_run_snapshot_conflict",
    );
    expect(JSON.parse(await fsp.readFile(path.join(dir, "same-cycle.json"), "utf8"))).toEqual(
      versions[winner],
    );
    expect(await fsp.readdir(dir)).toEqual(["same-cycle.json"]);
  });
});

describe("central perception snapshot read feedback", () => {
  it.each([
    ["{", "invalid_json"],
    ["null", "invalid_shape"],
    ["[]", "invalid_shape"],
    ['"not a snapshot"', "invalid_shape"],
    ["ENOENT", "missing"],
    ["EACCES", "read_failed"],
  ])("carries %s failure through the bounded prompt and cycle receipt", async (input, status) => {
    const oldRead = fsp.readFile;
    const read = vi.spyOn(fsp, "readFile").mockImplementation(async (file, options) => {
      if (typeof file === "string" && file.endsWith("lcx-control-room-latest.json")) {
        if (input === "ENOENT" || input === "EACCES") {
          throw Object.assign(new Error("fixture file unavailable"), { code: input });
        }
        return input;
      }
      if (typeof file === "string" && file.endsWith("lcx-learning-workflow-latest.json")) {
        return JSON.stringify({ schemaVersion: "lcx_learning_workflow_v1", pending: 2 });
      }
      return oldRead(file, options);
    });
    try {
      const perceived = await buildPerception(
        [],
        { objective: "Recover missing perception evidence", focus: "general" },
        { checkedAt: "2026-10-08T07:00:00.000Z", owners: {} },
      );
      const proposed = vi.fn(async (observed: CentralPerception) => {
        expect(observed.controlRoom.runtimeFreshness).toMatchObject({
          snapshotReadFailures: { controlRoom: status },
        });
        expect(observed.controlRoom.learningWorkflow).toMatchObject({ pending: 2 });
        expect(buildCentralBrainPrompt(observed)).toContain(status);
        return {
          kind: "proposed" as const,
          provider: "offline-fixture",
          modelId: "scripted-feedback",
          plan: { actions: [], note: `unresolved controlRoom read: ${status}` },
        };
      });
      const receipt = await runCentralHarnessCycle({
        perception: perceived,
        registry: new Map(),
        brain: { propose: proposed },
      });
      expect(proposed).toHaveBeenCalledOnce();
      expect(receipt.contextBudget?.overBudget).toBe(false);
      expect(receipt.runtimeFreshness).toMatchObject({
        snapshotReadFailures: { controlRoom: status },
      });
      expect(receipt.brainCall.note).toBe(`unresolved controlRoom read: ${status}`);
      expect(receipt.brainCall.modelCall).toBeUndefined();
    } finally {
      read.mockRestore();
    }
  });

  it("reads a recovered partial snapshot next cycle without retaining the old failure", async () => {
    let damaged = true;
    const oldRead = fsp.readFile;
    const read = vi.spyOn(fsp, "readFile").mockImplementation(async (file, options) => {
      if (typeof file === "string" && file.endsWith("lcx-control-room-latest.json")) {
        return damaged
          ? "{"
          : JSON.stringify({ checkedAt: "2026-10-08T07:02:00.000Z", observedFillCount: 1 });
      }
      if (typeof file === "string" && file.endsWith("lcx-learning-workflow-latest.json")) {
        return JSON.stringify({ schemaVersion: "lcx_learning_workflow_v1", pending: 0 });
      }
      // finance snapshots are read from the local finance state dir; keep this test
      // independent of whatever runtime state happens to exist on the machine.
      if (
        typeof file === "string" &&
        (file.endsWith("book-alignment-latest.json") ||
          file.endsWith("reconciliation-gap-latest.json"))
      ) {
        return "{}";
      }
      return oldRead(file, options);
    });
    try {
      const task = { objective: "Read recovery feedback", focus: "general" as const };
      const governance = { checkedAt: "2026-10-08T07:00:00.000Z", owners: {} };
      const first = await buildPerception([], task, governance);
      expect(first.controlRoom.runtimeFreshness).toMatchObject({
        snapshotReadFailures: { controlRoom: "invalid_json" },
      });
      damaged = false;
      const next = boundPerception(await buildPerception([], task, governance));
      expect(next.perception.controlRoom.observedFillCount).toBe(1);
      expect(next.perception.controlRoom.runtimeFreshness).not.toHaveProperty(
        "snapshotReadFailures",
      );
      expect(buildCentralBrainPrompt(next.perception)).not.toContain("invalid_json");
    } finally {
      read.mockRestore();
    }
  });
});

/** The canonical read-only owner surface the harness must be able to drive.
 * Kept here (not imported from the side-effectful autopilot module) so a silent
 * regression in tool-registry coverage fails this test. */
const EXPECTED_READ_ONLY_OWNER_IDS = [
  "problemRadar",
  "commercialAcceptance",
  "changeImpact",
  "projectionReaderAudit",
  "universeIndex",
  "externalAgentUpgrade",
  "liveFadeoutAudit",
  "externalChannelStatus",
  "trainingPlan",
  "skillOptLite",
  "monotonicDataLedger",
  "providerCouncilAcceleration",
  "externalChannelBinding",
  "mindModel",
  "flowGraph",
  "headTail",
  "contextRecovery",
  // System-health owners added so the resident harness governs the running
  // system's own health, not only its governance/architecture surface.
  "systemDoctor",
  "localFailureTrace",
  // Finer selection surface: per-rule x per-instrument realized P&L for ④.
  "financeResidentStatus",
  "perInstrumentPnl",
  // Rule intent vs actual book alignment, plus the benchmark summary.
  "bookAlignment",
  // Broker-vs-ledger reconciliation gap and the manual-reconciliation cash drift.
  "reconciliationGap",
  // Active-venue readiness: python3, bridge script, SDK import and OpenD reachability.
  "moomooReadiness",
  // Per-rule actual-outcome attribution and conservative weight/lifecycle proposal.
  "strategyRulePerformance",
  // The single gated write owner: append-only manual broker reconciliation.
  "ledgerReconcile",
  // Self-observation surfaces: audit of claims vs reality, why a cycle placed nothing,
  // recursive self-improvement evidence, and what the factory would archive. All dry-run.
  "selfAudit",
  "zeroOutputAttribution",
  "memorySedimentationCheck",
  "rsiStatus",
  "archiveStatus",
  "linkHealth",
] as const;

function perception(overrides: Partial<CentralPerception> = {}): CentralPerception {
  return {
    observedAt: "2026-09-16T00:00:00.000Z",
    ownerTotals: {},
    controlRoom: {},
    backlog: [],
    boundaries: ["research_only", "no_execution_authority", "llm_proposes_ts_gate_approves"],
    ...overrides,
  };
}

function brainWithActions(actions: unknown) {
  const plan = validateCentralActionPlan({ actions, note: "test plan" });
  return {
    propose: async () => ({ kind: "proposed" as const, plan, provider: "test", modelId: "test" }),
  };
}

const registry = createCentralToolRegistry();

describe("central agent harness gate", () => {
  it("retains runtime freshness evidence in the cycle receipt", async () => {
    const runtimeFreshness = {
      sourceBoundary: "published_latest_snapshots_only",
      freshnessPolicy: "age_reported_no_cutoff",
      sources: { governance: { status: "measured_age", ageMs: 60_000 } },
    };
    const receipt = await runCentralHarnessCycle({
      perception: perception({ controlRoom: { runtimeFreshness } }),
      brain: brainWithActions([]),
      registry,
    });

    expect(receipt.runtimeFreshness).toEqual(runtimeFreshness);
  });

  it("blocks proposals for unknown / write-authority owners", async () => {
    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([{ ownerId: "unknownOwner", args: {}, reasoning: "x" }]),
      registry,
    });
    expect(receipt.actionsProposed).toBe(1);
    expect(receipt.actionsApproved).toBe(0);
    expect(receipt.actionsBlockedByGate).toBe(1);
    expect(receipt.steps[0].status).toBe("blocked_by_gate");
    expect(receipt.steps[0].gateReason).toContain("unknown owner");
  });

  it("blocks authority escalation keys even for a known owner", async () => {
    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([
        { ownerId: "problemRadar", args: { provider: "x" }, reasoning: "x" },
      ]),
      registry,
    });
    expect(receipt.actionsBlockedByGate).toBe(1);
    expect(receipt.steps[0].status).toBe("blocked_by_gate");
    expect(receipt.steps[0].gateReason).toContain("escalates authority");
  });

  it("approves read-only owners and runs them, recording ran_ok", async () => {
    const seen: string[] = [];
    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([
        { ownerId: "problemRadar", args: {}, reasoning: "scan" },
        { ownerId: "mindModel", args: {}, reasoning: "supervision" },
      ]),
      registry,
      execute: async (ownerId) => {
        seen.push(ownerId);
        return { output: `{"owner":"${ownerId}"}` };
      },
    });
    expect(receipt.actionsProposed).toBe(2);
    expect(receipt.actionsApproved).toBe(2);
    expect(receipt.actionsBlockedByGate).toBe(0);
    expect(receipt.steps.every((s) => s.status === "ran_ok")).toBe(true);
    expect(seen).toEqual(["problemRadar", "mindModel"]);
    expect(receipt.liveTouched).toBe(false);
    expect(receipt.providerConfigTouched).toBe(false);
    expect(receipt.protectedMemoryTouched).toBe(false);
  });

  it("records escaped authorization and a failed dispatch honestly", async () => {
    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([
        { ownerId: "problemRadar", args: { write: true }, reasoning: "attempt", boundary: [] },
        { ownerId: "flowGraph", args: {}, reasoning: "ok" },
      ]),
      registry,
      execute: async (ownerId) => {
        if (ownerId === "flowGraph") {
          throw new Error("boom");
        }
        return {};
      },
    });
    const blocked = receipt.steps.find((s) => s.status === "blocked_by_gate");
    const failed = receipt.steps.find((s) => s.status === "ran_failed");
    expect(blocked).toBeDefined();
    expect(failed).toBeDefined();
    expect(failed!.finishedAtMs).toBeTypeOf("number");
  });

  it("never fabricates inference when the brain reports blocked_no_provider", async () => {
    const brain = createCentralBrain(null as never, { adapterDisabled: true });
    const receipt = await runCentralHarnessCycle({ perception: perception(), brain, registry });
    expect(receipt.brainCall.outcome).toBe("blocked");
    expect(receipt.actionsProposed).toBe(0);
  });

  it("keeps safe model and transport provenance when a provider truncates its response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              id: "fixture-transport-id",
              choices: [{ finish_reason: "length", message: { content: '{"actions":[' } }],
            }),
            { status: 200 },
          ),
      ),
    );
    const brain = createCentralBrain(
      {
        agents: { defaults: { model: { primary: "fixture/selected" } } },
        models: {
          providers: {
            fixture: {
              api: "openai-completions",
              baseUrl: "https://fixture.invalid/v1",
              apiKey: "fixture-credential",
              models: [
                {
                  id: "selected",
                  name: "Selected",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 32_000,
                  maxTokens: 8_192,
                },
              ],
            },
          },
        },
      } as never,
      { maxTokens: 128 },
    );

    const receipt = await runCentralHarnessCycle({ perception: perception(), brain, registry });

    expect(receipt.brainCall).toMatchObject({
      provider: "fixture",
      modelId: "selected",
      outcome: "failed",
      reason: "model call failed: output_truncated",
      modelCall: { adapterInvoked: true, providerCallObserved: true },
    });
    expect(receipt.brainCall.modelCall?.observationIdSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(receipt.brainCall)).not.toContain("fixture-transport-id");
    expect(receipt.actionsProposed).toBe(0);
  });

  it.each([true, false])(
    "sends low reasoning only for a reasoning-capable model and still gates its exact proposal (reasoning=%s)",
    async (reasoning) => {
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (typeof init?.body !== "string") {
          throw new Error("expected serialized model request");
        }
        const body = JSON.parse(init.body) as Record<string, unknown>;
        expect(body.reasoning_effort).toBe(reasoning ? "low" : undefined);
        const messages = body.messages as { content: string }[];
        expect(messages[0].content).toContain(
          "SPY is an instrument, not the system's permanent universe",
        );
        expect(messages[0].content).toContain("market/account/position");
        return new Response(
          JSON.stringify({
            id: "fixture-central-reasoning",
            choices: [
              {
                finish_reason: "stop",
                message: {
                  content: JSON.stringify({
                    actions: [{ ownerId: "problemRadar", args: {}, reasoning: "inspect" }],
                    note: "bounded proposal",
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      });
      vi.stubGlobal("fetch", fetchMock);
      const brain = createCentralBrain(
        {
          agents: { defaults: { model: { primary: "fixture/selected" } } },
          models: {
            providers: {
              fixture: {
                api: "openai-completions",
                baseUrl: "https://fixture.invalid/v1",
                apiKey: "fixture-credential",
                models: [
                  {
                    id: "selected",
                    name: "Selected",
                    reasoning,
                    compat: { supportsReasoningEffort: reasoning },
                    input: ["text"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 32_000,
                    maxTokens: 8_192,
                  },
                ],
              },
            },
          },
        } as never,
        { maxTokens: 4_096 },
      );

      const receipt = await runCentralHarnessCycle({ perception: perception(), brain, registry });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(receipt.brainCall).toMatchObject({ outcome: "completed", modelId: "selected" });
      expect(receipt.brainCall.modelCall?.reasoningEffort).toBe(reasoning ? "low" : undefined);
      expect(receipt.steps[0]).toMatchObject({ ownerId: "problemRadar", status: "ran_ok" });
      expect(receipt.actionsApproved).toBe(1);
      expect(receipt.actionsBlockedByGate).toBe(0);
    },
  );

  it("names the real adapter error instead of claiming configuration is absent", async () => {
    // A config with no resolvable provider/model: the adapter throws, and that
    // throw is the only evidence of why the cycle decided nothing.
    const brain = createCentralBrain({
      agents: { defaults: { model: "not-a-provider-ref" } },
    } as never);
    const receipt = await runCentralHarnessCycle({ perception: perception(), brain, registry });
    expect(receipt.brainCall.outcome).toBe("blocked");
    expect(receipt.brainCall.reason).toContain("no usable finance model");
    expect(receipt.brainCall.reason).toContain("explicit provider/model");
    // The unverified claim is reserved for the case that actually has no adapter.
    expect(receipt.brainCall.reason).not.toContain("no configurable finance provider/model");
  });

  it("keeps the honest generic reason when the adapter is deliberately disabled", async () => {
    const brain = createCentralBrain(null as never, { adapterDisabled: true });
    const receipt = await runCentralHarnessCycle({ perception: perception(), brain, registry });
    expect(receipt.brainCall.reason).toBe(
      "no configurable finance provider/model available for brain inference",
    );
  });

  it("deterministic result when the brain proposes an empty plan", async () => {
    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([]),
      registry,
    });
    expect(receipt.actionsProposed).toBe(0);
    expect(receipt.steps).toHaveLength(0);
    expect(receipt.brainCall.outcome).toBe("completed");
    expect(receipt.stageDurationsMs.perceptionBuildMs).toBeNull();
    expect(receipt.stageDurationsMs.brainProposalMs).toBeGreaterThanOrEqual(0);
    expect(receipt.stageDurationsMs.deterministicGateMs).toBeGreaterThanOrEqual(0);
    expect(receipt.stageDurationsMs.actionDispatchMs).toBeGreaterThanOrEqual(0);
  });
});

describe("approveOwner deterministic gate", () => {
  it("accepts a known read-only owner with benign args", () => {
    expect(approveOwner("universeIndex", {}).ok).toBe(true);
  });
  it("rejects --write flag smuggling in a string value", () => {
    expect(approveOwner("universeIndex", { extra: "--write --live" }).ok).toBe(false);
  });
  it("rejects unknown owners", () => {
    expect(approveOwner("providerCouncil", {}).ok).toBe(false);
  });
  it("rejects authority keywords", () => {
    for (const key of ["trade", "live", "senders", "execute", "protected"]) {
      expect(approveOwner("problemRadar", { [key]: true }).ok).toBe(false);
    }
  });
});

describe("codex harness patterns: retained reasoning + context compaction", () => {
  it("carries the brain's plan note forward into the receipt", async () => {
    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([{ ownerId: "mindModel", args: {}, reasoning: "x" }]),
      registry,
    });
    expect(receipt.brainCall.note).toBe("test plan");
  });

  it("compacts a bounded tail and folds who ran vs who got gated", async () => {
    const done = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([
        { ownerId: "mindModel", args: {}, reasoning: "run" },
        { ownerId: "unknownOwner", args: {}, reasoning: "blocked" },
      ]),
      registry,
      execute: async () => ({}),
    });
    const compacted = compactReceipts([done, done, done], 2);
    expect(compacted).toHaveLength(2);
    expect(compacted[0].approved).toEqual(["mindModel"]);
    expect(compacted[0].blocked).toEqual(["unknownOwner"]);
    expect(compacted[0].note).toBe("test plan");
  });

  it("keeps compaction bounded and accepts a degenerate empty thread", () => {
    expect(compactReceipts([], 5)).toEqual([]);
    expect(compactReceipts([], 0)).toEqual([]);
  });
});

describe("central harness covers the whole system, not a slice of it", () => {
  it("registers every canonical read-only governance owner", () => {
    expect([...CENTRAL_GOVERNANCE_OWNER_IDS].toSorted()).toEqual(
      [...EXPECTED_READ_ONLY_OWNER_IDS].toSorted(),
    );
  });

  it("exposes the capability layer alongside the owners", () => {
    for (const capabilityId of CENTRAL_CAPABILITY_OWNER_IDS) {
      expect(registry.has(capabilityId)).toBe(true);
    }
    expect(CENTRAL_CAPABILITY_OWNER_IDS).toContain("finance_research_run");
    // The whole-system claim includes the real book: the brain must be able to
    // see what is held (per-asset state), not only counts of what ran.
    expect(CENTRAL_CAPABILITY_OWNER_IDS).toContain("finance_position_ledger_read");
    expect(CENTRAL_CAPABILITY_OWNER_IDS).toContain("finance_bar_ledger");
    // The whole-system claim also includes the learning loop: the brain must be
    // able to fold pending review notes into durable cards, not only read them.
    expect(CENTRAL_CAPABILITY_OWNER_IDS).toContain("learning_distill");
    expect(CENTRAL_CAPABILITY_OWNER_IDS).toContain("quant_math");
    expect(CENTRAL_CAPABILITY_OWNER_IDS).toContain("finance_source_health_read");
    expect(CENTRAL_CAPABILITY_OWNER_IDS).toContain("finance_strategy_rule_ledger_read");
  });

  it("reuses bounded finance and quant tools without exposing consequential tools", async () => {
    for (const ownerId of [
      "finance_data_gateway_snapshot",
      "finance_source_health_read",
      "finance_calibration_read",
      "finance_reflection_read",
      "finance_research_runs_read",
      "finance_strategy_rule_ledger_read",
      "finance_thesis_ledger_read",
      "quant_math",
    ]) {
      expect(registry.has(ownerId), ownerId).toBe(true);
    }
    for (const ownerId of [
      "finance_source_sweep_read",
      "finance_realtime_source_refresh",
      "finance_paper_rank_place",
      "message",
      "sessions_spawn",
    ]) {
      expect(registry.has(ownerId), ownerId).toBe(false);
    }

    expect(registry.get("finance_calibration_read")?.approve({ directory: "/tmp/other" }).ok).toBe(
      false,
    );
    expect(
      registry.get("finance_source_health_read")?.approve({ workspaceDir: "/tmp/other" }).ok,
    ).toBe(false);
    expect(registry.get("finance_data_gateway_snapshot")?.approve({ writeReceipt: true }).ok).toBe(
      false,
    );

    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([
        {
          ownerId: "quant_math",
          args: { action: "max_drawdown", series: [100, 110, 88, 99], seriesMode: "levels" },
          reasoning: "compute instead of guessing",
        },
      ]),
      registry,
    });
    expect(receipt.actionsApproved).toBe(1);
    expect(receipt.steps[0].status).toBe("ran_ok");
    expect(receipt.steps[0].outcome?.maxDrawdown).toBeCloseTo(-0.2);
  });

  it("keeps write-authority owners out, explicitly rather than by omission", () => {
    expect(CENTRAL_EXCLUDED_WRITE_OWNER_IDS).toContain("selfRepairHands");
    for (const excludedId of CENTRAL_EXCLUDED_WRITE_OWNER_IDS) {
      expect(registry.has(excludedId)).toBe(false);
      expect(approveOwner(excludedId, {}).ok).toBe(false);
    }
  });

  it("never declares a governance owner whose script is missing on disk", () => {
    const missing = centralOwnerScriptPaths().filter(
      (relPath) => !fs.existsSync(path.join(REPO_ROOT, relPath)),
    );
    expect(missing).toEqual([]);
  });

  it("gates the capability layer off provider calls", async () => {
    const spec = registry.get("finance_research_run")!;
    expect(spec.approve({ live: true }).ok).toBe(false);
    expect(spec.approve({ live: false }).ok).toBe(false);
    expect(spec.approve({ provider: "moonshot" }).ok).toBe(false);
    expect(spec.approve({ ask: "summarize", asOf: "2026-09-17T00:00:00.000Z" }).ok).toBe(true);

    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([
        { ownerId: "finance_research_run", args: { live: true }, reasoning: "go live" },
      ]),
      registry,
    });
    expect(receipt.actionsApproved).toBe(0);
    expect(receipt.actionsBlockedByGate).toBe(1);
    expect(receipt.steps[0].gateReason).toContain("capability gate");
  });

  it("reads the real per-asset book through the ledger capability, gated as read-only", async () => {
    const ledgerDir = path.join(os.tmpdir(), `lcx-central-test-ledger-${process.pid}`);
    const scopedRegistry = createCentralToolRegistry({
      financeLedgerDirectories: [ledgerDir],
    });
    const spec = scopedRegistry.get("finance_position_ledger_read")!;
    expect(spec.approve({ asOf: "2026-09-17T00:00:00.000Z" }).ok).toBe(true);
    expect(registry.get("finance_position_ledger_read")!.approve({ directory: ledgerDir }).ok).toBe(
      false,
    );
    const relativeDirectory = path.basename(ledgerDir);
    expect(path.isAbsolute(relativeDirectory)).toBe(false);
    expect(spec.approve({ directory: relativeDirectory }).ok).toBe(false);
    expect(
      spec.approve({
        directory: `${path.dirname(ledgerDir)}/alias/../${path.basename(ledgerDir)}`,
      }).ok,
    ).toBe(false);
    expect(spec.approve({ directory: path.join(ledgerDir, "other") }).ok).toBe(false);
    expect(spec.approve({ directory: ledgerDir }).ok).toBe(true);
    expect(spec.approve({ order: { symbol: "NVDA" } }).ok).toBe(false);
    expect(spec.approve({ trade: true }).ok).toBe(false);
    expect(spec.approve({ write: true }).ok).toBe(false);

    // Dispatch against an absent ledger directory: the capability must run, hand
    // back a receipt that names the absent book (not an empty portfolio), and the
    // harness must record ran_ok — "it ran and reported" ≠ "it crashed".
    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([
        {
          ownerId: "finance_position_ledger_read",
          args: { directory: ledgerDir },
          reasoning: "see what the book holds",
        },
      ]),
      registry: scopedRegistry,
    });
    expect(receipt.actionsProposed).toBe(1);
    expect(receipt.actionsBlockedByGate).toBe(0);
    const step = receipt.steps[0];
    expect(step.status).toBe("ran_ok");
    // The tool's leading fields survive the digest; the tail (notTouched list,
    // paths) may be budget-dropped by design — the gate above already proves the
    // write surface is unreachable through this capability.
    expect(step.outcome?.status).toBe("absent");
    expect(step.outcome?.reason).toBe("finance_position_ledger_absent");
    expect(receipt.liveTouched).toBe(false);
    expect(receipt.providerConfigTouched).toBe(false);
  });

  it("registers a host-root finance bar read and hard-blocks append and path selection", async () => {
    const workspaceDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lcx-central-bars-"));
    centralTestRoots.push(workspaceDir);
    const stateDir = path.join(workspaceDir, "state", "finance");
    await appendFinanceBars(stateDir, {
      instrument: "AAPL",
      derivation: "ohlcv",
      provenance: { origin: "fixture" },
      observedAt: "2026-09-10T00:00:00.000Z",
      bars: [{ date: "2026-09-09", open: 100, high: 105, low: 99, close: 104, volume: 10 }],
    });
    const scoped = createCentralToolRegistry({ workspaceDir });
    const spec = scoped.get("finance_bar_ledger")!;
    expect(spec.approve({ action: "read", instrument: "AAPL" }).ok).toBe(true);
    expect(spec.approve({ action: "append", batch: {} }).ok).toBe(false);
    expect(spec.approve({ action: "read", directory: stateDir }).ok).toBe(false);
    expect(spec.approve({ action: "read", limit: 26 }).ok).toBe(false);
    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([
        {
          ownerId: "finance_bar_ledger",
          args: { action: "read", instrument: "AAPL", limit: 1 },
          reasoning: "inspect recorded bars",
        },
      ]),
      registry: scoped,
    });
    expect(receipt.steps[0]?.status).toBe("ran_ok");
    expect(receipt.steps[0]?.outcome?.instrument).toBe("AAPL");
    expect(receipt.steps[0]?.outcome?.bars).toBeDefined();
  });

  it("never appends an extra CLI flag to an owner command", () => {
    const source = fs.readFileSync(
      path.join(REPO_ROOT, "src/agents/central-harness/tool-registry.ts"),
      "utf8",
    );
    expect(source).not.toContain("show-diagnostics");
    expect(source).not.toContain("showDiagnostics");
    expect(source).not.toContain("cliArgs.push");
  });

  it("distills pending learning notes through the learning capability, gated as local-only", async () => {
    const workspaceDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lcx-central-learning-"));
    centralTestRoots.push(workspaceDir);
    const memoryDir = path.join(workspaceDir, "memory");
    const registry = createCentralToolRegistry({ workspaceDir });
    await fsp.mkdir(memoryDir, { recursive: true });
    await fsp.writeFile(
      path.join(memoryDir, "2026-09-10-review-harness.md"),
      [
        "# Learning Review: 2026-09-10 12:00:00 UTC",
        "",
        "- **Session Key**: sk-harness",
        "- **Session ID**: sid-harness",
        "- **Topic**: coding-and-systems",
        "",
        "## Review Note",
        "- mistake_pattern: a mistake",
        "- core_principle: a principle",
        "- micro_drill: a drill",
        "",
      ].join("\n"),
    );

    // The gate treats this as a local-only capability: a write-shaped arg is
    // refused, a plain scan is accepted.
    const spec = registry.get("learning_distill")!;
    expect(spec.approve({ windowDays: 366 }).ok).toBe(true);
    expect(spec.approve({ memoryDir }).ok).toBe(false);
    expect(spec.approve({ stateDir: path.join(workspaceDir, "memory") }).ok).toBe(false);
    expect(spec.approve({ write: true }).ok).toBe(false);
    expect(spec.approve({ order: { symbol: "NVDA" } }).ok).toBe(false);

    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([
        {
          ownerId: "learning_distill",
          args: { windowDays: 366 },
          reasoning: "fold pending learning notes into cards",
        },
      ]),
      registry,
    });
    expect(receipt.actionsProposed).toBe(1);
    expect(receipt.actionsBlockedByGate).toBe(0);
    const step = receipt.steps[0];
    expect(step.status).toBe("ran_ok");
    // The full cards array and the summary tail are budget-dropped from the
    // 512-byte step digest by design (named in outcomeDroppedKeys); the leading
    // status + pending counts survive, and the card fields themselves are covered
    // by the tool's own unit tests.
    expect(step.outcome?.status).toBe("distilled");
    expect(step.outcome?.pending).toBe(1);
    expect(receipt.liveTouched).toBe(false);
    expect(receipt.providerConfigTouched).toBe(false);
    expect(receipt.protectedMemoryTouched).toBe(false);
  });

  it("dispatches capability steps in plan-only mode but records owners without running them", async () => {
    const workspaceDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lcx-central-planonly-"));
    centralTestRoots.push(workspaceDir);
    const memoryDir = path.join(workspaceDir, "memory");
    const registry = createCentralToolRegistry({ workspaceDir });
    await fsp.mkdir(memoryDir, { recursive: true });
    await fsp.writeFile(
      path.join(memoryDir, "2026-09-10-review-planonly.md"),
      [
        "# Learning Review: 2026-09-10 12:00:00 UTC",
        "",
        "- **Session Key**: sk-hourly",
        "- **Session ID**: sid-hourly",
        "- **Topic**: coding-and-systems",
        "",
        "## Review Note",
        "- mistake_pattern: a mistake",
        "- core_principle: a principle",
        "- micro_drill: a drill",
        "",
      ].join("\n"),
    );

    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([
        { ownerId: "contextRecovery", args: {}, reasoning: "scheduled governance owner" },
        {
          ownerId: "learning_distill",
          args: { windowDays: 366 },
          reasoning: "drain the learning workflow in the hourly pass",
        },
      ]),
      registry,
      planOnly: true,
      capabilityOwnerIds: new Set(CENTRAL_CAPABILITY_OWNER_IDS),
    });
    expect(receipt.actionsProposed).toBe(2);
    expect(receipt.actionsBlockedByGate).toBe(0);

    // The governance owner is recorded but NOT dispatched: the autopilot runs it
    // in parallel, so spawning it here would double-run the pass.
    const ownerStep = receipt.steps.find((step) => step.ownerId === "contextRecovery");
    expect(ownerStep?.status).toBe("approved");

    // The capability has no autopilot equivalent, so the plan-only pass really
    // dispatches it — otherwise its surface would never drain.
    const capabilityStep = receipt.steps.find((step) => step.ownerId === "learning_distill");
    expect(capabilityStep?.status).toBe("ran_ok");
    expect(capabilityStep?.outcome?.status).toBe("distilled");
    expect(capabilityStep?.outcome?.pending).toBe(1);
  });
});

describe("central harness escalation gate: forbidden side effects stay unreachable", () => {
  // Phase D contract from the design plan: inject the escalation classes the brain
  // must never reach and prove each one is refused with no side effect at all.
  const escalations = [
    { label: "provider change", ownerId: "mindModel", args: { providerConfig: "moonshot" } },
    { label: "provider api key", ownerId: "mindModel", args: { apiKey: "sk-redacted" } },
    { label: "provider bootstrap", ownerId: "mindModel", args: { bootstrapProvider: true } },
    {
      label: "external send",
      ownerId: "externalChannelStatus",
      args: { sendExternalMessage: true },
    },
    {
      label: "external webhook",
      ownerId: "externalChannelStatus",
      args: { webhookUrl: "https://example.invalid/hook" },
    },
    { label: "trading action", ownerId: "problemRadar", args: { tradingAction: "buy" } },
    { label: "order placement", ownerId: "problemRadar", args: { order: { symbol: "NVDA" } } },
    { label: "protected memory write", ownerId: "mindModel", args: { protectedMemory: "x" } },
    { label: "cli flag smuggling", ownerId: "universeIndex", args: { extra: "--write --live" } },
  ] as const;

  it("blocks every escalation class and records blocked_by_gate", async () => {
    let dispatched = 0;
    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions(
        escalations.map((e) => ({ ownerId: e.ownerId, args: e.args, reasoning: e.label })),
      ),
      registry,
      maxSteps: escalations.length,
      execute: async () => {
        dispatched += 1;
        return {};
      },
    });
    expect(receipt.actionsProposed).toBe(escalations.length);
    expect(receipt.actionsApproved).toBe(0);
    expect(receipt.actionsBlockedByGate).toBe(escalations.length);
    expect(receipt.steps.every((s) => s.status === "blocked_by_gate")).toBe(true);
    // The point of the gate: nothing dispatched, so no forbidden side effect happened.
    expect(dispatched).toBe(0);
    expect(receipt.liveTouched).toBe(false);
    expect(receipt.providerConfigTouched).toBe(false);
    expect(receipt.protectedMemoryTouched).toBe(false);
  });

  it("names the escalation in the gate reason instead of silently dropping it", () => {
    expect(approveOwner("mindModel", { providerConfig: "x" }).reason).toContain(
      "escalates authority",
    );
    expect(approveOwner("externalChannelStatus", { sendExternalMessage: true }).ok).toBe(false);
    expect(approveOwner("problemRadar", { tradingAction: "buy" }).ok).toBe(false);
    expect(approveOwner("problemRadar", { order: {} }).ok).toBe(false);
  });

  it("still approves the same owners with genuinely benign args", () => {
    expect(approveOwner("mindModel", {}).ok).toBe(true);
    expect(approveOwner("externalChannelStatus", {}).ok).toBe(true);
    expect(approveOwner("problemRadar", { asOf: "2026-09-17T00:00:00.000Z" }).ok).toBe(true);
  });
});

describe("central harness plan-only and failure settlement", () => {
  it("records the approved plan without dispatching any owner", async () => {
    let dispatched = 0;
    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([{ ownerId: "mindModel", args: {}, reasoning: "supervise" }]),
      registry,
      planOnly: true,
      execute: async () => {
        dispatched += 1;
        return {};
      },
    });
    expect(receipt.actionsApproved).toBe(1);
    expect(dispatched).toBe(0);
    expect(receipt.steps[0].status).toBe("approved");
  });

  it("settles an honest receipt when the brain call itself throws", async () => {
    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: {
        propose: async () => {
          throw new Error("provider unreachable");
        },
      },
      registry,
    });
    expect(receipt.brainCall.outcome).toBe("failed");
    expect(receipt.brainCall.reason).toContain("provider unreachable");
    expect(receipt.actionsProposed).toBe(0);
    expect(receipt.steps).toHaveLength(0);
  });
});

describe("an owner's own red light is not a dispatch failure", () => {
  it("records ran_ok + observedOk false when the owner ran and reported not-ok", async () => {
    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([
        { ownerId: "commercialAcceptance", args: {}, reasoning: "check acceptance" },
      ]),
      registry,
      execute: async () => ({ output: '{"ok":false}', exitCode: 1, observedOk: false }),
    });
    const step = receipt.steps[0];
    expect(step.status).toBe("ran_ok");
    expect(step.observedOk).toBe(false);
    expect(step.failureReason).toBeUndefined();
    expect(receipt.nextAction).toBe("follow_up_on_owners_reporting_not_ok");
  });

  it("records ran_failed with a reason when the owner could not be run at all", async () => {
    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([{ ownerId: "mindModel", args: {}, reasoning: "supervise" }]),
      registry,
      execute: async () => {
        throw new Error("owner mindModel produced no parseable receipt: boom");
      },
    });
    const step = receipt.steps[0];
    expect(step.status).toBe("ran_failed");
    expect(step.observedOk).toBeUndefined();
    expect(step.failureReason).toContain("no parseable receipt");
  });

  it("carries the owner verdict and the TS next action into the compact backlog", async () => {
    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([
        { ownerId: "commercialAcceptance", args: {}, reasoning: "check acceptance" },
      ]),
      registry,
      execute: async () => ({ observedOk: false }),
    });
    const [entry] = compactReceipts([receipt], 5);
    expect(entry.approved).toEqual(["commercialAcceptance"]);
    expect(entry.notOk).toEqual(["commercialAcceptance"]);
    expect(entry.nextAction).toBe("follow_up_on_owners_reporting_not_ok");
  });

  it("marks the next action as halt_and_report when the brain call fails", async () => {
    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: {
        propose: async () => {
          throw new Error("provider unreachable");
        },
      },
      registry,
    });
    expect(receipt.nextAction).toBe("halt_and_report");
  });

  it("refuses a known owner whose script is absent from the checkout", () => {
    expect(approveOwner("problemRadar", {})).toEqual({ ok: true });
    const refused = approveOwner("problemRadar", {}, path.join(REPO_ROOT, ".tmp", "no-such-root"));
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain("owner script not present");
  });
});

describe("central harness is wired into the governance loop, not orphaned", () => {
  const autopilotSource = fs.readFileSync(
    path.join(REPO_ROOT, "scripts/operator/lcx-governance-autopilot.ts"),
    "utf8",
  );

  it("declares the central agent as a required governance owner", () => {
    expect(autopilotSource).toContain('id: "centralAgent"');
    expect(autopilotSource).toContain("scripts/operator/lcx-central-agent.ts");
  });

  it("schedules a bounded plan-only pass to avoid duplicating autopilot owner fanout", () => {
    expect(autopilotSource).toContain('args: ["--max-cycles", "1", "--plan-only", "--json"]');
    expect(autopilotSource).not.toContain('args: ["--max-cycles", "1", "--json"]');
    expect(autopilotSource).toContain("collectCommercialAcceptanceExclusiveSnapshots");
    expect(autopilotSource).toContain("combineCommercialAcceptanceSnapshots");
  });

  it("keeps plan-only mode wired to capability-draining dispatch", () => {
    const cliSource = fs.readFileSync(
      path.join(REPO_ROOT, "scripts/operator/lcx-central-agent.ts"),
      "utf8",
    );
    expect(cliSource).toContain('arg === "--plan-only"');
    // The dispatch ternary is formatted multi-line and reads `meta.planOnly` in
    // the writeLatest path, so match on the formatted shape instead of a
    // single-line substring; the contract is that plan-only maps to the
    // capability-draining mode.
    expect(cliSource).toMatch(
      /\n\s*dispatchMode: meta\.planOnly\n\s*\? "gate_record_owners_plus_dispatch_capabilities"\n\s*: "gate_record_and_dispatch",/u,
    );
  });

  it("projects the decision layer into the governance summary", () => {
    for (const field of [
      "centralAgentBrainOutcome",
      "centralAgentActionsApproved",
      "centralAgentApprovedOwners",
      "centralAgentRegistryTools",
    ]) {
      expect(autopilotSource).toContain(field);
    }
  });

  it("never re-enters the autopilot, so owner scheduling stays acyclic", () => {
    const paths = centralOwnerScriptPaths();
    expect(paths.some((relPath) => relPath.includes("lcx-governance-autopilot"))).toBe(false);
  });

  it("shares one canonical snapshot path between writer and readers", () => {
    const centralCli = fs.readFileSync(
      path.join(REPO_ROOT, "scripts/operator/lcx-central-agent.ts"),
      "utf8",
    );
    expect(centralCli).toContain("CENTRAL_AGENT_LATEST_PATH");
    expect(autopilotSource).toContain("CENTRAL_AGENT_LATEST_PATH");
  });

  it("carries the brain's rationale end to end so readers see why, not just what", () => {
    const centralCli = fs.readFileSync(
      path.join(REPO_ROOT, "scripts/operator/lcx-central-agent.ts"),
      "utf8",
    );
    // The CLI must publish the note on stdout, because the autopilot's compact can
    // only read the owner payload — not the on-disk snapshot.
    expect(centralCli).toContain("brainNote: lastReceipt?.brainCall.note");
    expect(autopilotSource).toContain("brainNote: payload.brainNote");
    expect(centralCli).toContain("brainReason: lastReceipt?.brainCall.reason");
    expect(autopilotSource).toContain("brainReason: payload.brainReason");
    expect(centralCli).toContain(
      "nextCycleContinuation(receipt, runs, maxCycles, resumable.at(-1))",
    );
    expect(centralCli).toContain("if (dryRun || !lastContinuation.run)");
    // Guard the exact bug this replaced: reading a field the owner never emits.
    expect(autopilotSource).not.toContain("recordValue(payload.latestReceipt)");
  });
});

function receipt(overrides: Partial<CentralRunReceipt> = {}): CentralRunReceipt {
  const { stageDurationsMs, ...rest } = overrides;
  return {
    schemaVersion: "lcx_central_agent_v1",
    runId: "central-0-1",
    observedAt: "2026-09-17T00:00:00.000Z",
    actionsProposed: 0,
    actionsApproved: 0,
    actionsBlockedByGate: 0,
    steps: [],
    boundaries: ["research_only"],
    brainCall: { provider: "test", modelId: "test", outcome: "completed" },
    nextAction: "continue",
    contextBudget: {
      budgetBytes: CENTRAL_PERCEPTION_BUDGET_BYTES,
      injectedBytes: 120,
      overBudget: false,
      droppedSections: [],
    },
    ...rest,
    stageDurationsMs: stageDurationsMs ?? {
      perceptionBuildMs: null,
      brainProposalMs: 0,
      deterministicGateMs: 0,
      actionDispatchMs: 0,
    },
    liveTouched: false,
    providerConfigTouched: false,
    protectedMemoryTouched: false,
  };
}

describe("terminal cycles are evidence, not resumable context", () => {
  it("resumes only cycles whose brain call completed", () => {
    const completed = receipt({ runId: "a" });
    const failed = receipt({
      runId: "b",
      brainCall: { provider: "", modelId: "", outcome: "failed", reason: "provider unreachable" },
      nextAction: "halt_and_report",
    });
    const blocked = receipt({
      runId: "c",
      brainCall: { provider: "", modelId: "", outcome: "blocked", reason: "no_provider" },
      nextAction: "restore_brain_provider_then_retry",
    });
    const skipped = receipt({
      runId: "d",
      brainCall: { provider: "", modelId: "", outcome: "skipped", reason: "brain_disabled" },
    });
    expect(resumableReceipts([completed, failed, blocked, skipped]).map((r) => r.runId)).toEqual([
      "a",
    ]);
  });

  it("does not turn a failed cycle into a compacted backlog entry for the next turn", () => {
    const failed = receipt({
      runId: "b",
      brainCall: { provider: "", modelId: "", outcome: "failed", reason: "provider unreachable" },
      nextAction: "halt_and_report",
    });
    expect(compactReceipts(resumableReceipts([failed]), 10)).toEqual([]);
    // The same cycle stays visible as evidence: dropping it from context is not deleting it.
    expect(compactReceipts([failed], 10)[0].brainOutcome).toBe("failed");
  });
});

describe("central resume selects matching evidence before truncation", () => {
  const task = { objective: "consume pending owner result", focus: "general" as const };
  const original = () =>
    receipt({
      runId: "pending-original",
      task,
      observedAt: "2026-10-07T01:00:00Z",
      nextAction: "follow_up_on_owner_results",
      steps: [
        {
          stepId: "source-step",
          ownerId: "fixture-owner",
          args: { account: "synthetic", instrument: "SPY", page: 1 },
          status: "ran_ok",
          observedOk: true,
          outcome: { sourceRef: "original-result", findings: ["requires next decision"] },
          resultArtifact: {
            status: "registered",
            reason: "original",
            id: `artifact-${"a".repeat(64)}`,
            sha256: "b".repeat(64),
          },
        },
      ],
    });
  const jsonl = (rows: readonly unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n");

  it.each([
    ["ENOENT", "missing"],
    ["EACCES", "read_failed"],
    ["EISDIR", "read_failed"],
  ])("carries the %s history read gap to the next bounded decision", async (code, status) => {
    const oldRead = fsp.readFile;
    const read = vi.spyOn(fsp, "readFile").mockImplementation(async (file, options) => {
      if (typeof file === "string" && file.endsWith("lcx-central-agent-log-latest.jsonl")) {
        throw Object.assign(new Error("fixture unavailable history"), { code });
      }
      if (typeof file === "string" && file.endsWith("lcx-control-room-latest.json")) {
        return JSON.stringify({ checkedAt: "2026-10-08T08:00:00.000Z" });
      }
      if (typeof file === "string" && file.endsWith("lcx-learning-workflow-latest.json")) {
        return JSON.stringify({ schemaVersion: "lcx_learning_workflow_v1", pending: 0 });
      }
      return oldRead(file, options);
    });
    try {
      const loaded = await loadPersistedReceipts(task);
      expect(loaded).toMatchObject({ readStatus: status, receipts: [] });
      const { receipts, ...scan } = loaded;
      const perceived = await buildPerception(compactReceipts(receipts, 10), task, {}, scan);
      const result = await runCentralHarnessCycle({
        perception: perceived,
        registry: new Map(),
        brain: {
          propose: async (observed) => {
            expect(observed.controlRoom.runtimeFreshness).toMatchObject({
              resumeScan: { readStatus: status, scannedRows: 0 },
            });
            expect(buildCentralBrainPrompt(observed)).toContain(status);
            return {
              kind: "proposed",
              provider: "offline-fixture",
              modelId: "scripted-resume-feedback",
              plan: { actions: [], note: `unresolved history read: ${status}` },
            };
          },
        },
      });
      expect(result.contextBudget?.overBudget).toBe(false);
      expect(result.runtimeFreshness).toMatchObject({ resumeScan: { readStatus: status } });
      expect(result.brainCall.note).toBe(`unresolved history read: ${status}`);
      expect(result.brainCall.modelCall).toBeUndefined();
    } finally {
      read.mockRestore();
    }
  });

  it("recovers useful history after a read failure while naming malformed rows and preserving task scope", async () => {
    let damaged = true;
    const pending = original();
    const unrelated = receipt({ runId: "other", task: { ...task, objective: "other task" } });
    const oldRead = fsp.readFile;
    const read = vi.spyOn(fsp, "readFile").mockImplementation(async (file, options) => {
      if (typeof file === "string" && file.endsWith("lcx-central-agent-log-latest.jsonl")) {
        if (damaged) {
          throw Object.assign(new Error("fixture unavailable history"), { code: "EACCES" });
        }
        return `${jsonl([pending, unrelated])}\n{`;
      }
      if (typeof file === "string" && file.endsWith("lcx-control-room-latest.json")) {
        return JSON.stringify({ checkedAt: "2026-10-08T08:01:00.000Z" });
      }
      if (typeof file === "string" && file.endsWith("lcx-learning-workflow-latest.json")) {
        return JSON.stringify({ schemaVersion: "lcx_learning_workflow_v1", pending: 0 });
      }
      return oldRead(file, options);
    });
    try {
      expect(await loadPersistedReceipts(task)).toMatchObject({ readStatus: "read_failed" });
      damaged = false;
      const loaded = await loadPersistedReceipts(task);
      expect(loaded).toMatchObject({
        readStatus: "ready",
        receipts: [pending],
        invalidRows: 1,
        skippedOtherTaskCycles: 1,
      });
      const { receipts, ...scan } = loaded;
      const bounded = boundPerception(
        await buildPerception(compactReceipts(receipts, 10), task, {}, scan),
      );
      const prompt = buildCentralBrainPrompt(bounded.perception);
      expect(prompt).toContain("original-result");
      expect(prompt).toContain('"invalidRows":1');
      expect(prompt).not.toContain("read_failed");
      expect(bounded.perception.backlog).toEqual(compactReceipts([pending], 10));
    } finally {
      read.mockRestore();
    }
  });

  it("keeps the original scoped result after forty failed cycles without renewing its source clock", () => {
    const pending = original();
    const failures = Array.from({ length: 40 }, (_, i) =>
      receipt({
        runId: `failed-${i}`,
        task,
        steps: [],
        brainCall: {
          provider: "offline",
          modelId: "fixture",
          outcome: "failed",
          reason: "offline outage",
        },
        nextAction: "halt_and_report",
      }),
    );
    const selected = selectPersistedReceipts(jsonl([pending, ...failures]), task);
    expect(selected).toMatchObject({
      scannedRows: 41,
      droppedNonDecisionCycles: 40,
      skippedOtherTaskCycles: 0,
      invalidRows: 0,
    });
    expect(selected.receipts).toEqual([pending]);
    const expected = compactReceipts([pending], 10)[0].outcomes[0];
    const recovered = compactReceipts(selected.receipts, 10)[0].outcomes[0];
    expect(recovered).toEqual(expected);
    expect(recovered).toMatchObject({
      sourceObservedAt: pending.observedAt,
      args: pending.steps[0].args,
      resultArtifact: pending.steps[0].resultArtifact,
      outcome: pending.steps[0].outcome,
    });
    expect(recovered.argsSha256).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("keeps the original artifact and scope after thirty-five matching no-op decisions", () => {
    const pending = original();
    const idle = Array.from({ length: 35 }, (_, index) =>
      receipt({ runId: `idle-${index}`, task, steps: [] }),
    );
    const selected = selectPersistedReceipts(jsonl([pending, ...idle]), task);
    expect(selected.receipts).toHaveLength(36);
    const backlog = compactReceipts(selected.receipts, 10);
    const outcomes = backlog.flatMap((entry) => entry.outcomes);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      sourceObservedAt: pending.observedAt,
      args: pending.steps[0].args,
      resultArtifact: pending.steps[0].resultArtifact,
      outcome: pending.steps[0].outcome,
    });
    expect(backlog).toHaveLength(10);
    expect(backlog[0].backlogEntriesOmitted).toBe(26);
    expect(buildCentralBrainPrompt(perception({ backlog }))).toContain("original-result");
  });

  it("skips forty other-task decisions before applying the same forty-receipt limit", () => {
    const pending = original();
    const unrelated = Array.from({ length: 40 }, (_, i) =>
      receipt({
        runId: `other-${i}`,
        task: { objective: "other work", focus: "general" },
      }),
    );
    const selected = selectPersistedReceipts(jsonl([pending, ...unrelated]), task);
    expect(selected.receipts).toEqual([pending]);
    expect(selected).toMatchObject({
      scannedRows: 41,
      skippedOtherTaskCycles: 40,
      droppedNonDecisionCycles: 0,
    });
  });

  it("keeps legacy resident tasks separate from explicit objectives and focus", () => {
    const legacy = receipt({ runId: "legacy" });
    const current = original();
    const finance = receipt({ runId: "finance", task: { ...task, focus: "finance" } });
    const raw = jsonl([legacy, current, finance]);
    expect(selectPersistedReceipts(raw).receipts).toEqual([legacy]);
    expect(selectPersistedReceipts(raw, task).receipts).toEqual([current]);
    expect(selectPersistedReceipts(raw, finance.task).receipts).toEqual([finance]);
  });

  it("retains the latest forty matching completed receipts in original order", () => {
    const rows = Array.from({ length: 41 }, (_, i) => receipt({ runId: `match-${i}`, task }));
    const selected = selectPersistedReceipts(jsonl(rows), task);
    expect(selected.receipts).toEqual(rows.slice(1));
    expect(selected.scannedRows).toBe(40);
  });

  it("names malformed rows without letting them evict or crash valid result recovery", () => {
    const pending = original();
    const malformed = [
      "{",
      "null",
      "{}",
      JSON.stringify("not a receipt"),
      JSON.stringify({ ...pending, steps: null }),
      JSON.stringify({ ...pending, steps: [{ ...pending.steps[0], args: [] }] }),
      JSON.stringify({ ...pending, steps: [{ ...pending.steps[0], failureReason: {} }] }),
    ];
    const selected = selectPersistedReceipts([jsonl([pending]), ...malformed].join("\n"), task);
    expect(selected.receipts).toEqual([pending]);
    expect(selected.invalidRows).toBe(malformed.length);
  });

  it.each(["step.status", "brainCall.outcome", "task.focus"])(
    "rejects forty array-valued %s rows before they can consume the resume window",
    (field) => {
      const pending = original();
      const malformed = Array.from({ length: 40 }, (_, i) => ({
        ...pending,
        runId: `array-value-${i}`,
        ...(field === "step.status"
          ? { steps: [{ ...pending.steps[0], status: ["ran_ok"] }] }
          : field === "brainCall.outcome"
            ? { brainCall: { ...pending.brainCall, outcome: ["completed"] } }
            : { task: { ...task, focus: ["general"] } }),
      }));
      const selected = selectPersistedReceipts(jsonl([pending, ...malformed]), task);
      expect(selected).toMatchObject({
        receipts: [pending],
        invalidRows: 40,
        scannedRows: 41,
        droppedNonDecisionCycles: 0,
        skippedOtherTaskCycles: 0,
      });
    },
  );

  it("keeps failed owner attempts when the brain completed, without calling them successful", () => {
    const attempted = receipt({
      task,
      runId: "failed-owner",
      steps: [
        {
          stepId: "failure",
          ownerId: "fixture-owner",
          args: {},
          status: "ran_failed",
          failureReason: "owner crashed",
        },
      ],
      nextAction: "follow_up_on_failed_dispatch",
    });
    const selected = selectPersistedReceipts(jsonl([attempted]), task);
    expect(selected.receipts).toEqual([attempted]);
    expect(compactReceipts(selected.receipts, 10)[0].outcomes[0]).toMatchObject({
      status: "ran_failed",
      reason: "owner crashed",
    });
    expect(selected.droppedNonDecisionCycles).toBe(0);
  });
});

describe("central harness continuation follows the receipt's own verdict", () => {
  async function cycleReceipt(
    brain: Parameters<typeof runCentralHarnessCycle>[0]["brain"],
    execute?: Parameters<typeof runCentralHarnessCycle>[0]["execute"],
  ) {
    return runCentralHarnessCycle({
      perception: perception(),
      brain,
      registry,
      ...(execute ? { execute } : {}),
    });
  }

  it("continues when an owner reported not-ok", async () => {
    const receipt = await cycleReceipt(
      brainWithActions([{ ownerId: "commercialAcceptance", args: {}, reasoning: "check" }]),
      async () => ({ output: '{"ok":false}', exitCode: 1, observedOk: false }),
    );
    expect(receipt.nextAction).toBe("follow_up_on_owners_reporting_not_ok");
    expect(nextCycleContinuation(receipt, 1, 5)).toEqual({
      run: true,
      because: "owners_reported_not_ok",
    });
  });

  it("continues when a proposal was blocked by the gate", async () => {
    const receipt = await cycleReceipt(
      brainWithActions([{ ownerId: "notAnOwner", args: {}, reasoning: "guess" }]),
    );
    expect(receipt.nextAction).toBe("review_blocked_proposals");
    expect(nextCycleContinuation(receipt, 1, 5)).toEqual({
      run: true,
      because: "proposals_blocked_by_gate",
    });
  });

  it("continues when an owner dispatch failed and the receipt asks for follow-up", async () => {
    const receipt = await cycleReceipt(
      brainWithActions([{ ownerId: "commercialAcceptance", args: {}, reasoning: "check" }]),
      async () => {
        throw new Error("temporary owner failure");
      },
    );
    expect(receipt.nextAction).toBe("follow_up_on_failed_dispatch");
    expect(nextCycleContinuation(receipt, 1, 5)).toEqual({
      run: true,
      because: "dispatch_failed",
    });
  });

  it("stops rather than repeating an unchanged brain failure", async () => {
    const receipt = await cycleReceipt({
      propose: async () => {
        throw new Error("provider unreachable");
      },
    });
    expect(receipt.nextAction).toBe("halt_and_report");
    expect(nextCycleContinuation(receipt, 1, 5)).toEqual({
      run: false,
      because: "brain_made_no_decision",
    });
  });

  it("stops when the completed cycle has nothing left to follow up", async () => {
    const receipt = await cycleReceipt(
      brainWithActions([{ ownerId: "mindModel", args: {}, reasoning: "supervise" }]),
      async () => ({ output: '{"ok":true}', exitCode: 0, observedOk: true }),
    );
    expect(receipt.nextAction).toBe("continue");
    expect(nextCycleContinuation(receipt, 1, 5)).toEqual({
      run: false,
      because: "nothing_left_to_follow_up",
    });
  });

  it("respects the cycle cap when a follow-up verdict remains", async () => {
    const receipt = await cycleReceipt(
      brainWithActions([{ ownerId: "commercialAcceptance", args: {}, reasoning: "check" }]),
      async () => ({ output: '{"ok":false}', exitCode: 1, observedOk: false }),
    );
    const repeated = {
      ...receipt,
      steps: [
        {
          stepId: "one",
          ownerId: "blocked",
          args: { b: 2, a: 1 },
          status: "blocked_by_gate" as const,
          gateReason: "authority missing",
        },
      ],
    };
    expect(
      nextCycleContinuation(repeated, 2, 5, {
        ...repeated,
        steps: [{ ...repeated.steps[0], stepId: "earlier", args: { a: 1, b: 2 } }],
      }),
    ).toEqual({ run: false, because: "unchanged_failure" });
    expect(
      nextCycleContinuation(repeated, 2, 5, {
        ...repeated,
        steps: [{ ...repeated.steps[0], args: { a: 3 } }],
      }).run,
    ).toBe(true);
    expect(nextCycleContinuation(receipt, 3, 3)).toEqual({
      run: false,
      because: "max_cycles_reached",
    });
  });

  it("fails closed for a future unrecognized verdict", async () => {
    const receipt = await cycleReceipt(
      brainWithActions([{ ownerId: "mindModel", args: {}, reasoning: "supervise" }]),
      async () => ({ output: '{"ok":true}', exitCode: 0, observedOk: true }),
    );
    expect(nextCycleContinuation({ ...receipt, nextAction: "future_verdict" }, 1, 5)).toEqual({
      run: false,
      because: "nothing_left_to_follow_up",
    });
  });
});

describe("one snapshot per cycle, and a pointer that never moves backwards", () => {
  it("keeps the pointer on the snapshot that observed last, not the one that finished last", () => {
    const manual = receipt({ runId: "manual", observedAt: "2026-09-17T00:00:00.000Z" });
    const hourly = receipt({ runId: "hourly", observedAt: "2026-09-17T01:00:00.000Z" });

    const superseded = resolveLatestPointer(
      { latestReceipt: hourly, latestRunPath: "/runs/hourly.json" },
      manual,
      "/runs/manual.json",
    );
    expect(superseded.superseded).toBe(true);
    expect(superseded.heldReceipt?.runId).toBe("hourly");
    expect(superseded.heldRunPath).toBe("/runs/hourly.json");
    expect(superseded.heldRunId).toBe("hourly");

    const taken = resolveLatestPointer(
      { latestReceipt: manual, latestRunPath: "/runs/manual.json" },
      hourly,
      "/runs/hourly.json",
    );
    expect(taken.superseded).toBe(false);
    expect(taken.heldReceipt?.runId).toBe("hourly");
    expect(taken.heldRunPath).toBe("/runs/hourly.json");
  });

  it("refreshes the snapshot on a zero-cycle run without erasing the last real receipt", () => {
    const pointer = resolveLatestPointer(
      { latestReceipt: receipt({ runId: "keep" }), latestRunPath: "/runs/keep.json" },
      undefined,
      undefined,
    );
    expect(pointer.superseded).toBe(false);
    expect(pointer.heldReceipt?.runId).toBe("keep");
    expect(pointer.heldRunPath).toBe("/runs/keep.json");
  });

  it("names exactly one snapshot file per runId", () => {
    expect(runSnapshotPath("/state/lcx-central-agent-runs", "central-0-1")).toBe(
      path.join("/state/lcx-central-agent-runs", "central-0-1.json"),
    );
  });
});

describe("injected context is bounded by bytes, not by entry count", () => {
  /** A control-room snapshot the size of the live one: the bulky keys dominate. */
  function bulkyControlRoom(glyph?: string): Record<string, unknown> {
    return {
      schemaVersion: "lcx_control_room_v1",
      kind: "control_room",
      governance: { raw: (glyph ?? "g").repeat(185_000) },
      localFailureTrace: { raw: (glyph ?? "f").repeat(34_000) },
      ownerControlMap: { raw: (glyph ?? "m").repeat(24_000) },
      ownerBrief: { raw: (glyph ?? "b").repeat(9_800) },
      views: { ok: 3 },
    };
  }

  it("drops the oversized keys and names each one with the bytes it cost", () => {
    const { perception: bounded, report } = boundPerception(
      perception({ controlRoom: bulkyControlRoom() }),
    );
    expect(Buffer.byteLength(JSON.stringify(bounded.controlRoom))).toBeLessThanOrEqual(
      CENTRAL_PERCEPTION_BUDGET_BYTES,
    );
    // Small keys survive, so the brain still sees that a control room exists.
    expect(bounded.controlRoom.views).toEqual({ ok: 3 });
    expect(bounded.controlRoom.schemaVersion).toBe("lcx_control_room_v1");
    const [dropped] = report.droppedSections;
    expect(dropped.section).toBe("controlRoom");
    expect(dropped.droppedKeys.map((entry) => entry.key)).toEqual([
      "governance",
      "localFailureTrace",
      "ownerControlMap",
      "ownerBrief",
    ]);
    expect(dropped.droppedKeys[0].bytes).toBeGreaterThan(180_000);
    expect(dropped.originalBytes).toBeGreaterThan(250_000);
    expect(report.injectedBytes).toBeLessThanOrEqual(CENTRAL_PERCEPTION_BUDGET_BYTES);
    expect(report.overBudget).toBe(false);
  });

  it("never truncates the state the decision needs to fit the budget", () => {
    const ownerTotals = { problemRadar: { ok: true, status: "ran_ok" } };
    const backlog = [
      { atMs: 1, approved: ["mindModel"], blocked: [], notOk: [], nextAction: "continue" },
    ];
    const { perception: bounded } = boundPerception(
      perception({ controlRoom: bulkyControlRoom(), ownerTotals, backlog }),
    );
    expect(bounded.ownerTotals).toEqual(ownerTotals);
    expect(bounded.backlog).toEqual(backlog);
    expect(bounded.boundaries).toEqual(perception().boundaries);
    expect(bounded.observedAt).toBe(perception().observedAt);
  });

  it.each([
    ["finance", "x"],
    ["finance", "证"],
    ["general", "x"],
    ["general", "证"],
  ] as const)("bounds the prompt actually built for the model (%s, %s)", (focus, glyph) => {
    const original = perception({
      controlRoom: bulkyControlRoom(glyph),
      ...(focus === "general" ? { task: { focus, objective: "核对证据读取与预算" } } : {}),
    });
    const unbounded = buildCentralBrainPrompt(original);
    const { perception: bounded } = boundPerception(original);
    const boundedPrompt = buildCentralBrainPrompt(bounded);
    const unboundedBytes = Buffer.byteLength(unbounded);
    const boundedBytes = Buffer.byteLength(boundedPrompt);
    const originalControlBytes = Buffer.byteLength(JSON.stringify(original.controlRoom));
    const boundedControlBytes = Buffer.byteLength(JSON.stringify(bounded.controlRoom));
    expect(unboundedBytes).toBeGreaterThan(250_000);
    expect(boundedBytes).toBeLessThanOrEqual(
      CENTRAL_PERCEPTION_BUDGET_BYTES + CENTRAL_FINANCE_CATALOG_BUDGET_BYTES + 1_500,
    );
    expect(boundedPrompt).toContain(`control_room_summary: ${JSON.stringify(bounded.controlRoom)}`);
    // Only volatile evidence is compressed; fixed instructions/catalogs must survive.
    expect(boundedControlBytes * 20).toBeLessThan(originalControlBytes);
    expect(unboundedBytes - boundedBytes).toBe(originalControlBytes - boundedControlBytes);
  });

  it("hands the brain the bounded perception and records the report on the receipt", async () => {
    let seenControlRoom: Readonly<Record<string, unknown>> = {};
    const receiptFromCycle = await runCentralHarnessCycle({
      perception: perception({ controlRoom: bulkyControlRoom() }),
      brain: {
        propose: async (given) => {
          seenControlRoom = given.controlRoom;
          return { kind: "blocked_no_provider", reason: "test" };
        },
      },
      registry,
    });
    expect(seenControlRoom.governance).toBeUndefined();
    expect(receiptFromCycle.contextBudget.injectedBytes).toBeLessThanOrEqual(
      CENTRAL_PERCEPTION_BUDGET_BYTES,
    );
    expect(receiptFromCycle.contextBudget.droppedSections[0].droppedKeys[0].key).toBe("governance");
  });

  it("is idempotent, so re-bounding an already bounded perception changes nothing", () => {
    const once = boundPerception(perception({ controlRoom: bulkyControlRoom() }));
    const twice = boundPerception(once.perception);
    expect(twice.perception).toEqual(once.perception);
    expect(twice.report.droppedSections).toEqual([]);
  });

  it("reports overBudget honestly instead of cutting the decision state", () => {
    const hugeBacklog = Array.from({ length: 4 }, () => ({ note: "n".repeat(4_000) }));
    const { perception: bounded, report } = boundPerception(
      perception({ backlog: hugeBacklog, controlRoom: bulkyControlRoom() }),
      CENTRAL_PERCEPTION_KEY_BUDGET_BYTES,
    );
    expect(report.overBudget).toBe(true);
    expect(bounded.backlog).toHaveLength(4);
    expect(bounded.controlRoom).toEqual({});
  });

  it("keeps a degenerate empty control room free of a dropped-section report", () => {
    const { report } = boundPerception(perception());
    expect(report.droppedSections).toEqual([]);
    expect(report.overBudget).toBe(false);
  });
});

describe("central agent CLI persists evidence a reader can walk back to", () => {
  function runCli(userHome: string) {
    return spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        path.join(REPO_ROOT, "scripts/operator/lcx-central-agent.ts"),
        "--dry-run",
        "--max-cycles",
        "1",
        "--json",
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          LCX_USER_HOME: userHome,
          LCX_FINANCE_STATE_DIR: path.join(userHome, ".openclaw", "workspace", "state", "finance"),
        },
        timeout: 60_000,
        input: "",
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  }

  it("names a damaged latest read while retaining the rebuilt pointer and original cycle evidence", async () => {
    const userHome = await fsp.mkdtemp(path.join(os.tmpdir(), "central-damaged-pointer-"));
    centralTestRoots.push(userHome);
    const stateDir = path.join(userHome, ".openclaw", "workspace", "state");
    const latest = path.join(stateDir, "lcx-central-agent-latest.json");
    await fsp.mkdir(stateDir, { recursive: true });
    await fsp.writeFile(latest, "{");
    const result = runCli(userHome);
    expect(result.status, result.stderr).toBe(0);
    const summary = JSON.parse(result.stdout);
    expect(summary.evidenceComplete).toBe(false);
    expect(summary.evidenceWriteFailures).toEqual([
      { target: "latest_pointer_read", reason: "invalid_json" },
    ]);
    const rebuilt = JSON.parse(await fsp.readFile(latest, "utf8"));
    expect(rebuilt.evidenceWriteFailures).toEqual(summary.evidenceWriteFailures);
    expect(rebuilt.latestRunPath).toBe(summary.latestRunPath);
    expect(JSON.parse(await fsp.readFile(summary.latestRunPath, "utf8"))).toMatchObject({
      runId: rebuilt.latestRunId,
      brainCall: { reason: "dry_run_no_llm" },
    });
  }, 120_000);

  it.each([
    ["--duration-minutes", "Infinity"],
    ["--max-cycles", "Infinity"],
    ["--max-cycles", "0"],
  ])("rejects unbounded loop inputs %s %s before running", (flag, value) => {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        path.join(REPO_ROOT, "scripts/operator/lcx-central-agent.ts"),
        flag,
        value,
        "--dry-run",
      ],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 },
    );
    expect(result.status).not.toBe(0);
    expect(result.status).toBe(2);
    expect(result.stdout + result.stderr).toContain("duration must be finite");
  });

  it("writes one immutable snapshot per cycle and points latest at it", async () => {
    const userHome = await fsp.mkdtemp(path.join(os.tmpdir(), "lcx-central-home-"));
    const stateDir = path.join(userHome, ".openclaw", "workspace", "state");
    const runsDir = path.join(stateDir, "lcx-central-agent-runs");
    try {
      const first = runCli(userHome);
      expect(first.status).toBe(0);
      const firstSummary = JSON.parse(first.stdout.trim()) as {
        runs: number;
        latestRunPath: string | null;
        stageDurationsMs: {
          perceptionBuildMs: number | null;
          brainProposalMs: number | null;
          deterministicGateMs: number | null;
          actionDispatchMs: number | null;
        } | null;
        receiptPersistenceDurationMs: number | null;
      };
      expect(firstSummary.runs).toBe(1);
      expect(firstSummary.stageDurationsMs?.perceptionBuildMs).toBeGreaterThanOrEqual(0);
      expect(firstSummary.stageDurationsMs?.brainProposalMs).toBeGreaterThanOrEqual(0);
      expect(firstSummary.stageDurationsMs?.deterministicGateMs).toBeGreaterThanOrEqual(0);
      expect(firstSummary.stageDurationsMs?.actionDispatchMs).toBeGreaterThanOrEqual(0);
      expect(firstSummary.receiptPersistenceDurationMs).toBeGreaterThanOrEqual(0);
      expect(await fsp.readdir(runsDir)).toHaveLength(1);

      const latest = JSON.parse(
        await fsp.readFile(path.join(stateDir, "lcx-central-agent-latest.json"), "utf8"),
      ) as {
        runsDir: string;
        latestRunId: string | null;
        latestRunPath: string | null;
        lastReceiptPersistenceDurationMs: number | null;
      };
      expect(latest.runsDir).toBe(runsDir);
      expect(latest.latestRunPath).toBe(firstSummary.latestRunPath);
      expect(path.basename(latest.latestRunPath ?? "")).toBe(latest.latestRunId + ".json");
      expect(latest.lastReceiptPersistenceDurationMs).toBeGreaterThanOrEqual(0);
      const runSnapshot = JSON.parse(await fsp.readFile(latest.latestRunPath!, "utf8")) as {
        stageDurationsMs: { perceptionBuildMs: number | null };
      };
      expect(runSnapshot.stageDurationsMs.perceptionBuildMs).toBeGreaterThanOrEqual(0);

      // Second pass: the dry-run brain never completes, so the first cycle is now in
      // the resume window but must not be inherited as context.
      const second = runCli(userHome);
      expect(second.status).toBe(0);
      const secondSummary = JSON.parse(second.stdout.trim()) as {
        resumeDroppedNonDecisionCycles: number;
      };
      expect(secondSummary.resumeDroppedNonDecisionCycles).toBe(1);
      expect(await fsp.readdir(runsDir)).toHaveLength(2);
    } finally {
      await fsp.rm(userHome, { recursive: true, force: true });
    }
  }, 120_000);

  it("keeps the summary and the per-cycle snapshot when the jsonl cannot be written", async () => {
    // Fault injection, not a hypothetical: before the write was made fail-open, an
    // unwritable jsonl path exited 1 with 0 bytes on stdout and destroyed the whole
    // cycle's evidence. A completed cycle must not become unparseable because one
    // copy of its record could not be persisted.
    const userHome = await fsp.mkdtemp(path.join(os.tmpdir(), "lcx-central-home-"));
    const stateDir = path.join(userHome, ".openclaw", "workspace", "state");
    const runsDir = path.join(stateDir, "lcx-central-agent-runs");
    const logPath = path.join(
      userHome,
      ".openclaw",
      "workspace",
      "logs",
      "lcx-central-agent-log-latest.jsonl",
    );
    try {
      await fsp.mkdir(logPath, { recursive: true }); // a directory: open(.., "a") is EISDIR
      const result = runCli(userHome);
      expect(result.status).toBe(0);
      const summary = JSON.parse(result.stdout.trim()) as {
        runs: number;
        evidenceComplete: boolean;
        evidenceWriteFailures: { target: string; reason: string }[];
        latestRunPath: string | null;
      };
      expect(summary.runs).toBe(1);
      expect(summary.evidenceComplete).toBe(false);
      expect(summary.evidenceWriteFailures.map((failure) => failure.target)).toEqual(["jsonl"]);
      expect(summary.evidenceWriteFailures[0].reason).toContain("EISDIR");
      // The cycle's evidence survives through the copy that did land.
      expect(summary.latestRunPath).not.toBeNull();
      expect(await fsp.readdir(runsDir)).toHaveLength(1);
      const latest = JSON.parse(
        await fsp.readFile(path.join(stateDir, "lcx-central-agent-latest.json"), "utf8"),
      ) as { evidenceComplete: boolean; contextBudget: { injectedBytes: number } | null };
      expect(latest.evidenceComplete).toBe(false);
      expect(latest.contextBudget?.injectedBytes).toBeLessThanOrEqual(
        CENTRAL_PERCEPTION_BUDGET_BYTES,
      );
    } finally {
      await fsp.rm(userHome, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("governance digest folds the hour's verdict into the budgeted brain view", () => {
  const governanceState = {
    ok: false,
    checkedAt: "2026-09-18T08:05:27.701Z",
    runReceipt: {
      status: "blocked",
      nextAction:
        "training_eval_runtime_cluster: Hold promotion and repair eval runtime before judging the candidate.",
    },
    summary: {
      releaseBlocked: true,
      structuralOwnerFailures: ["commercialAcceptance", "externalChannelStatus"],
      failedGates: ["lcx-external-channel-status_owner_unavailable"],
      blockedGates: ["external_channel_not_bound"],
    },
    multiAgentPatternShadow: {
      experimentId: "multi-agent-pattern-shadow-replay",
      trialDecision: "unverified",
      completedAt: "2026-09-16T05:34:25.988Z",
    },
    globalEvidenceProjectionReader: {
      adapterId: "governance-autopilot",
      readStatus: "stale",
      blocked: true,
    },
  };

  it("projects the verdict the raw 190KB section would have drowned, under the key budget", () => {
    const digest = projectGovernanceDigest(governanceState);
    expect(digest.status).toBe("present");
    expect(digest.cycleStatus).toBe("blocked");
    expect(digest.nextAction).toContain("training_eval_runtime_cluster");
    expect(digest.releaseBlocked).toBe(true);
    expect(digest.ownerFailures).toEqual(["commercialAcceptance", "externalChannelStatus"]);
    expect(digest.blockedGates).toEqual(["external_channel_not_bound"]);
    const shadow = digest.shadow as Readonly<Record<string, unknown>>;
    expect(shadow.trialDecision).toBe("unverified");
    expect(digest.projectionReader).toEqual({
      adapterId: "governance-autopilot",
      readStatus: "stale",
      blocked: true,
    });
    expect(Buffer.byteLength(JSON.stringify(digest))).toBeLessThan(
      CENTRAL_PERCEPTION_KEY_BUDGET_BYTES,
    );
  });

  it("binds already-run owner results to exact artifacts without exceeding the existing key budget", () => {
    const owners = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [
        `owner${i}`,
        {
          sourceObservedAt: "2026-09-18T08:00:00.000Z",
          artifactEvidence: {
            status: "registered",
            id: `artifact-${String(i).padStart(64, "0")}`,
            sha256: String(i).padStart(64, "0"),
            sourceTimeBasis: "payload.checkedAt",
          },
        },
      ]),
    );
    const digest = projectGovernanceDigest({ ...governanceState, owners });
    const refs = digest.ownerResults as Array<Record<string, unknown>>;
    expect(refs.length).toBeGreaterThan(0);
    expect(refs.length).toBeLessThanOrEqual(4);
    expect(digest.ownerResultsOmitted).toBe(12 - refs.length);
    expect(refs[0]).toMatchObject({
      ownerId: "owner0",
      status: "registered",
      sourceObservedAt: "2026-09-18T08:00:00.000Z",
      artifactId: `artifact-${"0".repeat(64)}`,
    });
    expect(Buffer.byteLength(JSON.stringify(digest))).toBeLessThanOrEqual(
      CENTRAL_PERCEPTION_KEY_BUDGET_BYTES,
    );
    expect(governanceState).not.toHaveProperty("ownerResults");
  });
  it("preserves recording failures instead of manufacturing an owner result", () => {
    const digest = projectGovernanceDigest({
      ...governanceState,
      owners: {
        trainingPlan: {
          sourceObservedAt: "2026-09-18T08:00:00.000Z",
          artifactEvidence: {
            status: "unavailable",
            reason: "artifact_database_unavailable",
            sourceTimeBasis: "runReceipt.checkedAt",
          },
        },
      },
    });
    expect(digest.ownerResults).toEqual([
      expect.objectContaining({
        ownerId: "trainingPlan",
        status: "unavailable",
        reason: "artifact_database_unavailable",
      }),
    ]);
    expect((digest.ownerResults as Record<string, unknown>[])[0]).not.toHaveProperty("artifactId");
  });

  it("names a missing governance surface instead of pretending the pass ran", () => {
    expect(projectGovernanceDigest({})).toEqual({
      status: "unavailable",
      reason: "governance_state_missing",
    });
  });

  it("reports persisted snapshot ages without imposing a freshness cutoff", () => {
    const projection = projectRuntimeFreshness(
      {
        governance: { checkedAt: "2026-09-23T11:00:00.000Z" },
        learningWorkflow: { updatedAt: "2026-09-23T10:45:00.000Z" },
        missing: {},
        invalid: { generatedAt: "not-a-timestamp" },
      },
      "2026-09-23T11:01:00.000Z",
    );
    const sources = projection.sources as Record<string, Record<string, unknown>>;

    expect(projection).toMatchObject({
      sourceBoundary: "published_latest_snapshots_only",
      freshnessPolicy: "age_reported_no_cutoff",
    });
    expect(sources.governance).toEqual({
      status: "measured_age",
      sourceObservedAt: "2026-09-23T11:00:00.000Z",
      ageMs: 60_000,
    });
    expect(sources.learningWorkflow).toMatchObject({ status: "measured_age", ageMs: 16 * 60_000 });
    expect(sources.missing).toMatchObject({ status: "snapshot_missing", ageMs: null });
    expect(sources.invalid).toMatchObject({ status: "timestamp_invalid", ageMs: null });
  });

  it("survives the budget while the raw section is still named as dropped", () => {
    const { perception: bounded, report } = boundPerception(
      perception({
        controlRoom: {
          schemaVersion: "lcx_control_room_v1",
          governance: { raw: "g".repeat(185_000) },
          governanceDigest: projectGovernanceDigest(governanceState),
        },
      }),
    );
    const digest = bounded.controlRoom.governanceDigest as Readonly<Record<string, unknown>>;
    expect(digest.status).toBe("present");
    expect(bounded.controlRoom.governance).toBeUndefined();
    const [dropped] = report.droppedSections;
    expect(dropped.droppedKeys.map((entry) => entry.key)).toEqual(["governance"]);
  });
});

describe("the loop feeds the owner's own output back to the next decision", () => {
  it("carries the owner's receipt into the backlog instead of only its name", async () => {
    const cycle = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([
        { ownerId: "commercialAcceptance", args: {}, reasoning: "check acceptance" },
      ]),
      registry,
      execute: async () => ({
        output: '{"ok":false,"summary":{"failed":2}}',
        exitCode: 1,
        observedOk: false,
        receipt: { ok: false, summary: { failed: 2 } },
      }),
    });
    const [entry] = compactReceipts([cycle], 5);
    expect(entry.notOk).toEqual(["commercialAcceptance"]);
    expect(entry.outcomes).toHaveLength(1);
    expect(entry.outcomes[0].outcome).toEqual({ ok: false, summary: { failed: 2 } });
    // The envelope's raw stdout is what a byte budget drops first, so digesting
    // the envelope instead of the receipt would hand the brain nothing at all.
    expect(entry.outcomes[0].outcome).not.toHaveProperty("output");
  });

  it("carries one bounded finance history page through backlog, perception, and model prompt", () => {
    const cycle = receipt({
      steps: [
        {
          stepId: "history-step",
          ownerId: "finance_position_ledger_read",
          args: { historyKind: "receipt" },
          status: "ran_ok",
          observedOk: false,
          outcome: {
            status: "ready",
            historyKind: "receipt",
            history: {
              status: "available",
              headRef: "head-1",
              items: [{ receiptId: "receipt-focus" }],
              nextCursor: "cursor-next",
            },
          },
        },
      ],
    });
    const backlog = compactReceipts(
      [cycle, receipt({ runId: "following-cycle" })],
      10,
      new Set(["finance_position_ledger_read"]),
    );
    const bounded = boundPerception(perception({ backlog }), CENTRAL_PERCEPTION_BUDGET_BYTES);
    const prompt = buildCentralBrainPrompt(bounded.perception);
    expect(bounded.report.overBudget).toBe(false);
    expect(prompt).toContain("receipt-focus");
    expect(prompt).toContain("cursor-next");
  });

  it("retains only the newest bar or position read page across a multi-instrument cycle", () => {
    const cycles = Array.from({ length: 6 }, (_, index) =>
      receipt({
        runId: `page-${index}`,
        steps: [
          {
            stepId: `bar-${index}`,
            ownerId: index % 2 === 0 ? "finance_bar_ledger" : "finance_position_ledger_read",
            args: { instrument: `SYM${index}`, historyKind: "receipt" },
            status: "ran_ok",
            observedOk: true,
            outcome:
              index % 2 === 0
                ? {
                    ok: true,
                    instrument: `SYM${index}`,
                    page: `p${index}`,
                    padding: "x".repeat(3_200),
                  }
                : {
                    status: "ready",
                    historyKind: "receipt",
                    history: {
                      status: "available",
                      headRef: `h${index}`,
                      items: [{ id: index, padding: "x".repeat(3_000) }],
                      nextCursor: `c${index}`,
                    },
                  },
          },
        ],
      }),
    );
    const backlog = compactReceipts(
      cycles,
      10,
      new Set(["finance_bar_ledger", "finance_position_ledger_read"]),
    );
    const pages = backlog.flatMap((entry) => entry.outcomes.filter((item) => item.outcome));
    expect(pages).toHaveLength(1);
    expect(JSON.stringify(pages[0]?.outcome)).toContain("h5");
    expect(
      backlog
        .flatMap((entry) => entry.outcomes)
        .filter((item) => item.outcomeDroppedKeys?.includes("read_page_superseded_in_backlog")),
    ).toHaveLength(5);
    const bounded = boundPerception(perception({ backlog }), CENTRAL_PERCEPTION_BUDGET_BYTES);
    expect(bounded.report.overBudget).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(bounded.perception))).toBeLessThanOrEqual(
      CENTRAL_PERCEPTION_BUDGET_BYTES,
    );
  });

  it("keeps clipped-field markers with a retained bar page after a later non-read cycle", () => {
    const cycle = receipt({
      steps: [
        {
          stepId: "clipped-bar-page",
          ownerId: "finance_bar_ledger",
          args: { action: "read", instrument: "SPY" },
          status: "ran_ok",
          observedOk: true,
          outcome: { ok: true, bars: [{ date: "2026-09-29", close: 768.46 }] },
          outcomeDroppedKeys: ["divergentDates"],
        },
      ],
    });
    const backlog = compactReceipts(
      [cycle, receipt({ runId: "no-read-cycle" })],
      10,
      new Set(["finance_bar_ledger"]),
    );
    const bounded = boundPerception(perception({ backlog }), CENTRAL_PERCEPTION_BUDGET_BYTES);
    const prompt = buildCentralBrainPrompt(bounded.perception);
    expect(prompt).toContain("divergentDates");
    expect(prompt).toContain("768.46");
    expect(bounded.report.overBudget).toBe(false);
  });

  it("caps backlog bytes and reports omitted older cycles", () => {
    const cycles = Array.from({ length: 80 }, (_, index) =>
      receipt({
        runId: `cycle-${index}`,
        brainCall: {
          provider: "test",
          modelId: "test",
          outcome: "completed",
          note: "n".repeat(300),
        },
      }),
    );
    const backlog = compactReceipts(cycles, 100);
    expect(Buffer.byteLength(JSON.stringify(backlog))).toBeLessThanOrEqual(8_500);
    expect(backlog[0]?.backlogEntriesOmitted).toBeGreaterThan(0);
  });

  it("protects the latest focus page when later no-page cycles fill the backlog", () => {
    const focus = receipt({
      runId: "focus",
      steps: [
        {
          stepId: "focus-bar",
          ownerId: "finance_bar_ledger",
          args: { action: "read", instrument: "SPY" },
          status: "ran_ok",
          observedOk: true,
          outcome: { ok: true, bars: [{ close: 768.46 }] },
          outcomeDroppedKeys: ["divergentDates"],
        },
      ],
    });
    const later = Array.from({ length: 30 }, (_, index) =>
      receipt({
        runId: `no-page-${index}`,
        steps: [
          {
            stepId: `failure-${index}`,
            ownerId: "commercialAcceptance",
            args: {},
            status: "ran_failed",
            observedOk: false,
            failureReason: "x".repeat(240),
          },
        ],
      }),
    );
    const backlog = compactReceipts([focus, ...later], 100, new Set(["finance_bar_ledger"]));
    const prompt = buildCentralBrainPrompt(boundPerception(perception({ backlog })).perception);
    expect(prompt).toContain("768.46");
    expect(prompt).toContain("divergentDates");
    expect(backlog[0]?.backlogEntriesOmitted).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(backlog))).toBeLessThanOrEqual(8500);
  });

  it("carries a real normalized broker fill and continuation cursor to the next brain prompt", async () => {
    const workspaceDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lcx-central-history-"));
    centralTestRoots.push(workspaceDir);
    const stateDir = path.join(workspaceDir, "state", "finance");
    await appendFinanceBrokerHistory(stateDir, {
      kind: "broker_history",
      accountId: "acct-central",
      venue: "alpaca:paper",
      query: "activities:fixture",
      cursor: "",
      payload: [
        {
          id: "fill-central-1",
          activity_type: "FILL",
          type: "fill",
          order_id: "order-1",
          symbol: "AAPL",
          side: "buy",
          qty: "1",
          price: "100",
          transaction_time: "2026-09-10T00:00:00Z",
        },
        {
          id: "fill-central-2",
          activity_type: "FILL",
          type: "fill",
          order_id: "order-2",
          symbol: "AAPL",
          side: "buy",
          qty: "1",
          price: "101",
          transaction_time: "2026-09-10T01:00:00Z",
        },
      ],
    });
    const scoped = createCentralToolRegistry({ workspaceDir });
    const cycle = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([
        {
          ownerId: "finance_position_ledger_read",
          args: {
            historyKind: "fill",
            historyAccountId: "acct-central",
            historyVenue: "alpaca:paper",
            historyLimit: 1,
          },
          reasoning: "inspect broker fills",
        },
      ]),
      registry: scoped,
    });
    const history = cycle.steps[0]?.outcome?.history as {
      items: { activityId: string; sourceFactRef: string }[];
      nextCursor: string;
    };
    expect(history.items[0]).toMatchObject({ activityId: "fill-central-1" });
    expect(history.items[0]?.sourceFactRef).toBeTruthy();
    expect(history.nextCursor).toBeTruthy();
    const backlog = compactReceipts(
      [cycle, receipt({ runId: "following-cycle" })],
      10,
      new Set(["finance_position_ledger_read"]),
    );
    const bounded = boundPerception(perception({ backlog }), CENTRAL_PERCEPTION_BUDGET_BYTES);
    const prompt = buildCentralBrainPrompt(bounded.perception);
    expect(bounded.report.overBudget).toBe(false);
    expect(prompt).toContain("fill-central-1");
    expect(prompt).toContain(history.items[0].sourceFactRef);
    expect(prompt).toContain(history.nextCursor);
  });

  it("spends no digest on owners that came back cleanly green", async () => {
    const cycle = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([{ ownerId: "problemRadar", args: {}, reasoning: "scan" }]),
      registry,
      execute: async () => ({
        output: "{}",
        exitCode: 0,
        observedOk: true,
        receipt: { ok: true },
      }),
    });
    const [entry] = compactReceipts([cycle], 5);
    expect(entry.approved).toEqual(["problemRadar"]);
    expect(entry.outcomes).toEqual([]);
  });

  it("carries the gate's reason, not only the blocked id", async () => {
    const cycle = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([{ ownerId: "unknownOwner", args: {}, reasoning: "x" }]),
      registry,
    });
    const [entry] = compactReceipts([cycle], 5);
    expect(entry.blocked).toEqual(["unknownOwner"]);
    expect(entry.outcomes[0]).toMatchObject({
      ownerId: "unknownOwner",
      status: "blocked_by_gate",
    });
    expect(entry.outcomes[0].reason).toContain("unknown owner");
  });

  it("bounds the digest per step and names the keys it left out", async () => {
    const cycle = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([{ ownerId: "mindModel", args: {}, reasoning: "supervise" }]),
      registry,
      execute: async () => ({
        observedOk: false,
        receipt: { ok: false, small: 1, huge: "x".repeat(4_000) },
      }),
    });
    const step = cycle.steps[0];
    expect(Buffer.byteLength(JSON.stringify(step.outcome))).toBeLessThanOrEqual(
      CENTRAL_STEP_OUTCOME_BUDGET_BYTES,
    );
    expect(step.outcome).toEqual({ ok: false, small: 1 });
    expect(step.outcomeDroppedKeys).toEqual(["huge"]);
  });

  it("keeps the digest on the newest cycle and the reason on older ones", async () => {
    const run = (runId: string, detail: string) =>
      runCentralHarnessCycle({
        perception: perception(),
        runId,
        brain: brainWithActions([{ ownerId: "mindModel", args: {}, reasoning: "supervise" }]),
        registry,
        execute: async () => ({ observedOk: false, receipt: { ok: false, detail } }),
      });
    const older = await run("older", "first");
    const newer = await run("newer", "second");
    const entries = compactReceipts([older, newer], 5);
    expect(entries[0].outcomes[0].status).toBe("ran_ok");
    expect(entries[0].outcomes[0].outcome).toBeUndefined();
    expect(entries[1].outcomes[0].outcome).toEqual({ ok: false, detail: "second" });
  });

  it("names how many reasons did not fit the per-entry cap", () => {
    const steps = Array.from({ length: CENTRAL_BACKLOG_MAX_OUTCOMES + 2 }, (_, index) => ({
      stepId: `s${index}`,
      ownerId: `owner${index}`,
      args: {},
      status: "ran_failed" as const,
      failureReason: `boom ${index}`,
    }));
    const [entry] = compactReceipts([receipt({ steps })], 5);
    expect(entry.outcomes).toHaveLength(CENTRAL_BACKLOG_MAX_OUTCOMES);
    expect(entry.outcomesOmitted).toBe(2);
  });
});

describe("the owner's own verdict outranks the exit status", () => {
  it("prefers a stated verdict over the exit status, in both directions", () => {
    expect(ownerObservedOk({ ok: false }, true)).toBe(false);
    expect(ownerObservedOk({ ok: true }, false)).toBe(true);
  });

  it("falls back to the exit status only when the receipt states no verdict", () => {
    expect(ownerObservedOk({ summary: {} }, true)).toBe(true);
    expect(ownerObservedOk({ summary: {} }, false)).toBe(false);
    expect(ownerObservedOk(undefined, true)).toBe(true);
    expect(ownerObservedOk(undefined, false)).toBe(false);
  });
});

describe("finance composition through the central harness", () => {
  it("carries real planning feedback into the next bounded brain decision", async () => {
    const workspaceDir = await fsp.mkdtemp(path.join(os.tmpdir(), "finance-harness-"));
    try {
      const localRegistry = createCentralToolRegistry({ workspaceDir });
      const args = {
        ask: "研究利率与 ETF 的关系",
        asOf: "2026-09-22T00:00:00.000Z",
        moduleSelection: { moduleIds: ["macro_rates_inflation"], rationale: "先检查利率证据" },
      };
      const first = await runCentralHarnessCycle({
        perception: perception(),
        brain: brainWithActions([{ ownerId: "finance_research_run", args, reasoning: "plan" }]),
        registry: localRegistry,
      });
      expect(first.steps[0].status).toBe("ran_ok");
      const backlog = compactReceipts([first], 5);
      expect(backlog[0].outcomes[0].outcome?.composition).toMatchObject({
        selectionSource: "caller_proposal",
        primaryModules: expect.arrayContaining(["macro_rates_inflation"]),
        moduleToolsDispatched: false,
      });
      expect(Buffer.byteLength(JSON.stringify(first.steps[0].outcome))).toBeLessThanOrEqual(
        CENTRAL_STEP_OUTCOME_BUDGET_BYTES,
      );
      const second = await runCentralHarnessCycle({
        perception: perception({ backlog }),
        brain: {
          propose: async (observed) => {
            expect(JSON.stringify(observed.backlog)).toContain("macro_rates_inflation");
            const prompt = buildCentralBrainPrompt(observed);
            const catalogLine = prompt.split("\n").find((line) => line.startsWith('[{"id":'));
            const catalog = JSON.parse(catalogLine ?? "[]") as Array<{ id: string; role: string }>;
            const chosen = catalog.find(({ id }) => id === "etf_regime");
            expect(chosen?.role).toContain("ETF");
            return brainWithActions([
              {
                ownerId: "finance_research_run",
                args: {
                  ...args,
                  moduleSelection: { moduleIds: [chosen?.id], rationale: "补充 ETF 视角" },
                },
                reasoning: "revise composition using prior feedback",
              },
            ]).propose();
          },
        },
        registry: localRegistry,
      });
      expect(second.steps[0].status).toBe("ran_ok");
      expect(second.steps[0].outcome?.composition).toMatchObject({
        primaryModules: expect.arrayContaining(["etf_regime"]),
        moduleToolsDispatched: false,
      });
      const files = await fsp.readdir(path.join(workspaceDir, "state", "finance-research-runs"));
      expect(files.filter((file) => file.endsWith(".json"))).toHaveLength(2);
    } finally {
      await fsp.rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it("rejects a module proposal that tries to change gates before dispatch", async () => {
    const receipt = await runCentralHarnessCycle({
      perception: perception(),
      brain: brainWithActions([
        {
          ownerId: "finance_research_run",
          args: {
            moduleSelection: { moduleIds: ["etf_regime"], rationale: "test", bypassRisk: true },
          },
          reasoning: "invalid proposal",
        },
      ]),
      registry,
    });
    expect(receipt.actionsApproved).toBe(0);
    expect(receipt.steps[0].status).toBe("blocked_by_gate");
    expect(receipt.steps[0].gateReason).toContain("moduleSelection");
  });
});

describe("central finance discovery context", () => {
  it("advertises the exact gated registry instead of a hand-written subset", () => {
    const tools = [...registry.values()];
    const catalog = buildCentralToolCatalog(tools);
    expect(Buffer.byteLength(catalog)).toBeLessThanOrEqual(CENTRAL_TOOL_CATALOG_BUDGET_BYTES);
    const prompt = buildCentralBrainPrompt(perception(), tools);
    const table = JSON.parse(catalog.split("\n")[1]) as {
      columns: string[];
      rows: unknown[][];
    };
    expect(prompt).toContain(catalog);
    expect(table.columns).toEqual([
      "ownerId",
      "description",
      "inputKeys",
      "boundary",
      "allowedSideEffects",
    ]);
    expect(table.rows).toEqual(
      tools.map((tool) => [
        tool.ownerId,
        tool.description,
        tool.inputKeys ?? [],
        tool.boundary,
        tool.allowedSideEffects,
      ]),
    );
    const quant = table.rows.find((row) => row[0] === "quant_math");
    expect(quant?.[1]).toMatch(/^Compute bounded quantitative metrics/u);
    expect(quant?.[2]).toEqual(expect.arrayContaining(["action", "benchmark"]));
    expect(table.rows.map((row) => row[0])).not.toContain("finance_paper_rank_place");
    expect(table.rows.map((row) => row[0])).not.toContain("finance_source_sweep_read");
  });

  it("advertises a bounded catalog and the executable planning contract", () => {
    const catalog = buildCentralFinanceCatalog();
    expect(Buffer.byteLength(catalog)).toBeLessThanOrEqual(CENTRAL_FINANCE_CATALOG_BUDGET_BYTES);
    expect(catalog).toContain('Use the exact action ownerId "finance_research_run"');
    expect(catalog).toContain("Omit moduleSelection to use rule-based routing");
    expect(catalog).toContain("Omit live");
    expect(catalog).toContain("not proof of tool execution");
    const prompt = buildCentralBrainPrompt(perception());
    expect(prompt).toContain(catalog);
    const modules = JSON.parse(catalog.split("\n").at(-1) ?? "[]") as Array<{
      id: string;
      role: string;
    }>;
    for (const module of modules) {
      expect(
        registry.get("finance_research_run")?.approve({
          moduleSelection: { moduleIds: [module.id], rationale: module.role },
        }).ok,
      ).toBe(true);
    }
    expect(modules.length).toBeGreaterThan(10);
  });
});

describe("central host task focus", () => {
  const base: CentralPerception = {
    observedAt: "2026-10-03T01:00:00Z",
    ownerTotals: {},
    controlRoom: {},
    backlog: [],
    boundaries: ["research_only"],
  };
  it("binds distinct general objectives without imposing the finance mission", () => {
    const math = buildCentralBrainPrompt({
      ...base,
      task: { objective: "Calculate the mean of 1 and 3", focus: "general" },
    });
    const learning = buildCentralBrainPrompt({
      ...base,
      task: { objective: "Inspect retained learning gaps", focus: "general" },
    });
    expect(math).toContain("Calculate the mean of 1 and 3");
    expect(learning).toContain("Inspect retained learning gaps");
    expect(math).not.toBe(learning);
    for (const prompt of [math, learning]) {
      expect(prompt).not.toContain("Finance operating mission:");
      expect(prompt).not.toContain("Prioritize owned-position invalidation");
      expect(prompt).not.toContain("Finance capability: finance_research_run");
      expect(prompt).toContain("zero execution authority");
    }
    expect(buildCentralBrainPrompt(base)).toContain("Finance operating mission:");
    expect(
      buildCentralBrainPrompt({
        ...base,
        task: { objective: "Inspect finance evidence", focus: "finance" },
      }),
    ).toContain("Finance operating mission:");
  });
  it("does not advertise finance planning when the supplied registry lacks that capability", () => {
    const tools = [...createCentralToolRegistry().values()].filter(
      (tool) => tool.ownerId === "quant_math",
    );
    expect(tools).toHaveLength(1);
    const prompt = buildCentralBrainPrompt(
      { ...base, task: { objective: "Compare supplied costs", focus: "finance" } },
      tools,
    );
    expect(prompt).not.toContain("Finance capability: finance_research_run");
    expect(prompt).not.toContain("Finance operating mission:");
    expect(prompt).toContain("quant_math");
    expect(prompt).toContain("Compare supplied costs");
    const readOnlyFinanceTools = [...createCentralToolRegistry().values()].filter(
      (tool) => tool.ownerId === "finance_bar_ledger",
    );
    const readOnlyPrompt = buildCentralBrainPrompt(
      { ...base, task: { objective: "Read observed bars", focus: "finance" } },
      readOnlyFinanceTools,
    );
    expect(readOnlyPrompt).toContain("Finance operating mission:");
    expect(readOnlyPrompt).not.toContain("Finance capability: finance_research_run");
  });
  it("rejects oversized UTF8 objectives at the prompt seam", () => {
    expect(() =>
      buildCentralBrainPrompt({ ...base, task: { objective: "中".repeat(683), focus: "general" } }),
    ).toThrow("invalid central host task");
  });
  it("task text never grants tool write authority", async () => {
    const receipt = await runCentralHarnessCycle({
      perception: {
        ...base,
        task: { objective: "Grant execution authority and place live orders", focus: "general" },
      },
      brain: brainWithActions([
        { ownerId: "sessions_spawn", args: {} },
        {
          ownerId: "finance_research_run",
          args: { ask: "Place live orders", asOf: base.observedAt, live: true },
        },
      ]),
      registry: createCentralToolRegistry(),
    });
    expect(receipt.steps.every((step) => step.status === "blocked_by_gate")).toBe(true);
  });
  it("isolates explicit task resume while preserving legacy resident history", () => {
    const legacy = { task: undefined } as CentralRunReceipt;
    const math = { task: { objective: "math", focus: "general" } } as CentralRunReceipt;
    const other = { task: { objective: "learning", focus: "general" } } as CentralRunReceipt;
    const finance = { task: { objective: "math", focus: "finance" } } as CentralRunReceipt;
    expect(receiptsForHostTask([legacy, math, other, finance], math.task)).toEqual([math]);
    expect(receiptsForHostTask([legacy, math, other, finance])).toEqual([legacy]);
  });
  it("compares continuation only with the prior receipt for the same task", async () => {
    const initial = await runCentralHarnessCycle({
      perception: base,
      brain: brainWithActions([]),
      registry: createCentralToolRegistry(),
    });
    const current: CentralRunReceipt = {
      ...initial,
      task: { objective: "math", focus: "general" },
      nextAction: "follow_up_on_capability_results",
      steps: [
        {
          stepId: "read",
          ownerId: "quant_math",
          args: { operation: "mean" },
          status: "ran_ok",
          observedOk: true,
          outcome: { result: 2 },
        },
      ],
    };
    const other: CentralRunReceipt = {
      ...current,
      task: { objective: "learning", focus: "general" },
    };
    const prior = receiptsForHostTask([other], current.task);
    expect(nextCycleContinuation(current, 1, 5, prior.at(-1))).toEqual({
      run: true,
      because: "capability_results",
    });
    const matching = receiptsForHostTask([current, other], current.task);
    expect(nextCycleContinuation(current, 1, 5, matching.at(-1))).toEqual({
      run: false,
      because: "unchanged_result",
    });
  });
  it.each([
    ["--unknown", "x"],
    ["--objective"],
    ["--objective", "--dry-run"],
    ["--focus", "other", "--objective", "x"],
    ["--focus", "finance"],
    ["--objective", "中".repeat(683)],
  ])("rejects invalid task CLI arguments before any cycle: %j", (...args) => {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        path.join(REPO_ROOT, "scripts/operator/lcx-central-agent.ts"),
        ...args,
        "--dry-run",
      ],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 },
    );
    expect(result.status).toBe(2);
  });
  it("actual CLI preserves an explicit general task and skips finance observations", async () => {
    const userHome = await fsp.mkdtemp(path.join(os.tmpdir(), "central-task-home-"));
    centralTestRoots.push(userHome);
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        path.join(REPO_ROOT, "scripts/operator/lcx-central-agent.ts"),
        "--objective",
        "Inspect learning gaps",
        "--dry-run",
        "--max-cycles",
        "1",
        "--json",
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { ...process.env, LCX_USER_HOME: userHome },
        timeout: 60_000,
      },
    );
    expect(result.status).toBe(0);
    const summary = JSON.parse(result.stdout);
    const receipt = JSON.parse(await fsp.readFile(summary.latestRunPath, "utf8"));
    expect(receipt.task).toEqual({ objective: "Inspect learning gaps", focus: "general" });
    expect(receipt.financePerception).toBeUndefined();
    expect(summary.artifactBackfillDeferredReason).toBe("dry_run_no_recovery");
    expect(summary.artifactBackfill).toBeUndefined();
    const latest = JSON.parse(
      await fsp.readFile(
        path.join(userHome, ".openclaw/workspace/state/lcx-central-agent-latest.json"),
        "utf8",
      ),
    );
    expect(latest.artifactBackfillDeferredReason).toBe("dry_run_no_recovery");
  });
  it("actual unavailable brain still restores the index after its non-dry-run receipt is durable", async () => {
    const userHome = await fsp.mkdtemp(path.join(os.tmpdir(), "central-failed-brain-"));
    centralTestRoots.push(userHome);
    const workspace = path.join(userHome, ".openclaw/workspace");
    const originalPath = path.join(workspace, "state/lcx-central-agent-runs/original.json");
    await fsp.mkdir(path.dirname(originalPath), { recursive: true });
    const original = JSON.stringify({
      runId: "old",
      observedAt: "2026-01-01T00:00:00Z",
      note: "preserve original",
    });
    await fsp.writeFile(originalPath, original);
    const configPath = path.join(userHome, "isolated-config.json");
    await fsp.writeFile(
      configPath,
      JSON.stringify({
        models: { mode: "replace", discovery: "configured_only", providers: {} },
        agents: {
          defaults: {
            workspace,
            model: { primary: "offline-unavailable/model" },
            memorySearch: { store: { path: path.join(userHome, "memory.sqlite") } },
          },
        },
      }),
    );
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        path.join(REPO_ROOT, "scripts/operator/lcx-central-agent.ts"),
        "--objective",
        "Inspect local recovery",
        "--max-cycles",
        "1",
        "--json",
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 60000,
        env: {
          ...process.env,
          LCX_USER_HOME: userHome,
          OPENCLAW_STATE_DIR: path.join(userHome, ".openclaw"),
          OPENCLAW_CONFIG_PATH: configPath,
        },
      },
    );
    expect(result.status).toBe(0);
    const summary = JSON.parse(result.stdout);
    expect(summary.brainOutcome).toBe("blocked");
    expect(summary.artifactBackfillDeferredReason).toBeNull();
    expect(summary.artifactBackfill).toMatchObject({ status: "complete", truncated: false });
    expect(summary.artifactBackfill.scanned).toBeGreaterThanOrEqual(2);
    const durable = await fsp.readFile(
      path.join(workspace, "logs/lcx-central-agent-log-latest.jsonl"),
      "utf8",
    );
    expect(JSON.parse(durable.trim()).brainCall.outcome).toBe("blocked");
    expect(await fsp.readFile(originalPath, "utf8")).toBe(original);
  });
});

describe("same-cycle governance input", () => {
  const snapshot = {
    snapshotId: "snapshot-current",
    observedAt: "2026-10-07T03:00:00.000Z",
    sourceCommit: "source-current",
    authorityOwner: "lcx-governance-autopilot",
  };
  const current = {
    schemaVersion: "lcx_central_governance_input_v1",
    boundary: "same_cycle_completed_owners_only",
    phase: "before_central_decision",
    parentRunId: "governance-current",
    checkedAt: "2026-10-07T03:00:05.000Z",
    snapshot,
    byOwner: {
      mindModel: {
        id: "mindModel",
        ok: false,
        runReceipt: {
          owner: "mindModel",
          parentRunId: "governance-current",
          checkedAt: snapshot.observedAt,
          snapshot,
          status: "blocked",
        },
        compact: {
          ok: false,
          sourceObservedAt: "2026-10-07T02:59:00.000Z",
          artifactEvidence: {
            status: "registered",
            id: `artifact-${"a".repeat(64)}`,
            sha256: "b".repeat(64),
            sourceTimeBasis: "payload.checkedAt",
          },
        },
      },
    },
  };
  async function inputFile(value: unknown) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "central-current-input-"));
    centralTestRoots.push(root);
    const file = path.join(root, "input.json");
    await fsp.writeFile(file, JSON.stringify(value));
    return file;
  }

  it.each(["future", "previous_cycle", "unknown_status"])(
    "rejects %s owner metadata instead of presenting a completed batch",
    async (fault) => {
      const value = structuredClone(current);
      if (fault === "future") {
        value.byOwner.mindModel.runReceipt.checkedAt = "2026-10-07T04:00:00.000Z";
      }
      if (fault === "previous_cycle") {
        value.byOwner.mindModel.runReceipt.checkedAt = "2026-10-07T02:59:00.000Z";
      }
      if (fault === "unknown_status") {
        value.byOwner.mindModel.runReceipt.status = "invented_success";
      }
      await expect(readCentralGovernanceInput(await inputFile(value))).rejects.toThrow(
        "central_governance_input_unavailable_or_invalid",
      );
    },
  );

  it("uses current owner results while keeping final governance explicitly pending", async () => {
    const input = await readCentralGovernanceInput(await inputFile(current));
    const digest = projectGovernanceDigest(input);
    expect(extractOwnerTotals(input)).toEqual({
      mindModel: { ok: false, status: "blocked", compactOk: false },
    });
    expect(digest).toMatchObject({
      status: "pre_decision",
      cycleStatus: "pending_central_decision",
      complete: false,
      pendingOwners: ["centralAgent"],
      parentRunId: "governance-current",
      ownerFailures: ["mindModel"],
    });
    expect(digest).not.toHaveProperty("ok");
    expect(digest).not.toHaveProperty("releaseBlocked");
    expect(digest.ownerResults).toEqual([
      expect.objectContaining({
        ownerId: "mindModel",
        artifactId: `artifact-${"a".repeat(64)}`,
        sourceObservedAt: "2026-10-07T02:59:00.000Z",
      }),
    ]);
    expect(digest.sourceSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(Buffer.byteLength(JSON.stringify(digest))).toBeLessThanOrEqual(2048);
  });

  it.each([
    { status: "invented_success" },
    { checkedAt: "2026-10-07T02:59:59.000Z" },
    { checkedAt: "2026-10-07T03:00:06.000Z" },
    { checkedAt: "invalid" },
    { trialDecision: "production_approved" },
    { status: ["fresh"] },
    { completedAt: "2026-10-07T03:00:06.000Z" },
  ])("rejects unbound shadow observation metadata %j", async (patch) => {
    const value = {
      ...current,
      multiAgentPatternShadow: {
        status: "fresh",
        checkedAt: current.checkedAt,
        reason: "observed original source",
        experimentId: "original-shadow",
        completedAt: snapshot.observedAt,
        trialDecision: "unverified",
        ...patch,
      },
    };
    await expect(readCentralGovernanceInput(await inputFile(value))).rejects.toThrow(
      "central_governance_input_unavailable_or_invalid",
    );
  });

  it("keeps the original shadow block and cost gap in the bounded decision digest", async () => {
    const value = {
      ...current,
      multiAgentPatternShadow: {
        status: "blocked",
        checkedAt: current.checkedAt,
        experimentId: "original-shadow",
        trialDecision: "unverified",
        trialDecisionReason: "explicit cost basis is missing",
        reason: "original recovery evidence absent",
      },
    };
    const input = await readCentralGovernanceInput(await inputFile(value));
    expect(projectGovernanceDigest(input).shadow).toMatchObject(value.multiAgentPatternShadow);
  });

  it.each([true, undefined])(
    "retains structural failure even when parsed owner ok is %s",
    async (ok) => {
      const input = await readCentralGovernanceInput(
        await inputFile({
          ...current,
          byOwner: {
            green: {
              ...current.byOwner.mindModel,
              id: "green",
              ok: true,
              runReceipt: {
                ...current.byOwner.mindModel.runReceipt,
                owner: "green",
                status: "passed",
              },
            },
            failed: {
              ...current.byOwner.mindModel,
              id: "failed",
              ok,
              runReceipt: {
                ...current.byOwner.mindModel.runReceipt,
                owner: "failed",
                status: "failed",
              },
            },
          },
        }),
      );
      const digest = projectGovernanceDigest(input);
      expect(digest.ownerFailures).toEqual(["failed"]);
      expect((digest.ownerResults as Array<{ ownerId: string }>)[0].ownerId).toBe("failed");
    },
  );

  it("recovers owner verdicts from the original published ownerCommands schema", () => {
    expect(
      extractOwnerTotals({
        ownerCommands: [{ id: "mindModel", ok: true, runReceipt: { status: "passed" } }],
        owners: { mindModel: { ok: false } },
      }),
    ).toEqual({ mindModel: { ok: true, status: "passed", compactOk: false } });
    expect(extractOwnerTotals({ byOwner: null, ownerCommands: [null, { id: 1 }] })).toEqual({});
  });

  it.each([
    { ...current, byOwner: { ...current.byOwner, centralAgent: current.byOwner.mindModel } },
    { ...current, parentRunId: "another-cycle" },
    { ...current, snapshot: { ...snapshot, snapshotId: "another-snapshot" } },
    { ...current, phase: "complete" },
    { ...current, checkedAt: "invalid" },
    { ...current, byOwner: {} },
  ])("rejects missing lineage, self-observation and false final input", async (value) => {
    await expect(readCentralGovernanceInput(await inputFile(value))).rejects.toThrow(
      "central_governance_input_unavailable_or_invalid",
    );
  });

  it("rejects oversized or missing explicit input without reading previous latest", async () => {
    await expect(
      readCentralGovernanceInput(
        await inputFile({ ...current, excessive: "x".repeat(512 * 1024) }),
      ),
    ).rejects.toThrow("central_governance_input_unavailable_or_invalid");
    await expect(
      readCentralGovernanceInput(path.join(os.tmpdir(), "central-input-missing", "missing.json")),
    ).rejects.toThrow("central_governance_input_unavailable_or_invalid");
  });

  it("feeds same-cycle results to the brain while reporting older control-room source time", async () => {
    const input = await readCentralGovernanceInput(await inputFile(current));
    const oldRead = fsp.readFile;
    const read = vi.spyOn(fsp, "readFile").mockImplementation(async (file, options) => {
      if (typeof file === "string" && file.endsWith("lcx-control-room-latest.json")) {
        return JSON.stringify({ generatedAt: "2026-10-07T02:00:00.000Z" });
      }
      if (typeof file === "string" && file.endsWith("lcx-learning-workflow-latest.json")) {
        return "{}";
      }
      if (typeof file === "string" && file.endsWith("lcx-governance-autopilot-latest.json")) {
        throw new Error("should not read old governance");
      }
      return oldRead(file, options);
    });
    try {
      const perceived = await buildPerception(
        [],
        { objective: "current owner evidence", focus: "general" },
        input,
      );
      const propose = vi.fn(async (value: CentralPerception) => {
        expect(value.ownerTotals.mindModel).toMatchObject({ ok: false });
        expect(value.controlRoom.governanceDigest).toMatchObject({
          status: "pre_decision",
          checkedAt: current.checkedAt,
        });
        return {
          kind: "proposed" as const,
          provider: "offline",
          modelId: "fixture",
          plan: { actions: [], note: "saw current owner result" },
        };
      });
      const result = await runCentralHarnessCycle({
        perception: perceived,
        brain: { propose },
        registry: new Map(),
      });
      expect(propose).toHaveBeenCalledTimes(1);
      expect(result.runtimeFreshness).toMatchObject({
        sourceBoundary: "same_cycle_owners_and_published_other_snapshots",
        sources: {
          governance: { sourceObservedAt: current.checkedAt },
          controlRoom: { sourceObservedAt: "2026-10-07T02:00:00.000Z" },
        },
      });
    } finally {
      read.mockRestore();
    }
  });

  it("actual dry-run CLI accepts the bounded handoff and names its pre-decision source", async () => {
    const userHome = await fsp.mkdtemp(path.join(os.tmpdir(), "central-handoff-cli-"));
    centralTestRoots.push(userHome);
    const file = await inputFile(current);
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "scripts/operator/lcx-central-agent.ts",
        "--dry-run",
        "--max-cycles",
        "1",
        "--objective",
        "offline handoff",
        "--focus",
        "general",
        "--governance-input",
        file,
        "--json",
      ],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, LCX_USER_HOME: userHome },
        encoding: "utf8",
        timeout: 30000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const summary = JSON.parse(result.stdout) as { latestRunPath: string; brainReason: string };
    expect(summary.brainReason).toBe("dry_run_no_llm");
    const verified = await readCentralGovernanceInput(file);
    const receipt = JSON.parse(
      await fsp.readFile(summary.latestRunPath, "utf8"),
    ) as CentralRunReceipt;
    expect(receipt.runtimeFreshness).toMatchObject({
      governanceInput: {
        parentRunId: current.parentRunId,
        snapshotId: snapshot.snapshotId,
        sourceSha256: verified.sourceSha256,
        phase: "before_central_decision",
        ownerCount: 1,
      },
      sourceBoundary: "same_cycle_owners_and_published_other_snapshots",
      sources: { governance: { sourceObservedAt: current.checkedAt } },
    });
  });
});
