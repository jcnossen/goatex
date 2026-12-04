#!/bin/sh
# Build the Goose TeX natively: translate -> Goose -> C -> gcc.
# usage: build_native.sh <workdir with tex_gen.goose, gtrt.goose, gtio.c> [cflags...]
set -e
W=$1; shift
CFLAGS=${*:--O2}
: "${GOOSE:=goose}"
: "${GOOSE_HOME:=$HOME/.local/share/goose}"
export GOOSE_HOME
cd "$W"
$GOOSE -o tex_gen.c tex_gen.goose 2> goose_warnings.log || { grep -A3 error goose_warnings.log | head -40; exit 1; }
$GOOSE --emit-runtime goose_runtime.c
if [ -n "$GT_NOINIT" ]; then
  # Goose zero-initialises each global array by zeroing a temporary on a data
  # stack and copying it in (~210 MB of writes for TeX's arrays). TeX's globals
  # have no initialisers and gs_globals_main is static (BSS, already zero),
  # so skipping gs_init_globals changes nothing but the startup time.
  # Only the array temporaries `(*tN)` are dropped; everything else stays.
  awk '/^static void gs_init_globals/{f=1} f&&/^}/{f=0}
       f&&/GS_MEMZERO\(&\(\*t[0-9]+\), sizeof\(\(\*t[0-9]+\)\)\);/{n++; next}
       f&&/GS_GL->[A-Za-z0-9_]+ = \(\*t[0-9]+\);/{next}
       {print} END{print "/* GT_NOINIT dropped " n " array zero-inits */"}' tex_gen.c > tex_gen.c.tmp
  mv tex_gen.c.tmp tex_gen.c
  tail -1 tex_gen.c
fi
if [ -n "$GT_NOBCE" ]; then
  # Experiment only: compile Goose's remaining bounds checks out, to measure
  # what they cost. Not a safe build.
  awk '/^#define GS_IDX\(i, n, f, l\) [\\]$/{print "#define GS_IDX(i, n, f, l) (i)"; skip=2; next}
       skip>0{skip--; next} {print}' tex_gen.c > tex_gen.c.tmp && mv tex_gen.c.tmp tex_gen.c
  grep -c '^#define GS_IDX(i, n, f, l) (i)$' tex_gen.c
fi
gcc $CFLAGS -c goose_runtime.c -o goose_runtime.o
gcc $CFLAGS -c gtio.c -o gtio.o
gcc $CFLAGS tex_gen.c goose_runtime.o gtio.o -o goosetex -lm -pthread -ldl
ls -l goosetex
