"""Exercise native Find and Replace in a disposable Windows project."""
import argparse
import importlib
from pathlib import Path
import time

from windows_gui import click, dimensions, grab, u, until, windows

gui = importlib.import_module("windows-editing")
views = importlib.import_module("windows-views")
undo = importlib.import_module("windows-undo")
ctrl = gui.CONTROL


def fields(ed):
    return sorted((h for h, cls, _ in windows(parent=ed.frame)
                   if cls.lower() == "edit" and u.IsWindowVisible(h)
                   and dimensions(h)[2] >= 100 and dimensions(h)[3] <= 32),
                  key=lambda h: dimensions(h)[1])


def test():
    body = "Amber river and riverbank. A River with a \\textbf{river}.\n\nCafé and water."
    original = gui.document(body).replace("Second page", "Last river on page")
    with gui.opened(extra_files={"main.tex": original}, preferences="theme=Light\n") as ed:
        def key(vk, mod=0):
            gui.key(ed.tid, ord(vk) if isinstance(vk, str) else vk, mod)

        def expect(text):
            time.sleep(.08)
            assert views.named(ed, text), (text, [t for h, _, t in windows(parent=ed.frame)
                                                 if t and u.IsWindowVisible(h) and len(t)<55])

        def button(name):
            click(views.named(ed, name))

        views.view(ed, "Document")
        ed.click_text("Amber")
        key("F", ctrl)
        expect("Whole word")
        assert gui.focus(ed.tid) == fields(ed)[0]
        gui.type_text(ed.tid, "river")
        expect("1 of 5")
        grab(ed.frame, gui.output/"document-find.png")
        key(13)
        expect("2 of 5")
        key(13, gui.SHIFT)
        expect("1 of 5")
        key(114, gui.SHIFT)
        expect("5 of 5")
        grab(ed.frame, gui.output/"page-two.png")
        key(114)
        expect("1 of 5")
        key(27)
        key(114)
        expect("2 of 5")
        key(114, gui.SHIFT)
        expect("1 of 5")
        button("Whole word")
        expect("1 of 4")
        button("Aa")
        expect("1 of 3")
        key("H", ctrl)
        expect("Replace all")
        q, r = fields(ed)
        click(r)
        gui.type_text(ed.tid, "stream")
        grab(ed.frame, gui.output/"document-replace.png")
        key(13)
        single = original.replace("river", "stream", 1)
        undo.check(ed, single)
        expect("Replaced 1")
        button("Replace all")
        expected = single.replace("{river}", "{stream}").replace("Last river", "Last stream")
        undo.check(ed, expected)
        expect("Replaced 2")
        key(27)
        assert not views.named(ed, "Whole word")
        key("Z", ctrl)
        undo.check(ed, single)
        key("Z", ctrl)
        undo.check(ed, original)
        print("PASS document search, wrap, filters, replacement and grouped undo", flush=True)

        menu = u.GetMenu(ed.frame)
        edit = u.GetSubMenu(menu, [s.replace("&", "") for s in views.menu_labels(menu)].index("Edit"))
        items = [s.replace("&", "") for s in views.menu_labels(edit)]
        assert "Replace..." in items
        u.SendMessageW(ed.frame, 0x111, u.GetMenuItemID(edit, items.index("Find...")), 0)
        gui.type_text(ed.tid, "documentclass")
        expect("Source only - main.tex")
        key(27)
        print("PASS Edit menu and source-only LaTeX command", flush=True)

        views.view(ed, "LaTeX")
        views.source_window(ed)
        key("H", ctrl)
        expect("Replace all")
        q, r = fields(ed)
        gui.type_text(ed.tid, "missing")
        expect("No matches")
        assert not u.IsWindowEnabled(views.named(ed, "Replace all"))
        key("A", ctrl)
        gui.type_text(ed.tid, "water")
        expect("1 of 1")
        click(r)
        key("A", ctrl)
        gui.type_text(ed.tid, "waterfall")
        button("Replace all")
        undo.check(ed, original.replace("water", "waterfall"))
        grab(ed.frame, gui.output/"source-replace.png")
        key(27)
        key("Z", ctrl)
        undo.check(ed, original)
        print("PASS source search, UTF-8 positions and nonrecursive Replace all", flush=True)

        key("H", ctrl)
        gui.type_text(ed.tid, "water")
        expect("1 of 1")
        updated = original.replace("and water.", "with cold water and hot water.")
        (ed.folder/"main.tex").write_bytes(updated.encode())
        until(lambda: views.named(ed, "1 of 2") or views.named(ed, "2 of 2"))
        button("Replace all")
        undo.check(ed, updated.replace("water", "waterfall"))
        key("Z", ctrl)
        undo.check(ed, updated)
        print("PASS match positions refreshed after an external file change", flush=True)


def split_case():
    body = "Oak oak oak. A quiet \\textbf{place}.\\par\nSilver lake."
    original = gui.document(body)
    with gui.opened(body, preferences="theme=Night\n") as ed:
        ed.click_text("Silver", twice=True)
        gui.key(ed.tid, ord("F"), ctrl)
        q, = fields(ed)
        assert gui.caption(q) == "Silver", gui.caption(q)
        gui.type_text(ed.tid, "oak")
        until(lambda: views.named(ed, "1 of 3"))
        grab(ed.frame, gui.output/"split-night.png")
        gui.key(ed.tid, ord("H"), ctrl)
        click(views.named(ed, "Replace all"))
        undo.check(ed, original.replace("Oak oak oak", "  "))
        gui.key(ed.tid, ord("Z"), ctrl)
        undo.check(ed, original)
        gui.key(ed.tid, 27)
        assert not views.named(ed, "Whole word")
        assert (ed.folder/"notes.tex").read_bytes() == gui.NOTES.encode()
        print("PASS selected text, night mode, empty replacement and direct undo", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    gui.case = "find"
    test()
    split_case()
