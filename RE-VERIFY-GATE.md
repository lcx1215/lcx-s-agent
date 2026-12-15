# RE-VERIFY GATE — the one rule that stops self-deception

Companion to `ORIENTATION.md`. This is the highest-value rule from the owner's
user-level memory §0, placed at repo root because that memory is not guaranteed to
be fully injected and later agents may only read the repo. No system changes here.

## The failure it prevents

The dangerous error here is **not** seeing a stale signal. It is: seeing two signals
that disagree, then inventing a tidy causal story to make the conflict disappear —
and reporting that story as verified. A wrong explanation is worse than a wrong
reading, because it makes the error look checked.

Real cases in this repo (do not repeat):

- Read an old pid after a restart, then "explained" it as "the identity file is
  written by a detach helper / kickstart doesn't update it" — a same-instant
  re-read showed the file already held the new pid.
- Treated an absent deepseek key in `credentials.env` as "no key" — the key lives
  in `openclaw.json → models.providers.*.apiKey`.
- Read `vol18 not active` failure lines as a current broken link — they were from
  the 2026-10-24 batch; the current run already resolves `vol18 → vol26`.
- "402 means the cooldown lock" — the lock is the _result_ of 402, not its cause;
  a raw balance check is the authority.

## Trigger (falsifiable)

Two signals conflict — a pid here vs there; memory says down but live says up; a
log line names an object the ledger says is retired; an explanation needs a
"because … so …" to reconcile a mismatch. **Any** of these.

## Mandatory action sequence

1. **Before any causal explanation**, re-read BOTH signals at the same instant, in
   ONE command, with no cached values. If timestamps are involved, print them
   together.
2. If the conflict vanishes (read too early, cache) → correct the reading and say
   nothing more. Do not add a story.
3. Only if the conflict survives → form a hypothesis, then falsify it with a cheap
   live measurement or a controlled A/B. A hypothesis that merely fits is not a
   finding.
4. Verify at the layer where the failure was observed, not where it was guessed.
   A wire fix is proven on the wire; a receipt's wording is proven by reading the
   raw line.

## The ranked traps (by danger, all actually hit here)

1. **Self-consistent story fills a conflict** — most dangerous.
2. **Old memory/history treated as current** — "always down", "funding = lock".
3. **Literal signal treated as proof** — status:ok / green tests / pid running /
   port open all say "listening", not "serving".
4. **Correlation treated as causation** — the candidate cause must be shown by
   controlled experiment to follow the branch.
5. **Local treated as global** — green route + green tool tests are not end-to-end.
6. **Wrong path/algorithms treated as the measurement** — two 2026-12-14/15 cases:
   "RSI ledger empty" came from guessing `~/workspace/` when the code uses
   `~/.openclaw/workspace/logs/rsi-ledger`; a hand-rolled CAGR/drawdown showed SPY
   maxDD −10.9% vs the engine's −34.1%. Read the path and metric the code actually
   uses; a number from the wrong source is not evidence, it is noise with a unit.
7. **A detector's path set does not match its subject** — a drift check that scanned all
   of `scripts/operator/` demanded a restart after editing a tool that spawns fresh per
   use. Before believing a detector's alarm, confirm the thing it flagged is actually
   held by the process it watches. A false alarm is not harmless: it trains you to
   ignore the detector when the real fault arrives.

## One question before every conclusion

> "Is what I am relying on a live measurement, or the least-effort substitute?"

If it is a substitute, spend one cheap live check first. What actually stops the
trap is the act of re-checking — not having memorised the rule.
