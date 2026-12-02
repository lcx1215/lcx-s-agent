#!/usr/bin/env node
/**
 * Model trajectory.
 *
 * Operator script. Read the source for its side effects; the central harness only
 * invokes the read-only owner subset declared in tool-registry.ts.
 */
import { pathToFileURL } from "node:url";
import { summarizeModelRequestTrajectoryFile } from "../../src/agents/model-request-trajectory.js";

export async function runModelRequestTrajectoryCli() {
  const summary = await summarizeModelRequestTrajectoryFile();
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runModelRequestTrajectoryCli().catch(() => {
    process.stderr.write("model request metadata summary failed\n");
    process.exitCode = 1;
  });
}
