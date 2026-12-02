import { Type } from "@sinclair/typebox";
import { buildFinanceContextPack } from "../finance-context-pack.js";
import { resolveFinanceStateDir } from "../finance-state-dir.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readStringParam } from "./common.js";

const FinanceContextPackToolSchema = Type.Object({
  directory: Type.Optional(
    Type.String({
      description:
        "Finance state directory. Defaults to LCX_FINANCE_STATE_DIR, then the workspace state.",
    }),
  ),
  accountId: Type.Optional(
    Type.String({
      description: "Account to scope the pack to; omit for the legacy all-account view.",
    }),
  ),
  venue: Type.Optional(
    Type.String({
      description: "Cycle venue (alpaca, moomoo, paper) or canonical venue (moomoo:paper).",
    }),
  ),
  moomooMode: Type.Optional(
    Type.Union([Type.Literal("paper"), Type.Literal("live")], {
      description: "Moomoo execution mode when venue is moomoo.",
    }),
  ),
  asOf: Type.Optional(Type.String({ description: "ISO cutoff. Defaults to now." })),
  maxChars: Type.Optional(
    Type.Number({
      minimum: 1_000,
      maximum: 32_000,
      description: "Prompt-facing text budget. Default 8000.",
    }),
  ),
});

export function createFinanceContextPackTool(): AnyAgentTool {
  return {
    name: "finance_context_pack",
    label: "Finance context pack",
    description:
      "Read a bounded, compressed view of the active finance book: account, positions, protection, open orders, unresolved claims, realized-outcome feedback, active rules, recent runs and next actions. Raw ledgers stay in SQLite; a failed section is reported as unavailable instead of aborting the pack. Read-only; no order, policy or credential change.",
    parameters: FinanceContextPackToolSchema,
    execute: async (_toolCallId, args: unknown) => {
      const params = args as Record<string, unknown>;
      const directory = readStringParam(params, "directory") ?? resolveFinanceStateDir().directory;
      const accountId = readStringParam(params, "accountId");
      const venue = readStringParam(params, "venue");
      const moomooMode = readStringParam(params, "moomooMode");
      const asOf = readStringParam(params, "asOf");
      const maxChars = typeof params.maxChars === "number" ? params.maxChars : undefined;
      const pack = await buildFinanceContextPack({
        directory,
        ...(accountId === undefined ? {} : { accountId }),
        ...(venue === undefined ? {} : { venue }),
        ...(moomooMode === "paper" || moomooMode === "live" ? { moomooMode } : {}),
        ...(asOf === undefined ? {} : { asOf }),
        ...(maxChars === undefined ? {} : { maxChars }),
      });
      return jsonResult({
        ok: true,
        boundary: "compressed_state_not_execution_authority",
        executionAuthority: "none",
        pack,
      });
    },
  };
}
