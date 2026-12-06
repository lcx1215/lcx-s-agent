/**
 * lcx-memory-sedimentation — deterministic replacement for the failing LLM-based
 * daily sedimentation cron job.
 *
 * Why: the scheduled agentTurn job has failed 16 consecutive times
 * ("No API key found for provider anthropic") while its parallel feed kept
 * reporting ok:true. The artifact it was supposed to write is now 24 days stale
 * and still claims `no_new_items` against a source that has moved on.
 *
 * This removes the LLM from the loop. Sedimentation is a mechanical read ->
 * compare watermark -> write -> advance operation; it does not need a model, and
 * a missing model must never be an excuse to report success.
 *
 * Honesty contract (from the original job prompt, now enforced in code):
 * - If reading the source fails, WRITE the reason and DO NOT advance watermark.
 * - `no_new_items` is only legal when both sources were read successfully and
 *   neither has a checkedAt newer than the watermark.
 * - Every run writes its own receipt so a false green is detectable later.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-memory-sedimentation.ts --json [--write]
 */
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Resolved per call: OPENCLAW_HOME is the isolation knob for tests and runs.
function homeDir(): string {
  return process.env.OPENCLAW_HOME ?? path.join(process.env.HOME ?? "", ".openclaw");
}
function wsDir(): string {
  return path.join(homeDir(), "workspace");
}
function watermarkPath(): string {
  return path.join(wsDir(), "state", "lcx-memory-sedimentation.json");
}
function latestPath(): string {
  return path.join(wsDir(), "state", "lcx-memory-sedimentation-latest.md");
}
function sourcePath(): string {
  return path.join(wsDir(), "state", "lcx-local-operator-latest.json");
}
function loopPath(): string {
  return path.join(wsDir(), "logs", "lcx-local-operator-loop.jsonl");
}
function receiptPath(): string {
  return path.join(homeDir(), "logs", "lcx-memory-sedimentation-deterministic.jsonl");
}

type Verdict = "sedimented" | "no_new_items" | "read_failed" | "invalid_source";

type Result = {
  schemaVersion: "lcx_sedimentation_deterministic_v1";
  at: string;
  verdict: Verdict;
  watermarkBefore: number;
  watermarkAfter: number;
  sourceCheckedAt: string | null;
  loopCheckedAt: string | null;
  reason: string;
  errors: string[];
  boundary: "local_deterministic_sedimentation_only";
  modelUsed: false;
};

function checkedAtFrom(value: unknown): string | null {
  if (
    value &&
    typeof value === "object" &&
    typeof (value as { checkedAt?: unknown }).checkedAt === "string"
  ) {
    return (value as { checkedAt: string }).checkedAt;
  }
  return null;
}

function shortFacts(source: Record<string, unknown>): string[] {
  const lines: string[] = [];
  for (const key of ["lane", "source", "mode", "status", "boundary", "ok"] as const) {
    if (source[key] !== undefined) {
      lines.push(`- ${key}: ${JSON.stringify(source[key])}`);
    }
  }
  for (const key of [
    "commands",
    "cleanup",
    "doctor",
    "git",
    "training",
    "mindModel",
    "flowGraph",
  ] as const) {
    const value = source[key];
    if (value === undefined) {
      continue;
    }
    const summary =
      value && typeof value === "object"
        ? `keys=${Object.keys(value as Record<string, unknown>)
            .slice(0, 8)
            .join(",")}`
        : JSON.stringify(value);
    lines.push(`- ${key}: ${summary}`);
  }
  return lines;
}

export async function runSedimentation(write = false): Promise<Result> {
  const at = new Date().toISOString();
  const errors: string[] = [];
  let watermarkBefore = 0;
  let sourceCheckedAt: string | null = null;
  let loopCheckedAt: string | null = null;

  try {
    const raw = await fs.readFile(watermarkPath(), "utf8");
    const parsed = JSON.parse(raw) as { watermarkMs?: number };
    watermarkBefore = Number.isFinite(parsed.watermarkMs) ? Number(parsed.watermarkMs) : 0;
  } catch {
    // Absent watermark is treated as zero, per the original job prompt.
  }

  let source: Record<string, unknown> | null = null;
  try {
    source = JSON.parse(await fs.readFile(sourcePath(), "utf8")) as Record<string, unknown>;
    sourceCheckedAt = checkedAtFrom(source);
  } catch (error) {
    errors.push(`source read failed: ${String(error)}`);
  }

  try {
    const text = await fs.readFile(loopPath(), "utf8");
    const lines = text.trim().split("\n").filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i] ?? "{}") as unknown;
        const found = checkedAtFrom(parsed);
        if (found) {
          loopCheckedAt = found;
          break;
        }
      } catch {
        // Skip corrupt lines and keep walking backwards.
      }
    }
  } catch (error) {
    errors.push(`loop read failed: ${String(error)}`);
  }

  const base: Result = {
    schemaVersion: "lcx_sedimentation_deterministic_v1",
    at,
    verdict: "read_failed",
    watermarkBefore,
    watermarkAfter: watermarkBefore,
    sourceCheckedAt,
    loopCheckedAt,
    reason: "",
    errors,
    boundary: "local_deterministic_sedimentation_only",
    modelUsed: false,
  };

  // Honesty contract: a failed read must never be written as no_new_items.
  if (errors.length > 0) {
    base.reason = "source read failed; watermark unchanged";
    if (write) {
      await writeArtifact(
        [
          "# LCX Memory Sedimentation — READ FAILED",
          "",
          `- 运行时间：${at}`,
          `- 失败原因：${errors.join(" | ")}`,
          "- watermark 未推进（读取失败不得推进 watermark）",
        ].join("\n"),
      );
      await appendReceipt(base);
    }
    return base;
  }

  const validTimes = [sourceCheckedAt, loopCheckedAt]
    .filter((t): t is string => typeof t === "string")
    .map((t) => Date.parse(t))
    .filter((n) => Number.isFinite(n));
  if (validTimes.length === 0) {
    base.verdict = "invalid_source";
    base.reason = "neither source has a parseable checkedAt";
    if (write) {
      await writeArtifact(
        [
          "# LCX Memory Sedimentation — INVALID SOURCE",
          "",
          `- 运行时间：${at}`,
          `- source.checkedAt=${sourceCheckedAt ?? "missing"}`,
          `- loop.checkedAt=${loopCheckedAt ?? "missing"}`,
          "- watermark 未推进",
        ].join("\n"),
      );
      await appendReceipt(base);
    }
    return base;
  }

  const newest = Math.max(...validTimes);
  if (newest <= watermarkBefore) {
    base.verdict = "no_new_items";
    base.reason = `newest source checkedAt ${new Date(newest).toISOString()} <= watermark ${new Date(watermarkBefore).toISOString()}`;
    if (write) {
      await writeArtifact(
        [
          "# LCX Memory Sedimentation — no_new_items",
          "",
          `- 运行时间：${at}`,
          `- watermarkMs：${watermarkBefore}`,
          `- source.checkedAt：${sourceCheckedAt ?? "missing"}`,
          `- loop.checkedAt：${loopCheckedAt ?? "missing"}`,
          "- 两条来源均读取成功，且无晚于 watermark 的条目",
        ].join("\n"),
      );
      await appendReceipt(base);
    }
    return base;
  }

  const facts = shortFacts(source ?? {});
  const body = [
    `# LCX Memory Sedimentation — ${at.slice(0, 10)}`,
    "",
    "## 本时段要点",
    "",
    ...facts,
    "",
    `- source.checkedAt：${sourceCheckedAt ?? "missing"}`,
    `- loop.checkedAt：${loopCheckedAt ?? "missing"}`,
    `- 原 watermarkMs：${watermarkBefore}`,
    `- 新 watermarkMs：${newest}`,
    "",
    "由确定性沉淀器生成（无模型参与）；读取失败一律写明原因且不推进 watermark。",
  ].join("\n");

  base.verdict = "sedimented";
  base.watermarkAfter = newest;
  base.reason = `sedimented source up to ${new Date(newest).toISOString()}`;
  if (write) {
    await writeArtifact(body);
    await fs.mkdir(path.dirname(watermarkPath()), { recursive: true });
    await fs.writeFile(
      watermarkPath(),
      `${JSON.stringify({ watermarkMs: newest, updatedAt: at, producer: "deterministic" }, null, 2)}\n`,
      "utf8",
    );
    await appendReceipt(base);
  }
  return base;
}

async function writeArtifact(body: string): Promise<void> {
  await fs.mkdir(path.dirname(latestPath()), { recursive: true });
  await fs.writeFile(latestPath(), `${body}\n`, "utf8");
}

async function appendReceipt(result: Result): Promise<void> {
  await fs.mkdir(path.dirname(receiptPath()), { recursive: true });
  await fs.appendFile(receiptPath(), `${JSON.stringify(result)}\n`, "utf8");
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const result = await runSedimentation(args.has("--write"));
  process.stdout.write(
    args.has("--json")
      ? `${JSON.stringify(result, null, 2)}\n`
      : `${result.verdict}: ${result.reason}\n`,
  );
  if (result.verdict === "read_failed" || result.verdict === "invalid_source") {
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  await main();
}
