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
make -C "$web" -j4 "$target"
mkdir -p "$(dirname "$3")"
cp "$web/$target" "$3"
