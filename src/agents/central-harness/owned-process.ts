import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { killProcessTree } from "../../process/kill-tree.js";

/** The owner and its ordinary descendants share one cancellable process group. */
/**
 * Feed a JSON payload on stdin and return the exit code instead of rejecting on
 * non-zero. The gated editor and verification runner use non-zero exits as
 * legitimate verdicts (`denied` write / failed check), so throwing here would
 * hide the single most decision-relevant receipt behind a transport error.
 *
 * This exists so the central harness's `code_edit` / `code_verify` capabilities
 * delegate to the SAME gated-edit implementation the DSH MCP bridge spawns — one
 * allowlist/denylist/snapshot/audit source of truth, never a second copy in the
 * harness. stdout/stderr are captured separately so diagnostics cannot corrupt
 * the JSON receipt parsed by the caller.
 */
export function executeStdinProcess(
  file: string,
  args: readonly string[],
  stdinPayload: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; maxBuffer: number; signal: AbortSignal },
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const { signal, ...execOptions } = options;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let cancelling = false;
    const child = spawn(file, [...args], {
      cwd: execOptions.cwd,
      env: execOptions.env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let outputError: Error | undefined;
    const consume = (chunk: string, capture: "stdout" | "stderr") => {
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > execOptions.maxBuffer) {
        outputError = new Error("child output exceeded maxBuffer");
        abort();
      } else if (capture === "stdout") {
        stdout += chunk;
      } else {
        stderr += chunk;
      }
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => consume(chunk, "stdout"));
    child.stderr.on("data", (chunk: string) => consume(chunk, "stderr"));
    child.on("error", (error) => {
      if (!cancelling) {
        signal.removeEventListener("abort", abort);
        reject(error);
      }
    });
    child.on("close", (code) => {
      if (cancelling) {
        return;
      }
      signal.removeEventListener("abort", abort);
      if (outputError) {
        reject(outputError);
        return;
      }
      resolve({ stdout, stderr, code });
    });
    const abort = () => {
      if (cancelling) {
        return;
      }
      cancelling = true;
      signal.removeEventListener("abort", abort);
      void (async () => {
        const pid = child.pid;
        if (!pid) {
          reject(signal.reason);
          return;
        }
        killProcessTree(pid, { graceMs: 200 });
        const deadline = Date.now() + 1_500;
        while (Date.now() < deadline) {
          try {
            process.kill(process.platform === "win32" ? pid : -pid, 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") {
              reject(
                new Error(
                  `${String(outputError ?? signal.reason)}; ${process.platform === "win32" ? "cleanup_unconfirmed" : "process_group_cleanup_confirmed"}`,
                ),
              );
              return;
            }
          }
          await delay(20);
        }
        reject(new Error(`${String(outputError ?? signal.reason)}; cleanup_unconfirmed`));
      })();
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      abort();
      return;
    }
    child.stdin.end(stdinPayload, "utf8");
  });
}

export function executeOwnedProcess(
  file: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; maxBuffer: number; signal: AbortSignal },
): Promise<{ stdout: string }> {
  const { signal, ...execOptions } = options;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let cancelling = false;
    const child = spawn(file, [...args], {
      cwd: execOptions.cwd,
      env: execOptions.env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let outputBytes = 0;
    let outputError: Error | undefined;
    const consume = (chunk: string, capture: boolean) => {
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > execOptions.maxBuffer) {
        outputError = new Error("owner output exceeded maxBuffer");
        abort();
      } else if (capture) {
        stdout += chunk;
      }
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => consume(chunk, true));
    child.stderr.on("data", (chunk: string) => consume(chunk, false));
    child.on("error", (error) => {
      if (!cancelling) {
        signal.removeEventListener("abort", abort);
        reject(error);
      }
    });
    child.on("close", (code) => {
      if (cancelling) {
        return;
      }
      signal.removeEventListener("abort", abort);
      if (code !== 0) {
        reject(Object.assign(new Error(`owner exited ${code}`), { code, stdout }));
      } else {
        resolve({ stdout });
      }
    });
    const abort = () => {
      if (cancelling) {
        return;
      }
      cancelling = true;
      signal.removeEventListener("abort", abort);
      void (async () => {
        const pid = child.pid;
        if (!pid) {
          reject(signal.reason);
          return;
        }
        killProcessTree(pid, { graceMs: 200 });
        const deadline = Date.now() + 1_500;
        while (Date.now() < deadline) {
          try {
            process.kill(process.platform === "win32" ? pid : -pid, 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") {
              reject(
                new Error(
                  `${String(outputError ?? signal.reason)}; ${process.platform === "win32" ? "cleanup_unconfirmed" : "process_group_cleanup_confirmed"}`,
                ),
              );
              return;
            }
          }
          await delay(20);
        }
        reject(new Error(`${String(outputError ?? signal.reason)}; cleanup_unconfirmed`));
      })();
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      abort();
    }
  });
}
