"""Exercise real Windows undo/redo shortcuts against exact source bytes and rendered pages."""
import argparse
import importlib
from pathlib import Path
import random
import time
import traceback

from windows_gui import click, until, windows

gui = importlib.import_module("windows-editing")
views = importlib.import_module("windows-views")


def shortcut(ed, key="Z", shift=False):
    gui.key(ed.tid, ord(key), gui.CONTROL | (gui.SHIFT if shift else 0))


def check(ed, expected, pages=None, name="main.tex", changed=None):
    path = ed.folder / name
    deadline = time.monotonic() + 5
    actual = None
    while time.monotonic() < deadline:
        try:
            actual = path.read_bytes()
            if actual == expected.encode():
                now = ed.pages()
                if (pages is None or now == pages) and now != changed:
                    return now
        except OSError:
            pass
        time.sleep(.025)
    raise AssertionError((name, expected.encode(), actual, pages, ed.pages()))


def cycle(ed, expected, original, before, shift=False):
    after = check(ed, expected, changed=before)
    shortcut(ed)
    check(ed, original, before)
    shortcut(ed, "Z" if shift else "Y", shift)
    check(ed, expected, after)
    shortcut(ed)
    check(ed, original, before)


def formula():
    body = "Here are the readings."
    with gui.opened(body) as ed:
        before = ed.pages()
        ed.click_text("readings")
        gui.type_text(ed.tid, "$")
        time.sleep(.65)
        gui.type_text(ed.tid, "x+7$")
        cycle(ed, gui.document(body.replace("readings", r"\(x+7\)readings")), gui.document(body), before)


def existing():
    body = "Before.\n\n$x+7$\n\nAfter.\n"
    with gui.opened(body) as ed:
        before = ed.pages()
        ed.click_command()
        shortcut(ed, "A")
        gui.type_text(ed.tid, "m+3")
        cycle(ed, gui.document(body.replace("x+7", "m+3")), gui.document(body), before, True)


def commands():
    long_sum = "+".join("x_{" + str(i) + "}" for i in range(1, 16))
    cases = [(r"$\alpha$", r"\alpha"), (r"$\frac{a}{b}$", r"\frac{a}{b}"),
             (r"\[x+y\]", "x+y"), (r"\begin{align}a&=b\end{align}", "a&=b"),
             (r"$\sqrt{x^2+1}$", r"\sqrt{x^2+1}"), (r"$\sum_{n=1}^N n$", r"\sum_{n=1}^N n"),
             ("$" + long_sum + "$", long_sum)]
    for i, (command, inner) in enumerate(cases):
        body = "Before.\n\n" + command + "\n\nAfter.\n"
        preamble = "\\usepackage{amsmath}\n"
        with gui.opened(body, preamble) as ed:
            original = gui.document(body, preamble)
            before = ed.pages()
            if inner == long_sum:
                ed.click_text("Before.x", len("Before."))
            elif inner.startswith(r"\sum"):
                # Target the full-size summand, away from the stacked limits.
                ed.click_text("nAfter.")
            else:
                ed.click_command()
            until(lambda: gui.caption(gui.focus(ed.tid)) == inner)
            gui.key(ed.tid, 35, gui.CONTROL)  # Ctrl+End reaches the end of wrapped source.
            gui.type_text(ed.tid, "+7")
            gui.key(ed.tid, 13)
            cycle(ed, original.replace(command, command.replace(inner, inner + "+7")), original, before, i % 2)
            print("PASS", command, flush=True)


def structure():
    body = r"\begin{itemize}\item Before sunrise.\end{itemize}"
    with gui.opened(body) as ed:
        views.view(ed, "Document")
        before = ed.pages()
        ed.click_text("sunrise")
        gui.key(ed.tid, 13)
        cycle(ed, gui.document(body.replace(" sunrise", "\n\\item sunrise")), gui.document(body), before)
        ed.click_text("sunrise")
        gui.type_text(ed.tid, r"\alpha")
        gui.key(ed.tid, 13)
        cycle(ed, gui.document(body.replace("sunrise", r"$\alpha$sunrise")), gui.document(body), before)


def included():
    with gui.opened() as ed:
        before = ed.pages()
        ed.click_text("Marsh")
        gui.type_text(ed.tid, "New")
        first = check(ed, gui.document(gui.BODY.replace("Marsh", "NewMarsh")), changed=before)
        ed.click_text("River")
        gui.type_text(ed.tid, "Old")
        check(ed, "Old" + gui.NOTES, name="notes.tex", changed=first)
        shortcut(ed)
        check(ed, gui.NOTES, first, "notes.tex")
        ed.click_text("NewMarsh")
        shortcut(ed)
        check(ed, gui.document(gui.BODY), before)


def source():
    body = "Meadow and stream."
    with gui.opened(body) as ed:
        before = ed.pages()
        text = gui.document(body)
        handle = next(h for h, _, title in windows(parent=ed.frame) if title == "stcwindow")
        click(handle, 72, text[:text.index(body)].count("\n") * 21 + 10)
        gui.key(ed.tid, 36)
        gui.type_text(ed.tid, "Wood")
        cycle(ed, text.replace(body, "Wood" + body), text, before, True)


def bursts():
    with gui.opened() as ed:
        before = ed.pages()
        ed.click_text("Marsh")
        gui.type_text(ed.tid, "Fast")
        shortcut(ed)
        time.sleep(.45)
        check(ed, gui.document(gui.BODY), before)
        shortcut(ed, "Y")
        first = check(ed, gui.document(gui.BODY.replace("Marsh", "FastMarsh")), changed=before)
        time.sleep(.65)
        gui.type_text(ed.tid, "Green")
        check(ed, gui.document(gui.BODY.replace("Marsh", "FastGreenMarsh")), changed=first)
        shortcut(ed)
        check(ed, gui.document(gui.BODY.replace("Marsh", "FastMarsh")), first)
        shortcut(ed)
        check(ed, gui.document(gui.BODY), before)


def stack():
    words = ["Mountain", "River", "Stone", "Birch", "Maple", "Willow", "Pine", "Blue",
             "Meadow", "Forest", "West", "Ridge"]
    body = "\n\n".join(r"\textbf{" + word + r"} and water." for word in words)
    with gui.opened(body) as ed:
        views.view(ed, "Document")
        original = gui.document(body)
        history = [(original, ed.pages())]
        for word in words:
            ed.click_text(word)
            gui.type_text(ed.tid, "New")
            text = history[-1][0].replace(word, "New" + word)
            history.append((text, check(ed, text, changed=history[-1][1])))
        for text, pages in reversed(history[:-1]):
            shortcut(ed)
            check(ed, text, pages)
        for text, pages in history[1:]:
            shortcut(ed, "Y")
            check(ed, text, pages)
        shortcut(ed)
        check(ed, *history[-2])
        ed.click_text("Ridge")
        gui.type_text(ed.tid, "Old")
        branched = history[-2][0].replace("Ridge", "OldRidge")
        pages = check(ed, branched, changed=history[-2][1])
        shortcut(ed, "Y")
        time.sleep(.4)
        check(ed, branched, pages)


def sweep(seed, rounds):
    rng = random.Random(seed)
    templates = [
        r"\section{WORD}", r"\noindent WORD", r"\textbf{WORD}", r"\emph{WORD}",
        r"\textit{WORD}", r"\textsf{WORD}", r"\texttt{WORD}", r"\underline{WORD}",
        r"\textbf{\emph{WORD}}", r"{\large WORD}", r"{\small WORD}", r"\mbox{WORD}",
        r"\begin{center}WORD\end{center}", r"\begin{itemize}\item WORD\end{itemize}",
        r"\begin{enumerate}\item WORD\end{enumerate}", r"\begin{tabular}{ll}WORD & East\end{tabular}",
        r"\begin{quote}WORD\end{quote}", r"\(a+b\) WORD", r"\subsection{WORD}",
    ]
    words = ["M" + chr(97 + i) + "rden" for i in range(len(templates))]
    body = "\n\n".join(t.replace("WORD", w) for t, w in zip(templates, words))
    preamble = "\\renewcommand{\\maketitle}{}\n"
    original = gui.document(body, preamble)
    with gui.opened(body, preamble) as ed:
        before = ed.pages()
        for n in range(rounds):
            order = list(range(len(words)))
            rng.shuffle(order)
            for i in order:
                w = words[i]
                op = (n + i) % 4
                at = rng.randrange(1, len(w) - 1)
                insert = "".join(rng.choices("abmnpqxyz", k=rng.randint(1, 5)))
                print(seed, n, templates[i], op, at, insert, flush=True)
                ed.click_text(w, twice=op == 0)
                if op:
                    for _ in range(at):
                        gui.key(ed.tid, 39)
                if op <= 1:
                    gui.type_text(ed.tid, insert)
                    result = insert if op == 0 else w[:at] + insert + w[at:]
                else:
                    gui.key(ed.tid, 8 if op == 2 else 46)
                    cut = at - (op == 2)
                    result = w[:cut] + w[cut + 1:]
                cycle(ed, original.replace(w, result), original, before, bool((n + i) % 2))
        print(f"PASS {rounds * len(words)} randomized edit cycles", flush=True)


if __name__ == "__main__":
    tests = (formula, existing, included, source, bursts, structure, commands, stack, sweep)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, default=Path("build/review"))
    parser.add_argument("--seed", type=int, default=4819)
    parser.add_argument("--rounds", type=int, default=4)
    parser.add_argument("--case", choices=[t.__name__ for t in tests], action="append")
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    failed = []
    for test in tests:
        if args.case and test.__name__ not in args.case:
            continue
        gui.case = "undo-" + test.__name__
        try:
            test(args.seed, args.rounds) if test == sweep else test()
            print("PASS", gui.case, flush=True)
        except Exception:
            failed.append(gui.case)
            traceback.print_exc()
    if failed:
        raise SystemExit("Failed " + ", ".join(failed))
