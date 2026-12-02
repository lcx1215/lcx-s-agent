#!/usr/bin/env node
/**
 * Cloud preflight.
 *
 * Operator script. Read the source for its side effects; the central harness only
 * invokes the read-only owner subset declared in tool-registry.ts.
 */

import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  parseLinuxMountInfo,
  findLinuxMountInfoEntryForPath,
} from "../../src/infra/linux-mountinfo.js";

type CheckStatus = "pass" | "warn" | "fail";

type Check = {
  id: string;
  status: CheckStatus;
  detail: string;
};

const CLOUD_PREFLIGHT_SCHEMA = "lcx_cloud_preflight_v1" as const;

function isTruthy(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
}

function hasConfiguredSecret(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return Boolean(
    normalized &&
    !normalized.includes("replace_with") &&
    !["changeme", "change-me", "placeholder"].includes(normalized),
  );
}

function absolutePath(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized && path.isAbsolute(normalized) ? path.resolve(normalized) : undefined;
}

function pathWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function canonicalPath(value: string): Promise<string | undefined> {
  const suffix: string[] = [];
  let candidate = path.resolve(value);
  while (true) {
    try {
      const resolved = await fs.realpath(candidate);
      return path.join(resolved, ...suffix);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const parent = path.dirname(candidate);
      if ((code !== "ENOENT" && code !== "ENOTDIR") || parent === candidate) {
        return undefined;
      }
      suffix.unshift(path.basename(candidate));
      candidate = parent;
    }
  }
}

async function pathWithinCanonical(root: string, target: string): Promise<boolean> {
  const [canonicalRoot, canonicalTarget] = await Promise.all([
    canonicalPath(root),
    canonicalPath(target),
  ]);
  return (
    canonicalRoot !== undefined &&
    canonicalTarget !== undefined &&
    pathWithin(canonicalRoot, canonicalTarget)
  );
}

async function writableDirectory(value: string): Promise<boolean> {
  try {
    const stat = await fs.stat(value);
    if (!stat.isDirectory()) {
      return false;
    }
    await fs.access(value, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function readableRegularFile(value: string): Promise<boolean> {
  try {
    const stat = await fs.stat(value);
    if (!stat.isFile()) {
      return false;
    }
    await fs.access(value, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function configMentionsLocalVision(configPath: string | undefined): Promise<boolean> {
  if (!configPath) {
    return false;
  }
  try {
    const contents = await fs.readFile(configPath, "utf8");
    return contents.includes("mlx-vlm/local");
  } catch {
    return false;
  }
}

function checkLocalVisionCloudBoundary(env: NodeJS.ProcessEnv): Check {
  const enabled = isTruthy(env.LCX_LOCAL_VISION_ENABLED);
  if (!enabled) {
    return {
      id: "cloud_local_vision_boundary",
      status: "pass",
      detail: "Apple-only MLX local vision is disabled for this cloud runtime.",
    };
  }
  if (process.platform === "darwin" && process.arch === "arm64") {
    return {
      id: "cloud_local_vision_boundary",
      status: "warn",
      detail:
        "MLX is enabled on Apple Silicon; use this only for a local runtime, not the cloud profile.",
    };
  }
  return {
    id: "cloud_local_vision_boundary",
    status: "fail",
    detail:
      "LCX_LOCAL_VISION_ENABLED is set on a non-Apple runtime; configure a hosted or GPU vision model instead.",
  };
}

async function observedContainerMounts(
  stateDir: string | undefined,
  configPath: string | undefined,
  mountInfo?: string,
): Promise<Check> {
  const unobserved: Check = {
    id: "compose_mounts",
    status: "warn",
    detail: "Container state/workspace mount topology is unavailable; it has not been verified.",
  };
  if (!stateDir || !configPath) {
    return unobserved;
  }
  let text = mountInfo;
  if (text === undefined) {
    try {
      text = await fs.readFile("/proc/self/mountinfo", "utf8");
    } catch {
      return unobserved;
    }
  }
  const entries = parseLinuxMountInfo(text);
  const state = await canonicalPath(stateDir);
  const config = await canonicalPath(configPath);
  const workspace = await canonicalPath(path.join(stateDir, "workspace"));
  if (!entries.length || !state || !config || !workspace) {
    return unobserved;
  }
  const stateMount = findLinuxMountInfoEntryForPath(state, entries);
  if (
    !stateMount ||
    stateMount.mountPoint === "/" ||
    ["overlay", "tmpfs", "ramfs"].includes(stateMount.fsType)
  ) {
    return unobserved;
  }
  if (!(await writableDirectory(workspace))) {
    return {
      id: "compose_mounts",
      status: "fail",
      detail: "The observed workspace is missing, not a directory, or not writable.",
    };
  }
  const coordinates = (target: string) => {
    const mount = findLinuxMountInfoEntryForPath(target, entries);
    return mount
      ? {
          device: mount.device,
          location: path.posix.resolve(mount.root, path.posix.relative(mount.mountPoint, target)),
        }
      : undefined;
  };
  const owner = coordinates(state);
  const actualWorkspace = coordinates(workspace);
  const actualConfig = coordinates(config);
  if (!owner || !actualWorkspace || !actualConfig) {
    return unobserved;
  }
  const matches =
    owner &&
    actualWorkspace &&
    actualConfig &&
    pathWithin(state, config) &&
    owner.device === actualWorkspace.device &&
    owner.device === actualConfig.device &&
    actualWorkspace.location === path.posix.join(owner.location, "workspace") &&
    actualConfig.location ===
      path.posix.resolve(owner.location, path.posix.relative(state, config));
  return {
    id: "compose_mounts",
    status: matches ? "pass" : "fail",
    detail: matches
      ? "Observed container config and workspace map to the canonical state's file and workspace child. Storage durability still requires deployment acceptance."
      : "Observed config/workspace mounts alias or diverge from the canonical state directory.",
  };
}

export async function buildCloudPreflight(
  env: NodeJS.ProcessEnv = process.env,
  options: { mountInfo?: string } = {},
) {
  const stateDir = absolutePath(env.OPENCLAW_STATE_DIR);
  const configPath = absolutePath(env.OPENCLAW_CONFIG_PATH);
  const checks: Check[] = [];

  checks.push(
    isTruthy(env.LCX_CLOUD_RUNTIME)
      ? {
          id: "cloud_runtime_declared",
          status: "pass",
          detail: "LCX_CLOUD_RUNTIME is enabled.",
        }
      : {
          id: "cloud_runtime_declared",
          status: "warn",
          detail:
            "LCX_CLOUD_RUNTIME is not enabled; the process may still be a local/container test.",
        },
  );

  if (!stateDir) {
    checks.push({
      id: "canonical_state_root",
      status: "fail",
      detail: "OPENCLAW_STATE_DIR must be an absolute path in the cloud runtime.",
    });
  } else {
    checks.push({
      id: "canonical_state_root",
      status: "pass",
      detail: `Single canonical state root: ${stateDir}`,
    });
    const writable = await writableDirectory(stateDir);
    checks.push({
      id: "state_root_writable",
      status: writable ? "pass" : "fail",
      detail: writable
        ? "State root exists and is writable."
        : "State root is missing, not a directory, or not writable.",
    });
  }

  if (!configPath) {
    checks.push({
      id: "config_path",
      status: "fail",
      detail: "OPENCLAW_CONFIG_PATH must be an absolute path in the cloud runtime.",
    });
  } else if (stateDir && !(await pathWithinCanonical(stateDir, configPath))) {
    checks.push({
      id: "config_path",
      status: "fail",
      detail:
        "OPENCLAW_CONFIG_PATH is outside OPENCLAW_STATE_DIR; this would create split-brain state.",
    });
  } else {
    const readable = await readableRegularFile(configPath);
    checks.push({
      id: "config_path",
      status: readable ? "pass" : "fail",
      detail: readable
        ? `Config path is inside the canonical state root: ${configPath}`
        : "OPENCLAW_CONFIG_PATH is missing, not a regular file, or not readable.",
    });
  }

  if (env.LCX_CLOUD_MOUNT_LAYOUT === "state-workspace-child-v1") {
    checks.push(await observedContainerMounts(stateDir, configPath, options.mountInfo));
  } else if (env.LCX_CLOUD_MOUNT_LAYOUT) {
    checks.push({
      id: "compose_mounts",
      status: "fail",
      detail: "Unknown cloud mount layout contract.",
    });
  } else {
    const configDir = absolutePath(env.OPENCLAW_CONFIG_DIR);
    const workspaceDir = absolutePath(env.OPENCLAW_WORKSPACE_DIR);
    const workspaceIsNestedInConfig =
      configDir !== undefined &&
      workspaceDir !== undefined &&
      (await pathWithinCanonical(configDir, workspaceDir));
    const configDirOutsideState =
      stateDir !== undefined &&
      configDir !== undefined &&
      !(await pathWithinCanonical(stateDir, configDir));
    const workspaceDirOutsideState =
      stateDir !== undefined &&
      workspaceDir !== undefined &&
      !(await pathWithinCanonical(stateDir, workspaceDir));
    const configCanonical = configDir ? await canonicalPath(configDir) : undefined;
    const workspaceCanonical = workspaceDir ? await canonicalPath(workspaceDir) : undefined;
    const aliasesState = configCanonical !== undefined && configCanonical === workspaceCanonical;
    if (!configDir || !workspaceDir) {
      checks.push({
        id: "compose_mounts",
        status: "warn",
        detail: "Host mount inputs are missing or incomplete; no mount topology has been verified.",
      });
    } else if (aliasesState || configDirOutsideState || workspaceDirOutsideState) {
      checks.push({
        id: "compose_mounts",
        status: "fail",
        detail:
          "Config/workspace mount sources must be distinct, nested under the state root; an alias or external mount would create split-brain state.",
      });
    } else if (
      configDir &&
      workspaceDir &&
      path.resolve(configDir) !== path.resolve(workspaceDir) &&
      !workspaceIsNestedInConfig
    ) {
      checks.push({
        id: "compose_mounts",
        status: "warn",
        detail:
          "OPENCLAW_CONFIG_DIR and OPENCLAW_WORKSPACE_DIR differ; verify they are two mounts of the same canonical state volume, not two state authorities.",
      });
    } else {
      checks.push({
        id: "compose_mounts",
        status: "pass",
        detail: workspaceIsNestedInConfig
          ? "Workspace mount is nested under the canonical config root."
          : "No split config/workspace mount was detected in the runtime environment.",
      });
    }
  }

  checks.push(
    hasConfiguredSecret(env.OPENCLAW_GATEWAY_TOKEN)
      ? {
          id: "gateway_auth_secret",
          status: "pass",
          detail: "Gateway authentication secret is present without printing its value.",
        }
      : {
          id: "gateway_auth_secret",
          status: "fail",
          detail: "OPENCLAW_GATEWAY_TOKEN is missing.",
        },
  );

  checks.push(checkLocalVisionCloudBoundary(env));

  const localRouteInConfig = await configMentionsLocalVision(configPath);
  if (localRouteInConfig && process.platform !== "darwin") {
    checks.push({
      id: "cloud_config_vision_route",
      status: "fail",
      detail:
        "The copied config still selects mlx-vlm/local on a non-Mac runtime; choose a hosted or GPU vision route before cloud start.",
    });
  } else if (localRouteInConfig) {
    checks.push({
      id: "cloud_config_vision_route",
      status: "warn",
      detail:
        "The config selects mlx-vlm/local; this is valid only for the Mac-local profile, not for the cloud cutover.",
    });
  } else {
    checks.push({
      id: "cloud_config_vision_route",
      status: "pass",
      detail: "No Mac-only mlx-vlm/local route was found in the configured file.",
    });
  }

  const status: "ready" | "needs_review" | "blocked" = checks.some(
    (check) => check.status === "fail",
  )
    ? "blocked"
    : checks.some((check) => check.status === "warn")
      ? "needs_review"
      : "ready";
  return {
    schema: CLOUD_PREFLIGHT_SCHEMA,
    status,
    runtime: "cloud",
    stateAuthority: "one_canonical_state_root",
    checks,
  } as const;
}

async function main(): Promise<number> {
  const result = await buildCloudPreflight();
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(
      [
        `status=${result.status}`,
        ...result.checks.map((check) => `${check.status} ${check.id}: ${check.detail}`),
      ].join("\n") + "\n",
    );
  }
  return result.status === "blocked" ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(
      `lcx_cloud_preflight_error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
