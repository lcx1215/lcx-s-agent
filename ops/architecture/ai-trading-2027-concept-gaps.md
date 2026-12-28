# 2026–2027 全自动 AI 交易系统：外部概念面与本系统差距

> 记录时间：2026-12-27 22:45 CST。来源：FINRA 2027 报告、Nasdaq 23/5 官方 FAQ、2026 arXiv 论文与行业调研。
> 用途：作为「365 天全自动流畅不出错」与「不停赚钱」主线的概念面输入；**不是本轮进展**，每条须对照本系统现场证据再决定是否整改。

## 一、一句话结论

2026 年机构几乎全员用 GenAI，但只有 6% 让 AI 做最终投资决策，8% 报告可测收益改善、69% 报告效率提升。最值得补的不是「更多 agent 或更强模型」，而是三个当前系统完全不存在的概念：**23/5 市场结构变更、防记忆污染的收益归因、以及代理治理的边界与暂停程序**。

## 二、概念 1：23/5 市场结构（2026-12-06 已生效）

### 外部证据

- FINRA《2027 Annual Regulatory Oversight Report》（2026-12-07）：2026-12-06 起多家交易所与 FINRA TRF 进入 23 小时 × 5 天（23/5）；25% 会员机构报告使用 GenAI（同比翻倍），并开始部署可自主完成任务的 AI agent。
- [Nasdaq 23/5 Trading Information Hub](https://www.nasdaq.com/23-5-trading) 官方 FAQ：
  - 生效日 2026-12-06；每周自周日 21:00 ET 开始、周五 20:00 ET 结束；每日 20:00–21:00 ET 为全行业 1 小时暂停窗口（处理与切换至下一交易日）。
  - Global Trading Session：21:00–09:30 ET 与 16:00–20:00 ET；US Trading Session：09:30–16:00 ET（开盘/收盘集合竞价不变，官方收盘价仍由收盘竞价决定）。
  - 交易日归属：21:00–00:00 ET 成交计入**次一自然日**交易日；00:00–20:00 ET 计入当日；结算按交易日。
  - **假日规则**：若假日落在周一至周四，假日当晚 21:00 ET 开市（例：周一假日，周一 21:00 至周二 20:00 交易）。
  - 参与交易所：Nasdaq、NYSE Arca、Cboe EDGX、MEMX、24X；NYSE 主市场未延长，但其上市股票可在参与平台隔夜交易。
  - 隔夜段仅支持限价单、设价格带与熔断，未成交订单不延续至盘前（媒体与交易所规则说明，须以券商适配为准）。

### 本系统对照（现场核实 2026-12-27）

- `src/agents/finance-history-coverage.ts`：`financeUsEquitySessionBounds` 仍为 09:30–16:00 ET（早收盘 13:00）；`isFinanceUsEquitySessionDate` 为「日期级」判定（工作日且非假日），不区分常规盘与 23/5 隔夜段。
- `src/agents/finance-cycle-schedule.ts`：仅 10:00 / 17:30 ET 两个槽位；`latestCompletedWeekdaySessionDate` 用 16:00 ET 截止；假日整天返回 false，跳过当天所有槽位。
- 全仓无 `23/5` 或 `overnight session` 语义（仅 `lcx-finance-mark-positions.ts` 注释提到 SIP 含 extended-hours prints）。
- **结论**：当前两槽位不会误在隔夜段下单，因此不是现行缺陷；但「21:00 ET = 次日 10:00 北京时间」确实落在用户白天，是「不停」的新定义，也是未来新风险（隔夜流动性薄、报价陈旧、假日当晚开市）。
- **闸门**：moomoo 是否支持 23/5 隔夜交易、报价与限价单适配尚未证实 ⇒ **先做时段显式化与诊断，不新增交易槽位**。

## 三、概念 2：评估层——防记忆污染、因子归因、种子方差

### 外部证据

- Mercer（2026-02~03，131 家资管，2026-05 发布）：约 95%（AIMA/Marex）用 GenAI，仅 6% 允许 AI 做最终投资决策；8% 报告可测收益改善 vs 69% 报告效率提升。
- [KTD-FIN (arXiv:2605.28359)](https://arxiv.org/abs/2605.28359) v3 2026-12-21：数据层四级脱敏（bright / stock-blind / date-blind / blinded）+ Barra 式收益拆解（市场/风格/选股）；十家前沿 LLM 在 CSI300 2024–2026 上，控制泄漏后累计收益主要由被动市场与风格暴露解释；匿名代码后 25/25 格拒绝交易 ⇒ 驱动行为的是「股票名字」而非数据。
- [Look-Ahead-Bench (arXiv:2601.13770)](https://arxiv.org/abs/2601.13770)：标准 LLM 在真实金融工作流中存在显著前视偏差（alpha 衰减度量），Point-in-Time 模型显著更优。
- Agentic Quant Trading 综述 ([arXiv:2608.31041](https://arxiv.org/abs/2608.31041))：系统集中在信号发现，完整贯通组合/执行/风控仍少见；Agent Market Arena 在共享已验证输入下发现 **agent 架构解释的绩效差异大于 LLM 底座**；77 项研究审计中 19 项满足最低闭环标准者，仅 1 项显式交易成本、1 项处理幸存者偏差、无一项达 R3 可复现。
- "LLM Trading Agents Earn Beta, Not Alpha" (arXiv:2611.19530)：同模型换随机种子平均相差 5.2 个百分点，单次运行不可据此下结论。

### 本系统对照（现场核实）

- **已有**：`src/agents/finance-outcome-backfill.ts` 定义 `FINANCE_OUTCOME_BENCHMARK = "SPY"` 与 `excess_vs_benchmark` 结算；`strategy-rule-performance-latest.json` 与 receipt `researchLineage` 做规则归因；30% 回撤约束下 2017-03→2026-11 的 CAGR 竞赛并已判定双动量 top1×vol18%「非 edge」。
- **缺口（更窄、更准确）**：尚未见 ① 市场/风格/选股 Barra 式三层拆解；② 对 LLM 研究稿的代码/日期盲测对照；③ 多种子方差。paper 真跑数据为未来日期、天然无记忆污染，是最好的前瞻性对照场。
- **切入**：先把已结算回执按市场/风格/残差拆解并量化，再加能力；先量化，不加 agent。

## 四、概念 3：代理治理——边界、审批、暂停、不可信输入

### 外部证据

- FINRA 2027 报告 AI agent 有效实践：定义代理边界（例如拒绝访问交易/支付/账户修改系统）、设置审批规则、**出现异常行为时的暂停程序**、对照已核验材料做幻觉测试。
- ESRB（2026-10）：仅约 5% 资管给 AI 自主/半自主权；「对齐偏差」与共享数据导致的相关性被列为市场稳定风险。
- Two Sigma 公开工程做法（2026）：每人 agent 独立身份 + trace-ID 贯穿以保证可重放；禁用原生 web search/fetch，改用 VPC 内带来源检索索引，用约 24h 新鲜度换掉外泄与提示注入面。
- "Guarantee gap" / Agent Risk Standard（Microsoft Research / Columbia / DeepMind，2026-04）：托管、抵押、分层清算，把概率可靠性转为确定性财务追索。

### 本系统对照（现场核实，修正上轮表述）

- **已有**：`src/agents/finance-execution-safety.ts` 的 `FINANCE_EXECUTION_HALT_FILE = "execution-halt.json"` 操作员 kill switch（停新风险、不阻断出场/平仓；读失败按 `unreadable` 阻断，`fail-closed`）；`authorized_drawdown_halt`、`daily_loss_halt`；`executionAuthority`、`allGatesPassed`、`LCX_FINANCE_LIVE_EXECUTION` 启动固化；receipt `researchLineage`。
- **修正**：上轮说「当前没有独立暂停程序」不准确——操作员停机开关已存在。真正待核实的是：该 halt 是否仅覆盖下单，而研究/思考链的付费调用仍继续（若是，则构成「暂停范围」缺口，需先实测再定）。
- **输入边界**：外部新闻/基本面文本进入 LLM 上下文是提示注入面；系统是否将其显式标记为不可信数据而非指令，待查。

## 五、2027 行业坐标（供定位，非行动清单）

- 方向是「受治理的自治」：自主权分层（autonomy tiers）、按权限比例配置控制，而非逐笔人工审批（HK SFC、FINRA、ESRB）；仅 22% 资管有信心通过 AI 治理审计。
- 券商侧先动：Robinhood 专用 Agentic 账户（与主账户隔离，150k+ 账户）与 MCP 端点；BofA 预计 2027 零售/加密先放开自主权，机构慢在集成。
- 对 personal 系统的映射：外部独立资金容器硬封顶最大损失，比进程内闸门更接近「确定性追索」。

## 六、本系统整改队列（按服务判据排序）

1. **23/5 时段显式化 + 交易日归属（诊断层；不设执行门）— 已落地 2026-12-27，执行门于 12-28 回退**：
   - 诊断层：`financeUsEquityMarketPhase`（`src/agents/finance-cycle-schedule.ts`）+ 相位测试，接入 `inspectFinanceSchedulerStatus` 与 `lcx-finance-resident-status.ts`；覆盖 20:00–21:00 维护窗、周日 21:00 开周、周五 20:00 闭周、周一~周四假日 21:00 开市、早收盘。
   - 诊断口径：`financeUsEquityPhaseOfClock` / `financeUsEquityTradeDateOfClock` 统一相位与 Nasdaq 21:00–00:00 ET 次日归属；`inspectFinanceSchedulerStatus` 与常驻状态输出 `marketSessionPhase` / `marketTradeDate` / `orderPhaseIssue` 作为**非门控诊断**（`orderPhaseIssue` 不拦截派发），槽位去重与 `fire()` 写入仍用 ET 日历日期 `clock.date`。
   - **执行门回退（2026-12-28）**：此前 `financeUsEquityNewRiskPhaseIssue` 被套到槽位、重试、意图、唤醒四处，造成两类真实不对齐：误挡 `finance_wake` 默认 `maintenance` 唤醒（周末最长延迟 49h），以及穷举 75072 点实测 8576 点迟到补跑窗口由 due 变 not-due（进程 10:00 ET 未运行、20:00 ET 后恢复会静默漏跑当天）。现已把该谓词收回到**仅诊断**（`orderPhaseIssue`），槽位/重试/意图/唤醒恢复原有星期、已核实假日、槽位时间守卫；`isFinanceCycleSlotDue`、`fire()` 与 `inspectFinanceSchedulerStatus` 槽位状态统一按 ET 日历日期 `clock.date` 去重（与 `finance-link-health.ts:581` 一致）。不新增 23/5 槽位。
   - 假日边界修正（2026-12-27，Nasdaq 官方 FAQ 原文复核）：周一~周四假日当晚 21:00 ET 开市意味着「**假日前一晚 21:00 ET 不开市**」（其交易日归属为假日），`financeUsEquityPhaseOfClock` 的 21:00 分支改为要求次一自然日为已核实交易日；20:00–21:00 暂停分支与 21:00 开市分支统一为同一 `opensTonight` 判据（周日开周前与假日开市前的暂停不再误报 `closed`）；补 2028-07-04（周二独立日）、2026-12-25（周五圣诞）、2027-01-18（周一 MLK）边界测试。
   - **moomoo 23/5 适配复核（2026-12-27/28）**：[券商适配汇总](https://stock.10jqka.com.cn/usstock/20261201/c682397869.shtml) 明确「老虎、富途（FUTU）证券（香港）、长桥尚未公告 12-06 是否接入交易所夜盘」；但 [每日经济新闻 12-05](http://baijiahao.baidu.com/s?id=1883723235841774665) 引富途创始人 11-19 业绩会称「过去几个季度，隔夜交易量占富途平台美股交易量接近一成至百分之十几」——即**富途客户端已有隔夜 ATS 交易能力，只是交易所 23/5 夜盘接入未公告**。本系统真正的闸门因此是 **OpenAPI / paper 模拟盘是否支持隔夜下单**（本地 `finance-moomoo-bridge.ts` 仅 `timeInForce: "gtc" | "day"` 保护单，无 session/overnight 字段），而非「富途完全没有隔夜」。OpenAPI / paper 隔夜能力未证实前不新增槽位；同步适配交易所夜盘的 IBKR / TradeStation 不在本系统车道内。
2. **评估层归因**：在已有 SPY 超额结算之上，按市场/风格/残差拆解已结算回执，并做盲测/多种子对照；先量化，不加 agent。
3. **暂停范围核实**：实测 `execution-halt.json` 是否同时止住研究/思考链付费调用；若只止下单，再决定是否扩大暂停范围。
4. **不可信输入边界**：核实新闻/基本面文本进入 LLM 上下文时的标注与隔离。

## 七、证据边界

- arXiv 文献多为预印本，数字为 directional；行业调研样本与口径各异；23/5 对 moomoo 的可交易性未核实；2027 预测为展望而非事实。
- 本文件与上述概念均为候选输入，**不构成判据进展**；「完成 = 一次真跑的业务结果」仍以用户原话「一个主体形式的系统，在我的电脑上，不停的帮我赚钱」为准。
