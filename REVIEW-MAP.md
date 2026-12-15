# REVIEW-MAP — 审阅驾驶舱索引（按需读取，不是准则）

用途：四类审阅任务触发时读本卡 → 按清单精确读取，不凭记忆猜"该读哪个文件的哪一段"。
本卡**不进自动注入**，只在审阅开始时主动 Read，所以不增加常驻上下文成本。

## 0. 每次审阅前必做（3 条，1 分钟）

- 用户级 `MEMORY.md` 注入会**截断尾部**（实测在第 0.6 条处截断）：需要完整规则时显式读全文，
  **勿以为"注入到的就是全部"**。本卡第 4 节列了被截断的后半段清单。
- 判据状态看 `ORIENTATION.md` §3（带时间戳）——**每次重测，不继承读数**；资金判据现场查
  `GET https://api.deepseek.com/user/balance` 的 `is_available`。
- 开局闸门：`【判据】→【本轮动作】→【距离】`；收尾两行：『本轮层位』+『判据状态』。

## 1. 全系统一致性审阅

- 必读：`AGENTS.md` 的 structural failure modes + "How to read the owner's instructions"；
  `ORIENTATION.md`（当前断点 + do-not-redo）。
- 疑似 bug 时**先读** `ops/architecture/SYSTEM-COHERENCE-CONTRACT.md`：先判"有意设计还是坏掉"，
  再决定修不修——这是防误修的闸门，不是为了给零产出找解释。
- 现场读数：`launchctl print gui/501/<label>`、两个 `runtime-identity.json`、`git status -sb`、
  `git ls-remote origin refs/heads/main`。**pid 与身份文件必须同一条命令连读**（冲突信号闸门）。
- 不读：`src` 全量（~5398 文件 / 百万行级）。按线索单点 Read，不铺开。

## 2. 交易逻辑性审阅

- 必读：`memory/finance-system-map.md`（G1-G10 + §7 恢复）；项目 `MEMORY.md` 的
  §金融 / §全系统判决 / §车道 三节。
- 按需单点：`finance-execution-safety.ts`、`finance-daily-cycle.ts`、`finance-risk-budget.ts`、
  `finance-outcome-feedback.ts`——只读被怀疑的那一段，不整文件通读。
- 现场读数：`state/finance/thinking-cycle-<date>.json`、`trade-journal.jsonl`、余额 endpoint。
- 三个已知陷阱（别再当新缺陷）：价格**未复权**（拆股跳变 −50%/+183%）；旧日志 `vol18 not active`
  是 10-24 的；`stale_or_invalid_collection_provenance` 是有意标 needs_review，不是静默丢弃。

## 3. 全体 harness 性审阅

- 必读：项目 `MEMORY.md` 的 §让系统"工作起来" / §路径·持久化·环境。
- 现场：`launchctl`、身份文件、8788 端口、日志 mtime。**进程活着 ≠ 加载新代码**（看 gitHead）；
  **提交 ≠ 上线**（看重启）；serve 与 scheduler 各加载一份 src，版本可不同。
- 证据分层：仓库状态 / 测试 / 构建 / 部署 / 运行时注册 / 路由 / 业务行为，只 claim 证明的那一层。

## 4. 驾驶舱沟通审阅（我怎么和你说话）

- 身份文件已在注入中：`SOUL.md`（证据/边界/不表演）、`IDENTITY.md`、`USER.md`。
- 用户级 `MEMORY.md` **注入被截断**，后半段需显式读全文，重点：
  强制规则 1-9（先查前提 / 不臆造缺陷 / 保留现场 / 大胆用工具 / 证据分层 / 主动防歧义）、
  改源码硬纪律、根因 8 条、元规则"字面信号≠它字面说的那件事"、机器环境事实、
  知识库读取法、沟通风格。
- 沟通规则：结论先行 → 结构化理由 → 限制 → 下一步；篇幅与"判据动没动"成正比；
  判据仍 0 时产出压到最小，不用"全绿/能力就绪"包装成进展。
