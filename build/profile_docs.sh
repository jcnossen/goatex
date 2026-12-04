#!/bin/bash
# Profile pdfLaTeX on a set of documents, at two levels:
#   1. engine level: perf record of the plain (uninstrumented) pdftex, -g, symbols
#   2. TeX level: pdftex-prof with GTX_PROF (gtxprof.c): macro calls, redefinitions,
#      samples per macro on the input stack
# Each doc is compiled once first (aux files), then measured on a second-pass run.
#
# Usage: build/profile_docs.sh <docs dir> <out dir> [doc ids...]
#   docs dir holds one directory per document with a .main file naming the main .tex
# Env: J (goosetex-jit dir), CPUS (2,3), GTX_HZ (sampler rate, default 4000)
set -euo pipefail
J=${J:-$HOME/.cache/goatex/native}
DOCS=$1; OUT=$2; shift 2
CPUS=${CPUS:-2,3}
# shellcheck disable=SC1091
source "$J/env.sh"
PROF=$J/prof/pdftex-prof
mkdir -p "$OUT"
ids=${*:-$(ls "$DOCS")}
run() {  # binary main
  taskset -c "$CPUS" "$1" -fmt=pdflatex -progname=pdflatex -interaction=nonstopmode "$2" </dev/null >/dev/null 2>&1 || true
}
for id in $ids; do
  d=$DOCS/$id; [ -f "$d/.main" ] || continue
  m=$(cat "$d/.main")
  cd "$d"
  run "$PDFTEX" "$m"                                   # aux files
  s=$(date +%s%N); run "$PDFTEX" "$m"; e=$(date +%s%N)
  plain_ms=$(( (e - s) / 1000000 ))
  s=$(date +%s%N); GTX_PROF=$OUT/$id.tex.tsv run "$PROF" "$m"; e=$(date +%s%N)
  prof_ms=$(( (e - s) / 1000000 ))
  perf record -q -F 2000 -g -o "$OUT/$id.perf.data" -- taskset -c "$CPUS" "$PDFTEX" -fmt=pdflatex \
     -progname=pdflatex -interaction=nonstopmode "$m" </dev/null >/dev/null 2>&1 || true
  perf report -i "$OUT/$id.perf.data" --stdio --no-children --sort symbol 2>/dev/null \
     | grep -v '^#' | grep '%' > "$OUT/$id.perf.txt" || true
  pages=$(grep -o 'Output written on [^ ]* ([0-9]* page' "$m.log" | grep -o '[0-9]* page' | cut -d' ' -f1 || echo 0)
  printf '%s\t%s\t%s\t%s\t%s\n' "$id" "$m" "${pages:-0}" "$plain_ms" "$prof_ms" | tee -a "$OUT/index.tsv"
done
