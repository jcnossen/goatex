# GOATeX Desktop

Open a LaTeX project, edit its sources or type directly on the typeset page, and inspect its Git history. The C++ desktop app uses wxWidgets, Scintilla, FreeType, and the same GOATeX display lists and source positions as the web editor.

## Run

Extract the entire Windows x64 ZIP and start `goatex-desktop.exe`. On Linux, extract the x86-64 tarball onto a Linux filesystem and run `./goatex-desktop`. The Linux build targets Ubuntu 24.04 with GTK 3 and uses the installed Git CLI. Windows includes MinGit.

On Windows you can instead run `GOATeX-Setup-x64.exe`. It installs GOATeX for your account only, with no administrator rights, into `%LOCALAPPDATA%\Programs\GOATeX`. It adds a Start menu entry and an uninstaller under Settings > Apps. It also registers GOATeX for `.tex` files, unless you clear that option. Windows lets you choose the default app yourself: the first time you double-click a `.tex` file, pick GOATeX and Always. You can also set it in Settings > Apps > Default apps > GOATeX.

Opening a `.tex` file, by double-clicking it or as `goatex-desktop path\to\file.tex`, opens the folder the file is in and shows the file. If that folder has no main document (`\documentclass`) but is inside a Git repository, the repository opens instead. On Windows, a file from a project that is already open goes to that window. Outside Git, GOATeX asks before opening a folder with more than 5,000 files or 1 GB.

Pass a project folder as the first command-line argument, or start GOATeX from a directory containing a `.tex` or `.ltx` file. An explicit argument takes priority. With neither, GOATeX opens the start page with templates and recent papers. Use `goatex-desktop .` to open the current directory even if its LaTeX sources are in subfolders. Choose Open folder on the ribbon or press Ctrl+O to switch projects.

- Theme offers Auto, Light, Dark and Night. Auto follows Windows or GTK. Dark keeps the paper white. Night also darkens the typeset pages, with light text and a light caret. Figures and exported PDFs keep their original colors.
- Select text on the page or in the source and press Ctrl+Alt+M, or right-click the page and choose Add comment. Set your display name, enter the note and press Ctrl+Enter. Comments are drawn over the document: a highlight and a pin beside the line on the page, and a highlight and a margin bubble in the LaTeX. Hover a pin or a highlight to show its thread. The card stays while the mouse is in it; click the pin to keep it open. Reply, resolve, reopen or delete from the card. The Comments button on the ribbon hides or shows them. Comments share the web editor’s version 1 `.goatex/comments.json` project file. Include it with the source when committing or syncing between computers.
- Choose Agent on the ribbon to connect an AI agent such as Claude Code or Claude desktop. Copy the command or config entry it shows. The agent can then read the project and see what you selected. It can rewrite the selection, add text at the caret and edit other places while you watch. Press Ctrl+Z to undo each of its edits. It can also check the build and look at pages. It commits or pushes only when you ask. The connection listens on 127.0.0.1 only and needs the key stored in your user profile. Turn it off in the same dialog. For clients that start stdio servers, use `goatex-desktop --mcp`.
- Open repository clones a Git URL into a new folder and opens the latest commit on its default branch. Enter an HTTPS URL, an SSH URL or a `git@host:owner/project.git` address. Select a parent folder and a name for the local checkout. Git uses your credential helper or SSH setup. Keep passwords and tokens out of the URL. Use Open folder for an existing checkout.
- Commit saves changes to the local branch. Push sends local commits to the remote if you have write access. Pull takes newer commits by fast-forward only. A rejected push leaves your commits available locally.
- File > New paper (Ctrl+N) opens the start page. Choose one of 16 templates with the mouse or arrow keys, enter an unused paper name and an existing parent folder, then choose Create paper or press Enter. GOATeX copies the template sources to a new folder. Back or Escape returns to the open paper.
- Use File to open recent papers, save, export a PDF or close a paper. View controls the workspace and theme. Settings controls double-clicks in LaTeX view. Help includes updates and About.
- Use the files pane on the left to open a main document, an included source, or a bibliography. Files in subfolders sit under collapsible folders. Each project remembers which folders are open. In Split, the editor and continuous page preview share the middle. Drag the divider to resize them, or double-click it to restore equal widths. Document expands the preview.
- Pinch or use Ctrl+wheel to zoom around the pointer. The preview scales immediately and sharpens when the gesture ends. The zoom list goes from Fit width to 300%. Shift+wheel pans horizontally.
- Press Ctrl+F to find text or Ctrl+H to replace it. Both commands are also in Edit. Search uses the current source file, including LaTeX commands and comments. Matches appear in the source and on the typeset page where visible. Use Aa to match case or Whole word to skip partial matches. F3 and Shift+F3 step forward and back, and Escape returns to the editor. Ctrl+Z undoes Replace all in one step.
- On the typeset page, Ctrl+Left and Ctrl+Right move by word. Ctrl+Up and Ctrl+Down jump between paragraphs and list items. Hold Shift to extend the selection. These shortcuts work while TeX is updating the page. When you move rapidly through pages, new figures load in the background after you pause.
- Papers open in Document view. A placeholder sheet shows progress until the first page appears. The ribbon switches between LaTeX (the source alone), Document and Split, or launch with `goatex-desktop --latex [folder]` or `--split [folder]`. A text-only file such as a bibliography opens in LaTeX. Use the vertical scrollbar to move through long papers. Alt+Right and Alt+Left jump between pages. Each finished sheet appears as the engine publishes it. Page numbers and citations can settle during subsequent passes.
- Click a word on the page and type. For example, “brown” on the first demo page maps to `notes.tex`. In Document, double-click a word, formula, citation or figure to open the LaTeX at that spot. In Split, a double-click in the source scrolls the page to it and flashes the spot. Typing updates the source and schedules a native typesetting pass during the edit.
- **Settings > Double-click switches view** controls both directions between LaTeX and Document. Turn it off to stay in the current view and choose **Select word** or **Select paragraph** under **Double-click selection**. GOATeX remembers your choices across projects and restarts.
- Right-click in LaTeX and choose **Go to document** to jump to the matching place on the page, or right-click on the page and choose **Go to source**. These commands work with either double-click setting. In Split, both panes stay open.
- Enter in a list starts the next item. Enter inside styled text carries its formatting into the next paragraph. Copy and paste on the page carry LaTeX markup with the selection. Type a backslash to open the command picker, then use the arrow keys and Enter to choose a command.
- Select a rendered formula, citation or TeX logo and press Enter to edit its LaTeX in place. Enter returns to the page. To compose a new inline formula on the page, type `$`, its LaTeX, and another `$`, then continue the sentence. A formula's opening and closing delimiters stay in the document. Use the arrow keys to navigate the typeset lines.
- Ctrl+Z undoes a typing or deletion burst. Ctrl+Y or Ctrl+Shift+Z redoes it. The page and LaTeX source share each file’s undo history, including edits made in the inline formula box. Switching between chapters preserves that history for the open project.
- Document and Split views highlight added and changed words in pale green. The default comparison uses the checked-out Git commit and includes staged and unstaged edits across LaTeX files. Use View → Show deleted text to see removed passages struck through on pale red in the margin. Long passages continue below the page. These annotations do not appear in exported PDFs.
- GOATeX asks Git for the changed LaTeX lines with zero lines of context, then compares words within each changed region. Unchanged lines, including blank lines, separate regions. While you type, GOATeX updates highlights locally and refreshes the Git comparison after autosave. New untracked LaTeX files are treated as additions.
- The Git pane draws lines between commits and their parents. Follow the colored lines to see where branches split and merge. Names mark local and remote branch tips. Filled circles are local-only commits. Hollow circles are reachable from a remote branch. Hover over a row for its full labels and subject.
- The comparison above the graph defaults to HEAD → Working copy. HEAD marks the checked-out commit, even if another branch is above it. Drag the blue **From** or teal **To** badge to another commit to move that endpoint. Bold subjects mark the endpoints and the commits in the comparison. The range follows branch history, so unrelated rows stay unmarked.
- Right-click a commit and choose **Display changes from here** or **Display changes until here** to change one endpoint and keep the other. You can also use the dropdowns, or click A and Shift-click B to compare A → B. Reset returns to HEAD → Working copy.
- Comparing commits leaves your checkout and edits in place. The page highlights changes from A to B that can be located in the working document. Later edits are excluded. The changed file list and Commit button always refer to the working copy. Changes toggles the highlights.
- Paste a bitmap to insert an image. Click its caption and use Edit figure to change the caption or label. Right-click a figure to copy it as an image or save it as a PNG, cropped to the figure and its caption. The page right-click menu also has Cut, Copy, Paste, Go to source and an Insert submenu (Reference, Equation, Bulleted list, Numbered list). Renaming a label also updates linked references. Undo and redo cover those linked edits.
- Type a citation or reference command to search the project. Use Add reference to enter details manually, paste a BibTeX entry, or look up a DOI or title through Crossref. Online lookup sends the query to Crossref and requires curl on the system. Local entry and typesetting work offline.
- PDF opens a native Save dialog and compiles the document for export. Both export and preview run BibTeX and repeat LaTeX passes as needed for citations and cross-references. The preview draws glyphs directly from the display lists.

The bundled TeX tree includes English Babel, journal classes and styles, AMS math, and the Times, Helvetica and Courier font files used by Scientific Reports manuscripts. Set `GOATEX_TEXMF` to a compatible larger tree for additional packages and fonts. Each preview update runs a native typesetting pass. PDFium draws embedded PDF figures. GOATeX draws the typeset pages directly, including colored text and rules. Arbitrary PDF path commands are outside the preview renderer.

## Build

Run the commands below from `desktop/` in the GOATeX checkout. The desktop UI requires CMake, C++17, FreeType and wxWidgets 3.2 with the Styled Text Control component.

```sh
cmake -S . -B build/ui -DCMAKE_BUILD_TYPE=Release
cmake --build build/ui --config Release
```

The engine executables share `../engine/c` and `../build/gtxdl.c` with the web app. Use the TeX Live 2026 source release, TeX build tools, Python 3, flex, bison, GNU make and GCC/G++. To stage all starters on Ubuntu, install the AMS packages, `texlive-latex-recommended`, `texlive-latex-extra`, `texlive-publishers`, `texlive-pictures` and `cm-super`.

```sh
bash tools/configure-engine.sh /path/to/texlive-20260301-source build/engine
bash tools/link-engine.sh .. build/engine build/ui/goatex-engine
bash tools/link-engine.sh .. build/engine build/ui/goatex-pdf --pdf
bash tools/make-runtime.sh build/ui/goatex-engine build/ui/runtime
bash tools/stage-bibliography.sh build/engine build/ui
python3 tools/stage-template-runtime.py build/ui/runtime
python3 tools/stage-journal-runtime.py build/ui/runtime
```

Journal staging uses TeX Live’s `vftovp`, `tftopl` and `vptovf` to fill 11 missing Greek capitals in the Times Bold virtual font with Computer Modern Bold. This affects both the desktop preview and PDF export. Run `python tools/review/headless.py APP_DIR --suite sigma` on Windows to check both.

For journal fonts and styles, also install `texlive-fonts-recommended` and `texlive-plain-generic` before staging. To include PDF figures, download the standard `pypdfium2==5.15.2` wheel for the target platform with `python -m pip download --no-deps --only-binary=:all: --platform win_amd64 pypdfium2==5.15.2` or substitute `manylinux_2_17_x86_64` for Linux. Run `python tools/stage-pdf-figures.py PATH_TO_WHEEL OUTPUT_DIR` after staging the engine. This extracts the native library and license notices. No Python or JavaScript runtime is needed in the app.

For Windows, cross-compile the engine with the MinGW-w64 x86-64 compiler, configure with `--host=x86_64-w64-mingw32 --build=x86_64-linux-gnu`, and use output names ending in `.exe`. The packaged UI uses the wxWidgets 3.2.6 GCC 13.2 SDK and a static FreeType build. Run `tools/build-windows-ui.sh SDK_DIR FREETYPE_SOURCE FREETYPE_ARCHIVE OUTPUT_DIR`. Keep the MinGW runtime DLLs, wx DLLs, `goatex-engine.exe`, `goatex-pdf.exe`, `goatex-bibtex.exe`, `goat.png`, `templates/` and `runtime/` beside the GUI. A portable MinGit installation belongs in `git/`. Generate a fresh example with `python tools/review-fixture.py OUTPUT_DIR/examples/paper`.

## Verify

Run the [headless workflow suite](tools/review/README.md) on each target OS. The Windows runner uses private desktops and the Linux runner uses Xvfb. Both launch the real app against disposable projects.

~~~sh
python tools/review/headless.py dist/windows-x64 --out build/review/windows
python3 tools/review/headless.py dist/linux-x86_64 --out build/review/linux
~~~

The desktop editor implements its page editing rules in C++. The conformance target runs the web checkout's `app/preview.js` as a reference and feeds the same text and editing operations to the native implementation. It compares resulting source text, UTF-8 caret positions and clipboard contents. A mismatch fails the target and records both results in `edit-conformance.json` in the build directory. Node is a test dependency.

```sh
cmake -S . -B build/ui -DGOATEX_WEB_PREVIEW=/path/to/goatex/app/preview.js
cmake --build build/ui --target check-edit-parity
```

The comparison covers normal typing, Enter and Shift+Enter, Backspace and Delete, selection replacement, list creation, clipboard operations and command insertion. Mouse hit testing, focus, layout, IME composition and preview timing need GUI checks.

The [web comparison procedure](tools/review/README.md) runs the original hosted editor against local fixture data and captures equivalent Windows views. The Windows test also exercises editing, saving, history comparison, a local commit and PDF export. Both native tests operate on disposable repositories.

```powershell
python tools/review-windows.py dist/windows-x64 build/review
python tools/review/windows-editing.py dist/windows-x64
python tools/review/windows-undo.py dist/windows-x64
python tools/review/windows-changes.py dist/windows-x64
```

```sh
xvfb-run -a -s '-screen 0 1600x1000x24' python3 tools/smoke-linux.py dist/linux-x86_64
```
