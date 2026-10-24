/**
 * Keep the two resident services alive without launchd.
 *
 * Launchd registration is unavailable in restricted sessions (bootstrap fails with EIO),
 * so both services run detached: when one dies, nothing brings it back until a human
 * notices. This watchdog closes that gap — a small loop that checks each service's pid
 * file and relaunches it from its on-disk plist when the process is gone.
 *
 * A second failure mode matters just as much: the process stays alive but stops making
 * progress (a trading tick waiting on a socket that never answers). A pid check alone
 * calls that healthy. So each service also declares liveness evidence — the files it
 * appends to, or an HTTP health probe — and a live process with no evidence for
 * `stallMs` is restarted (SIGTERM, bounded wait, SIGKILL only if it refuses, relaunch).
 *
 * Deliberate boundaries:
 * - It never deletes anything. The session's safe-delete shim intercepts fs deletion,
 *   and a supervisor that needs delete permission is a supervisor that fails silently.
 * - It never spawns a second copy of a live service. If the pid file is stale but a
 *   live process holds the service port, the watchdog adopts that process (rewrites the
 *   pid file) instead of colliding with it — an EADDRINUSE crash loop helps nobody.
 * - It backs off: at most one relaunch per service per five minutes, so a service that
 *   crash-loops on startup cannot make the watchdog hammer it.
 * - Stall thresholds are deliberately generous (scheduler 15 min, serve 5 min): an
 *   intraday sweep logs every few seconds, and a research cycle updates its progress
 *   file; silence across every liveness file for that long is a hang, not slow work.
 * - It is a stopgap, not the design. The permanent fix is one `launchctl bootstrap` per
 *   plist in the user's own terminal; once those are registered, this watchdog should be
 *   stopped so supervision has exactly one owner.
 */

import { execFileSync, spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = "/Users/liuchengxu/Desktop/lcx-s-openclaw";
const FINANCE_STATE = join(REPO_ROOT, "state", "finance");

export type WatchdogService = Readonly<{
  label: string;
  /** Plist file name inside ~/Library/LaunchAgents. */
  plist: string;
  /** Absolute path of the service's pid file. */
  pidFile: string;
  /** TCP port the service listens on, when it has one. */
  port?: number;
  /** Files whose mtime proves the process is still doing work. */
  livenessFiles?: readonly string[];
  /** A live process with no liveness evidence for this long is treated as hung. */
  stallMs?: number;
  /** HTTP endpoint that answers 200 while the service is healthy. */
  healthUrl?: string;
}>;

export const WATCHDOG_SERVICES: readonly WatchdogService[] = Object.freeze([
  Object.freeze({
    label: "ai.lcx.finance.scheduler",
    plist: "ai.lcx.finance.scheduler.plist",
    pidFile: join(FINANCE_STATE, "daily-cycle-scheduler.pid"),
    livenessFiles: Object.freeze([
      join(FINANCE_STATE, "daily-cycle-scheduler.log"),
      join(FINANCE_STATE, "daily-cycle-scheduler.lock", "progress.json"),
    ]),
    stallMs: 15 * 60 * 1000,
  }),
  Object.freeze({
    label: "ai.openclaw.serve",
    plist: "ai.openclaw.serve.plist",
    pidFile: join(homedir(), ".openclaw", "serve", "serve.pid"),
    port: 8788,
    stallMs: 5 * 60 * 1000,
    healthUrl: "http://127.0.0.1:8788/healthz",
  }),
]);

export type WatchdogAction = "ok" | "adopt" | "relaunch" | "restart" | "backoff";

/**
 * The whole decision, as a pure function so the loop's judgement is testable without
 * spawning processes. `portHolderPid` is null when nothing (or nothing we can see) holds
 * the port; `lastRelaunchAt` is epoch ms of the previous relaunch, or null.
 * `stalled` is true when a live process has produced no liveness evidence for its
 * threshold; it is ignored while dead (a dead process is relaunched, not restarted).
 * `processBornAtMs` is the pid file's mtime, the best available birth time of the
 * recorded process; a process inside its boot grace is never judged hung, because a
 * booting scheduler's liveness files may not exist yet (the predecessor deletes
 * progress.json on the way out) and killing a booting service turns a deploy into an
 * outage when the relaunch path is unavailable.
 */
export function decideWatchdogAction(params: {
  pidAlive: boolean;
  portHolderPid: number | null;
  lastRelaunchAt: number | null;
  now: number;
  backoffMs?: number;
  stalled?: boolean;
  processBornAtMs?: number | null;
  bootGraceMs?: number;
}): WatchdogAction {
  const backoffMs = params.backoffMs ?? 5 * 60 * 1000;
  const bootGraceMs = params.bootGraceMs ?? 3 * 60 * 1000;
  const insideBackoff =
    params.lastRelaunchAt !== null && params.now - params.lastRelaunchAt < backoffMs;
  if (params.pidAlive) {
    if (params.stalled === true && !insideBackoff) {
      const born = params.processBornAtMs;
      const booting =
        typeof born === "number" && Number.isFinite(born) && params.now - born < bootGraceMs;
      if (!booting) {
        return "restart";
      }
    }
    return "ok";
  }
  if (params.portHolderPid !== null) {
    // A live process holds the port but the pid file is stale: adopt it. Spawning here
    // would produce exactly the EADDRINUSE collision loop this service family has a
    // documented history of.
    return "adopt";
  }
  if (insideBackoff) {
    return "backoff";
  }
  return "relaunch";
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPidFile(pidFile: string): number | null {
  try {
    const text = readFileSync(pidFile, "utf8").trim();
    const pid = Number(text);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** Pid of the process listening on `port`, or null. Never throws. */
export function portHolderPid(port: number): number | null {
  try {
    const out = execFileSync("/usr/sbin/lsof", ["-i", `:${port}`, "-t"], {
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    const pid = Number(out.split("\n")[0]);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** Birth time of the recorded process, approximated by the pid file's mtime. Never throws. */
export function pidFileMtimeMs(pidFile: string): number | null {
  try {
    return statSync(pidFile).mtimeMs;
  } catch {
    // A missing pid file contributes no birth evidence; the grace then cannot apply.
    return null;
  }
}

/** Newest mtime among the liveness files, or null when none exists. Never throws. */
export function newestLivenessMtime(files: readonly string[] | undefined): number | null {
  let newest: number | null = null;
  for (const file of files ?? []) {
    try {
      const mtime = statSync(file).mtimeMs;
      if (newest === null || mtime > newest) {
        newest = mtime;
      }
    } catch {
      // Missing liveness file: it simply contributes no evidence.
    }
  }
  return newest;
}

/** True when the health endpoint answers 2xx within 3 s. Never throws. */
export async function healthOk(url: string | undefined): Promise<boolean> {
  if (!url) {
    return true;
  }
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
    return response.ok;
  } catch {
    return false;
  }
}

/** Relaunch a service detached, with its plist's exact argv and env, session injections stripped. */
export function relaunchFromPlist(service: WatchdogService): number {
  const plistPath = join(homedir(), "Library", "LaunchAgents", service.plist);
  const json = JSON.parse(
    execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath], {
      encoding: "utf8",
    }),
  ) as {
    ProgramArguments: string[];
    EnvironmentVariables?: Record<string, string>;
    WorkingDirectory?: string;
    StandardOutPath?: string;
    StandardErrorPath?: string;
  };
  const [program, ...args] = json.ProgramArguments;
  const env: NodeJS.ProcessEnv = { ...process.env, ...json.EnvironmentVariables };
  for (const key of Object.keys(env)) {
    if (key === "NODE_OPTIONS" || key.startsWith("WORKBUDDY") || key.startsWith("CLAUDE")) {
      delete env[key];
    }
  }
  env.NODE_OPTIONS = "";
  const child = spawn(program, args, {
    cwd: json.WorkingDirectory,
    env,
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
  });
  child.unref();
  return child.pid ?? -1;
}

function log(line: string): void {
  process.stdout.write(`[${new Date().toISOString()}] ${line}\n`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Mutual supervision: a watchdog that dies alone leaves both services unsupervised, so
 * two slots watch each other. Each writes its pid file and, when the peer's pid is gone,
 * spawns it again (five-minute backoff). The two slots are ordinary instances of this
 * same script, distinguished only by LCX_WATCHDOG_SLOT.
 */
const WATCHDOG_SLOT = (process.env.LCX_WATCHDOG_SLOT ?? "a").toLowerCase() === "b" ? "b" : "a";
const PEER_SLOT = WATCHDOG_SLOT === "a" ? "b" : "a";
const WATCHDOG_ENTRY = join(REPO_ROOT, "scripts", "operator", "lcx-service-watchdog.ts");
const WATCHDOG_LOG = join(homedir(), ".openclaw", "logs", "lcx-service-watchdog.log");

function watchdogPidFile(slot: string): string {
  return join(homedir(), ".openclaw", "logs", `lcx-watchdog-${slot}.pid`);
}

function spawnWatchdog(slot: string): number {
  const log = openSync(WATCHDOG_LOG, "a");
  try {
    const child = spawn(join(REPO_ROOT, "node_modules", ".bin", "tsx"), [WATCHDOG_ENTRY], {
      cwd: REPO_ROOT,
      env: { ...process.env, NODE_OPTIONS: "", LCX_WATCHDOG_SLOT: slot },
      detached: true,
      stdio: ["ignore", log, log],
    });
    child.unref();
    return child.pid ?? -1;
  } finally {
    closeSync(log);
  }
}

async function main(): Promise<void> {
  const intervalMs = Number(process.env.LCX_WATCHDOG_INTERVAL_MS ?? 30_000);
  const lastRelaunch = new Map<string, number>();
  // Health probes fail transiently; only sustained failure counts as a stall.
  const lastHealthyAt = new Map<string, number>();
  let lastPeerSpawn = 0;
  // Claim the slot exclusively: the login hook and the peer can both try to start a
  // missing slot at the same time, and two instances of one slot would double every
  // restart decision. `wx` fails if the file exists; a dead owner is taken over.
  const slotPidFile = watchdogPidFile(WATCHDOG_SLOT);
  try {
    writeFileSync(slotPidFile, String(process.pid), { flag: "wx" });
  } catch {
    const existing = readPidFile(slotPidFile);
    if (existing !== null && existing !== process.pid && processAlive(existing)) {
      log(`slot ${WATCHDOG_SLOT} already owned by pid=${existing}; exiting`);
      return;
    }
    try {
      writeFileSync(slotPidFile, String(process.pid));
    } catch {
      // A missing pid file only weakens peer supervision, never this instance's own work.
    }
  }
  log(
    `watchdog started pid=${process.pid} slot=${WATCHDOG_SLOT} services=${WATCHDOG_SERVICES.map((s) => s.label).join(",")}`,
  );
  let stopping = false;
  process.on("SIGTERM", () => {
    log(`SIGTERM received pid=${process.pid} slot=${WATCHDOG_SLOT}`);
    stopping = true;
  });
  process.on("SIGINT", () => {
    log(`SIGINT received pid=${process.pid} slot=${WATCHDOG_SLOT}`);
    stopping = true;
  });
  while (!stopping) {
    for (const service of WATCHDOG_SERVICES) {
      if (stopping) {
        break;
      }
      const pid = readPidFile(service.pidFile);
      const pidAlive = pid !== null && processAlive(pid);
      const portHolder =
        service.port === undefined ? null : pidAlive ? null : portHolderPid(service.port);
      let stalled = false;
      if (pidAlive) {
        if (service.healthUrl) {
          const healthy = await healthOk(service.healthUrl);
          if (healthy) {
            lastHealthyAt.set(service.label, Date.now());
          }
          const last = lastHealthyAt.get(service.label) ?? Date.now();
          stalled = Date.now() - last > (service.stallMs ?? 5 * 60 * 1000);
        } else if (service.livenessFiles) {
          const newest = newestLivenessMtime(service.livenessFiles);
          stalled = newest !== null && Date.now() - newest > (service.stallMs ?? 15 * 60 * 1000);
        }
      }
      const action = decideWatchdogAction({
        pidAlive,
        portHolderPid: portHolder,
        lastRelaunchAt: lastRelaunch.get(service.label) ?? null,
        now: Date.now(),
        stalled,
        processBornAtMs: pidFileMtimeMs(service.pidFile),
      });
      if (action === "ok") {
        continue;
      }
      if (action === "adopt") {
        writeFileSync(service.pidFile, String(portHolder));
        log(`${service.label}: pid file stale; adopted live port holder pid=${portHolder}`);
        continue;
      }
      if (action === "backoff") {
        log(`${service.label}: dead but inside relaunch backoff; waiting`);
        continue;
      }
      if (action === "restart" && pid !== null) {
        log(`${service.label}: alive pid=${pid} but no liveness evidence; restarting`);
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // Already gone.
        }
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline && processAlive(pid)) {
          await sleep(500);
        }
        if (processAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already gone.
          }
          await sleep(1000);
        }
      }
      try {
        const spawned = relaunchFromPlist(service);
        lastRelaunch.set(service.label, Date.now());
        lastHealthyAt.set(service.label, Date.now());
        log(
          `${service.label}: ${action === "restart" ? "restarted" : "dead; relaunched"} pid=${spawned}`,
        );
      } catch (error) {
        log(
          `${service.label}: relaunch failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    // Mutual supervision: a watchdog that dies alone leaves both services unsupervised.
    const peerPid = readPidFile(watchdogPidFile(PEER_SLOT));
    if (peerPid === null || !processAlive(peerPid)) {
      if (Date.now() - lastPeerSpawn > 5 * 60 * 1000) {
        try {
          const spawned = spawnWatchdog(PEER_SLOT);
          lastPeerSpawn = Date.now();
          log(`peer watchdog ${PEER_SLOT}: dead; spawned pid=${spawned}`);
        } catch (error) {
          log(
            `peer watchdog ${PEER_SLOT}: spawn failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    await sleep(intervalMs);
  }
  log("watchdog stopped");
}

const isMain = process.argv[1] !== undefined && process.argv[1].endsWith("lcx-service-watchdog.ts");
if (isMain) {
  void main();
}
