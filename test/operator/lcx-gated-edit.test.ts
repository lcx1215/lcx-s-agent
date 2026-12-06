import { describe, expect, it } from "vitest";
import { activationFor, classifyPath } from "../../scripts/operator/lcx-gated-edit.ts";

describe("gated edit path boundary", () => {
  describe("hard-denied boundaries (non-negotiable)", () => {
    it.each([
      "state/finance/claims.jsonl",
      "state/finance/execution-safety-abc.jsonl",
      "state/finance/trade-journal.jsonl",
      "state/finance/placed-orders.jsonl",
      "scripts/operator/finance-credentials.env",
      "some/secret-store.ts",
      "src/agents/apikey-handler.ts",
      "/Users/liuchengxu/.openclaw/openclaw.json",
      "memory/protected-summary.md",
      "state/finance/runtime-identity.json",
      "~/.openclaw/model-provider-cooldowns/abc.json",
    ])("denies %s", (input) => {
      const verdict = classifyPath(input);
      expect(verdict.verdict).toBe("denied");
      expect(verdict.why).toBe("hard_denied_boundary_path");
      expect(verdict.resolved).toBeNull();
    });
  });

  describe("allowed write roots", () => {
    it.each([
      "src/agents/new-tool.ts",
      "scripts/operator/lcx-new-probe.ts",
      "test/operator/new.test.ts",
      "ops/architecture/new-doc.md",
      "docs/guide.md",
      "workspace:MEMORY.md",
      "workspace:memory/2026-12-05.md",
      "workspace:memory/new-cognition.md",
    ])("allows %s", (input) => {
      const verdict = classifyPath(input);
      expect(verdict.verdict).toBe("applied");
      expect(verdict.resolved).toBeTruthy();
    });
  });

  describe("not-in-allowlist is denied by default", () => {
    it.each(["README.md", "package.json", "vitest.config.ts", "node_modules/x/index.js"])(
      "denies %s",
      (input) => {
        expect(classifyPath(input).verdict).toBe("denied");
      },
    );
  });

  it("rejects path traversal outside the repo", () => {
    expect(classifyPath("../../etc/passwd").verdict).toBe("denied");
  });

  it("distinguishes allow reason from deny reason", () => {
    expect(classifyPath("src/agents/x.ts").why).toBe("allowed_repo_source");
    expect(classifyPath("workspace:MEMORY.md").why).toBe("allowed_workspace_memory");
    expect(classifyPath("package.json").why).toBe("repo_path_not_in_allowlist");
  });

  describe("activation hint (edit is not the same as live)", () => {
    it("requires restarting both long-lived processes for src/agents edits", () => {
      const a = activationFor("src/agents/foo.ts");
      expect(a.restartRequired).toBe(true);
      expect(a.targets).toContain("ai.openclaw.serve");
      expect(a.targets).toContain("ai.lcx.finance.scheduler");
    });

    it("requires only the scheduler for operator script edits", () => {
      const a = activationFor("scripts/operator/lcx-foo.ts");
      expect(a.restartRequired).toBe(true);
      expect(a.targets).toEqual(["ai.lcx.finance.scheduler"]);
    });

    it("does not require a restart for memory, docs or tests", () => {
      for (const p of [
        "workspace:memory/2026-12-05.md",
        "MEMORY.md",
        "docs/x.md",
        "test/x.test.ts",
      ]) {
        expect(activationFor(p).restartRequired).toBe(false);
      }
    });

    it("does not claim a restart for a denied write", () => {
      expect(activationFor(null).restartRequired).toBe(false);
    });
  });

  it("never guesses whether MEMORY.md means repo or workspace", () => {
    // Both paths exist; bare input is treated as repo-relative and rejected
    // because the repo root has no allowlisted MEMORY.md write. The explicit
    // workspace: prefix is the only way to target the agent memory surface.
    expect(classifyPath("MEMORY.md").verdict).toBe("denied");
    expect(classifyPath("memory/2026-12-05.md").verdict).toBe("denied");
    expect(classifyPath("workspace:memory/2026-12-05.md").verdict).toBe("applied");
  });
});
