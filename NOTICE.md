# Licenses

GOATeX's own code (the editor in `app/`, `server.py`, the build scripts and the display-list and
checkpoint code in `build/`) is under the MIT license (`LICENSE`).

The TeX engine is pdfTeX, from TeX Live, under the GNU General Public License, version 2 or later:
`engine/` (pdfTeX's source, as C, with GOATeX's changes) is distributed under that license, and so
are the compiled engines (`pdftex-gtx.wasm`, `pdftex-pdf.wasm`, `bibtex.wasm` and their `.mjs`
loaders) built from it. The source to build them is in `engine/` and `build/`, with TeX Live's
source (https://tug.org/texlive/).

TeX Live's files (packages, fonts, the LaTeX format) that the editor downloads are under their
own licenses, as listed in TeX Live.
