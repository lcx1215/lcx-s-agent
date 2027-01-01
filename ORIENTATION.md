# ORIENTATION — start here before changing anything

This is a **short entry card**, not a second rulebook. The rules already exist and
are authoritative. Read this first to avoid re-deriving what the project already
knows, then follow the pointers. If anything below conflicts with a linked file,
the linked file wins — fix this card, not the system.

## 1. The goal (do not paraphrase or downgrade)

> 「一个主体形式的系统，在我的电脑上，不停的帮我赚钱」 (owner, 2026-11-16)

"主体" = one continuously resident process on this machine, not a cron-woken
script and not a platform automation. "不停" ≠ two weekday slots. "赚钱" = money,
not a non-zero `placed` count. Everything else in the repo is a falsifiable
corollary of this sentence.

**Only a real run's business result counts as progress.** Green tests, `tsgo 0`,
clean diffs, wiring done, restarts, and structure analysis are code-layer evidence,
not progress. Never let the tone of a report imply otherwise.

## 2. Read order (stop when you have the map, do not skim all of it)

1. `AGENTS.md` — canonical contract. Sections 49-130 (structural failure modes and
   misreadings) and 405-468 (how to read the owner's instructions, the goal) first.
2. `memory/finance-system-map.md` — trading-path map; gates G1-G10 and §7 recovery.
   **Read before touching** scheduler / daily-cycle / execution-safety / moomoo
   bridge / reconciliation / outcome scoring.
3. `ops/architecture/SYSTEM-COHERENCE-CONTRACT.md` — the gate against mis-fixing a
   correct system that merely looks broken.
4. Only then the specific `ops/architecture/*.md` for the subsystem in question.
5. `RE-VERIFY-GATE.md` — the mandatory re-measure rule when two signals conflict.
   Read it once before investigating any surprising failure; it is the rule most
   often violated in this repo.

## 3. Current verified state (re-verify before relying on it — timestamps included)

State as of **2026-12-13 17:35 +08**. Re-check live; do not inherit these numbers.

> **2026-12-28 补充指针（本卡已过期，勿按 §3 现状行动）**：下句「Sole hard blocker = funding」
> 已于 2026-12-15 被证伪——充值后真跑 LLM 10/13 站推理，plan 仍不产出，真因是 `allGatesPassed`
> 的 quality 资本边界（directAnswer 无执行权；full-review 门未过且调用量高一个数量级），
> 详见 `.workbuddy-ai/memory/MEMORY.md`「12-15 证伪」与 `memory/finance-system-map.md` §4i/§4h。
> 当前判据、外部阻塞与推进顺序以那两处及现场读数为准；本卡 §3/§4/§6 仅留作历史快照。

- **The赚钱 criterion is still 0.** Not because of a missing connection.
- **Sole hard blocker = funding.** Live check at that time:
  `GET https://api.deepseek.com/user/balance` → `is_available:false`, USD/CNY `null`;
  same-day research log repeated `provider_payment_required`. The deepseek key is at
  `~/.openclaw/openclaw.json` → `models.providers.custom-api-deepseek-com.apiKey`
  (**not** in `state/finance/credentials.env`). moomoo live account also had no buying
  power on last real read. Funding is the owner's action, not a code task.
- **Resident processes were healthy**: `ai.openclaw.serve` and
  `ai.lcx.finance.scheduler` both running, identity files consistent, logs written
  same day. No intraday fills on a weekend is normal market closure, not a fault.
- **The decision chain is already wired** (research-runner produces `portfolioPlan`
  → CLI writes planPath → scheduler validates provenance → daily-cycle consumes).
  It never produced a plan in a real run only because balance 0 → research falls
  back to deterministic brief → gates fail → no plan. **Do not "wire" it again.**

## 4. Do NOT re-do these (each was falsified here with evidence)

- "proposal→portfolio→order not connected to the brain" — old conclusion, withdrawn.
- "research requests retired `vol18` and gets rejected" — `vol18 not active` lines in
  `premarket-research.log` are from the **2026-10-24** batch. Since 12-08,
  `state/finance/strategy-resolution.jsonl` substitutes `vol18 → vol26` every run.
- "offline/no-balance closes the loop" — an offline planner is a test harness, not
  money. It does not move the criterion.
- "add more gates / collectors / fields to make progress" — adding capability while
  the chain is at zero builds another unexercised layer.
- "hand-rolled metrics" — compute CAGR/drawdown/Sharpe with the backtest engine's
  `metric`, never a local helper. A local `metrics()` reported SPY maxDD −10.9% when
  the engine says −34.1%; the wrong number nearly declared a fake edge.
- "a correct safety refusal is a defect" — execution-safety `drift_authorization_exceeded`,
  `crossSourceDivergentDates=319705` (basis difference, reported not a gate), and
  macro routes losing in bull years are all intended behaviour. Falsify before fixing.
- "ledger is empty" from a guessed path — the RSI ledger is at
  `~/.openclaw/workspace/logs/rsi-ledger`, not `~/workspace/`. Check the path the
  code actually uses before concluding absence (same family as RE-VERIFY-GATE).
- "macro timing beats buy-and-hold" — six independent searches (params/universe/price
  signals/manual macro/system MACRO_ROUTES/blends) found no statistically robust edge;
  DSR expected-max Sharpe 0.355 vs actual 0.04–0.06. Recent-window wins are regime, not edge.

## 5. How to continue and improve (the only safe loop)

1. State the criterion and which ring is at zero, in the owner's original words.
2. Falsify the premise and check the **newest timestamp / raw line** before any
   causal explanation — conflicting signals force a same-instant re-read of both.
   The recurring failure here is not seeing stale data, it is inventing a tidy
   story to smooth over a conflict (see user-level memory §0, "logical traps").
3. Micro decisions are yours: judge, do, report afterwards — no pre-ask. But each
   action must answer "which ring does this serve, did that zero move?"
4. **Freeze period**: while the criterion is 0 for a non-code reason (funding), do
   not add files/fields/layers/tests to look busy. Document the breakpoint instead.
5. End each turn: one line for the layer you operated on, one line for the
   criterion (`still 0` / `which ring moved`). Green tests are never the closing line.

## 6. What would actually unfreeze progress

Owner funds deepseek (removes `provider_payment_required` so research can reach the
reviewed plan) and funds the moomoo live account. Then a real run must be observed:
data landed → explicit accept/reject → the next cycle reads its own ledger → a real
fill with reconciliation. Until then, code-layer work is maintenance, not progress.
