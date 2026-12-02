/**
 * Alpaca paper maintenance lane.
 *
 * The trading resident is moomoo:paper. The old Alpaca paper positions still carry
 * venue-side GTC stops; this lane keeps them reconciled and marked without opening
 * new exposure. It never places an order and never touches the moomoo venue.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-finance-alpaca-maintenance.ts [--json] [--dir PATH]
 */
import fs from "node:fs/promises";
import { reconcileFinanceBrokerHistory } from "../../src/agents/finance-alpaca-history-reconciliation.js";
import { syncConfiguredAlpacaPaperHistory } from "../../src/agents/finance-alpaca-history-sync.js";
import { refreshFinanceEodBarsAndMarks } from "../../src/agents/finance-daily-cycle.js";
import {
  readFinanceAccountPositionLedger,
  readFinanceLatestBrokerReconciliations,
} from "../../src/agents/finance-position-ledger.js";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";

type Options = Readonly<{
  json: boolean;
  directory: string;
  policyPath?: string;
}>;

const USAGE =
  "Usage: node --import tsx scripts/operator/lcx-finance-alpaca-maintenance.ts [--json] [--dir PATH] [--policy PATH]";

function parseArgs(argv: readonly string[]): Options {
  const options: {
    json: boolean;
    directory?: string;
    policyPath?: string;
  } = { json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--dir") {
      options.directory = argv[index + 1];
      index += 1;
    } else if (arg === "--policy") {
      options.policyPath = argv[index + 1];
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      throw new Error(USAGE);
    } else {
      throw new Error(`unknown argument: ${arg}\n${USAGE}`);
    }
  }
  return {
    json: options.json,
    directory: options.directory ?? resolveFinanceStateDir().directory,
    ...(options.policyPath === undefined ? {} : { policyPath: options.policyPath }),
  };
}

async function main(argv: readonly string[]): Promise<void> {
  const options = parseArgs(argv);
  const asOf = new Date().toISOString();
  const result: Record<string, unknown> = {
    schemaVersion: "lcx_alpaca_maintenance_v1",
    directory: options.directory,
    asOf,
    boundary: "read_only_alpaca_reconciliation_and_marks_no_new_exposure",
    executionAuthority: "none",
  };
  let policyAccountId: string | undefined;
  if (options.policyPath) {
    try {
      const policy = JSON.parse(await fs.readFile(options.policyPath, "utf8")) as Record<
        string,
        unknown
      >;
      policyAccountId = typeof policy.accountId === "string" ? policy.accountId.trim() : undefined;
    } catch (error) {
      result.policyError = error instanceof Error ? error.message : String(error);
    }
  }
  let history: Awaited<ReturnType<typeof syncConfiguredAlpacaPaperHistory>> | undefined;
  try {
    history = await syncConfiguredAlpacaPaperHistory({ directory: options.directory });
    result.history = {
      status: history.status,
      accountId: history.accountId,
      accountReconciliation: history.accountReconciliation,
    };
  } catch (error) {
    result.history = {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const accountId = policyAccountId ?? history?.accountId;
  if (!accountId) {
    result.ok = false;
    result.error = "no Alpaca accountId from policy or history";
  } else {
    result.accountId = accountId;
    try {
      const reconciliation = await reconcileFinanceBrokerHistory(options.directory, accountId);
      const latest = await readFinanceLatestBrokerReconciliations(options.directory, {
        asOf,
        scope: { accountId, venue: "alpaca:paper" },
      });
      const snapshot = latest.records[0]?.snapshot as Record<string, unknown> | undefined;
      const differences = Array.isArray(snapshot?.differences)
        ? snapshot.differences.map(String)
        : [];
      result.reconciliation = {
        historyStatus: reconciliation.historyStatus,
        positionsReconciled: reconciliation.positionsReconciled,
        positionBaselineUsable: reconciliation.positionBaselineUsable,
        warnings: reconciliation.warnings,
        snapshotRef: latest.records[0]?.ref,
        cashDifference: snapshot?.cashDifference,
        differences,
        issues: snapshot?.issues,
        protection: (snapshot?.protection as Record<string, unknown> | undefined)?.coverage,
      };
      const ledger = await readFinanceAccountPositionLedger(
        options.directory,
        { accountId, venue: "alpaca:paper" },
        { signal: AbortSignal.timeout(120_000) },
      );
      const instruments = ledger.ledger.positions
        .filter((position) => position.quantity !== 0)
        .map((position) => position.instrument.toUpperCase())
        .filter((instrument) => /^[A-Z][A-Z0-9.]{0,14}$/u.test(instrument))
        .toSorted();
      result.positions = ledger.ledger.positions
        .filter((position) => position.quantity !== 0)
        .map((position) => ({
          instrument: position.instrument,
          quantity: position.quantity,
          averageCost: position.averageCost,
          markPrice: position.markPrice,
        }));
      result.marks = instruments.length
        ? await refreshFinanceEodBarsAndMarks({
            directory: options.directory,
            asOf,
            instruments,
          })
        : { barsFiled: [], marksFiled: [], unpricedHoldings: [], dataIssues: [] };
      result.ok =
        history?.status === "raw_history_synced" &&
        reconciliation.historyStatus === "reconciled" &&
        reconciliation.positionsReconciled &&
        differences.length === 0;
    } catch (error) {
      result.ok = false;
      result.error = error instanceof Error ? error.message : String(error);
    }
  }
  const text = `${JSON.stringify(result, null, 2)}\n`;
  process.stdout.write(text);
  if (!options.json) {
    process.stderr.write(
      `[alpaca-maintenance] ok=${String(result.ok)} positions=${Array.isArray(result.positions) ? result.positions.length : 0}\n`,
    );
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(
    `alpaca maintenance failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
