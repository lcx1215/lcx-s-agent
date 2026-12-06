import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runPaperPromotion } from "../../scripts/operator/lcx-finance-promote-paper.ts";
import type { Economics } from "../../scripts/operator/lcx-moomoo-paper-economics.ts";
import { readFinancePaperEconomicsPromotions } from "../../src/agents/finance-paper-promotion.js";

// This is the gate that decides whether real money becomes reachable. Every
// branch that must NOT promote is pinned here: a gate that promotes on
// unmeasured or losing evidence is worse than no gate, because it looks safe.

let tempDir: string;

function economics(overrides: {
  returnPct: number | null;
  drawdownPct: number | null;
  fills?: number;
  sessions?: number;
  verdict?: "ready" | "not_ready" | "insufficient_data";
}): Economics {
  const fills = overrides.fills ?? 60;
  const sessions = overrides.sessions ?? 30;
  const verdict =
    overrides.verdict ??
    (overrides.returnPct !== null &&
    overrides.drawdownPct !== null &&
    overrides.returnPct > 0 &&
    fills >= 50 &&
    sessions >= 20
      ? "ready"
      : "not_ready");
  return {
    schemaVersion: "lcx_moomoo_paper_economics_v1",
    generatedAt: "2026-12-06T00:00:00.000Z",
    boundary: "read_only_economics_projection_not_promotion_authority",
    venue: "moomoo:paper",
    directory: tempDir,
    window: { first: "2026-11-01T00:00:00Z", last: "2026-12-01T00:00:00Z", sessions },
    equity: {
      opening: 1000000,
      latest: 1000000,
      totalReturnPct: overrides.returnPct,
      maxDrawdownPct: overrides.drawdownPct,
      samples: 100,
    },
    trades: {
      fills,
      instruments: 94,
      perSessionAvg: 2,
      maxPerSession: 5,
      notionalTotal: 1000000,
    },
    costs: { estimatedUsd: 120, pctOfOpening: 0.01, note: "" },
    thresholds: { minFills: 50, minSessions: 20, minNetReturnPct: 0, maxDrawdownPct: 30 },
    promotionReadiness: {
      verdict,
      checks: [
        { name: "min_fills", ok: fills >= 50, detail: `${fills} fills (need 50)` },
        { name: "min_sessions", ok: sessions >= 20, detail: `${sessions} sessions (need 20)` },
        {
          name: "net_return_positive",
          ok: overrides.returnPct !== null && overrides.returnPct > 0,
          detail: `${overrides.returnPct}%`,
        },
        {
          name: "max_drawdown",
          ok: overrides.drawdownPct !== null && overrides.drawdownPct < 30,
          detail: `${overrides.drawdownPct}%`,
        },
      ],
      note: "",
    },
    gaps: [],
    liveTouched: false,
    providerConfigTouched: false,
    protectedMemoryTouched: false,
  };
}

describe("runPaperPromotion", () => {
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "lcx-promote-"));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("does not promote a losing paper track", async () => {
    const result = await runPaperPromotion({
      directory: tempDir,
      apply: true,
      economics: economics({ returnPct: -0.0854, drawdownPct: 0.95 }),
    });
    expect(result.action).toBe("not_qualified");
    expect(result.applied).toBe(false);
    expect(readFinancePaperEconomicsPromotions(tempDir)).toHaveLength(0);
  });

  it("does not promote unmeasured evidence", async () => {
    const result = await runPaperPromotion({
      directory: tempDir,
      apply: true,
      economics: economics({ returnPct: null, drawdownPct: null, verdict: "insufficient_data" }),
    });
    expect(result.action).toBe("insufficient_evidence");
    expect(readFinancePaperEconomicsPromotions(tempDir)).toHaveLength(0);
  });

  it("does not write on a dry run even when qualified", async () => {
    const result = await runPaperPromotion({
      directory: tempDir,
      apply: false,
      economics: economics({ returnPct: 5, drawdownPct: 10 }),
    });
    expect(result.action).toBe("dry_run");
    expect(readFinancePaperEconomicsPromotions(tempDir)).toHaveLength(0);
  });

  it("records a promotion when the paper track qualified", async () => {
    const result = await runPaperPromotion({
      directory: tempDir,
      apply: true,
      economics: economics({ returnPct: 5, drawdownPct: 10 }),
    });
    expect(result.action).toBe("promoted");
    expect(result.applied).toBe(true);
    expect(result.promotionId).not.toBeNull();

    const records = readFinancePaperEconomicsPromotions(tempDir);
    expect(records).toHaveLength(1);
    expect(records[0].executionEligible).toBe(true);
    expect(records[0].venue).toBe("moomoo:paper");
    expect(records[0].evidence.totalReturnPct).toBe(5);
  });

  it("does not duplicate an existing promotion for the same venue", async () => {
    await runPaperPromotion({
      directory: tempDir,
      apply: true,
      economics: economics({ returnPct: 5, drawdownPct: 10 }),
    });
    const second = await runPaperPromotion({
      directory: tempDir,
      apply: true,
      economics: economics({ returnPct: 9, drawdownPct: 12 }),
    });
    expect(second.action).toBe("already_promoted");
    expect(readFinancePaperEconomicsPromotions(tempDir)).toHaveLength(1);
  });

  it("never claims live authority", async () => {
    const result = await runPaperPromotion({
      directory: tempDir,
      apply: true,
      economics: economics({ returnPct: 5, drawdownPct: 10 }),
    });
    expect(result.boundary).toBe("paper_economics_promotion_gate");
    expect(result.liveTouched).toBe(false);
  });
});
