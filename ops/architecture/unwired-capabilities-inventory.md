# 未接线能力盘点（142 个 operator 脚本）

> 2026-11-19。触发：用户"有没有平行路线、管道没编排好的"。
> 结论先行：**"没被调度" ≠ "没接线"**。142 个脚本只 6 个被 plist/scheduler 调度，
> 但很多通过 import 核心函数接进主链。逐个核实后发现真正该接的很少，多数是有意不接。

## 主链真实边界（核实后，比"6 个脚本"深）

- plist → `lcx-finance-scheduler.ts --loop`
- scheduler 直接 import：market-regime-brief、source-heartbeat、strategy-rule-performance、tuning-lifecycle
- scheduler spawn：daily-cycle / research-run / resumption-brief / universe-select / world-research
- daily-cycle 调：buildReflection、candidate-research、position-ledger
- research-run 调：thesis-learning、research-execution-bridge（含 conclusion-to-mandate）

## 核实为"已接线"（Explore 初报说没接，实际接了）

- `lcx-finance-conclusion-to-order.ts` 的核心 `evaluateConclusionToMandate` 已被
  `finance-research-execution-bridge.ts:536` 调用（research-run 用该 bridge）。**不是候选**。
  教训：只搜脚本名会漏掉"核心函数已 import"的接线，必须搜函数。

## 候选逐个核实

### 1. research-turn 完整管道（runFinanceResearchExecutionBridge）— 有意不接，排除

- `lcx-finance-research-turn.ts:736` 是唯一调用方，脚本不在主链。
- 管道完整：gather→prompt→model→compile→mandate→alpaca 下单。
- 但：(a) 下单绑 `runFinanceAlpacaOrder`（退役车道）；(b) 与主链 research-run→agent lane 是双轨，
  接进来会重复决策/下单；(c) `lcx-flow-graph.ts:1346` 明确"Net-trade promotion remains unimplemented"。
- 判定：**有意不接的双轨**，不是遗漏。

### 2. reconciliation-gap / book-alignment — 平行治理链，已编排，排除

- 在 `tool-registry.ts:217/225` 声明为只读 owner（中央监督链），不在 finance 主链是设计如此。
- 接进主链 = 双轨冲突。不接。

### 3. trade-economics-eval / research-score — 能力在，但角色未定，谨慎

- trade-economics-eval 经 quant-math-tool 模型可达（非定时链）；给结算补净 P&L 证据有潜在价值。
- research-score 疑为旧 calibration 车道（主链已有 buildReflection + tuning-lifecycle）。
- 判定：需先确认不与反思/调参环重复，再谈接。本时点不动。

### 4. 一次性/退役工具 — 明确排除

- source-power-audit（凭证诊断）、live-execution（需显式授权）、alpaca-maintenance（已退役）。

## 结论

没有"造好了就该接、接了立刻服务判据"的明显遗漏管道。少数候选要么双轨、要么退役车道、
要么角色未定。系统当前瓶颈不是"能力没接"，而是"接好的链路在 RTH 下能不能下单"——
那是今晚 22:30 的检验，不是靠再接一条管道能解决的。

纪律：不为"做点什么"而接线。接双轨管道 = 制造重复下单风险，比不接更糟。
