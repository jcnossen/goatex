#!/bin/bash
# Benchmark web2c tex with malloc'ed vs static arrays (tests/build_static.sh),
# native and wasm, once the machine is idle: no compiler running and a
# 1-minute load average below 0.6, for 6 checks 10 s apart.
# usage: bench_static.sh <outdir> [runs] ["native wasm"]
OUT=$1; RUNS=${2:-11}; WHAT=${3:-native wasm}
S=$HOME/.cache/goatex/static; B=$HOME/.cache/goatex/baseline
mkdir -p "$OUT"
quiet() { ! pgrep -f 'emcc|wasm-ld|clang|cc1|configure|make |gcc ' > /dev/null && awk '{exit !($1 < 0.6)}' /proc/loadavg; }
n=0
while [ $n -lt 6 ]; do if quiet; then n=$((n+1)); else n=0; fi; sleep 10; done
echo "quiet since $(date -u +%FT%TZ)" > "$OUT/started.txt"
cd "$(dirname "$0")/.."
if [[ $WHAT == *native* ]]; then
  bash bench/run.sh -n "$RUNS" web2c-O2=$B/build-O2/texk/web2c/tex \
    ctl-O2=$S/ctl/tex static-O2=$S/static/tex > "$OUT/native.txt" 2>&1
fi
if [[ $WHAT == *wasm* ]]; then
  bash bench/run.sh -n "$RUNS" web2c-wasm="node $B/build-wasm/tex/tex.js" \
    ctl-wasm="node $S/ctl/tex.js" static-wasm="node $S/static/tex.js" > "$OUT/wasm.txt" 2>&1
fi
echo "done $(date -u +%FT%TZ)" >> "$OUT/started.txt"
