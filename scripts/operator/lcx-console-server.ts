/**
 * LCX Console server — loopback-only backend for the Codex-style chat UI.
 *
 * Boundaries:
 * - Serves the HTML/SVG from lcx-console-ui.ts, no CDN, no new dependency.
 * - /agent forwards verbatim to LCX serve's /agent (127.0.0.1:8788). It does NOT
 *   add tools, bypass gates, or touch ledgers. The existing serve owns auth/session.
 * - /sessions is LOCAL metadata only (titles + message history for the sidebar).
 *   It never reads/writes serve's session store; the real context lives in serve,
 *   keyed by sessionKey. Each console session gets agent:main:console-<uuid8>.
 * - State path: ~/.openclaw/workspace/state/lcx-console/sessions.json
 *   (user state dir, NOT repo state/ which is gitignored runtime-only).
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { BRAND_EN, ICON_SVG, loadHtml } from "./lcx-console-ui.ts";
import { DEFAULT_WORKSPACE_LOG_DIR } from "./lcx-local-paths.ts";

export const DEFAULT_PORT = 8789;
export const BACKEND = "http://127.0.0.1:8788";

export type ConsoleSession = {
  id: string;
  title: string;
  sessionKey: string;
  messages: unknown[];
  createdAt: string;
  updatedAt: string;
};

function stateDir(): string {
  const home =
    process.env.OPENCLAW_STATE_DIR || path.join(process.env.HOME ?? "", ".openclaw", "workspace");
  return path.join(home, "state", "lcx-console");
}
function sessionsFile(): string {
  return path.join(stateDir(), "sessions.json");
}

export function makeSessionKey(id: string): string {
  return `agent:main:console-${id
    .replace(/[^a-z0-9_-]/gi, "")
    .slice(0, 24)
    .toLowerCase()}`;
}

export async function readSessions(): Promise<ConsoleSession[]> {
  try {
    const raw = await fs.readFile(sessionsFile(), "utf8");
    const value = JSON.parse(raw);
    return Array.isArray(value) ? (value as ConsoleSession[]) : [];
  } catch {
    return [];
  }
}

export async function writeSessions(sessions: ConsoleSession[]): Promise<void> {
  await fs.mkdir(stateDir(), { recursive: true });
  await fs.writeFile(sessionsFile(), `${JSON.stringify(sessions, null, 2)}\n`, { mode: 0o600 });
}

export type SystemStatus = {
  at: string;
  audit: { available: boolean; errors: number; warns: number; top?: string } | null;
  finance: { available: boolean; venue?: string; phase?: string; tickAgeSeconds?: number } | null;
  model: { available: boolean; note: string };
  boundary: "read_only_status_projection";
};

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

/** Aggregate existing receipts into a bounded, honest status projection. */
export async function readSystemStatus(): Promise<SystemStatus> {
  const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");
  // Run the audit live instead of reading a cached snapshot. A stale snapshot
  // made the UI show an error that had already been repaired; that is exactly
  // the false-status this dashboard exists to prevent.
  let auditObj: Record<string, unknown> | null = null;
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const tsx = path.join(repo, "node_modules", "tsx", "dist", "esm", "index.mjs");
    const script = path.join(repo, "scripts", "operator", "lcx-self-audit.ts");
    const { stdout } = await execFileAsync(process.execPath, ["--import", tsx, script, "--json"], {
      cwd: repo,
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as unknown;
    auditObj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    auditObj = null;
  }
  const counts =
    auditObj?.counts && typeof auditObj.counts === "object"
      ? (auditObj.counts as Record<string, unknown>)
      : {};
  const findings = Array.isArray(auditObj?.findings)
    ? (auditObj.findings as Array<{ kind?: string; severity?: string }>)
    : [];
  const top = findings.find((f) => f.severity === "error")?.kind ?? findings[0]?.kind;

  const financeRaw = await readJson(path.join(repo, "state", "finance", "resident-status.json"));
  const fin =
    financeRaw && typeof financeRaw === "object" ? (financeRaw as Record<string, unknown>) : null;

  // Model availability is a live fact, not an assumption. `lcx-balance-preflight.ts
  // --write` is the owner of that fact: it probes the provider's balance endpoint and
  // writes a receipt. Read the receipt instead of hardcoding "unknown" — the dashboard
  // showed a question mark forever because this projection never looked at the file the
  // probe had already written. A missing/stale/unreadable receipt stays `unknown`, and
  // an unreadable response is never reported as `unfunded`.
  const balanceRaw = await readJson(
    path.join(DEFAULT_WORKSPACE_LOG_DIR, "lcx-balance-preflight-latest.json"),
  );
  const balance =
    balanceRaw && typeof balanceRaw === "object" ? (balanceRaw as Record<string, unknown>) : null;
  const balanceCheckedAt =
    typeof balance?.checkedAt === "string" ? Date.parse(balance.checkedAt) : Number.NaN;
  const balanceFresh =
    Number.isFinite(balanceCheckedAt) && Date.now() - balanceCheckedAt < 24 * 60 * 60_000;
  const balanceVerdict = typeof balance?.verdict === "string" ? balance.verdict : undefined;
  const modelStatus: SystemStatus["model"] =
    balanceFresh && balanceVerdict
      ? {
          available: balanceVerdict === "funded",
          note:
            balanceVerdict === "funded"
              ? "funded (balance preflight)"
              : balanceVerdict === "unfunded"
                ? "unfunded (balance preflight)"
                : "unknown (balance unreadable)",
        }
      : { available: false, note: "unknown (no fresh balance receipt)" };

  return {
    at: new Date().toISOString(),
    audit: auditObj
      ? {
          available: true,
          errors: Number(counts.error ?? 0),
          warns: Number(counts.warn ?? 0),
          ...(top ? { top } : {}),
        }
      : { available: false, errors: 0, warns: 0 },
    finance: fin
      ? {
          available: true,
          ...(typeof fin.venue === "string" ? { venue: fin.venue } : {}),
          ...(typeof fin.phase === "string" ? { phase: fin.phase } : {}),
          ...(typeof fin.lastTickAgeSeconds === "number"
            ? { tickAgeSeconds: fin.lastTickAgeSeconds }
            : {}),
        }
      : null,
    model: modelStatus,
    boundary: "read_only_status_projection",
  };
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readBody(
  req: http.IncomingMessage,
  limit = 2_000_000,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) {
      throw new Error("payload too large");
    }
    chunks.push(chunk as Buffer);
  }
  if (!chunks.length) {
    return {};
  }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid body");
  }
  return value as Record<string, unknown>;
}

export async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      // Re-read from disk per request so editing the .html takes effect without
      // restarting the long-lived process.
      const page = loadHtml();
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(page);
      return;
    }
    if (req.method === "GET" && url.pathname === "/icon.svg") {
      res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" });
      res.end(ICON_SVG);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/status") {
      // Read existing receipts; never recompute or fabricate. If a source is
      // missing, say so — "unreadable" must not become "healthy".
      const status = await readSystemStatus();
      json(res, 200, status);
      return;
    }

    if (req.method === "GET" && url.pathname === "/sessions") {
      const sessions = await readSessions();
      json(res, 200, { ok: true, sessions });
      return;
    }

    if (req.method === "POST" && url.pathname === "/sessions") {
      const body = await readBody(req);
      const now = new Date().toISOString();
      const id = randomUUID().replace(/-/g, "").slice(0, 12);
      const session: ConsoleSession = {
        id,
        title:
          typeof body.title === "string" && body.title.trim()
            ? body.title.trim().slice(0, 80)
            : "新会话",
        sessionKey: makeSessionKey(id),
        messages: Array.isArray(body.messages) ? body.messages : [],
        createdAt: now,
        updatedAt: now,
      };
      const sessions = await readSessions();
      sessions.unshift(session);
      await writeSessions(sessions);
      json(res, 201, { ok: true, session });
      return;
    }

    const sessionMatch = url.pathname.match(/^\/sessions\/([^/]+)$/);
    if (sessionMatch) {
      const id = decodeURIComponent(sessionMatch[1]);
      const sessions = await readSessions();
      const index = sessions.findIndex((s) => s.id === id);

      if (req.method === "DELETE" && index >= 0) {
        sessions.splice(index, 1);
        await writeSessions(sessions);
        json(res, 200, { ok: true, deleted: id });
        return;
      }
      if (req.method === "PATCH" && index >= 0) {
        const body = await readBody(req);
        if (typeof body.title === "string" && body.title.trim()) {
          sessions[index].title = body.title.trim().slice(0, 80);
        }
        if (Array.isArray(body.messages)) {
          sessions[index].messages = body.messages;
        }
        sessions[index].updatedAt = new Date().toISOString();
        await writeSessions(sessions);
        json(res, 200, { ok: true, session: sessions[index] });
        return;
      }
    }

    if (req.method === "POST" && url.pathname === "/agent") {
      // readBody already parsed JSON; re-serialize a clean, bounded payload.
      const parsed = await readBody(req);
      const message = typeof parsed.message === "string" ? parsed.message : "";
      const clean: Record<string, unknown> = { message: message.slice(0, 200_000) };
      if (typeof parsed.sessionKey === "string" && parsed.sessionKey.trim()) {
        clean.sessionKey = parsed.sessionKey.trim();
      }
      for (const key of ["agentId", "model", "thinking", "lane"] as const) {
        if (parsed[key] !== undefined) {
          clean[key] = parsed[key];
        }
      }
      const payload = Buffer.from(JSON.stringify(clean));
      const upstream = http.request(
        `${BACKEND}/agent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "Content-Length": payload.length },
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, {
            "Content-Type": "application/json; charset=utf-8",
          });
          upRes.pipe(res);
        },
      );
      upstream.on("error", (error) => {
        json(res, 502, { ok: false, error: `backend unreachable: ${error.message}` });
      });
      upstream.end(payload);
      return;
    }

    json(res, 404, { ok: false, error: "not found" });
  } catch (error) {
    json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

export function main(args: string[] = process.argv.slice(2)): http.Server {
  const index = args.indexOf("--port");
  const port = index === -1 ? DEFAULT_PORT : Number(args[index + 1]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("--port must be in [1024,65535]");
  }
  const server = http.createServer((req, res) => {
    void handle(req, res);
  });
  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(
      `LCX Console (${BRAND_EN}): http://127.0.0.1:${port}  (backend ${BACKEND}/agent)\n`,
    );
  });
  return server;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
const modulePath = path.resolve(new URL(import.meta.url).pathname);
if (invokedPath !== null && invokedPath === modulePath) {
  main();
}
