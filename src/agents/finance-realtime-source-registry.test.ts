import { describe, expect, it, vi } from "vitest";
import { ApiCallError } from "./api-call-contract.js";
import type { FinanceDataGatewayObservationInput } from "./finance-data-gateway.js";
import {
  createFinanceRealtimeSourceRegistry,
  createYahooDelayedMarketAdapter,
  inspectFinanceRealtimeSourceRegistry,
  resolveFinanceRealtimeSourceRegistryOptionsFromEnv,
  runFinanceRealtimeRefresh,
  type FinanceRealtimeSourceAdapter,
} from "./finance-realtime-source-registry.js";

describe("Yahoo prediction-market source eligibility", () => {
  it("excludes explicit prediction_market identifiers without narrowing existing other classes", () => {
    const yahoo = createYahooDelayedMarketAdapter();
    for (const assetClass of ["prediction_market", " Prediction_Market ", "crypto"]) {
      expect(yahoo.supports({ ...request, assetClass })).toBe(false);
    }
    for (const assetClass of [
      "equity",
      "etf",
      "index",
      "fx",
      "commodities",
      "unknown_legacy_class",
    ]) {
      expect(yahoo.supports({ ...request, assetClass })).toBe(true);
    }
  });
});

const request = {
  instrument: "QQQ",
  assetClass: "etf",
  useCase: "realtime_source_registry_test",
  asOf: "2026-07-01T20:05:00.000Z",
  freshnessMaxMinutes: 90,
  requireOfficialReference: true,
} as const;

function observation(
  providerName: string,
  providerRole: FinanceDataGatewayObservationInput["providerRole"],
  value = 725.17,
): FinanceDataGatewayObservationInput {
  return {
    providerName,
    providerRole,
    sourceFamily: "market_data_api",
    observedAt: request.asOf,
    timezone: "UTC",
    delayStatus: "delayed",
    fields: [
      {
        name: "last_price",
        value,
        currency: "USD",
        adjusted: false,
        fieldDefinition: "delayed consolidated last price",
        sourceTimestamp: "2026-07-01T20:00:00.000Z",
        sourceUrlOrArtifact: `fixture://${providerName}/QQQ`,
      },
    ],
  };
}

function adapter(params: {
  id: string;
  providerRole: FinanceRealtimeSourceAdapter["providerRole"];
  priority: number;
  result: FinanceDataGatewayObservationInput | Error;
}): FinanceRealtimeSourceAdapter {
  return {
    id: params.id,
    providerName: params.id,
    providerRole: params.providerRole,
    priority: params.priority,
    supports: () => true,
    collect: async () => {
      if (params.result instanceof Error) {
        throw params.result;
      }
      return params.result;
    },
  };
}

describe("finance realtime source registry", () => {
  it("bounds a stalled availability hook inside the source timeout", async () => {
    let aborted = false;
    const collect = vi.fn();
    const source = adapter({
      id: "stalled",
      providerRole: "primary_market_data",
      priority: 0,
      result: observation("stalled", "primary_market_data"),
    });
    const receipt = await runFinanceRealtimeRefresh({
      request,
      timeoutMs: 20,
      adapters: [
        {
          ...source,
          collect,
          unavailableForRequest: async (_request, signal) =>
            new Promise<ApiCallError | undefined>(() => {
              signal.addEventListener(
                "abort",
                () => {
                  aborted = true;
                },
                { once: true },
              );
            }),
        },
      ],
    });
    expect(receipt.status).toBe("blocked");
    expect(receipt.sourceAttempts[0].apiCalls).toContainEqual(
      expect.objectContaining({ transportError: "timeout" }),
    );
    expect(aborted).toBe(true);
    expect(collect).not.toHaveBeenCalled();
  });
  it("does not inspect an unused lower-priority adapter's stalled availability hook", async () => {
    const hook = vi.fn(async () => new Promise<ApiCallError | undefined>(() => {}));
    const good = adapter({
      id: "good",
      providerRole: "primary_market_data",
      priority: 0,
      result: observation("good", "primary_market_data"),
    });
    const receipt = await runFinanceRealtimeRefresh({
      request: { ...request, requireOfficialReference: false },
      maxSources: 1,
      adapters: [good, { ...good, id: "unused", priority: 99, unavailableForRequest: hook }],
    });
    expect(receipt.selectedSourceIds).toEqual(["good"]);
    expect(hook).not.toHaveBeenCalled();
    expect(receipt.sourceAttempts[0].status).toBe("succeeded");
  });
  it("replaces a quota-limited primary without losing cross-check or official gates", async () => {
    const blockedCollect = vi.fn();
    const source = (
      id: string,
      role: FinanceRealtimeSourceAdapter["providerRole"],
      priority: number,
    ) => adapter({ id, providerRole: role, priority, result: observation(id, role) });
    const receipt = await runFinanceRealtimeRefresh({
      request,
      maxSources: 3,
      adapters: [
        {
          ...source("limited", "primary_market_data", 0),
          unavailableForRequest: async () => new ApiCallError("http_error", 402, 60_000),
          collect: blockedCollect,
        },
        source("backup", "primary_market_data", 1),
        source("cross", "cross_check_market_data", 2),
        source("official", "official_or_issuer_reference", 3),
      ],
    });
    expect(receipt.selectedSourceIds).toEqual(["backup", "cross", "official"]);
    expect(blockedCollect).not.toHaveBeenCalled();
    expect(receipt.sourceAttempts.find((attempt) => attempt.adapterId === "limited")).toMatchObject(
      {
        status: "failed",
        apiCalls: [expect.objectContaining({ httpStatus: 402, retryAfterMs: 60_000 })],
      },
    );
  });
  it("inspects preferred and fallback adapters without calling the network", () => {
    let calls = 0;
    const source: FinanceRealtimeSourceAdapter = {
      ...adapter({
        id: "primary-fixture",
        providerRole: "primary_market_data",
        priority: 1,
        result: observation("primary-fixture", "primary_market_data"),
      }),
      collect: async () => {
        calls += 1;
        return observation("primary-fixture", "primary_market_data");
      },
    };

    const inspection = inspectFinanceRealtimeSourceRegistry(request, [source]);

    expect(inspection.candidateAdapters).toEqual([
      expect.objectContaining({ id: "primary-fixture", priority: 1 }),
    ]);
    expect(inspection.noNetworkCalled).toBe(true);
    expect(calls).toBe(0);
  });

  it("continues after a preferred adapter fails and preserves the gateway evidence gate", async () => {
    const receipt = await runFinanceRealtimeRefresh({
      request,
      adapters: [
        adapter({
          id: "primary-preferred",
          providerRole: "primary_market_data",
          priority: 1,
          result: new Error("429 from preferred source"),
        }),
        adapter({
          id: "primary-fallback",
          providerRole: "primary_market_data",
          priority: 2,
          result: observation("primary-fallback", "primary_market_data"),
        }),
        adapter({
          id: "cross-check",
          providerRole: "cross_check_market_data",
          priority: 1,
          result: observation("cross-check", "cross_check_market_data"),
        }),
        adapter({
          id: "issuer",
          providerRole: "official_or_issuer_reference",
          priority: 1,
          result: observation("issuer", "official_or_issuer_reference"),
        }),
      ],
    });

    expect(receipt.status).toBe("ready");
    expect(receipt.snapshot?.qualityStatus).toBe("ready");
    expect(receipt.sourceAttempts).toEqual([
      expect.objectContaining({ adapterId: "primary-preferred", status: "failed" }),
      expect.objectContaining({ adapterId: "primary-fallback", status: "succeeded" }),
      expect.objectContaining({ adapterId: "cross-check", status: "succeeded" }),
      expect.objectContaining({ adapterId: "issuer", status: "succeeded" }),
    ]);
    expect(receipt.notTouched).toContain("trading_execution");
  });

  it("does not hide a conflict when two healthy sources disagree", async () => {
    const receipt = await runFinanceRealtimeRefresh({
      request: { ...request, requireOfficialReference: false },
      adapters: [
        adapter({
          id: "primary",
          providerRole: "primary_market_data",
          priority: 1,
          result: observation("primary", "primary_market_data", 725.17),
        }),
        adapter({
          id: "cross-check",
          providerRole: "cross_check_market_data",
          priority: 1,
          result: observation("cross-check", "cross_check_market_data", 726.01),
        }),
      ],
    });

    expect(receipt.status).toBe("needs_review");
    expect(receipt.snapshot?.conflicts).toHaveLength(1);
    expect(receipt.requiredNextSteps).toContain("run_data_provenance_quality_review");
  });

  it("keeps a cross-check slot when primary sources exceed the source limit", async () => {
    const receipt = await runFinanceRealtimeRefresh({
      request: { ...request, requireOfficialReference: false },
      maxSources: 2,
      adapters: [
        adapter({
          id: "primary-1",
          providerRole: "primary_market_data",
          priority: 1,
          result: observation("primary-1", "primary_market_data"),
        }),
        adapter({
          id: "primary-2",
          providerRole: "primary_market_data",
          priority: 2,
          result: observation("primary-2", "primary_market_data"),
        }),
        adapter({
          id: "cross-check",
          providerRole: "cross_check_market_data",
          priority: 1,
          result: observation("cross-check", "cross_check_market_data"),
        }),
      ],
    });

    expect(receipt.selectedSourceIds).toEqual(["primary-1", "cross-check"]);
    expect(receipt.snapshot?.missingEvidence).not.toContain("cross_check_market_data_provider");
  });

  it("blocks an observation whose source timestamp is newer than the historical cutoff", async () => {
    const receipt = await runFinanceRealtimeRefresh({
      request,
      adapters: [
        adapter({
          id: "future-primary",
          providerRole: "primary_market_data",
          priority: 1,
          result: {
            ...observation("future-primary", "primary_market_data"),
            fields: [
              {
                ...observation("future-primary", "primary_market_data").fields[0],
                sourceTimestamp: "2026-07-02T00:00:00.000Z",
              },
            ],
          },
        }),
      ],
    });

    expect(receipt.status).toBe("blocked");
    expect(receipt.snapshot).toBeUndefined();
    expect(receipt.sourceAttempts[0]).toEqual(
      expect.objectContaining({ status: "failed", error: "source_error" }),
    );
  });

  it("accepts collection-time observations within the bounded live-now skew", async () => {
    const liveTimestamp = new Date(Date.now() + 60_000).toISOString();
    const receipt = await runFinanceRealtimeRefresh({
      request: {
        ...request,
        asOf: "2020-01-01T00:00:00.000Z",
        asOfMode: "live_now",
        requireOfficialReference: false,
      },
      adapters: (["primary_market_data", "cross_check_market_data"] as const).map(
        (providerRole, index) =>
          adapter({
            id: `live-${index === 0 ? "primary" : "cross-check"}`,
            providerRole,
            priority: index + 1,
            result: {
              ...observation(`live-${index === 0 ? "primary" : "cross-check"}`, providerRole),
              observedAt: liveTimestamp,
              fields: [
                {
                  ...observation(`live-${index === 0 ? "primary" : "cross-check"}`, providerRole)
                    .fields[0],
                  sourceTimestamp: liveTimestamp,
                },
              ],
            },
          }),
      ),
    });

    expect(receipt.status).toBe("ready");
    expect(receipt.snapshot?.qualityStatus).toBe("ready");
  });

  it("reserves a bounded source slot for required official evidence", async () => {
    const receipt = await runFinanceRealtimeRefresh({
      request,
      maxSources: 3,
      adapters: [
        adapter({
          id: "primary-1",
          providerRole: "primary_market_data",
          priority: 1,
          result: observation("primary-1", "primary_market_data"),
        }),
        adapter({
          id: "primary-2",
          providerRole: "primary_market_data",
          priority: 2,
          result: observation("primary-2", "primary_market_data"),
        }),
        adapter({
          id: "primary-3",
          providerRole: "primary_market_data",
          priority: 3,
          result: observation("primary-3", "primary_market_data"),
        }),
        adapter({
          id: "official",
          providerRole: "official_or_issuer_reference",
          priority: 1,
          result: observation("official", "official_or_issuer_reference"),
        }),
      ],
    });
    expect(receipt.selectedSourceIds).toEqual(["primary-1", "primary-2", "official"]);
    expect(receipt.selectedSourceIds).toContain("official");
  });

  it("keeps the default public source explicitly injectable and delayed", () => {
    const registry = createFinanceRealtimeSourceRegistry({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            chart: {
              result: [
                {
                  meta: {
                    currency: "USD",
                    regularMarketPrice: 725.17,
                    regularMarketTime: 1782936000,
                  },
                },
              ],
              error: null,
            },
          }),
      }),
    });

    expect(registry).toHaveLength(12);
    expect(registry.map((adapter) => adapter.id)).toEqual([
      "futu_cli_quote",
      "binance_public_crypto_ticker",
      "kraken_public_crypto_ticker",
      "coinbase_exchange_public_crypto_ticker",
      "bybit_public_crypto_ticker",
      "okx_public_crypto_ticker",
      "bitstamp_public_crypto_ticker",
      "nasdaq_exchange_quote",
      "stooq_public_daily",
      "sec_edgar_official_reference",
      "sec_edgar_companyfacts",
      "invesco_qqq_issuer_reference",
    ]);
    expect(registry[0]?.providerRole).toBe("primary_market_data");
    expect(createFinanceRealtimeSourceRegistry({ includeYahooPublicSource: true })[0]?.id).toBe(
      "yahoo_public_chart",
    );
  });

  it("filters the registry to crypto sources without calling equity adapters", () => {
    const registry = createFinanceRealtimeSourceRegistry();
    const inspection = inspectFinanceRealtimeSourceRegistry(
      {
        instrument: "BTCUSDT",
        assetClass: "crypto",
        useCase: "crypto_registry_inspection",
        asOf: "2026-09-07T10:45:00.000Z",
        requireOfficialReference: false,
      },
      registry,
    );
    expect(inspection.candidateAdapters.map((adapter) => adapter.id)).toEqual([
      "binance_public_crypto_ticker",
      "kraken_public_crypto_ticker",
      "coinbase_exchange_public_crypto_ticker",
      "bybit_public_crypto_ticker",
      "okx_public_crypto_ticker",
      "bitstamp_public_crypto_ticker",
    ]);
  });

  it("resolves optional provider credentials by name without exposing their values", () => {
    const options = resolveFinanceRealtimeSourceRegistryOptionsFromEnv({
      MASSIVE_API_KEY: "massive-secret",
      ALPACA_API_KEY_ID: "alpaca-id",
      ALPACA_API_SECRET_KEY: "alpaca-secret",
      FINNHUB_API_KEY: "finnhub-secret",
      TWELVE_DATA_API_KEY: "twelve-secret",
    });
    expect(options).toEqual({
      alphaVantageApiKey: undefined,
      coinGeckoApiKey: undefined,
      coinCapApiKey: undefined,
      massiveApiKey: "massive-secret",
      alpacaApiKeyId: "alpaca-id",
      alpacaApiSecretKey: "alpaca-secret",
      alpacaFeed: undefined,
      finnhubApiKey: "finnhub-secret",
      twelveDataApiKey: "twelve-secret",
      includeFutuCliSource: true,
      includeYahooPublicSource: false,
    });
  });
});

describe("realtime API transport governance", () => {
  it("aborts the built-in Yahoo HTTP request at the registry deadline", async () => {
    let httpSignal: AbortSignal | undefined;
    let calls = 0;
    const adapters = createFinanceRealtimeSourceRegistry({
      includeYahooPublicSource: true,
      fetchImpl: async (_url, init) => {
        calls += 1;
        httpSignal = init?.signal;
        return new Promise(() => {});
      },
    }).filter((entry) => entry.id === "yahoo_public_chart");
    const receipt = await runFinanceRealtimeRefresh({
      request,
      adapters,
      timeoutMs: 10,
      correlationId: "refresh-test",
    });
    expect(httpSignal?.aborted).toBe(true);
    expect(calls).toBe(1);
    expect(receipt.status).toBe("blocked");
    expect(receipt.sourceAttempts[0].apiCalls).toEqual([
      expect.objectContaining({
        operation: "http_get",
        status: "timed_out",
        correlationId: "refresh-test",
      }),
      expect.objectContaining({ operation: "collect", status: "timed_out" }),
    ]);
  });

  it("does not invoke any adapter when refresh is already cancelled", async () => {
    const collect = vi.fn();
    const source = {
      ...adapter({
        id: "cancel-test",
        providerRole: "primary_market_data",
        priority: 1,
        result: new Error("unused"),
      }),
      collect,
    };
    const receipt = await runFinanceRealtimeRefresh({
      request,
      adapters: [source],
      signal: AbortSignal.abort("secret-reason"),
    });
    expect(collect).not.toHaveBeenCalled();
    expect(receipt.adaptersCalled).toBe(false);
    expect(receipt.sourceAttempts[0].apiCalls?.[0].status).toBe("cancelled");
    expect(JSON.stringify(receipt)).not.toContain("secret-reason");
  });
});

it("only enables CoinCap when a key is configured", () => {
  expect(
    createFinanceRealtimeSourceRegistry().some((a) => a.id === "coincap_public_crypto_asset"),
  ).toBe(false);
  expect(
    createFinanceRealtimeSourceRegistry({ coinCapApiKey: "fixture-key" }).some(
      (a) => a.id === "coincap_public_crypto_asset",
    ),
  ).toBe(true);
});
