# LCX service supervision — failure modes and controls (2026-10-24)

One page that answers "what can kill the two resident services, and what stops it".
The services are `serve` (loopback:8788) and the finance `scheduler` (loop + intraday +
research spawn). Both are **launchd user agents** in `gui/501` (`RunAtLoad` + `KeepAlive`),
bootstrapped from `~/Library/LaunchAgents/{ai.openclaw.serve,ai.lcx.finance.scheduler}.plist`.

**Why launchd looked broken (2026-10-24 morning).** `launchctl bootstrap` reported
`5: Input/output error` for every plist, including a minimal `sleep 300`, and the loaded
jobs failed every 30 s with `/bin/sh: …/node_modules/.bin/tsx: Operation not permitted`,
exit 126. Two separate causes, both proven by probes rather than inference:

- The EIO was a **loaded-job artifact**: after `bootout` + `disable`, a clean
  `bootstrap` succeeds (exit 0, `launchctl list` shows the label). The jobs had been
  loaded earlier, and bootstrap onto an already-loaded label reports EIO on this host.
- The EPERM is **TCC, and it is per-binary**: a launchd job running
  `/bin/sh -c 'cat ~/Desktop/…/package.json'` is denied, while
  `/opt/homebrew/bin/node` reading the same file and `node --import tsx` loading the
  scheduler module graph both succeed. The scheduler plist used to exec the
  `node_modules/.bin/tsx` **shell wrapper**, so `/bin/sh` — a system binary without a
  Desktop grant — was the one opening the file. Both plists now invoke
  `/opt/homebrew/bin/node --import tsx` directly; nothing else about them changed.

**Owner (2026-10-24, final).** launchd runs both services and owns their lifecycle.
The two watchdog slots also run as stall and hung-startup detectors: a service that
stalled, or a job launchd reports running with no pid file or port, is stopped and
replaced through launchd. A service launchd runs with liveness evidence gets the
non-destructive restart; only an unevidenced job nobody stopped is force-replaced.

## Failure modes → controls → residual risk

| #   | Failure                                                            | Control                                                                                                                                                                                                                                                                                    | Residual                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- |
| 1   | Process exits (crash, OOM, unhandled rejection)                    | launchd `KeepAlive` restarts the label (30 s throttle); deploy/watchdog restart through launchd (`kickstart` after a real exit) and use a direct spawn only when launchd does not own the label                                                                                            | crash loops are throttled, not fixed; a replacement is counted only when the _service_ is confirmed up (pid file or port within 90 s); the child's own stdout/stderr goes to the plist's log paths, so a death is attributable                                                                                                                                                                                                                                                                                                                                                      |     |
| 2   | Alive but stalled (tick waiting on a socket that never answers)    | Watchdog stall detection: scheduler = log + progress freshness (15 min), serve = healthz (5 min); restart = TERM → 20 s → KILL → launchd `kickstart`                                                                                                                                       | 5–15 min detection window; a stall that still writes logs is invisible. The restart goes through launchd, so a managed label is still started by exactly one owner                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 3   | Watchdog itself dies                                               | Two slots (a/b) supervise each other, 5-minute backoff                                                                                                                                                                                                                                     | both die with the GUI session; the login hook starts them again, which is why the hook is kept                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 4   | Deploy conflicts (EADDRINUSE, scheduler lock)                      | `lcx-deploy.ts`: stop-and-wait for the real exit (60 s, then KILL), adopt a live port holder, one retry, verify by identity + health commit                                                                                                                                                | none observed since the fix; a 60 s shutdown still delays the deploy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 5   | Deploying code that crashes at load (eager import cycle)           | `lcx-deploy.ts` loads the scheduler graph once before touching any process                                                                                                                                                                                                                 | a load-order-dependent cycle can still pass the gate and fail in the resident process                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 6   | Dirty-tree deploy (service loads the tree, receipt names a commit) | Refused unless `LCX_DEPLOY_ALLOW_DIRTY=1`                                                                                                                                                                                                                                                  | the override exists for emergencies and re-opens the hole                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 7   | Config error at startup (missing env → `config-guard` exit 1)      | launchd retries the label; the log names the missing variable                                                                                                                                                                                                                              | a persistent config error is a slow crash loop, not self-healing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 8   | Reboot                                                             | launchd `RunAtLoad` starts both services with the login session; `~/.zshrc` → `lcx-ensure-watchdogs.sh` starts the two watchdog slots (idempotent; they delegate restarts to launchd)                                                                                                      | a boot with **no GUI login** has no `gui/501` domain, so nothing starts until someone logs in — unchanged host-level gap                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 9   | Port orphan (pid file stale, old process still listening)          | Deploy and watchdog adopt the holder instead of colliding; serve refuses a second copy                                                                                                                                                                                                     | an orphan on old code is caught only by the health-commit check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 10  | Unhandled promise rejection                                        | Node exits (fail-fast kept deliberately); launchd restarts the label; the rejection text stays in the service log                                                                                                                                                                          | a rejection storm becomes a restart loop under the 30 s throttle                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 11  | Boot-window kill: a supervisor judges a booting process hung       | A graceful predecessor deletes `progress.json` on the way out and cold imports take ~50 s before the first evidence, so a live pid with stale liveness files was TERM'd 11 s after boot; the broken relaunch (row 1) then turned one deploy into a 30-minute outage (2026-10-24)           | The scheduler writes its progress heartbeat before the startup brief, and the watchdog grants a boot grace (pid-file mtime, 3 min) before any hung verdict. Residual: a boot producing no evidence for >3 min is still killed; the relaunch then reports why instead of claiming success                                                                                                                                                                                                                                                                                            |
| 12  | Deploy gate false negative on a healthy deploy                     | The first health probe's git identity read timed out at 1 s and `resolveCommitHash` cached that null forever (`health probe did not report a commit`); the identity wait expired at 45 s against a ~52 s cold boot and the retry spawn clobbered the pid file (`runtime identity missing`) | Null identity reads are retried instead of cached (git fallback 5 s); the identity wait is 120 s. Residual: a genuinely dead spawn costs 120 s before the retry                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 13  | Restarting with `kickstart -k`                                     | `-k` starts the replacement before the old process has shut down. The replacement died on the scheduler lock, the retry killed the instance that had recovered, and the book stayed stopped while launchd retried into a lock whose owner was still alive (2026-10-24)                     | Both owners now stop first and wait for the real exit. The forced form is used **only** for a job nobody stopped that has no liveness evidence; a caller that stopped the process (deploy, stall restart) gets the plain form, because launchd has already begun the replacement                                                                                                                                                                                                                                                                                                    |
| 14  | launchd cannot exec a script in `~/Desktop`                        | TCC denies `/bin/sh` and `/bin/cat` the Desktop path but allows `/opt/homebrew/bin/node`; any plist that execs a shell wrapper silently dies with exit 126. Both plists now invoke `node --import tsx` directly                                                                            | a future plist that reintroduces a wrapper will fail the same way; the watchdog's relaunch reports the child's own 126 line when it happens                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 15  | launchd reports "running" for a job that produced no evidence      | Observed 2026-10-24: a scheduler ran for an hour with no pid file, no lock and no log line — it never got past boot — while launchd kept the job `running`. Plain `kickstart` is a no-op for a running job, so nothing replaced it and the book was silently stopped                       | The watchdog now forces `kickstart -k` when the job has no keyed evidence (pid file or port). Residual: detection waits for a watchdog tick (≤30 s) and for the pid file/port to be absent; a job that writes evidence and then stops working is row 2's stall path instead                                                                                                                                                                                                                                                                                                         |
| 16  | Detached universe refresh outlives its scheduler                   | The stale-snapshot check spawned a new detached selector on every tick instead of once per refresh: 38 orphans were observed, SIGTERM did not stop them, and they held 10–25% CPU. A standalone snapshot without an attempt receipt also made the intraday chain refuse the whole universe | The scheduler keeps one in-flight refresh (exit/error clears it), gates other processes with `universe-refresh.json` (an old guard is identity-checked before any kill), and reaps its child on shutdown, holding the grace so the SIGKILL escalation can fire. `--write-receipt` binds the snapshot. Residual: premarket research intentionally outlives the scheduler (bounded by its own 30-minute timeout and per-ET-date marker), and a long bootstrap refresh can still overlap a canonical selection, which at worst fails that attempt while the bound snapshot stays valid |

| 17 | A kickstart timeout read as a failed launch | `launchctl kickstart` blocks until the job is running, so a cold tsx boot can outlive the 5 s wait. The timeout is now an unfinished wait: deploy falls through to the identity wait instead of reporting `launch did not take`. Observed 2026-10-26: two timeouts were logged while the scheduler booted healthy, and the deploy receipt recorded a false FAILED | the timeout still costs the identity wait's window; a genuinely hung launch now surfaces as `runtime identity missing` after 120 s rather than immediately |
| 18 | A status check that restarts | `lcx-deploy.ts` ignored unrecognised flags, so `--status` (the documented verification verb) ran a full deploy and restarted both services: an unrequested restart of a trading loop. Unknown flags are refused (exit 2) and `--status` now prints pid, identity pid, code vs HEAD, port holder and health commit without touching a process | the read-only view shows the identity/HEAD mismatch by design after a tooling-only commit; the scheduler's own `--status` is authoritative for relevance (`relevantCommits`, `drift`) |

## Deploying (one command, self-proving)

```sh
cd /Users/liuchengxu/Desktop/lcx-s-openclaw
NODE_OPTIONS= ./node_modules/.bin/tsx scripts/operator/lcx-deploy.ts
```

It refuses a dirty tree, loads the scheduler graph, restarts each service, waits for its
runtime identity, waits for the port to settle, probes `/healthz`, and appends a receipt
to `state/finance/deploy-receipts.jsonl`. Non-zero exit on any failed verification.

## Owner: launchd (current), with a known rollback

launchd owns both services today. The plists are bootstrapped and `enable`d; the
requirement is that they stay **enabled** (a `disable` persists across boots and makes
`bootstrap` a no-op). The watchdog slots run alongside as stall detectors and never
spawn a second copy: they ask launchd to restart a label it holds.

```sh
# current state
launchctl list | grep -E 'ai\.lcx\.finance\.scheduler|ai\.openclaw\.serve'
launchctl print gui/501/ai.lcx.finance.scheduler | grep -E 'state|pid|runs'
```

Rollback if launchd misbehaves: boot the labels out. The watchdogs keep running and
spawn directly from then on, because the labels are no longer held. No watchdog restart
is needed.

```sh
launchctl bootout gui/501/ai.lcx.finance.scheduler
launchctl bootout gui/501/ai.openclaw.serve
```

Re-register after a rollback or a host reboot that lost the domain (the watchdogs hand
supervision back automatically once the labels exist again):

```sh
launchctl enable gui/501/ai.openclaw.serve
launchctl enable gui/501/ai.lcx.finance.scheduler
launchctl bootstrap gui/501 ~/Library/LaunchAgents/ai.openclaw.serve.plist
launchctl bootstrap gui/501 ~/Library/LaunchAgents/ai.lcx.finance.scheduler.plist
```

The pre-launchd copy of the scheduler plist is
`~/Library/LaunchAgents/ai.lcx.finance.scheduler.plist.bak-20261024-pre-launchd`; it
execs the `tsx` shell wrapper and therefore fails under launchd (row 14). Do not restore it.

The login hook (`scripts/operator/lcx-ensure-watchdogs.sh`, called from `~/.zshrc`;
pre-hook profile backup: `~/.zshrc.bak-before-lcx-hook-*`) starts the two slots and is
idempotent; it no longer needs to guess who owns the services.

## Verifying what is actually running

- `--status` on the scheduler: pid, `runtimeIdentity.currentGitHead`, `commitDrift`.
- `--status` on the deploy tool (`tsx scripts/operator/lcx-deploy.ts --status`): pid,
  identity pid, code vs HEAD, port holder and health commit for both services, without
  restarting anything. An unrecognised flag is refused instead of running a deploy.
- `GET http://127.0.0.1:8788/healthz`: the commit the listener loaded.
- `tail ~/.openclaw/logs/lcx-service-watchdog.log`: the relaunch lifecycle when the
  watchdogs own supervision — `dead; relaunched` (spawned), `launch confirmed; the
service is up` (proven by the service), `another launcher won the race` (the other slot
  won; not an outage), or `relaunch did not take` / `launch did not come up` followed by
  the child's own last lines. A `relaunched` line alone proves nothing.
- `launchctl print-disabled gui/501`: both labels must **not** read `disabled` while
  launchd owns the services.
- `ps aux | grep -c '[l]cx-finance-scheduler.ts --loop'` and `ps aux | grep -c '[l]cx-serve'`:
  each must be exactly `1`; two copies mean two owners.
- Watchdog slots: `kill -0 "$(cat ~/.openclaw/logs/lcx-watchdog-a.pid)"` and the same for
  `lcx-watchdog-b.pid`. Do **not** count `lcx-service-watchdog.ts` processes with `ps`:
  each slot is a tsx wrapper plus its child, so the raw count is `4` for two healthy
  slots.
- `tail state/finance/deploy-receipts.jsonl`: what each deploy verified.
- `ls state/finance/daily-cycle-scheduler.lock-archive/`: every harvested lock keeps its
  original bytes, so an interrupted run can still be inspected after recovery.
