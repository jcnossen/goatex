/* gtxsrcpos.h -- where each character of a page comes from in the input: file and byte offset.
 * (GoaTeX's editor moves its caret through the page by these: text, ligatures, math, commands.)
 * Included by pdftex0.c with GTX_SERVE (the engines that write display lists); on only in the wasm
 * engine (GTX_DISCARD_PDF, display lists on: GTX_DL=1; GTX_SRCPOS=0 turns it off).
 *
 * A source position (gtx_pos, 64 bits): byte offset of the first source byte (bits 0-31), file id
 * (bits 32-43; 0: no position), and how many bytes more it covers (bits 44-63: last - first; a
 * ligature's characters, a control sequence's name, a command with its arguments).
 *
 * Positions are kept in a side table keyed by mem address (open addressing, linear probing,
 * backward-shift deletion), for:
 *   - character nodes (and the characters of ligatures, lig_ptr), made by main_control, hyphenation,
 *     copy_node_list, mlist_to_hlist;
 *   - tokens of token lists that came from a user file (macro arguments, backed-up tokens, token
 *     lists built of those: \the, toks registers, \edef);
 *   - math fields (nucleus/supscr/subscr/delimiter words of noads) holding a math character.
 * Its size follows the number of such nodes alive (a few thousand: the page being built), not mem;
 * a 64 KB counting filter in front of it (gtx_flt) answers most lookups.
 * Each entry also keeps the node's info word as it was (chk): a node freed by a path that does not
 * delete its entry and used again for something else is not taken for the old one.
 *
 * Which files count ("user files"): those the editor edits, the document's own .tex files (a name
 * not absolute, ending in .tex/.ltx). Characters read from other files (.bbl, .toc, a .sty) and
 * characters made by macros carry the origin: the position of the control sequence in a user file
 * whose expansion last began (the control sequence's name: not its arguments).
 * Nothing changes TeX's typesetting: only this table and a few variables are written. */
#ifndef GTXSRCPOS_H
#define GTXSRCPOS_H
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef uint64_t gtx_pos;
#define GTX_POS(fid, off, len) (((uint64_t)(uint32_t)(off)) | ((uint64_t)((fid) & 0xFFF) << 32) | ((uint64_t)((len) & 0xFFFFF) << 44))
#define GTX_POS_FID(p) ((int)(((p) >> 32) & 0xFFF))
#define GTX_POS_OFF(p) ((uint32_t)(p))
#define GTX_POS_LEN(p) ((int)((p) >> 44))
#define GTX_NOCHK 0x7FFFFFFF
/* (a character node's check: its character only -- font expansion (microtype) changes its font in
 * place) */
#define GTX_CHARCHK 0x40000000
static inline int gtx_chk_ok(int32_t c, int32_t lh) {
  if (c == GTX_NOCHK) return 1;
  if (c & GTX_CHARCHK) return (lh & 0xFFFF) == (c & 0xFFFF);
  return c == lh;
}

typedef struct { int32_t key; int32_t chk; gtx_pos pos; } gtx_spe;
static gtx_spe *gtx_sp_tab;        /* (TeX state: in TeX's heap, restored with it) */
static uint32_t gtx_sp_cap, gtx_sp_n, gtx_sp_mask, gtx_sp_shift;
int gtx_sp_on = -1;                /* positions wanted (display lists on), -1: not checked yet */

/* the token last read from a token list: its node (get_next and its fast paths) */
static halfword gtx_tn;
/* the first buffer position of the last token get_next scanned from a file (control sequences) */
static integer gtx_tb;
/* the origin of characters made by macros: the position of the expansion's command in a user file */
static gtx_pos gtx_org;
/* (\char<number>: its position, taken before the number is scanned) */
static gtx_pos gtx_pend;
/* per input file level (in_open index): file id (0: not a user file) and the file offset of the
 * current line's first byte (buffer[start]) */
#define GTX_MAXIN 256
static int gtx_lvl_fid[GTX_MAXIN];
static int32_t gtx_lvl_off[GTX_MAXIN];
/* file ids: names (str numbers) of the user files, in the order first read; 1-based */
#define GTX_MAXFILES 4095
static strnumber gtx_files[GTX_MAXFILES + 1];
static int gtx_nfiles;
int gtx_sp_nfiles(void) { return gtx_nfiles; }
strnumber gtx_sp_file(int fid) { return fid >= 1 && fid <= gtx_nfiles ? gtx_files[fid] : 0; }

static inline uint32_t gtx_sp_h(halfword p) { return ((uint32_t)p * 0x9E3779B1u) >> gtx_sp_shift; }

/* A counting filter in front of the table: per address mod 2^16, how many keys the table has
 * (64 KB; 255: stuck, until the table is made anew), so that the many lookups of nodes without an
 * entry -- each token TeX copies or frees, most of them the format's macros' -- touch one byte.
 * (Counts, not bits: a freed node's address is soon used again, by a token without a position.) */
#define GTX_FLT_BITS 16
static uint8_t gtx_flt[1u << GTX_FLT_BITS];
static inline int gtx_flt_has(halfword p) { return gtx_flt[(uint32_t)p & ((1u << GTX_FLT_BITS) - 1)] != 0; }
static inline void gtx_flt_add(halfword p) {
  uint8_t *c = &gtx_flt[(uint32_t)p & ((1u << GTX_FLT_BITS) - 1)];
  if (*c != 255) ++*c;
}
static inline void gtx_flt_sub(halfword p) {
  uint8_t *c = &gtx_flt[(uint32_t)p & ((1u << GTX_FLT_BITS) - 1)];
  if (*c != 255) --*c;
}

/* the table made anew: larger (or as large, if enough were stale), or smaller (shrink: after a peak,
 * e.g. a long environment read as an argument, so that a keystroke's run writes over a small table:
 * fewer memory chunks differ at the next restore) */
#define GTX_SP_MIN 4096
static void gtx_sp_rehash(int shrink) {
  gtx_spe *old = gtx_sp_tab;
  uint32_t oc = gtx_sp_cap;
  /* (first the stale entries out: nodes freed without a delete, their info changed since) */
  if (old) {
    uint32_t live = 0;
    for (uint32_t i = 0; i < oc; i++)
      if (old[i].key > 0 && gtx_chk_ok(old[i].chk, zmem[old[i].key].hh.v.LH)) live++;
    if (shrink) {   /* (to an eighth full at least: room to grow again) */
      uint32_t c = oc;
      while (c > GTX_SP_MIN && live * 8 < c) c /= 2;
      gtx_sp_cap = c;
    } else if (live * 4 < oc) gtx_sp_cap = oc; else gtx_sp_cap = oc * 2;   /* (else grow) */
  } else gtx_sp_cap = GTX_SP_MIN;
  gtx_sp_mask = gtx_sp_cap - 1;
  gtx_sp_shift = 32 - __builtin_ctz(gtx_sp_cap);
  gtx_sp_tab = (gtx_spe *)calloc(gtx_sp_cap, sizeof(gtx_spe));
  gtx_sp_n = 0;
  if (!old) return;
  for (uint32_t i = 0; i < oc; i++) {
    halfword k = old[i].key;
    if (k <= 0 || !gtx_chk_ok(old[i].chk, zmem[k].hh.v.LH)) continue;
    uint32_t h = gtx_sp_h(k);
    while (gtx_sp_tab[h].key) h = (h + 1) & gtx_sp_mask;
    gtx_sp_tab[h] = old[i];
    gtx_sp_n++;
  }
  free(old);
  memset(gtx_flt, 0, sizeof gtx_flt);
  for (uint32_t i = 0; i < gtx_sp_cap; i++) if (gtx_sp_tab[i].key > 0) gtx_flt_add(gtx_sp_tab[i].key);
}
#define gtx_sp_grow() gtx_sp_rehash(0)

static int gtx_sp_init(void) {
  const char *s = getenv("GTX_DL"), *d = getenv("GTX_SERVE"), *o = getenv("GTX_SRCPOS");
  gtx_sp_on = s && *s == '1' && d && *d && !(o && *o == '0');
#ifndef GTX_DISCARD_PDF
  gtx_sp_on = 0;   /* (the native server: its display lists come from pdf_print_char, without positions) */
#endif
  if (gtx_sp_on && !gtx_sp_tab) gtx_sp_grow();
  return gtx_sp_on;
}
#define GTX_SP_ON (__builtin_expect(gtx_sp_on > 0, 1) || (gtx_sp_on < 0 && gtx_sp_init()))

/* node p's entry (a character node, a token, a math field), if any and still its own */
static __attribute__((noinline)) gtx_spe *gtx_sp_probe(halfword p) {
  uint32_t h = gtx_sp_h(p);
  for (;;) {
    halfword k = gtx_sp_tab[h].key;
    if (k == p) return gtx_chk_ok(gtx_sp_tab[h].chk, zmem[p].hh.v.LH) ? &gtx_sp_tab[h] : NULL;
    if (!k) return NULL;
    h = (h + 1) & gtx_sp_mask;
  }
}
static inline gtx_spe *gtx_sp_entry(halfword p) {
  if (!gtx_sp_n || !gtx_flt_has(p)) return NULL;
  return gtx_sp_probe(p);
}
/* the position of node p, or 0 */
static inline gtx_pos gtx_sp_get(halfword p) {
  gtx_spe *e = gtx_sp_entry(p);
  return e ? e->pos : 0;
}
static inline void gtx_sp_put_chk(halfword p, gtx_pos pos, int32_t chk) {
  if (__builtin_expect((gtx_sp_n + 1) * 2 > gtx_sp_cap, 0)) gtx_sp_grow();
  uint32_t h = gtx_sp_h(p);
  for (;;) {
    halfword k = gtx_sp_tab[h].key;
    if (k == p || !k) {
      if (!k) { gtx_sp_n++; gtx_flt_add(p); }
      gtx_sp_tab[h].key = p; gtx_sp_tab[h].chk = chk; gtx_sp_tab[h].pos = pos;
      return;
    }
    h = (h + 1) & gtx_sp_mask;
  }
}
/* (p's info word must be set already: it is the check) */
static inline void gtx_sp_put(halfword p, gtx_pos pos) { if (pos) gtx_sp_put_chk(p, pos, zmem[p].hh.v.LH); }
/* (a character node) */
static inline void gtx_sp_put_char(halfword p, gtx_pos pos) { if (pos) gtx_sp_put_chk(p, pos, (zmem[p].hh.v.LH & 0xFFFF) | GTX_CHARCHK); }
static void gtx_sp_del_at(uint32_t h) {
  gtx_flt_sub(gtx_sp_tab[h].key);
  /* backward-shift deletion: later entries of the run move up where their home allows */
  uint32_t j = h;
  for (;;) {
    j = (j + 1) & gtx_sp_mask;
    halfword k = gtx_sp_tab[j].key;
    if (!k) break;
    uint32_t home = gtx_sp_h(k);
    /* (k may move to h when its home is not in (h, j]) */
    if (((j - home) & gtx_sp_mask) >= ((j - h) & gtx_sp_mask)) { gtx_sp_tab[h] = gtx_sp_tab[j]; h = j; }
  }
  gtx_sp_tab[h].key = 0;
  gtx_sp_n--;
  if (__builtin_expect(gtx_sp_cap > GTX_SP_MIN && gtx_sp_n * 32 < gtx_sp_cap, 0)) gtx_sp_rehash(1);
}
static __attribute__((noinline)) void gtx_sp_del_probe(halfword p) {
  uint32_t h = gtx_sp_h(p);
  for (;;) {
    halfword k = gtx_sp_tab[h].key;
    if (k == p) { gtx_sp_del_at(h); return; }
    if (!k) return;
    h = (h + 1) & gtx_sp_mask;
  }
}
static inline void gtx_sp_del(halfword p) {
  if (gtx_sp_n && gtx_flt_has(p)) gtx_sp_del_probe(p);
}
/* node `to` (made from `from`: a copy) gets from's position, if any */
static __attribute__((noinline)) void gtx_sp_copy_probe(halfword from, halfword to) {
  gtx_spe *e = gtx_sp_probe(from);
  if (!e) return;
  if (e->chk & GTX_CHARCHK) gtx_sp_put_char(to, e->pos); else gtx_sp_put(to, e->pos);
}
static inline void gtx_sp_copy(halfword from, halfword to) {
  if (gtx_sp_n && gtx_flt_has(from)) gtx_sp_copy_probe(from, to);
}

/* ---- where tokens come from ---- */
/* a user file opened at in_open level ix (start_input: curinput is its level) */
static void gtx_sp_file_opened(int ix) {
  if (ix < 0 || ix >= GTX_MAXIN) return;
  gtx_lvl_fid[ix] = 0;
  gtx_lvl_off[ix] = 0;
  strnumber s = curinput.namefield;
  if (s <= 17) return;
  int n = strstart[s + 1] - strstart[s];
  const unsigned char *b = (const unsigned char *)strpool + strstart[s];
  if (n < 5 || b[0] == '/') return;
  int ok = (b[n - 4] == '.' && ((b[n - 3] == 't' && b[n - 2] == 'e' && b[n - 1] == 'x') ||
                                (b[n - 3] == 'l' && b[n - 2] == 't' && b[n - 1] == 'x')));
  if (!ok) return;
  int fid = 0;
  for (int i = 1; i <= gtx_nfiles; i++) {
    strnumber t = gtx_files[i];
    if (strstart[t + 1] - strstart[t] == n && memcmp(strpool + strstart[t], b, n) == 0) { fid = i; break; }
  }
  if (!fid) {
    if (gtx_nfiles >= GTX_MAXFILES) return;
    fid = ++gtx_nfiles;
    gtx_files[fid] = s;
  }
  gtx_lvl_fid[ix] = fid;
}
/* (before input_ln reads the next line of the file at level ix) */
static inline void gtx_sp_line(int ix, FILE *f) {
  if (__builtin_expect(ix >= 0 && ix < GTX_MAXIN && gtx_lvl_fid[ix], 0)) gtx_lvl_off[ix] = (int32_t)ftell(f);
}

/* the token's own position: of the token TeX has just read (get_next: cur_cmd, cur_chr, cur_cs),
 * from a user file, or a token list node that has one; else 0. (Call before anything pops the
 * input level the token came from.) */
static __attribute__((noinline)) gtx_pos gtx_pos_own_file(int ix) {
  integer e = curinput.locfield - 1, s;
  if (curcs == 0) { s = e; if (s < curinput.startfield || buffer[s] != curchr) s = gtx_tb; }   /* (a character: one byte, but ^^ notation) */
  else s = gtx_tb;
  if (s < curinput.startfield || s > e) return 0;
  return GTX_POS(gtx_lvl_fid[ix], gtx_lvl_off[ix] + (s - curinput.startfield), e - s);
}
static __attribute__((noinline)) gtx_pos gtx_pos_own_list(halfword n) {
  halfword t = curcs ? 4095 + curcs : curcmd * 256 + curchr;
  if (zmem[n].hh.v.LH != t) return 0;
  gtx_spe *e = gtx_sp_probe(n);
  return e ? e->pos : 0;
}
static inline __attribute__((always_inline)) gtx_pos gtx_pos_own(void) {
  if (curinput.statefield != 0) {
    int ix = curinput.indexfield;
    if (curinput.namefield <= 17 || ix >= GTX_MAXIN || !gtx_lvl_fid[ix]) return 0;
    return gtx_pos_own_file(ix);
  }
  halfword n = gtx_tn;
  if (n <= 0 || !gtx_sp_n || !gtx_flt_has(n)) return 0;
  return gtx_pos_own_list(n);
}
/* the position of a character TeX makes now from the token it has read: its own, else the origin
 * (none in the output routine: page headers and the like are no text of the page's own) */
static inline gtx_pos gtx_pos_last(void) {
  if (__builtin_expect(outputactive, 0)) return 0;
  gtx_pos p = gtx_pos_own();
  return p ? p : gtx_org;
}
/* a token just stored in node q (macro arguments, back_input, \the): the position of the token
 * last read, its own */
static __attribute__((noinline)) void gtx_sp_store_pos(halfword q, gtx_pos p) { if (p) gtx_sp_put(q, p); }
static inline __attribute__((always_inline)) void gtx_sp_store_last(halfword q) {
  /* (inline as far as the commonest case: a token of a list without a position) */
  if (curinput.statefield == 0) {
    halfword n = gtx_tn;
    if (n <= 0 || !gtx_sp_n || !gtx_flt_has(n)) return;
    gtx_sp_store_pos(q, gtx_pos_own_list(n));
    return;
  }
  int ix = curinput.indexfield;
  if (curinput.namefield <= 17 || ix >= GTX_MAXIN || !gtx_lvl_fid[ix]) return;
  gtx_sp_store_pos(q, gtx_pos_own_file(ix));
}
/* the same, only from token lists (not files): scan_toks for macro bodies -- a \newcommand's body
 * in the document is no text of the place it is used */
static inline __attribute__((always_inline)) void gtx_sp_store_last_list(halfword q) {
  if (curinput.statefield != 0) return;
  halfword n = gtx_tn;
  if (n <= 0 || !gtx_sp_n || !gtx_flt_has(n)) return;
  gtx_sp_store_pos(q, gtx_pos_own_list(n));
}

/* ---- the page's glyphs (pdf_hlist_out) ---- */
extern uint64_t gtx_dl_pos;        /* (gtxdl.c: the position of the glyph gtx_dl_char/_tchar write) */
static gtx_pos gtx_ligpos;         /* (the ligature pdf_hlist_out is at: its characters' span) */
/* a ligature's position: from its first character's to its last's (lig_ptr: the characters it
 * was made of, as main_control and hyphenation keep them) */
static gtx_pos gtx_lig_pos(halfword lig) {
  if (!gtx_sp_n) return 0;
  gtx_pos a = 0, b = 0;
  for (halfword q = zmem[lig + 1].hh.v.RH; q != -268435455L; q = zmem[q].hh.v.RH) {
    gtx_pos x = gtx_sp_get(q);
    if (x) { if (!a) a = x; b = x; }
  }
  if (!a || GTX_POS_FID(b) != GTX_POS_FID(a) || GTX_POS_OFF(b) < GTX_POS_OFF(a)) return a;
  return GTX_POS(GTX_POS_FID(a), GTX_POS_OFF(a), GTX_POS_OFF(b) + GTX_POS_LEN(b) - GTX_POS_OFF(a));
}

/* (wasm-bench: the table's size, entries in use and the largest it has been: cap << 32 | n) */
uint64_t gtx_sp_stats(void) { return ((uint64_t)gtx_sp_cap << 32) | gtx_sp_n; }
/* (for gtxwasm.c: TeX's lines of an edited paragraph) */
uint64_t gtx_sp_pos_of(halfword p) { return gtx_sp_get(p); }
uint64_t gtx_sp_lig_pos_of(halfword p) { return gtx_lig_pos(p); }

/* ---- math: a field's math character (no check: make_op changes the character in place, for a
 * larger one), set or cleared whenever such a field is made, and taken (deleted) when used ---- */
static gtx_pos gtx_cbpos;          /* (char_box's character: a delimiter's or accent's field) */
static inline void gtx_sp_setf(halfword p, gtx_pos pos) {
  if (pos) gtx_sp_put_chk(p, pos, GTX_NOCHK); else gtx_sp_del(p);
}
static inline gtx_pos gtx_sp_take(halfword p) {
  gtx_pos q = gtx_sp_get(p);
  if (q) gtx_sp_del(p);
  return q;
}

/* ---- hyphenation: the word's characters are made anew (reconstitute) from hu[1..hn] ----
 * gtx_hpos[j]: the position of hu[j], taken from the word's nodes before they go */
static gtx_pos gtx_hpos[66], gtx_hsave;
static void gtx_sp_hyph(halfword ha, halfword hb) {
  memset(gtx_hpos, 0, sizeof gtx_hpos);
  if (!gtx_sp_n) return;
  int j = 0;
  for (halfword s = zmem[ha].hh.v.RH; s != -268435455L && j < hn && j < 63; s = zmem[s].hh.v.RH) {
    if (s >= himemmin) gtx_hpos[++j] = gtx_sp_get(s);
    else if (zmem[s].hh.b0 == 6)
      for (halfword q = zmem[s + 1].hh.v.RH; q != -268435455L && j < hn && j < 63; q = zmem[q].hh.v.RH) gtx_hpos[++j] = gtx_sp_get(q);
    if (s == hb) break;
  }
}

#define GTX_TN(n) (gtx_tn = (n))
#define GTX_TB(k) (gtx_tb = (k))
#endif
