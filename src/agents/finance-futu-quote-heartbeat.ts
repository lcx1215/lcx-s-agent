/**
 * Resident-process keepalive for the futu CLI quote source.
 *
 * Called from the existing scheduler tick loop (no new timer or daemon). Each due probe runs
 * the same `futu_cli_quote` adapter the research pipeline uses, which also refreshes the
 * two-hour OAuth token via `ensureFutuCliAuth`. A probe failure is recorded as diagnostic
 * evidence and never throws into the scheduling loop.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { saveJsonFile } from "../infra/json-file.js";
import { createFutuCliQuoteAdapter } from "./finance-futu-cli-adapter.js";
import type { FinanceRealtimeSourceAdapter } from "./finance-realtime-source-registry.js";
import { readStockAnalysisScore } from "./finance-stock-analysis-skill.js";

export const FUTU_QUOTE_HEARTBEAT_SCHEMA = "lcx_futu_quote_heartbeat_v1" as const;
export const FUTU_QUOTE_HEARTBEAT_FILENAME = "futu-quote-heartbeat.json";
export const FUTU_QUOTE_HEARTBEAT_DEFAULT_INTERVAL_MS = 20 * 60_000;

export type FutuQuoteHeartbeatProbe = Readonly<{
  instrument: string;
  status: "ok" | "error";
  price?: number;
  currency?: string;
  quoteTimestamp?: string;
  quoteAgeMinutes?: number;
  staleRelativeToDefault24h?: boolean;
  sourceUrlOrArtifact?: string;
  error?: string;
}>;

export type FutuQuoteHeartbeatState = Readonly<{
  schemaVersion: typeof FUTU_QUOTE_HEARTBEAT_SCHEMA;
  lastProbeAt: string;
  status: "ok" | "error";
  providerName: string;
  quote: Readonly<{
    price: number;
    currency: string;
    quoteTimestamp: string | undefined;
    quoteAgeMinutes: number;
    staleRelativeToDefault24h: boolean;
    sourceUrlOrArtifact: string | undefined;
  }> | null;
  probes: readonly FutuQuoteHeartbeatProbe[];
  stockAnalysis: Readonly<{
    status: "ok" | "error";
    instrument: string;
    finalScore?: number;
    recommendation?: string;
    reason?: string;
  }> | null;
  error: string | null;
}>;

const DEFAULT_HEARTBEAT_INSTRUMENTS = ["AAPL", "HK.00700", "SH.600519"] as const;

/** Runtime-extensible probe list; any MARKET.CODE can be added without a code change. */
export function resolveHeartbeatInstruments(
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  const raw = env.LCX_FUTU_HEARTBEAT_INSTRUMENTS?.trim();
  if (!raw) {
    return [...DEFAULT_HEARTBEAT_INSTRUMENTS];
  }
  const list = raw
    .split(",")
    .map((item) => item.trim().toUpperCase())
    .filter(Boolean);
  return list.length > 0 ? list : [...DEFAULT_HEARTBEAT_INSTRUMENTS];
}

export function resolveFutuQuoteHeartbeatIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LCX_FUTU_HEARTBEAT_INTERVAL_MS?.trim();
  if (!raw) {
    return FUTU_QUOTE_HEARTBEAT_DEFAULT_INTERVAL_MS;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 60_000) {
    throw new Error("LCX_FUTU_HEARTBEAT_INTERVAL_MS must be a number of milliseconds >= 60000");
  }
  return value;
}

export function readFutuQuoteHeartbeatState(
  directory: string,
): FutuQuoteHeartbeatState | undefined {
  try {
    const file = join(directory, FUTU_QUOTE_HEARTBEAT_FILENAME);
    if (!existsSync(file)) {
      return undefined;
    }
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (
      raw &&
      typeof raw === "object" &&
      (raw as { schemaVersion?: unknown }).schemaVersion === FUTU_QUOTE_HEARTBEAT_SCHEMA &&
      typeof (raw as { lastProbeAt?: unknown }).lastProbeAt === "string"
    ) {
      return raw as FutuQuoteHeartbeatState;
    }
  } catch {
    // Missing or unreadable diagnostic state is not a reason to skip a probe.
  }
  return undefined;
}

export async function runFutuQuoteHeartbeat(options: {
  directory: string;
  adapter?: FinanceRealtimeSourceAdapter;
  scoreReader?: typeof readStockAnalysisScore;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}): Promise<{ probed: boolean; state: FutuQuoteHeartbeatState | undefined }> {
  const now = options.now ?? (() => new Date());
  const intervalMs = resolveFutuQuoteHeartbeatIntervalMs(options.env ?? process.env);
  const previous = readFutuQuoteHeartbeatState(options.directory);
  const currentMs = now().getTime();
  if (
    previous &&
    Number.isFinite(Date.parse(previous.lastProbeAt)) &&
    currentMs - Date.parse(previous.lastProbeAt) < intervalMs
  ) {
    return { probed: false, state: previous };
  }
  const adapter = options.adapter ?? createFutuCliQuoteAdapter();
  const env = options.env ?? process.env;
  const instruments = resolveHeartbeatInstruments(env);
  const asOf = now().toISOString();
  const probes: FutuQuoteHeartbeatProbe[] = [];
  let primaryQuote: FutuQuoteHeartbeatState["quote"] = null;
  for (const instrument of instruments) {
    try {
      const observation = await adapter.collect(
        {
          instrument,
          assetClass: instrument.includes(".")
            ? `${instrument.split(".")[0].toLowerCase()}_equity`
            : "us_equity",
          useCase: "futu_quote_heartbeat",
          asOf,
        },
        AbortSignal.timeout(20_000),
      );
      const field = observation.fields[0];
      const quoteTime = field?.sourceTimestamp ? Date.parse(field.sourceTimestamp) : Number.NaN;
      const ageMinutes = Number.isFinite(quoteTime)
        ? Math.max(0, (Date.parse(asOf) - quoteTime) / 60_000)
        : Number.NaN;
      const stale = Number.isFinite(ageMinutes) && ageMinutes > 24 * 60;
      probes.push({
        instrument,
        status: "ok",
        price: Number(field?.value),
        currency: String(field?.currency ?? ""),
        quoteTimestamp: field?.sourceTimestamp,
        quoteAgeMinutes: ageMinutes,
        staleRelativeToDefault24h: stale,
        sourceUrlOrArtifact: field?.sourceUrlOrArtifact,
      });
      if (primaryQuote === null) {
        primaryQuote = {
          price: Number(field?.value),
          currency: String(field?.currency ?? ""),
          quoteTimestamp: field?.sourceTimestamp,
          quoteAgeMinutes: ageMinutes,
          staleRelativeToDefault24h: stale,
          sourceUrlOrArtifact: field?.sourceUrlOrArtifact,
        };
      }
    } catch (error) {
      probes.push({ instrument, status: "error", error: (error as Error).message });
    }
  }
  const errors = probes
    .filter((probe) => probe.status === "error")
    .map((probe) => `${probe.instrument}: ${probe.error}`);
  // Keep the vendored 8-dimension scorer continuously exercised by the resident loop. Its
  // Yahoo dependency is currently blocked (HTTP 403); the explicit error is preserved here so
  // the capability starts producing scores automatically once the external source recovers.
  let stockAnalysis: FutuQuoteHeartbeatState["stockAnalysis"] = null;
  try {
    const score = await (options.scoreReader ?? readStockAnalysisScore)("AAPL", {
      timeoutMs: 20_000,
      observedAt: () => new Date(asOf),
    });
    stockAnalysis =
      score.status === "ok"
        ? {
            status: "ok",
            instrument: score.instrument,
            finalScore: score.finalScore,
            recommendation: score.recommendation,
          }
        : { status: "error", instrument: score.instrument, reason: score.reason };
  } catch (error) {
    stockAnalysis = {
      status: "error",
      instrument: "AAPL",
      reason: (error as Error).message,
    };
  }
  const next: FutuQuoteHeartbeatState = {
    schemaVersion: FUTU_QUOTE_HEARTBEAT_SCHEMA,
    lastProbeAt: asOf,
    status: primaryQuote === null ? "error" : "ok",
    providerName: adapter.providerName,
    quote: primaryQuote,
    probes,
    stockAnalysis,
    error: errors.length > 0 ? errors.join(" | ") : null,
  };
  saveJsonFile(join(options.directory, FUTU_QUOTE_HEARTBEAT_FILENAME), next);
  return { probed: true, state: next };
}
