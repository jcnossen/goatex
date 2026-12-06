#!/usr/bin/env bash
# Stage a small relocatable LaTeX runtime. Use a matching Linux GOATeX binary
# to generate its format; the tested x86-64 Windows build reads the same dump.
set -euo pipefail
script_dir=$(cd "$(dirname "$0")" && pwd)
engine=$(realpath "$1")
dest=$(realpath -m "$2")
dist=$(kpsewhich -var-value=TEXMFDIST)
mkdir -p "$dest/texmf"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
# Distro packages sometimes install the hyphenation config under /var/lib.
export TEXMFCNF=$(kpsewhich -all texmf.cnf | xargs -n1 dirname | paste -sd:)
"$engine" -ini -progname=pdflatex -jobname=pdflatex -interaction=nonstopmode -halt-on-error -etex pdflatex.ini
gzip -dc pdflatex.fmt > "$dest/pdflatex.fmt"
for subtree in tex/latex/base tex/latex/l3backend tex/latex/l3kernel tex/latex/graphics tex/latex/graphics-cfg tex/latex/graphics-def tex/latex/tools fonts/tfm/public/cm fonts/tfm/public/amsfonts fonts/type1/public/amsfonts/cm fonts/type1/public/amsfonts/cmextra fonts/type1/public/amsfonts/symbols fonts/enc/dvips/base; do
    if [ -d "$dist/$subtree" ]; then
        mkdir -p "$dest/texmf/$(dirname "$subtree")"
        cp -R "$dist/$subtree" "$dest/texmf/$(dirname "$subtree")/"
    fi
done
mkdir -p "$dest/texmf/fonts/map/dvips"
cp "$(kpsewhich pdftex.map)" "$dest/texmf/fonts/map/dvips/pdftex.map"

cat > "$dest/texmf.cnf" <<'CNF'

% GOATeX desktop prototype
TEXMF = $GOATEX_TEXMF
TEXMFDIST = $GOATEX_TEXMF
TEXMFDBS = $GOATEX_TEXMF
TEXINPUTS.pdflatex = .;$GOATEX_TEXMF/tex//
TEXFONTMAPS = .;$GOATEX_TEXMF/fonts/map//
T1FONTS = .;$GOATEX_TEXMF/fonts/type1//
TFMFONTS = .;$GOATEX_TEXMF/fonts/tfm//
ENCFONTS = .;$GOATEX_TEXMF/fonts/enc//
VFFONTS = .;$GOATEX_TEXMF/fonts/vf//
shell_escape = f
openout_any = p
CNF
cat "$dist/web2c/texmf.cnf" >> "$dest/texmf.cnf"
python3 "$script_dir/stage-editing-runtime.py" "$dest"
