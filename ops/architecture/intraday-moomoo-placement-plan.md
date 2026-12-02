# 盘中下单迁移到 moomoo（intraday placement → moomoo）设计与决策记录

> 日期 2026-11-19。触发：用户要求「盘中随时下单，像人类一样随时坐到桌前能交易，也能离开」。
> 本文是**决策与规格**，不是已完成实现。判据：主体在本机不停赚钱（用户原话）。

## 1. 结论先行

**该做，但不在当前时点动手。** 不是安全边界问题，是工程顺序问题：
判据仍为 0（系统还没证明能稳定下一次单，今天的 venue bug 刚修、未经过自动槽验证）。
在“尚未产生一次真跑业务结果”的系统上同时重写盘中引擎 + 双账本 + 高频幂等，属于同时开太多战线。
正确顺序：先让日线槽跑通一次真实下单（明天 11-19 09:30ET 检验），再按本文施工。

## 2. 现状：盘中能力在哪里、为什么现在用不了

- 盘中监控 `scheduler.ts --intraday-monitor` 是完整能力：每 60/300/900 秒轮询、opening-range 策略、
  真实下单。历史 **152 笔 intraday_signal 真实成交（10-01～10-29）**就是它做的。
- 保留的盘中规则 `opening_range_breakout_long_dynamic_universe_v3` 至今 active、
  blockedStreak=0（`state/finance/intraday-edge-retirement.json`）——系统判定仍可交易。
- 但当前 plist **未开** `--intraday-monitor`，且开了也下不了单，因为有三处硬绑定：

| #   | 绑定点                   | 位置                                                   | 内容                                                                                                                                                 |
| --- | ------------------------ | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | controller 拒绝非 alpaca | `scheduler.ts:4177 createIntradayControllerForOptions` | broker≠alpaca → return undefined；注释明确“Moomoo intraday needs its own controller”                                                                 |
| 2   | 下单函数类型写死         | `finance-intraday-execution.ts:704,1916`               | `runOrder?: typeof runFinanceAlpacaOrder`，默认 `runFinanceAlpacaOrder`                                                                              |
| 3   | 引擎深度 alpaca 化       | 同文件 2057 行中 10+ 处                                | 意图编译 `compileFinanceAlpacaOrderIntent`、市场日历、安全报价 `AlpacaSafetyQuoteReadError`、品种归属 `venue!=="alpaca:paper"`、plan 校验 `"alpaca"` |

## 3. 两条可行路线

### 路线 A（正在放弃）：把 2000 行 intraday 引擎逐处迁移到 moomoo

- 改 #1 controller、#2 runOrder、#3 的每一处 alpaca 语义（报价源、意图编译、日历、错误类型、对账）。
- 风险：这是重写一个交易执行引擎，测试面巨大；且 moomoo 的安全报价/对账语义与 alpaca 不同，
  照搬会引入“看起来一样、语义不同”的假绿。
- 结论：**不选**，成本与风险不成比例。

> **2026-11-19 14:05 重要修正**：深入后发现路线 B 虽"积木现成"，但**组装积木 = 重新实现那 2000 行的固有复杂度**。
> `compileExecutionIntent` 要求 conviction ≥ 门槛（us_equity class A 门槛 0.6），规则信号没有 conviction——
> 控制器硬塞固定 0.6 = 伪造"模型高度确信"（占位值满足断言）。还要选 class、定 stop、过 edge blocked 门、
> 算 sizing、新鲜报价、对账、幂等——**这些正是 alpaca 2000 行在做的事**。
> "alpaca 复杂"与"路线 B 只是接线"不能同时成立：把规则信号变成可下单决策的复杂度是**业务固有**的，
> 换执行通道不会让它消失。**聪明路线的价值是"复用积木少重写"，不是"绕过安全门"。**
> 结论：这是"用 moomoo 语义重新实现固有复杂度"的真开发，不是接线；需真跑样本 + 承担重写成本，作为独立项目做。

### 路线 B（推荐）：盘中决策 → trade journal → 复用 daily-cycle 已有 moomoo agent lane

- daily-cycle 已有完整 moomoo 下单链：`executeAgentDecisionLane()`（`finance-daily-cycle.ts:2452`）
  从 trade journal 取 `status=proposed` 的 pending，经新鲜报价 → caps 风控 → `runFinanceMoomooOrder`
  → `recordCycleFill` 落账。安全门、对账、落账全现成。
- 盘中 tick 的决策（`FinanceIntradayDecisionRecord`）与 journal entry 字段基本可映射：
  instrument / side / stopPrice / thesis / invalidation / referencePrice→price / riskMultiplier。
- 改造点收敛为：
  1. 让盘中决策在写入 intraday-control-ledger 的同时，写一条 `status=proposed` 的 trade journal entry
     （唯一 entryId 绑定 signalId，防重复）。
  2. 让调度器在盘中 tick 产出可执行决策后，触发一次「仅执行 agent lane 的 daily-cycle」
     （`--mode day --place`，但需确认它不会同时跑规则 drift 造成重复下单——可能需要新增一个
     `--agent-lane-only` 模式，或让 agent lane 下单后短路后续 drift，现有 2073-2075 已短路）。
  3. 评估去重：intraday-control-ledger 继续记信号对错，trade journal + position ledger 记成交，
     两者用 signalId 关联；结算环只读一个权威来源，避免重复计分。
- 关键风险（必须先验证）：
  - ✅ **已解决（2026-11-19 00:50）**：`selectPendingAgentDecision` 的 24h 时效对盘中是缺口（旧 proposed
    会积压误执行）。已在 `FinanceDailyCycleParams` 加 `agentDecisionMaxAgeMs?` 并透传；盘中传短时效
    （如 5min），日线默认 24h 不变。49 测试全过、tsgo/oxlint 0。这是纯增量地基，零生产行为变化。
  - ❌ **新发现缺口**：intraday decision（`FinanceIntradayDecisionInput`）**没有 quantity**——它是信号，
    quantity 在执行时才由 caps/equity 算；但 journal pending 强制 `quantity>0` 且 buy 必须 `stopPrice`
    （`selectPendingAgentDecision` 过滤，`finance-trade-intent-tool.ts:335` 的现成 writer 也要求 compiled
    quantity）。⇒ 盘中信号 → journal 不是纯字段映射，**必须先做 sizing**（依赖新鲜报价+账户权益），
    这已进入执行层。要么让盘中 writer 自己算 sizing（复用 compile 逻辑），要么给 agent lane 增加
    "按 caps 自动 sizing" 的 pending 类型——两种都是实质开发，不是接线。本时点不硬做（判据仍 0）。
  - moomoo 车道 `requiresExecutionQuote` 判断用 `params.venue === "moomoo"` 精确匹配
    （`finance-daily-cycle.ts:2130`），`moomoo:paper` 走 paper 路径用收盘价——盘中需用真实新鲜报价，
    这条要单独确认（否则 paper 盘拿收盘价下单，不是“随时交易”）。
  - 幂等：`recordCycleFill` 对同 signalId 的重复回执是否去重，需行为测试。

## 4. 前置条件（施工前必须满足）

1. **判据先动一次**：明天（11-19）09:30ET day 槽在 venue 修复后能产出真实下单。
   这是“系统能稳定下一次单”的最小证据；没有它，扩盘中就是在流沙上盖楼。
2. **新鲜报价方案**：确认盘中 moomoo paper 能拿到 RTH 实时报价（走 executionQuoteProvider），
   而不是用 EOD 收盘价代替。
3. **频率与去重测试**：为 agent lane 高频 pending 行为补测试（最新一条、时效、幂等、无积压误执行）。

## 5. 施工顺序（前置满足后）

1. 补 agent lane 高频行为的单元测试（路线 B 风险 1/3）。
2. 实现盘中决策 → trade journal 的映射写入（新函数，带 signalId 绑定，不动 LLM 能力边界）。
3. 实现“盘中触发 agent-lane-only cycle”的调度（复用 2073-2075 的短路逻辑）。
4. 端到端在 moomoo:paper 上真跑一次盘中下单，核对账实与结算去重。
5. 全程不碰 `finance-intraday-execution.ts` 的 alpaca 引擎（它继续服务 alpaca 退役车道的历史回测/审计）。

## 6. 明确不做

- 不给 LLM 新增“直接下单”的工具权限（既有边界 Tier ∞：执行下单永远不开放给模型自由调用）。
  本文的“下单”是把**已通过确定性门的控制决策**交给 moomoo 执行器，与给模型下单权是两回事。
- 不在判据为 0 时启动大改造。
- 不改 plist（本会话 bootstrap EIO；且路线 B 不需要改 plist 的 intraday 参数即可验证核心假设）。
