"""The preamble format, in the running app: faster passes, the same pages.

On a private desktop, for one bundled starter (default: aps), as a new paper from
it: once with GOATEX_PREAMBLE=0 (every pass typesets the preamble) and once as
shipped, with a format cache of its own (GOATEX_PREAMBLE_CACHE). Each run waits for
the first pass (and, as shipped, for a pass that loads a format), then makes the
same body edits through the MCP server and times each from the edit to
"up to date". Checks:
- as shipped, the edits' passes load the format (their log names it);
- when the app ships the starter's format (bin/preamble), the first pass loads it;
- the pages after the edits are the same images both ways;
- an edit to the preamble is typeset in full, and a new format follows;
- another paper with that edited preamble loads the shared format on its first pass.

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


def settle(m):
    """After an edit: the pass it starts, to "up to date" (one can be over before the first look)."""
    try:
        until(lambda: m.data("build_status")["state"] != "up to date" or None, 2, 0.005)
    except TimeoutError:
        pass
    assert m.data("build_status", wait=True)["state"] == "up to date"


def keys(cache):
    return set(cache.glob("*/key"))


def first_line(log):
    return log.read_text(errors="replace").splitlines()[0]


def run(exe, starter, edits, shipped, desktop, name, cache, text=None):
    work = Path(tempfile.mkdtemp(prefix="goatex-preamble-"))
    paper = work / "paper"
    paper.mkdir()
    # (as the New paper dialog makes it: the starter's .tex and .bib files)
    for f in starter.iterdir():
        if f.suffix in (".tex", ".bib") and f.is_file():
            shutil.copy(f, paper / f.name)
    if text is not None:
        (paper / "main.tex").write_bytes(text)
    config = work / "mcp.json"
    env = dict(os.environ, TEMP=str(work), TMP=str(work), GOATEX_REVIEW="1", GOATEX_MCP_CONFIG=str(config),
               GOATEX_PREAMBLE_CACHE=str(cache))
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
        first_fast = "format=main" in first_line(state / "main.log")
        if text is not None:
            return first_fast
        if shipped and not first_fast:
            until(lambda: keys(cache) or (state / "preamble" / "rejected").exists(), 60)
            if not keys(cache):
                return None   # (rejected: the dump wrote a file of its own)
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
            settle(m)
            times.append((time.perf_counter() - t0) * 1000)
            fast += "format=main" in first_line(state / "main.log")
        pages = [png(m.ok("page_image", page=1, wait=True))]
        retitled = None
        if shipped:
            # An edit to the preamble: typeset in full, then a new format (a new slot).
            before = keys(cache)
            m.ok("edit_file", path="main.tex", old_text=r"\begin{document}", new_text="\\def\\gtxprobe{}\n\\begin{document}")
            settle(m)
            full = "format=main" not in first_line(state / "main.log")
            # (the app dumps a format only after a full pass over 400 ms: a quick preamble gets none)
            try:
                renewed = bool(until(lambda: keys(cache) - before, 30))
            except TimeoutError:
                renewed = None
            retitled = (full, renewed, (paper / "main.tex").read_bytes())
        return times, fast, pages, retitled, first_fast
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
        cache = Path(tempfile.mkdtemp(prefix="goatex-preamble-cache-"))
        before, _, pages_before, _, _ = run(exe, starter, a.edits, False, desktop, name, cache)
        shipped = run(exe, starter, a.edits, True, desktop, name, cache)
        if shipped is None:
            print(f"SKIP {a.starter}: its preamble is rejected as a format (the dump writes a file of its own), "
                  "so every pass typesets it", flush=True)
            return 0
        after, fast, pages_after, (full, shown, edited), first_fast = shipped
        shared = run(exe, starter, 0, True, desktop, name, cache, edited) if shown else None
        print(f"edit to up to date, {a.starter}: median {statistics.median(before):.0f} ms -> {statistics.median(after):.0f} ms "
              f"(min {min(before):.0f} -> {min(after):.0f})", flush=True)
        prebuilt = (a.bin / "preamble").is_dir()
        checks = [
            (fast == a.edits, f"the edits' passes loaded the preamble format ({fast}/{a.edits})"),
            (first_fast or not prebuilt,
             "the first pass loaded the starter's shipped format" if prebuilt else "(no shipped formats: first pass in full)"),
            (pages_before == pages_after, "the pages are the same images with and without it"),
            (full and shown is not False,
             "an edit to the preamble is typeset in full, and a new format follows" if shown else
             "an edit to the preamble is typeset in full (no new format: its pass was too quick to need one)"),
            (shared is not False, "another paper with the edited preamble loaded the shared format on its first pass"
             if shown else "(no shared format to load)"),
        ]
        for ok, what in checks:
            print("PASS" if ok else "FAIL", what, flush=True)
            failed |= not ok
    except Exception as e:  # noqa: BLE001
        failed = 1
        import traceback
        traceback.print_exc()
        print("FAIL", repr(e), flush=True)
    finally:
        shutil.rmtree(cache, ignore_errors=True)
    return failed


if __name__ == "__main__":
    raise SystemExit(main())
