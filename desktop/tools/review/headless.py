"""Run the shipped executable with isolated GUI input, then check the native runtime."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time


def main():
    root = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path, help="Unpacked app folder for this operating system")
    parser.add_argument("--out", type=Path, default=Path("build/review/headless"))
    parser.add_argument("--suite", action="append", help="Run only a named suite. Repeat for multiple suites.")
    args = parser.parse_args()
    app = args.bin.resolve()
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    windows = os.name == "nt"
    binary = app / ("goatex-desktop.exe" if windows else "goatex-desktop")
    def digest():
        return hashlib.sha256(binary.read_bytes()).hexdigest()
    report = {"binary": str(binary), "sha256": digest(), "suites": {}}
    if windows:
        scripts = {"editing": "windows-editing", "caret": "windows-caret", "critic": "critic-workflows",
                   "caret-fonts": "windows-caret-fonts", "caret-navigation": "windows-caret-navigation",
                   "ctrl-arrows": "windows-ctrl-arrows",
                   "find": "windows-find",
                   "loader": "windows-loader",
                   "zoom": "windows-zoom", "flow": "windows-flow", "backspace": "windows-backspace",
                   "undo": "windows-undo", "changes": "windows-changes",
                   "sigma": "windows-sigma",
                   "themes": "windows-themes", "views": "windows-views", "comments": "windows-comments",
                   "starters": "windows-starters", "remote": "windows-remote",
                   "references": "windows-references", "import": "windows-import", "paper": "windows-paper"}
        suites = {name: [sys.executable, root / (script + ".py"), app, "--out", out / name]
                  for name, script in scripts.items()}
        suites["workspace"] = [sys.executable, root.parent / "review-windows.py", app, out / "workspace"]
        suites["figures"] = [sys.executable, root / "figures-windows.py", app, out / "figures"]
    else:
        display = ["xvfb-run", "-a", "-s", "-screen 0 1600x1000x24", sys.executable]
        suites = {"editing": [*display, root.parent / "smoke-linux.py", app],
                  "starters": [sys.executable, root / "linux-starters.py", app, "--out", out / "starters"],
                  "authoring": [*display, root / "linux-authoring.py", app],
                  "figures": [*display, root / "figures-linux.py", app, out / "figures"]}
    suites["templates"] = [sys.executable, root / "templates.py", app]
    if args.suite and set(args.suite) - suites.keys():
        parser.error("Available suites are " + ", ".join(suites))
    for name in args.suite or suites:
        if digest() != report["sha256"]:
            raise RuntimeError("Executable changed during the review")
        start = time.monotonic()
        log = out / (name + ".log")
        print("Running", name, flush=True)
        with log.open("wb") as stream:
            result = subprocess.run(suites[name], stdout=stream, stderr=subprocess.STDOUT,
                                    env={**os.environ, "PYTHONUNBUFFERED": "1", "PYTHONUTF8": "1"})
        ok = result.returncode == 0 and digest() == report["sha256"]
        report["suites"][name] = {"passed": ok, "seconds": round(time.monotonic() - start, 2), "log": log.name}
        (out / "summary.json").write_text(json.dumps(report, indent=2) + "\n")
        print("PASS" if ok else "FAIL", name, log, flush=True)
    return int(not all(s["passed"] for s in report["suites"].values()))


if __name__ == "__main__":
    raise SystemExit(main())
