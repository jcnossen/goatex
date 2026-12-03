<p align="center"><img src="app/goat.svg" width="96" alt=""></p>

# GOATeX

A LaTeX editor that typesets in your browser, as you type. TeX (pdfTeX, compiled to WebAssembly)
runs in the page: each edit is typeset again from the paragraph you changed, and the pages update
in a fraction of a second. You can type straight into the typeset pages, or into the source beside
them.

This is the open-source GOATeX: the editor and its TeX engine, for your own computer. Your projects
are kept in your browser. The hosted version, with accounts, GitHub and GitLab repositories and
the Claude connector, is at [goatex.app](https://goatex.app).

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

Projects stay in this browser (IndexedDB). Download one as a `.zip`, or its PDF, from the project
panel next to the editor.

## How it gets TeX Live

TeX in the browser reads TeX Live's files: packages, fonts, the LaTeX format. `server.py` fetches
those from a GOATeX server (`--tex`, by default https://goatex.app, which serves them without an
account) and passes them on. It sends only the names of the TeX files and fonts your documents ask
for, never your documents. The browser keeps what it fetched, so after a first visit the editor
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
