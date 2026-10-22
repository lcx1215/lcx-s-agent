# 持仓账本的增长约束（`position-ledger_1.sqlite`）

面向后来者的说明：这张表**为什么大**、**为什么不能删**、**什么时候才该动**、**动了怎么验**。

## 现状（2026-10-22 实测）

| 项                            | 值                                         |
| ----------------------------- | ------------------------------------------ |
| 文件                          | `state/finance/position-ledger_1.sqlite`   |
| 大小                          | 约 1.8 GB                                  |
| `finance_broker_history` 行数 | 75,106（`sequence` 1..75106 连续）         |
| 单行 `body` 平均              | 约 23 KB                                   |
| 增长                          | 约 54 MB/天（161 订单 × 约 14 次对账/天）  |
| `freelist_count`              | 0（空间全是真实数据，**VACUUM 回收不了**） |

**这不是 bug**：每次对账写一份全量订单快照，是当前对账模型的直接结果。

## 为什么不能"删掉旧数据"

`finance_broker_history` 是**哈希链**：

- 每条记录 `body.previousRef` 指向**上一条记录的 `ref`**
- `ref` 由 `previousRef` + body 计算得出

删除任意**前缀**都会让新的首行指向一条已不存在的记录，服务启动即报：

```
Error: broker history chain mismatch
```

**这是一次真实事故（2026-10-22 14:37）**：归档脚本删掉前 60,089 行后链断裂，
1 分钟内从备份恢复。脚本现已加入边界校验并直接 `ABORT`。

**结论：append-only 哈希链结构上不可裁剪。** 不要尝试"删前缀"、"改 previousRef"、
或"重算 ref"——后者会改动全部后续记录，等于伪造历史。

## 什么时候才该动

三个判据，**任一**出现再评估：

1. 进程启动时间 > 30 秒（启动时会 `CREATE TEMP TABLE broker_append_lookup` 重建去重索引，扫全表）
2. 磁盘剩余 < 20 GB
3. 单次对账耗时明显上升（基线约 1.2 秒）

按当前增速，第 1 条大约 6–12 个月后出现。**在判据触发前不要动它。**

## 正确的改法：按月分库，不是裁剪

1. 新数据写入 `position-ledger-YYYY-MM.sqlite`，跨月切换
2. 旧库转为只读，**保持完整链**
3. 查询层聚合多个库（`readFinancePositionRecords` 等读取入口需要支持多库）
4. **不要**跨库续链：每个库是独立的完整链，从 `sequence=1` 开始

## 如果将来确实要迁移，验证要点

**验证"最容易被破坏的契约"，不是"最容易验的量"。**

本次事故的根因不是脚本写错，是**验证设计错**：只校验了「行数一致 + 随机抽样 93 条内容一致」，
随机抽样恰好没覆盖到边界那条，于是链断裂被漏掉。

正确的最小校验集：

1. **边界连续性**：`seq=cutoff+1` 的 `previousRef` 必须等于 `seq=cutoff` 的 `ref`
2. **链尾一致**：`MAX(sequence)` 的 `ref` 与迁移前相同
3. **行数 + 首尾序列**：`COUNT(*)`、`MIN(sequence)`、`MAX(sequence)`
4. **触发器数量**：迁移后 `finance_broker_history` 上必须有 2 个触发器（no_update / no_delete）
5. **抽样内容**：仅在上述四项通过后才作为补充

## 相关文件

- 归档工具：`scripts/operator/lcx-finance-ledger-archive.py`（含链边界护栏，默认会拒绝裁剪）
- 表与触发器定义：`src/agents/finance-position-ledger.ts`（`finance_broker_history` 建表 + `no_update`/`no_delete` 触发器）
- 链校验：搜索 `broker history chain mismatch`
