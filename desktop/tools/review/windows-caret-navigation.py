"""Verify that each arrow moves by one visible letter, even across hidden LaTeX."""
import argparse
import importlib
import json
from pathlib import Path
import time

from windows_gui import dimensions, grab

caret = importlib.import_module("windows-caret")
gui = caret.gui
views = caret.views

PREAMBLE = caret.PREAMBLE + r"""\usepackage[T1]{fontenc}
\usepackage{mathptmx,helvet,microtype}
"""

# Source, a unique substring in the printed glyph stream, offset into that
# substring, expected visible text. The ffi ligature has three insertion steps.
ROWS = [
    (r"precision (SIMFLUX\textsuperscript{5}, ModLoc)", "SIMFLUX", 0, "SIMFLUX"),
    (r"X\textbf{MM}Y and today.", "XMMY", 0, "XMMY"),
    (r"P\emph{IM}K and today.", "PIMK", 0, "PIMK"),
    (r"AB{MM}CD later.", "ABMMCD", 0, "ABMMCD"),
    (r"W\texttt{IM}Y after.", "WIMY", 0, "WIMY"),
    (r"Minimum modes.", "Minimum", 0, "Minimum"),
    (r"Milk maze.", "Milkmaze", 0, "Milk maze."),
    (r"{\sffamily NIMFLUX then.}", "NIMFLUX", 0, "NIMFLUX"),
    (r"QofficeM after.", "Qo", 0, "QofficeM"),
    (r"ZWMMwM after.", "ZWMMwM", 0, "ZWMMwM"),
    (r'R\"{o}M tail.', "R", 0, "RöM"),
]


def run():
    body = "\\large\n" + "".join("\\noindent " + row[0] + "\\par\n" for row in ROWS)
    with gui.opened(body, PREAMBLE) as ed:
        views.view(ed, "Document")
        glyphs = ed.glyphs()
        text = "".join(g[0] for g in glyphs)
        width = dimensions(ed.canvas)[2]
        results, errors = {}, []
        with caret.latency.capture(ed) as sample:
            def strip(y):
                return sample(0, y - 9, width, y + 6)[::4]

            # Compare the actual Windows stroke with the same pixels before
            # clicking. Source spans cannot tell us whether the stroke moved.
            clean = {y: strip(y) for y in {glyphs[text.index(s) + i][2] for _, s, i, _ in ROWS}}

            def center(y):
                before, after = clean[y], strip(y)
                ink = [sum(before[x::width]) - sum(after[x::width]) for x in range(width)]
                assert sum(ink) > 250, ("Missing caret", y)
                return round(sum((x + .5) * v for x, v in enumerate(ink)) / sum(ink), 3)

            for source, needle, offset, visible in ROWS:
                pos = text.index(needle) + offset
                _, x, y = glyphs[pos]
                caret.click_at(ed.canvas, x - 1, y)
                n = len(visible)
                stops = [center(y)]
                for step, vk in enumerate([39] * n + [37] * n):
                    gui.key(ed.tid, vk)
                    stops.append(center(y))
                    if visible == "SIMFLUX" and step == 2:
                        grab(ed.frame, gui.output / "SIM-after-M.png")
                results[source] = stops
                if (any(b - a < 1 for a, b in zip(stops[:n], stops[1:n + 1])) or
                        any(abs(a - b) > 1 for a, b in zip(stops[:n], reversed(stops)))):
                    errors.append((source, "arrows", stops))
                if visible != "SIMFLUX":
                    continue
                # The review harness samples each glyph .12 em to the right
                # of its origin, about 3 px at this size. Test both halves of
                # the wide virtual M independently of the arrow traversal.
                left, right = glyphs[pos + 2][1] - 3, glyphs[pos + 3][1] - 3
                for fraction in (.1, .35, .65, .9):
                    caret.click_at(ed.canvas, left + (right - left) * fraction, y)
                    actual = center(y)
                    edge = left if fraction < .5 else right
                    if abs(actual - edge) > 1.5 or abs(actual - stops[2 + (fraction > .5)]) > 1:
                        errors.append((source, "click", fraction, edge, actual))
        (gui.output / "caret-navigation.json").write_text(json.dumps(results, indent=2))
        assert not errors, errors
        # Verify the actual insertion, then undo and check the other side.
        original = gui.document(body, PREAMBLE)
        path = ed.folder / "main.tex"
        for steps, replacement in [(2, "SI7MFLUX"), (3, "SIM7FLUX")]:
            ed.click_text("SIMFLUX")
            for _ in range(steps):
                gui.key(ed.tid, 39)
            gui.type_text(ed.tid, "7")
            views.wait_text(path, lambda v: v == original.replace("SIMFLUX", replacement), replacement)
            gui.key(ed.tid, ord("Z"), gui.CONTROL)
            views.wait_text(path, lambda v: v == original, "Undo")
            time.sleep(.15)
        print("PASS", sum(len(v) - 1 for v in results.values()), "arrow presses, four M clicks and two insertions")


def repeat_keys(ed, keys):
    """Deliver key repeat messages without waiting for a paint between keys."""
    handle = gui.focus(ed.tid)
    with gui.keyboard_state(ed.tid, 0):
        for i, vk in enumerate(keys):
            flags = 1 | (gui.u.MapVirtualKeyW(vk, 0) << 16) | (1 << 24)
            if i and keys[i - 1] == vk:
                flags |= 1 << 30
            assert gui.u.PostMessageW(handle, 0x100, vk, flags)
            if i + 1 == len(keys) or keys[i + 1] != vk:
                assert gui.u.PostMessageW(handle, 0x101, vk, flags | (3 << 30))
        gui.drain_keys(ed.tid)


def rapid_navigation():
    rows = ["SIMFLUXalpha", "SIMFLUXbaker", "SIMFLUXcosmo", "SIMFLUXdelta", "SIMFLUXevery",
            r"X\textbf{MM}Y", "ABC{MM}DDD", r"\textit{MMMMM}N", "ZofficeMi"]
    body = "\\large\n" + "\n".join(r"\noindent " + row + r"\par" for row in rows)
    cases = [
        ("SIMFLUXalpha", [39]*3 + [40]*4, 4, "SIM7FLUXevery"),
        ("SIMFLUXevery", [39]*2 + [38]*4, 0, "SI7MFLUXalpha"),
        ("SIMFLUXalpha", [39]*3 + ([40]*4 + [38]*4)*7, 0, "SIM7FLUXalpha"),
        ("SIMFLUXalpha", ([39]*9 + [37]*9)*8 + [39]*3, 0, "SIM7FLUXalpha"),
        ("XMMY", ([39]*4 + [37]*4)*8 + [39]*2, 5, r"X\textbf{M7M}Y"),
        ("ABCMMDDD", ([39]*7 + [37]*7)*8 + [39]*4, 6, "ABC{M7M}DDD"),
        ("MMMMMN", [39]*5 + [37]*2, 7, r"\textit{MMM7MM}N"),
        ("Zo", [39]*8 + [37]*2, 8, "Zoffic7eMi"),
    ]
    with gui.opened(body, PREAMBLE) as ed:
        views.view(ed, "Document")
        original = gui.document(body, PREAMBLE)
        path = ed.folder / "main.tex"
        for needle, keys, row, expected in cases:
            ed.click_text(needle)
            repeat_keys(ed, keys)
            gui.type_text(ed.tid, "7")
            views.wait_text(path, lambda v: v == original.replace(rows[row], expected), expected)
            gui.key(ed.tid, ord("Z"), gui.CONTROL)
            views.wait_text(path, lambda v: v == original, "Undo")
            time.sleep(.2)
        print("PASS", sum(len(case[1]) for case in cases), "rapid arrow presses")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, default=Path("build/review/caret-navigation"))
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    gui.case = "caret-navigation"
    run()
    rapid_navigation()
