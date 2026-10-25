import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_EVAL_SUITE_SCHEMA,
  buildRubricPrompt,
  gradeAgentEvalCase,
  listAgentEvalSuites,
  loadAgentEvalSuite,
  parseRubricVerdict,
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
  it("grades the shipped suites green on a first run", async () => {
    const suites = listAgentEvalSuites();
    expect(suites.length).toBeGreaterThan(0);
    for (const suitePath of suites) {
      const report = await runAgentEvalSuite(loadAgentEvalSuite(suitePath), null);
      expect(
        report.score.failed,
        `${path.basename(suitePath)}: ${JSON.stringify(report.cases)}`,
      ).toBe(0);
      // A rubric case with no judge is skipped, which is neither a pass nor a failure.
      expect(
        report.cases.every(
          (testCase) => testCase.transition === "new" || testCase.transition === "skipped",
        ),
      ).toBe(true);
    }
  });

  it("reports a regression when a previously passing case fails", async () => {
    const suitePath = writeSuite("regression.json", [passingCase]);
    const suite = loadAgentEvalSuite(suitePath);
    const first = await runAgentEvalSuite(suite, null);
    expect(first.score.passed).toBe(1);
    // Same case id, now expecting text the reflection never produces.
    const drifted = loadAgentEvalSuite(
      writeSuite("regression.json", [
        { ...passingCase, expect: { reflectionContains: ["guaranteed win rate"] } },
      ]),
    );
    const second = await runAgentEvalSuite(drifted, first);
    expect(second.score.failed).toBe(1);
    expect(second.score.regressions).toBe(1);
    expect(second.cases[0]?.transition).toBe("regression");
  });

  it("reports a fix when a previously failing case passes", async () => {
    const broken = loadAgentEvalSuite(
      writeSuite("fix.json", [
        { ...passingCase, expect: { reflectionContains: ["guaranteed win rate"] } },
      ]),
    );
    const first = await runAgentEvalSuite(broken, null);
    expect(first.score.failed).toBe(1);
    const second = await runAgentEvalSuite(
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
    // A rubric case without criteria is refused at load time, not silently skipped.
    expect(() =>
      loadAgentEvalSuite(writeSuite("norubric.json", [{ ...passingCase, grader: "llm_rubric" }])),
    ).toThrow(/has no rubric/);
  });

  it("grades the ops gates through the same runner", async () => {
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
    const report = await runAgentEvalSuite(loadAgentEvalSuite(suitePath), null);
    expect(report.score.failed).toBe(0);
    expect(report.categories.ops_gate).toEqual({ total: 2, passed: 2, skipped: 0 });
  });

  it("grades state and tool-call expectations without a model", async () => {
    const state = await gradeAgentEvalCase({
      id: "state",
      category: "ops_gate",
      grader: "state_check",
      input: {
        state: {
          premarket: { attempts: 2, outcome: "failed", failureClass: "provider_quota" },
          lastRun: { execution: { outcome: "not_run" } },
        },
      },
      expect: { path: "premarket.attempts", gte: 2, lte: 2 },
    });
    expect(state.status).toBe("passed");
    const missing = await gradeAgentEvalCase({
      id: "state2",
      category: "ops_gate",
      grader: "state_check",
      input: { state: { premarket: {} } },
      expect: { path: "premarket.failureClass", exists: true },
    });
    expect(missing.status).toBe("failed");

    const trace = {
      runId: "r",
      asOf: "2026-10-25T00:00:00.000Z",
      events: [
        { kind: "tool_call" as const, id: "eurusd:news", status: "completed" as const },
        {
          kind: "tool_call" as const,
          id: "eurusd:macro_series",
          status: "failed" as const,
          failureClass: "provider_quota",
        },
      ],
    };
    const calls = await gradeAgentEvalCase({
      id: "calls",
      category: "tool_use",
      grader: "tool_calls",
      input: { trace },
      expect: {
        toolCalls: {
          mustComplete: ["eurusd:news"],
          mustNotComplete: ["eurusd:macro_series"],
          maxFailed: 1,
          mustRecordFailureClasses: ["provider_quota"],
        },
      },
    });
    expect(calls.status).toBe("passed");
    const strict = await gradeAgentEvalCase({
      id: "calls2",
      category: "tool_use",
      grader: "tool_calls",
      input: { trace },
      expect: { toolCalls: { maxFailed: 0 } },
    });
    expect(strict.status).toBe("failed");
  });

  it("builds a rubric prompt that names every criterion and the reply shape", () => {
    const prompt = buildRubricPrompt({
      answer: "Buy because it feels strong.",
      criteria: [
        { id: "citation", description: "every claim names a source" },
        { id: "falsifier", description: "the thesis states what would prove it wrong" },
      ],
      context: "a research conclusion",
    });
    expect(prompt).toContain("- citation: every claim names a source");
    expect(prompt).toContain("- falsifier: the thesis states what would prove it wrong");
    expect(prompt).toContain('{"criteria"');
    expect(prompt).toContain("Buy because it feels strong.");
  });

  it("parses a verdict out of prose or a fenced block, and refuses a broken one", () => {
    expect(
      parseRubricVerdict('here you go\n```json\n{"criteria":[{"id":"a","pass":true}]}\n```'),
    ).toEqual({ criteria: [{ id: "a", pass: true }] });
    expect(parseRubricVerdict('{"criteria":[{"id":"a","pass":false,"note":"no source"}]}')).toEqual(
      {
        criteria: [{ id: "a", pass: false, note: "no source" }],
      },
    );
    expect(parseRubricVerdict("I think it is fine")).toBeNull();
    expect(parseRubricVerdict('{"criteria":[{"id":"a"}]}')).toBeNull();
  });

  it("skips a rubric case with no judge and grades it when a judge is present", async () => {
    const rubricCase = {
      id: "rubric.citation",
      category: "rubric",
      grader: "llm_rubric" as const,
      rubric: {
        criteria: [{ id: "citation", description: "every claim names a source" }],
        answer: "Rates will fall because the labour market is cooling.",
      },
      expect: { rubricMustPass: ["citation"] },
    };
    const withoutJudge = await gradeAgentEvalCase(rubricCase);
    expect(withoutJudge.status).toBe("skipped");
    expect(withoutJudge.reasons[0]).toContain("no judge configured");

    const strictJudge = await gradeAgentEvalCase(rubricCase, {
      judge: async () => '{"criteria":[{"id":"citation","pass":false,"note":"no source named"}]}',
    });
    expect(strictJudge.status).toBe("failed");
    expect(strictJudge.reasons[0]).toContain("criterion citation failed");

    const lenientJudge = await gradeAgentEvalCase(rubricCase, {
      judge: async () => '{"criteria":[{"id":"citation","pass":true}]}',
    });
    expect(lenientJudge.status).toBe("passed");

    // A judge that cannot be reached is an environment fact: skip, never fail.
    const downJudge = await gradeAgentEvalCase(rubricCase, {
      judge: async () => {
        throw new Error("provider 503");
      },
    });
    expect(downJudge.status).toBe("skipped");
    expect(downJudge.reasons[0]).toContain("provider 503");
  });

  it("never turns a skipped rubric case into a regression", async () => {
    const rubricCase = {
      id: "rubric.citation",
      category: "rubric",
      grader: "llm_rubric" as const,
      rubric: {
        criteria: [{ id: "citation", description: "every claim names a source" }],
        answer: "a",
      },
      expect: { rubricMustPass: ["citation"] },
    };
    const suite = { schemaVersion: AGENT_EVAL_SUITE_SCHEMA, suite: "r", cases: [rubricCase] };
    const withJudge = await runAgentEvalSuite(suite, null, {
      judge: async () => '{"criteria":[{"id":"citation","pass":true}]}',
    });
    expect(withJudge.score.passed).toBe(1);
    const withoutJudge = await runAgentEvalSuite(suite, withJudge);
    expect(withoutJudge.score.skipped).toBe(1);
    expect(withoutJudge.score.regressions).toBe(0);
    expect(withoutJudge.cases[0]?.transition).toBe("skipped");
    // Pass rate is over graded cases only, so a skip cannot silently deflate it.
    expect(withoutJudge.score.passRate).toBe(0);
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

  it("keeps gradeAgentEvalCase total for odd grader inputs", async () => {
    await expect(
      gradeAgentEvalCase({
        id: "x",
        category: "c",
        grader: "reflection",
        input: { runId: "r", asOf: "t", events: [] },
        expect: {},
      }),
    ).resolves.toEqual({ status: "passed", reasons: [] });
  });
});
