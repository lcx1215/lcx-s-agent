/**
 * lcx-zero-output-attribution — say WHY a cycle produced no trades.
 *
 * The failure this exists to kill: `daily-cycle-runs.jsonl` records
 * `status:"succeeded", ok:true` for runs that placed nothing. A cycle that
 * "succeeds" while producing zero output is a failure state, and a system that
 * cannot name the reason will silently "keep researching" forever.
 *
 * Every verdict below is derived from a specific field in the run record. No
 * inference from vibes: if the field is missing, the verdict says so instead of
 * guessing. That is the difference between an explanation and a story.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-zero-output-attribution.ts --json
 *   ... --limit 20 --write
 */
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");
const RUNS_PATH = path.join(REPO_ROOT, "state", "finance", "daily-cycle-runs.jsonl");
const LATEST_PATH = path.join(REPO_ROOT, "state", "finance", "zero-output-attribution-latest.json");

type RunExecution = {
  placementEnabled?: boolean | null;
  venue?: string | null;
  outcome?: string | null;
  reportedPlacements?: number | null;
  tradeIntentCount?: number | null;
  refusalCount?: number | null;
  tradeDecisionReview?: unknown;
};

type RunRecord = {
  runId?: string;
  firedAt?: string;
  completedAt?: string;
  etDate?: string;
  mode?: string;
  status?: string;
  ok?: boolean;
  exitCode?: number | null;
  cycleExitCode?: number | null;
  durationMs?: number;
  execution?: RunExecution | null;
  stdout?: string;
  stderr?: string;
};

export type Verdict =
  | "produced_output"
  | "market_closed"
  | "cycle_failed"
  | "placement_disabled"
  | "intents_refused"
  | "no_signal"
  | "no_execution_block"
  | "unknown_no_evidence";

export type Attribution = {
  runId: string | null;
  at: string | null;
  etDate: string | null;
  mode: string | null;
  status: string | null;
  verdict: Verdict;
  reason: string;
  /** The exact fields the verdict rests on. Empty means "we do not know". */
  evidence: Array<{ field: string; value: unknown }>;
  /** When refusals exist, why they happened and how many each cause accounts for. */
  refusals?: RefusalCluster[];
};

/** US market holidays we can check without a data feed (2026). */
const HOLIDAYS_2026 = new Set([
  "2026-01-01",
  "2026-01-19",
  "2026-02-16",
  "2026-04-03",
  "2026-05-25",
  "2026-06-19",
  "2026-07-03",
  "2026-09-07",
  "2026-11-26",
  "2026-12-25",
]);

export type RefusalCluster = {
  reason: string;
  count: number;
  samples: string[];
};

/**
 * Pull the refusal list out of a run's stdout and cluster it by cause.
 *
 * Why: a run can show `refusals: 40` and look like bad luck, when in fact one
 * failed order claimed the account and blocked the other 39. Clustering turns a
 * count into a cause with a size.
 */
export function clusterRefusals(stdout: string | undefined): RefusalCluster[] {
  const text = String(stdout ?? "");
  // The block may be pretty-printed (`"refusals": [`) or compact (`"refusals":[`).
  const markerMatch = /"refusals"\s*:\s*\[/.exec(text);
  if (!markerMatch) {
    return [];
  }
  const start = markerMatch.index;
  const open = text.indexOf("[", start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end === -1) {
    return [];
  }
  let entries: string[] = [];
  try {
    const parsed = JSON.parse(text.slice(open, end + 1)) as unknown;
    if (Array.isArray(parsed)) {
      entries = parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    return [];
  }

  const buckets = new Map<string, RefusalCluster>();
  for (const entry of entries) {
    const instrument = entry.includes(":") ? entry.slice(0, entry.indexOf(":")).trim() : "?";
    const rest = entry.includes(":") ? entry.slice(entry.indexOf(":") + 1).trim() : entry;
    const cause = rest.split(";")[0]?.trim() || "unspecified";
    const key = cause.replace(/\(cause=[^)]*\)/g, "").trim();
    const existing = buckets.get(key);
    if (existing) {
      existing.count += 1;
      if (existing.samples.length < 3 && !existing.samples.includes(instrument)) {
        existing.samples.push(instrument);
      }
    } else {
      buckets.set(key, { reason: key, count: 1, samples: [instrument] });
    }
  }
  return [...buckets.values()].toSorted((a, b) => b.count - a.count);
}

function isMarketClosed(etDate: string | null): boolean {
  if (!etDate) {
    return false;
  }
  const date = new Date(`${etDate}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) {
    return false;
  }
  const day = date.getUTCDay();
  if (day === 0 || day === 6) {
    return true;
  }
  return HOLIDAYS_2026.has(etDate);
}

function producedOutput(run: RunRecord): boolean {
  const exec = run.execution;
  if (!exec) {
    return false;
  }
  const placements = typeof exec.reportedPlacements === "number" ? exec.reportedPlacements : 0;
  const intents = typeof exec.tradeIntentCount === "number" ? exec.tradeIntentCount : 0;
  return placements > 0 || intents > 0;
}

/**
 * Decide the verdict from fields only. Order matters: a closed market makes
 * every downstream reason moot, and a failed cycle is not "no signal".
 */
export function attribute(run: RunRecord): Attribution {
  const exec = run.execution ?? {};
  const base = {
    runId: run.runId ?? null,
    at: run.completedAt ?? run.firedAt ?? null,
    etDate: run.etDate ?? null,
    mode: run.mode ?? null,
    status: run.status ?? null,
  };

  if (producedOutput(run)) {
    // Partial output still hides a story: 9 fills out of 49 intents means 40
    // refusals, and those refusals are usually one shared cause.
    const clusters = clusterRefusals(run.stdout);
    const refusalTotal = typeof exec.refusalCount === "number" ? exec.refusalCount : 0;
    const top = clusters[0];
    return {
      ...base,
      verdict: "produced_output",
      reason:
        `placements=${exec.reportedPlacements ?? 0} intents=${exec.tradeIntentCount ?? 0}` +
        (refusalTotal > 0
          ? ` with ${refusalTotal} refused${top ? ` — dominant cause "${top.reason}" (${top.count}, e.g. ${top.samples.join(", ")})` : ""}`
          : ""),
      evidence: [
        { field: "execution.reportedPlacements", value: exec.reportedPlacements ?? null },
        { field: "execution.tradeIntentCount", value: exec.tradeIntentCount ?? null },
        { field: "execution.refusalCount", value: exec.refusalCount ?? null },
      ],
      ...(clusters.length > 0 ? { refusals: clusters } : {}),
    };
  }

  if (run.ok === false || (typeof run.exitCode === "number" && run.exitCode !== 0)) {
    return {
      ...base,
      verdict: "cycle_failed",
      reason: "cycle did not complete successfully; nothing downstream can be judged",
      evidence: [
        { field: "ok", value: run.ok ?? null },
        { field: "exitCode", value: run.exitCode ?? null },
        { field: "status", value: run.status ?? null },
      ],
    };
  }

  if (isMarketClosed(run.etDate ?? null)) {
    return {
      ...base,
      verdict: "market_closed",
      reason: `${run.etDate} is a weekend or US market holiday; no session to trade`,
      evidence: [{ field: "etDate", value: run.etDate ?? null }],
    };
  }

  // A missing execution block means the cycle never reached the execution stage.
  if (!run.execution) {
    return {
      ...base,
      verdict: "no_execution_block",
      reason: "run record has no execution block: the cycle stopped before execution",
      evidence: [{ field: "execution", value: null }],
    };
  }

  if (exec.placementEnabled === false) {
    return {
      ...base,
      verdict: "placement_disabled",
      reason: `execution.placementEnabled=false on venue ${exec.venue ?? "unknown"}: orders are switched off by policy, so the cycle only settles`,
      evidence: [
        { field: "execution.placementEnabled", value: false },
        { field: "execution.venue", value: exec.venue ?? null },
        { field: "execution.outcome", value: exec.outcome ?? null },
      ],
    };
  }

  const refusals = typeof exec.refusalCount === "number" ? exec.refusalCount : 0;
  if (refusals > 0) {
    const clusters = clusterRefusals(run.stdout);
    const top = clusters[0];
    return {
      ...base,
      verdict: "intents_refused",
      reason: top
        ? `${refusals} intent(s) refused; dominant cause "${top.reason}" accounts for ${top.count} (e.g. ${top.samples.join(", ")})`
        : `${refusals} trade intent(s) were refused before placement`,
      evidence: [{ field: "execution.refusalCount", value: refusals }],
      refusals: clusters,
    };
  }

  // Placement on, nothing refused, still no intent => the signal stage produced none.
  if (exec.tradeIntentCount === 0 || exec.tradeIntentCount === null) {
    return {
      ...base,
      verdict: "no_signal",
      reason:
        "placement is enabled and nothing was refused, but no trade intent was generated: the signal stage produced none",
      evidence: [
        { field: "execution.placementEnabled", value: exec.placementEnabled ?? null },
        { field: "execution.tradeIntentCount", value: exec.tradeIntentCount ?? null },
        { field: "execution.refusalCount", value: refusals },
      ],
    };
  }

  return {
    ...base,
    verdict: "unknown_no_evidence",
    reason: "no trade output and no field explains why; do not guess",
    evidence: [],
  };
}

async function readRuns(limit: number): Promise<RunRecord[]> {
  const raw = await fs.readFile(RUNS_PATH, "utf8");
  const lines = raw.trim().split("\n").filter(Boolean);
  const recent = lines.slice(-Math.max(1, limit));
  const runs: RunRecord[] = [];
  for (const line of recent) {
    try {
      runs.push(JSON.parse(line) as RunRecord);
    } catch {
      // A corrupt line is skipped rather than failing the whole report.
    }
  }
  return runs;
}

export async function buildReport(limit = 10): Promise<{
  generatedAt: string;
  runsPath: string;
  totalConsidered: number;
  counts: Record<string, number>;
  attributions: Attribution[];
}> {
  const runs = await readRuns(limit);
  const attributions = runs.map((run) => attribute(run));
  const counts: Record<string, number> = {};
  for (const a of attributions) {
    counts[a.verdict] = (counts[a.verdict] ?? 0) + 1;
  }
  return {
    generatedAt: new Date().toISOString(),
    runsPath: RUNS_PATH,
    totalConsidered: attributions.length,
    counts,
    attributions,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const write = args.includes("--write");
  const limitIndex = args.indexOf("--limit");
  const limit = limitIndex === -1 ? 10 : Number.parseInt(args[limitIndex + 1] ?? "10", 10);
  const report = await buildReport(Number.isFinite(limit) ? limit : 10);
  if (write) {
    await fs.mkdir(path.dirname(LATEST_PATH), { recursive: true });
    await fs.writeFile(LATEST_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  process.stdout.write(`zero-output attribution · ${report.totalConsidered} runs\n`);
  for (const a of report.attributions) {
    process.stdout.write(
      `  ${a.etDate ?? "?"} ${String(a.mode ?? "").padEnd(5)} ${a.verdict.padEnd(20)} ${a.reason}\n`,
    );
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  await main();
}
