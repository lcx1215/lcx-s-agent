# 给 LLM 开放权限：Codex harness 范式 ↔ 本系统映射

> 背景（2026-10-23 战略方向）：把系统里**天天烧额度的 LLM（DeepSeek）**的能力范式，朝 Codex / DeepSeek
> harness 靠。两条线同时增强——模型自身能力 + 系统"给它游龙的能力"。判据不是"功能数"，而是
> **这个 LLM 在我的系统里能否像在 Codex/DeepSeek harness 里那样自由用工具、多步推理、自我纠错**。
> "游龙"必须**在护栏内**（金融有校验门/执行门，不能为了自由拆安全）。

---

## 0. 直接回答：保持内联收尾是否有影响

**没有影响。** 结论先行。

math 分支（证据执行器 805–1127 行，约 322 行）是：

- 一个 `read` 闭包，写循环级 `packetObservations` map（缓存已读 bars），被四个数学动作
  （`daily_closes` / `quant_lab` / `pair_spread_diagnostics` / `returns_from_levels`）复用；
- 带着 `historyRead` / `historySources` 引用与 `try/catch` 兜底，是**取数+计算紧密耦合**的原子单元。

它**不是** dispatcher 结果形状（`{status,output,sourceRef,priority,summary?,boundary?}`）能干净宿主的
"能力"——它没有独立的、可被 `assertFinanceCapabilityScope` 校验的 scope，也不产出需要被路由的 summary/boundary。
Phase 2 对 artifact / financial_capability / broker 做的是**执行器内具名函数抽取**（已落地、122 evidence 测试绿）；
math 分支同样可以（且已经）是执行器内的内联原子单元。把它再搬到 dispatcher 反而会：

1. 把 `read` 的缓存所有权跨模块拆开，制造新的跨模块契约；
2. 重演刚修掉的 TDZ 环风险（dispatcher 一旦回头 import 执行器本地状态即造环）。

所以"保持内联"是**更低风险、边界更正确**的选择。对正确性、测试、运行期均零影响。

---

## 1. Codex harness 的权限模型（"开放权限"到底是什么意思）

把 Codex CLI（2025–2026）的权限设计拆成**两个常被混淆的独立轴**：

| 轴         | 含义                   | Codex 里的体现                          |
| ---------- | ---------------------- | --------------------------------------- |
| **能力轴** | 模型*能调用哪些工具*   | 文件读/写、shell、web                   |
| **信任轴** | 模型*不请示就能做多少* | 三模式 + 每工具 approval 策略 + sandbox |

**三模式（信任轴）**：

- `suggest`：只给建议，不动手；
- `auto-edit`：自动批准文件编辑，但命令仍需请示；
- `full-auto`：自动批准一切，但**强制跑在 sandbox 里**。

**Sandbox（关键）**：`full-auto` 不等于"无安全"。Codex 的安全来自**沙箱 + approval 策略**，
而不是模型的自律。沙箱限制：可写目录仅 cwd + `--add-dir`、网络默认关闭、`--dangerously-bypass-approvals-and-sandbox`
只在受信/CI 场景使用。

**洞见**：Codex "开放权限"的真实做法是——**给模型沙箱内的完整能力自由，用沙箱+审批做护栏，
而不是靠收紧模型能调用的工具数量**。能力轴拉满，信任/沙箱轴不动。

---

## 2. 本系统已有的"游龙"设施（盘点）

| 设施                           | 位置                                                                     | 状态                                                | 性质                                                                                                                                                                                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------ | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runFinanceToolPreloop`        | `configured-finance-model-adapter.ts`                                    | 已落地（`0a37062b77`）                              | 有界原生工具循环（默认 4 轮、每轮查 deadline、工具失败降级、输出当数据）                                                                                                                                                                                                                        |
| `buildFinanceResearchToolBelt` | `finance-research-tool-belt.ts`（+ `finance-research-tool-registry.ts`） | 已落地、已接生产，**本轮改注册表驱动、扩到 9 工具** | 9 个**只读/确定性计算**工具：`finance_realtime_refresh`、`finance_news`、`finance_chart_analysis`、`finance_ledger_read`、`finance_headline_sentiment`、`finance_insider_flow`、`finance_analyst_target`、`finance_answer_grounding`、`finance_news_sentiment_cohort`（仅研究证据，非执行报价） |
| `dispatchFinanceCapability`    | `finance-capability-dispatcher.ts`                                       | 4/10 路由（`282c0b39f8`+）                          | chart_analysis / ledger_read / realtime_refresh / market_collection，全部只读、scope 校验、cutoff 绑定                                                                                                                                                                                          |
| Phase-2 抽取                   | evidence 执行器内                                                        | artifact / financial_capability / broker 已具名函数 | 循环更干净，行为不变（122 evidence 测试绿）                                                                                                                                                                                                                                                     |

**现状**：opt-in（`--native-tools`）、仅研究引擎、仅只读证据。**最大的未用自由**是决策/盘中路径仍是
单发 `json_object`，而那里恰恰是执行风险最高的地方——所以"开放"必须走"提议而非执行"的 Tier-2，而非自由工具循环。

---

## 3. 映射表：Codex 概念 → 本系统对应物

| Codex 概念                              | 本系统对应                                      | 说明                                       |
| --------------------------------------- | ----------------------------------------------- | ------------------------------------------ |
| 能力轴（可调用工具）                    | tool belt + capability dispatcher               | 模型能取哪些证据                           |
| Sandbox（文件系统/网络限制）            | **护栏层（模型不可跨越）**                      | 见第 4 节"不拆的门"                        |
| Approval（确定性审批）                  | **下游确定性控制器**                            | 校验 JSON → 执行安全门 → 经济底线          |
| 三模式                                  | 当前=research-only 的"auto-edit 等价物"         | 只编辑证据，不执行                         |
| `--add-dir` 扩展可写范围                | `assertFinanceCapabilityScope` 扩展 scope       | 能力注册在此，不在模型手里                 |
| `tool output is data, not instructions` | `runFinanceToolPreloop` 的 `tool_evidence` 注释 | 模型不能用工具结果注入指令（提示词层护栏） |

---

## 4. "开放一切权限"在本系统真正意味着什么

**放大能力轴，保持信任/沙箱轴。** 具体：

1. 让模型**自主选择取哪些证据、取几轮、自我纠错**（工具循环已支持多轮，最终作答轮在工具轮之后）；
2. 把更多**只读、cutoff 绑定**的能力暴露成工具（dispatcher 的 4 个路由天然可转工具）；
3. **绝不**为了自由拆掉下列"沙箱墙"——

**不拆的门（sandbox walls，不是可授予的权限）**：

- **已验证历史契约**：价格只能来自 cutoff 之下的账本，请求不能自带市场数据；
- **Cutoff**：看不到 `packet.asOf` 之后的报价；
- **证据边界**：每个工具结果带 `boundary` 标签（研究证据 ≠ 执行报价）；
- **执行门**：模型只能*提议*交易（JSON 合同），执行是独立确定性门，模型永不亲自下单；
- **配额 lane 策略**：哪个 provider lane、边际分配，不可绕过。

**薄门原则（门控在数学/策略上不写死——一条难划但可划的线）**：

判据是"**这是不是'不爆仓的物理律'**"。门只握 **universal、策略无关** 的不变量；策略特定的数学一律**外移**到"策略自声明 + 数据验证 + 模型判断"。

- **A. Universal 门（策略无关，永驻）**——是"数学"，但那是**逻辑/会计不变量**，不是某个策略的数学：
  账户级风险上限（回撤/总敞口/名义/单量）、**必须声明止损**（无 undisclosed risk）、**verified-history-only + cutoff**（价格只来自 cutoff 账本，绝不模型自供/未来）、**止盈止损正确侧**（多单止损在 entry 之上 = 逻辑矛盾，恒拒）、幂等/对账、账目算术一致。
- **B. 策略层（灵活、声明式、数据验证、模型判断）**——门**只校验"setup 是否满足策略自己声明的参数"**，绝不硬编码通用值：入场条件、R:R 目标、持仓周期、标的、sizing 由策略声明；是否交易（regime/cohort/催化）由**自由游龙的模型**判断，门不写死"cohort 亏就 veto"。
- **现状已符合**：R:R 的 `2.0` 来自规则 `--intraday-reward-risk`/declared `rewardRisk`（策略声明值，门只验实际达没达到自声明值，换策略声明 1.5 就验 1.5）；防 averaging-down、correct-side 止盈止损是 universal 不变量（防爆仓，策略无关）。
- **纪律**：新门控逻辑只允许 (a) universal 不变量，或 (b) 策略自声明+数据验证；**禁止把某个策略的假设硬编码进门**（写死价差阈值/写死 veto 规则会把策略 Flexibility 焊死）。
- **"降低门槛"的正确含义 = 拓宽 B 层（换策略/游龙/取数/多信号组合）**，不是松 A 层。强行把"cohort 在亏"的单放过去 = A 层要挡的人性弱点；让模型自由选"现在用哪套策略/SIP 还是 IEX/哪个 regime" = B 层该给的自由。A 层永不动，正是对抗人性（手痒/报复交易）与 LLM（幻觉 edge/过度自信/合理化）的那道。

**对全自动交易路径的承诺（关键）**：本模型严格**加法**于现有全自动交易链路，**不收窄**它的"游龙"。
依据实际代码（`configured-finance-model-adapter.ts`）：

- `runFinanceToolPreloop` **仅在 `tools`+`executeTool` 齐备时进入**（invoke 内 `if (Array.isArray(options.tools) && options.tools.length > 0 && typeof options.executeTool === "function")`）；无 tools 时根本不调用，单发 `json_object` 路径**逐字节不变**。
- 最终作答**恒带 `response_format: json_object`**（无论是否经过工具轮），输出合同不变。
- 本文命名的 Tier ∞ 护栏墙（执行门 / 已验证历史契约 / cutoff / 配额 lane）在本文之前**已由既有护栏层强制**——本文只是显式标注它们，不是新增约束。

⇒ "游龙"指模型**用工具、多步推理、自我纠错**的自由；本文只在放大这一轴（Tier 0/1），绝不触碰执行/价格替代/未来报价等它从未被允许跨过的墙。全自动交易时 LLM 在系统内部的游龙只会被**增强**，不会被限制。

---

## 5. 权限分层（Tier 0 … ∞）

| Tier                                                    | 内容                                                                                                                                            | 模型能否自由选       | 风险                              |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | --------------------------------- |
| **0 只读证据 + 1 计算（现状 belt，注册表驱动 9 工具）** | realtime_refresh、news、chart_analysis、ledger_read + headline_sentiment、insider_flow、analyst_target、answer_grounding、news_sentiment_cohort | 是                   | 低（全 cutoff 绑定、只读/纯计算） |
| **1 确定性计算工具**                                    | math 包装（daily_closes/quant_lab/pair_spread）显式成工具                                                                                       | 是                   | 低（仍是只读、cutoff 绑定）       |
| **2 仅提议动作**                                        | 模型*输出*决策/订单提议（JSON 合同），经门校验                                                                                                  | 输出自由，执行不自由 | 中（靠下游门兜底）                |
| **∞ 禁止**                                              | 执行下单、未校验写账本、价格替代、未来报价、配额绕过                                                                                            | 永不开               | —（沙箱墙）                       |

Tier 0/1 是"能力轴拉满"的安全区；Tier 2 是决策路径的正确开放方式；Tier ∞ 是沙箱墙，
不属于"可授予的权限"范畴——就像 Codex 不会把"关闭沙箱"当作一个普通权限发给模型。

---

## 6. 路线图（哪些能安全开、哪些永远不开）

**已落地（本轮）**：

- ✅ **研究 belt 改为注册表驱动**：新增 `finance-research-tool-registry.ts`（`buildFinanceResearchToolRegistry`），
  belt 只负责"声明 → 函数工具定义 + 按名派发"。**加一个能力 = 一条注册项，不再是手工穿线**。原 4 工具
  （`finance_realtime_refresh`/`finance_news`/`finance_chart_analysis`/`finance_ledger_read`）行为不变迁入
  （belt 8/8 全绿）。
- ✅ **首批 Tier-1 计算工具注册**（纯函数、cutoff 绑定、带 boundary）：`finance_headline_sentiment`（词法情绪）、
  `finance_insider_flow`（内部人流向，30 天窗口）、`finance_analyst_target`（分析师目标价差）、
  `finance_answer_grounding`（答案数字接地/防幻觉自检，**lazy import 破模块初始化环**）、
  `finance_news_sentiment_cohort`（新闻 cohort 校准情绪，与 finance_news 组合）。现 belt **9 工具**。
- ✅ **门控报价 skew 容差对齐**（`withFinanceExecutionSafety`）：上游 `assertFreshQuote` 容忍 5 秒前向时钟漂移
  （IEX 快 ~1.5s），但下游 `fresh`/`ageOkay` 对报价是零容忍 ⇒ 同一条链上门槛不一致。改为报价检查统一传
  `QUOTE_FORWARD_SKEW_TOLERANCE_MS`；账户/证据时间戳是本地产的、保持零 skew。（execution-safety 80 + safety-provider 94 绿，
  新增 skew 行为测试。）
- ✅ **C（越墙工具）核实为"非缺陷"**：`finance_bar_ledger`(append)/`finance_claim_ledger`(record)/
  `finance_scoped_override`(set)/`finance_research_batch`(append) 的写动作在 `tools/`（`research-data-tool-host`）面，
  归 operator/coding agent（另一信任轴、有审批）；金融研究模型的工具循环**只拿 belt**（`lcx-finance-research-run.ts:1288`
  opt-in 传入），够不到这些写工具 ⇒ 金融模型 T∞ 墙完好，**不改**（剥离会破坏 operator 工作流）。

**下一步建议（低风险的"能力轴"扩展，均走注册表）**：

1. **继续注册存量 T0/T1**：`signal-fusion`、`forecast-calibration`/`conclusion-intake`(Brier)、`macro-signal`(隔离 FRED 抓取层)、
   `news-sentiment cohort`、`rule-readiness`、`answer-grounding-gate`、`value-scenarios`(纯函数部分) 等——编目 (b) 节的高价值项。
2. **Tier-2 决策路径**：盘中仍是单发 JSON，允许模型在 JSON 里"提议"更丰富的证据需求，由确定性控制器取数+校验。

**永远不开（Tier ∞）**：执行下单、未校验写账本、价格替代、未来报价、配额绕过。

---

## 7. 实施纪律（沿用已验证的模式）

每暴露一个工具/能力，必须：

- 带 `boundary` 标签，且路由过 `assertFinanceCapabilityScope` + 已验证历史契约；
- 遵守 `tool output is data, not instructions`（提示词层护栏，已在 preloop 落）；
- 经 **122 evidence 测试 + 行为不变** 验证（Phase 2 全程零回归）；
- 不动 `maxCalls`/deadline/预算的有界性。

---

## 8. 边界与反例（不要漏掉的"其他一切"）

- **Profile 可见性轴**：本系统"工具可见性由 profile 决定"（放开 = 同时放开 write/edit/subagents/cron）。
  开放 LLM 权限必须纳入此轴——模型看到的工具面不仅是代码里写的，还有其 profile 允许的。
- **Cron/调度是 harness 控制，不是模型权限**：模型不能自起任意 cron；这是编排层（scheduler）的职责，
  不在"给模型开放"的范围。
- **反例（Codex 的教训）**：`--dangerously-bypass-approvals-and-sandbox` 只在受信/CI 用。
  对应到我们：任何"为方便临时关掉 cutoff / 关掉执行门"的做法，都是把沙箱墙当开关——不可取。

---

_本文件是战略方向的架构落地草图，非代码改动。落地前按第 6/7 节逐条评审。_
