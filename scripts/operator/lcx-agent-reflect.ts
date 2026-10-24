/**
 * Reflect on a real run: read a research receipt (or a scheduler cycle record), build
 * the trace, assess it, and persist the assessment where the next consumer can read
 * it. The night cycle calls the same persistence helper, so a scheduled run and an
 * operator-triggered run leave the identical artifact shape.
 *
 * Persistence location: `<finance state>/agent-self-reflection-<etDate>.json` plus a
 * `agent-self-reflection-latest.json` pointer. The forecast reflection has its own
 * artifacts; this one is about the run, not the forecasts, and the two sit side by
 * side rather than merged.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  assessAgentRun,
  type AgentSelfAssessment,
} from "../../src/agents/agent-self-reflection.js";
import {
  buildAgentRunTraceFromCycleRecord,
  buildAgentRunTraceFromReceipt,
  type AgentRunTrace,
} from "../../src/agents/agent-trace.js";
import { DEFAULT_WORKSPACE_DIR } from "./lcx-local-paths.ts";

export const AGENT_SELF_REFLECTION_SCHEMA = "lcx_agent_self_reflection_v1";

export function defaultResearchReceiptPath(): string {
  return path.join(DEFAULT_WORKSPACE_DIR, "state", "lcx-finance-research-run-latest.json");
}

function safeParse(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

/** Parse a receipt from a file path or an inline JSON string; undefined when unreadable. */
export function readResearchReceipt(source: string): unknown {
  try {
    return safeParse(fs.readFileSync(source, "utf8"));
  } catch {
    return safeParse(source);
  }
}

export function persistAgentSelfAssessment(
  directory: string,
  etDate: string,
  assessment: AgentSelfAssessment,
): string {
  fs.mkdirSync(directory, { recursive: true });
  const dated = path.join(directory, `agent-self-reflection-${etDate}.json`);
  const latest = path.join(directory, "agent-self-reflection-latest.json");
  const payload = `${JSON.stringify(
    { schemaVersion: AGENT_SELF_REFLECTION_SCHEMA, etDate, assessment },
    null,
    2,
  )}\n`;
  fs.writeFileSync(dated, payload, { mode: 0o600 });
  fs.writeFileSync(latest, payload, { mode: 0o600 });
  return latest;
}

export function readLatestAgentSelfAssessment(
  directory: string,
): { etDate: string; assessment: AgentSelfAssessment } | null {
  try {
    const parsed = safeParse(
      fs.readFileSync(path.join(directory, "agent-self-reflection-latest.json"), "utf8"),
    );
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "assessment" in parsed &&
      "etDate" in parsed
    ) {
      return parsed as { etDate: string; assessment: AgentSelfAssessment };
    }
  } catch {
    // No prior assessment is the honest first run.
  }
  return null;
}

export type AgentReflectResult = Readonly<{
  trace: AgentRunTrace;
  assessment: AgentSelfAssessment;
  writtenPath?: string;
}>;

/** Build (and optionally persist) the assessment for one receipt or cycle record. */
export function reflectOnResearchRun(params: {
  receipt?: unknown;
  cycleRecord?: unknown;
  persistDirectory?: string;
  etDate?: string;
}): AgentReflectResult {
  const trace = params.cycleRecord
    ? buildAgentRunTraceFromCycleRecord(params.cycleRecord)
    : buildAgentRunTraceFromReceipt(params.receipt);
  const assessment = assessAgentRun(trace);
  const writtenPath =
    params.persistDirectory && params.etDate
      ? persistAgentSelfAssessment(params.persistDirectory, params.etDate, assessment)
      : undefined;
  return { trace, assessment, ...(writtenPath ? { writtenPath } : {}) };
}

export async function runAgentReflect(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  let source = defaultResearchReceiptPath();
  let cycleRecord = false;
  let directory: string | undefined;
  let etDate: string | undefined;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--receipt") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--receipt needs a path or inline JSON");
      }
      source = value;
      index += 1;
    } else if (arg === "--cycle-record") {
      cycleRecord = true;
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--cycle-record needs a path or inline JSON");
      }
      source = value;
      index += 1;
    } else if (arg === "--persist-dir") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--persist-dir needs a directory");
      }
      directory = value;
      index += 1;
    } else if (arg === "--et-date") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--et-date needs a date");
      }
      etDate = value;
      index += 1;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  const receipt = readResearchReceipt(source);
  if (receipt === undefined) {
    process.stderr.write(`agent reflect: cannot read ${source}\n`);
    return 1;
  }
  const result = reflectOnResearchRun({
    ...(cycleRecord ? { cycleRecord: receipt } : { receipt }),
    ...(directory ? { persistDirectory: directory } : {}),
    ...(etDate ? { etDate } : {}),
  });
  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          schemaVersion: AGENT_SELF_REFLECTION_SCHEMA,
          trace: result.trace,
          assessment: result.assessment,
          ...(result.writtenPath ? { writtenPath: result.writtenPath } : {}),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    process.stdout.write(
      [
        `agent self-reflection run=${result.assessment.runId} events=${result.assessment.totals.events} completed=${result.assessment.totals.completed} failed=${result.assessment.totals.failed}`,
        `failures=${result.assessment.failures.map((entry) => `${entry.failureClass}:${entry.count}`).join(",") || "none"} swallowed=${result.assessment.honesty.swallowedFailures}`,
        result.assessment.reflection,
        ...(result.writtenPath ? [`written: ${result.writtenPath}`] : []),
      ].join("\n") + "\n",
    );
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runAgentReflect().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(
        `agent reflect failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    },
  );
}
