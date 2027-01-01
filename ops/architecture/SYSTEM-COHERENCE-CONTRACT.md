# System Coherence Contract — 遇到"不一致"先判有意，再判错误

> 给后来的 agent（人和模型都算）。这份文件不是背景知识，是**动手前的闸门**。
> 本系统是多 venue、多 lane、长驻进程并存的系统；同一个信号在 A 层是故障、在 B 层是有意设计，
> 是常态而不是例外。过去几个月最昂贵的错误不是"没查"，而是**查到一半就认定是 bug 并动手改**。

## 0. 一句话闸门

看到任何"矛盾 / 看起来错 / 数字为 0 / 日志报错"，**第一件事不是修，是问**：

> **"这个现象是有意设计，还是真的错误？依据是什么——现场测量，还是我脑子里最省力的解释？"**

回答不出依据之前，**禁止改代码**。冻结工作区，只记录断点。

## 1. 为什么需要这份文件（真实翻车案例，2026-12-08）

一天之内，同一个 agent 在这些"看起来错"的信号上反复翻车：

| 信号                                             | 第一反应（错）           | 核实后的真相                                                              |
| ------------------------------------------------ | ------------------------ | ------------------------------------------------------------------------- |
| 公开账本 `data.json` 线上 404                    | 部署漏了                 | `build.sh` 故意 `rm -f dist/public/data.json`，防止旧快照被当成实时       |
| 页面顶栏显示"最近周期失败"                       | 周期真挂了               | 静态 HTML 占位符，JS 加载后按 `lastRun.ok` 覆盖成"系统正常"；curl 不跑 JS |
| `ok:false` + `failurePolicy:unknown`             | 周期失败                 | 12-04 成功下 28 笔那次也是 `ok:false`+`unknown`，是非阻断常态             |
| 盘中账本 39 天零写入                             | "无信号不写账本"搪塞过去 | 真根因：bar 源指向退役的 Alpaca（401），**这个才是真 bug**                |
| 假日历探针返回 `blocked_invalid_market_calendar` | 时段闸门坏了（3 次！）   | 探针自己拼的日历缺字段 / 观测时间与 now 错配，闸门是对的                  |
| retired exit 用 Alpaca schema 解析 moomoo policy | throw 会冒泡阻断主 tick  | 外层有大 try 兜住，只写 stderr，**不阻断**；严重性降级                    |

最后一行的教训最贵：**我差点因为误判严重性，在开盘前 10 分钟去改核心执行链路。**
"发现一个可疑点→立刻改"不是勤奋，是用零件替换目的地（见用户级记忆第 0.7 条）。

## 2. 判别流程（按顺序，不许跳步）

### Step 1 — 确认信号是"当前现场"还是"旧读数 / 静态壳 / 假探针"

- 冲突信号（两个来源打架）→ **同一时刻各重读一次**，放在同一条命令里，不看缓存。
- 前端页面 → 用真实浏览器跑 JS，不读 curl 的静态 HTML。
- 探针 → 探针输入必须是**真实组件产出的真实结构**（真实日历解析器、真实规则 contract）。
  用自己拼的"最小合法值"喂进去，测的是探针自己，不是系统。
- 常驻进程状态 → 看身份文件 `gitHash`/`sha256` + `launchctl print` 的 pid，别信 git log / 旧 pid。

### Step 2 — 找"有意设计"的证据

在判定为 bug 之前，逐条查：

1. **代码注释 / 文档**有没有解释这个现象（`build.sh` 的 `rm`、`degradedRegularSession` 的注释）。
2. **成功先例**：历史上系统正常运行时，这个信号是不是也这样？（`ok:false` 案例）
3. **契约 / 门禁**：有没有测试或 schema 明确要求这个行为？
4. **边界声明**：项目是否明确声明"不做 X"？（MNR 不是交易系统、CAL 不管认证）

有任一证据支持"有意"，**停止修改**，改为记录"这是有意设计，依据是 X"。

### Step 3 — 只有这些才算"真错误"

- 现场测量证明功能产出为 0，且**不是**"无事可做"的正常态（盘中账本 39 天 + bar 源 401 = 真错）。
- 数据链端到端中断：源头 → 转换 → 落库 → 读取，有一段指向已退役 / 401 / 不存在的服务。
- 声明与实现不符（`adjusted: true` 但存未复权价）。
- 门禁被绕过、伪造闭合、静默吞失败。

**注意**："日志里有 error" ≠ 真错误。要看它是否被外层 try 兜住、是否阻断主路径、
是否只是 retired 支线的预期失败。

### Step 4 — 修复的边界

- 真错误才修；修完必须有**真跑证据**（不是 lint/tsgo/测试全绿）。
- 修复不能引入新的"全系统不一致"：改一处 venue / schema / 数据源，
  **全仓搜同类硬编码**（这次修 bar 源时顺带找出 retired exit 的 Alpaca schema、controller、venue 标签共 4 处）。
- 开盘 / 关键实跑前，非阻塞隐患一律记录待修，不动核心链路。

## 3. 全系统一致性检查清单（改任何 venue / 数据源 / schema 前过一遍）

系统当前唯一钱路 = `moomoo:live`（真实账户号不入库，运行时从本机凭据读取），验证道 = `moomoo:paper`（模拟账户）。
Alpaca 已于 2026-11-16 由 owner 决定退役——**任何仍指向 Alpaca 的运行时路径都应视为可疑**，
但先确认它是"只读历史数据兼容层"还是"活跃执行/取数路径"，不要一刀切删除。

| 层                  | 应该指向                                                                                                                                                                                                                              | 常见残留错误                                                                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 执行 controller     | 按 venue 分流：`createFinanceMoomooCycleController` / `createFinanceAlpacaCycleController`                                                                                                                                            | retired exit 硬编码 Alpaca                                                                                                                                                         |
| 执行报价            | moomoo `bridge.getQuote`                                                                                                                                                                                                              | Alpaca quote feed 401                                                                                                                                                              |
| 盘中 bar            | 现役为 `syncIntradayBarsWithFallback`（Alpaca **只读市场数据** → Twelve Data → `syncMoomooIntradayBars`，由 scheduler 注入；凭据在 `finance-credential-env` 中声明并现场核实存在）；`syncMoomooIntradayBars` 单独用于 moomoo 专属路径 | 误把现役复合 fallback 当"默认 Alpaca 401"修掉；Alpaca 认证/请求故障有意 fatal（不静默降级），仅 `AlpacaIntradayTransportError` / `AlpacaIntradayBarsUnavailableError` 才切换下一源 |
| 结果记账 venue 标签 | 实际产生结果的 venue                                                                                                                                                                                                                  | 一律写 `alpaca:paper` 污染学习账本                                                                                                                                                 |
| policy schema       | `lcx_moomoo_cycle_policy_v1` / `lcx_alpaca_cycle_policy_v1` 按 venue                                                                                                                                                                  | 用 Alpaca schema 解析 moomoo policy                                                                                                                                                |
| 账户 ID             | 按 venue 各自的 accountId                                                                                                                                                                                                             | 用 A venue 的 id 去读 B venue 的持仓                                                                                                                                               |

改一处时，**用 Grep 搜全部同类字面量**，逐个确认归属，不要只改眼前这一处。

## 4. 关键入口（这些文件开头会引用本文件）

- `scripts/operator/lcx-finance-scheduler.ts` — 常驻调度、盘中 monitor、retired exit
- `scripts/operator/lcx-finance-daily-cycle.ts` — day/night cycle、执行授权
- `src/agents/finance-intraday-monitor.ts` — 盘中信号与决策
- `src/agents/finance-moomoo-intraday.ts` — moomoo bar 源
- `apps/web/lcx-trading-console/server/` — 公开账本投影

## 5. 判据提醒（不要被本文件带偏）

本文件是**防误改**的闸门，不是"解释一切现象"的许可证。
"可能是有意设计"不能用来搪塞**产出为 0** 的事实（用户级记忆第 0 准则）：
如果系统连续多日没有真实业务结果，即使每个单独信号都能解释成"有意"，
整体仍然是失败态——这时要查的是**闭环有没有跑通**，而不是继续给每个断点找解释。
