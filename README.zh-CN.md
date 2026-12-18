# LCX Agent

[English](README.md) · [简体中文](README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![macOS](https://img.shields.io/badge/platform-macOS-lightgrey.svg)
![TypeScript](https://img.shields.io/badge/built%20with-TypeScript-blue.svg)
![Resident agent](https://img.shields.io/badge/runtime-resident%20process-green.svg)
[![Live ledger](https://img.shields.io/badge/Live%20ledger-public%20read--only-brightgreen.svg)](https://37n90lk8w51noqtuzzo.traesite.cn)

> 就像交易员需要一张信得过的交易台，AI agent 也需要一个能自己核验的系统。这一套每天在你自己的机器上运行——并且公开收据，包括它什么都没做出的那些天。

**LCX Agent 不是套在行情 API 上的薄壳，而是一个本地运行的完整投研系统。** 一台机器、一次安装：多源数据、每天自动跑的研究、庞大的策略方法库、真实的风控和成交、可审计的收据、能亲眼看的公开账本——一个小量化团队该有的内部能力，全在这里。

**[看实时公开账本](https://37n90lk8w51noqtuzzo.traesite.cn)** · [快速开始](#快速开始) · [带上你自己的 agent](#带上你自己的-agent)

## 引擎内部

这不是套在行情 API 上的一层薄壳，而是一整套多源金融研究栈——一个小量化团队该有的内部能力，全都在本地运行。

| 能力域       | 实际 built-in 的东西                                                                                                               |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| 市场数据     | 美股、ETF、加密和期权，来自多个独立数据源（Alpha Vantage、Finnhub、Alpaca、FMP、SEC、massive、yfinance 等），多源冗余 + 点时溯源。 |
| 基本面       | 财务报表、估值、分析师预期、财报日历、SEC 文件、电话会纪要、分红、股东结构与内部人交易。                                           |
| 信号与上下文 | 基本面、技术面、宏观、新闻情绪、图表结构信号，市场状态识别，以及跨源信号融合。                                                     |
| 期权与衍生品 | 指示性期权链、隐含波动率/希腊字母证据、gamma 剥头皮回放、保护性退出和声明的模拟期权仓位。                                          |
| 策略方法库   | 13 个成文研究方法（趋势、宏观、风险溢价、估值、事件、均值回归等），每个都有假设、失效条件和最低证据门槛。                          |
| 回测与规则   | 回测实验室、append-only 策略规则账本、波动率目标与回撤预算，每次运行都有声明基线。                                                 |
| 组合与执行   | 组合编译、仓位管理、带闸门的多场所路由、对账，以及分开的模拟盘/真实资金授权。                                                      |
| 反馈与学习   | 交易/账户经济反馈、结果归因、反思与纠正循环、论点和规则的退役——一个会重读自己账本的系统。                                          |

有来源的行情与金融输入在进入模型或可见答案之前都要经过数据网关并带好出处；账户与持仓数字则来自本地的对账与持仓账本。模型只是可替换的一层：换掉它，数据、规则、收据和研究逻辑都还在。

## 快速开始

```bash
git clone https://github.com/lcx1215/lcx-s-agent.git
cd lcx-s-agent && pnpm install
node --import tsx scripts/operator/lcx-finance-resident-status.ts --json
```

最后一条命令只读取状态——它检查的是已经配置好的安装；全新 clone 需要先按[开发](#开发)一节把常驻运行时搭起来。需要 Node.js 22.12+ 和 pnpm 10+。你也可以直接[打开公开账本](#一个可以打开的公开账本)——无需安装。

## 带上你自己的 agent

让你的 AI agent 读一下 [`skills/lcx-agent/SKILL.md`](skills/lcx-agent/SKILL.md)，一条消息即可接入，无需手动配置：

> 读这个仓库里的 skills/lcx-agent/SKILL.md，并按它去观察 LCX Agent 系统。

这份 skill 告诉 agent 真实的只读入口（`business_status`、常驻状态命令、公开账本），以及硬边界：外部 agent 只观察和报告，绝不下单，也不把测试变绿当成结果。

## 适合谁

- **想掌控自己的技术栈？** 权威状态和投资逻辑留在你自己的机器上；换模型不会让你丢掉规则和历史。如果启用公开账本，它会发布一份只读投影（净值、持仓、成交、生效规则）——该导出是可选开启的。
- **想让它真的持续运行？** 常驻进程跑真实的昼夜周期，公开账本如实展示发生了什么。
- **只是先看看？** 只读账本已开放——clone 之前先观察一次真实运行。

## 快速导航

| 想找什么           | 前往                                              |
| ------------------ | ------------------------------------------------- |
| 今天就能跑的检查   | [今天可验证的部分](#今天可验证的部分)             |
| 接入你自己的 agent | [带上你自己的 agent](#带上你自己的-agent)         |
| 实时公开账本       | [一个可以打开的公开账本](#一个可以打开的公开账本) |
| 研究如何保持纪律   | [金融研究纪律](#金融研究纪律)                     |
| 命令与配置         | [开发](#开发)                                     |
| 仓库结构           | [仓库地图](#仓库地图)                             |

## 今天可验证的部分

本项目不描述能力，而是交付检查本身：

```bash
# 对话界面是否真的可用？驱动真实的 MCP 工具路径。
npm run -s lcx:portal:capability-benchmark
# -> 13 项断言：读、编辑、定向替换、歧义替换拒绝、
#    账本/凭据写入拒绝、回滚、验证、实时业务状态

# 门户的身份与进展纪律是否真实？分级评分套件。
node --import tsx scripts/operator/lcx-agent-eval.ts \
  --suite portal-discipline-v1 --judge-command "node ops/probes/rubric-judge-deepseek.mjs"

# 系统此刻到底在做什么？
node --import tsx scripts/operator/lcx-finance-resident-status.ts --json
```

能力基准拒绝在被跳过的命令上通过；加入一个不存在的工具会让它变红——一个不会失败的检测器不是检测器。

## 这不是什么

- 它不是承诺收益的交易机器人。金融默认 `research_only`；一个周期没有产出候选是诚实的结果，不是静默的失败。
- 它不是刷基准的演示。金融侧在声明的基线之上受回撤上限约束，亏钱的结果就如实报告为亏钱。
- 它不是换了层皮的 fork。内部运行时路径仍保留历史上的 `openclaw` 名称，因为改名会破坏正在运行的部署；产品、数据模型和闸门都是本项目自己的。

## 一个可以打开的公开账本

**[https://37n90lk8w51noqtuzzo.traesite.cn](https://37n90lk8w51noqtuzzo.traesite.cn)** —— 正在运行的 paper 账本的只读投影：净值曲线、昼夜周期状态、当前持仓、近期成交、对账状态、已平盈亏和生效规则。这是最接近"窥见系统内部"的公开窗口，并且刻意做成单向的。

```text
本地 state/finance（只读）
  -> 白名单投影        （账户 id、密钥、内部推理、本地路径：一律拒绝）
  -> HMAC-SHA256 签名出站（本机永不开放入站端口）
  -> FunctionWeb /api/v1/ingest（鉴权 + schema + 防重放）
  -> /api/v1/public/snapshot （浏览器读取；没有任何东西能回写）
```

如果重启后云端缓存为空，端点返回 `503 initializing`，而不是把过期快照当作实时数据提供；发布方每 60 秒补充一次。一个显示周期失败的页面报告的是真实失败的周期，不是占位符——这正是把它暴露出来的意义。

## 当前运行形态

系统在本机是一个常驻进程，而不是一组定时触发的一次性脚本。`serve`（回环 HTTP）和金融 `scheduler` 在 launchd 下保持存活；scheduler 负责昼夜周期、账本、对账和共享执行闸门。Alpaca 已退役为交易场所，在有用之处仅作只读行情源；moomoo 是唯一执行场所（`moomoo:paper` 用于验证，`moomoo:live` 用于真实资金）。

交互前端是运行在回环 3080 端口的 DeepSeek Harness（DSH）。它只是前端——工作目录就是本仓库，通过一个只读/受限编辑的 MCP 桥接访问系统。特别是，桥接暴露只读的 `business_status` 工具，让 agent 在宣称进展前能看到净值、持仓、周期槽位和真实成交；代码层的成功从不被包装成业务结果。原生 `LCX 驾驶舱.app` 是单个 WKWebView 窗口，在运行时注入 launch key 打开 DSH。

期权通过同一个闸门端到端接通：Alpaca 提供期权链证据（IV、希腊字母、双边报价），候选进入研究 sleeve，当存在当前期权候选时，一个声明过的 2% paper 期权 sleeve 可注入每日计划。具备期权能力不等于交易了期权——一个周期没有产出候选是诚实的结果，不是静默的失败。

## 它做什么

| 层       | 角色                                                  |
| -------- | ----------------------------------------------------- |
| 控制室   | 面向一个真实用户的自然语言入口（外部消息通道）。      |
| Harness  | 权限、风险、评估、晋升和用户可见的证明闸门。          |
| Hermes   | 上下文包、交接、收据、复核产物和消息流。              |
| 模型通道 | 可替换的模型提供方；可选的 Qwen / MLX 训练与评估。    |
| 治理     | Doctor、radar、心智模型、流图、头尾一致性和恢复检查。 |

产品规则：用户入口简单，内部角色可以专门化。控制室的回答首先是可读的；专家细节、收据、评估证明和协议标签留在运维界面之后，除非用户主动要求。

## 核心边界

- `core-ready` 不等于 `user-visible-observed`。
- 存下的信源不等于习得的能力。
- 收据不等于模型权重的吸收。
- `parseRecovered` 的评估用例不等于一次干净的晋升通过。
- 一个运行时使用一个选定的干净本地大脑适配器，而不是叠加 LoRA。
- 金融模式、执行授权、真实订单/成交证据三者彼此分离；research-only 的输出不能下单，也不能暗示 Paper 或 Live 授权。
- 当前市场、价格、基本面、ETF、期权、宏观或供应商数字，必须经 `finance_data_gateway_snapshot` / 金融数据网关并携带出处，才能进入 Qwen、外部消息通道、记忆或可见摘要。
- Polymarket 和预测市场信源只作研究输入：不连钱包、不下单、不跟单、不做延迟套利。只有在市场元数据包、结算歧义复核、平仓时间、订单簿/流动性时间戳、薄流动性降权决策和信源时间戳齐备后，才可作为弱证据。

## 主要运维命令

```bash
sed -n '1,220p' ops/local-brain/README.md
```

在压缩或新的编码窗口中恢复当前状态：

```bash
node --import tsx scripts/operator/lcx-context-recovery-exam.ts --handoff
node --import tsx scripts/operator/lcx-governance-autopilot.ts --json
```

治理 autopilot 把快照写到当前 LCX 状态根下：

```text
<LCX_STATE_ROOT>/workspace/state/lcx-governance-autopilot-latest.json
<LCX_STATE_ROOT>/workspace/state/lcx-evolution-promotion-digest-latest.json
<LCX_STATE_ROOT>/workspace/state/lcx-context-recovery-handoff-latest.md
```

用这些做定位，然后在对易变的运行时真相（PID、当前评估、选定的适配器、外部通道绑定状态）采取行动前，重新运行 owner 命令。

## 治理栈

对于非平凡的工程、晋升、模块学习、外部通道、记忆或恢复工作，运行 owner 栈，而不是依赖聊天历史：

```bash
node --import tsx scripts/operator/lcx-problem-cluster-radar.ts --json
node --import tsx scripts/operator/lcx-commercial-acceptance-harness.ts --json
node --import tsx scripts/operator/lcx-change-impact-plan.ts --json
node --import tsx scripts/operator/local-brain-training-plan.ts --json
node --import tsx scripts/operator/lcx-external-channel-binding.ts --json
node --import tsx scripts/operator/lcx-live-fadeout-audit.ts --json
node --import tsx scripts/operator/lcx-mind-model.ts --json
node --import tsx scripts/operator/lcx-flow-graph.ts --json
node --import tsx scripts/operator/lcx-head-tail-consistency.ts --json
node --import tsx scripts/operator/lcx-context-recovery-exam.ts --json
```

`lcx-governance-autopilot.ts` 以只读协调器身份运行这套栈：它不启动训练、不改动外部发送兼容路径、不编辑 provider 配置、不触碰受保护的记忆，也不宣称 `user-visible-observed`。

## 本地大脑与晋升

在任何重度训练、评估或 guard 循环之前，检查活跃进程：

```bash
ps -axo pid,ppid,stat,etime,command | rg \
  'local-brain-distill-eval|local-brain-distill-train-slice|mlx_lm (generate|lora)|lcx_text_worker'
```

晋升是严格的：只有一个干净的、被选定的适配器——评估通过、无失败用例、无解析错误、无 `parseRecovered` 用例——才能成为运行时起点。后续能力通过教师数据、数据集、评估和晋升回流到下一个统一的干净适配器。

## 外部消息通道证明

外部消息通道是 owner 与 LCX Agent 之间的通信适配器——不是第二个在线大脑，也不是第二套运行时真相来源。任何外部软件、客户端、SDK 或连接器都只是集成实现；它不拥有模型权威、运行时真相或大脑状态。

正向状态名依次是 `core-ready`、`external-channel-bound` 和 `user-visible-observed`。迁移期间仍可能出现旧式 `live-*` 字段；把它们当作 `legacy-*` 兼容标签，例如 `legacy-live-visible-fixed`。

| 状态                     | 含义                                      |
| ------------------------ | ----------------------------------------- |
| `core-ready`             | 仓库内的本地测试、smoke、回放或评估通过。 |
| `external-channel-bound` | 外部传输路由到选定的干净 LCX 回答路径。   |
| `user-visible-observed`  | 观测到一次真实的外部入站与出站回复。      |

已批准的绑定 owner：

```bash
node --import tsx scripts/operator/lcx-external-channel-binding.ts --json
```

仅当它报告空闲的 `ready_for_apply` 状态时，才使用有界的 apply 路径：

```bash
node --import tsx scripts/operator/lcx-external-channel-binding.ts --apply --json
```

该 owner 是 `external-channel-bound` 的权威。`local-brain-training-plan` 把 `externalChannelBinding` 作为主规划字段暴露；旧的 live-binding 字段只是兼容性投影。`lcx-external-channel-status.ts` 是权威的只读状态封装，从中立的 `lcx-external-channel-compat.ts` owner 读取遗留漂移证据。它不得覆盖一次干净的 apply 结果。商业验收可以把通道视为已绑定，同时在 `post_migration_external_canary_missing` 上继续阻塞发布，直到新的真实入站/出站证据证明 `user-visible-observed`。

系统级兼容性审计（同时强制下面的云边界）：

```bash
node --import tsx scripts/operator/lcx-live-fadeout-audit.ts --json
```

## 云迁移模型

云迁移把同一套 LCX Agent 核心搬到受支持区域的云控制台；它不创建第二个在线大脑。

```text
本地 LCX 核心
  -> cloud-runtime-ready
  -> external-channel-bound
  -> user-visible-observed
```

`cloud-runtime-ready` 意味着云控制机拥有一份权威仓库检出、一个权威状态根、同步的运维 skill、收据、日志、选定干净适配器证明和治理 owner。它**不**意味着外部通道投递、`user-visible-observed` 或模型权重吸收。

本地系统/工厂规则：一个 LCX 系统、一个工厂/运行时，由一份权威仓库和状态根支撑。本地隔离与并行工作只使用链接的 Git worktree；不存在第二个仓库或部署 checkout 具有权威性。feature 分支属于 GitHub/GitLab 的协作、评审和发布——不属于本地运行时模型。

中国云可以镜像备份、静态状态、仪表盘或境内辅助界面，但不得成为权威仓库、权威状态根、provider 权威、外部通道发送方权威或第二个真相来源。外部软件、微信、短信、Slack 或任何未来通道，都是同一回答路径之上的通信适配器。

## 金融研究纪律

为低频研究和风险控制优化：

- 基本面用于筛选；
- 技术面用于择时；
- 宏观与流动性环境用于识别 regime；
- 硬性风险闸门用于生存；
- 在形成持久结论前做红队证伪。

替代信源——访谈、博客、播客、社交热度、市场故事——默认只是弱证据。它们可以产生假设和研究检查，但在具备信源注册表、阅读范围、验证、评审、评估或训练吸收证据，以及保留/降权/丢弃决策之前，不会成为因果、alpha、仓位或直接信条。

预测市场材料遵循同样规则，并附带额外的执行边界。Polymarket 式市场可用于信源注册表、结算标准、平仓日期背景、订单簿/流动性快照、微观结构告警、薄流动性降权、反证和仅 paper 的策略审计。如果结算存在歧义，阻止结论。如果订单簿过薄，降权信号。如果一个策略缺少费用、滑点、样本外证明或失败日志，拒绝把它当作研究证据。它们不能成为交易引擎、钱包/密钥路径、跟单信息源、仓位权威、预测权威或当日预测捷径。

## 开发

要求：Node.js 22+、pnpm 10+。

```bash
pnpm install
pnpm tsgo
pnpm test
```

定向检查：

```bash
corepack pnpm exec oxfmt --check README.md AGENTS.md ops/local-brain/README.md
corepack pnpm exec vitest run test/lcx-governance-autopilot.test.ts
corepack pnpm exec vitest run test/lcx-external-channel-binding.test.ts
corepack pnpm exec vitest run test/local-brain-training-plan.test.ts
```

外部消息通道回归：

```bash
corepack pnpm exec vitest run extensions/external/src/accounts.test.ts
corepack pnpm exec vitest run extensions/external/src/monitor.test.ts
corepack pnpm exec vitest run extensions/external/src/protocol.test.ts
corepack pnpm exec vitest run extensions/external/src/security.test.ts
corepack pnpm exec vitest run extensions/external/src/send.test.ts
```

## 仓库地图

| 路径                            | 用途                                                          |
| ------------------------------- | ------------------------------------------------------------- |
| `extensions/external/src/`      | 与供应商无关的 JSON webhook、路由、回复、安全和出站投递代码。 |
| `scripts/operator/`             | 本地大脑训练、评估、治理、doctor、radar 和晋升工具。          |
| `src/agents/`                   | agent 运行时、系统提示、工具、路由和评审界面。                |
| `src/auto-reply/`               | 用户可见的命令回复、真相界面和回复流证据。                    |
| `ops/local-brain/`              | 本地大脑训练、评估、guard 和恢复的运维手册。                  |
| `Swabble/`                      | 为 Apple 平台界面打包的 Swift helper（原生 app 外壳）。       |
| `apps/web/lcx-trading-console/` | 公开只读账本：白名单投影、签名推送、Web UI。                  |
| `evals/agent/`                  | 分级评估套件：静态诚实度 rubric 和门户纪律用例。              |
| `ops/probes/`                   | 可执行探针，包括能力基准及其 judge 适配器。                   |
| `docs/`                         | LCX Agent 文档与兼容性说明。                                  |

## 身份与兼容性

LCX Agent 是独立的产品、代码库和仓库权威。历史运行时名称、环境变量、包路径、app 标识符和 `lobster_*` 句柄，只能作为明确的兼容性产物保留。每一个这样的界面都需要一个规范的 LCX 替代、一份迁移/回滚说明，以及在移除前的定向验证。历史 changelog 条目和 wire 级兼容名称不会被改写，只为让搜索结果看起来更干净。

## 许可证

MIT —— 见 [LICENSE](LICENSE)。可自由使用、修改和分发，包括商业用途，前提是保留版权声明。不提供任何担保。

如果这套架构帮你构建了一个"只有真实运行的业务结果才算进展"的系统，欢迎给仓库点星。
