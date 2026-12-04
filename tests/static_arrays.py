#!/usr/bin/env python3
"""Turn web2c tex's run-time allocated arrays into fixed-size static arrays.

Rewrites the generated C (texd.h, texini.c, tex0.c) in place, in a copy:
  EXTERN T * name ;                      ->  EXTERN T name [N] ;
  name = xmallocarray ( T , E ) ;        ->  gtschk ( "name" , E , N ) ;
  libcfree ( name ) ;                    ->  ;
mem and hash keep their offset views as macros:
  zmem  -> #define zmem (yzmem)           (mem_min = mem_bot = 0, checked)
  hash  -> #define hash (yhash - 514)     (hash_offset = 514)
Sizes cover the texmf.cnf in bench/build-baseline.sh; gtschk aborts if a
run asks for more (xmallocarray allocates E+1 elements).

The aim is to let the compiler use the array's link-time address instead
of loading a global pointer, the difference Goose's static globals have.

usage: static_arrays.py <dir with texd.h texini.c tex0.c>
"""
import re
import sys

D = sys.argv[1]

FONT_MAX = 9001
TRIE = 1100001
SIZES = {
    'yzmem': 5000001, 'zeqtb': 628101, 'yhash': 628101,
    'strstart': 600001, 'strpool': 7000001, 'fontinfo': 8000001,
    'buffer': 200001, 'nest': 1001, 'savestack': 200001, 'inputstack': 10001,
    'inputfile': 16, 'linestack': 16, 'sourcefilenamestack': 16,
    'fullsourcefilenamestack': 16, 'paramstack': 20001, 'dvibuf': 16385,
    'hyphword': 8192, 'hyphlist': 8192, 'hyphlink': 8192,
    'trietrl': TRIE, 'trietro': TRIE, 'trietrc': TRIE,
}
for f in ('fontcheck fontsize fontdsize fontparams fontname fontarea fontbc '
          'fontec fontglue fontused hyphenchar skewchar bcharlabel fontbchar '
          'fontfalsebchar charbase widthbase heightbase depthbase italicbase '
          'ligkernbase kernbase extenbase parambase').split():
    SIZES[f] = FONT_MAX
# INITEX-only trie arrays (triec, trieo, triel, trier, triehash, trietaken)
# stay dynamic: they are not used when typesetting with a format.

HELPER = r'''
/* static_arrays.py */
#include <stdio.h>
#include <stdlib.h>
static inline void gtschk(const char *n, long e, long cap) {
  if (e + 1 > cap) { fprintf(stderr, "static array %s too small: %ld > %ld\n", n, e + 1, cap); exit(3); }
}
static inline void gtszero(long x) {
  if (x != 0) { fprintf(stderr, "static mem needs mem_min = mem_bot = 0, got %ld\n", x); exit(3); }
}
#define zmem (yzmem)
#define hash (yhash - 514)
'''


def patch_h(path):
    s = open(path).read()
    done = set()

    def rep(m):
        t, n = m.group(1), m.group(2)
        if n in SIZES:
            done.add(n)
            return 'EXTERN %s %s [%d] ;' % (t, n, SIZES[n])
        if n in ('zmem', 'hash'):
            done.add(n)
            return '/* %s: macro, see static_arrays.py */' % n
        return m.group(0)
    s = re.sub(r'EXTERN (\w+) \* (\w+)\s*;', rep, s)
    missing = (set(SIZES) | {'zmem', 'hash'}) - done
    if missing:
        sys.exit('texd.h: not found: %s' % sorted(missing))
    # the helpers go after the type definitions, before the first EXTERN
    i = s.index('EXTERN ')
    s = s[:i] + HELPER + s[i:]
    open(path, 'w').write(s)


def patch_c(path):
    s = open(path).read()
    n_alloc = n_free = 0

    def alloc(m):
        nonlocal n_alloc
        n = m.group(2)
        if n not in SIZES:
            return m.group(0)
        n_alloc += 1
        return '%sgtschk ( "%s" , (long) ( %s ) , %d ) ;' % (m.group(1), n, m.group(4), SIZES[n])
    s = re.sub(r'^(\s*)(\w+) = xmallocarray \( (\w+) , (.*) \) ;[ \t]*$', alloc, s, flags=re.M)

    def free(m):
        nonlocal n_free
        if m.group(1) not in SIZES:
            return m.group(0)
        n_free += 1
        return ';'
    s = re.sub(r'libcfree \( (\w+) \) ;', free, s)
    s = re.sub(r'\bzmem = yzmem - (\w+) ;', r'gtszero ( \1 ) ;', s)
    s = re.sub(r'\bhash = yhash - hashoffset ;', ';', s)
    for n in list(SIZES) + ['zmem', 'hash']:
        m = re.search(r'(?<![\w.>])%s = ' % n, s)
        if m:
            sys.exit('%s: assignment to %s left: %r' % (path, n, s[m.start():m.start() + 80]))
    open(path, 'w').write(s)
    print('%s: %d allocations, %d frees replaced' % (path, n_alloc, n_free))


patch_h(D + '/texd.h')
for f in ('texini.c', 'tex0.c'):
    patch_c(D + '/' + f)
