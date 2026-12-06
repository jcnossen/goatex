"""Test native preview and PDF output for the starters or a copy of an existing project."""
from pathlib import Path
import argparse
import os
import re
import shutil
import subprocess
import tempfile


def verify(app, template, output, pdf, entry="main.tex"):
    runtime = app / "runtime"
    texmf = runtime / "texmf"
    suffix = ".exe" if os.name == "nt" else ""
    source = output / "project"
    state = output / "state"
    shutil.copytree(template, source, ignore=shutil.ignore_patterns(".git", ".review", ".claude"))
    job = Path(entry).stem
    state.mkdir()
    env = dict(os.environ, TEXFORMATS=str(runtime), TEXMFCNF=str(runtime), GOATEX_TEXMF=str(texmf),
               openout_any="p", shell_escape="f", BIBINPUTS=os.pathsep.join([str(state), str(source)]),
               BSTINPUTS=os.pathsep.join([str(source), str(texmf / "bibtex/bst") + "//"]))
    if not pdf:
        env.update(GTX_DL="1", GTX_SERVE=str(state))
    exe = app / (("goatex-pdf" if pdf else "goatex-engine") + suffix)
    args = [exe, "-progname=pdflatex", "-fmt=pdflatex", "-no-shell-escape", "-interaction=batchmode",
            "-halt-on-error", "-no-parse-first-line", "-output-directory=" + str(state), entry]
    for step in range(4):
        tex = subprocess.run(args, cwd=source, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=45)
        log = state / (job + ".log")
        text = log.read_text(errors="replace") if log.exists() else tex.stdout.decode(errors="replace")
        if tex.returncode:
            err = text.find("\n!")
            raise RuntimeError(text[err:err + 260].strip() if err >= 0 else text[-450:])
        aux = state / (job + ".aux")
        if not step and aux.exists() and b"\\bibdata{" in aux.read_bytes():
            bib = subprocess.run([app / ("goatex-bibtex" + suffix), job], cwd=state, env=env,
                                 stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=45)
            if bib.returncode or not (state / (job + ".bbl")).read_bytes():
                raise RuntimeError(bib.stdout.decode(errors="replace")[-450:])
            continue
        if re.search(r"undefined (?:citations|references)|Rerun to get cross-references right|"
                     r"Rerun to get citations correct|Citation .+ undefined|Label\(s\) may have changed", text, re.I):
            continue
        break
    else:
        raise RuntimeError("Citations or cross-references did not converge")
    if pdf:
        data = (state / (job + ".pdf")).read_bytes()
        if not data.startswith(b"%PDF-") or b"%%EOF" not in data[-128:]:
            raise RuntimeError("PDF is incomplete")
        return f"{len(data)} PDF bytes"
    pages = (state / "pages").read_text().splitlines()
    if not pages or (template.name == "beamer" and len(pages) != 3):
        raise RuntimeError(f"Unexpected page count {len(pages)}")
    outlines = set()
    encodings = set()
    images = 0
    for page in pages:
        dl = (state / "dl" / (page.split()[0] + ".gdl")).read_text(errors="replace")
        if not re.search(r"^[cC] ", dl, re.M):
            raise RuntimeError("No glyphs on page")
        # A virtual font has no outline of its own. The painter skips the
        # source marker (t) and draws physical glyphs (C) from the expansion.
        fonts = {}
        active = None
        for row in dl.splitlines():
            if row.startswith("F "):
                fonts[row.split()[1]] = row
            elif row.startswith("f "):
                active = row.split()[1]
            elif row.startswith(("c ", "C ")):
                record = fonts.get(active, "")
                fields = record.split("\t")
                if len(fields) < 3 or fields[1] == "-":
                    raise RuntimeError(f"Missing physical font for glyph {row}: {record}")
                outlines.add(fields[1])
                if fields[2] != "-":
                    encodings.add(fields[2])
            elif row.startswith("I "):
                images += 1
    for path in outlines | encodings:
        if not Path(path).is_file() or not Path(path).stat().st_size:
            raise RuntimeError(f"Missing outline or encoding {path}")
    return f"{len(pages)} pages / {len(outlines)} outlines / {images} images"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--templates", type=Path)
    parser.add_argument("--only", action="append")
    parser.add_argument("--project", type=Path, help="Test an existing paper in a temporary copy")
    parser.add_argument("--entry", action="append", help="Top-level TeX file for --project (repeatable)")
    parser.add_argument("--preview-only", action="store_true")
    args = parser.parse_args()
    app = args.bin.resolve()
    templates = (args.templates or app / "templates").resolve()
    if args.project:
        keys = args.entry or ["main.tex"]
        if any(Path(e).name != e or not e.endswith(".tex") or not (args.project / e).is_file() for e in keys):
            parser.error("Entries must be existing top-level .tex files")
    else:
        keys = [line.split("\t")[0] for line in (templates / "catalog.tsv").read_text(encoding="utf-8").splitlines() if line]
    if not keys or set(args.only or []) - set(keys):
        raise SystemExit("Missing templates")
    failed = []
    for key in args.only or keys:
        try:
            results = []
            for pdf in ((False,) if args.preview_only else (False, True)):
                with tempfile.TemporaryDirectory(prefix="goatex-starter-") as tmp:
                    results.append(verify(app, args.project or templates / key, Path(tmp), pdf,
                                          key if args.project else "main.tex"))
            print(f"PASS {key} / " + " / ".join(results), flush=True)
        except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
            print(f"FAIL {key} / {error}", flush=True)
            failed.append(key)
    if failed:
        raise SystemExit("Failed documents: " + ", ".join(failed))
