"""Deterministic extraction for text-based personal credit reports."""
from calendar import monthrange
from collections import Counter
from datetime import date
import re
import sys

from pdf_probe import PdfError, open_pdf, pdf_cli


DATE = r"[0-9]{4}年[0-9]{1,2}月[0-9]{1,2}日"
MONTH = r"([0-9]{4})年(1[0-2]|0?[1-9])月"
AMOUNT = r"([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.([0-9]{1,2}))?(?![0-9]|[,.][0-9]|万|亿)"
# PyMuPDF often extracts row numbers in a separate block. The issue date,
# institution, and verb identify each entry even when its text wraps a page.
ACCOUNT_START = re.compile(rf"(?m)^[ \t]*(?:[0-9]+[.、][ \t]*)?(?={DATE})")
ACCOUNT_DETAILS = (
    r"(?P<institution>[^。，；]{1,140}?)(?:发放的|为)"
    r"(?P<product>(?:[0-9,.]+元(?:[（(][^）)]{1,12}[）)])?)?"
    r"(?:准?贷记卡|[^。，；：:（）()]{0,30}?贷款)(?:授信)?)"
)
ACCOUNT_HEAD = re.compile(rf"^{DATE}" + ACCOUNT_DETAILS)
# OCR can attach the printed row number to the date, or misread individual
# date glyphs. That date is used only as a boundary and is never reported.
OCR_DATE = r"[0-9Oo〇]{4}年[^年月。；\n]{1,4}月[^年月日曰。；\n]{1,4}[日曰]"
OCR_NUMBER = r"[0-9OoIl|。、,，:：. \t]{0,7}?"
OCR_ACCOUNT_START = re.compile(rf"(?m)^[ \t]*(?:{OCR_NUMBER})(?={OCR_DATE})")
OCR_ACCOUNT_HEAD = re.compile(rf"^{OCR_DATE}" + ACCOUNT_DETAILS)
DUE = re.compile(rf"{DATE}\s*到期")
CLOSED = re.compile(rf"{MONTH}(?:已)?(?:结清|销户)")
CURRENT = re.compile(r"当前(无|有)逾期")
# Snapshot dates such as “截至2025年11月，余额…” never denote an overdue month.
OVERDUE_MONTH = re.compile(rf"{MONTH}(?:，)?(?:发生(?:[0-9]+次)?逾期|逾期(?:[0-9]+天|[，。；、]|$))")
MONTH_LIST = re.compile(rf"逾期月份[：:]((?:{MONTH}[、，,；;]?)+)")
NO_HISTORY = re.compile(
    r"(?m)^发生过逾期的账户数[ \t]*\n((?:[ \t]*(?:--|[0-9]+)[ \t]*\n){4})"
)
QUERY_HEADER = re.compile(r"(?m)^[ \t]*查询记录[ \t]*$")
QUERY_END = re.compile(r"(?m)^[ \t]*(?:说[ \t]*明|报告说明)[ \t]*$")
REPORT_DATE = re.compile(r"报告时间[：:]\s*([0-9]{4}-[0-9]{2}-[0-9]{2})")
QUERY_WINDOW = re.compile(
    r"(?m)^[ \t]*(?:最近|近)([0-9]+|[一二两三四五六七八九十]+)(个月|年)"
    r"(?:的)?查询记录(?:明细)?[：:]?[ \t]*$"
)
QUERY_TABLE = re.compile(r"(?m)^[ \t]*(?:机构|个人)查询记录明细[：:]?[ \t]*$")
QUERY_ROW = re.compile(rf"(?m)^[ \t]*(?:[0-9]+[.、]?[ \t]+)?({DATE})(?=\s|$)")
QUERY_MONTHS = {1: ("1", "一"), 3: ("3", "三"), 6: ("6", "六")}
QUERY_TOTAL_1M = re.compile(
    r"(?m)^[ 	]*(?:最近|近)[ 	]*(?:1|一)[ 	]*个月(?:的)?查询(?:总)?次数[ 	]*"
    r"(?:为|[：:])?[ 	]*(?:\n[ 	]*)?([0-9]{1,5})(?:[ 	]*次)?[。 	]*$"
)
# 非监管定义，行业惯用口径，待法务/风控确认。
QUERY_CLASS = {
    "贷款审批": "hard", "信用卡审批": "hard", "担保资格审查": "hard",
    "贷后管理": "soft", "本人查询": "soft",
}
QUERY_REASON = re.compile(
    r"(?<!\S)(贷记卡审批|信用卡审批|贷款审批|贷后管理|担保资格审查|保前审查|资信审查|融资审批|"
    r"法人代表、负责人、高管等资信审\s*查|\S+本人\S*|本人\S+)(?=[ \t\n（(]|$)"
)


def report_text(doc):
    return clean_report_text("\n".join(page.get_text() for page in doc))


def clean_report_text(text):
    # Remove page furniture before joining wrapped account sentences.
    return re.sub(r"(?m)^[ \t]*(?:第\s*[0-9]+\s*页[，,]\s*共\s*[0-9]+\s*页|[0-9]+\.)[ \t]*$", "", text)


def query_section(text):
    heading = QUERY_HEADER.search(text)
    return QUERY_END.split(text[heading.end():], maxsplit=1)[0] if heading else None


def printed_report_date(text):
    match = REPORT_DATE.search(text)
    try:
        return date.fromisoformat(match[1]) if match else None
    except ValueError:
        return None


def normalize_query_reason(reason):
    if "本人" in reason:
        return "本人查询"
    return "信用卡审批" if reason == "贷记卡审批" else re.sub(r"\s+", "", reason)


def query_rows(section):
    for table in QUERY_TABLE.split(section):
        rows = list(QUERY_ROW.finditer(table))
        for index, row in enumerate(rows):
            try:
                queried_on = date(*map(int, re.findall(r"[0-9]+", row[1])))
            except ValueError:
                continue
            end = rows[index + 1].start() if index + 1 < len(rows) else len(table)
            reasons = QUERY_REASON.findall(table[row.end():end])
            yield queried_on, normalize_query_reason(reasons[-1]) if reasons else "其他"


def months_before(day, months):
    year, month = divmod(day.year * 12 + day.month - 1 - months, 12)
    month += 1
    return date(year, month, min(day.day, monthrange(year, month)[1]))


def query_stats(reasons):
    counts = Counter(reasons)
    return {
        "total": sum(counts.values()),
        "hard": sum(counts[reason] for reason, group in QUERY_CLASS.items() if group == "hard"),
        "soft": sum(counts[reason] for reason, group in QUERY_CLASS.items() if group == "soft"),
        "by_reason": dict(counts),
    }


def query_windows(section, report_date):
    windows = {f"{months}m": None for months in QUERY_MONTHS}
    if not section or report_date is None:
        return windows
    headings = list(QUERY_WINDOW.finditer(section))
    detail_rows = list(query_rows(section[:headings[0].start()] if headings else section))
    explicit = {}
    for index, heading in enumerate(headings):
        end = headings[index + 1].start() if index + 1 < len(headings) else len(section)
        body = section[heading.end():end]
        if heading[2] == "年":
            detail_rows.extend(query_rows(body))
        else:
            explicit.setdefault(heading[1], body)
    for months, labels in QUERY_MONTHS.items():
        key = f"{months}m"
        body = next((explicit[label] for label in labels if label in explicit), None)
        if body is not None:
            # Some legacy reports give an explicit window without dates on each row.
            rows = list(query_rows(body))
            reasons = (reason for _, reason in rows) if rows else map(normalize_query_reason, QUERY_REASON.findall(body))
            stats = query_stats(reasons)
            if months != 1 or stats["total"] or re.search(r"(?m)^\s*(?:无|无查询记录|无记录)\s*[。]?$", body):
                windows[key] = stats
                continue
        if detail_rows:
            # Left-open and right-closed. Clamp month-end before excluding
            # the lower bound, and include queries on the report date itself.
            lower = months_before(report_date, months)
            windows[key] = query_stats(reason for day, reason in detail_rows if lower < day <= report_date)
    return windows


def amount(text, label):
    match = re.search(r"(?:" + label + r")(?:为|[:：])?" + AMOUNT, text)
    if not match:
        return None
    whole = int(match[1].replace(",", ""))
    value = float(f"{whole}.{match[2]}") if match[2] is not None else whole
    return value if value <= 10**12 else None


def account_entries(text, *, ocr=False):
    credit = re.split(r"(?m)^[ \t]*(?:非信贷交易记录|公共记录|查询记录)[ \t]*$", text, maxsplit=1)[0]
    # A wrapped maturity date belongs to the current entry.
    start = OCR_ACCOUNT_START if ocr else ACCOUNT_START
    header = OCR_ACCOUNT_HEAD if ocr else ACCOUNT_HEAD
    maturity = re.compile(OCR_DATE + r"\s*到期") if ocr else DUE
    positions = [match.end() for match in start.finditer(credit) if not maturity.match(credit, match.end())]
    positions.append(len(credit))
    for start, end in zip(positions, positions[1:]):
        entry = re.sub(r"\s+", "", credit[start:end])
        head = header.match(entry)
        if not head:
            continue
        product = head["product"]
        kind = "credit_card" if "贷记卡" in product else (
            "online_loan" if re.search(r"消费金融|小额贷款", head["institution"]) else "bank_loan"
        )
        detail = entry[head.end():]
        yield kind, detail


def overdue_history(entries, summary, as_of):
    if as_of is None:
        return None, None
    total = 0
    days = []
    complete_days = True
    for _, detail in entries:
        dated = list(OVERDUE_MONTH.finditer(detail))
        listed = [month for match in MONTH_LIST.finditer(detail) for month in re.finditer(MONTH, match[1])]
        months = {}
        for match in dated + listed:
            year, month = int(match[1]), int(match[2])
            age = (as_of.year - year) * 12 + as_of.month - month
            if 0 <= age < 24:
                duration = re.search(r"逾期([0-9]+)天", match[0])
                if duration:
                    months[(year, month)] = max(months.get((year, month), 0) or 0, int(duration[1]))
                else:
                    months.setdefault((year, month), None)
        total += len(months)
        days.extend(day for day in months.values() if day is not None)
        complete_days &= all(day is not None for day in months.values())
    if total:
        return total, max(days) if complete_days else None
    return (0, None) if summary else (None, None)


def parse_credit_pdf(data, as_of=None):
    """Return the PRD 7.1 recognition envelope and page count.

    An injected date fixes the 24 calendar month window (inclusive current
    month). Standalone use defaults to the printed report date when available.
    """
    with open_pdf(data) as doc:
        return parse_credit_text("\n".join(page.get_text() for page in doc), doc.page_count, as_of)


def parse_credit_text(text, pages, as_of=None, *, ocr=False, table_accounts=()):
    text = clean_report_text(text)
    report_date = printed_report_date(text)
    if as_of is None:
        as_of = report_date
    if not table_accounts and not re.search(r"个人信用报告|(?m:^[ \t]*信贷记录[ \t]*$)", text):
        raise PdfError("not_credit_report")

    entries = list(account_entries(text, ocr=ocr))
    historical = NO_HISTORY.search(text)
    no_history = bool(historical and all(token in {"--", "0"} for token in historical[1].split()))
    open_accounts = []
    statuses = []
    for kind, detail in entries:
        if CLOSED.search(detail):
            continue
        limit = amount(detail, r"信用额度")
        balance = amount(detail, r"(?<!分期)余额")
        used = amount(detail, r"已使用额度|已用额度") if kind == "credit_card" else None
        # Keep explicitly inactive cards. A contractual maturity date alone
        # cannot establish an open account or determine a monthly due day.
        if not (re.search(r"截至|未结清|未销户", detail)
                or any(value is not None for value in (limit, balance, used))
                or CURRENT.search(detail)):
            continue
        status = CURRENT.search(detail)
        statuses.append(status[1] == "有" if status else None)
        open_accounts.append({"kind": kind, "balance": balance, "limit": limit, "used": used})

    current_overdue = True if True in statuses else (
        False if no_history or statuses and all(status is False for status in statuses) else None
    )
    count, max_days = overdue_history(entries, no_history and current_overdue is not True, as_of)
    windows = query_windows(query_section(text), report_date)
    # An explicitly printed total may be present without dated query rows.
    printed_1m = {int(count) for count in QUERY_TOTAL_1M.findall(text)}
    queries_1m = windows["1m"]["total"] if windows["1m"] is not None else (
        next(iter(printed_1m)) if len(printed_1m) == 1 else None
    )
    return {
        "doc_type": "credit_report", "loans": [], "quote": None, "pages": pages,
        "credit_summary": {
            "open_accounts": open_accounts or list(table_accounts), "current_overdue": current_overdue,
            "overdue_2y_count": count, "overdue_2y_max_days": max_days,
            "queries_1m": queries_1m,
            "queries_3m": windows["3m"]["total"] if windows["3m"] is not None else None,
            "query_windows": windows,
        },
    }


if __name__ == "__main__":
    pdf_cli(lambda data: parse_credit_pdf(data, date.fromisoformat(sys.argv[1]) if len(sys.argv) > 1 else None))
