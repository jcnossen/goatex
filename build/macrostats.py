#!/usr/bin/env python3
"""Summarise gtxprof TSVs (<id>.tex.tsv) across documents.

usage: macrostats.py <out dir> [top N]
"""
import collections
import csv
import re
import sys

out = sys.argv[1]
TOP = int(sys.argv[2]) if len(sys.argv) > 2 else 40
import os
EXCL = set(os.environ.get('EXCLUDE', '').split())
idx = [r[0] for r in csv.reader(open(f'{out}/index.tsv'), delimiter='\t') if r[0] not in EXCL]


def family(name):
    n = name.lstrip('\\')
    if ':' in n and re.match(r'^_*[a-z]+_', n): return 'expl3'
    if n.startswith('__') or re.match(r'^[a-z]+_[a-z_]+$', n): return 'expl3'
    for pre, fam in [('pgf', 'pgf/tikz'), ('tikz', 'pgf/tikz'), ('pgfplots', 'pgf/tikz'),
                     ('MT@', 'microtype'), ('cref', 'cleveref'), ('Hy', 'hyperref'),
                     ('hyper', 'hyperref'), ('KV@', 'keyval'), ('UTF', 'inputenc'),
                     ('@', 'latex-internal'), ('font@', 'nfss'), ('f@', 'nfss'), ('T1/', 'nfss'),
                     ('OT1/', 'nfss'), ('OML/', 'nfss'), ('OMS/', 'nfss'), ('U/', 'nfss')]:
        if n.startswith(pre): return fam
    if '@' in n: return 'latex-internal'
    if n.startswith('<active'): return 'active-char'
    return 'other/user'


tot = collections.Counter()
per = collections.defaultdict(lambda: collections.Counter())
fam_calls = collections.Counter(); fam_self = collections.Counter()
inner = collections.Counter(); pure_impure = collections.Counter()
stable_calls = 0; redef_calls = 0; all_calls = 0; samples = 0; nomacro = 0
for did in idx:
    rows = open(f'{out}/{did}.tex.tsv', encoding='latin-1').read().split('\n')
    hdr = [r for r in rows if r.startswith('#')]
    for h in hdr:
        f = h.split('\t')
        if f[0] == '#samples':
            samples += int(f[1]); nomacro += int(f[3]) + int(f[5])
        if f[0] == '#innermost':
            for kv in f[1:]:
                k, v = kv.rsplit(':', 1); inner[k] += int(v)
        if f[0] == '#calls_by_class':
            for kv in f[1:]:
                k, v = kv.split(':'); pure_impure[k] += int(v)
    body = [r for r in rows if r and not r.startswith('#')]
    for r in csv.DictReader(body, delimiter='\t'):
        n = r['name']; c = int(r['calls']); rd = int(r['redefs'])
        for k in ('calls', 'redefs', 'self', 'incl'):
            per[n][k] += int(r[k])
        per[n]['docs'] += 1
        per[n]['ntok'] = r['ntok']; per[n]['nunexp'] = r['nunexp']; per[n]['unexp'] = r['unexpandable']
        all_calls += c
        if rd == 0: stable_calls += c
        else: redef_calls += c
        fam_calls[family(n)] += c; fam_self[family(n)] += int(r['self'])

print(f'docs {len(idx)}; samples {samples} (no macro on the input stack: {100*nomacro/samples:.1f}%)')
print(f'macro calls {all_calls:,}; calls to macros never redefined during the run: {100*stable_calls/all_calls:.1f}%')
pi = sum(pure_impure.values())
print(f'calls whose body is pure expansion (no unexpandable cs): {100*pure_impure["pure"]/pi:.1f}%')
it = sum(inner.values())
print('innermost input level at sample time: ' + ', '.join(f'{k} {100*v/it:.1f}%' for k, v in inner.most_common()))
print('calls by family: ' + ', '.join(f'{k} {100*v/all_calls:.1f}%' for k, v in fam_calls.most_common()))
ss = sum(fam_self.values())
print('self samples by family: ' + ', '.join(f'{k} {100*v/ss:.1f}%' for k, v in fam_self.most_common()))
calls_sorted = sorted(per.items(), key=lambda kv: -kv[1]['calls'])
cum = 0
for i, (n, d) in enumerate(calls_sorted):
    cum += d['calls']
    if i + 1 in (10, 50, 100, 500, 1000):
        print(f'top {i+1} macros by calls cover {100*cum/all_calls:.1f}% of calls')
print(f'distinct macros called: {len(per):,}')
print(f'\nTop {TOP} by calls (all docs):')
print('calls\tredef%\tself%\tdocs\tntok\tunexp\tname\tunexpandable tokens in body')
for n, d in calls_sorted[:TOP]:
    print(f"{d['calls']}\t{100*d['redefs']/max(d['calls'],1):.1f}\t{100*d['self']/samples:.2f}\t{d['docs']}\t{d['ntok']}\t{d['nunexp']}\t{n}\t{d['unexp'][:60]}")
print(f'\nTop {TOP} by inclusive samples:')
for n, d in sorted(per.items(), key=lambda kv: -kv[1]['incl'])[:TOP]:
    print(f"{100*d['incl']/samples:5.1f}%\tcalls {d['calls']}\t{n}")
