# 贷款准入档次判定

场景名为 `admission_grade`。规则由专家于 2026-11-17 定稿，来源为“专家经验，非银行或监管规则，2026-11-17专家定稿”。阈值集中存放在 `thresholds.json` 的 `admission` 节，`user_visible` 为 `false`。面向用户的话术只描述现象。

## 输入

在 CLI 的 JSON 文件或标准输入中设置 `"scenario": "admission_grade"`，也可调用 `debt_engine.run(data)`。

| 字段 | 含义 | 类型与必填性 |
| --- | --- | --- |
| `hard_queries_1m` | 近 1 月贷款审批和信用卡审批类硬查询次数 | 非负整数，必填 |
| `hard_queries_3m` | 近 3 月贷款审批和信用卡审批类硬查询次数 | 非负整数，必填 |
| `debt_ratio` | 负债率，可取 `credit` 场景成功计算时的 `debt_ratio.value` | 非负比值，必填，125% 填 1.25 |
| `online_loans_active` | 在贷网贷笔数 | 非负整数，必填 |
| `overdue_now` | 当前是否有未结清逾期 | 布尔值，必填 |
| `card_utilization` | 信用卡使用率 | 0 到 1 的小数，可缺 |
| `rejected_before` | 是否有银行明确拒贷记录 | 布尔值，可缺 |

必填字段缺失或为 `null` 时，返回“无法算出”。可缺字段缺失或为 `null` 时，对应红线无法判定，字段列入 `missing_fields`，结论逐项注明“该项未提供，未计入”。

## 专家定稿规则

每类红线最多计 1 条。负债率高和网贷笔数多分别计数。

| 红线 | 触发条件 |
| --- | --- |
| 查询超 | `hard_queries_1m >= 3` 或 `hard_queries_3m >= 6`，双窗口均超也只计 1 条 |
| 负债率高 | `debt_ratio > 0.70` |
| 网贷笔数多 | `online_loans_active > 3` |
| 当前逾期 | `overdue_now == true` |
| 卡使用率高 | `card_utilization > 0.70`，可缺 |
| 曾被拒 | `rejected_before == true`，可缺 |

“资质很好”的有利条件独立于红线计数，须同时满足 `hard_queries_1m <= 1`、`debt_ratio < 0.30`、`online_loans_active == 0` 和 `overdue_now == false`。

| 触线条数与条件 | 档次 | 话术 |
| --- | --- | --- |
| 0 条且满足“资质很好”的全部条件 | 资质很好 | 资质很好，银行不会错过这样的客户。 |
| 0 条且未满足“资质很好”的全部条件，含在贷网贷 1 至 3 笔 | 有希望 | 有希望，线上产品就够用。 |
| 1 条 | 线上有希望额度或偏低 | 有希望，线上产品就能满足，但额度可能会偏低。另附触线项。 |
| 2 条 | 线下有希望 | 线上产品走不通了，线下还有希望。 |
| 3 条 | 线下一点希望 | 线下也有一点希望，但额度会低。 |
| 4 条及以上 | 希望渺茫 | 按现在的情况，希望渺茫。 |

## 输出

- `status` 为 `ok` 或“无法算出”，`label` 固定为“准入档次”。
- `grade` 为档次，`user_message` 为对应话术，并按需要附触线项和可缺字段说明。
- `triggered_rules` 列出触线红线，每条含 `rule` 和实测 `value`。查询触线条目包含两个窗口的实际次数。
- `good_factors` 列出已满足的有利条件，`bad_factors` 列出已触发的红线。
- `improvement_tips` 按触线情况依次给出可逆项建议，包括停止新增申请以降低硬查询次数、优先结清小额网贷以减少笔数、降低信用卡使用率。
- `missing_fields` 列出未提供的字段。
- `always_note` 固定为“以银行审批为准，办不办得下来由银行独立决定。本服务不推荐具体银行或产品。”
- `source` 固定为“专家经验，非银行或监管规则，2026-11-17专家定稿”。

## 测试

运行 `python -B -X utf8 -m unittest discover -s tests`。

测试通过（45 个用例，其中新增 11 个）
