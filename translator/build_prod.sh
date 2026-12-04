#!/bin/sh
# Full GooseTeX production build on the VPS: tangle (prod sizes) -> Goose -> C -> gcc.
# usage: build_prod.sh <outdir> [cflags]
set -e
D=$(cd "$(dirname "$0")" && pwd)
OUT=$1; shift
sh "$D/gen.sh" $HOME/.cache/goatex/xlate/tex.web prod "$OUT"
cp "$D/build_native.sh" "$OUT/"
sh "$D/build_native.sh" "$OUT" "$@"
