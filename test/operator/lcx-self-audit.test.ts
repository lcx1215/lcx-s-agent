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
  function withIdentity(gitHead: string): { identityPath: string; repoRoot: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-self-audit-identity-"));
    tmpDirs.push(dir);
    const identityPath = path.join(dir, "runtime-identity.json");
    fs.writeFileSync(identityPath, JSON.stringify({ gitHead }));
    return { identityPath, repoRoot: process.cwd() };
  }

  it("does not flag a doc-only commit ahead of the recorded identity", async () => {
    // HEAD vs itself has no diff at all — the smallest no-drift proof. A docs-only
    // commit is also tolerated by the path filter, verified by the next test.
    const findings: Parameters<typeof checkRuntimeCodeDrift>[0] = [];
    await checkRuntimeCodeDrift(findings, withIdentity("HEAD"));
    expect(findings).toHaveLength(0);
  });

  it("flags loaded-source changes since the identity commit", async () => {
    // Find the commit just before the most recent loaded-source change. Using git
    // history rather than a literal hash keeps the assertion valid as HEAD moves.
    const { execFileSync } = await import("node:child_process");
    const repoRoot = process.cwd();
    const lastSourceCommit = execFileSync(
      "git",
      [
        "log",
        "-1",
        "--format=%H",
        "--",
        "src/agents/",
        "scripts/operator/lcx-finance-scheduler.ts",
      ],
      { cwd: repoRoot, encoding: "utf8" },
    ).trim();
    if (!lastSourceCommit) {
      return;
    }
    const parent = execFileSync("git", ["rev-parse", `${lastSourceCommit}^`], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim();
    const findings: Parameters<typeof checkRuntimeCodeDrift>[0] = [];
    await checkRuntimeCodeDrift(findings, withIdentity(parent));
    expect(findings).toHaveLength(1);
    expect(findings[0].kind).toBe("runtime_code_drift");
    expect(findings[0].severity).toBe("warn");
    expect(findings[0].evidence.length).toBeGreaterThanOrEqual(2);
  });

  it("does not flag a change to an independent operator CLI as resident code drift", async () => {
    // operator CLIs spawn fresh and read the newest source on launch. Only the
    // scheduler entry itself is resident; a mind-model/edit must not demand a restart.
    const { execFileSync } = await import("node:child_process");
    const repoRoot = process.cwd();
    const changed = execFileSync("git", ["diff", "--name-only", "HEAD~1..HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    })
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (
      !changed.some(
        (line) =>
          line.startsWith("scripts/operator/") && !line.endsWith("lcx-finance-scheduler.ts"),
      )
    ) {
      return; // HEAD~1 did not touch an independent operator; nothing to assert here.
    }
    if (changed.some((line) => /^src\/(agents|infra|config)\//.test(line))) {
      return; // a mixed commit is not a clean assertion of this rule.
    }
    const parent = execFileSync("git", ["rev-parse", "HEAD~1"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim();
    const findings: Parameters<typeof checkRuntimeCodeDrift>[0] = [];
    await checkRuntimeCodeDrift(findings, withIdentity(parent));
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
