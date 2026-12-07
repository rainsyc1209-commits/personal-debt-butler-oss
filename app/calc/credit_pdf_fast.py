"""Read a credit PDF once, with Windows OCR for scanned pages."""
from base64 import b64encode
from concurrent.futures import ThreadPoolExecutor
from datetime import date
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
from time import monotonic
from unicodedata import normalize

import pymupdf

from credit_pdf import AMOUNT, parse_credit_text
from pdf_probe import PdfError, open_pdf, pdf_cli

DPI = 150
COMPACT_REPORT_DPI = 165
MAX_IMAGE_SIDE = 2600
OCR_SCRIPT = Path(__file__).with_name("credit_pdf_ocr.ps1")
STARTED_AT = monotonic()
OCR_DEADLINE_SECONDS = 8.0
CHAR_SPACE = re.compile(
    r"(?<=[\u4e00-\u9fff0-9：，。；、,.-]) (?=[\u4e00-\u9fff0-9：，。；、,.-])"
)
DATE_DASH = re.compile(r"(?<=[0-9])[一—–](?=[0-9])")


def spread_gutter(page):
    """Find the low-detail gutter of a photographed spread."""
    if page.rotation not in (90, 270) or page.rect.width < 1.3 * page.rect.height:
        return None
    thumb = page.get_pixmap(matrix=pymupdf.Matrix(.25, .25), colorspace=pymupdf.csGRAY)
    width, height = thumb.width, thumb.height
    if width < 80 or height < 30:
        return None
    pixels = thumb.samples_mv
    edges = [
        sum(abs(pixels[y * width + x] - pixels[(y - 1) * width + x]) for y in range(8, height - 8))
        for x in range(width)
    ]
    bins = [
        sum(edges[i * width // 40:(i + 1) * width // 40])
        / ((i + 1) * width // 40 - i * width // 40)
        for i in range(40)
    ]
    middle = min(range(18, 23), key=bins.__getitem__)
    left = sum(bins[10:17]) / 7
    right = sum(bins[24:31]) / 7
    if min(left, right) > 0 and bins[middle] < .25 * min(left, right):
        if (bins[19] + bins[20]) / 2 < .25 * min(left, right):
            return .5
        return (middle + .5) / 40
    return None


def ocr_images(doc, scanned):
    images = {}
    for index in scanned:
        page = doc[index]
        gutter = spread_gutter(page)
        dpi = 191 if gutter is not None else (COMPACT_REPORT_DPI if len(scanned) <= 10 else DPI)
        scale = min(dpi / 72, MAX_IMAGE_SIDE / max(page.rect.width, page.rect.height))
        if not math.isfinite(scale) or scale <= 0:
            raise PdfError("render_limit")
        pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), colorspace=pymupdf.csGRAY)
        if pix.is_unicolor:
            continue
        if gutter is None:
            images[index, 0] = b64encode(pix.tobytes("jpg", jpg_quality=85))
            continue
        midpoint = round(pix.width * gutter)
        for part, (left, right) in enumerate(((0, midpoint), (midpoint, pix.width))):
            box = pymupdf.IRect(left, 0, right, pix.height)
            leaf = pymupdf.Pixmap(pymupdf.csGRAY, box, False)
            leaf.copy(pix, box)
            images[index, part] = b64encode(leaf.tobytes("jpg", jpg_quality=90))
    return images


def recognize_images(images):
    if not images:
        return []
    remaining = OCR_DEADLINE_SECONDS - (monotonic() - STARTED_AT)
    if remaining <= 0:
        raise PdfError("pdf_timeout")
    try:
        result = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-File", str(OCR_SCRIPT)],
            input=b"\n".join(images.values()) + b"\n",
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=remaining,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
    except OSError:
        return None
    except subprocess.TimeoutExpired as error:
        # The child has already been stopped. Recover only complete page
        # responses written before the deadline and send them for review.
        output, newline, _ = (error.stdout or b"").rpartition(b"\n")
        if not newline:
            raise PdfError("pdf_timeout") from None
        return [json.loads(line) for line in output.decode("utf-8").splitlines()]
    if result.returncode != 0 and not result.stdout:
        return None
    rows = [json.loads(line) for line in result.stdout.decode("utf-8").splitlines()]
    if result.returncode != 0 or len(rows) != len(images):
        raise PdfError("ocr_uncertain")
    return rows


def recognize_parts(images):
    if not any(part for _, part in images):
        rows = recognize_images(images)
        return None if rows is None else dict(zip(images, rows))

    def recognize(side):
        batch = {key: image for key, image in images.items() if key[1] == side}
        try:
            rows = recognize_images(batch)
        except PdfError as error:
            if str(error) != "pdf_timeout":
                raise
            rows = []
        return None if rows is None else dict(zip(batch, rows))

    with ThreadPoolExecutor(max_workers=2) as pool:
        left, right = pool.map(recognize, (0, 1))
    if left is None or right is None:
        return None
    if not left and not right:
        raise PdfError("pdf_timeout")
    return left | right


def normalize_lines(fragments):
    # Windows OCR can return separate columns of fragments for a dense page.
    # Recover the reading order by grouping fragments on the same baseline.
    lines = []
    for fragment in sorted(fragments, key=lambda fragment: fragment[3]):
        if not lines or fragment[3] - lines[-1][0][3] > 0.65 * max(fragment[4], lines[-1][0][4]):
            lines.append([fragment])
        else:
            lines[-1].append(fragment)
    reconstructed = []
    for line in lines:
        parts = []
        right = None
        for phrase, left, end, _, height in sorted(line, key=lambda fragment: fragment[1]):
            if right is not None and left - right > height * 0.65:
                parts.append("  ")
            parts.append(CHAR_SPACE.sub("", phrase))
            right = end
        reconstructed.append("".join(parts))
    text = "\n".join(reconstructed)
    # Keep prose punctuation used by the report parser; normalize the fullwidth
    # thousands separator only in a numeric group.
    text = "".join(char if char in "，；" else normalize("NFKC", char) for char in text)
    text = re.sub(r"(?<=[0-9])，[ \t]*(?=[0-9]{3}(?![0-9]))", ",", text)
    text = re.sub(
        r"(?<![0-9])(?:([0-9]{3})[ \t]+([0-9])|([0-9]{2})[ \t]+([0-9]{2}))(?=年)",
        r"\1\2\3\4", text,
    )
    text = re.sub(r"(?<=[0-9]月)([0-9]{1,2})曰", r"\1日", text)
    text = DATE_DASH.sub("-", text)
    # Some OCR outputs break a numeric date just before a hyphen.
    return re.sub(r"(报告时间[：:]\d{4})\n(\d{1,2}-\d{1,2})", r"\1-\2", text)


def detail_table_accounts(fragments):
    """Read a loan balance only when a dated account table fixes its column."""
    rows = [(normalize_lines([fragment]), *fragment[1:]) for fragment in fragments]
    accounts = []
    for label, left, right, baseline, height in rows:
        if label != "余额" or height <= 0:
            continue
        section = [text for text, _, _, y, _ in rows if 0 < baseline - y < 12 * height]
        headings = [text for text, _, _, y, _ in rows if abs(baseline - y) < height]
        if not any(re.search(r"截至[0-9]{4}年", text) for text in section):
            continue
        if not any(re.search(r"五级分类|账户状态|剩余|还款", text) for text in headings):
            continue
        if not any(re.search(r"个人[^。；]{0,8}贷款", text) for text in section):
            continue
        center = (left + right) / 2
        candidates = [
            text for text, x1, x2, y, _ in rows
            if 1.2 * height < y - baseline < 4 * height
            and abs((x1 + x2) / 2 - center) < height
            and re.fullmatch(AMOUNT, text)
        ]
        if len(candidates) != 1:
            continue
        balance = float(candidates[0].replace(",", ""))
        if 0 < balance <= 10**12:
            accounts.append({"kind": "other", "balance": balance, "limit": None, "used": None})
    return accounts


def read_credit_pdf(data, as_of, local_ocr):
    with open_pdf(data) as doc:
        texts = [page.get_text() for page in doc]
        scanned = [index for index, text in enumerate(texts) if not text.strip() and doc[index].get_image_info()]
        if not scanned and any(text.strip() for text in texts):
            return {"mode": "credit_pdf_text", "summary": parse_credit_text("\n".join(texts), len(texts), as_of)}
        if not local_ocr or os.name != "nt":
            return {"mode": "scan", "pages": len(texts)}

        parts = recognize_parts(ocr_images(doc, scanned or range(len(texts))))
        if parts is None:
            return {"mode": "scan", "pages": len(texts)}
        table_accounts = []
        for index in scanned or range(len(texts)):
            page_parts = [parts[index, part] for part in (0, 1) if (index, part) in parts]
            if page_parts:
                texts[index] = "\n".join(normalize_lines(part) for part in page_parts)
                for part in page_parts:
                    table_accounts.extend(detail_table_accounts(part))
        try:
            summary = parse_credit_text("\n".join(texts), len(texts), as_of, ocr=True, table_accounts=table_accounts)
        except PdfError as error:
            if str(error) == "not_credit_report":
                raise PdfError("ocr_uncertain") from None
            raise
        credit = summary["credit_summary"]
        # A blank or unparsed scan gives no evidence that the user has no
        # accounts. Keep unknown amounts on recognized rows for manual review.
        if not credit["open_accounts"] and not any(
            credit[field] is not None
            for field in ("current_overdue", "overdue_2y_count", "queries_1m", "queries_3m")
        ):
            raise PdfError("ocr_uncertain")
        return {"mode": "credit_pdf_ocr", "summary": summary}


if __name__ == "__main__":
    day = date.fromisoformat(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1] else None
    pdf_cli(lambda data: read_credit_pdf(data, day, "--local-ocr" in sys.argv[2:]))
