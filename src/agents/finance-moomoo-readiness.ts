/**
 * Moomoo live-trading readiness gate.
 *
 * The moomoo execution adapter and its Python OpenAPI bridge already exist
 * (`finance-moomoo-execution-adapter.ts`, `finance-moomoo-bridge.ts`,
 * `python/moomoo_bridge.py`). What was missing was a single, honest place that answers
 * "can a moomoo live run even start?" *before* a run reaches the network — and says *which*
 * prerequisite is absent, rather than failing mid-flight with an opaque stack trace.
 *
 * This module checks the environment-level prerequisites only. It performs no trading, reads no
 * account, and never invents a fill. Every probe is injectable so the gate is unit-tested without a
 * real OpenD or SDK.
 *
 * Prerequisites (all must hold for a live moomoo run):
 *  1. `python3` is available (the bridge is a Python process).
 *  2. the bridge script exists at the resolved path.
 *  3. the official `moomoo` OpenAPI SDK can be imported by Python.
 *  4. the live arm switch is set (`LCX_FINANCE_LIVE_EXECUTION=1`).
 *  5. the OpenD gateway is reachable on its host/port (it also owns the login).
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { resolveMoomooPython } from "./finance-moomoo-bridge.js";
import { isLiveVenue, venueBroker } from "./finance-venue.js";

export type MoomooReadinessCheck = Readonly<{
  name: string;
  ok: boolean;
  detail: string;
}>;

export type MoomooReadinessReport = Readonly<{
  ready: boolean;
  checks: readonly MoomooReadinessCheck[];
}>;

export type MoomooReadinessProbe = () => Promise<boolean> | boolean;

export type MoomooReadinessConfig = Readonly<{
  /** Override the bridge script path (defaults to <cwd>/python/moomoo_bridge.py). */
  bridgeScriptPath?: string;
  /** Interpreter that must import `moomoo` (defaults to MOOMOO_BRIDGE_PYTHON or python3). */
  pythonPath?: string;
  /** OpenD gateway host (defaults to MOOMOO_OPENAPI_HOST or 127.0.0.1). */
  openDHost?: string;
  /** OpenD gateway port (defaults to MOOMOO_OPENAPI_PORT or 11111). */
  openDPort?: number;
  /** Require the live arm switch (`LCX_FINANCE_LIVE_EXECUTION=1`). Default true; a `moomoo:paper`
   *  run does not need it (paper is never gated), so `assertMoomooRunReady` sets this from the venue. */
  requireLiveArm?: boolean;
  /** Inject probes for testing; any omitted probe uses its real implementation. */
  probes?: Partial<{
    python3Available: MoomooReadinessProbe;
    bridgeScriptPresent: MoomooReadinessProbe;
    sdkImportable: MoomooReadinessProbe;
    liveArmed: MoomooReadinessProbe;
    openDReachable: MoomooReadinessProbe;
  }>;
}>;

function runProbe(probe: MoomooReadinessProbe): Promise<boolean> {
  try {
    const result = probe();
    return Promise.resolve(result);
  } catch (error) {
    return Promise.resolve(false).then(() => {
      void error;
      return false;
    });
  }
}

/** Resolve the bridge script path: explicit override, else `MOOMOO_BRIDGE_SCRIPT`, else cwd default. */
export function resolveMoomooBridgeScriptPath(config: MoomooReadinessConfig): string {
  return (
    config.bridgeScriptPath ??
    process.env.MOOMOO_BRIDGE_SCRIPT?.trim() ??
    path.join(process.cwd(), "python", "moomoo_bridge.py")
  );
}

async function realPython3Available(config: MoomooReadinessConfig): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const child = spawn(resolveMoomooPython(config.pythonPath), ["--version"], { stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("exit", (code) => resolve(code === 0));
  });
}

async function realBridgeScriptPresent(config: MoomooReadinessConfig): Promise<boolean> {
  try {
    return fs.existsSync(resolveMoomooBridgeScriptPath(config));
  } catch {
    return false;
  }
}

async function realSdkImportable(config: MoomooReadinessConfig): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const child = spawn(resolveMoomooPython(config.pythonPath), ["-c", "import moomoo"], {
      stdio: "ignore",
    });
    child.on("error", () => resolve(false));
    child.on("exit", (code) => resolve(code === 0));
  });
}

function realLiveArmed(): boolean {
  return process.env.LCX_FINANCE_LIVE_EXECUTION === "1";
}

async function realOpenDReachable(config: MoomooReadinessConfig): Promise<boolean> {
  const host = config.openDHost ?? process.env.MOOMOO_OPENAPI_HOST?.trim() ?? "127.0.0.1";
  const port = config.openDPort ?? Number(process.env.MOOMOO_OPENAPI_PORT?.trim() ?? "11111");
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return false;
  }
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port });
    const cleanup = () => {
      socket.removeAllListeners();
      socket.destroy();
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(false);
    }, 2000);
    socket.on("connect", () => {
      clearTimeout(timer);
      cleanup();
      resolve(true);
    });
    socket.on("error", () => {
      clearTimeout(timer);
      cleanup();
      resolve(false);
    });
  });
}

/**
 * Report moomoo live-trading readiness. Every check is named and explained; `ready` is true only
 * when all checks pass. No side effects beyond the (injected or real) probes.
 */
export async function checkMoomooReadiness(
  config: MoomooReadinessConfig = {},
): Promise<MoomooReadinessReport> {
  const probes = config.probes ?? {};
  const requireLiveArm = config.requireLiveArm ?? true;
  const checks: MoomooReadinessCheck[] = [
    {
      name: "python3_available",
      ok: await runProbe(probes.python3Available ?? (() => realPython3Available(config))),
      detail: "python3 interpreter required to run the moomoo OpenAPI bridge",
    },
    {
      name: "bridge_script_present",
      ok: await runProbe(probes.bridgeScriptPresent ?? (() => realBridgeScriptPresent(config))),
      detail: `python/moomoo_bridge.py must exist (resolved: ${resolveMoomooBridgeScriptPath(config)})`,
    },
    {
      name: "moomoo_sdk_importable",
      ok: await runProbe(probes.sdkImportable ?? (() => realSdkImportable(config))),
      detail:
        "official moomoo OpenAPI SDK (`moomoo`, pip package `moomoo-api`) must be importable from python3",
    },
  ];

  // The live arm switch only gates real-money runs; a `moomoo:paper` run is never gated by it, so
  // it is omitted from the check set when not required (paper still needs the SDK/OpenD below).
  if (requireLiveArm) {
    checks.push({
      name: "live_arm_switch",
      ok: await runProbe(probes.liveArmed ?? realLiveArmed),
      detail: "LCX_FINANCE_LIVE_EXECUTION=1 must be set to arm real-money moomoo trading",
    });
  }

  const openDProbe = probes.openDReachable ?? (() => realOpenDReachable(config));
  checks.push({
    name: "opend_reachable",
    ok: await runProbe(openDProbe),
    detail: `OpenD gateway reachable (${config.openDHost ?? process.env.MOOMOO_OPENAPI_HOST ?? "127.0.0.1"}:${config.openDPort ?? process.env.MOOMOO_OPENAPI_PORT ?? "11111"})`,
  });

  const ready = checks.every((check) => check.ok);
  return Object.freeze({ ready, checks });
}

export type MoomooRunGuardResult = Readonly<{
  /** True when the venue is not moomoo (nothing to guard) or moomoo is fully ready. */
  ok: boolean;
  /** Human-readable refusal listing every failed prerequisite; absent when `ok`. */
  refusal?: string;
}>;

/**
 * Startup guard for a moomoo run. Returns `{ ok: true }` for any non-moomoo venue; for a moomoo
 * venue it runs `checkMoomooReadiness` and returns a refusal that names the missing prerequisites
 * when not ready. The live arm switch is required only for a live (real-money) moomoo venue, so a
 * `moomoo:paper` run is not refused over it — but it still needs the SDK and OpenD.
 */
export async function assertMoomooRunReady(
  venue: string,
  config: MoomooReadinessConfig = {},
): Promise<MoomooRunGuardResult> {
  if (venueBroker(venue) !== "moomoo") {
    return Object.freeze({ ok: true });
  }
  const report = await checkMoomooReadiness({ ...config, requireLiveArm: isLiveVenue(venue) });
  if (report.ready) {
    return Object.freeze({ ok: true });
  }
  const failed = report.checks
    .filter((check) => !check.ok)
    .map((check) => `- ${check.name}: ${check.detail}`)
    .join("\n");
  return Object.freeze({
    ok: false,
    refusal: `moomoo run refused: readiness checks failed\n${failed}`,
  });
}
