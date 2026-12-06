/**
 * lcx-chat — an interactive terminal client for the LCX system.
 *
 * Why a standalone script instead of a subcommand in src/cli: the packaged CLI
 * runs from `dist/`, so adding a command there means a full rebuild. This talks
 * to the same `/agent` endpoint the desktop app uses, runs straight from source
 * with tsx, and takes effect the moment the file changes.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-chat-cli.ts
 *   node --import tsx scripts/operator/lcx-chat-cli.ts --session agent:main:cli
 *   node --import tsx scripts/operator/lcx-chat-cli.ts --backend http://127.0.0.1:8788
 *
 * Slash commands: /new /clear /session <key> /model <id> /think <level> /help /exit
 */
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

type Payload = { text?: string; toolName?: string };
type Artifact = { name?: string; path?: string; kind?: string; bytes?: number };

const DEFAULT_BACKEND = "http://127.0.0.1:8788";

const C = {
  reset: "\u001b[0m",
  dim: "\u001b[2m",
  bold: "\u001b[1m",
  amber: "\u001b[38;5;179m",
  grey: "\u001b[38;5;245m",
  faint: "\u001b[38;5;240m",
  red: "\u001b[38;5;167m",
  green: "\u001b[38;5;71m",
  cyan: "\u001b[38;5;110m",
};

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
function c(code: string, text: string): string {
  return useColor ? `${code}${text}${C.reset}` : text;
}

/** Artifacts produced during this CLI session, newest last. /open and /artifacts read it. */
const sessionArtifacts: Artifact[] = [];

type Options = {
  backend: string;
  sessionKey: string;
  model?: string;
  thinking?: string;
};

function parseArgs(argv: string[]): Options {
  const options: Options = {
    backend: DEFAULT_BACKEND,
    sessionKey: `agent:main:cli-${Date.now().toString(36)}`,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--backend" && argv[i + 1]) {
      options.backend = argv[i + 1].replace(/\/+$/, "");
      i += 1;
    } else if (arg === "--session" && argv[i + 1]) {
      options.sessionKey = argv[i + 1];
      i += 1;
    } else if (arg === "--model" && argv[i + 1]) {
      options.model = argv[i + 1];
      i += 1;
    } else if (arg === "--think" && argv[i + 1]) {
      options.thinking = argv[i + 1];
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        [
          "lcx-chat — talk to the LCX system from the terminal",
          "",
          "  --backend <url>    gateway base url (default http://127.0.0.1:8788)",
          "  --session <key>    session key; reuse it to keep context",
          "  --model <id>       model override",
          "  --think <level>    off | minimal | low | medium | high",
          "",
          "In-session: /new /clear /session <key> /model <id> /think <level> /help /exit",
        ].join("\n") + "\n",
      );
      process.exit(0);
    }
  }
  return options;
}

/** Minimal terminal markdown: headings, bold, inline code, fenced code. */
function renderMarkdown(text: string): string {
  const lines = String(text ?? "").split("\n");
  const out: string[] = [];
  let inCode = false;
  for (const line of lines) {
    if (line.startsWith("```")) {
      inCode = !inCode;
      if (inCode) {
        const lang = line.slice(3).trim();
        out.push(c(C.faint, `  ┌─ ${lang || "code"}`));
      } else {
        out.push(c(C.faint, "  └─"));
      }
      continue;
    }
    if (inCode) {
      out.push(c(C.grey, `  │ ${line}`));
      continue;
    }
    let rendered = line
      .replace(/`([^`]+)`/g, (_, code) => c(C.amber, code))
      .replace(/\*\*([^*]+)\*\*/g, (_, b) => c(C.bold, b))
      .replace(/^###\s+(.*)$/, (_, h) => c(C.bold, h))
      .replace(/^##\s+(.*)$/, (_, h) => c(C.bold, h))
      .replace(/^#\s+(.*)$/, (_, h) => c(C.bold, h));
    if (/^\s*[-*]\s+/.test(rendered)) {
      rendered = rendered.replace(/^(\s*)[-*]\s+/, (_, pad) => `${pad}  · `);
    }
    out.push(rendered);
  }
  return out.join("\n");
}

function timestamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Pull artifact paths out of a tool payload's JSON, if it carries any. */
function extractArtifacts(text: string): Artifact[] {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.includes('"artifacts"')) {
    return [];
  }
  // The payload may be a JSON object, or a JSON object nested as a string.
  const candidates: string[] = [trimmed];
  try {
    const parsed = JSON.parse(trimmed) as { content?: Array<{ text?: string }> };
    const inner = parsed?.content?.[0]?.text;
    if (typeof inner === "string") {
      candidates.push(inner);
    }
  } catch {
    /* not a wrapper; the raw candidate is enough */
  }
  for (const candidate of candidates) {
    try {
      const obj = JSON.parse(candidate) as { artifacts?: Artifact[] };
      if (Array.isArray(obj.artifacts) && obj.artifacts.length > 0) {
        return obj.artifacts.filter((a) => typeof a.path === "string");
      }
    } catch {
      /* try next */
    }
  }
  return [];
}

async function checkBackend(backend: string): Promise<boolean> {
  try {
    const res = await fetch(`${backend}/agent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "ping" }),
      signal: AbortSignal.timeout(1500),
    });
    // Any HTTP answer means the gateway is listening; we do not care about the body.
    return res.status > 0;
  } catch {
    return false;
  }
}

function banner(options: Options): void {
  const line = "─".repeat(52);
  process.stdout.write(
    [
      "",
      c(C.amber, "  LCX") + c(C.faint, " · terminal"),
      c(C.faint, `  ${line}`),
      `  ${c(C.grey, "session")}  ${options.sessionKey}`,
      `  ${c(C.grey, "backend")}  ${options.backend}`,
      `  ${c(C.grey, "help")}     /help  ·  ${c(C.grey, "exit")} /exit`,
      "",
    ].join("\n"),
  );
}

async function sendTurn(options: Options, message: string): Promise<void> {
  const started = Date.now();
  const controller = new AbortController();
  const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let frame = 0;
  let spinnerActive = process.stdout.isTTY;
  const spinner = spinnerActive
    ? setInterval(() => {
        process.stdout.write(
          `\r${c(C.faint, `${spinnerFrames[frame % spinnerFrames.length]} thinking`)}   `,
        );
        frame += 1;
      }, 90)
    : null;

  const stopSpinner = () => {
    if (spinner) {
      clearInterval(spinner);
    }
    if (spinnerActive) {
      process.stdout.write("\r" + " ".repeat(24) + "\r");
      spinnerActive = false;
    }
  };

  try {
    const body: Record<string, unknown> = {
      message,
      sessionKey: options.sessionKey,
    };
    if (options.model) {
      body.model = options.model;
    }
    if (options.thinking) {
      body.thinking = options.thinking;
    }
    const res = await fetch(`${options.backend}/agent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = (await res.json()) as {
      ok?: boolean;
      error?: string;
      payloads?: Payload[];
      runId?: string;
    };
    stopSpinner();
    const ms = Date.now() - started;

    if (!data.ok) {
      process.stdout.write(
        `${c(C.red, "  ✕")} ${data.error || `HTTP ${res.status}`}\n` +
          c(C.faint, `    ${(ms / 1000).toFixed(1)}s · session ${options.sessionKey}\n`),
      );
      return;
    }

    const payloads = Array.isArray(data.payloads) ? data.payloads : [];
    if (payloads.length === 0) {
      process.stdout.write(c(C.faint, "  (empty reply)\n"));
    }
    for (const payload of payloads) {
      const text = String(payload.text ?? "");
      if (payload.toolName) {
        process.stdout.write(
          `  ${c(C.faint, "┃")} ${c(C.cyan, payload.toolName)} ${c(C.faint, text.slice(0, 120))}\n`,
        );
        const artifacts = extractArtifacts(text);
        for (const artifact of artifacts) {
          sessionArtifacts.push(artifact);
          const size =
            typeof artifact.bytes === "number" ? ` ${(artifact.bytes / 1024).toFixed(0)}KB` : "";
          process.stdout.write(
            `  ${c(C.faint, "┃")} ${c(C.green, "◆")} ${artifact.name ?? "file"}${c(C.faint, size)} ${c(C.faint, artifact.path ?? "")}\n`,
          );
        }
        continue;
      }
      if (!text.trim()) {
        continue;
      }
      process.stdout.write(renderMarkdown(text) + "\n");
    }
    const images = sessionArtifacts.filter((a) => a.kind === "image" && a.path);
    if (images.length > 0) {
      process.stdout.write(
        c(C.faint, `  ${images.length} 张图 · /open 打开最新 · /artifacts 列出全部`) + "\n",
      );
    }
    process.stdout.write(
      c(C.faint, `  ${timestamp()} · ${(ms / 1000).toFixed(1)}s · ${data.runId ?? ""}`) + "\n\n",
    );
  } catch (error) {
    stopSpinner();
    const messageText = error instanceof Error ? error.message : String(error);
    process.stdout.write(`${c(C.red, "  ✕")} ${messageText}\n`);
  }
}

function help(): void {
  process.stdout.write(
    [
      "",
      c(C.bold, "  commands"),
      `    ${c(C.amber, "/new")}              start a fresh session key`,
      `    ${c(C.amber, "/clear")}            clear the terminal`,
      `    ${c(C.amber, "/session <key>")}    switch to an explicit session key`,
      `    ${c(C.amber, "/model <id>")}       set a model override`,
      `    ${c(C.amber, "/think <level>")}    off | minimal | low | medium | high | xhigh | adaptive`,
      `    ${c(C.amber, "/open [n]")}         open the latest (or nth) artifact`,
      `    ${c(C.amber, "/artifacts")}        list artifacts produced this session`,
      `    ${c(C.amber, "/improve")}          observe system state via the RSI loop (dry run)`,
      `    ${c(C.amber, "/status")}           show current settings`,
      `    ${c(C.amber, "/help")}             this list`,
      `    ${c(C.amber, "/exit")}             quit`,
      "",
      c(C.faint, "  Enter sends · Ctrl+C twice exits · history is per-run"),
      c(C.faint, "  Ask it to analyse or draw something; artifacts show up here."),
      "",
    ].join("\n"),
  );
}

function openArtifact(arg: string): void {
  if (sessionArtifacts.length === 0) {
    process.stdout.write(
      c(C.grey, "  no artifacts yet — ask for an analysis or a chart first") + "\n",
    );
    return;
  }
  let index = sessionArtifacts.length - 1;
  if (arg) {
    const n = Number.parseInt(arg, 10);
    if (Number.isFinite(n) && n >= 1 && n <= sessionArtifacts.length) {
      index = n - 1;
    } else {
      process.stdout.write(c(C.grey, `  index must be 1..${sessionArtifacts.length}`) + "\n");
      return;
    }
  }
  const target = sessionArtifacts[index];
  if (!target?.path) {
    return;
  }
  try {
    const child = spawn("open", [target.path], { stdio: "ignore", detached: true });
    child.unref();
    process.stdout.write(c(C.green, "  ↗ opened ") + c(C.faint, target.path) + "\n");
  } catch {
    process.stdout.write(c(C.faint, `  ${target.path}`) + "\n");
  }
}

function listArtifacts(): void {
  if (sessionArtifacts.length === 0) {
    process.stdout.write(c(C.grey, "  none this session") + "\n");
    return;
  }
  sessionArtifacts.forEach((a, i) => {
    const size = typeof a.bytes === "number" ? ` ${(a.bytes / 1024).toFixed(0)}KB` : "";
    process.stdout.write(
      `  ${c(C.faint, String(i + 1).padStart(2))}  ${c(C.cyan, a.kind ?? "file")}${c(C.faint, size)}  ${a.name ?? ""}\n`,
    );
  });
}

/** /improve — run the RSI loop's observation phase and show what it sees. */
function runImprove(onDone: () => void): void {
  const configPath = path.join(REPO_ROOT, "ops", "architecture", "rsi-config.json");
  const script = path.join(REPO_ROOT, "scripts", "operator", "lcx-rsi-loop.ts");
  const tsx = path.join(REPO_ROOT, "node_modules", "tsx", "dist", "esm", "index.mjs");
  process.stdout.write(c(C.faint, "  observing system state (dry run, no edits)…") + "\n");
  const child = spawn(
    process.execPath,
    ["--import", tsx, script, "--config", configPath, "--dry-run", "--json"],
    { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += String(chunk)));
  child.stderr.on("data", (chunk) => (err += String(chunk)));
  child.on("close", () => {
    try {
      const parsed = JSON.parse(out) as {
        iterations: number;
        decisions: Array<{ decision: string; reason: string; cheats: string[] }>;
        ledger: string;
      };
      process.stdout.write(
        `  ${c(C.green, "✓")} ${parsed.iterations} 轮观测 · 账本 ${c(C.faint, parsed.ledger)}\n`,
      );
      for (const d of parsed.decisions) {
        process.stdout.write(`  ${c(C.faint, "·")} ${d.decision} ${c(C.faint, d.reason)}\n`);
      }
      process.stdout.write(
        c(
          C.faint,
          "  要它真的动手：node --import tsx scripts/operator/lcx-rsi-loop.ts --config ops/architecture/rsi-config.json\n",
        ),
      );
    } catch {
      process.stdout.write(
        c(C.red, "  ✕ improve failed: ") + c(C.faint, (err || out).slice(0, 300)) + "\n",
      );
    }
    onDone();
  });
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const options = parseArgs(argv);
  banner(options);

  const reachable = await checkBackend(options.backend);
  if (!reachable) {
    process.stdout.write(
      c(C.red, `  ✕ backend unreachable: ${options.backend}\n`) +
        c(C.faint, "    start it with: openclaw serve   (or check the port)\n\n"),
    );
    return;
  }
  process.stdout.write(c(C.green, "  ✓ connected") + "\n\n");

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    historySize: 200,
  });
  let closing = false;
  let busy = false;
  let observing = false;
  const queue: string[] = [];

  const prompt = () => {
    if (!closing) {
      rl.setPrompt(c(C.amber, "› "));
      rl.prompt();
    }
  };

  // A turn is async; without serialization a second line (or /exit from piped
  // input) would race the in-flight request and its output would be lost.
  const drain = () => {
    if (busy || closing) {
      return;
    }
    const next = queue.shift();
    if (next === undefined) {
      prompt();
      return;
    }
    busy = true;
    void sendTurn(options, next)
      .catch(() => undefined)
      .then(() => {
        busy = false;
        drain();
      });
  };

  rl.on("line", (raw) => {
    const line = raw.trim();
    if (!line) {
      prompt();
      return;
    }
    if (line.startsWith("/")) {
      const [cmd, ...rest] = line.split(/\s+/);
      const arg = rest.join(" ").trim();
      if (cmd === "/exit" || cmd === "/quit") {
        // Let any in-flight turn finish before leaving so its output is not lost.
        if (busy || observing) {
          process.stdout.write(c(C.faint, "  waiting for the current turn…") + "\n");
          const wait = setInterval(() => {
            if (!busy && !observing) {
              clearInterval(wait);
              closing = true;
              rl.close();
            }
          }, 120);
          return;
        }
        closing = true;
        rl.close();
        return;
      }
      if (cmd === "/help") {
        help();
      } else if (cmd === "/clear") {
        process.stdout.write("\u001b[2J\u001b[H");
        banner(options);
      } else if (cmd === "/new") {
        options.sessionKey = `agent:main:cli-${Date.now().toString(36)}`;
        process.stdout.write(c(C.grey, `  new session ${options.sessionKey}`) + "\n");
      } else if (cmd === "/session") {
        if (arg) {
          options.sessionKey = arg;
          process.stdout.write(c(C.grey, `  session ${options.sessionKey}`) + "\n");
        } else {
          process.stdout.write(c(C.grey, `  ${options.sessionKey}`) + "\n");
        }
      } else if (cmd === "/model") {
        options.model = arg || undefined;
        process.stdout.write(c(C.grey, `  model ${options.model ?? "(default)"}`) + "\n");
      } else if (cmd === "/think") {
        options.thinking = arg || undefined;
        process.stdout.write(c(C.grey, `  thinking ${options.thinking ?? "(default)"}`) + "\n");
      } else if (cmd === "/open") {
        openArtifact(arg);
      } else if (cmd === "/artifacts") {
        listArtifacts();
      } else if (cmd === "/improve") {
        observing = true;
        runImprove(() => {
          observing = false;
        });
      } else if (cmd === "/status") {
        process.stdout.write(
          c(
            C.grey,
            `  session ${options.sessionKey}\n  model ${options.model ?? "(default)"}\n  thinking ${options.thinking ?? "(default)"}\n  backend ${options.backend}`,
          ) + "\n",
        );
      } else {
        process.stdout.write(c(C.grey, `  unknown command ${cmd} — try /help`) + "\n");
      }
      prompt();
      return;
    }
    queue.push(line);
    drain();
  });

  rl.on("close", () => {
    closing = true;
    const finish = () => {
      process.stdout.write(c(C.faint, "\n  bye\n"));
      process.exit(0);
    };
    // Piped input hits EOF while a turn is still running; exiting immediately
    // would discard its output. Wait for the in-flight turn first.
    if (busy || observing) {
      const wait = setInterval(() => {
        if (!busy && !observing) {
          clearInterval(wait);
          finish();
        }
      }, 120);
      return;
    }
    finish();
  });

  rl.on("SIGINT", () => {
    if (closing) {
      process.exit(0);
    }
    closing = true;
    rl.close();
  });

  prompt();
}

const invokedPath = process.argv[1] ? new URL(`file://${process.argv[1]}`).pathname : "";
if (invokedPath.endsWith("lcx-chat-cli.ts")) {
  void main();
}
