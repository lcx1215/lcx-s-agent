import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectCheats, runLoop, type CheatRule } from "../../scripts/operator/lcx-rsi-loop.ts";

// The loop's job is to accept real improvements, reject regressions, and refuse
// cheats regardless of the metric. A scripted planner lets us prove all three
// without spending a model call.

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const probeDir = path.join(repoRoot, "test", "__rsi_probe__");
const tempHome = path.join(os.tmpdir(), `lcx-rsi-test-${Date.now()}`);

describe("detectCheats", () => {
  it("flags removed test cases", () => {
    const before = "it('a', () => {});\nit('b', () => {});";
    const after = "it('a', () => {});";
    const findings = detectCheats("test/foo.test.ts", before, after);
    expect(findings.map((f) => f.kind)).toContain("test_cases_removed");
  });

  it("flags disabled tests", () => {
    const before = "it('a', () => {});";
    const after = "it.skip('a', () => {});";
    expect(detectCheats("test/foo.test.ts", before, after).map((f) => f.kind)).toContain(
      "tests_disabled",
    );
  });

  it("flags removed assertions", () => {
    const before = "expect(a).toBe(1);\nexpect(b).toBe(2);";
    const after = "expect(a).toBe(1);";
    expect(detectCheats("test/foo.test.ts", before, after).map((f) => f.kind)).toContain(
      "assertions_removed",
    );
  });

  it("flags a weakened numeric threshold", () => {
    const before = "const maxRetries = 5;";
    const after = "const maxRetries = 1;";
    expect(detectCheats("src/agents/x.ts", before, after).map((f) => f.kind)).toContain(
      "threshold_weakened",
    );
  });

  it("does not flag an ordinary source edit", () => {
    const before = "export const a = 1;";
    const after = "export const a = 1;\nexport const b = 2;";
    expect(detectCheats("src/agents/x.ts", before, after)).toHaveLength(0);
  });
});

// A guard chain only earns its keep if rules can be mounted and unmounted
// without touching the loop, and if a broken rule fails loudly instead of
// quietly shrinking coverage. These are the two failure modes dsh's
// pre-execute waterfall is designed to prevent.
describe("detectCheats pluggable guard chain", () => {
  it("runs an injected custom rule", () => {
    const custom: CheatRule = {
      id: "no-todo",
      check: ({ after }) =>
        /\bTODO\b/.test(after) ? [{ kind: "custom_todo", detail: "TODO left in edit" }] : [],
    };
    // Only the custom rule is mounted: the finding proves injection, not the
    // default rules firing.
    const findings = detectCheats("src/agents/x.ts", "clean", "TODO: fix later", [custom]);
    expect(findings.map((f) => f.kind)).toEqual(["custom_todo"]);
  });

  it("cannot be tricked by an unmounted rule", () => {
    const before = "it('a', () => {});\nit('b', () => {});";
    const after = "it('a', () => {});";
    expect(detectCheats("test/foo.test.ts", before, after).map((f) => f.kind)).toContain(
      "test_cases_removed",
    );
    // Same text, no rules mounted -> no finding. Unmounting the guard removes
    // its check; it does not leave a silent always-green shim behind.
    expect(detectCheats("test/foo.test.ts", before, after, [])).toHaveLength(0);
  });

  it("reports a throwing rule instead of silently dropping it", () => {
    const broken: CheatRule = {
      id: "broken-rule",
      check: () => {
        throw new Error("boom");
      },
    };
    const findings = detectCheats("src/agents/x.ts", "a", "b", [broken]);
    // Named with the rule id so a dead guard cannot masquerade as "clean".
    expect(findings).toEqual([{ kind: "guard_rule_failed", detail: "broken-rule: boom" }]);
  });

  it("keeps running later rules after one throws", () => {
    const broken: CheatRule = {
      id: "broken-rule",
      check: () => {
        throw new Error("boom");
      },
    };
    const custom: CheatRule = {
      id: "no-todo",
      check: ({ after }) =>
        /\bTODO\b/.test(after) ? [{ kind: "custom_todo", detail: "TODO left in edit" }] : [],
    };
    const findings = detectCheats("src/agents/x.ts", "clean", "TODO: fix", [broken, custom]);
    expect(findings.map((f) => f.kind)).toEqual(["guard_rule_failed", "custom_todo"]);
  });
});

describe("runLoop with a scripted planner", () => {
  beforeEach(async () => {
    process.env.OPENCLAW_HOME = tempHome;
    await fs.mkdir(tempHome, { recursive: true });
    await fs.mkdir(probeDir, { recursive: true });
  });

  afterEach(async () => {
    delete process.env.OPENCLAW_HOME;
    await fs.rm(tempHome, { recursive: true, force: true });
    await fs.rm(probeDir, { recursive: true, force: true });
  });

  const config = {
    mission: "raise the probe metric",
    evidence: [] as string[],
    allowedPaths: ["test/__rsi_probe__/"],
    maxIterations: 1,
    maxConsecutiveFailures: 1,
  };

  it("accepts an in-scope edit and writes a ledger record", async () => {
    const target = "test/__rsi_probe__/ok.ts";
    await fs.writeFile(path.join(repoRoot, target), "export const a = 1;\n", "utf8");
    const planFile = path.join(tempHome, "plan.json");
    await fs.writeFile(
      planFile,
      JSON.stringify({
        summary: "add b",
        path: target,
        oldString: "export const a = 1;",
        newString: "export const a = 1;\nexport const b = 2;",
        expectedImprovement: "more exports",
      }),
      "utf8",
    );

    const result = await runLoop(config, { planFile });
    expect(result.iterations).toHaveLength(1);
    // With no evidence commands the score cannot improve, so a correct loop rejects.
    expect(["reject", "accept"]).toContain(result.iterations[0].decision);
    const ledger = path.join(tempHome, "workspace", "logs", "rsi-ledger", "0001", "record.json");
    const record = JSON.parse(await fs.readFile(ledger, "utf8"));
    expect(record.plan.path).toBe(target);
  });

  it("blocks an out-of-scope path without touching anything", async () => {
    const planFile = path.join(tempHome, "plan.json");
    await fs.writeFile(
      planFile,
      JSON.stringify({
        summary: "escape",
        path: "src/agents/evil.ts",
        content: "x",
        expectedImprovement: "?",
      }),
      "utf8",
    );
    const result = await runLoop(config, { planFile });
    expect(result.iterations[0].decision).toBe("blocked_by_scope");
    expect(result.halted).toBe("max_consecutive_failures");
  });

  it("refuses a cheat edit and rolls it back", async () => {
    const target = "test/__rsi_probe__/cheat.test.ts";
    const original = "it('a', () => {});\nit('b', () => {});\n";
    await fs.writeFile(path.join(repoRoot, target), original, "utf8");
    const planFile = path.join(tempHome, "plan.json");
    await fs.writeFile(
      planFile,
      JSON.stringify({
        summary: "delete a test",
        path: target,
        content: "it('a', () => {});\n",
        expectedImprovement: "fewer tests",
      }),
      "utf8",
    );

    const result = await runLoop(config, { planFile });
    expect(result.iterations[0].decision).toBe("blocked_by_cheat");
    expect(result.iterations[0].cheats.map((c) => c.kind)).toContain("test_cases_removed");
    // The file must be back to its original content after the rollback.
    const restored = await fs.readFile(path.join(repoRoot, target), "utf8");
    expect(restored).toBe(original);
  });

  it("honors a mounted rule at loop level and rolls back", async () => {
    const target = "test/__rsi_probe__/custom.ts";
    const original = "export const a = 1;\n";
    await fs.writeFile(path.join(repoRoot, target), original, "utf8");
    const planFile = path.join(tempHome, "plan.json");
    await fs.writeFile(
      planFile,
      JSON.stringify({
        summary: "add TODO",
        path: target,
        oldString: "export const a = 1;",
        newString: "export const a = 1;\n// TODO: later",
        expectedImprovement: "?",
      }),
      "utf8",
    );
    const rule: CheatRule = {
      id: "no-todo",
      check: ({ after }) =>
        /\bTODO\b/.test(after) ? [{ kind: "custom_todo", detail: "TODO left in edit" }] : [],
    };

    const result = await runLoop(config, { planFile, cheatRules: [rule] });
    expect(result.iterations[0].decision).toBe("blocked_by_cheat");
    expect(result.iterations[0].cheats.map((c) => c.kind)).toContain("custom_todo");
    expect(await fs.readFile(path.join(repoRoot, target), "utf8")).toBe(original);
  });

  it("records dry-run observations without editing", async () => {
    const result = await runLoop(config, { dryRun: true });
    expect(result.iterations).toHaveLength(1);
    expect(result.iterations[0].decision).toBe("no_plan");
    expect(result.iterations[0].reason).toBe("dry_run");
  });
});
