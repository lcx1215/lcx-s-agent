import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import type { FinanceRealtimeSourceAdapter } from "../agents/finance-realtime-source-registry.js";
import { handleFinanceQuoteHttpRequest } from "./finance-quote-http.js";

function request(url: string, options: { method?: string; remoteAddress?: string } = {}) {
  const headers: Record<string, string | number> = {};
  const req = {
    url,
    method: options.method ?? "GET",
    socket: { remoteAddress: options.remoteAddress ?? "127.0.0.1" },
  } as unknown as IncomingMessage;
  const res = {
    setHeader: (key: string, value: string | number) => {
      headers[key] = value;
    },
  } as unknown as ServerResponse;
  const responses: Array<{ status: number; body: unknown }> = [];
  const sendJson = (target: ServerResponse, status: number, body: unknown) => {
    expect(target).toBe(res);
    responses.push({ status, body });
  };
  return { req, res, sendJson, responses, headers };
}

const okAdapter = {
  id: "futu_cli_quote",
  providerName: "futu-cli-quote",
  providerRole: "primary_market_data",
  priority: 1,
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
        value: 275.42,
        currency: "USD",
        adjusted: false,
        fieldDefinition: "realtime last price from futu-cli-quote",
        sourceTimestamp: new Date(Date.now() - 30 * 60_000).toISOString(),
        sourceUrlOrArtifact: "futu-cli:quote:US.AAPL",
      },
    ],
  }),
} as unknown as FinanceRealtimeSourceAdapter;

const failingAdapter = {
  ...okAdapter,
  collect: async () => {
    throw new Error(
      'futu CLI is not logged in (token status: not logged in); run "futu auth login"',
    );
  },
} as unknown as FinanceRealtimeSourceAdapter;

describe("8788 read-only finance quote API", () => {
  it("ignores unrelated paths", async () => {
    const ctx = request("/healthz");
    expect(await handleFinanceQuoteHttpRequest(ctx.req, ctx.res, ctx.sendJson)).toBe(false);
    expect(ctx.responses).toHaveLength(0);
  });

  it("rejects non-loopback callers", async () => {
    const ctx = request("/api/finance/quote?instrument=AAPL", { remoteAddress: "10.0.0.8" });
    expect(await handleFinanceQuoteHttpRequest(ctx.req, ctx.res, ctx.sendJson)).toBe(true);
    expect(ctx.responses[0]?.body).toMatchObject({ ok: false, error: "loopback_only" });
  });

  it("rejects non-GET methods and invalid instruments", async () => {
    const wrongMethod = request("/api/finance/quote?instrument=AAPL", { method: "POST" });
    await handleFinanceQuoteHttpRequest(wrongMethod.req, wrongMethod.res, wrongMethod.sendJson);
    expect(wrongMethod.responses[0]?.status).toBe(405);
    const badSymbol = request("/api/finance/quote?instrument=../etc/passwd");
    await handleFinanceQuoteHttpRequest(badSymbol.req, badSymbol.res, badSymbol.sendJson);
    expect(badSymbol.responses[0]?.status).toBe(400);
  });

  it("returns a provenance-bound realtime quote for loopback callers", async () => {
    const ctx = request("/api/finance/quote?instrument=aapl");
    expect(
      await handleFinanceQuoteHttpRequest(ctx.req, ctx.res, ctx.sendJson, { adapter: okAdapter }),
    ).toBe(true);
    expect(ctx.responses[0]).toMatchObject({
      status: 200,
      body: {
        ok: true,
        instrument: "AAPL",
        quote: {
          providerName: "futu-cli-quote",
          delayStatus: "realtime",
          price: 275.42,
          currency: "USD",
          quoteAgeMinutes: expect.any(Number),
          staleRelativeToDefault24h: false,
          sourceUrlOrArtifact: "futu-cli:quote:US.AAPL",
        },
        boundary: "read_only_research_quote_not_execution_authority",
      },
    });
  });

  it("derives assetClass from MARKET.CODE instead of hardcoding us_equity", async () => {
    let seenAssetClass = "";
    const adapter = {
      ...okAdapter,
      collect: async (r: { instrument: string; assetClass: string; asOf: string }) => {
        seenAssetClass = r.assetClass;
        return okAdapter.collect(r as never, new AbortController().signal);
      },
    } as unknown as FinanceRealtimeSourceAdapter;
    const ctx = request("/api/finance/quote?instrument=HK.00700");
    await handleFinanceQuoteHttpRequest(ctx.req, ctx.res, ctx.sendJson, { adapter });
    expect(seenAssetClass).toBe("hk_equity");
    expect(ctx.responses[0]?.body).toMatchObject({ ok: true, instrument: "HK.00700" });
  });

  it("reports an explicit 503 when futu CLI is not logged in", async () => {
    const ctx = request("/api/finance/quote?instrument=AAPL");
    await handleFinanceQuoteHttpRequest(ctx.req, ctx.res, ctx.sendJson, {
      adapter: failingAdapter,
    });
    expect(ctx.responses[0]?.status).toBe(503);
    expect(ctx.responses[0]?.body).toMatchObject({
      ok: false,
      error: expect.stringContaining("futu auth login"),
    });
  });
});
