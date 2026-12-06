import { describe, expect, it } from "vitest";
import { runSelfAudit } from "../../scripts/operator/lcx-self-audit.ts";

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
