# LCX Agent

[English](README.md) · [简体中文](README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![macOS](https://img.shields.io/badge/platform-macOS-lightgrey.svg)
![TypeScript](https://img.shields.io/badge/built%20with-TypeScript-blue.svg)
![Resident agent](https://img.shields.io/badge/runtime-resident%20process-green.svg)
[![Live ledger](https://img.shields.io/badge/Live%20ledger-public%20read--only-brightgreen.svg)](https://37n90lk8w51noqtuzzo.traesite.cn)

> Just like a trader needs a desk they can trust, an AI agent needs a system it
> can verify. This one runs every day on your own machine — and publishes the
> receipts, including the days it made nothing.

**LCX Agent is not a thin wrapper around a price API — it is a full research
system running locally.** One machine, one install: multi-source data, research
that runs every day, a deep strategy library, real risk controls and fills,
auditable receipts, and a public ledger you can watch — the internal capability
of a small quant desk, all in one place.

**[Watch the live ledger](https://37n90lk8w51noqtuzzo.traesite.cn)** · [Quick start](#quick-start) · [Bring your agent](#bring-your-own-agent)

## Inside the engine

This is not a thin wrapper around a price API. It ships a deep, multi-source
financial research stack — the internal capability of a small quant desk,
running locally.

| Capability domain     | What's actually built in                                                                                                                                                                      |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Market data           | US equities, ETFs, crypto and options from independent providers (Alpha Vantage, Finnhub, Alpaca, FMP, SEC, massive, yfinance and more), with redundant sources and point-in-time provenance. |
| Fundamentals          | Financial statements, valuation, analyst estimates, earnings calendars, SEC filings, transcripts, dividends, ownership and insider activity.                                                  |
| Signals & context     | Fundamental, technical, macro, news-sentiment and chart-structure signals, market-regime detection, and cross-source signal fusion.                                                           |
| Options & derivatives | Indicative options chains, IV/greeks evidence, gamma-scalping replay, protective exits and a declared paper option sleeve.                                                                    |
| Strategy library      | 13 codified research methods (trend, macro, risk-premium, valuation, event, mean-reversion and more) with explicit hypotheses, invalidation rules and minimum-evidence checks.                |
| Backtesting & rules   | A backtest lab, an append-only strategy-rule ledger, volatility-target and drawdown budgets, and a declared baseline on every run.                                                            |
| Portfolio & execution | Portfolio compilation, position sizing, gated multi-venue routing, reconciliation, and separate paper/live authorization.                                                                     |
| Feedback & learning   | Trade/account economic feedback, outcome attribution, reflection and correction cycles, thesis and rule retirement — a system that re-reads its own ledger.                                   |

Sourced market and finance inputs pass a data gateway with provenance before
they reach a model or a visible answer. Account and position figures come from
the local reconciliation and position ledgers instead. The model is one
replaceable layer: swap it, and the data, rules, receipts and research logic stay.

## Quick start

```bash
git clone https://github.com/lcx1215/lcx-s-agent.git
cd lcx-s-agent && pnpm install
node --import tsx scripts/operator/lcx-finance-resident-status.ts --json
```

That last command only reads status — it checks an already configured
installation; a fresh clone needs the resident runtime set up first (see
[Development](#development)). Requires Node.js 22.12+ and pnpm 10+. You can also
just [open the public ledger](#a-live-public-ledger-you-can-open) — no install needed.

## Bring your own agent

Have your AI agent read [`skills/lcx-agent/SKILL.md`](skills/lcx-agent/SKILL.md)
to connect in seconds — one message, no manual setup:

> Read skills/lcx-agent/SKILL.md from this repository and follow it to observe
> the LCX Agent system.

It teaches the agent the real read-only surfaces (`business_status`, the resident
status command, the public ledger) and the hard boundary: an outside agent
observes and reports, it never places orders or calls a green test a result.

## Who it's for

- **Want to own your stack?** Authoritative state and investment logic stay on
  your machine; changing models doesn't cost you your rules or history. If you
  enable the public ledger, it publishes a read-only projection (equity,
  positions, fills, active rules) — that export is opt-in.
- **Want it to actually run?** A resident process runs real day/night cycles, with
  a public ledger showing exactly what happened.
- **Just looking?** The read-only ledger is open — watch a real run before you
  clone anything.

## Find your way

| Looking for                 | Go to                                                                   |
| --------------------------- | ----------------------------------------------------------------------- |
| Checks you can run today    | [What is verifiable today](#what-is-verifiable-today)                   |
| Connect your own agent      | [Bring your own agent](#bring-your-own-agent)                           |
| The live public ledger      | [A live public ledger you can open](#a-live-public-ledger-you-can-open) |
| How research is disciplined | [Finance research discipline](#finance-research-discipline)             |
| Commands and setup          | [Development](#development)                                             |
| Repository layout           | [Repository map](#repository-map)                                       |

## What is verifiable today

Rather than describe capabilities, the repo ships the checks:

```bash
# Does the conversation surface actually work? Drives the real MCP tool path.
npm run -s lcx:portal:capability-benchmark
# -> 13 assertions: read, edit, targeted replace, ambiguous-replace refusal,
#    ledger/credential write denial, rollback, verify, live business status

# Is the portal's identity and progress discipline real? Graded rubric suite.
node --import tsx scripts/operator/lcx-agent-eval.ts \
  --suite portal-discipline-v1 --judge-command "node ops/probes/rubric-judge-deepseek.mjs"

# What is the system actually doing right now?
node --import tsx scripts/operator/lcx-finance-resident-status.ts --json
```

The capability benchmark refuses to pass on a skipped command, and a mutation that
adds a nonexistent tool turns it red — a detector that cannot fail is not a
detector.

## What this is not

- It is not a trading bot that promises returns. Finance defaults to `research_only`;
  a cycle that emits no candidate is an honest outcome, not a silent failure.
- It is not a benchmark-maximising demo. The finance side runs under a drawdown
  ceiling with a declared baseline, and results that lose money are reported as
  losing money.
- It is not a fork with a new coat of paint. Internal runtime paths still carry the
  historical `openclaw` name because renaming them would break a live deployment;
  the product, the data model and the gates are this project's own.

## A live public ledger you can open

**[https://37n90lk8w51noqtuzzo.traesite.cn](https://37n90lk8w51noqtuzzo.traesite.cn)** — a read-only projection of the running
paper book: equity curve, day/night cycle status, current positions, recent fills,
reconciliation state, closed P&L and active rules. It is the closest thing to a
public window into the system, and it is deliberately one-way.

```text
local state/finance (read-only)
  -> whitelisted projection        (account id, keys, internal reasoning, local paths: denied)
  -> HMAC-SHA256 signed outbound   (no inbound port on the local machine, ever)
  -> FunctionWeb /api/v1/ingest    (auth + schema + replay protection)
  -> /api/v1/public/snapshot       (browser reads; nothing writes back)
```

If the cloud cache is empty after a restart the endpoint returns `503 initializing`
rather than serving a stale snapshot as if it were live; the publisher refills every
60 seconds. A page that says a cycle failed is reporting a real failed cycle, not a
placeholder — that is the whole point of exposing it.

## Current operating shape

The system is a single resident process on this machine, not a set of scheduled
one-shot scripts. `serve` (loopback HTTP) and the finance `scheduler` stay alive
under launchd; the scheduler owns the day/night cycles, the book, reconciliation
and the shared execution gate. Alpaca was retired as a trading venue and remains
a read-only market-data source where useful; moomoo is the only execution venue
(`moomoo:paper` for verification, `moomoo:live` for real money).

The interactive front-end is DeepSeek Harness (DSH) on loopback:3080. It is a
front-end only — its working directory is this repository and it reaches the
system through a read/gated-edit MCP bridge. In particular, the bridge exposes a
read-only `business_status` tool so an agent can see equity, positions, cycle
slots and real fills before claiming progress; code-layer success is never
presented as a business result. The native `LCX 驾驶舱.app` is a single WKWebView
window that opens DSH with the launch key injected at runtime.

Options are wired end to end through the same gate: Alpaca supplies option chain
evidence (IV, greeks, two-sided quote), candidates go through the research sleeve,
and a declared 2% paper option sleeve can be injected into the daily plan when a
current option candidate exists. Option capability being present does not mean
an option was traded — a cycle that emits no candidate is an honest outcome, not
a silent failure.

## What It Does

| Layer        | Role                                                                     |
| ------------ | ------------------------------------------------------------------------ |
| Control room | External Message Channel natural-language entrypoint for one real user.  |
| Harness      | Permission, risk, eval, promotion, and user-visible proof gates.         |
| Hermes       | Context packets, handoffs, receipts, review artifacts, and message flow. |
| Model lane   | Replaceable model providers; optional Qwen / MLX training and eval.      |
| Governance   | Doctor, radar, mind model, flow graph, head-tail, and recovery checks.   |

Product rule: 用户入口简单, internal roles can be specialized. The control-room
answer is readable first; specialist detail, receipts, eval proof, and protocol
labels stay behind operator surfaces unless the user asks for them.

## Core Boundaries

- `core-ready` is not `user-visible-observed`.
- A stored source is not learned capability.
- A receipt is not model-weight absorption.
- A `parseRecovered` eval case is not a clean promotion pass.
- One runtime uses one selected clean local-brain adapter, not stacked LoRAs.
- Finance mode, execution authority and actual order/fill evidence are separate;
  research-only output cannot place orders or imply Paper or Live authorization.
- Current market, price, fundamental, ETF, option, macro, or vendor numbers must
  pass `finance_data_gateway_snapshot` / 金融数据网关 and carry provenance before
  reaching Qwen, the external message channel, memory, or a visible summary.
- Polymarket and prediction-market sources are research inputs only: no wallet
  connection, no order placement, no copy trading, no latency arbitrage. Use
  them as weak evidence only after market metadata packet, resolution ambiguity
  review, close time, orderbook/liquidity timestamp, thin-liquidity downrank
  decision, and source timestamp are present.

## Main Operator Commands

```bash
sed -n '1,220p' ops/local-brain/README.md
```

Recover current state in a compressed or new coding window:

```bash
node --import tsx scripts/operator/lcx-context-recovery-exam.ts --handoff
node --import tsx scripts/operator/lcx-governance-autopilot.ts --json
```

The governance autopilot writes snapshots under the active LCX state root:

```text
<LCX_STATE_ROOT>/workspace/state/lcx-governance-autopilot-latest.json
<LCX_STATE_ROOT>/workspace/state/lcx-evolution-promotion-digest-latest.json
<LCX_STATE_ROOT>/workspace/state/lcx-context-recovery-handoff-latest.md
```

Use those for orientation, then rerun owner commands before acting on volatile
runtime truth such as PIDs, active eval, selected adapters, and external-channel
binding status.

## Governance Stack

For non-trivial engineering, promotion, module learning, external-channel,
memory, or recovery work, run the owner stack instead of relying on chat history:

```bash
node --import tsx scripts/operator/lcx-problem-cluster-radar.ts --json
node --import tsx scripts/operator/lcx-commercial-acceptance-harness.ts --json
node --import tsx scripts/operator/lcx-change-impact-plan.ts --json
node --import tsx scripts/operator/local-brain-training-plan.ts --json
node --import tsx scripts/operator/lcx-external-channel-binding.ts --json
node --import tsx scripts/operator/lcx-live-fadeout-audit.ts --json
node --import tsx scripts/operator/lcx-mind-model.ts --json
node --import tsx scripts/operator/lcx-flow-graph.ts --json
node --import tsx scripts/operator/lcx-head-tail-consistency.ts --json
node --import tsx scripts/operator/lcx-context-recovery-exam.ts --json
```

`lcx-governance-autopilot.ts` runs that stack as a read-only coordinator: it
does not start training, mutate the external sender compatibility path, edit
provider config, touch protected memory, or claim `user-visible-observed`.

## Local Brain And Promotion

Before any heavy training, eval, or guard loop, check for active processes:

```bash
ps -axo pid,ppid,stat,etime,command | rg \
  'local-brain-distill-eval|local-brain-distill-train-slice|mlx_lm (generate|lora)|lcx_text_worker'
```

Promotion is strict: only a clean selected adapter with passing eval, no failed
cases, no parse errors, and no `parseRecovered` cases becomes the runtime
starting point. Later capability flows back through teacher data, dataset, eval,
and promotion into the next unified clean adapter.

## External Message Channel Proof

The External Message Channel is the communication adapter between the owner and
LCX Agent — not a second live brain or second runtime truth source. Any external
software, client, SDK, or connector is an integration implementation only; it
does not own model authority, runtime truth, or brain state.

Forward status names are `core-ready`, `external-channel-bound`, and
`user-visible-observed`. Legacy `live-*` fields may still appear during
migration; treat them as `legacy-*` compatibility labels such as
`legacy-live-visible-fixed`.

| State                    | Meaning                                                          |
| ------------------------ | ---------------------------------------------------------------- |
| `core-ready`             | Local tests, smokes, replay, or evals passed in the repo.        |
| `external-channel-bound` | External transport routes to the selected clean LCX answer path. |
| `user-visible-observed`  | A real external inbound and outbound reply was observed.         |

Approved binding owner:

```bash
node --import tsx scripts/operator/lcx-external-channel-binding.ts --json
```

Only when it reports an idle `ready_for_apply` state use the bounded apply path:

```bash
node --import tsx scripts/operator/lcx-external-channel-binding.ts --apply --json
```

That owner is canonical for `external-channel-bound`. `local-brain-training-plan`
exposes `externalChannelBinding` as the primary planner field; older live-binding
fields are compatibility projections only. `lcx-external-channel-status.ts` is the
canonical read-only status wrapper, reading legacy drift evidence from the neutral
`lcx-external-channel-compat.ts` owner. It must not override a clean apply result.
Commercial acceptance may treat the channel as bound while still blocking release
on `post_migration_external_canary_missing` until fresh real inbound/outbound
evidence proves `user-visible-observed`.

The system-wide compatibility audit (also enforces the cloud boundary below):

```bash
node --import tsx scripts/operator/lcx-live-fadeout-audit.ts --json
```

## Cloud Migration Model

Cloud migration moves the same LCX Agent core to a supported-region cloud control
station; it does not create a second live brain.

```text
local LCX core
  -> cloud-runtime-ready
  -> external-channel-bound
  -> user-visible-observed
```

`cloud-runtime-ready` means the cloud control machine has one canonical repository
checkout, one canonical state root, synced operator skills, receipts, logs,
selected-clean adapter proof, and governance owners. It does **not** mean
external-channel delivery, `user-visible-observed`, or model-weight absorption.

Local system/factory rule: one LCX system and one factory/runtime, backed by
one canonical repository and state root. Local isolation and parallel work use linked Git
worktrees only; no second repository or deployment checkout is authoritative.
Feature branches belong to GitHub/GitLab collaboration, review, and release — not
to the local runtime model.

China cloud may mirror backup, static status, dashboard, or domestic helper
surfaces, but must not become the canonical repo, canonical state root, provider
authority, external-channel sender authority, or a second source of truth.
External software, WeChat, SMS, Slack, or any future channel are communication
adapters on top of the same answer path.

## Finance Research Discipline

Optimized for low-frequency research and risk control:

- fundamentals for filtering;
- technicals for timing;
- macro and liquidity context for regime awareness;
- hard risk gates for survival;
- red-team invalidation before durable conclusions.

Alternative sources — interviews, blogs, podcasts, social attention, market
stories — are weak evidence by default. They can create hypotheses and research
checks, but do not become causality, alpha, position sizing, or durable doctrine
without source registry, reading scope, validation, review, eval or training
absorption evidence, and keep/downrank/discard decisions.

Prediction-market material follows the same rule with extra execution boundaries.
Polymarket-style markets may be used for source registry, resolution criteria,
close-date context, liquidity/orderbook snapshots, microstructure warnings,
thin-liquidity downranking, counterevidence, and paper-only strategy audits. If
resolution is ambiguous, block the conclusion. If the orderbook is thin, downrank
the signal. If a strategy lacks fees, slippage, sample-out proof, or a failure
log, reject it as research evidence. They cannot become a trading engine,
wallet/key path, copy-trading feed, position-sizing authority, forecast
authority, or same-day prediction shortcut.

## Development

Requirements: Node.js 22+, pnpm 10+.

```bash
pnpm install
pnpm tsgo
pnpm test
```

Focused checks:

```bash
corepack pnpm exec oxfmt --check README.md AGENTS.md ops/local-brain/README.md
corepack pnpm exec vitest run test/lcx-governance-autopilot.test.ts
corepack pnpm exec vitest run test/lcx-external-channel-binding.test.ts
corepack pnpm exec vitest run test/local-brain-training-plan.test.ts
```

External Message Channel regressions:

```bash
corepack pnpm exec vitest run extensions/external/src/accounts.test.ts
corepack pnpm exec vitest run extensions/external/src/monitor.test.ts
corepack pnpm exec vitest run extensions/external/src/protocol.test.ts
corepack pnpm exec vitest run extensions/external/src/security.test.ts
corepack pnpm exec vitest run extensions/external/src/send.test.ts
```

## Repository Map

| Path                            | Purpose                                                                            |
| ------------------------------- | ---------------------------------------------------------------------------------- |
| `extensions/external/src/`      | Vendor-neutral JSON webhook, routing, reply, security, and outbound delivery code. |
| `scripts/operator/`             | Local-brain training, eval, governance, doctor, radar, and promotion tools.        |
| `src/agents/`                   | Agent runtime, system prompt, tools, routing, and review surfaces.                 |
| `src/auto-reply/`               | User-visible command replies, truth surfaces, and reply-flow evidence.             |
| `ops/local-brain/`              | Operator runbook for local-brain training, eval, guard, and recovery.              |
| `Swabble/`                      | Bundled Swift helper package for Apple-platform surfaces (native app shell).       |
| `apps/web/lcx-trading-console/` | The public read-only ledger: whitelisted projection, signed push, web UI.          |
| `evals/agent/`                  | Graded eval suites: static honesty rubrics and portal-discipline cases.            |
| `ops/probes/`                   | Executable probes, including the capability benchmark and its judge adapter.       |
| `docs/`                         | LCX Agent documentation and compatibility notes.                                   |

## Identity and compatibility

LCX Agent is the standalone product, codebase, and repository authority.
Historical runtime names, environment variables, package paths, app identifiers,
and `lobster_*` handles may remain only as explicit compatibility artifacts.
Each such surface needs a canonical LCX replacement, a migration/rollback note,
and focused verification before removal. Historical changelog entries and
wire-level compatibility names are not rewritten merely to make search results
look clean.

## License

MIT — see [LICENSE](LICENSE). Free to use, modify, and distribute, including
commercially, provided the copyright notice is retained. No warranty is provided.

Star the repo if this architecture helps you build a system where only a real
run's business result counts as progress.
