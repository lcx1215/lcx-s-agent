---
name: lcx-agent
description: "Observe and work with a locally resident LCX Agent trading-research system. Use when you are asked to check what the system is actually doing, read its business status (equity, positions, fills, active rules), run its verifiable checks, or understand its research-only / execution boundaries. Read-only by default; never place orders or claim progress from a green test."
metadata: { "openclaw": { "emoji": "📟", "os": ["darwin"], "requires": { "bins": ["node"] } } }
---

# LCX Agent — agent-native observation

LCX Agent is an open-source trading research system that stays resident on one
machine. An outside agent does **not** control it by default. Your job is to
observe and report what the system actually did, using the read-only surfaces
below — never to infer success from code, logs, or a passing test.

## 1. See what the system is really doing

From the repository root:

```bash
node --import tsx scripts/operator/lcx-finance-resident-status.ts --json
```

This is the canonical read-only status. Report its fields as-is. Do not describe
a cycle, position, or fill as real unless this source (or `business_status` below)
shows it.

## 2. Open the public ledger (no install needed)

If you just need a human-readable view: the read-only projection is at
`https://37n90lk8w51noqtuzzo.traesite.cn` — equity curve, day/night cycle status,
positions, recent fills, reconciliation and active rules. It is deliberately
one-way; nothing writes back.

## 3. MCP tools (when connected through the LCX portal bridge)

| Tool                  | What it does                                             |
| --------------------- | -------------------------------------------------------- |
| `business_status`     | Read-only live equity, positions, fills and cycle slots. |
| `gated_read`          | Read a permitted file through the gated bridge.          |
| `gated_edit`          | Restricted edit; denied for ledger and credential paths. |
| `gated_edit_rollback` | Roll back an accepted gated edit.                        |
| `gated_edit_list`     | List available gated-edit targets.                       |

`business_status` is read-only status, **not** execution authority. A successful
read is not an order, and a green test is not a business result.

## 4. Boundaries you must not cross

- Research output has no authority to place orders; finance defaults to
  `research_only`. A cycle that emits no candidate is an honest outcome.
- Never report a stored source, a receipt, or a passing test as a learned
  capability, a real fill, or progress.
- Sourced market inputs (quotes, fundamentals, macro figures) must carry
  provenance through the data gateway before reaching any summary. Local account
  and position fields reported by §1 — including `markPrice` — come from the
  resident reconciliation/position ledgers and are not gateway-sourced; report
  them as local book state, not as sourced market quotes.
- Do not place orders, connect wallets, or claim Paper/Live authorization. There
  is no path for an outside agent to gain execution authority here.

## 5. Verify the checks actually run

```bash
npm run -s lcx:portal:capability-benchmark
```

This drives the real MCP tool path (read, gated edit, ambiguous-replace refusal,
ledger/credential write denial, rollback, live business status). It refuses to
pass on a skipped command — a detector that cannot fail is not a detector.
