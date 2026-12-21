import { describe, expect, it } from "vitest";
import {
  createBinancePublicEodHistoryCollectionAdapter,
  createChinaReachableUsEodHistoryCollectionAdapter,
  createSp500ConstituentsCollectionAdapter,
} from "./finance-free-market-collection-adapters.js";

const DAY = 86_400_000;
const BASE = Date.parse("2026-09-01T00:00:00Z");

/** Minimal kline rows: [opened, open, high, low, close, volume, closed]. */
function klines(count: number): unknown[][] {
  return Array.from({ length: count }, (_, index) => [
    BASE + index * DAY,
    "100",
    "101",
    "99",
    "100",
    "1000",
    BASE + index * DAY + DAY - 1,
  ]);
}

/** Records the URL so the limit actually sent to the venue can be asserted. */
function harness(rows: unknown[][]) {
  const urls: string[] = [];
  const fetchImpl = async (url: string) => {
    urls.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify(rows) };
  };
  return { urls, adapter: createBinancePublicEodHistoryCollectionAdapter({ fetchImpl }) };
}

const request = {
  instrument: "BTCUSDT",
  assetClass: "crypto",
  collection: "eod_history",
  fromDate: "2026-09-01",
  toDate: "2026-09-03",
  asOf: "2026-09-04T00:00:00.000Z",
} as const;

/**
 * `limit` was read independently in seven adapters and the degenerate values did seven different
 * things — `slice(0, 0)` yields nothing while `slice(-0)` yields *everything*, and `slice(0, -5)`
 * drops the last five rather than returning five. A zero in particular returns an empty result that
 * a reader cannot tell apart from "no data in this window".
 */
describe("a declared collection limit", () => {
  it("is sent through when it is a positive integer", async () => {
    const { urls, adapter } = harness(klines(3));
    await adapter.collect({ ...request, limit: 500 }, new AbortController().signal);
    expect(urls[0] && new URL(urls[0]).searchParams.get("limit")).toBe("500");
  });

  it("keeps its own fallback when it is not declared", async () => {
    const { urls, adapter } = harness(klines(3));
    await adapter.collect(request, new AbortController().signal);
    expect(urls[0] && new URL(urls[0]).searchParams.get("limit")).toBe("1000");
  });

  it("is refused when it would make the window empty, inverted or fractional", async () => {
    for (const limit of [0, -5, 1.5, Number.NaN]) {
      const { adapter } = harness(klines(3));
      await expect(
        adapter.collect({ ...request, limit }, new AbortController().signal),
      ).rejects.toThrow(/limit must be a positive integer/);
    }
  });
});

describe("China-reachable US equity EOD completeness", () => {
  it("rejects today's partial bar and accepts it after the New York cash close", async () => {
    const payload = JSON.stringify({
      data: { klines: ["2026-09-08,100,101,102,99,1000"] },
    });
    const adapter = createChinaReachableUsEodHistoryCollectionAdapter({
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => payload }),
    });
    const request = {
      instrument: "SPY",
      assetClass: "us_equity",
      collection: "eod_history",
      limit: 10,
    } as const;

    await expect(
      adapter.collect(
        { ...request, asOf: "2026-09-08T19:59:59.000Z" },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/no usable OHLCV rows/);
    const afterClose = await adapter.collect(
      { ...request, asOf: "2026-09-08T20:00:00.000Z" },
      new AbortController().signal,
    );

    expect(afterClose).toHaveLength(1);
    expect(afterClose[0]?.sourceTimestamp).toBe("2026-09-08T20:00:00.000Z");
    expect(afterClose[0]?.data).toEqual(
      expect.objectContaining({ date: "2026-09-08", close: 101 }),
    );
  });

  it("requests a window long enough for the declared bar limit", async () => {
    const urls: string[] = [];
    const adapter = createChinaReachableUsEodHistoryCollectionAdapter({
      fetchImpl: async (url) => {
        urls.push(url);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ data: { klines: ["2026-09-08,100,101,102,99,1000"] } }),
        };
      },
    });

    await adapter.collect(
      {
        instrument: "SPY",
        assetClass: "us_equity",
        collection: "eod_history",
        limit: 1200,
        asOf: "2026-09-09T00:00:00.000Z",
      },
      new AbortController().signal,
    );

    const historyUrls = urls
      .map((url) => new URL(url))
      .filter((url) => url.searchParams.get("beg") !== url.searchParams.get("end"));
    expect(historyUrls).toHaveLength(1);
    const beg = historyUrls[0]?.searchParams.get("beg") ?? "";
    const end = historyUrls[0]?.searchParams.get("end") ?? "";
    const spanDays =
      (Date.parse(`${end.slice(0, 4)}-${end.slice(4, 6)}-${end.slice(6, 8)}T00:00:00.000Z`) -
        Date.parse(`${beg.slice(0, 4)}-${beg.slice(4, 6)}-${beg.slice(6, 8)}T00:00:00.000Z`)) /
      86_400_000;
    // 1,200 bars need roughly five years of sessions; a fixed 365-day window
    // silently returned one year and made the eligibility screen reject the symbol.
    expect(spanDays).toBeGreaterThanOrEqual(1_700);
  });
});

const CSV =
  "Symbol,Security,GICS Sector,GICS Sub-Industry,Headquarters Location\n" +
  'MMM,3M,Industrials,Industrial Conglomerates,"Saint Paul, Minnesota"\n' +
  'AOS,A. O. Smith,Industrials,Building Products,"Milwaukee, Wisconsin"\n';

describe("S&P 500 constituents reference adapter", () => {
  it("parses quoted CSV fields into symbol and GICS sector relationship data", async () => {
    const adapter = createSp500ConstituentsCollectionAdapter({
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => CSV }),
    });
    const items = await adapter.collect(
      {
        instrument: "SPY",
        assetClass: "us_equity",
        collection: "market_reference",
        asOf: "2026-12-20T00:00:00.000Z",
        asOfMode: "live_now",
      },
      new AbortController().signal,
    );
    expect(items).toHaveLength(2);
    expect(items[0]?.data).toMatchObject({
      symbol: "MMM",
      index: "S&P 500",
      gicsSector: "Industrials",
      gicsSubIndustry: "Industrial Conglomerates",
    });
    expect(items[1]?.data).toMatchObject({ symbol: "AOS", gicsSector: "Industrials" });
  });

  it("does not claim a K-line request", () => {
    const adapter = createSp500ConstituentsCollectionAdapter({
      fetchImpl: async () => {
        throw new Error("should not fetch");
      },
    });
    expect(
      adapter.supports({
        instrument: "SPY",
        assetClass: "us_equity",
        collection: "eod_history",
        asOf: "2026-12-20T00:00:00.000Z",
      }),
    ).toBe(false);
  });
});

it("rejects historical cutoffs because the CSV has no point-in-time snapshot", async () => {
  const adapter = createSp500ConstituentsCollectionAdapter({
    fetchImpl: async () => {
      throw new Error("must not fetch");
    },
  });
  await expect(
    adapter.collect(
      {
        instrument: "SPY",
        assetClass: "us_equity",
        collection: "market_reference",
        asOf: "2020-01-01T00:00:00.000Z",
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow("point-in-time");
});
