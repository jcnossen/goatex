"""Check Windows reading and typing across short lines, citations, indents and horizontal wheel input."""
import argparse
import importlib
import os
from pathlib import Path
import statistics
import time
from unittest.mock import patch

from windows_gui import C, W, dimensions, grab, u, until

caret = importlib.import_module("windows-caret")
gui, views, latency = caret.gui, caret.views, caret.latency
u.GetScrollPos.argtypes = [W.HWND, C.c_int]

PREAMBLE = caret.PREAMBLE + "\\usepackage[T1]{fontenc}\n\\usepackage{mathptmx,helvet,microtype}\n"
BODY = r"""\large
\noindent Measuring the precision of SIMFLUX in this study.\par
\noindent Hi.\par
{\spaceskip=34pt \noindent Huge word gap then another.\par}
\noindent\hspace*{16pt}Long lines resume after an indentation.\par
\noindent References\textsuperscript{5} and measurements are nearby.\par
\noindent Reading several lines near a citation~\cite{abc} is possible.\par
\noindent Measuring the precision of SIMFLUX at the end.\par
\begin{thebibliography}{1}
\bibitem{abc} A paper.
\end{thebibliography}
"""


def input_burst(ed, keys):
    handle = gui.focus(ed.tid)
    with gui.keyboard_state(ed.tid, 0):
        for key in keys:
            flags = 1 | (u.MapVirtualKeyW(key, 0) << 16)
            if key in (37, 38, 39, 40, 46):
                flags |= 1 << 24
            assert u.PostMessageW(handle, 0x100, key, flags)
            assert u.PostMessageW(handle, 0x101, key, flags | (3 << 30))
            # WM_CHAR is appended to the posted-message queue. Flush it before
            # another key can overtake the current character.
            gui.drain_keys(ed.tid)


def vertical(ed):
    glyphs = ed.glyphs()
    text = "".join(g[0] for g in glyphs)
    lines = ["SIMFLUXin", "Hi.", "Hugeword", "Longlines", "References", "Reading", "SIMFLUXat"]
    ys = [glyphs[text.index(s)][2] for s in lines]
    width = dimensions(ed.canvas)[2]
    with latency.capture(ed) as sample:
        def strip(y):
            return sample(0, y - 9, width, y + 6)[::4]

        clean = {y: strip(y) for y in ys}

        def position(row):
            y = ys[row]
            old, now = clean[y], strip(y)
            weights = [sum(old[x::width]) - sum(now[x::width]) for x in range(width)]
            assert sum(weights) > 250, ("Missing caret on expected line", row)
            return sum((x + .5) * w for x, w in enumerate(weights)) / sum(weights)

        ed.click_text("SIMFLUXin")
        input_burst(ed, [39] * 3)
        start = position(0)
        previous = 0
        for row in [*range(1, len(lines)), *range(len(lines) - 2, -1, -1)]:
            gui.key(ed.tid, 40 if row > previous else 38)
            previous = row
            x = position(row)
            if row == 1:
                assert x < start - 60, ("Short line should clamp to its end", x, start)
            elif row == 2:
                # The nearest edge of a 34 pt word space can be 17 pt away.
                # The next Down must reach the next baseline, not a second
                # word on this line mistaken for the start of a new column.
                assert abs(x - start) < 35, ("Wide space changed columns", row, x, start)
            else:
                assert abs(x - start) < 10, ("Preferred column was lost", row, x, start)
        assert abs(position(0) - start) < 1
        grab(ed.frame, gui.output / "flow-return.png")
        print("PASS vertical caret across indented and short lines, raised text and citation", flush=True)


def edit(ed):
    original = gui.document(BODY, PREAMBLE)
    path = ed.folder / "main.tex"
    before = ed.pages()
    ed.click_text("SIMFLUXin")
    input_burst(ed, [39] * 3 + [ord("7")] * 10 + [37] * 5 + [8] * 5 + [46] * 5 + [ord("8")])
    expected = original.replace("SIMFLUX", "SIM8FLUX", 1)
    views.wait_text(path, lambda v: v == expected, "Rapid insertion, arrow, Backspace and Delete")
    until(lambda: ed.pages() != before)
    gui.key(ed.tid, 8)
    views.wait_text(path, lambda v: v == original, "Restoring the original text")
    until(lambda: ed.pages() == before)
    print("PASS 29-key edit burst and exact source and page restoration", flush=True)


def horizontal(ed):
    cx, cy, width, height = dimensions(ed.canvas)
    point = ((cy + height // 2) << 16) | (cx + width // 2)

    def wheel(message, amount, modifiers=0, repeat=1):
        mask = {0: 0, gui.CONTROL: 8, gui.SHIFT: 4}[modifiers]
        with gui.keyboard_state(ed.tid, modifiers):
            for _ in range(repeat):
                u.SendMessageW(ed.canvas, message, ((amount & 65535) << 16) | mask, point)
        latency.redraw(ed.canvas)

    def scroll():
        return tuple(u.GetScrollPos(ed.canvas, axis) for axis in (0, 1))

    wheel(0x20A, 120, gui.CONTROL, 3)
    time.sleep(.5)
    x, y = scroll()
    assert x > 40 and y > 0
    with latency.capture(ed) as sample:
        before = sample()
        for msg, amount, mods, count in [(0x20A, -120, gui.SHIFT, 1), (0x20E, 120, 0, 1),
                                         (0x20E, 1, 0, 120), (0x20A, -1, gui.SHIFT, 120)]:
            wheel(msg, amount, mods, count)
            moved = scroll()
            assert moved == (x + 40, y), (msg, amount, count, moved, (x + 40, y))
            assert sample() != before
            wheel(msg, -amount, mods, count)
            assert scroll() == (x, y)
            assert sample() == before
    print("PASS native and Shift-wheel horizontal input, full and fractional deltas", flush=True)


def live_markup():
    # No pause for the new page between inserting a character and navigating.
    # Each arrow must traverse a printed character, never a hidden command.
    for markup, target, key, steps, result in [
        (r"X\textbf{MM}Y", "XMMY", 39, 2, r"7X\textbf{M8M}Y"),
        (r"X\emph{MM}Y", "XMMY", 39, 4, r"7X\emph{MM}Y8"),
        (r"X\textbf{MM}Y", "Yand", 37, 2, r"X\textbf{M8M}7Y"),
    ]:
        body = markup + " and words."
        with gui.opened(body, PREAMBLE) as ed:
            views.view(ed, "Document")
            ed.click_text(target)
            input_burst(ed, [ord("7")] + [key] * steps + [ord("8")])
            expected = gui.document(body.replace(markup, result), PREAMBLE)
            views.wait_text(ed.folder / "main.tex", lambda v: v == expected, "Editing across formatting")
    print("PASS rapid edits across markup in both directions", flush=True)


def live_vertical():
    body = r"""\noindent XAlphabet one line.\par
\noindent XAlphabet second line.\par
\noindent XAlphabet third line."""
    for moves, expected in [
        ([40], ("7XAlphabet one", "X8Alphabet second")),
        ([40, 38], ("78XAlphabet one", "XAlphabet second")),
    ]:
        with gui.opened(body, PREAMBLE) as ed:
            views.view(ed, "Document")
            ed.click_text("XAlphabet")
            input_burst(ed, [ord("7"), *moves, ord("8")])
            result = body.replace("XAlphabet one", expected[0]).replace("XAlphabet second", expected[1])
            views.wait_text(ed.folder / "main.tex", lambda v: v == gui.document(result, PREAMBLE),
                            "Vertical navigation immediately after insertion")
    print("PASS rapid vertical edits stay in prose after hidden line commands", flush=True)


def columns():
    prefix = "\\twocolumn\n\\large\n"
    rows = [r"\noindent SIMFLUX " + number + r" measurements.\par"
            for number in ("one", "two", "three", "four", "five", "six", "seven", "eight")]
    body = prefix + "\n".join(rows[:4] + [r"\newpage"] + rows[4:])
    with gui.opened(body, PREAMBLE) as ed:
        views.view(ed, "Document")
        glyphs = ed.glyphs()
        text = "".join(g[0] for g in glyphs)
        # Compare actual stroke pixels immediately after M on each line of
        # each column. The first line of the second column is above the last
        # line of the first column and must still be the next Down target.
        points = [(x - 3, y) for i, (_, x, y) in enumerate(glyphs) if text[i-3:i+4] == "SIMFLUX"]
        assert len(points) == 8 and points[4][0] > points[3][0] + 250
        with latency.capture(ed) as sample:
            def at(x, y):
                return sample(x - 3, y - 9, x + 3, y + 6)[::4]

            clean = [at(x, y) for x, y in points]
            ed.click_text("SIMFLUXone")
            input_burst(ed, [39] * 3)
            for i in range(8):
                if i:
                    input_burst(ed, [40])
                assert sum(clean[i]) - sum(at(*points[i])) > 250, ("Column stop", i)
            for i in range(6, -1, -1):
                input_burst(ed, [38])
                assert sum(clean[i]) - sum(at(*points[i])) > 250, ("Reverse column stop", i)
    print("PASS Down and Up through two columns preserve position after M", flush=True)

    body = prefix + (
        r"\noindent With the current arrangement we can measure a local target in our small experiment. "
        "This is the next sentence about the shape and brightness of several targets. "
        "The next sentence carries on in the narrow column of the text. "
        "An accurate measurement of the sample is within range.\\par\n"
        "\\newpage\n"
        r"\noindent This column should remain stable while typing at the left. "
        "Inserted words should stay within bounds, even if they must move to the next line.\\par\n"
    )
    trace = gui.output / "typing.trace"
    with patch.dict(os.environ, GOATEX_TRACE=str(trace)), gui.opened(body, PREAMBLE) as ed:
        views.view(ed, "Document")
        glyphs = ed.glyphs()
        text = "".join(g[0] for g in glyphs)
        _, x, y = glyphs[text.index("Thiscolumn")]
        bottom = glyphs[text.index("range.")][2] + 70
        with latency.capture(ed) as sample:
            def right_column():
                return sample(x - 10, y - 18, x + 100, bottom)

            before = right_column()
            ed.click_text("canmeasure")
            input_burst(ed, [ord("P")])
            assert right_column() == before, "Live edit changed pixels in the untouched column or gutter"
            phrase = "precisely resolving moving objects "
            input_burst(ed, [ord(c) for c in phrase[1:].upper()])
            assert right_column() == before, "Word wrapping changed the second column"
            expected = gui.document(body.replace("can measure", phrase+"can measure"), PREAMBLE)
            views.wait_text(ed.folder / "main.tex", lambda s: s == expected, "Two-column insertion")
    # Measure inside the application. Windows PrintWindow itself can take
    # several frames. Check coverage independently of the test host's speed.
    times = []
    start = None
    for line in trace.read_text().splitlines():
        stamp, event = line.split(" ", 1)
        if event == "type":
            start = float(stamp)
        elif event == "predicted" and start is not None:
            times.append(float(stamp) - start)
            start = None
    assert len(times) == len(phrase), ("Missing local echo", len(times), len(phrase))
    print(f"PASS {len(times)} predicted keys stayed in the active column, "
          f"median input to paint {statistics.median(times):.1f} ms", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, default=Path("build/review/flow"))
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    gui.case = "flow"
    with gui.opened(BODY, PREAMBLE) as ed:
        views.view(ed, "Document")
        vertical(ed)
        edit(ed)
        horizontal(ed)
    live_markup()
    live_vertical()
    columns()
