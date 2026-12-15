/* gtxdl.c -- page display lists for drawing pages in the browser (GoaTeX live view).
 *
 * With GTX_SERVE and GTX_DL=1, every page pdfTeX ships is also recorded as a display list of
 * what it puts on the page, taken from pdfTeX's own output routines (so virtual fonts are
 * already expanded and every position is TeX's, in sp):
 *   P <width> <height>                      page size (sp)
 *   F <id> <size> <tfm> <ps name> <font file> <encoding file> <slant> <extend>   fonts used
 *   f <id>                                  current font
 *   c <code> <h> <v>                        a glyph at (h, v): TeX coordinates, v down from the top
 *   t <font> <code> <h> <v>                 a character of a virtual font, as TeX set it (the font
 *                                           TeX's metrics are from); the glyphs it expands to follow
 *                                           as C lines (C: like c, part of the preceding t)
 *   R <h> <v> <w> <h>                       a rule; (h, v) its lower left corner
 *   L <mode> <h> <v> <text>                 a \pdfliteral / color stack literal at (h, v)
 *   I <h> <v> <w> <h+d> <type> <page> <path>  an image; (h, v) its lower left corner
 * Where a character comes from in the input (engine/c/gtxsrcpos.h), when known: c and t lines end in
 * one more field, <d> or <d>:<l>, the source bytes [o, o + l] of the character in the current
 * source file (o: the previous such character's o in that file, plus d; l: more bytes than one --
 * a ligature's characters, a control sequence like \alpha, a command that made the character).
 *   s <fid>                                 current source file (before the first character of it)
 *   N <fid> <name>                          (after the F lines) a source file of the page's characters
 * A file's first character on the page has d = 0: its offset is the page's base for that file,
 * not part of the page (an edit above the page moves it, the page stays the same): gtx_dl_srcbase.
 * and, after the F lines, what a client needs to lay out text like TeX (parameters at shipout):
 *   X <k> <name>=<value> ...                line breaking and microtype parameters
 *   G <k> <name> <width> <stretch> <shrink> <stretch order> <shrink order>   glue parameters
 *   S <k> <code>:<sfcode> ...               space factor codes other than 1000
 *   M <tfm> <size> <quad> <step> <stretch limit> <shrink limit> <hyphenchar>   per base font, and
 *   K <tfm> <size> <code>:<lp>,<rp>,<ef>,<knbs>,<stbs>,<shbs>,<knbc>,<knac> ...  its non-default codes
 * (X, G, S: the parameter sets <k> the page's paragraphs were broken with, most used first)
 * A page is stored once, content-addressed: <state>/dl/<16 hex>.gdl. A run remembers the hash of
 * every page of its lineage (forked processes inherit it), and gtxserve.c writes a manifest of
 * them for each preview and finished run (gtx_dl_manifest).
 * pdftex0.c calls gtx_dl_char / _rule / _literal / _image at the start of pdf_print_char,
 * pdf_set_rule, literal and out_image.
 */
#include "ptexlib.h"
#include "image.h"
#include <fcntl.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#undef read
#undef write
#undef link

static int on = -1;            /* GTX_DL set (checked once) */
static char dldir[4096];
static char *buf;              /* the page being shipped */
static size_t n, cap;
static char *hbuf;             /* persistent scratch buffer swapped in gtx_dl_end_page */
static size_t hcap;
static int cur_font = -1;
static int last_v_ok, last_v;
static char last_v_s[16];
static int last_v_n;
static unsigned char *used;    /* fonts used on this page */
static int nused_cap;
static char (*hashes)[17];     /* hashes[i]: page i+1 of this lineage */
static int nhashes, hashes_cap;

static int enabled_slow(void) {
  const char *s = getenv("GTX_DL"), *d = getenv("GTX_SERVE");
  on = s && *s == '1' && d && *d;
  if (on) {
    snprintf(dldir, sizeof dldir, "%s/dl", d);
    mkdir(dldir, 0755);
  }
  return on;
}
static inline int enabled(void) {
  if (__builtin_expect(on >= 0, 1)) return on;
  return enabled_slow();
}

static inline void ensure(size_t k) {
  if (__builtin_expect(n + k + 1 > cap, 0)) { cap = (n + k) * 2 + 65536; buf = xrealloc(buf, cap); }
}
static void put(const char *s, size_t k) {
  ensure(k);
  memcpy(buf + n, s, k); n += k;
}
static const char DIGITS2[200] =
  "0001020304050607080910111213141516171819"
  "2021222324252627282930313233343536373839"
  "4041424344454647484950515253545556575859"
  "6061626364656667686970717273747576777879"
  "8081828384858687888990919293949596979899";

static inline __attribute__((always_inline)) char *fmt_u4(char *p, unsigned int u) {
  if (u >= 100u) {
    unsigned int q = u / 100u, r = u - q * 100u;
    if (q >= 10u) { memcpy(p, DIGITS2 + q * 2u, 2); p += 2; }
    else *p++ = (char)('0' + q);
    memcpy(p, DIGITS2 + r * 2u, 2);
    return p + 2;
  }
  if (u >= 10u) { memcpy(p, DIGITS2 + u * 2u, 2); return p + 2; }
  *p++ = (char)('0' + u);
  return p;
}

static inline __attribute__((always_inline)) char *fmt_int(char *p, int v) {
  unsigned int u;
  if (__builtin_expect(v < 0, 0)) { *p++ = '-'; u = (unsigned int)(-(v + 1)) + 1u; }
  else u = (unsigned int)v;
  if (__builtin_expect(u < 100000000u, 1)) {
    if (u >= 10000u) {
      unsigned int hi = u / 10000u, lo = u - hi * 10000u;
      p = fmt_u4(p, hi);
      unsigned int q = lo / 100u, r = lo - q * 100u;
      memcpy(p, DIGITS2 + q * 2u, 2);
      memcpy(p + 2, DIGITS2 + r * 2u, 2);
      return p + 4;
    }
    return fmt_u4(p, u);
  }
  unsigned int hi = u / 100000000u, rem = u - hi * 100000000u;
  if (hi >= 10u) { memcpy(p, DIGITS2 + hi * 2u, 2); p += 2; }
  else *p++ = (char)('0' + hi);
  unsigned int mid = rem / 10000u, lo = rem - mid * 10000u;
  unsigned int q1 = mid / 100u, r1 = mid - q1 * 100u;
  unsigned int q2 = lo / 100u, r2 = lo - q2 * 100u;
  memcpy(p, DIGITS2 + q1 * 2u, 2);
  memcpy(p + 2, DIGITS2 + r1 * 2u, 2);
  memcpy(p + 4, DIGITS2 + q2 * 2u, 2);
  memcpy(p + 6, DIGITS2 + r2 * 2u, 2);
  return p + 8;
}

/* Precomputed tables for zero-branch glyph/coord formatting (fit in L1d) */
static char U8SP_STR[256][4];
static unsigned char U8SP_LEN[256];
static char C_U8SP_STR[256][8];
static unsigned char C_U8SP_LEN[256];
static char DIGITS3[1000][4];
static char HI2_STR[100][2];
static int u8tab_ready;

static void init_u8tab(void) {
  for (int i = 0; i < 256; i++) {
    char *q = fmt_u4(U8SP_STR[i], (unsigned int)i);
    *q++ = ' ';
    unsigned char len = (unsigned char)(q - U8SP_STR[i]);
    U8SP_LEN[i] = len;
    C_U8SP_STR[i][0] = 'c';
    C_U8SP_STR[i][1] = ' ';
    memcpy(C_U8SP_STR[i] + 2, U8SP_STR[i], 4);
    C_U8SP_LEN[i] = (unsigned char)(len + 2);
  }
  for (int i = 0; i < 1000; i++) {
    DIGITS3[i][0] = (char)('0' + (i / 100));
    DIGITS3[i][1] = (char)('0' + ((i / 10) % 10));
    DIGITS3[i][2] = (char)('0' + (i % 10));
    DIGITS3[i][3] = 0;
  }
  for (int i = 0; i < 10; i++) {
    HI2_STR[i][0] = (char)('0' + i);
    HI2_STR[i][1] = ' ';
  }
  for (int i = 10; i < 100; i++) {
    HI2_STR[i][0] = DIGITS2[i * 2];
    HI2_STR[i][1] = DIGITS2[i * 2 + 1];
  }
  u8tab_ready = 1;
}

static inline char *fmt_u8(char *p, int c) {
  if (__builtin_expect((unsigned int)c < 256u, 1)) {
    if (__builtin_expect(!u8tab_ready, 0)) init_u8tab();
    memcpy(p, U8SP_STR[c], 4);
    return p + U8SP_LEN[c] - 1;
  }
  return fmt_int(p, c);
}

static void putf(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void putf(const char *fmt, ...) {
  char tmp[8192];
  va_list ap;
  va_start(ap, fmt);
  int k = vsnprintf(tmp, sizeof tmp, fmt, ap);
  va_end(ap);
  if (k > 0) put(tmp, k < (int)sizeof tmp ? (size_t)k : sizeof tmp - 1);
}

/* source positions (gtxsrcpos.h): the glyph's being written; per file id on this page: the last
 * offset written (the next delta's base) and the first (the page's base) */
uint64_t gtx_dl_pos;
extern int gtx_sp_nfiles(void);
extern strnumber gtx_sp_file(int fid);
#define SP_MAXF 4096
static uint32_t sp_last[SP_MAXF], sp_first[SP_MAXF];
static unsigned char sp_seen[SP_MAXF];
static int sp_fids[SP_MAXF], sp_nfids, sp_cur;
static char **srcbases;        /* srcbases[i]: page i+1's "<fid>:<base> ..." */
static int srcbases_cap;
/* the position field of a glyph line (" <d>[:<l>]"), after an "s <fid>" line when the file changes;
 * p: where the glyph's line begins (the s line goes before it), q: the line's end before its newline.
 * Returns the new end */
static char *put_pos(char *line, char *q, uint64_t pos) {
  int fid = (int)((pos >> 32) & 0xFFF), len = (int)(pos >> 44);
  uint32_t off = (uint32_t)pos;
  if (fid <= 0) return q;
  if (fid != sp_cur) {
    char sl[16], *t = sl;
    *t++ = 's'; *t++ = ' ';
    t = fmt_int(t, fid);
    *t++ = '\n';
    size_t k = (size_t)(t - sl);
    memmove(line + k, line, (size_t)(q - line));
    memcpy(line, sl, k);
    q += k;
    sp_cur = fid;
  }
  if (!sp_seen[fid]) { sp_seen[fid] = 1; sp_first[fid] = sp_last[fid] = off; sp_fids[sp_nfids++] = fid; }
  *q++ = ' ';
  q = fmt_int(q, (int)(off - sp_last[fid]));
  sp_last[fid] = off;
  if (len > 0) { *q++ = ':'; q = fmt_int(q, len); }
  return q;
}

#define GTX_DL_HEADROOM 8192

void gtx_dl_begin_page(void) {
  if (!enabled()) return;
  if (__builtin_expect(!u8tab_ready, 0)) init_u8tab();
  n = 0;
  ensure(GTX_DL_HEADROOM);
  n = GTX_DL_HEADROOM;
  cur_font = -1;
  last_v_ok = 0;
  if (used) memset(used, 0, nused_cap);
  for (int i = 0; i < sp_nfids; i++) sp_seen[sp_fids[i]] = 0;
  sp_nfids = 0; sp_cur = 0;
}

static void use_font(int f) {
  if (f >= nused_cap) {
    int c = f * 2 + 64;
    used = xrealloc(used, c);
    memset(used + nused_cap, 0, c - nused_cap);
    nused_cap = c;
  }
  used[f] = 1;
}

static inline void set_last_v(int v) {
  char *q = last_v_s;
  *q++ = ' ';
  q = fmt_int(q, v);
  *q++ = '\n';
  last_v_n = (int)(q - last_v_s);
  last_v = v;
  last_v_ok = 1;
}

void gtx_dl_char(int f, int c) {
  if (__builtin_expect(!enabled(), 0)) return;
  ensure(120);
  char *p = buf + n;
  if (__builtin_expect(f != cur_font, 0)) {
    *p++ = 'f'; *p++ = ' '; p = fmt_int(p, f); *p++ = '\n';
    cur_font = f; use_font(f);
  }
  char *line = p;
  *p++ = vfcurs > 0 ? 'C' : 'c';
  *p++ = ' ';
  if (__builtin_expect((unsigned int)c < 256u, 1)) {
    memcpy(p, U8SP_STR[c], 4);
    p += U8SP_LEN[c];
  } else {
    p = fmt_int(p, c);
    *p++ = ' ';
  }
  p = fmt_int(p, (int)curh);
  int v = (int)curv;
  if (__builtin_expect(!last_v_ok || v != last_v, 0)) set_last_v(v);
  memcpy(p, last_v_s, 16);
  p += last_v_n;
  if (gtx_dl_pos && vfcurs == 0) { p = put_pos(line, p - 1, gtx_dl_pos); *p++ = '\n'; }
  n = (size_t)(p - buf);
}

/* Batched non-VF glyph run at constant font f and baseline v (vfcurs == 0) */
void gtx_dl_char_run(int f, int v, const unsigned char * __restrict cs, const int * __restrict hs, const uint64_t * __restrict ps, int count) {
  if (__builtin_expect(!enabled() || count <= 0, 0)) return;
  ensure((size_t)count * 64u + 64u);
  char * __restrict p = buf + n;
  if (__builtin_expect(f != cur_font, 0)) {
    *p++ = 'f'; *p++ = ' '; p = fmt_int(p, f); *p++ = '\n';
    cur_font = f; use_font(f);
  }
  if (__builtin_expect(!last_v_ok || v != last_v, 0)) set_last_v(v);
  const int lvn = last_v_n;
  uint64_t lv0, lv1;
  memcpy(&lv0, last_v_s, 8);
  memcpy(&lv1, last_v_s + 8, 8);
  for (int i = 0; i < count; i++) {
    unsigned char c = cs[i];
    char *line = p;
    memcpy(p, C_U8SP_STR[c], 8);
    p += C_U8SP_LEN[c];
    int h = hs[i];
    if (__builtin_expect(((unsigned int)h - 1000000u) < 99000000u, 1)) {
      unsigned int u = (unsigned int)h;
      unsigned int hi = u / 1000000u;
      unsigned int rem = u - hi * 1000000u;
      unsigned int mid = rem / 1000u;
      unsigned int lo = rem - mid * 1000u;
      memcpy(p, HI2_STR[hi], 2);
      p += 1u + (hi >= 10u);
      memcpy(p, DIGITS3[mid], 4);
      memcpy(p + 3, DIGITS3[lo], 4);
      p += 6;
    } else {
      p = fmt_int(p, h);
    }
    memcpy(p, &lv0, 8);
    memcpy(p + 8, &lv1, 8);
    p += lvn;
    if (ps[i]) { p = put_pos(line, p - 1, ps[i]); *p++ = '\n'; }
  }
  n = (size_t)(p - buf);
}

/* a character of a virtual font, before pdfTeX expands it (pdf_hlist_out) */
void gtx_dl_tchar(int f, int c) {
  if (__builtin_expect(!enabled() || pdffonttype[f] != 1, 0)) return;
  use_font(f);
  ensure(96);
  char *p = buf + n, *line = p;
  *p++ = 't';
  *p++ = ' '; p = fmt_int(p, f);
  *p++ = ' '; p = fmt_u8(p, c);
  *p++ = ' '; p = fmt_int(p, (int)curh);
  *p++ = ' '; p = fmt_int(p, (int)curv);
  if (gtx_dl_pos) p = put_pos(line, p, gtx_dl_pos);
  *p++ = '\n';
  n = (size_t)(p - buf);
}

void gtx_dl_rule(int x, int y, int w, int h) {
  if (__builtin_expect(!enabled(), 0)) return;
  ensure(64);
  char *p = buf + n;
  *p++ = 'R';
  *p++ = ' '; p = fmt_int(p, x);
  *p++ = ' '; p = fmt_int(p, y);
  *p++ = ' '; p = fmt_int(p, w);
  *p++ = ' '; p = fmt_int(p, h);
  *p++ = '\n';
  n = (size_t)(p - buf);
}

void gtx_dl_literal(int s, int mode) {
  if (__builtin_expect(!enabled(), 0)) return;
  int j0 = strstart[s], j1 = strstart[s + 1];
  size_t len = j1 > j0 ? (size_t)(j1 - j0) : 0;
  ensure(48 + len);
  char *p = buf + n;
  *p++ = 'L';
  *p++ = ' '; p = fmt_int(p, mode);
  *p++ = ' '; p = fmt_int(p, (int)curh);
  *p++ = ' '; p = fmt_int(p, (int)curv);
  *p++ = ' ';
  for (int j = j0; j < j1; j++) {
    char ch = strpool[j];
    *p++ = (ch == '\n' || ch == '\r') ? ' ' : ch;
  }
  *p++ = '\n';
  n = (size_t)(p - buf);
}

void gtx_dl_image(int p) {
  if (!enabled()) return;
  int image = pdfmem[objtab[zmem[p + 4].hh.v.LH].int4 + 4];
  int page = img_type(image) == IMAGE_TYPE_PDF && img_ptr(image)->image_struct.pdf
             ? img_ptr(image)->image_struct.pdf->selected_page : 1;
  putf("I %d %d %d %d %d %d %s\n", (int)curh, (int)curv, zmem[p + 1].cint,
       zmem[p + 2].cint + zmem[p + 3].cint, img_type(image), page,
       img_name(image) ? img_name(image) : "-");
}

/* font and encoding files, memoized per process */
static const char *find(const char *name, kpse_file_format_type fmt) {
  static struct { char *name; int fmt; char *path; } memo[1024];
  static int nm;
  if (!name || !*name) return "-";
  for (int i = 0; i < nm; i++)
    if (memo[i].fmt == (int)fmt && strcmp(memo[i].name, name) == 0) return memo[i].path;
  char *p = kpse_find_file(name, fmt, true);
  if (!p) p = xstrdup("-");
  if (nm < 1024) { memo[nm].name = xstrdup(name); memo[nm].fmt = fmt; memo[nm].path = p; nm++; }
  return p;
}

static const char *nz(const char *s) { return s && *s ? s : "-"; }

/* 4-lane 64-bit word hash (32 bytes/iter instead of 1-byte FNV-1a) */
static uint64_t fnv(const char *s, size_t k) {
  uint64_t a = 0x9E3779B97F4A7C15ull ^ (uint64_t)k;
  uint64_t b = 0xC2B2AE3D27D4EB4Full;
  uint64_t c = 0x165667B19E3779F9ull;
  uint64_t d = 0xD6E8FEB86659FD93ull;
  const unsigned char *p = (const unsigned char *)s;
  size_t i = 0;
  for (; i + 32 <= k; i += 32) {
    uint64_t w0, w1, w2, w3;
    memcpy(&w0, p + i, 8);
    memcpy(&w1, p + i + 8, 8);
    memcpy(&w2, p + i + 16, 8);
    memcpy(&w3, p + i + 24, 8);
    a = (a ^ w0) * 0x9E3779B97F4A7C15ull; a ^= a >> 29;
    b = (b ^ w1) * 0xBF58476D1CE4E5B9ull; b ^= b >> 31;
    c = (c ^ w2) * 0x94D049BB133111EBull; c ^= c >> 30;
    d = (d ^ w3) * 0xD6E8FEB86659FD93ull; d ^= d >> 32;
  }
  for (; i + 8 <= k; i += 8) {
    uint64_t w;
    memcpy(&w, p + i, 8);
    a = (a ^ w) * 0x9E3779B97F4A7C15ull; a ^= a >> 29;
  }
  if (i < k) {
    uint64_t tail = 0;
    memcpy(&tail, p + i, k - i);
    a = (a ^ tail) * 0x9E3779B97F4A7C15ull; a ^= a >> 29;
  }
  a ^= b * 0x94D049BB133111EBull; a ^= a >> 32;
  a ^= c * 0xBF58476D1CE4E5B9ull; a ^= a >> 29;
  a ^= d * 0x9E3779B97F4A7C15ull; a ^= a >> 32;
  return a;
}

#ifdef GTX_INT_BASE
#define INTP(code) (zeqtb[GTX_INT_BASE + (code)].cint)
#define PDFP(code) (zeqtb[GTX_PDF_INT_BASE + (code)].cint)
#define DIMP(code) (zeqtb[GTX_DIMEN_BASE + (code)].cint)
typedef struct {
  int p[20];
  int g[5][5];
  int sf[256];
} par_raw;
static void capture_par(par_raw *r) {
  static const int gcodes[5] = {7, 8, 12, 13, 14};
  r->p[0] = INTP(0); r->p[1] = INTP(1); r->p[2] = INTP(2); r->p[3] = INTP(3); r->p[4] = INTP(4);
  r->p[5] = INTP(14); r->p[6] = INTP(15); r->p[7] = INTP(16); r->p[8] = INTP(19); r->p[9] = INTP(38);
  r->p[10] = INTP(51); r->p[11] = INTP(52); r->p[12] = PDFP(18); r->p[13] = PDFP(19); r->p[14] = PDFP(22);
  r->p[15] = PDFP(23); r->p[16] = PDFP(24); r->p[17] = DIMP(20); r->p[18] = DIMP(3); r->p[19] = DIMP(0);
  for (int i = 0; i < 5; i++) {
    halfword g = zeqtb[GTX_GLUE_BASE + gcodes[i]].hh.v.RH;
    r->g[i][0] = zmem[g + 1].cint; r->g[i][1] = zmem[g + 2].cint; r->g[i][2] = zmem[g + 3].cint;
    r->g[i][3] = zmem[g].hh.b0; r->g[i][4] = zmem[g].hh.b1;
  }
  for (int c = 0; c < 256; c++) r->sf[c] = zeqtb[GTX_SF_BASE + c].hh.v.RH;
}
static void glue_par(const char *name, const int g[5]) {
  putf("G %s %d %d %d %d %d\n", name, g[0], g[1], g[2], g[3], g[4]);
}

/* the paragraph parameters as text (X, G and S lines) */
static char *par_text_from(const par_raw *r) {
  size_t n0 = n;   /* built at the end of buf, then cut off */
  putf("X pretolerance=%d tolerance=%d linepenalty=%d hyphenpenalty=%d exhyphenpenalty=%d "
       "doublehyphendemerits=%d finalhyphendemerits=%d adjdemerits=%d looseness=%d uchyph=%d "
       "lefthyphenmin=%d righthyphenmin=%d adjustspacing=%d protrudechars=%d adjustinterwordglue=%d "
       "prependkern=%d appendkern=%d emergencystretch=%d hsize=%d parindent=%d\n",
       r->p[0], r->p[1], r->p[2], r->p[3], r->p[4], r->p[5], r->p[6], r->p[7], r->p[8], r->p[9],
       r->p[10], r->p[11], r->p[12], r->p[13], r->p[14], r->p[15], r->p[16], r->p[17], r->p[18], r->p[19]);
  glue_par("leftskip", r->g[0]); glue_par("rightskip", r->g[1]); glue_par("spaceskip", r->g[2]);
  glue_par("xspaceskip", r->g[3]); glue_par("parfillskip", r->g[4]);
  ensure(2 + 256 * 24);
  char *p = buf + n;
  *p++ = 'S';
  for (int c = 0; c < 256; c++) {
    int sf = r->sf[c];
    if (sf != 1000) { *p++ = ' '; p = fmt_int(p, c); *p++ = ':'; p = fmt_int(p, sf); }
  }
  *p++ = '\n';
  n = (size_t)(p - buf);
  char *t = xmalloc(n - n0 + 1);
  memcpy(t, buf + n0, n - n0); t[n - n0] = 0;
  n = n0;
  return t;
}

/* The parameters as line_break used them: post_line_break calls gtx_dl_par for every
   paragraph, and a page reports the set most paragraphs since the last shipout were broken
   with (the output routine itself sets e.g. \tolerance=9999). */
#define NPAR 8
static struct { char *s; uint64_t hash; par_raw raw; int n; } pars[NPAR];
static int npars;
static char *last_par;
#endif

/* (the browser's engine yields here now and then: a newer edit need not wait for the page) */
void gtx_par_hook(void) __attribute__((weak));

void gtx_dl_par(void) {
  if (gtx_par_hook) gtx_par_hook();
#ifdef GTX_INT_BASE
  if (!enabled()) return;
  par_raw raw;
  capture_par(&raw);
  uint64_t h = fnv((const char *)&raw, sizeof raw);
  for (int i = 0; i < npars; i++)
    if (pars[i].hash == h && memcmp(&pars[i].raw, &raw, sizeof raw) == 0) { pars[i].n++; return; }
  if (npars == NPAR) return;
  pars[npars].s = par_text_from(&raw);
  pars[npars].hash = h;
  pars[npars].raw = raw;
  pars[npars].n = 1;
  npars++;
#endif
}

/* the paragraph parameters, space factors and microtype codes of the fonts used */
static void params(void) {
#ifdef GTX_INT_BASE
  /* every parameter set the page's paragraphs were broken with, most used first, numbered
     (X <k> ..., G <k> ..., S <k> ...); none since the last page: the last page's sets */
  if (npars) {
    size_t n0 = n;
    for (int k = 0; k < npars; k++) {
      int best = -1;
      for (int i = 0; i < npars; i++) if (pars[i].n > 0 && (best < 0 || pars[i].n > pars[best].n)) best = i;
      const char *t = pars[best].s;
      while (*t) {   /* "X rest\n" -> "X <k> rest\n" */
        const char *e = strchr(t, '\n'); if (!e) e = t + strlen(t);
        put(t, 1); putf(" %d", k); put(t + 1, e - t - 1); put("\n", 1);
        t = *e ? e + 1 : e;
      }
      pars[best].n = -pars[best].n;
    }
    free(last_par);
    last_par = xmalloc(n - n0 + 1); memcpy(last_par, buf + n0, n - n0); last_par[n - n0] = 0;
    for (int i = 0; i < npars; i++) free(pars[i].s);
    npars = 0;
  } else {
    if (!last_par) {
      par_raw raw;
      capture_par(&raw);
      char *t = par_text_from(&raw);
      last_par = xmalloc(strlen(t) + 16);
      char *o = last_par;
      for (const char *q = t; *q; ) {
        const char *e = strchr(q, '\n'); if (!e) e = q + strlen(q);
        o += sprintf(o, "%c 0%.*s\n", *q, (int)(e - q - 1), q + 1);
        q = *e ? e + 1 : e;
      }
      *o = 0;
      free(t);
    }
    put(last_par, strlen(last_par));
  }
  /* per font (expanded fonts: their base font): quad, expansion step and limits, \hyphenchar,
     and the characters' protrusion, expansion, interword glue and kerning codes */
  static unsigned char *done; static int ndone;
  if (ndone < nused_cap) { done = xrealloc(done, nused_cap); ndone = nused_cap; }
  memset(done, 0, ndone);
  for (int f = 0; f < nused_cap; f++) {
    if (!used[f]) continue;
    int b = pdffontblink[f] ? pdffontblink[f] : f;
    if (b < ndone && done[b]) continue;
    if (b < ndone) done[b] = 1;
    int st = pdffontstretch[b] ? pdffontexpandratio[pdffontstretch[b]] : 0;
    int sh = pdffontshrink[b] ? -pdffontexpandratio[pdffontshrink[b]] : 0;
    putf("M %s %d %d %d %d %d %d\n", makecstring(fontname[b]), (int)fontsize[b],
         fontinfo[parambase[b] + 6].cint, pdffontstep[b], st, sh, hyphenchar[b]);
    int any = 0;
    if (pdffontlpbase[b] | pdffontrpbase[b] | pdffontefbase[b] | pdffontknbsbase[b] |
        pdffontstbsbase[b] | pdffontshbsbase[b] | pdffontknbcbase[b] | pdffontknacbase[b]) {
      for (int c = 0; c < 256; c++) {
        int lp = getlpcode(b, c), rp = getrpcode(b, c), ef = getefcode(b, c), kn = getknbscode(b, c),
            sts = getstbscode(b, c), shs = getshbscode(b, c), bc = getknbccode(b, c), ac = getknaccode(b, c);
        if (!lp && !rp && ef == 1000 && !kn && !sts && !shs && !bc && !ac) continue;
        if (!any) { putf("K %s %d", makecstring(fontname[b]), (int)fontsize[b]); any = 1; }
        ensure(112);
        char *p = buf + n;
        *p++ = ' '; p = fmt_u8(p, c);
        *p++ = ':'; p = fmt_int(p, lp);
        *p++ = ','; p = fmt_int(p, rp);
        *p++ = ','; p = fmt_int(p, ef);
        *p++ = ','; p = fmt_int(p, kn);
        *p++ = ','; p = fmt_int(p, sts);
        *p++ = ','; p = fmt_int(p, shs);
        *p++ = ','; p = fmt_int(p, bc);
        *p++ = ','; p = fmt_int(p, ac);
        n = (size_t)(p - buf);
      }
      if (any) put("\n", 1);
    }
  }
#endif
}

/* the page has shipped: store it, remember it as page `index` (1-based) of this lineage */
/* the last page's display list (as its .gdl file), until the next page begins */
static const char *last_out;
static size_t last_n;
const char *gtx_dl_last(size_t *len) { *len = last_out ? last_n : 0; return last_out; }

void gtx_dl_end_page(int index) {
  if (!enabled()) return;
  /* header: page size and fonts, then prepend into body headroom (avoids copying ~100 KB body per page) */
  char *body = buf;
  size_t nbody = n >= GTX_DL_HEADROOM ? n - GTX_DL_HEADROOM : 0, bodycap = cap;
  buf = hbuf; cap = hcap; n = 0;
  putf("P %d %d\n", (int)curpagewidth, (int)curpageheight);
  for (int f = 0; f < nused_cap; f++) {
    if (!used[f]) continue;
    fm_entry *fm = (fm_entry *)pdffontmap[f];
    char *tfm = makecstring(fontname[f]);  /* a static buffer */
    if (fm && fm != (fm_entry *)-1)
      putf("F %d %d %s %s %s %s %d %d\n", f, (int)fontsize[f], tfm, nz(fm->ps_name),
           find(fm->ff_name, kpse_type1_format), fm->encname ? find(fm->encname, kpse_enc_format) : "-",
           (int)fm->slant, (int)fm->extend);
    else
      putf("F %d %d %s - - - 0 0\n", f, (int)fontsize[f], tfm);
  }
  params();
  for (int i = 0; i < sp_nfids; i++) {
    int fid = sp_fids[i];
    strnumber s = gtx_sp_file(fid);
    if (!s) continue;
    int j0 = strstart[s], j1 = strstart[s + 1];
    if (j1 - j0 > 2 && strpool[j0] == '.' && strpool[j0 + 1] == '/') j0 += 2;
    putf("N %d %.*s\n", fid, j1 - j0, (const char *)strpool + j0);
  }
  char *out;
  size_t out_n;
  if (__builtin_expect(n <= GTX_DL_HEADROOM, 1)) {
    out = body + GTX_DL_HEADROOM - n;
    memcpy(out, buf, n);
    out_n = n + nbody;
    hbuf = buf; hcap = cap;
    buf = body; cap = bodycap;
  } else {
    put(body + GTX_DL_HEADROOM, nbody);
    hbuf = body; hcap = bodycap;
    out = buf;
    out_n = n;
  }
  last_out = out; last_n = out_n;
  uint64_t h = fnv(out, out_n);
  char hex[17];
  snprintf(hex, sizeof hex, "%016llx", (unsigned long long)h);
  char path[4200], tmp[4300];
  snprintf(path, sizeof path, "%s/%s.gdl", dldir, hex);
  if (access(path, F_OK) != 0) {
    snprintf(tmp, sizeof tmp, "%s.%d", path, (int)getpid());
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd >= 0) {
      if (write(fd, out, out_n) == (ssize_t)out_n) { close(fd); rename(tmp, path); }
      else { close(fd); unlink(tmp); }
    }
  }
  if (index > hashes_cap) {
    hashes_cap = index * 2 + 16;
    hashes = xrealloc(hashes, hashes_cap * sizeof *hashes);
  }
  memcpy(hashes[index - 1], hex, 17);
  nhashes = index;   /* a lineage's pages: anything after this one is from another branch */
  if (index > srcbases_cap) {
    int c = index * 2 + 16;
    srcbases = xrealloc(srcbases, c * sizeof *srcbases);
    for (int i = srcbases_cap; i < c; i++) srcbases[i] = NULL;
    srcbases_cap = c;
  }
  {
    char tmpb[64];
    size_t k = 0, cap2 = (size_t)sp_nfids * 24 + 1;
    char *sb = xmalloc(cap2);
    sb[0] = 0;
    for (int i = 0; i < sp_nfids; i++) {
      int m = snprintf(tmpb, sizeof tmpb, "%s%d:%u", i ? " " : "", sp_fids[i], sp_first[sp_fids[i]]);
      memcpy(sb + k, tmpb, (size_t)m + 1); k += (size_t)m;
    }
    free(srcbases[index - 1]);
    srcbases[index - 1] = sb;
  }
  n = 0;
}

/* a font's F line (as on a page) into out; for the lines of a paragraph sent before its page */
int gtx_dl_font_line(int f, char *out, int cap) {
  fm_entry *fm = (fm_entry *)pdffontmap[f];
  char *tfm = makecstring(fontname[f]);
  if (fm && fm != (fm_entry *)-1)
    return snprintf(out, cap, "F %d %d %s %s %s %s %d %d\n", f, (int)fontsize[f], tfm, nz(fm->ps_name),
                    find(fm->ff_name, kpse_type1_format), fm->encname ? find(fm->encname, kpse_enc_format) : "-",
                    (int)fm->slant, (int)fm->extend);
  return snprintf(out, cap, "F %d %d %s - - - 0 0\n", f, (int)fontsize[f], tfm);
}

/* write the list of this lineage's pages 1..pages to path; returns 0 on success */
int gtx_dl_manifest(const char *path, int pages) {
  if (!enabled()) return -1;
  char tmp[4300];
  snprintf(tmp, sizeof tmp, "%s.tmp", path);
  FILE *f = fopen(tmp, "w");
  if (!f) return -1;
  int k = pages < nhashes ? pages : nhashes;
  for (int i = 0; i < k; i++) fprintf(f, "%s\n", hashes[i]);
  fclose(f);
  return rename(tmp, path);
}

int gtx_dl_enabled(void) { return enabled(); }

/* the hash of page `index` (1-based) of this lineage, or "" */
const char *gtx_dl_hash(int index) { return index >= 1 && index <= nhashes ? hashes[index - 1] : ""; }
/* page `index`'s source bases, "<fid>:<offset> ..." (the offset of each source file's first character
 * on the page, which its d = 0 stands for), or "" */
const char *gtx_dl_srcbase(int index) { return index >= 1 && index <= nhashes && srcbases[index - 1] ? srcbases[index - 1] : ""; }
