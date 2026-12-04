#!/bin/bash
# Build web2c tex twice from the baseline's generated C, with identical flags:
#   ctl     the C as web2c generated it (arrays malloc'ed at run time)
#   static  after tests/static_arrays.py (fixed-size static arrays)
# each natively (gcc -O2, the baseline's flags) and for wasm (emcc -O3, the
# baseline's link flags, same INITIAL_MEMORY for both so neither grows).
# usage: build_static.sh [gen native wasm]   (default: all)
set -euo pipefail
B=${B:-$HOME/.cache/goatex/baseline}
S=${S:-$HOME/.cache/goatex/static}
HERE=$(cd "$(dirname "$0")" && pwd)
T="taskset -c 2,3"
STEPS=${*:-gen native wasm}
W2=$B/build-O2/texk/web2c

step_gen() {
  for v in ctl static; do
    rm -rf "$S/$v"; mkdir -p "$S/$v"
    cp "$W2"/{tex0.c,texini.c,texd.h,texcoerce.h,tex-pool.c} "$S/$v/"
  done
  python3 "$HERE/static_arrays.py" "$S/static"
}

step_native() {
  local cf=(-DHAVE_CONFIG_H -I. -I"$W2" -I"$B/src/texk/web2c" -I"$W2/w2c"
            -I"$B/build-O2/texk" -I"$B/src/texk" -DNO_DEBUG -Wimplicit -Wreturn-type -O2)
  for v in ctl static; do
    cd "$S/$v"
    for f in texini tex0 tex-pool; do $T gcc "${cf[@]}" -c -o $f.o $f.c; done
    $T gcc "${cf[@]}" -c -o texextra.o "$B/src/texk/web2c/texextra.c"
    $T gcc -O2 -o tex texextra.o texini.o tex0.o tex-pool.o "$W2/lib/lib.a" \
       "$B/build-O2/texk/kpathsea/.libs/libkpathsea.a" -lm
    ls -l tex
  done
}

step_wasm() {
  # shellcheck disable=SC1091
  if [[ -n "${EMENV:-}" ]]; then source "$EMENV"; fi
  local d=$B/build-wasm w=$B/build-wasm/texk/web2c
  local cf=(-DHAVE_CONFIG_H -I. -I"$w" -I"$B/src/texk/web2c" -I"$w/w2c" -I"$d/texk"
            -I"$B/src/texk" -DNO_DEBUG -O3)
  for v in ctl static; do
    cd "$S/$v"
    cp "$d/tex/pre.js" .
    for f in texini tex0 tex-pool; do $T emcc "${cf[@]}" -c -o $f.wo $f.c 2>/dev/null; done
    $T emcc "${cf[@]}" -c -o texextra.wo "$B/src/texk/web2c/texextra.c" 2>/dev/null
    $T emcc -O3 -o tex.js texextra.wo texini.wo tex0.wo tex-pool.wo "$w/lib/lib.a" \
       "$d/texk/kpathsea/.libs/libkpathsea.a" -lm \
       -sNODERAWFS=1 -sENVIRONMENT=node -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=2GB \
       -sINITIAL_MEMORY=${INITMB:-256}MB -sSTACK_SIZE=8MB -sEXIT_RUNTIME=1 --pre-js pre.js
    ls -l tex.js tex.wasm
  done
}

for s in $STEPS; do echo "== $s"; "step_$s"; done
