#!/usr/bin/env bash
# Produce the pdfTeX build inputs without building unrelated TeX Live tools.
set -euo pipefail
if [ "$#" -lt 2 ]; then echo "Usage: $0 TL_SOURCE BUILD_DIRECTORY [configure flags...]" >&2; exit 2; fi
src=$(realpath "$1")
mkdir -p "$2"; cd "$2"; shift 2
"$src/configure" --disable-all-pkgs --enable-pdftex --without-x --disable-shared \
    --enable-static --disable-native-texlive-build --disable-synctex --disable-largefile "$@"
make -C libs CONF_SUBDIRS="zlib libpng xpdf" all-local
make -C texk CONF_SUBDIRS="kpathsea web2c" all-local
for d in libs/zlib libs/libpng libs/xpdf texk/kpathsea; do make -C "$d" -j4; done
