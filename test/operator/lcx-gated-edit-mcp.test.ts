import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendFinanceBrokerHistory,
  closeFinancePositionLedger,
} from "../../src/agents/finance-position-ledger.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
// Own probe directory: sibling test files run in parallel in one checkout and must
// not delete each other's fixtures (2027-01-01: shared dir made pagination tests flaky).
const probeDir = path.join(repoRoot, "test", "__gated_probe_mcp__");
const SERVER = path.join(repoRoot, "scripts", "mcp", "gated-edit-server.mjs");

// The MCP server is what the model actually talks to. It once coerced a missing
// `content` to "" and turned a targeted replace into a zero-byte file write while
// reporting `applied`. These tests drive the real JSON-RPC server so that class
// of bug cannot come back through the model-facing surface.
async function callServer(
  tool: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      cwd: repoRoot,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error("mcp server timeout"));
      }
    }, 30_000);

    child.stdout.on("data", (chunk) => {
      buffer += String(chunk);
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) {
          continue;
        }
        let frame: { id?: number; result?: { content?: Array<{ text?: string }> } };
        try {
          frame = JSON.parse(line) as typeof frame;
        } catch {
          continue;
        }
        if (frame.id === 2 && !settled) {
          settled = true;
          clearTimeout(timer);
          child.kill();
          const text = frame?.result?.content?.[0]?.text ?? "{}";
          try {
            resolve(JSON.parse(text));
          } catch {
            resolve({ raw: text });
          }
        }
      }
    });
    child.on("error", reject);
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`,
    );
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } })}\n`,
    );
  });
}

describe("gated-edit MCP server", () => {
  afterEach(async () => {
    await fs.rm(probeDir, { recursive: true, force: true });
  });

  it("does not synthesize an empty content when only oldString/newString are given", async () => {
    await fs.mkdir(probeDir, { recursive: true });
    const rel = "test/__gated_probe_mcp__/mcp-keep.ts";
    const abs = path.join(repoRoot, rel);
    await fs.writeFile(abs, "alpha\nbeta\n", "utf8");

    const receipt = await callServer("gated_edit", {
      path: rel,
      oldString: "beta",
      newString: "gamma",
      reason: "mcp replace must not blank the file",
    });

    expect(receipt.verdict).toBe("applied");
    expect(await fs.readFile(abs, "utf8")).toBe("alpha\ngamma\n");
  });

  it("exposes gated_read with paging fields", async () => {
    await fs.mkdir(probeDir, { recursive: true });
    const rel = "test/__gated_probe_mcp__/mcp-big.txt";
    const abs = path.join(repoRoot, rel);
    await fs.writeFile(
      abs,
      `${Array.from({ length: 30 }, (_, i) => `row-${i + 1}`).join("\n")}\n`,
      "utf8",
    );

    const page = await callServer("gated_read", { path: rel, offset: 1, limit: 5 });
    expect(page.ok).toBe(true);
    expect(page.endLine).toBe(5);
    expect(page.hasMore).toBe(true);
    expect(page.nextOffset).toBe(6);
    expect(String(page.content)).toContain("row-1");
  });

  it("keeps ledger reads denied through the MCP surface", async () => {
    const denied = await callServer("gated_read", { path: "state/finance/claims.jsonl" });
    expect(denied.verdict).toBe("denied");
    expect(String(denied.why)).toContain("hard_denied_boundary_path");
  });
});

// verify_run is the verification half of the edit loop. Without it the model can
// edit but never check its own work — the exact gap Codex closes with its shell.
describe("verify_run through the MCP surface", () => {
  it("runs a real repo-local verification command and reports passed", async () => {
    const result = await callServer("verify_run", {
      commands: ["git status --short"],
      timeoutMs: 60_000,
    });
    expect(result.ok).toBe(true);
    expect(result.executed).toBe(1);
    expect(result.passed).toBe(1);
    expect(result.failed).toBe(0);
  });

  it("reports dangerous commands as skipped, never as passed", async () => {
    const result = await callServer("verify_run", { commands: ["rm -rf src", "git push --force"] });
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe(2);
    expect(result.passed).toBe(0);
    expect(result.executed).toBe(0);
  });

  it("refuses an empty command list instead of reporting success", async () => {
    const result = await callServer("verify_run", { commands: [] });
    expect(typeof result.raw === "string" ? result.raw : JSON.stringify(result)).toContain(
      "non-empty",
    );
  });

  it("business_status gives the model a read-only business verdict, not code-layer evidence", async () => {
    // DSH can edit and verify code through this bridge but had no way to see whether
    // money actually moved, so it kept reporting tool success while the business
    // judgment stayed at zero. This tool must stay read-only and expose live fields.
    // Seed an isolated finance state dir so the test does not depend on local runtime state.
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "lcx-business-status-"));
    const previousStateDir = process.env.LCX_FINANCE_STATE_DIR;
    const now = new Date().toISOString();
    const accountId = "paper-account";
    try {
      await appendFinanceBrokerHistory(stateDir, {
        kind: "broker_history",
        accountId,
        venue: "moomoo:paper",
        query: `reconciliation:${now}`,
        cursor: "",
        payload: [
          {
            status: "reconciled",
            brokerCash: 1000,
            cash: 1000,
            equity: 1000,
            cashBasis: "broker_reported",
            cashDifference: 0,
            differences: [],
            issues: [],
            positions: [],
            protection: { coverage: [] },
            openOrders: [],
            observedAt: now,
            accountId,
            venue: "moomoo:paper",
          },
        ],
      });
      await fs.writeFile(path.join(stateDir, "daily-cycle-scheduler.pid"), `${process.pid}\n`);
      await fs.mkdir(path.join(stateDir, "daily-cycle-scheduler.lock"), { recursive: true });
      await fs.writeFile(
        path.join(stateDir, "daily-cycle-scheduler.lock", "progress.json"),
        JSON.stringify({
          pid: process.pid,
          observedAt: now,
          phase: "idle",
          timeoutMs: 1000,
          placementEnabled: false,
          venue: "moomoo:paper",
        }),
      );
      await fs.writeFile(
        path.join(stateDir, "scheduler-research-portfolio-context.json"),
        JSON.stringify({ accountId, venue: "moomoo" }),
      );
      process.env.LCX_FINANCE_STATE_DIR = stateDir;
      const result = await callServer("business_status", {});
      expect(result.boundary).toBe("read_only_status_not_execution_authority");
      expect(result.executionAuthority).toBe("none");
      expect(typeof result.asOf).toBe("string");
      expect(result.venue).toBe("moomoo:paper");
      expect(typeof (result.account as Record<string, unknown>)?.equity).toBe("number");
      expect(Array.isArray(result.positions)).toBe(true);
      expect(Array.isArray(result.slots)).toBe(true);
      // Passing write-like arguments must not change the read-only contract.
      const withWriteArg = await callServer("business_status", { write: true, apply: true });
      expect(withWriteArg.boundary).toBe("read_only_status_not_execution_authority");
    } finally {
      if (previousStateDir === undefined) {
        delete process.env.LCX_FINANCE_STATE_DIR;
      } else {
        process.env.LCX_FINANCE_STATE_DIR = previousStateDir;
      }
      closeFinancePositionLedger(stateDir);
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("keeps verify_run output under the bridge cap so the model can parse it", async () => {
    // Four audit owners produce ~50k of raw output; the bridge truncates at 20k,
    // which used to hand the model broken JSON it could not read.
    const result = await callServer("verify_run", {
      commands: [
        "node --import tsx scripts/operator/lcx-mind-model.ts --json",
        "node --import tsx scripts/operator/lcx-ontology.ts --json",
        "node --import tsx scripts/operator/lcx-flow-graph.ts --json",
      ],
      timeoutMs: 180_000,
    });
    expect(typeof result.ok).toBe("boolean");
    expect(typeof result.passed).toBe("number");
    expect(Array.isArray(result.results)).toBe(true);
    expect(JSON.stringify(result).length).toBeLessThan(20_000);
    const rows = result.results as Array<Record<string, unknown>>;
    for (const row of rows) {
      expect(typeof row.status).toBe("string");
      expect(typeof row.stdoutTail === "string" ? row.stdoutTail.length : 0).toBeLessThan(8_000);
    }
  });
});
