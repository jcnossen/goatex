"""Render a graphic and exercise linked figure editing on a private Windows desktop."""
import importlib.util
from pathlib import Path
import struct
import sys
import time
import zlib

from windows_gui import click, dimensions, grab, u, until, windows


spec = importlib.util.spec_from_file_location("editing", Path(__file__).with_name("windows-editing.py"))
editing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(editing)


def blue_panel():
    def chunk(name, data):
        return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))
    header = struct.pack(">IIBBBBB", 80, 16, 8, 2, 0, 0, 0)
    pixels = (b"\0" + b"\x27\x74\xcb" * 80) * 16
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(pixels)) + chunk(b"IEND", b"")


def pdf_panel():
    # A two-page image. Only the second page contains the expected blue panel.
    # Use a literal PDF stream so this test does not depend on a PDF writer.
    stream = b"0.15294 0.45490 0.79608 rg 0 0 80 16 re f\n"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 80 16] /Resources << >> >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 80 16] /Resources << >> /Contents 5 0 R >>",
        b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"endstream",
    ]
    data = b"%PDF-1.4\n"
    offsets = []
    for i, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data += b"%d 0 obj\n" % i + obj + b"\nendobj\n"
    xref = len(data)
    data += b"xref\n0 6\n0000000000 65535 f \n"
    for offset in offsets:
        data += b"%010d 00000 n \n" % offset
    return data + b"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % xref


def check_render(frame, kind="png"):
    # windows_gui.grab writes one IDAT with RGB bytes and filter type 0.
    screenshot = editing.output / ("figure-" + kind + "-rendered.png")
    grab(frame, screenshot)
    image = screenshot.read_bytes()
    start = image.index(b"IDAT") + 4
    length = int.from_bytes(image[start-8:start-4], "big")
    pixels = zlib.decompress(image[start:start+length])
    # The 80x16 source must cover 80% of the article's text width, about
    # 249x50 px at this viewport. Detect a missing graphics transform.
    blue = sum(pixels.count(bytes((r, g, b))) for r in (38, 39, 40) for g in (115, 116, 117) for b in (202, 203, 204))
    assert blue > 9000, f"Rendered {kind} image was missing or incorrectly scaled ({blue} pixels)"
    print("PASS", kind, "graphicx image pixels and width transform", flush=True)


def control(window, title):
    return next(h for h, _, t in windows(parent=window) if t.replace("&", "") == title)


def dialog():
    return next((h for h, _, t in windows(desk=editing.desktop)
                 if t == "Edit figure" and u.IsWindowVisible(h)), None)


def run():
    editing.initialize(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "build/review/figures-win")
    editing.case = "figures"
    body = ("Before. Tailword.\nSee \\ref{fig:target}.\n"
            "\\begin{figure}[h]\\centering\\includegraphics[width=0.8\\linewidth]{panel.png}\n"
            "\\caption{Original}\\label{fig:target}\\end{figure}\n\\input{child}\n")
    child = "Linked \\ref{fig:target}.\r\n% Example \\ref{fig:target}.\r\n"
    files = {"child.tex": child, "panel.png": blue_panel()}
    pdf = body.replace("width=", "page=2,width=").replace("panel.png", "panel.pdf")
    with editing.opened(pdf, "\\usepackage{graphicx}\n", extra_files={"child.tex": child, "panel.pdf": pdf_panel()}) as editor:
        check_render(editor.frame, "pdf")
    with editing.opened(body, "\\usepackage{graphicx}\n", extra_files=files) as editor:
        path = editor.folder / "main.tex"
        linked = editor.folder / "child.tex"
        original = path.read_text()
        check_render(editor.frame)
        editor.click_text("Original")
        u.PostMessageW(control(editor.frame, "Edit figure"), 0x202, 0, (5 << 16) | 5)
        win = until(dialog)
        edits = [h for h, cls, _ in windows(parent=win) if cls.lower() == "edit"]
        caption, key = sorted(edits, key=lambda h: dimensions(h)[1])
        assert editing.caption(key) == "fig:target"
        for field, value in [(caption, "Revised"), (key, "fig:revised")]:
            click(field)
            editing.key(editor.tid, 36)
            for _ in editing.caption(field):
                editing.key(editor.tid, 46)
            editing.type_text(editor.tid, value)
            assert editing.caption(field) == value, (editing.caption(field), value, editing.focus(editor.tid), field)
        grab(win, editing.output / "figure-edited.png")
        click(control(win, "Save"))
        revised = original.replace("Original", "Revised").replace("fig:target", "fig:revised")
        renamed = child.replace("fig:target", "fig:revised", 1)
        until(lambda: path.read_text() == revised and linked.read_bytes() == renamed.encode())
        time.sleep(.5)
        editor.click_text("Tailword")
        for chord, first, second in [("Z", original, child), ("Y", revised, renamed)]:
            editing.key(editor.tid, ord(chord), editing.CONTROL)
            until(lambda: path.read_text() == first and linked.read_bytes() == second.encode())
        print("PASS figure metadata, linked label rename, undo and redo", flush=True)


if __name__ == "__main__":
    run()
