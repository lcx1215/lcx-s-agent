import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { appendFinanceBars } from "../finance-bar-ledger.js";
import { financeResearchScoredPath, financeTuningProposalsPath } from "../finance-state-dir.js";
import { runFinanceTuningLifecycle } from "../finance-tuning-lifecycle.js";
import { compactReceipts, runCentralHarnessCycle } from "./harness-loop.js";
import { buildCentralToolCatalog } from "./model-brain.js";
import { executeOwnedProcess } from "./owned-process.js";
import {
  CENTRAL_CAPABILITY_OWNER_IDS,
  CENTRAL_SELF_REPAIR_OWNER_IDS,
  createCentralToolRegistry,
} from "./tool-registry.js";
import type { CentralPerception, CentralToolSpec } from "./types.js";

it("propagates cancellation through the registered position ledger reader", async () => {
  const controller = new AbortController();
  const reason = new Error("ledger caller cancelled");
  controller.abort(reason);
  const reader = createCentralToolRegistry({ workspaceDir: "/unused-cancelled-fixture" }).get(
    "finance_position_ledger_read",
  )!;
  await expect(reader.execute({}, controller.signal)).rejects.toBe(reason);
});

it("carries exact bar-source comparison through the registered reader into the next decision", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "central-bar-source-"));
  const source = {
    origin: "retained-eod-history",
    sourceUrlOrArtifact: `https://example.test/original-daily-history?instrument=WBD&scope=${"x".repeat(50)}`,
  };
  const bars = Array.from({ length: 25 }, (_, index) => ({
    date: `2026-09-${String(index + 1).padStart(2, "0")}`,
    open: 30.15,
    high: 31.15,
    low: 29.15,
    close: Number((30.15 + index / 100).toFixed(2)),
    volume: 13_708_348,
  }));
  const directory = path.join(root, "state", "finance");
  try {
    await appendFinanceBars(directory, {
      instrument: "WBD",
      derivation: "ohlcv",
      observedAt: "2026-09-26T00:00:00Z",
      provenance: source,
      bars,
    });
    await appendFinanceBars(directory, {
      instrument: "WBD",
      derivation: "ohlcv",
      observedAt: "2026-09-26T01:00:00Z",
      provenance: { origin: "other", sourceUrlOrArtifact: "fixture://other" },
      // 30.39 vs 30.5 is ~0.36%, below the 0.5% vendor-basis tolerance and
      // deliberately NOT a divergence. Use a clearly divergent close so the
      // all-source disagreement detection is actually exercised.
      bars: [{ ...bars[24], high: 31.6, close: 31.5 }],
    });
    const registry = createCentralToolRegistry({ workspaceDir: root });
    const args = {
      action: "read",
      instrument: "WBD",
      asOf: "2026-09-27T00:00:00Z",
      source,
      limit: 25,
    };
    const spec = registry.get("finance_bar_ledger")!;
    expect(spec.inputKeys).toContain("source");
    const catalog = buildCentralToolCatalog([...registry.values()]);
    expect(spec.approve(args)).toEqual({ ok: true });
    expect(spec.approve({ ...args, action: "append" }).ok).toBe(false);
    expect(spec.approve({ ...args, directory }).ok).toBe(false);
    const perception = {
      observedAt: args.asOf,
      ownerTotals: {},
      controlRoom: {},
      backlog: [],
      boundaries: [],
    };
    const first = await runCentralHarnessCycle({
      perception,
      registry,
      brain: {
        propose: async () => ({
          kind: "proposed",
          provider: "offline-fixture",
          modelId: "scripted-consumer",
          plan: { actions: [{ ownerId: spec.ownerId, args }], note: "read exact retained source" },
        }),
      },
    });
    expect(first.steps[0].outcome).toMatchObject({
      sourceSelection: {
        requested: source,
        matchedRecordCount: 1,
        excludedRecordCount: 1,
        allSourcesDivergentDateCount: 1,
      },
      divergentDates: [],
    });
    expect(first.steps[0].outcomeDroppedKeys).not.toContain("sourceSelection");
    const backlog = compactReceipts([first], 10);
    const decide = vi.fn(async (seen: CentralPerception) => {
      const carried = (seen.backlog as ReturnType<typeof compactReceipts>)[0].outcomes[0];
      expect(seen.backlog).toEqual(compactReceipts([first], 10));
      const outcome = carried.outcome!;
      expect(outcome.sourceSelection).toEqual(first.steps[0].outcome?.sourceSelection);
      expect(outcome.headRef).toBe(first.steps[0].outcome?.headRef);
      expect(carried.args?.source).toEqual(source);
      const selection = outcome.sourceSelection as { allSourcesDivergentDateCount?: number };
      return {
        kind: "proposed" as const,
        provider: "offline-fixture",
        modelId: "scripted-consumer",
        plan: {
          actions: [],
          note:
            (selection.allSourcesDivergentDateCount ?? 0)
              ? "require source-equivalence evidence before judging"
              : "no retained cross-source conflict",
        },
      };
    });
    const second = await runCentralHarnessCycle({
      perception: { ...perception, backlog },
      registry,
      brain: { propose: decide },
    });
    expect(second.brainCall.note).toBe("require source-equivalence evidence before judging");
    expect(decide).toHaveBeenCalledOnce();
    expect(catalog).toContain("source={origin, sourceUrlOrArtifact}");
    const missing = await spec.execute(
      { ...args, source: { ...source, sourceUrlOrArtifact: "fixture://missing" } },
      new AbortController().signal,
    );
    expect(missing).toMatchObject({
      status: "empty_for_filter",
      returnedBarCount: 0,
      sourceSelection: { matchedRecordCount: 0, excludedRecordCount: 2 },
    });
    const unfiltered = await spec.execute(
      { action: "read", instrument: "WBD", asOf: args.asOf, limit: 25 },
      new AbortController().signal,
    );
    expect(unfiltered).toMatchObject({ divergentDates: ["WBD@2026-09-25"] });
    expect(unfiltered).not.toHaveProperty("sourceSelection");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("binds declared workspace inputs to the trusted host while refusing model-selected roots", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "central-recall-host-"));
  try {
    const runDir = path.join(root, "state", "finance-research-runs", "host-only-run");
    await fs.mkdir(runDir, { recursive: true });
    await fs.writeFile(path.join(runDir, "runtime.json"), JSON.stringify({ source: "host-root" }));
    const registry = createCentralToolRegistry({ workspaceDir: root });
    const reader = registry.get("finance_research_runs_read")!;
    expect(reader.approve({ action: "list" })).toEqual({ ok: true });
    expect(reader.approve({ action: "list", workspaceDir: os.tmpdir() }).ok).toBe(false);
    expect(reader.inputKeys).not.toContain("workspaceDir");
    expect(reader.inputKeys).toContain("field");
    const signal = new AbortController().signal;
    const listing = await reader.execute({ action: "list" }, signal);
    expect(listing).toMatchObject({ available: true, runs: [{ id: "host-only-run" }] });
    expect(await reader.execute({ action: "read", run: "host-only-run" }, signal)).toMatchObject({
      available: true,
      json: { source: "host-root" },
    });
    expect(
      await reader.execute({ action: "read", run: "host-only-run", field: "/source" }, signal),
    ).toMatchObject({
      available: true,
      selectedValue: "host-root",
      selectionComplete: true,
      truncated: false,
      sourceBytes: Buffer.byteLength(JSON.stringify({ source: "host-root" })),
    });
    expect(
      await registry
        .get("quant_math")!
        .execute({ action: "beta", series: [2, 4, 6], benchmark: [1, 2, 3] }, signal),
    ).toMatchObject({ beta: 2 });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")(
  "cleans an owner and TERM-resistant grandchild before settlement, without another dispatch",
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "central-owner-tree-"));
    const ready = path.join(root, "pids.json");
    const controller = new AbortController();
    let pids: number[] = [];
    try {
      const source = `const {spawn}=require('node:child_process');const fs=require('node:fs');
const child=spawn(process.execPath,['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:'ignore'});
process.on('SIGTERM',()=>{});fs.writeFileSync(process.argv[1],JSON.stringify([process.pid,child.pid]));setInterval(()=>{},1000);`;
      const execute = vi.fn(async (_args, signal: AbortSignal) => {
        return executeOwnedProcess(process.execPath, ["-e", source, ready], {
          cwd: root,
          env: process.env,
          maxBuffer: 1024,
          signal,
        });
      });
      const spec: CentralToolSpec = {
        ownerId: "fixture",
        name: "fixture",
        label: "fixture",
        description: "fixture",
        boundary: [],
        allowedSideEffects: [],
        approve: () => ({ ok: true }),
        execute,
      };
      const pending = runCentralHarnessCycle({
        perception: {
          observedAt: new Date().toISOString(),
          ownerTotals: {},
          controlRoom: {},
          backlog: [],
          boundaries: [],
        },
        brain: {
          propose: async () => ({
            kind: "proposed",
            provider: "fixture",
            modelId: "fixture",
            plan: { actions: [{ ownerId: "fixture" }, { ownerId: "fixture" }], note: "fixture" },
          }),
        },
        registry: new Map([["fixture", spec]]),
        signal: controller.signal,
      });
      for (let attempt = 0; attempt < 200; attempt++) {
        try {
          pids = JSON.parse(await fs.readFile(ready, "utf8"));
          break;
        } catch {
          await delay(20);
        }
      }
      expect(pids).toHaveLength(2);
      controller.abort(new Error("fixture cancelled"));
      const receipt = await pending;
      expect(execute).toHaveBeenCalledTimes(1);
      expect(receipt.steps[0].failureReason).toContain("process_group_cleanup_confirmed");
      expect(receipt.nextAction).toBe("halt_and_report");
      for (const pid of pids) {
        expect(() => process.kill(pid, 0)).toThrow();
      }
    } finally {
      controller.abort();
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  10_000,
);

it("preserves successful output and nonzero owner receipts", async () => {
  const options = {
    cwd: os.tmpdir(),
    env: process.env,
    maxBuffer: 1024,
    signal: new AbortController().signal,
  };
  await expect(
    executeOwnedProcess(process.execPath, ["-e", 'process.stdout.write("正常")'], options),
  ).resolves.toEqual({ stdout: "正常" });
  await expect(
    executeOwnedProcess(
      process.execPath,
      ["-e", "process.stdout.write(JSON.stringify({ok:false}));process.exitCode=1"],
      options,
    ),
  ).rejects.toMatchObject({ code: 1, stdout: '{"ok":false}' });
});

it("carries canonical calibration proposal contents into the next central decision without proposal authority", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "central-tuning-proposal-"));
  const directory = path.join(root, "state", "finance");
  try {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(
      financeResearchScoredPath(directory),
      Array.from({ length: 5 }, () => JSON.stringify({ conviction: 0.7, outcome: 1 })).join("\n") +
        "\n",
    );
    const produced = runFinanceTuningLifecycle({ directory, generatedAt: "2026-10-13T00:00:00Z" });
    expect(produced.newlyRecorded).toBe(1);
    expect(produced.paperExecutionPromotion.status).toBe("blocked");
    const before = await fs.readFile(financeTuningProposalsPath(directory));
    const registry = createCentralToolRegistry({ workspaceDir: root });
    const spec = registry.get("finance_tuning_proposal")!;
    expect(spec.allowedSideEffects).toEqual(["local_read"]);
    expect(spec.inputKeys).toEqual(["action"]);
    expect(spec.approve({ action: "list" })).toEqual({ ok: true });
    for (const args of [
      { action: "propose" },
      { action: "list", workspaceDir: os.tmpdir() },
      { action: "list", accountId: "foreign-account" },
      { action: "list", source: "fixture://foreign" },
      { action: "list", asOf: "2027-01-01" },
    ]) {
      expect(spec.approve(args).ok).toBe(false);
    }
    expect(createCentralToolRegistry().get(spec.ownerId)!.approve({ action: "list" }).ok).toBe(
      false,
    );
    const perception = {
      observedAt: "2026-10-13T00:00:00Z",
      ownerTotals: {},
      controlRoom: {},
      backlog: [],
      boundaries: [],
    };
    const first = await runCentralHarnessCycle({
      perception,
      registry,
      brain: {
        propose: async () => ({
          kind: "proposed",
          provider: "offline-fixture",
          modelId: "scripted-consumer",
          plan: {
            actions: [{ ownerId: spec.ownerId, args: { action: "list" } }],
            note: "read retained proposal",
          },
        }),
      },
    });
    expect(first.steps[0].outcome).toMatchObject({
      count: 1,
      proposals: produced.proposal.proposals,
    });
    const backlog = compactReceipts([first], 10);
    const second = await runCentralHarnessCycle({
      perception: { ...perception, backlog },
      registry,
      brain: {
        propose: async (seen) => {
          expect(seen.backlog).toEqual(backlog);
          const outcome = backlog[0].outcomes[0].outcome;
          expect(outcome).toMatchObject({
            proposals: [
              {
                proposed: 0.7,
                sampleCount: 5,
                scope: "forecast_calibration_only",
                evidence: produced.proposal.proposals[0].evidence,
              },
            ],
          });
          return {
            kind: "proposed",
            provider: "offline-fixture",
            modelId: "scripted-consumer",
            plan: {
              actions: [],
              note: `review forecast floor ${produced.proposal.proposals[0].proposed}; paper promotion remains blocked`,
            },
          };
        },
      },
    });
    expect(second.brainCall.note).toBe(
      "review forecast floor 0.7; paper promotion remains blocked",
    );
    expect(await fs.readFile(financeTuningProposalsPath(directory))).toEqual(before);
    const aborted = new AbortController();
    aborted.abort();
    await expect(spec.execute({ action: "list" }, aborted.signal)).rejects.toThrow();
    await fs.writeFile(
      financeTuningProposalsPath(directory),
      '{"scope":"execution","proposed":0.7}\nnot-json\n',
    );
    expect(await spec.execute({ action: "list" }, new AbortController().signal)).toMatchObject({
      count: 0,
      proposals: [],
    });
    await fs.unlink(financeTuningProposalsPath(directory));
    expect(await spec.execute({ action: "list" }, new AbortController().signal)).toMatchObject({
      count: 0,
      proposals: [],
    });
    if (process.env.LCX_CENTRAL_PROPOSAL_PROOF_DIR) {
      await fs.mkdir(process.env.LCX_CENTRAL_PROPOSAL_PROOF_DIR, { recursive: true });
      await fs.writeFile(
        path.join(process.env.LCX_CENTRAL_PROPOSAL_PROOF_DIR, "native-consumption.json"),
        JSON.stringify(
          {
            produced,
            originalProposalBytes: before.toString("utf8"),
            first,
            backlog,
            second,
            boundary: "scripted_local_consumer_not_natural_adoption_or_promotion",
          },
          null,
          2,
        ) + "\n",
      );
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("registers code_edit/code_verify as gated self-repair capabilities kept out of the auto-dispatch set", () => {
  const registry = createCentralToolRegistry({ workspaceDir: "/unused-self-repair-fixture" });
  const edit = registry.get("code_edit")!;
  const verify = registry.get("code_verify")!;
  expect(edit).toBeDefined();
  expect(verify).toBeDefined();

  // Write capability is declared honestly and only on the edit tool.
  expect(edit.allowedSideEffects).toEqual(["local_write"]);
  expect(verify.allowedSideEffects).toEqual(["local_compute"]);
  expect(edit.boundary).toContain("delegates_to_canonical_gated_editor");
  expect(verify.boundary).toContain("delegates_to_canonical_verification_runner");

  // Critical safety invariant: the cheap plan-only heartbeat dispatches only
  // CENTRAL_CAPABILITY_OWNER_IDS. A source-writing tool must never be in it.
  expect(CENTRAL_CAPABILITY_OWNER_IDS).not.toContain("code_edit");
  expect(CENTRAL_CAPABILITY_OWNER_IDS).not.toContain("code_verify");
  expect(CENTRAL_SELF_REPAIR_OWNER_IDS).toEqual(["code_edit", "code_verify"]);

  // Strict key allowlist: authority-seeking keys are refused, and code-text
  // containing `--write` is NOT treated as a CLI escalation (no escalationReason).
  expect(
    edit.approve({ path: "src/agents/foo.ts", reason: "fix", oldString: "a", newString: "b" }),
  ).toEqual({ ok: true });
  expect(
    edit.approve({
      path: "src/agents/foo.ts",
      reason: "fix",
      content: "--write execute trade\nconst x=1",
    }),
  ).toEqual({ ok: true });
  expect(
    edit.approve({ path: "src/agents/foo.ts", reason: "fix", content: "x", live: true }).ok,
  ).toBe(false);
  expect(
    edit.approve({ path: "src/agents/foo.ts", reason: "fix", content: "x", execute: true }).ok,
  ).toBe(false);
  expect(
    edit.approve({ path: "src/agents/foo.ts", reason: "fix", content: "x", apply: true }).ok,
  ).toBe(false);
  expect(edit.approve({ path: "src/agents/foo.ts", reason: "fix", oldString: "a" }).ok).toBe(false);
  expect(
    edit.approve({
      path: "src/agents/foo.ts",
      reason: "fix",
      content: "x",
      oldString: "a",
      newString: "b",
    }).ok,
  ).toBe(false);
  expect(edit.approve({ path: "", reason: "fix", content: "x" }).ok).toBe(false);
  expect(edit.approve({ path: "src/a.ts", reason: "", content: "x" }).ok).toBe(false);

  expect(verify.approve({ commands: ["pnpm vitest run test/foo.test.ts"] })).toEqual({ ok: true });
  expect(verify.approve({ commands: [], timeoutMs: 5_000 }).ok).toBe(false);
  expect(
    verify.approve({ commands: ["pnpm vitest run test/foo.test.ts"], timeoutMs: 60_000 }),
  ).toEqual({ ok: true });
  expect(verify.approve({ commands: ["x"], timeoutMs: 10 }).ok).toBe(false);
  expect(verify.approve({ commands: ["x"], write: true }).ok).toBe(false);
  expect(verify.approve({ commands: ["x"], live: true }).ok).toBe(false);

  // The catalog the brain sees is the same registry the gate uses.
  const catalog = buildCentralToolCatalog([...registry.values()]);
  const table = JSON.parse(catalog.split("\n")[1]) as { rows: unknown[][] };
  const editRow = table.rows.find((row) => row[0] === "code_edit");
  const verifyRow = table.rows.find((row) => row[0] === "code_verify");
  expect(editRow?.[4]).toEqual(["local_write"]);
  expect(editRow?.[2]).toEqual(
    expect.arrayContaining(["path", "oldString", "newString", "reason"]),
  );
  expect(verifyRow?.[2]).toEqual(expect.arrayContaining(["commands", "timeoutMs"]));
});

it("code_edit/code_verify delegate to the canonical operators and read the operator's own verdict", async () => {
  const calls: Array<{ file: string; args: string[]; stdin: string }> = [];
  type Receipt = { stdout: string; stderr: string; code: number | null };
  const responses: Receipt[] = [
    {
      stdout: JSON.stringify({ verdict: "applied", runId: "gedit-test", exitCode: 0 }),
      stderr: "",
      code: 0,
    },
    {
      stdout: JSON.stringify({ verdict: "denied", why: "hard_denied_boundary_path" }),
      stderr: "",
      code: 3,
    },
    { stdout: JSON.stringify({ ok: true, passed: 2, failed: 0, skipped: 0 }), stderr: "", code: 0 },
  ];
  // One implementation records every call and pops its queued response, so a
  // later call never bypasses the recording side effect (mockResolvedValueOnce
  // replaces the implementation entirely and would hide the call).
  const stdinExecutor = vi.fn(
    async (file: string, args: readonly string[], stdin: string): Promise<Receipt> => {
      calls.push({ file, args: [...args], stdin });
      return responses.shift() ?? { stdout: "{}", stderr: "", code: 1 };
    },
  );
  const registry = createCentralToolRegistry({ stdinExecutor });
  const signal = new AbortController().signal;

  const edit = await registry
    .get("code_edit")!
    .execute(
      {
        path: "src/agents/foo.ts",
        reason: "fix",
        oldString: "const a = 1;",
        newString: "const a = 2;",
      },
      signal,
    );
  expect(calls[0].args.some((a) => a.endsWith("lcx-gated-edit.ts"))).toBe(true);
  expect(calls[0].args).toContain("--apply");
  const payload = JSON.parse(calls[0].stdin);
  expect(payload).toMatchObject({ path: "src/agents/foo.ts", oldString: "const a = 1;" });
  expect(payload).not.toHaveProperty("content");
  expect(edit).toMatchObject({ verdict: "applied", observedOk: true });

  // A denied write is a red-light RESULT, not a thrown transport error.
  const denied = await registry
    .get("code_edit")!
    .execute({ path: "state/finance/ledger.jsonl", reason: "no", content: "x" }, signal);
  expect(denied).toMatchObject({ verdict: "denied", observedOk: false, exitCode: 3 });

  const verify = await registry
    .get("code_verify")!
    .execute(
      { commands: ["pnpm vitest run test/foo.test.ts", "pnpm tsgo --noEmit"], timeoutMs: 30_000 },
      signal,
    );
  const last = calls.at(-1)!;
  expect(last.args.some((a) => a.endsWith("lcx-verification-runner.ts"))).toBe(true);
  expect(last.args).toContain("--json");
  expect(last.args).toContain("--timeout-ms");
  expect(verify).toMatchObject({ ok: true, observedOk: true });
});

it("registers the durable wake capability with a host-owned, bounded request gate", () => {
  const wake = createCentralToolRegistry({ workspaceDir: "/unused-wake-fixture" }).get(
    "finance_wake",
  );
  expect(wake).toBeDefined();
  if (!wake) {
    return;
  }
  // The model may schedule a follow-up; it may not choose the book.
  expect(wake.approve({ directory: "/tmp/elsewhere", reason: "r" }).ok).toBe(false);
  // A wake carries no execution authority, so it must not accept trading args.
  expect(wake.approve({ reason: "r", place: true }).ok).toBe(false);
  expect(wake.approve({ reason: "" }).ok).toBe(false);
  expect(wake.approve({ reason: "r", mode: "live" }).ok).toBe(false);
  // The harness keeps the full scheduling surface; the cycle's own gate decides
  // whether day/night may actually place an order.
  expect(wake.approve({ reason: "r", mode: "day" }).ok).toBe(true);
  expect(wake.approve({ reason: "r", mode: "night" }).ok).toBe(true);
  expect(wake.approve({ reason: "r", mode: "maintenance" }).ok).toBe(true);
  expect(
    wake.approve({
      reason: "r",
      dueAt: new Date(Date.now() + 8 * 24 * 60 * 60 * 1_000).toISOString(),
    }).ok,
  ).toBe(false);
  expect(wake.approve({ reason: "observe the book after settlement" }).ok).toBe(true);
});
