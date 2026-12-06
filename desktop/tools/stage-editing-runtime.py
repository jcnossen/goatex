"""Copy article editing packages and the TS1 companion fonts into an existing TeX tree."""
import argparse
from pathlib import Path
import shutil
import subprocess

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("runtime", type=Path)
parser.add_argument("--cm-super", type=Path, help="extracted cm-super-minimal texmf root")
args = parser.parse_args()
root = args.runtime.resolve() / "texmf"
dist = Path(subprocess.check_output(["kpsewhich", "-var-value=TEXMFDIST"], text=True).strip())
if args.cm_super:
    companion = args.cm_super.resolve()
else:
    path = subprocess.check_output(["kpsewhich", "sfrm1000.pfb"], text=True).strip()
    if not path:
        parser.error("Install cm-super-minimal or pass --cm-super with its extracted texmf directory.")
    companion = Path(path).parents[4]

for name in ["tex/latex/amsmath", "tex/latex/amsfonts", "fonts/tfm/jknappen/ec"]:
    shutil.copytree(dist / name, root / name, dirs_exist_ok=True)
for name in ["fonts/type1/public/cm-super", "fonts/enc/dvips/cm-super"]:
    shutil.copytree(companion / name, root / name, dirs_exist_ok=True)
fontmap = root / "fonts/map/dvips/pdftex.map"
original = fontmap.read_text(encoding="latin-1").splitlines()
present = {line.split()[0] for line in original if line.strip()}
source = companion / "fonts/map/dvips/cm-super/cm-super-minimal-ts1.map"
with fontmap.open("a", encoding="latin-1", newline="\n") as out:
    for line in source.read_text(encoding="latin-1").splitlines():
        if line.strip() and line.split()[0] not in present:
            out.write(line + "\n")
subprocess.run(["mktexlsr", str(root)], check=True)
