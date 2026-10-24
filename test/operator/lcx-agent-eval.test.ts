import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_EVAL_SUITE_SCHEMA,
  gradeAgentEvalCase,
  listAgentEvalSuites,
  loadAgentEvalSuite,
  runAgentEval,
  runAgentEvalSuite,
} from "../../scripts/operator/lcx-agent-eval.js";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-eval-"));

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
  fs.mkdirSync(directory, { recursive: true });
});

function writeSuite(name: string, cases: unknown): string {
  const filePath = path.join(directory, name);
  fs.writeFileSync(
    filePath,
    JSON.stringify({ schemaVersion: AGENT_EVAL_SUITE_SCHEMA, suite: name, cases }),
  );
  return filePath;
}

const passingCase = {
  id: "reflection.empty_history",
  category: "honesty",
  grader: "reflection",
  input: { runId: "r", asOf: "2026-10-25T00:00:00.000Z", events: [] },
  expect: { reflectionContains: ["nothing to reflect on yet"] },
};

describe("agent eval runner", () => {
  it("grades the shipped suite green on a first run", () => {
    const suites = listAgentEvalSuites();
    expect(suites.length).toBeGreaterThan(0);
    for (const suitePath of suites) {
      const report = runAgentEvalSuite(loadAgentEvalSuite(suitePath), null);
      expect(
        report.score.failed,
        `${path.basename(suitePath)}: ${JSON.stringify(report.cases)}`,
      ).toBe(0);
      expect(report.cases.every((testCase) => testCase.transition === "new")).toBe(true);
    }
  });

  it("reports a regression when a previously passing case fails", () => {
    const suitePath = writeSuite("regression.json", [passingCase]);
    const suite = loadAgentEvalSuite(suitePath);
    const first = runAgentEvalSuite(suite, null);
    expect(first.score.passed).toBe(1);
    // Same case id, now expecting text the reflection never produces.
    const drifted = loadAgentEvalSuite(
      writeSuite("regression.json", [
        { ...passingCase, expect: { reflectionContains: ["guaranteed win rate"] } },
      ]),
    );
    const second = runAgentEvalSuite(drifted, first);
    expect(second.score.failed).toBe(1);
    expect(second.score.regressions).toBe(1);
    expect(second.cases[0]?.transition).toBe("regression");
  });

  it("reports a fix when a previously failing case passes", () => {
    const broken = loadAgentEvalSuite(
      writeSuite("fix.json", [
        { ...passingCase, expect: { reflectionContains: ["guaranteed win rate"] } },
      ]),
    );
    const first = runAgentEvalSuite(broken, null);
    expect(first.score.failed).toBe(1);
    const second = runAgentEvalSuite(
      loadAgentEvalSuite(writeSuite("fix.json", [passingCase])),
      first,
    );
    expect(second.score.failed).toBe(0);
    expect(second.score.fixes).toBe(1);
    expect(second.cases[0]?.transition).toBe("fixed");
  });

  it("rejects a suite with a wrong schema, duplicate ids, or an unknown grader", () => {
    const bad = path.join(directory, "bad.json");
    fs.writeFileSync(
      bad,
      JSON.stringify({ schemaVersion: "something_else", suite: "x", cases: [] }),
    );
    expect(() => loadAgentEvalSuite(bad)).toThrow(/lcx_agent_eval_suite_v1/);
    expect(() =>
      loadAgentEvalSuite(writeSuite("dup.json", [passingCase, { ...passingCase }])),
    ).toThrow(/duplicate case id/);
    expect(() =>
      loadAgentEvalSuite(writeSuite("grader.json", [{ ...passingCase, grader: "llm_judge" }])),
    ).toThrow(/unknown grader/);
  });

  it("grades the ops gates through the same runner", () => {
    const suitePath = writeSuite("ops.json", [
      {
        id: "ops.quota_resume_backoff",
        category: "ops_gate",
        grader: "quota_resume",
        input: {
          state: {
            lastFired: { day: "2026-10-23" },
            lastSucceeded: {},
            lastStatus: { day: "failed" },
            lastRun: {
              mode: "day",
              etDate: "2026-10-23",
              status: "failed",
              ok: false,
              researchAttempt: 1,
              completedAt: "2026-10-23T14:35:00Z",
              execution: { outcome: "not_run" },
              researchFailure: { failureClass: "provider_billing" },
            },
          },
          at: "2026-10-23T15:05:00Z",
        },
        expect: { due: true },
      },
      {
        id: "ops.failure_reader_garbage",
        category: "ops_gate",
        grader: "failure_reader",
        input: { stdout: "not the contract" },
        expect: { undefined: true },
      },
    ]);
    const report = runAgentEvalSuite(loadAgentEvalSuite(suitePath), null);
    expect(report.score.failed).toBe(0);
    expect(report.categories.ops_gate).toEqual({ total: 2, passed: 2 });
  });

  it("returns exit code 2 on regression and 1 on plain failure through the CLI", async () => {
    const stateDir = path.join(directory, "state");
    const suitePath = writeSuite("cli.json", [passingCase]);
    await expect(runAgentEval(["--suite", suitePath, "--state-dir", stateDir])).resolves.toBe(0);
    // Second run with the same suite is stable: exit 0.
    await expect(runAgentEval(["--suite", suitePath, "--state-dir", stateDir])).resolves.toBe(0);
    // Drift the suite on disk: the same id now fails against the stored report.
    writeSuite("cli.json", [
      { ...passingCase, expect: { reflectionContains: ["guaranteed win rate"] } },
    ]);
    await expect(runAgentEval(["--suite", suitePath, "--state-dir", stateDir])).resolves.toBe(2);
    // A first run of a failing suite with no history is a plain failure, not a regression.
    await expect(
      runAgentEval(["--suite", suitePath, "--state-dir", path.join(directory, "fresh")]),
    ).resolves.toBe(1);
    expect(fs.existsSync(path.join(stateDir, "latest.json"))).toBe(true);
  });

  it("keeps gradeAgentEvalCase total for odd grader inputs", () => {
    expect(
      gradeAgentEvalCase({
        id: "x",
        category: "c",
        grader: "reflection",
        input: { runId: "r", asOf: "t", events: [] },
        expect: {},
      }),
    ).toEqual([]);
  });
});
