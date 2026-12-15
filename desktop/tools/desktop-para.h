/* desktop-para.h -- the edited paragraph's lines as soon as TeX has broken them (desktop engine).
 *
 * The native counterpart of build/gtxwasm.c's gtx_para_done (the web's fast views): a page is only
 * shipped when it is complete (the rest of the column, the other column, the output routine), while
 * the edited paragraph's own lines are final long before (unless the page break moves them). So for
 * an edit at byte <offset> of the input <path>, at the end of post_line_break of the first outer
 * paragraph TeX breaks once it has read past the edit, the lines it appended to the vertical list are
 * written to <GTX_SERVE dir>/para (written to para.tmp, then renamed: whole or not there), as text:
 *   p <id>                          (first) the edit this answers (GTX_PARA's id)
 *   F ...                           the fonts used (as on a page, gtxdl.c)
 *   l <dv> <width> <ht> <dp>        a line: its baseline below the first line's, its box's width, height
 *                                   and depth
 *   s <fid> <name>                  (before such a character) the file the next characters come from
 *   t <font> <char> <h> <dv> [<o>[:<l>]]  a character: h from the line box's left edge, dv below its
 *                                   baseline; bytes o..o+l of the file of the last s line
 *   r <h> <dv> <w> <ht>             a rule: its lower left corner, width and height
 *   g <param> <dv> <w>              the interline glue before the first line: TeX's parameter (0
 *                                   \lineskip, 1 \baselineskip), its top and natural width
 *   x                               (last) material not followed here (leaders of a box, an image)
 * the same records as the web's (gtxwasm.c para_send), for the same splicing (app/texlayout.js
 * texParaPage; the desktop's: spliceParagraph in desktop/src/page.cpp). Only outer paragraphs (nest
 * level 0): the web's paragraphs in boxes, displays and single boxes are not followed here (yet).
 * Armed by GTX_PARA="<id> <offset> <path>" (the preview run's environment), or gtx_para_arm() (the
 * resident engine, per run: its run command). The resident engine writes the message to its stdout
 * instead, as one line "@gtx para <id> <ms> <message>" (the message's line ends as \x1f, no p line). The positions are computed as pdf_hlist_out computes them (glue set the
 * same way): TeX's own.
 */
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <io.h>
#include <windows.h>
#else
#include <strings.h>
#define _strnicmp strncasecmp
#endif

extern int gtx_dl_font_line(int f, char *out, int cap);
extern uint64_t gtx_sp_pos_of(halfword p), gtx_sp_lig_pos_of(halfword p);
extern strnumber gtx_sp_file(int fid);

/* (the path in a static buffer: the resident engine's checkpoints bring back the static data and its
 * own heap, not the C runtime's -- strdup's) */
static char dpara_pathbuf[4096], *dpara_path;
static long dpara_off = -1, dpara_id;
static int dpara_env_read;
static halfword dpara_pre = -268435455L;
static char *dpb;
static int dpn, dpcap, dpbad, dpchars, dpsfid;
static int dpfont[256], dnpfont;
#define DPARA_LATE_MAX 8
static long dpara_graf_e = -1, dpara_eol = -2;
static int dpara_late;
static uint64_t dpara_needle;
static int dpara_nlen = -1;

#define DP_LINK(p) zmem[p].hh.v.RH
#define DP_INFO(p) zmem[p].hh.v.LH
#define DP_TYPE(p) zmem[p].hh.b0
#define DP_SUB(p) zmem[p].hh.b1
#define DP_WD(p) zmem[(p) + 1].cint
#define DP_DP(p) zmem[(p) + 2].cint
#define DP_HT(p) zmem[(p) + 3].cint
#define DP_SHIFT(p) zmem[(p) + 4].cint
#define DP_LIST(p) zmem[(p) + 5].hh.v.RH
#define DP_NULL (-268435455L)
#define DP_RUNNING (-1073741824L)

/* the edit to answer: id, byte offset in the input named path (as TeX names it; a "./" is ignored) */
void gtx_para_arm(long id, long off, const char *path) {
  dpara_path = path && strlen(path) < sizeof dpara_pathbuf ? strcpy(dpara_pathbuf, path) : NULL;
  dpara_off = dpara_path ? off : -1;
  dpara_id = id;
  dpara_env_read = 1;   /* (armed: GTX_PARA, read once, no longer applies) */
  dpara_graf_e = -1; dpara_eol = -2; dpara_late = 0; dpara_nlen = -1;
}
static void dpara_env(void) {
  if (dpara_env_read) return;
  dpara_env_read = 1;
  const char *v = getenv("GTX_PARA");
  long id, off;
  int n = 0;
  if (v && sscanf(v, "%ld %ld %n", &id, &off, &n) == 2 && n > 0 && v[n]) gtx_para_arm(id, off, v + n);
}
/* (post_line_break begins: where the vertical list ends before the paragraph's lines; gtxdl.c) */
void gtx_par_hook(void) { dpara_env(); dpara_pre = curlist.tailfield; }

static inline void dpensure(int k) {
  if (dpn + k + 1 > dpcap) { dpcap = (dpn + k) * 2 + 8192; dpb = realloc(dpb, dpcap); }
}
static char *dpfmt(char *p, long v) { return p + sprintf(p, "%ld", v); }
static void dpuse(int f) {
  for (int i = 0; i < dnpfont; i++) if (dpfont[i] == f) return;
  if (dnpfont < 256) dpfont[dnpfont++] = f; else dpbad = 1;
}
static void dpara_char(int f, int c, scaled h, scaled dv, scaled *adv, uint64_t pos) {
  *adv = 0;
  if (!(fontbc[f] <= c && c <= fontec[f] && fontinfo[charbase[f] + c].qqqq.b0 > 0)) return;
  dpuse(f);
  dpchars++;
  int fid = (int)((pos >> 32) & 0xFFF);
  strnumber fs = fid ? gtx_sp_file(fid) : 0;
  dpensure(96 + (fs && fid != dpsfid ? strstart[fs + 1] - strstart[fs] : 0));
  char *p = dpb + dpn;
  if (fs && fid != dpsfid) {
    int j0 = strstart[fs], j1 = strstart[fs + 1];
    if (j1 - j0 > 2 && strpool[j0] == '.' && strpool[j0 + 1] == '/') j0 += 2;
    *p++ = 's'; *p++ = ' '; p = dpfmt(p, fid); *p++ = ' ';
    memcpy(p, strpool + j0, j1 - j0); p += j1 - j0;
    *p++ = '\n';
    dpsfid = fid;
  }
  p += sprintf(p, "t %d %d %d %d", f, c, (int)h, (int)dv);
  if (fs) {
    p += sprintf(p, " %u", (unsigned)(uint32_t)pos);
    int len = (int)(pos >> 44);
    if (len > 0) p += sprintf(p, ":%d", len);
  }
  *p++ = '\n';
  dpn = (int)(p - dpb);
  *adv = fontinfo[widthbase[f] + fontinfo[charbase[f] + c].qqqq.b0].cint;
}
static inline void dpara_rule(scaled h, scaled bottom, scaled wd, scaled ht) {
  dpensure(64);
  dpn += sprintf(dpb + dpn, "r %d %d %d %d\n", (int)h, (int)bottom, (int)wd, (int)ht);
}
/* glue set as pdf_hlist_out / pdf_vlist_out set it */
static scaled dpara_glue(halfword box, halfword g, int gsign, int gorder, real *curglue, scaled *curg) {
  scaled w = zmem[g + 1].cint - *curg;
  real t;
  if (gsign != 0) {
    if (gsign == 1) {
      if (zmem[g].hh.b0 == gorder) {
        *curglue = *curglue + zmem[g + 2].cint;
        t = zmem[box + 6].gr * *curglue;
        if (t > 1000000000.0) t = 1000000000.0; else if (t < -1000000000.0) t = -1000000000.0;
        *curg = round(t);
      }
    } else if (zmem[g].hh.b1 == gorder) {
      *curglue = *curglue - zmem[g + 3].cint;
      t = zmem[box + 6].gr * *curglue;
      if (t > 1000000000.0) t = 1000000000.0; else if (t < -1000000000.0) t = -1000000000.0;
      *curg = round(t);
    }
  }
  return w + *curg;
}
static void dpara_hlist(halfword box, scaled h, scaled dv);
/* a vlist box's contents, its top at v (below the line's baseline) and left edge at h */
static void dpara_vlist(halfword box, scaled h, scaled v) {
  int gorder = zmem[box + 5].hh.b1, gsign = zmem[box + 5].hh.b0;
  scaled curg = 0;
  real curglue = 0.0;
  for (halfword p = DP_LIST(box); p != DP_NULL; p = DP_LINK(p)) {
    if (p >= himemmin) { dpbad = 1; continue; }
    switch (DP_TYPE(p)) {
    case 0:
      v += DP_HT(p);
      if (DP_LIST(p) != DP_NULL) dpara_hlist(p, h + DP_SHIFT(p), v);
      v += DP_DP(p);
      break;
    case 1:
      if (DP_LIST(p) != DP_NULL) dpara_vlist(p, h + DP_SHIFT(p), v);
      v += DP_HT(p) + DP_DP(p);
      break;
    case 2: {
      scaled ht = DP_HT(p) + DP_DP(p), wd = DP_WD(p);
      if (wd == DP_RUNNING) wd = DP_WD(box);
      v += ht;
      if (ht > 0 && wd > 0) dpara_rule(h, v, wd, ht);
      break;
    }
    case 8:
      if (DP_SUB(p) == 12 || DP_SUB(p) == 14) dpbad = 1;
      break;
    case 10: {
      scaled ruleht = dpara_glue(box, DP_INFO(p + 1), gsign, gorder, &curglue, &curg);
      if (DP_SUB(p) >= 100) {
        halfword lb = DP_LINK(p + 1);
        if (lb > DP_NULL && lb < himemmin && DP_TYPE(lb) == 2) {
          scaled wd = DP_WD(lb);
          if (wd == DP_RUNNING) wd = DP_WD(box);
          if (ruleht > 0 && wd > 0) dpara_rule(h, v + ruleht, wd, ruleht);
        } else dpbad = 1;
      }
      v += ruleht;
      break;
    }
    case 11: v += DP_WD(p); break;
    default: break;
    }
  }
}
/* an hlist box's contents from (h, dv) */
static void dpara_hlist(halfword box, scaled h, scaled dv) {
  int gorder = zmem[box + 5].hh.b1, gsign = zmem[box + 5].hh.b0;
  scaled curg = 0, a;
  real curglue = 0.0;
  for (halfword p = DP_LIST(box); p != DP_NULL; p = DP_LINK(p)) {
    if (p >= himemmin) { dpara_char(DP_TYPE(p), DP_SUB(p), h, dv, &a, gtx_sp_pos_of(p)); h += a; continue; }
    switch (DP_TYPE(p)) {
    case 0:
      if (DP_LIST(p) != DP_NULL) dpara_hlist(p, h, dv + DP_SHIFT(p));
      h += DP_WD(p);
      break;
    case 1:
      if (DP_LIST(p) != DP_NULL) dpara_vlist(p, h, dv + DP_SHIFT(p) - DP_HT(p));
      h += DP_WD(p);
      break;
    case 2: {
      scaled ht = DP_HT(p), dp = DP_DP(p), wd = DP_WD(p);
      if (ht == DP_RUNNING) ht = DP_HT(box);
      if (dp == DP_RUNNING) dp = DP_DP(box);
      if (ht + dp > 0 && wd > 0) dpara_rule(h, dv + dp, wd, ht + dp);
      h += wd;
      break;
    }
    case 6:
      dpara_char(DP_TYPE(p + 1), DP_SUB(p + 1), h, dv, &a, gtx_sp_lig_pos_of(p)); h += a;
      break;
    case 8:
      if (DP_SUB(p) == 12 || DP_SUB(p) == 14) { dpbad = 1; h += DP_WD(p); }
      break;
    case 9: case 11: case 40:
      h += DP_WD(p);
      break;
    case 10: {
      scaled rulewd = dpara_glue(box, DP_INFO(p + 1), gsign, gorder, &curglue, &curg);
      if (DP_SUB(p) >= 100) {
        halfword lb = DP_LINK(p + 1);
        if (lb > DP_NULL && lb < himemmin && DP_TYPE(lb) == 2) {
          scaled ht = DP_HT(lb), dp = DP_DP(lb);
          if (ht == DP_RUNNING) ht = DP_HT(box);
          if (dp == DP_RUNNING) dp = DP_DP(box);
          if (ht + dp > 0 && rulewd > 0) dpara_rule(h, dv + dp, rulewd, ht + dp);
        } else dpbad = 1;
      }
      h += rulewd;
      break;
    }
    default: break;
    }
  }
}

/* The edited input among the files TeX has open (its input stack), as TeX names it */
static int dpara_same(strnumber s, const char *hp) {
  if (!hp || s <= 0 || s >= strptr) return 0;
  int j0 = strstart[s], j1 = strstart[s + 1];
  if (j1 - j0 > 2 && strpool[j0] == '.' && strpool[j0 + 1] == '/') j0 += 2;
  if (hp[0] == '.' && hp[1] == '/') hp += 2;
  size_t n = strlen(hp);
  if ((size_t)(j1 - j0) == n && memcmp(strpool + j0, hp, n) == 0) return 1;
  /* (a full name: the path's end, after a separator) */
  if ((size_t)(j1 - j0) > n && memcmp(strpool + j1 - n, hp, n) == 0) {
    int c = strpool[j1 - n - 1];
    return c == '/' || c == '\\';
  }
  return 0;
}
FILE *gtx_input_named(const char *path) {
  if (!path) return NULL;
  for (int i = inopen; i >= 1; i--)
    if (inputfile[i] && (dpara_same(fullsourcefilenamestack[i], path) || dpara_same(sourcefilenamestack[i], path)))
      return inputfile[i];
  return NULL;
}
static FILE *dpara_file(void) { return gtx_input_named(dpara_path); }

void gtx_graf_begin(void) {
  dpara_env();
  if (nestptr != 0 || dpara_off < 0) return;
  FILE *f = dpara_file();
  dpara_graf_e = f ? ftell(f) : -1;
}
static long dpara_eol_end(FILE *f) {
  if (dpara_eol == -2) {
    long e = ftell(f);
    dpara_eol = LONG_MAX;
    if (e < 0) return dpara_eol;
    if (fseek(f, dpara_off, SEEK_SET) == 0)
      for (long p = dpara_off;;) {
        int c = getc(f);
        if (c == EOF) break;
        p++;
        if (c == '\n') { dpara_eol = p; break; }
        if (c == '\r') { if (getc(f) == '\n') p++; dpara_eol = p; break; }
      }
    fseek(f, e, SEEK_SET);
  }
  return dpara_eol;
}
static inline int dp_alpha(int c) { return (unsigned)((c | 32) - 'a') < 26u; }
static const char *const DPARA_UNSET[] = {"label", "ref", "eqref", "pageref", "cref", "autoref", "nameref", "cite",
  "citep", "citet", "citealp", "citeauthor", "citeyear", "bibitem", "usepackage", "RequirePackage", "documentclass",
  "begin", "end", "input", "include", "includegraphics", "hypersetup", "newcommand", "renewcommand", NULL};
/* the edit's letters as TeX would typeset them (gtxwasm.c para_needle_find) */
static void dpara_needle_find(FILE *f) {
  unsigned char b[144];
  long e = ftell(f), a = dpara_off > 64 ? dpara_off - 64 : 0;
  int n = 0, c;
  if (e < 0) { dpara_needle = 0; dpara_nlen = 0; return; }
  if (fseek(f, a, SEEK_SET) == 0) while (n < 128 && (c = getc(f)) != EOF) b[n++] = (unsigned char)c;
  fseek(f, e, SEEK_SET);
  const int o = (int)(dpara_off - a);
  if (n <= o) { dpara_needle = 0; dpara_nlen = 0; return; }
  int s = o < n ? o : n;
  while (s > 0 && b[s - 1] != '\n' && b[s - 1] != '\r') s--;
  int d = 0, g = -1;
  for (int i = o - 1; i >= s; i--) {
    if (b[i] == '}' || b[i] == ']') d++;
    else if (b[i] == '{' || b[i] == '[') { if (d == 0) { g = i; break; } d--; }
  }
  if (g >= 0) {
    int j = g - 1, k;
    while (j >= s && b[j] == ']') {
      for (d = 0; j >= s; j--) { if (b[j] == ']') d++; else if (b[j] == '[' && --d == 0) break; }
      j--;
    }
    if (j >= s && b[j] == '*') j--;
    for (k = j; k >= s && dp_alpha(b[k]); k--) {}
    if (k >= s && k < j && b[k] == '\\')
      for (int u = 0; DPARA_UNSET[u]; u++)
        if ((int)strlen(DPARA_UNSET[u]) == j - k && _strnicmp((const char *)b + k + 1, DPARA_UNSET[u], (size_t)(j - k)) == 0) {
          dpara_needle = 0; dpara_nlen = 0;
          return;
        }
  }
  uint64_t left = 0, right = 0;
  int nl = 0, nr = 0;
  for (int i = s; i < n && b[i] != '\n' && b[i] != '\r' && b[i] != '%'; i++) {
    if (b[i] == '\\') {
      if (++i < n && dp_alpha(b[i])) while (i + 1 < n && dp_alpha(b[i + 1])) i++;
      continue;
    }
    if (!dp_alpha(b[i])) continue;
    c = b[i] | 32;
    if (i < o) { left = ((left << 8) | (uint64_t)c) & 0xffffffffu; if (nl < 4) nl++; }
    else if (nr < 4) { right = (right << 8) | (uint64_t)c; nr++; }
  }
  dpara_needle = (left << (8 * nr)) | right;
  dpara_nlen = nl + nr;
}
static uint64_t dpara_reg;
static int dpara_found;
static void dpara_letter(int c) {
  if (!dp_alpha(c)) return;
  dpara_reg = (dpara_reg << 8) | (uint64_t)(c | 32);
  const uint64_t m = dpara_nlen >= 8 ? ~(uint64_t)0 : ((uint64_t)1 << (8 * dpara_nlen)) - 1;
  if ((dpara_reg & m) == dpara_needle) dpara_found = 1;
}
static void dpara_scan(halfword p) {
  for (; p != DP_NULL && !dpara_found; p = DP_LINK(p)) {
    if (p >= himemmin) { dpara_letter(DP_SUB(p)); continue; }
    if (DP_TYPE(p) <= 1) dpara_scan(DP_LIST(p));
    else if (DP_TYPE(p) == 6) for (halfword q = DP_LINK(p + 1); q != DP_NULL; q = DP_LINK(q)) dpara_letter(DP_SUB(q));
  }
}
static int dpara_has_edit(FILE *f) {
  if (dpara_nlen < 0) dpara_needle_find(f);
  if (dpara_nlen < 4) return 1;
  dpara_reg = 0; dpara_found = 0;
  for (halfword p = DP_LINK(dpara_pre); p != DP_NULL && !dpara_found; p = DP_LINK(p)) {
    if (p < himemmin && DP_TYPE(p) <= 1) dpara_scan(DP_LIST(p));
    if (p == curlist.tailfield) break;
  }
  return dpara_found;
}

/* the message, to <GTX_SERVE dir>/para */
static void dpara_write(void) {
#ifdef _WIN32
  /* The resident engine's host reads its stdout: the message there, at once and on one line ("@gtx para
   * <id> <ms> <message>", its line ends as \x1f; a file costs the host ~3 ms to open on Windows) */
  extern double gtx_resident_ms(void);
  const double ms = gtx_resident_ms();
  if (ms >= 0) {
    printf("\n@gtx para %ld %.1f ", dpara_id, ms);
    for (int i = 0; i < dnpfont; i++) {
      char line[1200];
      int fl = gtx_dl_font_line(dpfont[i], line, sizeof line);
      if (fl >= (int)sizeof line) fl = (int)sizeof line - 1;
      for (int k = 0; k < fl; k++) if (line[k] == '\n' || line[k] == '\r') line[k] = '\x1f';
      if (fl > 0) fwrite(line, 1, (size_t)fl, stdout);
    }
    for (int k = 0; k < dpn; k++) if (dpb[k] == '\n') dpb[k] = '\x1f';
    fwrite(dpb, 1, (size_t)dpn, stdout);
    putchar('\n');
    fflush(stdout);
    return;
  }
#endif
  const char *dir = getenv("GTX_SERVE");
  if (!dir) return;
  char tmp[4096], fin[4096];
  snprintf(tmp, sizeof tmp, "%s/para.tmp", dir);
  snprintf(fin, sizeof fin, "%s/para", dir);
  FILE *o = fopen(tmp, "wb");
  if (!o) return;
  fprintf(o, "p %ld\n", dpara_id);
  for (int i = 0; i < dnpfont; i++) {
    char line[1200];
    int fl = gtx_dl_font_line(dpfont[i], line, sizeof line);
    if (fl > 0) fwrite(line, 1, fl >= (int)sizeof line ? (int)sizeof line - 1 : fl, o);
  }
  fwrite(dpb, 1, (size_t)dpn, o);
  fclose(o);
#ifdef _WIN32
  MoveFileExA(tmp, fin, MOVEFILE_REPLACE_EXISTING);
#else
  rename(tmp, fin);
#endif
}

/* an outer paragraph's lines after pre: as gtxwasm.c para_send with nested = display = 0 */
static void dpara_send(halfword pre) {
  dpn = 0; dpbad = 0; dnpfont = 0; dpchars = 0; dpsfid = 0;
  if (!dpb) { dpcap = 65536; dpb = malloc(dpcap); }
  scaled v = 0, first = 0;
  int nl = 0, lastpen = 0;
  enum { NGLUE = 8 };
  int gpar[NGLUE], ng = 0;
  scaled gv[NGLUE], gw[NGLUE];
  for (halfword p = DP_LINK(pre); p != DP_NULL; p = DP_LINK(p)) {
    switch (DP_TYPE(p)) {
    case 0: case 1: case 2:
      v += DP_HT(p) == DP_RUNNING ? 0 : DP_HT(p);
      if (DP_TYPE(p) == 0) {
        if (!nl) first = v;
        nl++;
        dpensure(64);
        dpn += sprintf(dpb + dpn, "l %d %d %d %d\n", (int)(v - first), (int)DP_WD(p), (int)DP_HT(p), (int)DP_DP(p));
        dpara_hlist(p, DP_SHIFT(p), 0);
      } else if (nl) dpbad = 1;
      v += DP_DP(p) == DP_RUNNING ? 0 : DP_DP(p);
      break;
    case 10:
      if (!nl && DP_SUB(p) >= 1 && DP_SUB(p) <= 18 && ng < NGLUE) {
        gpar[ng] = DP_SUB(p) - 1; gv[ng] = v; gw[ng] = zmem[DP_INFO(p + 1) + 1].cint; ng++;
      }
      if (DP_SUB(p) >= 100) dpbad = 1;
      v += zmem[DP_INFO(p + 1) + 1].cint;
      break;
    case 11: v += DP_WD(p); break;
    case 12:
      if (nl && ((DP_WD(p) < 0 && (DP_WD(p) > -32000 || DP_WD(p) < -200000)) || lastpen)) dpbad = 1;
      break;
    default: break;
    }
    lastpen = DP_TYPE(p) == 12;
    if (p == curlist.tailfield) break;
  }
  if (!nl) return;
  for (int i = 0; i < ng; i++) {
    dpensure(48);
    dpn += sprintf(dpb + dpn, "g %d %d %d\n", gpar[i], (int)(gv[i] - first), (int)gw[i]);
  }
  if (dpbad) { dpensure(2); dpb[dpn++] = 'x'; dpb[dpn++] = '\n'; }
  dpara_write();
}

/* post_line_break is done (pdftex0.c, GTX_PARA) */
void gtx_para_done(void) {
  if (dpara_off < 0 || dpara_pre == DP_NULL || nestptr != 0) return;
  FILE *f = dpara_file();
  if (!f || ftell(f) <= dpara_off) return;   /* a paragraph before the edited one */
  /* (a paragraph that began after the edit's line and lacks its letters: the edit is typeset later --
   * an abstract, a title --; this one is not sent, and the hook stays armed, up to DPARA_LATE_MAX) */
  if (dpara_graf_e > dpara_off && dpara_graf_e > dpara_eol_end(f) && !dpara_has_edit(f) && ++dpara_late < DPARA_LATE_MAX) return;
  dpara_off = -1;
  dpara_send(dpara_pre);
}
