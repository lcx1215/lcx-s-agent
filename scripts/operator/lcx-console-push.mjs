#!/usr/bin/env node
import crypto from "node:crypto";
/**
 * Push the public snapshot to the authenticated Live console backend.
 *
 * Usage:
 *   node scripts/operator/lcx-console-push.mjs
 *   node scripts/operator/lcx-console-push.mjs --watch --interval 30
 *   node scripts/operator/lcx-console-push.mjs --dry-run
 *
 * Config (env or state/finance/console-ingest.env):
 *   LCX_CONSOLE_INGEST_URL=https://<live-site>
 *   LCX_CONSOLE_INGEST_KEY_ID=<key id>
 *   LCX_CONSOLE_INGEST_SECRET=<secret>
 *
 * Boundary: outbound only. The local trading system is never exposed inbound.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSnapshot } from "./lcx-console-snapshot.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const defaultEnvFile = path.join(repoRoot, "state/finance/console-ingest.env");

function parseArgs(argv) {
  const args = { watch: false, interval: 30, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--watch") {
      args.watch = true;
    } else if (token === "--dry-run") {
      args.dryRun = true;
    } else if (token === "--interval") {
      args.interval = Number(argv[++i] || 30);
    } else if (token === "--url") {
      args.url = argv[++i];
    } else if (token === "--key-id") {
      args.keyId = argv[++i];
    } else if (token === "--help" || token === "-h") {
      args.help = true;
    } else {
      throw new Error(`unknown argument: ${token}`);
    }
  }
  if (!Number.isFinite(args.interval) || args.interval < 5) {
    args.interval = 5;
  }
  return args;
}

function loadEnvFile(file) {
  const out = {};
  try {
    const text = fs.readFileSync(file, "utf8");
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }
      const idx = trimmed.indexOf("=");
      if (idx <= 0) {
        continue;
      }
      const key = trimmed.slice(0, idx).trim();
      let value = trimmed.slice(idx + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      out[key] = value;
    }
  } catch {
    // env file is optional
  }
  return out;
}

function resolveConfig(args) {
  const fromFile = loadEnvFile(process.env.LCX_CONSOLE_ENV_FILE || defaultEnvFile);
  const url = args.url || process.env.LCX_CONSOLE_INGEST_URL || fromFile.LCX_CONSOLE_INGEST_URL;
  const keyId =
    args.keyId || process.env.LCX_CONSOLE_INGEST_KEY_ID || fromFile.LCX_CONSOLE_INGEST_KEY_ID;
  const secret = process.env.LCX_CONSOLE_INGEST_SECRET || fromFile.LCX_CONSOLE_INGEST_SECRET;
  const missing = [];
  if (!url) {
    missing.push("LCX_CONSOLE_INGEST_URL");
  }
  if (!keyId) {
    missing.push("LCX_CONSOLE_INGEST_KEY_ID");
  }
  if (!secret) {
    missing.push("LCX_CONSOLE_INGEST_SECRET");
  }
  if (missing.length > 0) {
    throw new Error(`missing config: ${missing.join(", ")}`);
  }
  return { url: url.replace(/\/+$/, ""), keyId, secret };
}

function sign(secret, timestamp, nonce, rawBody) {
  const bodyHash = crypto.createHash("sha256").update(rawBody).digest("hex");
  return crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${nonce}.${bodyHash}`)
    .digest("hex");
}

async function pushOnce(config) {
  const snapshot = buildSnapshot(repoRoot);
  const rawBody = JSON.stringify(snapshot);
  const timestamp = Date.now();
  const nonce = crypto.randomUUID();
  const signature = sign(config.secret, timestamp, nonce, rawBody);

  if (process.argv.includes("--dry-run")) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          snapshotId: snapshot.snapshotId,
          publishedAt: snapshot.publishedAt,
          bytes: Buffer.byteLength(rawBody),
          target: config.url,
        },
        null,
        2,
      ),
    );
    return;
  }

  const response = await fetch(`${config.url}/api/v1/ingest/snapshot`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-lcx-key-id": config.keyId,
      "x-lcx-timestamp": String(timestamp),
      "x-lcx-nonce": nonce,
      "x-lcx-signature": signature,
    },
    body: rawBody,
  });

  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 500) };
  }

  const summary = {
    ok: response.ok,
    status: response.status,
    snapshotId: snapshot.snapshotId,
    publishedAt: snapshot.publishedAt,
    duplicate: body.duplicate ?? null,
    code: body.code ?? null,
    errors: body.errors ?? null,
  };
  console.log(JSON.stringify(summary, null, 2));

  if (!response.ok) {
    const error = new Error(`ingest rejected with ${response.status}`);
    error.summary = summary;
    throw error;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`Usage: node scripts/operator/lcx-console-push.mjs [--watch] [--interval 30] [--dry-run]

Config: LCX_CONSOLE_INGEST_URL / LCX_CONSOLE_INGEST_KEY_ID / LCX_CONSOLE_INGEST_SECRET
        or state/finance/console-ingest.env`);
    return;
  }

  const config = resolveConfig(args);
  console.log(
    JSON.stringify(
      {
        target: config.url,
        keyId: config.keyId,
        mode: args.watch ? "watch" : "once",
        intervalSeconds: args.interval,
      },
      null,
      2,
    ),
  );

  if (!args.watch) {
    await pushOnce(config);
    return;
  }

  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (!stopping) {
    try {
      await pushOnce(config);
    } catch (error) {
      console.error(
        JSON.stringify(
          {
            ok: false,
            at: new Date().toISOString(),
            message: error.message,
            summary: error.summary ?? null,
          },
          null,
          2,
        ),
      );
    }
    if (stopping) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, args.interval * 1000));
  }
}

main().catch((error) => {
  console.error(
    JSON.stringify({ ok: false, message: error.message, summary: error.summary ?? null }, null, 2),
  );
  process.exit(1);
});
