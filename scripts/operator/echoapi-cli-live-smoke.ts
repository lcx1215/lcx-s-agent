#!/usr/bin/env node
/**
 * Echoapi CLI live smoke.
 *
 * Operator script. Read the source for its side effects; the central harness only
 * invokes the read-only owner subset declared in tool-registry.ts.
 */

import {
  ensureCanonicalEchoApiCli,
  inspectEchoApiCliHealth,
  runEchoApiCliCase,
} from "../../src/agents/echoapi-cli-runner.ts";

function readFlag(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const ciUrl = readFlag(args, "--ci-url");
  if (args.includes("--ensure")) {
    const installation = await ensureCanonicalEchoApiCli();
    process.stdout.write(`${JSON.stringify(installation, null, 2)}\n`);
    return 0;
  }
  if (args.includes("--status")) {
    const health = await inspectEchoApiCliHealth({ outputDir: readFlag(args, "--output-dir") });
    process.stdout.write(`${JSON.stringify(health, null, 2)}\n`);
    return health.installation.status === "available" ? 0 : 1;
  }
  if (!args.includes("--live")) {
    process.stdout.write(
      [
        "echoapi-cli-live-smoke: dry mode (no EchoAPI case executed).",
        "Run pnpm lcx:echoapi:health to inspect local CLI availability and its latest invocation receipt.",
        "Run pnpm lcx:echoapi:ensure to install or reuse the exact CLI in the active LCX state root.",
        "Pass --live --ci-url <EchoAPI CI case URL> to execute one real case iteration.",
        "Pass --live --builtin-public-case to test a real public market snapshot without a CI URL.",
        "The runner sends no webhook, does not inherit secret environment variables, and does not grant finance or trading authority.",
      ].join("\n"),
    );
    process.stdout.write("\n");
    return 0;
  }
  if (!ciUrl && !args.includes("--builtin-public-case")) {
    throw new Error("--ci-url or --builtin-public-case is required with --live");
  }
  const receipt = await runEchoApiCliCase({
    ciUrl,
    builtinPublicCase: args.includes("--builtin-public-case"),
    executable: readFlag(args, "--executable"),
    outputDir: readFlag(args, "--output-dir"),
    timeoutMs: Number(readFlag(args, "--timeout-ms") ?? 15_000),
    retainReport: args.includes("--retain-report"),
    allowExternalHost: args.includes("--allow-external-host"),
  });
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  return receipt.passed ? 0 : 2;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.stderr.write(`echoapi_live_smoke_error: ${(error as Error).message}\n`);
    process.exitCode = 1;
  });
