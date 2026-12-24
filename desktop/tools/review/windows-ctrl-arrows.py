"""Exercise Ctrl+Arrow in the Windows document, including a pending TeX pass."""
import argparse
import importlib
import os
from pathlib import Path
import random
from unittest.mock import patch

from windows_gui import dimensions, grab, u, until

flow = importlib.import_module("windows-flow")
gui, views, latency = flow.gui, flow.views, flow.latency
undo = importlib.import_module("windows-undo")
LEFT, UP, RIGHT, DOWN = 37, 38, 39, 40


def position(ed):
    # The native IME follows the destination in client pixels, including
    # selections. Cross-check this with actual caret ink and typed text below.
    x, y = dimensions(gui.focus(ed.tid))[:2]
    a, b = dimensions(ed.canvas)[:2]
    return x - a - 4, y - b - 4


def arrows(ed, keys, extend=False, repeat=False):
    handle = gui.focus(ed.tid)
    with gui.keyboard_state(ed.tid, gui.CONTROL | (gui.SHIFT if extend else 0)):
        for i, vk in enumerate(keys):
            flags = 1 | (u.MapVirtualKeyW(vk, 0) << 16) | (1 << 24)
            if repeat and i and keys[i-1] == vk:
                flags |= 1 << 30
            assert u.PostMessageW(handle, 0x100, vk, flags)
            if not repeat or i+1 == len(keys) or keys[i+1] != vk:
                assert u.PostMessageW(handle, 0x101, vk, flags | (3 << 30))
            if not repeat:
                gui.drain_keys(ed.tid)
                yield position(ed)
        if repeat:
            gui.drain_keys(ed.tid)
            yield position(ed)


def check_positions(ed, words, label, forward=RIGHT, backward=LEFT):
    glyphs = ed.glyphs()
    text = "".join(g[0] for g in glyphs)
    targets = [glyphs[text.index(w)][1:] for w in words]
    width = dimensions(ed.canvas)[2]
    rng = random.Random(714)
    counts = [0, 0]

    def check(i, actual):
        x, y = targets[i]
        ax, ay = actual
        assert abs(ax-x) <= 6 and abs(ay-y) <= 10, (label, counts, words[i], (x, y), actual)
        counts[0] += 1

    with latency.capture(ed, canvas_only=True) as sample:
        def line(y):
            return sample(0, y-9, width, y+6)[::4]
        clean = {y: line(y) for _, y in targets}
        ed.click_text(words[0])
        last = len(words)-1
        steps = list(range(1, last+1)) + list(range(last-1, -1, -1))
        keys = [forward]*last + [backward]*last
        for i, actual in zip(steps, arrows(ed, keys)):
            check(i, actual)
            x, y = targets[i]
            now = line(y)
            old = clean[y]
            ink = [sum(old[k::width])-sum(now[k::width]) for k in range(x-9, x+9)]
            assert sum(ink) > 250, (label, "missing ink", words[i], actual)
            center = sum((x-9+k+.5)*w for k, w in enumerate(ink))/sum(ink)
            assert abs(center-actual[0]) < 2, (label, words[i], center, actual)
            counts[1] += 1
        grab(ed.frame, gui.output / (label + ".png"))

    # Most key sequences reverse direction away from an endpoint. Check each
    # intermediate destination, also when the selection crosses its anchor.
    for extend in (False, True):
        start = last//2
        ed.click_text(words[start])
        i = start
        path, keys = [], []
        for _ in range(240):
            step = 1 if i == 0 else -1 if i == last else rng.choice((-1, 1))
            i += step
            path.append(i)
            keys.append(forward if step > 0 else backward)
        for i, actual in zip(path, arrows(ed, keys, extend)):
            check(i, actual)
    ed.click_text(words[0])
    for _ in range(3):
        for vk, i in ((forward, last), (backward, 0)):
            check(i, list(arrows(ed, [vk]*last, repeat=True))[0])
    print("PASS", label, counts[0]-6+6*last, "moves,", counts[1], "caret ink checks", flush=True)


def words_case(label, preamble):
    gui.case = label
    words = [f"Map{i:03}" for i in range(72)]
    styles = ["{}", r"\textbf{{{}}}", r"\emph{{{}}}", r"\texttt{{{}}}", r"\textsf{{{}}}",
              r"\underline{{{}}}", r"\mbox{{{}}}", r"{{{}}}", r"\textit{{{}}}"]
    tokens = [styles[i % len(styles)].format(word) for i, word in enumerate(words)]
    body = "".join("\\noindent " + ", ".join(tokens[i:i+6]) + ".\\par\n" for i in range(0, len(tokens), 6))
    with gui.opened(body, preamble) as ed:
        views.view(ed, "Document")
        check_positions(ed, words, label)
        assert (ed.folder/"main.tex").read_bytes() == gui.document(body, preamble).encode()


def paragraphs():
    gui.case = "paragraphs"
    body = r"""\noindent Alpha quiet meadow beside \textbf{bold} river.\par
\noindent Beta continues % \par
on the next source line.

\noindent Gamma $x^2$ forest at sunset.\par
\noindent Delta tree and stone.
\begin{itemize}
\item Earth winds.
\item Frost and rain.
\item Garden soil.
\end{itemize}

\noindent Hill trail.\par
\noindent Island wave.
"""
    starts = "Alpha Beta Gamma Delta Earth Frost Garden Hill Island".split()
    with gui.opened(body, flow.PREAMBLE) as ed:
        views.view(ed, "Document")
        check_positions(ed, starts, "paragraphs", DOWN, UP)
        # The anchor must remain fixed when selecting a word in reverse.
        original = gui.document(body, flow.PREAMBLE)
        before = ed.pages()
        ed.click_text("meadow")
        gui.key(ed.tid, LEFT, gui.CONTROL | gui.SHIFT)
        gui.type_text(ed.tid, "new ")
        undo.check(ed, original.replace("quiet ", "new "), changed=before)
        undo.shortcut(ed)
        undo.check(ed, original, before)
        print("PASS backward Ctrl+Shift selection, replacement and undo", flush=True)


def mixed():
    gui.case = "mixed"
    body = r"""\noindent Start $M$\textbf{Bold} tail \emph{green} year.\par
\noindent River \LaTeX{} text~\cite{abc} after \ref{sec:site} end.\par
\noindent Extra \(x_i^2\) plus $\mathbf{\Sigma}_N$ example.
\section{Heading}\label{sec:site}
\noindent Office with M\"{o}ln and caf\'{e} garden.
\begin{thebibliography}{1}
\bibitem{abc} A paper.
\end{thebibliography}
"""
    with gui.opened(body, flow.PREAMBLE) as ed:
        views.view(ed, "Document")
        ed.click_text("Start")
        # Word boundaries on both sides of math, citations, refs and logos.
        # The end of $M$ and the start of Bold occupy a single printed gap.
        stops = list(arrows(ed, [RIGHT]*29 + [LEFT]*29))
        assert all(a != b for a, b in zip(stops, stops[1:])), stops
        assert stops[:28] == list(reversed(stops[29:-1])), stops
        glyphs = ed.glyphs()
        text = "".join(g[0] for g in glyphs)
        for step, word in [(3, "tail"), (6, "River"), (9, "text"), (12, "after"),
                           (16, "Extra"), (19, "plus"), (22, "example"), (23, "Heading"),
                           (25, "with"), (27, "and"), (29, "garden")]:
            x, y = glyphs[text.index(word)][1:]
            ax, ay = stops[step-1]
            assert abs(ax-x) <= 6 and abs(ay-y) <= 10, (step, word, (x, y), (ax, ay))
        print("PASS 58 moves across adjacent formatting, math, citations, references and accents", flush=True)


def figure_jump(kind):
    gui.case = "figure-" + kind
    figures = importlib.import_module("figures-windows")
    doc = gui.document("First jump.", "\\usepackage{graphicx}\n").replace(
        "Second page stays stable.",
        r"\vspace*{180pt}\noindent\includegraphics[page=2,width=.8\linewidth]{panel.pdf}\par Second jump.")
    if kind == "png":
        doc = doc.replace("page=2,", "").replace("panel.pdf", "panel.png")
    image = figures.blue_panel() if kind == "png" else figures.pdf_panel()
    with gui.opened(extra_files={"main.tex": doc, "panel." + kind: image}) as ed:
        views.view(ed, "Document")
        with latency.capture(ed, canvas_only=True) as sample:
            def blue():
                return sample().count(bytes((203, 116, 39))) > 9000
            assert not blue()
            ed.click_text("First")
            gui.key(ed.tid, DOWN, gui.CONTROL)
            until(blue)
            gui.key(ed.tid, UP, gui.CONTROL)
            until(lambda: not blue())
            print("PASS", kind, "figure visible after a cross-page paragraph jump", flush=True)


def pending():
    gui.case = "pending"
    # Keep TeX busy long enough to send the entire burst before it publishes.
    slow = r"\newcount\slow\slow=2400000\loop\advance\slow by -1\ifnum\slow>0\repeat"
    body = r"""\noindent Alpha quiet meadow beside \textbf{bold} river.\par
\noindent Beta $x+y$ water \emph{green} valley.\par
\noindent Gamma rain forest at sunset.\par
\noindent Delta tree and stone.
""" + slow
    trace = gui.output/"pending.trace"
    with patch.dict(os.environ, GOATEX_RESIDENT="0", GOATEX_TRACE=str(trace)), gui.opened(body) as ed:
        views.view(ed, "Document")
        glyphs = ed.glyphs()
        text = "".join(g[0] for g in glyphs)
        _, bold_x, bold_y = glyphs[text.index("bold")]
        ed.click_text("quiet", 2)
        flow.input_burst(ed, [ord("J")])
        keys = [RIGHT]*8 + [LEFT]*6 + [DOWN]*2 + [UP]*2 + [RIGHT]*4
        points = list(arrows(ed, keys))
        flow.input_burst(ed, [ord("K")])
        log = trace.read_text()
        assert "up to date" not in log[log.rindex(" edit\n", 0, log.rindex(" edit\n")):]
        assert all(a != b for a, b in zip(points, points[1:])), ("stalled", points)
        assert points[1] == points[13] and points[2] == points[-1], points
        # A short paragraph below this line cannot dictate its wrap width.
        x, y = points[2]
        assert abs(bold_x-x) < 12 and abs(bold_y-y) < 10, ("spurious wrap", points)
        expected = body.replace("quiet", "qujiet").replace("{bold}", "{kbold}")
        views.wait_text(ed.folder/"main.tex", lambda s: s == gui.document(expected), "Insertion during TeX")
        print("PASS", len(keys), "Ctrl+Arrows and exact insertion while typesetting", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    pending()
    for kind in ("pdf", "png"):
        figure_jump(kind)
    mixed()
    paragraphs()
    words_case("cm", flow.caret.PREAMBLE)
    words_case("times", flow.PREAMBLE)
