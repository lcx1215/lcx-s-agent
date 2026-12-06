import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAnalysis } from "../../scripts/operator/lcx-analysis-run.ts";

// These exercise the real interpreter, because the whole point of the tool is
// "the system can actually compute and draw". A mock would prove nothing.
const tempHome = path.join(os.tmpdir(), `lcx-analysis-test-${Date.now()}`);

describe("analysis_run executor", () => {
  beforeEach(async () => {
    process.env.OPENCLAW_HOME = tempHome;
    await fs.mkdir(tempHome, { recursive: true });
  });

  afterEach(async () => {
    delete process.env.OPENCLAW_HOME;
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it("runs python, prints results, and collects written artifacts", async () => {
    const receipt = await runAnalysis(
      [
        "import json",
        "rows = [1, 4, 9, 16]",
        "print('sum=' + str(sum(rows)))",
        "with open('out.json', 'w') as f:",
        "    json.dump({'rows': rows}, f)",
        "open('notes.txt', 'w').write('hello')",
      ].join("\n"),
      { timeoutMs: 30_000 },
    );

    expect(receipt.ok).toBe(true);
    expect(receipt.exitCode).toBe(0);
    expect(receipt.stdoutTail).toContain("sum=30");
    const names = receipt.artifacts.map((a) => a.name).toSorted();
    expect(names).toContain("out.json");
    expect(names).toContain("notes.txt");
    const json = receipt.artifacts.find((a) => a.name === "out.json");
    expect(json?.kind).toBe("json");
    expect(json?.bytes).toBeGreaterThan(0);
  });

  it("reports a python error without pretending success", async () => {
    const receipt = await runAnalysis("raise ValueError('boom')", { timeoutMs: 30_000 });
    expect(receipt.ok).toBe(false);
    expect(receipt.exitCode).not.toBe(0);
    expect(receipt.stderrTail).toContain("ValueError");
  });

  it("refuses empty code instead of running a no-op", async () => {
    const receipt = await runAnalysis("   ", { timeoutMs: 5_000 });
    expect(receipt.ok).toBe(false);
    expect(receipt.stderrTail).toContain("empty code");
  });

  it("kills a runaway script and reports timedOut", async () => {
    const receipt = await runAnalysis("while True:\n    pass", { timeoutMs: 1_000 });
    expect(receipt.ok).toBe(false);
    expect(receipt.timedOut).toBe(true);
  }, 20_000);

  it("writes an audit receipt for every run", async () => {
    await runAnalysis("print('audited')", { timeoutMs: 30_000 });
    const audit = await fs.readFile(
      path.join(tempHome, "workspace", "logs", "analysis-runs.jsonl"),
      "utf8",
    );
    const lines = audit.trim().split("\n");
    expect(lines.length).toBeGreaterThan(0);
    const last = JSON.parse(lines.at(-1) as string);
    expect(last.schemaVersion).toBe("lcx_analysis_run_v1");
    expect(last.shellUsed).toBe(false);
  });
});
