import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readFinanceStrategyRuleLedger } from "../finance-strategy-rule-ledger.js";
import { createFinanceStrategyRuleLifecycleTool } from "./finance-strategy-rule-lifecycle-tool.js";

const directories: string[] = [];

async function storeDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "strategy-rule-lifecycle-"));
  directories.push(directory);
  return directory;
}

afterAll(async () => {
  await Promise.all(
    directories.map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

const PAST = "2026-09-17T00:00:00Z";

async function act(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await createFinanceStrategyRuleLifecycleTool().execute("call", params);
  return result.details as Record<string, unknown>;
}

const declaration = {
  action: "declare",
  ruleId: "model-authored-rule",
  form: "expression",
  instruments: ["AAA"],
  emits: "target_weights",
  schedule: { kind: "daily", at: "21:30" },
  body: { expression: "close > sma(close,20)" },
  observedAt: PAST,
} as const;

describe("finance_strategy_rule_lifecycle", () => {
  it("declares a draft and refuses to activate an unimplemented form", async () => {
    const directory = await storeDirectory();
    const declared = await act({ ...declaration, directory });
    expect(declared).toMatchObject({ ok: true, state: "draft" });
    const activated = await act({ action: "activate", ruleId: declaration.ruleId, directory });
    expect(activated.ok).toBe(false);
    expect(String(activated.reason)).toContain("implementation missing");
    const ledger = await readFinanceStrategyRuleLedger(directory);
    expect(ledger.ledger.rules[0]?.state).toBe("draft");
  });
  it("retires a rule and records the reason", async () => {
    const directory = await storeDirectory();
    await act({ ...declaration, directory });
    const retired = await act({
      action: "retire",
      ruleId: declaration.ruleId,
      reason: "measured edge decayed",
      directory,
    });
    expect(retired).toMatchObject({ ok: true, state: "retired" });
    const ledger = await readFinanceStrategyRuleLedger(directory);
    expect(ledger.ledger.rules[0]?.state).toBe("retired");
  });
  it("refuses a declaration without a schedule object", async () => {
    const directory = await storeDirectory();
    const result = await act({ ...declaration, schedule: "daily", directory });
    expect(result.ok).toBe(false);
    expect(String(result.reason)).toContain("schedule object");
  });
});
