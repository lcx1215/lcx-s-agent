import { Type } from "@sinclair/typebox";
import {
  readFinanceSchedulerWakes,
  requestFinanceSchedulerWake,
  type FinanceSchedulerWakeMode,
} from "../finance-scheduler-ledger.js";
import { resolveFinanceStateDir } from "../finance-state-dir.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readStringParam } from "./common.js";

const FINANCE_WAKE_MODES = ["day", "night", "maintenance"] as const;

const FinanceWakeToolSchema = Type.Object({
  action: Type.Optional(
    Type.Union([Type.Literal("request"), Type.Literal("list")], {
      description: "request (default) enqueues one durable follow-up; list reads retained wakes.",
    }),
  ),
  directory: Type.Optional(
    Type.String({
      description:
        "Finance state directory. Defaults to LCX_FINANCE_STATE_DIR, then the workspace state.",
    }),
  ),
  mode: Type.Optional(
    Type.Union([Type.Literal("day"), Type.Literal("night"), Type.Literal("maintenance")], {
      description:
        "What the resident scheduler should run. maintenance is book observation only; day/night reuse the normal cycle and its gate.",
    }),
  ),
  reason: Type.Optional(
    Type.String({
      description: "Why the follow-up is needed. Required for action=request, max 500 chars.",
    }),
  ),
  dueAt: Type.Optional(
    Type.String({ description: "ISO time the wake becomes due; defaults to now." }),
  ),
  wakeId: Type.Optional(
    Type.String({
      description: "Idempotency key. Repeating the same request returns the retained wake.",
    }),
  ),
  limit: Type.Optional(
    Type.Number({
      minimum: 1,
      maximum: 50,
      description: "Read limit for action=list. Default 20.",
    }),
  ),
});

function parseMode(value: string | undefined): FinanceSchedulerWakeMode | undefined {
  return FINANCE_WAKE_MODES.some((mode) => mode === value)
    ? (value as FinanceSchedulerWakeMode)
    : undefined;
}

export function createFinanceWakeTool(): AnyAgentTool {
  return {
    name: "finance_wake",
    label: "Finance wake",
    description:
      "Schedule one bounded follow-up for the resident finance scheduler, or read the retained wake queue. A wake is a durable request, not an order: day/night still run through the normal cycle and its safety gate, and maintenance only observes the book. Max 7 days ahead; failed wakes retry at most three times.",
    parameters: FinanceWakeToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const directory = readStringParam(params, "directory") ?? resolveFinanceStateDir().directory;
      const action = readStringParam(params, "action") ?? "request";

      if (action === "list") {
        const limitRaw = typeof params.limit === "number" ? params.limit : undefined;
        const wakes = readFinanceSchedulerWakes(directory, limitRaw);
        return jsonResult({ ok: true, action: "list", count: wakes.length, wakes });
      }
      if (action !== "request") {
        return jsonResult({ ok: false, action, error: "unsupported action" });
      }

      const reason = readStringParam(params, "reason");
      if (reason === undefined) {
        return jsonResult({ ok: false, action, error: "reason is required for action=request" });
      }
      const mode = parseMode(readStringParam(params, "mode")) ?? "maintenance";
      const dueAt = readStringParam(params, "dueAt");
      const wakeId = readStringParam(params, "wakeId");
      try {
        const wake = requestFinanceSchedulerWake(directory, {
          mode,
          reason,
          ...(dueAt === undefined ? {} : { dueAt }),
          ...(wakeId === undefined ? {} : { wakeId }),
        });
        return jsonResult({
          ok: true,
          action: "request",
          boundary: "durable_schedule_request_not_execution_authority",
          executionAuthority: "none",
          wake,
        });
      } catch (error) {
        return jsonResult({
          ok: false,
          action: "request",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}
