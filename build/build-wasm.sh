#!/bin/bash
# pdfTeX for the browser: TeX Live's pdfTeX compiled to WebAssembly with emscripten.
#
# The libraries (zlib, libpng, xpdf, kpathsea, web2c's lib, libpdftex) are built by TeX Live's own
# build system in a cross-compiling tree ($W/b, see step_libs); the engine's C is the one web2c
# generated in the native build ($J/build, build/build-prof.sh): it does not depend on the target.
# (Step gtx makes its own from engine/: pdftex.web with TeX Live's change files and GoaTeX's
# engine/goatex.ch, by engine/regen.sh with the native build's tools.)
# The engine is then compiled and linked with emcc directly (TeX Live's make would also build the
# host tools tangle/ctangle with the target's flags).
#
# Usage: build/build-wasm.sh [step ...]   steps: libs engine gtx gtxpdf bibtex (default: libs engine)
#   gtx: the editor's engine (display lists, checkpoints); test and benchmark: jit/wasm-bench.mjs
# Env: W (default /root/cslatex/build/goosetex-wasm), J (native build), SRC (TeX Live source),
#      GTX_OUT (gtx/bibtex output directory, default $W/gtx: what the editor serves, GTX_WASM_DIR).
#      GTX_OPT (the engine's optimization flags, default -O2; -O3, -Os, -O1, -flto, PGO
#      (-fprofile-instr-use) and a lower -inline-threshold were measured: none faster), LDEXTRA (more
#      link flags, e.g. --profiling-funcs for function names in a profile).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
W=${W:-/root/cslatex/build/goosetex-wasm}
J=${J:-/root/cslatex/build/goosetex-jit}
SRC=${SRC:-/root/cslatex/build/goosetex-baseline/src}
CPUS=${CPUS:-2,3}; T="taskset -c $CPUS"
STEPS=${*:-libs engine}
# shellcheck disable=SC1091
source /root/cslatex/build/env.sh >/dev/null 2>&1   # emsdk (emcc 5.0.4)
B=$W/b
Z="-I$B/libs/zlib/include" P="-I$B/libs/libpng/include"

step_libs() {
  mkdir -p "$B" && cd "$B"
  [ -f Makefile ] || CFLAGS=-O2 CXXFLAGS=-O2 $T emconfigure "$SRC/configure" \
    --host=wasm32-unknown-emscripten --build=x86_64-pc-linux-gnu --disable-all-pkgs --enable-pdftex \
    --disable-synctex --without-x --disable-shared --enable-static --disable-native-texlive-build \
    --disable-largefile --without-system-kpathsea --disable-web-progs > configure.log 2>&1
  $T emmake make > make.log 2>&1
  $T emmake make -C libs/zlib CFLAGS="-O2 -DHAVE_UNISTD_H" > make-zlib.log 2>&1   # (configure misses unistd.h)
  $T emmake make -C libs/libpng ZLIB_INCLUDES="$Z" > make-libpng.log 2>&1
  $T emmake make -C libs/xpdf > make-xpdf.log 2>&1
  $T emmake make -C texk/kpathsea > make-kpathsea.log 2>&1
  $T emmake make -C texk/web2c ZLIB_INCLUDES="$Z" LIBPNG_INCLUDES="$P" lib/lib.a libmd5.a > make-weblib.log 2>&1
  # libpdftex needs pdftexd.h: use permanent C headers from engine/c/
  local C=$HERE/../engine/c
  for f in pdftexd.h pdftexcoerce.h; do cp -p "$C/$f" texk/web2c/; done
  $T emmake make -C texk/web2c ZLIB_INCLUDES="$Z" LIBPNG_INCLUDES="$P" libpdftex.a > make-libpdftex.log 2>&1
  ls -l libs/zlib/libz.a libs/libpng/libpng.a libs/xpdf/libxpdf.a texk/kpathsea/.libs/libkpathsea.a \
        texk/web2c/lib/lib.a texk/web2c/libmd5.a texk/web2c/libpdftex.a
}

step_engine() {
  local C=$HERE/../engine/c O=$W/engine
  mkdir -p "$O" && cd "$O"
  local inc=(-DHAVE_CONFIG_H -I"$C" -I"$B/texk/web2c" -I"$SRC/texk/web2c" -I"$B/texk/web2c/w2c" -I"$B/texk" -I"$SRC/texk"
     -DNO_DEBUG -DPDF_PARSER_ONLY -I"$B/libs/xpdf" -I"$B/libs/xpdf/goo" -I"$B/libs/xpdf/xpdf"
     -I"$SRC/texk/web2c/libmd5" -I"$SRC/texk/web2c/pdftexdir" -I"$SRC/texk/web2c/synctexdir"
     -D__SyncTeX__ '-DSYNCTEX_ENGINE_H="synctex-pdftex.h"' $Z $P)
  # the engine's permanent C source (engine/c/) + web2c's main (pdftexextra.c)
  for f in pdftexini.c pdftex0.c pdftex-pool.c; do
    $T emcc -O2 "${inc[@]}" -c -o "${f%.c}.o" "$C/$f"
  done
  $T emcc -O2 "${inc[@]}" -c -o pdftexextra.o "$SRC/texk/web2c/pdftexdir/pdftexextra.c"
  $T emcc -O2 "${inc[@]}" -c -o synctex.o "$SRC/texk/web2c/synctexdir/synctex.c"
  $T em++ -O2 -o pdftex.js pdftexini.o pdftex0.o pdftex-pool.o pdftexextra.o synctex.o \
    "$B/texk/web2c/libpdftex.a" "$B/texk/web2c/lib/lib.a" "$B/texk/web2c/libmd5.a" \
    "$B/texk/kpathsea/.libs/libkpathsea.a" "$B/libs/xpdf/libxpdf.a" "$B/libs/libpng/libpng.a" "$B/libs/zlib/libz.a" \
    -sNODERAWFS=1 -sENVIRONMENT=node -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=2GB -sINITIAL_MEMORY=128MB \
    -sSTACK_SIZE=8MB -sEXIT_RUNTIME=1 --pre-js "$HERE/wasm-pre.js"
  ls -l pdftex.js pdftex.wasm
}

# the editor's engine: display lists (gtxdl.c) and checkpoints (gtxwasm.c, at the main loop), as an ES
# module factory for a worker (and Node): pdftex-gtx.mjs / .wasm
step_gtx() {
  local C=$HERE/../engine/c O=${GTX_OUT:-$W/gtx} S=$J/serve-dl
  mkdir -p "$O" && cd "$O"
  # Compiled directly from engine/c/ (permanent C port of pdfTeX with GoaTeX fast paths and
  # #ifdef GTX_WASM / GTX_DISCARD_PDF hooks; no tie/tangle/web2c or regex patching needed).
  local inc=(-DHAVE_CONFIG_H -I"$C" -I"$B/texk/web2c" -I"$SRC/texk/web2c" -I"$B/texk/web2c/w2c" -I"$B/texk" -I"$SRC/texk"
     -DNO_DEBUG -DPDF_PARSER_ONLY -I"$B/libs/xpdf" -I"$B/libs/xpdf/goo" -I"$B/libs/xpdf/xpdf"
     -I"$SRC/texk/web2c/libmd5" -I"$SRC/texk/web2c/pdftexdir" -I"$SRC/texk/web2c/synctexdir"
     -D__SyncTeX__ '-DSYNCTEX_ENGINE_H="synctex-pdftex.h"' $Z $P)
  # eqtb locations for gtxdl.c, as in the native serve build
  local eqd; eqd=$(grep -o "^gtxdl: .*" "$S/../serve-dl.log" 2>/dev/null | sed 's/^gtxdl: //' || true)
  [ -n "$eqd" ] || eqd="-DGTX_INT_BASE=29277 -DGTX_PDF_INT_BASE=29342 -DGTX_DIMEN_BASE=29903 -DGTX_GLUE_BASE=26628 -DGTX_SF_BASE=28509"
  # pdfTeX's font map reader (pdftexdir/mapfile.c, else as libpdftex's): pdftex.map (5.5 MB, read
  # before the first checkpoint) through a buffer of its own instead of a getc call per character
  python3 - "$SRC/texk/web2c/pdftexdir/mapfile.c" mapfile-wasm.c <<'PY'
import sys
s = open(sys.argv[1]).read()
old = '''#define fm_open()       \\
    open_input (&fm_file, kpse_fontmap_format, FOPEN_RBIN_MODE)
#define fm_close()      xfclose(fm_file, cur_file_name)
#define fm_getchar()    xgetc(fm_file)
#define fm_eof()        feof(fm_file)
'''
new = '''#include <errno.h>
static unsigned char fm_rbuf[1 << 16];
static size_t fm_rpos, fm_rlen;
static long fm_rbase;   /* (the file offset of fm_rbuf[0]) */
static int fm_reof;
static int fm_fill(void)
{
    fm_rbase += (long) fm_rlen;
    fm_rpos = 0;
    fm_rlen = fread(fm_rbuf, 1, sizeof fm_rbuf, fm_file);
    if (fm_rlen == 0) {
        if (ferror(fm_file))
            pdftex_fail("getc() failed (%s)", strerror(errno));
        fm_reof = 1;
        return EOF;
    }
    return fm_rbuf[fm_rpos++];
}
#define fm_open()       \\
    (fm_rpos = fm_rlen = 0, fm_rbase = 0, fm_reof = 0, \\
     open_input (&fm_file, kpse_fontmap_format, FOPEN_RBIN_MODE))
#define fm_close()      xfclose(fm_file, cur_file_name)
#define fm_getchar()    (fm_rpos < fm_rlen ? fm_rbuf[fm_rpos++] : fm_fill())
#define fm_eof()        (fm_reof)
'''
assert s.count(old) == 1, 'mapfile.c moved'
s = s.replace(old, new)
# the words of a quoted special ("TeXBase1Encoding ReEncodeFont"): sscanf("%f") is tried on each;
# a word starting with a letter other than i/n (inf, nan) is no number: not even tried
old = '''                if (sscanf(r, "%f %n", &d, &j) > 0) {'''
new = '''                if (!(isalpha((unsigned char)*r) && !strchr("iInN", *r))
                    && sscanf(r, "%f %n", &d, &j) > 0) {'''
assert s.count(old) == 1, 'mapfile.c moved'
s = s.replace(old, new)
# avl_do_entry: one tree search per new entry instead of two (avl_find, then avl_probe to insert):
# the probe inserts it, or finds the entry there (then as before; a replaced one is probed again)
for tree, link, cond in (('tfm', 'tfm', 'mode != FM_DELETE'), ('ps', 'ps', 'mode != FM_DELETE && is_t1fontfile(fm) && is_included(fm)')):
    old = '''        p = (fm_entry *) avl_find(%s_tree, fm);
        if (p != NULL) {''' % tree
    new = '''        aa = %s ? avl_probe(%s_tree, fm) : NULL;
        p = aa != NULL ? (*aa == (void *) fm ? NULL : (fm_entry *) *aa) : (fm_entry *) avl_find(%s_tree, fm);
        if (p == NULL && aa != NULL) { set_%slink(fm); goto %s_done; }
        if (p != NULL) {''' % (cond, tree, tree, link, tree)
    assert s.count(old) == 1, 'mapfile.c moved'
    s = s.replace(old, new)
old = '''    /* handle ps_name link */'''
assert s.count(old) == 1, 'mapfile.c moved'
s = s.replace(old, '''  tfm_done:
    /* handle ps_name link */''')
old = '''  exit:
    if (!has_tfmlink(fm) && !has_pslink(fm))'''
assert s.count(old) == 1, 'mapfile.c moved'
s = s.replace(old, '''  ps_done:
  exit:
    if (!has_tfmlink(fm) && !has_pslink(fm))''')
# the default map lazily (the editor's documents use a few dozen of pdftex.map's ~46k entries): when
# it is read, only an index of its lines by TFM name is made; a line is parsed (by fm_scan_line, as
# when read in full) when its font is looked up, every line not parsed yet (in order) before any
# \pdfmapfile/\pdfmapline item or a lookup by PostScript name. Only for a map whose lines each name
# one TFM, no two the same, no subfonts (@) and no odd lines: else read in full as always. (A map
# line that would warn when parsed warns when it is looked up, not at the first page: none of TeX
# Live's do.) Parsing all of it took ~160-400 ms of a cold run and ~8 MB of the heap that every
# checkpoint hashes. GTX_MAP_EAGER=1: in full.
old = """static void fm_scan_line(void)
{"""
assert s.count(old) == 1, 'mapfile.c moved'
s = s.replace(old, """static int fm_lazy;
static int fm_lazy_index(void);
static void fm_lazy_need(const char *name);
static void fm_lazy_all(void);
static void fm_scan_line(void)
{""")
old = """void fm_read_info(void)
{"""
assert s.count(old) == 1, 'mapfile.c moved'
s = s.replace(old, """#include <stdint.h>
#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif
struct fm_lazy_line { uint32_t name, off, lineno; uint32_t parsed; };
static struct fm_lazy_line *fm_lz;
static uint32_t fm_lz_n, fm_lz_cap, *fm_lz_tab, fm_lz_mask;
static char *fm_lz_names, *fm_lz_path;
static size_t fm_lz_names_n, fm_lz_names_cap;
static uint32_t fm_lz_hash(const char *s, size_t n)
{
    uint32_t h = 2166136261u;
    for (size_t i = 0; i < n; i++) h = (h ^ (unsigned char) s[i]) * 16777619u;
    return h;
}
static void fm_lz_free(void)
{
    xfree(fm_lz); xfree(fm_lz_tab); xfree(fm_lz_names);
    fm_lz = NULL; fm_lz_tab = NULL; fm_lz_names = NULL;
    fm_lz_n = fm_lz_cap = 0; fm_lz_names_n = fm_lz_names_cap = 0;
}
/* (gtxwasm.c's chunk hashes: the index's arrays, while it is in use -- written only as it is made,
 * and a line's parsed flag: the lowest line parsed since is noted in gtx_ck_track[3]) */
extern integer gtx_ck_track[];
void gtx_fm_lz_mem(uintptr_t r[6])
{
    int on = fm_lazy && fm_lz && fm_lz_tab && fm_lz_names;
    r[0] = on ? (uintptr_t) fm_lz : 0; r[1] = on ? (uintptr_t) (fm_lz + fm_lz_cap) : 0;
    r[2] = on ? (uintptr_t) fm_lz_tab : 0; r[3] = on ? (uintptr_t) (fm_lz_tab + fm_lz_mask + 1) : 0;
    r[4] = on ? (uintptr_t) fm_lz_names : 0; r[5] = on ? (uintptr_t) (fm_lz_names + fm_lz_names_cap) : 0;
}
/* one line into line (up to size - 1 bytes; *n: its length, *nul: a NUL in it): its end (LF, CR or
 * EOF). (A function of its own, called per line: wasm engines optimize a function after it has been
 * called a while, never a loop running in a function called once) */
static __attribute__((noinline)) int fm_lz_read_line(char *line, size_t size, size_t *n, int *nul)
{
    size_t k = 0;
    for (;;) {
        if (fm_rpos >= fm_rlen) {
            if (fm_fill() == EOF) { *n = k; return EOF; }
            fm_rpos--;          /* (fm_fill took its first byte) */
        }
        const unsigned char *b = fm_rbuf + fm_rpos, *e = fm_rbuf + fm_rlen, *q = b;
        /* (the line's end: 16 bytes at a time; a NUL on the way is noted) */
        for (;;) {
#ifdef __wasm_simd128__
            const v128_t lf = wasm_i8x16_splat(10), cr = wasm_i8x16_splat(13), z = wasm_i8x16_splat(0);
            while (e - q >= 16) {
                v128_t v = wasm_v128_load(q);
                int msk = wasm_i8x16_bitmask(wasm_v128_or(wasm_v128_or(wasm_i8x16_eq(v, lf), wasm_i8x16_eq(v, cr)), wasm_i8x16_eq(v, z)));
                if (msk) { q += __builtin_ctz((unsigned) msk); break; }
                q += 16;
            }
#endif
            while (q < e && *q != 10 && *q != 13 && *q != 0) q++;
            if (q < e && *q == 0) { *nul = 1; q++; continue; }
            break;
        }
        size_t m = (size_t) (q - b);
        if (k + 1 < size) memcpy(line + k, b, k + m + 1 < size ? m : size - 1 - k);
        k += m;
        fm_rpos += m;
        if (q < e) { fm_rpos++; *n = k; return *q; }
    }
}
/* (called through a pointer: else wasm-opt inlines a function with a single caller) */
static int (*volatile fm_lz_read_line_p)(char *, size_t, size_t *, int *) = fm_lz_read_line;
/* the index of the map being read (fm_file, from its start; mitem: the default map): 1, or 0 (then
 * read from its start again, in full) */
static int fm_lazy_index(void)
{
    static int tried;
    char line[FM_BUF_SIZE];
    if (tried || mitem->mode != FM_DUPIGNORE || avl_count(tfm_tree) != 0 || avl_count(ps_tree) != 0)
        return 0;
    tried = 1;
    if (getenv("GTX_MAP_EAGER") && atoi(getenv("GTX_MAP_EAGER")))
        return 0;
    fm_lz_mask = (1u << 17) - 1;
    fm_lz_tab = xcalloc(fm_lz_mask + 1, sizeof(uint32_t));      /* (index + 1; 0: empty) */
    uint32_t off = 0, lineno = 1;
    int ok = 1;
    for (;;) {
        /* one line, as fm_scan_line reads it: up to LF, CR or EOF */
        uint32_t start = off;
        size_t n = 0;
        int nul = 0;
        int c = fm_lz_read_line_p(line, sizeof line, &n, &nul);
        off += (uint32_t) n + (c != EOF);
        if (n + 2 >= sizeof line || nul) { ok = 0; break; }
        line[n] = 0;
        char *r = line;
        while (*r == ' ' || *r == 9) r++;
        if (*r != 0 && !is_cfg_comment(*r)) {
            char *e = r;
            while (*e != ' ' && *e != 9 && *e != '<' && *e != '"' && *e != 0) e++;
            size_t k = (size_t) (e - r);
            if (k == 0 || memchr(r, '@', k) != NULL || fm_lz_n + 1 > (fm_lz_mask + 1) / 2) { ok = 0; break; }
            uint32_t h = fm_lz_hash(r, k) & fm_lz_mask;
            int dup = 0;
            for (; fm_lz_tab[h]; h = (h + 1) & fm_lz_mask) {
                const char *o = fm_lz_names + fm_lz[fm_lz_tab[h] - 1].name;
                if (strlen(o) == k && memcmp(o, r, k) == 0) { dup = 1; break; }
            }
            if (dup) { ok = 0; break; }
            if (fm_lz_n == fm_lz_cap) {
                fm_lz_cap = fm_lz_cap ? 2 * fm_lz_cap : 4096;
                fm_lz = xrealloc(fm_lz, fm_lz_cap * sizeof *fm_lz);
            }
            if (fm_lz_names_n + k + 1 > fm_lz_names_cap) {
                fm_lz_names_cap = fm_lz_names_cap ? 2 * fm_lz_names_cap : 1 << 18;
                if (fm_lz_names_cap < fm_lz_names_n + k + 1) fm_lz_names_cap = fm_lz_names_n + k + 1;
                fm_lz_names = xrealloc(fm_lz_names, fm_lz_names_cap);
            }
            memcpy(fm_lz_names + fm_lz_names_n, r, k);
            fm_lz_names[fm_lz_names_n + k] = 0;
            fm_lz[fm_lz_n].name = (uint32_t) fm_lz_names_n;
            fm_lz[fm_lz_n].off = start;
            fm_lz[fm_lz_n].lineno = lineno;
            fm_lz[fm_lz_n].parsed = 0;
            fm_lz_names_n += k + 1;
            fm_lz_tab[h] = ++fm_lz_n;
        }
        lineno++;
        if (c == EOF) break;
    }
    if (!ok || ferror(fm_file)) {
        fm_lz_free();
        clearerr(fm_file);
        if (fseek(fm_file, 0, SEEK_SET) != 0)
            pdftex_fail("cannot read the font map file again");
        fm_rpos = fm_rlen = 0;
        fm_rbase = 0;
        fm_reof = 0;
        return 0;
    }
    fm_lz_path = xstrdup(cur_file_name);
    fm_lazy = 1;
    return 1;
}
/* parse index line i of the default map (fm_file: the map, from fm_lazy_open) as fm_read_info would
 * have (lines in order: the buffer goes on where it is) */
static void fm_lazy_parse(uint32_t i)
{
    mapitem save = *mitem;
    char *save_name = cur_file_name;
    long off = (long) fm_lz[i].off;
    if ((integer) i < gtx_ck_track[3]) gtx_ck_track[3] = (integer) i;
    fm_lz[i].parsed = 1;
    if (off >= fm_rbase + (long) fm_rpos && off < fm_rbase + (long) fm_rlen)
        fm_rpos = (size_t) (off - fm_rbase);
    else {
        if (fseek(fm_file, off, SEEK_SET) != 0)
            pdftex_fail("cannot read the font map file again");
        fm_rpos = fm_rlen = 0;
        fm_rbase = off;
        fm_reof = 0;
    }
    mitem->mode = FM_DUPIGNORE;
    mitem->type = MAPFILE;
    mitem->lineno = (int) fm_lz[i].lineno;
    cur_file_name = fm_lz_path;
    fm_scan_line();
    cur_file_name = save_name;
    *mitem = save;
}
static void fm_lazy_open(void)
{
    fm_file = fopen(fm_lz_path, FOPEN_RBIN_MODE);
    if (fm_file == NULL)
        pdftex_fail("cannot open the font map file `%s' again", fm_lz_path);
    fm_rpos = fm_rlen = 0;
    fm_rbase = 0;
    fm_reof = 0;
}
static void fm_lazy_close(void)
{
    fclose(fm_file);
    fm_file = NULL;
    fm_rpos = fm_rlen = 0;
    fm_rbase = 0;
    fm_reof = 0;
}
/* the line of TFM name, if any, parsed */
static void fm_lazy_need(const char *name)
{
    size_t k = strlen(name);
    uint32_t h = fm_lz_hash(name, k) & fm_lz_mask;
    for (; fm_lz_tab[h]; h = (h + 1) & fm_lz_mask) {
        uint32_t i = fm_lz_tab[h] - 1;
        if (strcmp(fm_lz_names + fm_lz[i].name, name) == 0) {
            if (!fm_lz[i].parsed) {
                fm_lazy_open();
                fm_lazy_parse(i);
                fm_lazy_close();
            }
            return;
        }
    }
}
/* every line not parsed yet, in order: the map as if read in full */
static void fm_lazy_all(void)
{
    fm_lazy_open();
    fm_lazy = 0;
    for (uint32_t i = 0; i < fm_lz_n; i++)
        if (!fm_lz[i].parsed)
            fm_lazy_parse(i);
    fm_lazy_close();
    fm_lz_free();
}

void fm_read_info(void)
{""")
old = """            tex_printf("{%s", cur_file_name);
            while (!fm_eof()) {"""
assert s.count(old) == 1, 'mapfile.c moved'
s = s.replace(old, """            tex_printf("{%s", cur_file_name);
            if (!fm_lazy_index())
            while (!fm_eof()) {""")
old = """    tfm = makecstring(fontname[f]);
    assert(strcmp(tfm, nontfm) != 0);
"""
assert s.count(old) == 1, 'mapfile.c moved'
s = s.replace(old, old + """    if (fm_lazy) {
        fm_lazy_need(tfm);
        tfm = makecstring(fontname[f]);
    }
""")
old = """    assert(ps_name != NULL);
    s = ps_name;"""
assert s.count(old) == 1, 'mapfile.c moved'
s = s.replace(old, """    if (fm_lazy)
        fm_lazy_all();
""" + old)
old = """    if (mitem->line != NULL)    /* read default map file first */
        fm_read_info();"""
assert s.count(old) == 1, 'mapfile.c moved'
s = s.replace(old, old + """
    if (fm_lazy)
        fm_lazy_all();""")
open(sys.argv[2], 'w').write(s)
PY
  local opt=${GTX_OPT:--O2 -msimd128}
  $T emcc $opt "${inc[@]}" -c -o mapfile.o mapfile-wasm.c
  $T emcc $opt -DGTX_WASM -DGTX_DISCARD_PDF "${inc[@]}" -c -o pdftex0.o "$C/pdftex0.c"
  $T emcc $opt "${inc[@]}" -c -o pdftexini.o "$C/pdftexini.c"
  $T emcc $opt "${inc[@]}" -c -o pdftex-pool.o "$C/pdftex-pool.c"
  $T emcc $opt "${inc[@]}" -c -o pdftexextra.o "$SRC/texk/web2c/pdftexdir/pdftexextra.c"
  $T emcc $opt "${inc[@]}" -c -o synctex.o "$SRC/texk/web2c/synctexdir/synctex.c"
  $T emcc $opt "${inc[@]}" $eqd -c -o gtxdl.o "$HERE/gtxdl.c"
  $T emcc $opt "${inc[@]}" -c -o gtxwasm.o "$HERE/gtxwasm.c"
  mkdir -p new && $T em++ $opt -o new/pdftex-gtx.mjs pdftexini.o pdftex0.o pdftex-pool.o pdftexextra.o synctex.o gtxdl.o gtxwasm.o mapfile.o \
    "$B/texk/web2c/libpdftex.a" "$B/texk/web2c/lib/lib.a" "$B/texk/web2c/libmd5.a" \
    "$B/texk/kpathsea/.libs/libkpathsea.a" "$B/libs/xpdf/libxpdf.a" "$B/libs/libpng/libpng.a" "$B/libs/zlib/libz.a" \
    -Wl,--wrap=open_input,--wrap=close_file,--wrap=uexit,--wrap=mainbody,--wrap=kpse_find_file,--wrap=xfopen,--wrap=do_undump,--wrap=opendir,--wrap=readdir,--wrap=closedir,--wrap=writeimage,--wrap=writefontstuff,--wrap=get_date_and_time --js-library "${GTX_LIB:-$HERE/gtxlib.js}" \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createTeX -sENVIRONMENT=web,worker,node \
    -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=2GB -sINITIAL_MEMORY=128MB -sSTACK_SIZE=8MB \
    -sINVOKE_RUN=0 -sEXIT_RUNTIME=0 -sFORCE_FILESYSTEM=1 -lnodefs.js \
    ${LDEXTRA:-} -sEXPORTED_FUNCTIONS=_main,_gtx_set_date,_gtx_dl_hash,_gtx_dl_srcbase,_gtx_sp_stats,_gtx_reads,_gtx_chunk_hashes,_gtx_chunk_diff,_gtx_diff_ref,_gtx_known_snap,_gtx_known_restored,_gtx_hash_counts,_gtx_hints_buf,_gtx_set_hints,_gtx_heap_top,_gtx_set_hint,_gtx_hint_buf,_gtx_set_para,_gtx_para_nested,_gtx_resume,_gtx_sp_main,_malloc,_free \
    -sEXPORTED_RUNTIME_METHODS=FS,NODEFS,callMain,HEAPU8,HEAPU32,UTF8ToString,stringToUTF8,lengthBytesUTF8,ENV,wasmMemory,stackSave,stackRestore
  mv new/pdftex-gtx.wasm . && mv new/pdftex-gtx.mjs .   # (a server never serves half a build)
  ls -l pdftex-gtx.mjs pdftex-gtx.wasm
}

# the editor's PDF engine (pdfworker.js: "PDF" makes the document's PDF in the browser): the same
# engine, but it writes the PDF -- pdftex0.c without GTX_DISCARD_PDF, figures and fonts written
# (writeimage, writefontstuff not wrapped). Loaded only when the user asks for a PDF.
# Run after step gtx (it links that step's other objects): pdftex-pdf.mjs / .wasm
step_gtxpdf() {
  local C=$HERE/../engine/c O=${GTX_OUT:-$W/gtx}
  cd "$O"
  for f in pdftexini.o pdftex-pool.o pdftexextra.o synctex.o gtxdl.o gtxwasm.o mapfile.o; do
    [ -f "$f" ] || { echo "gtxpdf: $O/$f missing (run step gtx first)" >&2; exit 1; }
  done
  local inc=(-DHAVE_CONFIG_H -I"$C" -I"$B/texk/web2c" -I"$SRC/texk/web2c" -I"$B/texk/web2c/w2c" -I"$B/texk" -I"$SRC/texk"
     -DNO_DEBUG -DPDF_PARSER_ONLY -I"$B/libs/xpdf" -I"$B/libs/xpdf/goo" -I"$B/libs/xpdf/xpdf"
     -I"$SRC/texk/web2c/libmd5" -I"$SRC/texk/web2c/pdftexdir" -I"$SRC/texk/web2c/synctexdir"
     -D__SyncTeX__ '-DSYNCTEX_ENGINE_H="synctex-pdftex.h"' $Z $P)
  local opt=${GTX_OPT:--O2 -msimd128}
  $T emcc $opt -DGTX_WASM "${inc[@]}" -c -o pdftex0-pdf.o "$C/pdftex0.c"
  mkdir -p new && $T em++ $opt -o new/pdftex-pdf.mjs pdftexini.o pdftex0-pdf.o pdftex-pool.o pdftexextra.o synctex.o gtxdl.o gtxwasm.o mapfile.o \
    "$B/texk/web2c/libpdftex.a" "$B/texk/web2c/lib/lib.a" "$B/texk/web2c/libmd5.a" \
    "$B/texk/kpathsea/.libs/libkpathsea.a" "$B/libs/xpdf/libxpdf.a" "$B/libs/libpng/libpng.a" "$B/libs/zlib/libz.a" \
    -Wl,--wrap=open_input,--wrap=close_file,--wrap=uexit,--wrap=mainbody,--wrap=kpse_find_file,--wrap=xfopen,--wrap=do_undump,--wrap=opendir,--wrap=readdir,--wrap=closedir --js-library "${GTX_LIB:-$HERE/gtxlib.js}" \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createTeX -sENVIRONMENT=web,worker,node \
    -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=2GB -sINITIAL_MEMORY=128MB -sSTACK_SIZE=8MB \
    -sINVOKE_RUN=0 -sEXIT_RUNTIME=0 -sFORCE_FILESYSTEM=1 -lnodefs.js \
    ${LDEXTRA:-} -sEXPORTED_FUNCTIONS=_main,_malloc,_free \
    -sEXPORTED_RUNTIME_METHODS=FS,NODEFS,callMain,HEAPU8,UTF8ToString,stringToUTF8,ENV
  mv new/pdftex-pdf.wasm . && mv new/pdftex-pdf.mjs .
  ls -l pdftex-pdf.mjs pdftex-pdf.wasm
}

# BibTeX for the browser (the editor's worker runs it when citations or .bib files change):
# bibtex.c from the native build (make bibtex.c there: tangle + web2c's convert), web2c's main
step_bibtex() {
  local N=$J/build/texk/web2c O=${GTX_OUT:-$W/gtx}
  [ -f "$N/bibtex.c" ] || (cd "$N" && $T make bibtex.c > /dev/null)
  mkdir -p "$O" && cd "$O"
  $T emcc -O2 -DHAVE_CONFIG_H -I"$B/texk/web2c" -I"$SRC/texk/web2c" -I"$B/texk/web2c/w2c" -I"$B/texk" -I"$SRC/texk" \
    -I"$N" -c -o bibtex.o "$N/bibtex.c"
  mkdir -p new && $T emcc -O2 -o new/bibtex.mjs bibtex.o "$B/texk/web2c/lib/lib.a" "$B/texk/kpathsea/.libs/libkpathsea.a" \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createBibTeX -sENVIRONMENT=web,worker,node \
    -sALLOW_MEMORY_GROWTH=1 -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 -sFORCE_FILESYSTEM=1 \
    -sEXPORTED_RUNTIME_METHODS=FS,callMain,ENV
  mv new/bibtex.wasm . && mv new/bibtex.mjs .
  ls -l bibtex.mjs bibtex.wasm
}

for s in $STEPS; do "step_$s"; done
