"""Exercise the GTK editor in an isolated X server with OS mouse and keyboard events."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


def xdo(*args):
    return subprocess.check_output(["xdotool", *map(str, args)], text=True).strip()


def wait(check):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        try:
            result = check()
            if result:
                return result
        except (OSError, IndexError):
            pass
        time.sleep(.04)
    raise RuntimeError("Timed out waiting for " + check.__name__)


def letters():
    key = manifest.read_text().split()[0]
    lines = (manifest.parent / "dl" / (key + ".gdl")).read_text().splitlines()
    # No Git pane in this project. The left column occupies 230 pixels and
    # the default GTK splitter divides the remaining width equally.
    scale = (1440 - 840 - 44) / int(lines[0].split()[1])
    text = ""
    positions = []
    for row in lines:
        fields = row.split()
        if fields[:1] == ["c"]:
            code, x, y = map(int, fields[1:4])
            text += chr(code)
            positions.append((round(840 + 22 + x * scale + 1), round(71 + 20 + y * scale - 3)))
    return text, positions


def click(needle, offset=0, double=False):
    text, positions = letters()
    x, y = positions[text.index(needle) + offset]
    xdo("mousemove", "--window", frame, x, y, "click", "--repeat", 2 if double else 1, "--delay", 70, 1)
    time.sleep(.12)


def check(expected, ink):
    try:
        wait(lambda: source.read_text() == expected and ink in letters()[0])
    except RuntimeError:
        print("Expected", repr(expected), "got", repr(source.read_text()), flush=True)
        raise
    time.sleep(.25)


with tempfile.TemporaryDirectory() as tmp:
    project = Path(tmp) / "Linux authoring"
    project.mkdir()
    source = project / "main.tex"
    value = r"""\documentclass{article}
\begin{document}
An ordinary \textbf{golden raven} returns.\par
Read Nine.\par
Measure $x+y$ today.\par
Accent Caf\'{e} end.
\end{document}
"""
    source.write_text(value)
    app = Path(sys.argv[1]).resolve() / "goatex-desktop"
    env = dict(os.environ, GOATEX_REVIEW="1", TMPDIR=tmp, GDK_BACKEND="x11")
    # With no explicit folder, the paper must come from the working directory.
    p = subprocess.Popen([app, "--split"], cwd=project, env=env, stdout=subprocess.DEVNULL)
    try:
        manifest = wait(lambda: next(Path(tmp).glob("goatex-*/state/pages"), None))
        frame = xdo("search", "--name", "GOATeX.*Linux authoring").splitlines()[-1]
        xdo("windowsize", frame, 1440, 900, "windowfocus", frame)
        time.sleep(.6)
        click("raven", 2, True)
        xdo("type", "--delay", 35, "hawk")
        revised = value.replace("raven", "hawk")
        check(revised, "goldenhawk")
        xdo("key", "ctrl+z")
        check(value, "goldenraven")
        xdo("key", "ctrl+y")
        check(revised, "goldenhawk")
        print("PASS formatted word replacement and undo/redo", flush=True)
        # At fit width a period is only two pixels wide on GTK. Start at
        # the left edge of the N and move to the end of the word.
        click("Nine.")
        xdo("key", "Right", "Right", "Right", "Right")
        xdo("key", "shift+Left", "shift+Left")
        xdo("type", "fty")
        revised = revised.replace("Nine", "Nifty")
        check(revised, "Nifty")
        print("PASS backward selection and typing", flush=True)
        click("x+y", 1, True)
        xdo("key", "ctrl+a")
        xdo("type", "p+q")
        xdo("key", "Return")
        revised = revised.replace("x+y", "p+q")
        check(revised, "p+q")
        print("PASS double-click formula, select, edit and return", flush=True)
        click("end.")
        xdo("key", "Left", "BackSpace")
        revised = revised.replace(r"Caf\'{e}", "Caf")
        check(revised, "Cafend.")
        print("PASS accented-letter navigation and deletion", flush=True)
    finally:
        p.terminate()
        p.wait(timeout=10)
