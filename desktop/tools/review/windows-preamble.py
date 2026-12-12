"""The preamble format, in the running app: faster passes, the same pages.

On a private desktop, for one bundled starter (default: aps), twice: once with
GOATEX_PREAMBLE=0 (every pass typesets the preamble) and once as shipped. Each
run waits for the first pass (and, as shipped, for the preamble format), then
makes the same body edits through the MCP server and times each from the edit to
"up to date". Checks:
- as shipped, the edits' passes load the format (their log names it);
- the pages after the edits are the same images both ways;
- an edit to the preamble is typeset in full, and a new format follows.

    python tools/review/windows-preamble.py dist/windows-x64 [--starter aps] [--edits 8]
"""
import argparse
import base64
import json
import os
import shutil
import statistics
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from windows_gui import C, W, Process, Startup, k, u  # noqa: E402
import importlib.util  # noqa: E402

_spec = importlib.util.spec_from_file_location("windows_mcp", HERE / "windows-mcp.py")
wm = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(wm)


def until(f, seconds=25, step=0.05):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        try:
            r = f()
        except (PermissionError, FileNotFoundError, OSError):
            r = None
        if r:
            return r
        time.sleep(step)
    raise TimeoutError("timed out")


def png(result):
    return base64.b64decode(next(c["data"] for c in result["content"] if c["type"] == "image"))


def run(exe, starter, edits, shipped, desktop, name):
    work = Path(tempfile.mkdtemp(prefix="goatex-preamble-"))
    paper = work / "paper"
    shutil.copytree(starter, paper)
    config = work / "mcp.json"
    env = dict(os.environ, TEMP=str(work), TMP=str(work), GOATEX_REVIEW="1", GOATEX_MCP_CONFIG=str(config))
    if not shipped:
        env["GOATEX_PREAMBLE"] = "0"
    si = Startup()
    si.cb = C.sizeof(si)
    si.desktop = name
    proc = Process()
    saved = dict(os.environ)
    os.environ.update(env)
    try:
        import subprocess
        command = C.create_unicode_buffer(subprocess.list2cmdline([str(exe), str(paper / "main.tex")]))
        assert k.CreateProcessW(str(exe), command, None, None, False, 0, None, None, C.byref(si), C.byref(proc))
    finally:
        os.environ.clear()
        os.environ.update(saved)
    try:
        s = until(lambda: (lambda d: d if d.get("pid") == proc.pid and d.get("port") else None)(
            json.loads(config.read_text()) if config.exists() else {}), 30)
        m = wm.Mcp(s["port"], s["token"])
        until(lambda: not m.call("list_files")["isError"], 30)
        assert m.data("build_status", wait=True)["state"] == "up to date"
        state = until(lambda: next(work.glob("goatex-*/state"), None), 10)
        if shipped:
            until(lambda: (state / "preamble" / "key").exists(), 60)
        text = (paper / "main.tex").read_text(encoding="utf8")
        body = text.index("\\begin{document}")
        import re
        # A word of the body that occurs once in the file, so each edit is exact.
        word = next(w for w in re.findall("[A-Za-z]{6,}", text[body:]) if text.count(w) == 1)
        times, fast = [], 0
        for i in range(edits):
            new = f"{word}{i}" if i % 2 == 0 else word
            old = word if i % 2 == 0 else f"{word}{i - 1}"
            t0 = time.perf_counter()
            m.ok("edit_file", path="main.tex", old_text=old, new_text=new)
            until(lambda: m.data("build_status")["state"] != "up to date" or None, 5, 0.005)
            assert m.data("build_status", wait=True)["state"] == "up to date"
            times.append((time.perf_counter() - t0) * 1000)
            log = (state / "main.log").read_text(errors="replace")
            fast += "format=main" in log.splitlines()[0]
        pages = [png(m.ok("page_image", page=1, wait=True))]
        retitled = None
        if shipped:
            # An edit to the preamble: typeset in full, then a new format.
            key = (state / "preamble" / "key").read_text()
            m.ok("edit_file", path="main.tex", old_text=r"\begin{document}", new_text="\\def\\gtxprobe{}\n\\begin{document}")
            until(lambda: m.data("build_status")["state"] != "up to date" or None, 5, 0.005)
            assert m.data("build_status", wait=True)["state"] == "up to date"
            full = "format=main" not in (state / "main.log").read_text(errors="replace").splitlines()[0]
            renewed = until(lambda: (state / "preamble" / "key").exists() and (state / "preamble" / "key").read_text() != key, 60)
            retitled = (full, bool(renewed))
        return times, fast, pages, retitled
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
    parser.add_argument("--edits", type=int, default=8)
    a = parser.parse_args()
    exe = (a.bin / "goatex-desktop.exe").resolve()
    starter = (a.bin / "templates" / a.starter).resolve()
    name = "GoatexPreamble" + str(os.getpid())
    desktop = u.CreateDesktopW(name, None, None, 0, 0x1FF, None)
    assert desktop and u.SetThreadDesktop(desktop)
    failed = 0
    try:
        before, _, pages_before, _ = run(exe, starter, a.edits, False, desktop, name)
        after, fast, pages_after, (full, shown) = run(exe, starter, a.edits, True, desktop, name)
        print(f"edit to up to date, {a.starter}: median {statistics.median(before):.0f} ms -> {statistics.median(after):.0f} ms "
              f"(min {min(before):.0f} -> {min(after):.0f})", flush=True)
        checks = [
            (fast == a.edits, f"the edits' passes loaded the preamble format ({fast}/{a.edits})"),
            (pages_before == pages_after, "the pages are the same images with and without it"),
            (full and shown, "an edit to the preamble is typeset in full, and a new format follows"),
        ]
        for ok, what in checks:
            print("PASS" if ok else "FAIL", what, flush=True)
            failed |= not ok
    except Exception as e:  # noqa: BLE001
        failed = 1
        print("FAIL", repr(e), flush=True)
    return failed


if __name__ == "__main__":
    raise SystemExit(main())
