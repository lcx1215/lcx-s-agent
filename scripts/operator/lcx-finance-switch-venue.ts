// GATE (memory/finance-system-map.md G4 G7): operator entry point for
// finance-venue-switch.ts. Writes the standing override the resident scheduler reads at the
// top of every fire() call -- see that file for exactly what this does and does not authorize.
//
// Usage:
//   node --import tsx scripts/operator/lcx-finance-switch-venue.ts --dir <state/finance> \
//     --venue moomoo:paper --reason "pause live for the night"
//   node --import tsx scripts/operator/lcx-finance-switch-venue.ts --dir <state/finance> \
//     --venue moomoo:live --reason "paper proof cleared 2026-xx-xx; 25% ramp" --confirm-live
//
// --confirm-live is this script's OWN friction, separate from and in addition to the real
// gate: switching the file to moomoo:live does nothing by itself unless the resident process
// was started with LCX_FINANCE_LIVE_EXECUTION=1. paperProofForLive no longer requires a proven
// paper track record (removed 2026-12-03 by explicit user direction) -- once armed, orders size
// from a time-based capital ramp starting at 25%. This flag only stops a mistyped
// "--venue moomoo:live" from going through unnoticed; it is not a substitute for that authorization.
import path from "node:path";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";
import {
  readMoomooVenueSwitch,
  writeMoomooVenueSwitch,
} from "../../src/agents/finance-venue-switch.js";

function main(): void {
  const argv = process.argv.slice(2);
  const arg = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : argv[i + 1];
  };
  if (argv.includes("--status")) {
    const directory = resolveFinanceStateDir({ directory: arg("--dir") }).directory;
    const current = readMoomooVenueSwitch(directory);
    process.stdout.write(
      current
        ? `${JSON.stringify(current, null, 2)}\n`
        : "no standing switch on file; the resident process uses its startup --venue\n",
    );
    return;
  }
  const venue = arg("--venue");
  const reason = arg("--reason");
  if ((venue !== "moomoo:paper" && venue !== "moomoo:live") || !reason?.trim()) {
    process.stderr.write(
      "usage: --dir <path> --venue moomoo:paper|moomoo:live --reason <text> [--confirm-live]\n",
    );
    process.exitCode = 2;
    return;
  }
  if (venue === "moomoo:live" && !argv.includes("--confirm-live")) {
    process.stderr.write(
      "refusing: switching to moomoo:live requires --confirm-live. This still does nothing " +
        "unless the resident scheduler was started with LCX_FINANCE_LIVE_EXECUTION=1 and the " +
        "paper proof gate has already passed.\n",
    );
    process.exitCode = 2;
    return;
  }
  const directory = resolveFinanceStateDir({ directory: arg("--dir") }).directory;
  const record = writeMoomooVenueSwitch(directory, {
    venue,
    setBy: process.env.USER ?? process.env.LOGNAME ?? "operator",
    reason,
  });
  process.stdout.write(
    `switch written: ${record.venue} (${path.join(directory, "moomoo-venue-switch.json")})\n` +
      "takes effect on the resident scheduler's next day or night attempt; no restart needed.\n",
  );
}

main();
