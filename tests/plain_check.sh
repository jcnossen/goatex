#!/bin/bash
# Make plain.fmt with GooseTeX and with web2c tex, typeset a document with
# both, and compare the DVI files (bytes 16-42 hold the date comment, which
# differs: Knuth's TeX always says 1776.07.04).
# usage: plain_check.sh <goosetex binary> <rundir> <doc.tex>...
set -e
GT=$(readlink -f "$1"); RUN=$2; shift 2
TL=/usr/share/texlive/texmf-dist
export GT_PATH=.:$TL/fonts/tfm/public/cm:$TL/fonts/tfm/public/knuth-lib
mkdir -p "$RUN/goose" "$RUN/web2c"; RUN=$(cd "$RUN" && pwd)
cd "$RUN/goose"
ln -sf "$(dirname "$GT")/../tex.pool" tex.pool 2>/dev/null || true
[ -e tex.pool ] || cp $HOME/.cache/goatex/xlate/tex.pool .
ln -sf $TL/tex/plain/base/plain.tex .; ln -sf $TL/tex/generic/hyphen/hyphen.tex .
echo 'plain \dump' > init.cmd
"$GT" < init.cmd > init.out 2>&1 || true
[ -s plain.fmt ] || { tail -20 init.out; exit 1; }
cd ../web2c
tex -ini -interaction=batchmode plain.tex '\dump' > /dev/null 2>&1 || true
for doc in "$@"; do
  d=$(readlink -f "$doc"); b=$(basename "$doc" .tex)
  for side in goose web2c; do ln -sf "$d" "$RUN/$side/$b.tex"; done
  cd "$RUN/goose"; printf '&plain %s \end\n' "$b" > run.cmd; "$GT" < run.cmd > "$b.out" 2>&1 || true
  cd "$RUN/web2c"; tex -fmt=plain -interaction=batchmode "$b" '\end' > /dev/null 2>&1 || true
  cd "$RUN"
  if [ ! -s "goose/$b.dvi" ]; then echo "$b: goose produced no DVI"; tail -5 "goose/$b.out"; continue; fi
  n=$(cmp -l goose/$b.dvi web2c/$b.dvi 2>/dev/null | awk '$1<16||$1>42' | wc -l)
  echo "$b: goose $(stat -c%s goose/$b.dvi) bytes, web2c $(stat -c%s web2c/$b.dvi) bytes, differing bytes outside date comment: $n"
done
