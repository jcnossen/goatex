# GOATeX desktop handoff

12 December 2026

## Run the editor

The wxWidgets app lives in `desktop/` alongside the web editor in `app/`. Extract the Windows x64 ZIP or Linux x86-64 tarball and launch the executable with a project directory. The app also opens the working directory when it contains a top-level TeX file.

```powershell
.\goatex-desktop.exe path\to\paper
```

Launched without a file or folder, and not from a folder with a top-level TeX file, the app does not reopen the last paper. It shows the start page: a gallery of the templates, each drawn from its first page (`assets/templates/<key>/preview.png`, rendered by [tools/template-previews.py](tools/template-previews.py)), the new paper’s name and folder, the recent papers (settings `recent`), Open folder and Open repository. File > New paper and the ribbon’s New paper show the same page, with a Back button (or Escape) to the open paper. In the gallery, Home, End and the arrows choose a template and Enter creates the paper; the gallery window’s text is the chosen template’s title, which the GUI tests read. The class is `StartScreen` in [src/start_page.cpp](src/start_page.cpp), since the Win32 `StartPage()` hides that name.

The menu bar offers File, View, Settings and Help. View switches between LaTeX, Document and Split and controls the panes and theme. Settings lets you choose what a double-click in LaTeX view does. Help > About shows the version from `GOATEX_VERSION`, falling back to `git describe` or `dev` in the Windows build.

Papers open in Document view by default. A placeholder sheet shows progress while the paper opens and TeX typesets the first page. LaTeX and Split are available on the ribbon and through `--latex` and `--split`. Auto theme follows the system appearance. The typeset paper keeps its print colors.

## Where to work

| Area | Entry points |
| --- | --- |
| Frame, view modes, input, typesetting and progressive page publication | [src/main.cpp](src/main.cpp) |
| Native display lists, FreeType outlines, page cache and embedded PDF figures | [src/page.cpp](src/page.cpp), [src/pdf_figure.h](src/pdf_figure.h) |
| Source editing rules and LaTeX elements | [src/edit.cpp](src/edit.cpp), [src/elements.cpp](src/elements.cpp) |
| Git, working copies and remote operations | [src/project.cpp](src/project.cpp), [src/remote.cpp](src/remote.cpp) |
| Comments, anchor mapping and the floating thread card | [src/comments.cpp](src/comments.cpp), [src/comment_card.cpp](src/comment_card.cpp), [web reference](../app/comments.js) |
| Figure lookup and crop capture, figure source lookup for double-click | [src/navigation.cpp](src/navigation.cpp) |
| Start page (template gallery, recent papers) and the menu bar | [src/start_page.cpp](src/start_page.cpp), `showStart` and `menus` in [src/main.cpp](src/main.cpp) |
| Application colors and custom controls | [src/theme.h](src/theme.h), [src/widgets.h](src/widgets.h) |
| Agent connection: local MCP server, stdio bridge, its tools | [src/mcp.cpp](src/mcp.cpp), [src/mcp_frame.inc](src/mcp_frame.inc) |
| Preamble format: dumped at `\begin{document}`, when to use it, the shared cache, `--build-preambles` | [src/preamble.cpp](src/preamble.cpp), `buildPreamble` in [src/main.cpp](src/main.cpp), `gtx_fmt_dump` in [../engine/c/pdftex0.c](../engine/c/pdftex0.c) |
| Start: what runs before the first page, the loading sheet | `Frame` constructor and `open` in [src/main.cpp](src/main.cpp), `Project` in [src/project.cpp](src/project.cpp), [tools/review/windows-start.py](tools/review/windows-start.py) |
| Resident engine: checkpoints inside the body, for long papers (Windows) | [tools/desktop-resident.h](tools/desktop-resident.h), [src/resident.cpp](src/resident.cpp), [src/resident_frame.inc](src/resident_frame.inc) |
| Opening a file, one window per project, Windows installer | [src/launch.cpp](src/launch.cpp), [tools/windows-installer.nsi](tools/windows-installer.nsi) |

The desktop builds against the parent repository’s engine sources. The build README covers compiling the UI and staging the engine, TeX tree, fonts, BibTeX, starters, PDFium and platform libraries beside the executable. Windows ships with MinGit. Linux targets Ubuntu 24.04 with GTK 3 and uses system Git. [Build and staging instructions](README.md)

## Compatibility and verification

- Comments use the web editor’s version 1 `.goatex/comments.json`. Ctrl+Alt+M or the page menu's Add comment anchors a thread to the selection. As on the web (0ec738d, d7eda60) the threads are drawn over the document: pins and highlights on the page, highlights and margin bubbles in the source. Hovering opens the card, the card stays while the mouse is inside, and a clicked pin keeps it open. On the source side the card is a child window of the editor control so Scintilla does not paint over it. Commit the metadata with its source files to share comments through Git. The model translates Scintilla’s UTF-8 byte positions to the web editor’s UTF-16 offsets and handles CRLF, emoji, undo and concurrent file edits.
- `windows-comments.py` now drives the card and compares against web revision `d7eda60`; its four scenarios (web import, Document, Split, quote replacement) pass on the 12 December build. `windows-views.py` covers the LaTeX view, the folder tree, double-click jumps in each view, the Split flash, the page menu and figure capture. The hover card was tested with synthetic window messages: on a private desktop a synthetic move is followed by a leave, so the tests open threads by clicking the pin.
- On 12 December the full `headless.py` run on Windows binary `1a380bbc` (built with `tools/build-windows-ui.sh`) passed every suite, views and comments included, except one critic case: `shift-left` clicks 0.12 em into the final period of “Read Nine.”, which is about 2.5 px wide at the test zoom, so the click lands just past its middle and the caret goes after the period. The build before this work fails it the same way. The web `edit-conformance --sweep` agrees on 7451 of 7451 cases.
- Earlier, the independent Windows reviewer exercised Document, Split and a thread generated by web revision `1b9a3ac`. It checked posting, replying, jumping, resolving, reopening, editing the anchor and reloading the same project in a fresh process. Those three scenarios passed on Windows binary `e8c1a877`. A separate regression on packaged binary `1810355b` confirmed that replacing the entire selected quote with X and undoing restored the original thread, reply and quote. The model tests passed on Windows and Linux.
- All 16 starters from the web template source opened on Windows and Linux. The review inspected 25 rendered sheets per platform, including all three Beamer slides. The engine produced preview and PDF output for every starter. Simcode’s main manuscript rendered 13 pages with four embedded PDF figures and a populated bibliography. The supplement and the two first-review versions rendered 11, 13 and 19 pages.
- A five-scenario Windows test covered clone, edit, local commit, explicit push, fast-forward pull, rejection and preservation of local edits. It used disposable file remotes. Hosted authentication still needs an end-to-end check with a test account.
- Windows screenshot checks covered System on a light Windows profile, explicit Light and Dark, switching from Light to Dark through the menu, and the comments pane. Window chrome and native system controls can differ by OS version. Linux page navigation can emit GTK allocation warnings while the screenshots and navigation checks pass.

Run checks from `desktop/` against an unpacked distribution for the current OS. The Windows tests use private desktops and the Linux tests use Xvfb. The standalone comments test uses Git and Node to run the web reference. [Test instructions](tools/review/README.md)

```powershell
python tools/review/headless.py dist/windows-x64 --out build/review/windows
python tools/review/windows-comments.py dist/windows-x64 --web .. --out build/review/comments
python tools/review/windows-views.py dist/windows-x64 --out build/review/views
python tools/review/windows-project.py dist/windows-x64 /path/to/paper --pages 13 --out build/review/paper
```

## Agents (MCP)

12 December 2026. Agents such as Claude Code and Claude desktop can work with the running app. The user can say "rewrite what I selected" and watch the change appear on the page.

- **Server.** [src/mcp.cpp](src/mcp.cpp) runs MCP Streamable HTTP on a worker thread, with plain Winsock or POSIX sockets. It answers JSON, not SSE. It listens on `127.0.0.1` only, on port 47821, falling back to the next nine ports and then any free one. On Windows the port is bound with `SO_EXCLUSIVEADDRUSE`.
- **Key file.** The app writes the port and a per-install key (32 random bytes from `BCryptGenRandom` or `/dev/urandom`) to `%APPDATA%\GOATeX\mcp.json`, or on Linux to `$XDG_CONFIG_HOME/goatex/mcp.json`. On Linux the file is 0600 and its folder 0700. `GOATEX_MCP_CONFIG` overrides the location.
- **Request checks.** Every request needs `Authorization: Bearer <key>`, compared in constant time. A `Host` other than 127.0.0.1, localhost or [::1] gets 421. An `Origin` that is present but not local, including `null`, gets 403. The server sends no CORS headers, so web pages and DNS rebinding cannot reach it.
- **Stdio bridge.** `goatex-desktop --mcp` forwards newline-delimited JSON-RPC to the running app. It exits in `App::Initialize`, before any window or GTK display, and rereads the key file for each message, so it follows a changed port. If the app isn't running, it answers with a JSON-RPC error that says so.
- **Tools.** They run on the UI thread through `CallAfter`. They live in [src/mcp_frame.inc](src/mcp_frame.inc), which is included in `Frame`'s class body, so `main.cpp` only has hooks: the includes, the include line, the Agent ribbon button, `startAgent()` in the constructor, `agentServer.stop()` on close, and `App::Initialize`.
  - New for the live app: `get_selection`, `replace_selection`, `insert_at_caret`, `select` and `build_status`.
  - From the web connector, with the same names and behaviour: `list_files`, `read_file`, `edit_file`, `write_file`, `search`, `page_image`, `list_comments`, `add_comment`, `resolve_comment`, `git_status`, `commit`, `push` and `pull`. They have no `project` argument, because the open project is used.
  - `get_selection` returns the file, the view (LaTeX, Document or Split), whether the selection was made on the page or in the source (`made_on`), the caret, the range and text, the paragraph and the page.
- **Live state.** Reads see the editor buffer, including unsaved typing. Edits go through `SetTargetRange`/`ReplaceTarget` inside one `BeginUndoAction`/`EndUndoAction`, after `endGesture()`, so each edit is one Ctrl+Z step. The usual save timer then saves and typesets it.
  - An edit to another file first opens that file, as a comment jump does.
  - `base_version` is the SHA-1 of the UTF-8 text, as in the web connector. `replace_selection` also takes `selected_text`, so it refuses when the user changed the selection meanwhile.
- **Waiting.** `build_status` and `page_image` with `wait` poll on the worker thread until nothing is being edited or typeset, for at most 2 minutes. A run that is due but not yet started counts as typesetting.
- **Setup and default.** Agent on the ribbon opens "Connect an agent". It shows the `claude mcp add` commands for HTTP and for the bridge, and the `claude_desktop_config.json` entry, each with a Copy button. It also has the on/off switch (setting `agent`) and New key. The connection is on by default. Only loopback is reachable, and a caller also needs the key from a user-only file. A local program that can read that file could already edit the project's files directly. Binding to loopback raises no Windows firewall prompt.
- **Verification.** Run [tools/review/windows-mcp.py](tools/review/windows-mcp.py). It passed 8/8, three times in a row, on Windows build `f234f9c6`, which was cross-built with `tools/build-windows-ui.sh` against the Dec 4 Windows engine and the staged runtime.
  - On Linux the CMake build links. An ad-hoc run under Xvfb covered the server, the 0600 file, an edit, refusals and the bridge.
  - Claude Code was run twice with `claude -p --mcp-config ... --strict-mcp-config`, which leaves the user's Claude config alone. Over HTTP it rewrote a selected sentence and checked the build. Through the bridge it added a sentence to `notes.tex`, selected it in the app and checked the page image.
- **Open.** The server has no SSE stream and no server-initiated notifications. Two app instances overwrite each other's key-file entry: the bridge follows the newest. Pull reloads the project, like the Pull button.

## Opening .tex files and the Windows installer

- **Opening a file.** `goatex-desktop <file>` opens the folder the file is in and shows the file, as a double-click in Explorer does. If that folder has no `\documentclass` file but lies in a Git repository, the repository's top folder opens instead. The code is in [src/launch.cpp](src/launch.cpp). Outside Git, the app asks first when a folder has more than 5,000 files or 1 GiB, because the project mirror copies every file.
- **One window per project.** On Windows the frames carry a `GOATeX.Desktop` window property. A new launch sends the file path with `WM_COPYDATA`. The window whose project contains the file selects it and comes forward through `AllowSetForegroundWindow`, and the new process exits. A file of another project gets a window of its own. On Linux every launch opens its own window.
- **Installer.** [tools/windows-installer.nsi](tools/windows-installer.nsi) is NSIS. Build it with `bash tools/build-windows-installer.sh DIST OUT.exe [VERSION]` from WSL or Linux. On this machine NSIS 3.09 was unpacked from Ubuntu's packages into `~/.local/nsis`, so the build needs `MAKENSIS=~/.local/nsis/usr/bin/makensis NSISDIR=~/.local/nsis/usr/share/nsis`.
  - It installs per user into `%LOCALAPPDATA%\Programs\GOATeX`, with no administrator rights. It adds a Start menu shortcut and an uninstall entry, and adds GOATeX to Open with.
  - The optional "Open .tex files" section, on by default, registers the `GOATeX.tex` ProgID, adds it to `.tex\OpenWithProgids`, and registers GOATeX for Default apps. It sets the `.tex` default only for a user who has none.
  - Windows never lets an installer take over a type that other apps also register. On this machine VS Code, Cursor and Antigravity register `.tex`, so the first double-click shows Windows' own chooser.
  - The uninstaller removes only the staged top-level entries and its own keys. It keeps the app's settings (`HKCU\Software\GOATeX Desktop`, `%APPDATA%\GOATeX\mcp.json`).
  - It doesn't close a running GOATeX first. A silent install (`/S`) skips a file that is in use without saying so. On 15 December a leftover preamble dump kept the old `goatex-engine.exe` in place until it was stopped and the install was run again.
- **Verification.** `windows-open.py` passed 3/3, and `windows-mcp.py` still passed 8/8. The installer was built from the test distribution (30 MB) and installed silently on this machine with the user's OK. In that test:
  - Opening `notes.tex` through the `GOATeX.tex` type started the installed app on its folder, and a second file went to the same window.
  - A plain double-click showed Windows' "How do you want to open this?" chooser.
  - The silent uninstall removed every file and key, and the `.tex` keys were back exactly as before.
- **PDFium.** It was then staged from the `pypdfium2==5.15.2` win_amd64 wheel (PDFium 159.0.8149, no JavaScript or XFA) with `tools/stage-pdf-figures.py`. `figures-windows.py` passed 3/3 on the staged folder and again on the copy installed from the rebuilt installer.
- **Open.** The installer packages whatever the staged folder holds. A release needs MinGit (`git/`) beside the app. The test dist has none, and uses the system Git. Its engine, PDF exporter and BibTeX came from a Windows build of the current engine sources made on 12 December with `tools/link-engine.sh`. With those, the MCP, opening and figures tests passed and a PDF export worked, and the MCP suite passed again on the installed copy. The installer isn't signed, so SmartScreen will warn about it.

## Rendering performance

The Windows app draws the engine’s display lists through wxGraphicsContext and GDI+, using FreeType glyph outlines. It caches static sheets at device resolution, draws selections and comments separately, and displays completed pages during typesetting. PDFium handles embedded PDF figures.

A back-to-back Windows benchmark used a disposable 13-page Simcode project in Split view at 1440 × 900. With 30 warm repaints and 10 title edits, the median repaint fell from 103 to 15 ms, page scroll plus forced repaint from 244 to 34 ms, and keypress to visible title reflow from 3.81 to 1.76 seconds. The keypress measurement includes screenshot capture. The comparison used builds `f3c43176` and `a74238f1`, before comments were added. It measured desktop builds only. The main remaining delay was a full TeX pass after an edit. The web worker can resume from a validated checkpoint. Since then, the desktop skips the preamble with a saved format; see [Preamble format](#preamble-format). [Benchmark driver](tools/review/windows-latency.py)

## Preamble format

The question was whether to run the engine inside the app instead of starting `goatex-engine` for every preview pass. Measured on Windows with the current engine, one pass as the app runs it:

- Starting the process and loading the 18 MB `pdflatex.fmt` takes about 60 ms.
- The example paper takes 100 ms in all, and a synthetic 38-page article 210 ms.
- The bundled starters take 200–900 ms, and beamer 1.5–1.7 s. The same preamble with a one-word body takes almost the whole time.

So an engine kept loaded in-process would save at most about 60 ms. It would also lose what a separate process gives: kill to cancel a pass, and a TeX crash that can't take the editor down. Instead the app now skips the preamble. The engine is still a separate process.

- **How.** After a full preview pass that took over 400 ms, the app runs the engine once more in the background: `-ini -jobname=<stem> -recorder "&pdflatex" <driver>`. The driver comes from `preamble::driver` in [src/preamble.cpp](src/preamble.cpp). It reads the main file and calls TeX's own `\dump` at `\begin{document}`, after leaving `\begin`'s group. It also makes the dumped `\documentclass` skip, when loaded, to the `\begin{document}` that follows. The run writes to a build folder of its own. When it succeeds, the format moves, unpacked so it loads faster, to its slot in a cache shared by all papers (see below). Later passes run with `-fmt=<stem>`.
- **Shared and shipped.** A slot is a folder named by the SHA-1 of the preamble text, the main file's name, and the contents of the engine and base format. The path isn't part of it, so a format built for the staged app still holds where the installer puts it. Times wouldn't do: NSIS installs files with their time rounded down to two seconds, in local time. The 30 MB are hashed once per path, size and time, and the result is kept in the cache's `identities` file.
  - The app looks in the user's cache first: `%LOCALAPPDATA%\GOATeX\preamble`, `~/.cache/goatex/preamble` on Linux, or `GOATEX_PREAMBLE_CACHE`. Then it looks in `preamble/` beside the app.
  - Files the dump read from the project are recorded by path relative to the main file and hashed in each project. Papers with the same preamble and the same such files share one format.
  - The cache keeps its 12 newest slots, ordered by last use; a format is about 19 MB. Leftover build folders older than an hour are removed.
  - A build moves into place by renaming its folder. If an older format in that slot is in use, the new build is dropped.
  - A rejection is recorded per project, in `<state>/preamble`, so one project's broken local `.sty` doesn't turn the format off for others.
  - `goatex-desktop --build-preambles` dumps every starter (`templates/*`, as the New paper dialog copies its `.tex` and `.bib` files) and example (`examples/*`) into `preamble/<slot>`, with the app's own code. [tools/build-windows-installer.sh](tools/build-windows-installer.sh) runs it before NSIS (from WSL, through interop). 16 of the 17 build, in 0.5–1.7 s each. elsarticle writes `main.spl` in its preamble, so elsevier is rejected under the rule below, as it would be in the app.
  - The 16 formats take 293 MB unpacked on disk. They are nearly the same as each other, so they compress together. With `SetCompressorDictSize 64` they add 5.2 MB to the installer: 32.5 MB without them, 37.7 MB with. The larger dictionary also shrinks the rest: the 14 December release, built with the default 8 MB dictionary, is 65 MB. Installed, the app takes 404 MB instead of 118 MB. Shipping them compressed would take 112 MB on disk but add about 112 MB to the installer; a delta against `pdflatex.fmt` doesn't work, because TeX's memory links move throughout the format.
- **When it applies.** The format is used only while it still matches:
  - the bytes before `\begin{document}`;
  - the engine and base format (their contents);
  - each file the dump run read outside the bundled TeX tree, by SHA-1, taken from the `-recorder` file;
  - the main file must start with `\documentclass`, with only comments and `\RequirePackage`-like lines before it, and have no `\DocumentMetadata`.
  
  A dump run that fails, or writes anything besides its format, log, recorder file and PDF (a preamble `\openout`, `filecontents`; beamer opens the PDF early), marks that preamble rejected. So does a pass with the format that fails before the document, judged from its log. The pass then runs again in full.
- **Engine change.** `\dump` keeps TeX's memory but not two pieces of state kept outside it. One is GOATeX's source-position table, so a `\title`'s text on the page would no longer lead to the preamble. The other is pdfTeX's colour stacks (`\pdfcolorstackinit`, as in `pdfcol.sty`). A format dumped with positions on now carries both, behind a `GTX_FMT_SP` marker before the closing 69069 (`gtx_fmt_dump`/`gtx_fmt_undump` in [../engine/c/pdftex0.c](../engine/c/pdftex0.c), called from `pdftexini.c`). The colour stacks are made again in the same order. Formats dumped with positions off, such as `pdflatex.fmt`, are as before. The PDF export (`goatex-pdf`) and BibTeX are unchanged.
- **Checked.** All 16 starters were compared with and without the format, page by page. 15 give identical display lists, source positions included. Beamer's title page has one fewer repeated "set black" literal in a row of five, which draws the same. Engine-level times, with the format loaded: aps 889→353 ms, article 669→296, beamer 1694→633, springer 768→308. In the app, [tools/review/windows-preamble.py](tools/review/windows-preamble.py) measures from an MCP edit to "up to date". Medians over 8 edits: aps 1846→792 ms, article 1816→566 ms, on a busy machine. The first measurements, 1208→749 and 854→756 ms, included a bug: the format check hashed the ~100 bundled TeX files each pass, because the recorder file spells the drive `c:/` (see the trace below). The same script checks that the edits' passes load the format, that page images match a run with `GOATEX_PREAMBLE=0`, and that a preamble edit gets a full pass and a new format. `windows-mcp.py` (8/8), `windows-open.py` (3/3) and `figures-windows.py` (3/3) pass with it. The Linux UI builds. The Linux engine wasn't rebuilt with the engine change.
- **Still to do.**
  - Outside TeX, an edit now costs 70–100 ms. Measured with `GOATEX_TRACE=<file>`, which logs each step with milliseconds, on aps with the format:
    - edit to save: about 35 ms, of which 24 ms is the deliberate typing pause;
    - save to engine started: 15–50 ms;
    - TeX: about 300 ms;
    - TeX done to "up to date": 5–30 ms, reading the last page when the 40 ms page poll hasn't.
    
    The edit-to-"up to date" times above also include up to 150 ms of the test's `build_status` poll, which agents see but users don't.
  - For long papers the body dominates. On Windows the [resident engine](#resident-engine-long-papers) now resumes from a checkpoint inside the body.
  - Set `GOATEX_PREAMBLE=0` to turn the format off.
- **Checked, shared formats.** `windows-preamble.py` now makes the paper as the New paper dialog does, with a cache of its own. It also checks two more things: that the first pass of a new paper loads the starter's shipped format, and that another paper with the edited preamble loads the shared format on its first pass.
  - aps passes all five checks: 203 → 199 ms from edit to "up to date", without and with the format. beamer passes too: 408 → 367 ms. elsevier is reported as skipped, since its preamble is rejected.
  - With the resident engine, the format matters mostly for the first pass: later passes resume after the preamble either way.

## Start

The window used to wait blank because the start ran its slow parts on the UI thread before anything was drawn. A paper in Git started 7 Git commands before its first pass, at 100–400 ms each on Windows. `tools/review/windows-start.py` measures from CreateProcess to the first page. It starts the app on a private desktop with a new paper from a starter and an empty format cache, reads the app's `GOATEX_TRACE` (whose first line now ties its clock to QueryPerformanceCounter), and times the first visible window. `--git` makes the paper a Git repository with one commit. Medians of 5 starts of aps, on this PC:

| Step (ms since launch) | Installed release v2026.12.14 | Before (this branch, shipped formats) | After |
| --- | --- | --- | --- |
| Window visible | 312 | 317 | 245 |
| Whole window painted, loading sheet | n/a | 376 (canvas only) | 295 |
| First page painted | n/a | 1150 | 797 |
| Up to date | 4719 | 1744 | 1220 |
| In Git: project opened | n/a | 1477 | 444 |
| In Git: first page painted | n/a | 2296 | 945 |
| In Git: up to date | n/a | 2739 | 1386 |

The release has no startup trace, so only its window time and "up to date", which the launcher sees in the trace, were measured. The first, cold launch of the release took 2.1 s to show its window, mostly loading the executable and its DLLs.

- **What changed.**
  - The project finds its repository by looking for `.git`, and only runs `git ls-files` for its files. The rest of the history (status, branch, remote, the two logs, and `git show` for the change marks) is read once the first pages are up ("up to date"), or after 8 s at most. Those calls block the UI thread: done right after the first pass, they held up the first page's paint during BibTeX and the reruns.
  - Before opening the project, the whole window is painted (`RedrawWindow` with all children), not just the page area.
  - The frame's background is the theme's, so nothing flashes white in dark mode.
  - Until the first page, the page area shows a blank sheet with faint text lines and "Opening the paper…", then "Typesetting main.tex…", instead of a small "Loading...".
  - A new paper from a starter loads the shipped format. Its first page is read 350 ms after the engine starts, instead of about 900 ms.
- **Still to do.**
  - The window shows about 250 ms after launch: 40 ms to `OnInit`, and about 150 ms building the toolbar and workspace.
  - The cold first launch is mostly Windows loading 30 MB of executable and DLLs.

## Resident engine (long papers)

With the preamble skipped, a pass still typesets the whole body: about 10 ms a page, so 850–950 ms for a generated 88-page paper, whichever page the edit is on. On Windows the preview engine now stays running and goes on from a checkpoint before the edit, as the web worker does.

- **How.** The app starts the engine with `GTX_RESIDENT=1` and its stdin and stdout as pipes. The first pass is a normal one. Then the engine waits for a command instead of exiting. The protocol is in [src/resident.h](src/resident.h); the engine side is [tools/desktop-resident.h](tools/desktop-resident.h).
  - **Memory.** The link wraps `malloc`, `free`, C++ `new`/`delete`, `fopen`, `fclose`, `_wfopen`'s import slot, `open_input`, `uexit` and `mainbody`. Every allocation goes to one 16 GB region reserved with `MEM_WRITE_WATCH`.
  - **Checkpoints.** At TeX's main loop (`big_switch`, the hook the wasm build uses), once 20 ms of TeX time have passed since the last checkpoint, the engine saves the pages Windows reports written and the changed pages of the executable's writable sections. It takes the checkpoint right after a page ships when it can, and within a page otherwise. Within a page matters for short papers: `\begin{document}`'s setup (the `.aux`, fonts) sits before page 1, and an edit on page 1 no longer redoes it. That made page 1 of a 2-page article ship 17 ms after `run` instead of 38 ms. A checkpoint costs about 1.3 ms. The first is about 32 MB; 88 pages take about 126 MB in 42 checkpoints. `GTX_RESIDENT_MB` caps it (1536 MB by default).
  - **Going back.** Restoring copies those pages in place, 3–5 ms. Files TeX had open are kept open while a checkpoint refers to them. They are seeked back; the files it writes are cut back with `_chsize`. The page manifest is cut back to the pages the checkpoint had shipped, and those pages stay as shown.
  - **Which checkpoint.** The engine compares each file of the project it read with its text as read. The newest checkpoint before the first changed byte, among the files read up to that checkpoint, is used. A figure, the preamble format or another non-text file must be unchanged (size and time). When none holds, the engine prints `@gtx stale` with the file, where it changed and how far the first checkpoint had read it; `GOATEX_TRACE` logs that line. Files TeX writes and reads back (`.aux`, `.toc`, `.out`) don't decide the checkpoint. At the end of a pass, if one of them differs from what TeX read, the engine asks for a rerun from the start (`full`). LaTeX doesn't always say "Rerun" when a resumed pass changed the contents.
- **In the app** ([src/resident_frame.inc](src/resident_frame.inc), small hooks in `startPass`, `compile`, `finishedPass` and `publishPages` in [src/main.cpp](src/main.cpp)):
  - An edit sends `run` to the engine; a rerun for references or a bibliography sends `full`.
  - A thread reads the engine's stdout and posts an event for each line. A timer would add up to 15 ms (Windows' timer resolution), and Windows delivers timer messages only when no other message is waiting: in the typing test, `run` to the first reply took 6–95 ms on an 8 ms timer and 3–5 ms with the thread. Pages are published as the engine reports them (`@gtx page`), not on the 40 ms poll. Pages whose manifest line hasn't changed aren't loaded again.
  - An edit during a pass sends `stop`: the pass ends within a few milliseconds. The next pass starts once the mirror has the new text, because the engine must not see a file change while it runs.
  - A new engine is started for another project or main file, for other engine arguments, and when an engine that loaded the preamble format no longer matches the preamble. Once the format is built, a new engine is started that loads it, so its first checkpoint is after the preamble. An engine typesetting the preamble itself would go back to the start for an edit on the first pages.
  - BibTeX and the PDF export keep their own processes. If the engine exits without being asked (`@gtx stale`, exit 3, means no checkpoint holds), the pass runs again in a new process. After two crashes the app goes back to one process per pass. `GOATEX_RESIDENT=0` turns it off. The engine's resident mode is Windows only; Linux runs a process per pass as before.
- **Checked.**
  - **Engine.** On the 88-page paper, every edit gave the same display lists as a fresh run repeated until `.aux`, `.toc` and `.out` were stable. This covered edits at 10, 50, 52 and 90%, a heading (the contents change), an equation number, an edit after a stopped pass, and a preamble edit. The changed page shipped 16–30 ms after `run`; a fresh pass took 760–880 ms. A pass with no change ended in about 45 ms. The first pass is about 10% slower, mostly the checkpoints.
  - **App.** [tools/review/windows-resident.py](tools/review/windows-resident.py) makes 10 MCP edits spread over the paper, and a heading edit, once with `GOATEX_RESIDENT=0` and once as shipped. Edit to the first page loaded: median 496 → 160 ms (123–166 ms, but 636 ms for the first edit: that pass starts the engine that loads the newly built preamble format). Edit to "up to date": 705 → 508 ms. The pages are the same images both ways, the contents page after the heading edit included. A first version counted the format as a text input, so every edit found it "changed" and restarted the engine; this test caught it.
  - Of the 140 ms, about 40 ms is edit to save and 45–60 ms is save to the engine command. Both are as before, outside TeX. The rest is TeX from the checkpoint to the changed page, and loading the pages.
  - **Typing.** The typing script from the MCP session types on a private desktop into a public 2-page article and reads the pixels back. Median per key, installed app (`ce158aa`) → this build:
    - saved: 58 → 61 ms;
    - display list written: 251 → 97 ms;
    - on screen: 341 → 150 ms.

    The app's trace for one key (`GOATEX_TRACE`, which now also logs the engine's page lines and each paint):
    - edit to save: 22 ms, mostly the deliberate typing pause;
    - save to `run`: 11 ms;
    - `run` to page 1 shipped: 22 ms;
    - shipped to painted: 16 ms, including an 11–13 ms paint.

    That is about 75 ms from the edit to the new page on screen. The script's figure is higher because it captures with `PrintWindow`, which makes the app paint (12 ms) for every sample.
  - **Short papers.** With the engine resident, the preamble format hardly matters any more: the run resumes after the preamble either way. In `windows-preamble.py`, edit to "up to date" for aps was 209 ms without the format and 202 ms with it; for article, 223 and 226 ms. With checkpoints only after a page, whose first comes before the preamble, it was 721 and 287 ms for aps, and 544 and 232 ms for article. Both starters pass all three checks.
  - `windows-mcp.py` (8/8), `windows-open.py` (3/3) and `figures-windows.py` (3/3) pass.
- **Still to do.**
  - The checkpoint is up to 20 ms of TeX before the edit, a few pages. Pages from the checkpoint to the edit are typeset again, and each is compared by its manifest line.
  - Typing now spends about as long in the app as in TeX: the typing pause and save (22 ms), save to `run` (11 ms), and the paint (12 ms, the whole canvas).
  - Edits change the source positions of every later page, so those pages are loaded again even when they look the same.
  - The Linux engine has no resident mode. It could use `fork()` as `build/gtxserve.c` does.

## Packaged builds

Built archives are placed under `dist/`, and local test evidence is stored under `build/review`. Both archives were checked against the tested executables and bundled assets.

| Platform | Executable SHA-256 | Archive SHA-256 |
| --- | --- | --- |
| Windows x64 | `1810355bdba63d9204ae87a5d43daa3ea917a8b2805fc9e1e29f8b26702c1517` | `2eeeff52a613833e220262fa6c5cf23c7364f8578e42bc04e8ea7b79cbe6e32f` |
| Linux x86-64 | `2202ca819e779a233a843603dca0a1522f8f8cb7c5b7172c266ffb5eab6f17ae` | `f1691b71bfb569d96fac6b69d4ea32b64a49999a6f3ca7d06b00fdf3b75231f3` |
