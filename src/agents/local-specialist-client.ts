/**
 * Resident local-model client.
 *
 * One purpose: route local preprocessing (classify/extract/clean) to the
 * already-running serve resident worker instead of every task spinning up its
 * own MLX process. That makes the local model genuinely "resident" — a single
 * worker serves every task, as the operator asked.
 *
 * The client probes the resident endpoint first. If serve is reachable it uses
 * it; if not (serve down, token rejected, network off) it lazily falls back to
 * a local worker so annotation never fails a run. The chosen source is reported
 * back so callers and operators can see which path ran.
 *
 * All of this is advisory: a failed classification returns a null label, never
 * an exception that aborts the caller.
 */
import { randomUUID } from "node:crypto";
import type { LocalLabelResult } from "./finance-news-annotation.js";
import {
  createLocalSpecialistTool,
  startLocalSpecialistService,
} from "./tools/local-specialist-tool.js";

export type ResidentClassifierSource = "resident" | "local" | "none";

export type ResidentLocalClassifier = Readonly<{
  classify: (text: string) => Promise<LocalLabelResult>;
  stop: () => Promise<void>;
  source: ResidentClassifierSource;
}>;

export type CreateResidentLocalClassifierOptions = Readonly<{
  baseUrl?: string;
  token?: string;
  labels?: readonly string[];
  signal?: AbortSignal;
  /** Fall back to a local worker when the resident endpoint is unreachable. Default true. */
  localFallback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Test seam: override the local fallback worker factory. */
  localClassifierFactory?: () => Promise<{
    classify: (text: string) => Promise<LocalLabelResult>;
    stop: () => Promise<void>;
  }>;
}>;

type SpecialistToolResult = {
  details?: {
    status?: string;
    result?: { label?: unknown };
    reason?: string;
  };
};

function parseLabelResult(data: unknown): LocalLabelResult | null {
  const details = (data as SpecialistToolResult | null)?.details;
  if (!details) {
    return null;
  }
  const label = details.result?.label;
  return {
    label: typeof label === "string" ? label : null,
    status: details.status ?? "fallback_to_agent",
    ...(details.reason ? { reason: details.reason } : {}),
  };
}

export async function createResidentLocalClassifier(
  options: CreateResidentLocalClassifierOptions = {},
): Promise<ResidentLocalClassifier> {
  const baseUrl = (options.baseUrl ?? process.env.LCX_SERVE_URL ?? "http://127.0.0.1:8788").replace(
    /\/+$/,
    "",
  );
  const token = options.token ?? process.env.LCX_SERVE_TOKEN;
  const labels = options.labels;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const doFetch = options.fetchImpl ?? fetch;

  const classifyViaResident = async (text: string): Promise<LocalLabelResult | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await doFetch(`${baseUrl}/local-specialist`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          task: "classify",
          text,
          ...(labels ? { labels: [...labels] } : {}),
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        return null;
      }
      return parseLabelResult(await response.json());
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  // A successful HTTP response (even a null label) means the resident worker is
  // up; only network/non-ok errors fall through to the local fallback.
  const probe = await classifyViaResident("__resident_probe__");
  if (probe !== null) {
    return {
      source: "resident",
      classify: async (text) =>
        (await classifyViaResident(text)) ?? {
          label: null,
          status: "fallback_to_agent",
          reason: "resident_empty_response",
        },
      stop: async () => undefined,
    };
  }

  if (options.localFallback !== false) {
    try {
      const factory =
        options.localClassifierFactory ??
        (async () => {
          const service = await startLocalSpecialistService();
          const tool = createLocalSpecialistTool();
          return {
            classify: async (text: string): Promise<LocalLabelResult> => {
              const result = await tool.execute(
                `annotate:${randomUUID()}`,
                { task: "classify", text, ...(labels ? { labels: [...labels] } : {}) },
                options.signal ?? AbortSignal.timeout(timeoutMs),
              );
              return (
                parseLabelResult(result) ?? {
                  label: null,
                  status: "fallback_to_agent",
                  reason: "local_parse_failed",
                }
              );
            },
            stop: () => service.stop(),
          };
        });
      const local = await factory();
      return { source: "local", ...local };
    } catch {
      // Fall through to "none".
    }
  }

  return {
    source: "none",
    classify: async () => ({
      label: null,
      status: "fallback_to_agent",
      reason: "no_classifier_available",
    }),
    stop: async () => undefined,
  };
}
