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


def create():
    with gui.opened("Existing work.") as ed:
        original = (ed.folder / "main.tex").read_bytes()
        button = named(ed.frame, "New paper")
        assert u.PostMessageW(button, 0x202, 0, 5 << 16 | 5)
        dialog = until(lambda: next((h for h, _, t in windows(desk=gui.desktop)
                                     if t == "New paper" and u.IsWindowVisible(h)), None))
        field = until(lambda: next((h for h, cls, _ in windows(parent=dialog)
                                    if cls.lower() == "edit" and gui.caption(h) == "Untitled paper"), None))
        def name(value):
            click(field)
            gui.key(ed.tid, 36)
            gui.key(ed.tid, 35, gui.SHIFT)
            gui.type_text(ed.tid, value)
            assert gui.caption(field) == value, gui.caption(field)
        name("paper")
        submit = named(dialog, "Create paper")
        click(submit)
        assert u.IsWindowVisible(dialog)
        assert (ed.folder / "main.tex").read_bytes() == original
        assert any("already exists" in t for _, _, t in windows(parent=dialog))
        name("New manuscript")
        choices = dropdown(dialog)
        assert u.SendMessageW(choices, 0x146, 0, 0) == len((gui.exe.parent / "templates/catalog.tsv").read_text(encoding="utf-8").splitlines())
        click(choices)
        gui.key(ed.tid, 36)
        gui.key(ed.tid, 40)
        gui.key(ed.tid, 40)
        gui.key(ed.tid, 13)
        assert u.SendMessageW(choices, 0x147, 0, 0) == 2
        grab(dialog, gui.output / "new-paper.png")
        click(submit)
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
