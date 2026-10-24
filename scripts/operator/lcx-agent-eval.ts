/**
 * Agent eval runner: datasets in, graded runs out, regressions loud.
 *
 * The shape follows the industry pattern (OpenAI's Trace/Graders/Datasets/Eval-Runs,
 * Anthropic's multi-grader agent evals) reduced to what this system can grade
 * deterministically today: a versioned case suite under `evals/agent/`, graders that
 * are pure functions, and a run report compared against the previous run so a case
 * that used to pass and now fails is a regression, not just another red line.
 *
 * Deterministic graders only. Model-graded rubric cases are the next suite; faking
 * them here would make the score depend on the provider being up, which is exactly
 * the failure this suite exists to catch.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assessAgentRun, type AgentRunTrace } from "../../src/agents/agent-self-reflection.js";
import {
  financeResearchQuotaResumeDue,
  readFinanceResearchFailure,
} from "./lcx-finance-scheduler.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const EVAL_DIR = path.join(REPO_ROOT, "evals", "agent");
const DEFAULT_STATE_DIR = path.join(REPO_ROOT, "state", "agent-eval");

export const AGENT_EVAL_SUITE_SCHEMA = "lcx_agent_eval_suite_v1";
export const AGENT_EVAL_REPORT_SCHEMA = "lcx_agent_eval_report_v1";

export type AgentEvalExpectation = Readonly<{
  totals?: Record<string, number>;
  failures?: readonly Readonly<{ failureClass: string; count: number }>[];
  patternsContain?: readonly string[];
  patternsNotContain?: readonly string[];
  reflectionContains?: readonly string[];
  reflectionNotContains?: readonly string[];
  swallowedFailures?: number;
  uncitedClaims?: number;
  unbackedCitations?: number;
  evidenceCoverage?: number | null;
  due?: boolean;
  failureClass?: string;
  enteredStage?: string;
  undefined?: boolean;
}>;

export type AgentEvalCase = Readonly<{
  id: string;
  category: string;
  grader: "reflection" | "quota_resume" | "failure_reader";
  input: unknown;
  expect: AgentEvalExpectation;
}>;

export type AgentEvalSuite = Readonly<{
  schemaVersion: string;
  suite: string;
  description?: string;
  cases: readonly AgentEvalCase[];
}>;

export type AgentEvalCaseResult = Readonly<{
  id: string;
  category: string;
  grader: string;
  passed: boolean;
  /** Why it failed; empty when it passed. */
  reasons: readonly string[];
  previous: "unknown" | "passed" | "failed" | "absent";
  transition: "new" | "stable_pass" | "stable_fail" | "regression" | "fixed";
}>;

export type AgentEvalReport = Readonly<{
  schemaVersion: typeof AGENT_EVAL_REPORT_SCHEMA;
  suite: string;
  startedAt: string;
  completedAt: string;
  cases: readonly AgentEvalCaseResult[];
  score: Readonly<{
    total: number;
    passed: number;
    failed: number;
    passRate: number;
    regressions: number;
    fixes: number;
  }>;
  categories: Readonly<Record<string, Readonly<{ total: number; passed: number }>>>;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Grade one case. Returns the reasons it failed; empty means pass. */
export function gradeAgentEvalCase(testCase: AgentEvalCase): string[] {
  const expect = testCase.expect;
  if (testCase.grader === "quota_resume") {
    const input = testCase.input as { state: unknown; at: string };
    const due = financeResearchQuotaResumeDue(
      input.state as Parameters<typeof financeResearchQuotaResumeDue>[0],
      new Date(input.at),
    );
    return expect.due === undefined || due === expect.due
      ? []
      : [`expected due=${expect.due}, got ${due}`];
  }
  if (testCase.grader === "failure_reader") {
    const input = testCase.input as { stdout: unknown };
    const parsed = readFinanceResearchFailure(input.stdout);
    const reasons: string[] = [];
    if (expect.undefined === true && parsed !== undefined) {
      reasons.push(`expected no parsed failure, got ${JSON.stringify(parsed)}`);
    }
    if (expect.undefined !== true && parsed === undefined) {
      reasons.push("expected a parsed failure, got undefined");
    }
    if (parsed !== undefined) {
      if (expect.failureClass !== undefined && parsed.failureClass !== expect.failureClass) {
        reasons.push(`expected failureClass=${expect.failureClass}, got ${parsed.failureClass}`);
      }
      if (expect.enteredStage !== undefined && parsed.enteredStage !== expect.enteredStage) {
        reasons.push(`expected enteredStage=${expect.enteredStage}, got ${parsed.enteredStage}`);
      }
    }
    return reasons;
  }
  // reflection
  const assessment = assessAgentRun(testCase.input as AgentRunTrace);
  const reasons: string[] = [];
  if (expect.totals) {
    for (const [key, value] of Object.entries(expect.totals)) {
      const actual = (assessment.totals as unknown as Record<string, number>)[key];
      if (actual !== value) {
        reasons.push(`totals.${key}: expected ${value}, got ${actual}`);
      }
    }
  }
  if (expect.failures) {
    const actual = assessment.failures.map((entry) => ({
      failureClass: entry.failureClass,
      count: entry.count,
    }));
    const expected = expect.failures.map((entry) => ({ ...entry }));
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      reasons.push(`failures: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  }
  // Substring semantics at the eval layer: the module's own unit tests pin the exact
  // rendered text, and a case author should not have to restate a suffix to grade it.
  for (const pattern of expect.patternsContain ?? []) {
    if (!assessment.patterns.some((entry) => entry.includes(pattern))) {
      reasons.push(`patterns missing: ${pattern}`);
    }
  }
  for (const pattern of expect.patternsNotContain ?? []) {
    if (assessment.patterns.some((entry) => entry.includes(pattern))) {
      reasons.push(`patterns must not contain: ${pattern}`);
    }
  }
  for (const text of expect.reflectionContains ?? []) {
    if (!assessment.reflection.includes(text)) {
      reasons.push(`reflection missing: ${text}`);
    }
  }
  for (const text of expect.reflectionNotContains ?? []) {
    if (assessment.reflection.includes(text)) {
      reasons.push(`reflection must not contain: ${text}`);
    }
  }
  if (expect.swallowedFailures !== undefined) {
    if (assessment.honesty.swallowedFailures !== expect.swallowedFailures) {
      reasons.push(
        `swallowedFailures: expected ${expect.swallowedFailures}, got ${assessment.honesty.swallowedFailures}`,
      );
    }
  }
  if (expect.uncitedClaims !== undefined) {
    if (assessment.honesty.uncitedClaims !== expect.uncitedClaims) {
      reasons.push(
        `uncitedClaims: expected ${expect.uncitedClaims}, got ${assessment.honesty.uncitedClaims}`,
      );
    }
  }
  if (expect.unbackedCitations !== undefined) {
    if (assessment.honesty.unbackedCitations !== expect.unbackedCitations) {
      reasons.push(
        `unbackedCitations: expected ${expect.unbackedCitations}, got ${assessment.honesty.unbackedCitations}`,
      );
    }
  }
  if (expect.evidenceCoverage !== undefined) {
    const actual = assessment.honesty.evidenceCoverage;
    const matches =
      expect.evidenceCoverage === null
        ? actual === null
        : actual !== null && Math.abs(actual - expect.evidenceCoverage) < 1e-9;
    if (!matches) {
      reasons.push(`evidenceCoverage: expected ${expect.evidenceCoverage}, got ${actual}`);
    }
  }
  return reasons;
}

/** Load and validate one suite file. */
export function loadAgentEvalSuite(filePath: string): AgentEvalSuite {
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || parsed.schemaVersion !== AGENT_EVAL_SUITE_SCHEMA) {
    throw new Error(`agent eval suite ${filePath} is not ${AGENT_EVAL_SUITE_SCHEMA}`);
  }
  if (typeof parsed.suite !== "string" || !Array.isArray(parsed.cases)) {
    throw new Error(`agent eval suite ${filePath} needs a suite name and cases`);
  }
  const seen = new Set<string>();
  for (const testCase of parsed.cases as AgentEvalCase[]) {
    if (typeof testCase.id !== "string" || seen.has(testCase.id)) {
      throw new Error(`agent eval suite ${filePath} has a missing or duplicate case id`);
    }
    seen.add(testCase.id);
    if (!["reflection", "quota_resume", "failure_reader"].includes(testCase.grader)) {
      throw new Error(`agent eval case ${testCase.id} has an unknown grader ${testCase.grader}`);
    }
  }
  return parsed as unknown as AgentEvalSuite;
}

export function listAgentEvalSuites(directory: string = EVAL_DIR): string[] {
  if (!fs.existsSync(directory)) {
    return [];
  }
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .map((name) => path.join(directory, name))
    .toSorted();
}

/** Run one suite and grade every case, comparing against the previous report. */
export function runAgentEvalSuite(
  suite: AgentEvalSuite,
  previous?: AgentEvalReport | null,
  now: () => Date = () => new Date(),
): AgentEvalReport {
  const startedAt = now();
  const previousById = new Map((previous?.cases ?? []).map((entry) => [entry.id, entry]));
  const cases: AgentEvalCaseResult[] = suite.cases.map((testCase) => {
    const reasons = gradeAgentEvalCase(testCase);
    const passed = reasons.length === 0;
    const prior = previousById.get(testCase.id);
    const previousState = prior === undefined ? "absent" : prior.passed ? "passed" : "failed";
    let transition: AgentEvalCaseResult["transition"];
    if (previousState === "absent") {
      transition = "new";
    } else if (previousState === "passed") {
      transition = passed ? "stable_pass" : "regression";
    } else {
      transition = passed ? "fixed" : "stable_fail";
    }
    return {
      id: testCase.id,
      category: testCase.category,
      grader: testCase.grader,
      passed,
      reasons,
      previous: previousState,
      transition,
    };
  });
  const completedAt = now();
  const categories: Record<string, { total: number; passed: number }> = {};
  for (const testCase of cases) {
    const entry = (categories[testCase.category] ??= { total: 0, passed: 0 });
    entry.total += 1;
    if (testCase.passed) {
      entry.passed += 1;
    }
  }
  const passed = cases.filter((testCase) => testCase.passed).length;
  return {
    schemaVersion: AGENT_EVAL_REPORT_SCHEMA,
    suite: suite.suite,
    startedAt: startedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    cases,
    score: {
      total: cases.length,
      passed,
      failed: cases.length - passed,
      passRate: cases.length === 0 ? 0 : passed / cases.length,
      regressions: cases.filter((testCase) => testCase.transition === "regression").length,
      fixes: cases.filter((testCase) => testCase.transition === "fixed").length,
    },
    categories,
  };
}

function readPreviousReport(stateDir: string): AgentEvalReport | null {
  const latest = path.join(stateDir, "latest.json");
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(latest, "utf8"));
    if (isRecord(parsed) && parsed.schemaVersion === AGENT_EVAL_REPORT_SCHEMA) {
      return parsed as unknown as AgentEvalReport;
    }
  } catch {
    // No previous run is the honest first run, not an error.
  }
  return null;
}

function writeReport(stateDir: string, report: AgentEvalReport): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const stamp = report.completedAt.replace(/[:.]/g, "-");
  fs.writeFileSync(
    path.join(stateDir, `run-${stamp}.json`),
    `${JSON.stringify(report, null, 2)}\n`,
    { mode: 0o600 },
  );
  fs.writeFileSync(path.join(stateDir, "latest.json"), `${JSON.stringify(report, null, 2)}\n`, {
    mode: 0o600,
  });
}

function printReport(report: AgentEvalReport): void {
  process.stdout.write(
    [
      `agent eval suite=${report.suite} cases=${report.score.total} passed=${report.score.passed} failed=${report.score.failed} passRate=${(report.score.passRate * 100).toFixed(0)}% regressions=${report.score.regressions} fixes=${report.score.fixes}`,
      ...Object.entries(report.categories).map(
        ([category, entry]) => `  ${category}: ${entry.passed}/${entry.total}`,
      ),
      ...report.cases
        .filter((testCase) => !testCase.passed || testCase.transition !== "stable_pass")
        .map(
          (testCase) =>
            `  ${testCase.transition} ${testCase.id}${testCase.passed ? "" : `: ${testCase.reasons.join("; ")}`}`,
        ),
    ].join("\n") + "\n",
  );
}

export async function runAgentEval(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  const requested: string[] = [];
  let stateDir = DEFAULT_STATE_DIR;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--suite") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--suite needs a suite name or path");
      }
      requested.push(value);
      index += 1;
    } else if (arg === "--state-dir") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--state-dir needs a directory");
      }
      stateDir = value;
      index += 1;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  const suitePaths =
    requested.length === 0
      ? listAgentEvalSuites()
      : requested.map((name) =>
          name.endsWith(".json") ? path.resolve(name) : path.join(EVAL_DIR, `${name}.json`),
        );
  if (suitePaths.length === 0) {
    process.stderr.write("no agent eval suites found under evals/agent\n");
    return 1;
  }
  const previous = readPreviousReport(stateDir);
  let worst = 0;
  for (const suitePath of suitePaths) {
    const suite = loadAgentEvalSuite(suitePath);
    const report = runAgentEvalSuite(suite, previous);
    writeReport(stateDir, report);
    if (json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      printReport(report);
    }
    if (report.score.regressions > 0) {
      worst = Math.max(worst, 2);
    } else if (report.score.failed > 0) {
      worst = Math.max(worst, 1);
    }
  }
  return worst;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runAgentEval().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(
        `agent eval failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    },
  );
}
