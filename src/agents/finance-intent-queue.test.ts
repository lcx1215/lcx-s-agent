import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  completeFinanceIntent,
  enqueueFinanceIntent,
  readPendingFinanceIntent,
} from "./finance-intent-queue.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "finance-intent-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("finance intent queue", () => {
  it("queues a request and keeps it until its outcome is recorded", () => {
    const queued = enqueueFinanceIntent(root, {
      kind: "rebalance",
      reason: "bring the book back to target",
      requestedBy: "test",
      authorizationAttempt: 2,
    });
    const pending = readPendingFinanceIntent(root);
    expect(pending?.intent.intentId).toBe(queued.intentId);
    // Reading is not consuming: a crash before the run must not lose the request.
    expect(readPendingFinanceIntent(root)?.intent.intentId).toBe(queued.intentId);
    completeFinanceIntent(root, pending!, {
      status: "completed",
      runId: "run-1",
      placements: 3,
    });
    expect(readPendingFinanceIntent(root)).toBeUndefined();
    const consumed = fs.readdirSync(path.join(root, "intents", "consumed"));
    expect(consumed).toHaveLength(1);
    const receipt = JSON.parse(
      fs.readFileSync(path.join(root, "intents", "consumed", consumed[0]), "utf8"),
    );
    expect(receipt).toMatchObject({
      intentId: queued.intentId,
      outcome: { status: "completed", runId: "run-1", placements: 3 },
    });
  });

  it("serves the oldest request first and keeps every queued request", () => {
    const first = enqueueFinanceIntent(root, {
      kind: "rebalance",
      reason: "first",
      requestedBy: "test",
      requestedAt: "2026-12-08T15:00:00.000Z",
    });
    const second = enqueueFinanceIntent(root, {
      kind: "rebalance",
      reason: "second",
      requestedBy: "test",
      requestedAt: "2026-12-08T15:01:00.000Z",
    });
    expect(first.intentId).not.toBe(second.intentId);
    expect(readPendingFinanceIntent(root)?.intent.intentId).toBe(first.intentId);
    expect(
      fs.readdirSync(path.join(root, "intents")).filter((n) => n.endsWith(".json")),
    ).toHaveLength(2);
  });

  it("refuses a malformed request instead of queueing it", () => {
    expect(() =>
      enqueueFinanceIntent(root, {
        // @ts-expect-error an unknown kind is a caller error, not a request to interpret
        kind: "trade",
        reason: "x",
        requestedBy: "test",
      }),
    ).toThrow();
    expect(readPendingFinanceIntent(root)).toBeUndefined();
  });
});
