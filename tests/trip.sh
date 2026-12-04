#!/bin/bash
# Knuth's trip test for a GooseTeX build made with `gen.sh ... trip`.
# usage: trip.sh <dir with goosetex + tex.pool> <triptrap dir>
set -e
B=$(readlink -f "$1"); T=$(readlink -f "$2")
R=$B/triprun; rm -rf "$R"; mkdir -p "$R"; cd "$R"
cp "$T/trip.tex" .; cp "$B/tex.pool" .
pltotf "$T/trip.pl" trip.tfm > /dev/null
export GT_PATH=.
"$B/goosetex" < "$T/trip1.in" > tripin.fot 2>&1 || true
mv trip.log tripin.log
diff "$T/tripin.log" tripin.log > tripin.diff || true
"$B/goosetex" < "$T/trip2.in" > trip.fot 2>&1 || true
diff "$T/trip.log" trip.log > trip.diff || true
diff "$T/trip.fot" trip.fot > tripfot.diff || true
wc -l tripin.diff trip.diff tripfot.diff
