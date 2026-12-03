<p align="center"><img src="app/goat.svg" width="96" alt=""></p>

# GOATeX

A LaTeX editor that typesets in your browser, as you type. TeX (pdfTeX, compiled to WebAssembly)
runs in the page: each edit is typeset again from the paragraph you changed, and the pages update
in a fraction of a second. You can type straight into the typeset pages, or into the source beside
them.

This is the open-source GOATeX: the editor and its TeX engine, for your own computer. Your projects
are kept in your browser. The hosted version, with accounts, GitHub and GitLab repositories and
the Claude connector, is at [goatex.app](https://goatex.app).

## How fast

pdflatex typesets the whole document on every compile. GOATeX keeps TeX's state at checkpoints
through the document: an edit goes on from the checkpoint before it, typesets the paragraph you
changed and stops once the pages after it come out as before. So the time to see an edit no longer
grows with the length of the paper.

Five arXiv papers (November 2026), a keystroke in the middle of the text against one stock
`pdflatex` run of the same source:

| Paper | Pages | Stock pdflatex, one run | GOATeX: the paragraph's new lines | GOATeX: the new page | Faster |
|---|---:|---:|---:|---:|---:|
| 2611.12627 | 23 | 11.8 s | 4 ms | 20 ms | ~590× |
| 2611.02182 | 15 | 3.1 s | 9 ms | 52 ms | ~60× |
| 2611.16453 | 28 | 1.9 s | 4 ms | 25 ms | ~78× |
| 2611.01604 | 31 | 1.3 s | 6 ms | 17 ms | ~77× |
| 2611.13398 | 14 | 1.1 s | 5 ms | 18 ms | ~62× |

(medians of 32 edits; GOATeX's engine as WebAssembly in Node 22, pdflatex natively from TeX Live
2026, the same machine. "Faster" compares the new page with the full run.) Jumping to any page and
typesetting from there takes 18–111 ms.

The engine is also faster on a whole document: built natively, GOATeX's pdfTeX typesets these
papers from scratch 1.0–1.4× faster than stock pdfTeX (macro expansion), and its PDF is
byte-for-byte the same as stock pdfTeX's.

## Run it

You need Python 3.8 or newer, and nothing else.

```
git clone https://github.com/jcnossen/goatex.git
cd goatex
python3 server.py --open
```

This opens http://localhost:8080. On the start page:

- **New paper** starts from a template (article, two-column, slides, letter).
- **Drop files**, a folder or a `.zip` / `.tar.gz` (an arXiv source, for example) to open an existing
  project.

Projects stay in this browser (IndexedDB). Download one as a `.zip`, or its PDF, from the toolbar;
drop files onto the file list to add them.

## How it gets TeX Live

TeX in the browser reads TeX Live's files: packages, fonts, the LaTeX format. `server.py` fetches
those from a GOATeX server (`--tex`, by default https://goatex.app, which serves them without an
account) and passes them on. It sends only the names of the TeX files and fonts your documents ask
for (and their packages' options), never your documents. The browser keeps what it fetched, so after a first visit the editor
also works offline.

Options: `--port 8080`, `--host 127.0.0.1` (the address to listen on), `--tex <url>`, `--open`.

## What is in here

| | |
|---|---|
| `app/` | The editor: `index.html`, the page view and caret (`preview.js`, `texlayout.js`), TeX in a worker (`texworker.js`, `localtex.js`), projects in the browser and .zip in and out (`localproj.js`), the PDF (`pdfworker.js`), the source editor (CodeMirror, `cm.js`) |
| `server.py` | Serves the editor, passes TeX Live's files on |
| `engine/` | pdfTeX's source as C (`engine/c/`), with GOATeX's changes: display lists of the pages, checkpoints to typeset again from any page, faster macro expansion; and the WEB sources it came from (`engine/texlive/`) |
| `build/` | Building the engine for the browser with emscripten (`build-wasm.sh`), and natively (`build-prof.sh`); the display-list (`gtxdl.c`) and checkpoint (`gtxwasm.c`) code |

Building the engine needs TeX Live 2026's source and emscripten. The build scripts still assume the
directory layout of the machine they are developed on: set `W`, `J`, `SRC`, `TLSRC` and `STOCK` as
their headers describe. You don't need to build it to run the editor: the engine comes from the
TeX server, like TeX Live's files.

## License

MIT for GOATeX's own code; the engine (pdfTeX) is under the GPL. See `NOTICE.md`.
