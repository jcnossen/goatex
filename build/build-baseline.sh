#!/bin/bash
# Build the web2c C baseline for GooseTeX: Knuth's tex (tex.web + tex.ch), natively with
# gcc -O2 and -O3, and with emcc 5.0.4 -O3 for node; run the trip test; make plain.fmt.
#
# Usage: build/build-baseline.sh [step ...]
#   steps: src o2 o3 trip texmf fmt wasm   (default: all, in that order)
# Env: BASE (default /root/cslatex/build/goosetex-baseline)
#      TLSRC (default /root/cslatex/build/texlyre-busytex-build/source/texlive; read only)
#      TEXMFDIST (default /usr/share/texlive/texmf-dist; plain.tex, hyphen.tex, story.tex, CM + knuth-lib tfm)
#      CPUS (default 2,3)  EMENV (default /root/cslatex/build/env.sh)
set -euo pipefail
BASE=${BASE:-/root/cslatex/build/goosetex-baseline}
TLSRC=${TLSRC:-/root/cslatex/build/texlyre-busytex-build/source/texlive}
TEXMFDIST=${TEXMFDIST:-/usr/share/texlive/texmf-dist}
CPUS=${CPUS:-2,3}
EMENV=${EMENV:-/root/cslatex/build/env.sh}
STEPS=${*:-src o2 o3 trip texmf fmt wasm}
export PATH=/usr/bin:$PATH
T="taskset -c $CPUS"

CONF_OPTS=(--disable-all-pkgs --enable-tex --disable-synctex --without-x
           --disable-shared --enable-static --disable-native-texlive-build
           --disable-largefile --without-system-kpathsea --disable-web-progs)

step_src() {  # trimmed copy of the TeX Live source tree (~100 MB): no ICU, asymptote, ...
  mkdir -p "$BASE/src"
  (cd "$TLSRC" && rsync -a --exclude='/libs/*/' --exclude='/utils/*/' --exclude='/texk/*/' \
       --exclude='/Work' --exclude='/inst' ./ "$BASE/src/")
  rsync -a "$TLSRC/libs/zlib" "$BASE/src/libs/"
  rsync -a "$TLSRC/texk/kpathsea" "$TLSRC/texk/web2c" "$TLSRC/texk/ptexenc" "$BASE/src/texk/"
}

native() {  # $1 = O2 | O3
  local d="$BASE/build-$1"
  mkdir -p "$d" && cd "$d"
  CFLAGS="-$1" CXXFLAGS="-$1" $T ../src/configure "${CONF_OPTS[@]}" > configure.log 2>&1
  $T make -j2 > make.log 2>&1                      # configures the subdirs
  $T make -j2 -C texk/kpathsea > make-kpse.log 2>&1
  $T make -j2 -C texk/web2c tex pltotf tftopl dvitype > make-tex.log 2>&1
  ls -l texk/web2c/tex
}
step_o2() { native O2; }
step_o3() { native O3; }

step_trip() {  # Knuth's trip test via TeX Live's triptest.test, on each native build
  for o in O2 O3; do
    cd "$BASE/build-$o/texk/web2c"
    if abs_srcdir="$BASE/src/texk/web2c" LN_S="ln -s" DIFF=diff \
         $T sh "$BASE/src/texk/web2c/triptest.test" > triptest.log 2>&1; then
      echo "trip $o: PASS ($(grep -c . triptest.log) log lines; tripdir/ has the outputs)"
    else
      echo "trip $o: FAIL, see $PWD/triptest.log"; return 1
    fi
  done
}

step_texmf() {  # minimal private texmf tree + texmf.cnf (TeX Live default memory sizes)
  local t="$BASE/texmf"
  mkdir -p "$t/tex" "$t/fonts/tfm" "$t/web2c"
  cp "$TEXMFDIST/tex/plain/base/plain.tex" "$TEXMFDIST/tex/generic/hyphen/hyphen.tex" \
     "$TEXMFDIST/tex/plain/knuth-lib/story.tex" "$TEXMFDIST/tex/plain/knuth-lib/testfont.tex" "$t/tex/"
  cp "$TEXMFDIST"/fonts/tfm/public/cm/*.tfm "$TEXMFDIST"/fonts/tfm/public/knuth-lib/*.tfm "$t/fonts/tfm/"
  cat > "$t/web2c/texmf.cnf" <<EOF
% GooseTeX baseline: self-contained kpathsea config (no system TeX Live paths).
% Memory sizes are the TeX Live 2025 texmf.cnf defaults.
TEXMF = $t
TEXINPUTS = .;\$TEXMF/tex//
TFMFONTS = .;\$TEXMF/fonts/tfm//
TEXFORMATS = .;\$TEXMF/web2c
TEXPOOL = .;\$TEXMF/web2c
main_memory = 5000000
extra_mem_top = 0
extra_mem_bot = 0
font_mem_size = 8000000
font_max = 9000
hash_extra = 600000
pool_size = 6250000
string_vacancies = 90000
max_strings = 500000
pool_free = 47500
buf_size = 200000
trie_size = 1100000
hyph_size = 8191
nest_size = 1000
max_in_open = 15
param_size = 20000
save_size = 200000
stack_size = 10000
dvi_buf_size = 16384
error_line = 79
half_error_line = 50
max_print_line = 79
expand_depth = 10000
openout_any = p
openin_any = a
shell_escape = f
MKTEXTFM = 0
MKTEXTEX = 0
MKTEXPK = 0
MKTEXFMT = 0
MKOCP = 0
MKOFM = 0
EOF
}

step_fmt() {  # plain.fmt with the -O2 build (the O3 and wasm builds read the same file)
  cd "$BASE/texmf/web2c"
  TEXMFCNF="$BASE/texmf/web2c" $T "$BASE/build-O2/texk/web2c/tex" -ini -interaction=nonstopmode \
     -jobname=plain '\input plain \dump' </dev/null > /dev/null
  tail -4 plain.log; ls -l plain.fmt
}

step_wasm() {  # cross-configure with emconfigure for kpathsea + lib.a; tex C from the O2 build
  # shellcheck disable=SC1090
  source "$EMENV"
  local d="$BASE/build-wasm" w="$BASE/build-wasm/texk/web2c"
  mkdir -p "$d" && cd "$d"
  CFLAGS="-O3" CXXFLAGS="-O3" $T emconfigure ../src/configure --host=wasm32-unknown-emscripten \
     --build=x86_64-pc-linux-gnu "${CONF_OPTS[@]}" > configure.log 2>&1
  $T emmake make -j2 > make.log 2>&1
  $T emmake make -j2 -C texk/kpathsea > make-kpse.log 2>&1
  $T emmake make -j2 -C texk/web2c lib/lib.a > make-lib.log 2>&1
  mkdir -p "$d/tex" && cd "$d/tex"
  # web2c's generated C (tangle + convert) does not depend on the target; reuse it.
  cp "$BASE"/build-O2/texk/web2c/{tex0.c,texini.c,texd.h,texcoerce.h,tex-pool.c} .
  cat > pre.js <<'EOF'
// GooseTeX baseline pre-js for the emscripten build of web2c tex.
// 1. Pass the host environment (TEXMFCNF, ...) to getenv().
// 2. If GTX_TIME is set, print "GTX_RUN_MS <ms>" to stderr: time from main() start
//    to exit, i.e. excluding node startup, wasm compilation before main, and the
//    wait for background tier-up compiles at process exit.
Module.preRun = Module.preRun || [];
Module.preRun.push(function () {
  for (const k in process.env) ENV[k] = process.env[k];
  Module.__gtxT0 = performance.now();
});
Module.onExit = function () {
  if (process.env.GTX_TIME)
    process.stderr.write('GTX_RUN_MS ' + (performance.now() - Module.__gtxT0).toFixed(1) + '\n');
};
EOF
  local cf=(-DHAVE_CONFIG_H -I. -I"$w" -I"$BASE/src/texk/web2c" -I"$w/w2c" -I"$d/texk"
            -I"$BASE/src/texk" -DNO_DEBUG -O3)
  $T emcc "${cf[@]}" -c -o texextra.o "$BASE/src/texk/web2c/texextra.c" 2>/dev/null
  for f in texini tex0 tex-pool; do $T emcc "${cf[@]}" -c -o $f.o $f.c 2>/dev/null; done
  $T emcc -O3 -o tex.js texextra.o texini.o tex0.o tex-pool.o "$w/lib/lib.a" \
     "$d/texk/kpathsea/.libs/libkpathsea.a" -lm \
     -sNODERAWFS=1 -sENVIRONMENT=node -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=2GB \
     -sINITIAL_MEMORY=64MB -sSTACK_SIZE=8MB -sEXIT_RUNTIME=1 --pre-js pre.js
  ls -l tex.js tex.wasm
}

for s in $STEPS; do echo "== $s"; "step_$s"; done
