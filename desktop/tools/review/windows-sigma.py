"""Verify Greek capitals in Times equations on a private Windows desktop."""
import argparse
import importlib
from pathlib import Path
import tempfile

from templates import verify
from windows_gui import grab

gui = importlib.import_module("windows-editing")
views = importlib.import_module("windows-views")
greek = r"\Gamma\Delta\Theta\Lambda\Xi\Pi\Sigma\Upsilon\Phi\Psi\Omega"
preamble = r"""\usepackage{amsmath,amsfonts,amssymb}
\usepackage{mathptmx,helvet}
\usepackage[T1]{fontenc}
"""
body = r"""\Large
\noindent Plain $""" + greek + r"""$\par
\noindent Bold $\mathbf{""" + greek + r"""}$\par
\noindent Test $\mathbf{\Sigma}_N=\mathbf{L}\mathbf{L}^\top$ and $\mathbf{\Sigma}_N^{-1}$.
"""


def check_glyphs(data):
    assert b"missing glyph" not in data
    rows = [line.split() for line in data.decode(errors="replace").splitlines() if line.strip()]
    fonts = {r[1]: r[3] for r in rows if r[0] == "F"}
    active = pending = None
    found = []
    for row in rows:
        if row[0] == "f":
            active = fonts[row[1]]
        elif row[0] == "t" and fonts[row[1]] == "ptmb7t":
            pending = int(row[2])
        elif row[0] == "C" and pending is not None:
            assert active == ("cmbx10" if pending <= 10 else "ptmb8r"), (active, pending)
            assert int(row[1]) == pending
            found.append(pending)
            pending = None
    assert found == list(range(11)) + [6, 76, 76, 6], found


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    gui.case = "sigma"
    with gui.opened(body, preamble) as ed:
        views.view(ed, "Document")
        grab(ed.frame, gui.output / "sigma.png")
        data = (ed.state.parent / "dl" / (ed.pages()[0] + ".gdl")).read_bytes()
        (gui.output / "sigma.gdl").write_bytes(data)
        check_glyphs(data)
    with tempfile.TemporaryDirectory() as work:
        source = Path(work) / "fixture"
        source.mkdir()
        (source / "main.tex").write_text(gui.document(body, preamble), encoding="utf-8")
        print(verify(args.bin.resolve(), source, Path(work), True))
        pdf = (Path(work) / "state/main.pdf").read_bytes()
        (gui.output / "sigma.pdf").write_bytes(pdf)
        log = (Path(work) / "state/main.log").read_bytes()
        assert b"cmbx10.pfb" in b"".join(log.split()), "PDF did not load the bold Greek outlines"
