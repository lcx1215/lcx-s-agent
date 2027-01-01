import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "..", "..");
// Own probe directory: sibling test files run in parallel in one checkout and must
// not delete each other's fixtures (2027-01-01: shared dir made both pagination tests flaky).
const probeDir = path.join(repoRoot, "test", "__gated_probe_cli__");
const EDITOR = "scripts/operator/lcx-gated-edit.ts";

// These tests exercise the real CLI (the same one the MCP server spawns), not a
// reimplementation. They exist because two bugs shipped here:
//   1. a targeted replace with a missing `content` field silently truncated the
//      file to zero bytes while reporting `applied`;
//   2. ambiguous oldString matches were reported as `applied`.
// Both are "the model is told it changed something it did not change".
async function runCli(args: string[]): Promise<{ code: number; json: Record<string, unknown> }> {
  try {
    const { stdout } = await execFileAsync(process.execPath, ["--import", "tsx", EDITOR, ...args], {
      cwd: repoRoot,
      timeout: 30_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { code: 0, json: JSON.parse(stdout) as Record<string, unknown> };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    const raw = err.stdout?.trim() || err.stderr?.trim() || "{}";
    let parsed: Record<string, unknown> = { raw };
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      /* keep raw */
    }
    return { code: typeof err.code === "number" ? err.code : 1, json: parsed };
  }
}

// execFile has no stdin option in the promisified helper, so feed the JSON
// payload through a child process directly.
async function applyViaStdin(
  payload: Record<string, unknown>,
): Promise<{ code: number; json: Record<string, unknown> }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ["--import", "tsx", EDITOR, "--apply"],
      { cwd: repoRoot, timeout: 30_000, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout) => {
        const raw = String(stdout ?? "").trim() || "{}";
        let parsed: Record<string, unknown> = { raw };
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          /* keep raw */
        }
        const code = error ? Number((error as { code?: number }).code ?? 1) : 0;
        resolve({ code, json: parsed });
      },
    );
    child.stdin?.end(JSON.stringify(payload));
  });
}

describe("gated edit write behaviour (real CLI)", () => {
  afterEach(async () => {
    await fs.rm(probeDir, { recursive: true, force: true });
  });

  it("applies a unique targeted replace without rewriting the whole file", async () => {
    await fs.mkdir(probeDir, { recursive: true });
    const rel = "test/__gated_probe_cli__/sample.ts";
    const abs = path.join(repoRoot, rel);
    await fs.writeFile(abs, "export const A = 1;\nexport const B = 2;\n", "utf8");

    const result = await applyViaStdin({
      path: rel,
      oldString: "export const B = 2;",
      newString: "export const B = 99;",
      reason: "targeted replace test",
    });

    expect(result.json.verdict).toBe("applied");
    const after = await fs.readFile(abs, "utf8");
    expect(after).toBe("export const A = 1;\nexport const B = 99;\n");
  });

  it("refuses an ambiguous oldString and leaves the file untouched", async () => {
    await fs.mkdir(probeDir, { recursive: true });
    const rel = "test/__gated_probe_cli__/ambiguous.ts";
    const abs = path.join(repoRoot, rel);
    const original = "export const A = 1;\nexport const B = 2;\n";
    await fs.writeFile(abs, original, "utf8");

    const result = await applyViaStdin({
      path: rel,
      oldString: "export const",
      newString: "export const X",
      reason: "ambiguous match test",
    });

    expect(result.json.verdict).toBe("invalid");
    expect(String(result.json.reason)).toContain("oldString_ambiguous");
    expect(await fs.readFile(abs, "utf8")).toBe(original);
  });

  it("refuses a missing oldString and leaves the file untouched", async () => {
    await fs.mkdir(probeDir, { recursive: true });
    const rel = "test/__gated_probe_cli__/missing.ts";
    const abs = path.join(repoRoot, rel);
    const original = "export const A = 1;\n";
    await fs.writeFile(abs, original, "utf8");

    const result = await applyViaStdin({
      path: rel,
      oldString: "not present anywhere",
      newString: "x",
      reason: "missing match test",
    });

    expect(result.json.verdict).toBe("invalid");
    expect(String(result.json.reason)).toContain("oldString_not_found");
    expect(await fs.readFile(abs, "utf8")).toBe(original);
  });

  it("never turns a replace request into an empty full-file write", async () => {
    await fs.mkdir(probeDir, { recursive: true });
    const rel = "test/__gated_probe_cli__/keep.ts";
    const abs = path.join(repoRoot, rel);
    const original = "keep me\n";
    await fs.writeFile(abs, original, "utf8");

    // Only oldString/newString, no `content`: must not be treated as content="".
    const result = await applyViaStdin({
      path: rel,
      oldString: "keep me",
      newString: "kept",
      reason: "no implicit empty content",
    });

    expect(result.json.verdict).toBe("applied");
    expect(await fs.readFile(abs, "utf8")).toBe("kept\n");
  });
});

describe("gated read (real CLI)", () => {
  afterEach(async () => {
    await fs.rm(probeDir, { recursive: true, force: true });
  });

  it("pages a large file by line and reports hasMore/nextOffset", async () => {
    await fs.mkdir(probeDir, { recursive: true });
    const rel = "test/__gated_probe_cli__/big.txt";
    const abs = path.join(repoRoot, rel);
    const lines = Array.from({ length: 100 }, (_, i) => `line-${i + 1}`);
    await fs.writeFile(abs, `${lines.join("\n")}\n`, "utf8");

    const first = await runCli(["--read", rel, "1", "10"]);
    expect(first.json.ok).toBe(true);
    expect(first.json.offset).toBe(1);
    expect(first.json.endLine).toBe(10);
    expect(first.json.hasMore).toBe(true);
    expect(first.json.nextOffset).toBe(11);
    expect(String(first.json.content)).toContain("line-1");

    const second = await runCli(["--read", rel, String(first.json.nextOffset), "10"]);
    expect(second.json.offset).toBe(11);
    expect(String(second.json.content)).toContain("line-11");
  });

  it("denies reading a ledger through the same boundary", async () => {
    const result = await runCli(["--read", "state/finance/claims.jsonl"]);
    expect(result.code).toBe(3);
    expect(result.json.verdict).toBe("denied");
    expect(String(result.json.why)).toContain("hard_denied_boundary_path");
  });
});
