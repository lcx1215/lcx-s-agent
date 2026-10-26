import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { evaluateClef } from "./clef-decision-model.js";
import {
  annotateNewsItems,
  clefBudgetPath,
  readClefDailyBudget,
  renderNewsAnnotationDigest,
  renderNewsAnnotationSummary,
  resolveClefDailyLimit,
  type NewsAnnotationItem,
} from "./finance-news-annotation.js";

const CLEF_ENV = {
  LCX_CLEF_ENABLED: "1",
  LCX_CLEF_ACCOUNT_ID: "67794bd9286a90d990a5afa28ac61789",
  LCX_CLEF_API_TOKEN: "token-value",
  LCX_CLEF_MODEL: "clef-flash",
} as const;

const items: readonly NewsAnnotationItem[] = [
  { id: "a", headline: "Fed holds rates steady" },
  { id: "b", headline: "Chipmaker beats earnings" },
  { id: "c", headline: "Local team wins the cup" },
];

function clefStub(choice = "market_moving") {
  return vi.fn(async () => ({
    status: "completed_requires_review" as const,
    answers: {
      relevance: {
        type: "choice" as const,
        choice,
        confidence: 0.9,
        probabilities: { [choice]: 0.9 },
      },
    },
  })) as unknown as typeof evaluateClef;
}

describe("finance news annotation", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "news-annotation-"));
  });

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  it("labels locally, asks clef within budget, and records both", async () => {
    const clef = clefStub();
    const result = await annotateNewsItems({
      items,
      directory,
      env: { ...CLEF_ENV },
      classify: async (text) => ({
        label: text.startsWith("Fed") ? "finance" : "other",
        status: "completed_requires_review",
      }),
      clefEvaluate: clef,
      maxClef: 2,
    });

    expect(result.annotations.map((entry) => entry.label)).toEqual(["finance", "other", "other"]);
    expect(result.annotations.map((entry) => entry.localStatus)).toEqual([
      "completed_requires_review",
      "completed_requires_review",
      "completed_requires_review",
    ]);
    // Only the first two headlines fit the per-run clef cap.
    expect(result.annotations.map((entry) => entry.clefStatus)).toEqual([
      "completed_requires_review",
      "completed_requires_review",
      "skipped",
    ]);
    expect(result.annotations[2].clefReason).toBe("run_clef_cap");
    expect(clef).toHaveBeenCalledTimes(2);
    expect(result.budget).toEqual({ date: result.budget.date, used: 2, limit: 100 });
    // The ledger persists, so a second run in the same day sees the spend.
    const ledger = readClefDailyBudget(clefBudgetPath(directory), result.budget.date, 100);
    expect(ledger.used).toBe(2);
  });

  it("stops calling clef once the daily budget is exhausted", async () => {
    const clef = clefStub();
    await fs.writeFile(
      clefBudgetPath(directory),
      `${JSON.stringify({ date: new Date().toISOString().slice(0, 10), used: 100, limit: 100 })}\n`,
    );
    const result = await annotateNewsItems({
      items,
      directory,
      env: { ...CLEF_ENV },
      clefEvaluate: clef,
    });

    expect(clef).not.toHaveBeenCalled();
    expect(result.annotations.every((entry) => entry.clefStatus === "skipped_budget")).toBe(true);
    expect(result.annotations[0].clefReason).toBe("daily_budget_exhausted");
  });

  it("skips clef when it is not configured, without failing the run", async () => {
    const result = await annotateNewsItems({
      items: [items[0]],
      directory,
      env: {},
      clefEvaluate: clefStub(),
    });

    expect(result.annotations[0].clefStatus).toBe("skipped_unavailable");
    expect(result.annotations[0].clefReason).toBe("disabled");
    expect(result.budget.used).toBe(0);
  });

  it("keeps the headline when the local classifier fails and still asks clef", async () => {
    const clef = clefStub("noise");
    const result = await annotateNewsItems({
      items: [items[0]],
      directory,
      env: { ...CLEF_ENV },
      classify: async () => {
        throw new Error("local_inference_unavailable");
      },
      clefEvaluate: clef,
    });

    expect(result.annotations[0].localStatus).toBe("fallback_to_agent");
    expect(result.annotations[0].localReason).toBe("local_inference_unavailable");
    expect(result.annotations[0].label).toBeNull();
    expect(result.annotations[0].clefChoice).toBe("noise");
  });

  it("starts a fresh budget on a new day", async () => {
    const clef = clefStub();
    await fs.writeFile(
      clefBudgetPath(directory),
      `${JSON.stringify({ date: "2026-10-25", used: 100, limit: 100 })}\n`,
    );
    const result = await annotateNewsItems({
      items: [items[0]],
      directory,
      env: { ...CLEF_ENV },
      clefEvaluate: clef,
      now: () => new Date("2026-10-26T12:00:00.000Z"),
    });

    expect(result.budget).toEqual({ date: "2026-10-26", used: 1, limit: 100 });
    expect(clef).toHaveBeenCalledTimes(1);
  });

  it("counts an attempted clef call against the budget even when it fails", async () => {
    const result = await annotateNewsItems({
      items: [items[0]],
      directory,
      env: { ...CLEF_ENV },
      clefEvaluate: vi.fn(async () => {
        throw new Error("clef_timeout");
      }) as unknown as typeof evaluateClef,
    });

    expect(result.annotations[0].clefStatus).toBe("skipped_unavailable");
    expect(result.annotations[0].clefReason).toBe("clef_timeout");
    expect(result.budget.used).toBe(1);
  });

  it("resolves the daily limit from the environment with a safe default", () => {
    expect(resolveClefDailyLimit({})).toBe(100);
    expect(resolveClefDailyLimit({ LCX_CLEF_DAILY_CALL_LIMIT: "12" })).toBe(12);
    expect(resolveClefDailyLimit({ LCX_CLEF_DAILY_CALL_LIMIT: "0" })).toBe(100);
    expect(resolveClefDailyLimit({ LCX_CLEF_DAILY_CALL_LIMIT: "nope" })).toBe(100);
  });

  it("orders the digest by clef relevance and keeps unlabelled headlines visible", () => {
    const digest = renderNewsAnnotationDigest(
      [
        {
          id: "noise",
          headline: "Local team wins the cup",
          label: "other",
          localStatus: "completed_requires_review",
          clefChoice: "noise",
          clefConfidence: 0.99,
          clefStatus: "completed_requires_review",
          at: "2026-10-26T12:00:00.000Z",
        },
        {
          id: "moving",
          headline: "Fed holds rates steady",
          label: "finance",
          localStatus: "completed_requires_review",
          clefChoice: "market_moving",
          clefConfidence: 0.7,
          clefProbabilities: { market_moving: 0.7, background: 0.2, noise: 0.1 },
          clefStatus: "completed_requires_review",
          at: "2026-10-26T12:00:00.000Z",
        },
        {
          id: "unlabelled",
          headline: "Chipmaker beats earnings",
          label: null,
          localStatus: "fallback_to_agent",
          clefChoice: null,
          clefConfidence: null,
          clefStatus: "skipped_budget",
          at: "2026-10-26T12:00:00.000Z",
        },
      ],
      { maxItems: 10 },
    );
    const lines = digest.split("\n");
    // The most market-moving headline leads, ranked by probability rather than
    // by the argmax label.
    expect(lines[1]).toContain("Fed holds rates steady");
    expect(lines[1]).toContain("market_moving");
    expect(lines[1]).toContain("mm=0.70");
    // Nothing is dropped: unlabelled and known-noise headlines stay visible.
    expect(digest).toContain("Chipmaker beats earnings");
    expect(digest).toContain("unlabelled");
    expect(digest).toContain("Local team wins the cup");
    expect(digest).toContain("Advisory only");
  });

  it("renders a summary that states the advisory boundary", () => {
    const summary = renderNewsAnnotationSummary(
      [
        {
          id: "a",
          headline: "Fed holds rates steady",
          label: "finance",
          localStatus: "completed_requires_review",
          clefChoice: "market_moving",
          clefConfidence: 0.9,
          clefStatus: "completed_requires_review",
          at: "2026-10-26T12:00:00.000Z",
        },
      ],
      { date: "2026-10-26", used: 1, limit: 100 },
    );
    expect(summary).toContain("local labels 1");
    expect(summary).toContain("clef choices 1");
    expect(summary).toContain("1/100 used");
    expect(summary).toContain("advisory annotations only");
  });
});
