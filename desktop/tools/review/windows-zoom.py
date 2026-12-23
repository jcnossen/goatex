"""Time forced Windows document paints during full and fractional Ctrl-wheel zoom."""
import argparse
import importlib
from pathlib import Path
from statistics import median
from time import perf_counter, sleep

from windows_gui import C, W, dimensions, grab, u

caret = importlib.import_module("windows-caret")
gui, latency = caret.gui, caret.latency
u.GetScrollPos.argtypes = [W.HWND, C.c_int]


def check():
    body = (r"The precision of SIMFLUX measurements depends on intensity $I=I_0 e^{-x}$ and noise. "
            r"Overlapping fluorophores move together across the image. ") * 20
    with gui.opened(body, caret.PREAMBLE + "\\usepackage[T1]{fontenc}\n\\usepackage{mathptmx}\n") as ed:
        caret.views.view(ed, "Document")
        x, y, w, h = dimensions(ed.canvas)
        px, py = w // 2, h // 2
        point = ((y + py) << 16) | (x + px)

        def position():
            return tuple(u.GetScrollPos(ed.canvas, axis) for axis in (0, 1))

        def wheel(step):
            u.SendMessageW(ed.canvas, 0x20A, ((step & 65535) << 16) | 8, point)
            latency.redraw(ed.canvas)

        def sweep(delta, count):
            times, offsets = [], []
            with gui.keyboard_state(ed.tid, gui.CONTROL):
                for step in [delta] * count + [-delta] * count:
                    start = perf_counter()
                    wheel(step)
                    times.append(1000 * (perf_counter() - start))
                    offsets.append(position())
            print(f"{delta} units, {len(times)} paints, median {median(times):.1f} ms, "
                  f"p95 {sorted(times)[int(.95 * len(times))]:.1f} ms, peak scroll {max(offsets)}", flush=True)
            sleep(.4)
            assert position() == (0, 0), position()
            return offsets

        with latency.capture(ed) as sample:
            original = sample()
            full = sweep(120, 6)
            assert sample() == original
            small = sweep(12, 60)
            assert sample() == original
            assert len(set(small[:60])) == 60 and small[59] == full[5], small[:10]
            for i, (sx, sy) in enumerate(small[:60], 1):
                assert abs(sx - (px - 22)*i/40) <= 1 and abs(sy - (py - 20)*i/40) <= 1, (i, sx, sy)
            grab(ed.frame, gui.output / "zoom-restored.png")
            # At the same anchor, settling must replace the stretched preview
            # with a fresh rendering, then keep those pixels on later paints.
            with gui.keyboard_state(ed.tid, gui.CONTROL):
                wheel(120)
                preview = sample()
            sleep(.5)
            sharp = sample()
            assert position() == full[0] and preview != sharp and sharp != original
            latency.redraw(ed.canvas)
            assert sample() == sharp
            print("PASS anchored zoom, restored pixels and sharp redraw")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, default=Path("build/review/zoom"))
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    gui.case = "zoom"
    check()
