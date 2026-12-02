# Moomoo API 接口能力清单（交易类）

> 来源：用户提供的 Moomoo API 接口表（账户 / 资产持仓 / 订单 / 成交 四类），与
> `docs/moomoo-api/Moomoo_API_Doc_zh_Python.extracted.md` 第 4 节“交易功能”一致。
> 原始 PDF 体积较大，已归档到 `state/archive/20261102-system-trim/moomoo-api/`。
> 本文件为离线参考，便于在 `moomoo.com` 不可达时核对能力边界。

## 接口清单与已装 moomoo 技能覆盖率

✓ = 在 `skills/moomoo-*` 的文档或脚本中检到对应实现/文档。
✗ = 按精确拼写未命中（通常为协议层命名，Python SDK 以不同函数名暴露）。

本系统当前使用 **`moomoo-api`**（导入名 `moomoo`），不是 `futu-api`（导入名 `futu`）。
`moomoo` 的交易上下文没有 `is_sync` 参数，账户/持仓读取使用
`accinfo_query` / `position_list_query`，不能照搬 Futu 的 `get_funds` / `get_positions`。

| 模块           | 接口                           | 功能                                              | 覆盖                |
| -------------- | ------------------------------ | ------------------------------------------------- | ------------------- |
| Account        | `get_acc_list`                 | 获取账户列表                                      | ✓                   |
| Account        | `unlock_trade`                 | 解锁交易（**必须在 GUI 手动解锁，禁止代码调用**） | ✓                   |
| Asset/Position | `accinfo_query`                | 账户财务信息                                      | ✓                   |
| Asset/Position | `acctradinginfo_query`         | 最大可交易数量                                    | ✓                   |
| Asset/Position | `comboorder_tradinginfo_query` | 组合交易可交易信息                                | ✓                   |
| Asset/Position | `position_list_query`          | 持仓列表                                          | ✓                   |
| Asset/Position | `Trd_GetMarginRatio`           | 保证金数据                                        | ✗（改名存在，见下） |
| Order          | `place_order`                  | 下单                                              | ✓                   |
| Order          | `place_combo_order`            | 组合下单                                          | ✓                   |
| Order          | `modify_order`                 | 改单/撤单                                         | ✓                   |
| Order          | `order_list_query`             | 当日订单列表                                      | ✓                   |
| Order          | `order_fee_query`              | 订单费用                                          | ✓                   |
| Order          | `history_order_list_query`     | 历史订单                                          | ✓                   |
| Deal           | `deal_list_query`              | 当日成交                                          | ✓                   |
| Deal           | `history_deal_list_query`      | 历史成交                                          | ✓                   |

## 关于 `Trd_GetMarginRatio`

- 该名为 Futu 裸协议（protobuf）接口名；Python SDK 中保证金相关能力一般通过
  `get_acc_list` / `accinfo_query` 的返回字段（如 `cash`、`market_val`、`power`）
  或期权/期货专用接口暴露，并非独立同名函数。
- 若需严格的逐标的保证金比率，应核对 SDK 的 `get_margin_ratio` 封装或账户财务接口，
  本清单未以此精确拼写命中，属命名差异，非能力缺失。

## 范围说明

- 上述仅为**交易**类子集。已装 `futuapi` 技能声明覆盖 **65 个 API 接口速查**与
  **25 个脚本**（行情 13 / 交易 7 / 订阅 5），完整行情、订阅、期权、加密货币、预测市场等
  见 `skills/futuapi/docs/API_REFERENCE.md` 与 `references/`；6 个 `moomoo-*` 品牌技能覆盖
  新闻、股票摘要、评论情绪与三类异常检测。
- 完整文档：`docs/moomoo-api/Moomoo_API_Doc_zh_Python.pdf`（564 页）及提取文本
  `Moomoo_API_Doc_zh_Python.extracted.md`。

## 前置依赖

- 全部交易接口需 OpenD 已登录并监听 `127.0.0.1:11111`（`unlock_trade` 除外，需 GUI 手动解锁）。
- 当前使用 moomoo OpenD（`moomoo_OpenD`，实测 10.12.7208 已连接）与 `moomoo-api 10.12.7208`；
  旧的 `Futu_OpenD.app` / `futu-api` 仅供 Futu 技能使用，不是本系统的执行依赖。
- 实盘账户与模拟账户由 SDK 的 `get_acc_list` 区分；本桥按 `mode`（paper/live）自动选择账户，
  也可用 `MOOMOO_OPENAPI_ACCOUNT_ID` 显式指定。真实账户能否下单仍取决于账户资金与 GUI 手动解锁。
- 本机使用项目内 `python/.local/moomoo-venv`（`--system-site-packages`，继承 anaconda 的
  `moomoo`），`resolveMoomooPython` 会优先使用它；也可用 `MOOMOO_BRIDGE_PYTHON` 显式覆盖。

## 日线系统切到 moomoo

控制器 `src/agents/finance-moomoo-cycle-controller.ts` 提供账户簿、执行报价、安全 facts 和
策略；日常循环 operator 新增：

    --venue moomoo:live --place
    --equity-from-venue
    --execution-policy state/finance/moomoo-live-cycle-policy.json
    --execution-max-age-ms 60000
    --sync-moomoo-history

- policy 账户必须与 OpenD 当前账户一致；真实账户 0 资金时 controller 在 equity 校验处拒绝，
  不会下单。
- 报价必须是 OpenD 的实时 `update_time`；收盘后旧报价会被拒绝。日线 lane 应在美股常规时段运行。
- live 还要 `LCX_FINANCE_LIVE_EXECUTION=1`；SIMULATE 使用 `moomoo:paper` 和
  `moomoo-paper-cycle-policy.json`。
- 现有 Alpaca paper scheduler 保持不变；moomoo 作为第二条 lane 使用独立的 `--dir`
  （`state/finance-moomoo`）避免 scheduler lock 冲突。
