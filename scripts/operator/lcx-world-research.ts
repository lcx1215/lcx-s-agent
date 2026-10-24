/**
 * Run the world digest once and persist it where the next reader finds it.
 *
 * Scheduled by the finance scheduler during idle windows (outside the US cash
 * session: nights and weekends), once per ET date, detached — the same shape as
 * premarket research. Writes `<finance state>/world-research-<etDate>.json` plus a
 * latest pointer, with the agent self-assessment attached so the digest and the
 * grade of the run that produced it travel together.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveFinanceCredentialEnv } from "../../src/agents/finance-credential-env.js";
import {
  createFinanceMarketCollectionRegistry,
  resolveFinanceMarketCollectionRegistryOptionsFromEnv,
} from "../../src/agents/finance-market-collection-registry.js";
import {
  collectWorldResearch,
  createWorldResearchCollector,
  WORLD_RESEARCH_ASSETS,
  WORLD_RESEARCH_SCHEMA,
} from "../../src/agents/finance-world-research.js";

export function worldResearchMarkerPath(directory: string, etDate: string): string {
  return path.join(directory, `world-research-${etDate}.json`);
}

export async function runWorldResearchOnce(params: {
  directory: string;
  asOf: string;
  signal?: AbortSignal;
}): Promise<{ writtenPath: string; assetsWithCitations: number }> {
  const adapters = createFinanceMarketCollectionRegistry(
    resolveFinanceMarketCollectionRegistryOptionsFromEnv(resolveFinanceCredentialEnv(process.env)),
  );
  const result = await collectWorldResearch({
    asOf: params.asOf,
    collect: createWorldResearchCollector(adapters),
    signal: params.signal ?? AbortSignal.timeout(180_000),
  });
  fs.mkdirSync(params.directory, { recursive: true });
  const etDate = params.asOf.slice(0, 10);
  const dated = worldResearchMarkerPath(params.directory, etDate);
  const latest = path.join(params.directory, "world-research-latest.json");
  const payload = `${JSON.stringify(result, null, 2)}\n`;
  fs.writeFileSync(dated, payload, { mode: 0o600 });
  fs.writeFileSync(latest, payload, { mode: 0o600 });
  return {
    writtenPath: dated,
    assetsWithCitations: result.assets.filter((entry) => entry.citations.length > 0).length,
  };
}

export async function runWorldResearchCli(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  let directory = process.env.FINANCE_STATE_DIR?.trim() || "";
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dir") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--dir needs the finance state directory");
      }
      directory = value;
      index += 1;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!directory) {
    throw new Error("world research needs --dir or FINANCE_STATE_DIR");
  }
  const asOf = new Date().toISOString();
  const outcome = await runWorldResearchOnce({ directory, asOf });
  if (json) {
    process.stdout.write(
      `${JSON.stringify({
        schemaVersion: WORLD_RESEARCH_SCHEMA,
        asOf,
        assets: WORLD_RESEARCH_ASSETS.length,
        assetsWithCitations: outcome.assetsWithCitations,
        writtenPath: outcome.writtenPath,
      })}\n`,
    );
  } else {
    process.stdout.write(
      `world research asOf=${asOf} assets=${WORLD_RESEARCH_ASSETS.length} withCitations=${outcome.assetsWithCitations} written=${outcome.writtenPath}\n`,
    );
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runWorldResearchCli().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(
        `world research failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    },
  );
}
