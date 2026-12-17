import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FINANCE_STATE_DIR_ENV } from "../finance-state-dir.js";
import { createFinanceHistoryReplayTool } from "./finance-history-replay-tool.js";

let directory: string;
let savedEnv: string | undefined;

function writeJsonl(name: string, rows: unknown[]): void {
  fs.writeFileSync(
    path.join(directory, name),
    `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
  );
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-history-replay-"));
  savedEnv = process.env[FINANCE_STATE_DIR_ENV];
  process.env[FINANCE_STATE_DIR_ENV] = directory;
});

afterEach(() => {
  if (savedEnv === undefined) {
    delete process.env[FINANCE_STATE_DIR_ENV];
  } else {
    process.env[FINANCE_STATE_DIR_ENV] = savedEnv;
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("finance_history_replay", () => {
  it("refuses an unbounded replay instead of reading the whole book", async () => {
    const result = (await createFinanceHistoryReplayTool().execute("c1", {})).details as Record<
      string,
      unknown
    >;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("time bound");
  });

  it("refuses an unparseable bound rather than silently widening the window", async () => {
    const result = (
      await createFinanceHistoryReplayTool().execute("c2", { from: "last tuesday-ish" })
    ).details as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("ISO 8601");
  });

  it("returns only rows inside [from,to], newest first", async () => {
    writeJsonl("daily-cycle-runs.jsonl", [
      { firedAt: "2026-12-01T15:00:00Z", etDate: "2026-12-01", mode: "day", ok: true },
      { firedAt: "2026-12-05T15:00:00Z", etDate: "2026-12-05", mode: "day", ok: true },
      { firedAt: "2026-12-10T15:00:00Z", etDate: "2026-12-10", mode: "day", ok: true },
    ]);
    const result = (
      await createFinanceHistoryReplayTool().execute("c3", {
        from: "2026-12-03T00:00:00Z",
        to: "2026-12-08T00:00:00Z",
        sources: ["daily_cycles"],
      })
    ).details as Record<string, unknown>;
    expect(result.ok).toBe(true);
    const source = (result.sources as Record<string, Record<string, unknown>>).daily_cycles;
    expect(source.scannedRows).toBe(3);
    expect(source.matchedRows).toBe(1);
    expect(source.emptyInRange).toBe(false);
    expect((source.rows as Array<{ at: string }>)[0].at).toBe("2026-12-05T15:00:00.000Z");
  });

  it("supports a single-instant 'at' replay as an upper bound", async () => {
    writeJsonl("research-scored.jsonl", [
      { asOf: "2026-12-01T00:00:00Z", instrument: "SPY", outcome: 1 },
      { asOf: "2026-12-09T00:00:00Z", instrument: "EFA", outcome: 0 },
    ]);
    const result = (
      await createFinanceHistoryReplayTool().execute("c4", {
        at: "2026-12-05T00:00:00Z",
        sources: ["research_scored"],
      })
    ).details as Record<string, unknown>;
    const source = (result.sources as Record<string, Record<string, unknown>>).research_scored;
    expect((result.range as { mode: string }).mode).toBe("instant");
    expect(source.matchedRows).toBe(1);
    expect((source.rows as Array<{ value: { instrument: string } }>)[0].value.instrument).toBe(
      "SPY",
    );
  });

  it("marks an empty source in range and a missing file, never as 'nothing happened'", async () => {
    const result = (
      await createFinanceHistoryReplayTool().execute("c5", {
        from: "2026-12-03T00:00:00Z",
        to: "2026-12-08T00:00:00Z",
        sources: ["daily_cycles", "trade_journal"],
      })
    ).details as Record<string, unknown>;
    const sources = result.sources as Record<string, Record<string, unknown>>;
    expect(sources.daily_cycles.emptyInRange).toBe(true);
    expect(sources.daily_cycles.missingFiles as string[]).toContain("daily-cycle-runs.jsonl");
    expect(String(result.boundary)).toContain("emptyInRange");
  });

  it("reads nested assessment.asOf for self-reflection artifacts", async () => {
    fs.writeFileSync(
      path.join(directory, "agent-self-reflection-2026-12-05.json"),
      JSON.stringify({ etDate: "2026-12-05", assessment: { asOf: "2026-12-05T22:00:00Z" } }),
    );
    fs.writeFileSync(
      path.join(directory, "agent-self-reflection-2026-12-09.json"),
      JSON.stringify({ etDate: "2026-12-09", assessment: { asOf: "2026-12-09T22:00:00Z" } }),
    );
    const result = (
      await createFinanceHistoryReplayTool().execute("c6", {
        from: "2026-12-04T00:00:00Z",
        to: "2026-12-06T00:00:00Z",
        sources: ["agent_reflection"],
      })
    ).details as Record<string, unknown>;
    const source = (result.sources as Record<string, Record<string, unknown>>).agent_reflection;
    expect(source.matchedRows).toBe(1);
    expect((source.rows as Array<{ value: { etDate: string } }>)[0].value.etDate).toBe(
      "2026-12-05",
    );
  });

  it("respects the per-source limit and reports truncation", async () => {
    const rows = Array.from({ length: 31 }, (_, i) => ({
      firedAt: `2026-12-${String(i + 1).padStart(2, "0")}T15:00:00Z`,
      mode: "day",
    }));
    writeJsonl("daily-cycle-runs.jsonl", rows);
    const result = (
      await createFinanceHistoryReplayTool().execute("c7", {
        from: "2026-12-01T00:00:00Z",
        to: "2026-12-31T00:00:00Z",
        sources: ["daily_cycles"],
        limit: 5,
      })
    ).details as Record<string, unknown>;
    const source = (result.sources as Record<string, Record<string, unknown>>).daily_cycles;
    expect(source.returnedRows).toBe(5);
    // 12-31T15:00Z is past the inclusive to-bound of 12-31T00:00Z, so 30 of 31 match.
    expect(source.matchedRows).toBe(30);
    expect(source.truncated).toBe(true);
  });
});
