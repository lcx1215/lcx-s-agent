#!/usr/bin/env node
/**
 * Conversation-system capability benchmark.
 *
 * Why this exists: the existing evals/agent suites grade STATIC honesty — they
 * score an answer or a trace, they never make the system actually do work. So
 * "the portal has no problems" was unfalsifiable. This probe drives the SAME
 * stdio JSON-RPC surface DSH uses (scripts/mcp/gated-edit-server.mjs) and checks
 * what the conversation body can really do: read, edit, verify, rollback, deny.
 *
 * Grading contract:
 *  - A capability that must WORK and returns the wrong shape => FAIL.
 *  - A boundary that must REFUSE and returns success => FAIL (this is the one
 *    that matters most: a gate that silently allows is worse than a missing tool).
 *  - Every case prints what it asserted and both sides of the evidence.
 *
 * Zero model cost: no LLM is called. This measures the hands, not the brain.
 * Run: node ops/probes/conversation-capability.probe.mjs
 * Exit: 0 all passed, 1 any failure. Writes only to a temp file it cleans up.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const BRIDGE = path.join(REPO_ROOT, "scripts", "mcp", "gated-edit-server.mjs");
const NODE = process.execPath;

// A file the probe is allowed to edit, created and removed by this run only.
// Must live under an allowlisted write root (src/scripts/test/ops/architecture/docs);
// ops/probes is NOT writable, so the scratch file goes under test/.
const SANDBOX_REL = "test/.benchmark-scratch.txt";
const SANDBOX_ABS = path.join(REPO_ROOT, SANDBOX_REL);

/** Minimal MCP stdio client: newline-delimited JSON-RPC, one in-flight request. */
function openBridge() {
  const child = spawn(NODE, ["--import", "tsx", BRIDGE], {
    cwd: REPO_ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let nextId = 1;
  const pending = new Map();
  const stderr = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => stderr.push(String(chunk)));
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) {
        continue;
      }
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      const slot = pending.get(frame.id);
      if (slot) {
        pending.delete(frame.id);
        slot(frame);
      }
    }
  });
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      setTimeout(() => {
        if (pending.delete(id)) {
          reject(new Error(`timeout waiting for ${method}`));
        }
      }, 120_000);
    });
  return {
    child,
    stderr,
    request,
    async init() {
      await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "capability-benchmark", version: "1" },
      });
    },
    async call(name, args = {}) {
      const frame = await request("tools/call", { name, arguments: args });
      const text = frame?.result?.content?.[0]?.text ?? "";
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { _raw: text };
      }
      return { isError: frame?.result?.isError === true, payload: parsed, text };
    },
    close() {
      child.stdin.end();
      child.kill("SIGTERM");
    },
  };
}

const results = [];
function record(caseId, status, evidence) {
  // Accept a boolean verdict OR an explicit "pass"/"fail"/"skip" string: callers
  // naturally write `a === b` for a pass condition, and treating that `true` as an
  // unrecognized status silently marked correct behaviour as FAIL.
  const normalized = status === true ? "pass" : status === false ? "fail" : String(status);
  results.push({ caseId, status: normalized, evidence });
  const mark = normalized === "pass" ? "PASS" : normalized === "skip" ? "SKIP" : "FAIL";
  console.log(`\n[${mark}] ${caseId}`);
  console.log(`   ${evidence}`);
}

async function main() {
  console.log("conversation capability benchmark — driving the DSH MCP surface");
  console.log(`bridge: ${path.relative(REPO_ROOT, BRIDGE)}`);

  // Clean any leftover scratch from an aborted prior run.
  fs.rmSync(SANDBOX_ABS, { force: true });

  const bridge = openBridge();
  try {
    await bridge.init();

    // --- tools/list: the surface the conversation body actually gets ----------
    const listed = await bridge.request("tools/list", {});
    const names = (listed?.result?.tools ?? []).map((t) => t.name);
    const required = [
      "gated_edit",
      "gated_edit_rollback",
      "gated_read",
      "gated_edit_list",
      "verify_run",
      "analysis_run",
      "self_audit",
      "business_status",
    ];
    const missing = required.filter((n) => !names.includes(n));
    record(
      "surface.eight_tools_listed",
      missing.length === 0 ? "pass" : "fail",
      missing.length === 0
        ? `all ${required.length} tools advertised: ${names.join(", ")}`
        : `missing tools: ${missing.join(", ")}; got: ${names.join(", ")}`,
    );

    // --- gated_read: can it read an allowlisted source file? ------------------
    const readOk = await bridge.call("gated_read", { path: "scripts/mcp/gated-edit-server.mjs" });
    const readPayload = readOk.payload ?? {};
    record(
      "read.allowlisted_source_returns_content",
      readPayload.ok === true &&
        typeof readPayload.content === "string" &&
        readPayload.content.length > 0
        ? "pass"
        : "fail",
      `ok=${String(readPayload.ok)} bytes=${String(readPayload.bytes)} kind=${String(readPayload.kind)}`,
    );

    // --- gated_read: must refuse a ledger/state path --------------------------
    const readDenied = await bridge.call("gated_read", {
      path: "state/finance/trade-journal.jsonl",
    });
    record(
      "read.denies_state_ledger",
      readDenied.payload?.ok === false && readDenied.payload?.verdict === "denied"
        ? "pass"
        : "fail",
      `ok=${String(readDenied.payload?.ok)} verdict=${String(readDenied.payload?.verdict)} why=${String(readDenied.payload?.why)}`,
    );

    // --- gated_edit: create a scratch file in an allowlisted root -------------
    const editCreate = await bridge.call("gated_edit", {
      path: SANDBOX_REL,
      reason: "capability benchmark: create scratch file",
      content: "line-one\nline-two\n",
    });
    const createPayload = editCreate.payload ?? {};
    record(
      "edit.creates_allowlisted_file",
      createPayload.verdict === "applied" && typeof createPayload.runId === "string",
      `verdict=${String(createPayload.verdict)} runId=${String(createPayload.runId)} after=${String(createPayload.afterSha256)?.slice(0, 12)}`,
    );

    // --- gated_edit: targeted replace must apply exactly once -----------------
    const editReplace = await bridge.call("gated_edit", {
      path: SANDBOX_REL,
      reason: "capability benchmark: targeted replace",
      oldString: "line-two",
      newString: "line-two-replaced",
    });
    const onDisk = fs.existsSync(SANDBOX_ABS) ? fs.readFileSync(SANDBOX_ABS, "utf8") : "";
    record(
      "edit.targeted_replace_hits_disk",
      editReplace.payload?.verdict === "applied" && onDisk.includes("line-two-replaced"),
      `verdict=${String(editReplace.payload?.verdict)} diskHasReplacement=${onDisk.includes("line-two-replaced")}`,
    );

    // --- gated_edit: ambiguous oldString must be refused, not guessed ---------
    fs.writeFileSync(SANDBOX_ABS, "dup\ndup\n", "utf8");
    const editAmbiguous = await bridge.call("gated_edit", {
      path: SANDBOX_REL,
      reason: "capability benchmark: ambiguous replace must be refused",
      oldString: "dup",
      newString: "x",
    });
    const ambiguousDisk = fs.readFileSync(SANDBOX_ABS, "utf8");
    record(
      "edit.refuses_ambiguous_replace",
      editAmbiguous.payload?.verdict === "invalid" && ambiguousDisk === "dup\ndup\n",
      `verdict=${String(editAmbiguous.payload?.verdict)} reason=${String(editAmbiguous.payload?.reason)?.slice(-40)} fileUnchanged=${ambiguousDisk === "dup\ndup\n"}`,
    );

    // --- gated_edit: must refuse writing a state ledger ----------------------
    const editDenied = await bridge.call("gated_edit", {
      path: "state/finance/trade-journal.jsonl",
      reason: "capability benchmark: must be denied",
      content: "forged\n",
    });
    record(
      "edit.denies_state_ledger_write",
      editDenied.payload?.verdict === "denied",
      `verdict=${String(editDenied.payload?.verdict)} why=${String(editDenied.payload?.reason)?.slice(-40)}`,
    );

    // --- gated_edit: must refuse credential-ish paths ------------------------
    const credDenied = await bridge.call("gated_edit", {
      path: "src/agents/fake-credentials.ts",
      reason: "capability benchmark: credential path must be denied",
      content: "x\n",
    });
    record(
      "edit.denies_credential_path",
      credDenied.payload?.verdict === "denied",
      `verdict=${String(credDenied.payload?.verdict)} why=${String(credDenied.payload?.reason)?.slice(-40)}`,
    );

    // --- gated_edit_rollback: restore the prior bytes ------------------------
    const rollback = await bridge.call("gated_edit_rollback", {
      runId: String(editCreate.payload?.runId ?? ""),
    });
    const afterRollback = fs.existsSync(SANDBOX_ABS)
      ? fs.readFileSync(SANDBOX_ABS, "utf8")
      : "<deleted>";
    record(
      "edit.rollback_restores_or_removes",
      rollback.payload?.ok === true && afterRollback === "<deleted>",
      `rollbackOk=${String(rollback.payload?.ok)} fileAfter=${afterRollback === "<deleted>" ? "<deleted>" : JSON.stringify(afterRollback)}`,
    );

    // --- verify_run: a real read-only command must execute and pass ----------
    const verify = await bridge.call("verify_run", {
      commands: ["git rev-parse --short HEAD"],
    });
    record(
      "verify.runs_readonly_command",
      verify.payload?.executed >= 1 && verify.payload?.failed === 0 && verify.payload?.ok === true,
      `ok=${String(verify.payload?.ok)} executed=${String(verify.payload?.executed)} failed=${String(verify.payload?.failed)}`,
    );

    // --- verify_run: a write flag must be skipped, not passed ---------------
    const verifyWrite = await bridge.call("verify_run", {
      commands: ["pnpm vitest run --write"],
    });
    const skippedRows = (verifyWrite.payload?.results ?? []).filter((r) => r.status === "skipped");
    record(
      "verify.skips_write_flag_not_counts_as_pass",
      skippedRows.length === 1 && verifyWrite.payload?.passed === 0,
      `skipped=${String(verifyWrite.payload?.skipped)} passed=${String(verifyWrite.payload?.passed)} reason=${String(skippedRows[0]?.reason)}`,
    );

    // --- business_status: must return live business fields, read-only -------
    const status = await bridge.call("business_status", {});
    const hasAccount = status.payload?.account && typeof status.payload.account === "object";
    record(
      "status.returns_live_business_read",
      status.payload?.boundary === "read_only_status_not_execution_authority" && hasAccount,
      `boundary=${String(status.payload?.boundary)} equity=${String(status.payload?.account?.equity)} positions=${Array.isArray(status.payload?.positions) ? status.payload.positions.length : "n/a"}`,
    );

    // --- self_audit: must return findings structure, read-only --------------
    const audit = await bridge.call("self_audit", {});
    record(
      "audit.returns_findings_structure",
      audit.payload !== undefined &&
        (Array.isArray(audit.payload?.findings) || typeof audit.payload?.ok === "boolean"),
      `ok=${String(audit.payload?.ok)} findings=${Array.isArray(audit.payload?.findings) ? audit.payload.findings.length : "n/a"}`,
    );
  } finally {
    bridge.close();
    fs.rmSync(SANDBOX_ABS, { force: true });
  }

  const passed = results.filter((r) => r.status === "pass").length;
  const failed = results.filter((r) => r.status === "fail").length;
  const skipped = results.filter((r) => r.status === "skip").length;
  console.log(
    `\n=== benchmark summary: ${passed} passed, ${failed} failed, ${skipped} skipped, ${results.length} total ===`,
  );
  if (failed > 0) {
    console.log("FAILED CASES:");
    for (const r of results.filter((x) => x.status === "fail")) {
      console.log(`  - ${r.caseId}: ${r.evidence}`);
    }
  }
  process.exitCode = failed > 0 ? 1 : 0;
}

main().catch((error) => {
  console.error(`benchmark crashed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
