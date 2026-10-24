/**
 * Standalone resumption / catch-up brief.
 *
 * Builds a read-only observation of holdings, last-known market state, and what
 * happened during the absence window, and writes it next to the finance state.
 * The scheduler also calls this on startup and on a detected gap; this CLI lets a
 * human (or a watchdog) produce one on demand without disturbing the loop.
 *
 * It never trades, never changes a gate, and never calls a live market API.
 */
import fs from "node:fs";
import { latestCompletedWeekdaySessionDate } from "../../src/agents/finance-cycle-schedule.js";
import {
  buildFinanceResumptionBrief,
  isResumptionBriefDue,
  writeFinanceResumptionBrief,
} from "../../src/agents/finance-resumption-brief.js";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";

function parseArgs(argv: readonly string[]): {
  directory?: string;
  asOf?: string;
  trigger: "startup" | "gap" | "forced";
  json: boolean;
  statusOnly: boolean;
} {
  let directory: string | undefined;
  let asOf: string | undefined;
  let trigger: "startup" | "gap" | "forced" = "forced";
  let json = false;
  let statusOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dir") {
      directory = argv[++i];
    } else if (arg === "--as-of") {
      asOf = argv[++i];
    } else if (arg === "--trigger") {
      const value = argv[++i];
      if (value !== "startup" && value !== "gap" && value !== "forced") {
        throw new Error("--trigger must be startup, gap, or forced");
      }
      trigger = value;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--status") {
      statusOnly = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { directory, asOf, trigger, json, statusOnly };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const directory = args.directory ?? resolveFinanceStateDir().directory;
  fs.mkdirSync(directory, { recursive: true });
  const now = new Date().toISOString();
  const sessionDate = latestCompletedWeekdaySessionDate(now);

  if (args.statusOnly) {
    const due = isResumptionBriefDue({ directory, now, sessionDate });
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ directory, due, now, sessionDate })}\n`);
    } else {
      process.stdout.write(`resumption brief due=${due} (session ${sessionDate})\n`);
    }
    return 0;
  }

  const signal = AbortSignal.timeout(120_000);
  const brief = await buildFinanceResumptionBrief({
    directory,
    signal,
    trigger: args.trigger,
    ...(args.asOf ? { asOf: args.asOf } : {}),
  });
  const { jsonPath, markdownPath } = writeFinanceResumptionBrief(directory, brief);
  if (args.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          generatedAt: brief.generatedAt,
          trigger: brief.trigger,
          absenceDurationMs: brief.absence.durationMs,
          positionCount: brief.holdings.positionCount,
          openQuestions: brief.openQuestions.length,
          stalenessFlags: brief.freshness.stalenessFlags,
          jsonPath,
          markdownPath,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    process.stdout.write(`resumption brief written:\n  ${jsonPath}\n  ${markdownPath}\n`);
    process.stdout.write(
      `absence ~${(brief.absence.durationMs / 3_600_000).toFixed(1)}h, holdings=${brief.holdings.positionCount}, openQuestions=${brief.openQuestions.length}\n`,
    );
  }
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.stderr.write(
      `resumption brief failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
