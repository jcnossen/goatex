#!/usr/bin/env python3
"""Sum flat perf profiles (<id>.flat.tsv: id, pct, dso, symbol) into engine categories.

usage: categorize.py <out dir>   (reads index.tsv for doc ids and plain run times)
"""
import collections
import csv
import re
import sys

CATS = [  # (category, regex on "dso:symbol" or bare pdftex symbol), first match wins
    ('images', r'^(libz|libpng)|write_png|adler32|crc32|inflate|addInObj|FileStream|Stream::|Object::|'
               r'XRef|Parser::|Lexer::|PDFDoc|copy_|write_jpg|read_png|epdf|writezip|png_'),
    ('fonts', r'fm_scan_line|^avl_|t1_|edecrypt|comp_fm_entry|writet1|writetype|readtfm|zreadfontinfo|'
              r'ttf_|vf_|hash_insert|ff_|lookup_fontmap|fm_|enc_|load_enc|strcasecmp|vfscanf|sscanf|'
              r'getexpandfont|zcharpw|expandfont|zcopyexpandfont|zgetchar|tfm'),
    ('expansion', r'^(getnext|macrocall|endtokenlist|expand|getavail|zidlookup|zbegintokenlist|'
                  r'zdeletetokenref|zscantoks|conditional|getxtoken|backinput|passtext|xtoken|'
                  r'prefixedcommand|scanint|zeqdefine|zeqworddefine|eqsave|zeqsave|zeqdestroy|unsave|'
                  r'thetoks|zstrtoks|zsearchstring|zstreqstr|zstreqbuf|convtoks|zscankeyword|'
                  r'zscansomethinginternal|insthetoks|scangeneraltext|zshowtokenlist|zflushlist|'
                  r'zprintchar|zprint|zslowprint.*|zprintesc|zprintcs|zprintmeaning|zzreadbuffer|'
                  r'insertrelax|zchangeiflimit|zscanregisternum|zscandimen|scanexpr|zscanglue|'
                  r'zdoregistercommand|zfindsavarray|scancharnum|zscaneightbitint|zgeqdefine|'
                  r'zeqdefine|zgeqworddefine|scanleftbrace|scanoptionalequals|getrtoken|readtoks|'
                  r'zreadtoks|makestring|zsearchstring|slowmakestring|zstrnumber|pseudostart|'
                  r'zmacrocall|scantokens|zscantoks|newsavelevel|zsaforget|zsadef|zsawdef|'
                  r'zcomparestrings|zissaveastringdef|zscanspec|insertsrcspecial)$'),
    ('typesetting', r'^(z?trybreak|z?linebreak|z?hpack|z?vpackage|z?hyphenate|zgetnode|zfreenode|'
                    r'zcopynodelist|zflushnodelist|z?mlisttohlist|buildpage|maincontrol|appspace|'
                    r'zreconstitute|newcharacter|zcharbox|znewnullbox|z?vertbreak|z?prunepagetop|'
                    r'zroundxnoverd|zdividescaled|zxnoverd|znewkern|znewglue|znewpenalty|znewparamglue|'
                    r'znewspec|zfract|zbadness|z?postlinebreak|zeffectivechar|zfetch|zmakeop|zmakeord|'
                    r'zcleanbox|boxend|package|handlerightbrace|z?finalign|initspan|zhpack|alignpeek|'
                    r'zfirmuptheline|zbuildchoices|zvpack|zappendglue|appendkern|zboxend|normparagraph|'
                    r'resumeafterdisplay|aftermath|initmath|zmathkern|zmathglue|zrebox|zvardelimiter|'
                    r'z?pushnest|popnest|z?doendv|initrow|initcol|finrow|fincol|zfetchandcheck|'
                    r'zhyphenate|zfinitetrie|newhyphexceptions|zcharwarning|z?newligitem|znewdisc|'
                    r'zgetautokern|zcopyexpand.*)$'),
    ('pdfout', r'^(z?pdfshipout|z?pdfhlistout|z?pdfvlistout|zpdf.*|pdf_.*|z?pdfprint.*|write_.*|'
               r'zpdfout.*|zoutwhat|zwritetokens|zdvi.*|zmovement|zhlistout|zvlistout|shipout|'
               r'zoutputform|writestreamlength|avl_.*|z?pdfbegin.*|z?pdfend.*|z?pdfcreate.*|'
               r'zappenddestname|zpdfinitfont|zpdfusefont|zcharused.*|zpdfmarkchar|z?sortavail)$'),
    ('file_io', r'_IO_getc|getc@plt|xgetc|input_line|read_line|^libc.so.6:read$|zopenlogfile|'
                r'kpse|loadfmtfile|undump|zfopen|fopen|xfopen|zaopenin|zcheckfmt|ztexbopenin|'
                r'zopeninnameok|getc|fread|_IO_'),
    ('malloc_mem', r'malloc|_int_free|cfree|unlink_chunk|memmove|memset|memcpy|strlen|strcpy|'
                   r'strcmp|kernel.kallsyms'),
]
RX = [(c, re.compile(r)) for c, r in CATS]


def cat(dso, sym):
    key = sym if dso == 'pdftex' else f'{dso}:{sym}'
    for c, rx in RX:
        if rx.search(key) or rx.search(sym):
            return c
    return 'other'


def main(out):
    idx = list(csv.reader(open(f'{out}/index.tsv'), delimiter='\t'))
    cats = [c for c, _ in CATS] + ['other']
    print('doc\tpages\tms\t' + '\t'.join(cats))
    others = collections.Counter()
    tot = collections.Counter()
    for row in idx:
        did, ms = row[0], float(row[3])
        acc = collections.Counter()
        for line in open(f'{out}/{did}.flat.tsv'):
            f = line.rstrip('\n').split('\t')
            sym = f[3].split(' ')[0]
            c = cat(f[2], sym)
            acc[c] += float(f[1])
            if c == 'other':
                others[f'{f[2]}:{sym}'] += float(f[1]) * ms / 100
        s = sum(acc.values()) or 1
        for c in cats:
            tot[c] += acc[c] / s * ms
        print(f'{did}\t{row[2]}\t{ms:.0f}\t' + '\t'.join(f'{100 * acc[c] / s:.1f}' for c in cats))
    T = sum(tot.values())
    print('ALL(time-weighted)\t\t' + f'{T:.0f}\t' + '\t'.join(f'{100 * tot[c] / T:.1f}' for c in cats))
    print('# top "other":', ', '.join(f'{k} {v:.0f}ms' for k, v in others.most_common(12)), file=sys.stderr)


if __name__ == '__main__':
    main(sys.argv[1])
