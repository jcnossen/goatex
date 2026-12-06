"""Launch a private copy of an existing paper from its working directory and inspect the live preview."""
import argparse
import importlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import time

from windows_gui import C, W, Process, Startup, click, dimensions, grab, k, u, until, windows

gui = importlib.import_module("windows-editing")
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("bin", type=Path)
parser.add_argument("project", type=Path)
parser.add_argument("--out", type=Path, required=True)
parser.add_argument("--pages", type=int)
args = parser.parse_args()
gui.initialize(args.bin, args.out)
with gui.temporary_folder() as tmp:
    copy = Path(tmp) / args.project.name
    shutil.copytree(args.project, copy, ignore=shutil.ignore_patterns(".git", ".claude", ".review"), symlinks=True)
    os.environ.update(TEMP=tmp, TMP=tmp, GOATEX_REVIEW="1")
    si = Startup()
    si.cb = C.sizeof(si)
    si.desktop = gui.desktop_name
    proc = Process()
    command = C.create_unicode_buffer(subprocess.list2cmdline([str(gui.exe)]))
    assert k.CreateProcessW(str(gui.exe), command, None, None, False, 0, None, str(copy),
                            C.byref(si), C.byref(proc))
    try:
        frame = until(lambda: next((h for h, _, t in windows(desk=gui.desktop)
                                    if t == "GOATeX - " + copy.name and u.IsWindowVisible(h)), None))
        u.SetForegroundWindow(frame)
        u.SetWindowPos(frame, None, 10, 10, 1500, 970, 0)
        grab(frame, gui.output / "loading.png")
        def rendered():
            statuses = [t for _, _, t in windows(parent=frame) if t]
            if any("failed" in t.lower() for t in statuses):
                raise AssertionError([t for t in statuses if "failed" in t.lower() or t.startswith("!")])
            return next((int(t.split()[0]) for t in statuses if re.fullmatch(r"\d+ pages?", t)), None)
        count = until(rendered)
        assert not args.pages or args.pages == count, count
        state = next(Path(tmp).glob("goatex-*/state"))
        pages = (state / "pages").read_text().splitlines()
        assert len(pages) == count
        log = (state / "main.log").read_text(errors="replace")
        assert not re.search(r"^!|undefined (?:citations|references)|Rerun to get cross-references right", log, re.M)
        time.sleep(.4)
        grab(frame, gui.output / "first-page.png")
        assert not any(u.IsWindowVisible(h) and t == "main.tex" for h, _, t in windows(parent=frame)), "Source pane open at startup"
        click(next(h for h, _, t in windows(parent=frame) if t=="Split"))
        until(lambda: any(u.IsWindowVisible(h) and t == "main.tex" for h, _, t in windows(parent=frame)))
        editor = gui.Editor(frame, proc.tid, copy, state / "pages")
        images = 0
        for index, row in enumerate(pages):
            dl = (state / "dl" / (row.split()[0] + ".gdl")).read_text(errors="replace")
            if index:
                gui.key(proc.tid, 39, gui.ALT)
            figures = re.findall(r"^I .*\.pdf\s*$", dl, re.M | re.I)
            if figures:
                time.sleep(.55)
                grab(frame, gui.output / f"figure-page-{index + 1}.png")
                images += len(figures)
        print("PASS working directory,", count, "pages,", images, "embedded PDF figures", flush=True)
    finally:
        k.TerminateProcess(proc.process, 0)
        k.WaitForSingleObject(W.HANDLE(proc.process), 5000)
        k.CloseHandle(proc.thread)
        k.CloseHandle(proc.process)
