# Finance operations runbook

One page for operating the resident book. Every command below is read-only
unless it says otherwise. The resident scheduler is
`ai.lcx.finance.scheduler` (launchd, `--loop`, venue `moomoo:paper`).

## 1. Is it alive, and did it trade?

```sh
# process, slot, account, positions, protection, closed outcomes
#   (business_status MCP tool is the same read)

# last scheduled cycle: status, drift actions, placements, refusals
node --import tsx scripts/operator/lcx-cycle-outcome.ts --dir state/finance --mode day

# did a trading day get missed?
node --import tsx scripts/operator/lcx-finance-health.ts --json

# scheduler's own view: slot, pid, runtime git, progress
node --import tsx scripts/operator/lcx-finance-scheduler.ts --status --dir state/finance
```

`processPresent` is not proof of health; pair it with `lastTickAgeSeconds` and the
health script's `missedTradingDays`.

## 2. Stop new risk without stopping the process

```sh
touch state/finance/execution-halt.json    # refuse increases
rm    state/finance/execution-halt.json    # resume
```

The gate reads it per order and refuses with
`execution_safety_operator_halt_present`. It never blocks a reducing or covering
order, and it does not cancel working orders or close positions. To stop the
process itself, unload the launchd job.

## 3. What this venue cannot do

`moomoo:paper` **rejects protective stops**:

```text
MOOMOO_PROTECTION_FAILED: moomoo protective stop rejected: 模拟交易不支持止损限价单
```

So `requireProtectiveStop: true` can never be satisfied on paper: coverage
recovery would attempt one stop per uncovered position, every attempt would be
rejected, and the cycle would abort with `execution_recovery_incomplete`. Keep
it `false` on paper. A priced coverage plan is not protection.

## 4. Policy knobs that change behaviour

| Knob                        | Where                                          | Effect                                                                                                    |
| --------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `requireProtectiveStop`     | `state/finance/moomoo-paper-cycle-policy.json` | requires venue stops; impossible on paper                                                                 |
| `rebalanceBandFraction`     | operator call site (`0.25`)                    | tolerance as a share of target weight; an absolute 5% band is wider than every position on a 46-name book |
| `--max-order-notional`      | launchd plist (`35000`)                        | per-order ceiling, **not** exempt for sells; too small a value makes full exits impossible                |
| `--max-instrument-notional` | launchd plist (`20000`)                        | per-instrument ceiling, **exempt** for reducing orders                                                    |
| `--max-orders`              | launchd plist (`8`)                            | orders per run; reducing orders execute first                                                             |

A closed outcome requires `quantity === 0`. Partial exits realise PnL but do not
count as a closed outcome, so an order cap below the position size delays the
outcome feedback loop by days rather than hours.

## 5. Deploying a change (two traps)

**`launchctl kickstart -k` does not re-read the plist.** It restarts the job with
the cached definition. After editing the plist:

```sh
launchctl bootout   gui/$(id -u)/ai.lcx.finance.scheduler
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.lcx.finance.scheduler.plist
ps -o command= -p "$(launchctl list | awk '$3=="ai.lcx.finance.scheduler"{print $1}')"
```

**`plutil -replace ProgramArguments.<n>` can insert instead of replace**, shifting
every later argument and injecting a bare positional value. Verify the array
length and neighbours afterwards, or use:

```sh
/usr/libexec/PlistBuddy -c "Set :ProgramArguments:19 35000" <plist>
```

Always confirm the change in the running process's argv, not in the file.

## 6. Rollback

```sh
cd ~/Desktop/lcx-s-openclaw
git revert --no-edit <commit...>
launchctl bootout gui/$(id -u)/ai.lcx.finance.scheduler
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.lcx.finance.scheduler.plist
```

Plist backups live beside the plist as
`ai.lcx.finance.scheduler.plist.bak-<date>-<reason>`.

## 7. Boundaries worth remembering

- The agent tool surface has `executionAuthority: none`. A status read is not
  permission to trade.
- The execution-safety source files are a hard-denied edit path. A change there
  ships as a reviewed patch, not an in-place edit.
- `capability` is not `result`: a priced plan, a wired rule, or a passing test is
  not a fill, and a fill is not a profit.
