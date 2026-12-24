# Native editor review

## Reproduce the headless checks

On Windows, `--suite flow` checks vertical movement through short lines, wide gaps and citations, rapid edits around formatting, and horizontal scrolling. It types a phrase in a narrow column and checks that every key produces a preview without changing pixels in the other column. Its timing runs from the input handler to completion of the local paint request. It excludes keyboard delivery and monitor refresh.

The `themes` suite checks light and dark paper, live theme changes and typing in Night mode. For the web preview, run `node tests/night_render.cjs` from the repository root with `@napi-rs/canvas` installed. The browser test `node tests/night_mode.cjs` needs Playwright and a local editor at `GOATEX_URL` (default `http://localhost:8000`).

Run the appropriate command from the repository root with Python 3 and Git on PATH. Use a fresh output directory to keep screenshots and test logs for each build.

~~~powershell
python tools/review/headless.py dist/windows-x64 --out build/review/windows
~~~

Windows creates private desktops without switching the visible desktop. The tests launch the real wxWidgets app with temporary preferences and disposable papers. They locate glyphs from native page output, send mouse and keyboard events to the actual controls, then compare saved LaTeX and re-rendered pages. Each suite runs in a separate process. The critic runner checks the executable hash between cases. The runner leaves the user's clipboard alone. The optional online test uses a public paper and can be run with `python tools/review/windows-import.py dist/windows-x64 --online`.

~~~sh
python3 tools/review/headless.py dist/linux-x86_64 --out build/review/linux
~~~

On Linux install Xvfb, xauth, xdotool and GTK 3. Extract the tarball into a native Linux filesystem. The runner creates a private X server for each GUI suite. The Linux tests exercise OS-level input and clipboard paste. The template check uses the supplied native preview, BibTeX and PDF binaries on both platforms.

Both commands write a binary hash and suite results to `summary.json` alongside individual logs. Append `--suite editing` to run one suite. On Windows use `--suite critic` for the independent authoring matrix, `--suite views` for the LaTeX/Document/Split views, folder tree, double-click jumps, page menu and figure capture, and `--suite comments` for the comment card against the web `comments.js`. To repeat a single sequence, run `python tools/review/critic-workflows.py dist/windows-x64 --case encoded-braced`. The web comparison target and the GUI tests check different layers. Run both after changing how a click or keystroke becomes an edit.

On Windows, `--suite caret` measures the caret against the rendered outlines of A–Z and a–z. It checks both sides of M and m, kerned pairs, arrow keys and the saved insertion point. The output includes before and after screenshots and `positions.json` with the error in pixels for each position.

Use `--suite undo` to check the source bytes and rendered pages after editing, undoing, redoing and undoing again. The Windows suite also walks a 12-edit history in both directions. To vary the randomized sequence, run `python tools/review/windows-undo.py dist/windows-x64 --seed 9281 --rounds 4`. Each four rounds exercise insertion, selection replacement, Backspace and Delete across 19 LaTeX contexts.

Use `--suite caret-fonts` for the longer sweep of printed characters beside M and m in Times, Helvetica, bold and typewriter text. It measures the painted caret after clicks and each arrow in both directions. The fixtures include T1 accents, punctuation and verbatim text. Use `--suite caret-navigation` for held keys, up/down movement, invisible formatting boundaries, ligatures and saved insertions on both sides of M in SIMFLUX.

Use `--suite zoom` to send full and fractional Ctrl+wheel messages to the Windows canvas. The test times forced paints, checks that the pointer stays anchored, and compares the pixels after zooming back to fit width. Run it on an idle machine for timing comparisons.

Use `--suite backspace` to check that deleted text stays gone while TeX catches up. The suite samples the rendered line during rapid deletion across spaces and a formula, checks selected words and wrapped lines, and repeats a burst with a fresh engine process for each pass.

Use `--suite changes` to check working-copy highlights and deletion marks on rendered Windows pages. The suite creates disposable Git repositories and exercises typing and undo in Times and Helvetica, staged edits, external changes, commits, selected revisions, ranges and the View menu.

### Journal templates and remote repositories

Use `--suite starters` to open each catalog entry in the native UI and check every displayed page. Use `--suite templates` to verify the underlying display lists, font files, bibliography and PDF export. Refresh the catalog from the web source with `node tools/review/sync-templates.cjs C:/dev/goatex/app/templates.js assets/templates` and copy the updated templates into both app directories.

For a real paper, run `python tools/review/windows-project.py dist/windows-x64 /path/to/paper --pages 13 --out build/review/paper`. The runner uses a disposable copy and starts GOATeX with only its working directory set. For other entry points, run `python tools/review/templates.py dist/windows-x64 --project /path/to/paper --entry main.tex --entry SI.tex`.

On Windows, `--suite remote` tests clone, commit, push, pull and error handling using an isolated local Git remote. Hosted credentials and network access are outside this suite.

### Agent connection (MCP)

Run `python tools/review/windows-mcp.py dist/windows-x64 --out build/review/mcp`. It starts the app on a private desktop with a disposable Git copy of the example paper and a local bare remote, and a temporary key file (`GOATEX_MCP_CONFIG`). Over HTTP it selects text, reads the selection, replaces it, waits for the page to change, presses Ctrl+Z and checks that text and page are restored. It types over a selection and checks that edits based on the older version are refused. It also covers the file, search, comment and Git tools, a TeX error in `build_status`, requests without the key or from a foreign Origin or Host, and `goatex-desktop --mcp` with the app running and closed. The page images go to the output folder.

Run `python tools/review/windows-open.py dist/windows-x64` to test opening files as Explorer does. It covers three cases:

- A `.tex` file opens its folder and shows the file.
- A second file of the same project is handed to the running window, and the second process exits.
- A chapter in a subfolder of a Git repository opens the repository in a new window.

The test reads each window's state through its MCP server.

Run `python tools/review/windows-preamble.py dist/windows-x64 [--starter aps]` to test the preamble format. The test runs a bundled starter twice: first with `GOATEX_PREAMBLE=0`, then as shipped. It times the same body edits from the MCP edit to "up to date", and checks three things:

- The edits' passes load the format.
- The page images match between the two runs.
- An edit to the preamble gets a full pass and a new format.

### Measure Windows preview latency

Run `python tools/review/windows-latency.py dist/windows-x64 --project /path/to/paper --out build/review/latency --frames 30 --keys 10` on an otherwise idle machine. This test uses a disposable copy of a manuscript project. It measures synchronous repaints, Page Down and Page Up with a forced repaint, and typing an X and deleting it in the title. The title check samples a region beyond the caret to confirm reflow and exact restoration. The capture itself costs time, reported separately. Compare the same viewport, OS and project, and retain each build's timings.json.

## Compare the web workspace

For the browser editing replay install Python Playwright, Chrome and fontTools. Run the following with the current web app checkout, the site checkout that contains `editor/glyphs.py`, and an unpacked desktop build.

~~~powershell
python tools/review/web-authoring.py C:/dev/goatex/app C:/dev/goatex-site dist/windows-x64
~~~

The replay starts each gesture with an unchanged two-file paper. It renders the initial page with the native engine and supplies the resulting display list and source positions to the web editor in headless Chrome. Requests are intercepted locally. The 16 cases check selection and edited source in the web UI. This fixture does not simulate subsequent server typesetting. Formulas and citations are opened by clicking the rendered element and pressing Enter.

Compare the same project in the hosted editor's source and in a built Windows app. Run the commands from the desktop repository root. The review uses local data and does not sign in, fetch from a remote, or change a user's project.

## Capture

Use Python with fontTools, Node with Playwright, a Playwright Chromium installation or an installed Chrome executable, and the hosted site checkout containing `goatex/app/index.html` and `editor/glyphs.py`. The two JavaScript dependencies run only in the reference harness. Set `CHROME_PATH` when using a system Chrome. Set `NODE_PATH` if Playwright lives outside the repository's normal Node search path.

```powershell
python tools/review-fixture.py build/review/paper
python tools/review/web-fixture.py C:/dev/goatex-site build/review/paper dist/windows-x64
node tools/review/web.cjs C:/dev/goatex-site
python tools/review-windows.py dist/windows-x64 build/review
```

The first command creates a new fixture. On a subsequent pass, reuse that directory. The web harness serves the original UI and its renderer in isolated headless Chrome. It adapts the fixture's real source, history, native display lists, font outlines, and metrics to the hosted editor's read APIs. Remote account and network Git operations are outside these tests.

## Compare

Open the paired `web-*.png` and `windows-*.png` captures in `build/review`. Use matching client dimensions. The reference Split view at 1440 × 900 has a 230 px files pane, 470 px source, 470 px preview, and a 270 px Git pane. Compare UI spacing, selected states, colors and readable text as well as positions. Native title bars and platform text rasterization can differ.

Exercise these behaviors against the reference before approving a viewport match:

- Open a main document. Check Documents and Files grouping and selection, numbered and highlighted source, first typeset page and visible start of page two, real changed paths, and real commit metadata.
- Click the included TeX source. Its text opens beside the current main document. Select the bibliography to enter text-only mode. Return to the main document and switch between Document and Split. Check Git show/hide and the adjustable source/preview divider.
- Edit from the source and from a mapped word on the page. Verify the correct file, corresponding source text, reflow, and save behavior.
- Click a commit. Verify the selected row, comparison banner and actual change marks on the current document. Shift-click a second commit to select a range. Clear the comparison. Confirm all of these keep the working files and checked-out commit intact.
- Check empty history and a plain folder separately. Refresh the captures and rerun the failing interaction after each change. Record what the critic actually observed and any untested scope.

## Hands-on Windows editing

Run this suite after the layout check. It launches disposable Windows projects on a private desktop, clicks the actual typeset text, and routes the keystrokes to the focused control. The desktop intentionally uses a single ribbon and a native window icon. Use the web editor to compare editing behavior.

```powershell
python tools/review/windows-editing.py build/win --out build/review
```

To repeat a failing scenario, add `--case selection`, `--case git-refresh-typing` or `--case reader-lock-autosave`. The latter holds an ordinary Windows read handle across autosave and verifies that the edit reaches disk and the native page after the reader closes, without a second keystroke. Successful runs write screenshots of the included-file edit, formula editor, new inline equation, citation, logo and composed list and table.

The harness sends Windows mouse events and asks the GUI thread which control owns keyboard focus before every key. It queues virtual key-down and key-up messages and sets Shift, Ctrl and Alt on the private input queue for the duration of each keystroke. Windows translates the keys into characters. The pass criteria use the saved files and the native engine's resulting glyph stream.

The web reference for element navigation and inline source editing is the GOATeX checkout's `tests/element_workflows.cjs`. Its `tests/math_workflows.cjs` and `tests/latex_authoring.cjs` cover math and authoring respectively. Check the web session's passing cases before extending the Windows comparison.

## Headless edit conformance

Compile the small native transaction driver against the same source files used by the desktop app. The following commands run from the repository root in PowerShell with the existing WSL compiler. On Linux, use `g++` directly and supply the resulting executable to Node.

```powershell
New-Item -ItemType Directory -Force build/review
wsl -d Ubuntu -- x86_64-w64-mingw32-g++ -std=c++17 -O1 -static -Isrc tools/review/edit-driver.cpp src/edit.cpp src/elements.cpp -o build/review/edit-driver.exe
node tools/review/edit-conformance.cjs C:/dev/goatex/app/preview.js build/review/edit-driver.exe --sweep
```

The runner loads the complete web `preview.js` into Node and supplies in-memory source, caret and clipboard storage. It exercises typing, automatic lists, command insertion, Enter, Shift+Enter, Backspace, Delete, replacing a selection, copying, cutting and pasting. Both implementations retain each edit and clipboard value for the next key in that scenario. The comparison covers exact source, caret byte offsets and copied text, including UTF-16 to UTF-8 conversion and CRLF documents. `--sweep` adds per-character operations, cross-construct selections, cuts, copy/paste sequences, and every entry in the web command catalog in text and math. The JSON report in `build/review/edit-conformance.json` records the reference and native driver hashes and every divergence, including the input and both complete results. Pass `--oracle` as the second argument to produce web expectations without a compiled driver. This test runs without a browser or desktop window.
