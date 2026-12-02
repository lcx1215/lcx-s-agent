/**
 * Moomoo live-trading readiness self-check (operator CLI).
 *
 * Before flipping the deployment to the moomoo OpenAPI for real-money trading, run this to see
 * exactly which prerequisites are missing — without reaching the broker and without placing a single
 * order. It is a thin, honest wrapper over `checkMoomooReadiness`: every probe is the real one
 * (python3 present, bridge script exists, `moomoo` SDK importable, live arm switch set, OpenD
 * reachable). Exits 0 when ready, 1 when not, so it can gate a deploy or a CI step.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-moomoo-readiness-check.ts [--venue moomoo:live] [--json]
 *        [--opend-host 127.0.0.1] [--opend-port 11111]
 */

import { checkMoomooReadiness } from "../../src/agents/finance-moomoo-readiness.js";
import { isLiveVenue } from "../../src/agents/finance-venue.js";

type CliArgs = {
  venue: string;
  json: boolean;
  openDHost?: string;
  openDPort?: number;
};

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = { venue: "moomoo:live", json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--venue") {
      args.venue = argv[index + 1] ?? args.venue;
      index += 1;
    } else if (arg === "--json") {
      args.json = true;
    } else if (arg === "--opend-host") {
      args.openDHost = argv[index + 1];
      index += 1;
    } else if (arg === "--opend-port") {
      const parsed = Number(argv[index + 1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        args.openDPort = parsed;
      }
      index += 1;
    }
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const report = await checkMoomooReadiness({
    requireLiveArm: isLiveVenue(args.venue),
    ...(args.openDHost ? { openDHost: args.openDHost } : {}),
    ...(args.openDPort !== undefined ? { openDPort: args.openDPort } : {}),
  });

  if (args.json) {
    process.stdout.write(`${JSON.stringify({ venue: args.venue, ...report }, null, 2)}\n`);
    process.exit(report.ready ? 0 : 1);
  }

  process.stdout.write(
    `moomoo readiness for ${args.venue}: ${report.ready ? "READY" : "NOT READY"}\n`,
  );
  for (const check of report.checks) {
    process.stdout.write(`  [${check.ok ? "ok  " : "FAIL"}] ${check.name}: ${check.detail}\n`);
  }
  process.exit(report.ready ? 0 : 1);
}

main().catch((error: unknown) => {
  process.stderr.write(
    `moomoo readiness check crashed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(2);
});
