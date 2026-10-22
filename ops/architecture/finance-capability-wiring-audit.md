# 能力接线审计清单（2026-10-22）

目的：把「能力已经存在、但某条链路拿不到」的断点全部列清楚，再动手。
每条断点都给证据（文件:行），不给推测。

## 一、能力盘点（客观数量）

| 层                          | 数量  | 证据                                                                            |
| --------------------------- | ----- | ------------------------------------------------------------------------------- |
| 工具文件总数                | 135   | `src/agents/tools/*.ts`（不含测试）                                             |
| 金融工具                    | 约 60 | `finance-*.ts`                                                                  |
| `quant_lab` 动作            | 23    | `src/agents/tools/quant-lab-tool.ts` 的 action 列表                             |
| 数学模块文件                | 4     | `quant-math-advanced` / `-foundations` / `-pair-spread` / `-regime`（本轮新增） |
| `financial_capability` 模块 | 9     | `createFinanceTradeReviewFinancialCapabilities` 的返回数组                      |
| 复核数学动作白名单          | 5     | `MathEvidenceRequestSchema`（`finance-trade-review-evidence.ts:110`）           |

## 二、三层链路接线现状

| 链路             | 入口文件                           | 数学动作  | `quant_lab`                   | `financial_capability` | 账本/工具               |
| ---------------- | ---------------------------------- | --------- | ----------------------------- | ---------------------- | ----------------------- |
| **复核**（盘中） | `finance-trade-decision-review.ts` | ✅ 5 个   | ❌ 仅 schema 已加，执行未实现 | ✅ 9 个                | ✅ artifact_search/read |
| **研究**（日度） | `finance-research-runner.ts`       | ❌ 无通道 | ❌ 0 次引用                   | ❌                     | ✅ 部分                 |
| **夜间复盘**     | `finance-night-review-context.ts`  | ❌ 仅透传 | ❌ 0 次引用                   | ❌                     | ⚠️ 透传                 |

## 三、断点清单（按影响排序）

### D-01 研究链路没有数学证据通道

- 证据：`grep evidenceRequests src/agents/finance-research-runner.ts` → **0 命中**
- 影响：研究只能用 prompt 里写的工具名，无法主动请求 `z_score`、`correlation_test` 等
- 后果：用户举例的「加密货币 vs 指数找关系」在研究阶段**做不到**，只能靠模型口述

### D-02 夜间复盘没有数学证据通道

- 证据：`finance-night-review-context.ts:613` 只是**透传** `call.evidenceRequests`，无定义、无执行
- 影响：夜间复盘无法用统计方法验证白天的判断

### D-03 `quant_lab` 的 23 个动作对三条链路都不可见

- 证据：`grep quant_lab` → 复核 1 处（仅 artifact owner 正则）、研究 0、夜间 0
- 影响：组合优化、BL、Cornish-Fisher、Newey-West、Jarque-Bera、ACF/PACF、回归诊断、
  伪回归检验、Lead-Lag、事件研究、**HMM 状态识别**全部闲置

### D-04 复核的数学动作是硬编码 5 项白名单

- 证据：`finance-trade-review-evidence.ts:110` `z.enum([...5 项])`
- 状态：本轮已加 `"quant_lab"` 到 enum 并新增 `quantAction`/`quantArgs` 字段
- **未完成**：执行层（`1466` 附近的分支）没有 `quant_lab` 的实现分支 → 请求会被 schema 接受但无处执行

### D-05 `financial_capability` 的 moduleIds 是领域枚举，装不下数学动作

- 证据：`FinanceTradeReviewFinancialCapability.moduleIds: readonly FinanceBrainModuleId[]`
- 影响：`quant_lab` 的 action 无法通过 `financial_capability` 通道表达
- 结论：**数学操作与领域模块是两条不同通道，不能合并**（不是缺陷，是设计边界）

### D-06 研究的 `evidenceRequests` 只在 prompt 文本里存在

- 证据：研究 prompt 描述了 `{schemaVersion,evidenceRequests:[{candidateId,action}],hypothesis}` 契约，
  但 `finance-research-runner.ts` 无对应 schema、无 handler
- 影响：模型按 prompt 返回该形状时，**没有执行者**

### D-07 工具数量与可用数量严重不匹配

- 证据：135 个工具文件 vs 复核可用 9 个模块 + 5 个动作
- 说明：这不是"工具坏了"，是**调度层只接了一小截**

## 四、目标形态（用户要求：一个通用入口 + 一个调度器）

```
                    ┌─────────────────────────────┐
                    │  统一能力调度器（单点）        │
                    │  dispatch(capability, args)  │
                    └──────────────┬──────────────┘
        ┌──────────────┬───────────┼───────────┬──────────────┐
        ▼              ▼           ▼           ▼              ▼
   quant_lab      financial_    finance_*   artifact_      ledger_read
   (23 动作)      capability    工具(60)    search/read    (6 类账本)
                  (9 模块)
        ▲              ▲           ▲           ▲
        └──────────────┴───────────┴───────────┘
                      三条链路共用
              ┌──────────┬──────────┬──────────┐
              │  复核     │  研究     │ 夜间复盘  │
              └──────────┴──────────┴──────────┘
```

**统一入口的三条硬要求**：

1. **一份 schema**：`quant_lab` / `financial_capability` / `finance_*` 走同一个请求类型
2. **一个执行器**：`dispatch()` 按 `capability` 路由，不在每条链路重复实现
3. **统一作用域校验**：候选/标的/账户/时间窗的边界只在 dispatcher 里判一次

## 五、建议实施顺序（每步可独立验证）

| 步  | 内容                                       | 验证方式                                       |
| --- | ------------------------------------------ | ---------------------------------------------- |
| 1   | 复核执行层补 `quant_lab` 分支（D-04 收尾） | 手动发一个 `hmm_regime` 请求，看返回           |
| 2   | 抽 `dispatch()` 到共享模块                 | 复核现有 5 个动作改走 dispatcher，行为不变     |
| 3   | 研究接入 dispatcher（D-01/D-06）           | 研究日志出现 `evidenceRequests` 执行记录       |
| 4   | 夜间接入 dispatcher（D-02）                | 夜间复盘日志出现同一入口                       |
| 5   | prompt 层统一说明可用能力                  | 三条链路的 prompt 从同一常量生成，不再各写一份 |

## 六、不打算改的（有意设计，非缺陷）

- **`MathEvidenceRequestSchema` 的 `.strict()`**：拒绝未声明字段是有意的边界
- **`financial_capability` 与数学动作分离**：领域模块 vs 数学操作，语义不同
- **append-only 账本**：见 `ops/architecture/finance-ledger-growth.md`
- **`TEMP TABLE broker_append_lookup`**：保证索引与链一致，代价是启动扫描

---

# 第二轮审阅（2026-10-22 15:25）：数学之外的全部能力

## 数量对比

| 项                                  | 数量   |
| ----------------------------------- | ------ |
| 工具总数（`finance_*` / `quant_*`） | **51** |
| 复核可用 action                     | **9**  |

复核的 9 个 action：`artifact_search`、`artifact_read`、`broker_fill_feedback`、
`daily_closes`、`returns_from_levels`、`pair_spread_diagnostics`、`financial_capability`（9 模块）、
`market_collection`、`quant_lab`（23 动作）。

## 逐项判定（`grep` 在 `finance-trade-review-evidence.ts` 中的引用数）

| 能力                                | 引用  | 判定                                                                    |
| ----------------------------------- | ----- | ----------------------------------------------------------------------- |
| `finance_chart_analysis`            | **0** | **真缺口**：图形形态/量价结构完全不可用                                 |
| `finance_reflection_read`           | **0** | **真缺口**：无法读自己的历史反思                                        |
| `finance_calibration_read`          | **0** | **真缺口**：无法读自己的校准记录                                        |
| `finance_outcome_ledger_read`       | **0** | **真缺口**：无法读历史结果账本                                          |
| `finance_position_ledger_read`      | 0     | 非缺口：packet 已含 `positions`/`equity`/`accountEconomics`（9 处引用） |
| `finance_thesis_ledger_read`        | 1     | 非缺口：`artifact_search` 覆盖历史论点                                  |
| `finance_strategy_rule_ledger_read` | 0     | 非缺口：策略规则由 packet 的 `strategyBinding` 提供                     |
| `finance_source_health_read`        | 0     | 非缺口：诊断信息，不参与单笔决策                                        |

## 结论：真正的缺口是 4 个，都属于"从经验学习"这一类

`chart_analysis` / `reflection_read` / `calibration_read` / `outcome_ledger_read`
共同决定一件事：**模型能不能看见自己过去做得怎么样**。

现在的状态是：复核能看到「当前行情 + 当前账户 + 当前策略」，
**看不到「上次类似情况下我判断对了没有」**。
这不是数学能力问题，是**记忆回灌**问题——而"LLM 增强交易能力"恰恰最依赖这一环。

## 建议（按性价比排序）

1. **`outcome_ledger_read` + `reflection_read`**：接入成本最低（只读账本，工具已有），
   收益最直接（模型能看到真实结果与反思）。作为 `artifact_search` 的并列 action 接入。
2. **`calibration_read`**：同上，让模型知道自己的历史校准偏差。
3. **`chart_analysis`**：收益高但成本也高（要定义输入形状与输出契约），单独评估。

**接入方式**：复用现有 `artifact_*` 的只读模式——**只新增读取权，不新增执行权**。
