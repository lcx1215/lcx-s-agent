# 金融子系统：宏观 / 中观 / 微观 / 哲学

一句话：**这是一个"超级 agent harness"——让一个天天烧额度的 LLM 在护栏内自己找数据、自己判断、自己记账、自己复盘，无人值守地跑。**

它不是"一堆功能"，而是一条**闭环**：每一层单独正确没有意义，**层与层接起来**才有意义。

---

## 1. 宏观（为什么存在）

### 1.1 六环闭环（系统的唯一骨架）

| 环             | 做什么                   | 证据（真实账本 / 模块）                                                                                                               |
| -------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| ① 数据进来     | 从注册表取行情/新闻/宏观 | `finance-market-collection-registry`、`finance-realtime-source-registry`                                                              |
| ② 落库         | 统一落成可回读的事实     | `bar-ledger_1.sqlite`、`fundamental-store_1.sqlite`、`research-samples.jsonl`、`intraday-ledger_1.sqlite`、`position-ledger_1.sqlite` |
| ③ 库回流决策   | 决策**只读自己记过的账** | `finance-trade-decision-review`、`finance-capability-dispatcher`、`finance-research-runner`                                           |
| ④ 决策落回     | 下单/拒单/执行安全写回   | `placed-orders.jsonl`、`execution-safety-*.jsonl`、`intraday-control-ledger_1.sqlite`                                                 |
| ⑤ 结果被评估   | 结算/反思/打分           | `research-scored.jsonl`、`daily-cycle-runs.jsonl`、`finance-reflection`                                                               |
| ⑥ 评估影响下次 | 规则/论文/调参回流       | `strategy-rule-ledger_1.sqlite`、`finance-tuning-lifecycle`、thesis 账本                                                              |

**判据**：不是"49 个工具 + 7 张表"，而是"这个 agent 能不能**读到自己上一次的结果**"。读错目录不报错 = 第六环其实是断的。

### 1.2 能力范式（对标 Codex / DeepSeek harness）

两条线同时增强：

- **LLM 自身**：更强模型、长上下文、**前缀缓存**（省钱不等于降智）、推理。
- **系统给它的"游龙"**：原生 tool calls、agentic 循环、工具面广度、上下文管理、**护栏内的自治**。

关键判断：**harness 的"游龙"能力已经存在（agent 路径 pi-ai），但最烧钱的金融链路仍跑单发 JSON**——这是要补的最大缺口。

---

## 2. 中观（五个子系统 + 它们的接缝）

```
A. Harness（运行时）      B. Finance（领域）        C. Orchestration（编排）
   pi-ai agent loop          research / trading         scheduler(4126行)
   tools / sessions          review / ledgers           research-run / workflow
   channels / gateway        reflection / tuning        capability dispatcher
        \                        |                          /
         \                       |                         /
          D. Config & Adapters  ----------------  E. Observability
             openclaw.json / credentials          model-request-trajectory
             quota policy / plists                deploy-receipts / retirement-ledger
```

**接缝（真正决定系统是否"通"的地方）**：

- A↔B：agent 工具能不能**原生**调到金融能力（当前只有 market-collection 工具接通）。
- B↔C：调度器能不能把"研究/夜审/盘中"三类工作**统一**喂给同一个研究/复核入口。
- C↔D：适配器是不是**一处构建**（当前分散在 ~6 处）。
- B↔E：每个决策是否留下**可回读**的账（六环的证据就在这）。

---

## 3. 微观（关键模块地图）

- **适配器三族**：`FinanceMarketCollectionAdapter`（新闻/EOD/宏观）、`FinanceRealtimeSourceAdapter`（实时报价）、`LogicalAgentModelAdapter`（模型）。前两者**同形不同注册表**——这是要合的地方。
- **编排**：`lcx-finance-scheduler.ts`（4126 行巨石）→ spawn `lcx-finance-research-run.ts` → `createFinanceModelWorkflow` → `configured-finance-model-adapter`。
- **能力入口**：`finance-capability-dispatcher.ts` 只覆盖 **3/10** 个 action，其余 7 个内联在复核执行器。
- **观测**：`model-request-trajectory.ts`（缓存命中/用量）、`deploy-receipts.jsonl`（上线证据）、`retirement-ledger.jsonl`（退役证据）。

---

## 4. 哲学（十条，每条都配一个真实反例）

1. **六环全通 > 六环各自正确**。反例：49 个 `finance_*` 工具 vs 7 张表，各自对，配合不起来。
2. **缺陷的共同形状是"每层都存在但没接起来"**。反例：persist 函数有测试无调用方 ⇒ 账本从未落盘。
3. **失败静默是最大的敌人**。"读不到"被吞成"没有观点"；`writeFileSync` 先 O_TRUNC 毁原件。
4. **护栏内游龙**。自由不等于拆门；金融有证据门/执行门/配额，游龙必须在场内。
5. **证据分层**。仓库状态 / 测试 / 构建 / 镜像 / 部署 / 运行时注册 / 路由 / 业务行为——只 claim 证据真正证明的那层。
6. **不臆造缺陷**。动手修之前先证明它真的坏了；修一个不存在的问题 = 破坏。
7. **"读不到" ≠ "不存在"**。判"某源没观点"前先确认它**拿到数据了**。
8. **单一 owner / 单一来源**。同一处逻辑不写双保险，否则单独变异任何一处都不变红。
9. **配置即授权边界**。模型只能传名字，不能传凭据；`models.proxy`/`tools` 的声明就是权限。
10. **已证伪的"缺陷"不要修**。幂等防重放已证伪；`finance-reflection` 只报不硬纠正是**有意设计**（硬纠正 ⇒ 分数变好但判断不变 = 假学习）。

---

## 5. 位置调整（把"电箱"变成"有标签的配电盘"）

- **Phase 1（低风险，行为不变）**：一个 `buildFinanceAdapterCatalog()` 统一构建 collection+realtime 适配器，把 ~6 处构造点收敛。
- **Phase 2（中风险）**：剩余 7 个能力挪进 `dispatchFinanceCapability`，让"每个能力一个入口"成立。
- **Phase 3（高风险）**：4126 行调度器拆成 `cycle / intraday / night / spawn / watchdog`。

**纪律**：每阶段测试全绿才进下一步；Phase 3 期间不动 `src/`（构建与编辑不可并发）。
