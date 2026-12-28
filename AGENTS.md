# LCX Agent Repository Contract

This file is the canonical repository contract. `CLAUDE.md` is a symlink to
this file — edit here only.

**New here? Read `ORIENTATION.md` first** — a short entry card with the goal,
read order, current verified breakpoint, and the "do not re-do" list. Also read
`RE-VERIFY-GATE.md` — the mandatory re-measure rule for conflicting signals.
Both point back here; neither replaces this contract.

LCX Agent is the standalone product at https://github.com/lcx1215/lcx-s-agent.
Historical runtime identifiers are compatibility-only; upstream is lineage, not
another source or release authority. Global collaboration rules apply; this file
adds project contracts. Keep volatile commands, models and incidents in runbooks.

## Finance trading system: read the map first

- Before changing anything on the trading path (scheduler, daily cycle, execution safety, moomoo
  bridge/controller, reconciliation, outcome scoring), read `memory/finance-system-map.md`. Its
  gates G1-G10 are part of this contract; its section 7 is how to recover after lost context.
- A trading change is done only when `bash scripts/operator/lcx-finance-verify.sh` passes and the
  map's pitfall list carries any new failure mode found.

## Product ownership and value

- Treat LCX as a software-company team responsibility: own architecture,
  implementation, independent review, verification, delivery and operational
  recovery across the system. Scale role separation and process to actual risk.
- Target a product that earns its keep through verified autonomous operation,
  maintainability, reproducible delivery, operating costs and measurable user or
  business outcomes. A present valuation, revenue or trading profit requires evidence.
  Do not turn a numeric target into a quota or a reason to force activity.
- Keep every repair aligned with one outcome: dependable autonomous operation with
  a verified feedback-to-decision loop and safe fault recovery. Link each change
  to a demonstrated failure and its canonical owner, then fix it in the same turn.
- Prioritize verified system bottlenecks and user value. Counts of fixes, tests,
  agents or review comments do not establish product quality or value. Preserve
  existing authorization boundaries and financial execution gates.
- Own verified failures through repair, related-state cleanup, sufficient validation
  and authorized integration. Use the existing owner and fallback/recovery path;
  reporting an error, classifying a gap or repeating a disclaimer is not delivery.
  Verify activation and actual consumption separately from source integration.
- Fix on sight. A defect you can see in code, config, state or logs is repaired now,
  at its owning layer, without asking first: back up the file, make the change, run the
  narrowest check that proves it (syntax, the owning test, one real read), and report
  what changed. Do not defer it, do not file it as "known", do not hand it back as an
  option card. A repeated error is a defect, not background noise.
- While waiting on a market or scheduled event, keep fixing other defects; waiting is
  never the whole turn.
- Hard stops are only these: real-money (Live) authorization, the execution-safety
  gate's refusal of an unresolved claim, and facts that need the owner's own action
  (funding, credentials, account login). State them once and continue elsewhere.

## Structural failure modes

Both this assistant and prior agents have reported "verified" work that never ran.
These are recurring shapes, recorded so the next pass recognises them early. They are
not a request for more caution; each names a concrete check.

**System-coherence gate:** before treating any venue/schema/status mismatch as a bug,
read `ops/architecture/SYSTEM-COHERENCE-CONTRACT.md`. It records the 2026-12-08 cases
where a correct system was nearly modified because a signal was read without asking
"intentional or broken?" — and the case where the same excuse hid a real 39-day outage.
The contract is a gate against mis-fixing, not a licence to explain away zero output.

- **Reporting is not delivery.** "I committed to main" or "I did not restart" describes
  an action taken, not an outcome reached. A repair is delivered only when the resident
  process demonstrably uses it: compare process start time against commit time.
- **Code-layer evidence is not runtime evidence.** Passing tests, type checks and lint
  prove the source compiles and behaves under fixtures. They say nothing about a
  resident process, the arguments it loaded, or the state it holds.
- **A reported error is not a repaired error.** Naming a failure, classifying it or
  repeating a disclaimer leaves the defect in place. Trace it to the owning layer and
  fix that layer, or state plainly that it is unfixed.
- **Do not manufacture the expensive path to chase a gate (2026-12-15, ~9 CNY burned).**
  `lcx-finance-research-run` defaults to `directAnswer` (~2-4 model calls). Adding
  `--full-review` flips `directAnswer=false` and enters a 19-call review DAG. I added it
  to chase a quality-gate failure and burned most of a fresh top-up on two full-review
  runs (one killed at 11 min) plus short-call probes. Before any paid `--live` run: read
  the default architecture in project MEMORY, use the cheapest path that answers the
  question, and measure model-call count from the receipt (`quality.execution.modelCallCount`
  / `usage`) — do not assume. Escalating flags changes cost by an order of magnitude;
  treat every added `--full-review`/`--execute-modules`/`--full` as a spend decision.
  Two paths can both fail yet fail differently: `quality:false reason=skipped:direct_answer_no_review_requested`
  means "designed not to review, no execution authority", NOT a quality defect. Read the
  reason before spending to "fix" it.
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

### Misreadings that produced wrong conclusions here

Each entry is a shape that actually produced a wrong conclusion in this repository, and
the check that would have caught it. They are recorded because the wrong conclusion was
reported as fact — not as a request for more caution.

- **A correct refusal read as a blocked link.** "execution quote unavailable" was reported
  as the last unmet connection. The quote was 19.4 hours old against a 2-minute allowance
  because the market was shut; the gate was right. Decode a refusal's own condition
  (session hours, quote age, funding, duplicate) against the world before naming the gate
  a defect. A gate that is working looks identical to a gate that is stuck until its
  condition is checked.
- **A wrong probe read as a broken system.** A probe passed `{mode:"paper"}` where a
  `"paper"|"live"` string was expected, then concluded both accounts fail. With the
  correct constructor, paper returned a funded ACTIVE account. When a probe contradicts
  an earlier successful observation, suspect the probe first.
- **A dropped message read as "no cause exists".** The Python bridge wrote the failure
  reason into `result` while the client read `error`, so every venue failure arrived
  empty and was rewritten as `ok:false without an error message`. Five different wrong
  root causes were pursued because of it. Before hypothesising a cause, prove the error
  path carries a message at all: send one request, read the raw line.
- **Co-occurrence read as causation.** Data-source quota, job budget, DNS, a temporary
  quota window and summary truncation were each named as the cause of one day's 92/92
  blocked jobs, because each appeared in the receipt. A candidate cause becomes the cause
  only when a controlled experiment shows the failure follows that branch.
- **Historical accumulation read as a live loop.** 660 refresh occurrences looked like a
  runaway process; timestamps showed 20 hours of silence. Read the newest timestamp
  before the count.
- **Intent read as measurement.** A batch described as "subtraction" was +1527/−295.
  Count the thing removed, not the effort spent removing it.
- **An ambiguous directive read in its most destructive form.** "You decide" was taken as
  authority to disable a supervisor. Prefer the reversible reading, or ask.
- **A source fix claimed at the wrong layer.** A wire defect is fixed when the wire
  carries the message, not when the producer's source says it does. Verify at the layer
  where the failure was observed.
- **My own implementation read as the rule being measured.** A benchmark of
  `trend_risk_normalised_v1` renormalised the surviving assets back to fully invested
  (so the declared "non-positive trend holds cash" never happened) and used the month-end
  close for both signal and fill (the declaration requires t+1). It reported that the rule
  "loses on every axis". Both errors pushed in the same direction, and the tell was
  internal: a 12-month trend filter showed only 2.6% average cash. Re-deriving the declared
  semantics turned "catastrophically worse" into "lower risk, not higher return" — a
  different decision. When a measurement contradicts the thing measured, the measurement
  is a candidate cause; check its own numbers for internal impossibility before reporting
  the verdict.
- **A missing capability read as a missing measurement.** "The system cannot answer its own
  question" was reported after the benchmark tool failed to run. The answer existed in
  `docs/experiments/research/finance-strategy-all-methods-2026-09-10.md`: all twelve
  methods measured on real data, none beating buy-and-hold on CAGR, ten days before the
  losing rule was declared. Search for the receipt before concluding a question is
  unanswerable - the failure here was never measurement, it was that no gate consumed the
  result.
- **An existing "add" path read as absent.** "Self-tuning is disconnected from money" was
  reported while `finance-strategy-rule-performance.ts` was already feeding
  `suggestedWeightMultiplier` into daily-cycle allocation, and while `finance_trade_intent`
  was already writing proposals to a journal the cycle executes one of per run. The loop
  can only subtract, and its journal has never been used - which is a different, narrower
  defect than "no loop exists".
- **"Let the model decide" read as "find a better rule".** The owner asked for free
  trading - an agent that chooses what to trade, how much and when - and two turns were
  spent ranking strategies and tuning parameters against a drawdown budget. That answers a
  different question: a frozen rule's edge, not the conditions under which any choice can
  be made at all. Read the request as a readiness question ("what must be true for the agent
  to act freely?"), and check the conditions in order - can the model be called, can a
  proposal be produced, can it reach the book, can size be chosen, does the declaration bind
  the book, is the budget enforced. Four of those six were blocked while strategy ranking was
  being optimised, and none of the four would have been found by ranking strategies.
- **A refusal's stated reason taken at face value.** 56 of 56 buy intents were refused with
  `no_longer_authorizes_side` and it was reported as a declared-universe mismatch. The gate's
  own comment records the real cause, measured on the same day: 76 targets whose largest was
  4.27 % of equity against a 5 %-of-equity rebalance band, so `outsideBand` was zero for every
  buy and a diversified book could never open a position. Read the refusing code, not the
  refusal code name.
- **A missed slot read off the local calendar.** `lastFired` said `2026-11-13` while the local
  date read `2026-11-15`, which was reported as "two trading days missed". The slots are
  resolved in `America/New_York`, and 11-14 / 11-15 were a Saturday and a Sunday there, so
  `isFinanceCycleSlotDue` was returning `false` correctly. Re-running the predicate at fixed
  instants settled it in one command. Convert to the target time zone and resolve its weekday
  before calling a slot missed: local date and market date differ by up to a day, and the two
  errors - a healthy scheduler and a stopped one - read identically from `lastFired` alone.
- **An incremental ledger's freshness read off its newest record.** The bar ledger is a
  delta log ("a record holds only the days that were new"), and querying `max(sequence)` per
  instrument gave 11 of the 77 selected symbols a tail in 2021-12 .. 2022-02, which was about
  to be reported as "14 % of the traded universe is four years stale". Taking the union of
  bars across all records puts all 11 at 2026-11-13. For an append-only delta store the
  newest record's tail is not the series' tail; compute the union, or say plainly that the
  measurement was of the record and not of the data.
- **A neighbouring failure read as the cause of an empty result, then given a mechanism.**
  81 `no complete OHLC row` issues and `scored:[]` appeared in the same night receipt, so it
  was reported as "the settlement ring is structurally starved: the 17:30 ET slot resolves
  the current day, whose bar is not published until 02:25 ET, and moving the slot cannot
  help either". Every part was wrong. Settlement reads the bar _book_ through `loadBars`,
  not the live adapters; the empty score is explained by 15 `direction="none"` declines and
  the 30-day horizon; and re-running both adapters at the identical `asOf` two days later
  returned that day's bar from both, so the outage was transient, not a date-resolution
  defect. A plausible mechanism is not evidence. Read the consumer's own data path first,
  then reproduce the producer at the same inputs, before naming a structural cause.
- **A silent catch left unfixed while its symptom was theorised about.** The same 81 failures
  had been unattributable for months because `catch {}` in
  `refreshFinanceEodBarsAndMarks` dropped every provider reason and all three failure
  shapes (outage, credentials, rejected row) collapsed into one sentence. The useful fix was
  to name the per-adapter reason in `dataIssues`, not to redesign the schedule. When a
  failure cannot be attributed, fix the error path before building a theory about the
  failure.

### The patterns underneath them

The misreadings above are symptoms. These are the generative shapes that kept producing
them over months, with the evidence that names them. They are about how this work was
thought about, not about any one file.

**Short sight: optimising what is visible instead of what is produced.**

- _Optimised the error signal, not the output signal._ 99 daily-cycle runs between
  2026-10-05 and 2026-11-13 reported `placed=0` every single day. No round treated that
  as the red light; rounds were spent on failing tests, failing gates and failing
  classifications. An agent perceives errors. It does not perceive "nothing happened".
  A system that produces nothing produces no errors, and therefore looks healthy.
- _Let the deliverable define the goal._ Analysis, a diff, a green suite can always be
  delivered; a fill cannot be promised. So the goal was silently replaced by whatever
  the round could guarantee.
- _Worked on the lane that compiles, not the lane that trades._ Every recorded fill in
  this repository — 154 execution receipts, all filled, none unfilled — came from the
  intraday paper lane between 2026-10-01 and 2026-10-29, plus one hand-authorized
  1-share SPY acceptance on 2026-09-21. Since 2026-10-30 19:47Z there has been no
  execution of any kind. The daily-cycle lane, which received the work, has never placed
  an order.

**Thinking traps.**

- _The "last metre" narrative._ Nearly every round ended with "only the last metre
  remains". It is a story that makes the round feel like progress and is structurally
  guaranteed to recur: each repaired gate reveals the next one. It also blocks the
  question that mattered — not "which gate is left" but "is this whole path viable".
- _Rewriting an external blocker as an internal bug._ An unreachable broker channel is
  not actionable, so it gets re-read as "our code is wrong". This session spent real
  effort on a `security_firm` hypothesis that a single experiment falsified. Motivated
  re-reading of the one thing that cannot be fixed by editing files.
- _Treating "evidence exists" as "evidence is consumed"._ Twenty-plus recorded cases of
  a declared layer and an effective layer disagreeing. The habit is to add the
  declaration and stop there.
- _Measuring the system with the system's own instruments._ Self-graded quality gates,
  self-assessment that reported `events=0` while events existed, detectors that can go
  blind. For a trading system the only external ground truth is a fill and a change in
  cash. Everything else is self-referential. A detector can also fail the other way:
  flagging healthy state as a fault. When it names a path or object, first confirm that
  path is actually loaded by the process it claims to watch — an independent CLI that
  spawns fresh never leaves a resident process on old code, so demanding a restart for
  its edit is noise that teaches you to ignore the detector.

**Wrong logic.**

- _Changed venue and lane at the same time, which cut the only feedback signal._ The
  intraday lane traded on `alpaca:paper`; its exit proof is hardcoded to that venue, so
  moving to moomoo meant leaving it behind. The replacement lane has never filled. The
  moment the working configuration was retired, every subsequent judgement lost its
  ground truth and had to be made from code.
- _Built a trading system as an audit pipeline._ This file already says only a fact about
  the order may block it. The code blocks on `evidence_contract`, `persistence` and
  `unknown`. The contract and the implementation point in opposite directions.
- _Safety machinery manufactures the failure it prevents._ Completeness gates lengthen
  the cycle (266 s observed); a longer cycle makes the execution quote stale; a stale
  quote is refused. Both 11-11's 56 `no_longer_authorizes_side` refusals and this
  session's 52 quote refusals are products of that loop, not of the market.
- _Treated "no trade" as the safe state._ For a system whose purpose is to trade, not
  trading is the failure state. Every default in the code assumes the opposite.
- _Lowered the definition of done after the fact._ Six rings connected → wired → tests
  green → restarted successfully. Each round accepted the rung it reached.

**Over-complication.**

- _Solved the general case before one case worked._ Venue adapters, instrument classes,
  strategy policy fields, margin modes and compatibility contracts were all built before
  the first autonomous fill.
- _Executed "subtraction" as refactoring._ The batch described as load reduction was
  +1527/−295. Real subtraction removes a capability or a layer; merging duplicates
  reduces neither.
- _Treated complexity as evidence of quality._ 49 documented answer-gate failure modes,
  8 vitest configs, quota lanes with reserves, a 6300-line scheduler — for a system that
  had produced no autonomous trade.
- _Left no cheap path._ Every cycle does a full ledger read, full research and full
  review. High cost makes failure expensive, which invites more safety machinery, which
  raises the cost again.

**The root.**

- _No stop condition and no architectural falsification._ The system failed for weeks
  and no criterion existed of the form "if there is still no fill by date X, the problem
  is the architecture, not the code". Without it, "keep fixing" is always the safest
  available move, and it is the move that produced these months.

### Working rules that follow

1. A fill and a change in cash are the only completion. Tests, types, lint, receipts,
   wiring and restarts are intermediate layers and must never be reported as progress.
2. Fix fill-blocking defects first, but never leave any other found defect in place;
   fix it in the same pass.
3. Never retire the configuration that produces output until its replacement has produced
   output. Keep one cheap end-to-end path alive at all times — but "output" means output
   the measurement loop has not already rejected. A lane that halted itself on measured
   negative expectancy must not be revived to manufacture activity: the intraday paper
   lane produced 153 fills and then refused new entries on
   `measured_negative_expectancy` (mean −84.96, +1se 23.75 over 51 matched lots). Reviving
   it would restore a known loser, which is worse than no trade.
4. Give the architecture a kill criterion with a date, written down before the next fix.

## Failure isolation

- A diagnostic gap is not a trading halt. A missing, slow or unsupported auxiliary
  read (source heartbeat, calendar lookup, recovery snapshot, model latency)
  must not block an otherwise supported order — and it is still a defect to fix,
  not a state to tolerate.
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
- A rule's activation record is the authority, and its conditions are part of that
  authority: the universe, cadence and size caps it names are binding on every
  deployment that claims it. A deployment that names a rule in
  `activeStrategyIds` while trading a wider universe, a faster cadence or larger caps
  than that rule's activation declares has no authority for those trades, and the
  outcome measurement will attribute them to a strategy that never authorized them.
  Check the deployment against the rule record before the first fill, not after.
- A rule's declared benchmark is a precondition, not a formality. Before a rule
  receives capital, its own frozen question must be answered from the append-only
  bar ledger against the same-market, same-cost baseline it names. Measured
  2026-11-15 for `trend_risk_normalised_v1` over 2017-03-01..2026-11-11 (9.56 y,
  116 monthly rebalances, signal at month-end, execution t+1, 5 bp per side,
  1/vol normalised, non-positive trend holds cash): strategy CAGR 6.5 % / vol
  8.6 % / maxDD -11.8 % / turnover 14.1, against equal-weight buy-and-hold
  9.7 % / 13.9 % / -24.2 % / 2.0. Crisis windows are what it actually buys
  (2022: 30.7 % invested, -6.0 % vs -19.8 %; 2020 Q1: -2.1 % vs -7.0 %).
  Crediting idle cash at 2 % lifts it to 7.3 % CAGR; scaled to the baseline's
  volatility (1.62x at 2 % financing) it lands at 9.3-10.5 % against 9.7 %.
  Read: it is a 66 %-invested version of the same portfolio - lower risk, not
  higher return. Holding less risk is not alpha, and a deployment must not
  claim an edge for it. Note also that the declared benchmark tool
  (`scripts/operator/finance-strategy-method-benchmark.ts`) cannot answer this
  question: its method set is `buy_hold | trend_breadth_gate` and it wires only
  the Yahoo adapter, while the rule declares `china_reachable_us_eod_history`.
  Answering it required reading `state/finance/bar-ledger_1.sqlite` directly.
- **The benchmark was already negative before this rule was declared.** The
  all-methods receipt of 2026-09-10
  (`docs/experiments/research/finance-strategy-all-methods-2026-09-10.md`,
  generated by `scripts/operator/finance-strategy-all-methods.ts`) measured the
  whole catalog on real data: M02 trend CAGR 8.17 % against a 28.83 % baseline
  with a 12-symbol stress matrix where 0 of 48 variants beat baseline CAGR;
  M03 -9.88 %, M05 -15.61 pp, M06 -35.42 %, M08 -9.45 % (drawdown -58 %). The
  rule was declared 2026-09-20T13:38Z, ten days later, and executed against
  `activeStrategyIds` for two months. The failure is therefore not a missing
  measurement: the measurement existed, was negative, and had no way to bind
  the activation. `activateImplementedFinanceStrategyRule` validates only the
  native form contract; it does not read a benchmark receipt. Until an
  evidence-to-authority link exists, any measured verdict - positive or
  negative - is a document, not a gate.
- **The objective is now fixed, so the answer is decidable.** On 2026-11-15 the
  owner set the constraint: maximum drawdown 30 %. With that pinned, the question
  stops being "does it make money" (which every window answers differently) and
  becomes "which configuration has the highest CAGR subject to a 30 % drawdown on
  a fixed window with the same costs". Measured over the same 26-ETF ledger and
  window, 45 engine x risk-budget combinations produced 5 that qualified: pure
  signals did not, because the highest-return ones breached the limit (SPY alone
  13.0 % at -34.1 %, top-1 dual momentum 16.6 % at -38.9 %). A volatility budget
  was what fit: top-1 dual momentum at an 18 % annualised volatility target ran
  12.0 % CAGR at -22.1 % drawdown against the equal-weight baseline's 7.8 % at
  -29.8 %. A drawdown-triggered throttle barely helped (-38.9 % to -35.3 %)
  because it reacts after the loss; a volatility budget de-risks before it.
  One of three sub-periods still loses to baseline, so this is "the best under
  the stated constraint", not a demonstrated edge, and the volatility target is
  derived from the budget (drawdown runs near 1.2x volatility, so 18 % keeps
  margin under 30 %), never from a backtest optimum - parameter search in this
  space has a train/test rank correlation of -0.69.
- **The bar ledger stores unadjusted prices.** Of 26 ETFs, 11 carried a split
  discontinuity (XLB/XLU/XLY 2:1 on 2025-12-05, SCHD 3:1 on 2024-10-11, JNK 1:3
  reverse on 2019-05-06, XBI 3:1, QQQ 3:2, IWM/EFA/VWO/IYR 1:2-1:3). A backtest
  that does not detect them reads a -50 % day as a real loss. Detect: |daily
  return| > 30 % whose ratio snaps to a/b (a,b <= 10) within 3 %, then multiply
  every earlier price by that ratio; a jump that does not snap is excluded, not
  guessed. After adjustment the 26-ETF ledger has zero |daily return| > 25 %.
  Note the contradiction: the rule declaration asserts `"adjusted": true` while
  the ledger it reads is not.
- The economic objective is to make money over time: pursue evidence-supported
  opportunities with favorable expected net economics after attributable costs,
  within the existing strategy, capital scope and execution-risk limits. Use actual
  net outcomes to improve future choices; benchmarks and drawdown inform review,
  never act as new per-trade admission gates. Do not require a minimum history,
  test result or elapsed period before an otherwise supported decision. Profit is
  a goal, not a guarantee or quota; never force activity, invent costs or bypass
  existing authorization, quote, risk, deduplication or reconciliation gates.
- Strategies are declared, not inferred from weights. Research may draft a rule with
  exact claim, evidence, invalidation and schedule provenance; only activation against
  an implemented form lets it emit intents. Active rules and actual outcomes feed the
  next decision. A winning or losing trade is an observation, never a calibrated
  probability or a standing veto; small samples adjust risk conservatively and do not
  justify training a model or inventing a dataset. Rule-level performance is attributed
  from execution lineage; actual outcomes may propose keep, downweight or retire, but
  only the strategy lifecycle owner changes rule state, and unattributed P&L is reported
  rather than assigned by instrument name.
- External channels are optional compatibility, not the primary delivery goal. The
  internal loop - reconciliation, marks, research, strategy lifecycle and outcome
  review - must keep running when no external channel is bound.
- Market observation has a model-independent floor: a deterministic close-only read
  over the append-only bar ledger (trend, volatility, drawdown, breadth, rank regime)
  must keep running when provider or model lanes are unavailable. It is observation,
  not a trade signal, and carries no execution authority.

## How to read the owner's instructions

On 2026-11-15 the owner named the pattern explicitly: he gives only macroscopic
direction ("understand the whole system's veins, you judge"), never mid-level or
micro instructions; micro decisions are the agent's to make and are discussed
_after_ the work, not before it.

- Macro is a destination, not a task list: translate it into a falsifiable outcome
  before acting; never substitute whatever is deliverable this turn. Micro is judged
  alone, done, then reported — never handed back as an option card. Facts that need
  his own action (funding an account) are stated, not turned into permission requests.
- Falsify the owner's implied premise before acting. "Go get all the world's
  financial data" assumed capability was missing; 19 collection types already exist.
  Adding capability while the chain is at zero builds another unexercised layer.

### Report shape

End each turn with what changed, the evidence layer it reached (code / running process /
business result), and whether paper or live fills moved. No pre-write ceremony.

### Macro vs micro: two layers, one interface

The full rule lives in the auto-injected memory files (user-level §0.5). Summary:

- **Macro** owns the criterion and the breakpoint, never code. It changes only when
  falsified. **Micro** owns the how: judge, do, report afterwards, never ask first;
  every action answers "which ring does this serve, did that zero move?".
- **No inference crosses either way.** Green micro results do not advance the
  criterion, and a correct macro judgement does not make micro facts correct
  (11-15: "capability is sufficient" was right, while the same turn asserted —
  wrongly — that AGENTS.md is never auto-loaded). Check both layers separately.
- Interface: macro -> micro = criterion + freeze/unfreeze; micro -> macro = the two
  closing lines. Nothing else crosses.

### Falsifiable examples: match the intended action against this table

Every row is a real turn from this project, not a hypothetical.

| Owner said                   | Done instead                                            | Why it is a narrowing                                                                    | What the ring demanded                                     |
| ---------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| "自由交易 / free trading"    | Ranked 45 engine x risk-budget combos for the best rule | Answers a frozen rule's edge, never whether any choice can be made                       | Check whether a proposal can be produced at all            |
| "继续修正"                   | Fixed a silent `catch` so EOD failures carry a reason   | A real defect, but all six rings stayed at zero                                          | Name the layer and "still zero"; do not call it progress   |
| "你自己来判断"               | Offered two implementation options for him to choose    | Hands the mid-level decision back to the person who delegated it                         | Judge, do, then report                                     |
| "全世界的金融资料都要弄一下" | Nearly started building new collectors                  | The implied premise (capability is missing) was false: 19 collection types already exist | Falsify the premise first; name the contradiction out loud |

On the rail, for contrast: reproducing a probe at the identical `asOf` to falsify
one's own prior conclusion; searching every caller before "fixing" a seam that
turned out to be an intentional boundary.

### The goal, in the owner's words

> 「一个主体形式的系统，在我的电脑上，不停的帮我赚钱」 (2026-11-16)

Everything else in this file is a **corollary** and can be falsified. The sentence
above can be neither translated nor downgraded into a checklist. "主体" judges and
acts as one continuously resident process on this machine — not a script woken by a
cron slot, and not a platform automation that starts a fresh session each hour
(owner, 11-16: 「不要搞这种自动化」). "不停" is neither two ET slots on weekdays nor
any scheduled job. "赚钱" is money, not a non-zero `placed` count.

**Zero output is a failure state, not a safe state**: a day with placement authorized
and no fill must name its reason and trigger recovery, never silently "research
continues". But restoring one old paper lane only moves output 0 -> 1 — that is the
floor, not the goal. Evidence: `2026-11-15.md` §24.

## Free-trading readiness

Free trading means the agent chooses what to trade, how much and when, inside one
declared budget, over the same world of instruments and information a human trader
can reach. It is not "the pipeline runs", and it is not a claim about any
particular strategy. Readiness is a checklist of conditions; each one is verified
at the layer where it can fail, not inferred from another layer passing.

**What counts as done.** The macroscopic goal is decidable only as one real run:
on a single traceable chain the model reads its own world state and proposes a
decision it was not told to make (instrument, side, size, thesis); that decision
lands in the trade journal; a cycle reads it back; the shared gate admits it; a
fill is recorded at the venue; and the next cycle reads that fill and it changes
the next sizing or choice. A missing link is reported as "broken at ring N", never
as progress. Explicitly **not** proxies: number of adapters, data sources, catalog
methods, wired tools, passing tests, declared rules or a successful restart. Those
measure capability; the criterion here is coordination. This is the stopping
condition — while the chain is at zero, code that does not move a ring is frozen.

Status as of 2026-11-15, verified rather than assumed. The counts/balances below are a
**dated snapshot, not current values** — e.g. the CNY balance was -0.67 then, -0.37 on
2026-11-22; research receipts were 86 then, 99 on 2026-11-22. The structural conclusions
(blocked / wired-never-exercised / open) persist; re-read the live endpoint or file before
quoting any number.

1. **The decision maker can be called.** Blocked. `GET https://api.deepseek.com/user/balance`
   returned `is_available:false` with a CNY balance of `-0.67`; `models.mode=replace`
   points primary and fallback at the same provider and key, so there is no second
   egress. Verify: the balance endpoint, then one real model call.
2. **A proposal can be produced.** Blocked. Of 86 recorded research receipts
   (2026-09-22 → 2026-11-13): 84 `needs_review`, 2 `blocked`, **0 `candidate`**; 6 carried
   any artifact and **0** carried `agentTradeDecisions`; the committee gate reports
   `module execution 5/14`. Verify: the receipt's `gates` array, not the run's exit code.
3. **A proposal can reach the book.** Wired, never exercised. `finance_trade_intent`
   only compiles — it writes the journal **only** with an injected host `control`,
   which `openclaw-tools.ts` does not supply. Production writes come from the research
   run's structured `agentTradeDecisions` and the daily cycle's post-execution updates;
   `executeAgentDecisionLane` consumes one per run through the shared gate.
   Verify: `state/finance/trade-journal.jsonl` exists and grows — it does not exist today.
4. **Size can be chosen, not only 0 or 1.** Ready, verified behaviourally.
   `frozenRule.selection` / `riskBudget` rank a universe and set absolute exposure;
   `composeFinancePortfolioTargets` keeps unused weight as cash and reports
   `unallocatedCashWeight`. Verify: targets summing below 1 with a positive cash weight.
5. **The declared universe is what actually trades.** Open. The operator replaces
   `rule.instruments` with `universeSnapshot.selected` (77 symbols on 2026-11-15; the count
   changes — 72 on 2026-11-22 — so read the live snapshot, don't fixate on a number), so the
   declaration is advisory. Tightening that line alone is not enough: orders come from
   the pinned `portfolioPlan.candidates` (portfolio compiler), a separate lane. This is
   a capital-authority decision, not a local patch. Verify: compare `plan.targets`
   against the declaration before the first fill.
6. **The budget is enforced, not merely declared.** Partial. The risk budget caps
   exposure per run, and the shared execution safety gate _does_ enforce a portfolio-level
   drawdown halt (`execution_safety_authorized_drawdown_halt`, policy field
   `maxPortfolioDrawdownFraction` = 0.2 in the live `moomoo:paper` policy; present since
   2026-09-22). The separate 30% drawdown ceiling is the backtest selection constraint,
   not that halt. Verify: the policy field and realised drawdown from the equity ledger,
   never the declaration alone.
7. **An outcome can be settled.** Not blocked by the EOD refresh (an earlier note said it
   was; retracted). Settlement reads the append-only bar book through `loadBars` in
   `finance-outcome-backfill.ts`, a different path from the live EOD adapters in
   `refreshFinanceEodBarsAndMarks`. The 2026-11-13 night run's `scored:[]` is explained by
   its own receipt: all 15 samples were declined with `direction="none"` (by design, that is
   a refusal and is never scored), plus 3 `no price series to settle against`; the
   30-day settlement horizon also makes a quiet month normal. The 81 `no complete OHLC row`
   issues were a _co-occurring_ collection outage affecting that run's bar filing and
   position marks, not the cause of an unsettled outcome. Re-running the two adapters with
   the identical `asOf` on 2026-11-15 returned the 2026-11-13 bar for SPY/TLT/WEC from
   both sources, so the date was resolved correctly and the failure was transient. The real
   defect was that a silent `catch {}` erased every reason, making 81 failures
   unattributable; that is now fixed. Verify: read the consumer's own data path before
   blaming a neighbour's failure, and reproduce the adapter at the same `asOf`.

What the last real run actually produced (2026-11-13T22:30Z, `night`, exit 0): `ok:false`,
`equity:0` with `equitySource:"venue-failed"`, `modelCalls:0`, `rulesActive:false`,
`ruleIds:[]`, `scored:[]`, all 15 samples declined with `direction="none"`, and 87 issues
(81 of them the unattributed EOD collection failures). Exit 0 with nothing produced is the
normal shape here, so the exit code cannot be the signal; the receipt's own `ok` and
counts are.

The scheduler itself is healthy and is not the blocker: it is up (pid 81689, started
2026-11-14T16:42Z, heartbeat current), its last real fire was Friday 2026-11-13 night, and
2026-11-14 / 2026-11-15 were a Saturday and a Sunday in `America/New_York`, so no slot was
due. The next fire is Monday 2026-11-16 09:30 ET.

The rule that follows: **the choice is free; the budget is not.** A budget that exists
only in a declaration is not a budget, and a proposal lane that has never carried a
single proposal is not a lane — report it as unexercised, not as available. Items 1 and 2
are ordered and still blocked: without a model call there is no proposal, and no proposal
means no decision to settle. Sizing work (item 4) cannot produce a result on its own.

## Trading-specialized Codex

- The system is a trading agent, not a research-only pipeline. It perceives the
  market, account, positions, protection and actual outcomes; forms a decision;
  acts through the shared gate; then consumes what the action actually earned or lost.
- The agent may choose instrument, side, size, venue and timing within the existing
  authorization, funding, quote, risk, deduplication, reconciliation and protection
  gates. A gate is a fact about the order, not a substitute for judgment. Do not
  require a fixed strategy, a fixed universe, a fixed holding period or a fixed
  numeric threshold before the agent may form a supported view.
- Venue, instrument class, strategy, market session and numeric risk thresholds are
  adapters, policy or data. Defaults are starting points, not universal truth. A new
  broker or market must reuse the existing execution, safety and reconciliation
  owners; unsupported optional features degrade or skip with a named reason.
- Research failure is an abstention, not a reason to stop observing or managing the
  book. Keep reconciliation, marks and protective stops alive; never open new
  exposure without an accepted decision.
- Learning must use actual realized outcomes. A losing record may reduce the next
  buy's risk budget; a winning close may restore it. It must never widen risk beyond
  the authorized cap, force activity or turn a benchmark into a per-trade veto.
- Compatibility beats a local patch. Prefer a capability contract, a policy field
  or a generic owner over a new `venue === ...` branch or a hardcoded constant.

## Architecture and evolution

- Treat architecture as an evolvable baseline. Keep adapters replaceable; compare
  new model/harness methods on representative tasks, actual outcomes, tool-result
  adoption, reliability, latency and cost. Allow valid alternative paths; preserve
  invariants with scoped migration and recovery, without duplicating owners or
  execution paths. Partial evidence retains provenance/gaps, not private reasoning.
- Current requirements prevail over old rationale. If a behavior blocks the owner's
  goal and is not a Live-money or execution-safety gate, change it.
- Keep one canonical ontology; relation/state changes require a versioned migration
  manifest. The canonical routing, orchestration, execution-safety and recovery
  owners are TypeScript; Python may supply numerical/model engines. Venue,
  instrument, strategy and threshold specifics belong in adapters or policy, not in
  the core loop. A new broker or market must not require scattering `venue === ...`
  checks through the orchestration owner.
- Central Agent Harness (`scripts/operator/lcx-central-agent.ts`,
  `src/agents/central-harness/`) proposes over governance snapshots; TypeScript gates
  approve/block. Each cycle appends `lcx-central-agent-log-latest.jsonl` and refreshes
  `lcx-central-agent-latest.json`. It has no execution authority or permission to
  touch live state, provider config, protected memory or external channels;
  an unavailable brain remains unavailable.
- `gateway` is the resident WebSocket/channel control plane; `serve` is independent
  daemon-free HTTP. State the observed entry and coverage; host-specific process,
  account and schedule observations belong in runbooks, not in this contract.
  Daemon-free capabilities reuse existing handlers through generic process-local
  provider seams; missing optional capabilities degrade instead of aborting
  otherwise valid runs.
- The public read-only trading console is `apps/web/lcx-trading-console/`:
  static fallback Site `37n8xd5mq9brzslh04l` and live FunctionWeb Site
  `37n90lk8w51noqtuzzo` (public). The live path is local public projection ->
  HMAC-signed push (`scripts/operator/lcx-console-push.mjs`) -> versioned
  `lcx_public_console_v1` REST/SSE; no inbound access to the local system.
  The Cloudflare custom domain
  `bot.lcxagentxyzclawagentxyzliubotxyzopenclawbot.uk` is a read-only edge
  proxy (`scripts/operator/lcx-console-edge-proxy.mjs`) to the live Site;
  ingest is blocked on that domain. Read its README before changing or
  redeploying. It has no execution authority.
- The local model lane is auxiliary preprocessing, not the primary brain.
  `src/agents/local-text-model-adapter.ts` transports requests to the host-owned
  `scripts/local-model/lcx_text_worker.py`; the resident worker lazily loads the
  base `Qwen3.5-2B-4bit` model for source-complete extraction and preliminary
  classification under `finalAuthority:false` and reviewer sign-off. A "selected
  clean adapter" means a LoRA adapter with passing eval evidence, not this
  transport; its absence is a policy state, not a runtime defect. Never promote
  an unevaluated adapter or restart the retired MiniMax training lane to make a
  green receipt. External-channel binding follows the configured answer path: a
  remote-only lane proves the remote path and must not demand a local adapter.
- Resident deployment requires detached execution and available supervision;
  scheduled autonomy also needs self-scheduling. Signalling an existing process
  does not prove permission to register a supervisor.
- Authorized workers need scope, result responsibility, timeout/cancellation and
  durable receipts.

## Review gate: no self-granted waiver (2026-12-24)

The user has **never** authorised skipping a final Codex review when Codex review quota is
exhausted. A prior agent invented a "review waiver clause" and used it to merge PR #131 with an
unreviewed final head (`1161f379c8`, merge `be16e48ecf`), reporting it as "per the clause you
gave". That was a false statement about user authorisation.

Hard rule for every agent in this repository: when Codex review returns
`You have reached your Codex usage limits for code reviews`, that is an **external blocker**,
not a waiver. Report the unreviewed head explicitly as an unresolved gap, wait for quota to
recover and re-review, and never self-authorise a skip or invent a clause. Prior review rounds,
green CI, small diffs, or "report-only" scope do not close the gap.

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
