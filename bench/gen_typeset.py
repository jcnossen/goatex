#!/usr/bin/env python3
"""Generate bench/typeset.tex: a ~50-page plain-TeX document of text and math.

The text is synthetic (seeded random words from a built-in English vocabulary), so the
file is public domain and reproducible: `python3 gen_typeset.py > typeset.tex`.
It exercises line breaking, hyphenation, font switching, inline and display math,
\\halign tables, footnotes, \\item lists, \\proclaim and the page builder -- no macro tricks.
"""
import random
import sys

R = random.Random(20261130)

WORDS = """
the of and to in is that for it as was with be by on not he this are or his from at which
but have an they you were her she there been one all we their has would when if so no
will more can who what some its into them only than other then any these may over such
after also most made our between through under about where before must great well
before long because each those first during against without within around however
again never always often together although another several between perhaps rather
system function operator boundary analysis structure interpretation macro expansion
paragraph typesetting hyphenation algorithm dimension measurement approximation
convergence representation transformation characteristic independent sufficiently
continuous differentiable integrable polynomial asymptotic estimate inequality
consequence observation construction definition proposition theorem corollary lemma
argument condition assumption hypothesis conclusion approach framework mechanism
efficiency performance interpreter compiler memory storage allocation register token
sequence control category character expansion conditional assignment primitive
grouping penalty glue kerning ligature baseline justification tolerance badness
quantity variable parameter coefficient derivative integral manifold neighbourhood
topology homomorphism isomorphism automorphism eigenvalue eigenvector determinant
matrix vector scalar tensor component orthogonal symmetric positive definite
regular singular bounded compact connected separable complete measurable invariant
remarkable unexpected considerable substantial negligible essential fundamental
particular general special typical arbitrary given fixed small large finite infinite
shows proves implies follows yields requires suggests demonstrates establishes
consider suppose assume define denote recall observe notice verify compute derive
manuscript printer compositor reader author editor publisher typewriter galley
proofreading margin column footnote heading chapter section appendix bibliography
""".split()

GREEK = r"\alpha \beta \gamma \delta \epsilon \zeta \eta \theta \lambda \mu \nu \xi \pi \rho \sigma \tau \phi \chi \psi \omega".split()
LATIN = list("abcdefghknmpqrstuvwxyz")


def sym():
    return R.choice(GREEK + LATIN)


def subsup(s):
    r = R.random()
    if r < 0.25:
        return f"{s}_{R.choice('ijkn')}"
    if r < 0.4:
        return f"{s}^{R.randint(2, 4)}"
    if r < 0.5:
        return f"{s}_{{{R.choice('ijk')}+1}}^{{{R.choice('2pq')}}}"
    return s


def term():
    r = R.random()
    if r < 0.15:
        return rf"\sqrt{{{subsup(sym())}+{subsup(sym())}}}"
    if r < 0.3:
        return rf"{{{subsup(sym())}\over {subsup(sym())}+{R.randint(1, 9)}}}"
    if r < 0.4:
        return rf"\left({subsup(sym())}-{subsup(sym())}\right)^{{{R.randint(2, 5)}}}"
    if r < 0.5:
        return rf"\sin {sym()}+\cos {sym()}"
    return subsup(sym())


def expr(n=None):
    n = n or R.randint(2, 4)
    ops = ["+", "-", r"\cdot ", r"\le ", "=", r"\times "]
    out = term()
    for _ in range(n - 1):
        out += R.choice(ops) + term()
    return out


def inline_math():
    r = R.random()
    if r < 0.5:
        return f"${subsup(sym())}$"
    return f"${expr(R.randint(2, 3))}$"


def display():
    r = R.random()
    if r < 0.3:
        return rf"$$\sum_{{{R.choice('ijk')}=1}}^{{n}} {expr()} \eqno({R.randint(1, 99)})$$"
    if r < 0.5:
        return rf"$$\int_0^{{\infty}} {expr()}\,d{R.choice('xyt')} = {expr(2)}$$"
    if r < 0.7:
        rows = r"\cr ".join(
            f"{expr(2)}&={expr(R.randint(2, 3))}" for _ in range(R.randint(2, 4)))
        return rf"$$\eqalign{{{rows}\cr}}$$"
    if r < 0.85:
        cells = r"\cr ".join("&".join(subsup(sym()) for _ in range(3)) for _ in range(3))
        return rf"$$\pmatrix{{{cells}\cr}}\pmatrix{{{sym()}\cr {sym()}\cr {sym()}\cr}} = {expr(2)}$$"
    return rf"$$\lim_{{n\to\infty}} {{{expr(2)}\over {expr(2)}}} = {sym()}\prod_{{k=1}}^m {term()}$$"


def sentence():
    n = R.randint(8, 22)
    ws = []
    for i in range(n):
        r = R.random()
        if r < 0.06:
            ws.append(inline_math())
        elif r < 0.09:
            ws.append(rf"{{\it {R.choice(WORDS)}\/}}")
        elif r < 0.11:
            ws.append(rf"{{\bf {R.choice(WORDS)}}}")
        else:
            ws.append(R.choice(WORDS))
    if ws[0][0].isalpha():
        ws[0] = ws[0][0].upper() + ws[0][1:]
    s = " ".join(ws)
    if R.random() < 0.15:
        s += ", " + " ".join(R.choice(WORDS) for _ in range(R.randint(3, 8)))
    return s + "."


def paragraph():
    p = " ".join(sentence() for _ in range(R.randint(4, 9)))
    if R.random() < 0.08:
        p += rf"\footnote{{$^{{{R.randint(1, 9)}}}$}}{{{sentence()}}}"
    return p


def table():
    cols = R.randint(3, 5)
    head = "&".join(rf"\bf {R.choice(WORDS)}" for _ in range(cols))
    rows = [head]
    for _ in range(R.randint(4, 8)):
        rows.append("&".join(
            R.choice([R.choice(WORDS), str(R.randint(1, 9999)), f"${subsup(sym())}$"])
            for _ in range(cols)))
    tmpl = "\\strut#\\hfil&&\\quad#\\hfil"
    body = "\\cr\n".join(rows)
    return f"$$\\vbox{{\\offinterlineskip\\halign{{{tmpl}\\cr\\noalign{{\\hrule}}\n{body}\\cr\\noalign{{\\hrule}}}}}}$$"


def section(i):
    out = [rf"\beginsection {i}. {' '.join(R.choice(WORDS).capitalize() for _ in range(R.randint(2, 5)))}", ""]
    for j in range(R.randint(4, 7)):
        out.append(paragraph())
        r = R.random()
        if r < 0.45:
            out.append(display())
        elif r < 0.55:
            out.append(table())
        elif r < 0.65:
            out.append(rf"\proclaim Theorem {i}.{j}. {sentence()} {inline_math()} {sentence()}\par")
        elif r < 0.72:
            for k in range(R.randint(2, 4)):
                out.append(rf"\item{{{k + 1}.}} {sentence()}")
        out.append("")
    return "\n".join(out)


def main(nsec):
    print("% typeset.tex -- generated by gen_typeset.py (seed 20261130); public domain.")
    print("% Typesetting-heavy plain TeX benchmark: text, inline/display math, tables, footnotes.")
    print(r"\hsize=5.5in \vsize=8.5in \parindent=1.5em \tolerance=1000 \hbadness=10000 \vbadness=10000")
    print(r"\hfuzz=2pt \overfullrule=0pt")
    print(r"\headline={\tenrm GooseTeX typesetting benchmark\hfil\folio}")
    print(r"\centerline{\bf A Synthetic Treatise on Typesetting}\bigskip")
    for i in range(1, nsec + 1):
        print(section(i))
    print(r"\bye")


if __name__ == "__main__":
    main(int(sys.argv[1]) if len(sys.argv) > 1 else 30)
