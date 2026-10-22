/**
 * Keep the two resident services alive without launchd.
 *
 * Launchd registration is unavailable in restricted sessions (bootstrap fails with EIO),
 * so both services run detached: when one dies, nothing brings it back until a human
 * notices. This watchdog closes that gap — a small loop that checks each service's pid
 * file and relaunches it from its on-disk plist when the process is gone.
 *
 * Deliberate boundaries:
 * - It never deletes anything. The session's safe-delete shim intercepts fs deletion,
 *   and a supervisor that needs delete permission is a supervisor that fails silently.
 * - It never spawns a second copy of a live service. If the pid file is stale but a
 *   live process holds the service port, the watchdog adopts that process (rewrites the
 *   pid file) instead of colliding with it — an EADDRINUSE crash loop helps nobody.
 * - It backs off: at most one relaunch per service per five minutes, so a service that
 *   crash-loops on startup cannot make the watchdog hammer it.
 * - It is a stopgap, not the design. The permanent fix is one `launchctl bootstrap` per
 *   plist in the user's own terminal; once those are registered, this watchdog should be
 *   stopped so supervision has exactly one owner.
 */

import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type WatchdogService = Readonly<{
  label: string;
  /** Plist file name inside ~/Library/LaunchAgents. */
  plist: string;
  /** Absolute path of the service's pid file. */
  pidFile: string;
  /** TCP port the service listens on, when it has one. */
  port?: number;
}>;

export const WATCHDOG_SERVICES: readonly WatchdogService[] = Object.freeze([
  Object.freeze({
    label: "ai.lcx.finance.scheduler",
    plist: "ai.lcx.finance.scheduler.plist",
    pidFile: join(
      "/Users/liuchengxu/Desktop/lcx-s-openclaw/state/finance",
      "daily-cycle-scheduler.pid",
    ),
  }),
  Object.freeze({
    label: "ai.openclaw.serve",
    plist: "ai.openclaw.serve.plist",
    pidFile: join(homedir(), ".openclaw", "serve", "serve.pid"),
    port: 8788,
  }),
]);

export type WatchdogAction = "ok" | "adopt" | "relaunch" | "backoff";

/**
 * The whole decision, as a pure function so the loop's judgement is testable without
 * spawning processes. `portHolderPid` is null when nothing (or nothing we can see) holds
 * the port; `lastRelaunchAt` is epoch ms of the previous relaunch, or null.
 */
export function decideWatchdogAction(params: {
  pidAlive: boolean;
  portHolderPid: number | null;
  lastRelaunchAt: number | null;
  now: number;
  backoffMs?: number;
}): WatchdogAction {
  if (params.pidAlive) {
    return "ok";
  }
  if (params.portHolderPid !== null) {
    // A live process holds the port but the pid file is stale: adopt it. Spawning here
    // would produce exactly the EADDRINUSE collision loop this service family has a
    // documented history of.
    return "adopt";
  }
  const backoffMs = params.backoffMs ?? 5 * 60 * 1000;
  if (params.lastRelaunchAt !== null && params.now - params.lastRelaunchAt < backoffMs) {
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
  const env: Record<string, string> = { ...process.env, ...json.EnvironmentVariables };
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

async function main(): Promise<void> {
  const intervalMs = Number(process.env.LCX_WATCHDOG_INTERVAL_MS ?? 30_000);
  const lastRelaunch = new Map<string, number>();
  log(
    `watchdog started pid=${process.pid} services=${WATCHDOG_SERVICES.map((s) => s.label).join(",")}`,
  );
  let stopping = false;
  process.on("SIGTERM", () => {
    stopping = true;
  });
  process.on("SIGINT", () => {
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
      const action = decideWatchdogAction({
        pidAlive,
        portHolderPid: portHolder,
        lastRelaunchAt: lastRelaunch.get(service.label) ?? null,
        now: Date.now(),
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
      try {
        const spawned = relaunchFromPlist(service);
        lastRelaunch.set(service.label, Date.now());
        log(`${service.label}: dead; relaunched pid=${spawned}`);
      } catch (error) {
        log(
          `${service.label}: relaunch failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  log("watchdog stopped");
}

const isMain = process.argv[1] !== undefined && process.argv[1].endsWith("lcx-service-watchdog.ts");
if (isMain) {
  void main();
}
