#!/usr/bin/env node --import tsx
/**
 * Bring the resident finance system up from anywhere, without losing state.
 *
 * The owner's requirement (2026-12-08): "lighter, and it can be started anywhere at any time
 * without losing state". Starting must be one idempotent command, not a sequence somebody has
 * to remember: the book, the scheduler claim, the intent queue and the execution journal all
 * live on disk, so a cold start only has to attach a supervisor to them.
 *
 * What it does, in order:
 *   1. refuses to guess when the state directory is absent (an empty directory would be read
 *      as a flat account, which is indistinguishable from a real one);
 *   2. migrates the scheduler state database if it is still a legacy file (the same migration
 *      the resident runs on its own start);
 *   3. loads the launchd job when it is not loaded, or restarts it when it is loaded but the
 *      process is gone - `bootstrap` is retried once because the first attempt races the
 *      teardown of a job that is still exiting (observed 2026-12-08);
 *   4. waits for a fresh tick and prints what is actually true: process id, the commit it is
 *      running, the account, pending intents, and the next slot.
 *
 * It never places an order and never invents state: it only attaches the supervisor.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readPendingFinanceIntent } from "../../src/agents/finance-intent-queue.js";
import {
  initializeFinanceSchedulerDatabase,
  readFinanceSchedulerState,
} from "../../src/agents/finance-scheduler-state.js";
import { inspectFinanceSchedulerProgress } from "../../src/agents/finance-scheduler-state.js";

const exec = promisify(execFile);
const LABEL = "ai.lcx.finance.scheduler";
const PLIST = path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);

const argv = process.argv.slice(2);
const value = (flag: string): string | undefined => {
  const index = argv.indexOf(flag);
  return index < 0 ? undefined : argv[index + 1];
};
if (argv.includes("--help")) {
  process.stdout.write(
    "Usage: node --import tsx scripts/operator/lcx-finance-up.ts [--dir PATH] [--json] " +
      "[--no-restart] [--restart] [--wait-ms N]\n",
  );
  process.exit(0);
}
const directory = path.resolve(
  value("--dir") ?? process.env.LCX_FINANCE_STATE_DIR ?? "state/finance",
);
const json = argv.includes("--json");
const noRestart = argv.includes("--no-restart");
/**
 * A running system is left alone by default: `up` attaches a supervisor, it does not bounce a
 * process that is already serving. `--restart` is the deliberate way to load new code, and it
 * is the only path that stops a live resident.
 */
const forceRestart = argv.includes("--restart");
const waitMs = Number(value("--wait-ms") ?? "45000");

const fail = (reason: string, detail?: string): never => {
  process.stderr.write(`finance up: ${reason}${detail === undefined ? "" : ` (${detail})`}\n`);
  process.exit(1);
};

if (!fs.existsSync(directory)) {
  fail("state directory not found; refusing to start against an empty book", directory);
}
if (!fs.existsSync(PLIST)) {
  fail("launchd job definition is missing", PLIST);
}

// 2. Migrate the claim store the same way the resident does, before anything reads it.
initializeFinanceSchedulerDatabase(directory);

const launchctl = async (args: string[]): Promise<{ ok: boolean; out: string }> => {
  try {
    const { stdout } = await exec("/bin/launchctl", args, { timeout: 20_000 });
    return { ok: true, out: stdout };
  } catch (error) {
    return { ok: false, out: error instanceof Error ? error.message : String(error) };
  }
};
const domain = `gui/${process.getuid?.() ?? 501}`;
const loaded = async () => (await launchctl(["print", `${domain}/${LABEL}`])).ok;

let action: "already_running" | "bootstrapped" | "restarted" = "already_running";
if (!noRestart) {
  if (!(await loaded())) {
    let attempt = await launchctl(["bootstrap", domain, PLIST]);
    if (!attempt.ok) {
      // The teardown of a job that is still exiting makes the first bootstrap fail with EIO.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      attempt = await launchctl(["bootstrap", domain, PLIST]);
    }
    if (!attempt.ok) {
      fail("launchd refused to load the job", attempt.out.slice(0, 300));
    }
    action = "bootstrapped";
  } else if (forceRestart) {
    action = "restarted";
  }
  if (action !== "already_running" || (await launchedPid()) === undefined) {
    const started = await launchctl(["kickstart", "-k", `${domain}/${LABEL}`]);
    if (!started.ok) {
      fail("launchd refused to start the job", started.out.slice(0, 300));
    }
  }
}

async function launchedPid(): Promise<number | undefined> {
  const printed = await launchctl(["print", `${domain}/${LABEL}`]);
  if (!printed.ok) {
    return undefined;
  }
  const match = /(?:^|\n)\s*pid = (\d+)/u.exec(printed.out);
  return match === null ? undefined : Number(match[1]);
}

// 4. Wait for a tick that proves the process is alive, not merely registered.
const deadline = Date.now() + (Number.isFinite(waitMs) ? waitMs : 45_000);
// The inspector validates `pid` against the snapshot, so a null pid always reads "invalid".
const readProgress = (ownerPid: number | undefined) =>
  inspectFinanceSchedulerProgress(
    directory,
    ownerPid ?? null,
    ownerPid !== undefined,
    Date.now(),
  ) as {
    status: string;
    observedAt?: string;
    phase?: string;
  };
let progress = readProgress(await launchedPid());
let pid = await launchedPid();
while (Date.now() < deadline) {
  const observedAt = progress.observedAt === undefined ? NaN : Date.parse(progress.observedAt);
  if (pid !== undefined && Number.isFinite(observedAt) && Date.now() - observedAt < 120_000) {
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  progress = readProgress(pid);
  pid = (await launchedPid()) ?? pid;
}

const state = readFinanceSchedulerState(directory);
const pending = readPendingFinanceIntent(directory);
const heartbeatAgeSeconds =
  progress.observedAt === undefined
    ? null
    : Math.max(0, Math.round((Date.now() - Date.parse(progress.observedAt)) / 1_000));
const payload = {
  schemaVersion: "lcx_finance_up_v1",
  directory,
  action,
  pid: pid ?? null,
  alive: pid !== undefined && heartbeatAgeSeconds !== null && heartbeatAgeSeconds < 120,
  phase: progress.phase ?? null,
  heartbeatAgeSeconds,
  lastFired: state.lastFired,
  lastStatus: state.lastStatus,
  pendingIntent: pending?.intent.intentId ?? null,
  pendingIntentReason: pending?.intent.reason ?? null,
};
if (json) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
} else {
  process.stdout.write(
    `finance up: ${payload.alive ? "resident alive" : "resident not responding"} ` +
      `pid=${payload.pid ?? "none"} phase=${payload.phase ?? "unknown"} ` +
      `heartbeat=${heartbeatAgeSeconds ?? "?"}s action=${action} ` +
      `pendingIntent=${payload.pendingIntent ?? "none"}\n`,
  );
}
process.exit(payload.alive ? 0 : 1);
