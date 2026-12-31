/**
 * One readable status surface for the resident finance loop.
 *
 * It composes the existing owners (scheduler status, position ledger, broker
 * reconciliation, outcome feedback, trade journal, wake queue) into a short receipt.
 * It reads and optionally writes only its own status file; it never places orders,
 * changes policy, or restarts a service.
 *
 * Usage: node --import tsx scripts/operator/lcx-finance-resident-status.ts [--json] [--write] [--dir PATH]
 */
import fs from "node:fs";
import path from "node:path";
import { buildFinanceContextPack } from "../../src/agents/finance-context-pack.js";
import { inspectFinanceEvidencePlane } from "../../src/agents/finance-evidence-plane.js";
import { readFinanceSchedulerWakes } from "../../src/agents/finance-scheduler-ledger.js";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";
import { inspectFinanceSchedulerStatus } from "./lcx-finance-scheduler.js";

const RESIDENT_STATUS_FILENAME = "resident-status.json";

type Args = {
  json: boolean;
  write: boolean;
  directory?: string;
};

function parseArgs(argv: readonly string[]): Args {
  const args: Args = { json: false, write: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      args.json = true;
    } else if (arg === "--write") {
      args.write = true;
    } else if (arg === "--dir") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--dir requires a path");
      }
      args.directory = value;
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}

function readResearchScope(directory: string): { accountId?: string; venue?: string } {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(directory, "scheduler-research-portfolio-context.json"), "utf8"),
    );
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      return {
        ...(typeof record.accountId === "string" && record.accountId.trim()
          ? { accountId: record.accountId.trim() }
          : {}),
        ...(record.venue === "moomoo" || record.venue === "alpaca" || record.venue === "paper"
          ? { venue: record.venue }
          : {}),
      };
    }
  } catch {}
  return {};
}

function asText(value: unknown, fallback = "unknown"): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function moneyLine(
  money:
    | { status: "reconciled"; blocking: false }
    | { status: "explained"; blocking: false; reason: string }
    | { status: "unresolved"; blocking: true; reason: string }
    | { status: "unavailable"; blocking: "unknown"; reason: string },
): string {
  switch (money.status) {
    case "reconciled":
      return "reconciled";
    case "explained":
      return `explained, not blocking (${money.reason})`;
    case "unresolved":
      return `UNRESOLVED, blocking (${money.reason})`;
    case "unavailable":
      return `unavailable, blocking=unknown (${money.reason})`;
  }
}

async function buildStatus(directory: string) {
  const root = resolveFinanceStateDir({ directory });
  const status = inspectFinanceSchedulerStatus(root);
  const scope = readResearchScope(root.directory);
  const progress = status.progress;
  const venue =
    progress.status === "responsive" || progress.status === "stale"
      ? asText(progress.venue)
      : "unknown";
  const lastTickAt =
    progress.status === "responsive" || progress.status === "stale"
      ? asText(progress.observedAt)
      : null;
  const lastTickAgeSeconds =
    lastTickAt === null
      ? null
      : Math.max(0, Math.round((Date.now() - Date.parse(lastTickAt)) / 1_000));
  const accountId = scope.accountId;
  const pack = await buildFinanceContextPack({
    directory: root.directory,
    ...(accountId === undefined ? {} : { accountId }),
    ...(scope.venue === undefined ? {} : { venue: scope.venue }),
    ...(scope.venue === "moomoo"
      ? { moomooMode: venue.endsWith(":live") ? ("live" as const) : ("paper" as const) }
      : {}),
    maxChars: 4_000,
  });
  const wakes = readFinanceSchedulerWakes(root.directory, 10);
  const pendingWakes = wakes.filter((wake) => wake.completedAt === null);
  const nextWake = pendingWakes.toSorted(
    (left, right) => Date.parse(left.dueAt) - Date.parse(right.dueAt),
  )[0];
  const slots = status.slots.map((slot) => ({
    mode: slot.mode,
    time: slot.scheduledTime,
    status: slot.status,
    tried: slot.attemptedDate,
    succeeded: slot.succeededDate,
  }));
  const lastRun = status.lastRun
    ? {
        mode: asText(status.lastRun.mode),
        status: asText(status.lastRun.status),
        at: asText(status.lastRun.firedAt),
        outcome: asText((status.lastRun.execution as Record<string, unknown> | undefined)?.outcome),
      }
    : null;
  const dueSlot = slots.find((slot) => slot.status === "due_unattempted");
  const upcomingSlot = slots.find((slot) => slot.status === "not_due");
  const recentFailure =
    lastRun !== null &&
    lastRun.status === "failed" &&
    Date.now() - Date.parse(lastRun.at) < 24 * 60 * 60 * 1_000;
  const nextAction =
    nextWake !== undefined
      ? `wake ${nextWake.mode} at ${nextWake.dueAt}`
      : pack.moneyReconciliation.status === "unresolved"
        ? "money mismatch blocks new exposure; reconcile before trading"
        : recentFailure
          ? "inspect the last failed run before the next cycle"
          : dueSlot !== undefined
            ? `${dueSlot.mode} ${dueSlot.time} ET is due`
            : upcomingSlot !== undefined
              ? `wait for ${upcomingSlot.mode} ${upcomingSlot.time} ET`
              : (pack.nextActions[0] ?? null);
  return {
    schemaVersion: "lcx_finance_resident_status_v1" as const,
    asOf: new Date().toISOString(),
    boundary: "read_only_status_not_execution_authority",
    executionAuthority: "none" as const,
    pid: status.pid,
    processPresent: status.processPresent,
    venue,
    lastTickAt,
    lastTickAgeSeconds,
    phase:
      progress.status === "responsive" || progress.status === "stale"
        ? asText(progress.phase)
        : "unknown",
    marketSessionPhase: status.marketSessionPhase,
    marketTradeDate: status.marketTradeDate,
    orderPhaseIssue: status.orderPhaseIssue,
    slots,
    lastRun,
    researchConclusion: status.researchConclusion,
    alphaLifecycle: status.alphaLifecycle,
    evidencePlane: await inspectFinanceEvidencePlane(root.directory),
    account: pack.account,
    money: pack.moneyReconciliation,
    positions: pack.positions,
    protection: pack.protection,
    openOrders: pack.openOrders,
    feedback: pack.outcome,
    priorThought: pack.priorThought,
    nextAction,
    pendingWakes: pendingWakes.length,
    nextWakeAt: nextWake?.dueAt ?? null,
  };
}

function renderText(status: Awaited<ReturnType<typeof buildStatus>>): string {
  const account =
    status.account.status === "observed"
      ? `equity=${status.account.equity} cash=${status.account.cash} gross=${status.account.grossExposure}`
      : `unavailable (${status.account.reason})`;
  const positions = status.positions.length
    ? status.positions
        .map(
          (position) =>
            `${position.instrument} ${position.quantity}@${position.averageCost}` +
            (position.markPrice === undefined ? "" : ` mark=${position.markPrice}`),
        )
        .join(", ")
    : "flat";
  const protection =
    status.protection.status === "observed"
      ? `covered=${status.protection.coveredQuantity} uncovered=${status.protection.uncoveredQuantity}`
      : `unavailable (${status.protection.reason})`;
  const prior = status.priorThought
    ? `${status.priorThought.at.slice(0, 10)} ${status.priorThought.instrument} ${status.priorThought.side}: ${status.priorThought.thesis}`
    : "(none)";
  return [
    "LCX FINANCE RESIDENT",
    `as of: ${status.asOf}`,
    `venue: ${status.venue} | phase: ${status.phase} | market: ${status.marketSessionPhase} (${status.marketTradeDate}, phase diagnostic ${status.orderPhaseIssue ?? "none"}; not a dispatch gate) | pid: ${status.pid ?? "none"} (${status.processPresent ? "present" : "absent"})`,
    `last tick: ${status.lastTickAt ?? "unknown"}${status.lastTickAgeSeconds === null ? "" : ` (${status.lastTickAgeSeconds}s ago)`}`,
    `account: ${account}`,
    `positions: ${positions}`,
    `protection: ${protection}`,
    `money: ${moneyLine(status.money)}`,
    `feedback: closed=${status.feedback.closedOutcomeCount} net=${status.feedback.netRealizedPnl} lossStreak=${status.feedback.consecutiveLosses} risk=${status.feedback.riskMultiplier}`,
    `prior thought: ${prior}`,
    `research conclusion: ${status.researchConclusion.available ? `etDate=${status.researchConclusion.etDate} attempt=${status.researchConclusion.attempt} evidence=${status.researchConclusion.evidence} sha256=${status.researchConclusion.sha256.slice(0, 12)} chars=${status.researchConclusion.chars}` : `none (${status.researchConclusion.reason})`}`,
    `alpha lifecycle: active=${status.alphaLifecycle.active} retired=${status.alphaLifecycle.retired} reinstated=${status.alphaLifecycle.reinstated}`,
    `desk linkage: stats->alpha=${status.evidencePlane.linkage.statisticsToAlpha} alpha->backtest=${status.evidencePlane.linkage.alphaToBacktest} backtest->strategy=${status.evidencePlane.linkage.backtestToStrategy} strategy->stats=${status.evidencePlane.linkage.strategyToStatistics} plane=${status.evidencePlane.backtest?.dataFingerprint.slice(0, 24) ?? "none"}@${status.evidencePlane.backtest?.costBps ?? "?"}bps`,
    `relation validation: ${status.evidencePlane.relationValidation ? `evaluated=${status.evidencePlane.relationValidation.evaluated} passed=${status.evidencePlane.relationValidation.passed} rejected=${status.evidencePlane.relationValidation.rejected} asOf=${status.evidencePlane.relationValidation.asOf}` : "none"}`,
    `slots: ${status.slots.map((slot) => `${slot.mode}@${slot.time}=${slot.status}`).join(" | ")}`,
    `last run: ${status.lastRun ? `${status.lastRun.mode} ${status.lastRun.status} ${status.lastRun.at} outcome=${status.lastRun.outcome}` : "(none)"}`,
    `wakes: pending=${status.pendingWakes}${status.nextWakeAt ? ` next=${status.nextWakeAt}` : ""}`,
    `next: ${status.nextAction ?? "(none)"}`,
    `boundary: ${status.boundary}`,
  ].join("\n");
}

const args = parseArgs(process.argv.slice(2));
const directory = args.directory ?? resolveFinanceStateDir().directory;
const status = await buildStatus(directory);
if (args.write) {
  const filename = path.join(directory, RESIDENT_STATUS_FILENAME);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(filename, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600 });
  if (!args.json) {
    process.stdout.write(`written: ${filename}\n`);
  }
}
process.stdout.write(`${args.json ? JSON.stringify(status, null, 2) : renderText(status)}\n`);
