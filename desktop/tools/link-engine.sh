#!/usr/bin/env bash
# Link GOATeX into an existing TeX Live 2026 pdfTeX build. Run once per target.
set -euo pipefail
if [[ $# != 3 && ( $# != 4 || $4 != --pdf ) ]]; then echo "Usage: $0 GOATEX_EXPORT TL_BUILD OUTPUT_BINARY [--pdf]" >&2; exit 2; fi
root=$(cd "$(dirname "$0")" && pwd)
build=$(realpath "$2")
web="$build/texk/web2c"
target=pdftex
case "$3" in *.exe) target=pdftex.exe;; esac
# Generate the stock headers and libraries before replacing the generated C.
make -C "$web" -j4 "$target"
python3 "$root/prepare-engine.py" "$1" "$web" "${@:4}"
# The Windows preview engine stays resident with checkpoints (desktop-resident.h): its allocations,
# FILEs, exits and main body go through the wrappers there.
flags=()
if [[ $target == pdftex.exe && $# == 3 ]]; then
  flags=("LDFLAGS=-Wl,--wrap=malloc,--wrap=calloc,--wrap=realloc,--wrap=free,--wrap=_Znwy,--wrap=_Znay,--wrap=_ZdlPv,--wrap=_ZdlPvy,--wrap=_ZdaPv,--wrap=fopen,--wrap=__imp__wfopen,--wrap=fclose,--wrap=open_input,--wrap=uexit,--wrap=mainbody")
fi
# (pdftex-pool.c is ours now: not made again from the stock pool, whatever the clocks say)
touch "$web/pdftex-pool.c"
make -C "$web" -j4 "$target" "${flags[@]}"
mkdir -p "$(dirname "$3")"
cp "$web/$target" "$3"
