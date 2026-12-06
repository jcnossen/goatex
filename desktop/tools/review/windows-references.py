"""Run the web editor's local label and citation scenarios on a private Windows desktop."""
import argparse
import ctypes
import importlib
from pathlib import Path
import time

from windows_gui import click, dimensions, grab, u, until, windows

gui = importlib.import_module("windows-editing")
body = "Write here.\n\nBefore.\n\n\\ref{fig:old}\n\nAfter.\n\n\\input{chapters/results}\n"
chapter = r"""
\begin{figure}[h]
\caption{Old observation}\label{fig:old}
\end{figure}
\begin{figure}[h]
\caption{A study of phase transitions at several temperatures including a distinctive ultraviolet plateau}
\label{fig:sample}
\end{figure}
\begin{equation}y=1\label{eq:momentum-transfer}\end{equation}
\verb|\label{fig:phantom}|
% \label{fig:commented}
"""
files = {"chapters/results.tex": chapter, "other.tex": r"\label{fig:unrelated}"}


def results(editor):
    box = next(h for h, cls, _ in windows(parent=editor.frame)
               if cls.lower() == "listbox" and u.IsWindowVisible(h))
    count = u.SendMessageW(box, 0x018B, 0, 0)  # LB_GETCOUNT
    rows = []
    for index in range(count):
        size = u.SendMessageW(box, 0x018A, index, 0)
        buf = ctypes.create_unicode_buffer(size + 1)
        u.SendMessageW(box, 0x0189, index, ctypes.addressof(buf))
        rows.append(buf.value)
    return rows


def search(editor, query):
    field = next(h for h, cls, _ in windows(parent=editor.frame) if cls.lower() == "edit"
                 and u.IsWindowVisible(h) and h != gui.focus(editor.tid) and dimensions(h)[2] > 270)
    click(field)
    assert gui.focus(editor.tid) == field
    gui.type_text(editor.tid, query)


def labels():
    with gui.opened(body, extra_files=files) as editor:
        before = editor.pages()
        editor.click_text("here.")
        gui.type_text(editor.tid, r"\ref{")
        rows = results(editor)
        assert len(rows) == 3, rows
        gui.type_text(editor.tid, "ultraviolet plat")
        rows = results(editor)
        assert len(rows) == 1 and "fig:sample" in rows[0] and "Figure" in rows[0], rows
        gui.key(editor.tid, 40)
        gui.key(editor.tid, 13)
        expected = gui.document(body.replace("here.", r"\ref{fig:sample}here."))
        editor.saved(editor.folder / "main.tex", expected, before, "Write2here.")


def reopen_label():
    with gui.opened(body, extra_files=files) as editor:
        before = editor.pages()
        editor.click_command()
        gui.key(editor.tid, 13)
        assert "fig:old" in gui.caption(gui.focus(editor.tid)), gui.caption(gui.focus(editor.tid))
        search(editor, "ultraviolet")
        assert "fig:sample" in results(editor)[0], results(editor)
        gui.key(editor.tid, 40)
        gui.key(editor.tid, 9)
        expected = gui.document(body.replace("fig:old", "fig:sample"))
        editor.saved(editor.folder / "main.tex", expected, before, "Before.2After.")
        gui.key(editor.tid, 37)
        gui.key(editor.tid, 13)
        assert gui.caption(gui.focus(editor.tid)) == r"\ref{fig:sample}"
        gui.key(editor.tid, 27)


def source_label():
    with gui.opened(body, extra_files=files) as editor:
        handle = next(h for h, _, title in windows(parent=editor.frame) if title == "stcwindow")
        before = editor.pages()
        start = gui.document(body).index("Write")
        click(handle, 72, gui.document(body)[:start].count("\n") * 21 + 10)
        gui.key(editor.tid, 36)
        gui.type_text(editor.tid, r"\ref{ultraviolet")
        rows = results(editor)
        assert len(rows) == 1 and "fig:sample" in rows[0], rows
        gui.key(editor.tid, 13)
        target = editor.folder / "main.tex"
        expected = gui.document(r"\ref{fig:sample}" + body)
        time.sleep(.5)
        assert target.read_text() == expected, target.read_text()[:200]
        editor.saved(target, expected, before, "2Write")


def citations():
    papers = ["@article{first,author={River, Alex},title={First paper},year={2020}}",
              "@article{w987654,author={Dale, Kim},title={Telescope observations},year={2021}}"]
    papers.extend(f"@article{{library{i:03d}, author={{Smith, Sam}}, title={{Sky {i}}}, year={{2022}}}}"
                  for i in range(85))
    src = "Write here.\n\n\\bibliography{refs}\n"
    with gui.opened(src, extra_files={"refs.bib": "\n".join(papers)}) as editor:
        editor.click_text("here.")
        gui.type_text(editor.tid, r"\cite{first, ")
        rows = results(editor)
        assert len(rows) == 86 and rows[0].startswith("w987654"), rows[:3]
        gui.type_text(editor.tid, "Dale20")
        assert len(results(editor)) == 1 and results(editor)[0].startswith("w987654"), results(editor)
        for _ in "Dale20":
            gui.key(editor.tid, 8)
        grab(editor.frame, gui.output / "citation-long-list.png")
        for vk in (40, 40, 34, 35, 36, 35, 13):
            gui.key(editor.tid, vk)
        target = editor.folder / "main.tex"
        expected = gui.document(src.replace("here.", r"\cite{first, library084}here."))
        until(lambda: target.read_text() == expected)


def reopen_citation():
    src = ("Before.\n\n\\cite[see]{first}\n\nAfter.\n\n"
           "\\begin{thebibliography}{9}\n\\bibitem{first} One.\n"
           "\\bibitem{second} Telescope measurements.\n\\end{thebibliography}\n")
    with gui.opened(src) as editor:
        before = editor.pages()
        editor.click_command()
        gui.key(editor.tid, 13)
        search(editor, "telescope")
        assert "second" in results(editor)[0], results(editor)
        gui.key(editor.tid, 40)
        gui.key(editor.tid, 13)
        actual = gui.caption(gui.focus(editor.tid))
        assert actual == r"\cite[see]{first,second}", actual
        gui.key(editor.tid, 13)
        expected = gui.document(src.replace("[see]{first}", "[see]{first,second}"))
        editor.saved(editor.folder / "main.tex", expected, before, "After.")


cases = {f.__name__: f for f in [labels, reopen_label, source_label, citations, reopen_citation]}
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("bin", type=Path)
parser.add_argument("--out", type=Path, default=Path("build/review/references"))
parser.add_argument("--case", choices=cases, action="append")
args = parser.parse_args()
gui.initialize(args.bin, args.out)
failed = []
for case in args.case or cases:
    gui.case = case
    try:
        cases[case]()
        print("PASS", case, flush=True)
    except Exception as error:
        failed.append(case)
        print("FAIL", case, repr(error), flush=True)
raise SystemExit(bool(failed))
