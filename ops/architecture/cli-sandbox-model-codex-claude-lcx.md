# CLI 沙箱模型对比：Codex / Claude Code / 本系统（LCX）

> 记录日期：2026-12-04。用户问题：「沙箱看看 codex，claude code 都是怎么做的」「怎么修改增减都不会破坏任何东西」。
> 来源：OpenAI 官方文档（`learn.chatgpt.com/docs/agent-approvals-security`）、Anthropic 官方文档
> (`docs.anthropic.com/en/docs/claude-code/sandboxing`)，2026-12-04 抓取；本系统配置为现场读取。
> 状态：事实记录 + 差距分析，不是已实现功能。

---

## 1. 核心结论（先给答案）

**Codex 和 Claude Code 的"不破坏任何东西"不靠模型自律，靠 OS 级强制沙箱 + 审批双层。**
本系统**没有** OS 级沙箱（`agents.defaults.sandbox = null`，代码库无 `sandbox-exec`/Seatbelt/bubblewrap），
只有应用层的工具策略（`tools.deny=['group:runtime']`、`tools.fs.workspaceOnly=true`、profile、owner-only）。

因此：**在给本系统的界面 agent 开放工具之前，若要兑现"怎么增减都不破坏任何东西"，必须先把 OS 级沙箱
这层补上，或者明确接受"应用层门"的保证等级（低于 Codex/Claude Code）。** 这是本节最重要的差距。

---

## 2. Codex（官方机制，2026-12-04）

两层模型：**sandbox mode（技术边界）+ approval policy（何时问用户）**。

### 2.1 Sandbox mode

| Mode                                  | 含义                           | 关键约束                                                                               |
| ------------------------------------- | ------------------------------ | -------------------------------------------------------------------------------------- |
| `read-only`                           | 只读文件、可在只读沙箱内跑命令 | 不可写文件                                                                             |
| `workspace-write`（Auto preset 默认） | 当前工作目录可读可写可执行     | 写限制在 active workspace（当前目录 + `/tmp`）；workspace 外编辑、需网络的命令触发审批 |
| `danger-full-access`（`--yolo`）      | 无沙箱、无审批                 | 高风险，官方文档标 `[Elevated Risk]`，仅用于容器已是外层边界时                         |

- OS 级强制：macOS 用 **Seatbelt**（`sandbox-exec`），Linux 用 **bwrap + seccomp**。
- 网络默认**关闭**；`[sandbox_workspace_write] network_access=true` 才开。
- `network_proxy` 用域名 allowlist-first（deny 优先、DNS rebinding 检查），但**不覆盖** web search/MCP/browser/model 请求。
- protected paths（即便在可写 root 内也只读）：`.git`、`.codex`、`.agents`、`.aws` 递归只读。

### 2.2 Approval policy

- `on-request`（默认交互）：沙箱内命令直接跑，越界动作问用户。
- `never`：不问，仍受 sandbox 约束（`-a never`）。
- granular：`{sandbox_approval, rules, mcp_elicitations, request_permissions, skill_approval}` 逐类开关。
- `approvals_reviewer=user|auto_review`；auto_review 用 reviewer agent 审 data exfiltration / credential probing /
  persistence weakening / destructive actions，fail closed。
- **旧文档里的 `suggest`/`auto-edit`/`full-auto` 已不在官方页**——本仓库 `finance-llm-autonomy-model.md`
  第 41-45 行引用的是旧模型，需在下次修订时更新。

---

## 3. Claude Code（官方机制，2026-12-04）

明确区分三层互补：**permission rules（工具运行前判断）+ sandboxing（进程运行时 OS 强制）+ permission modes**。

- OS 级强制：macOS **Seatbelt**，Linux/WSL2 **bubblewrap**（+ socat，可选 seccomp）；基于开源 `@anthropic-ai/sandbox-runtime`。
- 只覆盖 shell 命令（Bash/PowerShell/Monitor）及其子进程；**Read/Edit/WebFetch/MCP/hooks 在沙箱外**。
- 默认可写：当前目录 + `$TMPDIR` + `--add-dir`/`permissions.additionalDirectories`。
- protected paths（即使 allowWrite 也不能写）：`.claude` 设置/skills/agents/hooks、`.mcp.json`、
  `.git/hooks`、`.git/config`、`~/.claude`、`.credentials.json`、`.bashrc/.zshrc` 等。
- 网络：无直连，走本机 sandbox proxy；`allowedDomains` 默认空；`strictAllowlist`/`allowManagedDomainsOnly` 强制拒绝。
- 失败策略：`failIfUnavailable=true`（沙箱不可用则启动失败）、`allowUnsandboxedCommands=false`（禁 `dangerouslyDisableSandbox` escape hatch）。
- `/sandbox` 不是 permission mode；sandbox 的 auto-allow 与 permission auto mode 是独立两回事。

---

## 4. 两者共同的、必须抄的设计原则

1. **能力轴与信任轴分离**：给能力自由，安全靠沙箱+审批，不靠收窄模型能调用的工具数。
2. **OS 级强制**：边界由操作系统对进程强制执行，无论模型选了什么命令、命令名是否骗人。
3. **网络默认关 + 域名 allowlist**，且明确 proxy 不覆盖 MCP/web/browser 等独立通道。
4. **protected paths**：配置/凭据/git hooks 即使落在可写目录也只读，防止自我提权。
5. **fail closed**：沙箱不可用就拒绝启动；escape hatch 可关。
6. **审批可分级**：`on-request`/`never`/granular；高危动作（rm -rf、push、越界写）仍走审批。

---

## 5. 本系统现状（现场读取，2026-12-04）

| 维度       | 本系统                                                                             | 对比                          |
| ---------- | ---------------------------------------------------------------------------------- | ----------------------------- |
| OS 级沙箱  | **无**（`agents.defaults.sandbox=null`，无 sandbox-exec/Seatbelt/bubblewrap 代码） | 低于 Codex/Claude Code        |
| 文件系统   | `tools.fs.workspaceOnly=true`                                                      | 应用层等价物，非 OS 强制      |
| 危险工具组 | `tools.deny=['group:runtime']`（exec/process/aider/coding harness 全局拒绝）       | 应用层白/黑名单               |
| 高危操作   | `applyOwnerOnlyToolPolicy`：cron/gateway/login 等只认 owner sender                 | 类似审批，但基于发送者身份    |
| 审批机制   | `lcx approvals` 管理 exec 审批白名单                                               | 有对应物，但粒度/强制级别不同 |
| 工具扩展   | 注册表驱动（`finance-research-tool-registry.ts`，加一条 = 一个能力）               | 这是"增减不破坏"的正确机制    |
| MCP        | 7 个全是行情数据源，无下单/写账本/凭证连接器                                       | 当前安全，但需随配置变化复核  |
| 安全审计   | `runSecurityAudit`：0 critical / 1 warn（skill symlink escape，与权限无关）        | 有检测手段                    |

### 差距结论

- 本系统**能**做到"加工具不破坏"（注册表 + 分层策略 + 不拆的 Tier ∞ 门）。
- 本系统**做不到**"命令层 OS 级强制"——若开放 shell/runtime 工具给模型，安全保证低于 Codex/Claude Code。
- 因此 C 方案（给 LLM 更多 tool）的推荐边界：**继续只开 Tier 0/1 只读+确定性计算工具，不开 runtime/shell**；
  若将来必须开 shell，先补 OS 级沙箱（macOS Seatbelt `sandbox-exec` profile，workspace-only + 网络关闭 + protected paths）。

---

## 6. 边做边记：本次会话已落地的相关事实

- 新增 `ops/architecture/finance-paper-vs-live-research-method.md`：模拟盘 B 方案 + 全量实盘前 5 项强制重决策清单。
- 金融工具注册表（2026-12-04 源码）现有 13 类工具：realtime_refresh / news / chart_analysis / ledger_read /
  strategy_rule_ledger_read / thesis_ledger_read / calibration_read / price_history / quant_lab /
  headline_sentiment / insider_flow / analyst_target / answer_grounding / news_sentiment_cohort /
  signal_fusion / calibration_brier / macro_trend——全为 Tier 0/1 只读或确定性计算。
- `lcx agent --local --session-id <id> --message "..."` 提供 CLI 对话入口；`lcx approvals` 管 exec 审批。
- **2026-12-04 实测**：`node lcx.mjs agent --local --agent main --message "Reply with exactly: CLI_OK"`
  走到模型调用阶段才失败，原文：`All models failed (2): custom-api-deepseek-com/deepseek-v4-pro:
Provider ... has billing issue (skipping all models) (billing) | ... flash: ... (billing)`。
  ⇒ CLI 对话入口的参数/会话/agent 路由是通的，唯一阻塞就是欠费，不是代码缺口。
- 唯一阻塞：DeepSeek 欠费（`is_available=false`），所有模型路径无法真跑验证。

## 6b. 用户指出的第四条路：DeepSeek Harness 开源（2026-12-04 核实）

用户原话：「大哥，deepseek harness 都开源了，万物皆可 tool 插件化」。核实结论：

- **确有其事**：DeepSeek Harness (`dsh`) 2026-08-13 以 MIT 开源（v0.1 开发者预览），
  仓库 `github.com/deepseek-ai/deepseek-harness`，`npx @deepseek-ai/dsh web` 起 Web UI。
- **架构**：everything-is-a-plugin，底座 Cordis。模型/工具/技能/会话/沙箱/存储/Agent Loop/调度/UI 全是插件；
  插件间通过 service + event 协作，配置决定组合。文档入口：`docs/development.md`、`docs/architecture.md`、
  `docs/cookbook/extension-cookbook.md`、ADR 0009（capability seams）。
- **★ 与本系统最相关的一点**：工具调用是一条**可扩展流水线**——请求执行前经过 Hook → 审批 → 权限检查 →
  沙箱 → 超时控制，执行后经过结果改写 → 记录 → UI 渲染。PTC（程序化工具调用，模型写代码把多轮调用
  组合执行）里的代码及子调用**走同一条流水线，不能绕过审批与沙箱**。
  ⇒ 这才真正兑现「万物皆可 tool 插件化」且「增减不破坏」：扩展只加插件，安全在流水线上统一强制。
- **四种模式 = 四套插件组合**：标准 / PTC / 极简（只 shell+文件编辑，测模型裸能力）/
  创造（Agent 检查自身运行时、在内存试装插件、组合新模式）。
- **统一 append-only 事件流**：模型看到的一切（系统提示/推理/工具调用与结果/子 Agent 调度/上下文注入）
  进同一日志，支持轨迹检查、会话分叉、回放——与本系统 G11c「累积状态只能来自落盘」同向。

### 本系统的决策：借鉴流水线，不迁移运行时

理由（现场事实，非偏好）：

1. 本系统是 OpenClaw 派生的成熟 runtime（launchd/gateway/profile/tool-policy/memory/channel/8788 控制台都在跑），
   迁移到 Cordis = 重写整个 agent 运行时，违反"最小改动"与用户第 0 准则「没真跑就别修」。
2. 唯一阻塞仍是 DeepSeek 欠费：`node lcx.mjs agent --local --agent main` 实测 `All models failed ... billing`。
   换 harness 也解决不了没钱。
3. 用户要的能力（CLI 对话、审阅数据库、统计）本系统已具备（见第 6 节注册表 13 类工具、`lcx agent`），
   缺的是欠费与"tool 调用统一流水线"这层保证。

### 可借鉴的具体项（待办，未实现）

- 把本系统的工具调用收敛成统一流水线：Hook → 审批 → 权限 → 沙箱 → 超时 → 执行 → 结果改写/记录/UI，
  让新增工具只插插件、不各自实现安全。
- 借鉴 PTC 的「代码子调用走同一流水线」原则：本系统若加程序化调用，禁止绕过 tool-policy 与 OS 沙箱。
- 借鉴统一 append-only 事件流做轨迹可观测（本系统已有 finance 侧 append-only 账本，缺 agent 轨迹层）。

## 7. 待办（未实现，不要说成已做）

1. 修订 `finance-llm-autonomy-model.md` 第 41-45 行的旧 suggest/auto-edit/full-auto 描述。
2. 若要给界面 agent 开 shell 工具：先设计并实现 OS 级沙箱（至少 workspace-only + 网络关闭 + protected paths + fail closed）。
3. 每次改 `tools.*` / profile / MCP 配置后重跑 `runSecurityAudit` 并核对 0 critical。

## 2026-12-04 22:45 补记：GitHub openai/codex 最新更新对照（用户要求）

用户："让系统像 Codex 金融版本，CLI 对话有上下文、记忆、数据库，按 Codex 怎么做的来。看 GitHub 最新更新。"
以下来自 GitHub openai/codex 仓库现场（WebFetch，2026-12-04）：

### Codex 最近提交（与 CLI 对话相关）

- `02703997` (12-04, #65606)：`codex exec --json` 保留 `agent_message.phase`
  —— `commentary` / `partial_answer` / `final_answer`，SDK 暴露 `MessagePhase` 类型。
- `ec70888b` (12-04, #65701)：MCP Code Mode 保留完整 serialized resource 给 post-tool-use hooks，
  只有 tool logs/events/direct model responses 有界截断（防截断破坏 JSON/二进制资源）。
- `e14750e0` (12-01, #65038)：exit summary + resume hint（Ctrl+C 时保留恢复提示）。
- `9c671592` (07-08, #31500)：Code Mode hosted 默认启用（standalone host，可 opt-out）。
- `21e643d3` (12-02, #65173)：移除 `codex cloud` / `codex apply` 命令（命令面收缩）。

### 本系统对照（现场实测，不是推断）

| Codex 机制                 | 本系统对应                                                                                                                                         | 状态                             |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| 会话上下文                 | `~/.openclaw/agents/main/sessions/sessions.json` 11.5MB + 会话 transcript jsonl                                                                    | 已有                             |
| 记忆/检索层                | `~/.openclaw/memory/main.sqlite` 595MB、477/601 文件、1970 chunks、FTS ready；`node lcx.mjs memory search --agent main "finance trading"` 实测命中 | **已有且可用**                   |
| 记忆非真相协议             | `system-prompt.ts:64` memory_search 可替换检索层 + protected summaries + low confidence 声明                                                       | 已有（与 Codex 思路一致）        |
| agent_message.phase        | 本系统 `visible-answer-adoption-gate.ts` 有 `final_answer` 字段，但未在 CLI 输出暴露 phase                                                         | **缺字段**（体验层，不服务判据） |
| exit summary / resume hint | 无                                                                                                                                                 | 缺（体验层）                     |
| MCP Code Mode 完整资源     | 本系统 MCP 是行情源，无 Code Mode                                                                                                                  | 不适用                           |
| Code Mode hosted 沙箱      | 本轮已实现 copy-rw Docker 沙箱 + 安全验证器                                                                                                        | 已有等价 OS 级隔离               |

### 决策（按第0准则，不产出零件）

- 上下文/记忆/数据库：本系统**已具备且实测可用**，不需要照搬 Codex 重建——重建=产出零件。
- phase / resume hint：是 CLI 体验层字段，不服务「主体不停赚钱」，欠费下加了也无法真跑验证 → **本轮不做**。
- 唯一外部阻塞仍是 LLM 欠费：CLI 对话的三层底座都在，缺的是模型来理解指令。充值后用
  `node lcx.mjs agent --local --agent main --message "..."` 真跑，才是唯一算数的验证。
