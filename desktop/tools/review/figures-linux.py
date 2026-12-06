"""Run under xvfb-run with a private X11 clipboard, a native GUI and xdotool."""
import ctypes as C
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


def xdo(*args):
    return subprocess.check_output(["xdotool", *map(str, args)], text=True).strip()


def click(window, x, y):
    xdo("mousemove", "--window", window, x, y, "click", 1)


def wait_for(check, timeout=12):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        # The test owns the X clipboard. Serve selection requests while wx is
        # waiting for its bitmap, independently of the window receiving keys.
        while gtk.gtk_events_pending():
            gtk.gtk_main_iteration_do(False)
        result = check()
        if result:
            return result
        time.sleep(.015)
    raise AssertionError(f"Timed out waiting for {check.__name__}")


def window(title):
    def visible():
        result = subprocess.run(["xdotool", "search", "--onlyvisible", "--name", title],
                                capture_output=True, text=True)
        return result.stdout.splitlines()[-1] if result.stdout else None
    win = wait_for(visible)
    xdo("windowfocus", win)
    time.sleep(.12)
    return win


def capture(where, check_panel=False):
    gdk = C.CDLL("libgdk-3.so.0")
    gdk.gdk_get_default_root_window.restype = C.c_void_p
    gdk.gdk_pixbuf_get_from_window.argtypes = [C.c_void_p] + [C.c_int] * 4
    gdk.gdk_pixbuf_get_from_window.restype = C.c_void_p
    root = gdk.gdk_get_default_root_window()
    width, height = map(int, xdo("getdisplaygeometry").split())
    image = gdk.gdk_pixbuf_get_from_window(root, 0, 0, width, height)
    try:
        if check_panel:
            pix.gdk_pixbuf_get_pixels.argtypes = [C.c_void_p]
            pix.gdk_pixbuf_get_pixels.restype = C.c_void_p
            pix.gdk_pixbuf_get_rowstride.argtypes = [C.c_void_p]
            stride = pix.gdk_pixbuf_get_rowstride(image)
            rgb = C.string_at(pix.gdk_pixbuf_get_pixels(image), stride * height)
            if rgb.count(b"\x27\x74\xcb") <= 9000:
                time.sleep(.1)
                return False
        pix.gdk_pixbuf_savev.argtypes = [C.c_void_p, C.c_char_p, C.c_char_p] + [C.c_void_p] * 3
        assert pix.gdk_pixbuf_savev(image, os.fsencode(where), b"png", None, None, None)
        return True
    finally:
        pix.g_object_unref(C.c_void_p(image))


def put_image():
    gtk.gtk_clipboard_get.restype = C.c_void_p
    gtk.gtk_clipboard_get.argtypes = [C.c_void_p]
    gtk.gtk_clipboard_set_image.argtypes = [C.c_void_p, C.c_void_p]
    gtk.gdk_atom_intern_static_string.restype = C.c_void_p
    clip = gtk.gtk_clipboard_get(gtk.gdk_atom_intern_static_string(b"CLIPBOARD"))
    pix.gdk_pixbuf_new.restype = C.c_void_p
    pix.gdk_pixbuf_fill.argtypes = [C.c_void_p, C.c_uint32]
    image = pix.gdk_pixbuf_new(0, 0, 8, 80, 16)
    pix.gdk_pixbuf_fill(image, 0x2774CBFF)
    gtk.gtk_clipboard_set_image(clip, image)


def replace(value):
    xdo("key", "ctrl+a")
    xdo("type", "--delay", 12, value)


def run(app, paper, artifacts):
    main = paper / "main.tex"
    chapter = paper / "chapter.tex"
    scratch = paper / "scratch.tex"
    initial = (r"""\documentclass{article}
\begin{document}
Before. Tailword.
See \ref{fig:target} and \pageref{fig:target}.
\begin{figure}[h]Control.\caption[Short]{Target \textbf{coast}}\label{fig:target}\end{figure}
\input{chapter}
\end{document}
""")
    child = (b"\xef\xbb\xbfChapter \\ref{fig:target}. \\label{fig:other}\r\n"
             b"% Example \\ref{fig:target}.\r\n\\verb|\\ref{fig:target}|\r\n")
    untouched = b"Notebook \\ref{fig:target}.\n"
    main.write_bytes(initial.encode())
    chapter.write_bytes(child)
    scratch.write_bytes(untouched)
    env = dict(os.environ, GOATEX_REVIEW="1", TMPDIR=str(paper.parent), GDK_BACKEND="x11")
    process = subprocess.Popen([app, "--split", paper], env=env)
    try:
        frame = window("GOATeX.*paper")
        xdo("windowsize", frame, 1440, 900)

        def compiled():
            return next((p for p in paper.parent.glob("goatex-*/state/pages") if p.stat().st_size), None)

        pages = wait_for(compiled)
        time.sleep(.8)
        capture(artifacts / "figure-start.png")
        click(frame, 340, 250)
        xdo("key", "ctrl+Home", "Down", "Down", *(["Right"] * len("Before.")))
        put_image()
        xdo("key", "ctrl+v")
        wait_for(lambda: "\\includegraphics[" in main.read_text())
        changed = main.read_text()
        assert "Before.\n\n\\begin{figure}[htbp]" in changed and "\\end{figure}\n\n Tailword." in changed
        assert changed.count("\\usepackage{graphicx}\n\\begin{document}") == 1
        image = next((paper / "figures").glob("pasted-*.png"))
        data = image.read_bytes()
        assert image.stem == "pasted-" + hashlib.sha256(data).hexdigest()
        assert data[16:24] == b"\0\0\0P\0\0\0\x10"

        def contains_image():
            if not pages.exists():
                return False
            return any("\nI " in (pages.parent / "dl" / (line.split()[0] + ".gdl")).read_text()
                       for line in pages.read_text().splitlines())
        wait_for(contains_image)
        print("PASS native bitmap paste, graphicx, content hash, image dimensions and display list", flush=True)
        # The engine writes the display list before the last references pass
        # completes. Wait for wx to paint the correctly scaled bitmap.
        wait_for(lambda: capture(artifacts / "figure-paste.png", check_panel=True))
        click(frame, 473, 35)
        dialog = window("^Edit figure$")
        capture(artifacts / "figure-dialog.png")
        replace("Discarded change")
        xdo("key", "Escape")
        time.sleep(.25)
        assert main.read_text() == changed
        xdo("windowfocus", frame)
        click(frame, 473, 35)
        dialog = window("^Edit figure$")
        xdo("key", "shift+Tab", "End", "Tab")
        replace("Revised coast")
        xdo("key", "Tab")
        replace("fig:other")
        xdo("key", "Return")
        time.sleep(.3)
        capture(artifacts / "figure-duplicate.png")
        assert main.read_text() == changed and chapter.read_bytes() == child
        replace("fig:revised")
        xdo("key", "Return")
        after = changed.replace("Target \\textbf{coast}", "Revised coast").replace("fig:target", "fig:revised")
        revised = child.replace(b"fig:target", b"fig:revised", 1)
        wait_for(lambda: main.read_text() == after and chapter.read_bytes() == revised)
        assert scratch.read_bytes() == untouched
        print("PASS figure selector, Cancel, duplicate rejection and exact linked rename", flush=True)
        xdo("windowfocus", frame)
        click(frame, 346, 242)
        for key, expected, linked in [("ctrl+z", changed, child), ("ctrl+y", after, revised)]:
            xdo("key", key)
            wait_for(lambda: main.read_text() == expected and chapter.read_bytes() == linked)
            assert scratch.read_bytes() == untouched
        chapter.write_bytes(revised + b"External edit.\n")
        xdo("key", "ctrl+z")
        time.sleep(.5)
        assert main.read_text() == after and chapter.read_bytes() == revised + b"External edit.\n"
        print("PASS linked undo, redo, CRLF/BOM, literal preservation and external-edit conflict", flush=True)
    except Exception:
        print("Process result", process.poll(), file=sys.stderr)
        capture(artifacts / "figure-failure.png")
        print("Source after failure:", main.read_text(), file=sys.stderr)
        for log in paper.parent.glob("goatex-*/state/main.log"):
            print(log.read_text(errors="replace")[-850:], file=sys.stderr)
        raise
    finally:
        process.terminate()
        process.wait(timeout=8)


if __name__ == "__main__":
    if "XVFB_RUN" not in os.environ and not os.environ.get("XAUTHORITY", "").startswith("/tmp/xvfb-run."):
        raise SystemExit("Run in a private display via xvfb-run -a -s '-screen 0 1600x1000x24'.")
    os.environ["GDK_BACKEND"] = "x11"
    gtk = C.CDLL("libgtk-3.so.0")
    pix = C.CDLL("libgdk_pixbuf-2.0.so.0")
    gtk.gtk_init(None, None)
    out = Path(sys.argv[2] if len(sys.argv) > 2 else "build/review/figures")
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as root:
        paper = Path(root) / "paper"
        paper.mkdir()
        run(Path(sys.argv[1]).resolve() / "goatex-desktop", paper, out)
