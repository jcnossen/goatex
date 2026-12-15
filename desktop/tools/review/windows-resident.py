"""The resident preview engine, in the running app: edits in a long paper, the same pages.

On a private desktop, a generated long paper (public filler text; --sections 40 makes
about 88 pages), twice: once with GOATEX_RESIDENT=0 (a new engine process typesets all
of it for every pass) and once as shipped (one engine goes on from a checkpoint before
each edit). Each run waits for the first pass and the preamble format, then makes the
same edits through the MCP server, spread over the paper, and times each:
- from the edit to the first page the pass publishes (GOATEX_TRACE's "read" lines), and
- from the edit to "up to date" (the pass to the paper's end, and any rerun).
Checks: the edits' pages are the same images both ways, and so is the contents page after
a heading edit (a rerun that reads the new .toc).

    python tools/review/windows-resident.py dist/windows-x64 [--sections 40]
"""
import argparse
import base64
import json
import os
import re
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

FILLER = [r"The quick brown fox visits the observatory at dusk, and we record each observation before sunrise "
          r"on the west terrace, where the horizon is clear and the air is still.",
          r"Measurements of $E = mc^2$ and $\int_0^1 x^2\,dx = \tfrac13$ appear in the margin notes, next to "
          r"the estimates of $\sigma_k$ for every run $k$.",
          r"We compare the model with the data of Section~\ref{sec:%d} and find agreement within the stated "
          r"uncertainty, as Eq.~(\ref{eq:%d}) predicts.",
          r"Each sample was measured three times; the spread $\Delta = \max_i x_i - \min_i x_i$ stays below "
          r"$10^{-3}$ for all but two of them."]


def paper(sections):
    """A long article: sections of filler paragraphs, an equation, a list; a table every fourth."""
    body = []
    for i in range(1, sections + 1):
        body.append(r"\section{Results part %d}\label{sec:%d}" % (i, i) + "\n")
        for j in range(5):
            par = " ".join(p % (max(1, i - 1), max(1, i - 1)) if "%d" in p else p for p in FILLER[j % 4:] + FILLER[:j % 4])
            par = par + " " + par
            if j == 2:
                par += r" Sample marker%d is the reference." % i
            body.append(par + "\n\n")
        body.append(r"\begin{equation}\label{eq:%d}" % i + "\n" +
                    r"  \sum_{k=1}^{n} k^{%d} = \frac{n(n+1)}{2} + \mathcal{O}(n^{%d})" % (i % 5 + 1, i % 5) + "\n" +
                    r"\end{equation}" + "\n")
        body.append("\\begin{itemize}\n\\item First observation of the night.\n\\item Second, after the clouds.\n"
                    "\\end{itemize}\n\n")
        if i % 4 == 0:
            rows = "".join(r"%d & %.2f & %.3f\\" % (r, r * 1.5, 0.01 * r) + "\n" for r in range(1, 8))
            body.append("\\begin{table}[ht]\\centering\n\\begin{tabular}{lrr}\\hline Run & $x$ & $\\sigma$\\\\\\hline\n"
                        + rows + "\\hline\\end{tabular}\\caption{Runs of part %d.}\\end{table}\n\n" % i)
    return ("\\documentclass[11pt]{article}\n\\usepackage{amsmath,amssymb}\n\\usepackage{hyperref}\n"
            "\\title{A long test paper}\n\\author{GOATeX}\n\\begin{document}\n\\maketitle\n\\tableofcontents\n"
            + "".join(body) + "\\end{document}\n")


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


def trace_lines(path):
    out = []
    for line in path.read_text(errors="replace").splitlines():
        ms, _, what = line.partition(" ")
        try:
            out.append((float(ms), what))
        except ValueError:
            pass
    return out


def run(exe, text, sections, resident, name):
    work = Path(tempfile.mkdtemp(prefix="goatex-resident-"))
    folder = work / "paper"
    folder.mkdir()
    (folder / "main.tex").write_text(text, encoding="utf8", newline="\n")
    config, trace = work / "mcp.json", work / "trace.txt"
    env = dict(os.environ, TEMP=str(work), TMP=str(work), GOATEX_REVIEW="1", GOATEX_MCP_CONFIG=str(config),
               GOATEX_TRACE=str(trace), GOATEX_PREAMBLE_CACHE=str(work / "formats"))
    if not resident:
        env["GOATEX_RESIDENT"] = "0"
    si = Startup()
    si.cb = C.sizeof(si)
    si.desktop = name
    proc = Process()
    saved = dict(os.environ)
    os.environ.update(env)
    try:
        import subprocess
        command = C.create_unicode_buffer(subprocess.list2cmdline([str(exe), str(folder / "main.tex")]))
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
        until(lambda: any((work / "formats").glob("*/key")), 90)
        npages = m.data("build_status")["pages"]

        def settle(old, new):
            mark = len(trace_lines(trace))
            t0 = time.perf_counter()
            m.ok("edit_file", path="main.tex", old_text=old, new_text=new)
            until(lambda: m.data("build_status")["state"] != "up to date" or None, 5, 0.005)
            assert m.data("build_status", wait=True)["state"] == "up to date"
            total = (time.perf_counter() - t0) * 1000
            lines = trace_lines(trace)[mark:]
            edit = next((t for t, w in lines if w == "edit" or w == "save"), None)
            first = next((t for t, w in lines if w.startswith("read ")), None)
            return total, (first - edit) if edit is not None and first is not None else float("nan")

        result = {"first": [], "total": [], "images": {}}
        # body edits spread over the paper: the word of one section's sample marker
        for i in [max(1, sections * f // 10) for f in (1, 3, 5, 7, 9)]:
            for old, new in ((f"marker{i} ", f"marker{i}x "), (f"marker{i}x ", f"marker{i} ")):
                total, first = settle(old, new)
                result["total"].append(total)
                result["first"].append(first)
        # a heading's new title in the contents (page 1 and the section's page)
        settle(r"\section{Results part %d}" % (sections // 2), r"\section{Results part %d, revised}" % (sections // 2))
        for p in (1, 2, npages // 2, npages):
            result["images"][p] = png(m.ok("page_image", page=p, wait=True))
        result["pages"] = m.data("build_status")["pages"]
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
    parser.add_argument("--sections", type=int, default=40)
    a = parser.parse_args()
    exe = (a.bin / "goatex-desktop.exe").resolve()
    text = paper(a.sections)
    name = "GoatexResident" + str(os.getpid())
    desktop = u.CreateDesktopW(name, None, None, 0, 0x1FF, None)
    assert desktop and u.SetThreadDesktop(desktop)
    failed = 0
    try:
        before = run(exe, text, a.sections, False, name)
        after = run(exe, text, a.sections, True, name)
        med = lambda v: statistics.median([x for x in v if x == x])
        print(f"{after['pages']} pages. Edit to its first published page: median {med(before['first']):.0f} ms -> "
              f"{med(after['first']):.0f} ms; to up to date: median {med(before['total']):.0f} ms -> "
              f"{med(after['total']):.0f} ms", flush=True)
        print("  one process per pass:", " ".join(f"{x:.0f}" for x in before["first"]), flush=True)
        print("  resident engine:     ", " ".join(f"{x:.0f}" for x in after["first"]), flush=True)
        checks = [
            (before["pages"] == after["pages"], f"the same number of pages ({before['pages']}, {after['pages']})"),
            (before["images"] == after["images"],
             "the pages are the same images both ways (the contents page after a heading edit too)"),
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
