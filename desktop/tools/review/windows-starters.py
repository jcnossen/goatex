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

from windows_gui import C, click, dimensions, grab, u, until, windows

gui = importlib.import_module("windows-editing")
paper = importlib.import_module("windows-paper")
ISSUES = re.compile(r"^!|undefined (?:citations|references)|(?:Citation|Reference) .+ undefined|"
                    r"Rerun to get (?:cross-references right|citations correct)|"
                    r"Label\(s\) may have changed", re.I | re.M)


def files(folder):
    return {f.relative_to(folder).as_posix(): f.read_bytes() for f in folder.rglob("*") if f.is_file()}


def choose(editor, entries, index, name):
    button = paper.named(editor.frame, "New paper")
    assert u.PostMessageW(button, 0x202, 0, 5 << 16 | 5)
    dialog = until(lambda: next((h for h, _, t in windows(desk=gui.desktop)
                                 if t == "New paper" and u.IsWindowVisible(h)), None))
    fields = [h for h, cls, _ in windows(parent=dialog) if cls.lower() == "edit" and u.IsWindowVisible(h)]
    field = next(h for h in fields if gui.caption(h) == "Untitled paper")
    assert any(Path(gui.caption(h)) == editor.folder.parent for h in fields if h != field), \
        "New paper would create the project outside this disposable workspace"
    click(field)
    gui.key(editor.tid, 36)
    gui.key(editor.tid, 35, gui.SHIFT)
    gui.type_text(editor.tid, name)
    assert gui.caption(field) == name
    combo = paper.dropdown(dialog)
    count = u.SendMessageW(combo, 0x146, 0, 0)  # CB_GETCOUNT
    assert count == len(entries), f"Dialog offers {count} templates, catalog has {len(entries)}"
    names = []
    for i in range(count):
        length = u.SendMessageW(combo, 0x149, i, 0)
        assert length > 0
        buf = C.create_unicode_buffer(length + 1)
        u.SendMessageW(combo, 0x148, i, C.addressof(buf))
        names.append(buf.value)
    assert names == [row[1] for row in entries], names
    click(combo)
    gui.key(editor.tid, 36)
    for _ in range(index):
        gui.key(editor.tid, 40)
    gui.key(editor.tid, 13)
    assert u.SendMessageW(combo, 0x147, 0, 0) == index
    note = " ".join(entries[index][2].split())
    assert any(" ".join(t.split()) == note for _, _, t in windows(parent=dialog)), \
        "Template description did not follow the selected item"
    if index in (0, len(entries) - 1):
        grab(dialog, gui.output / f"{gui.case}-choice.png")
    click(paper.named(dialog, "Create paper"))
    until(lambda: not u.IsWindowVisible(dialog))


def preview(editor, target, old):
    until(lambda: gui.caption(editor.frame).endswith(" - " + target.name))
    def ready():
        labels = [t for h, _, t in windows(parent=editor.frame) if t and u.IsWindowVisible(h)]
        failures = [t for t in labels if t.startswith(("!", "BibTeX failed", "preview failed"))]
        assert not failures, failures
        status = next((s for s in labels if re.fullmatch(r"\d+ pages?", s)), None)
        if status:
            for path in target.parent.glob("goatex-*/state/pages"):
                if path != old and len(path.read_text().splitlines()) == int(status.split()[0]):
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
    sources = {key: files(templates / key) for key, _, _ in entries}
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
                for h, _, t in windows(desk=gui.desktop):
                    if t == "New paper" and u.IsWindowVisible(h):
                        grab(h, gui.output / f"{key}-dialog-failed.png")
                        click(paper.named(h, "Cancel"))
                results[key] = {"result": "FAIL", "reason": repr(exc)}
            print(key, results[key]["result"], results[key].get("status", ""), flush=True)
            record = {"sha256": app, "catalog": hashlib.sha256(catalog).hexdigest(), "templates": results}
            (gui.output / "results.json").write_text(json.dumps(record, indent=2))
    assert app == hashlib.sha256(gui.exe.read_bytes()).hexdigest(), "Executable changed during test"
    assert catalog == (templates / "catalog.tsv").read_bytes()
    assert all(files(templates / key) == contents for key, contents in sources.items())
    return int(any(r["result"] != "PASS" for r in results.values()))


if __name__ == "__main__":
    raise SystemExit(main())
