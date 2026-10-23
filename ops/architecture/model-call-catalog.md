# Model call catalog — who burns which model (2026-10-24, read-only audit)

Purpose: answer "which subtasks call DeepSeek, what can offload to local/cheap, and is the
local layer idling" **before** any routing change. Evidence: config (`~/.openclaw/openclaw.json`),
runtime (`/healthz` on 8788, serve/scheduler logs), code (`finance-model-workflow.ts`,
`lcx-ontology.ts`, `lcx-model-fleet.ts`, `clef-decision-model.ts`, plists).
No code was changed for this audit.

## 1. Correction to the "all-remote LLM" premise

The system has a local model layer (read-code confirmed): a supervised `LocalTextWorker`
(Qwen3.5-2B-4bit, local MLX inference), a `local_specialist` tool, local embeddings
(node-llama-cpp GGUF / Ollama), a Qwen portal OAuth provider, an ontology-level Qwen
challenger concept, and clef — an **enabled remote** structured-decision API
(cloudflare-workers-ai). Main reasoning stays remote DeepSeek; the local layer is auxiliary.
On 8 GB RAM the local layer must not host main inference (7B+ inference is minutes per call,
far slower than remote DeepSeek).

## 2. DeepSeek call map (who burns the expensive slot)

| #   | Consumer                                                                                       | Path                                                                                                                           | Model                                 | Live?                                                                                                                                                                                                                                                                        |
| --- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Intraday trade-decision review (the live bottleneck; 17–74 s observed, incl. tool-loop rounds) | scheduler intraday → `createIntradayTradeDecisionReviewer` → `createFinanceTradeDecisionReviewer`                              | DeepSeek (`financeModelSlots` family) | Yes — currently gated by `universe_unavailable` (fail-closed since 10-22 14:19 EDT)                                                                                                                                                                                          |
| 2   | Day/night research committee (10 roles)                                                        | `lcx-finance-research-run --workflow-models` → `createFinanceModelWorkflow`                                                    | per-role slots (table below)          | **Failing every round since 09-21, stochastic**: real inference does happen when the balance exists (10-23: 59×200), but the all-lane gate requires every call to succeed, while ~20–30 % of calls hit HTTP 402 (empty balance) or the 120 s reasoning-role timeout — see §5 |
| 3   | Agent turns                                                                                    | serve agents: `main` (default), `research-kimi` (= deepseek-v4-flash despite the name), `auditor-deepseek` (= deepseek-v4-pro) | DeepSeek                              | Yes (chat/cron turns)                                                                                                                                                                                                                                                        |
| 4   | Daily sedimentation cron                                                                       | `~/.openclaw/cron/jobs.json` → agent `main`                                                                                    | DeepSeek                              | Yes (last run 83 s)                                                                                                                                                                                                                                                          |

### Committee role → slot → model (`LCX_FINANCE_WORKFLOW_ROLE_CONTRACTS` + `finance-model-workflow.ts`)

| Role                  | Slot                              | Model (current config)           | `localSpecialistEligible` |
| --------------------- | --------------------------------- | -------------------------------- | ------------------------- |
| data_cleaning         | deterministic                     | none (`deterministic-intake-v1`) | false                     |
| financial_extraction  | fast                              | deepseek-v4-flash                | **true**                  |
| news_classification   | fast                              | deepseek-v4-flash                | **true**                  |
| evidence_integrity    | review                            | deepseek-v4-flash                | false                     |
| adversarial_challenge | review                            | deepseek-v4-flash                | false                     |
| final_precheck        | review                            | deepseek-v4-flash                | false                     |
| risk_check            | reasoning                         | deepseek-v4-pro                  | false                     |
| portfolio_exposure    | reasoning                         | deepseek-v4-pro                  | false                     |
| research_draft        | reasoning                         | deepseek-v4-pro                  | false                     |
| formatting            | reasoning (draft-author affinity) | deepseek-v4-pro                  | false                     |

Config source: `openclaw.json` → `financeModelSlots` = { fast: deepseek-v4-flash,
reasoning: deepseek-v4-pro, review: deepseek-v4-flash }. Correction (2026-10-24, user-confirmed):
the `lcx-model-fleet` plugin — whose 09-16 roster named kimi-k2.6 as the review slot — is **no
longer in `openclaw.json`**; that roster and its runtime file are retired artifacts, not live wiring.

## 3. Local layer wiring status (idling, with evidence)

| Component                         | What it is                                                                                                        | Local or API                       | Wiring                                                                                                                                                               | Runtime evidence                                                                                                                                                                                                                                                                            |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LocalTextWorker (Qwen3.5-2B-4bit) | supervised resident worker; weights load on first request                                                         | local MLX inference                | wired via core tool-catalog + `serve-cli` startup (the `lcx-model-fleet` plugin — duties roster, `local_vision`, prompt guidance — is **not in the current config**) | **idling in the current serve**: `/healthz` protocolReady=true, weightsLoaded=false, lastInferenceSucceededAt=null, inferenceEvidence="not_inference_proven". One historical inference in an earlier serve lifetime (log: "Qwen3.5-2B-4bit, local MLX inference, callsUsed=1, no API call") |
| `local_specialist` tool           | bounded batch extraction/classification via the worker                                                            | local                              | registered in tool-catalog; ontology boundary                                                                                                                        | zero scheduler-log hits; no receipts on disk                                                                                                                                                                                                                                                |
| Embeddings                        | node-llama-cpp GGUF (embeddinggemma-300m) or Ollama                                                               | local                              | code present                                                                                                                                                         | **off**: `memorySearch.store.vector.enabled=false`; Ollama 11434 ECONNREFUSED                                                                                                                                                                                                               |
| Qwen challenger                   | ontology labels `qwen_challenger_not_final_authority` / `qwen_challenge_patch_only`; `qwen-portal-oauth` provider | remote API (portal)                | **retired legacy** (user-confirmed 2026-10-24)                                                                                                                       | labels + provider code remain, but no slot anywhere; kimi likewise retired — the `research-kimi` agent actually runs deepseek-v4-flash (vestigial name), and its web-search key belongs to a disabled feature                                                                               |
| clef                              | structured decision API (noul/choice/score), 15 s, ≤8 calls                                                       | remote API (cloudflare-workers-ai) | **enabled** (`LCX_CLEF_ENABLED=1` in `clef.env`, loaded by the serve plist), exposed as the `decision_model` tool with an advisory_only boundary                     | no call traces in logs                                                                                                                                                                                                                                                                      |
| LoRA training (Qwen3-0.6B)        | isolated training experiment                                                                                      | local GPU                          | declared `training_experiment`                                                                                                                                       | never ran ("needs GPU; training never completed" — workspace state card)                                                                                                                                                                                                                    |

## 4. Offload boundary (the system's own criterion)

`localSpecialistEligible` in `LCX_FINANCE_WORKFLOW_ROLE_CONTRACTS` is the official boundary:
**only `financial_extraction` and `news_classification`** (both fast slot) may run on the local
specialist; every reasoning/review role stays on DeepSeek. This matches the routing principle:
expensive remote DeepSeek for main inference/final review; auxiliary subtasks to local/cheap.

## 5. Findings that gate any routing change

1. The research committee fails every round since 09-21 for a **provider-side reason, not a wiring bug**
   (diagnosed 2026-10-24): `GET /user/balance` = `is_available:false, total_balance:-0.49 CNY`, and the
   request trajectory shows HTTP 402 on whole days (10-11/12/13/20) mixed into otherwise healthy days.
   A second, code-side contributor: reasoning roles receive the CLI's 120 s role timeout (the 180 s floor
   only covers adversarial_challenge/final_precheck) while the adapter's HTTP budget is 180 s, so a slow
   `deepseek-v4-pro` response is aborted at 120 s. Routing work must not be validated against this path
   until the balance is restored.
2. The live DeepSeek consumer is the intraday review — currently gated by
   `universe_unavailable`. Do not validate offload work against a gated path.
3. The local worker idles with weights unloaded; the first request pays the load cost
   (`load_on_first_request_then_reuse`). Offloading the two eligible roles would exercise
   local inference for the first time in the current process.
4. clef is enabled but never called — a ready, cheap, structured second-opinion channel
   (advisory_only) that no flow uses yet.
5. **Retired legacy — do not revive by re-wiring** (user-confirmed 2026-10-24): the kimi review
   slot, the Qwen challenger and the kimi/minimax/deepseek council are all retired. The only
   remnant is `provider-council-evidence.ts`, a _claim validator_ in the auto-reply path (it
   checks whether a reply's council claims are receipt-backed; it does not run a council).
   Cross-validation, if ever wanted, is a new design decision requiring a real second model —
   not a re-wire of the retired one.

_This file is a read-only audit snapshot. Re-run the evidence commands after any wiring change._
