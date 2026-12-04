#!/bin/sh
# Tangle tex.web with a size config and translate to Goose.
# usage: gen.sh <tex.web> <prod|trip|none> <outdir>
set -e
D=$(cd "$(dirname "$0")" && pwd)
WEB=$(readlink -f "$1"); CFG=$2; OUT=$3
mkdir -p "$OUT"; cd "$OUT"
cp "$WEB" tex.web
if [ "$CFG" = none ]; then : > cfg.ch; else python3 "$D/mkch.py" tex.web "$CFG" > cfg.ch; fi
tangle tex.web cfg.ch > tangle.log 2>&1 || { cat tangle.log; exit 1; }
python3 "$D/p2goose.py" tex.p > tex_gen.goose 2> xlate.log
cp "$D/gtrt.goose" "$D/gtio.c" .
echo "generated $OUT/tex_gen.goose ($(wc -l < tex_gen.goose) lines), $(tail -1 tangle.log)"
