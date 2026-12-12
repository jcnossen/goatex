"""Open .tex files the way Explorer does: `goatex-desktop.exe <file>`.

Checks on a private desktop, reading each window's state through its MCP server:
- a file opens the folder it is in, with that file shown;
- a second launch with another file of that project is handed to the running window
  (the second process exits, and the window shows the file);
- a file in a subfolder without a main document, inside a Git repository, opens the
  repository in a new window.

    python tools/review/windows-open.py dist/windows-x64
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from windows_gui import C, W, Process, Startup, dimensions, k, u, until, windows  # noqa: E402
import importlib.util  # noqa: E402

_spec = importlib.util.spec_from_file_location("windows_mcp", HERE / "windows-mcp.py")
wm = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(wm)

DOC = "\\documentclass{article}\n\\begin{document}\n%s\n\\end{document}\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("bin", type=Path)
    exe = (parser.parse_args().bin / "goatex-desktop.exe").resolve()
    work = Path(tempfile.mkdtemp(prefix="goatex-open-"))
    paper = work / "paper"
    paper.mkdir()
    (paper / "main.tex").write_text(DOC % "A paper. \\input{notes}")
    (paper / "notes.tex").write_text("Notes on the paper.\n")
    repo = work / "repo"
    (repo / "sections").mkdir(parents=True)
    (repo / "main.tex").write_text(DOC % "\\input{sections/intro}")
    (repo / "sections" / "intro.tex").write_text("An introduction.\n")
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    config = work / "mcp.json"
    env = dict(os.environ, TEMP=str(work), TMP=str(work), GOATEX_REVIEW="1", GOATEX_MCP_CONFIG=str(config))

    name = "GoatexOpen" + str(os.getpid())
    desktop = u.CreateDesktopW(name, None, None, 0, 0x1FF, None)
    assert desktop and u.SetThreadDesktop(desktop)
    started = []

    def launch(path):
        si = Startup()
        si.cb = C.sizeof(si)
        si.desktop = name
        proc = Process()
        saved = dict(os.environ)
        os.environ.update(env)
        try:
            command = C.create_unicode_buffer(subprocess.list2cmdline([str(exe), str(path)]))
            assert k.CreateProcessW(str(exe), command, None, None, False, 0, None, None, C.byref(si), C.byref(proc))
        finally:
            os.environ.clear()
            os.environ.update(saved)
        started.append(proc)
        return proc

    def server_of(proc):
        s = until(lambda: (lambda d: d if d.get("pid") == proc.pid and d.get("port") else None)(
            json.loads(config.read_text()) if config.exists() else {}))
        m = wm.Mcp(s["port"], s["token"])
        until(lambda: not m.call("list_files")["isError"])
        return m

    def exited(proc, seconds=15):
        return k.WaitForSingleObject(W.HANDLE(proc.process), seconds * 1000) == 0

    failed = 0
    try:
        first = launch(paper / "notes.tex")
        m = server_of(first)
        files = until(lambda: (lambda f: f if f["open_file"] == "notes.tex" else None)(m.data("list_files")))
        assert Path(files["folder"]) == paper.resolve() and files["document"] == "main.tex", files
        assert m.data("build_status", wait=True)["state"] == "up to date"
        print("PASS a file opens the folder it is in, showing the file", flush=True)

        second = launch(paper / "main.tex")
        assert exited(second), "the second launch did not hand the file over and exit"
        until(lambda: m.data("list_files")["open_file"] == "main.tex")
        frames = [h for h, _, t in windows(desk=desktop) if "GOATeX" in t and u.IsWindowVisible(h) and dimensions(h)[2] >= 600]
        assert len(frames) == 1, frames
        print("PASS a second file of the open project goes to the running window", flush=True)

        third = launch(repo / "sections" / "intro.tex")
        time.sleep(2)
        assert not exited(third, 0), "a file of another project did not get a window of its own"
        r = server_of(third)
        files = until(lambda: (lambda f: f if f["open_file"] == "sections/intro.tex" else None)(r.data("list_files")))
        assert Path(files["folder"]) == repo.resolve() and files["document"] == "main.tex", files
        assert r.data("build_status", wait=True)["state"] == "up to date"
        assert m.data("list_files")["open_file"] == "main.tex"
        print("PASS a chapter in a Git repository opens the repository, in a new window", flush=True)
    except Exception as e:  # noqa: BLE001
        failed = 1
        print("FAIL", repr(e), flush=True)
    finally:
        for proc in started:
            k.TerminateProcess(proc.process, 0)
            k.WaitForSingleObject(W.HANDLE(proc.process), 5000)
            k.CloseHandle(proc.thread)
            k.CloseHandle(proc.process)
        shutil.rmtree(work, ignore_errors=True)
    return failed


if __name__ == "__main__":
    raise SystemExit(main())
