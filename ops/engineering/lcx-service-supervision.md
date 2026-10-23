# LCX service supervision — failure modes and controls (2026-10-24)

One page that answers "what can kill the two resident services, and what stops it".
The services are `serve` (loopback:8788) and the finance `scheduler` (loop + intraday +
research spawn). Neither is registered with launchd on this host: bootstrap from the
agent's app context fails with EIO even for a minimal plist, and `launchctl submit`
exits 1, while `print`/`enable` work — a host-context limit, not a plist defect.

## Failure modes → controls → residual risk

| #   | Failure                                                            | Control                                                                                                                                     | Residual                                                                                                   |
| --- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 1   | Process exits (crash, OOM, unhandled rejection)                    | `lcx-service-watchdog.ts` relaunches from the plist's exact argv/env; 5-minute per-service backoff                                          | up to 30 s outage; a crash loop is throttled, not fixed                                                    |
| 2   | Alive but stalled (tick waiting on a socket that never answers)    | Watchdog stall detection: scheduler = log + progress freshness (15 min), serve = healthz (5 min); restart = TERM → 20 s → KILL → relaunch   | 5–15 min detection window; a stall that still writes logs is invisible                                     |
| 3   | Watchdog itself dies                                               | Two slots (a/b) supervise each other, 5-minute backoff                                                                                      | both die with the host; only launchd survives a reboot                                                     |
| 4   | Deploy conflicts (EADDRINUSE, scheduler lock)                      | `lcx-deploy.ts`: stop-and-wait for the real exit (60 s, then KILL), adopt a live port holder, one retry, verify by identity + health commit | none observed since the fix; a 60 s shutdown still delays the deploy                                       |
| 5   | Deploying code that crashes at load (eager import cycle)           | `lcx-deploy.ts` loads the scheduler graph once before touching any process                                                                  | a load-order-dependent cycle can still pass the gate and fail in the resident process                      |
| 6   | Dirty-tree deploy (service loads the tree, receipt names a commit) | Refused unless `LCX_DEPLOY_ALLOW_DIRTY=1`                                                                                                   | the override exists for emergencies and re-opens the hole                                                  |
| 7   | Config error at startup (missing env → `config-guard` exit 1)      | Watchdog restarts; backoff prevents hammering; the log names the missing variable                                                           | a persistent config error is a slow crash loop, not self-healing                                           |
| 8   | Reboot                                                             | LaunchAgents in `~/Library/LaunchAgents` normally load at login; watchdogs are not started at boot                                          | **unverified**: after a reboot the services may stay down until the two `launchctl bootstrap` commands run |
| 9   | Port orphan (pid file stale, old process still listening)          | Deploy and watchdog adopt the holder instead of colliding; serve refuses a second copy                                                      | an orphan on old code is caught only by the health-commit check                                            |
| 10  | Unhandled promise rejection                                        | Node exits (fail-fast kept deliberately); the watchdog restarts; the rejection text stays in the service log                                | a rejection storm becomes a restart loop under backoff                                                     |

## Deploying (one command, self-proving)

```sh
cd /Users/liuchengxu/Desktop/lcx-s-openclaw
NODE_OPTIONS= ./node_modules/.bin/tsx scripts/operator/lcx-deploy.ts
```

It refuses a dirty tree, loads the scheduler graph, restarts each service, waits for its
runtime identity, waits for the port to settle, probes `/healthz`, and appends a receipt
to `state/finance/deploy-receipts.jsonl`. Non-zero exit on any failed verification.

## The endgame: one supervisor, not two

In the user's own Terminal (a GUI session can bootstrap):

```sh
launchctl bootstrap gui/501 ~/Library/LaunchAgents/ai.openclaw.serve.plist
launchctl bootstrap gui/501 ~/Library/LaunchAgents/ai.lcx.finance.scheduler.plist
```

Then stop the watchdogs — supervision should have exactly one owner:

```sh
pkill -f lcx-service-watchdog
```

## Verifying what is actually running

- `--status` on the scheduler: pid, `runtimeIdentity.currentGitHead`, `commitDrift`.
- `GET http://127.0.0.1:8788/healthz`: the commit the listener loaded.
- `tail ~/.openclaw/logs/lcx-service-watchdog.log`: relaunch/restart/adopt events.
- `tail state/finance/deploy-receipts.jsonl`: what each deploy verified.
