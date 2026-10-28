# LCX Agent Repository Contract

This file is the canonical repository contract. `CLAUDE.md` is a symlink to
this file — edit here only.

LCX Agent is the standalone product at https://github.com/lcx1215/lcx-s-agent.
Historical runtime identifiers are compatibility-only; upstream is lineage, not
another source or release authority. Global collaboration rules apply; this file
adds project contracts. Keep volatile commands, models and incidents in runbooks.

## Product ownership and value

- Treat LCX as a software-company team responsibility: own architecture,
  implementation, independent review, verification, delivery and operational
  recovery across the system. Scale role separation and process to actual risk.
- Target a system product value above CNY 100,000. Support that goal with useful
  capabilities, reliable autonomous operation, maintainability, reproducible
  delivery, operating costs and measurable user or business outcomes. This is a
  product goal; a present valuation, revenue or trading profit requires evidence.
- Keep every repair aligned with one outcome: dependable autonomous operation with
  a verified feedback-to-decision loop and safe fault recovery. Link each change
  to a demonstrated failure, its canonical owner and an end-to-end benefit; verify
  interactions and natural adoption before closing the system goal. Defer unrelated
  changes rather than collecting isolated local passes.
- Prioritize verified system bottlenecks and user value. Counts of fixes, tests,
  agents or review comments do not establish product quality or value. Preserve
  existing authorization boundaries and financial execution gates.
- Own verified failures through repair, related-state cleanup, sufficient validation
  and authorized integration. Use the existing owner and fallback/recovery path;
  reporting an error, classifying a gap or repeating a disclaimer is not delivery.
  Verify activation and actual consumption separately from source integration.
- Report substantive repairs, delivery and acceptance, or a blocker requiring the
  user's information, authorization or action. Keep repeated errors, normal cooldowns
  and unchanged waits in task evidence; do not repeatedly scan, test or manufacture
  patches without new evidence. This never permits hiding a material failure,
  claiming unverified completion or bypassing execution gates or authority.
- Wait against real events: confirm the original process/job is alive, retain its
  handle, next due time, expected receipt and reasonable completion window. Use
  bounded foreground waits and continue independent work. Do not manufacture
  multiple no-progress rounds by polling seconds apart; a not-yet-due event,
  cooldown or observation timeout alone is not a failure or grounds for `blocked`.
  After the window, recheck the same owner and consumer receipts before applying
  mandatory goal-blocking rules. Waiting grants no automation, restart, replay,
  model-call or trading authority, and no promise of monitoring after the chat ends.

## Structural failure modes

Both this assistant and prior agents have reported "verified" work that never ran.
These are recurring shapes, recorded so the next pass recognises them early. They are
not a request for more caution; each names a concrete check.

- **Reporting is not delivery.** "I committed to main" or "I did not restart" describes
  an action taken, not an outcome reached. A repair is delivered only when the resident
  process demonstrably uses it: compare process start time against commit time.
- **Code-layer evidence is not runtime evidence.** Passing tests, type checks and lint
  prove the source compiles and behaves under fixtures. They say nothing about a
  resident process, the arguments it loaded, or the state it holds.
- **A reported error is not a repaired error.** Naming a failure, classifying it or
  repeating a disclaimer leaves the defect in place. Trace it to the owning layer and
  fix that layer, or state plainly that it is unfixed.
- **Inaction is not the same as care.** Declining to touch a running system preserves
  the appearance of safety while the defect stays live. Choosing not to act is a
  decision that needs the same evidence as acting.
- **One observation is not a global conclusion.** A single process loading a stale
  argument says nothing about the other process, the code layer, or the parameter
  layer. Enumerate the surfaces before generalising.
- **Relaxing a gate is not the same as removing a false block.** Prove which branch is
  wrong before widening it. A degraded path that also admits a real risk is worse than
  the block it replaced; regression tests exist to catch exactly this.
- **Restarting is not a fix.** A restart clears in-memory state and interrupts live
  work. Use it to load verified code, never to make a symptom disappear, and never
  several times in one session without a stated reason.
- **Substantive judgement is not a defect.** When a domain module refuses a trade for a
  concrete economic reason, that is the capability working as designed. Do not
  "fix" a correct refusal.

## Failure isolation

- A diagnostic gap is not a trading halt. A missing, slow or unsupported auxiliary
  read (source heartbeat, calendar lookup, recovery snapshot, model latency)
  degrades the decision and is recorded; it must not block an otherwise supported
  order.
- Only a fact about this order blocks it: no executable quote, no funds, no owned
  position, a duplicate, or a claim that is genuinely unresolved. Everything else
  is context.
- Prefer the smallest sufficient evidence. A trader holding a live quote, a funded
  account and a clear invalidation acts; the same standard applies here. Requiring
  a complete evidence set before any decision converts every partial outage into a
  total one.
- When a gate degrades, say so in the receipt with the concrete cause. A refusal
  whose reason is only "unavailable" cannot be diagnosed and will recur.

## Finance authority and outcomes

- `research_only` is the compatibility default; `strategy_candidate` and
  `conditional_trade_candidate` produce reviewable candidates. `live_execution`
  requires a declared adapter and authorization for venue, instrument, size and
  run. Autonomous Paper permits repeated instrument/side/size choices within its
  authorized venue, never Live fallback or implied credential/wallet access.
- All orders use the shared gate and existing source, account, venue, funding,
  quote-freshness, risk, deduplication and reconciliation owners. Provider config,
  authentication, training and protected memory have separate authority; code/Git
  work does not authorize changing them.
- The economic objective is to make money over time: pursue evidence-supported
  opportunities with favorable expected net economics after attributable costs,
  within the existing strategy, capital scope and execution-risk limits. Use actual
  net outcomes to improve future choices; benchmarks and drawdown inform review,
  never act as new per-trade admission gates. Do not require a minimum history,
  test result or elapsed period before an otherwise supported decision. Profit is
  a goal, not a guarantee or quota; never force activity, invent costs or bypass
  existing authorization, quote, risk, deduplication or reconciliation gates.

## Architecture and evolution

- Treat architecture as an evolvable baseline. Keep adapters replaceable; compare
  new model/harness methods on representative tasks, actual outcomes, tool-result
  adoption, reliability, latency and cost. Allow valid alternative paths; preserve
  invariants with scoped migration and recovery, without duplicating owners or
  execution paths. Partial evidence retains provenance/gaps, not private reasoning.
- Before changing an apparent failure, establish whether it is a defect, intended
  gate/tradeoff, obsolete design or external condition. Consult owner rationale,
  tests and focused history when intent is unclear; current requirements prevail.
- Keep one canonical ontology; relation/state changes require a versioned migration
  manifest. TypeScript owns routing, orchestration, governance, safety and recovery;
  Python supplies engines and numerical/model tools, not a second workflow authority.
- Central Agent Harness (`scripts/operator/lcx-central-agent.ts`,
  `src/agents/central-harness/`) proposes over governance snapshots; TypeScript gates
  approve/block. Each cycle appends `lcx-central-agent-log-latest.jsonl` and refreshes
  `lcx-central-agent-latest.json`. It has no execution authority or permission to
  touch live state, provider config, protected memory or external channels;
  an unavailable brain remains unavailable.
- `gateway` is the resident WebSocket/channel control plane; `serve` is independent
  daemon-free HTTP. State the observed entry and coverage. Observed on this host
  (2026-10-28): the gateway LaunchAgent has been disabled since 2026-09-16; the live
  entries are `serve` (loopback:8788, agent/tool entry) and the finance scheduler
  LaunchAgent `ai.lcx.finance.scheduler` (`--loop`, the only process that places
  Paper orders). Earlier wording that called `serve` the only live entry predates the
  scheduler lane. Daemon-free capabilities
  reuse existing handlers through generic process-local provider seams; missing
  optional capabilities degrade instead of aborting otherwise valid runs.
- Resident deployment requires detached execution and available supervision;
  scheduled autonomy also needs self-scheduling. Signalling an existing process
  does not prove permission to register a supervisor.
- Authorized workers need scope, result responsibility, timeout/cancellation and
  durable receipts.

## Project conventions

- Follow `ops/engineering/LCX-GIT-DELIVERY-STANDARD.md`: parallel writers use isolated
  branches/worktrees; `main`/resolved default remains read-only while parallel work
  is active. One integration
  surface classifies candidates as `merge`, `preserve`, `superseded` or `unknown`.
  No blanket staging, broad cleanup/reset, force-push or silent switching.
- Use the commit helper when available and real author identity. Resolve current
  `origin` and qualify `gh --repo OWNER/REPO`; read `SECURITY.md` for security work
  and current release docs for release work. Project docs exclude live config,
  personal identifiers and host paths.
- Use manifest/lockfile commands and the delivery standard's G0–G3 tiers. Keep
  strict types, avoid `any`/`@ts-nocheck`, follow formatting and do not hand-edit
  generated output/node_modules. Source/tests: `src/`; extensions: `extensions/`;
  docs: `docs/`.
- Validate only as much as the change needs. Reduce unnecessary boundary tests,
  reruns and checks; do not delay delivery out of fear. Reuse unchanged valid
  results; expand only for concrete failures, relevant changes or unresolved
  questions. Preserve targeted permission, trading, side-effect and recovery checks.
- Lazy CLI help and package entry names do not establish runtime wiring; inspect
  registration/argument parsing and scoped execution when that behavior is at issue.
- For a new window continuing complex LCX work, use `lcx-context-recovery-exam`
  when durable-state recovery needs verification, not for every simple task.
