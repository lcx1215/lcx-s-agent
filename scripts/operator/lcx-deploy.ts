/**
 * One command to ship: verify the commit, restart each service onto it, prove the
 * result, and record a receipt.
 *
 * The pieces all existed — the plists as the single source of argv/env, the relauncher,
 * the runtime-identity files that record which code each process actually loaded, the
 * port check. What was missing was the sequence: deploys were ad-hoc kills whose
 * verification lived in the operator's head, and the two code-loading behaviours
 * (in-process paths need a restart; spawned research subprocesses pick up a commit on
 * their next run) made "committed" and "live" silently different things.
 *
 * Deliberate boundaries:
 * - A failed verification is a failed deploy: non-zero exit, receipt still written.
 * - The receipt records what was verified, not what was intended.
 * - This deploys code only. It never edits configuration, credentials, or git state
 *   beyond reading them.
 * - A dirty working tree is refused, not warned about: the services run TypeScript from
 *   the working tree via tsx, so a dirty tree would load code that is not the commit the
 *   receipt names — the exact "false receipt" this script exists to prevent. Override
 *   only for an emergency: LCX_DEPLOY_ALLOW_DIRTY=1.
 * - Before any process is touched, the scheduler import graph is loaded once. An eager
 *   import cycle crashes the scheduler at startup (2026-10-23 incident); refusing to
 *   restart is cheaper than a dead trading loop.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  WATCHDOG_SERVICES,
  describeLaunchFailure,
  portHolderPid,
  restartService,
} from "./lcx-service-watchdog.js";

const REPO_ROOT = "/Users/liuchengxu/Desktop/lcx-s-openclaw";
const RECEIPT_PATH = join(REPO_ROOT, "state", "finance", "deploy-receipts.jsonl");
const SCHEDULER_ENTRY = join(REPO_ROOT, "scripts", "operator", "lcx-finance-scheduler.ts");

export type DeployServiceResult = Readonly<{
  label: string;
  previousPid: number | null;
  newPid: number;
  gitHead: string | null;
  portHolder: number | null;
  hasPort: boolean;
  alive: boolean;
  healthOk: boolean | null;
  healthCommit: string | null;
}>;

export type DeployVerification = Readonly<{
  ok: boolean;
  problems: readonly string[];
}>;

/**
 * The whole judgement as a pure function: a deploy is verified only when the process is
 * alive, the code it loaded is the commit being deployed, the service port is served, and
 * — for services that answer one — the health probe reports the same commit.
 *
 * The health commit is the authoritative proof for the listener: the tsx launcher and the
 * real server can be different pids for a moment, so requiring `portHolder === newPid`
 * produced false conflicts (2026-10-24). An orphan on old code still fails here, because
 * its health commit is the old commit.
 */
export function verifyDeploy(
  result: DeployServiceResult,
  expectedCommit: string,
): DeployVerification {
  const problems: string[] = [];
  if (!result.alive) {
    problems.push("process not alive after relaunch");
  }
  if (result.gitHead === null) {
    problems.push("runtime identity missing or unreadable");
  } else if (!result.gitHead.startsWith(expectedCommit.slice(0, 9))) {
    problems.push(
      `loaded code ${result.gitHead.slice(0, 9)} is not the deployed commit ${expectedCommit.slice(0, 9)}`,
    );
  }
  if (result.hasPort && result.portHolder === null) {
    problems.push("no process holds the service port");
  }
  if (result.hasPort) {
    if (result.healthOk === false) {
      problems.push("health probe failed after relaunch");
    }
    if (result.healthCommit === null) {
      problems.push("health probe did not report a commit");
    } else if (!result.healthCommit.startsWith(expectedCommit.slice(0, 7))) {
      problems.push(
        `health reports commit ${result.healthCommit}, not the deployed commit ${expectedCommit.slice(0, 7)}`,
      );
    }
  }
  return Object.freeze({ ok: problems.length === 0, problems: Object.freeze(problems) });
}

function gitHead(): string {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
}

function workingTreeDirty(): boolean {
  const out = execFileSync("git", ["status", "--porcelain"], { cwd: REPO_ROOT, encoding: "utf8" });
  return out.trim().length > 0;
}

/**
 * Load the scheduler's whole module graph once, without running it. `isMain` guards keep
 * the entry inert; an import cycle or a syntax error surfaces here instead of in a
 * restarted service.
 */
function schedulerGraphLoads(): { ok: boolean; detail: string } {
  try {
    execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "-e",
        `import(${JSON.stringify(SCHEDULER_ENTRY)}).then(() => console.log("GRAPH_OK")).catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); })`,
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 120_000,
        env: { ...process.env, NODE_OPTIONS: "" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return { ok: true, detail: "scheduler graph loaded" };
  } catch (error) {
    const detail =
      error instanceof Error
        ? String((error as { stderr?: string }).stderr ?? error.message).slice(0, 500)
        : String(error);
    return { ok: false, detail };
  }
}

/**
 * Wait for the port to be held by the pid that recorded the identity. The tsx launcher
 * and the real server are separate processes for a moment, so sampling the port right
 * after the identity appears can catch the wrapper and report a false conflict (seen on
 * 2026-10-24: holder 96688 vs server 96827, converged within a second).
 */
function waitForPort(port: number | undefined, expectedPid: number, timeoutMs: number): void {
  if (port === undefined) {
    return;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (portHolderPid(port) === expectedPid) {
      return;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
}

/** Health probe result including the commit the listener reports. */
async function probeHealth(
  url: string | undefined,
): Promise<{ ok: boolean; commit: string | null }> {
  if (!url) {
    return { ok: true, commit: null };
  }
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) {
      return { ok: false, commit: null };
    }
    const body = (await response.json()) as { commit?: unknown };
    return { ok: true, commit: typeof body.commit === "string" ? body.commit : null };
  } catch {
    return { ok: false, commit: null };
  }
}

/** Wait for the old process to exit before relaunching; SIGKILL only if it refuses. */
function stopProcess(pid: number): void {
  try {
    process.kill(pid);
  } catch {
    return;
  }
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && alive(pid)) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  if (alive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
}

function readPid(pidFile: string): number | null {
  try {
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Each service writes runtime-identity.json once it has loaded its code; wait for it. */
/**
 * Wait for a relaunched service to record its own identity.
 *
 * The spawned pid and the pid that writes the identity are not always the same process
 * (the tsx launcher wrapper spawns the real service), so the wait keys off the pid file
 * the service itself writes: first wait for that file to name a new pid, then for the
 * identity to confirm it. Comparing against the spawned pid alone times out on every
 * deploy and reports a false failure — which is exactly how the first run of this entry
 * behaved while both services had in fact loaded the deployed commit.
 */
function waitForIdentity(
  identityPath: string,
  pidFile: string,
  previousPid: number | null,
  timeoutMs: number,
): { pid: number; gitHead: string } | null {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const filePid = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isSafeInteger(filePid) && filePid > 0 && filePid !== previousPid) {
        const identity = JSON.parse(readFileSync(identityPath, "utf8")) as {
          pid?: number;
          gitHead?: string;
        };
        if (identity.pid === filePid && typeof identity.gitHead === "string") {
          return { pid: filePid, gitHead: identity.gitHead };
        }
      }
    } catch {
      // Pid file or identity not updated yet.
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  return null;
}

function identityPathFor(label: string): string {
  if (label === "ai.openclaw.serve") {
    return join(homedir(), ".openclaw", "serve", "runtime-identity.json");
  }
  return join(REPO_ROOT, "state", "finance", "runtime-identity.json");
}

export async function deployServices(expectedCommit: string): Promise<{
  commit: string;
  results: readonly DeployServiceResult[];
  verifications: Readonly<Record<string, DeployVerification>>;
}> {
  const results: DeployServiceResult[] = [];
  const verifications: Record<string, DeployVerification> = {};
  for (const service of WATCHDOG_SERVICES) {
    // The pid file can be stale while a live process still holds the port (a crash that
    // skipped cleanup). Adopt that holder as the process to stop; spawning over it is the
    // EADDRINUSE collision this family has a history of.
    const recordedPid = readPid(service.pidFile);
    const holder = service.port === undefined ? null : portHolderPid(service.port);
    const previousPid = recordedPid !== null && alive(recordedPid) ? recordedPid : holder;
    // Always stop first, including under launchd: the replacement must not start while
    // the old process still holds the scheduler lock. The forced `kickstart -k` did
    // exactly that and turned one deploy into a failed restart (2026-10-24).
    if (previousPid !== null) {
      // The scheduler's graceful shutdown can outlast a fixed 5 s wait while it finishes
      // an intraday sweep; relaunching into that window hits its lock and the new
      // instance exits, leaving nothing running (2026-10-24). Wait for the real exit.
      stopProcess(previousPid);
    }
    let identity: { pid: number; gitHead: string } | null = null;
    let spawnedPid = -1;
    for (let attempt = 0; attempt < 2 && identity === null; attempt += 1) {
      const launch = await restartService(service, { stoppedProcess: previousPid !== null });
      spawnedPid = launch.pid;
      const launchFailure = describeLaunchFailure(launch);
      if (launchFailure) {
        // Waiting 120 s for an identity that can never appear would turn a fast,
        // attributable failure into a slow one. Retry the launch instead.
        process.stderr.write(
          `${service.label}: launch did not take (pid=${launch.pid}): ${launchFailure}\n`,
        );
        continue;
      }
      identity = waitForIdentity(
        identityPathFor(service.label),
        service.pidFile,
        previousPid,
        // A cold tsx boot has been measured at ~52s from spawn to identity (2026-10-24);
        // 45s expired first and the retry spawned a second serve into a port the first
        // was about to take, clobbering the pid file so the identity never matched.
        120_000,
      );
      if (identity === null && attempt === 0) {
        // A stale lock can make the first instance exit before it records anything.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
      }
    }
    // The service writes its own pid file once it owns the lock; the identity confirms
    // which code that pid loaded. Fall back to the spawned pid only if neither appeared.
    const newPid = identity?.pid ?? readPid(service.pidFile) ?? spawnedPid;
    waitForPort(service.port, newPid, 30_000);
    const health = await probeHealth(service.healthUrl);
    const result: DeployServiceResult = Object.freeze({
      label: service.label,
      previousPid,
      newPid,
      gitHead: identity?.gitHead ?? null,
      portHolder: service.port === undefined ? null : portHolderPid(service.port),
      hasPort: service.port !== undefined,
      alive: alive(newPid),
      healthOk: health.ok,
      healthCommit: health.commit,
    });
    results.push(result);
    verifications[service.label] = verifyDeploy(result, expectedCommit);
  }
  return { commit: expectedCommit, results, verifications };
}

/**
 * Read-only counterpart to a deploy: the same proofs (pid, identity, port holder, health
 * commit) without touching a process. This exists because an unrecognised flag used to be
 * ignored silently, so `--status` restarted both services — an unrequested restart of a
 * trading loop, on the one command an operator reaches for to look rather than act
 * (2026-10-26).
 */
async function reportStatus(): Promise<void> {
  const head = gitHead();
  process.stdout.write(`HEAD ${head.slice(0, 9)}\n`);
  for (const service of WATCHDOG_SERVICES) {
    const pid = readPid(service.pidFile);
    let identityPid: number | null = null;
    let identityHead: string | null = null;
    try {
      const identity = JSON.parse(readFileSync(identityPathFor(service.label), "utf8")) as {
        pid?: unknown;
        gitHead?: unknown;
      };
      identityPid = typeof identity.pid === "number" ? identity.pid : null;
      identityHead = typeof identity.gitHead === "string" ? identity.gitHead : null;
    } catch {
      // No identity yet: reported as unknown rather than assumed current.
    }
    const holder = service.port === undefined ? null : portHolderPid(service.port);
    const health = await probeHealth(service.healthUrl);
    const code =
      identityHead === null
        ? "unknown"
        : `${identityHead.slice(0, 9)}${identityHead.startsWith(head) ? "" : ` (HEAD is ${head.slice(0, 9)})`}`;
    const pidText = pid === null ? "none" : `${pid}${alive(pid) ? " (alive)" : " (not running)"}`;
    process.stdout.write(
      [
        `${service.label}: pid ${pidText}`,
        `identity pid ${identityPid ?? "none"}`,
        `code ${code}`,
        `port holder ${holder ?? "n/a"}`,
        `health ${health.ok ? `ok (${health.commit ?? "no-commit"})` : "FAILED"}`,
      ].join(", ") + "\n",
    );
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== "--status");
  if (unknown.length > 0) {
    process.stderr.write(
      `unknown argument(s): ${unknown.join(" ")}\nusage: lcx-deploy.ts [--status]\n`,
    );
    process.exitCode = 2;
    return;
  }
  if (args.includes("--status")) {
    void reportStatus();
    return;
  }
  const commit = gitHead();
  const dirty = workingTreeDirty();
  if (dirty && process.env.LCX_DEPLOY_ALLOW_DIRTY !== "1") {
    process.stderr.write(
      "refusing to deploy: working tree is dirty and the services run the working tree, so the receipt would name a commit they are not running. Commit or stash first, or set LCX_DEPLOY_ALLOW_DIRTY=1 for an emergency.\n",
    );
    process.exitCode = 1;
    return;
  }
  const graph = schedulerGraphLoads();
  if (!graph.ok) {
    process.stderr.write(`refusing to deploy: scheduler graph does not load: ${graph.detail}\n`);
    process.exitCode = 1;
    return;
  }
  void deployServices(commit).then((outcome) => {
    const receipt = {
      deployedAt: new Date().toISOString(),
      commit: outcome.commit,
      workingTreeDirty: dirty,
      schedulerGraphLoaded: graph.ok,
      services: outcome.results.map((result) => ({
        label: result.label,
        previousPid: result.previousPid,
        newPid: result.newPid,
        gitHead: result.gitHead,
        portHolder: result.portHolder,
        alive: result.alive,
        healthOk: result.healthOk,
        verification: outcome.verifications[result.label],
      })),
    };
    if (!existsSync(RECEIPT_PATH)) {
      writeFileSync(RECEIPT_PATH, "", "utf8");
    }
    appendFileSync(RECEIPT_PATH, `${JSON.stringify(receipt)}\n`, "utf8");
    for (const result of outcome.results) {
      const verification = outcome.verifications[result.label];
      const line = `${result.label}: pid ${result.previousPid ?? "none"} -> ${result.newPid}, code ${result.gitHead?.slice(0, 9) ?? "unknown"}, health ${result.healthOk === null ? "n/a" : result.healthOk ? `ok (${result.healthCommit ?? "no-commit"})` : "FAILED"}, ${verification.ok ? "VERIFIED" : "FAILED"}`;
      process.stdout.write(`${line}\n`);
      for (const problem of verification.problems) {
        process.stdout.write(`  - ${problem}\n`);
      }
    }
    process.stdout.write(`receipt: ${RECEIPT_PATH}\n`);
    const allOk = Object.values(outcome.verifications).every((verification) => verification.ok);
    process.exitCode = allOk ? 0 : 1;
  });
}

const isMain = process.argv[1] !== undefined && process.argv[1].endsWith("lcx-deploy.ts");
if (isMain) {
  main();
}
