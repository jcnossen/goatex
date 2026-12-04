#!/usr/bin/env python3
"""Engine-level categories for the body-only samples written by gtxprof (<id>.body.tsv.ips).

usage: body_engine.py <out dir> <pdftex-prof binary>
Symbolizes sampled instruction pointers with `nm -n` (undoing PIE via gtx_macro's address)
and sums them with categorize.py's categories. IPs outside pdftex go to "libs".
"""
import bisect
import os
import re
import struct
import subprocess
import sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from categorize import CATS  # noqa: E402

out, binary = sys.argv[1], sys.argv[2]
syms = []
for line in subprocess.run(['nm', '-n', '--defined-only', binary], capture_output=True, text=True).stdout.split('\n'):
    f = line.split()
    if len(f) == 3 and f[1] in 'tTwW':
        syms.append((int(f[0], 16), f[2]))
addrs = [a for a, _ in syms]
base_gtx = dict((n, a) for a, n in syms)['gtx_macro']
RX = [(c, re.compile(r)) for c, r in CATS]
ids = sorted(f[:-len('.body.tsv')] for f in os.listdir(out) if f.endswith('.body.tsv'))
cats = [c for c, _ in CATS] + ['other', 'libs']
print('doc\tsamples\t' + '\t'.join(cats))
allsym = Counter()
for did in ids:
    hdr = open(f'{out}/{did}.body.tsv', encoding='latin-1').readline().split('\t')
    slide = int(hdr[1], 16) - base_gtx
    raw = open(f'{out}/{did}.body.tsv.ips', 'rb').read()
    ips = struct.unpack(f'{len(raw)//8}Q', raw)
    acc = Counter()
    for ip in ips:
        a = ip - slide
        i = bisect.bisect_right(addrs, a) - 1
        if i < 0 or a > addrs[-1] + 65536:
            acc['libs'] += 1; allsym['<libs>'] += 1; continue
        name = syms[i][1]
        allsym[name] += 1
        for c, rx in RX:
            if rx.search(name):
                acc[c] += 1; break
        else:
            acc['other'] += 1
    n = max(len(ips), 1)
    print(f'{did}\t{len(ips)}\t' + '\t'.join(f'{100*acc[c]/n:.1f}' for c in cats))
tot = sum(allsym.values())
print('# top functions (all docs, body only): ' + ', '.join(f'{k} {100*v/tot:.1f}%' for k, v in allsym.most_common(25)), file=sys.stderr)
