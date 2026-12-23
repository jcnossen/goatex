"""Exercise the native page with mouse clicks and keys routed to the actual focused window."""
import argparse
from contextlib import contextmanager
import os
from pathlib import Path
import subprocess
import tempfile
import time

from windows_gui import C, W, Process, Startup, click, dimensions, grab, k, u, until, windows


class GuiThreadInfo(C.Structure):
    _fields_ = [
        ("size", W.DWORD), ("flags", W.DWORD), ("active", W.HWND), ("focus", W.HWND),
        ("capture", W.HWND), ("menu", W.HWND), ("move", W.HWND), ("caret", W.HWND),
        ("caretBounds", W.RECT),
    ]


def focus(tid):
    info = GuiThreadInfo()
    info.size = C.sizeof(info)
    if not u.GetGUIThreadInfo(tid, C.byref(info)) or not info.focus:
        raise AssertionError("The application's GUI thread has no keyboard focus")
    return info.focus


def caption(h):
    buf = C.create_unicode_buffer(4096)
    u.SendMessageW(h, 0x000D, len(buf), C.addressof(buf))
    return buf.value


def drain_keys(tid):
    # PostMessage supplies keys on the posted-message queue. TranslateMessage
    # posts WM_CHAR back to its tail. A fixed sleep lets later punctuation or
    # Enter overtake a pending character when typesetting occupies the thread.
    # Two queue markers let both the key and its translated character finish.
    marker = queue_markers[tid]
    original = u.SendMessageW(marker, 0x00D5, 0, 0)  # EM_GETLIMITTEXT
    for limit in (original - 1, original):
        assert u.PostMessageW(marker, 0x00C5, limit, 0)  # EM_SETLIMITTEXT
        deadline = time.monotonic() + 5
        while u.SendMessageW(marker, 0x00D5, 0, 0) != limit:
            if time.monotonic() >= deadline:
                raise AssertionError(f"Windows did not dispatch the input queue marker (limit {limit})")
            time.sleep(.002)


queue_markers = {}
SHIFT, CONTROL, ALT = 1, 2, 4
u.GetThreadDesktop.restype = W.HANDLE
u.GetKeyboardLayout.restype = W.HANDLE
u.VkKeyScanExW.argtypes = [W.WCHAR, W.HANDLE]
u.VkKeyScanExW.restype = C.c_short


@contextmanager
def keyboard_state(tid, modifiers):
    # AttachThreadInput shares the state used by wx and TranslateMessage.
    # Both threads must be on the private desktop. Never switch the desktop,
    # set the global keyboard state or route keys through the foreground.
    current = k.GetCurrentThreadId()
    assert u.GetThreadDesktop(current) == desktop
    assert u.AttachThreadInput(current, tid, True), C.WinError()
    try:
        state = (C.c_ubyte * 256)()
        for mask, generic, left in [(SHIFT, 16, 160), (CONTROL, 17, 162), (ALT, 18, 164)]:
            if modifiers & mask:
                state[generic] = state[left] = 128
        assert u.SetKeyboardState(state), C.WinError()
        yield
    finally:
        # Detaching resets the shared input state.
        assert u.AttachThreadInput(current, tid, False), C.WinError()


def key(tid, vk, modifiers=0):
    scan = u.MapVirtualKeyW(vk, 0)
    extended = 1 << 24 if vk in (35, 36, 37, 38, 39, 40, 46) else 0
    flags = 1 | (scan << 16) | extended
    with keyboard_state(tid, modifiers):
        h = focus(tid)
        assert u.PostMessageW(h, 0x0100, vk, flags)
        assert u.PostMessageW(h, 0x0101, vk, flags | (3 << 30))
        drain_keys(tid)
    time.sleep(.035)


def type_text(tid, value):
    layout = u.GetKeyboardLayout(tid)
    for ch in value:
        vk = u.VkKeyScanExW(ch, layout)
        assert vk != -1, f"No physical key combination on this keyboard for {ch!r}"
        key(tid, vk & 255, vk >> 8)


def document(content, preamble=""):
    return ("\\documentclass{article}\n" + preamble + "\\title{Field notes}\n\\author{Kara Mason}\n\\date{}\n"
            "\\begin{document}\n\\maketitle\n" + content +
            "\n\\newpage\nSecond page stays stable.\n\\end{document}\n")


BODY = ("\\section{Golden coast}\nThe quiet meadow opens.\\par\n"
        "A \\textbf{bold raven} lands by the brook.\\par\n"
        "\\begin{enumerate}\n\\item Marsh birds sing.\n\\end{enumerate}\n\\input{notes}\n")
NOTES = "River stones shine in autumn.\n"


@contextmanager
def temporary_folder():
    temp = tempfile.TemporaryDirectory(prefix="goatex-gui-edit-")
    try:
        yield temp.name
    finally:
        for attempt in range(40):
            try:
                temp.cleanup()
                break
            except PermissionError:
                # The last engine/Git child can still be releasing file handles.
                if attempt == 39:
                    raise
                time.sleep(.1)


@contextmanager
def opened(content=BODY, preamble="", git_project=False, extra_files=None, from_cwd=False, preferences="",
           working_files=None):
    # Both the engine mirror and autosaved sources die with this directory.
    with temporary_folder() as work:
        folder = Path(work) / "paper"
        folder.mkdir()
        if preferences:
            (Path(work) / "review.ini").write_text(preferences, encoding="utf8")
        (folder / "main.tex").write_bytes(document(content, preamble).encode())
        (folder / "notes.tex").write_bytes(NOTES.encode())
        for path, text in (extra_files or {}).items():
            (folder / path).parent.mkdir(parents=True, exist_ok=True)
            (folder / path).write_bytes(text if isinstance(text, bytes) else text.encode())
        if git_project:
            for args in (["init", "-q"], ["add", "."], ["commit", "-qm", "Start observing"]):
                subprocess.run(["git", "-c", "user.name=Review", "-c", "user.email=review@example.invalid",
                                "-C", str(folder), *args], check=True, capture_output=True)
        for path, text in (working_files or {}).items():
            (folder / path).write_bytes(text.encode())
        saved = {v: os.environ.get(v) for v in ("TEMP", "TMP", "GOATEX_REVIEW")}
        os.environ.update(TEMP=work, TMP=work, GOATEX_REVIEW="1")
        si = Startup()
        si.cb = C.sizeof(si)
        si.desktop = desktop_name
        proc = Process()
        args = [str(exe)] if from_cwd else [str(exe), str(folder)]
        command = C.create_unicode_buffer(subprocess.list2cmdline(args))
        try:
            assert k.CreateProcessW(str(exe), command, None, None, False, 0, None, str(folder) if from_cwd else None,
                                    C.byref(si), C.byref(proc))
            frame = until(lambda: next((h for h, _, t in windows(desk=desktop)
                                        if "GOATeX" in t and u.IsWindowVisible(h)
                                        and dimensions(h)[2] >= 600 and dimensions(h)[3] >= 400), None))
            assert u.GetWindowThreadProcessId(frame, None) == proc.tid
            # Activate inside this private desktop. Do not assign focus to a child.
            u.SetForegroundWindow(frame)
            def rendered():
                dialogs = [h for h, cls, title in windows(desk=desktop)
                           if cls == "#32770" and u.IsWindowVisible(h)
                           and ("Error" in title or "Debug Alert" in title)]
                if dialogs:
                    raise AssertionError("Startup dialog: " + repr([t for h in dialogs for _, _, t in windows(parent=h) if t]))
                try:
                    for log in Path(work).glob("goatex-*/state/main.log"):
                        error = next((s for s in log.read_text(errors="replace").splitlines() if s.startswith("!")), "")
                        if error:
                            raise AssertionError("Fixture compile: " + error)
                    # A first TeX pass can publish a manifest before the reply
                    # to citations is resolved. Only the GUI knows when it has
                    # installed the final pages and enabled page hit testing.
                    if not any(t == "2 pages" for _, _, t in windows(parent=frame)):
                        return None
                    return next((p for p in Path(work).glob("goatex-*/state/pages")
                                 if len(p.read_text().splitlines()) == 2), None)
                except OSError:
                    return None
            try:
                state = until(rendered)
            except Exception:
                logs = [(p.name, p.read_text(errors="replace")[-350:]) for p in Path(work).glob("goatex-*/state/*.log")]
                print("Engine logs:", logs, "Windows:", [(c, t) for _, c, t in windows(desk=desktop) if t], flush=True)
                grab(frame, output / f"windows-editing-{case}-startup.png")
                raise
            bounds = W.RECT()
            u.GetWindowRect(frame, C.byref(bounds))
            _, _, width, height = dimensions(frame)
            u.SetWindowPos(frame, None, 12, 12, 1440 + bounds.right - bounds.left - width,
                           900 + bounds.bottom - bounds.top - height, 0)
            until(lambda: dimensions(frame)[2:] == (1440, 900))
            # The pointer fixtures are calibrated for the split workspace.
            click(next(h for h, _, t in windows(parent=frame) if t == "Split"))
            time.sleep(.35)
            try:
                yield Editor(frame, proc.tid, folder, state)
            except Exception:
                grab(frame, output / f"windows-editing-{case}-failed.png")
                raise
        finally:
            if proc.process:
                k.TerminateProcess(proc.process, 0)
                k.WaitForSingleObject(W.HANDLE(proc.process), 5000)
                k.CloseHandle(proc.thread)
                k.CloseHandle(proc.process)
            for name, value in saved.items():
                if value is None:
                    os.environ.pop(name, None)
                else:
                    os.environ[name] = value


class Editor:
    def __init__(self, frame, tid, folder, state):
        self.frame, self.tid, self.folder, self.state = frame, tid, folder, state
        # Pick the last/deepest pane sharing the right half of the splitter.
        children = windows(parent=frame)
        # The disposable native edit has ample room for each test document.
        # Changing and restoring its character limit preserves its contents.
        queue_markers[tid] = next(h for h, cls, _ in children if cls.lower() == "edit")
        split = next(h for h, _, t in children if t == "splitter")
        sx, _, sw, sh = dimensions(split)
        self.canvas = next(h for h, _, t in reversed(windows(parent=split))
                           if t == "panel" and dimensions(h)[0] > sx + sw * .4
                           and dimensions(h)[3] >= sh - 8)

    def pages(self):
        def snapshot():
            try:
                pages = [s.split()[0] for s in self.state.read_text().splitlines() if s.strip()]
                return pages if len(pages) == 2 else None
            except OSError:
                return None
        return until(snapshot)

    def glyphs(self):
        # Use the actual displayed character stream and baselines as the click
        # oracle. The source offsets being tested never choose the click target.
        lines = (self.state.parent / "dl" / (self.pages()[0] + ".gdl")).read_text().splitlines()
        width = int(lines[0].split()[1])
        scale = (dimensions(self.canvas)[2] - 44) / width
        glyphs = []
        sizes = {}
        font = 0
        for line in lines[1:]:
            v = line.split()
            if not v:
                continue
            if v[0] == "F":
                sizes[int(v[1])] = int(v[2])
            elif v[0] == "f":
                font = int(v[1])
            # A virtual character (t) is painted by one or more C records.
            # Counting both makes every letter of Times appear twice.
            elif v[0] in ("c", "t"):
                slot = 2 if v[0] == "t" else 1
                size = sizes[int(v[1]) if slot == 2 else font] * scale
                ch, x, y = map(int, v[slot:slot + 3])
                glyphs.append((chr(ch), round(22 + x * scale + size * .12),
                               round(20 + y * scale - size * .32)))
        return glyphs

    def click_text(self, needle, index=0, twice=False):
        glyphs = self.glyphs()
        text = "".join(g[0] for g in glyphs)
        start = text.index(needle)
        _, x, y = glyphs[start + index]
        if twice:
            # Windows hit-tests the second physical click again. Explicitly
            # targeting the canvas twice concealed an input overlay at the pointer.
            click(self.canvas, x, y)
            point = W.POINT(x, y)
            u.ChildWindowFromPointEx.argtypes = [W.HWND, W.POINT, W.UINT]
            u.ChildWindowFromPointEx.restype = W.HWND
            hit = u.ChildWindowFromPointEx(self.canvas, point, 1 | 2 | 4)
            assert hit == self.canvas, "A child window intercepts the second click on the word"
            packed = y << 16 | x
            u.SendMessageW(hit, 0x203, 1, packed)
            u.SendMessageW(hit, 0x202, 0, packed)
            time.sleep(.13)
        else:
            click(self.canvas, x, y)

    def click_command(self):
        glyphs = self.glyphs()
        text = "".join(g[0] for g in glyphs)
        first = text.index("Before.") + len("Before.")
        last = text.index("After.", first)
        assert last > first, text
        _, x, y = glyphs[(first + last - 1) // 2]
        click(self.canvas, x, y)

    def saved(self, target, expected, before, ink):
        def verify():
            # Inspect the source only after the new page exists. Opening the
            # source during an atomic Windows replace could deny delete sharing.
            return (self.pages()[0] != before[0] and ink in "".join(g[0] for g in self.glyphs())
                    and target.read_bytes() == expected.encode())
        end = time.monotonic() + 6
        while time.monotonic() < end:
            try:
                if verify():
                    break
            except (OSError, IndexError):
                # The engine is replacing its manifest or flushing the new page.
                pass
            time.sleep(.05)
        else:
            actual = target.read_text()
            lines = [s for s in actual.splitlines() if s not in expected.splitlines()]
            raise AssertionError(f"Saved source or rendered ink differs. Unexpected lines {lines!r}, "
                                 f"rendered first page changed={self.pages()[0] != before[0]}")
        assert self.pages()[1] == before[1], "An unrelated page's display list changed"
        # Allow the GUI event loop to paint the completed native engine result
        # before capturing the final page or clicking another newly rendered word.
        time.sleep(.25)


def insert_word(printed, word, relative_file, body=BODY):
    with opened(body) as editor:
        path = editor.folder / relative_file
        source = path.read_text()
        before = editor.pages()
        editor.click_text(printed)
        type_text(editor.tid, "silver ")
        editor.saved(path, source.replace(word, "silver " + word, 1), before, "silver")
        if relative_file == "notes.tex":
            grab(editor.frame, output / "windows-editing-included-word.png")


def revise_word():
    with opened() as editor:
        path = editor.folder / "notes.tex"
        source = path.read_text()
        before = editor.pages()
        editor.click_text("stones", twice=True)
        type_text(editor.tid, "reeds")
        editor.saved(path, source.replace("stones", "reeds"), before, "reeds")
        before = editor.pages()
        # Check each operation separately so an ignored key cannot be hidden
        # by a later insertion or by the time at which reflow completes.
        key(editor.tid, 37)
        key(editor.tid, 46)
        editor.saved(path, source.replace("stones", "reed"), before, "reed")
        before = editor.pages()
        key(editor.tid, 8)
        editor.saved(path, source.replace("stones", "ree"), before, "ree")
        before = editor.pages()
        type_text(editor.tid, "d")
        editor.saved(path, source.replace("stones", "reed"), before, "reed")
        # With another space immediately to the right of the caret, the web
        # editor encodes a separately typed space as a nonbreaking TeX space.
        before = editor.pages()
        editor.click_text("reed", twice=True)
        type_text(editor.tid, "four calibration")
        editor.saved(path, source.replace("stones", "four~calibration"), before, "fourcalibration")


def reverse_selection():
    with opened("The table reads Nine.") as editor:
        path = editor.folder / "main.tex"
        original = path.read_text()
        before = editor.pages()
        glyphs = editor.glyphs()
        word = "".join(g[0] for g in glyphs).index("Nine.")
        # Drag from before the period back to the second n. Typing must
        # replace both selected letters, keeping the period and the prefix.
        _, end_x, end_y = glyphs[word + 4]
        _, start_x, start_y = glyphs[word + 2]
        u.SendMessageW(editor.canvas, 0x201, 1, end_y << 16 | end_x)
        u.SendMessageW(editor.canvas, 0x200, 1, start_y << 16 | start_x)
        u.SendMessageW(editor.canvas, 0x202, 0, start_y << 16 | start_x)
        type_text(editor.tid, "fty")
        editor.saved(path, original.replace("Nine.", "Nifty."), before, "Nifty")


def command_editor(command, inner=None, preamble=""):
    body = "Before.\n\n" + command + "\n\nAfter.\n"
    if "cite" in command:
        body += r"\begin{thebibliography}{9}\bibitem{ref} A book.\bibitem{second} Another book.\end{thebibliography}"
    with opened(body, preamble) as editor:
        path = editor.folder / "main.tex"
        source = path.read_text()
        before = editor.pages()
        # A click on the formula (or command) opens its LaTeX box under it, focused.
        editor.click_command()
        inner = inner or command.strip("$")
        until(lambda: caption(focus(editor.tid)) == inner)
        if inner == r"\sim":
            def rendered_symbol():
                ink = "".join(g[0] for g in editor.glyphs())
                return ink.split("Before.", 1)[1].split("After.", 1)[0]
            old_symbol = rendered_symbol()
            grab(editor.frame, output / "windows-editing-formula-open.png")
            key(editor.tid, 36)
            for _ in inner:
                key(editor.tid, 46)
            type_text(editor.tid, r"\approx")
            key(editor.tid, 13)
            editor.saved(path, source.replace(command, r"$\approx$"), before, "Before.")
            actual_symbol = rendered_symbol()
            assert len(actual_symbol) == 1 and actual_symbol != old_symbol, "The old math symbol stayed on the page"
            grab(editor.frame, output / "windows-editing-formula-saved.png")
        elif inner in (r"\alpha", r"\frac{a}{b}", "x+y", "a&=b"):
            key(editor.tid, 35)
            type_text(editor.tid, "7")
            key(editor.tid, 13)
            editor.saved(path, source.replace(inner, inner + "7"), before, "7")
        elif inner in (r"\cite{ref}", r"\LaTeX"):
            replacement, expected_ink = ((r"\cite{second}", "[2]") if inner.startswith(r"\cite")
                                         else (r"\TeX", "TEX"))
            key(editor.tid, 36)
            for _ in inner:
                key(editor.tid, 46)
            type_text(editor.tid, replacement)
            until(lambda: caption(focus(editor.tid)) == replacement)
            key(editor.tid, 13)
            editor.saved(path, source.replace(inner, replacement), before, "Before." + expected_ink + "After.")
            grab(editor.frame, output / f"windows-editing-{case}-saved.png")


def source_authoring():
    body = "Here is the existing paragraph."
    inserted = r"\begin{itemize}\item A \textbf{new} table.\end{itemize}" + "\n" + r"\begin{tabular}{lr}Marsh & Birds\\ North & Four\end{tabular}" + "\n"
    with opened(body) as editor:
        source = document(body)
        handle = next(h for h, _, title in windows(parent=editor.frame) if title == "stcwindow")
        # Select the actual visible source line, then Home. This is deliberately
        # independent of the page's click-to-source mapping.
        click(handle, 72, source[:source.index(body)].count("\n") * 21 + 10)
        assert focus(editor.tid) == handle, "Source click failed to give keyboard focus to the editor"
        key(editor.tid, 36)
        before = editor.pages()
        for line in inserted.splitlines():
            type_text(editor.tid, line)
            key(editor.tid, 13)
        editor.saved(editor.folder / "main.tex", source.replace(body, inserted + body), before, "MarshBirds")
        grab(editor.frame, output / "windows-editing-composed-structure.png")


def new_inline():
    body = "Here are the readings."
    with opened(body) as editor:
        before = editor.pages()
        editor.click_text("readings")
        # A synchronous WM_GETTEXT can overtake already posted key messages.
        # Queue the full input at typing speed, then assert the persisted result.
        type_text(editor.tid, "$x+7$ near ")
        expected = document(body.replace("readings", r"\(x+7\) near readings"))
        editor.saved(editor.folder / "main.tex", expected, before, "x+7nearreadings")
        grab(editor.frame, output / "windows-editing-composed-formula.png")


def command_picker():
    body = "Here are the readings."
    with opened(body) as editor:
        before = editor.pages()
        editor.click_text("readings")
        type_text(editor.tid, r"\alpha")
        until(lambda: caption(focus(editor.tid)) == r"\alpha")
        key(editor.tid, 13)
        type_text(editor.tid, " near ")
        expected = document(body.replace("readings", r"$\alpha$ near readings"))
        editor.saved(editor.folder / "main.tex", expected, before, "nearreadings")


def split_list_item():
    body = r"\begin{itemize}\item Before sunrise.\end{itemize}"
    with opened(body) as editor:
        before = editor.pages()
        editor.click_text("sunrise")
        key(editor.tid, 13)
        type_text(editor.tid, "after ")
        expected = body.replace(" sunrise", "\n" + r"\item after sunrise")
        editor.saved(editor.folder / "main.tex", document(expected), before, "aftersunrise")


def typing_during_git_refresh():
    body = "Later the skies clear."
    with opened(body, git_project=True) as editor:
        before = editor.pages()
        editor.click_text("skies")
        # A pause triggers autosave and the delayed Git status refresh. Continue
        # typing at normal speed while the Changes pane reads the worktree.
        type_text(editor.tid, "silver")
        time.sleep(.43)
        type_text(editor.tid, " clouds cross and the ")
        expected = body.replace("skies", "silver clouds cross and the skies")
        editor.saved(editor.folder / "main.tex", document(expected), before, "silvercloudscrossandtheskies")


def typing_with_open_reader():
    with opened() as editor:
        path = editor.folder / "notes.tex"
        source = path.read_text()
        before = editor.pages()
        editor.click_text("stones")
        # A Windows reader may permit concurrent reads and writes while denying
        # delete sharing. This deliberately blocks atomic rename during autosave.
        k.CreateFileW.argtypes = [W.LPCWSTR, W.DWORD, W.DWORD, W.LPVOID,
                                  W.DWORD, W.DWORD, W.HANDLE]
        k.CreateFileW.restype = W.HANDLE
        reader = k.CreateFileW(str(path), 0x80000000, 1 | 2, None, 3, 0x80, None)
        assert reader != W.HANDLE(-1).value, "Failed to acquire test read handle"
        try:
            type_text(editor.tid, "silver ")
            time.sleep(.65)
            assert path.read_text() == source, "The edit replaced a file that denied delete sharing"
        finally:
            k.CloseHandle(reader)
        editor.saved(path, source.replace("stones", "silver stones"), before, "silverstones")
        assert not any(cls == "#32770" and u.IsWindowVisible(h)
                       for h, cls, _ in windows(desk=desktop)), "A modal save error stayed on screen"


def arrows(direction):
    # Match the current element_workflows.cjs and atomic_arrows.cjs. The first
    # arrow selects the entire object. A second press collapses to its exterior.
    body = "Before.\n\n$\\sim$\n\nAfter.\n"
    main = document(body)
    a = main.index(r"$\sim$")
    b = a + len(r"$\sim$")
    after = main.index("After.")
    before_end = main.index("Before.") + len("Before.")
    if direction == "right":
        start, idx = "Before.", 6
        trials = [([39], before_end, before_end), ([39, 39], a, b),
                  ([39] * 3, b, b), ([39] * 4, after, after)]
    elif direction == "left":
        start, idx = "After.", 1
        trials = [([37], after, after), ([37, 37], a, b),
                  ([37] * 3, a, a), ([37] * 4, before_end, before_end)]
    else:
        start, idx = "Before.", 0
        trials = [([40], a, b), ([40, 40], after, after), ([40, 40, 38], a, b)]
    for sequence, first, last in trials:
        with opened(body) as editor:
            path = editor.folder / "main.tex"
            before = editor.pages()
            editor.click_text(start, idx)
            for vk in sequence:
                key(editor.tid, vk)
            type_text(editor.tid, "7")
            try:
                editor.saved(path, main[:first] + "7" + main[last:], before, "7")
            except AssertionError as error:
                actual = path.read_text().find("7")
                raise AssertionError(f"{direction} {len(sequence)} presses: expected range {first}..{last}, "
                                     f"saved offset {actual}. {error}") from error


cases = {
    "title": lambda: insert_word("Fieldnotes", "Field notes", "main.tex"),
    "author": lambda: insert_word("KaraMason", "Kara Mason", "main.tex"),
    "heading": lambda: insert_word("Goldencoast", "Golden coast", "main.tex"),
    "body": lambda: insert_word("meadow", "meadow", "main.tex"),
    "bold": lambda: insert_word("boldraven", "bold raven", "main.tex"),
    "list": lambda: insert_word("Marshbirds", "Marsh birds", "main.tex"),
    "bullet": lambda: insert_word("Marshbirds", "Marsh birds", "main.tex",
                                  r"\begin{itemize}\item Marsh birds sing.\end{itemize}"),
    "table-cell": lambda: insert_word("Sparrows", "Sparrows", "main.tex",
                                      r"\begin{tabular}{lr}Marsh & Sparrows\\ North & Four\end{tabular}"),
    "include": lambda: insert_word("stones", "stones", "notes.tex"),
    "selection": revise_word,
    "reverse-selection": reverse_selection,
    "math": lambda: command_editor(r"$\sim$"),
    "alpha": lambda: command_editor(r"$\alpha$"),
    "fraction": lambda: command_editor(r"$\frac{a}{b}$"),
    "display": lambda: command_editor(r"\[x+y\]", "x+y"),
    "align": lambda: command_editor(r"\begin{align}a&=b\end{align}", "a&=b", "\\usepackage{amsmath}\n"),
    "create-structure": source_authoring,
    "create-inline": new_inline,
    "command-picker": command_picker,
    "split-list-item": split_list_item,
    "git-refresh-typing": typing_during_git_refresh,
    "reader-lock-autosave": typing_with_open_reader,
    "citation": lambda: command_editor(r"\cite{ref}"),
    "macro": lambda: command_editor(r"\LaTeX"),
    "arrows-right": lambda: arrows("right"),
    "arrows-left": lambda: arrows("left"),
    "arrows-vertical": lambda: arrows("vertical"),
}


def initialize(bin_dir, out):
    global exe, output, desktop_name, desktop
    exe = (Path(bin_dir) / "goatex-desktop.exe").resolve()
    output = Path(out).resolve()
    output.mkdir(parents=True, exist_ok=True)
    desktop_name = "GoatexEditCritic" + str(os.getpid())
    desktop = u.CreateDesktopW(desktop_name, None, None, 0, 0x1FF, None)
    assert desktop and u.SetThreadDesktop(desktop)


def main():
    global case
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, default=Path("build/review"))
    parser.add_argument("--case", choices=cases, action="append")
    args = parser.parse_args()
    initialize(args.bin, args.out)
    failed = []
    selected = args.case or list(cases)
    for case in selected:
        try:
            cases[case]()
            print(f"PASS {case}", flush=True)
        except Exception as error:
            failed.append(case)
            print(f"FAIL {case}: {error}", flush=True)
    print(f"{len(selected) - len(failed)}/{len(selected)} scenarios passed", flush=True)
    return int(bool(failed))


if __name__ == "__main__":
    raise SystemExit(main())
