/**
 * Verification runner: closes the "recommendedFastCommands have no executor" gap.
 *
 * Audit surfaces (change-impact, context-recovery, universe-index, ...) produce
 * `recommendedFastCommands` but nobody executes them. This operator is the
 * bounded executor: it accepts ONLY deterministic commands that an audit owner
 * generated, runs them with a deadline, and writes a structured receipt the next
 * brain cycle can read to learn whether a self-repair actually converged.
 *
 * Boundaries:
 * - No execution authority over money: no trade/live/send/bootstrap/provider
 *   flags, no credential reads. Command tokens are allowlisted by shape.
 * - No arbitrary shell: `execFile` with a parsed argv, `shell: false`.
 * - No write to the source tree from this tool: it runs verification commands
 *   only; a patch still reaches the host through owner review.
 * - Placeholder commands (e.g. `pnpm exec oxfmt --check <touched-files>`) are
 *   skipped and reported, never run literally — a literal placeholder run is a
 *   fake failure.
 */

import { execFile, type ExecFileException } from "node:child_process";
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DEFAULT_WORKSPACE_LOG_DIR } from "./lcx-local-paths.ts";

const execFileAsync = promisify(execFile);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");
// Use an owner-specific latest path. `resolveLocalOperatorLatestPath` points at
// the resident operator loop's file; writing there would overwrite another
// owner's truth with a verification receipt.
const LATEST_PATH = path.join(DEFAULT_WORKSPACE_LOG_DIR, "lcx-verification-runner-latest.json");
const JSONL_PATH = path.join(DEFAULT_WORKSPACE_LOG_DIR, "lcx-verification-runner.jsonl");

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_CHARS = 12_000;
const MAX_COMMANDS = 12;

/** A command is only runnable if every token passes this classifier. */
type CommandVerdict =
  | { runnable: true; command: string; argv: string[]; stdoutTail: string }
  | { runnable: false; command: string; reason: string };

const PLACEHOLDER = /<[^>]+>/u;
const WRITE_OR_LIVE_FLAG =
  /^--(?:write|live|place|trade|send|bootstrap|provider|execute|send-message|apply)(?:=|$)/iu;

/**
 * Recognised deterministic command families. Anything else is refused, so this
 * tool can never become a general shell executor even if a receipt is crafted.
 */
function classifyCommand(raw: string): CommandVerdict {
  const command = raw.trim();
  if (!command) {
    return { runnable: false, command: raw, reason: "empty_command" };
  }
  if (PLACEHOLDER.test(command)) {
    return { runnable: false, command, reason: "placeholder_command_not_runnable" };
  }
  if (command.includes("\n") || command.includes("\r")) {
    return { runnable: false, command, reason: "multiline_command_refused" };
  }
  const tokens = command.split(/\s+/u).filter(Boolean);
  if (tokens.some((token) => WRITE_OR_LIVE_FLAG.test(token))) {
    return { runnable: false, command, reason: "write_or_live_flag_refused" };
  }
  // Shell metacharacters have no place in a deterministically generated command.
  if (tokens.some((token) => /[|;&$`><]/u.test(token))) {
    return { runnable: false, command, reason: "shell_metacharacter_refused" };
  }

  let [bin, ...rest] = tokens;
  if (!bin) {
    return { runnable: false, command, reason: "missing_binary" };
  }

  // Audit commands are generated as `pnpm vitest run ...` / `pnpm tsx ...`.
  // pnpm is only a package-manager shell here: strip it, then apply the exact
  // same allowlist to the real subcommand. We never exec pnpm with free args.
  if (bin === "pnpm" || bin === "npm") {
    const sub = rest[0];
    if (sub !== "vitest" && sub !== "tsx" && sub !== "exec") {
      return { runnable: false, command, reason: "package_manager_subcommand_not_verification" };
    }
    if (sub === "exec") {
      const inner = rest[1];
      if (!inner || !["vitest", "tsgo", "oxlint", "oxfmt", "tsx"].includes(inner)) {
        return { runnable: false, command, reason: "pnpm_exec_tool_not_verification" };
      }
      // pnpm exec <tool> ... -> <tool> ...
      rest = rest.slice(2);
      bin = inner;
    } else {
      // pnpm vitest|tsx ... -> local .bin/vitest|tsx ...
      rest = rest.slice(1);
      bin = sub;
    }
  }

  // Family 1: `git diff --check` and other read-only git inspection.
  if (bin === "git") {
    const gitSub = rest[0];
    const readOnlyGit = new Set(["diff", "status", "log", "show", "rev-parse"]);
    if (!gitSub || !readOnlyGit.has(gitSub)) {
      return { runnable: false, command, reason: "git_subcommand_not_readonly" };
    }
    return { runnable: true, command, argv: [bin, ...rest], stdoutTail: "git read-only" };
  }

  // Family 2: local node/vitest/tsgo/tsx/oxlint/oxfmt verification binaries.
  // They must resolve inside the repo's node_modules or be the node binary
  // invoking a repo-local script — never a global PATH lookup. Resolving the
  // package bin entry (and running it with process.execPath) works on Windows
  // too, where `.bin` shims are `.cmd` wrappers that execFile cannot start.
  const toolArgv = repoLocalToolArgv(bin, rest);
  const isNode = bin === "node" || bin.endsWith("/node");
  if (!toolArgv && !isNode) {
    return { runnable: false, command, reason: "binary_not_repo_local" };
  }

  if (isNode) {
    // Accept `node --import tsx scripts/operator/<name>.ts ...` only.
    const scriptIndex = rest.findIndex(
      (token) => token.startsWith("scripts/") && token.endsWith(".ts"),
    );
    if (scriptIndex < 0) {
      return { runnable: false, command, reason: "node_without_repo_script" };
    }
    const script = rest[scriptIndex];
    if (!script || !isInsideRepo(script)) {
      return { runnable: false, command, reason: "node_script_outside_repo" };
    }
    // Pin the node binary to the running process so PATH cannot redirect it.
    return {
      runnable: true,
      command,
      argv: [process.execPath, ...rest],
      stdoutTail: "repo-local node verification",
    };
  }

  return {
    runnable: true,
    command,
    argv: toolArgv as string[],
    stdoutTail: "repo-local verification",
  };
}

const REPO_LOCAL_TOOL_PACKAGES: Record<string, string> = {
  vitest: "vitest",
  tsx: "tsx",
  tsgo: "@typescript/native-preview",
  oxlint: "oxlint",
  oxfmt: "oxfmt",
};

function repoLocalToolArgv(bin: string, rest: string[]): string[] | null {
  const packageName = REPO_LOCAL_TOOL_PACKAGES[bin];
  if (!packageName) {
    return null;
  }
  try {
    const packageDir = path.join(REPO_ROOT, "node_modules", packageName);
    const manifest = JSON.parse(
      fsSync.readFileSync(path.join(packageDir, "package.json"), "utf8"),
    ) as { bin?: string | Record<string, string> };
    const relative = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[bin];
    if (!relative) {
      return null;
    }
    const entry = path.resolve(packageDir, relative);
    return fsSyncExists(entry) ? [process.execPath, entry, ...rest] : null;
  } catch {
    return null;
  }
}

// Sync existence is used only for an allowlist decision, not for reading state.
function fsSyncExists(target: string): boolean {
  try {
    fsSync.accessSync(target, fsSync.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isInsideRepo(relative: string): boolean {
  const resolved = path.resolve(REPO_ROOT, relative);
  return resolved === REPO_ROOT || resolved.startsWith(REPO_ROOT + path.sep);
}

export type VerificationReceipt = {
  schemaVersion: "lcx_verification_runner_v1";
  runId: string;
  checkedAt: string;
  boundary: "local_verification_runner_only";
  source: string;
  commandsConsidered: number;
  executed: number;
  skipped: number;
  passed: number;
  failed: number;
  ok: boolean;
  results: Array<{
    command: string;
    status: "passed" | "failed" | "skipped";
    reason?: string;
    exitCode?: number | null;
    durationMs?: number;
    stdoutTail?: string;
    stderrTail?: string;
  }>;
  sourceSha256: string;
  nextAction: string;
  liveTouched: false;
  providerConfigTouched: false;
  protectedMemoryTouched: false;
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function tail(value: string): string {
  return value.length > MAX_OUTPUT_CHARS ? value.slice(-MAX_OUTPUT_CHARS) : value;
}

function newRunId(): string {
  return `vr-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

type CliOptions = {
  commands: string[];
  fromFile?: string;
  timeoutMs: number;
  write: boolean;
  json: boolean;
};

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    commands: [],
    timeoutMs: DEFAULT_TIMEOUT_MS,
    write: false,
    json: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--command") {
      const value = args[++index];
      if (!value) {
        throw new Error("--command requires a value");
      }
      options.commands.push(value);
    } else if (arg === "--from-file") {
      const value = args[++index];
      if (!value) {
        throw new Error("--from-file requires a value");
      }
      options.fromFile = value;
    } else if (arg === "--timeout-ms") {
      const value = Number(args[++index]);
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error("--timeout-ms must be a positive integer");
      }
      options.timeoutMs = Math.min(value, MAX_TIMEOUT_MS);
    } else if (arg === "--write") {
      options.write = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--help" || arg === "-h") {
      throw new Error(
        [
          "Usage: node --import tsx scripts/operator/lcx-verification-runner.ts",
          "  --command '<deterministic command>' [--command ...] | --from-file <audit.json>",
          "  [--timeout-ms N] [--write] [--json]",
          "",
          "Runs only repo-local read-only verification commands. Accepts shell=false argv.",
          "Placeholder commands and write/live flags are skipped, never executed.",
        ].join("\n"),
      );
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function extractCommands(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error(
      "source file must contain a JSON array or an object with recommendedFastCommands",
    );
  }
  const direct = value.filter((item): item is string => typeof item === "string");
  if (direct.length > 0) {
    return direct;
  }
  return [];
}

async function readCommandsFromFile(filePath: string): Promise<string[]> {
  if (!isInsideRepo(filePath) && !path.isAbsolute(filePath)) {
    throw new Error("source file must be inside the repo or an absolute path");
  }
  const absolute = path.isAbsolute(filePath) ? filePath : path.resolve(REPO_ROOT, filePath);
  const text = await fs.readFile(absolute, "utf8");
  const parsed: unknown = JSON.parse(text);
  if (Array.isArray(parsed)) {
    return extractCommands(parsed);
  }
  if (parsed && typeof parsed === "object" && "recommendedFastCommands" in parsed) {
    return extractCommands(
      (parsed as { recommendedFastCommands: unknown }).recommendedFastCommands,
    );
  }
  throw new Error("source file has no recommendedFastCommands array");
}

async function runOne(
  command: CommandVerdict,
  timeoutMs: number,
): Promise<VerificationReceipt["results"][number]> {
  if (!command.runnable) {
    return { command: command.command, status: "skipped", reason: command.reason };
  }
  const [bin, ...args] = command.argv as [string, ...string[]];
  const started = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd: REPO_ROOT,
      shell: false,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env },
    });
    return {
      command: command.command,
      status: "passed",
      exitCode: 0,
      durationMs: Date.now() - started,
      stdoutTail: tail(stdout),
      stderrTail: tail(stderr),
    };
  } catch (error) {
    const failure = error as ExecFileException & {
      stdout?: string;
      stderr?: string;
      killed?: boolean;
    };
    return {
      command: command.command,
      status: "failed",
      exitCode: typeof failure.code === "number" ? failure.code : null,
      durationMs: Date.now() - started,
      reason: failure.killed ? "timeout" : "nonzero_exit",
      stdoutTail: tail(failure.stdout ?? ""),
      stderrTail: tail(failure.stderr ?? failure.message ?? ""),
    };
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  let commands = [...options.commands];
  if (options.fromFile) {
    commands.push(...(await readCommandsFromFile(options.fromFile)));
  }
  commands = [...new Set(commands)].slice(0, MAX_COMMANDS);
  if (commands.length === 0) {
    throw new Error("no commands supplied; use --command or --from-file");
  }

  const verdicts = commands.map(classifyCommand);
  const results: VerificationReceipt["results"] = [];
  for (const verdict of verdicts) {
    results.push(await runOne(verdict, options.timeoutMs));
  }

  const passed = results.filter((result) => result.status === "passed").length;
  const failed = results.filter((result) => result.status === "failed").length;
  const skipped = results.filter((result) => result.status === "skipped").length;
  const executed = passed + failed;
  const receipt: VerificationReceipt = {
    schemaVersion: "lcx_verification_runner_v1",
    runId: newRunId(),
    checkedAt: new Date().toISOString(),
    boundary: "local_verification_runner_only",
    source: options.fromFile ?? "--command",
    commandsConsidered: commands.length,
    executed,
    skipped,
    passed,
    failed,
    // Skipped commands are NOT passes: a brain that reads ok=true must not
    // believe refused/placeholder commands were verified.
    ok: failed === 0 && skipped === 0 && executed > 0,
    results,
    sourceSha256: sha256(commands.join("\n")),
    nextAction:
      failed > 0
        ? "read failed command tails; fix root cause in owner review, do not treat skipped placeholders as failures"
        : skipped > 0
          ? `${skipped} command(s) skipped by the allowlist; supply runnable repo-local commands before claiming convergence`
          : executed === 0
            ? "all commands were skipped; supply runnable repo-local verification commands"
            : "verification converged; feed this receipt into the next brain cycle",
    liveTouched: false,
    providerConfigTouched: false,
    protectedMemoryTouched: false,
  };

  const text = JSON.stringify(receipt, null, 2);
  if (options.write) {
    await fs.mkdir(DEFAULT_WORKSPACE_LOG_DIR, { recursive: true });
    await fs.appendFile(JSONL_PATH, `${JSON.stringify(receipt)}\n`, "utf8");
    await fs.mkdir(path.dirname(LATEST_PATH), { recursive: true });
    await fs.writeFile(LATEST_PATH, `${text}\n`, "utf8");
  }
  if (options.json) {
    process.stdout.write(`${text}\n`);
  } else {
    process.stdout.write(
      `verification: ${passed} passed / ${failed} failed / ${skipped} skipped; ok=${receipt.ok}\n`,
    );
  }
  if (!receipt.ok) {
    process.exitCode = 1;
  }
}

await main();
