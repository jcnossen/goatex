"""Time native paint and editing in an isolated Windows copy of Simcode.

python tools/review/windows-latency.py build/win --out build/review/latency
"""
import argparse
from contextlib import contextmanager
import hashlib
import importlib
import json
import math
import os
from pathlib import Path
import shutil
import statistics
import struct
import subprocess
from time import perf_counter as now, sleep

from windows_gui import C, W, Process, Startup, dimensions, g, grab, k, u, until, windows

gui = importlib.import_module("windows-editing")
u.RedrawWindow.argtypes = [W.HWND, C.c_void_p, W.HANDLE, W.UINT]
u.RedrawWindow.restype = W.BOOL
g.CreateDIBSection.argtypes = [W.HDC, C.c_void_p, W.UINT, C.POINTER(C.c_void_p), W.HANDLE, W.DWORD]
g.CreateDIBSection.restype = W.HBITMAP


class Editor(gui.Editor):
    def pages(self):
        return [row.split()[0] for row in self.state.read_text().splitlines() if row.strip()]

    def first_page(self):
        # A progressive render can publish page one while later pages are
        # still being assembled. Never wait on the remaining manifest here.
        try:
            with self.state.open("rb") as manifest:
                first = manifest.readline()
            parts = first.split()
            return parts[0] if first.endswith(b"\n") and parts else None
        except OSError:
            return None


@contextmanager
def native_copy(project):
    with gui.temporary_folder() as work:
        copy = Path(work) / "Simcode"
        shutil.copytree(project, copy, ignore=shutil.ignore_patterns(".git", ".review", ".claude"), symlinks=True)
        assert not any(p.is_symlink() or p.is_junction() for p in copy.rglob("*"))
        os.environ.update(TEMP=work, TMP=work, GOATEX_REVIEW="1")
        si = Startup()
        si.cb = C.sizeof(si)
        si.desktop = gui.desktop_name
        proc = Process()
        command = C.create_unicode_buffer(subprocess.list2cmdline([str(gui.exe), str(copy)]))
        assert k.CreateProcessW(str(gui.exe), command, None, None, False, 0, None, str(copy),
                                C.byref(si), C.byref(proc))
        try:
            frame = until(lambda: next((h for h, _, t in windows(desk=gui.desktop)
                                        if t == "GOATeX - Simcode" and u.IsWindowVisible(h)), None))
            assert u.GetWindowThreadProcessId(frame, None) == proc.tid
            u.SetForegroundWindow(frame)
            bounds = W.RECT()
            u.GetWindowRect(frame, C.byref(bounds))
            _, _, w, h = dimensions(frame)
            u.SetWindowPos(frame, None, 12, 12, 1440 + bounds.right - bounds.left - w,
                           900 + bounds.bottom - bounds.top - h, 0)
            until(lambda: dimensions(frame)[2:] == (1440, 900))
            def ready():
                labels = [t for _, _, t in windows(parent=frame)]
                assert not any("failed" in t.lower() or t.startswith("!") for t in labels), labels
                return "13 pages" in labels
            until(ready)
            gui.click(next(h for h, _, t in windows(parent=frame) if t == "Split"))
            state = next(Path(work).glob("goatex-*/state/pages"))
            sleep(.4)
            ed = Editor(frame, proc.tid, copy, state)
            try:
                yield ed
            except Exception:
                grab(frame, gui.output / "failed.png")
                raise
        finally:
            k.TerminateProcess(proc.process, 0)
            k.WaitForSingleObject(W.HANDLE(proc.process), 5000)
            k.CloseHandle(proc.thread)
            k.CloseHandle(proc.process)


@contextmanager
def capture(ed, *, canvas_only=False):
    """Render the real window into a persistent DIB without PNG compression."""
    x, y, w, h = dimensions(ed.canvas)
    window = ed.canvas if canvas_only else ed.frame
    fx, fy, width, height = dimensions(window)
    dc = u.GetDC(window)
    mem = g.CreateCompatibleDC(dc)
    info = C.create_string_buffer(struct.pack("<IiiHHIIiiII", 40, width, -height, 1, 32, 0, 0, 0, 0, 0, 0))
    bits = C.c_void_p()
    bmp = g.CreateDIBSection(dc, info, 0, C.byref(bits), None, 0)
    assert bmp and bits.value
    old = g.SelectObject(mem, bmp)
    def sample(left=45, top=90, right=w-45, bottom=h-50):
        assert 0 <= left < right <= w and 0 <= top < bottom <= h
        assert u.PrintWindow(window, mem, 3)
        g.GdiFlush()
        start = bits.value + 4 * ((y - fy + top) * width + x - fx + left)
        return b"".join(C.string_at(start + 4 * i * width, (right - left) * 4) for i in range(bottom - top))
    try:
        yield sample
    finally:
        g.SelectObject(mem, old)
        g.DeleteObject(bmp)
        g.DeleteDC(mem)
        u.ReleaseDC(window, dc)


def redraw(canvas):
    # RDW_INVALIDATE | RDW_NOCHILDREN | RDW_UPDATENOW, with a synchronous
    # cross-thread barrier so dispatch time is included on the private desktop.
    assert u.RedrawWindow(canvas, None, None, 0x101 | 0x40)
    u.SendMessageW(canvas, 0, 0, 0)


def scroll(canvas, code):
    u.SendMessageW(canvas, 0x115, code, 0)  # WM_VSCROLL
    redraw(canvas)


def summarize(values):
    ordered = sorted(values)
    return {"median_ms": round(statistics.median(values), 2),
            "p95_ms": round(ordered[math.ceil(.95 * len(values)) - 1], 2),
            "samples_ms": [round(x, 2) for x in values]}


def timed(action, n, warm=3):
    values = []
    for i in range(n + warm):
        start = now()
        action(i)
        if i >= warm:
            values.append((now() - start) * 1000)
    return summarize(values)


def edit_samples(ed, sample, n):
    # Scale a screenshot-verified point at the left edge of "Patterned" with
    # the fitted page width, accounting for reserved native scrollbar space.
    relative = (dimensions(ed.canvas)[2] - 44) / 557
    x, y = round(22 + 54 * relative), round(20 + 65 * relative)
    right = min(x + 200, dimensions(ed.canvas)[2] - 48)
    assert right > x + 50
    def pixels():
        # Exclude the caret and the inserted glyph. Only reflow of surrounding
        # printed text can change this strip, not the input overlay blinking.
        return sample(x + 30, y - 8, right, y + 9)
    gui.click(ed.canvas, x, y)
    sleep(.15)
    original = (ed.folder / "main.tex").read_bytes()
    changed = original.replace(b"Patterned illumination enables", b"xPatterned illumination enables", 1)
    assert changed != original
    original_pixels = pixels()
    assert original_pixels == pixels() and len(set(original_pixels)) > 8
    control = timed(lambda _: pixels(), 5, warm=1)
    results = []
    for i in range(n + 2):
        adding = i % 2 == 0
        old = ed.first_page()
        assert old
        before = pixels()
        start = now()
        gui.key(ed.tid, ord("X") if adding else 8)
        while ed.first_page() in (None, old):
            assert now() - start < 15, "No updated display list after typing"
            sleep(.002)
        manifest = now()
        while True:
            frame = pixels()
            finish = now()
            if frame != before:
                break
            assert finish - start < 15, "Source changed but the preview did not"
            sleep(.005)
        actual = (ed.folder / "main.tex").read_bytes()
        assert actual == (changed if adding else original), [s for s in actual.splitlines() if s.startswith(b"\\title{")]
        assert (frame == original_pixels) == (not adding), "Rendered text was not restored on Backspace"
        if i >= 2:
            results.append({"key": "x" if adding else "Backspace", "manifest_ms": (manifest - start) * 1000,
                            "preview_ms": (finish - start) * 1000})
        print(i, round((manifest - start) * 1000), round((finish - start) * 1000), flush=True)
        # Only after stopping the clock, let the previous typeset pass finish.
        # Each measurement starts with an idle editor, even with streaming.
        until(lambda: len(ed.pages()) == 13)
        sleep(.25)
    return {"capture_control": control, "key_to_manifest": summarize([r["manifest_ms"] for r in results]),
            "key_to_preview": summarize([r["preview_ms"] for r in results]),
            "typed_x": summarize([r["preview_ms"] for r in results if r["key"] == "x"]),
            "backspace": summarize([r["preview_ms"] for r in results if r["key"] == "Backspace"])}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--project", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--frames", type=int, default=30)
    parser.add_argument("--keys", type=int, default=10)
    args = parser.parse_args()
    assert args.frames >= 4 and args.keys >= 2 and args.keys % 2 == 0
    gui.initialize(args.bin, args.out)
    entry = (args.project / "main.tex").read_bytes()
    report = {"executable": hashlib.sha256(gui.exe.read_bytes()).hexdigest(),
              "engine": hashlib.sha256((gui.exe.parent / "goatex-engine.exe").read_bytes()).hexdigest(),
              "paper": hashlib.sha256(entry).hexdigest()}
    def record(values):
        report.update(values)
        (gui.output / "timings.json").write_text(json.dumps(report, indent=2))
        for key, val in values.items():
            print(key, {k: v for k, v in val.items() if k != "samples_ms"} if isinstance(val, dict) else val, flush=True)
    with native_copy(args.project) as ed, capture(ed) as sample:
        canvas = ed.canvas
        record({"canvas": dimensions(canvas)[2:], "pages": len(ed.pages())})
        image = sample()
        record({"repaint": timed(lambda _: redraw(canvas), args.frames)})
        scroll(canvas, 3)
        assert sample() != image, "Page down did not change the visible paper"
        scroll(canvas, 2)
        assert sample() == image, "Page up did not restore the view"
        record({"scroll_repaint": timed(lambda i: scroll(canvas, 3 if i % 2 == 0 else 2), args.frames, 4)})
        scroll(canvas, 6)
        record(edit_samples(ed, sample, args.keys))
    assert (args.project / "main.tex").read_bytes() == entry


if __name__ == "__main__":
    main()
