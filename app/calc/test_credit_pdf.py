import base64
from datetime import date
import subprocess
import unittest
from unittest.mock import patch

import pymupdf

from credit_pdf import parse_credit_pdf, parse_credit_text, printed_report_date, query_rows, query_section, report_text
from credit_pdf_fast import detail_table_accounts, normalize_lines, recognize_images, spread_gutter
from pdf_probe import PdfError, probe_pdf
from pdf_render import render_pdf


def text_pdf(text):
    with pymupdf.open() as doc:
        doc.new_page().insert_text((25, 35), text, fontname="china-s", fontsize=9)
        return doc.tobytes()


def query_pdf(report_time, rows, extra=""):
    return text_pdf(
        "个人信用报告\n" + report_time + "\n查询记录\n机构查询记录明细\n"
        "编号\n查询日期\n查询机构\n查询原因\n"
        + "".join(f"{index}\n{day}\n示例机构\n{reason}\n" for index, (day, reason) in enumerate(rows, 1))
        + extra
    )


class CreditPdfTest(unittest.TestCase):
    def assert_schema(self, result):
        self.assertEqual(set(result), {"doc_type", "loans", "credit_summary", "quote", "pages"})
        self.assertEqual(result["doc_type"], "credit_report")
        self.assertEqual(result["loans"], [])
        self.assertIsNone(result["quote"])
        self.assertTrue(1 <= result["pages"] <= 20)
        summary = result["credit_summary"]
        self.assertEqual(set(summary), {
            "current_overdue", "overdue_2y_count", "overdue_2y_max_days", "queries_1m", "queries_3m", "query_windows", "open_accounts"
        })
        self.assertIn(type(summary["current_overdue"]), (bool, type(None)))
        for key in ("overdue_2y_count", "overdue_2y_max_days", "queries_1m", "queries_3m"):
            value = summary[key]
            if value is not None:
                self.assertIs(type(value), int)
                self.assertTrue(0 <= value <= 10**12)
        for account in summary["open_accounts"]:
            self.assertEqual(set(account), {"kind", "balance", "limit", "used"})
            self.assertIn(account["kind"], {"bank_loan", "online_loan", "credit_card"})
            for key in ("balance", "limit", "used"):
                value = account[key]
                if value is not None:
                    self.assertIn(type(value), (int, float))
                    self.assertTrue(0 <= value <= 10**12)

    def test_ocr_fragments_are_grouped_by_baseline(self):
        fragments = [
            ["截 至 2 0 2 6 年 1 0 月 余 额 8 4 0 0 元", 10, 180, 80, 14],
            ["2 0 2", 10, 32, 60, 10],
            ["当 前 无 逾 期 。", 190, 276, 81, 12],
            ["5 年 0 1 月 0 1 日 虚 构 银 行 发 放 的 2 0 0 0 0 元 其 他 贷 款 。", 47, 350, 61, 14],
            ["个 人 信 用 报 告", 10, 122, 30, 18],
        ]
        result = normalize_lines(fragments)
        self.assertEqual(result.splitlines()[1], "2025年01月01日虚构银行发放的20000元其他贷款。")
        self.assertEqual(result.splitlines()[2], "截至2026年10月余额8400元  当前无逾期。")

    def test_ocr_deadline_recovers_only_complete_page_responses(self):
        timeout = subprocess.TimeoutExpired("ocr", 1, output=b'[[1]]\r\n[[2')
        with patch("credit_pdf_fast.subprocess.run", side_effect=timeout), \
             patch("credit_pdf_fast.subprocess.CREATE_NO_WINDOW", 0, create=True), \
             patch("credit_pdf_fast.monotonic", return_value=0):
            self.assertEqual(recognize_images({0: b"x", 1: b"y"}), [[[1]]])

    def test_rotated_spread_only_splits_when_the_gutter_is_clear(self):
        with pymupdf.open() as doc:
            page = doc.new_page(width=595, height=842)
            page.set_rotation(90)
            for x in range(20, 565, 16):
                page.draw_line((x, 60), (x, 390), color=(0, 0, 0), width=3)
                page.draw_line((x, 452), (x, 780), color=(0, 0, 0), width=3)
            self.assertAlmostEqual(spread_gutter(page), .5, delta=.04)

            for x in range(20, 565, 16):
                page.draw_line((x, 390), (x, 452), color=(0, 0, 0), width=3)
            self.assertIsNone(spread_gutter(page))

    def test_detail_scan_requires_an_unambiguous_balance_column_and_context(self):
        fragments = [
            ["个人消费贷款", 10, 100, 57, 12],
            ["截至2026年10月01日", 145, 280, 90, 12],
            ["五级分类", 45, 100, 116, 13],
            ["余额", 136, 164, 120, 13],
            ["3,500.25", 117, 183, 158, 12],
            ["7,800", 215, 253, 157, 12],
        ]
        accounts = detail_table_accounts(fragments)
        self.assertEqual(accounts, [{"kind": "other", "balance": 3500.25, "limit": None, "used": None}])
        report = parse_credit_text("截至2026年10月01日", 1, ocr=True, table_accounts=accounts)
        self.assertEqual(report["credit_summary"]["open_accounts"], accounts)
        self.assertEqual(detail_table_accounts(fragments[2:]), [])
        self.assertEqual(detail_table_accounts(fragments + [["4,000", 128, 172, 151, 12]]), [])

    def test_scanned_account_rows_with_joined_indices_and_fullwidth_thousands(self):
        phrases = [
            "个人信用报告",
            "1，  2025年01月01日虚构银行发放的其他贷款。",
            "截至2026年10月，余额12，345.67元，当前无逾期。",
            "2  2025年O1月02曰虚构银行发放的贷记卡，尚未激活。",
            "3，2025年01月03日虚构银行发放的其他贷款，2026年10月已结清。",
        ]
        text = normalize_lines([[phrase, 10, 300, i * 15, 12] for i, phrase in enumerate(phrases)])
        credit = parse_credit_text(text, 1, ocr=True)["credit_summary"]
        self.assertEqual([row["kind"] for row in credit["open_accounts"]], ["bank_loan"])
        self.assertEqual(credit["open_accounts"][0]["balance"], 12345.67)

    def test_amount_boundaries_and_private_fields(self):
        data = text_pdf(
            "个人信用报告\n"
            "报告时间：2025-12-04 09:00:00\n"
            "2024年05月01日虚构消费金融公司为其他个人消费贷款授信。\n"
            "截至2025年11月，信用额度1,500.25元，余额为0，当前无逾期。\n"
            "2024年06月01日虚构银行发放的贷记卡（尾号：1234）。截至2025年11月尚未激活。\n"
            "2024年06月01日虚构银行发放的500元其他贷款，2025年11月已结清。\n"
            "2024年07月01日虚构银行发放的1000元其他贷款，\n"
            "2027年07月01日到期。截至2025年11月，余额500。\n"
            "查询记录\n近三个月查询记录\n贷款审批\n本人查询（自助查询机）\n"
            "近两年查询记录\n贷后管理\n说 明\n贷款审批"
        )
        result = parse_credit_pdf(data)
        self.assert_schema(result)
        self.assertEqual(result["credit_summary"]["open_accounts"], [
            {"kind": "online_loan", "balance": 0, "limit": 1500.25, "used": None},
            {"kind": "credit_card", "balance": None, "limit": None, "used": None},
            {"kind": "bank_loan", "balance": 500, "limit": None, "used": None},
        ])
        self.assertIsNone(result["credit_summary"]["current_overdue"])
        self.assertEqual(result["credit_summary"]["queries_3m"], 2)

    def test_query_windows_exclude_exact_lower_bounds_and_include_report_day(self):
        data = query_pdf("报告时间：2026-01-10 09:00:00", [
            ("2026年01月10日", "担保资格审查"),
            ("2025年12月11日", "互联网本人查询"),
            ("2025年10月10日", "信用卡审批"),
            ("2025年07月10日", "贷后管理"),
            ("2024年07月10日", "贷款审批"),
        ])
        summary = parse_credit_pdf(data, as_of=date(2026, 11, 17))["credit_summary"]
        recent = {"担保资格审查": 1, "本人查询": 1}
        two = {"total": 2, "hard": 1, "soft": 1, "by_reason": recent}
        self.assertEqual(summary["query_windows"], {
            "1m": two,
            "3m": two,
            "6m": {"total": 3, "hard": 2, "soft": 1, "by_reason": {**recent, "信用卡审批": 1}},
        })
        self.assertEqual(summary["queries_1m"], 2)
        self.assertEqual(summary["queries_3m"], 2)

    def test_query_windows_clamp_leap_month_and_exclude_future(self):
        data = query_pdf("报告时间：2024-03-31", [
            ("2024年04月01日", "贷款审批"),
            ("2024年03月01日", "贷后管理"),
            ("2024年02月29日", "担保资格审查"),
        ])
        windows = parse_credit_pdf(data)["credit_summary"]["query_windows"]
        self.assertEqual(windows["1m"]["by_reason"], {"贷后管理": 1})
        self.assertEqual(windows["3m"]["by_reason"], {"贷后管理": 1, "担保资格审查": 1})

    def test_queries_with_no_valid_report_time_stay_null_including_legacy_segment(self):
        rows = [("2025年12月11日", "贷款审批")]
        for stamp in ("", "报告时间：2026-02-30"):
            with self.subTest(stamp=stamp):
                data = query_pdf(stamp, rows, "近三个月查询记录\n本人查询（自助查询机）\n")
                summary = parse_credit_pdf(data, as_of=date(2026, 1, 10))["credit_summary"]
                self.assertEqual(summary["query_windows"], {"1m": None, "3m": None, "6m": None})
                self.assertIsNone(summary["queries_1m"])
                self.assertIsNone(summary["queries_3m"])

    def test_explicit_one_month_total_preserves_zero_and_rejects_conflicts(self):
        for lines, expected in [
            ("近1个月查询次数：0次", 0),
            ("近一个月查询总次数\n3", 3),
            ("近1个月查询次数：2次\n最近一个月查询次数：3次", None),
            ("近1个月贷款审批次数：2次", None),
            ("近1个月查询记录\n内容模糊", None),
        ]:
            with self.subTest(lines=lines):
                summary = parse_credit_pdf(text_pdf("个人信用报告\n报告时间：2026-01-10\n查询记录\n" + lines))["credit_summary"]
                self.assertEqual(summary["queries_1m"], expected)
                self.assertIsNone(summary["query_windows"]["1m"])

    def test_explicit_query_sections_take_priority_over_dated_detail_table(self):
        data = query_pdf("报告时间：2026-01-10", [("2026年01月10日", "贷款审批")],
                         "近3个月查询记录明细：\n贷记卡审批\n本人查询（自助查询机）\n"
                         "最近六个月的查询记录\n贷后管理\n保前审查\n说 明\n贷款审批")
        summary = parse_credit_pdf(data)["credit_summary"]
        self.assertEqual(summary["query_windows"], {
            "1m": {"total": 1, "hard": 1, "soft": 0, "by_reason": {"贷款审批": 1}},
            "3m": {"total": 2, "hard": 1, "soft": 1, "by_reason": {"信用卡审批": 1, "本人查询": 1}},
            "6m": {"total": 2, "hard": 0, "soft": 1, "by_reason": {"贷后管理": 1, "保前审查": 1}},
        })
        self.assertEqual(summary["queries_3m"], 2)

    def test_overdue_window_counts_account_months_and_needs_explicit_days(self):
        data = text_pdf(
            "个人信用报告\n"
            "2022年05月01日虚构银行发放的500元其他贷款。当前有逾期。\n"
            "2023年12月逾期90天。2024年01月逾期8天。2025年12月逾期15天。\n"
            "2026年01月逾期30天。逾期月份：2025年12月。\n"
            "2023年02月01日虚构银行发放的500元其他贷款。2025年12月逾期2天。"
        )
        summary = parse_credit_pdf(data, date(2025, 12, 30))["credit_summary"]
        self.assertIs(summary["current_overdue"], True)
        self.assertEqual(summary["overdue_2y_count"], 3)
        self.assertEqual(summary["overdue_2y_max_days"], 15)
        self.assertIsNone(summary["queries_3m"])
        missing_days = text_pdf("个人信用报告\n2022年05月01日虚构银行发放的500元其他贷款。逾期月份：2025年12月。")
        summary = parse_credit_pdf(missing_days, date(2025, 12, 30))["credit_summary"]
        self.assertEqual(summary["overdue_2y_count"], 1)
        self.assertIsNone(summary["overdue_2y_max_days"])

    def test_image_only_pdf_probes_and_renders_each_page_at_150_dpi(self):
        original = text_pdf("Sample scan")
        with pymupdf.open(stream=original, filetype="pdf") as source, pymupdf.open() as doc:
            png = source[0].get_pixmap().tobytes("png")
            for _ in range(2):
                page = doc.new_page(width=144, height=72)
                page.insert_image(page.rect, stream=png)
            data = doc.tobytes()
        self.assertEqual(probe_pdf(data), {"has_text": False, "pages": 2, "per_page_text_len": [0, 0]})
        images = render_pdf(data)
        self.assertEqual(len(images), 2)
        for image in images:
            png = base64.b64decode(image)
            self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))
            self.assertEqual(png[16:24], b"\x00\x00\x01,\x00\x00\x00\x96")

    def test_rejects_invalid_and_non_credit_pdf(self):
        with self.assertRaisesRegex(PdfError, "invalid_pdf"):
            probe_pdf(b"%PDF-1.4 broken")
        with self.assertRaisesRegex(PdfError, "not_credit_report"):
            parse_credit_pdf(text_pdf("A text PDF"))

    def test_page_limit_applies_to_probe_parser_and_renderer(self):
        with pymupdf.open() as doc:
            for _ in range(21):
                doc.new_page()
            data = doc.tobytes()
        for operation in (probe_pdf, parse_credit_pdf, render_pdf):
            with self.assertRaisesRegex(PdfError, "page_limit"):
                operation(data)


if __name__ == "__main__":
    unittest.main()
