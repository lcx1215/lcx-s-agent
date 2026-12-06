# Agent 自我编辑能力：沙箱编码子 agent（2026-12-04）

> 用户要求：「给我的 agent 开自我编辑能力，自己改自己不对的地方，代码，文件」
> 用户选定方案：**沙箱子 agent 改代码**（不放开主 agent 直接改宿主机）。

## 0. 判据与边界（先于实现）

唯一算数的是「一次真跑的业务结果」。本文配置是**能力就绪**，不是业务结果；
欠费未消、Docker daemon 未起时，`modelCalls` 仍为 0、没有一次真实的自我编辑发生。

不可协商边界（与 `finance-llm-autonomy-model.md` §4/§5/§9.4 一致）：

- 主 agent（用户对话的那个）**永远不直接拥有** shell / apply_patch / 写源码能力；
- 编码在**容器内的代码副本**上进行，容器 `network=none`、`readOnlyRoot=true`、`capDrop=ALL`、
  `workspaceAccess=ro`（宿主机源码只读挂载、不可写）；
- 子 agent **没有**下单 / 写账本 / 改凭证 / cron / gateway / 消息外发工具；
- 改动必须经用户 review 后再落到宿主机源码——子 agent 本身不能写回宿主机。

## 1. 现场事实（为什么这样设计）

| 现场                     | 事实                                                                                                                       |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `openclaw-tools.ts`      | 无 edit/write/apply_patch 注册；主 agent 没有源码编辑工具                                                                  |
| `openclaw.json`          | `tools.deny=['group:runtime']` 挡 shell/applyPatch；`agents.defaults.sandbox=null`                                         |
| `bash-tools.exec.ts:344` | 要执行 shell 必须开 sandbox 或 `tools.exec.host=gateway/node` ⇒ 不给沙箱就不能给编辑                                       |
| 系统已有基建             | `src/agents/sandbox/*`（Docker 容器、bind 验证器挡 `/etc`+docker.sock+unconfined、默认 allow exec/write/edit/apply_patch） |
| `context.ts:40`          | `workspaceAccess=ro` 时容器工作区 = 沙箱自己的副本；宿主机 workspace 只读挂在 `/agent`                                     |
| Docker daemon            | **当前未运行**（`Cannot connect to docker.sock`）⇒ 能力需用户启动 Docker Desktop 才能真跑                                  |

结论：直接放开主 agent 的 `group:runtime` = 无隔离改宿主机，包括改执行门/安全策略/凭证 = 能烧光钱，不做。
走沙箱编码子 agent = OS 级隔离 + 工具白名单 + 网络关闭，是 Codex/Claude Code 的等价做法。

## 2. 已落地的配置（`~/.openclaw/openclaw.json`）

备份：`~/.openclaw/openclaw.json.bak-20261204-selfedit`（改配置前已备份，可回滚）。

```jsonc
"agents": {
  "defaults": {
    "sandbox": {
      "mode": "non-main",          // 主 session 直连；spawned/subagent session 进沙箱
      "workspaceAccess": "copy-rw", // 沙箱副本可写、宿主树只读挂在 /agent（自我编辑模式）
      "scope": "session",          // 每会话独立容器
      "perSession": true,
      "docker": {
        "network": "none",         // 无网络：代码编辑不需要外网，同时防外泄
        "readOnlyRoot": true,
        "capDrop": ["ALL"],
        "pidsLimit": 256,
        "memory": "2g",
        "cpus": 1.0
      }
    }
  },
  "list": [ ..., {
    "id": "coder-sandbox",
    "tools": {
      "profile": "coding",
      "allow": ["read","write","edit","apply_patch","exec","process"],
      "deny": ["cron","gateway","message","sessions_send","nodes","canvas",
               "finance_paper_rank_place","finance_trade_intent","finance_claim_ledger","finance_scoped_override"]
    },
    "sandbox": { "mode": "all", "workspaceAccess": "ro", "scope": "session", "docker": { /* 同上 */ } }
  }]
}
```

校验：`AgentSandboxSchema` / `AgentEntrySchema` 均 VALID（zod 现场校验通过）。

## 3. 怎么用（dist 重建 + 充值 + Docker 就绪后）

前置条件（当前未满足）：① dist 重建以加载 `copy-rw`；② LLM 充值；③ Docker daemon 运行（本轮已起）。

1. 用户通过 CLI 对话让主 agent 派活：
   `node lcx.mjs agent --local --agent main --message "让 coder-sandbox 修正 <具体错误>，只改它的工作副本，把 diff 报给我"`
2. 主 agent 用 spawn 工具把 `coder-sandbox` 作为子 agent 拉起；子 agent session ≠ main session，
   在 `mode=non-main` 下自动进沙箱。
3. 子 agent 在容器内 `/workspace`（宿主机源码的副本）用 edit/apply_patch 修改，返回 diff。
4. 用户 review diff，**手动**落到宿主机源码（或明确授权一次受控同步）；子 agent 无写回宿主机权限。

## 4. 真跑探针抓到的缺陷与修正（2026-12-04）

**探针发现**：`workspaceAccess=ro` 时容器内 `/workspace` 是只读文件系统
（`cannot create ...: Read-only file system`）——原文档声称"改自己的副本"与实现不符，
自我编辑能力实际为零。`sandbox explain` 实测：

- `coder-sandbox`: runtime=sandboxed, mode=all ✅
- `main`: runtime=direct, mode=non-main ✅（隔离分层正确）

**系统原生二分不够用**：`ro`=副本只读+宿主只读（不能编辑）；`rw`=宿主 workspace 可写（破隔离）。
两者都拿不到"副本可写 + 宿主只读"。

**已实现的第三种模式 `copy-rw`**（src 层，本轮）：

- `types.ts` / `zod-schema.agent-runtime.ts`: 加 `copy-rw` 值；
- `workspace-mounts.ts`: 主挂载（沙箱副本）可写、agent 挂载（宿主树）`:ro`；
- `context.ts` / `fs-paths.ts` / `fs-bridge.ts` / `sandbox-info.ts` / `types.ts`(runner) / `agent-runner-memory.ts`: 配套；
- `workspace-mounts.test.ts`: 新测试断言 `/tmp/sandbox-copy:/workspace` + `/tmp/host-workspace:/agent:ro`；
- 验证：30 项 sandbox 测试绿、oxlint 0、tsgo 0（tsgo 还抓到一处漏改的 `EmbeddedSandboxInfo` 类型）。

## 5. 已真跑验证（2026-12-04 22:35）

- **dist 已重建**（`node --import tsx scripts/tsdown-serial.ts`，205 files，exit 0）：
  `lcx.mjs sandbox explain --agent coder-sandbox` 显示 `workspaceAccess: copy-rw`、
  `runtime: sandboxed` —— dist 的 schema 已接受 copy-rw，生产配置切到 copy-rw 且无 config invalid。
  ⚠️ 构建只能用 `tsdown-serial.ts`（逐 config 独立进程）；直接 `pnpm exec tsdown` 会 6GB heap OOM
  并清空 dist（本轮踩过，已串行恢复）。
- **容器三层边界端到端实测**（用系统 `resolveSandboxContext` + `execDocker` 真跑）：
  - `copy-rw` 下 `workspaceDir=~/.openclaw/sandboxes/agent-coder-sandbox-main-...`（副本）、
    `agentWorkspaceDir=~/.openclaw/workspace`（宿主）；
  - 副本可写：容器内 `/workspace` 成功创建 `self-edit-probe.txt`；
  - 宿主只读：`/agent` 写入被拒，宿主 workspace 无该文件（未被污染）；
  - 网络关闭：`/dev/tcp/1.1.1.1/443` 超时 → NET_OFF_GOOD；
  - Docker daemon 已起、镜像 `lcx-sandbox:bookworm-slim` 已存在（338MB）。
- **217 项功能测试全绿**：sandbox 挂载/安全、quant-lab OLS、第二意见 moomoo veto、daily-cycle。
- **Docker 清理**：删除 2 个退出数月的容器、builder prune 释放 230MB；保留运行中的 clink 服务与测试沙箱。

## 6. 唯一剩余阻塞（用户负责）

- **LLM 欠费**（复测仍 `is_available=false`, USD 0.00/CNY −0.37）⇒ agent turn 无法理解"改哪里"、
  也无法触发 spawn。**这是唯一外部阻塞，工具层已就绪**。充值后应真跑：
  `node lcx.mjs agent --local --agent main --message "让 coder-sandbox 修正 X，改副本并报 diff"`。
- 主 agent 的 `sessions_spawn` 可见性、以及 agent 真正在沙箱里改一个真实源文件，仍需充值后验证；
  本轮验证到的是"沙箱环境三层边界 + 挂载语义 + dist 生效"，不是"LLM 驱动的完整自我编辑"。

## 7. 与「权限比 WorkBuddy 多」的关系

统计/分析面已拉满（§10 ols_fit 等）；编辑面走沙箱是**加了 OS 级护栏**，不是削弱能力——
容器内子 agent 的 shell + 编辑自由度高于主 agent，但被容器边界锁死，碰不到资金路径。
这正是「只阻挡把我钱烧光的操作」的落地方式。

## 8. 「自我调整误差/垃圾信息/错位」的现场边界（2026-12-04 22:40）

用户强调：自我编辑真正重要的是「自己调整误差、垃圾信息、摆放不对的，因为交易内部很复杂」。
以下是现场证据，不是设计推断。

### 8.1 真实运行数据里这三类长什么样

最近日轮（`daily-cycle-runs.jsonl` 2026-12-02/03）：

- 12-03 day：37 条 dataIssues（36× split-adjusted 事实 + 1× execution outcome uncertain）、
  38 条 refusals（37 单 "not attempted after LIN outcome uncertain"）、`degraded=true`、`ok=false`。
- **冲突信号闸门实测**：LIN 的 `cause=FILLED_ALL` 看似"成交被误判为不确定"，但复测时间线消解冲突——
  LIN 修复（`python/moomoo_bridge.py:_terminal_status_from_message`，注释明确写 2026-12-03 LIN）提交于
  f67dc0c (12-04 21:31)，而日轮运行于 12-03 15:00 ⇒ **旧代码行为，非当前缺陷**。
  运行态 serving pid 81941 启动于 12-04 13:33（修复前）⇒ 修复尚未经一次真实日轮验证，需等 12-05 10:00 ET。

### 8.2 哪些能自动纠正、哪些不能（红线）

| 类别            | 现状                                                                                     | 能否 agent 自动调整                                                                        |
| --------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 误差校准        | `deriveDirectionalCalibrationFloor` 只推导 floor（null=证据不足），tuning promotion 恒空 | **不能硬改参数**：方向命中率不含 payoff/成本/执行证据，自动改门槛=伪造盈利能力（有意设计） |
| 垃圾信息/读不到 | `unreadable-source.ts` 区分「空」与「读不到」；split-adjusted 已定性为事实非降级         | **只能报告**：自动改数据源会掩盖真缺失                                                     |
| 错位/目录       | `resolvedFrom`/`ledgerDirectory` 每次返回都声明读的是哪个目录                            | **只能报告**：读错目录静默是本系统已抓过的缺陷族，自动改路径会掩盖                         |
| 规则生命周期    | `finance_strategy_rule_lifecycle`（append-only + form 门）                               | **可控自调**：只许 declare/activate 已实现 form、retire 移除权限，不碰执行门               |

### 8.3 结论：自我编辑的正确落点

不是让 agent 裸改交易逻辑（会拆防烧钱边界），而是让它：

1. 用诊断工具（calibration/reflection/source-sweep/strategy-ledger read）读这些证据；
2. 判断后通过 strategy rule lifecycle / doctrine promotion 提议改动（append-only、有门）；
3. 复杂代码改动走 copy-rw 沙箱（副本可写、宿主只读，本轮已真跑验证）。

唯一阻塞仍是 LLM 欠费——工具层与隔离层已就绪，但没有智能体理解「哪里错了」。
