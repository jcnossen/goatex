#!/usr/bin/env bash
# Build the per-user Windows installer from a staged distribution (the folder with
# goatex-desktop.exe, its DLLs, the engine, runtime/, templates/, git/ ...) using NSIS.
#   bash tools/build-windows-installer.sh dist/windows-x64 dist/GOATeX-Setup-x64.exe [VERSION]
# Set MAKENSIS to a makensis outside PATH (and NSISDIR to its data folder if needed).
set -euo pipefail
dist=$(realpath "$1")
out=$(realpath -m "$2")
root=$(cd "$(dirname "$0")/.." && pwd)
version=${3:-$(git -C "$root" describe --always --dirty 2>/dev/null || date +%Y.%m.%d)}
if [[ ! -f "$dist/goatex-desktop.exe" ]]; then echo "No goatex-desktop.exe in $dist" >&2; exit 2; fi
# The starters' preamble formats (preamble/<slot>, src/preamble.h), dumped by this engine:
# a new paper from a starter skips its preamble from the first pass. They need the
# Windows app to run: from WSL (or Windows), or set PREAMBLES=skip to leave them out.
if [[ ${PREAMBLES:-} != skip ]]; then
    if compgen -G "/proc/sys/fs/binfmt_misc/WSLInterop*" > /dev/null || [[ ${OS:-} == Windows_NT ]]; then
        "$dist/goatex-desktop.exe" --build-preambles || true
        cat "$dist/preamble/built.txt" >&2
    else
        echo "Can't run the Windows app here: no preamble formats (PREAMBLES=skip to silence)" >&2
        rm -rf -- "$dist/preamble"
    fi
else
    rm -rf -- "$dist/preamble"
fi
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
# The uninstaller removes exactly the staged top-level files and folders.
for entry in "$dist"/*; do
    name=$(basename "$entry")
    if [[ -d "$entry" ]]; then printf 'RMDir /r "$INSTDIR\\%s"\n' "$name"; else printf 'Delete "$INSTDIR\\%s"\n' "$name"; fi
done > "$work/uninstall.nsh"
mkdir -p "$(dirname "$out")"
"${MAKENSIS:-makensis}" -V2 -DDIST="$dist" -DOUTFILE="$out" -DVERSION="$version" -DASSETS="$root/assets" \
    -DUNLIST="$work/uninstall.nsh" "$root/tools/windows-installer.nsi"
echo "$out"
