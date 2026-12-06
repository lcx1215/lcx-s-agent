import { describe, expect, it } from "vitest";
import { attribute, clusterRefusals } from "../../scripts/operator/lcx-zero-output-attribution.ts";

// The point of this module is to convert "ok:true but nothing happened" into a
// named cause. These tests pin the exact verdict each record shape must produce.

describe("clusterRefusals", () => {
  it("groups refusals by cause and keeps instrument samples", () => {
    const stdout = JSON.stringify({
      refusals: [
        "IWM: execution_safety_facts_unavailable",
        "KO: execution_safety_facts_unavailable",
        "AAPL: execution_safety_facts_unavailable",
        "BRK.B: declared_adapter_instrument_unsupported; risk_budget_instrument_not_allowed",
      ],
    });
    const clusters = clusterRefusals(stdout);
    expect(clusters[0].reason).toBe("execution_safety_facts_unavailable");
    expect(clusters[0].count).toBe(3);
    expect(clusters[0].samples).toContain("IWM");
    expect(clusters.map((c) => c.reason)).toContain("declared_adapter_instrument_unsupported");
  });

  it("strips the volatile cause= suffix so one root cause is one bucket", () => {
    const stdout = JSON.stringify({
      refusals: [
        "EWT: order path threw (cause=FILLED_ALL)",
        "SPY: order path threw (cause=TIMEOUT)",
      ],
    });
    const clusters = clusterRefusals(stdout);
    expect(clusters).toHaveLength(1);
    expect(clusters[0].count).toBe(2);
  });

  it("returns nothing when there is no refusal block", () => {
    expect(clusterRefusals("no refusals here")).toEqual([]);
    expect(clusterRefusals(undefined)).toEqual([]);
  });
});

describe("attribute", () => {
  it("marks a run with fills as produced_output", () => {
    const a = attribute({
      etDate: "2026-12-04",
      mode: "day",
      ok: true,
      execution: {
        placementEnabled: true,
        reportedPlacements: 28,
        tradeIntentCount: 35,
        refusalCount: 0,
      },
    });
    expect(a.verdict).toBe("produced_output");
  });

  it("names the dominant refusal cause on a partial run", () => {
    const a = attribute({
      etDate: "2026-12-03",
      mode: "day",
      ok: true,
      execution: {
        placementEnabled: true,
        reportedPlacements: 3,
        tradeIntentCount: 41,
        refusalCount: 38,
      },
      stdout: JSON.stringify({
        refusals: [
          "PG: not attempted after LIN execution outcome became uncertain",
          "JNJ: not attempted after LIN execution outcome became uncertain",
        ],
      }),
    });
    expect(a.verdict).toBe("produced_output");
    expect(a.reason).toContain("not attempted after LIN");
    expect(a.refusals?.[0].count).toBe(2);
  });

  it("explains a night settlement run as placement_disabled", () => {
    const a = attribute({
      etDate: "2026-12-04",
      mode: "night",
      ok: true,
      execution: { placementEnabled: false, venue: "moomoo:paper", outcome: "settlement" },
    });
    expect(a.verdict).toBe("placement_disabled");
    expect(a.reason).toContain("placementEnabled=false");
  });

  it("does not blame signals for a closed market", () => {
    // 2026-12-05 is a Saturday.
    const a = attribute({
      etDate: "2026-12-05",
      mode: "day",
      ok: true,
      execution: { placementEnabled: true, tradeIntentCount: 0, refusalCount: 0 },
    });
    expect(a.verdict).toBe("market_closed");
  });

  it("reports a failed cycle before anything else", () => {
    const a = attribute({ etDate: "2026-12-04", mode: "day", ok: false, exitCode: 1 });
    expect(a.verdict).toBe("cycle_failed");
  });

  it("says it does not know instead of inventing a cause", () => {
    const a = attribute({ etDate: "2026-12-04", mode: "day", ok: true, execution: null });
    expect(a.verdict).toBe("no_execution_block");
    expect(a.evidence.length).toBeGreaterThan(0);
  });

  it("separates refusals from a genuine no-signal day", () => {
    const a = attribute({
      etDate: "2026-12-04",
      mode: "day",
      ok: true,
      execution: { placementEnabled: true, tradeIntentCount: 0, refusalCount: 0 },
    });
    expect(a.verdict).toBe("no_signal");
  });
});
