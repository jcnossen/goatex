#!/usr/bin/env bash
# Build the Windows UI with the official wxWidgets 3.2.6 GCC 13.2 SDK and a
# static MinGW FreeType build. The engine and data are staged separately.
set -euo pipefail
sdk=$(realpath "$1"); ft_src=$(realpath "$2"); ft_lib=$(realpath "$3"); out=$4
lib=$sdk/lib/gcc1320_x64_dll
mkdir -p "$out"
resource=$(mktemp)
trap 'rm -f -- "$resource"' EXIT
x86_64-w64-mingw32-windres -I assets -i assets/goatex.rc -O coff -o "$resource"
cxx=x86_64-w64-mingw32-g++
# The version in the About box and on the start page: $GOATEX_VERSION, else the tag or the
# commit (git.exe: a Windows worktree that WSL's git cannot read), else "dev".
version=${GOATEX_VERSION:-$(git describe --tags --always --dirty 2>/dev/null || git.exe describe --tags --always --dirty 2>/dev/null || echo dev)}
version=${version//[^A-Za-z0-9._+-]/}
"$cxx" -std=c++17 -O2 -DUNICODE -D_UNICODE -DWXUSINGDLL -D__WXMSW__ -DGOATEX_VERSION="\"${version:-dev}\"" \
    -I"$sdk/include" -I"$lib/mswu" -I"$ft_src/include" src/main.cpp src/edit.cpp src/elements.cpp src/page.cpp src/project.cpp \
    src/figures.cpp src/references.cpp src/import.cpp src/remote.cpp src/comments.cpp src/comment_card.cpp src/navigation.cpp src/mcp.cpp src/launch.cpp src/preamble.cpp src/resident.cpp src/start_page.cpp \
    "$resource" "$ft_lib" -L"$lib" -lwxmsw32u_stc -lwxmsw32u_core -lwxbase32u -lws2_32 -lbcrypt -mwindows -s -o "$out/goatex-desktop.exe"
cp "$lib"/wxmsw32u_{core,stc}_gcc1320_x64.dll "$lib/wxbase32u_gcc1320_x64.dll" "$out/"
cp assets/goat.png "$out/"
cp -R assets/templates "$out/"
