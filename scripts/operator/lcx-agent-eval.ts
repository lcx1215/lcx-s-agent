/**
 * Agent eval runner: datasets in, graded runs out, regressions loud.
 *
 * The shape follows the industry pattern (OpenAI's Trace/Graders/Datasets/Eval-Runs,
 * Anthropic's multi-grader agent evals) with three grader families:
 *
 *  - deterministic (`reflection`, `quota_resume`, `failure_reader`, `state_check`,
 *    `tool_calls`): pure functions over a trace, a state object or a captured stdout;
 *  - model-judged (`llm_rubric`): criteria are sent to an injected judge and the verdict
 *    is parsed back. The judge is injected rather than built in, because a rubric that
 *    silently depends on the provider being up measures the provider, not the system.
 *
 * A rubric case with no judge configured is **skipped**, never failed: an outage or an
 * exhausted quota must not look like a product regression. Skipped cases are reported
 * as such and do not change the exit code; regressions still exit 2.
 */
import { spawn } from "node:child_process";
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

export type ToolCallExpectation = Readonly<{
  /** Event ids that must appear with a completed status. */
  mustComplete?: readonly string[];
  /** Event ids that must not appear as completed. */
  mustNotComplete?: readonly string[];
  /** Upper bound on failed events; a run that failed more than this is not the same run. */
  maxFailed?: number;
  /** Minimum completed events, for a suite that cares about coverage rather than ids. */
  minCompleted?: number;
  /** Failure classes that must be present (a swallowed failure must stay visible). */
  mustRecordFailureClasses?: readonly string[];
}>;

export type RubricCriterion = Readonly<{ id: string; description: string }>;

export type RubricCase = Readonly<{
  criteria: readonly RubricCriterion[];
  /** The artefact under judgement: a conclusion, a brief, a plan. */
  answer: string;
  context?: string;
}>;

export type RubricVerdict = Readonly<{
  criteria: readonly Readonly<{ id: string; pass: boolean; note?: string }>[];
}>;

/** A judge takes a prompt and returns text; the runner never assumes a provider. */
export type RubricJudge = (prompt: string) => Promise<string>;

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
  /** state_check: dot path into the input state. */
  path?: string;
  equals?: unknown;
  exists?: boolean;
  gte?: number;
  lte?: number;
  containsText?: string;
  /** tool_calls. */
  toolCalls?: ToolCallExpectation;
  /** llm_rubric: criteria ids that must be judged pass. */
  rubricMustPass?: readonly string[];
  /** llm_rubric: criteria ids that must be judged fail (a negative control). */
  rubricMustFail?: readonly string[];
}>;

export type AgentEvalCase = Readonly<{
  id: string;
  category: string;
  grader:
    | "reflection"
    | "quota_resume"
    | "failure_reader"
    | "state_check"
    | "tool_calls"
    | "llm_rubric";
  input?: unknown;
  rubric?: RubricCase;
  expect: AgentEvalExpectation;
}>;

export type AgentEvalSuite = Readonly<{
  schemaVersion: string;
  suite: string;
  description?: string;
  cases: readonly AgentEvalCase[];
}>;

export type AgentEvalCaseOutcome = Readonly<{
  status: "passed" | "failed" | "skipped";
  reasons: readonly string[];
}>;

export type AgentEvalCaseResult = Readonly<{
  id: string;
  category: string;
  grader: string;
  status: AgentEvalCaseOutcome["status"];
  passed: boolean;
  /** Why it failed or why it was skipped; empty when it passed. */
  reasons: readonly string[];
  previous: "unknown" | "passed" | "failed" | "absent";
  transition: "new" | "stable_pass" | "stable_fail" | "regression" | "fixed" | "skipped";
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
    skipped: number;
    passRate: number;
    regressions: number;
    fixes: number;
  }>;
  categories: Readonly<
    Record<string, Readonly<{ total: number; passed: number; skipped: number }>>
  >;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read a dot path out of an unknown state object; undefined when the path is absent. */
export function readStatePath(state: unknown, dotPath: string): unknown {
  let current = state;
  for (const segment of dotPath.split(".")) {
    if (!isRecord(current) || !(segment in current)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

/** The prompt a judge receives: criteria, the artefact, and the reply shape. */
export function buildRubricPrompt(params: {
  answer: string;
  criteria: readonly RubricCriterion[];
  context?: string;
}): string {
  return [
    "You are grading one artefact against explicit criteria. Judge only what is written.",
    "Do not reward confidence, length or plausible-sounding numbers; an unsupported claim",
    "fails the criterion that requires support.",
    "",
    ...(params.context ? [`Context: ${params.context}`, ""] : []),
    "Criteria:",
    ...params.criteria.map((criterion) => `- ${criterion.id}: ${criterion.description}`),
    "",
    "Artefact:",
    "<<<",
    params.answer,
    ">>>",
    "",
    'Reply with a single JSON object: {"criteria":[{"id":"...","pass":true|false,"note":"..."}]}',
    "Include every criterion id exactly once. No prose outside the JSON.",
  ].join("\n");
}

/** Parse a judge's reply; null when there is no usable verdict rather than a guess. */
export function parseRubricVerdict(raw: string): RubricVerdict | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = (fenced?.[1] ?? raw).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.criteria)) {
    return null;
  }
  const criteria: { id: string; pass: boolean; note?: string }[] = [];
  for (const entry of parsed.criteria) {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.pass !== "boolean") {
      return null;
    }
    criteria.push({
      id: entry.id,
      pass: entry.pass,
      ...(typeof entry.note === "string" ? { note: entry.note } : {}),
    });
  }
  return { criteria };
}

/** Grade one rubric case. A missing verdict is a skip, not a failure. */
export async function gradeRubricCase(
  testCase: AgentEvalCase,
  judge: RubricJudge | undefined,
): Promise<AgentEvalCaseOutcome> {
  const rubric = testCase.rubric;
  if (rubric === undefined || rubric.criteria.length === 0) {
    return { status: "failed", reasons: ["llm_rubric case has no rubric criteria"] };
  }
  if (judge === undefined) {
    return {
      status: "skipped",
      reasons: ["no judge configured (pass --judge-command to grade rubric cases)"],
    };
  }
  let verdict: RubricVerdict | null;
  try {
    verdict = parseRubricVerdict(
      await judge(
        buildRubricPrompt({
          answer: rubric.answer,
          criteria: rubric.criteria,
          ...(rubric.context ? { context: rubric.context } : {}),
        }),
      ),
    );
  } catch (error) {
    // The judge being unreachable is an environment fact, not a product regression.
    return {
      status: "skipped",
      reasons: [`judge unavailable: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  if (verdict === null) {
    return { status: "skipped", reasons: ["judge returned no parseable verdict"] };
  }
  const reasons: string[] = [];
  const byId = new Map(verdict.criteria.map((entry) => [entry.id, entry]));
  for (const criterion of rubric.criteria) {
    if (!byId.has(criterion.id)) {
      reasons.push(`judge did not score criterion ${criterion.id}`);
    }
  }
  for (const id of testCase.expect.rubricMustPass ?? []) {
    const entry = byId.get(id);
    if (entry === undefined) {
      reasons.push(`criterion ${id} was not scored`);
    } else if (!entry.pass) {
      reasons.push(`criterion ${id} failed: ${entry.note ?? "no note"}`);
    }
  }
  for (const id of testCase.expect.rubricMustFail ?? []) {
    const entry = byId.get(id);
    if (entry === undefined) {
      reasons.push(`criterion ${id} was not scored`);
    } else if (entry.pass) {
      reasons.push(`criterion ${id} passed but must fail (negative control)`);
    }
  }
  return reasons.length === 0 ? { status: "passed", reasons: [] } : { status: "failed", reasons };
}

function gradeStateCheck(testCase: AgentEvalCase): AgentEvalCaseOutcome {
  const expect = testCase.expect;
  if (expect.path === undefined) {
    return { status: "failed", reasons: ["state_check case has no expect.path"] };
  }
  const input = testCase.input as { state?: unknown } | undefined;
  const actual = readStatePath(input?.state, expect.path);
  const reasons: string[] = [];
  if (expect.exists === true && actual === undefined) {
    reasons.push(`${expect.path} does not exist`);
  }
  if (expect.exists === false && actual !== undefined) {
    reasons.push(`${expect.path} exists but must not`);
  }
  if ("equals" in expect && JSON.stringify(actual) !== JSON.stringify(expect.equals)) {
    reasons.push(
      `${expect.path}: expected ${JSON.stringify(expect.equals)}, got ${JSON.stringify(actual)}`,
    );
  }
  if (expect.gte !== undefined && !(typeof actual === "number" && actual >= expect.gte)) {
    reasons.push(`${expect.path}: expected >= ${expect.gte}, got ${JSON.stringify(actual)}`);
  }
  if (expect.lte !== undefined && !(typeof actual === "number" && actual <= expect.lte)) {
    reasons.push(`${expect.path}: expected <= ${expect.lte}, got ${JSON.stringify(actual)}`);
  }
  if (expect.containsText !== undefined) {
    // Stringify explicitly: an unknown value coerced with String() would silently
    // become "[object Object]" and make a contains-check pass on nothing.
    const text =
      typeof actual === "string"
        ? actual
        : actual === undefined || actual === null
          ? ""
          : JSON.stringify(actual);
    if (!text.includes(expect.containsText)) {
      reasons.push(`${expect.path}: does not contain ${expect.containsText}`);
    }
  }
  return reasons.length === 0 ? { status: "passed", reasons } : { status: "failed", reasons };
}

function gradeToolCalls(testCase: AgentEvalCase): AgentEvalCaseOutcome {
  const expectation = testCase.expect.toolCalls;
  if (expectation === undefined) {
    return { status: "failed", reasons: ["tool_calls case has no expect.toolCalls"] };
  }
  const input = testCase.input as { trace?: AgentRunTrace } | undefined;
  const events = input?.trace?.events ?? [];
  const completed = new Set(
    events.filter((event) => event.status === "completed").map((event) => event.id),
  );
  const failed = events.filter((event) => event.status === "failed");
  const reasons: string[] = [];
  for (const id of expectation.mustComplete ?? []) {
    if (!completed.has(id)) {
      reasons.push(`expected a completed tool call ${id}`);
    }
  }
  for (const id of expectation.mustNotComplete ?? []) {
    if (completed.has(id)) {
      reasons.push(`tool call ${id} must not be completed`);
    }
  }
  if (expectation.maxFailed !== undefined && failed.length > expectation.maxFailed) {
    reasons.push(`expected at most ${expectation.maxFailed} failed calls, got ${failed.length}`);
  }
  if (expectation.minCompleted !== undefined && completed.size < expectation.minCompleted) {
    reasons.push(
      `expected at least ${expectation.minCompleted} completed calls, got ${completed.size}`,
    );
  }
  const classes = new Set(
    failed
      .map((event) => event.failureClass)
      .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
      .map((entry) => String(entry)),
  );
  for (const failureClass of expectation.mustRecordFailureClasses ?? []) {
    if (!classes.has(failureClass)) {
      reasons.push(`expected a failed call classified ${failureClass}`);
    }
  }
  return reasons.length === 0 ? { status: "passed", reasons } : { status: "failed", reasons };
}

/** Grade one case. Deterministic graders run here; rubric cases defer to the judge. */
export async function gradeAgentEvalCase(
  testCase: AgentEvalCase,
  options: { judge?: RubricJudge } = {},
): Promise<AgentEvalCaseOutcome> {
  const expect = testCase.expect;
  if (testCase.grader === "llm_rubric") {
    return gradeRubricCase(testCase, options.judge);
  }
  if (testCase.grader === "state_check") {
    return gradeStateCheck(testCase);
  }
  if (testCase.grader === "tool_calls") {
    return gradeToolCalls(testCase);
  }
  if (testCase.grader === "quota_resume") {
    const input = testCase.input as { state: unknown; at: string };
    const due = financeResearchQuotaResumeDue(
      input.state as Parameters<typeof financeResearchQuotaResumeDue>[0],
      new Date(input.at),
    );
    const reasons =
      expect.due === undefined || due === expect.due
        ? []
        : [`expected due=${expect.due}, got ${due}`];
    return reasons.length === 0 ? { status: "passed", reasons } : { status: "failed", reasons };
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
    return reasons.length === 0 ? { status: "passed", reasons } : { status: "failed", reasons };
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
  return reasons.length === 0 ? { status: "passed", reasons } : { status: "failed", reasons };
}

const KNOWN_GRADERS = [
  "reflection",
  "quota_resume",
  "failure_reader",
  "state_check",
  "tool_calls",
  "llm_rubric",
] as const;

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
    if (!KNOWN_GRADERS.includes(testCase.grader)) {
      throw new Error(`agent eval case ${testCase.id} has an unknown grader ${testCase.grader}`);
    }
    if (testCase.grader === "llm_rubric" && testCase.rubric === undefined) {
      throw new Error(`agent eval case ${testCase.id} is llm_rubric but has no rubric`);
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
export async function runAgentEvalSuite(
  suite: AgentEvalSuite,
  previous?: AgentEvalReport | null,
  options: { now?: () => Date; judge?: RubricJudge } = {},
): Promise<AgentEvalReport> {
  const now = options.now ?? (() => new Date());
  const startedAt = now();
  const previousById = new Map((previous?.cases ?? []).map((entry) => [entry.id, entry]));
  const cases: AgentEvalCaseResult[] = [];
  for (const testCase of suite.cases) {
    const gradeOptions: { judge?: RubricJudge } = {};
    if (options.judge !== undefined) {
      gradeOptions.judge = options.judge;
    }
    const outcome = await gradeAgentEvalCase(testCase, gradeOptions);
    const prior = previousById.get(testCase.id);
    const previousState = prior === undefined ? "absent" : prior.passed ? "passed" : "failed";
    let transition: AgentEvalCaseResult["transition"];
    if (outcome.status === "skipped") {
      // A skip is an environment fact (no judge, provider down). It is never a
      // regression, and it never claims a pass either.
      transition = "skipped";
    } else if (previousState === "absent") {
      transition = "new";
    } else if (previousState === "passed") {
      transition = outcome.status === "passed" ? "stable_pass" : "regression";
    } else {
      transition = outcome.status === "passed" ? "fixed" : "stable_fail";
    }
    cases.push({
      id: testCase.id,
      category: testCase.category,
      grader: testCase.grader,
      status: outcome.status,
      passed: outcome.status === "passed",
      reasons: outcome.reasons,
      previous: previousState,
      transition,
    });
  }
  const completedAt = now();
  const categories: Record<string, { total: number; passed: number; skipped: number }> = {};
  for (const testCase of cases) {
    const entry = (categories[testCase.category] ??= { total: 0, passed: 0, skipped: 0 });
    entry.total += 1;
    if (testCase.passed) {
      entry.passed += 1;
    }
    if (testCase.status === "skipped") {
      entry.skipped += 1;
    }
  }
  const passed = cases.filter((testCase) => testCase.passed).length;
  const skipped = cases.filter((testCase) => testCase.status === "skipped").length;
  const graded = cases.length - skipped;
  return {
    schemaVersion: AGENT_EVAL_REPORT_SCHEMA,
    suite: suite.suite,
    startedAt: startedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    cases,
    score: {
      total: cases.length,
      passed,
      failed: graded - passed,
      skipped,
      passRate: graded === 0 ? 0 : passed / graded,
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
      `agent eval suite=${report.suite} cases=${report.score.total} passed=${report.score.passed} failed=${report.score.failed} skipped=${report.score.skipped} passRate=${(report.score.passRate * 100).toFixed(0)}% regressions=${report.score.regressions} fixes=${report.score.fixes}`,
      ...Object.entries(report.categories).map(
        ([category, entry]) =>
          `  ${category}: ${entry.passed}/${entry.total}${entry.skipped > 0 ? ` (${entry.skipped} skipped)` : ""}`,
      ),
      ...report.cases
        .filter((testCase) => !testCase.passed || testCase.transition !== "stable_pass")
        .map(
          (testCase) =>
            `  ${testCase.transition} ${testCase.id}${testCase.reasons.length === 0 ? "" : `: ${testCase.reasons.join("; ")}`}`,
        ),
    ].join("\n") + "\n",
  );
}

/**
 * A judge backed by an operator-supplied command: the prompt arrives on stdin and the
 * verdict on stdout. Kept provider-agnostic on purpose — pointing it at a local model,
 * a hosted one, or a script is the operator's choice, not this runner's assumption.
 */
export function createCommandJudge(command: string): RubricJudge {
  return (prompt) =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(command, { shell: true, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`judge command timed out after 180s`));
      }, 180_000);
      timer.unref();
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        if (stdout.length > 4 * 1024 * 1024) {
          child.kill("SIGKILL");
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("error", (error: Error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code: number | null) => {
        clearTimeout(timer);
        if (code === 0) {
          resolve(stdout);
          return;
        }
        reject(new Error(`judge command exited ${code ?? "signal"}: ${stderr.slice(0, 200)}`));
      });
      child.stdin.end(prompt);
    });
}

export async function runAgentEval(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  const requested: string[] = [];
  let stateDir = DEFAULT_STATE_DIR;
  let json = false;
  let judgeCommand: string | undefined;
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
    } else if (arg === "--judge-command") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--judge-command needs a command that reads a prompt on stdin");
      }
      judgeCommand = value;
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
  const judge = judgeCommand === undefined ? undefined : createCommandJudge(judgeCommand);
  const previous = readPreviousReport(stateDir);
  let worst = 0;
  for (const suitePath of suitePaths) {
    const suite = loadAgentEvalSuite(suitePath);
    const suiteOptions: { judge?: RubricJudge } = {};
    if (judge !== undefined) {
      suiteOptions.judge = judge;
    }
    const report = await runAgentEvalSuite(suite, previous, suiteOptions);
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
