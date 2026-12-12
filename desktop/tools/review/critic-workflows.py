"""Independent Windows authoring checks against the web editor's page workflows.

Run with python tools/review/critic-workflows.py build/win. Only the test
desktop's focused window receives input. The visible desktop is never switched.
"""
import argparse
import difflib
import hashlib
import importlib.util
import json
from pathlib import Path
import time
from unittest.mock import patch

from windows_gui import click, grab, u

spec = importlib.util.spec_from_file_location("windows_editing", Path(__file__).with_name("windows-editing.py"))
gui = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gui)


def ctrl(editor, vk):
    gui.key(editor.tid, vk, gui.CONTROL)


def source_check(editor, expected, ink=None, file="main.tex"):
    path = editor.folder / file
    end = time.monotonic() + 2
    actual = None
    while time.monotonic() < end:
        time.sleep(.05)
        try:
            actual = path.read_bytes().decode()
            if actual == expected and (ink is None or ink in "".join(g[0] for g in editor.glyphs())):
                return
        except (OSError, IndexError):
            continue
    (gui.output / f"{gui.case}-expected.tex").write_bytes(expected.encode())
    (gui.output / f"{gui.case}-actual.tex").write_bytes((actual or "").encode())
    if expected == actual:
        raise AssertionError(f"saved source matched, missing rendered text {ink!r}")
    delta = difflib.unified_diff(expected.splitlines(), (actual or "").splitlines(), n=0)
    raise AssertionError(" ".join(list(delta)[2:])[:700])


def select_all():
    # atomic_arrows.cjs puts examples of both document delimiters in comments.
    source = (gui.document("Tight body.", "% Example opener: \\begin{document}\n")
              + "% Example closer: \\end{document}\n")
    with patch.object(gui, "document", return_value=source), gui.opened() as ed:
        ed.click_text("Tight")
        ctrl(ed, ord("A"))
        gui.key(ed.tid, 37)
        ctrl(ed, ord("A"))
        gui.key(ed.tid, 8)
        start = source.index(r"\maketitle")
        end = source.index("\n" + r"\end{document}")
        source_check(ed, source[:start] + source[end:])
        ctrl(ed, ord("Z"))
        source_check(ed, source, "Tightbody.")


def undo():
    with gui.opened("Early morning.") as ed:
        original = (ed.folder / "main.tex").read_text()
        ed.click_text("morning", 2)
        gui.type_text(ed.tid, "q")
        source_check(ed, original.replace("morning", "moqrning"), "moqrning")
        ctrl(ed, ord("Z"))
        source_check(ed, original, "morning")
        ctrl(ed, ord("Y"))
        source_check(ed, original.replace("morning", "moqrning"), "moqrning")


def trailing_punctuation():
    # page_hit_layout.cjs atomicPunctuation (web c080357): a click 2, 35 or 90
    # pixels after the period that closes math, a reference, a citation or a
    # command puts the caret after the period and selects nothing.
    body = "\n".join([
        r"\section{Sec}\label{sec:s}",
        r"\begin{equation}y=2\label{eq:y}\end{equation}",
        r"After math $x=1$.", "",
        r"After eqref \eqref{eq:y}.", "",
        r"After ref \ref{sec:s}.", "",
        r"After cite \cite{k1}.", "",
        r"After citep \citep[see][p.~4]{k1,k2}.", "",
        r"After citet \citet{k1}.", "",
        r"After cmd \LaTeX{}.", "",
        "Closing words.", "",
        r"\begin{thebibliography}{9}",
        r"\bibitem[North(2020)]{k1} First.",
        r"\bibitem[South(2022)]{k2} Second.",
        r"\end{thebibliography}",
    ])
    preamble = "\\usepackage{amsmath,natbib}\n"
    source = gui.document(body, preamble)
    phrases = ["math $x=1$.", r"eqref \eqref{eq:y}.", r"ref \ref{sec:s}.", r"cite \cite{k1}.",
               r"citep \citep[see][p.~4]{k1,k2}.", r"citet \citet{k1}.", r"cmd \LaTeX{}."]
    starts = ["Aftermath", "Aftereqref", "Afterref", "Aftercite", "Aftercitep", "Aftercitet", "Aftercmd", "Closing"]
    with gui.opened(body, preamble) as ed:
        right = gui.dimensions(ed.canvas)[2] - 8
        for n, phrase in enumerate(phrases):
            end = source.index(phrase) + len(phrase)
            for distance in (2, 35, 90):
                glyphs = ed.glyphs()
                text = "".join(g[0] for g in glyphs)
                stop = text.index(starts[n + 1], text.index(starts[n]) + len(starts[n]))
                _, x, y = glyphs[text.rindex(".", 0, stop)]
                click(ed.canvas, min(x + distance, right), y)
                gui.type_text(ed.tid, "Q")
                try:
                    source_check(ed, source[:end] + "Q" + source[end:])
                except AssertionError as exc:
                    raise AssertionError(f"{phrase} +{distance}px: {exc}") from None
                ctrl(ed, ord("Z"))
                source_check(ed, source)


def burst_undo(replace):
    # preview.js edit() uses CodeMirror input.type for a typing burst.
    body = r"The \textbf{golden raven} returns."
    with gui.opened(body) as ed:
        ed.click_text("raven", 2 if replace else 0, twice=replace)
        gui.type_text(ed.tid, "hawk")
        changed = gui.document(body.replace("raven", "hawk" if replace else "hawkraven"))
        source_check(ed, changed, "goldenhawk")
        ctrl(ed, ord("Z"))
        source_check(ed, gui.document(body), "goldenraven")
        ctrl(ed, ord("Y"))
        source_check(ed, changed, "goldenhawk")


def nav(body, word, offset, keys, expected):
    with gui.opened(body) as ed:
        ed.click_text(word, offset)
        for vk in keys:
            if isinstance(vk, tuple):
                gui.key(ed.tid, vk[1], vk[0])
            else:
                gui.key(ed.tid, vk)
        gui.type_text(ed.tid, "q")
        source_check(ed, gui.document(expected), "q")


def pending_click():
    body = "Start writing here.\n\nSecond target waits."
    with gui.opened(body) as ed:
        glyphs = ed.glyphs()
        _, x, y = glyphs["".join(g[0] for g in glyphs).index("target")]
        ed.click_text("writing")
        gui.key(ed.tid, ord("Q"))
        click(ed.canvas, x, y)
        gui.key(ed.tid, ord("Z"))
        source_check(ed, gui.document(body.replace("writing", "qwriting").replace("target", "ztarget")), "ztarget")


def pending_reverse():
    body = "Start writing here.\n\nSecond target waits."
    with gui.opened(body) as ed:
        glyphs = ed.glyphs()
        _, x, y = glyphs["".join(g[0] for g in glyphs).index("writing")]
        ed.click_text("target")
        gui.key(ed.tid, ord("Q"))
        click(ed.canvas, x, y)
        gui.key(ed.tid, ord("Z"))
        source_check(ed, gui.document(body.replace("writing", "zwriting").replace("target", "qtarget")), "zwriting")


def pending_correction(last="!"):
    body = "The birds sing."
    with gui.opened(body) as ed:
        ed.click_text("birds", 2, twice=True)
        gui.type_text(ed.tid, "geese")
        gui.key(ed.tid, 37)
        gui.key(ed.tid, 8)
        gui.type_text(ed.tid, "s")
        gui.key(ed.tid, 39)
        gui.type_text(ed.tid, last)
        source_check(ed, gui.document(f"The geese{last} sing."), "geese" + last + "sing")


def preferred_x():
    body = "\\ttfamily\\raggedright\\parindent=0pt\nLabcdefghijk\\par\nLm\\par\nLopqrstuvwxy\\par"
    nav(body, "Labcdefghijk", 7, [40, 40], body.replace("Lopqrstuvwxy", "Lopqrstquvwxy"))


def column_move(key, marker, expected):
    # Four short columns on two pages, exactly as in wrapped_columns.cjs.
    columns = [f"{c}abcdefghijk\\par\n{c}m\\par\n{c}opqrstuvwxy\\par" for c in "LRST"]
    source = ("\\documentclass[twocolumn]{article}\n\\pagestyle{empty}\n\\begin{document}\n"
              "\\ttfamily\\raggedright\\parindent=0pt\n" + "\n\\newpage\n".join(columns)
              + "\n\\end{document}\n")
    with patch.object(gui, "document", return_value=source), gui.opened() as ed:
        ed.click_text(marker, 7)
        gui.key(ed.tid, key)
        gui.type_text(ed.tid, "x")
        changed = source.replace(expected, expected[:7] + "x" + expected[7:])
        source_check(ed, changed)


def math_delete():
    body = "Here is $x+y$. End."
    with gui.opened(body) as ed:
        ed.click_text(".End.")
        gui.key(ed.tid, 37)
        gui.key(ed.tid, 46)
        source_check(ed, gui.document(body.replace("$x+y$", "")), "Hereis.End.")


def math_selection_enter():
    body = "Here is $x+y$. End."
    with gui.opened(body) as ed:
        ed.click_text(".End.")
        gui.key(ed.tid, 37)
        gui.key(ed.tid, 13)
        text = gui.caption(gui.focus(ed.tid))
        assert text == "x+y", f"Expected x+y in the focused editor, saw {text!r}"
        gui.key(ed.tid, 35)
        gui.type_text(ed.tid, "7")
        gui.key(ed.tid, 13)
        source_check(ed, gui.document(body.replace("$x+y$", "$x+y7$")), "x+y7.")


def mixed_math():
    body = "Before.\n\n$\\sim$\n\nAfter."
    with gui.opened(body) as ed:
        ed.click_command()
        gui.key(ed.tid, 13)
        assert gui.caption(gui.focus(ed.tid)) == r"\sim", "The formula editor did not open"
        gui.key(ed.tid, 36)
        for _ in r"\sim":
            gui.key(ed.tid, 46)
        gui.type_text(ed.tid, r"\approx")
        gui.key(ed.tid, 13)
        gui.type_text(ed.tid, "q")
        source_check(ed, gui.document(body.replace(r"$\sim$", r"$\approx$q")), "qAfter.")


def generated_guard(body, token, vk):
    with gui.opened(body) as ed:
        ed.click_text(token)
        gui.key(ed.tid, vk)
        if token == "1Sectiontitle":
            grab(ed.frame, gui.output / "section-number-explanation.png")
        time.sleep(.45)
        source_check(ed, gui.document(body))


def footer(keys, target):
    body = "Find the footer."
    with gui.opened(body) as ed:
        glyph, x, y = ed.glyphs()[-1]
        assert glyph == "1", "Expected a generated footer at the end of the sheet"
        click(ed.canvas, x, y)
        for key in keys:
            gui.key(ed.tid, key)
        gui.type_text(ed.tid, "z")
        time.sleep(.4)
        original = gui.document(body)
        expected = original
        if target == "next":
            expected = original.replace("Second page", "zSecond page")
        elif target == "previous":
            expected = original.replace(body, body + "z")
        source_check(ed, expected)


def atomic_ends(distance):
    # page_hit_layout.cjs requires clicks beyond a trailing period to
    # hit the exterior even when its preceding item is a source-backed atom.
    phrases = [("Math", "$x=1$"), ("Reference", r"\ref{sec:s}"),
               ("Citation", r"\cite{key}"), ("Command", r"\LaTeX{}")]
    body = (r"\section{Sec}\label{sec:s}" + "\n"
            + "\n\n".join(f"{name} {atom}." for name, atom in phrases)
            + "\n" + r"\begin{thebibliography}{9}\bibitem{key}A book.\end{thebibliography}")
    with gui.opened(body) as ed:
        current = gui.document(body)
        for name, atom in phrases:
            glyphs = ed.glyphs()
            ink = "".join(g[0] for g in glyphs)
            dot = ink.index(".", ink.index(name))
            _, x, y = glyphs[dot]
            click(ed.canvas, x + distance, y)
            gui.key(ed.tid, ord("Q"))
            current = current.replace(atom + ".", atom + ".q")
            source_check(ed, current, ".q")
            time.sleep(.25)


def discretionary_boundary():
    body = r"On \hbox{un\discretionary{X}{Y}{Z}broken} next."
    with gui.opened(body) as ed:
        ed.click_text("unZbroken", 3)
        gui.key(ed.tid, 8)
        source_check(ed, gui.document(body.replace("{Z}", "{}")), "unbroken")


def accented_backspace(direct):
    body = r"Accent Caf\'{e} end."
    with gui.opened(body) as ed:
        if direct:
            glyphs = ed.glyphs()
            letters = "".join(g[0] for g in glyphs)
            previous = letters.index("end.") - 1
            ch, x, y = glyphs[previous]
            assert ch == "e", f"Unexpected accent layout {letters!r}"
            click(ed.canvas, x + 3, y)
        else:
            ed.click_text("end.")
            gui.key(ed.tid, 37)
        gui.key(ed.tid, 8)
        source_check(ed, gui.document("Accent Caf end."), "AccentCafend.")


def encoded_letter(left, encoded, right, printed_start, document_mode):
    # Each initial click uses an unambiguous letter on the page. Stepping
    # across a ligature or a TeX letter must affect only that source letter.
    body = left + encoded + right + "."
    with gui.opened(body) as ed:
        if document_mode:
            old_width = gui.dimensions(ed.canvas)[2]
            click(next(h for h, _, title in gui.windows(parent=ed.frame) if title == "Document"))
            gui.until(lambda: gui.dimensions(ed.canvas)[2] > old_width * 1.5)
        for backward, select in [(False, False), (True, False), (False, True), (True, True)]:
            glyphs = ed.glyphs()
            # The M in Müller also appears in the author's surname above.
            _, x, y = glyphs["".join(g[0] for g in glyphs).rindex(printed_start)]
            click(ed.canvas, x, y)
            for _ in range(len(left) + int(backward)):
                gui.key(ed.tid, 39)
            if select:
                gui.key(ed.tid, 37 if backward else 39, gui.SHIFT)
                gui.type_text(ed.tid, "x")
            else:
                gui.key(ed.tid, 8 if backward else 46)
            expected = left + ("x" if select else "") + right + "."
            try:
                source_check(ed, gui.document(expected))
                ctrl(ed, ord("Z"))
                source_check(ed, gui.document(body))
            except AssertionError as error:
                raise AssertionError(f"{backward=} {select=}: {error}") from error
            time.sleep(.25)


def protected_heading():
    body = r"\begin{abstract}Abstractbody.\end{abstract}"
    with gui.opened(body) as ed:
        ed.click_text("Abstract", 3)
        gui.type_text(ed.tid, "q")
        time.sleep(.4)
        source_check(ed, gui.document(body))
        gui.key(ed.tid, 39)
        gui.type_text(ed.tid, "z")
        source_check(ed, gui.document(body.replace("Abstractbody", "zAbstractbody")), "zAbstractbody")


def included_swap():
    with gui.opened() as ed:
        ed.click_text("stones", 3, twice=True)
        gui.type_text(ed.tid, "leaves")
        source_check(ed, gui.NOTES.replace("stones", "leaves"), "Riverleavesshine", "notes.tex")
        time.sleep(.2)
        ed.click_text("meadow", 2, twice=True)
        gui.type_text(ed.tid, "valley")
        source_check(ed, gui.document(gui.BODY.replace("meadow", "valley")), "quietvalley")
        source_check(ed, gui.NOTES.replace("stones", "leaves"), "Riverleavesshine", "notes.tex")


def formatted_word():
    body = r"The \textbf{golden raven} returns."
    with gui.opened(body) as ed:
        ed.click_text("raven", 2, twice=True)
        gui.type_text(ed.tid, "hawk")
        source_check(ed, gui.document(body.replace("raven", "hawk")), "goldenhawk")


def reverse_drag():
    body = r"The \textit{white river} returns."
    with gui.opened(body) as ed:
        glyphs = ed.glyphs()
        ink = "".join(g[0] for g in glyphs)
        _, x, y = glyphs[ink.index("river")]
        _, xx, yy = glyphs[ink.index("white")]
        u.SendMessageW(ed.canvas, 0x201, 1, y << 16 | x)
        u.SendMessageW(ed.canvas, 0x200, 1, yy << 16 | xx)
        u.SendMessageW(ed.canvas, 0x202, 0, yy << 16 | xx)
        gui.type_text(ed.tid, "blue ")
        source_check(ed, gui.document(body.replace("white", "blue")), "blueriver")


def plain_ends():
    body = "A short sentence.\n\nCompare this;\n\nHere is a colon:\n\nFinal \\textbf{word}."
    with gui.opened(body) as ed:
        current = gui.document(body)
        for phrase in ["sentence.", "this;", "colon:", "word}."]:
            glyphs = ed.glyphs()
            printed = "".join(g[0] for g in glyphs)
            token = phrase.replace("}", "")
            _, x, y = glyphs[printed.index(token) + len(token) - 1]
            click(ed.canvas, x + 90, y)
            gui.key(ed.tid, ord("Q"))
            current = current.replace(phrase, phrase + "q")
            source_check(ed, current, token + "q")
            time.sleep(.2)


def main():
    body = "Leading $p+q$\n\nNext."
    word_body = r"A \textbf{bold raven} lands here."
    math_body = "Alpha $x+y$ returns."
    paragraphs = "\nOne line within.\nSecond line within.\n\nNew topic."
    control = gui.CONTROL
    shift = gui.SHIFT
    scenarios = {
        "undo": undo,
        "undo-burst": lambda: burst_undo(False),
        "undo-replacement": lambda: burst_undo(True),
        "accented-backspace": lambda: accented_backspace(False),
        "accented-direct": lambda: accented_backspace(True),
        "select-all": select_all,
        "pending-click": pending_click,
        "pending-reverse": pending_reverse,
        "pending-correction": pending_correction,
        "pending-letter": lambda: pending_correction("x"),
        "atomic-ends-near": lambda: atomic_ends(4),
        "atomic-ends-middle": lambda: atomic_ends(35),
        "atomic-ends-far": lambda: atomic_ends(90),
        "footer-guard": lambda: footer([], "protected"),
        "footer-next-page": lambda: footer([39], "next"),
        "footer-previous-word": lambda: footer([37], "previous"),
        "footer-return": lambda: footer([39, 37], "protected"),
        "preferred-x": preferred_x,
        "math-end": lambda: nav(body, "Leading", 1, [35], body.replace("$p+q$", "$p+q$q")),
        "word-forward": lambda: nav(word_body, "bold", 1, [(control, 39)], word_body.replace("raven", "qraven")),
        "punctuation": plain_ends,
        "column-down": lambda: column_move(40, "Lopqrstuvwxy", "Rabcdefghijk"),
        "column-up": lambda: column_move(38, "Rabcdefghijk", "Lopqrstuvwxy"),
        "column-next-page": lambda: column_move(40, "Ropqrstuvwxy", "Sabcdefghijk"),
        "math-delete": math_delete,
        "math-selection-enter": math_selection_enter,
        "math-before-period": lambda: nav("Here is $x+y$. End.", ".End.", 0, [], "Here is $x+y$q. End."),
        "word-backward": lambda: nav(word_body, "raven", 2, [(control, 37)], word_body.replace("raven", "qraven")),
        "word-before-math": lambda: nav(math_body, "Alpha", 2, [(control, 39)], "Alpha q$x+y$ returns."),
        "word-after-math": lambda: nav(math_body, "returns", 0, [(control, 37)], "Alpha $x+y$q returns."),
        "paragraph-down": lambda: nav(paragraphs, "One", 1, [(control, 40)], paragraphs.replace("New", "qNew")),
        "paragraph-up": lambda: nav(paragraphs, "Second", 2, [(control, 38)], paragraphs.replace("One", "qOne")),
        "trailing-punctuation": trailing_punctuation,
        "shift-left": lambda: nav("Read Nine.", "Nine.", 4, [(shift, 37)] * 2, "Read Niq."),
        "shift-right": lambda: nav("Read Nine.", "Nine.", 0, [(shift, 39)] * 2, "Read qne."),
        "mixed-math": mixed_math,
        "discretionary-backspace": discretionary_boundary,
        "protect-section": lambda: generated_guard(r"\section{Sectiontitle}Body.", "1Sectiontitle", ord("Q")),
        "protect-list": lambda: generated_guard(r"\begin{enumerate}\item Listtext.\end{enumerate}", "1.Listtext", 8),
        "protect-bibliography": lambda: generated_guard(r"\begin{thebibliography}{9}\bibitem{ref} Bibentry.\end{thebibliography}", "References", 46),
        "abstract-protection": protected_heading,
        "include-round-trip": included_swap,
        "protect-caption": lambda: generated_guard(r"\begin{figure}[h!]\centering\fbox{Figurebody}\caption{Captiontext}\end{figure}", "Figure1", ord("Z")),
        "protect-bib-item": lambda: generated_guard(r"\begin{thebibliography}{9}\bibitem{ref} Bibentry.\end{thebibliography}", "[1]", 13),
        "protect-equation-tag": lambda: generated_guard(r"\begin{equation}x=3\end{equation}", "(1)", ord("Q")),
        "formatted-double-click": formatted_word,
        "formatted-reverse-drag": reverse_drag,
    }
    # Match all eight encoded_letters.cjs examples in both workspace modes.
    examples = {
        "braced": ("Entr", r"\'{e}", "es", "Entr"),
        "unbraced": ("M", r'\"u', "ller", "M"),
        "nested": ("For", r"\'{\^e}", "t", "For"),
        "delimited": ("Gro", "\\ss ", "en", "Gro"),
        "first-ligature": ("O", "f", "fice", "O"),
        "unicode": ("Caf", "é", "s", "Caf"),
        "ligature": ("Af", "f", "inity", "A"),
        "command": ("Stra", r"\ss{}", "e", "Stra"),
    }
    for prefix in ("", "document-"):
        for name, args in examples.items():
            scenarios[prefix + "encoded-" + name] = lambda a=args, doc=bool(prefix): encoded_letter(*a, doc)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, default=Path("build/critic-dec6"))
    parser.add_argument("--case", choices=scenarios, action="append")
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    binary = hashlib.sha256(gui.exe.read_bytes()).hexdigest()
    print(f"Reviewing {gui.exe} {binary}", flush=True)
    results = {}
    attempts = {}
    for name in args.case or list(scenarios):
        attempts[name] = attempts.get(name, 0) + 1
        # Keep each repeat, including an early failure followed by a pass.
        gui.case = name if attempts[name] == 1 else f"{name}-{attempts[name]}"
        if hashlib.sha256(gui.exe.read_bytes()).hexdigest() != binary:
            raise RuntimeError("Candidate changed during review; rerun against one executable")
        try:
            scenarios[name]()
            results[gui.case] = "PASS"
        except Exception as exc:
            results[gui.case] = f"FAIL {type(exc).__name__}: {exc}"
        print(gui.case, results[gui.case], flush=True)
        (gui.output / "results.json").write_text(json.dumps({"sha256": binary, "scenarios": results}, indent=2))
    passed = sum(v == "PASS" for v in results.values())
    print(f"{passed}/{len(results)} scenarios passed", flush=True)
    return int(passed != len(results))


if __name__ == "__main__":
    raise SystemExit(main())
