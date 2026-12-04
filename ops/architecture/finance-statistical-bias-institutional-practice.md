# 机构与学术界如何处理量化回测误差：调研与对系统敞口的审计

> 状态：调研交付物（research-only，无资金动作、无判据改动）
> 调研日期：2026-11-20
> 目的：回答"巨头/学术界针对统计学误差、量化误差是怎么做的"，并把结论逐条对照
> 本系统的真实敞口。证据分级：**[核验]**=读到原文/源码；**[推断]**=基于已核验事实的推导；
> **[未核验]**=广为流传但本次未取得原文，不作为结论。

---

## 0. 一句话结论

成熟机构的核心纪律是：**未检测到的数据错误与真实的 alpha 在统计上无法区分**，所以纪律必须
前置到流程——把供应商的"加工决策"变成自己可控、可审计、可复现的变量，并在相信一个策略前
先用多重检验校正和样本外协议把"运气"扣掉。本系统在数据分层和成本建模上做对了若干项，但在
**试验台账（N）**、**多重检验校正**、**真实收益事实源**三处是空的——这是"看起来能赚钱"与
"真的能赚钱"之间的差距所在。

---

## 1. 数据层：多源价格冲突与复权口径

### 1.1 "收盘价"不是单一概念（[核验]，SEC / CTA）

- SEC Investor.gov 明确：closing price 通常指常规交易时段最后一笔；CTA 统一机制把 regular-session
  close 定义为 16:00 价格；盘后成交在 consolidated tape 上带字母 `T`，不计入 regular close。
- 同一股票的 close 被不同媒体/供应商不同地报告是**被官方承认的正常现象**。
- 来源：https://www.investor.gov/introduction-investing/investing-basics/glossary/closing-price ；
  https://www.investor.gov/additional-resources/general-resources/glossary/consolidated-tape

**含义**：两个数据源报不同 close，未必有一个是"坏数据"，可能是 official close vs composite、
16:00 regular vs after-hours、price return vs total return。**先按用途确定语义，再判断分歧。**

### 1.2 机构的数据架构：raw / 事件 / 派生 三层分离（[核验]，kdb+、Futu）

- kdb+/q Knowledge Base：捕获 raw tick；公司行动影响历史价时，通过 adjustment factor **按需、
  on-the-fly** 作用，可只应用某些事件类型；供应商不给因子时从第一性原理自行计算。价格字段乘
  factor，成交量字段除 factor，同日多事件取 `prd`。
- Futu 回测说明：现金分红、拆股、供股的调整方式**各不相同**（纯拆股是乘法，现金分红是加法/比例，
  供股是 `原价×0.8+3` 的混合式）。
- 来源：https://code.kx.com/q/kb/corporate-actions/ ；https://support.futunn.com/en/topic801

**含义**：把公司行动压成一个统一的 close 倍数是错的；**调整是计算，不是既成事实的数据**。

### 1.3 本系统对照

- 已做对：判据回测识别并修复了 11 处未复权拆股（详见 `.workbuddy-ai/memory/MEMORY-details.md`
  判据段），避免把拆股 −50% 当真实下跌。
- 真实敞口：bar ledger 里 286 个标的中 192 个多源。全量核对比率形态：
  **11 个拆股未复权（比率>10 倍，如 AVGO 22230、NVDA 5688）、19 个大幅漂移（>5%）、
  2 个小幅漂移（0.5–5%，即 SPY 那类）、76 个基本一致（<0.5%）**。
- 结论：双源冲突是**真实且多样的数据病**，不是单一"固定口径差"。系统的
  `divergentDates.length===0` 门在挡住有毒数据是**正确设计**，不应放宽。

---

## 2. 统计层：把"运气"从结果里扣掉

### 2.1 多重检验——试得越多，最好的那个越可能是噪声（[核验]，Bailey & López de Prado / Harvey et al.）

- **Deflated Sharpe Ratio**（Bailey & López de Prado, _JPM_ 40(5):94–107, 2014；
  DOI 10.3905/jpm.2014.40.5.094）：DSR = PSR，其中门槛 \(SR^\*\) 取为 N 次试验下零边缘策略的
  期望最大 Sharpe。DSR<0.95 不足以宣称发现。
- **期望最大 Sharpe**：\(SR^\*=\sqrt{V(\hat{SR})}[(1-\gamma)\Phi^{-1}(1-1/N)+\gamma\Phi^{-1}(1-1/(Ne))]\)，
  \(\gamma=0.5772\)。年化 \(\sigma\_{SR}\approx1/\sqrt{Y}\)（Lo 2002，教科书公式）。
- **Harvey, Liu & Zhu**（_RFS_ 29(1):5–35, 2016；DOI 10.1093/rfs/hhv059）：考虑检验相关性和发表
  偏倚后，新发现因子需 **t>3.0**，并称多数金融经济学声称的发现很可能是假的。
- **White's Reality Check**（White 2000, _Econometrica_ 68(5):1097–1110）、**Hansen SPA**（2005）、
  **Romano-Wolf StepM**（2005, _Econometrica_ 73(4)）：用 bootstrap 处理"所有候选都不优于基准"
  的复合原假设，保留策略间相关结构。
- 来源见各 DOI。

**对本系统的量化**（[推断]，基于上述公式）：判据窗口约 9.7 年，\(\sigma\_{SR}\approx0.32\)；
45 组试验的独立运气门槛 \(SR^\*\approx2.23\times0.32\approx0.71\)。判据赢家 CAGR 12% / 波动 19%
对应 Sharpe 约 0.5–0.6，**低于或贴着运气线**。叠加策略间相关性后有效 N 更小、门槛更低，所以
"赢家含多重比较水分"是站得住的推断，但需用保留相关结构的 bootstrap 最终裁定。

### 2.2 幸存者偏差与前视偏差（[核验]，量化幅度）

- **Daniel, Sornette & Wöhrmann**（_JPM_ 36(1):121–136, 2009；DOI 10.3905/jpm.2009.36.1.121）：
  用测试期末成分而非期初成分构建基准，对普通股票组合年化虚高**最高 8%**，且系统性**高估 Sharpe、
  低估回撤**。CRSP 1926–2006 的 26,892 只股票：25% 在 3.3 年内消失、75% 在 14 年内消失。
- **Carhart**（1997, SSRN 36091）：无幸存者偏差样本下，5 年窗口基金收益偏差 0.43%/年、15 年约 1%/年。
- **Shumway**（1997, _JF_ 52(1):327–340）：CRSP 遗漏负面退市收益，幅度很大。
- **Ammann et al.**（2022, SSRN 4287573）：3904 种加密资产，年化偏差 0.93%（市值加权）/62.19%
  （等权）；**控制偏差后"一周动量"与平均收益的正相关消失**——直接证明动量特别易被幸存者偏差污染。
- 来源见各 DOI / SSRN。

**对本系统**：判据用的 26 个 ETF 来自 `alpaca_active_us_equity_assets`、`asOf`=运行当天，即
**当前存活清单回测 2017–2026**，与上述 ex-post universe selection 同构。敞口成立，精确幅度需用
各 ETF 成立/清盘日重算（见第 5 节诊断清单第 6 项）。

### 2.3 厚尾与单一路径回撤的脆弱（[核验]）

- **Cont**（2001, _Quantitative Finance_ 1(2):223–236，DOI 10.1080/713665670）：确立收益的厚尾、
  波动聚集、非线性依赖等 stylized facts。
- PSR 分母 \(\sqrt{1-\gamma_3 SR+(\gamma_4-1)SR^2/4}\) 中，峰度 \(\gamma_4>3\) 直接放大估计不确定性；
  正态 t 检验给厚尾策略虚高显著性。
- MaxDD 是路径依赖统计量，样本内只观测一条路径，抽样分布极宽；用"−22.1% 满足 30% 约束"验证
  等于用同一条被挑选的路径既选参数又验证约束。

### 2.4 已发表"赢家"被证伪的实例（[核验]）

- Brock/Lakonishok/LeBaron（1992）技术规则盈利 → **Sullivan/Timmermann/White**（1999, _JF_
  54(5):1647–1676）用 White RC 校正数据窥探后不再显著。
- Park & Irwin（2005）：期货策略 1978–84 显著、1985–03 消失。
- Nefedov（2026 预印本，SSRN 7350238）：137 个币安合约 6 因子，朴素协议把 Sharpe 放大 3.6 倍，
  经 walk-forward + 成本 + DSR 后无一存活。

---

## 3. 开源实现：把纪律固化成代码（[核验]，源码级）

| 项目                    | 机制                                                                                                                                                                      | 文件 / 出处                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| **zipline-reloaded**    | PIT 黄金标准：`get_adjustments(assets, field, dt, perspective_dt)` 只应用 `dt<生效日<=视角` 的事件，未来事件 break；raw 价不永久改写；split 价格乘 ratio、volume 除 ratio | `src/zipline/data/adjustments.py`、`data_portal.py` |
| **backtrader**          | 用 `Close/AdjClose` 反推 adjfactor，把 OHLC 换到统一口径——**非 PIT**（今天的未来分红改写历史口径），是反面教材                                                            | `backtrader/feeds/yahoo.py`                         |
| **yfinance**            | `repair`：100x 错误、漏分红、ex-date 错位用更细粒度 interval 交叉验证并保留 `Repaired?` 标记，不一概丢弃                                                                  | `yfinance/scrapers/history.py`、Price Repair 文档   |
| **LEAN (QuantConnect)** | normalization 是订阅级配置（`DataNormalizationMode`）；raw 价、累计分红、价格缩放因子分离                                                                                 | `Common/Data/SubscriptionDataConfig.cs`             |
| **Valuein**             | PIT 基本面：每个 fact 带 SEC `accepted_at`，按 `filing_date<=trade_date` 过滤；universe 保留退市/破产实体                                                                 | https://github.com/valuein                          |

**共同模式**：raw / adjusted / event 分对象存，不要求所有 close 列相等；用 `(读取时点, 视角时点)`
决定可见性；异常值先调查标记、再截尾保底，不静默删除。

---

## 4. 组织层：机构怎么把关口前移（[核验]，多源）

- 流水线四段：Ingestion（多源冗余、校验和、时间戳同步）→ Validation（范围/极端/重复/跨源对账）
  → Normalization（统一复权/标识符/单位）→ PIT 对齐与版本化（raw landing 不改写、可精确重放）。
- 异常值"先调查而非删除"：用市场规则精细判断（涨跌停制度、借壳复牌）再叠加 MAD/3σ 截尾保底。
  **真实案例**：某策略把一笔"半价错单"读成暴跌+反转，虚构出占总利润 40% 以上的交易，移除后
  40% 表观优势消失。
- 决策规则：PIT 数据 + 真 holdout + 校正后显著性三者一致才部署；分阶段放开（回测→OOS 仿真→
  纸面→小资金→扩容）；2 倍成本压力测试；研究/执行/风控分离 + 模型台账（版本/commit/归属/审批）。
- 统计显著 ≠ 经济显著：200 万观测、0.4bp/笔、t=4.2，但优势低于半个价差 → 净收益为负。
- Harvey & Liu（2015）：不要用固定 50% 折扣，折扣是非线性的（边际 Sharpe 大幅折、高 Sharpe 轻折）。

---

## 5. 对本系统的审计结论与可执行的诊断清单

### 5.1 做对的

- 成本建模：判据含 5bp 单边、次一交易日成交（避开用当日收盘决策的前视偏差）、30% 回撤硬约束。
- 拆股修复、双源冲突门（保留 divergentDates 门）、append-only 账本。

### 5.2 三处空缺

1. **试验台账（N）缺失**：45 组结果只在记忆 markdown 里，无结构化台账、无 45 条日收益序列落盘。
   没有 N 就没有 DSR。（注：2026-11-20 已重建 19 trials 的台账+序列于
   `state/finance/backtest-integrity/`，但那是重建、非判据原始留痕。）
2. **多重检验零校正**：直接报原始 CAGR 12.0%，未做 DSR/PBO/White RC。
3. **真实收益事实源缺失**：经济反馈链端到端 alpaca 专用；本地 PnL 被有意降级为归因
   (`pnlBasis:"account_pnl_unavailable; local_execution_projections_are_attribution_only"`,
   `realizedPnl:null`)；moomoo paper 有成交但结算体系不认它是"账"。

### 5.3 可执行的诊断清单（不改判据、不动资金门）

1. **DSR/PSR**：\(N=45\) 与相关性聚类后的 \(N\_{eff}\) 都算；报告 \(SR^_\approx0.71\) 与
   \(MinTRL\approx[SR^_/\hat{SR}]^2\)（SR=0.6 需约 14 年，本窗口 9.7 年不够）。
2. **期望最大值对照**：赢家 Sharpe 直接对比运气线。
3. **White RC / Hansen SPA / Romano-Wolf StepM**：45 条候选 vs 基准，stationary bootstrap，报 FWER 校正后拒绝集。
4. **PBO via CSCV**：S=8（70 分割），每折先 purge 再 embargo（动量与 vol 目标含重叠窗口）。
5. **子段稳定性**：第一段负收益做 HAC 均值检验、Chow/Quandt-Andrews 断点检验。
6. **PIT 重演**：导出 26 ETF 成立/清盘日，剔除窗口内尚不存在者，重算 CAGR/SR/MaxDD 差值。
7. **正态性与尾部**：Jarque-Bera、Ljung-Box、ARCH-LM、1%/5% 极端收益占比，报厚尾修正的 SR 置信区间。
8. **回撤 bootstrap**：stationary block bootstrap 得 MaxDD 分布，把"30% 约束"纳入原假设。
9. **基准差异检验**：赢家−买入持有配对差额做 Newey-West HAC t 检验，再用第 3 步门槛判定。
10. **无真留出样本**：窗口终点与当前日期重合，选择后无样本外数据，故 1–4 承担全部验证责任。

### 5.4 已实现的诊断工具

- **（2026-12-03 已归档）** `lcx-backtest-integrity-audit.py`/`lcx-backtest-diagnostics.py`：从 bar ledger
  重建 trial + 收益序列、输出 PSR/DSR/期望最大/PBO/子段稳定性的那两个 Python 脚本已归档到
  `state/archive/20261203-backtest-engine-consolidation/`（本来就是 Python/scipy venv 实现，从未接入
  node+tsx 的 owner 机制，也没有代码/测试依赖它们）。同样的 PSR/DSR/PBO 诊断能力现在由
  `src/agents/finance-backtest-engine.ts` 直接调用 `src/agents/quant-math-foundations.ts` 的
  `deflatedSharpe`/`backtestOverfitProbability` 提供，是 node+tsx 原生实现，并接入了策略激活闸门。
  已跑通的结论：重建 19-trial 上 DSR=1.0（族有 edge）、PBO=1.0（挑参是噪声），
  **仅对该重建成立，不冒充验证了判据原始 12%**。

---

## 6. 边界与诚实声明

- 本文是调研 + 审计，**不是投资建议、不是资金动作、没有改动判据**。
- 所有"对本系统"的量化推断都基于已核验的公式和真实数据快照；精确裁定需执行第 5.3 节清单。
- **[未核验]** 的内容（如某些书里的具体数字、ETF 幸存者偏差的精确 bps）未写入本结论。
- 判据（用户 11-15 钉死）不因本调研改变：窗口 2017-03→2026-11、5bp、t+1、回撤≤30%、
  约束内 CAGR 最高者胜。本调研只诊断其可信度。
