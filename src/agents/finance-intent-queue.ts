import { randomUUID } from "node:crypto";
/**
 * Durable on-demand intents for the resident finance scheduler.
 *
 * Why this exists (owner, 2026-12-08): "every time I ask you to fix something it has to wait
 * for tomorrow or the next cycle — the research and thinking are too rigid, it always has to
 * run the whole thing". The scheduler could only act at its two ET slots, and a lost slot
 * cost the day. A request that is *not* a new market view — "bring the book back to the
 * declared target now" — has no reason to wait for a slot, and no reason to run a research
 * preflight that can take fifteen minutes and may have no model budget at all.
 *
 * So the resident keeps one append-only directory of intents and consumes them on its own
 * tick (60s). An intent is a *request*, never an order: it only selects which existing owner
 * runs (the deterministic rebalance lane), and every order still passes the shared execution
 * gate with its quote, funds, risk, protection, reconciliation and same-day dedup checks.
 *
 * Durability: the file is the record. It is moved to `consumed/` with the outcome appended
 * only after the run finished, so a crash mid-run leaves the intent in place and the next
 * tick sees a *running* cycle instead of a silently lost request. Consumption is
 * single-consumer by construction: the scheduler holds the resident lock.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { saveJsonFile } from "../infra/json-file.js";

export const FINANCE_INTENT_DIR = "intents";
export const FINANCE_INTENT_CONSUMED_DIR = "consumed";

export const financeIntentSchema = z
  .object({
    schemaVersion: z.literal("lcx_finance_intent_v1"),
    intentId: z.string().min(8),
    /**
     * `rebalance` runs the deterministic drift lane and forms no new market view.
     * `research` runs the full day decision on demand: evidence, model, review gates, and
     * placement only if a plan is adopted. It costs model budget, which is why it is a
     * separate kind rather than the default.
     */
    kind: z.enum(["rebalance", "research"]),
    requestedAt: z.string().min(1),
    requestedBy: z.string().min(1).max(120),
    reason: z.string().min(1).max(400),
    /**
     * The run authorization this intent asks for. Bumping it gives the cycle its own
     * authorization id, so the execution-safety ledger never reads the intent as a replay
     * of the slot attempt.
     */
    authorizationAttempt: z.number().int().min(1).max(5).default(2),
  })
  .strict();
export type FinanceIntent = z.infer<typeof financeIntentSchema>;

function intentDirectory(directory: string): string {
  return path.join(directory, FINANCE_INTENT_DIR);
}

/**
 * Queue one intent. Returns the persisted record so the caller can print the id it must
 * quote back when asking what happened.
 */
export function enqueueFinanceIntent(
  directory: string,
  input: Omit<
    FinanceIntent,
    "schemaVersion" | "intentId" | "requestedAt" | "authorizationAttempt"
  > & { requestedAt?: string; authorizationAttempt?: number },
): FinanceIntent {
  const record = financeIntentSchema.parse({
    schemaVersion: "lcx_finance_intent_v1",
    intentId: randomUUID(),
    requestedAt: input.requestedAt ?? new Date().toISOString(),
    ...input,
  });
  const directoryToWrite = intentDirectory(directory);
  fs.mkdirSync(directoryToWrite, { recursive: true });
  const target = path.join(
    directoryToWrite,
    `${record.requestedAt.replace(/[:.]/gu, "-")}-${record.intentId}.json`,
  );
  // `wx`: never overwrite an existing intent. A collision here means two writers disagree,
  // which must fail loudly rather than drop one request.
  fs.writeFileSync(target, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return record;
}

/**
 * The oldest pending intent, or undefined. A file that fails validation is reported and
 * skipped — a malformed request must not wedge the queue, and it must not vanish either.
 */
export function readPendingFinanceIntent(
  directory: string,
): Readonly<{ intent: FinanceIntent; path: string }> | undefined {
  const queue = intentDirectory(directory);
  let names: string[];
  try {
    names = fs
      .readdirSync(queue)
      .filter((name) => name.endsWith(".json"))
      .toSorted();
  } catch {
    return undefined;
  }
  for (const name of names) {
    const file = path.join(queue, name);
    try {
      const parsed = financeIntentSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
      return Object.freeze({ intent: parsed, path: file });
    } catch (error) {
      process.stderr.write(
        `finance intent ${name} is unreadable and stays queued: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      return undefined;
    }
  }
  return undefined;
}

/** Move a finished intent out of the queue with its outcome, so the queue cannot replay it. */
export function completeFinanceIntent(
  directory: string,
  pending: Readonly<{ intent: FinanceIntent; path: string }>,
  outcome: Readonly<{
    status: string;
    runId?: string;
    placements?: number | null;
    detail?: string;
  }>,
): void {
  const consumed = path.join(intentDirectory(directory), FINANCE_INTENT_CONSUMED_DIR);
  fs.mkdirSync(consumed, { recursive: true });
  const receipt = {
    ...pending.intent,
    consumedAt: new Date().toISOString(),
    outcome,
  };
  const target = path.join(consumed, path.basename(pending.path));
  // The consumed receipt is the only record that the intent ran; a crash mid-write must not
  // leave a truncated JSON file behind before the pending intent is removed.
  saveJsonFile(target, receipt);
  fs.rmSync(pending.path, { force: true });
}
