"""Verify Git highlights on the actual Windows page, including a live change of HEAD."""
import argparse
import importlib
from pathlib import Path
import subprocess
import time

from windows_gui import click, dimensions, grab, u, until, windows

gui = importlib.import_module("windows-editing")
views = importlib.import_module("windows-views")
latency = importlib.import_module("windows-latency")
undo = importlib.import_module("windows-undo")


def git(ed, *args):
    subprocess.run(["git", "-C", str(ed.folder), "-c", "user.name=Review",
                    "-c", "user.email=review@example.invalid", *args], check=True, capture_output=True)


def command(ed, label, checked):
    def index(menu, name):
        return [s.replace("&", "") for s in views.menu_labels(menu)].index(name)
    bar = u.GetMenu(ed.frame)
    menu = u.GetSubMenu(bar, index(bar, "View"))
    item = index(menu, label)
    assert not u.GetMenuState(menu, item, 0x400) & 3
    u.SendMessageW(ed.frame, 0x111, u.GetMenuItemID(menu, item), 0)
    assert bool(u.GetMenuState(menu, item, 0x400) & 8) == checked
    time.sleep(.15)


def green(ed, sample, word):
    glyphs = ed.glyphs()
    start = "".join(g[0] for g in glyphs).index(word)
    _, x, y = glyphs[start]
    right = glyphs[start + len(word) - 1][1] + 2
    pixels = sample(x, y - 4, right, y + 5)
    return sum(g > r + 12 and g > b + 8 and r > 165
               for b, g, r in zip(pixels[::4], pixels[1::4], pixels[2::4])) > 15


def word_edge(ed, sample, word):
    glyphs = ed.glyphs()
    _, x, y = glyphs["".join(g[0] for g in glyphs).index(word)]
    return sample(x - 6, y - 10, x + 3, y + 7)


def deleted(ed, sample):
    width = dimensions(ed.canvas)[2]
    right = 22 + (width - 44) // 4
    pixels = sample(22, 30, right, dimensions(ed.canvas)[3] - 5)
    background = strike = 0
    for i in range(0, len(pixels), 4):
        b, g, r = pixels[i:i + 3]
        background += r > 240 and 205 < g < r - 12 and b < r - 12
        strike += 110 < r < 200 and g + 55 < r and b + 55 < r
    return background > 45 and strike > 12


def check_changes():
    body = r"Meadow near the old willow.\par \input{notes}"
    work = gui.document(body.replace("old willow", "green hills"))
    notes = gui.NOTES.replace("stones", "reeds")
    with gui.opened(body, git_project=True, working_files={"main.tex": work, "notes.tex": notes}) as ed:
        with latency.capture(ed) as sample:
            until(lambda: green(ed, sample, "green") and green(ed, sample, "reeds"))
            assert green(ed, sample, "hills") and not green(ed, sample, "Meadow")
            assert not deleted(ed, sample)
            edges = [word_edge(ed, sample, w) for w in ("green", "reeds")]
            command(ed, "Show deleted text", True)
            assert deleted(ed, sample)
            assert edges == [word_edge(ed, sample, w) for w in ("green", "reeds")], (
                "Showing the deleted words added a caret-like mark to the replacement")
            grab(ed.frame, gui.output / "working-copy.png")
            command(ed, "Highlight changes", False)
            assert not deleted(ed, sample) and not green(ed, sample, "green")
            command(ed, "Highlight changes", True)
            assert deleted(ed, sample) and green(ed, sample, "reeds")
            git(ed, "add", "notes.tex")
            git(ed, "commit", "-qm", "Update the included file")
            until(lambda: not green(ed, sample, "reeds"))
            assert green(ed, sample, "green") and deleted(ed, sample)
            git(ed, "add", "main.tex")
            git(ed, "commit", "-qm", "Update the main file")
            until(lambda: not green(ed, sample, "green"))
            assert not deleted(ed, sample)
            commits = max((h for h, _, title in windows(parent=ed.frame) if title == "wxVListBox"),
                          key=lambda h: dimensions(h)[0])
            click(commits, 40, 120)  # Original commit, two below HEAD.
            until(lambda: green(ed, sample, "green") and green(ed, sample, "reeds"))
            click(commits, 40, 120)
            until(lambda: not green(ed, sample, "green") and not green(ed, sample, "reeds"))
            click(commits, 40, 20)
            click(commits, 40, 70, shift=True)
            until(lambda: green(ed, sample, "green") and green(ed, sample, "reeds"))
            banner = next(h for h, _, title in windows(parent=ed.frame) if title.startswith("Changes in 2 commits"))
            click(banner)
            until(lambda: not green(ed, sample, "green") and not green(ed, sample, "reeds"))
            (ed.folder / "notes.tex").write_bytes(gui.NOTES.encode())
            until(lambda: "stones" in "".join(c for c, _, _ in ed.glyphs()) and green(ed, sample, "stones"))
            (ed.folder / "notes.tex").write_bytes(notes.encode())
            until(lambda: "reeds" in "".join(c for c, _, _ in ed.glyphs()) and not green(ed, sample, "reeds"))
            before = ed.pages()
            ed.click_text("Meadow", twice=True)
            gui.type_text(ed.tid, "Forest")
            undo.check(ed, work.replace("Meadow", "Forest"), changed=before)
            until(lambda: green(ed, sample, "Forest"))
            assert deleted(ed, sample)
            undo.shortcut(ed)
            undo.check(ed, work, before)
            until(lambda: not green(ed, sample, "Meadow"))
            assert not deleted(ed, sample)
            git(ed, "reset", "--soft", "HEAD~2")
            until(lambda: green(ed, sample, "reeds") and green(ed, sample, "green"))
            command(ed, "Show deleted text", False)
            assert not deleted(ed, sample)
            assert green(ed, sample, "green")
            print("PASS working copy, includes, undo, staged edits, HEAD refresh, selected commit, external edits, deletion toggle")


def check_virtual_font():
    preamble = "\\usepackage[T1]{fontenc}\n\\usepackage{mathptmx,helvet,microtype}\n"
    body = r"Measuring precision (SIMFLUX) with \textsf{single} molecules."
    work = gui.document(body.replace("single", "multiple"), preamble)
    with gui.opened(body, preamble, git_project=True, working_files={"main.tex": work}) as ed:
        views.view(ed, "Document")
        with latency.capture(ed) as sample:
            until(lambda: green(ed, sample, "multiple"))
            assert not green(ed, sample, "SIMFLUX")
            before = ed.pages()
            ed.click_text("SIMFLUX", 3)
            gui.type_text(ed.tid, "7")
            undo.check(ed, work.replace("SIMFLUX", "SIM7FLUX"), changed=before)
            until(lambda: green(ed, sample, "SIM7FLUX"))
            assert green(ed, sample, "multiple") and not green(ed, sample, "precision")
            edge = word_edge(ed, sample, "SIM7FLUX")
            command(ed, "Show deleted text", True)
            assert deleted(ed, sample)
            assert edge == word_edge(ed, sample, "SIM7FLUX"), "Extra bar before a live edit"
            grab(ed.frame, gui.output / "virtual-font-changes.png")
            undo.shortcut(ed)
            undo.check(ed, work, before)
            until(lambda: not green(ed, sample, "SIMFLUX"))
            assert green(ed, sample, "multiple")
            print("PASS Times typing and undo preserve existing Helvetica changes")


def check_deletion():
    body = "Meadow near the old willow. A quiet afternoon beside the river."
    work = gui.document(body.replace("old ", "").replace(" A quiet afternoon beside the river.", ""))
    with gui.opened(body, git_project=True, working_files={"main.tex": work},
                    preferences="showDeleted=1\ngit=0\n") as ed:
        views.view(ed, "Document")
        with latency.capture(ed) as sample:
            until(lambda: deleted(ed, sample))
            assert not green(ed, sample, "willow")
            edge = word_edge(ed, sample, "willow")
            grab(ed.frame, gui.output / "deleted-sentence.png")
            command(ed, "Show deleted text", False)
            assert not deleted(ed, sample)
            assert edge != word_edge(ed, sample, "willow"), "Pure deletion lost its location marker"
            assert (ed.folder / "main.tex").read_bytes() == work.encode()
            print("PASS deleted word and sentence in Document view with the Git panel closed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, default=Path("build/review"))
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    gui.case = "virtual-font"
    check_virtual_font()
    gui.case = "changes"
    check_changes()
    gui.case = "deletion"
    check_deletion()
