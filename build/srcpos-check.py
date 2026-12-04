#!/usr/bin/env python3
"""srcpos-check.py <dump dir> <document dir> [page [first line [lines]]]

Checks the source positions of a dump's display lists (wasm-bench DUMP=: p<n>.gdl, p<n>.srcb;
gtxdl.c, engine/c/gtxsrcpos.h) against the document's files:
  - coverage: the page's glyphs (c and t lines) with a position;
  - exactness: a glyph of an ASCII letter or digit whose position is one source byte (l = 0) must
    stand on that letter in the source (fonts with letters at their ASCII codes: TeX's text and
    math italic fonts, not the symbol fonts);
  - with a page: its glyphs as lines of text, each with the source text at its position.
"""
import os, re, sys

# (fonts whose letters are not at their ASCII codes: math symbols, extension, AMS symbols)
SYMFONT = re.compile(r'(sy|ex|cmry|ms[ab]|wasy|stmary|esint|dsrom|bbm|bbold|rsfs|eus[mb]|eufm|pzd|psy)')


def glyphs(gdl, srcb):
    """[(line kind, font tfm, code, h, v, fid, off, len)] of a page; fid/off None without a position"""
    base = {}
    for t in srcb.split():
        f, o = t.split(':')
        base[int(f)] = int(o)
    fonts, names, out = {}, {}, []
    last = {}
    f = cur = None
    for ln in gdl.split('\n'):
        if not ln:
            continue
        k = ln[0]
        a = ln.split(' ')
        if k == 'F':
            fonts[int(a[1])] = a[3]
        elif k == 'N':
            names[int(a[1])] = ' '.join(a[2:])
        elif k == 'f':
            f = int(a[1])
        elif k == 's':
            cur = int(a[1])
        elif k in 'ct' and len(a) > 1 and a[0] in ('c', 't'):
            if k == 'c':
                font, code, h, v, rest = f, int(a[1]), int(a[2]), int(a[3]), a[4:]
            else:
                font, code, h, v, rest = int(a[1]), int(a[2]), int(a[3]), int(a[4]), a[5:]
            fid = off = ln_ = None
            if rest:
                d, _, l = rest[0].partition(':')
                fid = cur
                prev = last.get(fid)
                off = (base.get(fid, 0) if prev is None else prev) + int(d)
                last[fid] = off
                ln_ = int(l) if l else 0
            out.append((k, fonts.get(font, '?'), code, h, v, fid, off, ln_))
    return out, names


def main():
    dump, docdir = sys.argv[1], sys.argv[2]
    page = int(sys.argv[3]) if len(sys.argv) > 3 else None
    first = int(sys.argv[4]) if len(sys.argv) > 4 else 0
    nlines = int(sys.argv[5]) if len(sys.argv) > 5 else 6
    srcs = {}
    pages = sorted(int(m.group(1)) for f in os.listdir(dump) for m in [re.match(r'p(\d+)\.gdl$', f)] if m)
    tot = pos = chk = bad = 0
    bads = []
    for p in pages:
        gdl = open(f'{dump}/p{p}.gdl', encoding='latin-1').read()
        sb = open(f'{dump}/p{p}.srcb').read() if os.path.exists(f'{dump}/p{p}.srcb') else ''
        gs, names = glyphs(gdl, sb)
        for fid, n in names.items():
            if fid not in srcs:
                try:
                    srcs[fid] = open(os.path.join(docdir, n), 'rb').read()
                except OSError:
                    srcs[fid] = b''
        ptot = ppos = 0
        for (k, tfm, code, h, v, fid, off, l) in gs:
            ptot += 1
            if fid is None:
                continue
            ppos += 1
            src = srcs.get(fid, b'')
            if l == 0 and (48 <= code <= 57 or 65 <= code <= 90 or 97 <= code <= 122) and off < len(src)                     and not SYMFONT.search(tfm):
                chk += 1
                if src[off] != code:
                    bad += 1
                    if len(bads) < 12:
                        bads.append(f'p{p} {tfm} {chr(code)!r} at {off}: source {src[max(0, off - 12):off + 12]!r}')
        tot += ptot; pos += ppos
        print(f'p{p}: {ppos}/{ptot} glyphs with a position')
        if p == page:
            lines = {}
            for g in gs:
                lines.setdefault(g[4], []).append(g)
            for v in sorted(lines)[first:first + nlines]:
                row = sorted(lines[v], key=lambda g: g[3])
                print('  line v=%d: %s' % (v, ''.join(chr(g[2]) if 32 < g[2] < 127 else '?' for g in row)))
                for g in row:
                    k, tfm, code, h, vv, fid, off, l = g
                    s = srcs.get(fid, b'')[off:off + l + 1].decode('latin-1') if fid else ''
                    print('    %-4s %-10s %s' % (repr(chr(code)) if 32 < code < 127 else code, tfm, f'{off}:{l} {s!r}' if fid else '-'))
    print(f'all: {pos}/{tot} glyphs with a position ({100.0 * pos / max(tot, 1):.1f}%); '
          f'letters/digits checked {chk}, wrong {bad}')
    for b in bads:
        print('  wrong:', b)


if __name__ == '__main__':
    main()
