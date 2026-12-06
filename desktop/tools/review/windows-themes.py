"""Verify native editor colors and the page background in isolated Windows sessions."""
from pathlib import Path
import argparse
import importlib
import struct
import time
import winreg
import zlib

from windows_gui import click, dimensions, grab, windows, until, u

gui = importlib.import_module("windows-editing")


def colors(path):
    data = path.read_bytes()
    w, h = struct.unpack(">II", data[16:24])
    p = data.index(b"IDAT")
    pixels = zlib.decompress(data[p+4:p+4+int.from_bytes(data[p-4:p], "big")])
    assert len(pixels) == h * (3*w+1)
    def pixel(x, y):
        pos = (w*3+1)*y+1+x*3
        return tuple(pixels[pos:pos+3])
    return pixel


def check(mode, dark):
    pref = "" if mode=="System" else "theme=" + mode + "\n"
    with gui.opened(git_project=True, preferences=pref) as ed:
        def capture(name, is_dark):
            path = gui.output / (name + ".png")
            grab(ed.frame, path)
            color = colors(path)
            fx, fy, width, height = dimensions(ed.frame)
            x, y, w, h = dimensions(ed.canvas)
            assert (max(color(23, height-55)) < 100) == is_dark, color(23, height-55)
            assert (max(color(x-fx+4, y-fy+5)) < 100) == is_dark
            assert min(color(x-fx+40, y-fy+41)) > 240, "Paper changed color"
            assert (max(color(330, height-65)) < 100) == is_dark
        capture(mode, dark)
        click(next(h for h,_,t in windows(parent=ed.frame) if t=="Comments"))
        time.sleep(.2)
        capture(mode+"-comments", dark)
        if mode=="Light":
            # Post the click so the nested Windows popup can read the keys.
            theme = next(h for h,_,t in windows(parent=ed.frame) if t=="Theme")
            assert u.PostMessageW(theme, 0x202, 0, 5 << 16 | 5)
            popup = until(lambda: next((h for h, cls, _ in windows(desk=gui.desktop)
                                        if cls=="#32768" and u.IsWindowVisible(h)),None))
            # The native popup tracks characters on the owning thread.
            assert u.PostMessageW(popup, 0x102, ord("d"), 1)
            until(lambda: not u.IsWindowVisible(popup))
            time.sleep(.35)
            capture("switch-dark", True)
            assert "theme=Dark" in (ed.folder.parent / "review.ini").read_text()
        print("PASS", mode, "dark" if dark else "light", flush=True)


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("bin", type=Path)
parser.add_argument("--out", type=Path, required=True)
args = parser.parse_args()
gui.initialize(args.bin, args.out)
try:
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Themes\Personalize") as key:
        dark = not winreg.QueryValueEx(key, "AppsUseLightTheme")[0]
except OSError:
    dark = False
for mode, expected in [("System", dark), ("Dark", True), ("Light", False)]:
    gui.case = mode
    check(mode, expected)
