import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { retryAsync, type RetryConfig } from "../infra/retry.js";

/** Labels only: never include credentials, URLs, headers, bodies or raw errors. */
export type ApiAuthScopeLabel = "public" | "configured_read_only" | "unspecified";
export type ApiCircuitState = "closed" | "open" | "half_open";
const SAFE_NETWORK_CODES = [
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
] as const;
type ApiNetworkCode = (typeof SAFE_NETWORK_CODES)[number];

function safeNetworkCode(error: unknown): ApiNetworkCode | undefined {
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const value = current as { code?: unknown; cause?: unknown };
    if (
      typeof value.code === "string" &&
      (SAFE_NETWORK_CODES as readonly string[]).includes(value.code)
    ) {
      return value.code as ApiNetworkCode;
    }
    current = value.cause;
  }
  return undefined;
}

export type ApiCallReceipt = Readonly<{
  schemaVersion: "lcx_api_call_v1";
  callId: string;
  correlationId: string;
  provider: string;
  source: string;
  operation: string;
  startedAt: string;
  finishedAt: string;
  /** Set only after all quota/queue waits and caller budget approval, immediately before dispatch. */
  dispatchedAt?: string;
  /** Identifies provider-owned quota refusals; an untagged budget refusal cannot permit backfill. */
  budgetOrigin?: "provider_quota";
  /** Reuse is a data read, never a new HTTP dispatch or fresh source verification. */
  dataAccess?: { kind: "network" | "cache"; fetchedAt: string; ageMs: number };
  latencyMs: number;
  attempt: number;
  status: "succeeded" | "failed" | "timed_out" | "cancelled";
  httpStatus?: number;
  networkCode?: ApiNetworkCode;
  transportError?:
    | "network_error"
    | "http_error"
    | "forbidden"
    | "rate_limited"
    | "timeout"
    | "cancelled"
    | "circuit_open"
    | "source_error"
    | "budget_exhausted";
  timeoutMs: number;
  circuitState: ApiCircuitState;
  retryAfterMs?: number;
  rateLimited?: boolean;
  throttleWaitMs?: number;
  authScopeLabel: ApiAuthScopeLabel;
  quota?: { remaining?: number; limit?: number };
  /** Numeric allowlist only; units and windows remain provider-specific. */
  rateLimitHeaders?: Readonly<Record<string, number>>;
  cost?: { amount: number; currency: string };
  idempotencyKey?: string;
}>;

export type ApiTransportOptions = {
  signal?: AbortSignal;
  /** Upper bound for finance response reuse; zero forces an independent network read. */
  cacheMaxAgeMs?: number;
  timeoutMs?: number;
  correlationId?: string;
  retry?: RetryConfig;
  authScopeLabel?: ApiAuthScopeLabel;
  idempotencyKey?: string;
  circuitBreaker?: ApiCircuitBreaker;
  rateLimiter?: ApiRateLimiter;
  /** Adapter minimum applied in addition to the caller-owned source limiter. */
  additionalRateLimiter?: ApiRateLimiter;
  onReceipt?: (receipt: ApiCallReceipt) => void;
  /** Synchronous reservation immediately before each actual HTTP attempt. */
  beforeHttpDispatch?: () => void;
};

export type ApiCircuitBreaker = Readonly<{
  beforeRequest: () => ApiCircuitState;
  recordSuccess: () => void;
  recordFailure: () => void;
  /** Release an inconclusive half-open probe without marking the source healthy. */
  releaseProbe?: () => void;
}>;

export function createApiCircuitBreaker(
  options: {
    failureThreshold?: number;
    resetAfterMs?: number;
  } = {},
): ApiCircuitBreaker {
  const failureThreshold = options.failureThreshold ?? 3;
  const resetAfterMs = options.resetAfterMs ?? 30_000;
  if (!Number.isSafeInteger(failureThreshold) || failureThreshold <= 0) {
    throw new Error("failureThreshold must be a positive integer");
  }
  if (!Number.isFinite(resetAfterMs) || resetAfterMs <= 0) {
    throw new Error("resetAfterMs must be positive");
  }
  let failures = 0;
  let openedAt: number | undefined;
  let halfOpen = false;
  return {
    beforeRequest: () => {
      if (openedAt === undefined) {
        return "closed";
      }
      if (Date.now() - openedAt < resetAfterMs) {
        return "open";
      }
      if (halfOpen) {
        return "open";
      }
      halfOpen = true;
      return "half_open";
    },
    recordSuccess: () => {
      failures = 0;
      openedAt = undefined;
      halfOpen = false;
    },
    releaseProbe: () => {
      halfOpen = false;
    },
    recordFailure: () => {
      if (halfOpen) {
        halfOpen = false;
        openedAt = Date.now();
        return;
      }
      failures += 1;
      if (failures >= failureThreshold) {
        openedAt = Date.now();
      }
    },
  };
}
export type ApiFetchResponse = {
  ok: boolean;
  status: number;
  dataAccess?: ApiCallReceipt["dataAccess"];
  headers?: { get(name: string): string | null };
  text: () => Promise<string>;
};
export type ApiFetchInit = {
  headers?: Record<string, string>;
  /**
   * Requests are GET unless a source declares otherwise. The finance market fetch
   * forwarded only headers and signal, so a source that needed a POST silently issued
   * an empty GET (verified 2026-10-24); the verb and body are part of the contract now.
   */
  method?: "GET" | "POST";
  body?: string;
  signal?: AbortSignal;
  cacheMaxAgeMs?: number;
};

export type ApiFetch = ((url: string, init?: ApiFetchInit) => Promise<ApiFetchResponse>) & {
  /** Read-only cache presence check; no reservations or network side effects. */
  hasCachedResponse?: (url: string, init?: ApiFetchInit) => boolean;
  /** A prepared cache read must not reserve caller HTTP budget. */
  skipsHttpDispatch?: boolean;
  /** Releases a prepared local reservation when dispatch is rejected or cancelled. */
  cancelPreparation?: () => Promise<void>;
  /** Optional scheduling phase; it must not send HTTP. */
  prepare?: (url: string, init?: ApiFetchInit) => Promise<ApiFetch>;
};

type CallContext = ApiTransportOptions & {
  provider: string;
  source: string;
  operation: string;
  /** Internal inherited wall deadline; timers may pause while the host sleeps. */
  deadlineAtMs?: number;
};
const context = new AsyncLocalStorage<CallContext>();
const callDeadlines = new WeakMap<AbortSignal, number>();

function assertApiCallActive(signal: AbortSignal): void {
  signal.throwIfAborted();
  if (Date.now() >= (callDeadlines.get(signal) ?? Infinity)) {
    throw new ApiCallError("timeout");
  }
}

/**
 * Ambient attribution for the call in flight: which provider, which source adapter, which
 * operation. Quota accounting reads this so a spent credit can be attributed to a consumer
 * instead of being an anonymous tick on a shared counter.
 */
export function currentApiCallContext(): Readonly<{
  provider: string;
  source: string;
  operation: string;
}> {
  const store = context.getStore();
  return Object.freeze({
    provider: store?.provider ?? "http",
    source: store?.source ?? "public-source",
    operation: store?.operation ?? "http_get",
  });
}

export class ApiCallError extends Error {
  constructor(
    readonly kind: NonNullable<ApiCallReceipt["transportError"]>,
    readonly httpStatus?: number,
    readonly retryAfterMs?: number,
    readonly networkCode?: ApiNetworkCode,
    readonly budgetOrigin?: "provider_quota",
  ) {
    super(httpStatus === undefined ? `API ${kind}` : `API http status ${httpStatus}`);
    this.name = "ApiCallError";
  }
}

export type ApiRateLimiterPermit = Readonly<{
  waitMs: number;
  release: () => void;
}>;

export type ApiRateLimiter = Readonly<{
  acquire: (signal?: AbortSignal) => Promise<ApiRateLimiterPermit>;
}>;

/**
 * Bounded per-source scheduler. It intentionally slows callers down instead
 * of retrying a provider that is already protecting its public endpoint.
 */
export function createApiRateLimiter(
  options: {
    minIntervalMs?: number;
    maxConcurrent?: number;
    maxQueue?: number;
  } = {},
): ApiRateLimiter {
  const minIntervalMs = options.minIntervalMs ?? 250;
  const maxConcurrent = options.maxConcurrent ?? 1;
  const maxQueue = options.maxQueue ?? 64;
  if (!Number.isFinite(minIntervalMs) || minIntervalMs < 0) {
    throw new Error("minIntervalMs must be a non-negative number");
  }
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent <= 0) {
    throw new Error("maxConcurrent must be a positive integer");
  }
  if (!Number.isSafeInteger(maxQueue) || maxQueue <= 0) {
    throw new Error("maxQueue must be a positive integer");
  }

  type Waiter = {
    enqueuedAt: number;
    signal?: AbortSignal;
    resolve: (permit: ApiRateLimiterPermit) => void;
    reject: (error: ApiCallError) => void;
    onAbort?: () => void;
  };
  const queue: Waiter[] = [];
  let active = 0;
  let nextStartAt = 0;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;

  const schedule = () => {
    if (drainTimer !== undefined || queue.length === 0 || active >= maxConcurrent) {
      return;
    }
    const waitMs = Math.max(0, nextStartAt - Date.now());
    if (waitMs > 0) {
      drainTimer = setTimeout(() => {
        drainTimer = undefined;
        drain();
      }, waitMs);
      return;
    }
    drain();
  };

  const drain = () => {
    if (queue.length === 0 || active >= maxConcurrent) {
      return;
    }
    const now = Date.now();
    if (nextStartAt > now) {
      schedule();
      return;
    }
    const waiter = queue.shift();
    if (!waiter) {
      return;
    }
    if (waiter.signal?.aborted) {
      waiter.reject(new ApiCallError("cancelled"));
      drain();
      return;
    }
    waiter.signal?.removeEventListener("abort", waiter.onAbort!);
    active += 1;
    nextStartAt = Date.now() + minIntervalMs;
    let released = false;
    waiter.resolve({
      waitMs: Math.max(0, Date.now() - waiter.enqueuedAt),
      release: () => {
        if (released) {
          return;
        }
        released = true;
        active = Math.max(0, active - 1);
        schedule();
      },
    });
    schedule();
  };

  return Object.freeze({
    acquire: (signal?: AbortSignal) => {
      if (signal?.aborted) {
        return Promise.reject(new ApiCallError("cancelled"));
      }
      if (queue.length >= maxQueue) {
        return Promise.reject(new ApiCallError("rate_limited"));
      }
      return new Promise<ApiRateLimiterPermit>((resolve, reject) => {
        const waiter: Waiter = {
          enqueuedAt: Date.now(),
          signal,
          resolve,
          reject,
        };
        waiter.onAbort = () => {
          const index = queue.indexOf(waiter);
          if (index >= 0) {
            queue.splice(index, 1);
            reject(new ApiCallError("cancelled"));
            schedule();
          }
        };
        signal?.addEventListener("abort", waiter.onAbort, { once: true });
        queue.push(waiter);
        schedule();
      });
    },
  });
}

export type ApiSourceGovernance = Readonly<{
  rateLimiter: ApiRateLimiter;
  circuitBreaker: ApiCircuitBreaker;
}>;

export type ApiSourceGovernanceRegistry = Readonly<{
  forSource: (sourceKey: string) => ApiSourceGovernance;
}>;

/** Reusable source-scoped state for repeated, bounded live refreshes. */
export function createApiSourceGovernanceRegistry(
  options: {
    minIntervalMs?: number;
    maxConcurrent?: number;
    maxQueue?: number;
    failureThreshold?: number;
    resetAfterMs?: number;
  } = {},
): ApiSourceGovernanceRegistry {
  const states = new Map<string, ApiSourceGovernance>();
  return Object.freeze({
    forSource: (sourceKey: string) => {
      const key = sourceKey.trim();
      if (!key) {
        throw new Error("sourceKey required");
      }
      const existing = states.get(key);
      if (existing) {
        return existing;
      }
      const state = Object.freeze({
        rateLimiter: createApiRateLimiter(options),
        circuitBreaker: createApiCircuitBreaker(options),
      });
      states.set(key, state);
      return state;
    },
  });
}

export function apiSourceErrorText(error: unknown): string {
  if (error instanceof ApiCallError) {
    return error.message;
  }
  const message = error instanceof Error ? error.message : "";
  return /^\d{3}$/u.test(message) ? message : "source_error";
}

export function parseApiRetryAfter(
  value: string | null | undefined,
  now = Date.now(),
): number | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  const seconds = Number(value);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

/** Observe a bounded operation and abort the actual work before rejecting the wait. */
async function boundedCall<T>(
  options: CallContext,
  operation: (signal: AbortSignal) => Promise<T>,
  details: Partial<ApiCallReceipt> = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("timeoutMs must be a positive number");
  }
  const started = Date.now();
  const deadlineAtMs = Math.min(
    started + timeoutMs,
    options.deadlineAtMs ?? Infinity,
    (options.signal && callDeadlines.get(options.signal)) ?? Infinity,
  );
  const controller = new AbortController();
  callDeadlines.set(controller.signal, deadlineAtMs);
  let settled = false;
  const finish = (error?: unknown, failed = true) => {
    if (settled) {
      return;
    }
    settled = true;
    const kind = error instanceof ApiCallError ? error.kind : failed ? "source_error" : undefined;
    const receipt: ApiCallReceipt = {
      schemaVersion: "lcx_api_call_v1",
      callId: randomUUID(),
      correlationId: options.correlationId ?? randomUUID(),
      provider: options.provider,
      source: options.source,
      operation: options.operation,
      startedAt: new Date(started).toISOString(),
      finishedAt: new Date().toISOString(),
      latencyMs: Math.max(0, Date.now() - started),
      attempt: 1,
      timeoutMs,
      circuitState: details.circuitState ?? "closed",
      authScopeLabel:
        options.authScopeLabel === "public" || options.authScopeLabel === "configured_read_only"
          ? options.authScopeLabel
          : "unspecified",
      ...(options.idempotencyKey?.trim() ? { idempotencyKey: options.idempotencyKey.trim() } : {}),
      ...details,
      status:
        kind === "timeout"
          ? "timed_out"
          : kind === "cancelled"
            ? "cancelled"
            : failed
              ? "failed"
              : "succeeded",
      ...(error instanceof ApiCallError &&
      Number.isInteger(error.httpStatus) &&
      error.httpStatus! >= 100 &&
      error.httpStatus! <= 599
        ? { httpStatus: error.httpStatus }
        : {}),
      ...(error instanceof ApiCallError &&
      error.retryAfterMs !== undefined &&
      Number.isFinite(error.retryAfterMs) &&
      error.retryAfterMs >= 0
        ? { retryAfterMs: error.retryAfterMs }
        : {}),
      ...(error instanceof ApiCallError &&
      kind === "budget_exhausted" &&
      error.budgetOrigin === "provider_quota"
        ? { budgetOrigin: error.budgetOrigin }
        : {}),
      ...(kind ? { transportError: kind } : {}),
      ...(kind === "rate_limited" ? { rateLimited: true } : {}),
      ...(error instanceof ApiCallError && error.networkCode
        ? { networkCode: error.networkCode }
        : {}),
    };
    try {
      options.onReceipt?.(receipt);
    } catch {
      // Observer failure must not prevent aborting HTTP or change its outcome.
    }
  };
  let rejectAbort: (error: ApiCallError) => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const abort = (kind: "timeout" | "cancelled") => {
    const error = new ApiCallError(kind);
    controller.abort(error);
    finish(error);
    rejectAbort(error);
  };
  // A nested call preserves timeout classification while discarding arbitrary parent reasons.
  const parentAbort = () =>
    abort(
      options.signal?.reason instanceof ApiCallError && options.signal.reason.kind === "timeout"
        ? "timeout"
        : "cancelled",
    );
  const timer = setTimeout(() => abort("timeout"), Math.max(0, deadlineAtMs - Date.now()));
  options.signal?.addEventListener("abort", parentAbort, { once: true });
  try {
    if (options.signal?.aborted) {
      parentAbort();
    }
    const result = await Promise.race([
      aborted,
      Promise.resolve().then(() => {
        assertApiCallActive(controller.signal);
        return operation(controller.signal);
      }),
    ]);
    assertApiCallActive(controller.signal);
    finish(undefined, false);
    // Notification is synchronous bookkeeping; it must not permit a stale return.
    assertApiCallActive(controller.signal);
    return result;
  } catch (error) {
    let failure = error;
    try {
      assertApiCallActive(controller.signal);
    } catch (inactive) {
      failure = inactive;
    }
    if (failure instanceof ApiCallError && failure.kind === "timeout") {
      controller.abort(failure);
    }
    finish(failure);
    // Failed notifications consume the same deadline as successful ones.
    assertApiCallActive(controller.signal);
    throw failure;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", parentAbort);
  }
}

/** Compatibility bridge: existing collect(request, signal) adapters keep their API. */
export function runApiSourceCall<T>(
  options: CallContext,
  collect: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const resolved = { ...options, correlationId: options.correlationId ?? randomUUID() };
  return boundedCall(resolved, (signal) =>
    context.run({ ...resolved, signal, deadlineAtMs: callDeadlines.get(signal) }, () =>
      collect(signal),
    ),
  );
}

/** GET-only transport. Read the body within the deadline so slow bodies also abort. */
export function governApiFetch(fetchImpl: ApiFetch, options: ApiTransportOptions = {}): ApiFetch {
  return async (url, init) => {
    const inherited = context.getStore();
    const signals = [inherited?.signal, options.signal, init?.signal].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
    const scope: CallContext = {
      provider: "http",
      source: "public-source",
      ...inherited,
      ...options,
      retry: options.retry ? { ...inherited?.retry, ...options.retry } : inherited?.retry,
      correlationId: options.correlationId ?? inherited?.correlationId ?? randomUUID(),
      operation: "http_get",
      signal: signals.length ? AbortSignal.any(signals) : undefined,
    };
    let circuitState: ApiCircuitState = "closed";
    let circuitChecked = false;
    let circuitSettled = false;
    if (!fetchImpl.hasCachedResponse?.(url, { ...init, cacheMaxAgeMs: scope.cacheMaxAgeMs })) {
      circuitState = scope.circuitBreaker?.beforeRequest() ?? "closed";
      circuitChecked = true;
      if (circuitState === "open") {
        return boundedCall(
          scope,
          async () => {
            throw new ApiCallError("circuit_open");
          },
          { circuitState },
        );
      }
    }
    let lastAttemptStatus: ApiCallReceipt["status"] | undefined;
    let failedProbeAttempt = false;
    const emitAttempt = (receipt: ApiCallReceipt) => {
      lastAttemptStatus = receipt.status;
      if (
        receipt.status === "failed" &&
        (receipt.transportError === "network_error" ||
          (receipt.transportError === "http_error" &&
            [408, 429, 500, 502, 503, 504].includes(receipt.httpStatus ?? 0)))
      ) {
        failedProbeAttempt = true;
      }
      scope.onReceipt?.(receipt);
    };
    // One total budget covers attempts and backoff, not a fresh budget for each retry.
    const result = boundedCall(
      {
        ...scope,
        operation: "http_get_total",
        onReceipt: (receipt) => {
          // Cancellation before dispatch or during backoff has no active HTTP attempt.
          if (
            (receipt.status === "cancelled" || receipt.status === "timed_out") &&
            lastAttemptStatus !== "cancelled" &&
            lastAttemptStatus !== "timed_out"
          ) {
            scope.onReceipt?.(receipt);
          }
        },
      },
      async (signal) => {
        let attempt = 0;
        try {
          const response = await retryAsync(
            async () => {
              assertApiCallActive(signal);
              const details: { -readonly [K in keyof ApiCallReceipt]?: ApiCallReceipt[K] } = {
                attempt: ++attempt,
                circuitState,
              };
              return boundedCall(
                { ...scope, signal, onReceipt: emitAttempt },
                async (attemptSignal) => {
                  let response: ApiFetchResponse;
                  let body: string;
                  let permit: ApiRateLimiterPermit | undefined;
                  let additionalPermit: ApiRateLimiterPermit | undefined;
                  try {
                    permit = await scope.rateLimiter?.acquire(attemptSignal);
                    if (
                      scope.additionalRateLimiter &&
                      scope.additionalRateLimiter !== scope.rateLimiter
                    ) {
                      additionalPermit = await scope.additionalRateLimiter.acquire(attemptSignal);
                    }
                    details.throttleWaitMs =
                      (permit?.waitMs ?? 0) + (additionalPermit?.waitMs ?? 0);
                    assertApiCallActive(attemptSignal);
                    const dispatchInit = {
                      ...init,
                      signal: attemptSignal,
                      cacheMaxAgeMs: scope.cacheMaxAgeMs,
                    };
                    const preparationStarted = Date.now();
                    const dispatch = fetchImpl.prepare
                      ? await fetchImpl.prepare(url, dispatchInit)
                      : fetchImpl;
                    if (fetchImpl.prepare) {
                      details.throttleWaitMs =
                        (details.throttleWaitMs ?? 0) + Date.now() - preparationStarted;
                    }
                    try {
                      assertApiCallActive(attemptSignal);
                      if (!dispatch.skipsHttpDispatch) {
                        if (!circuitChecked) {
                          circuitState = scope.circuitBreaker?.beforeRequest() ?? "closed";
                          circuitChecked = true;
                        }
                        details.circuitState = circuitState;
                        if (circuitState === "open") {
                          throw new ApiCallError("circuit_open");
                        }
                        assertApiCallActive(attemptSignal);
                        scope.beforeHttpDispatch?.();
                        assertApiCallActive(attemptSignal);
                      }
                    } catch (error) {
                      await dispatch.cancelPreparation?.();
                      throw error;
                    }
                    if (!dispatch.skipsHttpDispatch) {
                      details.dispatchedAt = new Date().toISOString();
                    }
                    response = await dispatch(url, dispatchInit);
                    details.dataAccess = response.dataAccess;
                    details.httpStatus = response.status;
                    details.retryAfterMs = parseApiRetryAfter(response.headers?.get("retry-after"));
                    details.rateLimited = response.status === 429;
                    const rateLimitHeaders: Record<string, number> = {};
                    for (const name of [
                      "x-ratelimit-limit",
                      "x-ratelimit-remaining",
                      "x-ratelimit-reset",
                      "ratelimit-limit",
                      "ratelimit-remaining",
                      "ratelimit-reset",
                      "api-credits-used",
                      "api-credits-left",
                      "x-bapi-limit",
                      "x-bapi-limit-status",
                      "x-bapi-limit-reset-timestamp",
                      "x-mbx-used-weight",
                      "x-mbx-used-weight-1m",
                    ]) {
                      const value = response.headers?.get(name);
                      if (
                        value?.trim() &&
                        /^\d+(?:\.\d+)?$/u.test(value.trim()) &&
                        Number.isFinite(Number(value))
                      ) {
                        rateLimitHeaders[name] = Number(value);
                      }
                    }
                    if (Object.keys(rateLimitHeaders).length) {
                      details.rateLimitHeaders = rateLimitHeaders;
                    }

                    body = await response.text();
                    assertApiCallActive(attemptSignal);
                  } catch (error) {
                    assertApiCallActive(attemptSignal);
                    if (error instanceof ApiCallError) {
                      throw error;
                    }
                    throw new ApiCallError(
                      "network_error",
                      undefined,
                      undefined,
                      safeNetworkCode(error),
                    );
                  } finally {
                    additionalPermit?.release();
                    permit?.release();
                  }
                  if (!response.ok) {
                    throw new ApiCallError(
                      response.status === 403 ? "forbidden" : "http_error",
                      response.status,
                      details.retryAfterMs,
                    );
                  }
                  return {
                    ok: response.ok,
                    status: response.status,
                    headers: response.headers,
                    dataAccess: response.dataAccess,
                    text: async () => body,
                  };
                },
                details,
              );
            },
            {
              attempts: 2,
              minDelayMs: 300,
              maxDelayMs: 30_000,
              ...scope.retry,
              jitter: 0,
              shouldRetry: (error) =>
                !signal.aborted &&
                error instanceof ApiCallError &&
                ((error.kind === "http_error" &&
                  [408, 429, 500, 502, 503, 504].includes(error.httpStatus ?? 0)) ||
                  (error.kind === "network_error" &&
                    ["ECONNRESET", "UND_ERR_SOCKET", "EAI_AGAIN"].includes(
                      error.networkCode ?? "",
                    ))) &&
                // Never shorten a server's Retry-After to the local backoff cap.
                (error.retryAfterMs === undefined ||
                  error.retryAfterMs <= (scope.retry?.maxDelayMs ?? 30_000)),
              retryAfterMs: (error) =>
                error instanceof ApiCallError ? error.retryAfterMs : undefined,
            },
          );
          assertApiCallActive(signal);
          if (response.dataAccess?.kind !== "cache") {
            scope.circuitBreaker?.recordSuccess();
            circuitSettled = true;
          }
          return response;
        } catch (error) {
          if (
            error instanceof ApiCallError &&
            (error.kind === "network_error" ||
              (error.kind === "http_error" &&
                [408, 429, 500, 502, 503, 504].includes(error.httpStatus ?? 0)))
          ) {
            scope.circuitBreaker?.recordFailure();
            circuitSettled = true;
          }
          throw error;
        }
      },
      { circuitState },
    );
    return result.finally(() => {
      if (circuitState === "half_open" && !circuitSettled) {
        if (failedProbeAttempt) {
          scope.circuitBreaker?.recordFailure();
        } else {
          scope.circuitBreaker?.releaseProbe?.();
        }
      }
    });
  };
}
