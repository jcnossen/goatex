#!/usr/bin/env bash
# Reuse the configured TeX Live tree and install BibTeX beside the page engine.
set -euo pipefail
build=$(realpath "$1")
out=$(realpath "$2")
suffix=
strip_tool=strip
if [[ -f "$out/goatex-engine.exe" ]]; then
    suffix=.exe
    strip_tool=x86_64-w64-mingw32-strip
fi
web="$build/texk/web2c"
make -C "$web" -j4 "bibtex$suffix"
"$strip_tool" -o "$out/goatex-bibtex$suffix" "$web/bibtex$suffix"
dist=$(kpsewhich -var-value=TEXMFDIST)
root="$out/runtime/texmf"
for package in bibtex/bst/{base,natbib} tex/latex/{natbib,amscls,geometry,hyperref,url,auxhook,kvoptions,refcount,rerunfilecheck,letltxmacro,kvsetkeys,hycolor,atveryend,etoolbox} tex/generic/{iftex,ltxcmds,infwarerr,kvdefinekeys,kvsetkeys,pdftexcmds,bitset,bigintcalc,etexcmds,gettitlestring,intcalc,pdfescape,stringenc,uniquecounter}; do
    if [[ -d "$dist/$package" ]]; then
        mkdir -p "$root/$package"
        cp -a "$dist/$package/." "$root/$package/"
    fi
done
mktexlsr "$root"
