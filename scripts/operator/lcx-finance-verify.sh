#!/bin/bash
# Canonical verification gate for the finance system (2026-11-25).
# One command instead of hand-typed lists: type check, the whole finance test suite, the bridge's
# Python syntax and the scheduler suite under a watchdog (macOS has no `timeout`). Results land in
# state/verify/; state/verify/summary.txt is the one file a reviewer reads.
#   bash scripts/operator/lcx-finance-verify.sh            # verify only
#   bash scripts/operator/lcx-finance-verify.sh --restart  # and restart the scheduler if all pass
set -u
cd "$(dirname "$0")/../.." || exit 2
OUT=state/verify
mkdir -p "$OUT"
export NO_COLOR=1 FORCE_COLOR=0
SUMMARY="$OUT/summary.txt"
: >"$SUMMARY"
FAILED=0

run_limited() { # seconds logfile command...
  local limit=$1 log=$2
  shift 2
  "$@" >"$log" 2>&1 &
  local pid=$! waited=0
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$waited" -ge "$limit" ]; then
      pkill -TERM -P "$pid" 2>/dev/null; kill -TERM "$pid" 2>/dev/null; sleep 3
      pkill -KILL -P "$pid" 2>/dev/null; kill -KILL "$pid" 2>/dev/null
      echo "WATCHDOG: stopped after ${limit}s" >>"$log"
      wait "$pid" 2>/dev/null
      return 124
    fi
    sleep 1
    waited=$((waited + 1))
  done
  wait "$pid"
}

step() { # name seconds logfile command...
  local name=$1 limit=$2 log=$3
  shift 3
  local started=$(date +%s)
  run_limited "$limit" "$log" "$@"
  local code=$?
  local took=$(( $(date +%s) - started ))
  [ "$code" -ne 0 ] && FAILED=1
  echo "[$name] exit=$code ${took}s log=$log" >>"$SUMMARY"
  grep -E "Test Files|^ *Tests |error TS|WATCHDOG|FAIL " "$log" | sed 's/\x1b\[[0-9;]*m//g' | head -n 25 >>"$SUMMARY"
}

PY=python3
[ -x python/.local/moomoo-venv/bin/python ] && PY=python/.local/moomoo-venv/bin/python
{
  echo "finance verify $(date '+%Y-%m-%d %H:%M:%S %Z')"
  echo "git head: $(git rev-parse --short HEAD 2>/dev/null || echo unknown); changed files: $(git status --porcelain 2>/dev/null | wc -l | tr -d ' ')"
} >>"$SUMMARY"
step tsgo 300 "$OUT/tsgo.txt" ./node_modules/.bin/tsgo --noEmit
step python 60 "$OUT/python.txt" "$PY" -m py_compile python/moomoo_bridge.py
# A filled order must never become an unresolved claim: that failure cost 78 orders over
# 2026-12-02/03 (EWT, LIN) because the venue's own terminal verdict was discarded.
step python-order-proof 120 "$OUT/python-order-proof.txt" "$PY" python/test_moomoo_bridge_order_proof.py
step finance-tests 1200 "$OUT/finance-tests.txt" ./node_modules/.bin/vitest run src/agents/finance- src/agents/tools/finance- test/lcx-flow-
# Measured 1320-1511 s on this MacBook Air across several 2026-12-02 runs, with margin as thin as
# ~12% against the old 1500s ceiling. One run that night (23:30) completed barely 10 of ~300 test
# files in the full 1500s before the watchdog killed it -- 10x+ slower per file than every other
# run that same evening, with no code change to explain it. Whatever caused that (machine load,
# thermal throttling, a stalled child) is an infra variable this gate cannot see or control, so it
# must not be mistaken for a real test failure. Raised to give real slow runs room to finish.
step operator-tests 2700 "$OUT/operator-tests.txt" ./node_modules/.bin/vitest run test/operator/lcx-finance-

if [ "$FAILED" -eq 0 ]; then
  echo "RESULT: PASS" >>"$SUMMARY"
  if [ "${1:-}" = "--restart" ]; then
    launchctl kickstart -k "gui/$(id -u)/ai.lcx.finance.scheduler" && echo "scheduler restarted $(date '+%H:%M:%S')" >>"$SUMMARY"
  fi
else
  echo "RESULT: FAIL (scheduler not restarted)" >>"$SUMMARY"
fi
cat "$SUMMARY"
