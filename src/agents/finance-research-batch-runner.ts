import { createHash, randomUUID } from "node:crypto";
import {
  ApiCallError,
  apiSourceErrorText,
  createApiSourceGovernanceRegistry,
  type ApiCallReceipt,
  type ApiSourceGovernanceRegistry,
  type ApiTransportOptions,
} from "./api-call-contract.js";
import type { FinanceCommitteeEvidence } from "./finance-agent-committee.js";
import {
  FINANCE_LIVE_NOW_MAX_FUTURE_SKEW_MINUTES,
  type FinanceAsOfMode,
} from "./finance-data-gateway.js";
import {
  appendFinanceFundamentalSnapshot,
  readFinanceFundamentalSnapshot,
} from "./finance-fundamental-store.js";
import { assessFinanceHistoryCoverage } from "./finance-history-coverage.js";
import {
  createFinanceMarketCollectionRegistry,
  inspectFinanceMarketCollectionRegistry,
  runFinanceMarketCollectionRefresh,
  type FinanceMarketCollectionAdapter,
  type FinanceMarketCollectionReceipt,
  type FinanceMarketCollectionRegistryOptions,
  type FinanceMarketCollectionRequest,
} from "./finance-market-collection-registry.js";
import {
  createFinanceRealtimeSourceRegistry,
  inspectFinanceRealtimeSourceRegistry,
  runFinanceRealtimeRefresh,
  type FinanceRealtimeRefreshReceipt,
  type FinanceRealtimeSourceAdapter,
  type FinanceRealtimeSourceRegistryOptions,
  type FinanceRealtimeSourceRequest,
} from "./finance-realtime-source-registry.js";
import {
  openFinanceRunCheckpoints,
  type FinanceCheckpointOptions,
} from "./finance-run-checkpoints.js";

export const FINANCE_RESEARCH_BATCH_SCHEMA_VERSION = "lcx_finance_research_batch_v1" as const;

export type FinanceResearchBatchCollection = Omit<
  FinanceMarketCollectionRequest,
  "instrument" | "assetClass" | "asOf"
> & {
  /** Required policy: historical collections may legitimately need a longer window. */
  freshnessMaxMinutes: number;
};

export type FinanceResearchBatchTarget = Readonly<{
  id: string;
  /** Explicit source selection; omitted preserves normal registry routing. */
  sourceAdapterIds?: readonly string[];
  instrument: string;
  assetClass: string;
  /** Defaults to a realtime refresh; false permits collection-only targets. */
  realtime?:
    | false
    | Partial<
        Pick<
          FinanceRealtimeSourceRequest,
          "freshnessMaxMinutes" | "crossSourceSkewMaxMinutes" | "requireOfficialReference"
        >
      >;
  collections?: readonly FinanceResearchBatchCollection[];
}>;

export type FinanceResearchBatchOptions = Readonly<{
  targets: readonly FinanceResearchBatchTarget[];
  checkpoint?: FinanceCheckpointOptions;
  asOf: string;
  asOfMode?: FinanceAsOfMode;
  useCase: string;
  correlationId?: string;
  signal?: AbortSignal;
  maxJobs?: number;
  /** Hard HTTP dispatch cap; checkpointed runs additionally reserve crash-safe worst cases. */
  maxApiCalls?: number;
  maxConcurrency?: number;
  maxSourcesPerJob?: number;
  maxSourceConcurrency?: number;
  /** Per-adapter endpoint allowance, reserved before dispatch (e.g. SEC lookup + facts). */
  maxHttpCallsPerSource?: number;
  /** Expose returned but unapproved data to reviewers, never as current verified evidence. */
  includeReviewEvidence?: boolean;
  sourceTimeoutMs?: number;
  totalTimeoutMs?: number;
  retry?: ApiTransportOptions["retry"];
  sourceGovernance?: ApiSourceGovernanceRegistry;
  /** Existing finance store: macro reuse and retained source-validated company statements. */
  macroSnapshotDirectory?: string;
  realtimeAdapters?: readonly FinanceRealtimeSourceAdapter[];
  collectionAdapters?: readonly FinanceMarketCollectionAdapter[];
  realtimeRegistryOptions?: FinanceRealtimeSourceRegistryOptions;
  collectionRegistryOptions?: FinanceMarketCollectionRegistryOptions;
}>;

type PlannedJob = Readonly<{
  targetId: string;
  sourceAdapterIds?: readonly string[];
  jobId: string;
  /** Stable request identity for receipts, not a cache or an exactly-once guarantee. */
  idempotencyKey: string;
  correlationId: string;
  freshnessMaxMinutes: number;
}> &
  (
    | { kind: "realtime"; request: FinanceRealtimeSourceRequest }
    | { kind: "collection"; request: FinanceMarketCollectionRequest }
  );

type SourceReceipt = FinanceRealtimeRefreshReceipt | FinanceMarketCollectionReceipt;
export type FinanceResearchBatchJob = PlannedJob &
  Readonly<{
    status: "ready" | "needs_review" | "blocked" | "failed" | "cancelled" | "timed_out";
    queueWaitMs: number;
    receipt?: SourceReceipt;
    historyCoverage?: ReturnType<typeof assessFinanceHistoryCoverage>;
    apiCalls: readonly ApiCallReceipt[];
    freshnessWarnings: readonly string[];
    sourceReuse?: Readonly<{
      kind: "durable_collection_snapshot";
      sourceId: string;
      snapshotId: string;
      capturedAt: string;
      reusedAt: string;
    }>;
    /** Collection conflicts only compare duplicate identities within one source. */
    conflictAssessment: "gateway" | "duplicate_source_items_only" | "not_assessed";
    conflicts: readonly string[];
    missingEvidence: readonly string[];
    error?: string;
  }>;

export type FinanceResearchBatchEvidencePacket = Readonly<{
  schemaVersion: typeof FINANCE_RESEARCH_BATCH_SCHEMA_VERSION;
  boundary: "finance_research_batch_research_only";
  decisionMode: "research_only";
  correlationId: string;
  asOf: string;
  asOfMode?: FinanceAsOfMode;
  useCase: string;
  status: "completed" | "partial" | "blocked" | "cancelled" | "timed_out";
  jobs: readonly FinanceResearchBatchJob[];
  /** Includes a coverage summary and every job's status; only ready jobs carry data. */
  committeeEvidence: readonly FinanceCommitteeEvidence[];
  checkpoint?: Readonly<{
    runId: string;
    scope: "source_nodes_only";
    reusedJobIds: readonly string[];
    uncertainJobIds: readonly string[];
  }>;
  budget: Readonly<{
    maxJobs: number;
    maxApiCalls: number;
    reservedCallBudget: number;
    requestedJobs: number;
    completedJobs: number;
    failedJobs: number;
    cancelledJobs: number;
    timedOutJobs: number;
    readyJobs: number;
    reviewJobs: number;
    blockedJobs: number;
    maxConcurrency: number;
    peakConcurrency: number;
    maxSourcesPerJob: number;
    maxSourceConcurrency: number;
    sourceTimeoutMs: number;
    totalTimeoutMs: number;
    retryAttempts: number;
    callCount: number;
    httpDispatchCount: number;
    cacheHitCount: number;
    rejectedDispatchCount: number;
    budgetAccounting: "actual_dispatch" | "durable_worst_case_reservation";
    callCountBasis: "http_get_receipts_including_rejected_dispatch";
    receiptCount: number;
    queuePolicy: "bounded_fifo_reject_oversize_before_dispatch";
    sourceGovernance: "caller_shared" | "batch_shared";
    /** Caller registries are opaque; never invent their rate/queue settings. */
    sourceGovernancePolicy: typeof DEFAULT_SOURCE_GOVERNANCE | null;
    rateLimitedCalls: number;
    circuitOpenCalls: number;
    throttleWaitMs: number;
  }>;
  notTouched: readonly string[];
}>;

const NOT_TOUCHED = [
  "provider_config",
  "external_channel_sender",
  "protected_memory",
  "trading_execution",
  "wallet_or_order_authority",
] as const;

const DEFAULT_SOURCE_GOVERNANCE = {
  minIntervalMs: 250,
  maxConcurrent: 1,
  maxQueue: 64,
  failureThreshold: 3,
  resetAfterMs: 30_000,
} as const;

function requiredText(value: string, label: string): string {
  if (!value.trim()) {
    throw new Error(`${label} required`);
  }
  return value.trim();
}

function positive(value: number, label: string, integer = false): number {
  if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isSafeInteger(value))) {
    throw new Error(`${label} must be a positive ${integer ? "integer" : "number"}`);
  }
  return value;
}

function identity(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
}

/**
 * A monthly series stamps `sourceTimestamp` with the *start* of the statistical period, and the
 * value is published weeks later, so the newest available observation is routinely 45-75 days old
 * at the moment it is fetched. Gating those records on a 31-day window marked every macro series
 * stale on every run, which failed the source gate before the committee could ever see the data.
 * The adapter declares this cadence as `official_lagged`; a bounded grace keeps a genuinely
 * abandoned series (no release for over three months) failing.
 */
const OFFICIAL_LAGGED_FRESHNESS_MINUTES = 100 * 24 * 60;

function assessReceipt(receipt: SourceReceipt, job: PlannedJob) {
  if ("snapshot" in receipt || job.kind === "realtime") {
    const snapshot = (receipt as FinanceRealtimeRefreshReceipt).snapshot;
    return {
      freshnessWarnings: snapshot?.freshnessWarnings ?? [],
      conflicts: snapshot?.conflicts.map((conflict) => conflict.fieldName) ?? [],
      conflictAssessment: "gateway" as const,
    };
  }
  const freshnessWarnings: string[] = [];
  const conflicts: string[] = [];
  const seen = new Map<string, string>();
  const historicalCutoff = job.request.asOfMode !== "live_now";
  const futureTimestampLimitMs = historicalCutoff
    ? Date.parse(job.request.asOf)
    : Date.now() + FINANCE_LIVE_NOW_MAX_FUTURE_SKEW_MINUTES * 60_000;
  /**
   * `sourceTimestamp` is when the data is from, so a historical `asOf` legitimately bounds it.
   * `observedAt` is when *we* fetched, which for a historical `asOf` is always later — comparing
   * it to `asOf` rejected every record an adapter had stamped with the real fetch time, so a
   * source that returned valid in-window data was structurally unable to contribute evidence.
   * The look-ahead guard belongs to `sourceTimestamp`; `observedAt` is only bounded in live-now
   * mode, where an implausible reading means clock skew worth refusing.
   */
  const observedAtLimitMs = historicalCutoff ? Number.POSITIVE_INFINITY : futureTimestampLimitMs;
  const records = (receipt as FinanceMarketCollectionReceipt).records;
  // A time series is fetched as a window of observations, so only its newest point answers
  // "is this series current". Age-gating every point labelled the twelve-month CPI window as
  // eleven missing-evidence entries — the history the job explicitly asked for — and starved the
  // quality gate with them. Provenance validity still applies to every record.
  const isTimeSeries =
    job.request.collection === "macro_series" || job.request.collection === "eod_history";
  const newestSourceMs = isTimeSeries
    ? records.reduce((max, record) => {
        const parsed = Date.parse(record.sourceTimestamp);
        return Number.isFinite(parsed) && parsed > max ? parsed : max;
      }, Number.NEGATIVE_INFINITY)
    : Number.NaN;
  for (const record of records) {
    const key = JSON.stringify([record.providerName, record.collection, record.itemId]);
    const sourceTimestampMs = Date.parse(record.sourceTimestamp);
    const observedAtMs = Date.parse(record.observedAt);
    const age = (Date.parse(job.request.asOf) - sourceTimestampMs) / 60_000;
    const ageGated = !isTimeSeries || sourceTimestampMs === newestSourceMs;
    // Provenance is a validity question, and only these conditions answer it: the record
    // must be timestamped, must not be from after the requested cutoff (the look-ahead
    // guard), must name its source, and must not be an unknown-delay reading.
    //
    // Age is a relevance question, and it is not one for news. Measured against the live
    // source: headlines arrive 55 to 238 hours old, so a 24-hour window classified most
    // valid articles as invalid provenance and starved the quality gate — 28 of 36
    // missing-evidence entries on the last night run. A price or a bar is the opposite:
    // a stale quote is wrong evidence, so the window keeps gating there.
    const invalidProvenance =
      !Number.isFinite(age) ||
      !Number.isFinite(sourceTimestampMs) ||
      !Number.isFinite(observedAtMs) ||
      sourceTimestampMs > futureTimestampLimitMs ||
      observedAtMs > observedAtLimitMs ||
      record.delayStatus === "manual_or_unknown" ||
      !record.sourceUrlOrArtifact?.trim();
    if (invalidProvenance) {
      freshnessWarnings.push(`stale_or_invalid_collection_provenance:${key}`);
    } else if (
      ageGated &&
      age >
        (record.delayStatus === "official_lagged"
          ? Math.max(job.freshnessMaxMinutes, OFFICIAL_LAGGED_FRESHNESS_MINUTES)
          : job.freshnessMaxMinutes)
    ) {
      // Age-only, and only for news: reported with its own prefix so the job is marked
      // needs_review and its evidence is labelled unverified, while the run-level
      // missingEvidence can tell the two apart and not treat a headline's age as a
      // data-quality defect. Quotes and bars keep the blocking label.
      freshnessWarnings.push(
        job.request.collection === "news"
          ? `older_than_requested_window:${key}`
          : `stale_or_invalid_collection_provenance:${key}`,
      );
    }
    const content = JSON.stringify(record.data);
    if (seen.has(key) && seen.get(key) !== content) {
      conflicts.push(key);
    }
    seen.set(key, content);
  }
  return {
    freshnessWarnings,
    conflicts,
    conflictAssessment: "duplicate_source_items_only" as const,
  };
}

const MACRO_SNAPSHOT_MAX_AGE_MS = 60 * 60_000;

function readReusableMacroSnapshot(input: {
  directory: string;
  job: PlannedJob;
  adapters: readonly FinanceMarketCollectionAdapter[];
}): ReturnType<typeof readFinanceFundamentalSnapshot> {
  if (input.job.kind !== "collection") {
    return undefined;
  }
  const job = input.job;
  if (
    job.request.collection !== "macro_series" ||
    (job.request.asOfMode !== undefined && job.request.asOfMode !== "live_now")
  ) {
    return undefined;
  }
  const candidates = input.adapters.filter((adapter) => adapter.supports(job.request));
  // Reuse only when the configured job has exactly one eligible source. A cache
  // hit must not bypass a multi-source comparison or quorum policy.
  if (candidates.length !== 1) {
    return undefined;
  }
  // The caller's asOf is the knowledge-time boundary. A receipt captured after it
  // must never enter a historical scheduler run, even when its source timestamp is old.
  const knownBy = job.request.asOf;
  const maxAgeMs = Math.min(MACRO_SNAPSHOT_MAX_AGE_MS, job.freshnessMaxMinutes * 60_000);
  for (const adapter of candidates) {
    const snapshot = readFinanceFundamentalSnapshot({
      directory: input.directory,
      instrument: job.request.instrument,
      assetClass: job.request.assetClass,
      collection: "macro_series",
      sourceId: adapter.id,
      asOf: job.request.asOf,
      knownBy,
      maxAgeMs,
    });
    const receipt = snapshot?.receipt;
    if (
      !snapshot ||
      !receipt ||
      receipt.status !== "ready" ||
      receipt.request.collection !== "macro_series" ||
      receipt.request.seriesId !== job.request.seriesId ||
      receipt.request.limit !== job.request.limit ||
      (receipt.request.asOfMode !== undefined && receipt.request.asOfMode !== "live_now") ||
      receipt.selectedSourceIds.length !== 1 ||
      receipt.selectedSourceIds[0] !== adapter.id ||
      receipt.records.length === 0 ||
      receipt.sourceAttempts.length === 0 ||
      receipt.sourceAttempts.some(
        (attempt) =>
          attempt.adapterId !== adapter.id ||
          attempt.providerName !== adapter.providerName ||
          attempt.providerRole !== adapter.providerRole ||
          attempt.status !== "succeeded",
      ) ||
      receipt.records.some(
        (record) =>
          record.collection !== "macro_series" ||
          record.providerName !== adapter.providerName ||
          record.providerRole !== adapter.providerRole ||
          record.data.seriesId !== job.request.seriesId ||
          !Number.isFinite(Date.parse(record.observedAt)) ||
          Date.parse(record.observedAt) > Date.parse(snapshot.capturedAt) ||
          !Number.isFinite(Date.parse(record.sourceTimestamp)) ||
          Date.parse(record.sourceTimestamp) > Date.parse(record.observedAt) ||
          !record.sourceUrlOrArtifact.trim(),
      )
    ) {
      continue;
    }
    return snapshot;
  }
  return undefined;
}

function persistValidatedCollectionSnapshot(input: {
  directory: string;
  job: PlannedJob;
  receipt: FinanceMarketCollectionReceipt;
  conflicts: readonly string[];
}): void {
  if (input.job.kind !== "collection") {
    return;
  }
  const job = input.job;
  const contributors = input.receipt.sourceAttempts.filter(
    (attempt) =>
      attempt.status === "succeeded" &&
      attempt.recordCount > 0 &&
      input.receipt.selectedSourceIds.includes(attempt.adapterId),
  );
  const source = contributors.length === 1 ? contributors[0] : undefined;
  if (
    !["macro_series", "financial_statements"].includes(job.request.collection) ||
    input.receipt.status !== "ready" ||
    input.receipt.records.length === 0 ||
    !source ||
    source.recordCount !== input.receipt.records.length ||
    input.conflicts.length > 0 ||
    // Macro reuse keeps its original all-success, single-selection contract.
    // A financial fallback may retain denied peers, but only one source can
    // contribute records; preserve the original full receipt rather than hide them.
    (job.request.collection === "macro_series" &&
      (input.receipt.selectedSourceIds.length !== 1 ||
        input.receipt.sourceAttempts.some(
          (attempt) =>
            attempt.adapterId !== source.adapterId ||
            attempt.providerName !== source.providerName ||
            attempt.providerRole !== source.providerRole ||
            attempt.status !== "succeeded",
        )))
  ) {
    return;
  }
  const sourceId = source.adapterId;
  const observedTimes = input.receipt.records.map((record) => Date.parse(record.observedAt));
  if (
    !sourceId ||
    input.receipt.records.some(
      (record) =>
        record.collection !== job.request.collection ||
        (job.request.collection === "macro_series" &&
          record.data.seriesId !== job.request.seriesId) ||
        record.providerName !== source.providerName ||
        record.providerRole !== source.providerRole ||
        !Number.isFinite(Date.parse(record.sourceTimestamp)) ||
        !Number.isFinite(Date.parse(record.observedAt)) ||
        Date.parse(record.sourceTimestamp) > Date.parse(record.observedAt) ||
        !record.sourceUrlOrArtifact.trim(),
    ) ||
    observedTimes.some((time) => !Number.isFinite(time))
  ) {
    return;
  }
  const capturedAt = new Date(Math.max(...observedTimes)).toISOString();
  appendFinanceFundamentalSnapshot({
    directory: input.directory,
    sourceId,
    capturedAt,
    receipt: input.receipt,
  });
}

/** Source orchestration only. This function never invokes a model or selects an answer. */
export async function runFinanceResearchBatch(
  options: FinanceResearchBatchOptions,
): Promise<FinanceResearchBatchEvidencePacket> {
  const asOf = requiredText(options.asOf, "asOf");
  if (!Number.isFinite(Date.parse(asOf))) {
    throw new Error("asOf must be an ISO timestamp");
  }
  const useCase = requiredText(options.useCase, "useCase");
  const correlationId = requiredText(options.correlationId ?? randomUUID(), "correlationId");
  const maxJobs = positive(options.maxJobs ?? 256, "maxJobs", true);
  const maxApiCalls = positive(options.maxApiCalls ?? 10_000, "maxApiCalls", true);
  const maxConcurrency = positive(options.maxConcurrency ?? 4, "maxConcurrency", true);
  const maxSourcesPerJob = positive(options.maxSourcesPerJob ?? 3, "maxSourcesPerJob", true);
  const maxHttpCallsPerSource = positive(
    options.maxHttpCallsPerSource ?? 2,
    "maxHttpCallsPerSource",
    true,
  );
  const maxSourceConcurrency = positive(
    options.maxSourceConcurrency ?? 4,
    "maxSourceConcurrency",
    true,
  );
  if (maxSourceConcurrency > 8) {
    throw new Error("maxSourceConcurrency must not exceed 8");
  }
  const sourceTimeoutMs = positive(options.sourceTimeoutMs ?? 15_000, "sourceTimeoutMs");
  const totalTimeoutMs = positive(options.totalTimeoutMs ?? 600_000, "totalTimeoutMs");
  const retryAttempts = positive(options.retry?.attempts ?? 1, "retry.attempts", true);
  const requestedJobs = options.targets.reduce(
    (count, target) =>
      count + (target.realtime === false ? 0 : 1) + (target.collections?.length ?? 0),
    0,
  );
  if (requestedJobs === 0 || requestedJobs > maxJobs || options.targets.length > maxJobs) {
    throw new Error(
      `batch job budget exceeded or empty: requested=${requestedJobs}, max=${maxJobs}`,
    );
  }
  const realtimeAdapters =
    options.realtimeAdapters ??
    createFinanceRealtimeSourceRegistry(options.realtimeRegistryOptions);
  const collectionAdapters =
    options.collectionAdapters ??
    createFinanceMarketCollectionRegistry(options.collectionRegistryOptions);
  const planned: PlannedJob[] = [];
  const targetIds = new Set<string>();
  for (const target of options.targets) {
    const targetId = requiredText(target.id, "target.id");
    if (targetIds.has(targetId)) {
      throw new Error(`duplicate target id: ${targetId}`);
    }
    targetIds.add(targetId);
    const common = {
      instrument: requiredText(target.instrument, "instrument"),
      assetClass: requiredText(target.assetClass, "assetClass"),
      asOf,
      ...(options.asOfMode === undefined ? {} : { asOfMode: options.asOfMode }),
    };
    const requests: Array<
      Pick<PlannedJob, "kind" | "freshnessMaxMinutes"> & {
        request: FinanceRealtimeSourceRequest | FinanceMarketCollectionRequest;
      }
    > = [];
    if (target.realtime !== false) {
      const policy = target.realtime ?? {};
      const freshnessMaxMinutes = positive(policy.freshnessMaxMinutes ?? 15, "freshnessMaxMinutes");
      const request = inspectFinanceRealtimeSourceRegistry(
        {
          ...common,
          useCase,
          ...policy,
          freshnessMaxMinutes,
          crossSourceSkewMaxMinutes: positive(
            policy.crossSourceSkewMaxMinutes ?? 5,
            "crossSourceSkewMaxMinutes",
          ),
        },
        realtimeAdapters,
      ).request;
      requests.push({ kind: "realtime", request, freshnessMaxMinutes });
    }
    for (const collection of target.collections ?? []) {
      const { freshnessMaxMinutes, ...fields } = collection;
      const request = inspectFinanceMarketCollectionRegistry(
        { ...fields, ...common },
        collectionAdapters,
      ).request;
      requests.push({
        kind: "collection",
        request,
        freshnessMaxMinutes: positive(freshnessMaxMinutes, "collection.freshnessMaxMinutes"),
      });
    }
    for (const entry of requests) {
      const sourceAdapterIds = target.sourceAdapterIds;
      if (
        sourceAdapterIds &&
        (!sourceAdapterIds.length || sourceAdapterIds.some((id) => !id.trim()))
      ) {
        throw new Error("sourceAdapterIds must contain nonempty source IDs");
      }
      const idempotencyKey = identity({
        targetId,
        ...entry,
        maxSourcesPerJob,
        ...(sourceAdapterIds ? { sourceAdapterIds } : {}),
        ...(maxHttpCallsPerSource !== 1 ? { maxHttpCallsPerSource } : {}),
      });
      if (planned.some((job) => job.idempotencyKey === idempotencyKey)) {
        throw new Error(`duplicate job for target: ${targetId}`);
      }
      const jobId = `finance-batch:${idempotencyKey}`;
      planned.push({
        ...entry,
        ...(sourceAdapterIds ? { sourceAdapterIds } : {}),
        targetId,
        jobId,
        idempotencyKey,
        correlationId: `${correlationId}:${idempotencyKey}`,
      } as PlannedJob);
    }
  }

  // Give every target its first collection opportunity before spending on
  // additional jobs for one target. Reservations and hard call limits are unchanged.
  const targetJobCounts = new Map<string, number>();
  const jobRounds = new Map<string, number>();
  for (const job of planned) {
    const round = targetJobCounts.get(job.targetId) ?? 0;
    jobRounds.set(job.jobId, round);
    targetJobCounts.set(job.targetId, round + 1);
  }
  const dispatchOrder = planned
    .map((_, index) => index)
    .toSorted(
      (left, right) => jobRounds.get(planned[left].jobId)! - jobRounds.get(planned[right].jobId)!,
    );

  const checkpoint = options.checkpoint
    ? openFinanceRunCheckpoints(
        options.checkpoint,
        identity({
          schema: "finance_checkpoint_v1",
          execution: options.checkpoint.executionFingerprint,
          planned: planned.map(({ correlationId: _correlationId, ...job }) => job),
          dispatchOrder,
          maxApiCalls,
          maxConcurrency,
          totalTimeoutMs,
          maxJobs,
          maxSourcesPerJob,
          maxSourceConcurrency,
          retry: options.retry ?? { attempts: 1 },
          sourceTimeoutMs,
          adapters: [...realtimeAdapters, ...collectionAdapters].map((adapter) => ({
            id: adapter.id,
            provider: adapter.providerName,
            priority: adapter.priority,
          })),
          macroSnapshotPolicy: options.macroSnapshotDirectory
            ? {
                directory: options.macroSnapshotDirectory,
                maxCaptureAgeMs: MACRO_SNAPSHOT_MAX_AGE_MS,
                validation: "exact_macro_source_and_batch_freshness_v1",
              }
            : undefined,
        }),
        maxApiCalls,
      )
    : undefined;
  const governance =
    options.sourceGovernance ?? createApiSourceGovernanceRegistry(DEFAULT_SOURCE_GOVERNANCE);
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const timer = setTimeout(() => controller.abort(new ApiCallError("timeout")), totalTimeoutMs);
  const startedAt = Date.now();
  const checkDeadline = () => {
    if (!signal.aborted && Date.now() - startedAt >= totalTimeoutMs) {
      controller.abort(new ApiCallError("timeout"));
    }
  };
  const jobs: FinanceResearchBatchJob[] = [];
  const reusedJobIds: string[] = [];
  const uncertainJobIds: string[] = [];
  let next = 0;
  let active = 0;
  let peakConcurrency = 0;
  let reservedCallBudget = checkpoint?.reserved() ?? 0;
  const abortStatus = () =>
    signal.reason instanceof ApiCallError && signal.reason.kind === "timeout"
      ? ("timed_out" as const)
      : ("cancelled" as const);
  const worker = async () => {
    while (next < planned.length) {
      const index = dispatchOrder[next++];
      const job = planned[index];
      const base = {
        ...job,
        queueWaitMs: Math.max(0, Date.now() - startedAt),
        apiCalls: [],
        freshnessWarnings: [],
        conflicts: [],
        conflictAssessment: "not_assessed" as const,
        missingEvidence: [],
      };
      checkDeadline();
      if (signal.aborted) {
        jobs[index] = { ...base, status: abortStatus(), missingEvidence: ["job_not_dispatched"] };
        continue;
      }
      const selectedRealtimeAdapters = realtimeAdapters.filter(
        (adapter) => !job.sourceAdapterIds || job.sourceAdapterIds.includes(adapter.id),
      );
      const selectedCollectionAdapters = collectionAdapters.filter(
        (adapter) => !job.sourceAdapterIds || job.sourceAdapterIds.includes(adapter.id),
      );
      const supportedAdapterCount =
        job.kind === "realtime"
          ? selectedRealtimeAdapters.filter((adapter) => adapter.supports(job.request)).length
          : selectedCollectionAdapters.filter((adapter) => adapter.supports(job.request)).length;
      const worstCaseJobCalls =
        Math.min(maxSourcesPerJob, supportedAdapterCount) * retryAttempts * maxHttpCallsPerSource;
      const reservation = checkpoint?.reserve(job.jobId, worstCaseJobCalls);
      if (reservation?.status === "completed") {
        const restored = reservation.result as FinanceResearchBatchJob;
        if (restored?.jobId !== job.jobId || restored.idempotencyKey !== job.idempotencyKey) {
          throw new Error("checkpoint job identity mismatch");
        }
        reusedJobIds.push(job.jobId);
        jobs[index] = restored;
        continue;
      }
      if (reservation?.status === "uncertain") {
        uncertainJobIds.push(job.jobId);
        jobs[index] = {
          ...base,
          status: "needs_review",
          missingEvidence: ["checkpoint_dispatch_outcome_unknown"],
        };
        continue;
      }
      if (reservation?.status === "budget_exhausted") {
        jobs[index] = {
          ...base,
          status: "blocked",
          missingEvidence: ["api_call_budget_exhausted"],
          error: "api_call_budget_exhausted",
        };
        continue;
      }
      const macroSnapshot = options.macroSnapshotDirectory
        ? readReusableMacroSnapshot({
            directory: options.macroSnapshotDirectory,
            job,
            adapters: selectedCollectionAdapters,
          })
        : undefined;
      if (macroSnapshot) {
        const receipt = macroSnapshot.receipt;
        const assessment = assessReceipt(receipt, job);
        const now = new Date().toISOString();
        const adapterId = receipt.selectedSourceIds[0];
        jobs[index] = {
          ...base,
          receipt,
          sourceReuse: {
            kind: "durable_collection_snapshot",
            sourceId: adapterId,
            snapshotId: macroSnapshot.snapshotId,
            capturedAt: macroSnapshot.capturedAt,
            reusedAt: now,
          },
          ...assessment,
          status:
            assessment.freshnessWarnings.length > 0 || assessment.conflicts.length > 0
              ? "needs_review"
              : "ready",
          missingEvidence: receipt.missingEvidence,
        };
        if (reservation?.status === "reserved") {
          checkpoint!.complete(job.jobId, reservation.token, jobs[index]);
        }
        continue;
      }
      reservedCallBudget = checkpoint?.reserved() ?? reservedCallBudget;
      active++;
      peakConcurrency = Math.max(peakConcurrency, active);
      // Declared outside the try so the completion below can report what was actually
      // dispatched; the reservation is a worst-case hold that must be given back.
      let httpDispatched = 0;
      try {
        const transport = {
          maxSources: maxSourcesPerJob,
          maxSourceConcurrency,
          timeoutMs: Math.min(
            sourceTimeoutMs,
            Math.max(1, totalTimeoutMs - (Date.now() - startedAt)),
          ),
          cacheMaxAgeMs: job.freshnessMaxMinutes * 60_000,
          signal,
          correlationId: job.correlationId,
          retry: { ...options.retry, attempts: retryAttempts },
          sourceGovernance: governance,
          beforeHttpDispatch: () => {
            checkDeadline();
            signal.throwIfAborted();
            if (
              httpDispatched >= worstCaseJobCalls ||
              (!checkpoint && reservedCallBudget >= maxApiCalls)
            ) {
              throw new ApiCallError("budget_exhausted");
            }
            httpDispatched++;
            if (!checkpoint) {
              reservedCallBudget++;
            }
          },
        };
        const receipt =
          job.kind === "realtime"
            ? await runFinanceRealtimeRefresh({
                ...transport,
                request: job.request,
                adapters: selectedRealtimeAdapters,
              })
            : await runFinanceMarketCollectionRefresh({
                ...transport,
                request: job.request,
                adapters: selectedCollectionAdapters,
              });
        checkDeadline();
        const apiCalls = receipt.sourceAttempts.flatMap((attempt) => attempt.apiCalls ?? []);
        const assessment = assessReceipt(receipt, job);
        if (options.macroSnapshotDirectory && job.kind === "collection") {
          persistValidatedCollectionSnapshot({
            directory: options.macroSnapshotDirectory,
            job,
            receipt: receipt as FinanceMarketCollectionReceipt,
            conflicts: assessment.conflicts,
          });
        }
        const historyCoverage =
          job.kind === "collection" && job.request.collection === "eod_history"
            ? assessFinanceHistoryCoverage(
                job.request,
                (receipt as FinanceMarketCollectionReceipt).records,
              )
            : undefined;
        const coverageGaps = historyCoverage?.gaps ?? [];
        // Collection receipts own the selected-source quality decision. Their contract permits a
        // ready partial result when a provider fails but another selected source returns usable
        // data, while retaining the failure in sourceAttempts/requiredNextSteps. Re-applying a
        // zero-failed-provider gate here silently demotes usable EOD levels and prevents
        // deterministic modules from consuming them. Realtime gateway failures remain
        // review-worthy because they affect quote agreement.
        const requiresReview =
          coverageGaps.length > 0 ||
          assessment.freshnessWarnings.length > 0 ||
          assessment.conflicts.length > 0 ||
          (job.kind === "realtime" &&
            receipt.sourceAttempts.some(
              (attempt) =>
                attempt.status === "failed" &&
                receipt.selectedSourceIds.includes(attempt.adapterId),
            ));
        jobs[index] = {
          ...base,
          receipt,
          apiCalls,
          ...assessment,
          ...(historyCoverage ? { historyCoverage } : {}),
          status: signal.aborted
            ? abortStatus()
            : receipt.status === "ready" && requiresReview
              ? "needs_review"
              : receipt.status,
          missingEvidence: [...receipt.missingEvidence, ...coverageGaps],
        };
      } catch (error) {
        jobs[index] = {
          ...base,
          status: signal.aborted ? abortStatus() : "failed",
          error: apiSourceErrorText(error),
          missingEvidence: ["job_result_unavailable"],
        };
      } finally {
        active--;
      }
      if (reservation?.status === "reserved") {
        checkpoint!.complete(job.jobId, reservation.token, jobs[index], httpDispatched);
      }
    }
  };
  try {
    const outcomes = await Promise.allSettled(
      Array.from({ length: Math.min(maxConcurrency, planned.length) }, async () => {
        try {
          await worker();
        } catch (error) {
          controller.abort(error);
          throw error;
        }
      }),
    );
    const failure = outcomes.find((outcome) => outcome.status === "rejected");
    if (failure?.status === "rejected") {
      throw failure.reason;
    }
    reservedCallBudget = checkpoint?.reserved() ?? reservedCallBudget;
  } finally {
    clearTimeout(timer);
    checkpoint?.close();
  }
  const count = (status: FinanceResearchBatchJob["status"]) =>
    jobs.filter((job) => job.status === status).length;
  const apiCalls = jobs.flatMap((job) => job.apiCalls);
  const httpCalls = apiCalls.filter((call) => call.operation === "http_get");
  const budget = {
    maxJobs,
    maxApiCalls,
    reservedCallBudget,
    requestedJobs,
    completedJobs: count("ready") + count("needs_review"),
    failedJobs: count("blocked") + count("failed"),
    cancelledJobs: count("cancelled"),
    timedOutJobs: count("timed_out"),
    readyJobs: count("ready"),
    reviewJobs: count("needs_review"),
    blockedJobs: count("blocked"),
    maxConcurrency,
    peakConcurrency,
    maxSourcesPerJob,
    maxSourceConcurrency,
    sourceTimeoutMs,
    totalTimeoutMs,
    retryAttempts,
    callCount: httpCalls.length,
    httpDispatchCount: httpCalls.filter((call) => call.dispatchedAt !== undefined).length,
    cacheHitCount: httpCalls.filter((call) => call.dataAccess?.kind === "cache").length,
    rejectedDispatchCount: httpCalls.filter(
      (call) => !call.dispatchedAt && call.dataAccess?.kind !== "cache",
    ).length,
    budgetAccounting: checkpoint
      ? ("durable_worst_case_reservation" as const)
      : ("actual_dispatch" as const),
    callCountBasis: "http_get_receipts_including_rejected_dispatch" as const,
    receiptCount: apiCalls.length,
    queuePolicy: "bounded_fifo_reject_oversize_before_dispatch" as const,
    sourceGovernance: options.sourceGovernance
      ? ("caller_shared" as const)
      : ("batch_shared" as const),
    sourceGovernancePolicy: options.sourceGovernance ? null : DEFAULT_SOURCE_GOVERNANCE,
    rateLimitedCalls: httpCalls.filter(
      (call) => call.rateLimited || call.transportError === "rate_limited",
    ).length,
    circuitOpenCalls: httpCalls.filter((call) => call.transportError === "circuit_open").length,
    throttleWaitMs: httpCalls.reduce((sum, call) => sum + (call.throttleWaitMs ?? 0), 0),
  };
  const status = signal.aborted
    ? abortStatus()
    : budget.readyJobs === requestedJobs
      ? "completed"
      : budget.completedJobs > 0
        ? "partial"
        : "blocked";
  const committeeEvidence: FinanceCommitteeEvidence[] = [
    {
      id: `finance-batch-summary:${identity(correlationId)}`,
      source: "finance-research-batch-runner",
      timestamp: asOf,
      text: JSON.stringify({
        boundary: "finance_research_batch_research_only",
        status,
        budget,
        notTouched: NOT_TOUCHED,
      }),
    },
    ...jobs.map((job) => ({
      id: job.jobId,
      source: "finance-research-batch-runner",
      timestamp: asOf,
      text: JSON.stringify({
        targetId: job.targetId,
        request: job.request,
        status: job.status,
        usableAsCurrentEvidence: job.status === "ready",
        idempotencyKey: job.idempotencyKey,
        correlationId: job.correlationId,
        freshnessWarnings: job.freshnessWarnings,
        conflicts: job.conflicts,
        conflictAssessment: job.conflictAssessment,
        historyCoverage: job.historyCoverage,
        missingEvidence: job.missingEvidence,
        error: job.error,
        sourceAttempts: job.receipt?.sourceAttempts,
        requiredNextSteps: job.receipt?.requiredNextSteps,
        data: job.status === "ready" ? job.receipt : undefined,
        ...(options.includeReviewEvidence &&
        job.status !== "ready" &&
        job.receipt?.sourceAttempts.some((attempt) => attempt.status === "succeeded")
          ? {
              reviewData: job.receipt,
              reviewBoundary:
                "unapproved_source_data_for_review_only_not_verified_current_evidence",
            }
          : {}),
      }),
    })),
  ];
  return {
    schemaVersion: FINANCE_RESEARCH_BATCH_SCHEMA_VERSION,
    boundary: "finance_research_batch_research_only",
    decisionMode: "research_only",
    correlationId,
    asOf,
    ...(options.asOfMode === undefined ? {} : { asOfMode: options.asOfMode }),
    useCase,
    status,
    jobs,
    committeeEvidence,
    ...(options.checkpoint
      ? {
          checkpoint: {
            runId: options.checkpoint.runId,
            scope: "source_nodes_only" as const,
            reusedJobIds,
            uncertainJobIds,
          },
        }
      : {}),
    budget,
    notTouched: NOT_TOUCHED,
  };
}
