#!/bin/sh
# Compile an already-generated GooseTeX (tex_gen.c + goose_runtime.c from
# build_native.sh) to wasm with emcc, with the same link flags as the web2c
# baseline (build/build-baseline.sh) and its pre.js (GTX_RUN_MS timing).
# usage: build_wasm.sh <dir> <stack reserve in MB> [cflags]
set -e
W=$1; MB=$2; shift 2
CFLAGS=${*:--O3}
if [ -n "${EMENV:-}" ]; then . "$EMENV"; fi
cd "$W"
cp $HOME/.cache/goatex/baseline/build-wasm/tex/pre.js .
DEFS="-DGS_STACK_RESERVE=(${MB}ull<<20) -DGS_STACK_GAP=(64ull<<10)"
emcc $CFLAGS $DEFS -c goose_runtime.c -o rt.wasm.o
emcc $CFLAGS -c gtio.c -o gtio.wasm.o
emcc $CFLAGS $DEFS -c tex_gen.c -o tex_gen.wasm.o
emcc $CFLAGS -o goosetex.js tex_gen.wasm.o rt.wasm.o gtio.wasm.o \
  -sNODERAWFS=1 -sENVIRONMENT=node -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=2GB \
  -sINITIAL_MEMORY=${INITMB:-160}MB -sSTACK_SIZE=8MB -sEXIT_RUNTIME=1 --pre-js pre.js
ls -l goosetex.js goosetex.wasm
