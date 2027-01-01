import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { appendFinanceBars } from "./finance-bar-ledger.js";
import { buildFinanceResearchToolRegistry } from "./finance-research-tool-registry.js";

const BOUNDARY =
  "recorded_daily_bars_open_questions_research_only_not_execution_quote_or_direction";

function ctx(directory: string) {
  return {
    asOf: "2026-12-25T00:00:00.000Z",
    directory,
    signal: AbortSignal.timeout(30_000),
    now: () => Date.parse("2026-12-25T00:00:00.000Z"),
    realtimeAdapters: [],
    collectionAdapters: [],
  };
}

/** Two related, non-identical series and one quiet series with dated closes. */
async function seed(directory: string) {
  for (const [instrument, amp] of [
    ["AAA", 0.01],
    ["BBB", 0.01],
    ["CCC", 0.001],
  ] as const) {
    const bars = [];
    let close = 100;
    for (let i = 0; i < 140; i += 1) {
      // Last session is 2026-12-24, one day before ctx.asOf so the freshness gate passes.
      const date = new Date(Date.parse("2026-12-25T00:00:00Z") - (140 - i) * 86_400_000)
        .toISOString()
        .slice(0, 10);
      const ret =
        amp * Math.sin(i * 0.7) +
        0.003 * Math.sin(i * 2.1) +
        (instrument === "BBB" ? 0.001 * Math.sin(i * 2.53 + 0.5) : 0.001 * Math.sin(i * 1.37 + 2));
      if (i > 0) {
        close = close * (1 + ret);
      }
      bars.push({ date, open: close, high: close, low: close, close });
    }
    await appendFinanceBars(directory, {
      instrument,
      derivation: "ohlcv",
      observedAt: "2026-12-25T00:00:00Z",
      provenance: { origin: "fixture" },
      bars,
    });
  }
}

describe("finance_discover_opportunities research tool", () => {
  it("is registered with a read-only discovery boundary", () => {
    const tool = buildFinanceResearchToolRegistry().find(
      (entry) => entry.name === "finance_discover_opportunities",
    );
    expect(tool).toBeDefined();
    expect(tool!.boundary).toBe(BOUNDARY);
    expect((tool!.parameters as { required?: string[] }).required).toEqual(["mode"]);
  });

  it("rejects an unknown mode without touching the ledger", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-disc-tool-"));
    try {
      const tool = buildFinanceResearchToolRegistry().find(
        (entry) => entry.name === "finance_discover_opportunities",
      )!;
      const result = (await tool.execute({ mode: "magic" }, ctx(directory))) as {
        status: string;
      };
      expect(result.status).toBe("invalid");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("runs all three modes on an explicit pool and returns open questions only", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-disc-tool-"));
    try {
      await seed(directory);
      const tool = buildFinanceResearchToolRegistry().find(
        (entry) => entry.name === "finance_discover_opportunities",
      )!;
      for (const mode of ["pairs", "anomalies", "relations"] as const) {
        const result = (await tool.execute(
          { mode, instruments: ["AAA", "BBB", "CCC"], limit: 5 },
          ctx(directory),
        )) as {
          status: string;
          mode: string;
          poolSize: number;
          boundary: string;
          count: number;
        };
        expect(result.status).toBe("ok");
        expect(result.mode).toBe(mode);
        expect(result.poolSize).toBe(3);
        expect(result.boundary).toBe(BOUNDARY);
      }
      const relations = (await tool.execute(
        { mode: "relations", instruments: ["AAA", "BBB"], limit: 5 },
        ctx(directory),
      )) as { findings: readonly { executionAuthority: string; boundary: string }[] };
      expect(relations.findings.length).toBeGreaterThan(0);
      for (const finding of relations.findings) {
        expect(finding.executionAuthority).toBe("none");
        expect(finding.boundary).toBe("opportunity_candidates_not_orders");
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses an explicit pool whose symbols are all invalid instead of scanning the whole ledger", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-disc-tool-"));
    try {
      await seed(directory);
      const tool = buildFinanceResearchToolRegistry().find(
        (entry) => entry.name === "finance_discover_opportunities",
      )!;
      const result = (await tool.execute(
        { mode: "pairs", instruments: ["!!!", "bad symbol"] },
        ctx(directory),
      )) as { status: string; reason?: string };
      expect(result.status).toBe("invalid");
      expect(result.reason).toContain("valid symbol");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses divergent recorded closes instead of claiming a latest observation", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-disc-tool-"));
    try {
      await seed(directory);
      await appendFinanceBars(directory, {
        instrument: "AAA",
        derivation: "ohlcv",
        observedAt: "2026-12-24T23:59:59Z",
        provenance: { origin: "fixture-alt" },
        bars: [
          {
            date: "2026-12-24",
            open: 999,
            high: 999,
            low: 999,
            close: 999,
          },
        ],
      });
      const tool = buildFinanceResearchToolRegistry().find(
        (entry) => entry.name === "finance_discover_opportunities",
      )!;
      const result = (await tool.execute(
        { mode: "relations", instruments: ["AAA", "BBB"] },
        ctx(directory),
      )) as {
        status: string;
        reason?: string;
        divergentDateCount?: number;
        divergentDates?: readonly string[];
      };
      expect(result.status).toBe("unavailable");
      expect(result.reason).toBe("divergent_recorded_bars");
      expect(result.divergentDateCount).toBe(1);
      expect(result.divergentDates).toContain("AAA@2026-12-24");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses stale tape via maxStalenessDays", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-disc-tool-"));
    try {
      await seed(directory);
      const tool = buildFinanceResearchToolRegistry().find(
        (entry) => entry.name === "finance_discover_opportunities",
      )!;
      const result = (await tool.execute(
        { mode: "pairs", instruments: ["AAA", "BBB"], maxStalenessDays: 0 },
        ctx(directory),
      )) as { count: number };
      expect(result.count).toBe(0);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
