import { spawn } from "node:child_process";
import { killProcessTree } from "../process/kill-tree.js";

/**
 * Ceiling for one scheduled cycle. Was 15 minutes, which killed legitimate night work:
 * the 2026-11-11 night ran 15 minutes of settlement/research and was then reported
 * `timed_out` before finishing. 25 minutes leaves room for the same work while still
 * bounding a genuinely hung child; the scheduler passes its own value when configured.
 */
export const DEFAULT_FINANCE_CYCLE_TIMEOUT_MS = 25 * 60_000;

/**
 * Child output cap, in characters.
 *
 * This used to be a bare `1024 * 1024`. Measured on the live book (2026-11-10 ET day slot): a
 * completed cycle emitted 1,048,576 characters and was cut mid-JSON, so the scheduler could not
 * read its own successful run and recorded `failed_or_unknown` — the day counted as a failure
 * even though the cycle had exited 0 with a full target set. The declared cap
 * (`LCX_FINANCE_SCHEDULER_STDOUT_MAX_BYTES`, default 2 MiB, hard ceiling 256 MiB) existed but
 * nothing consumed it; this is that declaration finally being read.
 */
function resolveOutputLimit(): number {
  const fallback = 2 * 1024 * 1024;
  const raw = process.env.LCX_FINANCE_SCHEDULER_STDOUT_MAX_BYTES?.trim();
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 256 * 1024 * 1024
    ? parsed
    : fallback;
}

const OUTPUT_LIMIT = resolveOutputLimit();

export type FinanceCycleProcessResult = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  status: "succeeded" | "failed" | "timed_out" | "cancelled" | "spawn_error";
  ok: boolean;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
};

/** Owns only the spawned cycle; never uses a persisted PID to signal a process. */
export async function runFinanceCycleProcess(params: {
  argv: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  killGraceMs?: number;
  /**
   * After a timeout/cancel, how long to wait for the child's stdio to close before
   * returning. The direct child can exit from SIGTERM while a detached descendant
   * (a tsx/esbuild helper or a broker bridge) keeps the inherited pipe open; without
   * this bound the scheduler waited 13 extra minutes on a 15-minute cycle.
   */
  closeTimeoutMs?: number;
}): Promise<FinanceCycleProcessResult> {
  const result: FinanceCycleProcessResult = {
    exitCode: null,
    signal: null,
    status: "failed",
    ok: false,
    stdout: "",
    stderr: "",
    outputTruncated: false,
  };
  if (
    !Number.isSafeInteger(params.timeoutMs) ||
    params.timeoutMs <= 0 ||
    params.timeoutMs > 2_147_483_647
  ) {
    throw new Error("cycle timeout must be a positive timer-safe integer");
  }
  if (params.signal?.aborted) {
    return { ...result, status: "cancelled" };
  }
  const graceMs = params.killGraceMs ?? 1000;
  const closeTimeoutMs =
    typeof params.closeTimeoutMs === "number" &&
    Number.isSafeInteger(params.closeTimeoutMs) &&
    params.closeTimeoutMs >= 0
      ? params.closeTimeoutMs
      : graceMs + 5_000;
  const deadlineAtMs = Date.now() + params.timeoutMs;
  let termination: Promise<void> | undefined;
  let markTerminationStarted: (() => void) | undefined;
  const terminationStarted = new Promise<void>((resolve) => {
    markTerminationStarted = resolve;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: () => void = () => {};
  try {
    const child = spawn(process.execPath, [...params.argv], {
      cwd: params.cwd,
      ...(params.env ? { env: params.env } : {}),
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const full = { stdout: false, stderr: false };
    const append = (key: "stdout" | "stderr", text: string) => {
      if (full[key]) {
        return;
      }
      const remaining = OUTPUT_LIMIT - result[key].length;
      let end = Math.min(text.length, remaining);
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) {
        end -= 1;
      }
      result[key] += text.slice(0, end);
      if (text.length > remaining) {
        result.outputTruncated = true;
        // Preserve a contiguous prefix; later chunks must not fill the space left by a cut glyph.
        full[key] = true;
      }
    };
    const onOutput = (key: "stdout" | "stderr", text: string) => {
      if (Date.now() >= deadlineAtMs) {
        terminate("timed_out");
      }
      append(key, text);
    };
    child.stdout.setEncoding("utf8").on("data", (text: string) => onOutput("stdout", text));
    child.stderr.setEncoding("utf8").on("data", (text: string) => onOutput("stderr", text));
    const terminate = (status: "timed_out" | "cancelled") => {
      if (termination || result.status === "spawn_error") {
        return;
      }
      result.status = status;
      if (child.pid) {
        killProcessTree(child.pid, { graceMs });
        // Keep the owner alive until the tree's escalation timer has fired, even if
        // the direct child exits while a descendant ignores SIGTERM.
        termination = new Promise((resolve) => setTimeout(resolve, graceMs + 10));
      }
      markTerminationStarted?.();
    };
    stop = () => terminate("cancelled");
    params.signal?.addEventListener("abort", stop, { once: true });
    timer = setTimeout(() => terminate("timed_out"), params.timeoutMs);
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const closed = new Promise<void>((resolve) => {
      child.once("error", (error) => {
        result.status = "spawn_error";
        append("stderr", error.message);
      });
      child.once("close", (code, signal) => {
        if (!settled) {
          result.exitCode = result.status === "spawn_error" ? null : code;
          result.signal = signal;
          if (!termination && result.status !== "spawn_error") {
            result.status =
              Date.now() >= deadlineAtMs ? "timed_out" : code === 0 ? "succeeded" : "failed";
          }
        }
        if (closeTimer) {
          clearTimeout(closeTimer);
        }
        resolve();
      });
    });
    // A detached helper can inherit the child's stdio and outlive the tree kill. Once
    // termination has started, do not let that pipe hold the scheduler past the grace
    // window; return a timed_out/cancelled result and release our ends instead.
    const boundedClose = new Promise<void>((resolve) => {
      void terminationStarted.then(() => {
        closeTimer = setTimeout(() => {
          settled = true;
          append(
            "stderr",
            `\n[lcx] ${result.status}: descendant kept stdio open for more than ${closeTimeoutMs}ms; returning without its exit status\n`,
          );
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
          resolve();
        }, closeTimeoutMs);
      });
    });
    await Promise.race([closed, boundedClose]);
    clearTimeout(timer);
    if (closeTimer) {
      clearTimeout(closeTimer);
    }
    params.signal?.removeEventListener("abort", stop);
    await termination;
    result.ok = result.status === "succeeded";
    return result;
  } catch (error) {
    return { ...result, status: "spawn_error", stderr: String(error).slice(0, OUTPUT_LIMIT) };
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener("abort", stop);
  }
}
