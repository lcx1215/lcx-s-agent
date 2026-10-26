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
import { closeSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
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

type ServicePlist = {
  ProgramArguments: string[];
  EnvironmentVariables?: Record<string, string>;
  WorkingDirectory?: string;
  StandardOutPath?: string;
  StandardErrorPath?: string;
};

/** What a relaunch attempt actually did, not what it intended to do. */
export type ServiceLaunch = Readonly<{
  pid: number;
  /** Set when the program could not be executed at all (spawn emitted `error`). */
  spawnError?: string;
  /** Set when the child was already gone at the end of the observation window. */
  exitedEarly?: Readonly<{ code: number | null; signal: string | null }>;
  /** Last lines the service wrote before dying, when a log path was declared. */
  stderrTail?: string;
  /** Where this child's output went and where its own bytes start, for later reads. */
  stderrLog?: string;
  stderrOffset?: number;
}>;

export const SERVICE_LAUNCH_OBSERVE_MS = 2_500;

/**
 * A relaunch is proven by the *service*, not by the launcher: tsx spawns the real
 * service as a grandchild, and a cold start has been measured near a minute. A launch
 * still unproven after this grace is treated as never having come up.
 */
export const SERVICE_BOOT_CONFIRM_MS = 90_000;
const STDERR_TAIL_BYTES = 4_096;

function readServicePlist(service: WatchdogService): ServicePlist {
  const plistPath = join(homedir(), "Library", "LaunchAgents", service.plist);
  return JSON.parse(
    execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath], {
      encoding: "utf8",
    }),
  ) as ServicePlist;
}

/** Size of a log before a launch, so a tail read covers only what that child wrote. */
function logSize(path: string | undefined): number {
  if (!path) {
    return 0;
  }
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * Last non-empty lines of a log, for one attributable line in the watchdog log.
 * `fromByte` excludes earlier writers: the scheduler's error log is also fed by
 * launchd's own failing attempts, and without an offset those foreign lines were
 * reported as the relaunched service's last words.
 */
export function readLogTail(path: string | undefined, lines = 6, fromByte = 0): string | undefined {
  if (!path) {
    return undefined;
  }
  try {
    const size = statSync(path).size;
    const start = Math.max(fromByte, 0);
    if (size <= start) {
      return undefined;
    }
    const length = Math.min(STDERR_TAIL_BYTES, size - start);
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, "r");
    try {
      readSync(fd, buffer, 0, length, size - length);
    } finally {
      closeSync(fd);
    }
    const text = buffer
      .toString("utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .slice(-lines)
      .join(" | ");
    return text.length > 0 ? text.slice(0, 600) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One line that explains a failed relaunch, or null when it took. A relaunch is only
 * "taken" when the child is still alive at the end of the observation window: a pid
 * alone proves nothing, because a wrapper that cannot load the service exits in
 * milliseconds and leaves the loop dead while the log says "relaunched".
 */
export function describeLaunchFailure(launch: ServiceLaunch): string | null {
  if (launch.spawnError) {
    return `spawn failed: ${launch.spawnError}`;
  }
  if (launch.exitedEarly) {
    const reason = launch.exitedEarly.signal
      ? `signal ${launch.exitedEarly.signal}`
      : `code ${launch.exitedEarly.code ?? "unknown"}`;
    return `exited during boot (${reason})${launch.stderrTail ? `: ${launch.stderrTail}` : ""}`;
  }
  return null;
}

/** True when launchd owns this label in the login session, so it must do the restarting. */
export function launchdDomainTarget(label: string): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  return `gui/${uid}/${label}`;
}

export function launchdOwns(label: string): boolean {
  try {
    execFileSync("/bin/launchctl", ["print", launchdDomainTarget(label)], {
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 3_000,
    });
    return true;
  } catch {
    return false;
  }
}

/** A launch nobody needed to make: the service was already running when we looked. */
function alreadyRunningLaunch(service: WatchdogService): ServiceLaunch {
  const json = readServicePlist(service);
  return Object.freeze({
    pid: -1,
    ...(json.StandardErrorPath ? { stderrLog: json.StandardErrorPath } : {}),
    stderrOffset: logSize(json.StandardErrorPath),
  });
}

/**
 * `kickstart` alone is a no-op while the job is running — including a job whose
 * process is hung before it ever wrote a pid file. Verified 2026-10-24: a scheduler
 * sat unevidenced for an hour while launchd reported it running and every plain
 * kickstart changed nothing. The forced form is used only when the service has no
 * liveness evidence, so the original `-k` race (replacing a process that is still
 * releasing the scheduler lock) cannot recur: an evidenced process gets the plain form.
 */
export function launchdRestartArgs(label: string, evidencedRunning: boolean): string[] {
  return evidencedRunning
    ? ["kickstart", launchdDomainTarget(label)]
    : ["kickstart", "-k", launchdDomainTarget(label)];
}

/**
 * Whether a failed `launchctl` call is our own timeout rather than a launch that did not
 * take. `kickstart` blocks until the job is running, so a cold tsx boot can outlive the
 * wait; killing the command does not cancel launchd's spawn. Verified 2026-10-26: two
 * timeouts in a row were reported as "launch did not take" and the retry raced the
 * identity file of a scheduler that was in fact booting normally.
 */
export function isLaunchctlTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return (
    (error as NodeJS.ErrnoException).code === "ETIMEDOUT" ||
    (error as { killed?: boolean }).killed === true
  );
}

/**
 * Restart through whichever owner exists. launchd and a direct spawn must never both
 * run: launchd's KeepAlive starts the service the moment it exits, so a direct spawn
 * afterwards is a duplicate that fights for the scheduler lock or the port.
 *
 * The launchd path deliberately uses plain `kickstart` for an evidenced service, never
 * `kickstart -k`: the forced form starts a replacement while the old process is still
 * shutting down and still holds the scheduler lock, so the replacement dies on the lock
 * and the next attempt kills whichever instance had recovered (verified 2026-10-24).
 * The caller stops the old process first and waits for it to exit.
 */
export async function restartService(
  service: WatchdogService,
  options: { observeMs?: number; stoppedProcess?: boolean } = {},
): Promise<ServiceLaunch> {
  if (!launchdOwns(service.label)) {
    // A failed launchd probe or a peer that just won the race must not be answered with
    // a second copy: if the service is demonstrably up, this launch is already done.
    if (serviceRunning(service)) {
      return alreadyRunningLaunch(service);
    }
    return relaunchFromPlist(service, options);
  }
  const json = readServicePlist(service);
  const stderrOffset = logSize(json.StandardErrorPath);
  // A caller that just stopped the process must not force: launchd has already started
  // the replacement and forcing would kill it before it can acquire the lock. Only an
  // instance nobody stopped and that has no evidence is a hung job worth replacing.
  const plain = options.stoppedProcess === true || serviceRunning(service);
  try {
    execFileSync("/bin/launchctl", launchdRestartArgs(service.label, plain), {
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 5_000,
    });
  } catch (error) {
    // A timeout only means we stopped waiting; launchd may still be starting the job, so
    // fall through to the caller's identity wait instead of reporting a failed launch.
    if (!isLaunchctlTimeout(error)) {
      return {
        pid: -1,
        spawnError: `launchctl kickstart failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }
  const observeMs = options.observeMs ?? SERVICE_LAUNCH_OBSERVE_MS;
  if (observeMs > 0) {
    await sleep(observeMs);
  }
  // launchd owns the pid; the caller proves the launch by the service, not by this.
  return Object.freeze({
    pid: -1,
    ...(json.StandardErrorPath ? { stderrLog: json.StandardErrorPath } : {}),
    stderrOffset,
  });
}

/**
 * Relaunch a service detached, with its plist's exact argv, env and log paths, session
 * injections stripped, and its own output no longer discarded.
 *
 * Verified 2026-10-24: `stdio: ["ignore","ignore","ignore"]` hid every early death —
 * the watchdog logged "relaunched pid=98331" three times while the loop stayed dead,
 * because the service wrote its reason and nobody could read it. The plist already
 * names its log files; they are the attribution channel and are now used.
 */
export async function relaunchFromPlist(
  service: WatchdogService,
  options: { observeMs?: number } = {},
): Promise<ServiceLaunch> {
  const json = readServicePlist(service);
  const [program, ...args] = json.ProgramArguments;
  const env: NodeJS.ProcessEnv = { ...process.env, ...json.EnvironmentVariables };
  for (const key of Object.keys(env)) {
    if (key === "NODE_OPTIONS" || key.startsWith("WORKBUDDY") || key.startsWith("CLAUDE")) {
      delete env[key];
    }
  }
  env.NODE_OPTIONS = "";

  const openLog = (path: string | undefined): number | "ignore" => {
    if (!path) {
      return "ignore";
    }
    try {
      return openSync(path, "a");
    } catch {
      // An unwritable log path must not stop the relaunch; it only costs attribution.
      return "ignore";
    }
  };
  const stdoutFd = openLog(json.StandardOutPath);
  const stderrFd = openLog(json.StandardErrorPath);
  // Snapshot before spawn: only bytes written after this belong to this child.
  const stderrOffset = logSize(json.StandardErrorPath);

  let spawnError: string | undefined;
  let exited: { code: number | null; signal: string | null } | undefined;
  const child = (() => {
    try {
      return spawn(program, args, {
        cwd: json.WorkingDirectory,
        env,
        detached: true,
        stdio: ["ignore", stdoutFd, stderrFd],
      });
    } finally {
      // The child holds its own descriptors; the parent's copies close immediately.
      for (const fd of [stdoutFd, stderrFd]) {
        if (typeof fd === "number") {
          try {
            closeSync(fd);
          } catch {
            // Already closed.
          }
        }
      }
    }
  })();
  child.on("error", (error) => {
    spawnError = `${error.name}: ${error.message}`;
  });
  child.on("exit", (code, signal) => {
    exited = { code, signal };
  });
  child.unref();
  const pid = child.pid ?? -1;

  const observeMs = options.observeMs ?? SERVICE_LAUNCH_OBSERVE_MS;
  if (pid > 0 && observeMs > 0) {
    await sleep(observeMs);
  }
  if (spawnError) {
    return { pid, spawnError };
  }
  if (exited !== undefined) {
    const tail = readLogTail(json.StandardErrorPath, 6, stderrOffset);
    return Object.freeze({
      pid,
      exitedEarly: exited,
      ...(tail ? { stderrTail: tail } : {}),
      ...(json.StandardErrorPath ? { stderrLog: json.StandardErrorPath } : {}),
      stderrOffset,
    });
  }
  return Object.freeze({
    pid,
    ...(json.StandardErrorPath ? { stderrLog: json.StandardErrorPath } : {}),
    stderrOffset,
  });
}

/** True when the service is running under some pid, whoever launched it. */
function serviceRunning(service: WatchdogService): boolean {
  const pid = readPidFile(service.pidFile);
  if (pid !== null && processAlive(pid)) {
    return true;
  }
  if (service.port !== undefined) {
    const holder = portHolderPid(service.port);
    if (holder !== null && processAlive(holder)) {
      return true;
    }
  }
  return false;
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
  // A launch waiting to be proven by the service itself, not by its launcher pid.
  const pendingLaunch = new Map<string, { at: number; log?: string; offset: number }>();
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
      // Reconcile the launch that is still being proven: a launcher pid says nothing
      // about the service, and a cold tsx start can take most of a minute.
      const pending = pendingLaunch.get(service.label);
      if (pending) {
        if (serviceRunning(service)) {
          pendingLaunch.delete(service.label);
          log(`${service.label}: launch confirmed; the service is up`);
        } else if (Date.now() - pending.at <= SERVICE_BOOT_CONFIRM_MS) {
          log(`${service.label}: launch unconfirmed; waiting for the service to come up`);
          continue;
        } else {
          const tail = readLogTail(pending.log, 6, pending.offset);
          pendingLaunch.delete(service.label);
          // The throttle this attempt set must not hold a dead service down for
          // five minutes: the launch is over and it did not produce a service.
          lastRelaunch.delete(service.label);
          log(
            `${service.label}: launch did not come up within ${Math.round(SERVICE_BOOT_CONFIRM_MS / 1000)}s${tail ? `: ${tail}` : ""}`,
          );
        }
      }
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
      // Stop first, whichever owner exists: a replacement that starts while the old
      // process still holds the scheduler lock dies on the lock, and the next attempt
      // would kill whichever instance had recovered.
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
        const launch = await restartService(service, {
          stoppedProcess: action === "restart",
        });
        const failure = describeLaunchFailure(launch);
        if (failure) {
          // Both slots supervise the same services, so a simultaneous relaunch is
          // normal: one wins the scheduler lock, the other must not report an outage
          // for a service that is demonstrably up. Only a still-down service is a
          // failure, and only that retries on the next tick.
          if (serviceRunning(service)) {
            log(
              `${service.label}: another launcher won the race (pid=${launch.pid}); service is up`,
            );
          } else {
            // A launch that did not take must not enter the crash-loop backoff: the
            // service is still down and a transient cause (a lock still being released)
            // is exactly what the next tick can fix. The failure text is the evidence.
            log(`${service.label}: relaunch did not take (pid=${launch.pid}): ${failure}`);
          }
        } else {
          pendingLaunch.set(service.label, {
            at: Date.now(),
            ...(launch.stderrLog ? { log: launch.stderrLog } : {}),
            offset: launch.stderrOffset ?? 0,
          });
          lastRelaunch.set(service.label, Date.now());
          lastHealthyAt.set(service.label, Date.now());
          log(
            `${service.label}: ${action === "restart" ? "restarted" : "dead; relaunched"} pid=${launch.pid}`,
          );
        }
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
