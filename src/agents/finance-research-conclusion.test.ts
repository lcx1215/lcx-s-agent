import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FINANCE_RESEARCH_QUOTA_MAX_ATTEMPTS,
  formatResearchConclusionObjective,
  inspectLatestResearchConclusion,
} from "./finance-research-conclusion.js";

const LLM_ANSWER =
  "US equity breadth remains narrow while volatility stays contained; favour defensive " +
  "exposure and keep cash dry until breadth confirms the trend.";
const FALLBACK_BRIEF =
  "market regime brief asOf=2026-12-31T00:00:00.000Z (deterministic close-only; no LLM)";

function writeJson(dir: string, name: string, value: unknown): void {
  fs.writeFileSync(path.join(dir, name), `${JSON.stringify(value)}\n`);
}

describe("inspectLatestResearchConclusion", () => {
  const dirs: string[] = [];
  const makeDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-conclusion-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a deterministic fallback brief even when a receipt exists", () => {
    const dir = makeDir();
    writeJson(dir, "premarket-research-2026-12-31.json", { attempts: 2 });
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      writeJson(dir, `premarket-research-2026-12-31.attempt-${attempt}.stdout.json`, {
        status: "needs_review",
        usage: { committeeModelCallCount: 3, qualityAttempts: 0, llmAnswerDelivered: false },
        committee: { model: { realModelInferenceObserved: false } },
        deterministicBrief: { text: FALLBACK_BRIEF },
      });
    }
    expect(inspectLatestResearchConclusion(dir, "2026-12-31")).toEqual({
      available: false,
      reason: "unattested_inference",
    });
  });

  it("reports no_llm_answer when attested inference delivered no answer", () => {
    const dir = makeDir();
    writeJson(dir, "premarket-research-2026-12-31.json", { attempts: 1 });
    writeJson(dir, "premarket-research-2026-12-31.attempt-1.stdout.json", {
      committee: { model: { realModelInferenceObserved: true } },
      usage: { llmAnswerDelivered: false },
      directAnswer: { answer: LLM_ANSWER },
    });
    expect(inspectLatestResearchConclusion(dir, "2026-12-31")).toEqual({
      available: false,
      reason: "no_llm_answer",
    });
  });

  it("rejects an attested receipt whose answer is the deterministic brief", () => {
    const dir = makeDir();
    writeJson(dir, "premarket-research-2026-12-31.json", { attempts: 1 });
    writeJson(dir, "premarket-research-2026-12-31.attempt-1.stdout.json", {
      committee: { model: { realModelInferenceObserved: true } },
      directAnswer: { answer: FALLBACK_BRIEF },
      deterministicBrief: { text: FALLBACK_BRIEF },
    });
    expect(inspectLatestResearchConclusion(dir, "2026-12-31")).toEqual({
      available: false,
      reason: "fallback_brief_only",
    });
  });

  it("reports no_receipt when no attempt stdout exists", () => {
    const dir = makeDir();
    expect(inspectLatestResearchConclusion(dir, "2026-12-31")).toEqual({
      available: false,
      reason: "no_receipt",
    });
  });

  it("returns the newest attested LLM conclusion with provenance up to the attempt limit", () => {
    const dir = makeDir();
    expect(FINANCE_RESEARCH_QUOTA_MAX_ATTEMPTS).toBe(6);
    writeJson(dir, "premarket-research-2026-12-31.json", { attempts: 99 });
    writeJson(dir, "premarket-research-2026-12-31.attempt-5.stdout.json", {
      committee: { model: { realModelInferenceObserved: true } },
      usage: { llmAnswerDelivered: true },
      directAnswer: { answer: "older attested conclusion long enough to pass the length floor" },
    });
    writeJson(
      dir,
      `premarket-research-2026-12-31.attempt-${FINANCE_RESEARCH_QUOTA_MAX_ATTEMPTS}.stdout.json`,
      {
        committee: { model: { realModelInferenceObserved: true } },
        usage: { llmAnswerDelivered: true },
        directAnswer: { answer: LLM_ANSWER },
      },
    );
    const result = inspectLatestResearchConclusion(dir, "2026-12-31");
    expect(result.available).toBe(true);
    if (!result.available) {
      return;
    }
    expect(result.text).toBe(LLM_ANSWER);
    expect(result.provenance.attempt).toBe(FINANCE_RESEARCH_QUOTA_MAX_ATTEMPTS);
    expect(result.provenance.etDate).toBe("2026-12-31");
    expect(result.provenance.chars).toBe(LLM_ANSWER.length);
    expect(result.provenance.evidence).toBe("committee_real_model_inference");
    expect(result.provenance.sha256).toMatch(/^[a-f\d]{64}$/);
    expect(formatResearchConclusionObjective(result)).toContain(
      `etDate=2026-12-31, attempt=${FINANCE_RESEARCH_QUOTA_MAX_ATTEMPTS}`,
    );
    expect(formatResearchConclusionObjective(result)).toContain(LLM_ANSWER);
  });

  it("falls back to the prior ET date when today has no attested conclusion", () => {
    const dir = makeDir();
    writeJson(dir, "premarket-research-2026-12-30.attempt-1.stdout.json", {
      quality: { execution: { realModelInferenceObserved: true } },
      quarterlyOutput: { directAnswer: LLM_ANSWER },
    });
    const result = inspectLatestResearchConclusion(dir, "2026-12-31", "2026-12-30");
    expect(result.available).toBe(true);
    if (!result.available) {
      return;
    }
    expect(result.provenance.etDate).toBe("2026-12-30");
    expect(result.provenance.evidence).toBe("quality_real_model_inference");
  });
});
