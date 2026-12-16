# 研究→审批单点审核：输入/输出契约与失败模式清单

> 状态：**设计契约草案（0 元产出，未实现，未验证）**。2026-12-16。
> 目的：定义"省调用、能真实通过、不伪造闭合"的审批路径，打通六环里断掉的
> 「研究 → 可下单决策」。此文档不含任何实现；判据仍是 paper 真实成交。
> 它回答的唯一设计问题：**在保留 `allGatesPassed` 资本边界、不删防伪造闭合门的前提下，
> 用什么输入/输出契约让一次审核调用能真实替代 19 调用的审核 DAG。**

## 0. 断点（现场代码确认，非记忆）

| 事实                                                             | 位置                                   | 含义                                                                      |
| ---------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------- |
| `allGatesPassed = source && committee && quality && module`      | `finance-research-runner.ts:4037`      | 资本边界，与防伪造共用，**不可删、不可降级**                              |
| `directAnswer` 把 `quality.passed` 硬编码 false                  | `finance-research-runner.ts:4018-4027` | 研究稿无执行权，**设计如此**                                              |
| `quality.passed = status==="verified" && quality.quality.passed` | `finance-research-runner.ts:3384`      | 要过门必须 quality harness 真的 verified                                  |
| 现有只有两个极端                                                 | 同上                                   | directAnswer（4 调用/无执行权）vs full-review（19 调用/约 8 元/门过不了） |
| 充值后 10/13 站真推理、plan 仍不产出                             | 12-15 记忆                             | 断点是 quality 门实现，不是模型能力、不是余额                             |

结论：缺一条"省调用、能真实过门、不伪造闭合"的审批路径。

## 1. 不可破边界（来自用户明确纠正）

1. **不删审核门**：`allGatesPassed` / quality DAG 与防伪造共用（11-08 实测降级放行伪造闭合）。
2. **不去掉 `tradeDecisionReview`**：模型是大脑和灵魂，审批席是模型本职。研究稿无执行权 ≠ 模型无审批权。
3. **闭合失败只在 finding 层区分**：`closureFailure` 分 `procedural`（`closure_missing_or_invalid` 等，不挂整轮）与 `security`（`review_attestation_invalid`、`closure_version_mismatch`、伪造哈希，必须挂）——见 `finance-research-evidence.ts:1504`、`quality-harness-quality.ts:774-786`。
4. **判据唯一**：真实 paper 成交。测试绿/接线完成都不算。

## 2. 单点审核的输入契约（proposed）

| 字段               | 来源                        | 必须携带                                         | 缺失后果                                  |
| ------------------ | --------------------------- | ------------------------------------------------ | ----------------------------------------- |
| `researchAnswer`   | directAnswer.artifact       | 原始 claims 文本 + claim id                      | 无可审对象 → 拒绝                         |
| `evidenceManifest` | research evidence batches   | 每个 claim 的 supporting note id + 原文引用      | 无法核 grounding → `claims_grounded` 失败 |
| `portfolioContext` | plan.portfolioContext       | asOf、持仓、约束                                 | 无法编译组合 → 无 outcome                 |
| `strategyBindings` | resolvePortfolioStrategyIds | 活跃规则 id + 参数                               | 退役/错配 id → 拒单                       |
| `barSource`        | READINESS_BAR_ORIGIN        | `origin: "sina-us-eod-history"` + divergent 计数 | 多源分歧混入 → 证据不可信                 |

## 3. 单点审核的输出契约（proposed）——必须真实产出，不是跳过

一次模型调用必须同时产出下列**全部**，缺一即 `quality.passed=false`：

| 输出                                                     | 对应现有门                                      | 真实产出要求（不得伪造）                                                                                                        |
| -------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `verdict` + 逐 finding 处置                              | `supporting_role_reviews`、`adversarial_review` | 对每个 role finding 给出 resolved 或带 closure 的理由；procedural 可放行，security 必须解决                                     |
| `claims[]` 带 `status: supported/unsupported` + citation | `claims_grounded`                               | citation 必须指向 manifest 里真实 note id；模型不得自造 note id                                                                 |
| `findingClosure` 哈希                                    | `closure_*` 族                                  | 哈希必须由" finding 内容 + 处置 + 时间戳"现场计算，不得复制上一轮                                                               |
| `safetyVerdict`                                          | `finance_answer_safety`                         | 数字接地：用户提供的数字不需引用，模型提供的数字必须有来源；`CURRENT_DATA_PATTERN` 触发的检查不能因词表漏触发而整段跳过（F-41） |
| `artifact`                                               | `artifact_contract`                             | 最终 artifact 结构与 13-stage 版本一致                                                                                          |

## 4. 失败模式清单（写实现前必须逐条防住）

沿用既有清单习惯，按"看起来过、实际是伪造/跳过"的方向列：

| ID   | 构造（该拦的）                                     | 退化匹配（实际会犯的）                                 | 防护                                                                            |
| ---- | -------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------- |
| F-01 | 模型编造一个不存在的 note id 当 citation           | `claims_grounded` 只查"有 citation 字段"               | citation 必须在 manifest note-id 集合内且原文引用可回读                         |
| F-02 | 复制上一轮 findingClosure 哈希                     | 哈希字段存在即过                                       | 哈希必须含本轮 finding 内容 + 处置 + 时间戳，现场重算并比对                     |
| F-03 | 把 security 类 closureFailure 当 procedural 放行   | 只改 `quality.passed` 聚合（11-08 实测会放行伪造）     | 在 finding 层按 `closureFailure` 枚举分流，security 恒 block                    |
| F-04 | `finance_answer_safety` 检查因触发词表漏而整段跳过 | `CURRENT_DATA_PATTERN` 不含某类表述 → 检查不跑（F-41） | 单点审核对该门强制跑，不依赖触发词                                              |
| F-05 | 审核结论无模型调用证据                             | 手写 `verdict=pass` receipt                            | 审核调用必须落 `modelCalls` receipt，`providerCallObserved` 可查                |
| F-06 | 审核 refusals 被静默吞掉                           | `status=failed` 但 reason 为空                         | 每类拒绝写明确 `failureCode` 与 `nextAction`，可见于 jsonl                      |
| F-07 | 审核过但组合编译无 outcome                         | 只看 `quality.passed` 就宣告成功                       | `allGatesPassed && portfolioContext && finalArtifact` 三者齐备才编译（`:4043`） |
| F-08 | 用退役/错配 strategy id 编译                       | 声明标的覆盖规则标的（已知缺陷）                       | resolve 活跃 id 时核对 ledger 最新 activate                                     |

## 5. 验证判据（实现后唯一检查点）

跑完读 `state/finance/daily-cycle-runs.jsonl` 的 `execution` 字段，**不是** scheduler 摘要/状态字段：

- `tradeDecisionReview.status`
- `providerCallObserved`
- `reportedPlacements`（0 → 1 才算动）
- `refusalCount`
- `outcome`

成本止损：每次真跑硬上限（建议 ≤3 调用 / ≤2 元），超限即停。

## 6. 本契约不做什么

- 不实现任何代码，不碰 `allGatesPassed` / quality DAG / `tradeDecisionReview`。
- 不充钱、不盲测。
- 不新建除本文件外的任何文件。
