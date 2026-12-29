/**
 * Read-only bridge to the vendored `stock-analysis` 8-dimension scoring script.
 *
 * Runs `uv run python/skills/stock-analysis/analyze_stock.py <TICKER> --output json --fast`
 * and returns a bounded research summary. This is LLM research context only: it is not an
 * execution quote, not a second independent price source, and carries no order authority.
 * Failure to run the script or parse its output is reported explicitly, never as "no signal".
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));

export type StockAnalysisRunner = (
  args: readonly string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

export type StockAnalysisScore = Readonly<{
  status: "ok";
  instrument: string;
  recommendation: string;
  finalScore: number;
  confidence: number | null;
  components: readonly Record<string, unknown>[];
  sourceUrlOrArtifact: string;
  observedAt: string;
  boundary: "stock_analysis_research_only_not_execution_quote";
}>;

export type StockAnalysisFailure = Readonly<{
  status: "error";
  instrument: string;
  reason: string;
  boundary: "stock_analysis_research_only_not_execution_quote";
}>;

export function resolveStockAnalysisScript(): string {
  if (process.env.LCX_STOCK_ANALYSIS_SCRIPT?.trim()) {
    return process.env.LCX_STOCK_ANALYSIS_SCRIPT.trim();
  }
  return resolve(HERE, "..", "..", "python", "skills", "stock-analysis", "analyze_stock.py");
}

/**
 * launchd's resident PATH omits `~/.local/bin`, where the official `uv` installer puts the
 * binary. Resolve it explicitly (with an owner override) so the resident heartbeat can spawn
 * the scorer instead of failing with `spawn uv ENOENT`.
 */
export function resolveStockAnalysisUvBinary(): string {
  const declared = process.env.LCX_STOCK_ANALYSIS_UV?.trim();
  if (declared) {
    return declared;
  }
  const installed = join(homedir(), ".local", "bin", "uv");
  return existsSync(installed) ? installed : "uv";
}

function defaultRunner(): StockAnalysisRunner {
  return async (args, timeoutMs) => {
    const { stdout, stderr } = await execFileAsync(resolveStockAnalysisUvBinary(), args, {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      env: process.env,
    });
    return { stdout, stderr };
  };
}

export async function readStockAnalysisScore(
  instrument: string,
  options: {
    runner?: StockAnalysisRunner;
    timeoutMs?: number;
    observedAt?: () => Date;
  } = {},
): Promise<StockAnalysisScore | StockAnalysisFailure> {
  const ticker = instrument.trim().toUpperCase();
  const boundary = "stock_analysis_research_only_not_execution_quote" as const;
  if (!/^[A-Z][A-Z0-9.-]{0,14}$/.test(ticker)) {
    return { status: "error", instrument, reason: "invalid ticker for stock-analysis", boundary };
  }
  const script = resolveStockAnalysisScript();
  if (!existsSync(script)) {
    return {
      status: "error",
      instrument: ticker,
      reason: `stock-analysis script missing at ${script}`,
      boundary,
    };
  }
  const runner = options.runner ?? defaultRunner();
  let raw: string;
  try {
    const result = await runner(
      ["run", script, ticker, "--output", "json", "--fast"],
      options.timeoutMs ?? 60_000,
    );
    raw = result.stdout.trim();
    if (!raw) {
      return {
        status: "error",
        instrument: ticker,
        reason: "stock-analysis produced no JSON output",
        boundary,
      };
    }
  } catch (error) {
    return {
      status: "error",
      instrument: ticker,
      reason: `stock-analysis execution failed: ${(error as Error).message}`,
      boundary,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      status: "error",
      instrument: ticker,
      reason: "stock-analysis returned unreadable JSON",
      boundary,
    };
  }
  const record = parsed as Record<string, unknown>;
  const finalScore = Number(record.final_score);
  const recommendation = typeof record.recommendation === "string" ? record.recommendation : "";
  const components = Array.isArray(record.components) ? record.components.slice(0, 16) : [];
  if (!Number.isFinite(finalScore) || !recommendation) {
    return {
      status: "error",
      instrument: ticker,
      reason: "stock-analysis JSON lacks final_score or recommendation",
      boundary,
    };
  }
  const confidenceRaw = Number(record.confidence);
  return {
    status: "ok",
    instrument: ticker,
    recommendation,
    finalScore,
    confidence: Number.isFinite(confidenceRaw) ? confidenceRaw : null,
    components: components as readonly Record<string, unknown>[],
    sourceUrlOrArtifact: `stock-analysis:analyze_stock.py:${ticker}`,
    observedAt: (options.observedAt ?? (() => new Date()))().toISOString(),
    boundary,
  };
}
