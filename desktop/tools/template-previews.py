"""Render the first page of every starter to assets/templates/<key>/preview.png (the New paper gallery).

usage: python tools/template-previews.py <app dir with goatex-pdf, goatex-bibtex and runtime/> [key ...]
Typesets each starter with the PDF exporter (tools/review/templates.py) and renders page 1 with
pypdfium2 at 300 px wide. Run it again after changing a starter.
"""
from pathlib import Path
import sys
import tempfile

import pypdfium2 as pdfium

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here / "review"))
from templates import verify  # noqa: E402

WIDTH = 300


def main():
    app = Path(sys.argv[1]).resolve()
    templates = here.parent / "assets" / "templates"
    keys = sys.argv[2:] or [line.split("\t")[0] for line in
                            (templates / "catalog.tsv").read_text(encoding="utf-8").splitlines() if line.strip()]
    for key in keys:
        with tempfile.TemporaryDirectory(prefix="goatex-preview-") as work:
            out = Path(work)
            verify(app, templates / key, out, True)
            pdf = pdfium.PdfDocument(str(out / "state" / "main.pdf"))
            page = pdf[0]
            image = page.render(scale=WIDTH / page.get_width()).to_pil().convert("RGB")
            target = templates / key / "preview.png"
            image.save(target, optimize=True)
            print(f"{key}: {image.size[0]}x{image.size[1]}, {target.stat().st_size} bytes")
            page.close()
            pdf.close()


if __name__ == "__main__":
    main()
