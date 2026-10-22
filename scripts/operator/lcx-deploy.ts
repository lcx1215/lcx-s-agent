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
 *   beyond reading them; a dirty working tree is reported, not committed.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { WATCHDOG_SERVICES, relaunchFromPlist, portHolderPid } from "./lcx-service-watchdog.js";

const REPO_ROOT = "/Users/liuchengxu/Desktop/lcx-s-openclaw";
const RECEIPT_PATH = join(REPO_ROOT, "state", "finance", "deploy-receipts.jsonl");

export type DeployServiceResult = Readonly<{
  label: string;
  previousPid: number | null;
  newPid: number;
  gitHead: string | null;
  portHolder: number | null;
  alive: boolean;
}>;

export type DeployVerification = Readonly<{
  ok: boolean;
  problems: readonly string[];
}>;

/**
 * The whole judgement as a pure function: a deploy is verified only when the process is
 * alive, the code it loaded is the commit being deployed, and no second copy holds the
 * service port. Testable without spawning anything.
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
  if (result.portHolder !== null && result.portHolder !== result.newPid) {
    problems.push(`port held by pid ${result.portHolder}, not the relaunched pid ${result.newPid}`);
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
function waitForIdentity(
  identityPath: string,
  expectedPid: number,
  timeoutMs: number,
): string | null {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const identity = JSON.parse(readFileSync(identityPath, "utf8")) as {
        pid?: number;
        gitHead?: string;
      };
      if (identity.pid === expectedPid && typeof identity.gitHead === "string") {
        return identity.gitHead;
      }
    } catch {
      // Not written yet.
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
    const previousPid = readPid(service.pidFile);
    if (previousPid !== null && alive(previousPid)) {
      process.kill(previousPid);
    }
    // Give the old process a moment to release its port and pid file before relaunching;
    // a collision here is the EADDRINUSE failure this family has a history of.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
    const newPid = relaunchFromPlist(service);
    const gitHead = waitForIdentity(identityPathFor(service.label), newPid, 30_000);
    // The pid file is written by the service itself; fall back to the spawned pid.
    const recordedPid = readPid(service.pidFile) ?? newPid;
    const result: DeployServiceResult = Object.freeze({
      label: service.label,
      previousPid,
      newPid: recordedPid,
      gitHead,
      portHolder: service.port === undefined ? null : portHolderPid(service.port),
      alive: alive(recordedPid),
    });
    results.push(result);
    verifications[service.label] = verifyDeploy(result, expectedCommit);
  }
  return { commit: expectedCommit, results, verifications };
}

function main(): void {
  const commit = gitHead();
  const dirty = workingTreeDirty();
  if (dirty) {
    process.stderr.write(
      "warning: working tree is dirty; the deploy ships the committed HEAD, not the working tree\n",
    );
  }
  void deployServices(commit).then((outcome) => {
    const receipt = {
      deployedAt: new Date().toISOString(),
      commit: outcome.commit,
      workingTreeDirty: dirty,
      services: outcome.results.map((result) => ({
        label: result.label,
        previousPid: result.previousPid,
        newPid: result.newPid,
        gitHead: result.gitHead,
        portHolder: result.portHolder,
        alive: result.alive,
        verification: outcome.verifications[result.label],
      })),
    };
    if (!existsSync(RECEIPT_PATH)) {
      writeFileSync(RECEIPT_PATH, "", "utf8");
    }
    appendFileSync(RECEIPT_PATH, `${JSON.stringify(receipt)}\n`, "utf8");
    for (const result of outcome.results) {
      const verification = outcome.verifications[result.label];
      const line = `${result.label}: pid ${result.previousPid ?? "none"} -> ${result.newPid}, code ${result.gitHead?.slice(0, 9) ?? "unknown"}, ${verification.ok ? "VERIFIED" : "FAILED"}`;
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
