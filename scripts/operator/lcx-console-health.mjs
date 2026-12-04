#!/usr/bin/env node
/**
 * Public console reachability check.
 *
 * GATE (memory/finance-system-map.md section 7): read-only, same spirit as
 * lcx-finance-health.ts -- a two-second answer to "is the public site actually
 * reachable and fresh" instead of eyeballing cloudflared/push logs. AWS Quick has
 * no standing permission to run itself on a timer against this repo, so this is
 * meant to be run by hand or at the start of a session.
 *
 * Checks TWO independent paths and reports both, because they can fail
 * independently:
 *   1. The live site directly (LCX_CONSOLE_INGEST_URL from console-ingest.env) --
 *      this is what the push script writes to every 60s.
 *   2. The custom domain through the Cloudflare Tunnel (--domain, optional) --
 *      this depends on cloudflared and the local edge-proxy staying up, which
 *      has its own failure modes independent of the live site itself.
 *
 * A snapshot older than --stale-after-seconds (default 180, 3x the 60s push
 * interval) counts as stale even if the HTTP call itself succeeds: a server that
 * answers but hasn't heard from the pusher in a while is not "healthy", it is
 * "about to be reported stale" -- same reasoning as the scheduler health check
 * distinguishing "ran" from "ran recently enough".
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-console-health.mjs
 *   node --import tsx scripts/operator/lcx-console-health.mjs --domain https://bot.example.uk
 *   node --import tsx scripts/operator/lcx-console-health.mjs --stale-after-seconds 300
 *
 * Exit code 0 = healthy, 1 = unreachable or stale (stderr explains which check and why).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const defaultEnvFile = path.join(repoRoot, "state/finance/console-ingest.env");

function loadEnvFile(file) {
  const out = {};
  try {
    const text = fs.readFileSync(file, "utf8");
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }
      const eq = trimmed.indexOf("=");
      if (eq < 0) {
        continue;
      }
      out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
    }
  } catch {
    // Absent env file: caller decides whether that is fatal.
  }
  return out;
}

async function checkEndpoint(label, baseUrl, { timeoutMs = 8000 } = {}) {
  if (!baseUrl) {
    return { label, ok: false, reason: "no_url_configured" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/v1/health`, {
      signal: controller.signal,
      headers: { "user-agent": "lcx-console-health-check/1" },
    });
    if (!res.ok) {
      return { label, ok: false, reason: `http_${res.status}`, url: baseUrl };
    }
    const body = await res.json();
    return { label, ok: true, url: baseUrl, body };
  } catch (error) {
    return {
      label,
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
      url: baseUrl,
    };
  } finally {
    clearTimeout(timer);
  }
}

function parseArgs(argv) {
  const out = { staleAfterSeconds: 180 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--domain") {
      out.domain = argv[index + 1];
      index += 1;
    } else if (arg === "--stale-after-seconds") {
      out.staleAfterSeconds = Number(argv[index + 1]);
      index += 1;
    } else if (arg === "--env-file") {
      out.envFile = argv[index + 1];
      index += 1;
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envFile = args.envFile || defaultEnvFile;
  const env = loadEnvFile(envFile);
  const liveUrl = process.env.LCX_CONSOLE_INGEST_URL || env.LCX_CONSOLE_INGEST_URL;

  const checks = await Promise.all([
    checkEndpoint("live_site", liveUrl),
    ...(args.domain ? [checkEndpoint("custom_domain", args.domain)] : []),
  ]);

  let healthy = true;
  for (const check of checks) {
    if (!check.ok) {
      healthy = false;
      continue;
    }
    const hasSnapshot = check.body?.hasSnapshot;
    if (hasSnapshot === false) {
      check.staleness = "no_snapshot_yet";
      healthy = false;
      continue;
    }
    // The server computes this itself (server.js handleHealth) from its own clock and
    // stored snapshot, which is more trustworthy than re-deriving it from `publishedAt`
    // against this machine's clock -- the two processes can disagree on wall time.
    const ageSeconds = check.body?.ageSeconds;
    if (typeof ageSeconds === "number") {
      check.ageSeconds = ageSeconds;
      if (!Number.isFinite(ageSeconds) || ageSeconds > args.staleAfterSeconds) {
        check.staleness = `stale_over_${args.staleAfterSeconds}s`;
        healthy = false;
      } else {
        check.staleness = "fresh";
      }
    }
  }

  process.stdout.write(`${JSON.stringify({ ok: healthy, checks }, null, 2)}\n`);
  process.exitCode = healthy ? 0 : 1;
}

void main();
