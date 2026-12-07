"""Render each PDF page to PNG at 150 DPI without creating files."""
import base64
import math
import sys

from pdf_probe import PdfError, open_pdf, pdf_cli


DPI = 150


def render_pdf(data, page_index=None):
    with open_pdf(data) as doc:
        pages = doc if page_index is None else (doc[page_index],)
        images = []
        for page in pages:
            # Bound decoded pixel memory for malformed/oversized page geometry.
            width = math.ceil(page.rect.width * DPI / 72)
            height = math.ceil(page.rect.height * DPI / 72)
            if not 0 < width * height <= 20_000_000:
                raise PdfError("render_limit")
            png = page.get_pixmap(dpi=DPI, alpha=False).tobytes("png")
            images.append(base64.b64encode(png).decode("ascii"))
        return images


if __name__ == "__main__":
    pdf_cli(lambda data: render_pdf(data, int(sys.argv[1]) if len(sys.argv) > 1 else None))
