"""Check physical click and arrow positions against letter outlines in several TeX fonts."""
import argparse
import importlib
import json
from pathlib import Path
import string

caret = importlib.import_module("windows-caret")
gui = caret.gui
LETTERS = string.ascii_letters
LATIN = "".join(chr(i) for i in range(192, 256) if chr(i).isalpha())
SPECIAL = dict(zip("#$%&_{}", [r"\#", r"\$", r"\%", r"\&", r"\_", r"\{", r"\}"]))
SPECIAL.update({"\\": r"\textbackslash{}", "^": r"\textasciicircum{}", "~": r"\textasciitilde{}"})
FONTS = {
    "times": ("", LETTERS + string.digits + string.punctuation),
    "helvetica": (r"\sffamily", LETTERS + string.digits + string.punctuation),
    "bold": (r"\sffamily\bfseries", LETTERS),
    "latin": ("", "Mm" + LATIN),
    "verbatim": ("", LETTERS + string.digits + string.punctuation),
}


def run(name, m):
    gui.case = "caret-" + name + "-" + m
    style, chars = FONTS[name]
    samples = [chars[i:i+12] for i in range(0, len(chars), 12)]
    words = [m + m.join(row) + m for row in samples]

    def tex(word):
        if name == "verbatim":
            delim = next(c for c in "|!?+" if c not in word)
            return r"\verb" + delim + word + delim
        return "".join(SPECIAL.get(c, c) for c in word)

    reference = [r"\quad ".join(map(tex, row)) for row in samples]
    body = "\\large" + style + "\n" + "".join(
        "\\noindent " + row + "\\par\n" for row in reference + list(map(tex, words)))
    preamble = caret.PREAMBLE + "\\usepackage[T1]{fontenc}\n\\usepackage{mathptmx,helvet,microtype}\n"
    with gui.opened(body, preamble) as ed:
        caret.views.view(ed, "Document")
        rows = list(caret.lines(ed, samples + words))
        assert len(rows) == len(samples + words)
        results = []
        # Thousands of probes need just the document. Capturing the ribbon,
        # file tree and other controls on every arrow dominates this sweep.
        with caret.latency.capture(ed, canvas_only=True) as sample:
            bounds = caret.ink_bounds(sample, rows[:len(samples)])
            for row in rows[len(samples):]:
                results.extend(caret.measure(ed, sample, bounds, *row, traverse=True))
        # Windows filenames are case-insensitive, so M.json would overwrite m.json.
        case = "upper" if m.isupper() else "lower"
        (gui.output / f"caret-{name}-{case}.json").write_text(json.dumps(results, indent=2))
        failures = [r for r in results if abs(r["error"]) > 1]
        print(gui.case, len(results), "positions,", len(failures), "misses", failures[:5], flush=True)
        assert not failures


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, default=Path("build/review/caret-fonts"))
    parser.add_argument("--font", choices=FONTS, action="append")
    parser.add_argument("--letter", choices="Mm", action="append")
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    for name in args.font or FONTS:
        for letter in args.letter or "Mm":
            run(name, letter)
