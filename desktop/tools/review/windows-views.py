"""The LaTeX, Document and Split views, the files tree, double-click jumps between page and source,
the page menu and figure capture, through real input on a private Windows desktop.

Web references: 8005187 (views, tree), d476b31/6f806d8/5d46c50 (double-click), 55fbeaf (menu),
1b9a3ac (figure crop). Each case starts the real app on a disposable two-page paper.
"""
import argparse
import ctypes as C
from ctypes import wintypes as W
import importlib
from pathlib import Path
import struct
import time
import traceback
import zlib

from windows_gui import click, dimensions, grab, u, until, windows

gui = importlib.import_module("windows-editing")

FIGURE = r"""\input{sections/intro}
\begin{figure}[h]
\centering
\includegraphics[width=.3\linewidth]{figures/plot}
\caption{A gradient plot.}
\end{figure}
"""
BODY = gui.BODY + FIGURE
PREAMBLE = "\\usepackage{graphicx}\n"


def gradient(w, h):
    raw = b"".join(b"\0" + b"".join(bytes((x * 255 // w, 120, 255 - y * 255 // h)) for x in range(w))
                   for y in range(h))
    def chunk(name, v):
        return struct.pack(">I", len(v)) + name + v + struct.pack(">I", zlib.crc32(name + v))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


FILES = {"sections/intro.tex": "Intro text lives here.\n", "figures/plot.png": gradient(120, 80)}


def opened(**options):
    return gui.opened(BODY, preamble=PREAMBLE, extra_files=FILES, **options)


def read_png(path):
    data = Path(path).read_bytes()
    w, h = struct.unpack(">II", data[16:24])
    chunks, p = b"", 8
    while p < len(data):
        n = int.from_bytes(data[p:p + 4], "big")
        if data[p + 4:p + 8] == b"IDAT":
            chunks += data[p + 8:p + 8 + n]
        p += 12 + n
    raw = zlib.decompress(chunks)
    channels = {2: 3, 6: 4}[data[25]]
    stride = w * channels
    rows, previous = [], bytearray(stride)
    for y in range(h):
        kind, line = raw[y * (stride + 1)], bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        for i in range(stride):
            a = line[i - channels] if i >= channels else 0
            b, c = previous[i], previous[i - channels] if i >= channels else 0
            if kind == 1: line[i] = (line[i] + a) & 255
            elif kind == 2: line[i] = (line[i] + b) & 255
            elif kind == 3: line[i] = (line[i] + (a + b) // 2) & 255
            elif kind == 4:
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                line[i] = (line[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        rows.append(line)
        previous = line
    def pixel(x, y):
        at = x * channels
        return tuple(rows[y][at:at + 3])
    return w, h, pixel


def named(ed, title):
    return next((h for h, _, t in windows(parent=ed.frame) if t == title and u.IsWindowVisible(h)), None)


def view(ed, name):
    click(until(lambda: named(ed, name)))
    time.sleep(.4)


def source_window(ed):
    return next(h for h, _, t in windows(parent=ed.frame) if t == "stcwindow")


def shown(h):
    return bool(u.IsWindowVisible(h))


def wait_text(path, predicate, what):
    end = time.monotonic() + 8
    while time.monotonic() < end:
        try:
            text = path.read_text(encoding="utf8")
            if predicate(text):
                return text
        except OSError:
            pass
        time.sleep(.05)
    raise AssertionError(f"{what}: {path.name} reads {path.read_text(encoding='utf8')!r}")


def source_line_box(ed, line):
    """The ink of a source line: its left and right edges and its middle, in editor pixels."""
    stc = source_window(ed)
    path = gui.output / f"{gui.case}-source.png"
    grab(ed.frame, path)
    w, h, pixel = read_png(path)
    fx, fy, _, _ = dimensions(ed.frame)
    sx, sy, sw, sh = dimensions(stc)
    # The line numbers in the margin are apart from each other, unlike braces in the text.
    bands, top = [], None
    for y in range(sy - fy, sy - fy + sh):
        digits = any(sum(pixel(x, y)) < 520 for x in range(sx - fx + 2, sx - fx + 30))
        if digits and top is None:
            top = y
        elif not digits and top is not None:
            bands.append((top, y))
            top = None
    top, bottom = bands[line]
    ink = [x for y in range(top, bottom) for x in range(sx - fx + 36, sx - fx + sw - 20) if sum(pixel(x, y)) < 330]
    return stc, min(ink) - (sx - fx), max(ink) - (sx - fx), (top + bottom) // 2 - (sy - fy)


def source_word(ed, line, text, word):
    stc, left, right, y = source_line_box(ed, line)
    width = (right - left) / (len(text) - .5)
    x = round(left + (text.index(word) + len(word) / 2) * width)
    return stc, x, y


def double_click_source(ed, line, text, word):
    stc, x, y = source_word(ed, line, text, word)
    click(stc, x, y, twice=True)


def views():
    with opened(git_project=True) as ed:
        canvas, stc = ed.canvas, source_window(ed)
        assert shown(canvas) and shown(stc), "Split shows the source and the pages"
        grab(ed.frame, gui.output / "views-split.png")
        view(ed, "LaTeX")
        assert shown(stc) and not shown(canvas), "LaTeX shows the source alone"
        grab(ed.frame, gui.output / "views-latex.png")
        view(ed, "Document")
        assert shown(canvas) and not shown(stc), "Document shows the pages alone"
        grab(ed.frame, gui.output / "views-document.png")
        view(ed, "Split")
        assert shown(canvas) and shown(stc)


def tree():
    with opened(git_project=True) as ed:
        files = next(h for h, _, t in windows(parent=ed.frame) if t == "wxVListBox")
        # DOCUMENTS (31) main.tex (27) FILES (31), then the folders, closed: figures, sections.
        click(files, 40, 31 + 27 + 31 + 27 + 13)
        ini = ed.folder.parent / "review.ini"
        until(lambda: ini.is_file() and "sections" in ini.read_text())
        time.sleep(.2)
        grab(ed.frame, gui.output / "tree-open.png")
        # The open folder's file follows it, indented: a click opens it in the editor.
        click(files, 60, 31 + 27 + 31 + 27 * 2 + 13)
        until(lambda: named(ed, "sections/intro.tex"))
        grab(ed.frame, gui.output / "tree-file.png")
        click(files, 40, 31 + 27 + 31 + 27 + 13)
        until(lambda: "sections" not in ini.read_text())


def page_to_latex():
    with opened() as ed:
        path = ed.folder / "main.tex"
        view(ed, "Document")
        ed.click_text("meadow", 2, twice=True)
        until(lambda: shown(source_window(ed)) and not shown(ed.canvas))
        grab(ed.frame, gui.output / "page-to-latex.png")
        # The word is selected in the focused source: typing replaces it there.
        gui.type_text(ed.tid, "field")
        wait_text(path, lambda t: "The quiet field opens." in t, "Typing after the jump")


def formula_to_latex():
    body = "Before $x+y$ after.\n"
    with gui.opened(body) as ed:
        path = ed.folder / "main.tex"
        view(ed, "Document")
        ed.click_text("x+y", 0, twice=True)
        until(lambda: shown(source_window(ed)) and not shown(ed.canvas))
        gui.type_text(ed.tid, "Z")
        wait_text(path, lambda t: "Before Z after." in t, "The formula's LaTeX selected")


def latex_to_page():
    with opened() as ed:
        path = ed.folder / "notes.tex"
        view(ed, "LaTeX")
        files = next(h for h, _, t in windows(parent=ed.frame) if t == "wxVListBox")
        # DOCUMENTS, main.tex, FILES, figures, sections, notes.tex
        click(files, 40, 31 + 27 + 31 + 27 * 2 + 13)
        until(lambda: named(ed, "notes.tex"))
        time.sleep(.3)
        double_click_source(ed, 0, gui.NOTES.strip(), "stones")
        until(lambda: shown(ed.canvas) and not shown(source_window(ed)))
        time.sleep(.3)
        grab(ed.frame, gui.output / "latex-to-page.png")
        # The word is selected on the page: typing replaces it.
        gui.type_text(ed.tid, "pebbles")
        wait_text(path, lambda t: t == gui.NOTES.replace("stones", "pebbles"), "Typing on the page after the jump")


def orange(pixel, x0, y0, w, h):
    return sum(1 for y in range(y0, y0 + h, 2) for x in range(x0, x0 + w, 2)
               if (lambda p: p[0] > 200 and 120 < p[1] < 215 and p[2] < 120)(pixel(x, y)))


def split_flash():
    with gui.opened() as ed:
        path = ed.folder / "main.tex"
        lines = path.read_text().splitlines()
        row = next(i for i, s in enumerate(lines) if s.startswith("The quiet meadow"))
        double_click_source(ed, row, lines[row], "meadow")
        time.sleep(.25)
        shot = gui.output / "split-flash.png"
        grab(ed.frame, shot)
        w, h, pixel = read_png(shot)
        fx, fy, _, _ = dimensions(ed.frame)
        x, y, cw, ch = dimensions(ed.canvas)
        flashed = orange(pixel, x - fx, y - fy, cw, ch)
        assert flashed > 20, f"No flash on the page ({flashed} orange pixels)"
        assert shown(source_window(ed)) and shown(ed.canvas), "Split stays"
        time.sleep(1.8)
        grab(ed.frame, shot.with_name("split-flash-after.png"))
        w, h, pixel = read_png(shot.with_name("split-flash-after.png"))
        assert orange(pixel, x - fx, y - fy, cw, ch) < 5, "The flash fades"
        # The focus stays in the source, the word selected there.
        gui.type_text(ed.tid, "field")
        wait_text(path, lambda t: "The quiet field opens." in t, "Typing in the source after the flash")


def figure_box(ed):
    shot = gui.output / f"{gui.case}-figure.png"
    grab(ed.frame, shot)
    w, h, pixel = read_png(shot)
    fx, fy, _, _ = dimensions(ed.frame)
    x, y, cw, ch = dimensions(ed.canvas)
    hits = [(px, py) for py in range(y - fy, y - fy + ch, 3) for px in range(x - fx, x - fx + cw, 3)
            if (lambda p: p[1] in range(100, 141) and abs(p[0] - p[2]) > 60)(pixel(px, py))]
    assert hits, "The gradient figure is not on the page"
    xs, ys = zip(*hits)
    return (min(xs) + max(xs)) // 2 - (x - fx), (min(ys) + max(ys)) // 2 - (y - fy)


def figure_jump():
    with opened() as ed:
        path = ed.folder / "main.tex"
        view(ed, "Document")
        x, y = figure_box(ed)
        click(ed.canvas, x, y, twice=True)
        until(lambda: shown(source_window(ed)) and not shown(ed.canvas))
        gui.type_text(ed.tid, "X")
        wait_text(path, lambda t: "\\begin{figure}" not in t and "\\input{sections/intro}\nX\n" in t,
                  "The whole figure environment selected")


u.TrackPopupMenu = None
u.GetMenuItemCount.argtypes = [W.HMENU]
u.GetMenuStringW.argtypes = [W.HMENU, W.UINT, W.LPWSTR, C.c_int, W.UINT]
u.GetMenu.argtypes = [W.HWND]
u.GetMenu.restype = W.HMENU
u.GetSubMenu.argtypes = [W.HMENU, C.c_int]
u.GetSubMenu.restype = W.HMENU
u.GetMenuItemID.argtypes = [W.HMENU, C.c_int]
u.GetMenuState.argtypes = [W.HMENU, W.UINT, W.UINT]


def menu_labels(menu):
    items = []
    for i in range(u.GetMenuItemCount(menu)):
        buf = C.create_unicode_buffer(256)
        u.GetMenuStringW(menu, i, buf, 256, 0x400)
        items.append(buf.value.split("\t")[0])
    return items


def double_click_settings():
    def actions(ed):
        menu = u.GetMenu(ed.frame)
        menu = u.GetSubMenu(menu, [s.replace("&", "") for s in menu_labels(menu)].index("Settings"))
        assert [s.replace("&", "") for s in menu_labels(menu)] == [
            "Double-click switches view", "Double-click selection"]
        return menu, u.GetSubMenu(menu, 1)

    def checked(menu, index=0):
        return bool(u.GetMenuState(menu, index, 0x400) & 8)

    def choose_action(ed, menu, index=0):
        u.SendMessageW(ed.frame, 0x111, u.GetMenuItemID(menu, index), 0)  # WM_COMMAND

    body = "First line of text\ncontinues in the meadow.\\par\nNext paragraph.\n"
    with gui.opened(body) as ed:
        menu, selection = actions(ed)
        assert checked(menu) and checked(selection)
        choose_action(ed, menu)
        assert not checked(menu)
        view(ed, "LaTeX")
        path = ed.folder / "main.tex"
        lines = path.read_text().splitlines()
        row = next(i for i, s in enumerate(lines) if "meadow" in s)
        double_click_source(ed, row, lines[row], "meadow")
        assert not shown(ed.canvas)
        gui.type_text(ed.tid, "pasture")
        wait_text(path, lambda t: body.replace("meadow", "pasture") in t, "Select word")
        view(ed, "Document")
        until(lambda: "pasture" in "".join(c for c, _, _ in ed.glyphs()))
        ed.click_text("pasture", 2, twice=True)
        assert shown(ed.canvas) and not shown(source_window(ed))
        gui.type_text(ed.tid, "meadow")
        wait_text(path, lambda t: body in t, "Select a word on the page")
        choose_action(ed, selection, 1)
        assert checked(selection, 1)
        saved = (ed.folder.parent / "review.ini").read_text()

    with gui.opened(body, preferences=saved) as ed:
        menu, selection = actions(ed)
        assert not checked(menu) and checked(selection, 1), "Preferences must survive a restart"
        view(ed, "LaTeX")
        double_click_source(ed, row, lines[row], "meadow")
        assert not shown(ed.canvas)
        gui.type_text(ed.tid, "Replaced")
        wait_text(ed.folder / "main.tex", lambda t: "\\maketitle\nReplaced\\par\nNext paragraph." in t,
                  "Select paragraph across hard wraps")
        choose_action(ed, menu)
        assert checked(menu)
        double_click_source(ed, row - 1, "Replaced\\par", "Replaced")
        until(lambda: shown(ed.canvas) and not shown(source_window(ed)))
        until(lambda: "Replaced" in "".join(c for c, _, _ in ed.glyphs()))
        ed.click_text("Replaced", 2, twice=True)
        until(lambda: shown(source_window(ed)) and not shown(ed.canvas))

    with gui.opened(body, preferences="latexDoubleClick=paragraph\n") as ed:
        menu, selection = actions(ed)
        assert not checked(menu) and checked(selection, 1)
        view(ed, "Document")
        ed.click_text("meadow", 2, twice=True)
        assert not shown(source_window(ed))
        gui.type_text(ed.tid, "Replaced")
        wait_text(ed.folder / "main.tex", lambda t: "\\maketitle\nReplaced\\par\nNext paragraph." in t,
                  "Select paragraph on the page")


def round_trip():
    with gui.opened() as ed:
        view(ed, "Document")
        ed.click_text("meadow", 2, twice=True)
        until(lambda: shown(source_window(ed)) and not shown(ed.canvas))
        lines = (ed.folder / "main.tex").read_text().splitlines()
        row = next(i for i, s in enumerate(lines) if "meadow" in s)
        double_click_source(ed, row, lines[row], "meadow")
        until(lambda: shown(ed.canvas) and not shown(source_window(ed)))
        gui.type_text(ed.tid, "field")
        wait_text(ed.folder / "main.tex", lambda t: "The quiet field opens." in t, "Round trip")


def unmapped_source():
    # notes.tex is in the project, but this main document never includes it.
    with gui.opened("Just the main document.\n") as ed:
        view(ed, "LaTeX")
        files = next(h for h, _, t in windows(parent=ed.frame) if t == "wxVListBox")
        click(files, 40, 31 + 27 + 31 + 13)
        until(lambda: named(ed, "notes.tex"))
        double_click_source(ed, 0, gui.NOTES.strip(), "stones")
        until(lambda: shown(ed.canvas) and not shown(source_window(ed)))


def popup(ed, x, y, target=None):
    """Right-click at (x, y) and return the menu's window and its items."""
    before = {h for h, cls, _ in windows(desk=gui.desktop) if cls == "#32768" and u.IsWindowVisible(h)}
    pos = y << 16 | x
    assert u.PostMessageW(target or ed.canvas, 0x204, 2, pos)
    assert u.PostMessageW(target or ed.canvas, 0x205, 0, pos)
    menu = until(lambda: next((h for h, cls, _ in windows(desk=gui.desktop)
                               if cls == "#32768" and u.IsWindowVisible(h) and h not in before), None))
    handle = u.SendMessageW(menu, 0x01E1, 0, 0)   # MN_GETHMENU
    return menu, menu_labels(handle)


def choose(menu, letter):
    assert u.PostMessageW(menu, 0x102, ord(letter), 1)


def source_menu():
    with gui.opened(preferences="latexDoubleClick=word\n") as ed:
        view(ed, "LaTeX")
        path = ed.folder / "main.tex"
        lines = path.read_text().splitlines()
        row = next(i for i, s in enumerate(lines) if "meadow" in s)
        stc, x, y = source_word(ed, row, lines[row], "meadow")
        click(stc, x, y, twice=True)
        assert not shown(ed.canvas)
        menu, items = popup(ed, x, y, stc)
        assert {"Go to document", "Copy", "Paste", "Undo", "Redo", "Select all"} <= set(items), items
        choose(menu, "g")
        until(lambda: shown(ed.canvas) and not shown(stc))
        gui.type_text(ed.tid, "field")
        wait_text(path, lambda t: "The quiet field opens." in t, "Go to document preserves the selected word")

    with gui.opened() as ed:
        path = ed.folder / "main.tex"
        lines = path.read_text().splitlines()
        row = next(i for i, s in enumerate(lines) if "meadow" in s)
        for mode in ("Split", "LaTeX"):
            view(ed, mode)
            stc, x, y = source_word(ed, row, lines[row], "meadow")
            click(stc, x - 65, y)
            menu, items = popup(ed, x, y, stc)
            assert "Go to document" in items
            choose(menu, "g")
            until(lambda: not shown(menu) and shown(ed.canvas))
            if mode == "Split":
                assert shown(stc)
                shot = gui.output / "source-menu-flash.png"
                time.sleep(.2)
                grab(ed.frame, shot)
                _, _, pixel = read_png(shot)
                fx, fy, _, _ = dimensions(ed.frame)
                cx, cy, _, _ = dimensions(ed.canvas)
                glyphs = ed.glyphs()
                text = "".join(c for c, _, _ in glyphs)
                _, gx, gy = glyphs[text.index("meadow")+3]
                # This jump flashes a single letter, not the entire word.
                assert orange(pixel, cx-fx+gx-5, cy-fy+gy-12, 16, 18) > 5
            else:
                until(lambda: not shown(stc))
                gui.type_text(ed.tid, "X")
                wait_text(path, lambda t: "The quiet meaXdow opens." in t, "Jump to right-click position")


def page_menu():
    with opened() as ed:
        path = ed.folder / "main.tex"
        glyphs = ed.glyphs()
        text = "".join(g[0] for g in glyphs)
        _, x, y = glyphs[text.index("meadow") + 6]
        menu, items = popup(ed, x, y)
        grab(ed.frame, gui.output / "page-menu.png")
        assert "Insert" in items and "Add comment" in items, items
        choose(menu, "i")
        sub = until(lambda: next((h for h, cls, _ in windows(desk=gui.desktop)
                                  if cls == "#32768" and u.IsWindowVisible(h) and h != menu), None))
        handle = u.SendMessageW(sub, 0x01E1, 0, 0)
        names = []
        for i in range(u.GetMenuItemCount(handle)):
            buf = C.create_unicode_buffer(256)
            u.GetMenuStringW(handle, i, buf, 256, 0x400)
            names.append(buf.value)
        assert names == ["Reference...", "Equation", "Bulleted list", "Numbered list"], names
        grab(ed.frame, gui.output / "page-menu-insert.png")
        choose(sub, "e")
        until(lambda: not u.IsWindowVisible(menu))
        time.sleep(.3)
        gui.type_text(ed.tid, "E=mc^2")
        gui.key(ed.tid, 13)
        wait_text(path, lambda t: "\\begin{equation}" in t and "E=mc^2" in t, "Insert > Equation")
        # Hidden comments: no Add comment.
        click(until(lambda: named(ed, "Comments")))
        time.sleep(.3)
        glyphs = ed.glyphs()
        text = "".join(g[0] for g in glyphs)
        _, x, y = glyphs[text.index("raven")]
        menu, items = popup(ed, x, y)
        assert "Insert" in items and "Add comment" not in items, items
        u.PostMessageW(menu, 0x100, 0x1B, 0)
        until(lambda: not u.IsWindowVisible(menu))


def figure_image():
    with opened() as ed:
        x, y = figure_box(ed)
        menu, items = popup(ed, x, y)
        assert "Save figure image..." in items and "Copy figure image" in items, items
        choose(menu, "s")
        dialog = until(lambda: next((h for h, cls, t in windows(desk=gui.desktop)
                                     if cls == "#32770" and t == "Save figure image" and u.IsWindowVisible(h)), None))
        target = ed.folder.parent / "figure.png"
        edit = until(lambda: next((h for h, cls, _ in windows(parent=dialog) if cls == "Edit"
                                   and u.IsWindowVisible(h)), None))
        buffer = C.create_unicode_buffer(str(target))
        u.SendMessageW(edit, 0x000C, 0, C.addressof(buffer))
        save = next(h for h, cls, t in windows(parent=dialog) if cls == "Button" and t.replace("&", "") == "Save")
        u.PostMessageW(save, 0x00F5, 0, 0)   # BM_CLICK
        until(lambda: target.is_file() and target.stat().st_size > 1000)
        time.sleep(.2)
        (gui.output / "figure-image.png").write_bytes(target.read_bytes())
        w, h, pixel = read_png(target)
        assert w == 1100 and 150 < h < 1100, (w, h)
        colours = {pixel(x, y) for x in range(0, w, 7) for y in range(0, h, 7)}
        assert any(abs(r - b) > 80 and 100 <= g <= 140 for r, g, b in colours), "The figure's gradient is missing"
        dark = sum(1 for x in range(0, w, 3) for y in range(int(h * .75), h, 3) if sum(pixel(x, y)) < 200)
        assert dark > 20, "The caption below the figure is missing"
        assert pixel(2, 2) == (255, 255, 255), "The crop has a white margin"
        print("figure image", w, h, flush=True)


def source_comment():
    """A comment made in the source: its card at the line, a marker in the margin that reopens it."""
    with gui.opened() as ed:
        lines = (ed.folder / "main.tex").read_text().splitlines()
        row = next(i for i, s in enumerate(lines) if s.startswith("The quiet meadow"))
        double_click_source(ed, row, lines[row], "meadow")
        gui.key(ed.tid, ord("M"), gui.CONTROL | gui.ALT)
        card = until(lambda: named(ed, "Comment card"))
        stc = source_window(ed)
        assert u.GetParent(card) == stc, "The new comment's card is over the source"
        gui.type_text(ed.tid, "Check this word.")
        gui.key(ed.tid, 13, gui.CONTROL)
        data = ed.folder / ".goatex" / "comments.json"
        wait_text(data, lambda t: '"quote": "meadow"' in t or '"quote":"meadow"' in t, "The comment's quote")
        until(lambda: not named(ed, "Comment card"))
        time.sleep(.3)
        grab(ed.frame, gui.output / "source-comment.png")
        _, _, _, y = source_line_box(ed, row)
        # The marker in margin 1, after the line numbers.
        click(stc, 41, y)
        until(lambda: named(ed, "Comment card") and any(t == "Reply" for _, _, t in windows(parent=named(ed, "Comment card"))))
        time.sleep(.3)
        grab(ed.frame, gui.output / "source-comment-open.png")
        print("card at", dimensions(named(ed, "Comment card")), "source at", dimensions(stc), flush=True)


cases = {"views": views, "source-comment": source_comment, "tree": tree, "page-to-latex": page_to_latex, "formula-to-latex": formula_to_latex,
         "round-trip": round_trip, "double-click-settings": double_click_settings, "unmapped-source": unmapped_source,
         "latex-to-page": latex_to_page, "split-flash": split_flash, "figure-jump": figure_jump,
         "page-menu": page_menu, "source-menu": source_menu, "figure-image": figure_image}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, default=Path("build/review/views"))
    parser.add_argument("--case", choices=cases, action="append")
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    failed = []
    for name in args.case or cases:
        gui.case = "views-" + name
        try:
            cases[name]()
            print("PASS", name, flush=True)
        except Exception:
            traceback.print_exc()
            failed.append(name)
            print("FAIL", name, flush=True)
    return int(bool(failed))


if __name__ == "__main__":
    raise SystemExit(main())
