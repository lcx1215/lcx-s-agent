#!/bin/zsh
# Start the two LCX watchdog slots when they are not already running.
#
# Why this exists: `launchctl bootstrap` fails with EIO on this host even from the
# user's own Terminal (reproduced 2026-10-24; a minimal plist fails the same way), so
# launchd cannot start or supervise the services. The watchdogs are the supervision
# layer, but they are ordinary processes: after a reboot nothing starts them. This
# script is the boot/login fallback — it is idempotent, silent when everything is up,
# and safe to call from a shell profile on every login.
#
# It never deletes anything and never spawns a duplicate: each slot is keyed by its own
# pid file, and a live pid short-circuits the start. Children are spawned with Node's
# `detached: true` (setsid semantics) rather than a shell job, so they survive the
# calling shell's process-group teardown — the failure mode a plain `nohup ... &` has.

set -u
REPO="/Users/liuchengxu/Desktop/lcx-s-openclaw"
LOG="$HOME/.openclaw/logs/lcx-service-watchdog.log"
mkdir -p "$HOME/.openclaw/logs" 2>/dev/null

# launchd, when it owns a service, is the supervisor: starting watchdogs as well would
# create a second owner fighting for the scheduler lock and the port. Only the login
# fallback needs watchdogs, and it only applies when launchd does not hold the labels.
if /bin/launchctl print "gui/$(id -u)/ai.lcx.finance.scheduler" >/dev/null 2>&1 \
  || /bin/launchctl print "gui/$(id -u)/ai.openclaw.serve" >/dev/null 2>&1; then
  exit 0
fi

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
