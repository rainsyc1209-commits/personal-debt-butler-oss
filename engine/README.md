# 债务计算引擎（部分实现）

Python 3 标准库，离线运行：`python cli.py examples/E02.json`；使用 `--out <文件>` 保存 UTF-8 JSON；测试：`python -m unittest discover -s tests`。输入、输出均为 JSON；scenario 选择模块。金额为元，Decimal 中间计算，输出按元四舍五入（ROUND_HALF_UP）；逐期结果各自舍入后合计。费率输入为小数，例如 0.05 表示 5%。

支持的 scenario：`annualize`（cashflows、periods_per_year；日期现金流为 {date,amount}）、`schedule`（principal、annual_rate、months、method、prepayments；明确无提前还本填空对象）、`quote`（monthly_payment、months、front_rate、back_rate、financing、basis、按需 settlement）、`compare_quotes`（conditions、quotes）、`ambiguous_quote`（principal、per_mille、days、months）、`balloon`（principal、months；可选 primary_income、part_time_income、part_time_type、due_date）、`cashflow`（initial_cash、months）、`credit`（loan_payment、card_used、income、card_limit、queries、target_date）。结果含 status 与中文 label；缺失时 missing_fields 和 known_part 表示已知部分。具体嵌套字段见示例和代码。未知不得填零。

年化使用分段二分：周期 IRR 同时输出名义年化与有效年化；日期现金流 XIRR 为实际天数 / 365。Python 公开函数 `xirr(cashflows, dates)` 接收等长金额与 ISO 日期列表，返回与 annualize 一致的结果。多次符号变化、无根和搜索范围之外均拒绝给出唯一年化，不代表证明无根。金额以借入为负、还出为正时，现金流净和为费用。

经验阈值及来源在 thresholds.json，均为专家经验，非银行或监管规则；内部阈值 user_visible 为 false。实际审批标准由机构决定。

补充模块：`rate_conversion` 输入 unit 和 value，日息单位为 daily_per_mille 或 daily_per_ten_thousand；月息单位 monthly 另需 principal、months 和 interest_basis（initial_principal 或 remaining_principal）。日息输出365天单利名义年化；月息输出现金流 IRR 的名义及有效年化。`avalanche` 输入 debts，每项含 id、effective_annual；存在未知年化时不输出完整排序。`refi_comparison` 比较旧债剩余本金及利息和新债本金、利息、fees 字典、old_early_repayment_fee，并要求明确 fees_in_new_principal、penalty_in_new_principal 两个布尔值以避免重复计费；还需 old_monthly_payment、new_monthly_payment。

已知局限：三情景模型尚需专家核对资金流口径，不能作为最终决策依据；日期查询窗口按自然月且含两端；月末截断可能与其他统计口径不同。计算未覆盖合同变动、税费或提前还本后的其他合同重新定价规则。还款计划提前还本后按剩余期数重算，等本等息利息按初始本金，具体以合同为准。

## 置换三情景

`refi_scenarios` 输入 initial_cash、monthly_income、monthly_essentials、old_debts、new_loans、bridge、plan2 和 relies_on_unsecured_refinance。旧债需 name、principal、annual_rate、months_left、method、prepay_penalty；新贷需 name、principal、annual_rate、months、method、upfront_fee。bridge 明确无垫资时为 null；有垫资时需 monthly_payment、months、front_rate、back_rate、financing、basis、settlement。plan2 需 type；部分获批需 approved_ratio，延迟到账需 delay_months，有垫资需 back_fee_on_failure。示例见 examples/E01_demo.json。

输出 scenarios 中的 total_paid（含 total、principal、interest、fees）、max_monthly_payment、last_balloon、monthly_cash、min_cash、first_gap；方案1另输出 annualized、principal_increase、breakdown。comparison 给出 savings、interest_difference、monthly_difference。grade 依次判断无法算出、不成立、不划算、风险高和可能划算；综合成本内部阈值来自 thresholds.json。旧债结清本金及归还垫资本金用于现金账，不在成功方案的 total_paid 中重复计入新贷本金。

## 假设

输入没有日期，年化暂以 2026-01-01 为月序起点，实际日期不同会影响 XIRR。方案1年化以借款人视角记账：放款为正，费用和还款为负；放款前的费用会造成多次符号变化，此时无法排除多解，返回“无法给出唯一可靠年化”。第1月放款的贷款从第2月开始还款，收入和必要支出每月不变。部分获批时 upfront_fee 同比例缩放；无垫资时按旧债合同年利率从高到低选择能全额结清的债务。垫资前段每月费用使用 quote 的逐月舍入值；延迟期间用全部垫资本金乘前段月费率。各期计划按元四舍五入。前段费由现金支付，不计入本金拆解；retained_cash 为放款减前置费、后段费、违约金和结清旧债或垫资本金后的净额，可为负。各项已知时 unattributed 为零；垫资本金与原债本金不等时以 bridge_principal_difference 单列差额。算例③按用户确认接受“不成立”，因为可用收入低于新贷月供且满足该级优先规则。

可选 `assumptions` 对象仅能对 thresholds.json 的 assumable_fields 白名单内字段补充假设，已有非空输入优先；实际采用的字段和路径列在 assumed_fields，未允许或无法定位的假设列在 rejected_assumptions。现金流月份或置换贷款中的同名字段可用字段名批量填补，也可用 `months.0.emergency_reserve` 等路径指定；需用户确认。缺期初现金时仍逐月显示净流入，余额及缺口不可计算；信用卡已用额度未知时，另列仅贷款部分的负债率下限，完整负债率仍不可计算。

口径差异：按月与按日计费的费用可能相差很大，须先确认计费周期；一次性前段费用和逐月计费是不同假设，不可混同。置换省钱比较使用置换时点的剩余还款，已还部分为沉没成本。
