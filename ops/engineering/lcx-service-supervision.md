# LCX service supervision — failure modes and controls (2026-10-24)

One page that answers "what can kill the two resident services, and what stops it".
The services are `serve` (loopback:8788) and the finance `scheduler` (loop + intraday +
research spawn). Neither is registered with launchd on this host.

**launchd evidence (2026-10-24).** `launchctl bootstrap` fails with `5: Input/output
error` for these plists — and, decisively, it fails the same way from the user's own
Terminal (03:42), so this is a host-level launchd refusal, not a sandbox artifact of the
agent. Also failing: the `user/501` domain, a `plutil`-rewritten copy, legacy
`launchctl load -w -S Aqua`, and a minimal `sleep 300` plist. `launchctl print` and
`enable` work; `launchctl submit` exits 1; `log show` cannot run while sandboxed; the
richer error needs root. Until launchd is repaired (reboot or root diagnosis), the
watchdogs below are the supervision layer, and `~/.zshrc` starts them at login.

**One owner (2026-10-24).** The two loaded launchd jobs kept retrying every 30 s and
failing (`/bin/sh: …/tsx: Operation not permitted`, exit 126), writing ~14 KB of noise a
day into `finance-scheduler.err.log` while the services ran under the watchdogs. They
are now `bootout` (exit 0) and `disable` entries in `gui/501`, and the error log stopped
growing — verified over 70 s with both services still up. That is the only state in
which supervision has exactly one owner. `disable` persists across boots: restoring
launchd later needs `launchctl enable gui/501/<label>` before `bootstrap`.

## Failure modes → controls → residual risk

| #   | Failure                                                            | Control                                                                                                                                                                                                                                                                                    | Residual                                                                                                                                                                                                                                                                                 |
| --- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- |
| 1   | Process exits (crash, OOM, unhandled rejection)                    | `lcx-service-watchdog.ts` spawns the plist's exact argv/env directly (no launchd); 5-minute per-service backoff                                                                                                                                                                            | up to 30 s to notice; a crash loop is throttled, not fixed. A relaunch counts only when the _service_ is confirmed up (pid file or port within 90 s); a launcher pid alone is not proof, and the child's own stdout/stderr now goes to the plist's log paths, so a death is attributable |     |
| 2   | Alive but stalled (tick waiting on a socket that never answers)    | Watchdog stall detection: scheduler = log + progress freshness (15 min), serve = healthz (5 min); restart = TERM → 20 s → KILL → relaunch                                                                                                                                                  | 5–15 min detection window; a stall that still writes logs is invisible                                                                                                                                                                                                                   |
| 3   | Watchdog itself dies                                               | Two slots (a/b) supervise each other, 5-minute backoff                                                                                                                                                                                                                                     | both die with the host; only launchd survives a reboot                                                                                                                                                                                                                                   |
| 4   | Deploy conflicts (EADDRINUSE, scheduler lock)                      | `lcx-deploy.ts`: stop-and-wait for the real exit (60 s, then KILL), adopt a live port holder, one retry, verify by identity + health commit                                                                                                                                                | none observed since the fix; a 60 s shutdown still delays the deploy                                                                                                                                                                                                                     |
| 5   | Deploying code that crashes at load (eager import cycle)           | `lcx-deploy.ts` loads the scheduler graph once before touching any process                                                                                                                                                                                                                 | a load-order-dependent cycle can still pass the gate and fail in the resident process                                                                                                                                                                                                    |
| 6   | Dirty-tree deploy (service loads the tree, receipt names a commit) | Refused unless `LCX_DEPLOY_ALLOW_DIRTY=1`                                                                                                                                                                                                                                                  | the override exists for emergencies and re-opens the hole                                                                                                                                                                                                                                |
| 7   | Config error at startup (missing env → `config-guard` exit 1)      | Watchdog restarts; backoff prevents hammering; the log names the missing variable                                                                                                                                                                                                          | a persistent config error is a slow crash loop, not self-healing                                                                                                                                                                                                                         |
| 8   | Reboot                                                             | `scripts/operator/lcx-ensure-watchdogs.sh` (idempotent, children spawned detached) runs from `~/.zshrc`, so the first interactive shell after login starts both watchdog slots                                                                                                             | **only on the first shell**: a headless boot with no Terminal stays unsupervised until launchd works or the user logs in to a shell                                                                                                                                                      |
| 9   | Port orphan (pid file stale, old process still listening)          | Deploy and watchdog adopt the holder instead of colliding; serve refuses a second copy                                                                                                                                                                                                     | an orphan on old code is caught only by the health-commit check                                                                                                                                                                                                                          |
| 10  | Unhandled promise rejection                                        | Node exits (fail-fast kept deliberately); the watchdog restarts; the rejection text stays in the service log                                                                                                                                                                               | a rejection storm becomes a restart loop under backoff                                                                                                                                                                                                                                   |
| 11  | Boot-window kill: the watchdog judges a booting process hung       | A graceful predecessor deletes `progress.json` on the way out and cold tsx imports take ~50 s before the first evidence, so a live pid with stale liveness files was TERM'd 11 s after boot; the broken relaunch (row 1) then turned one deploy into a 30-minute outage (2026-10-24)       | The scheduler writes its progress heartbeat before the startup brief, and the watchdog grants a boot grace (pid-file mtime, 3 min) before any hung verdict. Residual: a boot producing no evidence for >3 min is still killed; the relaunch then reports why instead of claiming success |
| 12  | Deploy gate false negative on a healthy deploy                     | The first health probe's git identity read timed out at 1 s and `resolveCommitHash` cached that null forever (`health probe did not report a commit`); the identity wait expired at 45 s against a ~52 s cold boot and the retry spawn clobbered the pid file (`runtime identity missing`) | Null identity reads are retried instead of cached (git fallback 5 s); the identity wait is 120 s. Residual: a genuinely dead spawn costs 120 s before the retry                                                                                                                          |

## Deploying (one command, self-proving)

```sh
cd /Users/liuchengxu/Desktop/lcx-s-openclaw
NODE_OPTIONS= ./node_modules/.bin/tsx scripts/operator/lcx-deploy.ts
```

It refuses a dirty tree, loads the scheduler graph, restarts each service, waits for its
runtime identity, waits for the port to settle, probes `/healthz`, and appends a receipt
to `state/finance/deploy-receipts.jsonl`. Non-zero exit on any failed verification.

## The endgame: one supervisor, not two

`launchctl bootstrap` currently fails with EIO even from a GUI Terminal (see the evidence
above). If a reboot or a root diagnosis repairs launchd, register both plists and then
stop the watchdogs — supervision should have exactly one owner:

```sh
launchctl enable gui/501/ai.openclaw.serve        # disable persists from 2026-10-24
launchctl enable gui/501/ai.lcx.finance.scheduler
launchctl bootstrap gui/501 ~/Library/LaunchAgents/ai.openclaw.serve.plist
launchctl bootstrap gui/501 ~/Library/LaunchAgents/ai.lcx.finance.scheduler.plist
pkill -f lcx-service-watchdog   # after launchd owns the services
```

Until then, the login path is `scripts/operator/lcx-ensure-watchdogs.sh` (called from
`~/.zshrc`; backup of the pre-hook profile: `~/.zshrc.bak-before-lcx-hook-*`).

## Verifying what is actually running

- `--status` on the scheduler: pid, `runtimeIdentity.currentGitHead`, `commitDrift`.
- `GET http://127.0.0.1:8788/healthz`: the commit the listener loaded.
- `tail ~/.openclaw/logs/lcx-service-watchdog.log`: the relaunch lifecycle —
  `dead; relaunched` (spawned), `launch confirmed; the service is up` (proven by the
  service), `another launcher won the race` (the other slot won; not an outage), or
  `relaunch did not take` / `launch did not come up` followed by the child's own last
  lines. A `relaunched` line alone proves nothing.
- `launchctl print-disabled gui/501`: both labels must read `disabled` while the
  watchdogs own supervision.
- `tail state/finance/deploy-receipts.jsonl`: what each deploy verified.
