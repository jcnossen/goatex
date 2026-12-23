"""Test creation, overwrite protection, zoom and a real edit on a private desktop."""
import argparse
import importlib
from pathlib import Path
import time

from windows_gui import C, W, click, dimensions, grab, u, until, windows

gui = importlib.import_module("windows-editing")


def named(parent, label):
    return next(h for h, _, t in windows(parent=parent) if t.replace("&", "") == label)


def dropdown(parent):
    return next(h for h, cls, _ in windows(parent=parent)
                if cls.lower() == "combobox" and u.IsWindowVisible(h))


def startup():
    with gui.opened("Workingdirectory.", from_cwd=True) as ed:
        assert "Workingdirectory." in "".join(ch for ch, _, _ in ed.glyphs())
        assert gui.caption(ed.frame).endswith(" - paper")


def catalog():
    text = (gui.exe.parent / "templates/catalog.tsv").read_text(encoding="utf-8")
    return [line.split("\t", 2) for line in text.splitlines() if line]


def start_page(frame):
    """New paper: the start page in the frame. Its name field, and the template gallery, whose
    window text is the chosen template's title."""
    titles = {row[1] for row in catalog()}
    field = until(lambda: next((h for h, cls, _ in windows(parent=frame) if cls.lower() == "edit"
                                and u.IsWindowVisible(h) and gui.caption(h).startswith("Untitled paper")), None))
    gallery = next(h for h, _, t in windows(parent=frame) if t in titles and u.IsWindowVisible(h))
    return field, gallery


def new_paper(frame):
    assert u.PostMessageW(named(frame, "New paper"), 0x202, 0, 5 << 16 | 5)
    return start_page(frame)


def pick(tid, gallery, index):
    """Home, then Right to the index-th template: its title is the gallery's text."""
    click(gallery)  # (the margin above the first card: focus, no choice)
    gui.key(tid, 36)
    for _ in range(index):
        gui.key(tid, 39)
    return gui.caption(gallery)


def create():
    with gui.opened("Existing work.") as ed:
        original = (ed.folder / "main.tex").read_bytes()
        field, gallery = new_paper(ed.frame)
        def name(value):
            click(field)
            gui.key(ed.tid, 36)
            gui.key(ed.tid, 35, gui.SHIFT)
            gui.type_text(ed.tid, value)
            assert gui.caption(field) == value, gui.caption(field)
        name("paper")
        submit = named(ed.frame, "Create paper")
        click(submit)
        assert u.IsWindowVisible(field)
        assert (ed.folder / "main.tex").read_bytes() == original
        assert any("already exists" in t for h, _, t in windows(parent=ed.frame) if u.IsWindowVisible(h))
        name("New manuscript")
        entries = catalog()
        click(gallery)
        gui.key(ed.tid, 35)  # End: the last template
        assert gui.caption(gallery) == entries[-1][1], gui.caption(gallery)
        assert pick(ed.tid, gallery, 2) == entries[2][1] == "Preprint (arXiv)", gui.caption(gallery)
        time.sleep(.15)
        grab(ed.frame, gui.output / "new-paper.png")
        gui.key(ed.tid, 13)  # Enter: create
        new = ed.folder.parent / "New manuscript"
        until(lambda: (new / "references.bib").is_file())
        for item in ("main.tex", "references.bib"):
            assert (new / item).read_bytes() == (gui.exe.parent / "templates/preprint" / item).read_bytes()
        until(lambda: "New manuscript" in gui.caption(ed.frame))
        until(lambda: next((p for p in ed.folder.parent.glob("goatex-*/state/main.bbl")
                            if p.is_file() and "shannon1948" in p.read_text(errors="ignore")), None))
        until(lambda: any(t.endswith((" page", " pages")) for _, _, t in windows(parent=ed.frame)))
        time.sleep(.2)
        grab(ed.frame, gui.output / "created-preprint.png")


def scrollbar():
    u.GetWindowLongW.argtypes = [W.HWND, C.c_int]
    u.GetScrollPos.argtypes = [W.HWND, C.c_int]
    with gui.opened("A quiet valley.") as ed:
        for mode in ("Document", "Split"):
            click(named(ed.frame, mode))
            until(lambda: u.GetWindowLongW(ed.canvas, -16) & 0x00200000)  # WS_VSCROLL
            u.SendMessageW(ed.canvas, 0x115, 3, 0)  # WM_VSCROLL, SB_PAGEDOWN
            until(lambda: u.GetScrollPos(ed.canvas, 1) > 0)
            grab(ed.frame, gui.output / (mode.lower() + "-scrolled.png"))
            u.SendMessageW(ed.canvas, 0x115, 6, 0)  # SB_TOP
            until(lambda: u.GetScrollPos(ed.canvas, 1) == 0)


def zoom():
    with gui.opened("A quiet valley.") as ed:
        before = ed.pages()
        control = dropdown(ed.frame)
        _, _, width, height = dimensions(ed.canvas)
        chars = ed.glyphs()
        _, x, y = chars["".join(g[0] for g in chars).index("quiet")]
        click(control)
        gui.key(ed.tid, 36)
        gui.key(ed.tid, 40)
        gui.key(ed.tid, 40)
        gui.key(ed.tid, 13)
        assert u.SendMessageW(control, 0x147, 0, 0) == 2
        time.sleep(.15)
        grab(ed.frame, gui.output / "zoom-150.png")
        click(ed.canvas, round(width / 2 + 1.5 * (x - width / 2)), round(height / 2 + 1.5 * (y - height / 2)))
        gui.type_text(ed.tid, "very ")
        ed.saved(ed.folder / "main.tex", gui.document("A very quiet valley."), before, "veryquiet")
        click(control)
        gui.key(ed.tid, 36)
        gui.key(ed.tid, 13)
        assert u.SendMessageW(control, 0x147, 0, 0) == 0
        before = ed.pages()
        ed.click_text("valley", 2, twice=True)
        gui.type_text(ed.tid, "town")
        ed.saved(ed.folder / "main.tex", gui.document("A very quiet town."), before, "quiettown")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, default=Path("build/review/paper-ui"))
    tests = {"startup": startup, "scrollbar": scrollbar, "zoom": zoom, "create": create}
    parser.add_argument("--case", choices=tests, action="append")
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    for case in args.case or tests:
        gui.case = case
        tests[case]()
        print("PASS", case, flush=True)
