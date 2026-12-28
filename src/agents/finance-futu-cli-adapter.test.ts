import { describe, expect, it } from "vitest";
import {
  createFutuCliQuoteAdapter,
  ensureFutuCliAuth,
  parseFutuQuoteObservation,
  toFutuCliSymbol,
  type FutuCliAuthCache,
  type FutuCliRunner,
} from "./finance-futu-cli-adapter.js";

const AUTH_OK = {
  stdout: JSON.stringify({
    permissions: { quote: true, trade: false },
    token: { status: "logged in" },
  }),
  stderr: "",
};

const request = {
  instrument: "AAPL",
  assetClass: "us_equity",
  useCase: "finance_research_run",
  asOf: "2026-12-28T20:00:00.000Z",
};

describe("futu CLI real-time quote adapter", () => {
  it("maps bare US tickers and MARKET.CODE symbols, refusing other asset classes", () => {
    expect(toFutuCliSymbol("aapl", "us_equity")).toBe("US.AAPL");
    expect(toFutuCliSymbol("HK.00700", "hk_equity")).toBe("HK.00700");
    expect(toFutuCliSymbol("BTCUSDT", "crypto")).toBeUndefined();
    expect(toFutuCliSymbol("AAPL", "prediction_market")).toBeUndefined();
  });

  it("reports a missing login explicitly instead of silently degrading", async () => {
    const runner: FutuCliRunner = async () => ({
      stdout: JSON.stringify({
        permissions: { quote: false, trade: false },
        token: { status: "not logged in" },
      }),
      stderr: "Error: not logged in",
    });
    const adapter = createFutuCliQuoteAdapter({ runner });
    await expect(adapter.collect(request, new AbortController().signal)).rejects.toThrow(
      'futu CLI is not logged in (token status: not logged in); run "futu auth login"',
    );
  });

  it("rejects a logged-in account without quote permission", async () => {
    const runner: FutuCliRunner = async () => ({
      stdout: JSON.stringify({
        permissions: { quote: false, trade: false },
        token: { status: "logged in" },
      }),
      stderr: "",
    });
    const adapter = createFutuCliQuoteAdapter({ runner });
    await expect(adapter.collect(request, new AbortController().signal)).rejects.toThrow(
      "no quote permission",
    );
  });

  it("converts a realtime futu quote into a provenance-bound observation", async () => {
    const calls: string[][] = [];
    const runner: FutuCliRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "auth") {
        return AUTH_OK;
      }
      return {
        stdout: JSON.stringify({
          data: [
            {
              code: "US.AAPL",
              last: 275.42,
              update_time: "2026-12-28T20:00:00Z",
              currency: "USD",
            },
          ],
        }),
        stderr: "",
      };
    };
    const adapter = createFutuCliQuoteAdapter({ runner });
    const observation = await adapter.collect(request, new AbortController().signal);
    expect(calls[0]).toEqual(["auth", "status", "--format", "json"]);
    expect(calls[1]).toEqual(["quote", "US.AAPL", "--format", "json"]);
    expect(observation).toMatchObject({
      providerName: "futu-cli-quote",
      providerRole: "primary_market_data",
      delayStatus: "realtime",
      fields: [
        {
          name: "last_price",
          value: 275.42,
          currency: "USD",
          adjusted: false,
          sourceTimestamp: "2026-12-28T20:00:00.000Z",
          sourceUrlOrArtifact: "futu-cli:quote:US.AAPL",
        },
      ],
    });
  });

  it("parses the real futu quote JSON shape with data_time epoch milliseconds", () => {
    const stdout = JSON.stringify([
      {
        code: "US.AAPL",
        data_date: "2026-12-24",
        data_time: 1798135200080,
        last_price: 345.67,
        prev_close_price: 342.43,
        sec_status: "NORMAL",
      },
    ]);
    expect(parseFutuQuoteObservation(stdout, "US.AAPL")).toEqual({
      price: 345.67,
      quoteTimestamp: new Date(1798135200080).toISOString(),
      currency: "USD",
    });
  });

  it("derives HKD for HK.00700 from market prefix instead of defaulting to USD", () => {
    const stdout = JSON.stringify([
      {
        code: "HK.00700",
        data_date: "2026-12-28",
        data_time: 1798444131000,
        last_price: 350.8,
      },
    ]);
    expect(parseFutuQuoteObservation(stdout, "HK.00700")).toEqual({
      price: 350.8,
      quoteTimestamp: new Date(1798444131000).toISOString(),
      currency: "HKD",
    });
    expect(() =>
      parseFutuQuoteObservation(JSON.stringify({ last: 10, data_time: 1798444131000 }), "XX.123"),
    ).toThrow("no declared currency");
  });

  it("refreshes a near-expiry token non-interactively and caches the check briefly", async () => {
    const nowMs = Date.parse("2026-12-28T08:00:00.000Z");
    const calls: string[][] = [];
    let nearExpiry = true;
    const runner: FutuCliRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "auth" && args[1] === "login") {
        nearExpiry = false;
        return { stdout: "Already signed in. Reusing the existing token.\n", stderr: "" };
      }
      return {
        stdout: JSON.stringify({
          permissions: { quote: true, trade: false },
          token: {
            status: "logged in",
            expires_at: nearExpiry
              ? Math.floor(nowMs / 1000) + 5 * 60
              : Math.floor(nowMs / 1000) + 2 * 3600,
          },
        }),
        stderr: "",
      };
    };
    const cache: FutuCliAuthCache = {};
    const status = await ensureFutuCliAuth(runner, { now: () => nowMs, cache });
    expect(status.expiresAt).toBe("2026-12-28T10:00:00.000Z");
    expect(calls).toEqual([
      ["auth", "status", "--format", "json"],
      ["auth", "login", "--reuse-token", "--no-browser"],
      ["auth", "status", "--format", "json"],
    ]);
    const before = calls.length;
    await ensureFutuCliAuth(runner, { now: () => nowMs + 10_000, cache });
    expect(calls.length).toBe(before);
  });

  it("reports an explicit manual-login blocker when refresh fails", async () => {
    const nowMs = Date.parse("2026-12-28T08:00:00.000Z");
    const runner: FutuCliRunner = async (args) => {
      if (args[1] === "login") {
        return { stdout: "", stderr: "refresh unavailable" };
      }
      return {
        stdout: JSON.stringify({
          permissions: { quote: false, trade: false },
          token: { status: "not logged in", expires_at: Math.floor(nowMs / 1000) - 60 },
        }),
        stderr: "Error: not logged in",
      };
    };
    await expect(ensureFutuCliAuth(runner, { now: () => nowMs })).rejects.toThrow(
      'run "futu auth login"',
    );
  });

  it("refuses a timestamp without a timezone instead of guessing one", () => {
    expect(() =>
      parseFutuQuoteObservation(
        JSON.stringify({ last: 100, update_time: "2026-12-28 15:00:00" }),
        "US.AAPL",
      ),
    ).toThrow("no timezone-qualified timestamp");
  });
});
