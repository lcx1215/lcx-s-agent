import { describe, expect, it } from "vitest";
import { buildEntries } from "../../scripts/operator/lcx-finance-timeliness-map.ts";
import { FINANCE_BAR_CLOSE_DIVERGENCE_TOLERANCE } from "../../src/agents/finance-bar-ledger.ts";
import { DEFAULT_CLAIM_HORIZON_DAYS } from "../../src/agents/finance-claim-ledger.ts";
import { DEFAULT_OUTCOME_HORIZON_DAYS } from "../../src/agents/finance-outcome-backfill.ts";

describe("finance artifact timeliness map", () => {
  const entries = buildEntries();
  const byArtifact = (name: string) => entries.find((e) => e.artifact === name)!;

  it("uses live thresholds as defaults", () => {
    expect(byArtifact("claim").threshold).toBe(DEFAULT_CLAIM_HORIZON_DAYS);
    expect(byArtifact("outcome_sample").threshold).toBe(DEFAULT_OUTCOME_HORIZON_DAYS);
    expect(byArtifact("bar_price_divergence").threshold).toBe(
      FINANCE_BAR_CLOSE_DIVERGENCE_TOLERANCE,
    );
    for (const name of ["claim", "outcome_sample", "bar_price_divergence"]) {
      expect(byArtifact(name).thresholdSource).toBe("imported_live_constant");
    }
  });

  it("derives every threshold from the supplied values, not hardcoded literals", () => {
    // Inject distinct values that cannot coincide with the live constants. If a
    // threshold were hardcoded, this would fail.
    const injected = buildEntries({
      claimDays: 97,
      outcomeDays: 83,
      divergenceTolerance: 0.017,
      universeStaleMs: 123_456,
      universeSnapshotMs: 65_432,
    });
    const get = (name: string) => injected.find((e) => e.artifact === name)!;
    expect(get("claim").threshold).toBe(97);
    expect(get("outcome_sample").threshold).toBe(83);
    expect(get("bar_price_divergence").threshold).toBe(0.017);
    expect(get("runtime_artifact_file").threshold).toBe(123_456);
    expect(get("latest_snapshot").threshold).toBe(65_432);
  });

  it("records that thesis expiry is enforced on the decision read path", () => {
    // Corrected 12-05 after field check: the expiry filter lives in
    // finance-thesis-decision-context.ts:83-94, not only at write time.
    const thesis = byArtifact("thesis");
    expect(thesis.readSideCheck).toBe("enforced");
    expect(thesis.expiredAction).toBe("withhold");
    expect(thesis.gap).toBeNull();
    expect(thesis.source).toContain("finance-thesis-decision-context.ts");
  });

  it("never maps any artifact to automatic deletion", () => {
    const allowed = new Set(["withhold", "supersede", "operator_only_delete"]);
    expect(entries.some((e) => e.expiredAction === "operator_only_delete")).toBe(true);
    expect(entries.every((e) => allowed.has(e.expiredAction))).toBe(true);
  });

  it("separates withhold, supersede and operator-only-delete actions", () => {
    expect(byArtifact("claim").expiredAction).toBe("supersede");
    expect(byArtifact("runtime_artifact_file").expiredAction).toBe("operator_only_delete");
    expect(entries.some((e) => e.expiredAction === "withhold")).toBe(true);
  });

  it("honestly labels source-literal thresholds that need verification", () => {
    const literals = entries.filter(
      (e) => e.thresholdSource === "source_literal_audit_required" && e.threshold !== null,
    );
    expect(literals.length).toBeGreaterThan(0);
    for (const e of literals) {
      expect(e.gap).toContain("verify against source");
    }
  });
});
