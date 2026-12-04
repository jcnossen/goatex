#!/bin/bash
# Profile a native tex build on the bench docs with perf; print the top functions.
#
# Usage: bench/perf.sh [tex-binary] [doc ...]
#   default binary: the web2c -O2 baseline; default docs: macro typeset
#   TOP=15 (functions shown), CPUS=2,3 (taskset), FREQ=4000 (samples/s)
# Output: per doc, "perf report --no-children --sort symbol" top TOP lines, also saved
# to bench/results/perf-<doc>-<UTC timestamp>.txt.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
BASE=${GTX_BASELINE:-$HOME/.cache/goatex/baseline}
TEX=${1:-$BASE/build-O2/texk/web2c/tex}; shift || true
DOCS=${*:-macro typeset}
TOP=${TOP:-15}; CPUS=${CPUS:-2,3}; FREQ=${FREQ:-4000}
export TEXMFCNF=${TEXMFCNF:-$BASE/texmf/web2c} LC_ALL=C

WORK=$(mktemp -d "${TMPDIR:-/tmp}/gtxperf.XXXXXX"); trap 'rm -rf "$WORK"' EXIT
cp "$HERE"/story.tex "$HERE"/typeset.tex "$HERE"/macro.tex "$BASE/texmf/web2c/plain.fmt" "$WORK/"
mkdir -p "$HERE/results"; TS=$(date -u +%Y%m%dT%H%M%SZ)
cd "$WORK"
for doc in $DOCS; do
  args=$doc; [ "$doc" = story ] && args="story \\bye"
  # typeset is short; repeat it so there are enough samples
  reps=1; [ "$doc" = typeset ] && reps=20
  perf record -q -F "$FREQ" -o perf.data -- bash -c "for i in \$(seq $reps); do taskset -c $CPUS $TEX -fmt=plain -interaction=nonstopmode $args </dev/null >/dev/null 2>&1; done" 2>/dev/null
  out="$HERE/results/perf-$doc-$TS.txt"
  {
    echo "# perf: $TEX on $doc.tex (x$reps), $(date -u +%FT%TZ)"
    perf report -i perf.data --stdio --no-children --sort symbol --comm tex 2>/dev/null \
      | grep -v '^#' | grep -v '^$' | head -n "$TOP"
  } | tee "$out"
  echo
done
