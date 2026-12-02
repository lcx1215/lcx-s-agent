#!/usr/bin/env node
/**
 * Money loop scoreboard.
 *
 * Read-only. Answers the only question the product is paid for: did the capital
 * loop run, place orders, and keep what it earned? The numbers come from the
 * scheduler runs and rule-performance receipts already on disk. This tool has no
 * execution authority, never writes a placement flag and never feeds a gate.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readFinanceTradeJournal } from "../../src/agents/finance-trade-journal.ts";
import type { FinanceTradeJournalEntry } from "../../src/agents/finance-trade-journal.ts";

type JsonRecord = Record<string, unknown>;

type DayRun = {
  etDate?: string;
  mode?: string;
  status?: string;
  execution?: JsonRecord;
  researchPlanRefresh?: JsonRecord;
};

const USAGE = `Usage: node --import tsx scripts/operator/lcx-money-loop.ts [--dir PATH] [--window N] [--json]`;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function parseArgs(argv: readonly string[]): { directory?: string; window: number; json: boolean } {
  let directory: string | undefined;
  let window = 30;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dir") {
      directory = argv[index + 1];
      index += 1;
    } else if (arg === "--window") {
      const parsed = Number(argv[index + 1]);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 400) {
        throw new Error("--window must be an integer between 1 and 400");
      }
      window = parsed;
      index += 1;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { ...(directory ? { directory } : {}), window, json };
}

function readRuns(file: string): DayRun[] {
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .flatMap((line) => {
      try {
        const parsed: unknown = JSON.parse(line);
        return isRecord(parsed) ? [parsed as DayRun] : [];
      } catch {
        return [];
      }
    })
    .filter((run) => run.mode === "day");
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const directory = resolve(
    options.directory ?? process.env.LCX_FINANCE_STATE_DIR?.trim() ?? "state/finance",
  );
  const runs = readRuns(join(directory, "daily-cycle-runs.jsonl")).slice(-options.window);
  const placements = runs.reduce(
    (total, run) => total + (readNumber(run.execution?.reportedPlacements) ?? 0),
    0,
  );
  const intents = runs.reduce(
    (total, run) => total + (readNumber(run.execution?.tradeIntentCount) ?? 0),
    0,
  );
  const refusals = runs.reduce(
    (total, run) => total + (readNumber(run.execution?.refusalCount) ?? 0),
    0,
  );
  const blockers = new Map<string, number>();
  const outcomes = new Map<string, number>();
  let venueSkippedDays = 0;
  for (const run of runs) {
    const blocker = readString(run.execution?.blockReason);
    if (blocker) {
      blockers.set(blocker, (blockers.get(blocker) ?? 0) + 1);
      if (blocker === "venue_unavailable_execution_skipped") {
        venueSkippedDays += 1;
      }
    }
    const outcome = readString(run.execution?.outcome);
    if (outcome) {
      outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
    }
  }
  const performanceFile = join(directory, "strategy-rule-performance-latest.json");
  const performance = existsSync(performanceFile)
    ? (JSON.parse(readFileSync(performanceFile, "utf8")) as JsonRecord)
    : undefined;
  const rules = Array.isArray(performance?.rules)
    ? performance.rules.filter(isRecord).map((rule) => ({
        ruleId: readString(rule.ruleId) ?? "unknown",
        state: readString(rule.state) ?? "unknown",
        sampleSize: readNumber(rule.sampleSize) ?? 0,
        realizedPnl: readNumber(rule.realizedPnl) ?? 0,
        suggestedAction: readString(rule.suggestedAction) ?? "unknown",
      }))
    : [];
  const realizedPnl = rules.reduce((total, rule) => total + rule.realizedPnl, 0);
  const samples = rules.reduce((total, rule) => total + rule.sampleSize, 0);
  const journal = await readFinanceTradeJournal(directory, {
    asOf: new Date().toISOString(),
    limit: 50,
  }).catch(() => []);
  const latestByEntry = new Map<string, FinanceTradeJournalEntry>();
  for (const entry of journal) {
    const current = latestByEntry.get(entry.entryId);
    if (current === undefined || Date.parse(current.at) < Date.parse(entry.at)) {
      latestByEntry.set(entry.entryId, entry);
    }
  }
  const decisionStatuses = [...latestByEntry.values()].reduce(
    (counts, entry) => {
      counts[entry.status] += 1;
      return counts;
    },
    { proposed: 0, filled: 0, refused: 0, closed: 0 },
  );
  const lastDecisionAt = [...latestByEntry.values()]
    .map((entry) => entry.at)
    .toSorted()
    .at(-1);
  const lastRun = runs.at(-1);
  const verdict =
    runs.length === 0
      ? "no_cycle_data"
      : placements === 0
        ? "no_trade_loop"
        : samples === 0
          ? "trading_unmeasured"
          : realizedPnl > 0
            ? "trading_profitable"
            : "trading_unprofitable";
  const receipt = {
    schemaVersion: "lcx_money_loop_v1",
    generatedAt: new Date().toISOString(),
    directory,
    boundary: "read_only_scoreboard_no_execution_authority",
    executionAuthority: "none",
    windowDays: options.window,
    cycles: {
      observed: runs.length,
      lastEtDate: lastRun?.etDate ?? null,
      lastStatus: lastRun?.status ?? null,
      outcomes: [...outcomes.entries()].toSorted((left, right) => right[1] - left[1]),
    },
    orders: {
      intents,
      placed: placements,
      refused: refusals,
    },
    outcomes: {
      realizedPnl,
      samples,
      unattributedRealizedPnl: readNumber(performance?.unattributedRealizedPnl) ?? 0,
      rules,
    },
    decisionLoop: {
      proposed: decisionStatuses.proposed,
      filled: decisionStatuses.filled,
      refused: decisionStatuses.refused,
      closed: decisionStatuses.closed,
      lastAt: lastDecisionAt ?? null,
    },
    // Research exploration is reported separately from trading: the department keeps
    // working when the venue cannot take orders, so "no trades" never hides "still exploring".
    research: {
      lastPlanRefreshOk:
        lastRun === undefined
          ? null
          : ((lastRun.researchPlanRefresh?.ok as boolean | undefined) ?? null),
      lastDelivery:
        (lastRun?.researchPlanRefresh?.delivery as JsonRecord | undefined)?.review === "skipped"
          ? "delivered_unreviewed"
          : (lastRun?.researchPlanRefresh?.delivery as JsonRecord | undefined)?.adopted === true
            ? "adopted"
            : null,
      venueSkippedDays,
    },
    blockers: [...blockers.entries()]
      .toSorted((left, right) => right[1] - left[1])
      .map(([reason, count]) => ({ reason, count })),
    verdict,
  };
  const outputFile = join(directory, "money-loop-latest.json");
  writeFileSync(outputFile, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  if (options.json) {
    console.log(JSON.stringify(receipt, null, 2));
    return;
  }
  console.log(
    `money-loop: ${verdict} | cycles=${runs.length} placed=${placements} intents=${intents} refused=${refusals} samples=${samples} realized=${realizedPnl} decisions=${decisionStatuses.proposed}/${decisionStatuses.filled}/${decisionStatuses.refused} research=${receipt.research.lastDelivery ?? "none"} venueSkipped=${venueSkippedDays}`,
  );
  if (receipt.blockers.length > 0) {
    console.log(`top blocker: ${receipt.blockers[0]?.reason} x${receipt.blockers[0]?.count}`);
  }
  console.log(`written: ${outputFile}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
