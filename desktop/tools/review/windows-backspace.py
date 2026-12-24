"""Check deletion frames during bursts and the handoff from local text to TeX."""
import argparse
import importlib
import os
from pathlib import Path
import time
from unittest.mock import patch

from windows_gui import grab, until

flow = importlib.import_module("windows-flow")
gui, views, latency = flow.gui, flow.views, flow.latency


def check(name, preamble, slow=False):
    gui.case = name
    phrase = "Erase several words"
    body = r"\noindent An example. " + phrase + "Z"
    trace = gui.output / (name + ".trace")
    env = {"GOATEX_TRACE": str(trace)}
    if slow:
        # A process per pass gives older pages time to race the next edit.
        env["GOATEX_RESIDENT"] = "0"
    with patch.dict(os.environ, env), gui.opened(body, preamble) as ed:
        views.view(ed, "Document")
        glyphs = ed.glyphs()
        text = "".join(g[0] for g in glyphs)
        _, end, y = glyphs[text.index("Z")]
        _, start, _ = glyphs[text.index("Anexample")]
        ed.click_text("Z")
        with latency.capture(ed, canvas_only=True) as sample:
            def right_edge():
                w = end+35-start
                pixels = sample(start, y-10, end+35, y+10)[::4]
                return max(i % w for i, v in enumerate(pixels) if v < 135)
            edges = [right_edge()]
            for chunk in (" words", " several", "Erase"):
                flow.input_burst(ed, [8]*len(chunk))
                edges.append(right_edge())
                if edges[-1] >= edges[-2]-4:
                    grab(ed.frame, gui.output / (name + "-flash.png"))
                    raise AssertionError((name, chunk, "Deleted text still visible", edges))
            deadline = time.monotonic()+.45
            while time.monotonic() < deadline:
                edges.append(right_edge())
                time.sleep(.005)
            expected = gui.document(body.replace(phrase+"Z", "Z"), preamble)
            views.wait_text(ed.folder / "main.tex", lambda s: s == expected, "Backspace burst")
            until(lambda: "Anexample.Z" in "".join(g[0] for g in ed.glyphs()))
            edges.append(right_edge())
            assert max(edges[3:]) <= edges[3]+4, ("Earlier text flashed back", edges)
            predictions = sum(line.endswith(" predicted") for line in trace.read_text().splitlines())
            assert predictions == len(phrase), ("Deletion lost its local preview", predictions)
            print("PASS", name, "right edge in pixels", edges, flush=True)


def selected_word(wrapped):
    gui.case = name = "wrapped" if wrapped else "selection"
    word = "M" * (34 if wrapped else 8)
    body = r"\raggedright\noindent An example. " + word
    trace = gui.output / (name + ".trace")
    with patch.dict(os.environ, GOATEX_TRACE=str(trace)), gui.opened(
            body, preferences="doubleClickSwitchesView=0\n") as ed:
        views.view(ed, "Document")
        before = ed.pages()
        glyphs = ed.glyphs()
        text = "".join(g[0] for g in glyphs)
        _, x, y = glyphs[text.index(word)]
        assert (y != glyphs[text.index("Anexample")][2]) == wrapped
        ed.click_text(word, twice=True)
        with latency.capture(ed, canvas_only=True) as sample:
            def ink():
                return sum(v < 150 for v in sample(x+20, y-7, x+90, y+7)[2::4])
            assert ink() > 45
            flow.input_burst(ed, [8])
            frames = [ink()]
            deadline = time.monotonic()+.45
            while time.monotonic() < deadline:
                frames.append(ink())
            assert max(frames) < 10, ("Deleted word returned", frames)
        undo = importlib.import_module("windows-undo")
        undo.check(ed, gui.document(body.replace(word, "")), changed=before)
        if wrapped:
            # A paragraph-only redraw covering just the first line would
            # expose the previous second line for one frame between samples.
            assert "spliced page 1" not in trace.read_text()
        undo.shortcut(ed)
        undo.check(ed, gui.document(body), before)
        print("PASS", name, "Backspace and undo", frames, flush=True)


def formula_boundary():
    gui.case = "formula-boundary"
    body = r"\noindent An example. $x$wordsZ"
    with patch.dict(os.environ, GOATEX_RESIDENT="0"), gui.opened(body) as ed:
        views.view(ed, "Document")
        glyphs = ed.glyphs()
        text = "".join(g[0] for g in glyphs)
        _, x, y = glyphs[text.index("wordsZ")]
        ed.click_text("Z")
        with latency.capture(ed, canvas_only=True) as sample:
            def ink():
                return sum(v < 135 for v in sample(x+22, y-9, x+59, y+9)[::4])
            assert ink() > 25
            # The first five keys are predictable. Removing the formula
            # needs TeX, but must never bring back the five erased letters.
            flow.input_burst(ed, [8]*6)
            deadline = time.monotonic()+.5
            while time.monotonic() < deadline:
                assert ink() < 5, "Previous text returned at a formula boundary"
        expected = gui.document(body.replace("$x$words", ""))
        views.wait_text(ed.folder / "main.tex", lambda s: s == expected, "Backspace over formula")
        print("PASS deleting through a formula boundary", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    formula_boundary()
    selected_word(True)
    selected_word(False)
    check("slow", "", True)
    check("plain", "")
    check("times", flow.PREAMBLE)
