"""Stage English journal classes and the PSNFSS Times/Helvetica/Courier stack.

Run after stage-template-runtime.py. Requires TeX Live latex-base,
latex-recommended, latex-extra, fonts-recommended and plain-generic.
Pass --dist for an unpacked texmf-dist overlay on the system distribution.
"""
import argparse
from pathlib import Path
import shutil
import subprocess


PACKAGES = (
    "tex/generic/babel", "tex/generic/babel/locale/en", "tex/generic/babel-english",
    "tex/generic/ulem", "tex/latex/psnfss", "tex/latex/fancyhdr", "tex/latex/booktabs",
    "tex/latex/caption", "tex/latex/lastpage", "tex/latex/titlesec", "tex/latex/enumitem",
    "tex/latex/lipsum", "tex/latex/microtype", "tex/latex/l3packages/xparse", "tex/latex/l3packages/l3keys2e",
    "fonts/tfm/adobe/symbol", "fonts/type1/urw/symbol",
    "fonts/tfm/public/latex-fonts", "fonts/type1/public/amsfonts/latxfont",
    "fonts/tfm/public/rsfs", "fonts/type1/public/rsfs", "fonts/map/dvips/rsfs",
    *(f"fonts/{kind}/{family}" for kind in ("tfm/adobe", "vf/adobe", "type1/urw")
      for family in ("times", "helvetic", "courier")),
)


def stage(runtime, roots):
    target = runtime.resolve() / "texmf"
    if not (target / "tex/latex/preprint/authblk.sty").is_file():
        raise SystemExit(f"Stage the starter runtime first in {runtime}")
    for name in PACKAGES:
        source = next((p / name for p in roots if (p / name).is_dir()), None)
        if not source:
            raise SystemExit(f"Missing TeX Live package {name}")
        # Load only the English locale. The full locale tree has hundreds
        # of subdirectories and other languages need additional hyphenation.
        ignore = shutil.ignore_patterns("locale") if name == "tex/generic/babel" else None
        shutil.copytree(source, target / name, dirs_exist_ok=True, ignore=ignore)
    # An unpacked fonts-recommended package may not have been installed when
    # the system pdftex.map was produced. Mathptmx uses RSFS for script glyphs.
    fontmap = target / "fonts/map/dvips/pdftex.map"
    present = {line.split()[0] for line in fontmap.read_text(encoding="latin-1").splitlines() if line.strip()}
    script = target / "fonts/map/dvips/rsfs/rsfs.map"
    with fontmap.open("a", encoding="latin-1", newline="\n") as output:
        for line in script.read_text(encoding="latin-1").splitlines():
            if line.startswith("rsfs") and line.split()[0] not in present:
                output.write("\n" + line + "\n")
    subprocess.run(["mktexlsr", str(target)], check=True)
    print(f"Staged {len(PACKAGES)} journal dependencies in {target}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runtime", type=Path, nargs="+")
    parser.add_argument("--dist", type=Path, action="append", default=[])
    args = parser.parse_args()
    system = Path(subprocess.check_output(["kpsewhich", "-var-value=TEXMFDIST"], text=True).strip())
    for runtime in args.runtime:
        stage(runtime, args.dist + [system])
