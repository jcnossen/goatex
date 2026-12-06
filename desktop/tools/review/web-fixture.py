"""Prepare the web editor's API fixture from the same Git project and GOATeX engine as Windows."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("site", type=Path, help="Checkout containing goatex/app and editor/glyphs.py")
parser.add_argument("paper", type=Path, help="Git fixture produced by tools/review-fixture.py")
parser.add_argument("bin", type=Path, help="Extracted desktop app containing runtime/ and goatex-engine")
parser.add_argument("--out", type=Path, default=Path("build/review"))
args = parser.parse_args()
paper, output, binary = args.paper.resolve(), args.out.resolve(), args.bin.resolve()
output.mkdir(parents=True, exist_ok=True)
sys.path.insert(0, str(args.site.resolve() / "editor"))
os.environ["GTX_GLYPH_CACHE"] = str(output / "web-font-cache")
import glyphs  # The hosted editor's own code for font outlines and metrics.


def git(*command, check=True):
    return subprocess.run(
        ["git", "-c", "safe.directory=" + paper.as_posix(), "-C", str(paper), *command],
        encoding="utf-8", capture_output=True, check=check,
    )


if not (paper / ".git").exists():
    parser.error("Provide the Git fixture with main.tex, notes.tex, and references.bib.")
state = output / "web-state"
state.mkdir(exist_ok=True)
runtime = binary / "runtime"
env = {**os.environ, "GTX_DL": "1", "GTX_SERVE": str(state), "GOATEX_TEXMF": str(runtime / "texmf"),
       "TEXMFCNF": str(runtime), "TEXFORMATS": str(runtime)}
executable = binary / ("goatex-engine.exe" if os.name == "nt" else "goatex-engine")
subprocess.run([str(executable), "-progname=pdflatex", "-fmt=pdflatex", "-no-shell-escape",
                "-interaction=batchmode", "-halt-on-error", "-output-directory=" + str(state),
                "main.tex"], cwd=paper, env=env, check=True)
data = {"repo": "local/paper", "branch": git("branch", "--show-current").stdout.strip(),
        "texts": {}, "hashes": {}, "dls": {}, "fonts": {}, "tfms": {}, "heads": {}, "commits": [], "changes": []}
for file in sorted(paper.rglob("*")):
    if ".git" in file.parts or not file.is_file():
        continue
    raw = file.read_bytes()
    rel = file.relative_to(paper).as_posix()
    data["texts"][rel] = raw.decode("utf-8")
    data["hashes"][rel] = hashlib.sha256(raw).hexdigest()
for row in (state / "pages").read_text().splitlines():
    digest = row.split()[0]
    rows = (state / "dl" / (digest + ".gdl")).read_text(encoding="utf-8").splitlines()
    for i, record in enumerate(rows):
        if not record.startswith("F "):
            continue
        # The desktop font record uses tabs around filenames to preserve spaces;
        # the reference expects space-separated, server-relative font identifiers.
        fields = record.split("\t")
        if len(fields) == 4:
            prefix, pfb, enc, transforms = fields
        else:
            tag, number, size, tfm, ps, pfb, enc, slant, extend = record.split()
            prefix = " ".join((tag, number, size, tfm, ps))
            transforms = slant + " " + extend
        tfm = prefix.split()[3]
        font_key, enc_key = Path(pfb).name, Path(enc).name
        if pfb != "-" and font_key not in data["fonts"]:
            data["fonts"][font_key] = glyphs._build(pfb, enc if enc != "-" else None)
        if tfm not in data["tfms"]:
            metrics = next((runtime / "texmf/fonts/tfm").rglob(tfm + ".tfm"), None)
            if metrics:
                data["tfms"][tfm] = glyphs.tfm_parse(metrics)
        rows[i] = " ".join((prefix, font_key, enc_key, transforms))
    data["dls"][digest] = "\n".join(rows) + "\n"
for line in git("log", "--format=%H%x09%h%x09%an%x09%at%x09%s").stdout.splitlines():
    full, short, author, when, subject = line.split("\t", 4)
    data["commits"].append({"full": full, "hash": short, "author": author, "time": int(when),
                            "subject": subject, "pushed": False})
    data["heads"][full] = {}
    for rel in data["texts"]:
        result = git("show", full + ":" + rel, check=False)
        if result.returncode == 0:
            data["heads"][full][rel] = result.stdout
for line in git("status", "--porcelain").stdout.splitlines():
    data["changes"].append({"code": line[:2], "path": line[3:]})
(output / "web-data.json").write_text(json.dumps(data), encoding="utf-8")
