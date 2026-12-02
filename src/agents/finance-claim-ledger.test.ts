import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readClaims, resolveClaims } from "./finance-claim-ledger.js";

const tempDirs: string[] = [];
async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lcx-claims-"));
  tempDirs.push(dir);
  await fs.mkdir(path.join(dir, "state", "finance"), { recursive: true });
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const claim = (over: Record<string, unknown> = {}) => ({
  claimId: "c1",
  instrument: "SPY",
  direction: "buy" as const,
  conviction: 0.5,
  rationale: "r",
  refusedBy: "gate",
  claimedAt: "2026-01-01T00:00:00.000Z",
  referencePrice: 100,
  horizonDays: 1,
  ...over,
});

describe("finance claim ledger integrity", () => {
  it("never overwrites a ledger containing a malformed line", async () => {
    const ws = await workspace();
    const file = path.join(ws, "state", "finance", "claims.jsonl");
    const good = JSON.stringify(claim());
    // Simulate a partial append left by a crash: a valid line plus a truncated one.
    await fs.writeFile(file, `${good}\n{"claimId":"c2","instrument":\n`);

    await expect(resolveClaims({ workspaceDir: ws, priceLookup: async () => 110 })).rejects.toThrow(
      /malformed line/u,
    );

    // The damaged bytes must survive verbatim — no silent evidence deletion.
    expect(await fs.readFile(file, "utf8")).toBe(`${good}\n{"claimId":"c2","instrument":\n`);
  });

  it("does not rewrite the ledger when a read error is not an absent file", async () => {
    const ws = await workspace();
    const dir = path.join(ws, "state", "finance");
    const file = path.join(dir, "claims.jsonl");
    await fs.writeFile(file, JSON.stringify(claim()) + "\n");
    // Turn the file into a directory: readFile fails with EISDIR, not ENOENT.
    await fs.rm(file);
    await fs.mkdir(file);

    await expect(
      resolveClaims({ workspaceDir: ws, priceLookup: async () => 110 }),
    ).rejects.toThrow();
    const stat = await fs.stat(file);
    expect(stat.isDirectory()).toBe(true);
  });

  it("resolves a healthy ledger and keeps pending claims", async () => {
    const ws = await workspace();
    const file = path.join(ws, "state", "finance", "claims.jsonl");
    await fs.writeFile(
      file,
      JSON.stringify(claim()) +
        "\n" +
        JSON.stringify(
          claim({ claimId: "c2", claimedAt: "2099-01-01T00:00:00.000Z", horizonDays: 1 }),
        ) +
        "\n",
    );
    const result = await resolveClaims({
      workspaceDir: ws,
      priceLookup: async () => 110,
      nowMs: Date.parse("2026-01-03T00:00:00.000Z"),
    });
    expect(result).toEqual({ resolved: 1, skipped: 1 });
    expect((await readClaims(ws)).find((c) => c.claimId === "c1")?.outcome).toBe(1);
  });
});
