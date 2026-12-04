#!/bin/bash
# Run the GooseTeX vs web2c benchmark suites with bench/run.sh (from the
# VPS session's harness), after waiting until no compiler/configure/make
# process is running on the machine (they share the pinned CPUs).
# usage: bench_all.sh <outdir> [runs]
OUT=$1; RUNS=${2:-11}
X=$HOME/.cache/goatex/xlate; B=$HOME/.cache/goatex/baseline
TL=/usr/share/texlive/texmf-dist
export GT_PATH=$X/prod-noinit/fmt:.:$TL/fonts/tfm/public/cm:$TL/fonts/tfm/public/knuth-lib
mkdir -p "$OUT"
quiet() { ! pgrep -f 'emcc|wasm-ld|clang|cc1|configure|make |gcc ' > /dev/null; }
n=0
while [ $n -lt 6 ]; do   # 6 consecutive quiet checks, 10 s apart
  if quiet; then n=$((n+1)); else n=0; fi
  sleep 10
done
echo "quiet since $(date -u +%FT%TZ)" > "$OUT/started.txt"
cd "$(dirname "$0")/.."
bash bench/run.sh -n "$RUNS" \
  web2c-O2=$B/build-O2/texk/web2c/tex web2c-O3=$B/build-O3/texk/web2c/tex \
  goose-O2=$X/prod/goosetex goose-O2-noinit=$X/prod-noinit/goosetex \
  goose-O3-noinit=$X/prod-noinit-O3/goosetex goose-O2-nobce=$X/prod-nobce/goosetex \
  > "$OUT/native.txt" 2>&1
bash bench/run.sh -n "$RUNS" \
  web2c-wasm="node $B/build-wasm/tex/tex.js" \
  goose-wasm-noinit="node $X/prod-noinit/goosetex.js" \
  goose-wasm-nobce="node $X/prod-nobce/goosetex.js" \
  > "$OUT/wasm.txt" 2>&1
echo "done $(date -u +%FT%TZ)" >> "$OUT/started.txt"
