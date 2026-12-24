"""Verify Git highlights on the actual Windows page, including a live change of HEAD."""
import argparse
import importlib
from pathlib import Path
from types import SimpleNamespace
import subprocess
import time

from windows_gui import click, dimensions, grab, u, until, windows

gui = importlib.import_module("windows-editing")
views = importlib.import_module("windows-views")
latency = importlib.import_module("windows-latency")
undo = importlib.import_module("windows-undo")


def git(ed, *args):
    return subprocess.run(["git", "-C", str(ed.folder), "-c", "user.name=Review",
                           "-c", "user.email=review@example.invalid", *args],
                          check=True, capture_output=True, stdin=subprocess.DEVNULL).stdout.decode().strip()


def endpoints(ed, start, end):
    return (views.named(ed, start+"  ▾"), views.named(ed, end+"  ▾"))


def timeline_menu(ed, commits, row, action):
    menu, items = views.popup(ed, 40, 50*row+16, commits)
    assert [s.replace("&", "") for s in items] == [
        "Display changes from here", "Display changes until here"], items
    if action is None:
        assert u.PostMessageW(menu, 0x100, 0x1B, 0)  # Escape
    else:
        views.choose(menu, {"from": "f", "until": "u"}[action])
    until(lambda: not u.IsWindowVisible(menu))


def drag_badge(commits, start, end, x=32):
    down = (50*start+32) << 16 | x
    up = (50*end+32) << 16 | x
    u.SendMessageW(commits, 0x201, 1, down)
    u.SendMessageW(commits, 0x200, 1, up)
    u.SendMessageW(commits, 0x202, 0, up)


def check_graph():
    with gui.opened(git_project=True, preferences="theme=Light\n") as ed:
        until(lambda: all(endpoints(ed, "HEAD", "Working copy")))
        root = git(ed, "rev-parse", "HEAD")
        tree = git(ed, "rev-parse", "HEAD^{tree}")
        def commit(title, *parents, contents=tree):
            args = [arg for p in parents for arg in ("-p", p)]
            return git(ed, "commit-tree", contents, "-m", title, *args)
        first = commit("Edit introduction", root)
        side = commit("Revise measurements", root)
        merge = commit("Merge observations", first, side)
        draft = commit("Alternate conclusion", first)
        git(ed, "update-ref", "refs/heads/results", side)
        git(ed, "update-ref", "refs/remotes/origin/draft", draft)
        git(ed, "update-ref", "HEAD", merge)
        order = git(ed, "log", "--topo-order", "--format=%H", "HEAD", "--branches", "--remotes").splitlines()
        commits = max((h for h, _, title in windows(parent=ed.frame) if title == "wxVListBox"),
                      key=lambda h: dimensions(h)[0])
        with latency.capture(SimpleNamespace(frame=ed.frame, canvas=commits)) as sample:
            # A second lane must run through a row boundary, not just draw dots.
            def connected(y):
                pixels = sample(22, y-4, 24, y+4)
                return all(bytes((115, 132, 7)) in pixels[i:i+8] for i in range(0, len(pixels), 8))
            until(lambda: any(connected(y) for y in range(50, 201, 50)))
        grab(ed.frame, gui.output / "branch-graph.png")
        timeline_menu(ed, commits, order.index(side), "until")
        until(lambda: all(endpoints(ed, "HEAD", side[:7])))
        timeline_menu(ed, commits, order.index(draft), "from")
        until(lambda: all(endpoints(ed, draft[:7], side[:7])))
        grab(ed.frame, gui.output / "branch-comparison.png")
        # Move only a remote ref. Its tip must now precede HEAD, without
        # changing which commit the default document comparison uses.
        ahead = commit("Remove draft", merge, contents=git(ed, "mktree"))
        git(ed, "update-ref", "refs/remotes/origin/draft", ahead)
        def refreshed():
            click(commits, 10, 16)
            return all(endpoints(ed, ahead[:7], "Working copy"))
        until(refreshed)
        with latency.capture(ed) as sample:
            until(lambda: green(ed, sample, "meadow"))
            click(views.named(ed, "Reset"))
            until(lambda: not green(ed, sample, "meadow"))
        grab(ed.frame, gui.output / "branch-ahead.png")
        assert git(ed, "rev-parse", "HEAD") == merge and not git(ed, "status", "--porcelain")
        print("PASS merge lines, remote branch, cross-branch comparison and unchanged checkout", flush=True)


def choose_endpoint(ed, button, shortcut, expected, minimum=5):
    # Let the native popup run its own event loop.
    assert u.PostMessageW(button, 0x202, 0, (5 << 16) | 5)
    menu = until(lambda: next((h for h, cls, _ in windows(desk=gui.desktop)
                               if cls == "#32768" and u.IsWindowVisible(h)), None))
    handle = u.SendMessageW(menu, 0x01E1, 0, 0)
    labels = views.menu_labels(handle)
    assert labels[0] == expected and len(labels) >= minimum, labels
    views.choose(menu, shortcut)
    until(lambda: not u.IsWindowVisible(menu))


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


def check_hunk_boundaries():
    # The token sequence is identical, but Git puts the removal and insertion
    # in separate hunks. An unchanged blank line must keep them independent.
    # Exceed the local matcher's edit budget, so this also exercises the
    # actual Git patch parser. The middle paragraph must stay untouched.
    body = ("Autumn mist amber\n\nwillow near the river.\n\n"
            "Evening light.\n" + "% old\n"*1100)
    work = gui.document(body.replace(" amber\n\n", "\n\namber ").replace("% old", "% new"))
    with gui.opened(body, git_project=True, working_files={"main.tex": work},
                    preferences="showDeleted=1\ntheme=Light\n") as ed:
        patch = git(ed, "diff", "-U0", "HEAD", "--", "main.tex")
        assert sum(line.startswith("@@ ") for line in patch.splitlines()) == 3, patch[:500]
        with latency.capture(ed) as sample:
            until(lambda: green(ed, sample, "amber") and deleted(ed, sample))
            for word in ("Autumn", "mist", "willow", "river", "Evening"):
                assert not green(ed, sample, word), word
            grab(ed.frame, gui.output / "separate-hunks.png")
            before = ed.pages()
            ed.click_text("river", twice=True)
            gui.type_text(ed.tid, "lake")
            undo.check(ed, work.replace("river", "lake"), changed=before)
            until(lambda: green(ed, sample, "lake") and green(ed, sample, "amber"))
            assert not green(ed, sample, "willow")
            undo.shortcut(ed)
            undo.check(ed, work, before)
            until(lambda: green(ed, sample, "amber") and not green(ed, sample, "river"))
        print("PASS separate Git hunks, in-line refinement, live edits and undo", flush=True)


def check_long_document():
    # Repeated words and distant edits used to send the greedy token matcher
    # past the unchanged middle. Keep the fixture on two visible pages.
    padding = "\\iffalse\n" + "old word and repeated text.\n"*900 + "\\fi\n"
    body = "The old tree.\\par\nUnchanged measurements.\\par\n" + padding + "The east bank."
    work = gui.document(body.replace("old tree", "green tree").replace("east bank", "west bank"))
    with gui.opened(body, git_project=True, working_files={"main.tex": work}) as ed:
        commits = max((h for h, _, title in windows(parent=ed.frame) if title == "wxVListBox"),
                      key=lambda h: dimensions(h)[0])
        head = git(ed, "rev-parse", "HEAD")[:7]
        with latency.capture(ed) as sample:
            until(lambda: green(ed, sample, "green"))
            timeline_menu(ed, commits, 0, "from")
            until(lambda: all(endpoints(ed, head, "Working copy")))
            choose_endpoint(ed, endpoints(ed, head, "Working copy")[1], "w", "Working copy", 3)
            assert green(ed, sample, "green") and green(ed, sample, "west")
            for word in ("tree", "Unchanged", "measurements", "bank"):
                assert not green(ed, sample, word), word
            grab(ed.frame, gui.output / "long-comparison.png")
        print("PASS distant edits and top commit vs working copy", flush=True)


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
            assert views.named(ed, "Highlights off")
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
            c, b, a = [rev[:7] for rev in git(ed, "log", "-3", "--format=%H").splitlines()]
            assert all(endpoints(ed, "HEAD", "Working copy"))
            grab(ed.frame, gui.output / "head-working.png")
            command(ed, "Highlight changes", False)
            timeline_menu(ed, commits, 2, "from")
            until(lambda: all(endpoints(ed, a, "Working copy")) and green(ed, sample, "green"))
            timeline_menu(ed, commits, 1, "until")
            until(lambda: all(endpoints(ed, a, b)) and not green(ed, sample, "green"))
            assert green(ed, sample, "reeds")
            timeline_menu(ed, commits, 0, None)
            assert all(endpoints(ed, a, b)) and green(ed, sample, "reeds")
            drag_badge(commits, 1, 0)
            until(lambda: all(endpoints(ed, a, c)) and green(ed, sample, "green"))
            grab(ed.frame, gui.output / "marked-range.png")
            drag_badge(commits, 2, 1)
            until(lambda: all(endpoints(ed, b, c)) and not green(ed, sample, "reeds"))
            drag_badge(commits, 1, 0)
            until(lambda: all(endpoints(ed, c, c)) and not green(ed, sample, "green"))
            drag_badge(commits, 0, 1, x=76)
            until(lambda: all(endpoints(ed, c, b)) and deleted(ed, sample))
            print("PASS dragging From and To, including coincident and reversed endpoints", flush=True)
            click(views.named(ed, "Reset"))
            until(lambda: all(endpoints(ed, "HEAD", "Working copy")) and not green(ed, sample, "reeds"))
            print("PASS timeline right-click in either order, highlights, cancel and reset", flush=True)
            click(commits, 40, 120)  # Original commit, two below HEAD.
            until(lambda: green(ed, sample, "green") and green(ed, sample, "reeds"))
            assert all(endpoints(ed, a, "Working copy"))
            # A -> B excludes the later main-file change in C.
            click(commits, 40, 70, shift=True)
            until(lambda: all(endpoints(ed, a, b)) and not green(ed, sample, "green"))
            assert green(ed, sample, "reeds")
            grab(ed.frame, gui.output / "a-to-b.png")
            choose_endpoint(ed, endpoints(ed, a, b)[1], "w", "Working copy")
            until(lambda: green(ed, sample, "green") and green(ed, sample, "reeds"))
            assert all(endpoints(ed, a, "Working copy"))
            # B -> C must not include the change already committed in B.
            click(commits, 40, 70)
            click(commits, 40, 20, shift=True)
            until(lambda: all(endpoints(ed, b, c)) and green(ed, sample, "green"))
            assert not green(ed, sample, "reeds")
            # A new edit stays outside the pinned snapshots, even after reflow.
            before = ed.pages()
            ed.click_text("Meadow", twice=True)
            gui.type_text(ed.tid, "Woodland")
            undo.check(ed, work.replace("Meadow", "Woodland"), changed=before)
            assert not green(ed, sample, "Woodland") and green(ed, sample, "green")
            undo.shortcut(ed)
            undo.check(ed, work, before)
            click(commits, 40, 20)
            click(commits, 40, 70, shift=True)
            until(lambda: all(endpoints(ed, c, b)) and not green(ed, sample, "green"))
            assert not green(ed, sample, "reeds") and deleted(ed, sample)
            click(views.named(ed, "Reset"))
            until(lambda: all(endpoints(ed, "HEAD", "Working copy")) and not deleted(ed, sample))
            click(commits, 40, 120)
            choose_endpoint(ed, endpoints(ed, a, "Working copy")[0], "h", "HEAD (checked-out commit)")
            until(lambda: not green(ed, sample, "green") and not green(ed, sample, "reeds"))
            assert all(endpoints(ed, "HEAD", "Working copy"))
            # The compact status is still accessible when the log is closed.
            click(commits, 40, 120)
            click(commits, 40, 70, shift=True)
            click(views.named(ed, "Git"))
            banner = until(lambda: views.named(ed, f"{a} → {b}  ×"))
            grab(ed.frame, gui.output / "comparison-banner.png")
            click(banner)
            until(lambda: not u.IsWindowVisible(banner))
            click(views.named(ed, "Git"))
            until(lambda: all(endpoints(ed, "HEAD", "Working copy")))
            assert git(ed, "rev-parse", "HEAD")[:7] == c and not git(ed, "status", "--porcelain")
            print("PASS exact snapshots in both directions, pinned edits, endpoint menus and reset", flush=True)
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
    gui.case = "hunks"
    check_hunk_boundaries()
    gui.case = "long"
    check_long_document()
    gui.case = "graph"
    check_graph()
    gui.case = "virtual-font"
    check_virtual_font()
    gui.case = "changes"
    check_changes()
    gui.case = "deletion"
    check_deletion()
