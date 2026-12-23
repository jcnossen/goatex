"""Create the installed template catalog through New paper on a private desktop."""
import argparse
import hashlib
import importlib
import json
from pathlib import Path
import re
import time
import traceback
import zlib

from windows_gui import click, dimensions, grab, u, until, windows

gui = importlib.import_module("windows-editing")
paper = importlib.import_module("windows-paper")
ISSUES = re.compile(r"^!|undefined (?:citations|references)|(?:Citation|Reference) .+ undefined|"
                    r"Rerun to get (?:cross-references right|citations correct)|"
                    r"Label\(s\) may have changed", re.I | re.M)


def files(folder):
    return {f.relative_to(folder).as_posix(): f.read_bytes() for f in folder.rglob("*") if f.is_file()}


def choose(editor, entries, index, name):
    field, gallery = paper.new_paper(editor.frame)
    fields = [h for h, cls, _ in windows(parent=editor.frame) if cls.lower() == "edit" and u.IsWindowVisible(h)]
    assert any(Path(gui.caption(h)) == editor.folder.parent for h in fields if h != field), \
        "New paper would create the project outside this disposable workspace"
    click(field)
    gui.key(editor.tid, 36)
    gui.key(editor.tid, 35, gui.SHIFT)
    gui.type_text(editor.tid, name)
    assert gui.caption(field) == name
    # The gallery's text is the chosen template's title: walk it in catalog order.
    names = [paper.pick(editor.tid, gallery, 0)]
    for _ in range(len(entries)):
        gui.key(editor.tid, 39)
        names.append(gui.caption(gallery))
    assert names == [row[1] for row in entries] + [entries[-1][1]], f"Gallery offers {names}"
    assert paper.pick(editor.tid, gallery, index) == entries[index][1]
    if index in (0, len(entries) - 1):
        time.sleep(.15)
        grab(editor.frame, gui.output / f"{gui.case}-choice.png")
    gui.key(editor.tid, 13)  # Enter: create
    until(lambda: not u.IsWindowVisible(field))


def preview(editor, target, old):
    until(lambda: gui.caption(editor.frame).endswith(" - " + target.name))
    def ready():
        labels = [t for h, _, t in windows(parent=editor.frame) if t and u.IsWindowVisible(h)]
        failures = [t for t in labels if t.startswith(("!", "BibTeX failed", "preview failed"))]
        assert not failures, failures
        status = next((s for s in labels if re.fullmatch(r"\d+ pages?", s)), None)
        if status:
            for path in target.parent.glob("goatex-*/state/pages"):
                if path == old or len(path.read_text().splitlines()) != int(status.split()[0]):
                    continue
                # The resident engine publishes a page count before it checks the log
                # for a BibTeX or cross-reference rerun. Wait for a complete, clean pass.
                log = path.with_name("main.log").read_text(errors="replace")
                if "Output written on" in log and not ISSUES.search(log):
                    return path, status
    return until(ready)


def visible_ink(editor, path, sheets, bottom=False):
    # windows_gui.grab writes one unfiltered RGB IDAT. Restrict the check to
    # the sheet interior so toolbar, border and scrollbar cannot satisfy it.
    grab(editor.frame, path)
    png = path.read_bytes()
    pos = png.index(b"IDAT")
    data = zlib.decompress(png[pos + 4:pos + 4 + int.from_bytes(png[pos-4:pos], "big")])
    fx, fy, width, _ = dimensions(editor.frame)
    x, y, w, h = dimensions(editor.canvas)
    stride = width * 3 + 1
    # Use the client width excluding the scrollbar. At SB_BOTTOM the last sheet's lower
    # edge is 20 pixels above the canvas edge, regardless of the page count.
    top = 20
    if bottom:
        top = h - 2 - sum((w - 44) * ph / pw + 18 for pw, ph in sheets)
    counts = {}
    for number, (pw, ph) in enumerate(sheets, 1):
        height = (w - 44) * ph / pw
        first, last = max(0, round(top + 14)), min(h, round(top + height - 14))
        top += height + 18
        if last - first < min(height, h) * .7:
            continue
        dark = 0
        for row in range(y - fy + first, y - fy + last):
            start = row * stride + 1 + (x - fx + 40) * 3
            dark += sum(b < 165 for b in data[start:start + (w - 80) * 3:3])
        total = (last - first) * (w - 80)
        # A full-page black rule over the Beamer background used to obscure
        # all of the slide's glyphs even though the display list was correct.
        assert 40 < dark < total * .6, f"Page {number} has {dark}/{total} dark pixels"
        counts[number] = dark
    return counts


def review(editor, entries, index, source, preserved, previous):
    key, title, _ = entries[index]
    name = f"Trial {index + 1:02d}"
    target = editor.folder.parent / name
    assert not target.exists()
    choose(editor, entries, index, name)
    state, status = preview(editor, target, previous)
    actual = files(target)
    assert actual == source, f"Expected {list(source)}, created {list(actual)}. Check copied bytes."
    preserved[target] = actual
    for other, original in preserved.items():
        assert files(other) == original, f"Another project changed while creating {key}"
    log = state.with_name("main.log").read_text(errors="replace")
    assert not ISSUES.search(log), [s for s in log.splitlines() if ISSUES.search(s)]
    bibliography = None
    if any(path.endswith(".bib") for path in source):
        bbl = state.with_name("main.bbl").read_text(errors="replace")
        assert r"\bibitem" in bbl, "No bibliography entries in the final BBL"
        blg = state.with_name("main.blg").read_text(errors="replace")
        assert not re.search(r"error message|didn't find a database entry", blg, re.I), blg[-450:]
        tex = re.sub(r"(?m)^\s*%.*$", "", source["main.tex"].decode())
        citations = [k.strip() for group in re.findall(r"\\cite\w*\*?(?:\[[^\]]*\])*\{([^}]+)\}", tex)
                     for k in group.split(",")]
        assert all("{" + k + "}" in bbl for k in citations), f"Missing one of {citations}"
        bibliography = {"entries": bbl.count(r"\bibitem"), "citations": citations}
    pages = state.read_text().splitlines()
    assert pages and (key != "beamer" or len(pages) == 3), status
    glyphs, sheets = [], []
    for row in pages:
        dl = (state.parent / "dl" / (row.split()[0] + ".gdl")).read_text(errors="replace")
        glyphs.append(len(re.findall(r"^[ctC] ", dl, re.M)))
        sheets.append(tuple(map(int, dl.splitlines()[0].split()[1:3])))
    assert all(glyphs), f"Blank display list in {glyphs}"
    time.sleep(.2)
    pixels = visible_ink(editor, gui.output / f"{key}.png", sheets)
    if len(pixels) != len(sheets):
        u.SendMessageW(editor.canvas, 0x115, 7, 0)  # WM_VSCROLL, SB_BOTTOM
        time.sleep(.2)
        last = gui.output / f"{key}-bottom.png"
        pixels.update(visible_ink(editor, last, sheets, bottom=True))
        assert last.read_bytes() != (gui.output / f"{key}.png").read_bytes(), "No scroll to final sheet"
        u.SendMessageW(editor.canvas, 0x115, 6, 0)  # SB_TOP
    assert len(pixels) == len(sheets), f"Missing page captures, checked {list(pixels)}"
    return state, {"result": "PASS", "title": title, "status": status, "glyphs": glyphs,
                   "visible_dark_pixels": pixels, "bibliography": bibliography,
                   "sources": {f: hashlib.sha256(b).hexdigest() for f, b in source.items()}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, default=Path("build/review/starters"))
    parser.add_argument("--only", action="append")
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    app = hashlib.sha256(gui.exe.read_bytes()).hexdigest()
    templates = gui.exe.parent / "templates"
    catalog = (templates / "catalog.tsv").read_bytes()
    entries = [line.split("\t", 2) for line in catalog.decode().splitlines() if line]
    installed = {key: files(templates / key) for key, _, _ in entries}
    # A new paper gets the starter's sources, not its gallery picture (preview.png).
    sources = {key: {f: b for f, b in all.items() if f.endswith((".tex", ".bib"))} for key, all in installed.items()}
    assert entries and len(sources) == len(entries)
    assert set(args.only or []) <= sources.keys(), "Unknown template requested"
    results = {}
    gui.case = "starters"
    with gui.opened("Keep this original document.") as editor:
        preserved = {editor.folder: files(editor.folder)}
        state = editor.state
        for index, (key, _, _) in enumerate(entries):
            if args.only and key not in args.only:
                continue
            gui.case = key
            try:
                state, results[key] = review(editor, entries, index, sources[key], preserved, state)
            except Exception as exc:
                traceback.print_exc()
                grab(editor.frame, gui.output / f"{key}-failed.png")
                # (still on the start page: Escape goes back to the open paper)
                if any(cls.lower() == "edit" and u.IsWindowVisible(h) and t.startswith("Untitled paper")
                       for h, cls, t in windows(parent=editor.frame)):
                    gui.key(editor.tid, 27)
                results[key] = {"result": "FAIL", "reason": repr(exc)}
            print(key, results[key]["result"], results[key].get("status", ""), flush=True)
            record = {"sha256": app, "catalog": hashlib.sha256(catalog).hexdigest(), "templates": results}
            (gui.output / "results.json").write_text(json.dumps(record, indent=2))
    assert app == hashlib.sha256(gui.exe.read_bytes()).hexdigest(), "Executable changed during test"
    assert catalog == (templates / "catalog.tsv").read_bytes()
    assert all(files(templates / key) == contents for key, contents in installed.items())
    return int(any(r["result"] != "PASS" for r in results.values()))


if __name__ == "__main__":
    raise SystemExit(main())
