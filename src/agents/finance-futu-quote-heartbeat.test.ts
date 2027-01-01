import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FUTU_QUOTE_HEARTBEAT_FILENAME,
  resolveHeartbeatInstruments,
  readFutuQuoteHeartbeatState,
  resolveFutuQuoteHeartbeatIntervalMs,
  runFutuQuoteHeartbeat,
} from "./finance-futu-quote-heartbeat.js";
import type { FinanceRealtimeSourceAdapter } from "./finance-realtime-source-registry.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-futu-heartbeat-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const okAdapter = {
  id: "futu_cli_quote",
  providerName: "futu-cli-quote",
  providerRole: "primary_market_data",
  priority: 1,
  sampleRequest: { instrument: "AAPL", assetClass: "us_equity" },
  supports: () => true,
  collect: async (r: { instrument: string; asOf: string }) => ({
    providerName: "futu-cli-quote",
    providerRole: "primary_market_data" as const,
    sourceFamily: "market_data_api" as const,
    observedAt: r.asOf,
    timezone: "UTC",
    delayStatus: "realtime" as const,
    fields: [
      {
        name: "last_price",
        value: 345.67,
        currency: "USD",
        adjusted: false,
        fieldDefinition: "realtime last price from futu-cli-quote",
        sourceTimestamp: "2026-12-24T18:00:00.000Z",
        sourceUrlOrArtifact: "futu-cli:quote:US.AAPL",
      },
    ],
  }),
} as unknown as FinanceRealtimeSourceAdapter;

describe("resident futu quote heartbeat", () => {
  it("probes on due interval and skips subsequent ticks until due again", async () => {
    const now = () => new Date("2026-12-28T08:00:00.000Z");
    const first = await runFutuQuoteHeartbeat({ directory: dir, adapter: okAdapter, now });
    expect(first.probed).toBe(true);
    expect(first.state).toMatchObject({
      status: "ok",
      providerName: "futu-cli-quote",
      quote: {
        price: 345.67,
        currency: "USD",
        staleRelativeToDefault24h: true,
        sourceUrlOrArtifact: "futu-cli:quote:US.AAPL",
      },
      error: null,
    });
    expect(fs.existsSync(path.join(dir, FUTU_QUOTE_HEARTBEAT_FILENAME))).toBe(true);
    const second = await runFutuQuoteHeartbeat({
      directory: dir,
      adapter: okAdapter,
      now: () => new Date("2026-12-28T08:10:00.000Z"),
    });
    expect(second.probed).toBe(false);
    expect(readFutuQuoteHeartbeatState(dir)?.lastProbeAt).toBe("2026-12-28T08:00:00.000Z");
    const third = await runFutuQuoteHeartbeat({
      directory: dir,
      adapter: okAdapter,
      now: () => new Date("2026-12-28T08:25:00.000Z"),
    });
    expect(third.probed).toBe(true);
  });

  it("records an explicit error without throwing into the scheduler tick", async () => {
    const failing = {
      ...okAdapter,
      collect: async () => {
        throw new Error('futu CLI is not logged in; run "futu auth login"');
      },
    } as unknown as FinanceRealtimeSourceAdapter;
    const result = await runFutuQuoteHeartbeat({
      directory: dir,
      adapter: failing,
      now: () => new Date("2026-12-28T08:00:00.000Z"),
    });
    expect(result.probed).toBe(true);
    expect(result.state).toMatchObject({
      status: "error",
      quote: null,
      error: expect.stringContaining("futu auth login"),
    });
  });

  it("keeps the 8-dimension scorer exercised and records its explicit error", async () => {
    const scoreReader = async () => ({
      status: "error" as const,
      instrument: "AAPL",
      reason: "Yahoo Finance HTTP 403",
      boundary: "stock_analysis_research_only_not_execution_quote" as const,
    });
    const result = await runFutuQuoteHeartbeat({
      directory: dir,
      adapter: okAdapter,
      scoreReader,
      now: () => new Date("2026-12-28T08:00:00.000Z"),
    });
    expect(result.state?.status).toBe("ok");
    expect(result.state?.stockAnalysis).toMatchObject({
      status: "error",
      instrument: "AAPL",
      reason: "Yahoo Finance HTTP 403",
    });
  });

  it("lets the probe market list be extended at runtime", () => {
    expect(resolveHeartbeatInstruments({})).toEqual(["AAPL", "HK.00700", "SH.600519"]);
    expect(
      resolveHeartbeatInstruments({
        LCX_FUTU_HEARTBEAT_INSTRUMENTS: "US.AAPL, JP.7203, KR.005930",
      }),
    ).toEqual(["US.AAPL", "JP.7203", "KR.005930"]);
  });

  it("validates the interval override", () => {
    expect(resolveFutuQuoteHeartbeatIntervalMs({})).toBe(20 * 60_000);
    expect(resolveFutuQuoteHeartbeatIntervalMs({ LCX_FUTU_HEARTBEAT_INTERVAL_MS: "120000" })).toBe(
      120_000,
    );
    expect(() =>
      resolveFutuQuoteHeartbeatIntervalMs({ LCX_FUTU_HEARTBEAT_INTERVAL_MS: "1000" }),
    ).toThrow(">= 60000");
  });
});
