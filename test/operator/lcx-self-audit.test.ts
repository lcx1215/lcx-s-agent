import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkEvidenceAvailability,
  checkRuntimeCodeDrift,
  runSelfAudit,
} from "../../scripts/operator/lcx-self-audit.ts";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The audit must not be decorative. These tests exercise it against the real
// workspace, where the tool surface and run ledger genuinely exist.

describe("self audit", () => {
  it("returns a well-formed report with evidence on every finding", async () => {
    const report = await runSelfAudit();
    expect(report.schemaVersion).toBe("lcx_self_audit_v1");
    expect(report.boundary).toBe("read_only_self_audit");
    expect(Array.isArray(report.findings)).toBe(true);
    expect(report.counts.error + report.counts.warn + report.counts.info).toBe(
      report.findings.length,
    );
    for (const finding of report.findings) {
      expect(finding.claim.length).toBeGreaterThan(0);
      expect(finding.reality.length).toBeGreaterThan(0);
      expect(finding.evidence.length).toBeGreaterThan(0);
      for (const ev of finding.evidence) {
        expect(ev.source.length).toBeGreaterThan(0);
        expect(ev.detail.length).toBeGreaterThan(0);
      }
    }
  });

  it("sees all seven declared gated_edit tools as present", async () => {
    // A false "declared tool absent" would be worse than no audit at all.
    const report = await runSelfAudit();
    const toolFinding = report.findings.find((f) => f.kind === "declared_tool_absent");
    expect(toolFinding).toBeUndefined();
  });

  it("does not invent a false_success on night settlement runs", async () => {
    const report = await runSelfAudit();
    const falseSuccess = report.findings.find((f) => f.kind === "false_success");
    // If present, every cited record must be a day run with no output at all.
    for (const ev of falseSuccess?.evidence ?? []) {
      expect(ev.detail).toContain("day");
    }
  });

  it("cites both the claimed and actual source when it flags a stale pipeline", async () => {
    const report = await runSelfAudit();
    const stale = report.findings.find((f) => f.kind === "false_green_knowledge_pipeline");
    if (!stale) {
      // The pipeline may have been repaired; absence is not a failure.
      return;
    }
    expect(stale.severity).toBe("error");
    expect(stale.reality).toContain("days newer");
    expect(stale.evidence.length).toBeGreaterThanOrEqual(3);
    expect(stale.evidence.some((e) => e.source.includes("lcx-local-operator-latest.json"))).toBe(
      true,
    );
    expect(
      stale.evidence.some((e) => e.source.includes("lcx-memory-sedimentation-latest.md")),
    ).toBe(true);
  });
});

describe("runtime code drift detection", () => {
  function runGit(cwd: string, args: string[]): string {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  }

  function makeRepo() {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-self-audit-git-"));
    tmpDirs.push(repoRoot);
    runGit(repoRoot, ["init", "-q"]);
    runGit(repoRoot, ["config", "user.email", "fixture@example.com"]);
    runGit(repoRoot, ["config", "user.name", "Fixture"]);
    runGit(repoRoot, ["config", "commit.gpgsign", "false"]);
    const identityPath = path.join(repoRoot, "runtime-identity.json");
    const commit = (files: Record<string, string>, message: string): string => {
      for (const [name, content] of Object.entries(files)) {
        const target = path.join(repoRoot, name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      }
      runGit(repoRoot, ["add", "-A"]);
      runGit(repoRoot, ["commit", "-q", "-m", message]);
      return runGit(repoRoot, ["rev-parse", "HEAD"]);
    };
    const options = (gitHead: string) => {
      fs.writeFileSync(identityPath, JSON.stringify({ gitHead }));
      return { identityPath, repoRoot };
    };
    return { repoRoot, commit, options };
  }

  it("does not flag a doc-only commit ahead of the recorded identity", async () => {
    const repo = makeRepo();
    const base = repo.commit({ "src/agents/loaded.ts": "export const value = 1;\n" }, "base");
    repo.commit({ "README.md": "docs only\n" }, "docs");
    const findings: Parameters<typeof checkRuntimeCodeDrift>[0] = [];
    await checkRuntimeCodeDrift(findings, repo.options(base));
    expect(findings).toHaveLength(0);
  });

  it("flags loaded-source changes since the identity commit", async () => {
    const repo = makeRepo();
    const base = repo.commit({ "README.md": "base\n" }, "base");
    repo.commit({ "src/agents/loaded.ts": "export const value = 2;\n" }, "loaded change");
    const findings: Parameters<typeof checkRuntimeCodeDrift>[0] = [];
    await checkRuntimeCodeDrift(findings, repo.options(base));
    expect(findings).toHaveLength(1);
    expect(findings[0].kind).toBe("runtime_code_drift");
    expect(findings[0].severity).toBe("warn");
    expect(findings[0].evidence.length).toBeGreaterThanOrEqual(2);
  });

  it("does not flag a change to an independent operator CLI as resident code drift", async () => {
    const repo = makeRepo();
    const base = repo.commit({ "README.md": "base\n" }, "base");
    repo.commit({ "scripts/operator/lcx-mind-model.ts": "export {};\n" }, "operator cli");
    const findings: Parameters<typeof checkRuntimeCodeDrift>[0] = [];
    await checkRuntimeCodeDrift(findings, repo.options(base));
    expect(findings).toHaveLength(0);
  });
});

describe("evidence availability detection", () => {
  function tempPath(name: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-evidence-"));
    tmpDirs.push(dir);
    return path.join(dir, name);
  }

  it("flags a missing required evidence file instead of silently going blind", async () => {
    const missing = tempPath("never-created.jsonl");
    const findings: Parameters<typeof checkEvidenceAvailability>[0] = [];
    await checkEvidenceAvailability(findings, { required: [missing], optional: [] });
    expect(findings).toHaveLength(1);
    expect(findings[0].kind).toBe("evidence_unavailable");
    expect(findings[0].severity).toBe("error");
    expect(findings[0].reality).toContain("blind");
  });

  it("tolerates an absent optional source but flags one that exists and is unreadable", async () => {
    const absent = tempPath("no-cron.json");
    const findingsA: Parameters<typeof checkEvidenceAvailability>[0] = [];
    await checkEvidenceAvailability(findingsA, { required: [], optional: [absent] });
    expect(findingsA).toHaveLength(0);

    // A directory read as a file yields EISDIR — present but not readable as JSON.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-evidence-dir-"));
    tmpDirs.push(dir);
    const findingsB: Parameters<typeof checkEvidenceAvailability>[0] = [];
    await checkEvidenceAvailability(findingsB, { required: [dir], optional: [] });
    expect(findingsB).toHaveLength(1);
    expect(findingsB[0].evidence[0].detail).toContain("unreadable");
  });

  it("does not flag evidence that is present and readable", async () => {
    const present = tempPath("runs.jsonl");
    fs.writeFileSync(present, "{}\n");
    const findings: Parameters<typeof checkEvidenceAvailability>[0] = [];
    await checkEvidenceAvailability(findings, { required: [present], optional: [] });
    expect(findings).toHaveLength(0);
  });
});
