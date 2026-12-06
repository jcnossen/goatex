"""Open every packaged starter by working directory on a private Linux display."""
import argparse
import ctypes as C
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time


def xdo(*args):
    return subprocess.run(["xdotool", *map(str, args)], capture_output=True, text=True,
                          timeout=5).stdout.strip()


class Screens:
    """Capture the GTK surface without adding a Pillow or desktop dependency."""
    def __init__(self):
        # WSLg can expose Wayland alongside our private Xvfb DISPLAY.
        os.environ["GDK_BACKEND"] = "x11"
        self.gdk = gdk = C.CDLL("libgdk-3.so.0")
        if not gdk.gdk_init_check(None, None):
            raise RuntimeError("Cannot initialize X11 display")
        ptr, integer = C.c_void_p, C.c_int
        gdk.gdk_get_default_root_window.restype = ptr
        self.root = gdk.gdk_get_default_root_window()
        self.statuses = {}
        gdk.gdk_pixbuf_get_from_window.argtypes = [ptr] + [integer] * 4
        gdk.gdk_pixbuf_get_from_window.restype = ptr
        gdk.gdk_pixbuf_get_pixels.argtypes = [ptr]
        gdk.gdk_pixbuf_get_pixels.restype = ptr
        gdk.gdk_pixbuf_get_rowstride.argtypes = [ptr]
        gdk.gdk_pixbuf_get_n_channels.argtypes = [ptr]
        gdk.gdk_pixbuf_savev.argtypes = [ptr, C.c_char_p, C.c_char_p, ptr, ptr, ptr]
        gdk.g_object_unref.argtypes = [ptr]

    def save(self, path, pages):
        gdk = self.gdk
        image = gdk.gdk_pixbuf_get_from_window(self.root, 0, 0, 1440, 900)
        if not image:
            raise RuntimeError("Could not capture GTK window")
        try:
            if not gdk.gdk_pixbuf_savev(image, os.fsencode(path), b"png", None, None, None):
                raise RuntimeError("Could not write screenshot")
            stride = gdk.gdk_pixbuf_get_rowstride(image)
            channels = gdk.gdk_pixbuf_get_n_channels(image)
            pixels = C.string_at(gdk.gdk_pixbuf_get_pixels(image), stride * 900)
            # At this fixed display size, the ribbon contains the final page
            # count after Fit width. Compare it across projects and navigation.
            status = b"".join(pixels[y*stride+744*channels:y*stride+856*channels:channels]
                              for y in range(16, 50))
            if min(status) > 190 or self.statuses.setdefault(pages, status) != status:
                raise RuntimeError(f"Missing or inconsistent {pages}-page ribbon status")
            if len(set(self.statuses.values())) != len(self.statuses):
                raise RuntimeError("Ribbon did not distinguish different page counts")
            # Count actual printed ink within the sheet, clear of the pane border.
            sheet = b"".join(pixels[y*stride+878*channels:y*stride+1395*channels:channels]
                             for y in range(102, 862))
            ink = sum(v < 180 for v in sheet)
            if not 80 <= ink <= 150000:
                raise RuntimeError(f"Blank GTK sheet ({ink} dark pixels)")
            return ink, hashlib.sha256(sheet).digest()
        finally:
            gdk.g_object_unref(image)


def wait_for_final(process, tmp, key):
    deadline = time.monotonic() + 45
    frame = None
    stable = None
    children = Path(f"/proc/{process.pid}/task/{process.pid}/children")
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"App exited with status {process.returncode}")
        if not frame:
            frame = xdo("search", "--onlyvisible", "--pid", process.pid, "--name", f"GOATeX.*starter-{key}$")
            if frame:
                frame = frame.splitlines()[-1]
                xdo("windowmove", frame, 0, 0, "windowsize", frame, 1440, 900, "windowfocus", frame)
        state = next(tmp.glob("goatex-*/state"), None)
        if frame and state and (state / "main.log").exists() and not children.read_text().strip():
            # TeX and BibTeX can publish a manifest between passes. Wait until
            # the app has reaped its children and stopped touching the log.
            changed = (state / "main.log").stat().st_mtime_ns
            if not stable or stable[0] != changed:
                stable = (changed, time.monotonic())
            if time.monotonic() - stable[1] > .6:
                return state
        else:
            stable = None
        time.sleep(.06)
    raise RuntimeError("No settled working-directory window and typesetting result")


def verify(state, source, key):
    log = (state / "main.log").read_text(errors="replace")
    issue = re.search(r"^!.*|.*(?:undefined (?:references|citations)|Citation .* undefined|"
                      r"Rerun to get (?:cross-references right|citations correct)|"
                      r"Label\(s\) may have changed|Emergency stop).*", log, re.I | re.M)
    if issue:
        raise RuntimeError(issue.group().strip())
    pages = (state / "pages").read_text().splitlines()
    if not pages or (key == "beamer" and len(pages) != 3):
        raise RuntimeError(f"Unexpected page count {len(pages)}")
    for page in pages:
        data = (state / "dl" / (page.split()[0] + ".gdl")).read_text(errors="replace")
        if not re.search(r"^[ctC] ", data, re.M):
            raise RuntimeError("No glyphs on a typeset page")
    tex = re.sub(r"(?<!\\)%.*", "", source.read_text())
    citations = {k.strip() for arg in re.findall(r"\\cite\w*\*?(?:\[[^\]]*])*\{([^{}]+)}", tex)
                 for k in arg.split(",")}
    if citations:
        aux = (state / "main.aux").read_text(errors="replace")
        found = set(re.findall(r"\\bibcite\s*\{([^{}]+)}", aux))
        if citations - found:
            raise RuntimeError(f"Unresolved citations: {sorted(citations - found)}")
        if not (state / "main.bbl").stat().st_size or "error message" in (state / "main.blg").read_text(errors="replace"):
            raise RuntimeError("BibTeX did not complete successfully")
    return dict(pages=len(pages), citations=sorted(citations), ink=[])


def review(app, key, out, screens):
    with tempfile.TemporaryDirectory(prefix="goatex-starter-ui-") as work:
        tmp = Path(work)
        project = tmp / ("starter-" + key)
        shutil.copytree(app / "templates" / key, project)
        env = dict(os.environ, HOME=work, GOATEX_REVIEW="1", TMPDIR=work, GDK_BACKEND="x11")
        with (out / (key + ".stderr")).open("wb") as errors:
            # Deliberately pass no arguments. The actual app must discover cwd.
            process = subprocess.Popen([app / "goatex-desktop", "--split"], cwd=project, env=env,
                                       stdout=subprocess.DEVNULL, stderr=errors)
            try:
                state = wait_for_final(process, tmp, key)
                try:
                    result = verify(state, project / "main.tex", key)
                    seen = set()
                    for page in range(result["pages"]):
                        if page:
                            xdo("key", "alt+Right")
                            time.sleep(.25)
                        suffix = f"-{page + 1}" if page else ""
                        ink, digest = screens.save(out / (key + suffix + ".png"), result["pages"])
                        if digest in seen:
                            raise RuntimeError(f"Alt+Right did not reach page {page + 1}")
                        seen.add(digest)
                        result["ink"].append(ink)
                    return result
                except Exception:
                    if (state / "dl").is_dir():
                        shutil.copytree(state / "dl", out / (key + "-dl"), dirs_exist_ok=True)
                    raise
            finally:
                for path in tmp.glob("goatex-*/state/main.*"):
                    if path.suffix in (".log", ".aux", ".bbl", ".blg"):
                        shutil.copyfile(path, out / (key + path.suffix))
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, default=Path("build/review/linux-starters"))
    parser.add_argument("--only", action="append", help="Review one catalog key (repeatable)")
    parser.add_argument("--private-display", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if not args.private_display:
        raise SystemExit(subprocess.call(["xvfb-run", "-a", "-s", "-screen 0 1440x900x24",
                                          sys.executable, *sys.argv, "--private-display"]))
    app, out = args.bin.resolve(), args.out.resolve()
    out.mkdir(exist_ok=True, parents=True)
    catalog = (app / "templates/catalog.tsv").read_text().splitlines()
    keys = [row.split("\t")[0] for row in catalog if row.strip()]
    if not keys or set(args.only or []) - set(keys):
        parser.error("Unknown or missing starter")
    screens = Screens()
    report = {}
    for key in args.only or keys:
        try:
            report[key] = review(app, key, out, screens)
            result = report[key]
            print(f"PASS {key} / {result['pages']} pages / {len(result['citations'])} citations", flush=True)
        except Exception as error:
            report[key] = dict(error=str(error))
            print(f"FAIL {key} / {error}", flush=True)
        (out / "results.json").write_text(json.dumps(report, indent=2) + "\n")
    raise SystemExit(any("error" in row for row in report.values()))
