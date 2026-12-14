# LCX Trading Console

LCX Agent 的公开只读交易前端。它把本地金融系统的状态投影成公开数据，
通过认证的**单向推送**发布到云端；任何外部消费者只能读，不能触达本地系统。

## 入口

| 项目 | 值 |
|---|---|
| 实时站点 | https://37n90lk8w51noqtuzzo.traesite.cn |
| 自定义域名 | https://bot.lcxagentxyzclawagentxyzliubotxyzopenclawbot.uk |
| 实时 Site ID | `37n90lk8w51noqtuzzo` |
| 当前部署 | `dep_6b17dae98c710f8c98a964fd`（v9，FunctionWeb，succeeded） |
| 静态回退站 | https://37n8xd5mq9brzslh04l.traesite.cn |
| 静态 Site ID | `37n8xd5mq9brzslh04l`（v2，StaticWeb，succeeded） |
| 可见性 | 所有人可见（public） |
| 运行时 | Node.js 20，单进程，端口 8000 |

本地入口：

```text
apps/web/lcx-trading-console/public/          # index.html / styles.css / app.js
apps/web/lcx-trading-console/server/          # Node 20 服务、认证、存储、校验
apps/web/lcx-trading-console/server/test/     # node:test 契约测试
apps/web/lcx-trading-console/build.sh|run.sh  # FunctionWeb 构建/启动适配
scripts/operator/lcx-console-snapshot.mjs     # 公开投影生成器（可导出 buildSnapshot）
scripts/operator/lcx-console-push.mjs         # HMAC 签名推送器（--watch 常驻）
```

## 架构

```text
state/finance (本地只读)
   -> lcx-console-snapshot.mjs   (白名单公开投影)
   -> lcx-console-push.mjs       (HMAC-SHA256 签名, 出站 HTTPS)
   -> FunctionWeb /api/v1/ingest/snapshot   (认证 + 校验 + 防重放)
   -> 内存/TMPDIR 缓存 -> /api/v1/public/snapshot + /api/v1/public/stream (SSE)
   -> 浏览器 / 未来消费者（QuickSight、其他代理等）
```

- 本地系统永远不暴露入站端口；云端只有出站推送的接收端。
- 公开投影与内部状态彻底分离：只允许白名单字段，禁止账户 ID、密钥、
  内部推理、本地路径、券商名等。
- 平台磁盘是临时的：服务重启后若无缓存，返回 `503 initializing`，
  绝不伪造或把旧快照冒充实时数据；本地推送器每 60 秒补一次。

## 自定义域名（Cloudflare Tunnel）

```text
浏览器 -> https://bot.lcxagentxyzclawagentxyzliubotxyzopenclawbot.uk
       -> Cloudflare Tunnel `openclaw`
       -> http://127.0.0.1:3012  (scripts/operator/lcx-console-edge-proxy.mjs)
       -> https://37n90lk8w51noqtuzzo.traesite.cn
```

- 隧道配置：`~/.cloudflared/config.yml`，ingress 已从 `3011` 改为 `3012`。
- 边缘代理：`ai.lcx.console.edge-proxy`，只允许 GET/HEAD/OPTIONS；
  `/api/v1/ingest/*` 在自定义域名上直接返回 403，写入仍只走实时站。
- 隧道服务：`com.openclaw.cloudflared`，`KeepAlive`，日志在
  `~/.openclaw/logs/cloudflared.{out,err}.log`。
- 3011 上的旧 Feishu event runtime 没有改动，仍在本机运行，只是不再经过该域名。
- 自定义域名依赖本机在线；实时站原 URL 始终可用。
- Cloudflare 会拦截 `Python-urllib` 这类默认 UA（403）；浏览器和 curl 正常。
  外部系统轮询 API 时请设置正常 User-Agent，或直接使用实时站原 URL。
- 本会话里 `launchctl bootstrap` 对该隧道返回 `Input/output error`，改用
  `launchctl load -w` 成功；plist 已通过 `plutil -lint`。

验证：

```bash
curl -sI https://bot.lcxagentxyzclawagentxyzliubotxyzopenclawbot.uk/
curl -s https://bot.lcxagentxyzclawagentxyzliubotxyzopenclawbot.uk/api/v1/health
curl -sN --max-time 5 https://bot.lcxagentxyzclawagentxyzliubotxyzopenclawbot.uk/api/v1/public/stream
```

## 公开 API

| 端点 | 说明 |
|---|---|
| `GET /api/v1/public/snapshot` | 最新公开投影；支持 ETag / 304；无数据时 503 |
| `GET /api/v1/public/stream` | SSE 单向实时流；`event: snapshot`，20 秒心跳，自动重连 |
| `GET /api/v1/health` | 是否有快照、快照 ID、发布时间、订阅数、运行时长 |
| `GET /api/v1/openapi.json` | OpenAPI 3.1 描述，供未来系统对接 |
| `POST /api/v1/ingest/snapshot` | 签名摄取，仅本地推送器使用 |

SSE 是主通道，前端同时每 30 秒轮询一次作为兜底；任一通道恢复即可继续更新。

## 视觉方向

暖纸色金融报刊，而不是通用 AI 仪表盘：衬线报头、栏目编号、发丝线分隔、
无卡片阴影/渐变/发光、无计数与绘制动画；数据用等宽数字，正负分别用森林绿与
牛血红。页面在桌面和移动端都以文字与表格为主，避免装饰性图形抢过数据。

## 数据契约

`schemaVersion = lcx_public_console_v1`。顶层字段固定为：

```text
schemaVersion, snapshotId, publishedAt, meta, status, account,
positions, fills, reconciliation, performance, activity, research,
equityHistory, pnl, moneyLoop, runs, strategy, alpha, market, roles
```

- `performance`：初始权益、当前权益、累计盈亏/收益率、峰值与最大回撤。
- `activity`：总周期数、近 7 日周期/成功数、下单数、意向数、成交数、最近成交与最近下单。
- `research`：最新回测记录摘要（规则/基准 CAGR、最大回撤、试验数、PBO、结论）；
  无记录时为 `null`。只作策略激活/退役证据，不构成收益预测。
- `pnl` / `moneyLoop` 为历史兼容字段，当前前端不再使用；新消费者应读
  `performance` / `activity`。

- `strategy`：规则状态、样本量、已实现盈亏、平均收益、标准误、证据强度、
  建议权重倍数；不含退役原因或内部推理。
- `alpha`：核心观察池的趋势、12M 收益、年化波动、MA200 距离、regime；
  样本不足时 `status=observation`，页面明确标注“观察期”。
- `roles`：除既有的花名册汇总（`summary`/`families`）外，新增三项系统能力的
  公开投影——`hedge`（大盘对冲：是否启用、对冲标的、目标权重、对冲前后净
  Beta、原因说明）、`signedBook`（做多/做空双向账本：是否启用、多空总敞
  口、原因）、`secondOpinion`（第二意见仲裁：未获采信的分歧列表，含标的、
  方向、裁定结果与原因）。均来自最近一次周期运行的计算结果，不含账户标
  识、内部推理原文或券商名。
- 校验器会拒绝未知顶层字段、禁止键名（如 `accountId`、`secret`、`runId`、
  `reasons`）和禁止字符串（本地路径、`localhost`、券商名、密钥前缀）。

## 摄取认证

请求头：

```text
x-lcx-key-id:   密钥 ID
x-lcx-timestamp: Unix 毫秒
x-lcx-nonce:     单次随机串（8-128 字符）
x-lcx-signature: hex(HMAC-SHA256(secret, `${timestamp}.${nonce}.${sha256(rawBody)}`))
```

服务端约束：

- 时间戳容差 ±300 秒；nonce 单次使用，缓存 10 分钟；
- `publishedAt` 必须单调递增，旧快照返回 409；
- 请求体上限 512 KiB；摄取限流 120 次/分钟/IP；
- 未配置 `LCX_INGEST_KEYS` 时失败关闭（503），不会接受匿名写入；
- 密钥支持多把并存（JSON），便于轮换。

## 刷新与推送

一次性：

```bash
node scripts/operator/lcx-console-snapshot.mjs   # 本地静态快照（可选）
node scripts/operator/lcx-console-push.mjs       # 构建 + 签名 + 推送
```

常驻（当前已启用）：

```text
LaunchAgent: ai.lcx.console.pusher
命令:        /opt/homebrew/bin/node scripts/operator/lcx-console-push.mjs --watch --interval 60
日志:        ~/.openclaw/logs/lcx-console-push.{out,err}.log
```

管理：

```bash
launchctl print gui/$(id -u)/ai.lcx.console.pusher
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/ai.lcx.console.pusher.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.lcx.console.pusher.plist
```

不要使用 `kickstart -k` 重启；先 `bootout` 再 `bootstrap`。

配置来自 `state/finance/console-ingest.env`（已 gitignore，权限 600）：

```text
LCX_CONSOLE_INGEST_URL=https://<live-site>
LCX_CONSOLE_INGEST_KEY_ID=<key id>
LCX_CONSOLE_INGEST_SECRET=<secret>
```

## 部署（FunctionWeb）

部署 CLI 由 `trae-remote-official:deployment` 插件提供，路径随安装变化。
当前机器：

```bash
CLI="$HOME/.trae-cn/plugins/trae-remote-official/deployment/0.0.43/skills/deployment/scripts/trae-deploy"
```

步骤：

1. 准备临时包目录（必须在系统临时根下），包含
   `package.json`、`build.sh`、`run.sh`、`server/`（含 `lib/`）、`public/`
   （不含 `data.json`、测试、密钥）。
2. 生成 execution config：`runtime.port=8000`，
   `runtime.environment.LCX_INGEST_KEYS` 写入密钥 JSON；**配置文件放在包目录之外**，
   避免密钥进入上传包。
3. 创建部署：

```bash
sh "$CLI" deployments create \
  --site-id 37n90lk8w51noqtuzzo \
  --title "LCX Agent 实时交易前端 vN" \
  --description "来源 apps/web/lcx-trading-console，部署 server 与 public；HMAC 摄取、公开 API、SSE；无执行权限。" \
  --type function-web \
  --source-dir "$PKG" \
  --execution-config "$EXEC_CFG" \
  --app-tags 234
```

4. `deployments wait` 到终态；成功后推送一次并检查
   `/api/v1/health`、`/api/v1/public/snapshot`、SSE。
5. 部署后更新本文件的“当前部署”和进度日志。

注意：CLI 的 create 响应会回显 `execution_config`，其中含密钥。务必把 stdout
重定向到文件后只解析安全字段，不要把原始 JSON 打到终端或日志。若密钥曾出现在
任何输出中，立即按下一节轮换。

### 密钥轮换

1. 生成新密钥，更新 `state/finance/console-ingest.env`；
2. 用新 `LCX_INGEST_KEYS` 创建新 Deployment（运行时环境按部署生效）；
3. 等待成功，推送验证；旧密钥自动失效；
4. 如需零停机，可让新配置同时包含新旧两把密钥，完成切换后再部署只含新密钥的版本。

## 验证

```bash
cd apps/web/lcx-trading-console
npm test
```

覆盖：HMAC 验签/篡改/过期/重放、公开投影白名单、未知字段、禁止键名/路径、
单调快照、ETag、SSE 广播、健康检查、OpenAPI。

## 边界与可用性

- 只读：没有下单、转账、凭据或配置入口；
- 公开：任何人可看公开投影；账户标识、内部推理和券商信息不进入投影；
- 故障语义：无快照 → 503；推送中断 → 页面显示最后一次有效快照并标记
  RECONNECTING/WAITING；绝不编造数据；
- 缓存：TMPDIR 文件只是重启恢复缓存，不是持久数据库；持久化需接入外部存储。

## 系统现状与对接结论（2026-12-08 18:30 CST）

### 内部推进到哪一步

- OpenD `127.0.0.1:11111` 已监听；12-07 日间周期成功但 `blocked_by_readiness`
  （0 下单），夜间结算成功；下一轮为 12-08 23:00 CST。
- 真实执行：12-04 日轮 28 笔下单 / 35 意向；12-07 组合轮换（卖出 BRK.B/SPY/EFA 等，
  买入 DBC 6,331 股）；账本累计 130 个周期。
- 当前账本：权益 990,836.16，现金 788,635.58，总敞口 202,201.11；11 个持仓
  （DBC 6,331、EWT 148，以及 9 个零碎/残余仓位）。
- 对账：`status=reconciled`、`differences=0`；此前 6.93 美元差额在 G7 容差内，
  修复已生效，当前无对账阻塞。
- 研究层：DeepSeek 仍 402，需充值；研究恢复前策略样本不会增长。
- 最新回测：8-ETF v2 top1 vol18，2016-02..2026-12；规则 CAGR 7.68% /
  最大回撤 -29.47%，SPY 基准 11.79% / -34.10%，PBO 33.3%，基准领先；
  该规则已退役。回测证据闸门按设计拒绝用跑输基准的规则激活。
- 账本口径：以 `position-ledger` 的 `broker_history` / `receipt` 为准；
  `per-instrument-pnl-latest` 是 10-29 的旧快照，只作历史。

### 前端放什么、不放什么

- 已上：账户权益/现金/总敞口、当前持仓（数量/均价/最新价/市值/未实现）、
  最近成交、资金对账状态、运行周期、策略规则、Alpha 观察信号、市场状态、
  交付进度（130 周期 / 40 笔下单 / 90 笔成交）、回测证据、累计收益/最大回撤、
  实时遥测与数据链路。
- 应继续上：更细的风险预算与仓位归因；保持只读。
- 不要上：账户 ID、券商名、密钥、内部推理/研究原文、保护单缺口、
  模型/Provider 状态、原始日志。这些留在本地或受认证的内部端点。

### 对接什么、怎么接

- 对外唯一契约：`/api/v1/public/snapshot` + SSE，`lcx_public_console_v1`；
  任何新系统（QuickSight、其他代理）只读这个接口。
- 本地数据库是事实源：`state/finance/position-ledger_1.sqlite` 的
  `finance_broker_history`（对账/权益/持仓）与 `finance_position_records`
  （回执/成交）；`scheduler-ledger`、`bar-ledger`、`strategy-rule-ledger`
  各司其职。不要为前端另建一套统计库。
- 云端 FunctionWeb 只是缓存与传输层，磁盘是临时的；重启后 503 直到下一次推送。
  需要持久云端历史时，在 `server/lib/store.js` 后接外部存储
  （S3 / DynamoDB / Postgres / BOS），不要改公开契约。
- AWS：CLI 已装，profile `clink-console`（us-west-2），但 session 已过期；
  任何 S3/DynamoDB/RDS 操作前需要 `aws login`。本次没有创建 AWS 资源。
- 百度：代码里已有 Qianfan/ERNIE provider（`qianfan.baidubce.com`），
  但插件市场没有百度插件；是否已配置 key 需现场检查。它是模型通道，不是数据库，
  也不应直接进公开前端。
- 网站/域名：Cloudflare Tunnel `openclaw` 指向 `http://127.0.0.1:3012` 的
  只读边缘代理（`scripts/operator/lcx-console-edge-proxy.mjs`），hostname
  `bot.lcxagentxyzclawagentxyzliubotxyzopenclawbot.uk`，curl 返回 200；
  浏览器若被 Cloudflare WAF 拒绝，使用实时站原 URL。3011 的旧 Feishu 服务保留未动。

## 进度日志

- **2026-12-02 · 静态 v1/v2**：只读静态仪表盘上线（`37n8xd5mq9brzslh04l`）。
- **2026-12-02 · 实时 v1**：FunctionWeb 认证后端、公开投影、SSE 上线；
  因部署 CLI 回显运行时密钥，立即作废并由 v2 替换。
- **2026-12-02 · 实时 v2**：轮换摄取密钥（`dep_6b0fb865d31b2327651c672c`），
  验证公网推送 201、快照读取、SSE 初始事件与实时广播、旧密钥 401；
  LaunchAgent `ai.lcx.console.pusher` 每 60 秒推送。
- **2026-12-02 · 实时 v3**：公开投影改用券商对账账本与回执账本，新增 `account`、
  `positions`、`fills`、`reconciliation`；前端新增当前持仓与最近成交
  （`dep_6b0fbc74e546fd6d02566766`）。
- **2026-12-02 · 对账误拦修复**：G7 现金容差传入底层对账原语；71 项对账测试通过。
  财务测试 5393 项通过；2 项调度器测试失败来自另一代理未完成的测试文件，与对账无关。
  常驻调度器已干净重启（pid 15076），最新两轮记录 `reconciled`，前端显示“资金对账 正常”。
- **2026-12-02 · 前端渲染修复 v4**：`app.js` 引用了缺失的 `#snap-time` / `#masthead-date`，
  导致 JS 中断、KPI/持仓/成交空白。补齐节点、加空值保护、新增 DOM 选择器回归测试；
  部署 `dep_6b0fc147d8aa4d63f17f3464`。浏览器实测：资金对账=正常/可开仓、当前持仓=6、
  最近成交首条 BRK.B 67 @ 578.54。
- **2026-12-02 · 视觉改版 v5**：改为暖纸色金融报刊风格——衬线报头、栏目编号、
  发丝线、无卡片/渐变/发光/计数动画；浏览器实测所有区块正常，资金对账=正常、
  当前持仓=6、最近成交含 BRK.B。
- **2026-12-02 · 安全加固 v6**：安全审查未发现可利用漏洞；动态状态标签补 HTML 转义，
  部署 `dep_6b0fc970ad6e9e4ce05722b3`。
- **2026-12-02 · 自定义域名恢复**：Cloudflare Tunnel `openclaw` 改指向
  `127.0.0.1:3012`，由 `ai.lcx.console.edge-proxy` 只读代理到实时前端；
  `com.openclaw.cloudflared` 常驻。域名验证 200、SSE、健康检查通过，
  ingest 在域名上返回 403。旧 3011 Feishu 服务保留未动。
- **2026-12-08 · 数据同步 v7**：策略改用 12-08 归因，新增 `performance` /
  `activity` / `research`；页面显示 130 周期、40 笔下单、90 笔成交、11 持仓、
  回测证据（规则 CAGR 7.68% vs SPY 11.79%）。
- **2026-12-08 · 技术感 v8**：深色仪表头、实时遥测、数据链路、工程网格与
  技术状态码；移除“最近周期正常”类话术。
- **2026-12-08 · 动态修复 v9**：补回 `connection` 声明，修复渲染中断；
  10 秒轮询 + SSE + 页面可见即刷新 + 更新闪动/LIVE 脉冲。浏览器实测
  AGE 14s→3s、SNAPSHOT 变化，全部 KPI 与技术状态码正常。
- 当前数据：权益 990,836 USD（12-08 18:25 CST），累计 -0.92%，最大回撤 -1.02%，
  11 持仓，近 7 日 40 笔下单 / 90 笔成交，对账 CLEAR。

## 未来衔接

- 对外只依赖 `/api/v1` + `lcx_public_console_v1`；新系统（包括 AWS QuickSight
  或其他代理）可直接轮询 `snapshot` 或消费 SSE，无需了解本地实现。
- 需要更高吞吐或持久化时，在 `server/lib/store.js` 后接外部存储适配器，
  保持公开契约不变；不要把本地交易系统直接暴露到公网。
- 任何新字段先升级 schema 版本并同步校验器、前端和文档，避免静默泄漏内部字段。
