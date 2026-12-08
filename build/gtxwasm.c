/* gtxwasm.c -- pdfTeX in the browser (WebAssembly): page display lists and checkpoints.
 *
 * The wasm counterpart of gtxserve.c (which forks a process per checkpoint). Here a checkpoint is
 * a snapshot the JavaScript side takes of the module's linear memory, at the top of TeX's main
 * loop (main_control's big_switch, patched by build-wasm.sh to call gtx_big_switch now and then):
 * there the C call stack is always main -> main_body -> main_control with nothing live in it, so
 * memory alone is TeX's whole state. TeX goes on from a snapshot by restoring memory and calling
 * gtx_resume(1), which enters main_control at big_switch again (and re-seeks the inputs: the file
 * may have been edited). The host can also pause TeX at the main loop (its import throws: memory
 * stays as it is) and continue it later with gtx_resume(0). No Asyncify (it doubled TeX's time).
 * Checkpoints: after every shipped page, and before the line at hint offsets of an input (the
 * preamble's lines, front matter, the edited paragraph). TeX's text inputs are tracked
 * (open_input/close_file wrapped): their read positions decide which checkpoints an edit can use.
 * Every page is also recorded as a display list (gtxdl.c) and announced with gtx_js_page(n).
 */
#define EXTERN extern
#include "pdftexd.h"
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <stdint.h>
#include <limits.h>
#include <strings.h>
#include <time.h>

extern void gtx_dl_begin_page(void);
extern void gtx_dl_end_page(int index);
extern int gtx_dl_manifest(const char *path, int pages);
extern boolean __real_open_input(FILE **f_ptr, int filefmt, const_string fopen_mode);
extern void __real_close_file(FILE *f);

/* JavaScript (gtxlib.js) */
extern void gtx_js_page(int n);
extern void gtx_js_checkpoint(int pages);
extern void gtx_js_done(int code);
extern void __real_uexit(int code);

/* the run ends (web2c's uexit): tell the host (the runtime stays alive for more resumes) */
void __wrap_uexit(int code) {
  fflush(NULL);
  gtx_js_done(code);
  __real_uexit(code);
}

/* TeX's text inputs: name, stream while open, and how far it was read (a checkpoint is valid for
 * an edited file only if the file is unchanged up to there: the host checks, gtx_reads()) */
/* A file kpathsea does not find here (the browser has the files the document read so far: a new
 * package or figure is not among them): ask the host (gtx_js_find: it may fetch the file from the
 * server, synchronously, while TeX waits). Returns its path, or NULL (unknown, or the server is not
 * there: what TeX does with a missing file). */
extern int gtx_js_find(const char *type, const char *name, char *out, int outlen);
extern int gtx_js_fsgen(void);
extern string __real_kpse_find_file(const_string name, kpse_file_format_type format, boolean must_exist);

/* A cache of kpathsea's answers. A lookup is costly here (every path element, "." with a
 * case-insensitive directory scan when the name is not there; in JavaScript's file system): ~3-8
 * ms per page that loads fonts (TFM, VF: also on every resumed run after a keystroke). An answer
 * holds as long as no file is created, removed or renamed (gtx_js_fsgen: a generation count of the
 * file system's changes, the engine's own display lists excepted). Not cached: what the host found
 * (gtx_js_find); "not found" except for virtual fonts (the host then answers from its list of
 * fonts, which grows only with files). Its memory is not part of TeX's state: hash 0 in
 * gtx_chunk_hashes, so a restore leaves it as it is (it survives restores; equal answers either
 * way). */
#define FC_SLOTS 4096
#define FC_ARENA (1 << 19)
/* (all of it, its counts too, in memory a restore leaves as it is) */
static struct {
  struct { uint32_t h; int32_t fmt; int32_t name, path; } slot[FC_SLOTS];
  int used, n, gen, inited;
  char arena[FC_ARENA];
} fc __attribute__((aligned(4096)));
#define fc_slot fc.slot
#define fc_arena fc.arena
#define fc_used fc.used
#define fc_n fc.n
#define fc_gen fc.gen
static uint32_t fc_hash(const char *s, int fmt) {
  uint32_t h = 2166136261u ^ (uint32_t)fmt;
  for (; *s; s++) h = (h ^ (unsigned char)*s) * 16777619u;
  return h ? h : 1;
}
string __wrap_kpse_find_file(const_string name, kpse_file_format_type format, boolean must_exist) {
  if (!name || !*name) return __real_kpse_find_file(name, format, must_exist);
  int gen = gtx_js_fsgen();
  if (!fc.inited || gen != fc_gen) { fc.inited = 1; memset(fc_slot, 0, sizeof fc_slot); fc_used = fc_n = 0; fc_gen = gen; }
  int key = (int)format * 2 + (must_exist ? 1 : 0);
  uint32_t h = fc_hash(name, key), i = h & (FC_SLOTS - 1);
  for (; fc_slot[i].h; i = (i + 1) & (FC_SLOTS - 1))
    if (fc_slot[i].h == h && fc_slot[i].fmt == key && strcmp(fc_arena + fc_slot[i].name, name) == 0)
      return fc_slot[i].path < 0 ? NULL : xstrdup(fc_arena + fc_slot[i].path);
  string r = __real_kpse_find_file(name, format, must_exist);
  int from_host = 0;
  if (!r) {
    static char buf[4096];
    const char *type = kpse_def->format_info[format].type;
    if (gtx_js_find(type ? type : "", name, buf, sizeof buf) > 0) { r = xstrdup(buf); from_host = 1; }
  }
  /* (remember: a found file, or a virtual font not there; while the file system is as it was) */
  int keep = r ? !from_host : (format == kpse_vf_format || format == kpse_ovf_format);
  if (keep && gtx_js_fsgen() == fc_gen) {
    int ln = (int)strlen(name) + 1, lp = r ? (int)strlen(r) + 1 : 0;
    if (fc_n < FC_SLOTS / 2 && fc_used + ln + lp <= FC_ARENA) {
      fc_slot[i].h = h; fc_slot[i].fmt = key;
      fc_slot[i].name = fc_used; memcpy(fc_arena + fc_used, name, ln); fc_used += ln;
      if (r) { fc_slot[i].path = fc_used; memcpy(fc_arena + fc_used, r, lp); fc_used += lp; } else fc_slot[i].path = -1;
      fc_n++;
    }
  }
  return r;
}

/* Font metric and virtual font files (.tfm, .vf: TeX's tree, never changed) served from memory:
 * pdfTeX reads them again on each resumed run for the fonts its page uses first (with font expansion
 * every expanded instance reads its VF and the TFMs of its local fonts), and an fopen in JavaScript's
 * file system costs ~0.1 ms. The contents are kept in memory a restore leaves alone (hash 0 in
 * gtx_chunk_hashes), as kpathsea's answers above; only absolute paths (the tree's: the document's
 * own files are found as relative paths) and as long as no file was created, removed or renamed. */
#define FD_SLOTS 1024
#define FD_ARENA (6 << 20)
static struct {
  struct { uint32_t h; int32_t path, data, len; } slot[FD_SLOTS];
  int used, n, gen, inited;
  char arena[FD_ARENA];
} fd __attribute__((aligned(4096)));
extern FILE *__real_xfopen(const_string name, const_string mode);
FILE *__wrap_xfopen(const_string name, const_string mode) {
  size_t ln = name ? strlen(name) : 0;
  int font = ln > 4 && name[0] == '/' && mode[0] == 'r' &&
             (strcmp(name + ln - 4, ".tfm") == 0 || strcmp(name + ln - 3, ".vf") == 0);
  if (!font) return __real_xfopen(name, mode);
  int gen = gtx_js_fsgen();
  if (!fd.inited || gen != fd.gen) { fd.inited = 1; memset(fd.slot, 0, sizeof fd.slot); fd.used = fd.n = 0; fd.gen = gen; }
  uint32_t h = fc_hash(name, 0), i = h & (FD_SLOTS - 1);
  for (; fd.slot[i].h; i = (i + 1) & (FD_SLOTS - 1))
    if (fd.slot[i].h == h && strcmp(fd.arena + fd.slot[i].path, name) == 0) {
      FILE *f = fmemopen(fd.arena + fd.slot[i].data, (size_t)fd.slot[i].len, "rb");
      if (f) return f;
      break;
    }
  FILE *f = __real_xfopen(name, mode);
  /* (read it whole, keep it, and serve this open from the copy too) */
  if (fd.n < FD_SLOTS / 2 && !fd.slot[i].h) {
    int room = FD_ARENA - fd.used - (int)ln - 1;
    if (room > 0) {
      char *d = fd.arena + fd.used + ln + 1;
      size_t got = fread(d, 1, (size_t)room, f);
      if (!ferror(f) && feof(f) && gtx_js_fsgen() == fd.gen) {
        memcpy(fd.arena + fd.used, name, ln + 1);
        fd.slot[i].h = h; fd.slot[i].path = fd.used; fd.slot[i].data = fd.used + (int)ln + 1; fd.slot[i].len = (int)got;
        fd.used += (int)ln + 1 + (int)got; fd.n++;
        FILE *m = fmemopen(fd.arena + fd.slot[i].data, got, "rb");
        if (m) { fclose(f); return m; }
      }
      rewind(f);
    }
  }
  return f;
}

/* Directory listings, from memory: kpathsea scans "." (the document's directory) for a name in any
 * case each time a file is not there as named -- every package and font file of the tree, since
 * "." comes first in its paths --, each scan an opendir/getdents in JavaScript's file system. A
 * listing holds while no file is created, removed or renamed (gtx_js_fsgen), and is kept in memory
 * restores leave alone, as the caches above. (opendir/readdir/closedir are wrapped for the whole
 * link: handles are a static pool's, so the heap is not touched either.) */
#include <dirent.h>
#include <errno.h>
#define DL_SLOTS 256
#define DL_ARENA (1 << 20)
struct dl_ent { ino_t ino; unsigned char type; char name[1]; };
static struct {
  struct { uint32_t h; int32_t path, first, count; } slot[DL_SLOTS];
  int used, n, gen, inited;
  char arena[DL_ARENA] __attribute__((aligned(8)));
} dlc __attribute__((aligned(4096)));
#define DL_HANDLES 16
static struct dl_handle { int busy, pos, count, off; struct dirent ent; } dl_handle[DL_HANDLES];
extern DIR *__real_opendir(const char *name);
extern struct dirent *__real_readdir(DIR *d);
extern int __real_closedir(DIR *d);
static int dl_is_handle(DIR *d) { return (void *)d >= (void *)dl_handle && (void *)d < (void *)(dl_handle + DL_HANDLES); }
DIR *__wrap_opendir(const char *name) {
  if (!name || strncmp(name, "/gtx", 4) == 0) return __real_opendir(name);
  int k = 0; while (k < DL_HANDLES && dl_handle[k].busy) k++;
  if (k == DL_HANDLES) return __real_opendir(name);
  int gen = gtx_js_fsgen();
  if (!dlc.inited || gen != dlc.gen) { dlc.inited = 1; memset(dlc.slot, 0, sizeof dlc.slot); dlc.used = dlc.n = 0; dlc.gen = gen; }
  uint32_t h = fc_hash(name, 7), i = h & (DL_SLOTS - 1);
  for (; dlc.slot[i].h; i = (i + 1) & (DL_SLOTS - 1))
    if (dlc.slot[i].h == h && strcmp(dlc.arena + dlc.slot[i].path, name) == 0) break;
  if (!dlc.slot[i].h) {
    DIR *r = __real_opendir(name);
    if (!r) return NULL;
    size_t ln = strlen(name) + 1;
    if (dlc.n >= DL_SLOTS / 2 || dlc.used + ln + 8 > DL_ARENA) { memset(dlc.slot, 0, sizeof dlc.slot); dlc.used = dlc.n = 0; i = h & (DL_SLOTS - 1); }
    int path = dlc.used;
    memcpy(dlc.arena + dlc.used, name, ln); dlc.used += (int)((ln + 7) & ~(size_t)7);
    int first = dlc.used, count = 0, ok = 1;
    struct dirent *e;
    errno = 0;
    while ((e = __real_readdir(r)) != NULL) {
      size_t nl = strlen(e->d_name), sz = (offsetof(struct dl_ent, name) + nl + 1 + 7) & ~(size_t)7;
      if (dlc.used + sz > DL_ARENA) { ok = 0; break; }
      struct dl_ent *de = (struct dl_ent *)(void *)(dlc.arena + dlc.used);
      de->ino = e->d_ino; de->type = e->d_type; memcpy(de->name, e->d_name, nl + 1);
      dlc.used += (int)sz; count++;
    }
    if (errno) ok = 0;
    __real_closedir(r);
    if (!ok || gtx_js_fsgen() != dlc.gen) {   /* (not kept: too large, or a read error) */
      dlc.used = path;
      return __real_opendir(name);
    }
    dlc.slot[i].h = h; dlc.slot[i].path = path; dlc.slot[i].first = first; dlc.slot[i].count = count; dlc.n++;
  }
  struct dl_handle *d = &dl_handle[k];
  d->busy = 1; d->pos = 0; d->count = dlc.slot[i].count; d->off = dlc.slot[i].first;
  return (DIR *)(void *)d;
}
struct dirent *__wrap_readdir(DIR *dir) {
  if (!dl_is_handle(dir)) return __real_readdir(dir);
  struct dl_handle *d = (struct dl_handle *)(void *)dir;
  if (d->pos >= d->count) return NULL;
  struct dl_ent *de = (struct dl_ent *)(void *)(dlc.arena + d->off);
  size_t nl = strlen(de->name);
  d->ent.d_ino = de->ino; d->ent.d_off = d->pos + 1; d->ent.d_reclen = sizeof d->ent; d->ent.d_type = de->type;
  memcpy(d->ent.d_name, de->name, nl + 1);
  d->off += (int)((offsetof(struct dl_ent, name) + nl + 1 + 7) & ~(size_t)7);
  d->pos++;
  return &d->ent;
}
int __wrap_closedir(DIR *dir) {
  if (!dl_is_handle(dir)) return __real_closedir(dir);
  ((struct dl_handle *)(void *)dir)->busy = 0;
  return 0;
}

#define MAXIN 1024
static struct { FILE *f; long pos; int open; char *name; } tin[MAXIN];
static int ntin;
static int pages;

boolean __wrap_open_input(FILE **f_ptr, int filefmt, const_string fopen_mode) {
  boolean ok = __real_open_input(f_ptr, filefmt, fopen_mode);
  if (ok && ntin < MAXIN && (filefmt == kpse_tex_format || filefmt == kpse_bib_format)) {
    tin[ntin].f = *f_ptr; tin[ntin].pos = 0; tin[ntin].open = 1;
    tin[ntin].name = strdup((const char *)nameoffile + 1);
    ntin++;
  }
  return ok;
}

void __wrap_close_file(FILE *f) {
  for (int i = ntin - 1; i >= 0; i--)
    if (tin[i].open && tin[i].f == f) { long p = ftell(f); if (p > tin[i].pos) tin[i].pos = p; tin[i].open = 0; break; }
  __real_close_file(f);
}

/* "pos\tname\n" per input read so far. (A static buffer, whole chunks of its own: the host calls
 * this between snapshots, and an allocation in TeX's heap then would make memory differ from the
 * hashes the host knows it by: a restore trusting them would leave the heap inconsistent.) */
#define READS_MAX (1 << 19)
static char reads_buf[READS_MAX] __attribute__((aligned(4096)));
const char *gtx_reads(void) {
  size_t n = 0;
  for (int i = 0; i < ntin; i++) {
    if (n + strlen(tin[i].name) + 32 >= READS_MAX) break;
    long pos = tin[i].pos;
    if (tin[i].open) { long p = ftell(tin[i].f); if (p > pos) pos = p; }   /* (between checkpoints too) */
    n += sprintf(reads_buf + n, "%ld\t%s\n", pos, tin[i].name);
  }
  reads_buf[n] = 0;
  return reads_buf;
}

/* the font map (pdftex.map: 5.5 MB) is read at the first page's first font: before the first
 * checkpoint instead, so no resumed run reads it again (~250 ms each; as the server's
 * GTX_PRELOAD_MAP=2). Only an unprefixed \pdfmapfile/\pdfmapline after this would differ. */
extern void fm_read_info(void);
static int map_read;

#include <emscripten.h>
/* (last_ck: when the last checkpoint was, on a clock of TeX's own time -- the host's time at a
 * checkpoint or a yield, its snapshot and the pause after it, is taken out: paused_at, see
 * gtx_resume) */
static double last_ck, paused_at;
static void checkpoint(void) {
  if (!map_read) { map_read = 1; fm_read_info(); }
  for (int i = 0; i < ntin; i++) if (tin[i].open) { long p = ftell(tin[i].f); if (p > tin[i].pos) tin[i].pos = p; }
  fflush(NULL);   /* outputs (.aux, .log, ...) complete on "disk" (the snapshot copies them) */
  last_ck = paused_at = emscripten_get_now();
  gtx_js_checkpoint(pages);   /* (may pause TeX here: does not return then) */
  last_ck = emscripten_get_now();
  paused_at = 0;
}

/* Hint checkpoints (GTX_HINTS="<path> <offset> <offset> ...", or gtx_set_hint): at the main loop when
 * TeX has used up a line of that input and the next one starts at or past the offset. A negative
 * offset: always a checkpoint there (else one less than 60 ms of TeX after another is skipped), at
 * the first turn TeX has read up to it. */
#define MAXHINTS 2048
static char *hint_path;
static long hints[MAXHINTS];
static unsigned char hforce[MAXHINTS];
static int nhints, ihint = -1;
int gtx_hint_armed = 1;   /* (main_control checks this at every turn of its loop) */

static void hints_init(void) {
  const char *h = getenv("GTX_HINTS");
  ihint = nhints = 0;
  if (h && *h) {
    while (*h == ' ') h++;
    int k = 0; while (h[k] && h[k] != ' ') k++;
    hint_path = strndup(h, k);
    char *end;
    for (h += k; nhints < MAXHINTS; h = end) {
      long o = strtol(h, &end, 10); if (end == h) break;
      hforce[nhints] = o < 0; hints[nhints++] = o < 0 ? -o : o;
    }
  }
  gtx_hint_armed = ihint < nhints;
}

/* the main loop, every 1024 turns or when an armed hint may be due (a line of a file used up) */
#include <emscripten.h>
#include <emscripten/stack.h>
extern void gtx_js_yield(void);
int gtx_bs_count = 1;
#define GTX_YIELD_MS 5
static int ck_due, hint_single;
static double last_yield;
static FILE *hint_file(void) {
  for (int i = ntin - 1; i >= 0; i--) {
    if (!tin[i].open) continue;
    const char *n = tin[i].name, *hp = hint_path;
    if (n[0] == '.' && n[1] == '/') n += 2;
    if (hp[0] == '.' && hp[1] == '/') hp += 2;
    if (strcmp(n, hp) == 0) return tin[i].f;
  }
  return NULL;
}
void gtx_big_switch(void) {
  if (ihint < 0) hints_init();
  /* a hint is due when the next line of its input starts at or past it and TeX has used up the
   * line before (exact); or, at the periodic turn, when TeX has read past it already (late: it read
   * on inside one get_next, e.g. back from a \usepackage; still a checkpoint for what follows) */
  if (ihint < nhints) {
    FILE *hf = hint_file();
    if (hf) {
      long pos = ftell(hf);
      int exact = curinput.statefield != 0 && curinput.locfield > curinput.limitfield && curinput.namefield > 17
                  && inputfile[curinput.indexfield] == hf;
      /* (a forced hint also when TeX is not at a line's end: a package peeking ahead for an optional
       * argument leaves the blank lines after it as tokens to read again) */
      if (pos >= hints[ihint] && (exact || gtx_bs_count <= 0 || hforce[ihint])) {
        int force = 0;
        while (ihint < nhints && hints[ihint] <= pos) force |= hforce[ihint++];
        gtx_hint_armed = ihint < nhints;
        /* (a hint right after another checkpoint is not worth a snapshot: 60 ms of TeX at least,
         * but always the edited paragraph's (gtx_set_hint) and a forced one) */
        if (hint_single || force || emscripten_get_now() - last_ck >= 60) ck_due = 1;
      }
    }
  }
  if (ck_due) { ck_due = 0; if (gtx_bs_count <= 0) gtx_bs_count = 1024; checkpoint(); return; }
  if (gtx_bs_count > 0) return;   /* (only the hint test was due) */
  gtx_bs_count = 1024;
  double now = emscripten_get_now();
  /* (may pause: messages in. Every 5 ms of TeX: a keystroke that comes while TeX typesets the pages
   * after the last one's waits for this pause -- 12 ms on average at 25 ms, 2.5 ms now; a pause costs
   * a turn of the host's event loop) */
  if (now - last_yield >= GTX_YIELD_MS) {
    last_yield = paused_at = now;
    gtx_js_yield();
    last_ck += emscripten_get_now() - paused_at;
    paused_at = 0;
  }
}

/* TeX's date (\time, \day, \month, \year: fix_date_and_time, at a run's start) is the host's
 * (gtx_set_date: the browser's local date and time, as seconds since 1970 read as UTC), else
 * SOURCE_DATE_EPOCH's as before (texmfmp.c). A state TeX goes on from keeps the date its run started
 * with: gtx_resume gives it the host's date now, unless the document set those registers itself
 * (they are not the date the run started with). */
static long long gtx_date_next;   /* the host's, set before a run or a resume */
static long long gtx_date_cur;    /* the date this run's registers were set from (in its snapshots) */
void gtx_set_date(double epoch) { gtx_date_next = (long long)epoch; }
static void gtx_date_regs(long long e, integer *t, integer *d, integer *m, integer *y) {
  time_t tt = (time_t)e;
  struct tm *g = gmtime(&tt);
  *t = g->tm_hour * 60 + g->tm_min; *d = g->tm_mday; *m = g->tm_mon + 1; *y = g->tm_year + 1900;
}
extern void __real_get_date_and_time(integer *minutes, integer *day, integer *month, integer *year);
void __wrap_get_date_and_time(integer *minutes, integer *day, integer *month, integer *year) {
  const char *s = getenv("SOURCE_DATE_EPOCH"), *f = getenv("FORCE_SOURCE_DATE");
  long long e = gtx_date_next ? gtx_date_next : (s && f && f[0] == '1' ? atoll(s) : 0);
  gtx_date_cur = e;
  if (e > 0) gtx_date_regs(e, minutes, day, month, year);
  else __real_get_date_and_time(minutes, day, month, year);
}
/* (eqtb's \time, \day, \month, \year: as fixdateandtime in engine/c/pdftex0.c sets them) */
#define GTX_EQTB_TIME 29297
static void gtx_date_resume(void) {
  if (!gtx_date_next || !gtx_date_cur || gtx_date_next == gtx_date_cur) return;
  integer t, d, m, y;
  gtx_date_regs(gtx_date_cur, &t, &d, &m, &y);
  memoryword *q = &zeqtb[GTX_EQTB_TIME];
  if (q[0].cint == t && q[1].cint == d && q[2].cint == m && q[3].cint == y) {
    gtx_date_regs(gtx_date_next, &t, &d, &m, &y);
    q[0].cint = t; q[1].cint = d; q[2].cint = m; q[3].cint = y;
  }
  gtx_date_cur = gtx_date_next;
}

/* Go on from the main loop: after a restored snapshot (seek: the inputs read on from their positions
 * at it, in their current text) or after a pause (memory as it was). As main_body after main_control. */
extern int gtx_resuming;
int gtx_resuming;
void gtx_resume(int seek) {
  if (seek) for (int i = 0; i < ntin; i++) if (tin[i].open) fseek(tin[i].f, tin[i].pos, SEEK_SET);
  if (seek) gtx_date_resume();
  last_yield = emscripten_get_now();
  if (!seek && paused_at > 0) last_ck += last_yield - paused_at;   /* (TeX goes on after a pause) */
  else if (seek) last_ck = last_yield;   /* (a restored state: TeX's time from here) */
  paused_at = 0;
  gtx_resuming = 1;
  gtx_bs_count = 1024;
  maincontrol();
  finalcleanup();
  closefilesandterminate();
  fflush(stdout);
  readyalready = 0;
  if (history != 0 && history != 1) uexit(1); else uexit(0);
}

/* where main_body's frame begins on the C stack: resumed runs start their frames there (above it:
 * main's, with argv) */
static uintptr_t sp_main;
extern void __real_mainbody(void);
static void known_forget(void);
/* (a run from the start: TeX sets up and loads the format, writing its arrays untracked) */
void __wrap_mainbody(void) { sp_main = emscripten_stack_get_current(); known_forget(); __real_mainbody(); }
uintptr_t gtx_sp_main(void) { return sp_main; }

void gtx_before_shipout(halfword p) {
  (void)p;
  gtx_dl_begin_page();
}

void gtx_after_shipout(void) {
  gtx_dl_end_page(pages + 1);
  pages++;
  gtx_js_page(pages);
  ck_due = 1; gtx_bs_count = 0;   /* (at the main loop's next turn) */
}

/* (the server build's object-stream hooks: nothing to do here) */
void gtx_os_begin(void) {}
void gtx_os_end(void) {}

/* For the host's snapshots: a 64-bit hash of each `chunk`-byte block of linear memory [0, n), so
 * only changed blocks are copied (one pass at memory speed instead of a byte compare in JS).
 *
 * Most of the memory is not read (TeX's arrays are sized for the largest documents):
 * - Memory whose content does not matter gets hash 0 (a real hash is never 0): what TeX has not
 *   used in this run up to now -- mem between lo_mem_max and hi_mem_min (and past mem_end),
 *   font_info past fmem_ptr: those high-water marks only grow, and TeX writes such memory before
 *   it reads it --; at the main loop, the string pool past pool_ptr and str_start past str_ptr
 *   (strings being built are below them); the C stack below main_body's frame (a run goes on from
 *   a checkpoint in a new main_control there); this function's output and the gtx_reads buffer.
 *   A restore then leaves such a block as it is when memory has hash 0 there too, and else writes
 *   whatever block the snapshot keeps for hash 0: either is fine.
 * - Memory that is as it was set up and stays so has the hash of its content, computed once per
 *   call: the eqtb and hash entries of the control sequences not made yet (hash_extra: all alike
 *   until id_lookup takes the next one, at hash_high).
 * - Memory TeX has not written since the hashes were last known (gtx_known_snap/_restored: right
 *   after a snapshot's hashing, or after a restore -- then memory is the restored state, of known
 *   hashes) is not read again: its known hash is taken. That is, below the marks of TeX's
 *   append-only arrays as they were then (see known_ranges): font_info below fmem_ptr (appended to
 *   at fmem_ptr; written in place only where pdftex0.c's GTX_CK_FI notes it), str_start up to str_ptr
 *   and str_pool below str_start[str_ptr] (strings are made at str_ptr: the lowest string made since
 *   is noted, GTX_CK_STR), the arrays indexed by font number above font_ptr (written only for a font
 *   being made, GTX_CK_FONT). The reuse holds until the next hashing (any gtx_chunk_hashes or
 *   gtx_chunk_diff call ends it: the host may write memory after it; the host's gtx_known_* call
 *   renews it) or a run from the start. Built with -DGTX_KCHECK, such chunks are hashed as well and
 *   every difference is reported ("KCHECK ..." on stderr). */
static uint64_t chunk_hash[1 << 18] __attribute__((aligned(4096)));   /* (whole chunks: its own hashing changes it) */
/* gtx_chunk_diff's reference hashes (written by the host) and its output (both hash 0) */
static uint64_t diff_ref[1 << 18] __attribute__((aligned(4096)));
static uint32_t diff_out[(1 << 18) + 2] __attribute__((aligned(4096)));
static char hints_buf[1 << 16];   /* (gtx_set_hints: written by the host; hash 0) */
#define NRANGE 128
/* kind: 0 hash 0, 1 the same content (one hash), 2 not written since the hashes were known */
static struct { uintptr_t lo, hi; int kind; } range[NRANGE];
static int nrange;
static void add_range(const void *lo, const void *hi, int kind) {
  if (nrange < NRANGE && (uintptr_t)hi > (uintptr_t)lo) {
    range[nrange].lo = (uintptr_t)lo; range[nrange].hi = (uintptr_t)hi; range[nrange].kind = kind; nrange++;
  }
}
/* The hashes of memory when they were last known are chunk_hash's own (the last hashing's, or a
 * restored state's, copied there), and TeX's marks then (pdftex0.c's gtx_ck_track: what TeX has
 * written below them since). (gtx_chunk_hashes reads a chunk's known hash where it writes its new
 * one.) */
static union {
  struct { uint32_t valid, n, chunk; uintptr_t fontinfo, strpool, strstart, fontcheck, fm[6]; integer fmemptr, strptr, fontptr; } m;
  char page[4096];
} known __attribute__((aligned(4096)));
extern integer gtx_ck_track[];
extern void gtx_fm_lz_mem(uintptr_t r[6]);   /* (build-wasm.sh's lazy font map: its index's arrays) */
static void known_forget(void) { known.m.valid = 0; }
static void known_set(const uint64_t *h, uint32_t n) {
  if (n > (1u << 18)) n = 1u << 18;
  if (h != chunk_hash) memcpy(chunk_hash, h, (size_t)n * 8);
  known.m.n = n;
  known.m.fontinfo = (uintptr_t)fontinfo; known.m.strpool = (uintptr_t)strpool;
  known.m.strstart = (uintptr_t)strstart; known.m.fontcheck = (uintptr_t)fontcheck;
  known.m.fmemptr = fmemptr; known.m.strptr = strptr; known.m.fontptr = fontptr;
  gtx_fm_lz_mem(known.m.fm);
  gtx_ck_track[0] = 0x7fffffff; gtx_ck_track[1] = 0x7fffffff; gtx_ck_track[2] = -1; gtx_ck_track[3] = 0x7fffffff;
  known.m.valid = zmem && fontinfo && strpool && strstart && fontcheck;
}
/* the host: memory is now as hashed by the last gtx_chunk_hashes/gtx_chunk_diff(mode 1) call, n
 * chunks (a snapshot) */
void gtx_known_snap(uint32_t n) { known_set(chunk_hash, n); }
/* the host: memory is now the state of the n hashes it wrote to gtx_diff_ref (a restore: every
 * chunk of a hash other than 0 written or found equal) */
void gtx_known_restored(uint32_t n) { known_set(diff_ref, n); }
/* the ranges whose memory TeX has not written since the known hashes (all of it as it was then):
 * whole chunks in them take their known hashes */
static void known_ranges(void) {
  if (!known.m.valid || (uintptr_t)fontinfo != known.m.fontinfo || (uintptr_t)strpool != known.m.strpool ||
      (uintptr_t)strstart != known.m.strstart || (uintptr_t)fontcheck != known.m.fontcheck) return;
  /* font_info: below fmem_ptr then, and below what was written in place since (fmem_ptr only grows) */
  integer fi = known.m.fmemptr < gtx_ck_track[0] ? known.m.fmemptr : gtx_ck_track[0];
  if (fi > 0) add_range(fontinfo, &fontinfo[fi], 2);
  /* strings: str_ptr's lowest since was str_ptr then or now, or a string made since */
  integer s = known.m.strptr;
  if (strptr < s) s = strptr;
  if (gtx_ck_track[1] < s) s = gtx_ck_track[1];
  if (s >= 0) {
    add_range(strstart, &strstart[s + 1], 2);
    add_range(strpool, &strpool[strstart[s]], 2);
  }
  /* the arrays indexed by font number, above every font made or being made since */
  integer f = known.m.fontptr;
  if (fontptr > f) f = fontptr;
  if (gtx_ck_track[2] > f) f = gtx_ck_track[2];
  if (f + 1 < fontmax) {
#define KF(a) add_range(&(a)[f + 1], &(a)[fontmax], 2)
    KF(fontcheck); KF(fontsize); KF(fontdsize); KF(fontparams); KF(fontname); KF(fontarea); KF(fontbc);
    KF(fontec); KF(fontglue); KF(hyphenchar); KF(skewchar); KF(bcharlabel); KF(fontbchar);
    KF(fontfalsebchar); KF(charbase); KF(widthbase); KF(heightbase); KF(depthbase); KF(italicbase);
    KF(ligkernbase); KF(kernbase); KF(extenbase); KF(parambase); KF(pdfcharused); KF(pdffontsize);
    KF(pdffontnum); KF(pdffontmap); KF(pdffonttype); KF(pdffontattr); KF(pdffontblink); KF(pdffontelink);
    KF(pdffonthasspacechar); KF(pdffontstretch); KF(pdffontshrink); KF(pdffontstep); KF(pdffontexpandratio);
    KF(pdffontautoexpand); KF(pdffontlpbase); KF(pdffontrpbase); KF(pdffontefbase); KF(pdffontknbsbase);
    KF(pdffontstbsbase); KF(pdffontshbsbase); KF(pdffontknbcbase); KF(pdffontknacbase); KF(vfpacketbase);
    KF(vfdefaultfont); KF(vflocalfontnum); KF(pdffontnobuiltintounicode);
    /* (not vf_e_fnts, vf_i_fnts: indexed by the count of virtual fonts' local fonts) */
#undef KF
  }
  /* the font map's index (the same arrays, in use then and now): its lines below the lowest one
   * parsed since; the hash table and the names (written only as the index is made) */
  uintptr_t fm[6];
  gtx_fm_lz_mem(fm);
  if (fm[0] && memcmp(fm, known.m.fm, sizeof fm) == 0) {
    uintptr_t lines = fm[1];   /* (16 bytes a line: struct fm_lazy_line) */
    if (gtx_ck_track[3] < 0x7fffffff && fm[0] + (uintptr_t)gtx_ck_track[3] * 16 < lines) lines = fm[0] + (uintptr_t)gtx_ck_track[3] * 16;
    add_range((void *)fm[0], (void *)lines, 2);
    add_range((void *)fm[2], (void *)fm[3], 2);
    add_range((void *)fm[4], (void *)fm[5], 2);
  }
}
#include "gtxhash.h"
#ifdef __wasm_simd128__
/* a whole chunk of zeros? (the first nonzero 64 bytes end it: most chunks at once) */
static inline int zero_4096(const uint64_t *p) {
  const v128_t *v = (const v128_t *)p;
  for (int i = 0; i < 256; i += 4)
    if (wasm_v128_any_true(wasm_v128_or(wasm_v128_or(v[i], v[i + 1]), wasm_v128_or(v[i + 2], v[i + 3])))) return 0;
  return 1;
}
#else
static inline int zero_4096(const uint64_t *p) {
  for (int i = 0; i < 512; i += 8)
    if (p[i] | p[i + 1] | p[i + 2] | p[i + 3] | p[i + 4] | p[i + 5] | p[i + 6] | p[i + 7]) return 0;
  return 1;
}
#endif
static uint64_t zero_hash;   /* (XXH3 of 4096 zero bytes, once) */
/* (the last gtx_chunk_hashes: whole chunks read and hashed, of them all zeros, chunks of known hash;
 * for benchmarks: gtx_hash_counts) */
static uint32_t hash_counts[3];
const uint32_t *gtx_hash_counts(void) { return hash_counts; }
static uint64_t hash_block(const uint64_t *p, uint32_t k) {
  if (k == 512) {   /* (a whole 4 KB chunk: XXH3; zeros -- a fifth of memory hashed -- read only once) */
    hash_counts[0]++;
    if (zero_4096(p)) { hash_counts[1]++; if (!zero_hash) { zero_hash = x3_4096(p); if (!zero_hash) zero_hash = 1; } return zero_hash; }
    uint64_t h = x3_4096(p); return h ? h : 1;
  }
  /* four lanes of multiply-xorshift (every bit of a word reaches every bit of the state; four
   * independent chains: the multiplies overlap). Not by position: equal blocks share storage. */
  uint64_t a = 0x9E3779B97F4A7C15ull, b = 0xC2B2AE3D27D4EB4Full, c = 0x165667B19E3779F9ull, d = 0xD6E8FEB86659FD93ull;
  uint32_t i = 0;
  for (; i + 3 < k; i += 4) {
    a = (a ^ p[i]) * 0x9E3779B97F4A7C15ull; a ^= a >> 29;
    b = (b ^ p[i + 1]) * 0xBF58476D1CE4E5B9ull; b ^= b >> 31;
    c = (c ^ p[i + 2]) * 0x94D049BB133111EBull; c ^= c >> 30;
    d = (d ^ p[i + 3]) * 0xD6E8FEB86659FD93ull; d ^= d >> 32;
  }
  for (; i < k; i++) { a = (a ^ p[i]) * 0x9E3779B97F4A7C15ull; a ^= a >> 29; }
  a ^= b * 0x94D049BB133111EBull; a ^= a >> 32;
  a ^= c * 0xBF58476D1CE4E5B9ull; a ^= a >> 29;
  a ^= d * 0x9E3779B97F4A7C15ull; a ^= a >> 32;
  return a ? a : 1;
}
#ifdef GTX_KCHECK
static uint32_t kcheck_used;
#endif
const uint64_t *gtx_chunk_hashes(uint32_t chunk, uint32_t n) {
  uint32_t nc = (n + chunk - 1) / chunk, w = chunk / 8;
  if (nc > (1u << 18)) nc = 1u << 18;
  nrange = 0;
  hash_counts[0] = hash_counts[1] = hash_counts[2] = 0;
  if (zmem) {
    add_range(&zmem[lomemmax + 1], &zmem[himemmin], 0);
    if (memend < memmax) add_range(&zmem[memend + 1], &zmem[memmax + 1], 0);
  }
  if (fontinfo) add_range(&fontinfo[fmemptr], &fontinfo[fontmemsize], 0);
  if (strpool) add_range(&strpool[poolptr], &strpool[poolsize], 0);
  if (strstart) add_range(&strstart[strptr + 2], &strstart[maxstrings], 0);
  if (savestack && saveptr + 1 < savesize) add_range(&savestack[saveptr + 1], &savestack[savesize], 0);
  if (inputstack && inputptr + 1 < stacksize) add_range(&inputstack[inputptr + 1], &inputstack[stacksize], 0);
  if (paramstack && paramptr + 1 < paramsize) add_range(&paramstack[paramptr + 1], &paramstack[paramsize], 0);
  if (nest && nestptr + 2 < nestsize) add_range(&nest[nestptr + 2], &nest[nestsize], 0);
  if (pdfmem && pdfmemptr + 1 < pdfmemsize) add_range(&pdfmem[pdfmemptr + 1], &pdfmem[pdfmemsize], 0);
  if (objtab && objptr + 2 < objtabsize) add_range(&objtab[objptr + 2], &objtab[objtabsize], 0);
  if (sp_main) add_range((void *)emscripten_stack_get_end(), (void *)sp_main, 0);
  add_range(chunk_hash, chunk_hash + (1 << 18), 0);
  add_range(diff_ref, diff_ref + (1 << 18), 0);
  add_range(hints_buf, hints_buf + sizeof hints_buf, 0);
  add_range(diff_out, diff_out + (1 << 18) + 2, 0);
  add_range(reads_buf, reads_buf + READS_MAX, 0);
  add_range(&fc, &fc + 1, 0);
  add_range(&fd, &fd + 1, 0);
  add_range(&dlc, &dlc + 1, 0);
  if (zeqtb && hashextra > 0) {   /* (eqtb_size + 1 + hash_high: the next control sequence's) */
    halfword first = eqtbtop - hashextra + 1 + hashhigh;
    add_range(&zeqtb[first], &zeqtb[eqtbtop + 1], 1);
    if (hash && hashtop == eqtbtop) add_range(&hash[first], &hash[hashtop + 1], 1);
  }
  add_range(&known, &known + 1, 0);
  add_range(gtx_ck_track, gtx_ck_track + 1024, 0);
  if (chunk == known.m.chunk) known_ranges();
  /* insertion-sort ranges by lo for single-pass cursor lookup */
  for (int i = 1; i < nrange; i++) {
    typeof(range[0]) tmp = range[i];
    int j = i - 1;
    while (j >= 0 && range[j].lo > tmp.lo) { range[j + 1] = range[j]; j--; }
    range[j + 1] = tmp;
  }
  int ri = 0;
  for (uint32_t c = 0; c < nc; c++) {
    uintptr_t lo = (uintptr_t)c * chunk, hi = lo + chunk;
    while (ri < nrange && range[ri].hi < hi) ri++;
    if (ri < nrange && lo >= range[ri].lo && hi <= range[ri].hi) {
      /* the run of blocks in this range: hash 0, or all as the first (the same content), or known */
      uint32_t last = (uint32_t)(range[ri].hi / chunk) - 1;
      if (last >= nc) last = nc - 1;
      if (range[ri].kind != 2) {
        uint64_t h = range[ri].kind ? hash_block((const uint64_t *)lo, w) : 0;
        for (; c < last; c++) chunk_hash[c] = h;
        chunk_hash[c] = h;
        continue;
      }
      if (hi <= n && c < known.m.n && chunk_hash[c]) {   /* (its known hash; else hashed) */
        uint64_t h = chunk_hash[c];
#ifdef GTX_KCHECK
        uint64_t r = hash_block((const uint64_t *)lo, w);
        if (r != h) { fprintf(stderr, "KCHECK chunk %u (%p) known %llx now %llx\n", c, (void *)lo, (unsigned long long)h, (unsigned long long)r); h = r; }
        kcheck_used++;
#endif
        chunk_hash[c] = h;
        hash_counts[2]++;
        continue;
      }
    }
    uint32_t k = (c + 1) * chunk <= n ? w : (n - c * chunk) / 8;
    /* (address 0 is not readable to the compiler: block 0 from word 1) */
    chunk_hash[c] = c == 0 ? hash_block((const uint64_t *)(uintptr_t)8, k ? k - 1 : 0) : hash_block((const uint64_t *)lo, k);
  }
  known.m.chunk = chunk;
  known_forget();   /* (the host may write memory now: until it says what memory is, nothing is known) */
#ifdef GTX_KCHECK
  fprintf(stderr, "KCHECK used %u\n", kcheck_used); kcheck_used = 0;
#endif
  return chunk_hash;
}

/* The chunks that differ from a checkpoint (or from the last snapshot), without a host-side loop
 * over every chunk's hash: the host writes the reference hashes (nref of them) to gtx_diff_ref().
 * mode 1: memory is hashed now (as gtx_chunk_hashes) and compared with them; mode 0: the hashes of
 * gtx_diff_ref are compared with the n chunk hashes the host wrote after them (at diff_ref + nref:
 * no hashing; nref + n <= 1 << 18). Result: [count, address of the hashes compared with the
 * reference, index...]: the indices i < max(nc, nref) (nc = the chunks of n bytes in mode 1, n
 * in mode 0) whose hash differs from the reference's, or that only one side has. */
uint64_t *gtx_diff_ref(void) { return diff_ref; }
const uint32_t *gtx_chunk_diff(uint32_t chunk, uint32_t n, uint32_t nref, int mode) {
  const uint64_t *h;
  uint32_t nc;
  if (mode) { h = gtx_chunk_hashes(chunk, n); nc = (n + chunk - 1) / chunk; if (nc > (1u << 18)) nc = 1u << 18; }
  else { h = diff_ref + nref; nc = n; known.m.chunk = chunk; known_forget(); }   /* (as gtx_chunk_hashes) */
  uint32_t m = nref < nc ? nref : nc, top = nref > nc ? nref : nc;
  uint32_t k = 0, *o = diff_out + 2;
  uint32_t i = 0;
  for (; i < m; i++) if (h[i] != diff_ref[i]) o[k++] = i;
  for (; i < top; i++) o[k++] = i;   /* (only one side has a hash) */
  diff_out[0] = k; diff_out[1] = (uint32_t)(uintptr_t)h;
  return diff_out;
}

/* The top of the heap: snapshots need memory only up to here (the rest is not in use). */
#include <unistd.h>
uint32_t gtx_heap_top(void) { return (uint32_t)(uintptr_t)sbrk(0); }

/* All the hints again, as GTX_HINTS gives them ("<path> <offset> <offset> ..."), from the host
 * (written to gtx_hints_buf()): after a checkpoint made elsewhere is restored -- a preamble's, computed
 * by the server with only its own hints (jit/precheck.mjs) --, the checkpoints a cold run here would
 * have. Hints at or before where TeX has read that file are passed. */
char *gtx_hints_buf(void) { return hints_buf; }
void gtx_set_hints(void) {
  const char *h = hints_buf;
  ihint = nhints = 0;
  while (*h == ' ') h++;
  int k = 0; while (h[k] && h[k] != ' ') k++;
  free(hint_path);
  hint_path = strndup(h, k);
  char *end;
  for (h += k; nhints < MAXHINTS; h = end) {
    long o = strtol(h, &end, 10); if (end == h) break;
    hforce[nhints] = o < 0; hints[nhints++] = o < 0 ? -o : o;
  }
  FILE *hf = hint_file();
  long pos = hf ? ftell(hf) : 0;
  while (ihint < nhints && hints[ihint] <= pos) ihint++;
  hint_single = 0;
  gtx_hint_armed = ihint < nhints;
}

/* A hint set by the host for the run it resumes: a checkpoint before the line at `off` of the
 * input named in gtx_hint_buf() (the start of the paragraph being edited: the next keystroke there
 * resumes from it). (A static buffer: no allocation in TeX's heap.) */
static char hint_buf[1024];
char *gtx_hint_buf(void) { return hint_buf; }
void gtx_set_hint(long off) {
  free(hint_path);
  hint_path = strdup(hint_buf);
  hints[0] = off; hforce[0] = 0; nhints = 1; ihint = 0;
  gtx_hint_armed = 1; hint_single = 1;
}

/* The format file's items from big-endian, as web2c's do_undump (texmfmp.c) but with the compiler's
 * byte swaps (vectorized) instead of a byte-by-byte swap loop: ~50 ms of the start in wasm. */
void __wrap_do_undump(char *p, int item_size, int nitems, gzFile in_file) {
  if (gzread(in_file, p, item_size * nitems) != item_size * nitems)
    FATAL3("Could not undump %d %d-byte item(s) from %s", nitems, item_size, nameoffile + 1);
  switch (item_size) {
  case 8: { uint64_t *q = (uint64_t *)(void *)p; for (int i = 0; i < nitems; i++) { uint64_t v; memcpy(&v, q + i, 8); v = __builtin_bswap64(v); memcpy(q + i, &v, 8); } break; }
  case 4: { uint32_t *q = (uint32_t *)(void *)p; for (int i = 0; i < nitems; i++) { uint32_t v; memcpy(&v, q + i, 4); v = __builtin_bswap32(v); memcpy(q + i, &v, 4); } break; }
  case 2: { uint16_t *q = (uint16_t *)(void *)p; for (int i = 0; i < nitems; i++) { uint16_t v; memcpy(&v, q + i, 2); v = __builtin_bswap16(v); memcpy(q + i, &v, 2); } break; }
  case 1: break;
  default: FATAL1("Can't swap a %d-byte item for (un)dumping", item_size);
  }
}

/* The PDF goes nowhere here (the pages are display lists; figures come as images): pdfTeX need not
 * copy each figure into it when its page ships (a large PDF figure: ~300 ms for its page). Its
 * size and placement are still read and recorded. */
void __wrap_writeimage(integer img) { (void)img; }

/* Nor the fonts (read and subset from the .pfb files at the end of every run: they are drawn from
 * outlines the browser has already). */
void __wrap_writefontstuff(void) {}

/* ---- The lines of the edited paragraph as soon as TeX has broken them ----
 * A page is only shipped when it is complete (the rest of the column, the other column, the output
 * routine): ~350 ms of TeX for a two-column page. The edited paragraph's own lines are final long
 * before (unless the page break moves them), so they are sent at once: for an edit at byte para_off
 * of the input named in gtx_hint_buf() (gtx_set_para, per run), at the end of post_line_break of
 * the first paragraph TeX breaks once it has read past the edit, the lines it appended to the
 * vertical list go to the host (gtx_js_para), as text:
 *   n <depth>                      (a paragraph inside a box: see gtx_para_nested)
 *   F ...                          the fonts used (as on a page, gtxdl.c)
 *   l <dv> <width> <ht> <dp>       a line: its baseline below the first line's, its box's width, height
 *                                  and depth
 *   t <font> <char> <h> <dv> [<o>[:<l>]]  a character: h from the line box's left edge, dv below its
 *                                  baseline; where it comes from in the input (engine/c/gtxsrcpos.h):
 *                                  bytes o..o+l of the file of the last s line
 *   s <fid> <name>                 (before such a character) the file the next characters come from
 *   r <h> <dv> <w> <ht>            a rule: its lower left corner, width and height (also leaders of a
 *                                  rule: that rule over the glue's set width, as pdf_hlist_out draws it)
 *   x                              (last) material not followed here (leaders of a box, an image)
 * An hbox appended to a vertical list or an alignment's rows (one-line captions, title lines,
 * tables: no line breaking, see gtx_hbox_done) come as "h" (first), then as above; rules between the
 * rows (\hline) as
 *   R <h> <dv> <w> <ht>            a rule on the vertical list: lower left corner (dv below the first
 *                                  row's baseline), width (a running width: the rows' widest) and height
 * and a display's (after its rows, before "a"), and a paragraph's before its first line:
 *   g <param> <dv> <w>             a skip of TeX's parameter glue on its list (3 \abovedisplayskip,
 *                                  5 \abovedisplayshortskip, 4/6 below; 1 \baselineskip, 0 \lineskip:
 *                                  the interline glue): its top and natural width
 *   z <top> <bottom>               the rows' extent: the first row's top, the last row's bottom
 * The positions are computed as pdf_hlist_out computes them (glue set the same way): TeX's own. */
extern void gtx_js_para(const char *s, int n);
extern int gtx_dl_font_line(int f, char *out, int cap);
static char *para_path;
static long para_off = -1;
static halfword para_pre = -268435455L;
static char *pb, *pout;
static int pn, pcap, poutcap, pbad;
static int pfont[256], npfont;

/* Paragraphs inside boxes (captions, minipages, \parbox, p-columns: nest_ptr > 0) are also sent once
 * the host asks for them (gtx_para_nested(1)): with a first line "n <nest depth>", and the hook stays
 * armed for the paragraph of the main vertical list that follows. Packages also break paragraphs in
 * boxes to measure them (at other widths, before the final one), so the host takes such lines only
 * where they fit the paragraph on its page. At most PARA_NESTED_MAX of them per edit. */
#define PARA_NESTED_MAX 6
static int para_nested, para_nsent;
static halfword disp_pre = -268435455L;   /* (gtx_disp_begin: the vertical list's tail when a display began) */
static int disp_nsent;
static int hbox_nsent, align_nsent, cell_nsent;
#define PARA_CELL_MAX 3
void gtx_para_nested(int on) { para_nested = on; }

/* An edit TeX read into a macro and typesets later (an abstract stored by \abstract{...} or a class's
 * abstract environment and set by \maketitle; \title, \author, \thanks): the first outer paragraph
 * TeX breaks once past the edit is another one (the title). So an outer paragraph that began on a
 * line after the edit's line (new_graf: gtx_graf_begin notes where the edited file is then, the end
 * of the line TeX is reading), when nothing has been sent for the edit yet and its lines do not have
 * the edit's letters (para_has_edit), is sent and the hook stays armed, for at most PARA_LATE_MAX such
 * outer paragraphs (and the boxes and nested paragraphs among them, under their own caps). An outer
 * paragraph that began on the edit's line or before (the edited paragraph), one after a message for
 * the edit (a caption's, a table's, a display's), or one with the edit's letters disarms as always:
 * LaTeX's \item, theorem heads and run-in headings put a label read on a line before -- a theorem's
 * [name], a \paragraph's title -- at the start of the paragraph that follows: that paragraph is the
 * edited one; so does an edit in the braces or brackets of a command whose text TeX never typesets
 * (PARA_UNSET: \label, \cite, \usepackage, ...). (Other edits TeX never typesets, and edits elsewhere
 * in the preamble, count as typeset later: up to PARA_LATE_MAX paragraphs after them come.) */
#define PARA_LATE_MAX 8
static long para_graf_e = -1;   /* (the edited file's position when the outer paragraph began; -1: unknown) */
static long para_eol = -2;      /* (the end of the edit's line, after its line end; -2: not looked up yet) */
static int para_late;           /* (outer paragraphs sent that began after the edit's line) */
static uint64_t para_needle;    /* (the edit's letters, 8 bits each, see para_needle_find) */
static int para_nlen = -1;      /* (how many; -1: not looked up yet) */

void gtx_set_para(long off) {
  free(para_path);
  para_path = strdup(hint_buf);
  para_off = off;
  para_nsent = 0; disp_nsent = 0; hbox_nsent = 0; align_nsent = 0; cell_nsent = 0;
  para_graf_e = -1; para_eol = -2; para_late = 0; para_nlen = -1;
}
/* (post_line_break begins: where the vertical list ends before the paragraph's lines; gtxdl.c) */
void gtx_par_hook(void) { para_pre = curlist.tailfield; }

static inline void pensure(int k) {
  if (__builtin_expect(pn + k + 1 > pcap, 0)) { pcap = (pn + k) * 2 + 8192; pb = realloc(pb, pcap); }
}
static const char PDIGITS2[200] =
  "0001020304050607080910111213141516171819"
  "2021222324252627282930313233343536373839"
  "4041424344454647484950515253545556575859"
  "6061626364656667686970717273747576777879"
  "8081828384858687888990919293949596979899";
static inline char *pfmt_int(char *p, int v) {
  unsigned int u;
  if (__builtin_expect(v < 0, 0)) { *p++ = '-'; u = (unsigned int)(-(v + 1)) + 1u; }
  else u = (unsigned int)v;
  if (u < 100u) {
    if (u < 10u) { *p++ = (char)('0' + u); return p; }
    memcpy(p, PDIGITS2 + u * 2u, 2);
    return p + 2;
  }
  char tmp[12];
  int k = 0;
  while (u >= 100u) {
    unsigned int r = (u % 100u) * 2u;
    u /= 100u;
    tmp[k++] = PDIGITS2[r + 1u];
    tmp[k++] = PDIGITS2[r];
  }
  if (u >= 10u) { memcpy(p, PDIGITS2 + u * 2u, 2); p += 2; }
  else *p++ = (char)('0' + u);
  while (k--) *p++ = tmp[k];
  return p;
}
static void puse(int f) {
  for (int i = 0; i < npfont; i++) if (pfont[i] == f) return;
  if (npfont < 256) pfont[npfont++] = f; else pbad = 1;
}
#define P_LINK(p) zmem[p].hh.v.RH
#define P_INFO(p) zmem[p].hh.v.LH
#define P_TYPE(p) zmem[p].hh.b0
#define P_SUB(p) zmem[p].hh.b1
#define P_WD(p) zmem[(p) + 1].cint
#define P_DP(p) zmem[(p) + 2].cint
#define P_HT(p) zmem[(p) + 3].cint
#define P_SHIFT(p) zmem[(p) + 4].cint
#define P_LIST(p) zmem[(p) + 5].hh.v.RH
#define P_NULL (-268435455L)
#define P_RUNNING (-1073741824L)

static int pchars;   /* (the characters of the message being made) */
/* source positions (pdftex0.c, gtxsrcpos.h): of a character node, of a ligature node's characters */
extern uint64_t gtx_sp_pos_of(halfword p), gtx_sp_lig_pos_of(halfword p);
extern strnumber gtx_sp_file(int fid);
static int psfid;   /* (the file of the last "s" line of the message) */
static void para_char(int f, int c, scaled h, scaled dv, scaled *adv, uint64_t pos) {
  *adv = 0;
  if (!(fontbc[f] <= c && c <= fontec[f] && fontinfo[charbase[f] + c].qqqq.b0 > 0)) return;
  puse(f);
  pchars++;
  int fid = (int)((pos >> 32) & 0xFFF);
  strnumber fs = fid ? gtx_sp_file(fid) : 0;
  pensure(96 + (fs && fid != psfid ? strstart[fs + 1] - strstart[fs] : 0));
  char *p = pb + pn;
  if (fs && fid != psfid) {
    int j0 = strstart[fs], j1 = strstart[fs + 1];
    if (j1 - j0 > 2 && strpool[j0] == '.' && strpool[j0 + 1] == '/') j0 += 2;
    *p++ = 's'; *p++ = ' '; p = pfmt_int(p, fid); *p++ = ' ';
    memcpy(p, strpool + j0, j1 - j0); p += j1 - j0;
    *p++ = '\n';
    psfid = fid;
  }
  *p++ = 't';
  *p++ = ' '; p = pfmt_int(p, f);
  *p++ = ' '; p = pfmt_int(p, c);
  *p++ = ' '; p = pfmt_int(p, (int)h);
  *p++ = ' '; p = pfmt_int(p, (int)dv);
  if (fs) {
    *p++ = ' '; p = pfmt_int(p, (int)(uint32_t)pos);
    int len = (int)(pos >> 44);
    if (len > 0) { *p++ = ':'; p = pfmt_int(p, len); }
  }
  *p++ = '\n';
  pn = (int)(p - pb);
  *adv = fontinfo[widthbase[f] + fontinfo[charbase[f] + c].qqqq.b0].cint;
}

static void para_hlist(halfword box, scaled h, scaled dv);
static inline void para_rule(scaled h, scaled bottom, scaled wd, scaled ht) {
  pensure(64);
  char *q = pb + pn;
  *q++ = 'r';
  *q++ = ' '; q = pfmt_int(q, (int)h);
  *q++ = ' '; q = pfmt_int(q, (int)bottom);
  *q++ = ' '; q = pfmt_int(q, (int)wd);
  *q++ = ' '; q = pfmt_int(q, (int)ht);
  *q++ = '\n';
  pn = (int)(q - pb);
}
/* a vlist box's contents, its top at dv (below the line's baseline) and left edge at h: as
 * pdf_vlist_out (a fraction's numerator and denominator, a \parbox in a line) */
static void para_vlist(halfword box, scaled h, scaled v) {
  int gorder = zmem[box + 5].hh.b1, gsign = zmem[box + 5].hh.b0;
  scaled curg = 0;
  real curglue = 0.0, gluetemp;
  for (halfword p = P_LIST(box); p != P_NULL; p = P_LINK(p)) {
    if (p >= himemmin) { pbad = 1; continue; }   /* (characters in a vlist: TeX's confusion) */
    switch (P_TYPE(p)) {
    case 0:   /* hbox: its baseline height(p) down, shifted right */
      v += P_HT(p);
      if (P_LIST(p) != P_NULL) para_hlist(p, h + P_SHIFT(p), v);
      v += P_DP(p);
      break;
    case 1:
      if (P_LIST(p) != P_NULL) para_vlist(p, h + P_SHIFT(p), v);
      v += P_HT(p) + P_DP(p);
      break;
    case 2: {   /* rule: the box's width if running */
      scaled ht = P_HT(p) + P_DP(p), wd = P_WD(p);
      if (wd == P_RUNNING) wd = P_WD(box);
      v += ht;
      if (ht > 0 && wd > 0) para_rule(h, v, wd, ht);
      break;
    }
    case 8:
      if (P_SUB(p) == 12 || P_SUB(p) == 14) pbad = 1;
      break;
    case 10: {   /* glue, set as pdf_vlist_out does */
      halfword g = P_INFO(p + 1);
      scaled ruleht = zmem[g + 1].cint - curg;
      if (gsign != 0) {
        if (gsign == 1) {
          if (zmem[g].hh.b0 == gorder) {
            curglue = curglue + zmem[g + 2].cint;
            gluetemp = zmem[box + 6].gr * curglue;
            if (gluetemp > 1000000000.0) gluetemp = 1000000000.0; else if (gluetemp < -1000000000.0) gluetemp = -1000000000.0;
            curg = round(gluetemp);
          }
        } else if (zmem[g].hh.b1 == gorder) {
          curglue = curglue - zmem[g + 3].cint;
          gluetemp = zmem[box + 6].gr * curglue;
          if (gluetemp > 1000000000.0) gluetemp = 1000000000.0; else if (gluetemp < -1000000000.0) gluetemp = -1000000000.0;
          curg = round(gluetemp);
        }
      }
      ruleht = ruleht + curg;
      if (P_SUB(p) >= 100) {   /* leaders: of a rule, that rule as high as the glue (pdf_vlist_out); of a box, not followed */
        halfword lb = P_LINK(p + 1);
        if (lb > P_NULL && lb < himemmin && P_TYPE(lb) == 2) {
          scaled wd = P_WD(lb);
          if (wd == P_RUNNING) wd = P_WD(box);
          if (ruleht > 0 && wd > 0) para_rule(h, v + ruleht, wd, ruleht);
        } else pbad = 1;
      }
      v += ruleht;
      break;
    }
    case 11: v += P_WD(p); break;   /* kern */
    default: break;
    }
  }
}

/* an hlist box's contents from (h, dv): as pdf_hlist_out */
static void para_hlist(halfword box, scaled h, scaled dv) {
  int gorder = zmem[box + 5].hh.b1, gsign = zmem[box + 5].hh.b0;
  scaled curg = 0, a;
  real curglue = 0.0, gluetemp;
  for (halfword p = P_LIST(box); p != P_NULL; p = P_LINK(p)) {
    if (p >= himemmin) { para_char(P_TYPE(p), P_SUB(p), h, dv, &a, gtx_sp_pos_of(p)); h += a; continue; }
    switch (P_TYPE(p)) {
    case 0:   /* hbox: its baseline shifted */
      if (P_LIST(p) != P_NULL) para_hlist(p, h, dv + P_SHIFT(p));
      h += P_WD(p);
      break;
    case 1:   /* vbox in a line (a fraction, \parbox): its top height(p) above its baseline */
      if (P_LIST(p) != P_NULL) para_vlist(p, h, dv + P_SHIFT(p) - P_HT(p));
      h += P_WD(p);
      break;
    case 2: { /* rule */
      scaled ht = P_HT(p), dp = P_DP(p), wd = P_WD(p);
      if (ht == P_RUNNING) ht = P_HT(box);
      if (dp == P_RUNNING) dp = P_DP(box);
      if (ht + dp > 0 && wd > 0) para_rule(h, dv + dp, wd, ht + dp);
      h += wd;
      break;
    }
    case 6:   /* ligature: its character */
      para_char(P_TYPE(p + 1), P_SUB(p + 1), h, dv, &a, gtx_sp_lig_pos_of(p)); h += a;
      break;
    case 8:   /* whatsit: a form or image has width */
      if (P_SUB(p) == 12 || P_SUB(p) == 14) { pbad = 1; h += P_WD(p); }
      break;
    case 9: case 11: case 40:   /* math, kern, margin kern */
      h += P_WD(p);
      break;
    case 10: {   /* glue, set as pdf_hlist_out does */
      halfword g = P_INFO(p + 1);
      scaled rulewd = zmem[g + 1].cint - curg;
      if (gsign != 0) {
        if (gsign == 1) {
          if (zmem[g].hh.b0 == gorder) {
            curglue = curglue + zmem[g + 2].cint;
            gluetemp = zmem[box + 6].gr * curglue;
            if (gluetemp > 1000000000.0) gluetemp = 1000000000.0; else if (gluetemp < -1000000000.0) gluetemp = -1000000000.0;
            curg = round(gluetemp);
          }
        } else if (zmem[g].hh.b1 == gorder) {
          curglue = curglue - zmem[g + 3].cint;
          gluetemp = zmem[box + 6].gr * curglue;
          if (gluetemp > 1000000000.0) gluetemp = 1000000000.0; else if (gluetemp < -1000000000.0) gluetemp = -1000000000.0;
          curg = round(gluetemp);
        }
      }
      rulewd = rulewd + curg;
      if (P_SUB(p) >= 100) {   /* leaders: of a rule, that rule as wide as the glue (pdf_hlist_out goes */
        halfword lb = P_LINK(p + 1);   /* to its rule output then, whatever the kind of leaders); of a box, not followed */
        if (lb > P_NULL && lb < himemmin && P_TYPE(lb) == 2) {
          scaled ht = P_HT(lb), dp = P_DP(lb);
          if (ht == P_RUNNING) ht = P_HT(box);
          if (dp == P_RUNNING) dp = P_DP(box);
          if (ht + dp > 0 && rulewd > 0) para_rule(h, dv + dp, rulewd, ht + dp);
        } else pbad = 1;
      }
      h += rulewd;
      break;
    }
    default: break;   /* penalty, discretionary, mark, ...: nothing on the page */
    }
  }
}

static FILE *para_file(void) {
  if (!para_path) return NULL;
  for (int i = ntin - 1; i >= 0; i--) {
    if (!tin[i].open) continue;
    const char *n = tin[i].name, *hp = para_path;
    if (n[0] == '.' && n[1] == '/') n += 2;
    if (hp[0] == '.' && hp[1] == '/') hp += 2;
    if (strcmp(n, hp) == 0) return tin[i].f;
  }
  return NULL;
}

/* new_graf begins an outer paragraph (pdftex0.c): where the edited file is (TeX reads whole lines:
 * the end of the line being read) */
void gtx_graf_begin(void) {
  if (nestptr != 0 || para_off < 0) return;
  FILE *f = para_file();
  para_graf_e = f ? ftell(f) : -1;
}
/* the end of the edit's line in f (after its LF, CR or CR LF, as TeX's input_line takes them; LONG_MAX
 * when there is none): read once per run, from the edit on; f's position is kept */
static long para_eol_end(FILE *f) {
  if (para_eol == -2) {
    long e = ftell(f);
    para_eol = LONG_MAX;
    if (e < 0) return para_eol;   /* (TeX's place in f unknown: f is not moved) */
    if (fseek(f, para_off, SEEK_SET) == 0)
      for (long p = para_off;;) {
        int c = getc(f);
        if (c == EOF) break;
        p++;
        if (c == '\n') { para_eol = p; break; }
        if (c == '\r') { if (getc(f) == '\n') p++; para_eol = p; break; }
      }
    fseek(f, e, SEEK_SET);
  }
  return para_eol;
}
static inline int p_alpha(int c) { return (unsigned)((c | 32) - 'a') < 26u; }
/* (commands whose braces or brackets hold text TeX never typesets: an edit there is none of a later
 * paragraph's either. Compared without case; the wasm patch of next3 compares 8 letters and the length) */
static const char *const PARA_UNSET[] = {"label", "ref", "eqref", "pageref", "cref", "autoref", "nameref", "cite",
  "citep", "citet", "citealp", "citeauthor", "citeyear", "bibitem", "usepackage", "RequirePackage", "documentclass",
  "begin", "end", "input", "include", "includegraphics", "hypersetup", "newcommand", "renewcommand", NULL};
/* The edit's letters, as TeX would typeset them: on the edit's line, up to 4 before the edit and 4
 * from it on, not in control words or a comment, in lower case (para_needle, para_nlen of them; none
 * when the edit is in the braces or brackets of a PARA_UNSET command on its line) */
static void para_needle_find(FILE *f) {
  unsigned char b[144];
  long e = ftell(f), a = para_off > 64 ? para_off - 64 : 0;
  int n = 0, c;
  if (e < 0) { para_needle = 0; para_nlen = 0; return; }   /* (TeX's place in f unknown: f is not moved) */
  if (fseek(f, a, SEEK_SET) == 0) while (n < 128 && (c = getc(f)) != EOF) b[n++] = (unsigned char)c;
  fseek(f, e, SEEK_SET);
  const int o = (int)(para_off - a);
  if (n <= o) { para_needle = 0; para_nlen = 0; return; }   /* (the edit not read: no letters) */
  int s = o < n ? o : n;
  while (s > 0 && b[s - 1] != '\n' && b[s - 1] != '\r') s--;
  /* the group the edit is in on its line (a { or [ not closed before it), and the command before it
   * (and before its [...] and *) */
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
    for (k = j; k >= s && p_alpha(b[k]); k--) {}
    if (k >= s && k < j && b[k] == '\\')
      for (int u = 0; PARA_UNSET[u]; u++)
        if ((int)strlen(PARA_UNSET[u]) == j - k && strncasecmp((const char *)b + k + 1, PARA_UNSET[u], (size_t)(j - k)) == 0) {
          para_needle = 0; para_nlen = 0;
          return;
        }
  }
  uint64_t left = 0, right = 0;
  int nl = 0, nr = 0;
  for (int i = s; i < n && b[i] != '\n' && b[i] != '\r' && b[i] != '%'; i++) {
    if (b[i] == '\\') {   /* (a control word, or \ and one other character) */
      if (++i < n && p_alpha(b[i])) while (i + 1 < n && p_alpha(b[i + 1])) i++;
      continue;
    }
    if (!p_alpha(b[i])) continue;
    c = b[i] | 32;
    if (i < o) { left = ((left << 8) | (uint64_t)c) & 0xffffffffu; if (nl < 4) nl++; }
    else if (nr < 4) { right = (right << 8) | (uint64_t)c; nr++; }
  }
  para_needle = (left << (8 * nr)) | right;
  para_nlen = nl + nr;
}
static uint64_t para_reg;
static int para_found;
static void para_letter(int c) {
  if (!p_alpha(c)) return;
  para_reg = (para_reg << 8) | (uint64_t)(c | 32);
  const uint64_t m = para_nlen >= 8 ? ~(uint64_t)0 : ((uint64_t)1 << (8 * para_nlen)) - 1;
  if ((para_reg & m) == para_needle) para_found = 1;
}
/* the letters of a list: characters, ligatures' own characters, boxes' lists */
static void para_scan(halfword p) {
  for (; p != P_NULL && !para_found; p = P_LINK(p)) {
    if (p >= himemmin) { para_letter(P_SUB(p)); continue; }
    if (P_TYPE(p) <= 1) para_scan(P_LIST(p));
    else if (P_TYPE(p) == 6) for (halfword q = P_LINK(p + 1); q != P_NULL; q = P_LINK(q)) para_letter(P_SUB(q));
  }
}
/* whether the lines of the paragraph just broken (after para_pre) have the edit's letters in a row
 * (spaces, punctuation and hyphens between them aside) -- or too few letters to tell (then yes) */
static int para_has_edit(FILE *f) {
  if (para_nlen < 0) para_needle_find(f);
  if (para_nlen < 4) return 1;
  para_reg = 0; para_found = 0;
  for (halfword p = P_LINK(para_pre); p != P_NULL && !para_found; p = P_LINK(p)) {
    if (p < himemmin && P_TYPE(p) <= 1) para_scan(P_LIST(p));
    if (p == curlist.tailfield) break;
  }
  return para_found;
}
/* an outer paragraph past the edit: the hook disarms, unless the paragraph began on a line after the
 * edit's and is not the edited one (see PARA_LATE_MAX) */
static void para_outer_done(FILE *f) {
  if (para_graf_e > para_off && (para_late || !(para_nsent | cell_nsent | disp_nsent | hbox_nsent | align_nsent)) &&
      para_graf_e > para_eol_end(f) && !para_has_edit(f) && ++para_late < PARA_LATE_MAX) return;
  para_off = -1;
}

/* post_line_break is done (patched in by build-wasm.sh) */
static int para_send(halfword pre, halfword from, int nested, int display);
void gtx_para_done(void) {
  /* (a paragraph in a box only if the host asked for them, see gtx_para_nested: packages break small
   * paragraphs in boxes, to measure them, after the edit too) */
  if (para_off < 0 || para_pre == P_NULL) return;
  const int nested = nestptr != 0;
  /* (a table cell's paragraph -- p-columns -- counts against a cap of its own, PARA_CELL_MAX: else the
   * cells after the edit use up PARA_NESTED_MAX before the line with the whole table comes) */
  const int cell = nested && curalign != P_NULL;
  if (nested && (!para_nested || (cell ? cell_nsent >= PARA_CELL_MAX : para_nsent >= PARA_NESTED_MAX))) return;
  FILE *f = para_file();
  if (!f || ftell(f) <= para_off) return;   /* a paragraph before the edited one */
  if (!nested) para_outer_done(f);
  if (para_send(para_pre, para_pre, nested, 0) && nested) { if (cell) cell_nsent++; else para_nsent++; }
}

/* The lines TeX appended to the current vertical list after node from (a paragraph's after its start,
 * pre; a display's rows) to the host, as text (see above); nested: first "n <depth>", display: first "d". */
/* (returns whether it was sent: a box's or a nested paragraph's lines without any character -- an
 * image, rules only -- are not: the host cannot place them, and they would use up the caps) */
static int para_send(halfword pre, halfword from, int nested, int display) {
  pn = 0; pbad = 0; npfont = 0; pchars = 0; psfid = 0;
  if (!pb) { pcap = 65536; pb = malloc(pcap); }
  if (nested || display) {
    pensure(24);   /* (display: 1 a display's rows, 2 an hbox or an alignment's rows) */
    char *q = pb;
    if (display == 1) { *q++ = 'd'; *q++ = '\n'; }
    else if (display == 2) { *q++ = 'h'; *q++ = '\n'; }
    if (nested) { *q++ = 'n'; *q++ = ' '; q = pfmt_int(q, (int)nestptr); *q++ = '\n'; }
    pn = (int)(q - pb);
  }
  /* (a display after a line of text: v from that line's baseline -- "a <first row's baseline below it>"
   * at the end lets the host see whether the skips above it changed, e.g. to the short ones) */
  const int fromLine = display == 1 && pre < himemmin && P_TYPE(pre) == 0;
  scaled v = fromLine ? P_DP(pre) : 0, first = 0;
  int nl = 0, lastpen = 0;
  /* (an alignment's rules: their bottoms and heights, sent after the rows -- the first row's baseline
   * is known then --; a running width is the rows' widest, as vpack makes the box around them) */
  enum { NRULE = 64, NGLUE = 8 };
  /* (a display's skips -- TeX's parameter glue: 3/5 \abovedisplay(short)skip, 4/6 below -- and the
   * extent of its rows: sent after them, relative to the first row's baseline) */
  int gpar[NGLUE], ng = 0;
  scaled gv[NGLUE], gw[NGLUE], ztop = 0, zbot = 0;
  scaled r_ht[NRULE], r_bot[NRULE], r_w[NRULE], wmax = 0;
  int nr = 0;
  if (display == 2)
    for (halfword p = P_LINK(from); p != P_NULL; p = P_LINK(p)) {
      if (P_TYPE(p) <= 2 && P_WD(p) != P_RUNNING && P_WD(p) + (P_TYPE(p) < 2 ? P_SHIFT(p) : 0) > wmax)
        wmax = P_WD(p) + (P_TYPE(p) < 2 ? P_SHIFT(p) : 0);
      if (p == curlist.tailfield) break;
    }
  for (halfword p = P_LINK(from); p != P_NULL; p = P_LINK(p)) {
    switch (P_TYPE(p)) {
    case 0: case 1: case 2:
      if (display == 2 && P_TYPE(p) == 2) {
        scaled ht = (P_HT(p) == P_RUNNING ? 0 : P_HT(p)) + (P_DP(p) == P_RUNNING ? 0 : P_DP(p));
        v += ht;
        if (nr < NRULE) { r_bot[nr] = v; r_ht[nr] = ht; r_w[nr] = P_WD(p) == P_RUNNING ? wmax : P_WD(p); nr++; }
        else pbad = 1;
        break;
      }
      if (!nl) ztop = v;
      v += P_HT(p) == P_RUNNING ? 0 : P_HT(p);
      if (P_TYPE(p) == 0) {
        if (!nl) first = v;
        nl++;
        pensure(64);
        char *q = pb + pn;
        *q++ = 'l';
        *q++ = ' '; q = pfmt_int(q, (int)(v - first));
        *q++ = ' '; q = pfmt_int(q, (int)P_WD(p));
        *q++ = ' '; q = pfmt_int(q, (int)P_HT(p));   /* (the box's height and depth: struts, \vphantom, */
        *q++ = ' '; q = pfmt_int(q, (int)P_DP(p));   /* \smash count, which the characters' ink does not show) */
        *q++ = '\n';
        pn = (int)(q - pb);
        para_hlist(p, P_SHIFT(p), 0);
      } else if (nl) pbad = 1;
      v += P_DP(p) == P_RUNNING ? 0 : P_DP(p);
      zbot = v;
      break;
    case 10:
      /* (a display's parameter glues; a paragraph's before its first line: the interline glue after
       * a display, \baselineskip or \lineskip, tells the host whether a deeper display moves it) */
      if ((display == 1 || (display == 0 && !nl)) && P_SUB(p) >= 1 && P_SUB(p) <= 18 && ng < NGLUE) {
        gpar[ng] = P_SUB(p) - 1; gv[ng] = v; gw[ng] = zmem[P_INFO(p + 1) + 1].cint; ng++;
      }
      /* (leaders between the rows -- of a rule, a table's vertical lines; of a box --: their glue is
       * not set yet (the list is not packed), so where they are and how high is not known here) */
      if (P_SUB(p) >= 100) pbad = 1;
      v += zmem[P_INFO(p + 1) + 1].cint;
      break;
    case 11: v += P_WD(p); break;
    case 12:
      /* (a penalty between a paragraph's lines that is not TeX's own: \pagebreak, \pagebreak[n],
       * \nopagebreak typed into it come as \vadjust{\penalty..}, after the line and before TeX's own
       * interline penalty. The page may break elsewhere then, the lines unchanged: not for the host.
       * TeX's own -- \interlinepenalty, club, widow, broken -- are one per line and not negative in
       * the classes; with lineno's line numbers -- PLOS ONE's -- \interlinepenalty is advanced by its
       * \linenopenalty, -100000, so that its output routine numbers each line: those are TeX's own too,
       * one per line in -100000's band) */
      if (display == 0 && nl && ((P_WD(p) < 0 && (P_WD(p) > -32000 || P_WD(p) < -200000)) || lastpen)) pbad = 1;
      break;
    default: break;
    }
    lastpen = P_TYPE(p) == 12;
    if (p == curlist.tailfield) break;
  }
  for (int i = 0; i < nr && nl; i++) {
    pensure(64);
    char *q = pb + pn;
    *q++ = 'R';
    *q++ = ' '; *q++ = '0';
    *q++ = ' '; q = pfmt_int(q, (int)(r_bot[i] - first));
    *q++ = ' '; q = pfmt_int(q, (int)r_w[i]);
    *q++ = ' '; q = pfmt_int(q, (int)r_ht[i]);
    *q++ = '\n';
    pn = (int)(q - pb);
  }
  if ((display == 1 || ng) && nl) {
    for (int i = 0; i < ng; i++) {
      pensure(48);
      char *q = pb + pn;
      *q++ = 'g'; *q++ = ' '; q = pfmt_int(q, gpar[i]);
      *q++ = ' '; q = pfmt_int(q, (int)(gv[i] - first));
      *q++ = ' '; q = pfmt_int(q, (int)gw[i]);
      *q++ = '\n';
      pn = (int)(q - pb);
    }
    if (display == 1) {
      pensure(40);
      char *q = pb + pn;
      *q++ = 'z'; *q++ = ' '; q = pfmt_int(q, (int)(ztop - first)); *q++ = ' '; q = pfmt_int(q, (int)(zbot - first)); *q++ = '\n';
      pn = (int)(q - pb);
    }
  }
  if (fromLine && nl) {
    pensure(24);
    char *q = pb + pn;
    *q++ = 'a'; *q++ = ' '; q = pfmt_int(q, (int)first); *q++ = '\n';
    pn = (int)(q - pb);
  }
  if (pbad) { pensure(2); pb[pn++] = 'x'; pb[pn++] = '\n'; }
  if (!pchars && (nested || display == 2)) return 0;
  /* the fonts first (swap persistent scratch buffer instead of malloc/free per paragraph) */
  char *body = pb; int nbody = pn, bodycap = pcap;
  pb = pout; pcap = poutcap; pn = 0;
  for (int i = 0; i < npfont; i++) {
    char line[1200];
    int fl = gtx_dl_font_line(pfont[i], line, sizeof line);
    if (fl > 0) {
      if (fl >= (int)sizeof line) fl = (int)sizeof line - 1;
      pensure(fl);
      memcpy(pb + pn, line, (size_t)fl);
      pn += fl;
    }
  }
  pensure(nbody);
  memcpy(pb + pn, body, (size_t)nbody);
  pn += nbody;
  pb[pn] = 0;
  pout = body; poutcap = bodycap;
  gtx_js_para(pb, pn);
  return 1;
}

/* Display math ($$...$$, equation, align): its rows are no paragraph, so the edited paragraph's hook
 * does not see them. At the display's start (init_math, about to enter display math mode) the
 * vertical list's tail is noted; when it is done (resume_after_display: its rows, equation numbers
 * and skips appended) what came after it goes to the host as "d" lines, if TeX has read past the
 * edit -- the hook stays armed for the paragraph that goes on after it (at most PARA_DISP_MAX). */
#define PARA_DISP_MAX 4
static int disp_debug = -1;
void gtx_disp_begin(void) {
  disp_pre = curlist.tailfield;
  if (disp_debug < 0) disp_debug = getenv("GTX_DISP_DEBUG") != NULL;
  if (disp_debug) fprintf(stderr, "disp_begin tail=%d type=%d nest=%d head=%d\n", (int)disp_pre, disp_pre < himemmin ? P_TYPE(disp_pre) : -1, (int)nestptr, (int)curlist.headfield);
}
void gtx_disp_done(void) {
  halfword pre = disp_pre;
  disp_pre = P_NULL;
  if (disp_debug > 0) {
    fprintf(stderr, "disp_done pre=%d link=%d tail=%d nest=%d head=%d off=%ld:", (int)pre, pre != P_NULL ? (int)P_LINK(pre) : 0, (int)curlist.tailfield, (int)nestptr, (int)curlist.headfield, para_off);
    if (pre != P_NULL) for (halfword p = P_LINK(pre), n = 0; p != P_NULL && n < 12; p = P_LINK(p), n++) fprintf(stderr, " %d", p < himemmin ? P_TYPE(p) : -1);
    fprintf(stderr, "\n");
  }
  if (para_off < 0 || pre == P_NULL || disp_nsent >= PARA_DISP_MAX) return;
  const int nested = nestptr != 0;
  if (nested && !para_nested) return;
  FILE *f = para_file();
  if (!f || ftell(f) <= para_off) return;   /* a display before the edit */
  disp_nsent++;
  /* (init_math ends by building the page: the line before the display has gone to it, and the display's
   * rows are all the contribution list holds now) */
  para_send(pre, P_LINK(pre) == P_NULL && pre != curlist.tailfield ? curlist.headfield : pre, nested, 1);
}

/* An hbox appended to a vertical list (box_end: a one-line caption's \hbox to\hsize, a title line,
 * \centerline) or an alignment's rows (fin_align, not in a display: tables, \halign) -- material TeX
 * does not break into lines, so the paragraph hook does not see it. Once TeX has read past the edit,
 * and only when the host asked for paragraphs in boxes (gtx_para_nested): sent as "h" (and "n <depth>"
 * when nested), at most PARA_HBOX_MAX boxes and PARA_ALIGN_MAX alignments per edit, none from the
 * output routine; the hook stays armed for the edited paragraph. Measuring boxes (\sbox, \setbox) are
 * not on a vertical list: not sent. The host takes them where TeX's characters land on the page. */
#define PARA_HBOX_MAX 6
#define PARA_ALIGN_MAX 4
static int para_past_edit(void) {
  if (para_off < 0 || !para_nested || outputactive) return 0;
  FILE *f = para_file();
  return f && ftell(f) > para_off;
}
/* (the vertical list being built is a box in math -- \vcenter: a tabular's -- or, for an alignment, in
 * a line too -- \vtop, \vbox: tabular [t], [b] --: where it goes is decided with that line, and the
 * paragraph hook sends that line with it, placed) */
static int vlist_in_line(int math_only) {
  if (nestptr == 0) return 0;
  int m = abs(nest[nestptr - 1].modefield);
  if (!math_only && m == 105) return 1;
  /* (and nothing inside math at any depth: amsmath measures a display's rows in boxes) */
  for (int i = 0; i < nestptr; i++) if (abs(nest[i].modefield) == 209) return 1;
  return abs(curlist.modefield) == 209;
}
void gtx_hbox_done(halfword pre) {
  halfword b = curlist.tailfield;
  if (pre == P_NULL || P_LINK(pre) == P_NULL || P_TYPE(b) != 0) return;
  if (P_LIST(b) == P_NULL || P_WD(b) == 0) return;   /* (empty: struts, spacers) */
  if (curalign != P_NULL) return;   /* (in a table's cell: see gtx_para_done) */
  if (hbox_nsent >= PARA_HBOX_MAX || vlist_in_line(1) || !para_past_edit()) return;
  if (para_send(pre, pre, nestptr != 0, 2)) hbox_nsent++;
}
void gtx_align_done(halfword pre) {
  if (pre == P_NULL || P_LINK(pre) == P_NULL) return;
  if (align_nsent >= PARA_ALIGN_MAX || vlist_in_line(0) || !para_past_edit()) return;
  if (para_send(pre, pre, nestptr != 0, 2)) align_nsent++;
}
