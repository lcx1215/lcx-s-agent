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

export const FUTU_QUOTE_HEARTBEAT_SCHEMA = "lcx_futu_quote_heartbeat_v1" as const;
export const FUTU_QUOTE_HEARTBEAT_FILENAME = "futu-quote-heartbeat.json";
export const FUTU_QUOTE_HEARTBEAT_DEFAULT_INTERVAL_MS = 20 * 60_000;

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
  error: string | null;
}>;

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
  const sample = adapter.sampleRequest;
  const asOf = now().toISOString();
  let next: FutuQuoteHeartbeatState;
  try {
    if (!sample) {
      throw new Error("futu CLI adapter declares no sampleRequest for keepalive");
    }
    const observation = await adapter.collect(
      {
        instrument: sample.instrument,
        assetClass: sample.assetClass,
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
    next = {
      schemaVersion: FUTU_QUOTE_HEARTBEAT_SCHEMA,
      lastProbeAt: asOf,
      status: "ok",
      providerName: observation.providerName,
      quote: {
        price: Number(field?.value),
        currency: String(field?.currency ?? ""),
        quoteTimestamp: field?.sourceTimestamp,
        quoteAgeMinutes: ageMinutes,
        staleRelativeToDefault24h: Number.isFinite(ageMinutes) && ageMinutes > 24 * 60,
        sourceUrlOrArtifact: field?.sourceUrlOrArtifact,
      },
      error: null,
    };
  } catch (error) {
    next = {
      schemaVersion: FUTU_QUOTE_HEARTBEAT_SCHEMA,
      lastProbeAt: asOf,
      status: "error",
      providerName: adapter.providerName,
      quote: null,
      error: (error as Error).message,
    };
  }
  saveJsonFile(join(options.directory, FUTU_QUOTE_HEARTBEAT_FILENAME), next);
  return { probed: true, state: next };
}
