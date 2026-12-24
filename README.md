<p align="center"><img src="app/goat.svg" width="96" alt=""></p>

# GOATeX

A LaTeX editor that typesets in your browser, as you type. TeX (pdfTeX, compiled to WebAssembly)
runs in the page: each edit is typeset again from the paragraph you changed, and the pages update
in a fraction of a second. You can type straight into the typeset pages, or into the source beside
them.

Choose Night in the theme selector to darken both the editor and the typeset
pages. Dark keeps the paper white. Neither setting changes the exported PDF.

This is the open-source GOATeX: the editor and its TeX engine, for your own computer. Your projects
are kept in your browser. The hosted version, with accounts, GitHub and GitLab repositories and
the Claude connector, is at [goatex.app](https://goatex.app).

## Install on Windows

**[Download GOATeX for Windows](https://github.com/jcnossen/goatex/releases/latest/download/GOATeX-Setup-x64.exe)**
(`GOATeX-Setup-x64.exe`, for 64-bit Windows, 69 MB)

1. Run `GOATeX-Setup-x64.exe`. It installs GOATeX for your account only, so it needs no
   administrator rights. It goes into `%LOCALAPPDATA%\Programs\GOATeX`.
2. The installer isn't signed, so Windows may show "Windows protected your PC". Choose
   **More info**, then **Run anyway**.
3. Leave **Open .tex files with GOATeX** ticked if you want to open papers by double-clicking them.
   The first time you double-click a `.tex` file, Windows asks which app to use: choose GOATeX and
   **Always**.
4. Start GOATeX from the Start menu. It opens with an example paper. Use **New paper** to start from
   a template, **Open folder** for a paper on your computer, or **Open repository** to clone one
   from Git.

The app includes the TeX engine, the LaTeX packages and fonts of its templates, and Git, so you don't
need to install TeX Live. Choose **Agent** on the ribbon to let Claude Code or Claude desktop read and
edit the open paper. To uninstall, go to **Settings > Apps > Installed apps > GOATeX**; your
settings are kept. More about the desktop app, and how to build it, is in
[desktop/README.md](desktop/README.md).

## How fast

pdflatex typesets the whole document on every compile. GOATeX keeps TeX's state at checkpoints
through the document: an edit goes on from the checkpoint before it, typesets the paragraph you
changed and stops once the pages after it come out as before. So the time to see an edit no longer
grows with the length of the paper.

Five arXiv papers (November 2026):

| Paper | Pages | Whole PDF: stock pdflatex | Whole PDF: GOATeX | Faster | In the browser: all pages | In the browser: whole PDF | In the browser: an edit |
|---|---:|---:|---:|---:|---:|---:|---:|
| 2611.12627 | 23 | 11.9 s | 11.5 s | 1.03× | 1.6 s | 15.9 s | 4 ms |
| 2611.02182 | 15 | 3.2 s | 2.4 s | 1.32× | 3.8 s | 3.2 s | 9 ms |
| 2611.16453 | 28 | 1.6 s | 1.5 s | 1.09× | 2.0 s | 1.9 s | 4 ms |
| 2611.01604 | 31 | 1.07 s | 0.88 s | 1.22× | 1.5 s | 1.5 s | 6 ms |
| 2611.13398 | 14 | 0.95 s | 0.84 s | 1.13× | 1.3 s | 1.4 s | 5 ms |

- **Whole PDF** is one full run over the document, natively: stock pdfTeX from TeX Live 2026, and
  GOATeX's pdfTeX built from the same source with its changes (faster macro expansion). Both write
  the same PDF, apart from its `/ID`, which pdfTeX derives in part from the output file's path.
  **Faster** compares these two.
- **In the browser** is GOATeX's engine as WebAssembly (measured in Node 22). *All pages* is what
  the editor does when it opens a document: the whole document typeset once, onto the screen. *Whole
  PDF* is the Download PDF button.

These are second runs (the `.aux` file there), median of 3, on one machine. *An edit* comes from an
earlier measurement on the same machine, with an earlier build: a keystroke in the middle of the
text, and the time until the paragraph's new lines are typeset (median of 32 edits). The whole page
with the edit follows in 17–52 ms, and jumping to any page and typesetting from there takes 18–111 ms.

So GOATeX is not much faster than pdflatex at typesetting a whole document, and in the browser,
where WebAssembly is slower than native code, it takes about as long as a pdflatex run. The
difference is what happens after that. pdflatex runs over the whole document again for every
change. GOATeX starts from the checkpoint just before the change and stops as soon as the pages
after it come out as before, so an edit shows in milliseconds, however long the paper is.

**Pages on screen versus a PDF.** The editor's TeX writes no PDF. Each page comes out as a display
list (the glyphs, rules and figure boxes TeX placed, with their positions), which the page draws on
a canvas from the fonts' outlines. That is not less work than a PDF: the editor's engine also
records which place in the source every glyph came from (for the caret and for clicking on the
page), so for most of these papers its pages on screen take as long as their PDF, or a little
longer. A PDF has a cost of its own in its figures: pdfTeX copies JPEG and PDF figures into it as
they are, but has to decode and compress again some PNGs. 2611.12627 has such PNGs, and they are
almost all of its PDF run: 15.9 s for its PDF, 1.6 s for its pages on screen. So the editor makes
the PDF only when you ask for it, with the same engine built with PDF output, in the background.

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

While writing, choose **Add reference** to search Crossref by title, author or DOI.
Select a match, review its BibTeX, and add it to the paper. Pasting BibTeX and entering
details by hand also work offline in a local project. Place the cursor in a sentence
before opening the dialog to insert a citation there. Crossref receives the search you
submit. Searching and citing in a local project require no account.

Paste an image into Document or Split to insert a figure. Choose **Edit figure** to change its
caption or label. Saving a new label updates existing references in the open file and its linked
chapters. To insert a reference, type `\ref{`, search by caption or label, and press Enter.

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
| `app/` | The editor: `index.html`, the page view and caret (`preview.js`, `texlayout.js`), TeX in a worker (`texworker.js`, `localtex.js`), projects in the browser and .zip in and out (`localproj.js`), the New paper templates (`templates.js`), the PDF (`pdfworker.js`), the source editor (CodeMirror, `cm.js`) |
| `server.py` | Serves the editor, passes TeX Live's files on |
| `engine/` | pdfTeX's source as C (`engine/c/`), with GOATeX's changes: display lists of the pages, checkpoints to typeset again from any page, faster macro expansion; and the WEB sources it came from (`engine/texlive/`) |
| `build/` | Building the engine for the browser with emscripten (`build-wasm.sh`), and natively (`build-prof.sh`); the display-list (`gtxdl.c`) and checkpoint (`gtxwasm.c`) code |

The experimental WEB-to-Goose translator, its comparison tests and benchmarks live in
`translator/`, `tests/` and `bench/`. The browser runs the C engine.

### Build the browser engine

Use Linux with a C/C++ toolchain, make, rsync, Python 3, libpng development headers,
TeX Live 2026 sources and an activated Emscripten SDK (tested with 5.0.4).
Set `TLSRC` to the absolute path of the TeX Live source tree containing `configure`, `texk/`
and `libs/`. From the repository root run

```sh
bash build/build-baseline.sh src
bash build/build-prof.sh pdftex
bash build/build-wasm.sh libs gtx gtxpdf bibtex
```

The generated JavaScript modules and WebAssembly binaries are in
`$HOME/.cache/goatex/wasm/gtx/`. Set `GTX_OUT` to choose another output directory and
`CPUS` to limit CPU affinity. The local editor fetches its runtime from the TeX server
selected by `server.py --tex`.

## License

MIT for GOATeX's own code; the engine (pdfTeX) is under the GPL. See `NOTICE.md`.
