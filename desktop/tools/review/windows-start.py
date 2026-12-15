"""From launch to the first page, in the running app: where the start spends its time.

On a private desktop, starts the app on a new paper from a bundled starter (default: aps),
as a double-click on its main.tex does, with an empty format cache, several times. From
the launcher's clock and the app's GOATEX_TRACE (whose first line ties its clock to
QueryPerformanceCounter's), it reports for each step the median milliseconds since
CreateProcess:
- window: the app's first visible top-level window (a blank frame until it paints);
- with --git, the paper is a Git repository with one commit (Git's calls at the start);
- the app's own steps: app init, frame built, shown, painted, open, opened, spawn, read,
  painted in (the first page drawn), up to date.

    python tools/review/windows-start.py dist/windows-x64 [--starter aps] [--runs 5]
"""
import argparse
import ctypes
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from ctypes import wintypes as W
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from windows_gui import C, Process, Startup, k, u  # noqa: E402

EnumProc = ctypes.WINFUNCTYPE(W.BOOL, W.HWND, W.LPARAM)
u.EnumDesktopWindows.argtypes = [W.HANDLE, EnumProc, W.LPARAM]
u.GetWindowThreadProcessId.argtypes = [W.HWND, ctypes.POINTER(W.DWORD)]
u.IsWindowVisible.argtypes = [W.HWND]


def visible_window(desktop, pid):
    found = []

    def each(hwnd, _):
        owner = W.DWORD()
        u.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid and u.IsWindowVisible(hwnd):
            found.append(hwnd)
        return True
    u.EnumDesktopWindows(desktop, EnumProc(each), 0)
    return found[0] if found else None


def steps(trace):
    lines = trace.read_text(errors="replace").splitlines()
    if not lines or not lines[0].startswith("qpc "):
        return {}   # (an older build: its clock starts at its first line)
    base = float(lines[0].split()[1])
    out = {}
    for line in lines[1:]:
        ms, _, what = line.partition(" ")
        key = what.split(" ")[0] if what.startswith(("open ", "spawn", "read", "painted in")) else what
        if what.startswith("painted in"):
            key = "painted in"
        if key not in out:
            out[key] = base + float(ms)
    return out


def once(exe, starter, desktop, name, repository):
    work = Path(tempfile.mkdtemp(prefix="goatex-start-"))
    paper = work / "paper"
    paper.mkdir()
    for f in starter.iterdir():
        if f.suffix in (".tex", ".bib") and f.is_file():
            shutil.copy(f, paper / f.name)
    if repository:
        # (a paper with its history: one commit)
        git = ["git", "-C", str(paper), "-c", "user.name=GOATeX test", "-c", "user.email=test@example.invalid"]
        for args in (["init", "-q"], ["add", "."], ["commit", "-q", "-m", "Start"]):
            subprocess.run(git + args, check=True, capture_output=True)
    trace = work / "trace.txt"
    env = dict(os.environ, TEMP=str(work), TMP=str(work), GOATEX_REVIEW="1", GOATEX_TRACE=str(trace),
               GOATEX_MCP_CONFIG=str(work / "mcp.json"), GOATEX_PREAMBLE_CACHE=str(work / "formats"))
    si = Startup()
    si.cb = C.sizeof(si)
    si.desktop = name
    proc = Process()
    saved = dict(os.environ)
    os.environ.update(env)
    try:
        command = C.create_unicode_buffer(subprocess.list2cmdline([str(exe), str(paper / "main.tex")]))
        t0 = time.perf_counter() * 1000
        assert k.CreateProcessW(str(exe), command, None, None, False, 0, None, None, C.byref(si), C.byref(proc))
    finally:
        os.environ.clear()
        os.environ.update(saved)
    try:
        window = seen = None
        end = time.monotonic() + 60
        while time.monotonic() < end:
            if window is None and visible_window(desktop, proc.pid):
                window = time.perf_counter() * 1000 - t0
            if trace.exists() and "up to date" in trace.read_text(errors="replace"):
                seen = time.perf_counter() * 1000 - t0
                break
            time.sleep(0.002)
        result = {k_: v - t0 for k_, v in steps(trace).items()}
        result["window"] = window
        result["up to date (seen)"] = seen
        return result
    finally:
        k.TerminateProcess(proc.process, 0)
        k.WaitForSingleObject(W.HANDLE(proc.process), 5000)
        k.CloseHandle(proc.thread)
        k.CloseHandle(proc.process)
        shutil.rmtree(work, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--starter", default="aps")
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument("--git", action="store_true", help="the paper in a Git repository")
    a = parser.parse_args()
    exe = (a.bin / "goatex-desktop.exe").resolve()
    starter = (a.bin / "templates" / a.starter).resolve()
    name = "GoatexStart" + str(os.getpid())
    desktop = u.CreateDesktopW(name, None, None, 0, 0x1FF, None)
    assert desktop and u.SetThreadDesktop(desktop)
    runs = [once(exe, starter, desktop, name, a.git) for _ in range(a.runs)]
    order = ["app init", "frame", "toolbar", "workspace", "theme", "layout", "frame built", "shown", "window",
             "idle after start", "painted, no pages yet", "painted", "open", "project", "folders", "comments", "file shown",
             "history", "compared", "spawn", "opened", "read", "painted in", "up to date", "git read",
             "up to date (seen)"]
    for step in order:
        values = [r[step] for r in runs if r.get(step) is not None]
        if values:
            print(f"{step:24} {statistics.median(values):7.0f} ms  ({min(values):.0f}-{max(values):.0f})", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
