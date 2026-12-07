# 期权接入：逻辑与工作流（2026-12-07 整理）

> 目的：把"系统同时做股票与期权"这件事的**逻辑边界、真实能力、缺口、上线顺序**写清楚。
> 本文同时记录**已实现并验证**的接线与仍未实现的部分；状态以每节标注为准，不按计划语气阅读。
> 已实现（2026-12-07）：OCC 分类与 moomoo 路由（`supported: true`，执行需给定限价）、
> bridge OCC 规范化、Alpaca 期权链适配器（报价/IV/greeks/OI）、IV 缺失时的 Black-Scholes
> 反解、candidate-research 使用完整 registry、未分配预算的 sleeve 不再拖垮日循环。
> 本轮新增（2026-12-07）：期权已接入 moomoo paper 日循环执行路径——intent/执行安全按
> 100 倍合约乘数计算 notional，OCC 目标用 Alpaca 链报价定价，控制器接受 OCC 并绑定该报价，
> policy 声明 2% 期权 sleeve 预算且只在有当前候选时分配，OpenD 期权代码回读统一补零到 OCC。
> 仍未实现/未验证：期权专用结算、首笔真实期权成交（等美股开盘的日循环）。
>
> 依据：`memory/finance-system-map.md` 的 G1-G10 门禁；现场查证 `get_acc_list`。

## 1. 现场事实（2026-12-07 查证，不是推断）

| 事实                                                  | 证据                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 模拟账户支持美股期权                                  | `get_acc_list` → `acc_id=2942168 / SIMULATE / MARGIN / sim_acc_type=STOCK_AND_OPTION / trdmarket_auth=[US] / ACTIVE`                                                                                                                                                                                                                                |
| 账户有可用资金                                        | `get_account` → `cash=4261.23 / equity=999145.62 / buyingPower=1003406.85 / tradingBlocked=false`                                                                                                                                                                                                                                                   |
| OpenD 在跑                                            | pid 946，`127.0.0.1:11111` LISTEN                                                                                                                                                                                                                                                                                                                   |
| SDK 环境                                              | `python/.local/moomoo-venv/bin/python`（TS 客户端 `finance-moomoo-bridge.ts:46` 默认路径）                                                                                                                                                                                                                                                          |
| **期权下单/撤单/查询实测可用**                        | 真实下一张 AAPL call → `ret=0`、订单 id 842652；`modify_order(CANCEL)` → `ret=0`、`CANCELLED_ALL`；`order_list_query` 可见。共 6 笔测试单，全部撤销，持仓/现金未变                                                                                                                                                                                  |
| **bridge 只需 OCC 代码转换即可下期权单**              | 2026-12-07 已修：`_occ_to_moomoo` 把 `AAPL261211C00345000` → `AAPL261211C345000`（OCC 8 位补零 → OpenD 不补零）。修复前所有期权单被拒 "美股找不到"                                                                                                                                                                                                  |
| **期权行情权限缺失（唯一硬限制）**                    | `get_option_chain`/`get_market_snapshot` 对期权返回"无权限获取美国市场期权行情，请检查美国市场期权行情权限"                                                                                                                                                                                                                                         |
| **期权链分析已存在**                                  | `src/agents/finance-options-evidence.ts`：`summarizeFinanceOptionsChain`（Black-Scholes、greeks、spread/OI 过滤、过期合约剔除）                                                                                                                                                                                                                     |
| **Alpaca 期权链可用（新增数据源，2026-12-07 实测）**  | `createAlpacaOptionsChainCollectionAdapter`：免费 `indicative` feed 的 snapshot 对**有剩余期限**的合约返回 `latestQuote` + `impliedVolatility` + `greeks`（0DTE 合约只给报价）；`/v2/options/contracts` 提供 `open_interest`，按 ticker 合并。SPY 25-70 DTE 窗口一次取 1000 张：832 可评估、718 自带 IV、114 由报价反解、449 过流动性闸、3 个到期日 |
| **Massive snapshot 仍不可用，但 reference/aggs 可用** | `/v3/snapshot/options` → `NOT_AUTHORIZED`；`/v3/reference/options/contracts` 与 `/v2/aggs/ticker/O:.../range/1/day/...` 均返回真实数据                                                                                                                                                                                                              |
| **Alpha Vantage 期权为付费端点**                      | `REALTIME_OPTIONS` 返回 premium 提示与人工样例；Yahoo/CBOE 期权接口从本机 403                                                                                                                                                                                                                                                                       |
| **FMP stable EOD 可用（legacy 已停）**                | `/stable/historical-price-eod/full` 返回真实日线；`/api/v3/historical-price-full` 返回 Legacy Endpoint 403                                                                                                                                                                                                                                          |
| 研究链路已用期权证据                                  | `scripts/operator/lcx-finance-candidate-research.ts` → 完整 registry（Alpaca/Massive 期权链）→ `summarizeFinanceOptionsChain` → `emitOptionsCandidate`                                                                                                                                                                                              |
| **期权候选首次真实产出（2026-12-07，隔离目录）**      | `--option SPY`（30-60 DTE、±4% 行权价窗口）→ 模型选择 `SPY270115P00730000`（put, K=730, 39 DTE, delta −0.506, spread 1.4%, OI 21.7k, put IV 18.4%）并写入隔离 candidate ledger。生产账本未写入、未分配资本                                                                                                                                          |
| 合约乘数已处理                                        | `finance-instrument-contract.ts`：option = 100，`financeSignedNotional` 已含乘数                                                                                                                                                                                                                                                                    |
| 分类器已识别 OCC                                      | `finance-instrument-classifier.ts` `OCC_PATTERN`；路由已修为 `moomoo`（2026-12-07）                                                                                                                                                                                                                                                                 |
| **deals 对期权不可用**                                | `deal_list_query` / `history_deal_list_query` → "模拟交易不支持成交数据"                                                                                                                                                                                                                                                                            |
| **但 order_list_query 对期权可用**                    | 返回 `order_status` / `dealt_qty` / `dealt_avg_price` ⇒ **三态出口存在**，不必依赖 deals                                                                                                                                                                                                                                                            |

**结论（2026-12-07 修正）**：期权**交易通道已打通**（下单/撤单/查询/对账都可用），
唯一硬限制是**期权行情权限**（读不到链、读不到报价）。这与先前判断不同——
先前认为"无 deals ⇒ 会锁户"，实测 `order_list_query` 足以承载三态核对。

## 2. 逻辑边界：什么能做、什么不能

### 2.1 能力边界（moomoo 模拟盘的真实限制，来自官方文档 + 实测）

- ✅ 美股期权模拟下单（`STOCK_AND_OPTION` 账户，**只需 `acc_id`，不需要 `acc_index`**）
- ✅ 限价单、市价单
- ✅ 平仓、撤单、改单
- ✅ **订单查询（`order_list_query`）** ⇒ 三态核对可用
- ❌ **不支持成交记录查询（deals）** ⇒ 但 `order_list_query` 的 `dealt_qty` 可替代
- ❌ **不支持组合/多腿订单查询** ⇒ 只能单腿
- ❌ 仅当日有效（Good for Day）⇒ 无 GTC
- ❌ 不支持止损单（与现有股票一致，`MOOMOO_SUPPORTS_PROTECTIVE_STOPS.paper=false`）
- ❌ **期权行情权限** ⇒ 读不到期权链、读不到期权报价
- ❌ 加密：文档完全未提及 ⇒ **moomoo 车道不做加密**（要做得另开 venue，不在本文范围）

### 2.2 系统边界（不可协商）

- **G4 唯一汇总点**：期权目标仓位必须进 `finance-daily-cycle.ts` 的 `targets`，不另起平行模块
- **G5 退出永不等待**：期权平仓不受限价/换手/亏损熔断阻挡
- **G2 下单三态**：成交/未成交撤单/状态不明。**期权模拟盘无 deals ⇒ 状态不明无法用 `resolveMoomooClaimFromDeals` 解除** ⇒ 必须先解决，否则会锁户
- **G6 统计口径**：期权策略的胜率/期望必须走 `finance-confidence-bounds.ts`，不能裸用计数
- **G7 数字对不上**：期权持仓按**合约数**对账，不按股数；notional 用 100 倍乘数
- **G1 外部接口**：新增 SDK 方法必须先在 `finance-moomoo-sdk-contract.test.ts` 登记，再加 bridge 的 `REQUIRED_*`

## 3. 目标工作流（股票与期权并行，同一条主链）

```
[每日 10:00 ET day cycle]
  │
  ├─ 1. 券商同步/对账（股票 + 期权持仓分开读）
  │     finance-moomoo-history-sync.ts
  │     ⚠ 期权无 deals ⇒ 用 position list + order list 对账（缺口 3）
  │
  ├─ 2. 目标仓位汇总（唯一汇总点，G4）
  │     finance-daily-cycle.ts → targets: FinanceDailyCycleTarget[]
  │     期权 target 形状（建议扩展，非新建）：
  │       { instrument: "AAPL  261218C00150000",  ← OCC 规范形
  │         signal: "hold"|"cash"|"short",
  │         weight: number,          ← 按 notional（含 100 乘数）计算
  │         annualisedVol, lastBarDate, close }
  │     ⚠ 现有 target 只有 instrument 字符串，OCC 可直接放进去
  │       —— 但 drift 计算必须用 financeSignedNotional 而非 quantity*price
  │
  ├─ 3. 偏离计算（股票/期权同一套）
  │     finance-daily-cycle.ts → drift[]
  │     ⚠ 期权用合约数取整（不能买 0.5 张）
  │
  ├─ 4. 下单指令编译（G2 三态）
  │     finance-intent-compiler.ts → compileExecutionIntent()
  │     ⚠ 需新增：期权 intent 带 occSymbol + contractMultiplier=100
  │
  ├─ 5. 执行安全闸（共用，不降级）
  │     finance-execution-safety.ts → withFinanceExecutionSafety()
  │     ⚠ 期权 claim 的"状态不明"必须有出口（缺口 3）
  │
  ├─ 6. moomoo 下单（bridge 扩展）
  │     python/moomoo_bridge.py → _place_order()
  │     新增参数：securityType="OPTION", accIndex=1, occSymbol
  │     SDK: place_order(..., security_type=SecurityType.OPTION)
  │
  └─ 7. 回执 → 账本 → 对账 → 报告（G9 走到底）
        position-ledger（合约数 + 乘数）→ finance-position-ledger.ts
```

### 3.1 期权特有的决策逻辑（谁来决定买哪个合约）

现有 `summarizeFinanceOptionsChain` 已产出每张合约的证据（greeks、spread、OI、理论价 vs 市场价）。
**合约选择规则建议（新增，属策略层）**：

1. **方向**：沿用现有趋势信号（月线动量）→ 看涨买 call、看跌买 put
2. **到期**：选 30-60 DTE（避开 <7 天 theta 加速、避开 >90 天流动性差）
3. **行权价**：选 delta 0.35-0.55（平值附近，流动性最好）
4. **流动性闸**：`bid-ask spread ≤ 25%`、`openInterest ≥ 100`（现有默认 1 太松，需按标的调）
5. **仓位**：单张合约 notional = premium × 100；总期权敞口 ≤ 净值 5%（新阈值，需 owner 确认）
6. **退出**：到期前 7 天平仓（避免行权/被行权）；或亏损 50% 止损

> 以上 1-4 是行业常规；5-6 是**需要你拍板的资金边界**。我按"不擅自定资金阈值"的规则不预设。

### 3.2 与股票策略的关系

- **独立计分**：期权策略与股票策略分别记 `strategyId`，economics 分开评估
- **共享风控**：总敞口、单标的上限共用 `finance-execution-safety.ts`
- **不互相挤占**：期权用独立 sleeve，不与趋势规则的 weight 混算

## 4. 真实缺口（按阻塞程度排序）

### 缺口 1：`routeFinanceInstrument` 把期权路由到 deribit（设计错误）— **已于 2026-12-07 修复**

- **原状**：`finance-instrument-classifier.ts:160` → `requiredVenue: "deribit"`
- **已改**：`requiredVenue: "moomoo"`、`supported: true`（模拟盘实测可下单/撤单/查询；
  定价需调用方给定限价，因为本机没有 OPRA 行情权限）。同时
  `assertInstrumentVenueSupported(instrument, venue)` 现在按 venue 校验：
  OCC 只在 moomoo 放行，alpaca / 本地 paper 模拟器会明确拒绝并给出原因。
- **同批修的第二个不一致**：OCC 正则。`finance-instrument-classifier.ts` 原先不接受券商
  左填充空格（`AAPL  261218C00150000` 被判 `unknown`），而 `finance-instrument-contract.ts`
  接受 ⇒ 两个模块对同一符号结论相反。已统一为 `\s{0,6}`。
- **验证**：`finance-instrument-classifier.test.ts` 12 测试全绿（含 2 条新红转绿），
  `finance-research-candidate-filter.test.ts` 3 测试通过，`tsgo` 0 错误、`oxlint` 0 警告。

### 缺口 2：bridge 无期权下单 — **已于 2026-12-07 修复（比预期小得多）**

- **原判断错在哪**：以为要加 `SecurityType.OPTION`、`acc_index`、新下单分支。实测：
  1. `SecurityType` 枚举里**没有 OPTION**——moomoo 用 `STOCK` 覆盖股票与期权；
  2. `place_order` 签名里**没有 `security_type` 参数**；
  3. **不需要 `acc_index`**，只传 `acc_id=2942168` 即可（实测 `ret=0`）。
- **真实缺口只有一个**：OCC 代码格式。OCC 把行权价补零到 8 位（`AAPL261211C00345000`），
  OpenD 要 `strike*1000` 不补零（`AAPL261211C345000`）。修复前每一笔都被拒 "美股找不到"。
- **已改**：`python/moomoo_bridge.py` 新增 `_occ_to_moomoo()`，在 `_to_code()` 里先剥离市场
  前缀再规范化，最后拼回。覆盖 `US.AAPL261211C00345000`、带空格的 `AAPL  261211C00345000`、
  股票 `AAPL`/`BRK.B`、港股 `HK.00700` 共 8 个用例全部通过。
- **验证**：既有 `python/test_moomoo_bridge_order_proof.py` 全绿；真实下单
  `AAPL261211C00345000` → 券商接受（订单 842657）→ 限价过低未成交 → 自动撤销
  `CANCELLED_NO_FILL`。**端到端打通**。

### 缺口 3：期权无 deals — **判断修正：三态出口存在，不会锁户**

- **实测**：`deal_list_query` / `history_deal_list_query` 对期权确实返回
  "模拟交易不支持成交数据"。
- **但 `order_list_query` 对期权完全可用**，返回 `order_status` / `dealt_qty` /
  `dealt_avg_price`。三态核对（成交/未成交撤单/状态不明）可以建立在这上面：
  - 成交 ⇒ `FILLED_ALL` 或 `dealt_qty > 0`
  - 未成交撤单 ⇒ `CANCELLED_ALL` 且 `dealt_qty = 0`
  - 状态不明 ⇒ 订单不在 list 里且持仓未变（需 `position_list_query` 交叉核对）
- **仍需做**：把 `resolveMoomooClaimFromDeals` 的期权分支改走 `order_list_query`。
  这是接线工作，不是"无解"。
- **风险降级**：从"会锁户"降为"需新增一条核对路径"。

### 缺口 4：期权链数据 — **已解决（Alpaca 为报价源，Massive 作备用）**

- **Massive**：key 有效，`/v3/reference/options/contracts` 与期权日线 aggs 可用；
  `/v3/snapshot/options` 仍 `NOT_AUTHORIZED`（套餐只有 reference）。
- **Alpaca（2026-12-07 实测，免费 indicative feed）**：snapshot 返回双边报价；
  有剩余期限的合约同时返回 `impliedVolatility` 与 `greeks`；`open_interest` 由
  `/v2/options/contracts` 合并。`feed=opra` 返回 "OPRA agreement is not signed"，
  `feed=iex` 会被 options 端点 400 拒绝 ⇒ 适配器只接受 `opra|indicative`，默认 indicative。
- **IV 兜底**：少数合约（实测 114/832）只有报价没有 IV；`summarizeFinanceOptionsChain`
  用同一套 Black-Scholes 从中间价反解，并在合约上标注 `impliedVolatilitySource: "derived"`，
  警告文本说明多少张是反解得到；无时间价值（mid ≤ intrinsic）的报价直接拒绝，不猜。
- **其他源实测**：Alpha Vantage 期权为 premium；Yahoo/CBOE 从本机 403；
  moomoo `get_option_chain` 无权限；FMP stable EOD 可用（仅作标的日线）。
- **已修的接线错误**：options-chain 适配器只在 `createFinanceMarketCollectionRegistry`
  注册，而 `candidate-research` 用的是 `createRegisteredCapabilityAdapters` ⇒ 过滤永远为空。
  现已改用完整 registry，并给链请求明确 25-70 DTE 窗口（SPY 每日到期，不设窗口时首页
  只有最近几天，永远到不了目标区间）。

### 缺口 5：期权结算口径未定义

- **现状**：`finance-outcome-backfill.ts` 按股票价格算 30 天 horizon 收益
- **期权不同**：到期归零、行权、时间价值衰减 ⇒ 不能用"30 天后价格"算
- **需要**：期权专用结算（到期日结算 / 平仓价结算），且 `direction:"none"` 不参与计分

## 5. 上线顺序（每步都要 G9 走到底）

| 阶段   | 内容                                        | 前置           | 风险 | 状态                                                                                                                                                                                                                                         |
| ------ | ------------------------------------------- | -------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P0** | 修缺口 1（路由到 moomoo）+ OCC 正则统一     | 无             | 低   | ✅ 2026-12-07 完成                                                                                                                                                                                                                           |
| **P1** | 期权三态核对走订单历史                      | P0             | 中   | ✅ 2026-12-07：`get_deals` 本来就是 `history_order_list_query` + `order_list_query`（不是 `deal_list_query`）；新增 `fromMoomooCode` 把 `SPY270115P730000` 补零成 OCC，claim 才能匹配成交；首笔成交后复核                                    |
| **P2** | 期权报价源                                  | —              | 低   | ✅ 2026-12-07：Alpaca 期权链（报价/IV/greeks/OI）+ IV 反解兜底                                                                                                                                                                               |
| **P3** | bridge 期权下单                             | P0             | 低   | ✅ 2026-12-07 完成（只差 OCC 转换，已修）                                                                                                                                                                                                    |
| **P4** | 期权 target 进 daily cycle（G4 唯一汇总点） | P1+P2+资金分配 | 中   | ✅ 2026-12-07 接线完成：policy `optionSleeveBudgetFraction=0.02` + `optionUnderlyings=[SPY]`；日循环按当前候选注入分配（其余 sleeve 等比缩 2%），OCC 目标用 Alpaca 报价定价，控制器接受 OCC，intent/safety 按 100 倍乘数；首笔成交等开盘验证 |
| **P5** | 期权结算口径（缺口 5）                      | P4             | 中   | 未做                                                                                                                                                                                                                                         |

**当前状态：P0-P4 已完成接线，P5（期权结算）未做。** owner 2026-12-07 授权
"模拟盘随便玩"，因此 policy 声明 2% 净值的期权 sleeve；日循环只在当前有 `option-*`
候选时才注入这笔预算，其余 sleeve 等比缩小 2%，不会凭空加杠杆。首笔真实 moomoo paper
期权成交要等美股开盘的日循环验证；成交后还要用订单历史复核三态核对。

## 5a. 资金边界与仍未做

| 事项                       | 状态                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------ |
| 期权 sleeve 的预算         | owner 授权模拟盘自定；当前 policy = 2% 净值、仅 moomoo paper                               |
| 期权规则表单               | 仍未实现；本轮用 research candidate + policy sleeve 预算进入日循环，不冒充 controller 规则 |
| 是否签 OPRA / 升级 Massive | 非必需：Alpaca 免费 feed 已能支撑报价/IV；升级可获得更全的合约覆盖                         |
| 期权专用结算               | 仍未实现：到期/平仓口径未接入 `finance-outcome-backfill`，在有期权持仓结算前必须补         |

## 6. 与"不想烧光余额"的关系

- 期权决策若走 LLM ⇒ 每标的每次一份研究 ≈ 0.1 元级；**20 标的 × 每日 = 烧光**
- ⇒ 期权策略应**规则化优先**（delta/spread/OI 都是确定性过滤），LLM 只做异常解释
- ⇒ 与现有"`--no-premarket-research` 全关"一致：**默认不调模型**
- ⚠️ 原计划"期权链走 moomoo `get_option_chain`（免费）"已被实测否证：**该接口无权限**。

## 7. 一句话总结

> **账户能交易期权（实测），bridge 能下单（实测），数据也能看了（Alpaca 期权链，
> 含 IV/greeks/OI；缺失 IV 时由报价反解并标注 derived）。**
> 先前"无 deals 会锁户"已被实测推翻：`order_list_query` 足以承载三态核对。
> 现在真正的阻塞不是数据，而是 **资金分配**：`option-*` 候选可以写入 ledger，
> 但 plan 里没有该 sleeve，日循环会带警告丢弃——选择自由，预算未开。
> 打开预算需要期权规则表单 + 激活（或 owner 显式分配），这是资本权限决定，不在本轮擅自做。
