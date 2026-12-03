#!/bin/bash
# Build pdfTeX (TeX Live 2026 source) with symbols, plus pdftex-prof (gtxprof.c hooked into
# macro_call), a LaTeX format from the stock TeX Live 2026 tree, and env.sh for kpathsea.
#
# Usage: build/build-prof.sh [step ...]    steps: pdftex fmt prof serve (default: all)
# Env: J (default /root/cslatex/build/goosetex-jit), SRC (trimmed TL source from
#      build/build-baseline.sh, plus libs/libpng and libs/xpdf), TLSRC, STOCK (texlive root).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
J=${J:-/root/cslatex/build/goosetex-jit}
SRC=${SRC:-/root/cslatex/build/goosetex-baseline/src}
TLSRC=${TLSRC:-/root/cslatex/build/texlyre-busytex-build/source/texlive}
STOCK=${STOCK:-/root/cslatex/build/corpus/stock/texlive}
CPUS=${CPUS:-2,3}; T="taskset -c $CPUS"
STEPS=${*:-pdftex fmt prof serve}
export PATH=/usr/bin:$PATH
FL="-O2 -g -fno-omit-frame-pointer"

step_pdftex() {
  [ -d "$SRC/libs/xpdf" ] || rsync -a "$TLSRC/libs/libpng" "$TLSRC/libs/xpdf" "$SRC/libs/"
  mkdir -p "$J/build" && cd "$J/build"
  CFLAGS="$FL" CXXFLAGS="$FL" $T "$SRC/configure" --disable-all-pkgs --enable-pdftex --disable-synctex \
    --without-x --disable-shared --enable-static --disable-native-texlive-build --disable-largefile \
    --without-system-kpathsea --disable-web-progs > configure.log 2>&1
  $T make -j2 > make.log 2>&1
  for d in libs/zlib libs/libpng libs/xpdf texk/kpathsea; do $T make -j2 -C $d > "make-$(basename $d).log" 2>&1; done
  $T make -j2 -C texk/web2c pdftex > make-pdftex.log 2>&1
  ls -l texk/web2c/pdftex
}

write_env() {
  mkdir -p "$J/fmt" "$J/texmf-var" "$J/fmtsrc"
  cat > "$J/env.sh" <<EOT
# kpathsea setup: read-only stock TeX Live 2026 tree, writable bits in $J
export TEXMFROOT=$STOCK
export TEXMFDIST=\$TEXMFROOT/texmf-dist
export TEXMFCNF=\$TEXMFDIST/web2c
export TEXMFLOCAL=/nonexistent TEXMFHOME=/nonexistent TEXMFSYSCONFIG=/nonexistent TEXMFCONFIG=/nonexistent
export TEXMFSYSVAR=\$TEXMFDIST/texmf-var TEXMFVAR=$J/texmf-var
export TEXFORMATS=.:$J/fmt
export PDFTEX=$J/build/texk/web2c/pdftex
EOT
}

step_fmt() {  # English-only language.dat: the stock tree lacks most hyphenation patterns
  write_env
  # shellcheck disable=SC1091
  source "$J/env.sh"
  printf 'english hyphen.tex %% do not change!\n=usenglish\n=USenglish\n=american\nnohyphenation\tzerohyph.tex\n' \
    > "$J/fmtsrc/language.dat"
  cd "$J/fmt"
  TEXINPUTS="$J/fmtsrc:" $T "$PDFTEX" -ini -etex -jobname=pdflatex -progname=pdflatex \
    -translate-file=cp227.tcx '*pdflatex.ini' </dev/null > fmt.out 2>&1
  grep -c '^!' pdflatex.log || true; ls -l pdflatex.fmt
}

step_prof() {  # pdftex0.c + one hook at the top of macrocall(), linked with gtxprof.o
  local W=$J/build/texk/web2c B=$J/build
  mkdir -p "$J/prof" && cd "$J/prof"
  cp "$HERE/gtxprof.c" .
  python3 - "$W/pdftex0.c" pdftex0-prof.c <<'PY'
import sys
s = open(sys.argv[1]).read()
a = s.index('macrocall ( void ) \n{')
b = s.index('macrocall_regmem', a) + len('macrocall_regmem')
s = s[:b] + '\n  extern void gtx_macro(halfword, halfword); gtx_macro(curcs, curchr);' + s[b:]
open(sys.argv[2], 'w').write(s)
PY
  local inc=(-DHAVE_CONFIG_H -I"$W" -I"$SRC/texk/web2c" -I"$W/w2c" -I"$B/texk" -I"$SRC/texk" -DNO_DEBUG
     -I/usr/include/libpng16 -DPDF_PARSER_ONLY -I"$B/libs/xpdf" -I"$B/libs/xpdf/goo" -I"$B/libs/xpdf/xpdf"
     -I"$SRC/texk/web2c/libmd5" -I"$SRC/texk/web2c/pdftexdir" -I"$SRC/texk/web2c/synctexdir"
     -D__SyncTeX__ '-DSYNCTEX_ENGINE_H="synctex-pdftex.h"')
  $T gcc "${inc[@]}" $FL -c -o pdftex0-prof.o pdftex0-prof.c
  $T gcc "${inc[@]}" $FL -Wall -c -o gtxprof.o gtxprof.c
  (cd "$W" && $T g++ $FL -o "$J/prof/pdftex-prof" pdftexdir/pdftex-pdftexextra.o synctexdir/pdftex-synctex.o \
     pdftex-pdftexini.o "$J/prof/pdftex0-prof.o" pdftex-pdftex-pool.o "$J/prof/gtxprof.o" libpdftex.a \
     -lpng16 -lz "$B/libs/xpdf/libxpdf.a" libmd5.a lib/lib.a "$B/texk/kpathsea/.libs/libkpathsea.a" -lm)
  ls -l "$J/prof/pdftex-prof"
}

step_serve() {  # pdftex-serve: gtxserve.c (checkpointing preview server), using permanent C engine in engine/c/
  local W=$J/build/texk/web2c B=$J/build C=$HERE/../engine/c
  local O=${SERVE_OUT:-$J/serve}  # SERVE_OUT: build elsewhere while a benchmark uses $J/serve
  mkdir -p "$O" && cd "$O"
  cp "$HERE/gtxserve.c" .
  local inc=(-DHAVE_CONFIG_H -I"$C" -I"$W" -I"$SRC/texk/web2c" -I"$W/w2c" -I"$B/texk" -I"$SRC/texk" -DNO_DEBUG
     -I/usr/include/libpng16 -DPDF_PARSER_ONLY -I"$B/libs/xpdf" -I"$B/libs/xpdf/goo" -I"$B/libs/xpdf/xpdf"
     -I"$SRC/texk/web2c/libmd5" -I"$SRC/texk/web2c/pdftexdir" -I"$SRC/texk/web2c/synctexdir"
     -D__SyncTeX__ '-DSYNCTEX_ENGINE_H="synctex-pdftex.h"')
  $T gcc "${inc[@]}" -DGTX_SERVE $FL -c -o pdftex0-serve.o "$C/pdftex0.c"
  $T gcc "${inc[@]}" $FL -c -o pdftexini-serve.o "$C/pdftexini.c"
  $T gcc "${inc[@]}" $FL -c -o pdftex-pool-serve.o "$C/pdftex-pool.c"
  local ceq; ceq=$(grep -A4 '^getpdfcompresslevel ( void )' "$C/pdftex0.c" | grep -o 'eqtb \[[0-9]*' | grep -o '[0-9]*$')
  [ -n "$ceq" ] || { echo "cannot find \\pdfcompresslevel's eqtb index in pdftex0.c" >&2; return 1; }
  $T gcc "${inc[@]}" $FL -Wall -Wno-format-truncation -DGTX_COMPRESS_EQTB="$ceq" -c -o gtxserve.o gtxserve.c
  cp "$HERE/gtxfontcache.c" .
  $T gcc "${inc[@]}" -I"$SRC/texk/web2c/pdftexdir" $FL -Wall -c -o gtxfontcache.o gtxfontcache.c
  cp "$HERE/gtxdl.c" .
  # eqtb locations of the parameters the display lists report (gtxdl.c), read off engine/c/
  local eqd; eqd=$(python3 - "$C/pdftexini.c" "$C/pdftex0.c" <<'PY'
import re, sys
s = open(sys.argv[1]).read() + open(sys.argv[2]).read()
def one(pat):
    m = re.findall(pat, s)
    assert m and len(set(m)) == 1, pat
    return int(m[0])
ib = one(r'threshold = eqtb \[(\d+) \]\.cint ;\s*if \( threshold >= 0 \)')      # \pretolerance
pb = one(r'\( eqtb \[(\d+) \]\.cint > 1 \) && checkexpandpars') - 18             # \pdfadjustspacing
db = one(r'finalpass = \( eqtb \[(\d+) \]\.cint <= 0 \)') - 20                     # \emergencystretch
gb = one(r'q = eqtb \[(\d+) \]\.hh \.v\.RH ;\s*r = eqtb') - 7                      # \leftskip
# \sfcode: print_cmd_chr(def_code) tests the tables catcode, mathcode, lccode, uccode, sfcode;
# sfcode's table lies just below mathcode's
m = re.search(r'case 85 : \s*if \( chrcode == (\d+) \)(.*?)else printesc', s, re.S)
codes = sorted({int(m.group(1))} | {int(x) for x in re.findall(r'chrcode == (\d+)', m.group(2))}, reverse=True)
assert len(codes) >= 5 and codes[0] - codes[1] == 256, codes
print(f'-DGTX_INT_BASE={ib} -DGTX_PDF_INT_BASE={pb} -DGTX_DIMEN_BASE={db} -DGTX_GLUE_BASE={gb} -DGTX_SF_BASE={codes[1]}')
PY
) || { echo "cannot find eqtb locations for gtxdl.c" >&2; return 1; }
  echo "gtxdl: $eqd"
  $T gcc "${inc[@]}" -I"$SRC/texk/web2c/pdftexdir" -I/usr/include/libpng16 $FL $eqd -Wall -c -o gtxdl.o gtxdl.c
  cp "$HERE/gtxzipcache.c" .
  $T gcc "${inc[@]}" -I"$SRC/texk/web2c/pdftexdir" -I"$B/libs/zlib/include" -I/usr/include/libpng16 $FL -Wall -c -o gtxzipcache.o gtxzipcache.c
  (cd "$W" && $T g++ $FL -o "$O/pdftex-serve" pdftexdir/pdftex-pdftexextra.o synctexdir/pdftex-synctex.o \
     "$O/pdftexini-serve.o" "$O/pdftex0-serve.o" "$O/pdftex-pool-serve.o" "$O/gtxserve.o" "$O/gtxfontcache.o" "$O/gtxzipcache.o" "$O/gtxdl.o" libpdftex.a \
     -lpng16 -lz "$B/libs/xpdf/libxpdf.a" libmd5.a lib/lib.a "$B/texk/kpathsea/.libs/libkpathsea.a" -lm \
     -Wl,--wrap=open_input,--wrap=open_output,--wrap=close_file,--wrap=input_line,--wrap=removepdffile,--wrap=libpdffinish,--wrap=writet1,--wrap=writezip,--wrap=synctexstartinput,--wrap=write_png,--wrap=png_read_row,--wrap=png_read_image,--wrap=png_get_rowbytes)
  ls -l "$O/pdftex-serve"
}

for s in $STEPS; do echo "== $s"; "step_$s"; done
