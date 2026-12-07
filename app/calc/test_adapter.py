import sys
sys.dont_write_bytecode = True
import copy
import json
import unittest
from pathlib import Path
from adapter import run, debt_engine, ENGINE_PATH


def loan(id='a', **changes):
    return dict(loan_id=id, display_name='网贷', type='online_loan', remaining_principal=9000, monthly_payment=1050, remaining_terms=9, due_day=8, overdue=False, **changes)


class AdapterTests(unittest.TestCase):
    def test_t16(self):
        result = run({'op': 'quick_pressure', 'D': 200000, 'M': 8000, 'I': 12000})
        self.assertEqual((result['R'], result['Y'], result['S'], result['quick_tier']), (66.7, 1.4, 4000, 'stressed'))

    def test_t17(self):
        result = run({'op': 'quick_pressure', 'D': 30000, 'M': 1500, 'I': 15000})
        self.assertEqual(result['quick_tier'], 'good')

    def test_zero_income_unknown_ratio(self):
        result = run({'op': 'quick_pressure', 'D': 20000, 'M': 800, 'I': 0})
        self.assertIsNone(result['R'])
        self.assertIsNone(result['Y'])
        self.assertEqual(result['quick_tier'], 'stressed')
        self.assertTrue(result['pressure_points'][0].startswith('目前没有固定收入'))

    def test_pressure_boundaries(self):
        for payment, text in [(3000, '整体压力不大'), (3001, '三到五成'), (5000, '三到五成'), (5001, '一半以上'), (7000, '一半以上'), (7001, '七成以上')]:
            with self.subTest(payment=payment):
                result = run({'op': 'quick_pressure', 'D': 10000, 'M': payment, 'I': 10000, 'essential_expense': 0})
                self.assertIn(text, result['pressure_points'][0])

    def test_pressure_order_max_three(self):
        result = run({'op': 'quick_pressure', 'D': 500000, 'M': 9000, 'I': 10000})
        self.assertEqual(len(result['pressure_points']), 3)
        self.assertIn('七成', result['pressure_points'][0])
        self.assertIn('1000 元', result['pressure_points'][1])
        self.assertIn('年的工资', result['pressure_points'][2])

    def test_chinese_and_units(self):
        for text, expected in [('一万二', 12000), ('八千', 8000), ('三千五', 3500), ('两万', 20000), ('1万2', 12000), ('1.5万', 15000), ('1,200', 1200), ('3k', 3000)]:
            with self.subTest(text=text):
                self.assertEqual(run({'op': 'extract', 'text': text})['fields']['amount']['value'], expected)

    def test_extract_t16_one_sentence(self):
        fields = run({'op': 'extract', 'quick': True, 'text': '欠了20万，每月还8000，工资1万2'})['fields']
        self.assertEqual([fields[key]['value'] for key in ['total_debt', 'monthly_payment', 'monthly_income']], [200000, 8000, 12000])

    def test_extract_total_debt_wording(self):
        for text in ['总欠款20万', '欠款20万', '总欠款 200000 元', '合计欠款20万', '总计欠款20万']:
            with self.subTest(text=text):
                fields = run({'op': 'extract', 'quick': True, 'text': text})['fields']
                self.assertEqual(fields['total_debt']['value'], 200000)

    def test_extract_arabic_terms_never_balance(self):
        fields = run({'op': 'extract', 'text': '还剩 6 期'})['fields']
        self.assertNotIn('remaining_principal', fields)
        self.assertEqual(fields['remaining_terms']['value'], 6)

    def test_extract_precision_and_range(self):
        self.assertEqual(run({'op': 'extract', 'text': '八千左右'})['fields']['amount']['precision'], '中')
        result = run({'op': 'extract', 'range_key': 'total_debt', 'range_index': 0})['fields']['total_debt']
        self.assertEqual(result, {'value': 30000, 'source': 'range', 'precision': '中'})

    def test_terms_never_balance(self):
        fields = run({'op': 'extract', 'text': '还剩八期'})['fields']
        self.assertNotIn('remaining_principal', fields)
        self.assertEqual(fields['remaining_terms']['value'], 8)

    def test_loan_extraction_and_correction(self):
        result = run({'op': 'extract', 'text': '网贷还剩八千，每月还九百，还剩十期，每月八号还，没有逾期'})['fields']
        self.assertEqual(result['due_day']['value'], 8)
        self.assertFalse(result['overdue']['value'])
        correction = run({'op': 'extract', 'text': '月供不对，是1200'})['fields']
        self.assertEqual(correction['monthly_payment']['value'], 1200)
        self.assertNotIn('overdue', run({'op': 'extract', 'text': '去年逾期过，已还清'})['fields'])

    def test_summary_unknown_not_zero(self):
        a = loan()
        b = loan(id='b')
        b['monthly_payment'] = None
        result = run({'op': 'summary', 'loans': [a, b], 'monthly_income': 12000})
        self.assertIsNone(result['monthly_payment'])
        self.assertIsNone(result['R'])
        self.assertIsNone(result['disposable'])
        self.assertEqual(result['known_part']['monthly_payment'], 1050)

    def test_summary_half_up(self):
        result = run({'op': 'summary', 'loans': [{'remaining_principal': 100.5, 'monthly_payment': 10.5}], 'monthly_income': 100, 'essential_expense': 20})
        self.assertEqual(result['total_debt'], 101)
        self.assertEqual(result['monthly_payment'], 11)
        self.assertEqual(result['R'], 10.5)
        self.assertEqual(result['disposable'], 70)

    def test_loan_rate_engine(self):
        result = run({'op': 'loan_rate', 'loan': loan()})
        engine = debt_engine.run({'scenario': 'annualize', 'cashflows': ['-9000'] + ['1050'] * 9, 'periods_per_year': 12})
        self.assertEqual(result['engine'], engine)
        self.assertTrue(result['estimated'])
        self.assertEqual(result['status'], 'ok')
        self.assertGreater(result['annual_rate'], 0)

    def test_negative_loan_rate_is_unmatched(self):
        item = dict(loan(), remaining_principal=24600, monthly_payment=2000, remaining_terms=10)
        result = run({'op': 'loan_rate', 'loan': item})
        self.assertEqual(result['status'], 'unmatched')
        self.assertIsNone(result['annual_rate'])
        self.assertIsNone(result['effective_annual'])
        self.assertEqual(result['display'], '月供与余额对不上，无法计算年化')
        engine = debt_engine.run({'scenario': 'annualize', 'cashflows': ['-24600'] + ['2000'] * 10, 'periods_per_year': 12})
        self.assertEqual(result['engine'], engine)
        self.assertLess(engine['nominal_annual'], 0)

    def test_interest_free_loan_rate_is_zero(self):
        item = dict(loan(), remaining_principal=6000, monthly_payment=2000, remaining_terms=3)
        result = run({'op': 'loan_rate', 'loan': item})
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(result['annual_rate'], 0)
        self.assertEqual(result['effective_annual'], 0)
        self.assertEqual(result['monthly_rate'], 0)
        self.assertEqual(result['display'], '0.0%（估算）')

    def test_order_counts_unmatched_as_unknown(self):
        item = dict(loan(id='b'), remaining_principal=24600, monthly_payment=2000, remaining_terms=10)
        result = run({'op': 'order', 'loans': [loan(), item]})
        self.assertEqual(result['status'], 'incomplete')
        self.assertEqual(result['unknown_count'], 1)
        self.assertEqual(result['order'], [])
        self.assertEqual([rate['status'] for rate in result['rates']], ['ok', 'unmatched'])

    def test_original_rate_priority(self):
        item = loan(original_principal=12000, total_terms=12)
        result = run({'op': 'loan_rate', 'loan': item})
        self.assertFalse(result['estimated'])
        self.assertEqual(result['engine']['cashflows'][0], '-12000')

    def test_order_and_unknown(self):
        result = run({'op': 'order', 'loans': [loan()], 'extra_payment': 100})
        self.assertEqual(result['order'], ['a'])
        self.assertTrue(result['comparison']['avalanche']['paid_off'])
        incomplete = loan()
        incomplete['monthly_payment'] = None
        result = run({'op': 'order', 'loans': [incomplete]})
        self.assertEqual(result['status'], 'incomplete')
        self.assertEqual(result['order'], [])

    def test_overdue_first(self):
        a, b = loan(), loan(id='b')
        b['monthly_payment'] = 1000
        b['overdue'] = True
        self.assertEqual(run({'op': 'order', 'loans': [a, b]})['order'][0], 'b')

    def test_calendar_day28_and_unknown(self):
        item = loan()
        item['due_day'] = 31
        result = run({'op': 'calendar', 'loans': [item], 'today': '2026-02-20'})
        self.assertEqual(result['events'][0]['date'], '2026-02-28')
        self.assertTrue(result['events'][0]['note'])
        item['monthly_payment'] = None
        self.assertIsNone(run({'op': 'calendar', 'loans': [item], 'today': '2026-02-20'})['total'])

    def test_prepay_payment_unchanged(self):
        result = run({'op': 'prepay', 'loan': loan(), 'amount': 5000})
        self.assertEqual(result['status'], 'ok')
        self.assertLess(result['after']['months'], result['before']['months'])
        self.assertLess(result['after']['total_interest'], result['before']['total_interest'])
        self.assertIn('schedule', result['engine'])

    def test_quote_clarify_and_rate(self):
        self.assertTrue(run({'op': 'quote', 'amount': 10000, 'terms': 12, 'unit': 'daily_per_ten_thousand', 'rate_value': 5})['needClarify'])
        result = run({'op': 'quote', 'amount': 10000, 'received': 10000, 'terms': 12, 'interest_basis': 'remaining_principal', 'unit': 'daily_per_ten_thousand', 'rate_value': 5, 'fees': []})
        self.assertEqual(result['conversion']['nominal_annual'], 0.1825)
        self.assertEqual(result['status'], 'ok')

    def test_quote_fee_no_double_count(self):
        base = {'op': 'quote', 'amount': 20000, 'received': 19400, 'terms': 12, 'payment': 1966.67, 'fees': [{'amount': 600, 'mode': 'once', 'included': True}]}
        result = run(base)
        self.assertEqual(result['total_payment'], 23600)
        self.assertEqual(result['total_fees'], 600)
        self.assertEqual(result['total_interest'], 3600)

    def test_refi_passthrough_e01(self):
        payload = json.loads((ENGINE_PATH / 'examples/E01_demo.json').read_text(encoding='utf-8'))
        original = copy.deepcopy(payload)
        result = run(dict(payload, op='refi'))
        self.assertEqual(result, debt_engine.run(payload))
        self.assertEqual(payload, original)

    def test_refi_t11(self):
        payload = {'op': 'refi', 'initial_cash': 0, 'monthly_income': 2000, 'monthly_essentials': 1500, 'old_debts': [{'name': '旧债', 'principal': 100000, 'annual_rate': .18, 'months_left': 12, 'method': '等额本息', 'prepay_penalty': 0}], 'new_loans': [{'name': '新方案', 'principal': 100000, 'annual_rate': .1, 'months': 12, 'method': '等额本息', 'upfront_fee': 0}], 'bridge': None, 'plan2': {'type': '拒贷'}, 'relies_on_unsecured_refinance': False}
        self.assertEqual(run(payload)['grade'], '不成立')

    def test_detail_tier_downgrade_once(self):
        base = {'op': 'detail_tier', 'D': 30000, 'M': 1500, 'I': 15000, 'loans': [], 'credit_summary': {'queries_3m': 6}}
        self.assertEqual(run(base)['detail_tier'], 'middle')
        base['loans'] = [dict(loan(), overdue=True)]
        self.assertEqual(run(base)['detail_tier'], 'stressed')

    def test_align_global_closest_one_to_one(self):
        result = run({'op': 'align_accounts', 'loans': [loan()], 'accounts': [{'kind': 'online_loan', 'balance': 9500}, {'kind': 'online_loan', 'balance': 9000}, {'kind': 'credit_card', 'used': 0}]})
        self.assertEqual(result['matched'], [{'account_index': 1, 'loan_id': 'a'}])
        self.assertEqual(result['missing_count'], 1)

    def test_align_boundary(self):
        a = loan()
        a['remaining_principal'] = 11000
        self.assertEqual(run({'op': 'align_accounts', 'loans': [a], 'accounts': [{'kind': 'online_loan', 'balance': 10000}]})['missing_count'], 0)
        a['remaining_principal'] = 11001
        self.assertEqual(run({'op': 'align_accounts', 'loans': [a], 'accounts': [{'kind': 'online_loan', 'balance': 10000}]})['missing_count'], 1)

    def test_quick_progress20_and_complete(self):
        result = run({'op': 'progress', 'quick': {'total_debt': 30000, 'monthly_payment': 1500, 'monthly_income': 15000}, 'profile': {'monthly_income': 15000}})
        self.assertEqual(result['percent'], 20)
        self.assertFalse(result['list_complete'])
        self.assertTrue(run({'op': 'progress', 'loans': [loan()], 'no_other_loans': True})['list_complete'])

    def test_difference_t20(self):
        result = run({'op': 'discrepancy', 'quick': {'monthly_payment': 8000, 'total_debt': 200000}, 'summary': {'monthly_payment': 6500, 'total_debt': 200000}})
        self.assertEqual(result['differences'][0]['key'], 'monthly_payment')

    def test_metrics_dedup_prompted_and_contact(self):
        users = [{'user_id': 'a', 'reviewed_tier': 2}, {'user_id': 'b'}]
        events = [{'user_id': 'a', 'name': 'task_start', 'props': {}}, {'user_id': 'b', 'name': 'task_start', 'props': {}}, {'user_id': 'a', 'name': 'list_complete', 'props': {}}, {'user_id': 'a', 'name': 'user_question', 'props': {'after_result': True, 'prompted': True, 'substantive': True}}, {'user_id': 'b', 'name': 'user_question', 'props': {'after_result': True, 'prompted': False, 'substantive': True}}, {'user_id': 'a', 'name': 'contact_shown', 'props': {}}, {'user_id': 'a', 'name': 'contact_made', 'props': {}}]
        result = run({'op': 'metrics', 'users': users, 'events': events + [events[-1]]})
        self.assertEqual(result['active_second_question_rate'], .5)
        self.assertEqual(result['active_contact_rate'], 1)
        self.assertEqual(result['list_completion_rate'], .5)

    def test_unknown_and_invalid(self):
        self.assertEqual(run({'op': 'quick_pressure', 'D': None, 'M': 500, 'I': 1000})['status'], 'incomplete')
        with self.assertRaises(ValueError):
            run({'op': 'quick_pressure', 'D': -1, 'M': 500, 'I': 1000})

    def test_term_pressure_and_debt_year_boundary(self):
        result = run({'op': 'quick_pressure', 'D': 50000, 'M': 1000, 'I': 10000})
        self.assertIn('3 年以上', result['pressure_points'][0])
        self.assertEqual(run({'op': 'quick_pressure', 'D': 240000, 'M': 5000, 'I': 10000})['quick_tier'], 'middle')
        self.assertEqual(run({'op': 'quick_pressure', 'D': 240001, 'M': 5000, 'I': 10000})['quick_tier'], 'stressed')

    def test_each_detail_downgrade(self):
        base = {'op': 'detail_tier', 'D': 30000, 'M': 1500, 'I': 15000}
        many = [loan(id=str(index)) for index in range(4)]
        self.assertEqual(run(dict(base, loans=many))['detail_tier'], 'middle')
        expensive = loan()
        expensive['monthly_payment'] = 1800
        self.assertEqual(run(dict(base, loans=[expensive]))['detail_tier'], 'middle')
        self.assertEqual(run(dict(base, loans=many, credit_summary={'queries_3m': 6}))['detail_tier'], 'middle')
        self.assertEqual(run(dict(base, loans=[], credit_summary={'current_overdue': True}))['detail_tier'], 'stressed')

    def test_unknown_account_balance_still_draft(self):
        result = run({'op': 'align_accounts', 'loans': [], 'accounts': [{'kind': 'bank_loan', 'balance': None}, {'kind': 'credit_card', 'used': None}]})
        self.assertEqual(result['missing_count'], 1)
        self.assertIsNone(result['unmatched'][0]['remaining_principal'])

    def test_quote_text_adjacent_terms_and_income_qualifiers(self):
        result = run({'op': 'quote_text', 'text': '日息万五，借1万12期'})
        self.assertEqual((result['amount'], result['terms'], result['rate_value']), (10000, 12, 5))
        fields = run({'op': 'extract', 'text': '工资到手大概一万二'})['fields']
        self.assertEqual(fields['monthly_income']['value'], 12000)
        self.assertEqual(fields['monthly_income']['precision'], '中')

    def test_invalid_shapes_and_terms(self):
        for op, data in [('summary', {'loans': [{'monthly_payment': -1}]}), ('refi', {'new_loans': [{'months': 10000000}]}), ('order', {'loans': [loan()], 'extra_payment': -1})]:
            with self.subTest(op=op), self.assertRaises(ValueError):
                run(dict(data, op=op))

    def test_original_unknown_never_fills_zero(self):
        item = loan()
        item['remaining_terms'] = None
        result = run({'op': 'loan_rate', 'loan': item})
        self.assertIsNone(result['annual_rate'])
        self.assertIn('期数', result['missing_fields'])
        self.assertFalse(run({'op': 'progress', 'loans': [], 'no_other_loans': True})['list_complete'])


class AdmissionTests(unittest.TestCase):
    inputs = {
        'hard_queries_1m': 1, 'hard_queries_3m': 4, 'debt_ratio': 30,
        'online_loans_active': 2, 'overdue_now': False, 'card_utilization': 40,
    }

    def evaluate(self, **changes):
        return run({'op': 'admission', **self.inputs, **changes})

    def test_complete_and_passthrough(self):
        result = self.evaluate(rejected_before=False)
        expected = debt_engine.run({
            'scenario': 'admission_grade', **self.inputs, 'debt_ratio': '0.3',
            'card_utilization': '0.4', 'rejected_before': False,
        })
        self.assertEqual(result, expected)
        self.assertEqual(result['status'], 'ok')
        self.assertTrue(result['grade'])
        self.assertTrue(result['user_message'])

    def test_missing_first_month(self):
        inputs = {key: value for key, value in self.inputs.items() if key != 'hard_queries_1m'}
        result = run({'op': 'admission', **inputs})
        self.assertEqual(result['status'], '无法算出')
        self.assertIn('hard_queries_1m', result['missing_fields'])

    def test_debt_ratio_percentage(self):
        high = self.evaluate(debt_ratio=80)
        self.assertIn({'rule': '负债率高', 'value': 0.8}, high['triggered_rules'])
        self.assertNotIn('负债率高', self.evaluate(debt_ratio=8)['bad_factors'])
        above_income = self.evaluate(debt_ratio=125.5)
        self.assertIn({'rule': '负债率高', 'value': 1.255}, above_income['triggered_rules'])
        with self.assertRaisesRegex(ValueError, '负债率'):
            self.evaluate(debt_ratio=-1)
        with self.assertRaisesRegex(ValueError, '信用卡使用率'):
            self.evaluate(card_utilization=101)

    def test_current_overdue(self):
        self.assertIn('当前逾期', self.evaluate(overdue_now=True)['bad_factors'])

    def test_online_loan_count(self):
        self.assertIn({'rule': '网贷笔数多', 'value': 5}, self.evaluate(online_loans_active=5)['triggered_rules'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
