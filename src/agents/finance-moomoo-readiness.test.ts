import { describe, expect, it } from "vitest";
import {
  assertMoomooRunReady,
  checkMoomooReadiness,
  type MoomooReadinessProbe,
} from "./finance-moomoo-readiness.js";

function probes(values: Record<string, boolean>): Record<string, MoomooReadinessProbe> {
  const map: Record<string, MoomooReadinessProbe> = {};
  for (const [key, ok] of Object.entries(values)) {
    map[key] = () => ok;
  }
  return map;
}

const ALL_OK = probes({
  python3Available: true,
  bridgeScriptPresent: true,
  sdkImportable: true,
  liveArmed: true,
  openDReachable: true,
});

describe("checkMoomooReadiness", () => {
  it("reports ready when every prerequisite is satisfied", async () => {
    const report = await checkMoomooReadiness({ probes: ALL_OK });
    expect(report.ready).toBe(true);
    expect(report.checks).toHaveLength(5);
    expect(report.checks.every((check) => check.ok)).toBe(true);
  });

  it("names every prerequisite so an operator sees which one is missing", async () => {
    const report = await checkMoomooReadiness({ probes: ALL_OK });
    const names = report.checks.map((check) => check.name);
    expect(names).toEqual([
      "python3_available",
      "bridge_script_present",
      "moomoo_sdk_importable",
      "live_arm_switch",
      "opend_reachable",
    ]);
  });

  it("is not ready when the live arm switch is unset", async () => {
    const report = await checkMoomooReadiness({
      probes: { ...ALL_OK, liveArmed: () => false },
    });
    expect(report.ready).toBe(false);
    const arm = report.checks.find((check) => check.name === "live_arm_switch");
    expect(arm?.ok).toBe(false);
  });

  it("is not ready when the moomoo SDK is not importable", async () => {
    const report = await checkMoomooReadiness({
      probes: { ...ALL_OK, sdkImportable: () => false },
    });
    expect(report.ready).toBe(false);
    const sdk = report.checks.find((check) => check.name === "moomoo_sdk_importable");
    expect(sdk?.ok).toBe(false);
  });

  it("surfaces a thrown probe as a failed check rather than crashing", async () => {
    const report = await checkMoomooReadiness({
      probes: {
        ...ALL_OK,
        python3Available: () => {
          throw new Error("python probe failed");
        },
      },
    });
    expect(report.ready).toBe(false);
    const python = report.checks.find((check) => check.name === "python3_available");
    expect(python?.ok).toBe(false);
  });
});

describe("assertMoomooRunReady (startup guard)", () => {
  it("passes any non-moomoo venue untouched", async () => {
    const result = await assertMoomooRunReady("alpaca");
    expect(result.ok).toBe(true);
    expect(result.refusal).toBeUndefined();
  });

  it("allows a ready live moomoo venue", async () => {
    const result = await assertMoomooRunReady("moomoo:live", { probes: ALL_OK });
    expect(result.ok).toBe(true);
  });

  it("refuses a live moomoo venue whose arm switch is unset, naming the failed checks", async () => {
    const result = await assertMoomooRunReady("moomoo:live", {
      probes: { ...ALL_OK, liveArmed: () => false },
    });
    expect(result.ok).toBe(false);
    expect(result.refusal).toContain("live_arm_switch");
    expect(result.refusal).toContain("readiness checks failed");
  });

  it("does not require the arm switch for a paper moomoo venue", async () => {
    // Paper is never gated by the live arm; only the SDK/OpenD/credentials still apply.
    const result = await assertMoomooRunReady("moomoo:paper", {
      probes: { ...ALL_OK, liveArmed: () => false },
    });
    expect(result.ok).toBe(true);
  });
});
