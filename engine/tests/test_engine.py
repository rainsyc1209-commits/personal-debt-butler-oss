import unittest
import json
import os
import subprocess
import sys
from unittest.mock import patch, mock_open
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from debt_engine import run, xirr

class EngineTests(unittest.TestCase):
    def q(self, monthly, months, front, back, basis='settlement', financing=500000, settlement=500000):
        return run(dict(scenario='quote',monthly_payment=monthly,months=months,front_rate=front,back_rate=back,basis=basis,financing=financing,settlement=settlement))
    def test_four_ten(self): self.assertEqual(self.q(30000,6,.04,.1,'cumulative_last_settlement')['front_fee'],38000)
    def test_five_eight(self):
        q=self.q(60000,4,.05,.08,'cumulative',800000)
        self.assertEqual((q['front_fee'],q['back_fee'],q['total_fee']),(30000,64000,94000))
    def test_unknown_period(self):
        for rate,day in [(1,108000),(3,324000)]:
            q=run(dict(scenario='ambiguous_quote',principal=600000,per_mille=rate,days=180,months=6))
            self.assertEqual(q['daily_fee'],day)
            if rate==1:self.assertEqual(q['monthly_fee'],3600)
    def test_three_seven_five_twelve(self):
        for months,a,b in [(1,50000,85000),(3,80000,135000)]:
            self.assertEqual(self.q(0,months,.03,.07)['total_fee'],a)
            self.assertEqual(self.q(0,months,.05,.12)['total_fee'],b)
    def test_balloon(self):self.assertEqual(run(dict(scenario='balloon',principal=400000,months=33))['monthly_minimum'],12121)
    def test_schedule(self):
        for rate in (.03,.06):
            r=run(dict(scenario='schedule',principal=800000,annual_rate=rate,months=36,method='annuity',prepayments={}))
            self.assertTrue(23200 < r['schedule'][0]['payment'] < 24400)
    def test_irr_flat(self):
        r=run(dict(scenario='annualize',cashflows=[-100000]+[D for D in [8833.333333333334]*12],periods_per_year=12))
        self.assertAlmostEqual(r['nominal_annual'],.11,delta=.005)
    def test_no_and_multiple_root(self):
        for flows in ([1,2,3],[-100,230,-132]):
            self.assertEqual(run(dict(scenario='annualize',cashflows=flows,periods_per_year=12))['status'],'无法给出唯一可靠年化')
    def test_missing(self):self.assertEqual(run(dict(scenario='quote'))['status'],'无法算出')
    def test_cashflow_once(self):
        r=run(dict(scenario='cashflow',initial_cash=0,months=[dict(income=10000,living=3000,business_obligations=1000,emergency_reserve=1000,debt_payment=4000)]))
        self.assertEqual(r['months'][0]['balance'],1000)
    def test_rate_conversions(self):
        for unit,value,expected in [('daily_per_mille',1,.365),('daily_per_mille',3,1.095),('daily_per_ten_thousand',5,.1825)]:
            self.assertAlmostEqual(run(dict(scenario='rate_conversion',unit=unit,value=value))['nominal_annual'],expected)
        flat=run(dict(scenario='rate_conversion',unit='monthly',value=.005,principal=100000,months=12,interest_basis='initial_principal'))
        declining=run(dict(scenario='rate_conversion',unit='monthly',value=.005,principal=100000,months=12,interest_basis='remaining_principal'))
        self.assertAlmostEqual(flat['nominal_annual'],.108963825185,places=9)
        self.assertAlmostEqual(declining['nominal_annual'],.06,places=9)
    def test_xirr_and_same_date(self):
        r=run(dict(scenario='annualize',cashflows=[{'date':'2024-01-01','amount':-100},{'date':'2024-01-01','amount':100}]))
        self.assertEqual(r['status'],'无法给出唯一可靠年化')
        r=run(dict(scenario='annualize',cashflows=[{'date':'2023-01-01','amount':-100},{'date':'2024-01-01','amount':110}]))
        self.assertAlmostEqual(r['xirr'],.1)
    def test_public_xirr(self):
        dates=['2023-01-01','2024-01-01']
        self.assertAlmostEqual(xirr([-100,110],dates)['xirr'],.1)
        self.assertEqual(xirr([100,110],dates)['status'],'无法给出唯一可靠年化')
        self.assertEqual(xirr([-100,230,-132],['2023-01-01','2024-01-01','2025-01-01'])['status'],'无法给出唯一可靠年化')
        self.assertEqual(xirr([100],dates)['status'],'无法算出')
    def test_avalanche_missing(self):
        r=run(dict(scenario='avalanche',debts=[{'id':'a','effective_annual':.2},{'id':'b'}]))
        self.assertEqual(r['status'],'无法算出')
    def test_refi_comparison(self):
        r=run(dict(scenario='refi_comparison',old_remaining_principal=100000,old_remaining_interest=20000,new_principal=100000,new_interest=10000,fees={'service':1000},fees_in_new_principal=False,old_early_repayment_fee=500,penalty_in_new_principal=False,old_monthly_payment=5000,new_monthly_payment=4000))
        self.assertEqual((r['saving'],r['interest_difference'],r['monthly_payment_difference']),(8500,10000,1000))
    def refi_input(self):
        return dict(scenario='refi_scenarios',initial_cash=0,monthly_income=20000,monthly_essentials=5000,old_debts=[dict(name='old',principal=100000,annual_rate=.24,months_left=24,method='等额本息',prepay_penalty=0)],new_loans=[dict(name='new',principal=100000,annual_rate=.04,months=24,method='等额本息',upfront_fee=0)],bridge=None,plan2={'type':'拒贷'},relies_on_unsecured_refinance=False)
    def test_refi_long_new_loan_costs_more(self):
        d=self.refi_input(); d['old_debts'][0].update(annual_rate=.12,months_left=6); d['new_loans'][0].update(annual_rate=.06,months=36); d['monthly_income']=30000
        r=run(d); self.assertEqual(r['grade'],'不划算'); self.assertIsInstance(r['comparison']['savings'],(int,float)); self.assertGreater(r['scenarios'][1]['total_paid']['interest'],r['scenarios'][0]['total_paid']['interest'])
    def test_refi_savings_and_no_shortfall(self):
        r=run(self.refi_input()); self.assertEqual(r['grade'],'可能划算'); self.assertIsInstance(r['comparison']['savings'],(int,float)); self.assertGreater(r['comparison']['savings'],0)
    def test_refi_failure_uncovered(self):
        d=self.refi_input(); d['monthly_income']=8000; d['bridge']=dict(monthly_payment=5287,months=3,front_rate=.05,back_rate=.08,financing=100000,basis='累计月供且最后一月按结清余额',settlement=92000); d['plan2']['back_fee_on_failure']=False
        # Available 3000 per month is below the new instalment, so the higher-priority rule may yield 不成立.
        r=run(d); self.assertIsNotNone(r['scenarios'][2]['first_gap']); self.assertIn(r['grade'],('不成立','风险高','不划算'))
        # The quoted bridge fees exceed the interest savings in the first case.
        if r['grade']=='不划算': self.assertLessEqual(r['comparison']['savings'],0)
    def test_refi_bridge_savings_with_failure_gap(self):
        d=self.refi_input(); d['monthly_income']=12000; d['bridge']=dict(monthly_payment=5287,months=3,front_rate=.001,back_rate=.001,financing=100000,basis='累计月供且最后一月按结清余额',settlement=92000); d['plan2']['back_fee_on_failure']=False
        self.assertEqual(run(d)['grade'],'风险高')
    def test_refi_persistent_negative(self):
        d=self.refi_input(); d['old_debts'][0].update(principal=60000,annual_rate=.18,months_left=36); d['new_loans'][0].update(principal=60000,annual_rate=.09,months=36); d.update(monthly_income=5000,monthly_essentials=4500)
        self.assertEqual(run(d)['grade'],'不成立'); d=self.refi_input(); d['relies_on_unsecured_refinance']=True; self.assertEqual(run(d)['grade'],'不成立')
    def test_refi_missing(self):
        d=self.refi_input(); del d['monthly_income']; r=run(d)
        self.assertEqual(r['grade'],'无法算出'); self.assertIn('monthly_income',r['missing_fields']); self.assertTrue(all(s['status']=='无法算出' for s in r['scenarios']))
    def test_refi_e01_principal_breakdown(self):
        d=self.refi_input(); d['old_debts'][0]['principal']=600000; d['new_loans'][0].update(principal=800000,upfront_fee=180000)
        r=run(d)['scenarios'][1]; b=r['breakdown']
        self.assertEqual(r['principal_increase'],200000); self.assertEqual(b['upfront_fee'],180000); self.assertEqual(b['retained_cash'],20000); self.assertEqual(b['unattributed'],0); self.assertEqual(sum(b.values()),200000)
    def test_refi_partial_and_delayed_bridge(self):
        d=self.refi_input(); d['monthly_income']=8000; d['bridge']=dict(monthly_payment=5000,months=3,front_rate=.01,back_rate=.02,financing=100000,basis='累计月供且最后一月按结清余额',settlement=90000)
        d['plan2']={'type':'部分获批','approved_ratio':.5,'back_fee_on_failure':False}
        s=run(d)['scenarios'][2]; self.assertEqual(s['monthly_cash'][3]['loan_received'],50000); self.assertIsNotNone(s['first_gap'])
        d['plan2']={'type':'延迟到账','delay_months':2,'back_fee_on_failure':False}
        s=run(d)['scenarios'][2]; self.assertEqual(s['monthly_cash'][5]['loan_received'],100000)
        self.assertEqual(s['total_paid']['fees']['bridge_front'],3050)
    def test_refi_e01_demo_breakdown_and_cashflow_signs(self):
        d=json.loads((Path(__file__).resolve().parents[1]/'examples'/'E01_demo.json').read_text(encoding='utf-8'))
        r=run(d); s=r['scenarios'][1]; b=s['breakdown']
        self.assertEqual((s['principal_increase'],b['upfront_fee'],b['bridge_back'],b['bridge_front'],b['retained_cash'],b['unattributed']),(200000,150000,64000,0,-14000,0))
        self.assertEqual(sum(b.values()),s['principal_increase'])
        self.assertIsInstance(r['comparison']['savings'],(int,float))
        f=s['annualized']['cashflows']; self.assertLess(f[1]['amount'],0); self.assertGreater(f[4]['amount'],0); self.assertLess(f[5]['amount'],0)
        self.assertEqual(s['annualized']['status'],'无法给出唯一可靠年化'); self.assertEqual(s['annualized']['total_fee'],364988)
        for scenario in r['scenarios']:
            t=scenario['total_paid']; self.assertEqual(t['total'],t['principal']+t['interest']+sum(t['fees'].values()))
    def test_refi_annualized_unique(self):
        r=run(self.refi_input())['scenarios'][1]['annualized']
        self.assertEqual(r['status'],'ok'); self.assertGreater(r['xirr'],0)
    def test_cli_gbk_environment_utf8(self):
        env=dict(os.environ, PYTHONIOENCODING='gbk', PYTHONDONTWRITEBYTECODE='1')
        root=Path(__file__).resolve().parents[1]
        p=subprocess.run([sys.executable,str(root/'cli.py'),str(root/'examples'/'E02.json')],capture_output=True,env=env,check=True)
        parsed=json.loads(p.stdout.decode('utf-8'))
        self.assertEqual(parsed['status'],'无法算出')
    def test_cli_out_utf8(self):
        import cli
        output=mock_open()
        with patch.object(sys,'argv',['cli.py','--out','output.json']), patch.object(sys,'stdin',__import__('io').StringIO('{"scenario":"balloon","principal":400000}')), patch('builtins.open',output):
            cli.main()
        output.assert_called_once_with('output.json','w',encoding='utf-8',newline='\n')
        encoded=''.join(c.args[0] for c in output().write.call_args_list)
        self.assertEqual(json.loads(encoded)['status'],'无法算出')
    def test_cashflow_without_initial_cash(self):
        r=run({'scenario':'cashflow','months':[{'income':10000,'living':3000,'business_obligations':1000,'emergency_reserve':1000,'debt_payment':4000}]})
        self.assertEqual(r['months'][0]['net_inflow'],1000); self.assertEqual(r['months'][0]['balance']['status'],'无法算出'); self.assertIn('initial_cash',r['missing_fields'])
    def test_credit_loan_only_lower_bound(self):
        r=run({'scenario':'credit','income':5000,'loan_payment':4000})
        self.assertEqual(r['debt_ratio']['status'],'无法算出'); self.assertEqual(r['loan_only_debt_ratio']['value'],.8); self.assertTrue(r['loan_only_debt_ratio']['lower_bound'])
    def test_assumptions_whitelist(self):
        r=run({'scenario':'credit','income':5000,'loan_payment':4000,'assumptions':{'card_used':0}})
        self.assertEqual(r['debt_ratio']['value'],.8); self.assertEqual(r['assumed_fields'],[{'field':'card_used','value':0}]); self.assertEqual(r['assumptions_label'],'以下字段为假设值，需用户确认')
    def test_assumptions_rejected(self):
        r=run({'scenario':'credit','loan_payment':4000,'assumptions':{'income':5000}})
        self.assertEqual(r['rejected_assumptions'],[{'field':'income','value':5000}]); self.assertIn('income',r['debt_ratio']['missing_fields'])
    def test_actual_value_over_assumption(self):
        r=run({'scenario':'credit','loan_payment':4000,'income':5000,'card_used':1000,'assumptions':{'card_used':0}})
        self.assertAlmostEqual(r['debt_ratio']['value'],.82); self.assertEqual(r['assumed_fields'],[])
    def test_nested_assumption_and_rules(self):
        d=self.refi_input(); del d['new_loans'][0]['upfront_fee']; del d['old_debts'][0]['prepay_penalty']; d['assumptions']={'upfront_fee':0,'prepay_penalty':0}
        r=run(d); self.assertEqual({x['field'] for x in r['assumed_fields']},{'new_loans.0.upfront_fee','old_debts.0.prepay_penalty'}); self.assertTrue(all('rule' in x and 'value' in x for x in r['triggered_rules']))
    def test_monthly_assumptions_and_priority(self):
        d={'scenario':'cashflow','initial_cash':0,'months':[{'income':100,'living':10,'business_obligations':3,'debt_payment':20}], 'assumptions':{'business_obligations':0,'emergency_reserve':0}}
        r=run(d); self.assertEqual(r['months'][0]['net_inflow'],67); self.assertEqual(r['assumed_fields'],[{'field':'months.0.emergency_reserve','value':0}])

class AdmissionGradeTests(unittest.TestCase):
    def grade(self, **changes):
        data = dict(scenario='admission_grade', hard_queries_1m=1, hard_queries_3m=2,
                    debt_ratio=.20, online_loans_active=0, overdue_now=False,
                    card_utilization=.20, rejected_before=False)
        data.update(changes)
        return run(data)

    def test_all_good(self):
        result = self.grade()
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(result['label'], '准入档次')
        self.assertEqual(result['grade'], '资质很好')
        self.assertEqual(result['user_message'], '资质很好，银行不会错过这样的客户。')
        self.assertEqual(result['source'], '专家经验，非银行或监管规则，2026-11-17专家定稿')
        self.assertEqual(result['always_note'], '以银行审批为准，办不办得下来由银行独立决定。本服务不推荐具体银行或产品。')
        self.assertEqual(len(result['good_factors']), 4)

    def test_two_online_loans_without_red_flags(self):
        result = self.grade(online_loans_active=2)
        self.assertEqual(result['grade'], '有希望')
        self.assertEqual(result['user_message'], '有希望，线上产品就够用。')
        self.assertEqual(result['triggered_rules'], [])

    def test_one_month_query_limit(self):
        result = self.grade(hard_queries_1m=3, hard_queries_3m=3)
        self.assertEqual(result['grade'], '线上有希望额度或偏低')
        self.assertEqual(result['user_message'], '有希望，线上产品就能满足，但额度可能会偏低。触线项：查询超。')
        self.assertEqual(result['triggered_rules'], [
            {'rule': '查询超', 'value': {'hard_queries_1m': 3, 'hard_queries_3m': 3}},
        ])

    def test_queries_and_high_debt_ratio(self):
        result = self.grade(hard_queries_1m=3, hard_queries_3m=3, debt_ratio=.75)
        self.assertEqual(result['grade'], '线下有希望')
        self.assertEqual(result['user_message'], '线上产品走不通了，线下还有希望。')
        self.assertEqual(result['bad_factors'], ['查询超', '负债率高'])

    def test_query_windows_count_once(self):
        result = self.grade(hard_queries_1m=4, hard_queries_3m=7, online_loans_active=4)
        self.assertEqual(result['grade'], '线下有希望')
        self.assertEqual(result['bad_factors'], ['查询超', '网贷笔数多'])
        self.assertEqual(len(result['triggered_rules']), 2)

    def test_three_rules(self):
        result = self.grade(debt_ratio=.75, online_loans_active=4, overdue_now=True)
        self.assertEqual(result['grade'], '线下一点希望')
        self.assertEqual(result['user_message'], '线下也有一点希望，但额度会低。')
        self.assertEqual(result['bad_factors'], ['负债率高', '网贷笔数多', '当前逾期'])

    def test_four_or_more_rules(self):
        for overdue, rejected, count in ((False, False, 4), (True, True, 6)):
            with self.subTest(count=count):
                result = self.grade(hard_queries_3m=6, debt_ratio=.75, online_loans_active=4,
                                    card_utilization=.71, overdue_now=overdue, rejected_before=rejected)
                self.assertEqual(result['grade'], '希望渺茫')
                self.assertEqual(result['user_message'], '按现在的情况，希望渺茫。')
                self.assertEqual(len(result['triggered_rules']), count)
                self.assertEqual(result['improvement_tips'], [
                    '停止新增申请，等待硬查询记录逐步移出统计窗口。',
                    '优先结清小额网贷，减少在贷笔数。',
                    '降低信用卡使用率。',
                ])

    def test_missing_optional_fields(self):
        result = run(dict(scenario='admission_grade', hard_queries_1m=0, hard_queries_3m=0,
                          debt_ratio=.29, online_loans_active=0, overdue_now=False,
                          rejected_before=None))
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(result['grade'], '资质很好')
        self.assertEqual(result['missing_fields'], ['card_utilization', 'rejected_before'])
        self.assertEqual(result['triggered_rules'], [])
        self.assertIn('信用卡使用率：该项未提供，未计入。', result['user_message'])
        self.assertIn('曾被拒贷情况：该项未提供，未计入。', result['user_message'])

    def test_good_debt_ratio_boundary(self):
        self.assertEqual(self.grade(hard_queries_1m=0, hard_queries_3m=0, debt_ratio=.29)['grade'], '资质很好')
        self.assertEqual(self.grade(debt_ratio=.30)['grade'], '有希望')

    def test_red_line_boundaries(self):
        result = self.grade(hard_queries_1m=2, hard_queries_3m=5, debt_ratio=.70,
                            online_loans_active=3, card_utilization=.70)
        self.assertEqual(result['grade'], '有希望')
        self.assertEqual(result['triggered_rules'], [])
        result = self.grade(hard_queries_3m=6)
        self.assertEqual(result['grade'], '线上有希望额度或偏低')
        self.assertEqual(result['bad_factors'], ['查询超'])

    def test_missing_required_field(self):
        result = self.grade(overdue_now=None)
        self.assertEqual(result['status'], '无法算出')
        self.assertEqual(result['missing_fields'], ['overdue_now'])


if __name__=='__main__':unittest.main()
