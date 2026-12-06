"""Test native reference import with isolated projects on a private Windows desktop."""
import argparse
import importlib
from pathlib import Path
import time
import traceback

from windows_gui import click, dimensions, grab, u, until, windows

gui = importlib.import_module("windows-editing")


def control(parent, title):
    return next(h for h, _, t in windows(parent=parent) if t.replace("&", "") == title)


def edits(parent):
    fields = [h for h, cls, _ in windows(parent=parent) if cls.lower() == "edit" and u.IsWindowVisible(h)]
    return sorted(fields, key=lambda h: dimensions(h)[1])


def popup(editor, mode):
    ribbon = control(editor.frame, "Add reference")
    assert u.PostMessageW(ribbon, 0x202, 0, (5 << 16) | 5)
    dialog = until(lambda: next((h for h, _, t in windows(desk=gui.desktop)
                                 if t == "Add reference" and u.IsWindowVisible(h)), None))
    if mode:
        notebook = next((h for h, cls, _ in windows(parent=dialog) if "systab" in cls.lower()), None)
        assert notebook, [(cls, title) for _, cls, title in windows(parent=dialog)]
        click(notebook, (0, 126, 218)[mode], 10)
        assert u.SendMessageW(notebook, 0x130B, 0, 0) == mode, "The reference method tab did not activate"
    return dialog


def enter(editor, field, value):
    click(field)
    assert gui.focus(editor.tid) == field
    gui.type_text(editor.tid, value)
    assert gui.caption(field) == value, gui.caption(field)


def save(dialog):
    click(control(dialog, "Add reference"))
    time.sleep(.15)
    if u.IsWindowVisible(dialog):
        grab(dialog, gui.output / f"import-{gui.case}-failed.png")
        raise AssertionError([t for _, _, t in windows(parent=dialog) if t])


def manual():
    with gui.opened("Write here.") as editor:
        editor.click_text("here.")
        dialog = popup(editor, 2)
        fields = edits(dialog)
        assert len(fields) == 5
        for field, value in zip(fields, ["Sky & sea", "Mira Stone", "2021", "Journal of the Sky"]):
            enter(editor, field, value)
        grab(dialog, gui.output / "manual-entry.png")
        save(dialog)
        bib = editor.folder / "references.bib"
        source = (editor.folder / "main.tex").read_text()
        assert r"Write \cite{stone2021}here." in source, source
        assert "\\bibliographystyle{plain}\n\\bibliography{references}" in source, source
        assert "@misc{stone2021," in bib.read_text() and r"Sky \& sea" in bib.read_text()
        bbl = editor.state.with_name("main.bbl")
        try:
            def bibliography():
                log = bbl.with_suffix(".blg")
                if log.exists() and "error message" in log.read_text(errors="replace"):
                    raise AssertionError(log.read_text(errors="replace")[:1100])
                return bbl.exists() and r"\bibitem{stone2021}" in bbl.read_text()
            until(bibliography)
            until(lambda: "Write[1]here." in "".join(g[0] for g in editor.glyphs()))
        except RuntimeError:
            print([(p.name, p.read_text(errors="replace")[-600:]) for p in editor.state.parent.glob("main.*")
                   if p.suffix in (".blg", ".bbl", ".log", ".aux")], flush=True)
            raise
        grab(editor.frame, gui.output / "rendered-citation.png")


def included():
    with gui.opened(r"\input{notes}") as editor:
        editor.click_text("stones")
        dialog = popup(editor, 1)
        enter(editor, edits(dialog)[0], "@misc{river,title={The river}}")
        save(dialog)
        root = (editor.folder / "main.tex").read_text()
        notes = editor.folder / "notes.tex"
        assert r"\bibliography{references}" in root and r"\cite" not in root, root
        expected = gui.NOTES.replace("stones", r"\cite{river}stones")
        assert notes.read_text() == expected, notes.read_text()
        until(lambda: "River[1]stones" in "".join(g[0] for g in editor.glyphs()))
        time.sleep(.25)
        before = editor.pages()
        editor.click_text("autumn", twice=True)
        gui.type_text(editor.tid, "spring")
        editor.saved(notes, expected.replace("autumn", "spring"), before, "River[1]stonesshineinspring.")


def bibtex():
    original = "@article{existing,title={First paper},doi={10.1234/example}}\n"
    with gui.opened("Write here.\n\\bibliography{papers}", extra_files={"papers.bib": original}) as editor:
        editor.click_text("here.")
        dialog = popup(editor, 1)
        enter(editor, edits(dialog)[0], "@article{newkey,title={Same paper},doi={10.1234/EXAMPLE}}")
        save(dialog)
        assert (editor.folder / "papers.bib").read_text() == original
        assert r"Write \cite{existing}here." in (editor.folder / "main.tex").read_text()
        assert not (editor.folder / "references.bib").exists()


def inline():
    src = "Write here.\n\\begin{thebibliography}{9}\n\\bibitem{stone2021} Old.\n\\end{thebibliography}"
    with gui.opened(src) as editor:
        editor.click_text("here.")
        dialog = popup(editor, 2)
        for field, value in zip(edits(dialog), ["New book", "Mira Stone", "2021"]):
            enter(editor, field, value)
        save(dialog)
        source = (editor.folder / "main.tex").read_text()
        assert r"\cite{stone2021a}" in source and r"\bibitem{stone2021a} Mira Stone. New book. 2021." in source, source
        assert not (editor.folder / "references.bib").exists()


def cancel():
    with gui.opened("Write here.") as editor:
        original = (editor.folder / "main.tex").read_bytes()
        dialog = popup(editor, 1)
        enter(editor, edits(dialog)[0], "@bad{incomplete")
        click(control(dialog, "Add reference"))
        assert u.IsWindowVisible(dialog)
        click(control(dialog, "Cancel"))
        assert (editor.folder / "main.tex").read_bytes() == original
        assert not (editor.folder / "references.bib").exists()


def crossref():
    with gui.opened("Write here.") as editor:
        dialog = popup(editor, 0)
        enter(editor, edits(dialog)[0], "Claude Shannon A Mathematical Theory of Communication")
        click(control(dialog, "Search Crossref"))
        box = next(h for h, cls, _ in windows(parent=dialog) if cls.lower() == "listbox")
        until(lambda: u.SendMessageW(box, 0x018B, 0, 0) > 0)
        grab(dialog, gui.output / "crossref-results.png")
        click(box, 10, 8)
        until(lambda: any(gui.caption(field).startswith("@") for field in edits(dialog)))
        record = gui.caption(edits(dialog)[0])
        assert "shannon" in record.lower() or "communication" in record.lower(), record
        click(control(dialog, "Cancel"))
        dialog = popup(editor, 0)
        doi = "10.1002/j.1538-7305.1948.tb01338.x"
        enter(editor, edits(dialog)[0], "https://doi.org/" + doi)
        click(control(dialog, "Search Crossref"))
        until(lambda: any(gui.caption(field).startswith("@") for field in edits(dialog)))
        record = gui.caption(edits(dialog)[0])
        assert doi in record.lower() and "shannon" in record.lower(), record
        save(dialog)
        assert doi in (editor.folder / "references.bib").read_text().lower()


cases = {f.__name__: f for f in [manual, bibtex, included, inline, cancel, crossref]}
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("bin", type=Path)
parser.add_argument("--out", type=Path, default=Path("build/review/import"))
parser.add_argument("--case", choices=cases, action="append")
parser.add_argument("--online", action="store_true", help="Also query Crossref for the public Shannon fixture")
args = parser.parse_args()
gui.initialize(args.bin, args.out)
selected = args.case or [name for name in cases if args.online or name != "crossref"]
failed = []
for case in selected:
    gui.case = case
    try:
        cases[case]()
        print("PASS", case, flush=True)
    except Exception as error:
        traceback.print_exc()
        failed.append(case)
        print("FAIL", case, repr(error), flush=True)
raise SystemExit(bool(failed))
