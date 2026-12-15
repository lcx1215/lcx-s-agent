/**
 * Is the finance plane wired end to end? Command line form of `readFinanceLinkHealth`.
 *
 * Read-only, and exit 1 when a check fails, so it can be run by something that acts on the
 * answer. The checks themselves live in `src/agents/finance-link-health.ts` because the daily
 * cycle reports them too: an operator who has to remember to run this is an operator who finds
 * out late.
 */

import fs from "node:fs";
import path from "node:path";
import { readFinanceLinkHealth } from "../../src/agents/finance-link-health.js";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";
import { applyConfigEnvVars } from "../../src/config/env-vars.js";
import { loadConfig } from "../../src/config/io.js";

function argValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

/**
 * The venue check is scoped: a non-Alpaca book must not be read with retired Alpaca
 * credentials. The library already skips its Alpaca-only checks when it is told the venue;
 * this CLI is the only caller, so it must pass the resident's actual venue. Without it,
 * every moomoo deployment reports four spurious FAILs from a retired Alpaca lane.
 * Explicit --venue wins; otherwise read the resident's own status, never hardcode.
 */
function resolveVenue(explicit: string | undefined, directory: string): string | undefined {
  if (explicit?.trim()) {
    return explicit.trim();
  }
  try {
    const status = JSON.parse(
      fs.readFileSync(path.join(directory, "resident-status.json"), "utf8"),
    ) as { venue?: unknown };
    return typeof status.venue === "string" && status.venue.trim()
      ? status.venue.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const directory = argValue(args, "--dir");
  if (!directory?.trim()) {
    applyConfigEnvVars(loadConfig());
  }
  const stateDir = resolveFinanceStateDir({ directory }).directory;
  const venue = resolveVenue(argValue(args, "--venue"), stateDir);
  const health = await readFinanceLinkHealth({ directory, ...(venue ? { venue } : {}) });

  if (json) {
    process.stdout.write(`${JSON.stringify(health, null, 2)}\n`);
  } else {
    for (const check of health.checks) {
      const mark =
        check.severity === "error" ? "FAIL" : check.severity === "warn" ? "warn" : " ok ";
      process.stdout.write(`${mark}  ${check.id.padEnd(25)}${check.summary}\n`);
    }
    process.stdout.write(`\n${health.nextAction}\n`);
  }

  if (!health.ok) {
    process.exitCode = 1;
  }
}

await main();
