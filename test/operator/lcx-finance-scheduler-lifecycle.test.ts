import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const script = fileURLToPath(
  new URL("../../scripts/operator/lcx-finance-scheduler.ts", import.meta.url),
);
let directory: string;
const children = new Set<ChildProcess>();
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "finance-scheduler-lifecycle-"));
});
afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
    }
  }
  children.clear();
  fs.rmSync(directory, { recursive: true, force: true });
});

function start(argv: string[], ipc = false) {
  const child = spawn(process.execPath, argv, {
    stdio: ipc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  if (!child.stdout || !child.stderr) {
    throw new Error("fixture child stdout and stderr pipes are required");
  }
  const output = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk: Buffer) => {
    output.stdout += String(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output.stderr += String(chunk);
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  return { child, output, closed };
}

it("runs the real idle loop, excludes another CLI writer, and removes ownership through the SIGTERM handler", async () => {
  // Freeze only this isolated fixture's clock before the first slot. No finance
  // cycle, provider request, model call or venue action can be due in this process.
  const fixture = `
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : ['2026-09-21T10:00:00Z'])); }
      static now() { return new RealDate('2026-09-21T10:00:00Z').getTime(); }
    };
    // Windows kill(SIGTERM) terminates forcibly; IPC exercises the original
    // handler without claiming POSIX signal delivery on that platform.
    if (process.platform === 'win32') {
      process.on('message', message => {
        if (message === 'fixture-sigterm') {
          process.disconnect();
          process.emit('SIGTERM');
        }
      });
    }
    const {runFinanceScheduler} = await import(${JSON.stringify(pathToFileURL(script).href)});
    process.exitCode = await runFinanceScheduler(['--loop','--no-source-heartbeat','--dir',${JSON.stringify(directory)}]);
  `;
  const owner = start(
    ["--import", "tsx", "--input-type=module", "-e", fixture],
    process.platform === "win32",
  );
  await vi.waitFor(
    () => expect(owner.output.stdout, owner.output.stderr).toContain("scheduler pid="),
    {
      // A cold tsx start of the real CLI has been measured near a minute; 10 s made
      // this a load-dependent flake rather than a behavior check.
      timeout: 60_000,
    },
  );
  expect(fs.existsSync(path.join(directory, "daily-cycle-scheduler.lock"))).toBe(true);
  await vi.waitFor(() => {
    const progress = JSON.parse(
      fs.readFileSync(path.join(directory, "daily-cycle-scheduler.lock", "progress.json"), "utf8"),
    );
    expect(progress.pid).toBe(owner.child.pid);
    expect(progress.phase).toBe("idle");
    expect(progress.placementEnabled).toBe(false);
  });
  const contender = start(["--import", "tsx", script, "--once", "day", "--dir", directory]);
  expect(await contender.closed).toBe(1);
  expect(contender.output.stderr).toContain("lock exists");
  if (process.platform === "win32") {
    owner.child.send("fixture-sigterm");
  } else {
    owner.child.kill("SIGTERM");
  }
  expect(await owner.closed).toBe(143);
  expect(fs.existsSync(path.join(directory, "daily-cycle-scheduler.lock"))).toBe(false);
  expect(fs.existsSync(path.join(directory, "daily-cycle-scheduler.pid"))).toBe(false);
  expect(fs.existsSync(path.join(directory, "daily-cycle-runs.jsonl"))).toBe(false);
}, 120_000);

it("returns a real nonzero CLI exit for corrupt state and leaves the source state untouched", async () => {
  const filename = path.join(directory, "daily-cycle-scheduler.json");
  fs.writeFileSync(filename, "{broken");
  const run = start(["--import", "tsx", script, "--once", "day", "--dir", directory]);
  expect(await run.closed).toBe(1);
  expect(fs.readFileSync(filename, "utf8")).toBe("{broken");
  expect(fs.existsSync(path.join(directory, "daily-cycle-runs.jsonl"))).toBe(false);
  expect(fs.existsSync(path.join(directory, "daily-cycle-scheduler.lock"))).toBe(false);
}, 60_000);

it("does not claim detached readiness when the real child cannot read its state", async () => {
  fs.writeFileSync(path.join(directory, "daily-cycle-scheduler.json"), "{broken");
  const run = start(["--import", "tsx", script, "--detach", "--dir", directory]);
  expect(await run.closed).toBe(1);
  expect(run.output.stdout).not.toContain("ready");
  expect(run.output.stderr).toContain("before ready");
  expect(fs.readFileSync(path.join(directory, "daily-cycle-scheduler.log"), "utf8")).toContain(
    "SyntaxError",
  );
  expect(fs.existsSync(path.join(directory, "daily-cycle-scheduler.lock"))).toBe(false);
}, 60_000);
