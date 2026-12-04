#!/bin/bash
# GooseTeX benchmark harness.
#
# Usage:  bench/run.sh [-n RUNS] [-d "doc1 doc2"] [name=command ...]
#
#   With no name=command arguments it runs the web2c baselines:
#     native-O2   gcc -O2 web2c tex
#     native-O3   gcc -O3 web2c tex
#     wasm        emcc 5.0.4 -O3 web2c tex under node (default V8 tiering)
#   Add other builds (e.g. Goose ones) as  name='command prefix'  arguments; the
#   command gets the usual tex arguments appended (-fmt=plain -interaction=... doc).
#
#   Docs (in bench/): story (Knuth's story.tex), typeset (49 pages text+math),
#   macro (expansion stress, \benchreps=10). Default: all three.
#
# Every run is pinned with taskset (CPUS, default 2,3). Builds are interleaved
# round-robin so machine noise hits all of them alike. One untimed warm-up run
# per (doc, build). Reported: median and min wall ms over RUNS runs; for wasm builds
# also the median in-process time (main() to exit, printed by the pre-js as
# GTX_RUN_MS), which excludes node startup and the wasm compile wait at exit.
# dvi_md5 hashes the DVI minus its 42-byte preamble (Knuth's tex ignores
# SOURCE_DATE_EPOCH, so the preamble comment carries the current date and time);
# compare it across builds to check the outputs are identical.
#
# Results go to stdout and to bench/results/<UTC timestamp>.tsv.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
BASE=${GTX_BASELINE:-$HOME/.cache/goatex/baseline}
CPUS=${CPUS:-2,3}
RUNS=7
DOCS="story typeset macro"

while getopts "n:d:" o; do
  case $o in
    n) RUNS=$OPTARG ;;
    d) DOCS=$OPTARG ;;
    *) sed -n '2,25p' "$0"; exit 2 ;;
  esac
done
shift $((OPTIND - 1))

NAMES=(); CMDS=()
if [ $# -eq 0 ]; then
  NAMES=(native-O2 native-O3 wasm)
  CMDS=("$BASE/build-O2/texk/web2c/tex"
        "$BASE/build-O3/texk/web2c/tex"
        "node $BASE/build-wasm/tex/tex.js")
else
  for a in "$@"; do NAMES+=("${a%%=*}"); CMDS+=("${a#*=}"); done
fi

export TEXMFCNF=${TEXMFCNF:-$BASE/texmf/web2c}
export GTX_TIME=1
export LC_ALL=C

WORK=$(mktemp -d "${TMPDIR:-/tmp}/gtxbench.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$HERE/results"
OUT="$HERE/results/$(date -u +%Y%m%dT%H%M%SZ).tsv"

args_for() {  # doc -> tex arguments
  case $1 in
    story) echo "story \\bye" ;;
    *) echo "$1" ;;
  esac
}

run_one() {  # idx doc -> sets WALL_MS, RUN_MS
  local i=$1 doc=$2 dir="$WORK/${NAMES[$1]}" s e err
  s=$(date +%s%N)
  err=$(cd "$dir" && taskset -c "$CPUS" ${CMDS[$i]} -fmt=plain -interaction=nonstopmode $(args_for "$doc") </dev/null 2>&1 >/dev/null) || true
  e=$(date +%s%N)
  WALL_MS=$(( (e - s) / 1000 ))  # microseconds for now
  WALL_MS=$(awk -v u=$WALL_MS 'BEGIN{printf "%.1f", u/1000}')
  RUN_MS=$(printf '%s\n' "$err" | awk '/^GTX_RUN_MS/{print $2}')
  RUN_MS=${RUN_MS:--}
}

median() { sort -g | awk '{a[NR]=$1} END{ if (NR==0) {print "-"} else if (NR%2) {print a[(NR+1)/2]} else {printf "%.1f", (a[NR/2]+a[NR/2+1])/2} }'; }

for i in "${!NAMES[@]}"; do
  mkdir -p "$WORK/${NAMES[$i]}"
  cp "$HERE"/story.tex "$HERE"/typeset.tex "$HERE"/macro.tex "$WORK/${NAMES[$i]}/"
  [ -f "$BASE/texmf/web2c/plain.fmt" ] && cp "$BASE/texmf/web2c/plain.fmt" "$WORK/${NAMES[$i]}/"
done

{
  echo "# GooseTeX bench $(date -u +%FT%TZ) host=$(hostname) cpus=$CPUS runs=$RUNS"
  echo "# cpu: $(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2 | sed 's/^ //')"
  for i in "${!NAMES[@]}"; do echo "# ${NAMES[$i]} = ${CMDS[$i]}"; done
  printf "doc\tbuild\tmedian_wall_ms\tmin_wall_ms\tmedian_run_ms\tdvi_md5\tpages\terrors\n"
} | tee "$OUT"

for doc in $DOCS; do
  declare -A walls=() runs=()
  for i in "${!NAMES[@]}"; do run_one "$i" "$doc"; done          # warm-up
  for r in $(seq "$RUNS"); do
    for i in "${!NAMES[@]}"; do
      run_one "$i" "$doc"
      walls[$i]+="$WALL_MS "; runs[$i]+="$RUN_MS "
    done
  done
  for i in "${!NAMES[@]}"; do
    d="$WORK/${NAMES[$i]}"
    mw=$(printf '%s\n' ${walls[$i]} | median)
    nw=$(printf '%s\n' ${walls[$i]} | sort -g | head -1)
    mr=$(printf '%s\n' ${runs[$i]} | { grep -v '^-$' || true; } | median)
    md5=$( [ -f "$d/$doc.dvi" ] && tail -c +43 "$d/$doc.dvi" | md5sum | cut -c1-12 || echo none)
    pages=$(grep -o 'Output written on [^ ]* ([0-9]* page' "$d/$doc.log" 2>/dev/null | grep -o '[0-9]* page' | cut -d' ' -f1 || true)
    errs=$(grep -c '^!' "$d/$doc.log" 2>/dev/null || true)
    printf "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n" "$doc" "${NAMES[$i]}" "$mw" "$nw" "$mr" "$md5" "${pages:-0}" "${errs:-?}"
  done | tee -a "$OUT"
  unset walls runs
done
echo "# results: $OUT"
