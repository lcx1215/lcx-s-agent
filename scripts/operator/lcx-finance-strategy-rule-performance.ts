import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";
/**
 * Read-only rule-level outcome review.
 *
 * Joins the append-only strategy rule ledger with execution receipts and the
 * position ledger, then reports per-rule actual realized P&L, sample size, evidence
 * strength and a conservative weight/lifecycle proposal. It never writes a rule,
 * places an order or changes an allocation.
 */
import {
  buildFinanceStrategyRulePerformanceFromState,
  writeFinanceStrategyRulePerformance,
} from "../../src/agents/finance-strategy-rule-performance.js";

const USAGE =
  "Usage: node --import tsx scripts/operator/lcx-finance-strategy-rule-performance.ts " +
  "[--json] [--write] [--dir PATH] [--account-id ID] [--venue VENUE] [--as-of ISO]";

type Options = Readonly<{
  json: boolean;
  write: boolean;
  directory?: string;
  accountId?: string;
  venue?: string;
  asOf: string;
}>;

function parseArgs(argv: readonly string[]): Options {
  const options: {
    json: boolean;
    write: boolean;
    directory?: string;
    accountId?: string;
    venue?: string;
    asOf: string;
  } = { json: false, write: false, asOf: new Date().toISOString() };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--write") {
      options.write = true;
    } else if (arg === "--dir") {
      options.directory = argv[++index];
    } else if (arg === "--account-id") {
      options.accountId = argv[++index];
    } else if (arg === "--venue") {
      options.venue = argv[++index];
    } else if (arg === "--as-of") {
      options.asOf = argv[++index] ?? options.asOf;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}\n${USAGE}`);
    }
  }
  if (!Number.isFinite(Date.parse(options.asOf))) {
    throw new Error("--as-of must be an ISO datetime");
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const state = resolveFinanceStateDir(
    options.directory === undefined ? {} : { directory: options.directory },
  );
  const result = await buildFinanceStrategyRulePerformanceFromState({
    directory: state.directory,
    asOf: options.asOf,
    ...(options.accountId === undefined ? {} : { accountId: options.accountId }),
    ...(options.venue === undefined ? {} : { venue: options.venue }),
  });
  if (result.status === "unavailable") {
    const payload = {
      ok: false,
      boundary: "strategy_rule_performance_read_only",
      directory: state.directory,
      resolvedFrom: state.source,
      checkedAt: new Date().toISOString(),
      reason: result.reason,
      liveTouched: false,
      providerConfigTouched: false,
      protectedMemoryTouched: false,
    };
    if (options.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stderr.write(`strategy rule performance unavailable: ${result.reason}\n`);
    }
    process.exitCode = 1;
    return;
  }
  const performance = result.performance;
  const writtenPath = options.write
    ? await writeFinanceStrategyRulePerformance(state.directory, performance)
    : undefined;
  const payload = {
    ok: true,
    boundary: "strategy_rule_performance_read_only",
    directory: state.directory,
    resolvedFrom: state.source,
    writtenPath,
    performance,
    liveTouched: false,
    providerConfigTouched: false,
    protectedMemoryTouched: false,
  };
  if (options.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  process.stdout.write(
    `strategy rule performance asOf=${performance.asOf} account=${performance.accountId ?? "*"} venue=${performance.venue ?? "*"}\n`,
  );
  for (const rule of performance.rules) {
    process.stdout.write(
      `  ${rule.ruleId} state=${rule.state} sample=${rule.sampleSize} pnl=${rule.realizedPnl} ` +
        `action=${rule.suggestedAction} multiplier=${rule.suggestedWeightMultiplier}\n`,
    );
  }
  process.stdout.write(
    `  unattributedPnl=${performance.unattributedRealizedPnl} (${performance.note})\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
