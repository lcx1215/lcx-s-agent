import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FINANCE_STATE_DIR_ENV } from "../finance-state-dir.js";
import { createFinanceReflectionReadTool } from "./finance-reflection-read-tool.js";

let directory: string;
let savedEnv: string | undefined;

function writeScored(rows: unknown[]): void {
  fs.writeFileSync(
    path.join(directory, "research-scored.jsonl"),
    `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
  );
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-reflection-read-"));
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

describe("finance_reflection_read time window", () => {
  beforeEach(() => {
    writeScored([
      {
        asOf: "2026-12-01T00:00:00Z",
        instrument: "SPY",
        direction: "buy",
        conviction: 0.7,
        outcome: 1,
        movePct: 1,
      },
      {
        asOf: "2026-12-10T00:00:00Z",
        instrument: "EFA",
        direction: "buy",
        conviction: 0.7,
        outcome: 0,
        movePct: -1,
      },
      {
        asOf: "2026-12-20T00:00:00Z",
        instrument: "QQQ",
        direction: "buy",
        conviction: 0.7,
        outcome: 1,
        movePct: 2,
      },
    ]);
  });

  it("filters scored samples to [from,to] and reports the window", async () => {
    const result = (
      await createFinanceReflectionReadTool().execute("c1", {
        from: "2026-12-05T00:00:00Z",
        to: "2026-12-15T00:00:00Z",
      })
    ).details as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(result.sampleCount).toBe(1);
    const window = result.window as Record<string, unknown>;
    expect(window.totalSamplesBeforeWindow).toBe(3);
    expect(window.samplesInWindow).toBe(1);
  });

  it("keeps all samples when no window is given", async () => {
    const result = (await createFinanceReflectionReadTool().execute("c2", {})).details as Record<
      string,
      unknown
    >;
    expect(result.sampleCount).toBe(3);
    expect((result.window as Record<string, unknown>).samplesInWindow).toBe(3);
  });

  it("refuses an invalid bound instead of silently widening the window", async () => {
    const result = (
      await createFinanceReflectionReadTool().execute("c3", { from: "yesterday-ish" })
    ).details as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("ISO 8601");
  });

  it("refuses a calendar-invalid date that Date.parse would normalize", async () => {
    const result = (await createFinanceReflectionReadTool().execute("c4", { from: "2026-02-30" }))
      .details as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("calendar");
  });

  it("refuses a full instant with an impossible calendar day", async () => {
    const result = (
      await createFinanceReflectionReadTool().execute("c5", {
        from: "2026-02-30T00:00:00Z",
      })
    ).details as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("calendar");
  });

  it("refuses a non-ISO bound that Date.parse would normalize", async () => {
    const result = (await createFinanceReflectionReadTool().execute("c7", { from: "1" }))
      .details as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("ISO 8601");
  });

  it("treats a date-only upper bound as the whole UTC day", async () => {
    fs.appendFileSync(
      path.join(directory, "research-scored.jsonl"),
      `${JSON.stringify({
        asOf: "2026-12-10T18:30:00Z",
        instrument: "QQQ",
        direction: "buy",
        conviction: 0.7,
        outcome: 1,
        movePct: 2,
      })}\n`,
    );
    const result = (
      await createFinanceReflectionReadTool().execute("c7", {
        from: "2026-12-10",
        to: "2026-12-10",
      })
    ).details as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(result.sampleCount).toBe(2);
  });

  it("reports rejected sample timestamps instead of normalizing them into the window", async () => {
    fs.appendFileSync(
      path.join(directory, "research-scored.jsonl"),
      `${JSON.stringify({
        asOf: "2026-02-30T00:00:00Z",
        instrument: "SPY",
        direction: "buy",
        conviction: 0.7,
        outcome: 1,
        movePct: 1,
      })}\n`,
    );
    const result = (
      await createFinanceReflectionReadTool().execute("c7", {
        from: "2026-03-01T00:00:00Z",
        to: "2026-03-05T00:00:00Z",
      })
    ).details as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(result.sampleCount).toBe(0);
    expect(result.rejectedSampleTimestamps).toBe(1);
  });

  it("refuses an inverted window instead of reporting an empty track record", async () => {
    const result = (
      await createFinanceReflectionReadTool().execute("c6", {
        from: "2026-12-15T00:00:00Z",
        to: "2026-12-05T00:00:00Z",
      })
    ).details as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("from must not be later");
  });
});
