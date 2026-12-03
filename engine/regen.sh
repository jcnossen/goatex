#!/bin/bash
# Regenerate pdfTeX's C from its WEB source here: engine/texlive/pdftex.web with TeX Live's change
# files (engine/texlive/CHANGE_FILES, in order) and then GoaTeX's own (engine/goatex.ch).
#   engine/regen.sh <out dir>   -> <out dir>/pdftex0.c pdftexini.c pdftexd.h pdftexcoerce.h pdftex-pool.c
# The steps are TeX Live's (texk/web2c/pdftexdir/am/pdftex.am): tie merges the change files, tangle
# makes Pascal and the string pool, web2c's convert makes C, makecpool the pool's C. The tools and
# web2c's definition files come from a configured native TeX Live build (NATIVE, SRC below).
set -e
E=$(cd "$(dirname "$0")" && pwd)
OUT=${1:?usage: regen.sh <out dir>}
NATIVE=${NATIVE:-/root/cslatex/build/goosetex-jit/build/texk/web2c}   # tie, tangle, web2c/{web2c,fixwrites,splitup,makecpool}
SRC=${SRC:-/root/cslatex/build/goosetex-baseline/src/texk/web2c}      # web2c's convert and .defines (read only)
mkdir -p "$OUT" && cd "$OUT"
rm -f web2c && ln -s "$NATIVE/web2c" web2c
export TEXMFCNF=$SRC/../kpathsea
chs=()
while read -r f; do [ -n "$f" ] && chs+=("$E/texlive/$f"); done < "$E/texlive/CHANGE_FILES"
"$NATIVE/tie" -c pdftex-final.ch "$E/texlive/pdftex.web" "${chs[@]}" "$E/goatex.ch" > tie.log
WEBINPUTS=.:"$E/texlive" "$NATIVE/tangle" pdftex pdftex-final > tangle.log
srcdir=$SRC bash "$SRC/web2c/convert" pdftex > convert.log
web2c/makecpool pdftex > pdftex-pool.c
ls -l pdftex0.c pdftexini.c pdftexd.h pdftexcoerce.h pdftex-pool.c
