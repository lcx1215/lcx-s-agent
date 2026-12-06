import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runSedimentation } from "../../scripts/operator/lcx-memory-sedimentation.ts";

const tempHome = path.join(os.tmpdir(), `lcx-sediment-${Date.now()}`);

async function seedSource(at: string): Promise<void> {
  const ws = path.join(tempHome, "workspace");
  await fs.mkdir(path.join(ws, "state"), { recursive: true });
  await fs.mkdir(path.join(ws, "logs"), { recursive: true });
  await fs.writeFile(
    path.join(ws, "state", "lcx-local-operator-latest.json"),
    JSON.stringify({ checkedAt: at, lane: "local_operator_loop", ok: true }),
    "utf8",
  );
  await fs.writeFile(
    path.join(ws, "logs", "lcx-local-operator-loop.jsonl"),
    `${JSON.stringify({ checkedAt: at })}\n`,
    "utf8",
  );
}

describe("deterministic sedimentation", () => {
  beforeEach(async () => {
    process.env.OPENCLAW_HOME = tempHome;
    await fs.mkdir(tempHome, { recursive: true });
  });

  afterEach(async () => {
    delete process.env.OPENCLAW_HOME;
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it("sediments a source newer than the watermark and advances it", async () => {
    await seedSource("2026-12-06T05:00:00.000Z");
    const result = await runSedimentation(true);
    expect(result.verdict).toBe("sedimented");
    expect(result.modelUsed).toBe(false);
    expect(result.watermarkAfter).toBe(Date.parse("2026-12-06T05:00:00.000Z"));
    const artifact = await fs.readFile(
      path.join(tempHome, "workspace", "state", "lcx-memory-sedimentation-latest.md"),
      "utf8",
    );
    expect(artifact).toContain("2026-12-06");
    expect(artifact).toContain("确定性沉淀器");
  });

  it("says no_new_items only after both sources were read successfully", async () => {
    await seedSource("2026-12-06T05:00:00.000Z");
    await runSedimentation(true);
    const second = await runSedimentation(true);
    expect(second.verdict).toBe("no_new_items");
    expect(second.errors).toEqual([]);
    expect(second.watermarkAfter).toBe(second.watermarkBefore);
  });

  it("never reports no_new_items when the source read fails", async () => {
    // No source files seeded at all.
    const result = await runSedimentation(true);
    expect(result.verdict).toBe("read_failed");
    expect(result.reason).not.toContain("no_new_items");
    expect(result.watermarkAfter).toBe(result.watermarkBefore);
    const artifact = await fs.readFile(
      path.join(tempHome, "workspace", "state", "lcx-memory-sedimentation-latest.md"),
      "utf8",
    );
    expect(artifact).toContain("READ FAILED");
    expect(artifact).toContain("未推进");
  });

  it("writes a receipt per run so a false green stays auditable", async () => {
    await seedSource("2026-12-06T05:00:00.000Z");
    await runSedimentation(true);
    await runSedimentation(true);
    const text = await fs.readFile(
      path.join(tempHome, "logs", "lcx-memory-sedimentation-deterministic.jsonl"),
      "utf8",
    );
    const lines = text.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? "{}").verdict).toBe("sedimented");
    expect(JSON.parse(lines[1] ?? "{}").verdict).toBe("no_new_items");
  });
});
