"""Bounded, in-memory PDF access shared by the PDF commands."""
import json
import sys

import pymupdf


MAX_BYTES = 20 * 1024 * 1024
MAX_PAGES = 20


class PdfError(ValueError):
    pass


def open_pdf(data):
    if len(data) > MAX_BYTES:
        raise PdfError("size_limit")
    if not data.startswith(b"%PDF-"):
        raise PdfError("invalid_pdf")
    try:
        doc = pymupdf.open(stream=data, filetype="pdf")
    except (RuntimeError, ValueError):
        raise PdfError("invalid_pdf") from None
    if doc.needs_pass or not doc.page_count or doc.page_count > MAX_PAGES:
        reason = "page_limit" if doc.page_count > MAX_PAGES else "invalid_pdf"
        doc.close()
        raise PdfError(reason)
    return doc


def probe_pdf(data):
    with open_pdf(data) as doc:
        lengths = [len("".join(page.get_text().split())) for page in doc]
    return {"has_text": any(lengths), "pages": len(lengths), "per_page_text_len": lengths}


def pdf_cli(operation):
    # Read binary stdin and emit only a JSON result or a fixed error code.
    pymupdf.TOOLS.mupdf_display_errors(False)
    pymupdf.TOOLS.mupdf_display_warnings(False)
    try:
        result = operation(sys.stdin.buffer.read(MAX_BYTES + 1))
    except PdfError as error:
        result = {"error": str(error)}
    except Exception:
        result = {"error": "pdf_failed"}
    print(json.dumps(result, ensure_ascii=True, allow_nan=False))


if __name__ == "__main__":
    pdf_cli(probe_pdf)
