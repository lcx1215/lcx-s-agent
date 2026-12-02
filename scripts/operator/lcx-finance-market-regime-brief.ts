/**
 * Deterministic market-regime brief CLI.
 *
 * Reads the append-only bar ledger and writes/prints a close-only market read with
 * no provider or model call. It never places an order and never changes a policy.
 */
import {
  buildFinanceMarketRegimeBrief,
  writeFinanceMarketRegimeBrief,
} from "../../src/agents/finance-market-regime-brief.js";
import { resolveFinanceStateDir } from "../../src/agents/finance-state-dir.js";

const USAGE =
  "Usage: node --import tsx scripts/operator/lcx-finance-market-regime-brief.ts " +
  "[--json] [--write] [--dir PATH] [--as-of ISO] [--instruments CSV]";

type Options = Readonly<{
  json: boolean;
  write: boolean;
  directory?: string;
  asOf: string;
  instruments?: readonly string[];
}>;

function parseArgs(argv: readonly string[]): Options {
  const options: {
    json: boolean;
    write: boolean;
    directory?: string;
    asOf: string;
    instruments?: readonly string[];
  } = { json: false, write: false, asOf: new Date().toISOString() };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--write") {
      options.write = true;
    } else if (arg === "--dir") {
      options.directory = argv[++index];
    } else if (arg === "--as-of") {
      options.asOf = argv[++index] ?? options.asOf;
    } else if (arg === "--instruments") {
      options.instruments = (argv[++index] ?? "")
        .split(",")
        .map((value) => value.trim().toUpperCase())
        .filter(Boolean);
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
  const brief = await buildFinanceMarketRegimeBrief({
    directory: state.directory,
    asOf: options.asOf,
    ...(options.instruments === undefined ? {} : { instruments: options.instruments }),
  });
  const writtenPath = options.write
    ? await writeFinanceMarketRegimeBrief(state.directory, brief)
    : undefined;
  if (options.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          boundary: "market_regime_brief_read_only",
          directory: state.directory,
          resolvedFrom: state.source,
          writtenPath,
          brief,
          liveTouched: false,
          providerConfigTouched: false,
          protectedMemoryTouched: false,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  process.stdout.write(`${brief.text}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
