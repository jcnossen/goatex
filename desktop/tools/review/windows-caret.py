"""Measure the typeset caret against the visible gaps in a real Windows preview."""
import argparse
import importlib
import json
from pathlib import Path
import string

from windows_gui import dimensions, grab, u

gui = importlib.import_module("windows-editing")
views = importlib.import_module("windows-views")
latency = importlib.import_module("windows-latency")

LETTERS = string.ascii_letters
SAMPLES = [LETTERS[i:i+13] for i in range(0, 52, 13)]
ROWS = [m + m.join(row) + m for m in "Mm" for row in SAMPLES]
ROWS += [string.ascii_lowercase, string.ascii_uppercase, "AVATARToWeYoWaTaVAMiMwmM"]
PREAMBLE = r"""\renewcommand{\maketitle}{}
\setlength{\topmargin}{-60pt}
\setlength{\oddsidemargin}{0pt}
\setlength{\textwidth}{460pt}
"""


def lines(ed, words=None):
    # TeX's glyph positions locate each pair. The expected caret comes from
    # pixels on the unedited page, independently of FreeType and source offsets.
    data = (ed.state.parent / "dl" / (ed.pages()[0] + ".gdl")).read_text().splitlines()
    scale = (dimensions(ed.canvas)[2] - 44) / int(data[0].split()[1])
    sizes, rows = {}, {}
    for line in data:
        fields = line.split()
        if not fields:
            continue
        if fields[0] == "F":
            sizes[int(fields[1])] = int(fields[2]) * scale
        elif fields[0] == "f":
            font = int(fields[1])
        elif fields[0] in ("c", "t"):
            start = 2 if fields[0] == "t" else 1
            code, x, y = map(int, fields[start:start + 3])
            face = int(fields[1]) if start == 2 else font
            rows.setdefault(y, []).append((chr(code), 22 + x * scale, sizes[face]))
    for word, (y, glyphs) in zip(words or SAMPLES + ROWS, rows.items()):
        # T1 and OT1 don't use the Unicode slot numbers for every glyph.
        assert len(glyphs) == len(word), (word, glyphs)
        if word.isascii() and word.isalpha():
            assert "".join(g[0] for g in glyphs) == word, (word, glyphs)
        yield word, [g[1] for g in glyphs], 20 + y * scale, glyphs[0][2]


def click_at(canvas, x, y):
    point = round(y) << 16 | round(x)
    u.SendMessageW(canvas, 0x201, 1, point)
    u.SendMessageW(canvas, 0x202, 0, point)
    latency.redraw(canvas)


def ink_bounds(sample, rows):
    # Render each letter in isolation on the same page. This also covers joins
    # like "ij" or "AV" where overlapping outlines leave no blank pixel column.
    bounds = {}
    for word, xs, y, em in rows:
        start, stop = round(xs[0] - .3 * em), round(xs[-1] + 1.4 * em)
        pixels = sample(start, round(y - .8 * em), stop, round(y + .24 * em))[::4]
        width = stop - start
        for i, (letter, x) in enumerate(zip(word, xs)):
            left = round(x - .3 * em)
            right = round(xs[i+1] - .3 * em) if i+1 < len(xs) else stop
            # Include fractional coverage of the edge columns. A hard black/
            # white threshold rounds each reference outline to a whole pixel.
            coverage = {j: 1 - min(pixels[j-start::width]) / 255 for j in range(left, right)}
            columns = [j for j in coverage if coverage[j] > .05]
            a, b = min(columns), max(columns)
            bounds[letter] = (a + 1 - coverage[a] - x, b + coverage[b] - x)
    return bounds


def measure(ed, sample, bounds, word, xs, y, em, traverse=False):
    w = dimensions(ed.canvas)[2]
    top, bottom = round(y - .79 * em), round(y + .19 * em)
    def strip():
        return sample(0, top, w, bottom)[::4]
    original = strip()
    def check(i, action):
        x0 = xs[i-1] + bounds[word[i-1]][1]
        x1 = xs[i] + bounds[word[i]][0]
        midpoint = (x0 + x1) / 2
        if action == "click":
            click_at(ed.canvas, midpoint, y - .35 * em)
        elif traverse:
            vk = 39 if action == "right" else 37
            handle = gui.focus(ed.tid)
            flags = 1 | (u.MapVirtualKeyW(vk, 0) << 16) | (1 << 24)
            u.SendMessageW(handle, 0x100, vk, flags)
            u.SendMessageW(handle, 0x101, vk, flags | (3 << 30))
            latency.redraw(ed.canvas)
        else:
            gui.key(ed.tid, 39 if action == "right" else 37)
        after = strip()
        # The centroid of the new vertical stroke, including antialiasing.
        weight = [sum(original[j::w]) - sum(after[j::w]) for j in range(w)]
        assert sum(weight) > em * 80, (word, i, "missing caret")
        center = sum((j + .5) * v for j, v in enumerate(weight)) / sum(weight)
        return dict(pair=word[i-1:i+1], action=action, gap=round(midpoint, 3),
                    caret=round(center, 3), error=round(center-midpoint, 3))
    for i in range(1, len(xs)):
        yield check(i, "click")
    if traverse or word in (string.ascii_lowercase, string.ascii_uppercase):
        for i in range(len(xs)-2, 0, -1):
            yield check(i, "left")
        for i in range(2, len(xs)):
            yield check(i, "right")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, default=Path("build/review/caret"))
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    gui.case = "caret"
    samples = [r"\quad ".join(row) for row in SAMPLES]
    body = "\\Large\n" + "".join("\\noindent " + row + "\\par\n" for row in samples + ROWS)
    with gui.opened(body, preamble=PREAMBLE) as ed:
        views.view(ed, "Document")
        grab(ed.frame, gui.output / "before.png")
        rows = list(lines(ed))
        assert len(rows) == len(SAMPLES) + len(ROWS)
        with latency.capture(ed) as sample:
            bounds = ink_bounds(sample, rows[:len(SAMPLES)])
            results = [r for row in rows[len(SAMPLES):] for r in measure(ed, sample, bounds, *row)]
        grab(ed.frame, gui.output / "after.png")
        (gui.output / "positions.json").write_text(json.dumps(results, indent=2))
        errors = sorted(results, key=lambda r: -abs(r["error"]))
        print(len(results), "positions,", sum(abs(r["error"]) > 1 for r in results), "off by over 1 px")
        print("Worst positions:", errors[:8])
        pairs = {r["pair"] for r in results}
        assert all(m+c in pairs and c+m in pairs for m in "Mm" for c in LETTERS)
        assert abs(errors[0]["error"]) <= 1
        # A visible caret must also insert at that exact position in the source.
        assert results[-1]["pair"] == "mM"
        gui.type_text(ed.tid, "7")
        expected = gui.document(body.replace(ROWS[-1], ROWS[-1][:-1] + "7M"), PREAMBLE)
        views.wait_text(ed.folder / "main.tex", lambda s: s == expected, "Typing between m and M")


if __name__ == "__main__":
    main()
