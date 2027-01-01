import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readStockAnalysisScore,
  resolveStockAnalysisUvBinary,
} from "./finance-stock-analysis-skill.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

const observedAt = () => new Date("2026-12-28T20:00:00.000Z");

describe("vendored stock-analysis research bridge", () => {
  it("maps the 8-dimension score into a bounded research result", async () => {
    const runner = async (args: readonly string[]) => {
      expect(args[0]).toBe("run");
      expect(args[1]).toContain("python/skills/stock-analysis/analyze_stock.py");
      expect(args.slice(2)).toEqual(["AAPL", "--output", "json", "--fast"]);
      return {
        stdout: JSON.stringify({
          ticker: "AAPL",
          recommendation: "HOLD",
          final_score: 0.12,
          confidence: 0.12,
          components: [{ name: "fundamentals", score: 0.4 }],
        }),
        stderr: "",
      };
    };
    const result = await readStockAnalysisScore("aapl", { runner, observedAt });
    expect(result).toMatchObject({
      status: "ok",
      instrument: "AAPL",
      recommendation: "HOLD",
      finalScore: 0.12,
      confidence: 0.12,
      components: [{ name: "fundamentals", score: 0.4 }],
      sourceUrlOrArtifact: "stock-analysis:analyze_stock.py:AAPL",
      observedAt: "2026-12-28T20:00:00.000Z",
      boundary: "stock_analysis_research_only_not_execution_quote",
    });
  });

  it("reports an explicit error when the script output is unreadable", async () => {
    const result = await readStockAnalysisScore("AAPL", {
      runner: async () => ({ stdout: "not json", stderr: "Yahoo request failed" }),
      observedAt,
    });
    expect(result).toMatchObject({
      status: "error",
      instrument: "AAPL",
      reason: "stock-analysis returned unreadable JSON",
      boundary: "stock_analysis_research_only_not_execution_quote",
    });
  });

  it("refuses invalid tickers before spawning uv", async () => {
    const result = await readStockAnalysisScore("../etc/passwd", { observedAt });
    expect(result).toMatchObject({ status: "error", reason: "invalid ticker for stock-analysis" });
  });

  it("resolves uv outside launchd's minimal PATH", () => {
    const home = mkdtempSync(join(tmpdir(), "lcx-uv-home-"));
    const uvDir = join(home, ".local", "bin");
    mkdirSync(uvDir, { recursive: true });
    const uv = join(uvDir, "uv");
    writeFileSync(uv, "#!/bin/sh\n");
    vi.stubEnv("HOME", home);
    vi.stubEnv("LCX_STOCK_ANALYSIS_UV", "");
    expect(resolveStockAnalysisUvBinary()).toBe(uv);
    vi.stubEnv("LCX_STOCK_ANALYSIS_UV", "/custom/bin/uv");
    expect(resolveStockAnalysisUvBinary()).toBe("/custom/bin/uv");
  });
});
