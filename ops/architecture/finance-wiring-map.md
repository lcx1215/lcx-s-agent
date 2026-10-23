# Finance wiring map — the labeled panel

One page that answers "what talks to what" for the finance subsystem, so the wiring is
legible before it is refactored. File paths are the source of truth; this map is not.

## 1. Configuration (where a value comes from)

| Concern                 | Owner                                                                    | Notes                                                                             |
| ----------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| Models / agents / tools | `openclaw.json` via `loadConfig()`                                       | 170 call sites; `loadConfig` is cached, so this is a pattern, not a per-call cost |
| Credentials             | `state/finance/credentials.env` via `resolveFinanceCredentialEnv()`      | `FINANCE_CREDENTIAL_KEYS` is the whitelist; env wins over file                    |
| Source quotas           | `finance-source-quota-policy.ts`                                         | hostname-matched; a host with no policy silently skips quota                      |
| Cycle policy            | `state/finance/alpaca-cycle-policy.json`                                 | execution limits (max notional/orders)                                            |
| Service argv/env        | `~/Library/LaunchAgents/ai.{lcx.finance.scheduler,openclaw.serve}.plist` | single source of argv/env per service                                             |
| Runtime state root      | `resolveFinanceStateDir()`                                               | never build `state/finance/...` literals                                          |

**Rule:** new env keys must be added to `FINANCE_CREDENTIAL_KEYS`, or the credential file
cannot supply them.

## 2. Adapters (three families, two registry shapes)

| Family                             | Interface                        | Registry                                | Env resolver                                           |
| ---------------------------------- | -------------------------------- | --------------------------------------- | ------------------------------------------------------ |
| Market collection (news/EOD/macro) | `FinanceMarketCollectionAdapter` | `createFinanceMarketCollectionRegistry` | `resolveFinanceMarketCollectionRegistryOptionsFromEnv` |
| Realtime quotes                    | `FinanceRealtimeSourceAdapter`   | `createFinanceRealtimeSourceRegistry`   | `resolveFinanceRealtimeSourceRegistryOptionsFromEnv`   |
| Model                              | `LogicalAgentModelAdapter`       | `createFinanceModelWorkflow` (routing)  | —                                                      |

The two source registries share the same shape (`id`, `providerName`, `providerRole`,
`priority`, `supports`, `collect`) but are constructed separately. That duplication is the
main adapter-level cleanup target.

**Invariants every adapter must keep:** declares `priority`; `supports()` narrows by
`collection`/`useCase`; `collect()` never returns an empty list as "absence"; results are
research evidence, never an execution quote.

## 3. Orchestration (one loop, many entries)

```
launchd plist
  └─ lcx-finance-scheduler.ts  (4126 lines — monolith)
       ├─ day cycle   → spawn lcx-finance-research-run.ts --live --workflow-models --native-tools
       ├─ night review→ spawn lcx-finance-research-run.ts --live --workflow-models --native-tools
       ├─ loop        → spawn lcx-finance-research-run.ts --workflow-models --native-tools
       └─ intraday    → createIntradayTradeDecisionReviewer → createFinanceTradeDecisionReviewer
                          └─ capability dispatcher (3/10 actions routed)
                               ├─ chart_analysis
                               ├─ ledger_read
                               └─ realtime_refresh

lcx-finance-research-run.ts
  └─ createFinanceModelWorkflow  (per-role adapters)
       └─ configured-finance-model-adapter
            ├─ optional tool belt (--native-tools): finance_realtime_refresh / finance_news
            └─ single-shot JSON call (validated contract)
```

## 4. Known fragmentation (what makes it an "electrical box")

1. **Dispatcher covers 3 of 10 capabilities.** The other 7 (`market_collection`,
   `artifact_search`, `artifact_read`, `broker_fill_feedback`, `financial_capability`,
   math wrappers) still run inline in the review executor.
2. **Scheduler is one 4126-line file** mixing argv parsing, day/night cycles, intraday,
   research spawn, watchdog and status.
3. **Two source registries** with the same shape, built separately in ~6 places.
4. **`loadConfig()` in 170 files** — cached, but there is no single "resolved runtime config"
   object passed down.

## 5. Unification plan (phased, risk-ranked)

- **Phase 1 (low risk, additive):** one `buildFinanceAdapterCatalog()` that returns
  `{ collection, realtime }` from env; migrate the ~6 construction sites to it. No behavior change.
- **Phase 2 (medium risk, in progress — 4/10):** `chart_analysis`, `ledger_read`,
  `realtime_refresh`, `market_collection` are dispatcher-routed. The remaining 6 are
  **not clean moves**: they carry loop-level state (`packetArtifacts`, a mutable Map that
  search fills and read validates) and 170–245 lines of bespoke projection each. Moving
  them requires extending `FinanceCapabilityContext` with that loop state, and doing so
  couples the dispatcher to executor internals — a deliberate trade, done one branch per
  pass with the 122 evidence tests as the guard.
- **Phase 3 (high risk):** split the scheduler monolith into `cycle/`, `intraday/`,
  `night/`, `spawn/`, `watchdog/` modules with the existing tests as the guard.

Each phase must keep the current tests green before the next starts.
