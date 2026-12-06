"""Add the web starter dependencies to an existing native runtime.

Use TeX Live latex-recommended, latex-extra, publishers, pictures and cm-super.
For unpacked packages point --dist at texmf-dist and --cm-super at texmf.
"""
from pathlib import Path
import argparse
import shutil
import subprocess


PACKAGES = (
    "tex/latex/beamer", "tex/latex/translator", "tex/latex/pgf", "tex/generic/pgf",
    "tex/latex/xcolor", "tex/latex/etoolbox", "tex/latex/preprint", "tex/latex/cite",
    "tex/latex/setspace", "tex/latex/lineno", "tex/latex/mnras", "tex/latex/textcase",
    "bibtex/bst/mnras", "bibtex/bst/nature", "bibtex/bst/vancouver",
    "tex/latex/revtex", "tex/latex/ieeetran", "tex/latex/elsarticle",
    "bibtex/bst/revtex", "bibtex/bst/ieeetran", "bibtex/bst/elsarticle",
    "tex/latex/url", "tex/latex/tools",
)


def stage(runtime, roots, companion):
    target = runtime.resolve() / "texmf"
    if not (target / "tex/latex/base/article.cls").is_file():
        raise SystemExit(f"{runtime} must be an existing GOATeX runtime")
    for name in PACKAGES:
        source = next((p / name for p in roots if (p / name).is_dir()), None)
        if not source:
            raise SystemExit(f"Missing TeX Live package {name}")
        shutil.copytree(source, target / name, dirs_exist_ok=True)
    # MNRAS and Springer use TS1 punctuation in six- and eight-point text. The
    # minimal CM-Super package has only the ten-point Type 1 outlines.
    mapping = companion / "fonts/map/dvips/cm-super/cm-super-extended-ts1.map"
    extra = [line for line in mapping.read_text(encoding="latin-1").splitlines()
             if line.startswith(("tcrm0600 ", "tcrm0800 "))]
    if len(extra) != 2:
        raise SystemExit("Cannot locate the CM-Super TS1 font mappings")
    fontmap = target / "fonts/map/dvips/pdftex.map"
    present = {line.split()[0] for line in fontmap.read_text(encoding="latin-1").splitlines() if line.strip()}
    for line in extra:
        font = Path("fonts/type1/public/cm-super") / line.split()[-1].lstrip("<")
        if not (companion / font).stat().st_size:
            raise SystemExit("Empty CM-Super outlines. Run t1c2pfb on cm-super.t1c in the unpacked fonts directory.")
        shutil.copy2(companion / font, target / font)
        if line.split()[0] not in present:
            with fontmap.open("a", encoding="latin-1", newline="\n") as output:
                output.write("\n" + line + "\n")
    subprocess.run(["mktexlsr", str(target)], check=True)
    print(f"Staged {len(PACKAGES)} template dependencies in {target}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runtime", type=Path, nargs="+")
    parser.add_argument("--dist", type=Path, action="append", default=[])
    parser.add_argument("--cm-super", type=Path)
    args = parser.parse_args()
    system = Path(subprocess.check_output(["kpsewhich", "-var-value=TEXMFDIST"], text=True).strip())
    companion = args.cm_super
    if not companion:
        path = subprocess.run(["kpsewhich", "sfrm0800.pfb"], text=True, capture_output=True).stdout.strip()
        if not path:
            parser.error("Install cm-super or supply --cm-super pointing to the extracted texmf root.")
        companion = Path(path).parents[4]
    for runtime in args.runtime:
        stage(runtime, args.dist + [system], companion)
