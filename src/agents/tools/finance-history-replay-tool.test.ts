import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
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

  it("rejects unknown sources even when mixed with valid ones", async () => {
    const result = (
      await createFinanceHistoryReplayTool().execute("c8", {
        at: "2026-12-05T00:00:00Z",
        sources: ["daily_cycles", "daily_cicle"],
      })
    ).details as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("unknown sources");
    expect(result.unknown as string[]).toContain("daily_cicle");
  });

  it("reports oversized rows instead of silently dropping coverage", async () => {
    const huge = "x".repeat(512_001);
    fs.writeFileSync(
      path.join(directory, "daily-cycle-runs.jsonl"),
      `${JSON.stringify({ firedAt: "2026-12-05T15:00:00Z", blob: huge })}\n` +
        `${JSON.stringify({ firedAt: "2026-12-06T15:00:00Z", ok: true })}\n`,
    );
    const result = (
      await createFinanceHistoryReplayTool().execute("c9", {
        from: "2026-12-01T00:00:00Z",
        to: "2026-12-10T00:00:00Z",
        sources: ["daily_cycles"],
      })
    ).details as Record<string, unknown>;
    const source = (result.sources as Record<string, Record<string, unknown>>).daily_cycles;
    expect(source.skippedOversizedRows).toBe(1);
    expect(source.matchedRows).toBe(1);
  });

  it("surfaces a failed reflection directory scan instead of reporting empty range", async () => {
    // FINANCE_STATE_DIR_ENV takes precedence over workspaceDir. Point it at a path that
    // does not exist so readdir fails with ENOENT during the directory scan.
    const missing = path.join(directory, "no-such-state-dir");
    process.env[FINANCE_STATE_DIR_ENV] = missing;
    try {
      const result = (
        await createFinanceHistoryReplayTool().execute("c10", {
          from: "2026-12-01T00:00:00Z",
          to: "2026-12-10T00:00:00Z",
          sources: ["agent_reflection"],
        })
      ).details as Record<string, unknown>;
      const source = (result.sources as Record<string, Record<string, unknown>>).agent_reflection;
      expect(source.directoryScanError).toBeDefined();
      // A failed scan must not be presented as a clean "no records" result.
      expect(source.emptyInRange).toBe(true);
      expect(String(source.directoryScanError)).toContain("ENOENT");
    } finally {
      process.env[FINANCE_STATE_DIR_ENV] = directory;
    }
  });

  it("keeps only the newest limit rows from a large in-range set", async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({
      firedAt: `2026-12-${String((i % 28) + 1).padStart(2, "0")}T${String(Math.floor(i / 28)).padStart(2, "0")}:00:00Z`,
      mode: "day",
      seq: i,
    }));
    writeJsonl("daily-cycle-runs.jsonl", rows);
    const result = (
      await createFinanceHistoryReplayTool().execute("c8", {
        from: "2026-12-01T00:00:00Z",
        to: "2026-12-31T23:59:59Z",
        sources: ["daily_cycles"],
        limit: 3,
      })
    ).details as Record<string, unknown>;
    const source = (result.sources as Record<string, Record<string, unknown>>).daily_cycles;
    expect(source.returnedRows).toBe(3);
    expect(source.matchedRows).toBe(200);
    expect(source.truncated).toBe(true);
    const ats = (source.rows as Array<{ at: string }>).map((r) => r.at);
    expect(ats).toEqual(ats.toSorted().toReversed());
  });

  it("rejects a calendar-invalid date that Date.parse would normalize", async () => {
    const result = (
      await createFinanceHistoryReplayTool().execute("c11", {
        from: "2026-02-30",
        to: "2026-03-05",
      })
    ).details as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("parseable");
  });

  it("rejects a full ISO instant whose calendar day is impossible", async () => {
    const result = (
      await createFinanceHistoryReplayTool().execute("c14", {
        from: "2026-02-30T00:00:00Z",
        to: "2026-03-05T00:00:00Z",
      })
    ).details as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("parseable ISO 8601");
  });

  it("rejects an inverted interval instead of reporting an empty range", async () => {
    const result = (
      await createFinanceHistoryReplayTool().execute("c15", {
        from: "2026-12-10T00:00:00Z",
        to: "2026-12-01T00:00:00Z",
        sources: ["daily_cycles"],
      })
    ).details as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("from must not be later than to");
  });

  it("rejects a lower bound later than the 'at' instant", async () => {
    const result = (
      await createFinanceHistoryReplayTool().execute("c16", {
        from: "2026-12-10T00:00:00Z",
        at: "2026-12-01T00:00:00Z",
        sources: ["daily_cycles"],
      })
    ).details as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("from must not be later than to");
  });

  it("shares the byte budget across all selected sources", async () => {
    const blob = "x".repeat(200_000);
    writeJsonl("daily-cycle-runs.jsonl", [{ firedAt: "2026-12-05T15:00:00Z", mode: "day", blob }]);
    writeJsonl("research-scored.jsonl", [
      { asOf: "2026-12-05T15:00:00Z", instrument: "SPY", outcome: 1, blob },
    ]);
    const result = (
      await createFinanceHistoryReplayTool().execute("c17", {
        from: "2026-12-01T00:00:00Z",
        to: "2026-12-10T00:00:00Z",
        sources: ["daily_cycles", "research_scored"],
      })
    ).details as Record<string, unknown>;
    const sources = result.sources as Record<string, Record<string, unknown>>;
    expect(sources.daily_cycles.returnedRows).toBe(1);
    expect(sources.research_scored.returnedRows).toBe(0);
    expect(sources.research_scored.droppedForBytes).toBe(1);
    expect(JSON.stringify(result).length).toBeLessThan(400_000);
  });

  it("counts malformed JSONL records as a coverage gap, not a clean empty range", async () => {
    fs.writeFileSync(
      path.join(directory, "daily-cycle-runs.jsonl"),
      `${JSON.stringify({ firedAt: "2026-12-05T15:00:00Z", mode: "day" })}\n{broken json\n\n`,
    );
    const result = (
      await createFinanceHistoryReplayTool().execute("c12", {
        from: "2026-12-01T00:00:00Z",
        to: "2026-12-10T00:00:00Z",
        sources: ["daily_cycles"],
      })
    ).details as Record<string, unknown>;
    const source = (result.sources as Record<string, Record<string, unknown>>).daily_cycles;
    expect(source.skippedMalformedRows).toBe(1);
    expect(source.scannedRows).toBe(1);
    expect(source.matchedRows).toBe(1);
  });

  it("caps aggregate output bytes and reports dropped rows", async () => {
    // One accepted row near the line cap exceeds the aggregate result budget.
    const big = "x".repeat(310_000);
    writeJsonl("daily-cycle-runs.jsonl", [
      { firedAt: "2026-12-05T15:00:00Z", mode: "day", blob: big },
    ]);
    const result = (
      await createFinanceHistoryReplayTool().execute("c13", {
        from: "2026-12-01T00:00:00Z",
        to: "2026-12-10T00:00:00Z",
        sources: ["daily_cycles"],
      })
    ).details as Record<string, unknown>;
    const source = (result.sources as Record<string, Record<string, unknown>>).daily_cycles;
    expect(source.matchedRows).toBe(1);
    expect(source.returnedRows).toBe(0);
    expect(source.droppedForBytes).toBe(1);
    const serialized = JSON.stringify(result);
    expect(serialized.length).toBeLessThan(400_000);
  });

  it("counts rows without a parseable timestamp as an unclassified coverage gap", async () => {
    writeJsonl("daily-cycle-runs.jsonl", [
      { firedAt: "not-a-timestamp", etDate: "nope", mode: "day" },
    ]);
    const result = (
      await createFinanceHistoryReplayTool().execute("c14", {
        from: "2026-12-01T00:00:00Z",
        to: "2026-12-10T00:00:00Z",
        sources: ["daily_cycles"],
      })
    ).details as Record<string, unknown>;
    const source = (result.sources as Record<string, Record<string, unknown>>).daily_cycles;
    expect(source.scannedRows).toBe(1);
    expect(source.matchedRows).toBe(0);
    expect(source.skippedUnclassifiedRows).toBe(1);
  });

  it("budgets the pretty-printed response, not just compact row JSON", async () => {
    // Compact JSON is ~160 KB but two-space formatting of the array exceeds 400 KB.
    writeJsonl("daily-cycle-runs.jsonl", [
      {
        firedAt: "2026-12-05T15:00:00Z",
        mode: "day",
        blob: Array.from({ length: 20_000 }, () => ({ a: 1 })),
      },
    ]);
    const toolResult = await createFinanceHistoryReplayTool().execute("c15", {
      from: "2026-12-01T00:00:00Z",
      to: "2026-12-10T00:00:00Z",
      sources: ["daily_cycles"],
    });
    const text = (toolResult.content[0] as { text: string }).text;
    expect(text.length).toBeLessThan(400_000);
    const result = toolResult.details as Record<string, unknown>;
    const source = (result.sources as Record<string, Record<string, unknown>>).daily_cycles;
    expect(source.matchedRows).toBe(1);
    expect(source.returnedRows).toBe(0);
    expect(source.droppedForBytes).toBe(1);
  });

  it("rejects a non-ISO string that Date.parse would accept as a bound", async () => {
    const result = (await createFinanceHistoryReplayTool().execute("c17", { at: "1" }))
      .details as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("ISO 8601");
  });

  it("counts a calendar-invalid row timestamp as an unclassified gap", async () => {
    writeJsonl("daily-cycle-runs.jsonl", [
      { firedAt: "2026-02-30T00:00:00Z", etDate: "nope", mode: "day" },
    ]);
    const result = (
      await createFinanceHistoryReplayTool().execute("c18", {
        from: "2026-03-01T00:00:00Z",
        to: "2026-03-05T00:00:00Z",
        sources: ["daily_cycles"],
      })
    ).details as Record<string, unknown>;
    const source = (result.sources as Record<string, Record<string, unknown>>).daily_cycles;
    expect(source.matchedRows).toBe(0);
    expect(source.skippedUnclassifiedRows).toBe(1);
  });

  it("rejects a date-time bound without a zone", async () => {
    const result = (
      await createFinanceHistoryReplayTool().execute("c17", {
        at: "2026-12-05T12:00",
      })
    ).details as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("ISO 8601");
  });

  it("treats a date-only upper bound as the whole UTC day", async () => {
    writeJsonl("daily-cycle-runs.jsonl", [
      { firedAt: "2026-12-03T00:00:00Z", mode: "day" },
      { firedAt: "2026-12-03T18:30:00Z", mode: "day" },
      { firedAt: "2026-12-04T00:00:00Z", mode: "day" },
    ]);
    const result = (
      await createFinanceHistoryReplayTool().execute("c17", {
        from: "2026-12-01",
        to: "2026-12-03",
        sources: ["daily_cycles"],
      })
    ).details as Record<string, unknown>;
    const source = (result.sources as Record<string, Record<string, unknown>>).daily_cycles;
    expect(source.matchedRows).toBe(2);
  });

  it("includes adjacent archive years when ET filename and UTC instant differ", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-replay-year-boundary-"));
    const stateDir = path.join(root, "state", "finance");
    const archiveDir = path.join(root, "state", "archive", "daily", "2025");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.writeFileSync(
      path.join(archiveDir, "agent-self-reflection-2025-12-31.json.gz"),
      gzipSync(
        JSON.stringify({
          etDate: "2025-12-31",
          assessment: { asOf: "2026-01-01T00:30:00Z" },
        }),
      ),
    );
    const previous = process.env[FINANCE_STATE_DIR_ENV];
    process.env[FINANCE_STATE_DIR_ENV] = stateDir;
    try {
      const result = (
        await createFinanceHistoryReplayTool().execute("c18", {
          from: "2026-01-01",
          to: "2026-01-02",
          sources: ["agent_reflection"],
        })
      ).details as Record<string, unknown>;
      const source = (result.sources as Record<string, Record<string, unknown>>).agent_reflection;
      expect(source.matchedRows).toBe(1);
      expect(source.archivedFilesScanned).toBe(1);
    } finally {
      if (previous === undefined) {
        delete process.env[FINANCE_STATE_DIR_ENV];
      } else {
        process.env[FINANCE_STATE_DIR_ENV] = previous;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("replays archived reflections from state/archive/daily/<year>/*.json.gz", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-replay-archive-"));
    const stateDir = path.join(root, "state", "finance");
    const archiveDir = path.join(root, "state", "archive", "daily", "2024");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(archiveDir, { recursive: true });
    const reflection = {
      etDate: "2024-01-05",
      assessment: { asOf: "2024-01-05T22:00:00Z" },
    };
    fs.writeFileSync(
      path.join(archiveDir, "agent-self-reflection-2024-01-05.json.gz"),
      gzipSync(JSON.stringify(reflection)),
    );
    const previous = process.env[FINANCE_STATE_DIR_ENV];
    process.env[FINANCE_STATE_DIR_ENV] = stateDir;
    try {
      const result = (
        await createFinanceHistoryReplayTool().execute("c18", {
          from: "2024-01-01",
          to: "2024-01-10",
          sources: ["agent_reflection"],
        })
      ).details as Record<string, unknown>;
      const source = (result.sources as Record<string, Record<string, unknown>>).agent_reflection;
      expect(source.matchedRows).toBe(1);
      expect(source.archivedFilesScanned).toBe(1);
      expect(source.emptyInRange).toBe(false);
    } finally {
      if (previous === undefined) {
        delete process.env[FINANCE_STATE_DIR_ENV];
      } else {
        process.env[FINANCE_STATE_DIR_ENV] = previous;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not double-count a reflection present in both live state and archive", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-replay-dedupe-"));
    const stateDir = path.join(root, "state", "finance");
    const archiveDir = path.join(root, "state", "archive", "daily", "2024");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(archiveDir, { recursive: true });
    const reflection = { etDate: "2024-01-05", assessment: { asOf: "2024-01-05T22:00:00Z" } };
    const name = "agent-self-reflection-2024-01-05.json";
    fs.writeFileSync(path.join(stateDir, name), JSON.stringify(reflection));
    fs.writeFileSync(path.join(archiveDir, `${name}.gz`), gzipSync(JSON.stringify(reflection)));
    const previous = process.env[FINANCE_STATE_DIR_ENV];
    process.env[FINANCE_STATE_DIR_ENV] = stateDir;
    try {
      const result = (
        await createFinanceHistoryReplayTool().execute("c19", {
          from: "2024-01-01",
          to: "2024-01-10",
          sources: ["agent_reflection"],
        })
      ).details as Record<string, unknown>;
      const source = (result.sources as Record<string, Record<string, unknown>>).agent_reflection;
      expect(source.scannedRows).toBe(1);
      expect(source.matchedRows).toBe(1);
      expect(source.archivedFilesScanned).toBe(0);
    } finally {
      if (previous === undefined) {
        delete process.env[FINANCE_STATE_DIR_ENV];
      } else {
        process.env[FINANCE_STATE_DIR_ENV] = previous;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not double-count the latest reflection alias", async () => {
    const assessment = {
      etDate: "2026-12-05",
      assessment: { asOf: "2026-12-05T22:00:00Z" },
    };
    fs.writeFileSync(
      path.join(directory, "agent-self-reflection-2026-12-05.json"),
      JSON.stringify(assessment),
    );
    fs.writeFileSync(
      path.join(directory, "agent-self-reflection-latest.json"),
      JSON.stringify(assessment),
    );
    const result = (
      await createFinanceHistoryReplayTool().execute("c16", {
        from: "2026-12-04T00:00:00Z",
        to: "2026-12-06T00:00:00Z",
        sources: ["agent_reflection"],
      })
    ).details as Record<string, unknown>;
    const source = (result.sources as Record<string, Record<string, unknown>>).agent_reflection;
    expect(source.scannedRows).toBe(1);
    expect(source.matchedRows).toBe(1);
  });
});
