import { describe, expect, it } from "vitest";
import type { FetchImpl } from "./finance-live-market-source.js";
import {
  createAlpacaUsEquityQuoteAdapter,
  createFinnhubUsEquityQuoteAdapter,
  createMassiveUsEquitySnapshotAdapter,
  createSecCompanyFactsAdapter,
  createSecAnnualOperatingStatementsAdapter,
  createTwelveDataUsEquityQuoteAdapter,
} from "./finance-us-equity-source-adapters.js";

const REQUEST = {
  instrument: "AAPL",
  assetClass: "us_equity",
  useCase: "us_equity_source_adapter_test",
  asOf: "2026-09-07T14:00:00.000Z",
} as const;

describe("US equity finance source adapters", () => {
  it("resolves a ticker through the official SEC map and normalizes company facts", async () => {
    const fetchImpl: FetchImpl = async (url) => ({
      ok: true,
      status: 200,
      text: async () =>
        url.includes("company_tickers")
          ? JSON.stringify({ 0: { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." } })
          : JSON.stringify({
              entityName: "Apple Inc.",
              facts: {
                "us-gaap": {
                  Revenues: {
                    label: "Revenues",
                    units: {
                      USD: [{ val: 1000, filed: "2026-08-01", end: "2026-06-30", form: "10-Q" }],
                    },
                  },
                  Assets: {
                    label: "Assets",
                    units: {
                      USD: [{ val: 5000, filed: "2026-08-01", end: "2026-06-30", form: "10-Q" }],
                    },
                  },
                },
                dei: {
                  EntityCommonStockSharesOutstanding: {
                    label: "Entity Common Stock Shares Outstanding",
                    units: {
                      shares: [{ val: 100, filed: "2026-08-01", end: "2026-06-30", form: "10-Q" }],
                    },
                  },
                },
              },
            }),
    });
    const observation = await createSecCompanyFactsAdapter({ fetchImpl }).collect(
      REQUEST,
      new AbortController().signal,
    );
    expect(observation.providerRole).toBe("official_or_issuer_reference");
    expect(observation.sourceFamily).toBe("fundamentals_api");
    expect(observation.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "fundamental_revenue", value: 1000 }),
        expect.objectContaining({ name: "fundamental_assets", value: 5000 }),
        expect.objectContaining({ name: "shares_outstanding", value: 100 }),
      ]),
    );
  });

  it("resolves foreign annual issuers within the existing two-HTTP allowance", async () => {
    const urls: string[] = [];
    const fetchImpl: FetchImpl = async (url) => {
      urls.push(url);
      if (url.includes("company_tickers")) {
        throw new Error("annual issuer lookup must not spend a third HTTP call on the ticker map");
      }
      if (url.includes("search-index")) {
        const query = new URL(url).searchParams;
        expect(query.get("entityName")).toBe("FOREIGN");
        expect(query.has("q")).toBe(false);
        expect(query.get("forms")?.split(",")).toContain("20-F");
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              hits: {
                hits: [
                  {
                    _source: {
                      ciks: ["1234"],
                      display_names: ["Foreign Issuer (FOREIGN) (CIK 0000001234)"],
                    },
                  },
                ],
              },
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            facts: {
              "ifrs-full": {
                CashFlowsFromUsedInOperatingActivities: {
                  units: {
                    EUR: [
                      {
                        val: 150,
                        start: "2025-01-01",
                        end: "2025-12-31",
                        filed: "2026-02-10",
                        form: "20-F",
                        accn: "foreign-26-001",
                      },
                    ],
                  },
                },
              },
            },
          }),
      };
    };
    const rows = await createSecAnnualOperatingStatementsAdapter({ fetchImpl }).collect(
      {
        instrument: "FOREIGN",
        assetClass: "us_equity",
        collection: "financial_statements",
        asOf: REQUEST.asOf,
      },
      new AbortController().signal,
    );
    expect(rows[0].data).toMatchObject({
      cik: "0000001234",
      reportedCurrency: "EUR",
      operatingCashFlow: 150,
    });
    expect(urls.at(-1)).toContain("CIK0000001234.json");
    expect(urls).toHaveLength(2);
  });

  it("keeps API credentials out of the recorded source URL", async () => {
    const urls: string[] = [];
    const fetchImpl: FetchImpl = async (url) => {
      urls.push(url);
      if (url.includes("massive.com")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ ticker: { lastTrade: { p: 200, t: 1788780000 }, day: { v: 10 } } }),
        };
      }
      if (url.includes("alpaca.markets")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              quotes: { AAPL: { bp: 199, ap: 201, t: "2026-09-07T13:59:00.000Z" } },
            }),
        };
      }
      if (url.includes("finnhub.io")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ c: 200, t: 1788780000 }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ close: "200", timestamp: "1788780000" }),
      };
    };

    const adapters = [
      createMassiveUsEquitySnapshotAdapter({ apiKey: "massive-secret", fetchImpl }),
      createAlpacaUsEquityQuoteAdapter({
        apiKeyId: "alpaca-id",
        apiSecretKey: "alpaca-secret",
        fetchImpl,
      }),
      createFinnhubUsEquityQuoteAdapter({ apiKey: "finnhub-secret", fetchImpl }),
      createTwelveDataUsEquityQuoteAdapter({ apiKey: "twelve-secret", fetchImpl }),
    ];
    for (const adapter of adapters) {
      const observation = await adapter.collect(REQUEST, new AbortController().signal);
      const sourceUrl = observation.fields[0]?.sourceUrlOrArtifact ?? "";
      expect(sourceUrl).not.toContain("secret");
    }
    expect(urls.some((url) => url.includes("massive-secret"))).toBe(true);
    expect(urls.some((url) => url.includes("twelve-secret"))).toBe(true);
  });

  it("selects the latest SEC fact at or before a historical cutoff", async () => {
    const fetchImpl: FetchImpl = async (url) => ({
      ok: true,
      status: 200,
      text: async () =>
        url.includes("company_tickers")
          ? JSON.stringify({ 0: { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." } })
          : JSON.stringify({
              entityName: "Apple Inc.",
              facts: {
                "us-gaap": {
                  Assets: {
                    units: {
                      USD: [
                        { val: 2_000, filed: "2026-08-01", end: "2026-06-30" },
                        { val: 1_500, filed: "2026-05-01", end: "2026-03-31" },
                      ],
                    },
                  },
                },
              },
            }),
    });
    const observation = await createSecCompanyFactsAdapter({ fetchImpl }).collect(
      { ...REQUEST, asOf: "2026-06-01T00:00:00.000Z" },
      new AbortController().signal,
    );
    expect(observation.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "fundamental_assets", value: 1_500 }),
      ]),
    );
  });

  it.each([null, "", "   ", false, true, [], [42]].map((invalidValue) => ({ invalidValue })))(
    "skips malformed SEC fact %j rather than replacing a valid observation",
    async ({ invalidValue }) => {
      const fetchImpl: FetchImpl = async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            entityName: "Example Inc.",
            facts: {
              "us-gaap": {
                Assets: {
                  units: {
                    USD: [
                      { val: invalidValue, filed: "2026-08-01", end: "2026-06-30" },
                      { val: 1500, filed: "2026-05-01", end: "2026-03-31" },
                    ],
                  },
                },
                Revenues: {
                  units: { USD: [{ val: invalidValue, filed: "2026-08-01", end: "2026-06-30" }] },
                },
              },
            },
          }),
      });
      const observation = await createSecCompanyFactsAdapter({
        fetchImpl,
        cikByInstrument: { AAPL: "320193" },
      }).collect(REQUEST, new AbortController().signal);
      expect(observation.fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "fundamental_assets",
            value: 1500,
            sourceTimestamp: "2026-05-01T00:00:00.000Z",
          }),
        ]),
      );
      expect(observation.fields.some((entry) => entry.name === "fundamental_revenue")).toBe(false);
    },
  );

  it.each([0, "0", "42"])("preserves valid SEC fact %j", async (value) => {
    const fetchImpl: FetchImpl = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          entityName: "Example Inc.",
          facts: {
            "us-gaap": {
              Assets: { units: { USD: [{ val: value, filed: "2026-08-01", end: "2026-06-30" }] } },
            },
          },
        }),
    });
    const observation = await createSecCompanyFactsAdapter({
      fetchImpl,
      cikByInstrument: { AAPL: "320193" },
    }).collect(REQUEST, new AbortController().signal);
    expect(observation.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "fundamental_assets", value: Number(value) }),
      ]),
    );
  });

  it("only supports US equity asset classes", () => {
    const adapter = createMassiveUsEquitySnapshotAdapter({ apiKey: "test-key" });
    expect(adapter.supports(REQUEST)).toBe(true);
    expect(adapter.supports({ ...REQUEST, assetClass: "etf" })).toBe(false);
    expect(adapter.supports({ ...REQUEST, assetClass: "crypto" })).toBe(false);
  });

  it("does not coerce null or blank quote fields into zero", async () => {
    const fetchImpl: FetchImpl = async (url) => ({
      ok: true,
      status: 200,
      text: async () =>
        url.includes("massive.com")
          ? JSON.stringify({ ticker: { day: { c: null, v: "" } } })
          : url.includes("finnhub.io")
            ? JSON.stringify({ c: null, t: 1788780000 })
            : JSON.stringify({ close: "", timestamp: "1788780000" }),
    });
    await expect(
      createMassiveUsEquitySnapshotAdapter({ apiKey: "key", fetchImpl }).collect(
        REQUEST,
        new AbortController().signal,
      ),
    ).rejects.toThrow("no supported fields");
    await expect(
      createFinnhubUsEquityQuoteAdapter({ apiKey: "key", fetchImpl }).collect(
        REQUEST,
        new AbortController().signal,
      ),
    ).rejects.toThrow("no supported fields");
    await expect(
      createTwelveDataUsEquityQuoteAdapter({ apiKey: "key", fetchImpl }).collect(
        REQUEST,
        new AbortController().signal,
      ),
    ).rejects.toThrow("no supported fields");
  });
});
