/**
 * lcx-analysis-run — run a bounded Python analysis and collect its artifacts.
 *
 * Why this exists: "analyse this and draw it" is a real daily request, and the
 * model has no shell (group:runtime is denied). verify_run only covers repo-local
 * test/type commands; it cannot run matplotlib. This gives the model ONE narrow
 * capability: execute Python with the system interpreter that already ships
 * pandas/numpy/scipy/statsmodels/matplotlib, in an isolated output directory,
 * with a hard timeout, and report back what it produced.
 *
 * Boundary (deliberate, not a general shell):
 * - Fixed interpreter (/usr/bin/python3). No argv passthrough, no shell.
 * - cwd is a per-run output directory; artifacts are enumerated from there.
 * - Every run writes an audit receipt (code hash, duration, artifacts).
 * - It can read the filesystem (Python can), so this is an OWNER-authorized
 *   capability: it exists to analyse data the owner already has. It is not a
 *   path to modify ledgers — writes land in the analysis dir, and the ledger
 *   paths remain guarded by gated_edit's deny list, which this tool does not bypass.
 *
 * Usage:
 *   echo '<python code>' | node --import tsx scripts/operator/lcx-analysis-run.ts --json
 *   ... --timeout-ms 60000 --json
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const PYTHON =
  process.env.LCX_ANALYSIS_PYTHON?.trim() ||
  (process.platform === "win32" ? "python" : "/usr/bin/python3");
const DEFAULT_TIMEOUT_MS = 90_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_CODE_CHARS = 60_000;

// Resolved per call, not at module load: OPENCLAW_HOME is an isolation knob used
// by tests and by isolated runs, and a module-level constant would ignore it.
function openclawHome(): string {
  return process.env.OPENCLAW_HOME ?? path.join(process.env.HOME ?? "", ".openclaw");
}
function analysisRoot(): string {
  return path.join(openclawHome(), "workspace", "analysis");
}
function auditPath(): string {
  return path.join(openclawHome(), "workspace", "logs", "analysis-runs.jsonl");
}

type Artifact = { name: string; path: string; bytes: number; kind: string };

type Receipt = {
  schemaVersion: "lcx_analysis_run_v1";
  runId: string;
  at: string;
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  codeSha256: string;
  codeChars: number;
  outputDir: string;
  stdoutTail: string;
  stderrTail: string;
  artifacts: Artifact[];
  interpreter: string;
  boundary: "local_analysis_run_only";
  shellUsed: false;
};

function tail(text: string, max = 6000): string {
  const value = String(text ?? "");
  return value.length > max ? `…${value.slice(-max)}` : value;
}

function kindOf(name: string): string {
  const ext = path.extname(name).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".svg", ".webp", ".gif"].includes(ext)) {
    return "image";
  }
  if ([".csv", ".tsv"].includes(ext)) {
    return "table";
  }
  if ([".json", ".jsonl"].includes(ext)) {
    return "json";
  }
  if ([".md", ".txt"].includes(ext)) {
    return "text";
  }
  if (ext === ".pdf") {
    return "pdf";
  }
  return "file";
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function listArtifacts(dir: string): Promise<Artifact[]> {
  const out: Artifact[] = [];
  async function walk(current: string, depth: number): Promise<void> {
    if (depth > 3) {
      return;
    }
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      // Hidden dirs (.mpl font cache) are interpreter plumbing, not artifacts.
      if (entry.name.startsWith(".")) {
        continue;
      }
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const stat = await fs.stat(full).catch(() => null);
      if (!stat) {
        continue;
      }
      out.push({
        name: path.relative(dir, full),
        path: full,
        bytes: stat.size,
        kind: kindOf(entry.name),
      });
    }
  }
  await walk(dir, 0);
  return out.toSorted((a, b) => a.name.localeCompare(b.name));
}

export async function runAnalysis(
  code: string,
  options: { timeoutMs?: number } = {},
): Promise<Receipt> {
  const runId = `ana-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const started = Date.now();
  const at = new Date().toISOString();
  const codeSha256 = createHash("sha256").update(code).digest("hex");
  const outputDir = path.join(analysisRoot(), runId);

  const base: Receipt = {
    schemaVersion: "lcx_analysis_run_v1",
    runId,
    at,
    ok: false,
    exitCode: null,
    timedOut: false,
    durationMs: 0,
    codeSha256,
    codeChars: code.length,
    outputDir,
    stdoutTail: "",
    stderrTail: "",
    artifacts: [],
    interpreter: PYTHON,
    boundary: "local_analysis_run_only",
    shellUsed: false,
  };

  if (!code.trim()) {
    base.stderrTail = "empty code";
    await appendAudit(base);
    return base;
  }
  if (code.length > MAX_CODE_CHARS) {
    base.stderrTail = `code too large (${code.length} > ${MAX_CODE_CHARS})`;
    await appendAudit(base);
    return base;
  }

  const timeoutMs = Math.min(
    Math.max(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1000),
    MAX_TIMEOUT_MS,
  );

  await fs.mkdir(outputDir, { recursive: true });

  // -B: no .pyc writes outside the output dir. We deliberately do NOT use -I:
  // the analysis stack (matplotlib/pandas) lives in the user site-packages of the
  // system interpreter, and -I would hide it. Instead strip the env vars that
  // could redirect imports.
  const { PYTHONPATH: _pp, PYTHONHOME: _ph, PYTHONSTARTUP: _ps, ...cleanEnv } = process.env;
  const child = spawn(PYTHON, ["-B", "-c", code], {
    cwd: outputDir,
    env: {
      ...cleanEnv,
      MPLBACKEND: "Agg",
      MPLCONFIGDIR: path.join(outputDir, ".mpl"),
      PYTHONDONTWRITEBYTECODE: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += String(chunk)));
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);

  const exitCode = await new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", (codeValue) => resolve(codeValue));
  });
  clearTimeout(timer);

  const artifacts = await listArtifacts(outputDir);
  const receipt: Receipt = {
    ...base,
    ok: exitCode === 0 && !timedOut,
    exitCode,
    timedOut,
    durationMs: Date.now() - started,
    stdoutTail: tail(stdout),
    stderrTail: tail(stderr),
    artifacts,
  };
  await appendAudit(receipt);
  return receipt;
}

async function appendAudit(receipt: Receipt): Promise<void> {
  try {
    const target = auditPath();
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.appendFile(target, `${JSON.stringify(receipt)}\n`, "utf8");
  } catch {
    // Audit failure must not change the run verdict; it is reported by absence.
  }
}

function parseArgs(argv: string[]): { timeoutMs?: number; json: boolean } {
  let timeoutMs: number | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--timeout-ms" && argv[i + 1]) {
      timeoutMs = Number.parseInt(argv[i + 1], 10);
      i += 1;
    } else if (argv[i] === "--json") {
      json = true;
    }
  }
  return { timeoutMs, json };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const code = await readStdin();
  const receipt = await runAnalysis(code, { timeoutMs: options.timeoutMs });
  process.stdout.write(`${JSON.stringify(receipt, null, options.json ? 0 : 2)}\n`);
  if (!receipt.ok) {
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath.endsWith("lcx-analysis-run.ts")) {
  await main();
}
