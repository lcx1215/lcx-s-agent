#!/bin/zsh
# Start the two LCX watchdog slots when they are not already running.
#
# Why this exists: the watchdogs are ordinary processes, so nothing restarts them after a
# reboot or a crash. This script is the login fallback — idempotent, silent when
# everything is up, safe to call from a shell profile on every login.
#
# The watchdogs do NOT compete with launchd: `restartService` asks launchd to restart a
# label it owns and only spawns a service directly when launchd does not hold it. Their
# unique value under launchd is hang detection — KeepAlive restarts a dead process but
# cannot notice one that is alive and no longer working.
#
# It never deletes anything and never spawns a duplicate: each slot is keyed by its own
# pid file, and a live pid short-circuits the start. Children are spawned with Node's
# `detached: true` (setsid semantics) rather than a shell job, so they survive the
# calling shell's process-group teardown — the failure mode a plain `nohup ... &` has.

set -u
REPO="/Users/liuchengxu/Desktop/lcx-s-openclaw"
LOG="$HOME/.openclaw/logs/lcx-service-watchdog.log"
mkdir -p "$HOME/.openclaw/logs" 2>/dev/null

for slot in a b; do
  pidfile="$HOME/.openclaw/logs/lcx-watchdog-$slot.pid"
  if [[ -f "$pidfile" ]] && kill -0 "$(cat "$pidfile" 2>/dev/null)" 2>/dev/null; then
    continue
  fi
  REPO="$REPO" SLOT="$slot" LOG="$LOG" /usr/bin/env node -e '
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const out = fs.openSync(process.env.LOG, "a");
    const child = spawn("./node_modules/.bin/tsx", ["scripts/operator/lcx-service-watchdog.ts"], {
      cwd: process.env.REPO,
      detached: true,
      stdio: ["ignore", out, out],
      env: { ...process.env, NODE_OPTIONS: "", LCX_WATCHDOG_SLOT: process.env.SLOT },
    });
    child.unref();
  '
done
