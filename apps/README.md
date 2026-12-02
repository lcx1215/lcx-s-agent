# Apps

Deployable app surfaces that sit alongside the LCX Agent runtime.

## web/lcx-agent-farm

LCX read-only browser control room. It is a static page served by the operator
harness:

```bash
node --import tsx scripts/operator/lcx-farm-web-server.ts --port 4788
```

The supported client surfaces for this tree are the CLI (`lcx.mjs`), the
control UI in `ui/`, the channel adapters under `src/channels/` and
`extensions/`, and this control room.

## web/lcx-trading-console

Public read-only trading console. Two releases: a StaticWeb snapshot fallback
(`37n8xd5mq9brzslh04l`) and a live FunctionWeb service
(`37n90lk8w51noqtuzzo`) that accepts HMAC-signed snapshots and serves
`/api/v1/public/snapshot` plus an SSE stream. `node
scripts/operator/lcx-console-push.mjs` is the local push entry;
`ai.lcx.console.pusher` runs it every 60 seconds. See the app README for the
public contract, key rotation and redeploy runbook.
