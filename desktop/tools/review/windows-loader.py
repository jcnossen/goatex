"""Probe the frame while opening a disposable paper on a private Windows desktop."""
import argparse
import importlib
import os
from pathlib import Path
import shutil
import subprocess
import time

from windows_gui import C, W, Process, Startup, k, u, until, windows

gui = importlib.import_module("windows-editing")
u.SendMessageTimeoutW.argtypes = [W.HWND, W.UINT, W.WPARAM, W.LPARAM, W.UINT, W.UINT, C.c_void_p]
k.WaitForSingleObject.argtypes = [W.HANDLE, W.DWORD]


def exercise(project=None, cancel=False):
    with gui.temporary_folder() as work:
        folder = Path(work) / "Test paper"
        if project:
            shutil.copytree(project, folder, ignore=shutil.ignore_patterns(".git", ".review", ".claude"),
                            symlinks=True)
            assert not any(p.is_symlink() or p.is_junction() for p in folder.rglob("*"))
        else:
            folder.mkdir()
            (folder/"main.tex").write_bytes(gui.document(r"\input{chapter}").encode())
            (folder/"chapter.tex").write_bytes(b"Loading test")
            (folder/"assets").mkdir()
            for i in range(1200):
                (folder/"assets"/f"data {i}.txt").write_bytes(b"test")
        if not cancel:
            for args in (["init", "-q"], ["add", "main.tex"], ["commit", "-qm", "First"]):
                subprocess.run(["git", "-c", "user.name=Review", "-c", "user.email=review@example.invalid",
                                *args], cwd=folder, check=True, capture_output=True)
        trace = gui.output / ("cancel.trace" if cancel else "load.trace")
        env = dict(os.environ, TEMP=work, TMP=work, GOATEX_REVIEW="1", GOATEX_TRACE=str(trace))
        startup, proc = Startup(), Process()
        startup.cb = C.sizeof(startup)
        startup.desktop = gui.desktop_name
        target = folder / ("main.tex" if project else "chapter.tex")
        command = C.create_unicode_buffer(subprocess.list2cmdline([str(gui.exe), str(target)]))
        block = C.create_unicode_buffer("\0".join(f"{key}={value}" for key, value in sorted(env.items()))+"\0")
        assert k.CreateProcessW(str(gui.exe), command, None, None, False, 0x400, block, str(folder),
                                C.byref(startup), C.byref(proc))
        try:
            frame = until(lambda: next((h for h, _, title in windows(desk=gui.desktop)
                                        if title.startswith("GOATeX") and u.IsWindowVisible(h)), None))
            start = time.monotonic()
            samples = []
            failures = 0
            while time.monotonic()-start < 90:
                before = time.monotonic()
                # WM_NULL with SMTO_ABORTIFHUNG probes the real GUI thread.
                if not u.SendMessageTimeoutW(frame, 0, 0, 0, 2, 500, None):
                    failures += 1
                samples.append(time.monotonic()-before)
                log = trace.read_text()
                if cancel and any(Path(work).glob("goatex-*/project/assets/data 100.txt")):
                    assert "project read" not in log
                    assert u.PostMessageW(frame, 0x10, 0, 0)
                    assert k.WaitForSingleObject(proc.process, 5000) == 0
                    assert not list(Path(work).glob("goatex-*/project"))
                    print("PASS close during load and mirror cleanup")
                    return
                if "git read" in log and "up to date" in log:
                    break
                time.sleep(.035)
            else:
                raise AssertionError(log[-800:])
            print(f"{len(samples)} probes over {time.monotonic()-start:.2f}s, "
                  f"worst {max(samples)*1000:.1f} ms, {failures} timeouts")
            assert not failures and len(samples) >= 3
            assert "file shown" in log and " page(s)" in log
            assert gui.caption(frame) == "GOATeX - Test paper"
            assert any(title == target.name for _, _, title in windows(parent=frame))
        finally:
            if k.WaitForSingleObject(proc.process, 0):
                k.TerminateProcess(proc.process, 0)
                k.WaitForSingleObject(proc.process, 5000)
            k.CloseHandle(proc.thread)
            k.CloseHandle(proc.process)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--project", type=Path)
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    exercise(args.project)
    exercise(cancel=True)
