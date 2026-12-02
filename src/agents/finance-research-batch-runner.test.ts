import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiCallError, createApiSourceGovernanceRegistry } from "./api-call-contract.js";
import { buildFinanceCommitteeContext } from "./finance-agent-committee.js";
import type { FinanceDataGatewayObservationInput } from "./finance-data-gateway.js";
import {
  appendFinanceFundamentalSnapshot,
  readFinanceFundamentalSnapshot,
} from "./finance-fundamental-store.js";
import { resolveFinanceFetch, type FetchImpl } from "./finance-live-market-source.js";
import {
  createFinanceMarketCollectionRegistry,
  type FinanceMarketCollectionAdapter,
  type FinanceMarketCollectionItem,
} from "./finance-market-collection-registry.js";
import type { FinanceRealtimeSourceAdapter } from "./finance-realtime-source-registry.js";
import {
  runFinanceResearchBatch,
  type FinanceResearchBatchOptions,
} from "./finance-research-batch-runner.js";
import { createFinanceQuotaGuard } from "./finance-source-quota.js";

const AS_OF = "2026-09-08T12:00:00.000Z";
const FRESH = "2026-09-08T11:59:00.000Z";
const OLD = "2026-09-07T11:59:00.000Z";

function response(body: unknown, status = 200) {
  return { ok: status === 200, status, text: async () => JSON.stringify(body) };
}

function quote(
  providerName: string,
  providerRole: FinanceRealtimeSourceAdapter["providerRole"],
  timestamp = FRESH,
  value = 100,
): FinanceDataGatewayObservationInput {
  return {
    providerName,
    providerRole,
    sourceFamily: "market_data_api",
    observedAt: AS_OF,
    timezone: "UTC",
    delayStatus: "realtime",
    fields: [
      {
        name: "last_price",
        value,
        currency: "USD",
        fieldDefinition: "last trade",
        sourceTimestamp: timestamp,
        sourceUrlOrArtifact: `https://example.test/${providerName}`,
      },
    ],
  };
}

function realtime(fetchImpl: FetchImpl): FinanceRealtimeSourceAdapter[] {
  return (["primary_market_data", "cross_check_market_data"] as const).map((role, index) => ({
    id: `quote-${index}`,
    providerName: `quote-${index}`,
    providerRole: role,
    priority: index,
    supports: () => true,
    collect: async (request, signal) => {
      const result = await resolveFinanceFetch(fetchImpl)(
        `https://example.test/quote-${index}/${request.instrument}`,
        { signal },
      );
      return JSON.parse(await result.text()) as FinanceDataGatewayObservationInput;
    },
  }));
}

function news(overrides: Partial<FinanceMarketCollectionItem> = {}): FinanceMarketCollectionItem {
  return {
    itemId: "article",
    collection: "news",
    providerName: "news",
    providerRole: "primary_market_data",
    sourceFamily: "market_data_api",
    sourceTimestamp: FRESH,
    observedAt: AS_OF,
    delayStatus: "realtime",
    sourceUrlOrArtifact: "https://example.test/article",
    data: { title: "Market report" },
    ...overrides,
  };
}

function collection(fetchImpl: FetchImpl): FinanceMarketCollectionAdapter {
  return {
    id: "news",
    providerName: "news",
    providerRole: "primary_market_data",
    priority: 0,
    supports: (request) => request.collection === "news",
    collect: async (request, signal) => {
      const result = await resolveFinanceFetch(fetchImpl)(
        `https://example.test/news/${request.instrument}`,
        { signal },
      );
      return JSON.parse(await result.text()) as FinanceMarketCollectionItem[];
    },
  };
}

function fixtureFetch(url: string): ReturnType<FetchImpl> {
  return Promise.resolve(
    response(
      url.includes("/news/")
        ? [news()]
        : quote(
            url.includes("quote-0") ? "quote-0" : "quote-1",
            url.includes("quote-0") ? "primary_market_data" : "cross_check_market_data",
          ),
    ),
  );
}

function options(fetchImpl: FetchImpl = fixtureFetch): FinanceResearchBatchOptions {
  return {
    asOf: AS_OF,
    useCase: "sentiment_and_horizon",
    correlationId: "batch-test",
    targets: [
      {
        id: "btc",
        instrument: "BTC",
        assetClass: "crypto",
        realtime: { requireOfficialReference: false },
        collections: [{ collection: "news", freshnessMaxMinutes: 60 }],
      },
      {
        id: "aapl",
        instrument: "AAPL",
        assetClass: "us_equity",
        realtime: { requireOfficialReference: false },
        collections: [{ collection: "news", freshnessMaxMinutes: 60 }],
      },
    ],
    realtimeAdapters: realtime(fetchImpl),
    collectionAdapters: [collection(fetchImpl)],
    sourceGovernance: createApiSourceGovernanceRegistry({ minIntervalMs: 0 }),
  };
}

const snapshotDirectories: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  snapshotDirectories
    .splice(0)
    .forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }));
});

describe("finance research batch runner", () => {
  it("propagates the live-now mode to every source request", async () => {
    const packet = await runFinanceResearchBatch({ ...options(), asOfMode: "live_now" });

    expect(packet.jobs.every((job) => job.request.asOfMode === "live_now")).toBe(true);
  });

  it("fans out mixed targets and preserves per-job provenance in committee-compatible evidence", async () => {
    const fetchImpl = vi.fn(fixtureFetch);
    const packet = await runFinanceResearchBatch(options(fetchImpl));
    expect(packet.status).toBe("completed");
    expect(packet.jobs.map((job) => [job.targetId, job.kind])).toEqual([
      ["btc", "realtime"],
      ["btc", "collection"],
      ["aapl", "realtime"],
      ["aapl", "collection"],
    ]);
    expect(packet.budget).toMatchObject({
      requestedJobs: 4,
      completedJobs: 4,
      failedJobs: 0,
      callCount: 6,
      receiptCount: 12,
      readyJobs: 4,
      sourceGovernance: "caller_shared",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    const calls = packet.jobs.flatMap((job) => job.apiCalls);
    expect(new Set(calls.map((call) => call.callId)).size).toBe(calls.length);
    for (const job of packet.jobs) {
      expect(job.apiCalls.every((call) => call.correlationId === job.correlationId)).toBe(true);
      expect(job.apiCalls).toEqual(
        job.receipt?.sourceAttempts.flatMap((attempt) => attempt.apiCalls ?? []),
      );
      expect(job.receipt?.notTouched).toEqual(packet.notTouched);
    }
    const context = buildFinanceCommitteeContext({
      ask: "Compare sentiment",
      asOf: AS_OF,
      evidence: packet.committeeEvidence,
    });
    expect(context.decisionMode).toBe("research_only");
    expect(context.evidence).toHaveLength(5);
    expect(packet.notTouched).toContain("trading_execution");
  });

  it("keeps stable job identities across correlation IDs without pretending to cache reads", async () => {
    const fetchImpl = vi.fn(fixtureFetch);
    const first = await runFinanceResearchBatch(options(fetchImpl));
    const second = await runFinanceResearchBatch({
      ...options(fetchImpl),
      correlationId: "second-run",
    });
    expect(first.jobs.map((job) => job.idempotencyKey)).toEqual(
      second.jobs.map((job) => job.idempotencyKey),
    );
    expect(first.jobs[0].correlationId).not.toBe(second.jobs[0].correlationId);
    expect(first.jobs[0].apiCalls[0].callId).not.toBe(second.jobs[0].apiCalls[0].callId);
    expect(fetchImpl).toHaveBeenCalledTimes(12);
  });

  it("enforces job concurrency and a shared source limiter across target jobs", async () => {
    vi.useFakeTimers();
    let active = 0;
    let peak = 0;
    const fetchImpl: FetchImpl = async (url) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      return fixtureFetch(url);
    };
    const base = options(fetchImpl);
    const pending = runFinanceResearchBatch({
      ...base,
      maxConcurrency: 2,
      targets: Array.from({ length: 5 }, (_, index) => ({
        id: String(index),
        instrument: "AAPL",
        assetClass: "us_equity",
        realtime: false as const,
        collections: [{ collection: "news" as const, freshnessMaxMinutes: 60 }],
      })),
      sourceGovernance: createApiSourceGovernanceRegistry({
        minIntervalMs: 10,
        maxConcurrent: 1,
        maxQueue: 2,
      }),
    });
    await vi.runAllTimersAsync();
    const packet = await pending;
    expect(packet.budget.peakConcurrency).toBe(2);
    expect(peak).toBe(1);
    expect(packet.budget.callCount).toBe(5);
    expect(packet.budget.throttleWaitMs).toBeGreaterThan(0);
    expect(packet.jobs[4].queueWaitMs).toBeGreaterThan(0);
  });

  it.each(["stale", "conflict", "failed-source"] as const)(
    "withholds %s realtime values while retaining raw receipts",
    async (kind) => {
      const fetchImpl: FetchImpl = async (url) => {
        if (url.includes("quote-1")) {
          return kind === "failed-source"
            ? response({}, 403)
            : response(
                quote(
                  "quote-1",
                  "cross_check_market_data",
                  kind === "stale" ? OLD : FRESH,
                  kind === "conflict" ? 110 : 100,
                ),
              );
        }
        return fixtureFetch(url);
      };
      const base = options(fetchImpl);
      const packet = await runFinanceResearchBatch({
        ...base,
        targets: [{ ...base.targets[0], collections: [] }],
      });
      const job = packet.jobs[0];
      expect(["blocked", "needs_review"]).toContain(job.status);
      expect(job.receipt).toBeDefined();
      const evidence = JSON.parse(packet.committeeEvidence[1].text);
      expect(evidence.usableAsCurrentEvidence).toBe(false);
      expect(evidence.data).toBeUndefined();
      if (kind === "stale") {
        expect(job.freshnessWarnings.length).toBeGreaterThan(0);
      }
      if (kind === "conflict") {
        expect(job.conflicts).toEqual(["last_price"]);
      }
      if (kind === "failed-source") {
        expect(
          job.apiCalls.some(
            (call) => call.httpStatus === 403 && call.transportError === "forbidden",
          ),
        ).toBe(true);
      }
    },
  );

  // The receipt's own status separates "the fetch worked" from "the fetch returned
  // usable evidence". A record whose timestamp is unparseable, or which lies after
  // the requested `asOf`, is out of the requested window, so the collection receipt
  // reports `needs_review` rather than `ready`. An unknown-delay reading or a
  // contradiction is invalid provenance at the job level, so the record never reaches
  // the committee. An old-but-in-window headline is neither: it is reported as an age
  // warning and still promoted, because age is relevance and the source genuinely
  // returns headlines that old.
  it.each([
    // records, receipt status, job status, promoted to committee?
    [[news({ sourceTimestamp: OLD })], "ready", "needs_review", false],
    [[news({ sourceTimestamp: "invalid" })], "needs_review", "needs_review", false],
    // Dated after the requested cutoff: the look-ahead guard, not an age policy.
    [[news({ sourceTimestamp: "2026-09-09T12:00:00Z" })], "needs_review", "needs_review", false],
    [[news({ delayStatus: "manual_or_unknown" })], "ready", "needs_review", false],
    [[news(), news({ data: { title: "Contradictory revision" } })], "ready", "needs_review", false],
  ] as const)(
    "does not promote invalid, stale, or contradictory collection records",
    async (records, receiptStatus, jobStatus, promoted) => {
      const base = options(async () => response(records));
      const packet = await runFinanceResearchBatch({
        ...base,
        targets: [{ ...base.targets[0], realtime: false }],
      });
      expect(packet.jobs[0].status).toBe(jobStatus);
      expect(packet.jobs[0].receipt?.status).toBe(receiptStatus);
      const data = JSON.parse(packet.committeeEvidence[1].text).data;
      if (promoted) {
        expect(data).toBeDefined();
      } else {
        expect(data).toBeUndefined();
      }
    },
  );

  // The measured reason for the split: the live news source returns headlines 55 to 238
  // hours old, so a 24-hour window classified most valid articles as invalid provenance
  // and starved the quality gate — 28 of 36 missing-evidence entries on the last night
  // run. Age is now reported, not blocking, and only for news.
  it("reports old headlines as an age note, not as invalid provenance", async () => {
    const base = options(async () => response([news({ sourceTimestamp: "2026-09-01T12:00:00Z" })]));
    const packet = await runFinanceResearchBatch({
      ...base,
      includeReviewEvidence: true,
      targets: [{ ...base.targets[0], realtime: false }],
    });
    // The job is still marked for review — a reader must be able to see the wire was
    // thin — but with the age prefix, which the run-level missingEvidence can tell
    // apart from a genuine provenance defect.
    expect(packet.jobs[0]?.status).toBe("needs_review");
    expect(packet.jobs[0]?.freshnessWarnings.join(" ")).toContain("older_than_requested_window");
    expect(packet.jobs[0]?.freshnessWarnings.join(" ")).not.toContain(
      "stale_or_invalid_collection_provenance",
    );
    // The record still reaches the committee as review data: withholding it was the
    // starvation. An aged-news job is `needs_review`, so the verified-evidence slot
    // (`data`) stays empty by design — the receipt travels in `reviewData` instead,
    // labelled unverified, while the run-level gate can tell an age note from a
    // provenance defect and stop treating old headlines as missing evidence.
    expect(JSON.parse(packet.committeeEvidence[1].text).reviewData).toBeDefined();
  });

  // The look-ahead guard is the part that must never move: a headline dated after the
  // requested cutoff is exactly the defect the age window was never about.
  it("still withholds a headline dated after the requested cutoff", async () => {
    const future = new Date(Date.parse(AS_OF) + 6 * 3_600_000).toISOString();
    const base = options(async () => response([news({ sourceTimestamp: future })]));
    const packet = await runFinanceResearchBatch({
      ...base,
      targets: [{ ...base.targets[0], realtime: false }],
    });
    expect(packet.jobs[0]?.status).toBe("needs_review");
    expect(packet.jobs[0]?.freshnessWarnings.join(" ")).toContain(
      "stale_or_invalid_collection_provenance",
    );
    expect(JSON.parse(packet.committeeEvidence[1].text).data).toBeUndefined();
  });

  it("does not reject a record merely because we fetched it after a historical asOf", async () => {
    // `observedAt` is when *we* fetched. For a historical `asOf` that is always later, so bounding
    // it by `asOf` rejected every record from any adapter that stamps the real fetch time — a
    // source that returned valid in-window data could not contribute evidence at all. The
    // look-ahead guard belongs to `sourceTimestamp`, which this record satisfies.
    const fetchedAfterAsOf = new Date(Date.parse(AS_OF) + 6 * 3_600_000).toISOString();
    const base = options(async () =>
      response([news({ sourceTimestamp: FRESH, observedAt: fetchedAfterAsOf })]),
    );
    const packet = await runFinanceResearchBatch({
      ...base,
      targets: [{ ...base.targets[0], realtime: false }],
    });

    expect(packet.jobs[0]?.receipt?.status).toBe("ready");
    expect(packet.jobs[0]?.freshnessWarnings).toEqual([]);
  });

  it("does not call an officially lagged monthly series stale at its period-start timestamp", async () => {
    const macroRecord: FinanceMarketCollectionItem = {
      itemId: "CUUR0000SA0-2026-M07",
      collection: "macro_series",
      providerName: "bls",
      providerRole: "official_or_issuer_reference",
      sourceFamily: "official_macro_data",
      // Period start of the newest observation a September reader can have: July CPI, published
      // mid-August. Its period-start stamp is ~69 days before AS_OF, so a 31-day window rejected
      // the freshest macro data that exists.
      sourceTimestamp: "2026-07-01T00:00:00.000Z",
      observedAt: AS_OF,
      delayStatus: "official_lagged",
      sourceUrlOrArtifact: "https://api.bls.gov/publicAPI/v2/timeseries/data/CUUR0000SA0",
      data: { seriesId: "CUUR0000SA0", value: "336.940" },
    };
    const olderRecord: FinanceMarketCollectionItem = {
      ...macroRecord,
      itemId: "CUUR0000SA0-2025-M12",
      sourceTimestamp: "2025-12-01T00:00:00.000Z",
      data: { seriesId: "CUUR0000SA0", value: "320.100" },
    };
    const adapter: FinanceMarketCollectionAdapter = {
      id: "bls",
      providerName: "bls",
      providerRole: "official_or_issuer_reference",
      priority: 0,
      supports: (request) => request.collection === "macro_series",
      collect: async () => [macroRecord, olderRecord],
    };
    const base = options();
    const packet = await runFinanceResearchBatch({
      ...base,
      collectionAdapters: [adapter],
      targets: [
        {
          id: "cpi",
          instrument: "CUUR0000SA0",
          assetClass: "macro_series",
          realtime: false,
          collections: [
            {
              collection: "macro_series",
              seriesId: "CUUR0000SA0",
              limit: 12,
              freshnessMaxMinutes: 31 * 24 * 60,
            },
          ],
        },
      ],
    });
    expect(packet.jobs[0]?.freshnessWarnings).toEqual([]);
  });

  it("withholds implausibly future collection records from live-now evidence", async () => {
    const future = new Date(Date.now() + 10 * 60_000).toISOString();
    const base = options(async () =>
      response([news({ sourceTimestamp: future, observedAt: future })]),
    );
    const packet = await runFinanceResearchBatch({
      ...base,
      asOfMode: "live_now",
      targets: [{ ...base.targets[0], realtime: false }],
    });

    // A timestamp beyond the live-now future skew is out of the requested window,
    // so the collection receipt itself reports `needs_review`; the raw records are
    // still retained for review, and the committee evidence stays unpromoted.
    expect(packet.jobs[0]?.receipt?.status).toBe("needs_review");
    expect(packet.jobs[0]?.receipt?.missingEvidence).toContain(
      "timestamped_records_within_requested_window",
    );
    expect(packet.jobs[0]?.status).toBe("needs_review");
    expect(packet.jobs[0]?.freshnessWarnings).toContain(
      'stale_or_invalid_collection_provenance:["news","news","article"]',
    );
    expect(JSON.parse(packet.committeeEvidence[0].text).data).toBeUndefined();
  });

  it("preserves partial-source failure even when the realtime gateway itself is ready", async () => {
    const base = options();
    const extra: FinanceRealtimeSourceAdapter = {
      ...base.realtimeAdapters![0],
      id: "extra",
      priority: 9,
      collect: async () => {
        throw new Error("private upstream diagnostic");
      },
    };
    const packet = await runFinanceResearchBatch({
      ...base,
      realtimeAdapters: [...base.realtimeAdapters!, extra],
      targets: [{ ...base.targets[0], collections: [] }],
    });
    expect(packet.jobs[0].receipt?.status).toBe("ready");
    expect(packet.jobs[0].status).toBe("needs_review");
    expect(JSON.stringify(packet)).not.toContain("private upstream diagnostic");
  });

  it("admits a ready collection when only an unused secondary source fails", async () => {
    const base = options();
    const primary = base.collectionAdapters![0];
    const failedSecondary: FinanceMarketCollectionAdapter = {
      ...primary,
      id: "failed-cross-check",
      providerName: "failed-cross-check",
      providerRole: "cross_check_market_data",
      priority: 1,
      collect: async () => {
        throw new Error("private upstream diagnostic");
      },
    };
    const packet = await runFinanceResearchBatch({
      ...base,
      realtimeAdapters: [],
      collectionAdapters: [primary, failedSecondary],
      targets: [{ ...base.targets[0], realtime: false }],
    });

    const job = packet.jobs[0];
    expect(job.receipt?.status).toBe("ready");
    expect(job.status).toBe("ready");
    expect(job.receipt?.requiredNextSteps).toContain("inspect_source_attempt_failures");
    expect(job.receipt?.sourceAttempts).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: "failed" })]),
    );
    const evidence = JSON.parse(packet.committeeEvidence[1].text);
    expect(evidence.usableAsCurrentEvidence).toBe(true);
    expect(evidence.data).toBeDefined();
  });

  it("reports unsupported requests as blocked without making network calls", async () => {
    const fetchImpl = vi.fn(fixtureFetch);
    const packet = await runFinanceResearchBatch({
      ...options(fetchImpl),
      realtimeAdapters: [],
      collectionAdapters: [],
    });
    expect(packet.status).toBe("blocked");
    expect(packet.budget).toMatchObject({
      failedJobs: 4,
      blockedJobs: 4,
      completedJobs: 0,
      callCount: 0,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects an oversized or invalid batch before dispatching any job", async () => {
    const fetchImpl = vi.fn(fixtureFetch);
    const base = options(fetchImpl);
    await expect(runFinanceResearchBatch({ ...base, maxJobs: 3 })).rejects.toThrow("budget");
    await expect(runFinanceResearchBatch({ ...base, targets: [] })).rejects.toThrow("empty");
    await expect(
      runFinanceResearchBatch({ ...base, targets: [base.targets[0], base.targets[0]] }),
    ).rejects.toThrow("duplicate target");
    await expect(
      runFinanceResearchBatch({
        ...base,
        targets: [
          base.targets[0],
          { ...base.targets[1], collections: [{ collection: "news", freshnessMaxMinutes: NaN }] },
        ],
      }),
    ).rejects.toThrow("freshnessMaxMinutes");
    await expect(runFinanceResearchBatch({ ...base, maxConcurrency: 0 })).rejects.toThrow(
      "maxConcurrency",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("caps actual HTTP dispatches under concurrent jobs and reports local rejections separately", async () => {
    const fetchImpl = vi.fn(fixtureFetch);
    const packet = await runFinanceResearchBatch({
      ...options(fetchImpl),
      maxApiCalls: 3,
      maxSourcesPerJob: 2,
      retry: { attempts: 1 },
    });

    expect(packet.status).toBe("partial");
    expect(packet.budget).toMatchObject({
      maxApiCalls: 3,
      reservedCallBudget: 3,
      httpDispatchCount: 3,
      rejectedDispatchCount: 3,
      budgetAccounting: "actual_dispatch",
      callCount: 6,
      blockedJobs: 2,
    });
    expect(
      packet.jobs
        .flatMap((job) => job.apiCalls)
        .filter(
          (call) => call.operation === "http_get" && call.transportError === "budget_exhausted",
        ),
    ).toHaveLength(3);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("returns cancellation for every queued job with no dispatch when already aborted", async () => {
    const fetchImpl = vi.fn(fixtureFetch);
    const packet = await runFinanceResearchBatch({
      ...options(fetchImpl),
      signal: AbortSignal.abort(),
    });
    expect(packet.status).toBe("cancelled");
    expect(packet.budget).toMatchObject({ cancelledJobs: 4, callCount: 0, peakConcurrency: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["cancel", "deadline"] as const)(
    "aborts in-flight HTTP and queued work on %s",
    async (kind) => {
      vi.useFakeTimers();
      let aborted = 0;
      const fetchImpl = vi.fn<FetchImpl>(
        async (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                aborted++;
                reject(new Error("aborted"));
              },
              { once: true },
            );
          }),
      );
      const controller = new AbortController();
      const pending = runFinanceResearchBatch({
        ...options(fetchImpl),
        signal: controller.signal,
        totalTimeoutMs: 100,
        sourceTimeoutMs: 1000,
        maxConcurrency: 1,
      });
      await vi.advanceTimersByTimeAsync(1);
      if (kind === "cancel") {
        controller.abort();
      }
      await vi.runAllTimersAsync();
      const packet = await pending;
      expect(packet.status).toBe(kind === "cancel" ? "cancelled" : "timed_out");
      expect(packet.budget.cancelledJobs + packet.budget.timedOutJobs).toBe(4);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(aborted).toBe(2);
      expect(
        packet.jobs[0].apiCalls.some(
          (call) => call.status === (kind === "cancel" ? "cancelled" : "timed_out"),
        ),
      ).toBe(true);
      expect(packet.jobs[1].missingEvidence).toContain("job_not_dispatched");
    },
  );

  it("counts retry attempts and preserves rate-limit and circuit receipts", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<FetchImpl>(async () => response({}, 429));
    const base = options(fetchImpl);
    const pending = runFinanceResearchBatch({
      ...base,
      maxConcurrency: 1,
      retry: { attempts: 2, minDelayMs: 1, maxDelayMs: 1 },
      targets: base.targets.map((target) => ({ ...target, realtime: false })),
      sourceGovernance: createApiSourceGovernanceRegistry({
        minIntervalMs: 0,
        failureThreshold: 1,
      }),
    });
    await vi.runAllTimersAsync();
    const packet = await pending;
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(packet.budget).toMatchObject({
      callCount: 3,
      rateLimitedCalls: 2,
      circuitOpenCalls: 1,
      failedJobs: 2,
    });
    expect(
      packet.jobs[0].apiCalls
        .filter((call) => call.operation === "http_get")
        .map((call) => call.attempt),
    ).toEqual([1, 2]);
  });

  it("uses the existing collection registry with injected fetch and no configured environment", async () => {
    const fetchImpl = vi.fn<FetchImpl>(async () =>
      response({
        articles: [
          {
            title: "Market headline",
            url: "https://example.test/article",
            seendate: "20260908T115900Z",
            domain: "example.test",
          },
        ],
      }),
    );
    const adapters = createFinanceMarketCollectionRegistry({ fetchImpl }).filter(
      (adapter) => adapter.id === "gdelt_public_news",
    );
    expect(adapters).toHaveLength(1);
    const base = options();
    const packet = await runFinanceResearchBatch({
      ...base,
      collectionAdapters: adapters,
      targets: [{ ...base.targets[1], realtime: false }],
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(
      packet.jobs[0].apiCalls.some(
        (call) => call.operation === "http_get" && call.status === "succeeded",
      ),
    ).toBe(true);
    expect(packet.jobs[0].receipt?.selectedSourceIds).toEqual([adapters[0].id]);
  });
});

it("dispatches only the requested source and reserves its multi-endpoint cost", async () => {
  const calls: string[] = [];
  const fetchImpl: FetchImpl = async (url) => {
    calls.push(String(url));
    return response([news()]);
  };
  const chosen = collection(fetchImpl);
  const other = { ...chosen, id: "not-selected", collect: vi.fn(chosen.collect) };
  const receipt = await runFinanceResearchBatch({
    asOf: AS_OF,
    useCase: "source-coverage",
    maxApiCalls: 2,
    maxHttpCallsPerSource: 2,
    targets: [
      {
        id: "source-news",
        instrument: "AAPL",
        assetClass: "us_equity",
        realtime: false,
        sourceAdapterIds: [chosen.id],
        collections: [{ collection: "news", freshnessMaxMinutes: 60 }],
      },
    ],
    collectionAdapters: [
      {
        ...chosen,
        collect: async (request, signal) => {
          await resolveFinanceFetch(fetchImpl)("https://example.test/lookup", { signal });
          return chosen.collect(request, signal);
        },
      },
      other,
    ],
  });
  expect(receipt.budget.callCount).toBe(2);
  expect(receipt.budget.reservedCallBudget).toBe(2);
  expect(other.collect).not.toHaveBeenCalled();
  expect(receipt.jobs[0].status).toBe("ready");
  expect(calls).toHaveLength(2);
});

it("keeps single-source observations available for review without promoting their quality", async () => {
  const adapters = realtime(fixtureFetch);
  const result = await runFinanceResearchBatch({
    asOf: AS_OF,
    useCase: "all-source-review",
    includeReviewEvidence: true,
    targets: [
      {
        id: "isolated-primary",
        sourceAdapterIds: [adapters[0].id],
        instrument: "AAPL",
        assetClass: "us_equity",
      },
    ],
    realtimeAdapters: adapters,
  });
  const evidence = JSON.parse(result.committeeEvidence[1].text);
  expect(evidence.usableAsCurrentEvidence).toBe(false);
  expect(evidence.data).toBeUndefined();
  expect(evidence.reviewData.snapshot.normalizedFields.length).toBeGreaterThan(0);
  expect(evidence.reviewBoundary).toContain("not_verified_current_evidence");
  expect(result.jobs[0].status).toBe("blocked");
});

const MACRO_SOURCE_ID = "bls_public_macro_series";
const MACRO_SERIES_ID = "CUUR0000SA0";
const macroDirectory = () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "finance-macro-cache-"));
  snapshotDirectories.push(directory);
  return directory;
};
const macroReceiptParts = (capturedAt: string, asOf = new Date().toISOString()) => {
  return {
    request: {
      collection: "macro_series" as const,
      instrument: MACRO_SERIES_ID,
      assetClass: "macro_series",
      asOf,
      asOfMode: "live_now" as const,
      seriesId: MACRO_SERIES_ID,
      limit: 12,
    },
    receipt: {
      schemaVersion: "lcx_finance_market_collection_v1" as const,
      refreshId: `macro_series:${MACRO_SERIES_ID}:${asOf}`,
      boundary: "finance_market_collection_research_only" as const,
      request: {
        collection: "macro_series" as const,
        instrument: MACRO_SERIES_ID,
        assetClass: "macro_series",
        asOf,
        asOfMode: "live_now" as const,
        seriesId: MACRO_SERIES_ID,
        limit: 12,
      },
      status: "ready" as const,
      records: [
        {
          itemId: `${MACRO_SERIES_ID}-2026-M08`,
          collection: "macro_series" as const,
          providerName: "bls-public-macro-series",
          providerRole: "official_or_issuer_reference" as const,
          sourceFamily: "official_macro_data" as const,
          sourceTimestamp: new Date(Date.now() - 24 * 60 * 60_000).toISOString(),
          observedAt: capturedAt,
          delayStatus: "official_lagged" as const,
          sourceUrlOrArtifact: `https://api.bls.gov/publicAPI/v2/timeseries/data/${MACRO_SERIES_ID}`,
          data: { seriesId: MACRO_SERIES_ID, year: "2026", period: "M08", value: "334.980" },
        },
      ],
      sourceAttempts: [
        {
          adapterId: MACRO_SOURCE_ID,
          providerName: "bls-public-macro-series",
          providerRole: "official_or_issuer_reference" as const,
          priority: 0,
          status: "succeeded" as const,
          recordCount: 1,
          latencyMs: 10,
        },
      ],
      selectedSourceIds: [MACRO_SOURCE_ID],
      missingEvidence: [],
      requiredNextSteps: [],
      adaptersCalled: true,
      notTouched: ["trading"],
    },
  };
};
function macroAdapter(collect?: () => void): FinanceMarketCollectionAdapter {
  return {
    id: MACRO_SOURCE_ID,
    providerName: "bls-public-macro-series",
    providerRole: "official_or_issuer_reference",
    priority: 0,
    supports: (request) =>
      request.collection === "macro_series" && request.seriesId === MACRO_SERIES_ID,
    collect: async (_request) => {
      const observedAt = new Date().toISOString();
      if (collect) {
        collect();
      }
      const record = macroReceiptParts(observedAt).receipt.records[0];
      return [record];
    },
  };
}
function macroBatchOptions(input: {
  directory: string;
  adapter: FinanceMarketCollectionAdapter;
  asOf?: string;
  asOfMode?: "live_now";
}): FinanceResearchBatchOptions {
  const asOf = input.asOf ?? new Date().toISOString();
  return {
    asOf,
    ...(input.asOfMode ? { asOfMode: input.asOfMode } : {}),
    useCase: "macro-snapshot-reuse",
    macroSnapshotDirectory: input.directory,
    targets: [
      {
        id: "cpi",
        instrument: MACRO_SERIES_ID,
        assetClass: "macro_series",
        realtime: false,
        sourceAdapterIds: [MACRO_SOURCE_ID],
        collections: [
          {
            collection: "macro_series",
            seriesId: MACRO_SERIES_ID,
            limit: 12,
            freshnessMaxMinutes: 31 * 24 * 60,
          },
        ],
      },
    ],
    collectionAdapters: [input.adapter],
  };
}

describe("durable macro collection reuse", () => {
  it.each([false, true])(
    "retains a company statement with a denied peer=%s for later decisions",
    async (deniedPeer) => {
      const directory = macroDirectory();
      const now = new Date().toISOString();
      const adapter: FinanceMarketCollectionAdapter = {
        id: "sec_edgar_annual_operating",
        providerName: "sec-fixture",
        providerRole: "official_or_issuer_reference",
        priority: 0,
        supports: (request) => request.collection === "financial_statements",
        collect: async () => [
          {
            itemId: "meta-annual",
            collection: "financial_statements",
            providerName: "sec-fixture",
            providerRole: "official_or_issuer_reference",
            sourceFamily: "official_filing",
            sourceTimestamp: new Date(Date.now() - 86400000).toISOString(),
            observedAt: now,
            delayStatus: "official_lagged",
            sourceUrlOrArtifact: "fixture://meta-filing",
            data: { symbol: "META", revenue: 123 },
          },
        ],
      };
      const denied: FinanceMarketCollectionAdapter = {
        ...adapter,
        id: "fmp_income_statement_annual",
        providerName: "FMP",
        providerRole: "cross_check_market_data",
        collect: async () => {
          throw new ApiCallError("http_error", 402);
        },
      };
      const result = await runFinanceResearchBatch({
        asOf: now,
        asOfMode: "live_now",
        useCase: "retained-company-statements",
        macroSnapshotDirectory: directory,
        targets: [
          {
            id: "meta",
            instrument: "META",
            assetClass: "us_equity",
            realtime: false,
            sourceAdapterIds: deniedPeer ? [denied.id, adapter.id] : [adapter.id],
            collections: [
              { collection: "financial_statements", limit: 2, freshnessMaxMinutes: 366 * 1440 },
            ],
          },
        ],
        collectionAdapters: deniedPeer ? [denied, adapter] : [adapter],
      });
      expect(result.jobs[0].status).toBe("ready");
      const later = new Date().toISOString();
      const saved = readFinanceFundamentalSnapshot({
        directory,
        instrument: "META",
        assetClass: "us_equity",
        collection: "financial_statements",
        sourceId: adapter.id,
        asOf: later,
        knownBy: later,
        maxAgeMs: 60000,
      });
      expect(saved?.receipt.records[0].data).toMatchObject({ symbol: "META", revenue: 123 });
      if (deniedPeer) {
        expect(saved?.receipt.sourceAttempts).toContainEqual(
          expect.objectContaining({
            adapterId: denied.id,
            status: "failed",
          }),
        );
      }
    },
  );
  it("persists successful macro evidence and reuses it in a later batch without a fetch", async () => {
    const directory = macroDirectory();
    const firstCollect = vi.fn();
    const first = await runFinanceResearchBatch(
      macroBatchOptions({
        directory,
        adapter: macroAdapter(firstCollect),
        asOfMode: "live_now",
      }),
    );
    expect(first.jobs[0]?.status).toBe("ready");
    expect(firstCollect).toHaveBeenCalledOnce();

    const secondCollect = vi.fn();
    const second = await runFinanceResearchBatch(
      macroBatchOptions({ directory, adapter: macroAdapter(secondCollect) }),
    );
    expect(second.jobs[0]?.status).toBe("ready");
    expect(secondCollect).not.toHaveBeenCalled();
    expect(second.jobs[0]?.apiCalls).toEqual([]);
    expect(second.jobs[0]?.sourceReuse).toMatchObject({
      kind: "durable_collection_snapshot",
      sourceId: MACRO_SOURCE_ID,
    });
    const cachedReceipt = second.jobs[0]?.receipt;
    const cachedRecord =
      cachedReceipt && "records" in cachedReceipt ? cachedReceipt.records[0] : undefined;
    expect(second.jobs[0]?.sourceReuse?.capturedAt).toBe(cachedRecord?.observedAt);
    expect(Date.parse(cachedRecord?.sourceTimestamp ?? "")).toBeLessThanOrEqual(Date.now());
    expect(cachedRecord?.sourceUrlOrArtifact).toContain("api.bls.gov");
  });

  it("supports scheduler as-of reads and misses when capture happened after the requested as-of", async () => {
    const directory = macroDirectory();
    const capturedAt = new Date(Date.now() - 60_000).toISOString();
    const seeded = macroReceiptParts(capturedAt);
    appendFinanceFundamentalSnapshot({
      directory,
      sourceId: MACRO_SOURCE_ID,
      capturedAt,
      receipt: seeded.receipt,
    });
    const schedulerCollect = vi.fn();
    const schedulerResult = await runFinanceResearchBatch(
      macroBatchOptions({ directory, adapter: macroAdapter(schedulerCollect) }),
    );
    expect(schedulerCollect).not.toHaveBeenCalled();
    expect(schedulerResult.jobs[0]?.sourceReuse?.sourceId).toBe(MACRO_SOURCE_ID);

    const historicalDirectory = macroDirectory();
    const beforeCapture = new Date(Date.parse(capturedAt) - 1).toISOString();
    const historicalSeed = macroReceiptParts(capturedAt, beforeCapture);
    appendFinanceFundamentalSnapshot({
      directory: historicalDirectory,
      sourceId: MACRO_SOURCE_ID,
      capturedAt,
      receipt: historicalSeed.receipt,
    });
    const historicalCollect = vi.fn();
    const historicalResult = await runFinanceResearchBatch(
      macroBatchOptions({
        directory: historicalDirectory,
        adapter: macroAdapter(historicalCollect),
        asOf: beforeCapture,
      }),
    );
    expect(historicalCollect).toHaveBeenCalledOnce();
    expect(historicalResult.jobs[0]?.sourceReuse).toBeUndefined();
  });

  it.each([
    ["stale capture", 2 * 60 * 60_000, MACRO_SOURCE_ID],
    ["future capture", 60_000, MACRO_SOURCE_ID],
    ["different source identity", 60_000, "different_macro_adapter"],
  ])("misses an incompatible %s snapshot", async (label, ageMs, sourceId) => {
    const directory = macroDirectory();
    const capturedAt = new Date(
      Date.now() + (label === "future capture" ? 60_000 : -ageMs),
    ).toISOString();
    const snapshot = macroReceiptParts(capturedAt);
    appendFinanceFundamentalSnapshot({
      directory,
      sourceId,
      capturedAt,
      receipt: snapshot.receipt,
    });
    const collect = vi.fn();
    const result = await runFinanceResearchBatch(
      macroBatchOptions({ directory, adapter: macroAdapter(collect) }),
    );
    expect(collect).toHaveBeenCalledOnce();
    expect(result.jobs[0]?.sourceReuse).toBeUndefined();
  });
});

it("retains completed evidence and defers queued jobs when wall time expires before timers run", async () => {
  vi.useFakeTimers();
  const started = Date.now();
  const base = options();
  const adapter = collection(fixtureFetch);
  const calls: string[] = [];
  const packet = await runFinanceResearchBatch({
    ...base,
    maxConcurrency: 1,
    totalTimeoutMs: 1000,
    sourceTimeoutMs: 500,
    realtimeAdapters: [],
    targets: ["SPY", "QQQ", "IWM"].map((instrument) => ({
      id: instrument,
      instrument,
      assetClass: "us_equity",
      realtime: false,
      collections: [{ collection: "news", freshnessMaxMinutes: 60 }],
    })),
    collectionAdapters: [
      {
        ...adapter,
        collect: async (request, signal) => {
          calls.push(request.instrument);
          const result = await adapter.collect(request, signal);
          if (request.instrument === "QQQ") {
            vi.setSystemTime(started + 60_000);
          }
          return result;
        },
      },
    ],
  });
  expect(calls).toEqual(["SPY", "QQQ"]);
  expect(packet.status).toBe("timed_out");
  expect(packet.jobs.map((job) => job.status)).toEqual(["ready", "timed_out", "timed_out"]);
  expect(packet.jobs[2].missingEvidence).toContain("job_not_dispatched");
  const { buildFinanceSourceRecoveryPlan } = await import("./finance-source-recovery.js");
  const recovery = buildFinanceSourceRecoveryPlan(
    packet,
    new Date(Date.parse(AS_OF) + 60_000).toISOString(),
  );
  // A successful HTTP read followed by a late adapter result still requires evidence review.
  expect(recovery.entries.map((entry) => entry.action)).toEqual([
    "preserve",
    "review_evidence",
    "retry",
  ]);
  expect(packet.budget.httpDispatchCount).toBe(2);
});

it("adopts realtime backup evidence while retaining a non-selected preflight refusal", async () => {
  const base = options();
  const blocked = {
    ...base.realtimeAdapters![0],
    id: "blocked",
    priority: 0,
    unavailableForRequest: async () => new ApiCallError("http_error", 402, 60_000),
    collect: vi.fn(),
  };
  const packet = await runFinanceResearchBatch({
    ...base,
    targets: [{ ...base.targets[1], collections: [] }],
    realtimeAdapters: [blocked, ...base.realtimeAdapters!],
    maxSourcesPerJob: 2,
  });
  expect(packet.jobs[0].status).toBe("ready");
  expect(blocked.collect).not.toHaveBeenCalled();
  expect(
    packet.jobs[0].receipt?.sourceAttempts.find((attempt) => attempt.adapterId === "blocked")
      ?.status,
  ).toBe("failed");
  expect(
    JSON.parse(packet.committeeEvidence.find((item) => item.id === packet.jobs[0].jobId)!.text)
      .data,
  ).toBeDefined();
});

it("backfills the losing concurrent quota reservation without exceeding HTTP or source budgets", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-quota-race-"));
  snapshotDirectories.push(directory);
  const limitedNetwork = vi.fn(async () => response({}));
  const guard = createFinanceQuotaGuard({
    stateDir: directory,
    policies: [
      {
        id: "limited",
        provider: "limited",
        hosts: ["limited.test"],
        minIntervalMs: 0,
        windows: [{ limit: 1, durationMs: 86400000 }],
        basis: "conservative_unknown",
      },
    ],
  });
  const limited = resolveFinanceFetch(guard.wrap(limitedNetwork));
  const backupNetwork = vi.fn(async () => response({}));
  const backup = resolveFinanceFetch(backupNetwork);
  const make = (
    id: string,
    role: FinanceRealtimeSourceAdapter["providerRole"],
    priority: number,
    fetch: FetchImpl,
  ): FinanceRealtimeSourceAdapter => ({
    id,
    providerName: id,
    providerRole: role,
    priority,
    supports: () => true,
    collect: async (request, signal) => {
      await fetch(
        `https://${id === "limited" ? "limited.test" : "backup.test"}/${request.instrument}`,
        { signal },
      );
      return quote(id, role);
    },
  });
  const base = options();
  const packet = await runFinanceResearchBatch({
    ...base,
    targets: base.targets.map((target) => ({ ...target, collections: [] })),
    realtimeAdapters: [
      make("limited", "primary_market_data", 0, limited),
      make("backup", "primary_market_data", 1, backup),
      make(
        "cross",
        "cross_check_market_data",
        2,
        resolveFinanceFetch(async () => response({})),
      ),
    ],
    maxSourcesPerJob: 2,
    maxConcurrency: 2,
    maxApiCalls: 4,
    retry: { attempts: 1 },
  });
  expect(packet.jobs.map((job) => job.status)).toEqual(["ready", "ready"]);
  expect(limitedNetwork).toHaveBeenCalledTimes(1);
  expect(backupNetwork).toHaveBeenCalledTimes(1);
  expect(packet.budget.httpDispatchCount).toBe(4);
  expect(packet.budget.reservedCallBudget).toBe(4);
  expect(packet.jobs.every((job) => job.receipt!.selectedSourceIds.length === 2)).toBe(true);
  expect(
    packet.jobs.some((job) =>
      job.receipt!.sourceAttempts.some(
        (attempt) => attempt.adapterId === "limited" && attempt.status === "failed",
      ),
    ),
  ).toBe(true);
});
