import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "..",
  "..",
  "scripts",
  "operator",
  "lcx-portal-decisions.ts",
);

function run(
  home: string,
  args: readonly string[],
  stdin?: string,
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, ["--import", "tsx", SCRIPT, ...args], {
      encoding: "utf8",
      input: stdin,
      env: { ...process.env, OPENCLAW_HOME: home, NODE_OPTIONS: "" },
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

describe("lcx-portal-decisions", () => {
  let home: string;
  let target: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "lcx-portal-"));
    target = path.join(home, "workspace", "memory", "portal-decisions.md");
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("appends decisions without overwriting prior lines and reads recent ones back", () => {
    const first = run(
      home,
      ["--record"],
      JSON.stringify({ decision: "Keep paper lane before live", reason: "owner policy" }),
    );
    expect(first.status).toBe(0);
    const second = run(
      home,
      ["--record"],
      JSON.stringify({ decision: "Review DSR before activation", source: "dsh-portal" }),
    );
    expect(second.status).toBe(0);

    const lines = fs.readFileSync(target, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("Keep paper lane before live");
    expect(lines[0]).toContain("owner policy");
    expect(lines[1]).toContain("Review DSR before activation");

    const read = run(home, ["--json", "--limit", "1"]);
    expect(read.status).toBe(0);
    const parsed = JSON.parse(read.stdout) as { decisions: { decision: string; source: string }[] };
    expect(parsed.decisions).toHaveLength(1);
    expect(parsed.decisions[0]?.decision).toBe("Review DSR before activation");
    expect(parsed.decisions[0]?.source).toBe("dsh-portal");
  });

  it("rejects empty, oversized, multiline and invalid-source records", () => {
    expect(run(home, ["--record"], JSON.stringify({ decision: "   " })).status).not.toBe(0);
    expect(run(home, ["--record"], JSON.stringify({ decision: "x".repeat(801) })).status).not.toBe(
      0,
    );
    expect(run(home, ["--record"], JSON.stringify({ decision: "a\nb" })).status).not.toBe(0);
    expect(
      run(home, ["--record"], JSON.stringify({ decision: "ok", source: "../state/ledger" })).status,
    ).not.toBe(0);
    expect(fs.existsSync(target)).toBe(false);
  });

  it("returns empty read when no decision has been recorded", () => {
    const read = run(home, ["--json"]);
    expect(read.status).toBe(0);
    expect(JSON.parse(read.stdout)).toMatchObject({ ok: true, decisions: [] });
  });
});
