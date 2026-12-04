#!/usr/bin/env python3
"""Per-document JIT-relevant numbers from gtxprof (<id>.tex.tsv) and perf (<id>.flat.tsv).

usage: perdoc.py <out dir>
"""
import csv
import sys

out = sys.argv[1]
SHUFFLE = {'getnext', 'macrocall', 'endtokenlist', 'getavail', 'zbegintokenlist',
           'zdeletetokenref', 'backinput', 'zflushlist', 'expand', 'getxtoken', 'xtoken', 'insertrelax'}
LOOKUP = {'zidlookup', 'zsearchstring', 'zstreqbuf', 'zstreqstr'}
print('doc\tms\tpages\tcalls\tcalls/ms\tpreamble%\tselector_calls%\tpure_calls%\tstable_calls%\t'
      'shuffle%\tcs_lookup%')
for row in csv.reader(open(f'{out}/index.tsv'), delimiter='\t'):
    did, ms, pages = row[0], float(row[3]), row[2]
    lines = open(f'{out}/{did}.tex.tsv', encoding='latin-1').read().split('\n')
    samples = int([l for l in lines if l.startswith('#samples')][0].split('\t')[1])
    cls = dict(kv.split(':') for kv in [l for l in lines if l.startswith('#calls_by_class')][0].split('\t')[1:])
    body = [l for l in lines if l and not l.startswith('#')]
    calls = sel = stable = 0; pre = 0
    for r in csv.DictReader(body, delimiter='\t'):
        c = int(r['calls']); calls += c
        if r['redefs'] == '0': stable += c
        if r['ntok'] not in ('-',) and int(r['ntok']) <= 2 and int(r['ntok']) == int(r['nparam']):
            sel += c
        if r['name'] == '\\load@onefilewithoptions': pre = int(r['incl'])
    shuffle = lookup = 0.0
    for l in open(f'{out}/{did}.flat.tsv'):
        f = l.rstrip('\n').split('\t')
        if f[2] != 'pdftex': continue
        s = f[3].split(' ')[0]
        if s in SHUFFLE: shuffle += float(f[1])
        if s in LOOKUP: lookup += float(f[1])
    print(f'{did}\t{ms:.0f}\t{pages}\t{calls}\t{calls/ms:.0f}\t{100*pre/samples:.1f}\t{100*sel/calls:.1f}\t'
          f'{100*int(cls["pure"])/calls:.1f}\t{100*stable/calls:.1f}\t{shuffle:.1f}\t{lookup:.1f}')
