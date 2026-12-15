/* desktop-resident.h -- the desktop app's resident preview engine (Windows): checkpoints in one
 * process, so an edit far into a long paper typesets from the page before it, not from the start.
 *
 * The web engine (build/gtxwasm.c) snapshots wasm memory and the Linux server (build/gtxserve.c)
 * forks a process per checkpoint. Windows has neither, so this engine keeps TeX's whole state in
 * memory it can copy back:
 *   - every allocation of the executable (malloc, calloc, realloc, free, C++ new and delete; linked
 *     with --wrap) comes from one region reserved with MEM_WRITE_WATCH, its allocator's state in it;
 *   - with the executable's writable sections (.data, .bss, ...), that is all of TeX's state at the
 *     top of its main loop (main_control's big_switch: nothing live on the C stack there; the hook
 *     pdftex0.c calls with GTX_RESIDENT, as the wasm build's);
 *   - a checkpoint (after every shipped page, at the next turn of the main loop; and one at the first
 *     turn) copies the pages of the region Windows reports written since the last one
 *     (GetWriteWatch) and the pages of the sections that differ: a chain of page versions;
 *   - FILEs the executable opens (fopen, _wfopen) are not closed while a checkpoint has them open
 *     (fclose only flushes them): going back to a checkpoint seeks each to its position then (an
 *     output is cut back to its size then); the restored state's FILE pointers stay valid.
 * Enabled by GTX_RESIDENT=1 (with GTX_SERVE and GTX_DL). The first run is a normal one; then, instead
 * of exiting, the engine prints "@gtx done <exit code> <rerun> <ms>" and reads a command line on stdin:
 *   run    typeset again after edits: from the latest checkpoint whose inputs are unchanged up to
 *          where TeX had read them (the project's files read so far, compared with their text as
 *          TeX read it; a non-text file, a figure, must be unchanged)
 *   full   from the first checkpoint (all of the document again: a rerun for cross-references)
 *   stop   (while TeX typesets: any line ends the run, "@gtx done -1"; when idle it is ignored.
 *          The host stops a run before it writes the files TeX reads: then "run")
 *   quit
 * It answers "@gtx from <checkpoint> <pages>" (those pages kept: the manifest's first lines), a line
 * "@gtx page <n> <ms> <len> <manifest line>" for each page as it ships, followed by its display
 * list (the <len> bytes of its .gdl file, then a newline), then "@gtx done <code> <rerun> <ms>": rerun 1 when a
 * file TeX writes and read before (.aux, .toc, .out, ...) is not what it read: pages typeset from
 * it can be out of date and LaTeX does not always say so (the host then sends "full"). "@gtx stale"
 * and exit 3 when no checkpoint holds (start a new process). GTX_RESIDENT=2 also prints "@gtx ck",
 * "@gtx restore" and "@gtx stats" lines; GTX_RESIDENT_MB caps the checkpoints' memory (1536 MB).
 */
#ifdef _WIN32
#include <windows.h>
#include <io.h>

int gtx_resuming, gtx_bs_count = 1, gtx_hint_armed;

/* ---------------------------------------------------------------- the allocator ------------ */
#define AR_RESERVE (16ull << 30)
#define AR_STEP (8ull << 20)
#define AR_NCLASS 176
#define AR_MAGIC 0x47747841u
typedef struct { size_t top; void *freel[AR_NCLASS]; } ar_head;   /* (at the region's start) */
static char *ar_base;         /* the region (0: not resident: the C library's heap) */
static size_t ar_committed;   /* (only grows; the server keeps its own copy too) */
static int ar_state;          /* 0 not checked yet, 1 resident, -1 not */
extern void *__real_malloc(size_t), *__real_calloc(size_t, size_t), *__real_realloc(void *, size_t);
extern void __real_free(void *);
extern FILE *__real_fopen(const char *, const char *);
extern int __real_fclose(FILE *);

static int ar_class(size_t n) {
  if (n <= 128) return n ? (int)((n + 15) / 16) - 1 : 0;
  int b = 63 - __builtin_clzll(n - 1);
  return 8 + (b - 7) * 4 + (int)(((n - 1) - (1ull << b)) >> (b - 2));
}
static size_t ar_size(int c) {
  if (c < 8) return (size_t)(c + 1) * 16;
  int b = 7 + (c - 8) / 4, k = (c - 8) % 4;
  return (1ull << b) + (size_t)(k + 1) * (1ull << (b - 2));
}
static int ar_on(void) {
  if (__builtin_expect(ar_state != 0, 1)) return ar_state > 0;
  char v[8];
  DWORD n = GetEnvironmentVariableA("GTX_RESIDENT", v, sizeof v);
  ar_state = -1;
  if (n > 0 && n < sizeof v && v[0] != '0') {
    ar_base = VirtualAlloc(NULL, AR_RESERVE, MEM_RESERVE | MEM_WRITE_WATCH, PAGE_READWRITE);
    if (ar_base && VirtualAlloc(ar_base, AR_STEP, MEM_COMMIT, PAGE_READWRITE)) {
      ar_committed = AR_STEP;
      ((ar_head *)ar_base)->top = (sizeof(ar_head) + 4095) & ~(size_t)4095;
      ar_state = 1;
    }
  }
  return ar_state > 0;
}
static inline int ar_mine(const void *p) {
  return ar_base && (const char *)p >= ar_base && (const char *)p < ar_base + AR_RESERVE;
}
/* (fresh: from memory never handed out, which is all zeros: committed and not written since, or put
 * back to zeros by a restore -- a page written only after a checkpoint is zeroed going back to it) */
static void *ar_alloc_(size_t n, int *fresh) {
  ar_head *h = (ar_head *)ar_base;
  int c = ar_class(n);
  if (c >= AR_NCLASS) return NULL;
  char *b;
  *fresh = 0;
  if (h->freel[c]) { b = (char *)h->freel[c] - 16; h->freel[c] = *(void **)(b + 16); }
  else {
    *fresh = 1;
    size_t need = h->top + 16 + ar_size(c);
    if (need > AR_RESERVE) return NULL;
    if (need > ar_committed) {
      size_t to = (need + AR_STEP - 1) & ~(AR_STEP - 1);
      if (!VirtualAlloc(ar_base + ar_committed, to - ar_committed, MEM_COMMIT, PAGE_READWRITE)) return NULL;
      ar_committed = to;
    }
    b = ar_base + h->top; h->top = need;
  }
  ((uint32_t *)b)[0] = AR_MAGIC; ((uint32_t *)b)[1] = (uint32_t)c;
  return b + 16;
}
static void *ar_alloc(size_t n) { int fresh; return ar_alloc_(n, &fresh); }
static void ar_release(void *p) {
  char *b = (char *)p - 16;
  int c = (int)((uint32_t *)b)[1];
  ar_head *h = (ar_head *)ar_base;
  *(void **)p = h->freel[c]; h->freel[c] = p;
}
void *__wrap_malloc(size_t n) { return ar_on() ? ar_alloc(n) : __real_malloc(n); }
void *__wrap_calloc(size_t a, size_t b) {
  if (!ar_on()) return __real_calloc(a, b);
  if (b && a > (size_t)-1 / b) return NULL;
  int fresh;
  void *p = ar_alloc_(a * b, &fresh);
  if (p && !fresh) memset(p, 0, a * b);   /* (fresh memory is zeros: not written, so not in a checkpoint) */
  return p;
}
void __wrap_free(void *p) {
  if (!p) return;
  if (ar_mine(p)) ar_release(p); else __real_free(p);
}
void *__wrap_realloc(void *p, size_t n) {
  if (!ar_on()) return __real_realloc(p, n);
  if (!p) return ar_alloc(n);
  if (!n) { __wrap_free(p); return NULL; }
  size_t old;
  if (ar_mine(p)) {
    old = ar_size((int)((uint32_t *)((char *)p - 16))[1]);
    if (n <= old) return p;
  } else old = _msize(p);   /* (the C library's: moved into the region) */
  void *q = ar_alloc(n);
  if (!q) return NULL;
  memcpy(q, p, old < n ? old : n);
  __wrap_free(p);
  return q;
}
void *__wrap__Znwy(size_t n) { void *p = __wrap_malloc(n ? n : 1); if (!p) abort(); return p; }
void *__wrap__Znay(size_t n) { return __wrap__Znwy(n); }
void __wrap__ZdlPv(void *p) { __wrap_free(p); }
void __wrap__ZdlPvy(void *p, size_t n) { (void)n; __wrap_free(p); }
void __wrap__ZdaPv(void *p) { __wrap_free(p); }

/* ---------------------------------------------------------------- the server's state --------- */
/* (all of it in a heap of its own, never part of a checkpoint; srv is the one pointer to it in
 * .bss, kept across restores) */
typedef struct ver { struct ver *prev; int ck; char *data; } ver;   /* a page as it was at checkpoint ck */
typedef struct {                     /* a file the executable has opened (by path) */
  char *path, *key;                  /* as opened; normalized (for comparing) */
  int project, written, text;        /* not TeX's tree; ever opened for writing; read by open_input */
  int lineage;                       /* read by the state as it is now (up to its last checkpoint and since) */
  long maxpos;                       /* how far the state has read it (LONG_MAX: any change counts) */
  char *content; long len;           /* its text as last read (text project files) */
  long long size, mtime;             /* (other project files) */
} gpath;
typedef struct { FILE *f; int path, write, live; } gfile;   /* live: open as far as TeX knows */
typedef struct { int file; long pos; } ckfile;
typedef struct { int path; long pos; } ckread;
typedef struct {
  int *saved; int nsaved;            /* the page indices whose versions this checkpoint made */
  ver *vers; char *block;            /* those versions, and their pages (one allocation each) */
  size_t blockpages;
  ckfile *files; int nfiles;         /* the FILEs open at it, and where */
  ckread *reads; int nreads;         /* the project's files read up to it, and how far */
  int pages;                         /* pages shipped */
} ckpt;
static struct srv {
  HANDLE heap;
  void *jb[5];                       /* __builtin_setjmp's */
  int in_run, code, verbose, ck_due, aborted;
  /* pages: the region's (index < nreg) then the sections' */
  ver **head; size_t nhead, nreg;
  char **sec_page; size_t nsec;      /* the sections' page addresses */
  void **watch; size_t nwatch;       /* GetWriteWatch's buffer */
  ckpt *ck; int nck, capck;
  gpath *paths; int npaths, cappaths;
  gfile *files; int nfiles, capfiles;
  char runtime[MAX_PATH * 3];        /* TeX's tree (TEXMFCNF's folder): not the project's */
  char cmd[256]; int cmdlen;
  char why[MAX_PATH * 3 + 64];       /* (no checkpoint holds: which file changed where, read how far) */
  size_t restored;
  struct { char *p; size_t pages; } pool[32]; int npool;   /* blocks of dropped checkpoints, for reuse */
  size_t ck_pages, max_pages;        /* the live checkpoints' pages; at most (GTX_RESIDENT_MB) */
  double freq, last_ck, run_start, ck_ms;
  char hint_path[MAX_PATH * 3]; long hint_off;   /* (a checkpoint before the line at hint_off: below) */
  int hint_ck; long hint_ck_off;     /* the last such checkpoint, and its offset (of hint_path) */
} *srv;
/* a checkpoint once TeX has worked this long since the last one, after a page if it can (its cost, ~1 ms,
 * stays small next to TeX's; an edit goes back at most about this much further) */
#define CK_EVERY_MS 20

static void *sx(size_t n) { void *p = HeapAlloc(srv->heap, 0, n); if (!p) { fputs("@gtx out of memory\n", stdout); ExitProcess(4); } return p; }
static void *sxre(void *p, size_t n) { return p ? HeapReAlloc(srv->heap, 0, p, n) : sx(n); }
static void sxfree(void *p) { if (p) HeapFree(srv->heap, 0, p); }
static char *sxdup(const char *s) { size_t n = strlen(s) + 1; char *d = sx(n); memcpy(d, s, n); return d; }
#define GROW(a, n, cap) do { if ((n) >= (cap)) { (cap) = (cap) ? (cap) * 2 : 64; (a) = sxre((a), sizeof *(a) * (cap)); } } while (0)
static double now_ms(void) { LARGE_INTEGER t; QueryPerformanceCounter(&t); return t.QuadPart * 1000.0 / srv->freq; }

/* ---------------------------------------------------------------- files ------------------- */
static void norm(const char *s, char *out, size_t cap) {
  size_t i = 0;
  if ((s[0] == '\\' || s[0] == '/') && (s[1] == '\\' || s[1] == '/') && s[2] == '?' && (s[3] == '\\' || s[3] == '/')) s += 4;
  if (s[0] == '.' && (s[1] == '/' || s[1] == '\\')) s += 2;
  for (; *s && i + 1 < cap; s++) { char c = *s == '\\' ? '/' : *s; out[i++] = (c >= 'A' && c <= 'Z') ? c + 32 : c; }
  out[i] = 0;
}
static int path_of(const char *name) {
  char key[MAX_PATH * 3];
  norm(name, key, sizeof key);
  for (int i = 0; i < srv->npaths; i++) if (strcmp(srv->paths[i].key, key) == 0) return i;
  GROW(srv->paths, srv->npaths, srv->cappaths);
  gpath *p = &srv->paths[srv->npaths];
  memset(p, 0, sizeof *p);
  p->path = sxdup(name); p->key = sxdup(key);
  size_t r = strlen(srv->runtime);
  p->project = !(r && strncmp(key, srv->runtime, r) == 0);
  return srv->npaths++;
}
/* the whole file, in the server's heap (NULL: not there) */
static char *slurp(const char *path, long *len) {
  FILE *f = __real_fopen(path, "rb");   /* (not tracked) */
  if (!f) return NULL;
  size_t cap = 65536, n = 0; char *d = sx(cap);
  for (;;) { size_t k = fread(d + n, 1, cap - n, f); n += k; if (n < cap) break; cap *= 2; d = sxre(d, cap); }
  __real_fclose(f);
  *len = (long)n;
  return d;
}
static int stat_of(const char *path, long long *size, long long *mtime) {
  struct _stat64 st;
  if (_stat64(path, &st) != 0) { *size = -1; *mtime = 0; return 0; }
  *size = st.st_size; *mtime = st.st_mtime; return 1;
}
/* a project's file read in this state for the first time: remember it as it is now */
static void note_read(int pi) {
  gpath *p = &srv->paths[pi];
  if (p->lineage) return;
  p->lineage = 1; p->maxpos = p->text ? 0 : LONG_MAX;
  if (!p->project) return;
  sxfree(p->content); p->content = NULL;
  if (p->text) p->content = slurp(p->path, &p->len);
  else stat_of(p->path, &p->size, &p->mtime);
}
static void track(FILE *f, const char *name, const char *mode) {
  if (!f || !srv) return;
  int pi = path_of(name), write = strpbrk(mode, "wa+") != NULL;
  GROW(srv->files, srv->nfiles, srv->capfiles);
  gfile *g = &srv->files[srv->nfiles++];
  g->f = f; g->path = pi; g->write = write; g->live = 1;
  if (write) srv->paths[pi].written = 1; else note_read(pi);
}
static int file_of(FILE *f) {
  for (int i = srv->nfiles - 1; i >= 0; i--) if (srv->files[i].f == f) return i;
  return -1;
}
static void read_to(gfile *g) {
  gpath *p = &srv->paths[g->path];
  if (g->write || !p->lineage || p->maxpos == LONG_MAX) return;
  long pos = ftell(g->f);
  if (pos > p->maxpos) p->maxpos = pos;
}
FILE *__wrap_fopen(const char *name, const char *mode) {
  FILE *f = __real_fopen(name, mode);
  if (f && srv) track(f, name, mode);
  return f;
}
/* (kpathsea calls _wfopen through its import slot, __imp__wfopen: that slot is what is wrapped, with
 * a pointer to this function; the real slot is __real___imp__wfopen) */
typedef FILE *(*wfopen_fn)(const wchar_t *, const wchar_t *);
extern wfopen_fn __real___imp__wfopen;
static FILE *resident_wfopen(const wchar_t *name, const wchar_t *mode) {
  FILE *f = __real___imp__wfopen(name, mode);
  if (f && srv) {
    char n[MAX_PATH * 3], m[16];
    WideCharToMultiByte(CP_UTF8, 0, name, -1, n, sizeof n, NULL, NULL);
    WideCharToMultiByte(CP_UTF8, 0, mode, -1, m, sizeof m, NULL, NULL);
    track(f, n, m);
  }
  return f;
}
wfopen_fn __wrap___imp__wfopen = resident_wfopen;
static int held(int fi) {   /* open at a checkpoint */
  for (int c = 0; c < srv->nck; c++)
    for (int i = 0; i < srv->ck[c].nfiles; i++) if (srv->ck[c].files[i].file == fi) return 1;
  return 0;
}
static void drop_file(int fi) {   /* (really closed: its slot goes, the others keep their indices) */
  srv->files[fi].f = NULL; srv->files[fi].live = 0;
}
int __wrap_fclose(FILE *f) {
  int fi = srv && f ? file_of(f) : -1;
  if (fi < 0) return __real_fclose(f);
  gfile *g = &srv->files[fi];
  read_to(g);
  if (held(fi)) { g->live = 0; return g->write ? fflush(f) : 0; }
  drop_file(fi);
  return __real_fclose(f);
}
/* TeX's text inputs (\input, \openin): their read position is what an edit is compared with */
extern boolean __real_open_input(FILE **f_ptr, int filefmt, const_string fopen_mode);
static int input_waiting(void);
/* A command waiting ends the run here too (as at the main loop's turn): the end of the document, its
 * .aux read again and the files closed, has few main loop turns, ~10-30 ms of them */
static void stop_if_asked(void) {
  if (srv && srv->in_run && input_waiting()) { srv->code = -1; srv->in_run = 0; __builtin_longjmp(srv->jb, 1); }
}
boolean __wrap_open_input(FILE **f_ptr, int filefmt, const_string fopen_mode) {
  stop_if_asked();
  boolean ok = __real_open_input(f_ptr, filefmt, fopen_mode);
  if (ok && srv && filefmt != kpse_fmt_format) {   /* (a format is opened here too: a binary file) */
    int fi = file_of(*f_ptr);
    if (fi >= 0) {
      gpath *p = &srv->paths[srv->files[fi].path];
      if (!p->text && p->lineage && p->maxpos == LONG_MAX) {   /* (noted as other files a moment ago) */
        p->text = 1; p->lineage = 0; note_read(srv->files[fi].path);
      } else p->text = 1;
    }
  }
  return ok;
}

/* ---------------------------------------------------------------- pages and checkpoints ----- */
static void sections_init(void) {
  char *base = (char *)GetModuleHandle(NULL);
  IMAGE_NT_HEADERS *nt = (IMAGE_NT_HEADERS *)(base + ((IMAGE_DOS_HEADER *)base)->e_lfanew);
  IMAGE_SECTION_HEADER *s = IMAGE_FIRST_SECTION(nt);
  size_t n = 0;
  for (int pass = 0; pass < 2; pass++) {
    for (int i = 0; i < nt->FileHeader.NumberOfSections; i++) {
      if (!(s[i].Characteristics & IMAGE_SCN_MEM_WRITE)) continue;
      char *lo = base + s[i].VirtualAddress, *hi = lo + ((s[i].Misc.VirtualSize + 4095) & ~4095u);
      for (char *p = lo; p < hi; p += 4096) { if (pass) srv->sec_page[n] = p; n++; }
    }
    if (!pass) { srv->nsec = n; srv->sec_page = sx(n * sizeof(char *)); n = 0; }
  }
}
static char *page_addr(size_t i) { return i < srv->nreg ? ar_base + i * 4096 : srv->sec_page[i - srv->nreg]; }
static void heads_grow(void) {
  size_t reg = ar_committed / 4096;
  if (reg <= srv->nreg) return;
  size_t total = reg + srv->nsec;
  ver **h = sx(total * sizeof *h);
  memcpy(h, srv->head, srv->nreg * sizeof *h);
  memset(h + srv->nreg, 0, (reg - srv->nreg) * sizeof *h);
  if (srv->head) memcpy(h + reg, srv->head + srv->nreg, srv->nsec * sizeof *h);
  else memset(h + reg, 0, srv->nsec * sizeof *h);
  sxfree(srv->head); srv->head = h;
  srv->nreg = reg; srv->nhead = total;
  sxfree(srv->watch); srv->nwatch = reg; srv->watch = sx(reg * sizeof(void *));
}
/* the region's pages written since the last checkpoint or restore (and the record reset) */
static ULONG_PTR written(void) {
  ULONG_PTR n = srv->nwatch; ULONG gran;
  if (GetWriteWatch(WRITE_WATCH_FLAG_RESET, ar_base, srv->nreg * 4096, srv->watch, &n, &gran) != 0) {
    fputs("@gtx write watch failed\n", stdout); ExitProcess(4);
  }
  return n;
}
static void keep_page(ckpt *c, size_t i, int ck) {
  ver *v = &c->vers[c->nsaved];
  v->prev = srv->head[i]; v->ck = ck; v->data = c->block + (size_t)c->nsaved * 4096;
  memcpy(v->data, page_addr(i), 4096);
  srv->head[i] = v;
  c->saved[c->nsaved++] = (int)i;
}
/* (memory for a checkpoint's pages: a dropped checkpoint's block when one is large enough -- releasing
 * and committing memory again costs more than the copies -- else a new one) */
static char *get_block(size_t pages, size_t *got) {
  int best = -1;
  for (int i = 0; i < srv->npool; i++)
    if (srv->pool[i].pages >= pages && (best < 0 || srv->pool[i].pages < srv->pool[best].pages)) best = i;
  if (best >= 0) {
    char *b = srv->pool[best].p; *got = srv->pool[best].pages;
    srv->pool[best] = srv->pool[--srv->npool];
    return b;
  }
  *got = pages;
  return VirtualAlloc(NULL, pages * 4096, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE);
}
static void drop_ckpt(ckpt *c) {
  srv->ck_pages -= c->blockpages;
  sxfree(c->saved); sxfree(c->vers); sxfree(c->files); sxfree(c->reads);
  if (!c->block) return;
  if (srv->npool == (int)(sizeof srv->pool / sizeof srv->pool[0])) {   /* (full: the smallest goes) */
    int k = 0;
    for (int i = 1; i < srv->npool; i++) if (srv->pool[i].pages < srv->pool[k].pages) k = i;
    if (srv->pool[k].pages > c->blockpages) { VirtualFree(c->block, 0, MEM_RELEASE); return; }
    VirtualFree(srv->pool[k].p, 0, MEM_RELEASE);
    srv->pool[k] = srv->pool[--srv->npool];
  }
  srv->pool[srv->npool].p = c->block; srv->pool[srv->npool++].pages = c->blockpages;
}
extern int desktop_pages_count(void);
static void checkpoint(void) {
  double t0 = now_ms();
  fflush(NULL);
  for (int i = 0; i < srv->nfiles; i++) if (srv->files[i].f && srv->files[i].live) read_to(&srv->files[i]);
  heads_grow();
  ULONG_PTR n = written();
  int id = srv->nck;
  GROW(srv->ck, srv->nck, srv->capck);
  ckpt *c = &srv->ck[srv->nck++];
  memset(c, 0, sizeof *c);
  size_t cand = n + srv->nsec;
  c->saved = sx(cand * sizeof(int)); c->vers = sx(cand * sizeof(ver));
  c->block = get_block(cand, &c->blockpages);
  srv->ck_pages += c->blockpages;
  if (!c->block) { fputs("@gtx out of memory\n", stdout); ExitProcess(4); }
  for (ULONG_PTR k = 0; k < n; k++) keep_page(c, (size_t)(((char *)srv->watch[k] - ar_base) / 4096), id);
  for (size_t j = 0; j < srv->nsec; j++) {   /* (the sections' pages: those that changed) */
    size_t i = srv->nreg + j;
    if (!srv->head[i] || memcmp(srv->head[i]->data, page_addr(i), 4096)) keep_page(c, i, id);
  }
  int ns = c->nsaved;
  int nf = 0; for (int i = 0; i < srv->nfiles; i++) if (srv->files[i].f && srv->files[i].live) nf++;
  c->files = sx((nf + 1) * sizeof(ckfile));
  for (int i = 0; i < srv->nfiles; i++)
    if (srv->files[i].f && srv->files[i].live) { c->files[c->nfiles].file = i; c->files[c->nfiles++].pos = ftell(srv->files[i].f); }
  int nr = 0; for (int i = 0; i < srv->npaths; i++) if (srv->paths[i].lineage && srv->paths[i].project) nr++;
  c->reads = sx((nr + 1) * sizeof(ckread));
  for (int i = 0; i < srv->npaths; i++)
    if (srv->paths[i].lineage && srv->paths[i].project) { c->reads[c->nreads].path = i; c->reads[c->nreads++].pos = srv->paths[i].maxpos; }
  c->pages = desktop_pages_count();
  srv->last_ck = now_ms(); srv->ck_ms += srv->last_ck - t0;
  if (srv->verbose) { printf("\n@gtx ck %d %d %d %.2f\n", id, c->pages, ns, srv->last_ck - t0); fflush(stdout); }
}
/* back to checkpoint c: memory, then the files */
static void restore(int c) {
  heads_grow();
  ULONG_PTR n = written();
  struct srv *keep = srv;
  size_t committed = ar_committed;
  /* the pages written since c: now (n of them) and at the checkpoints after it */
  size_t restored = 0;
  unsigned char *mark = sx(srv->nhead);
  memset(mark, 0, srv->nhead);
  for (ULONG_PTR k = 0; k < n; k++) mark[((char *)srv->watch[k] - ar_base) / 4096] = 1;
  for (int k = c + 1; k < srv->nck; k++) for (int j = 0; j < srv->ck[k].nsaved; j++) mark[srv->ck[k].saved[j]] = 1;
  for (size_t j = 0; j < srv->nsec; j++) mark[srv->nreg + j] = 1;
  for (size_t i = 0; i < keep->nhead; i++) {
    if (!mark[i]) continue;
    ver *v = keep->head[i];
    while (v && v->ck > c) v = v->prev;
    keep->head[i] = v;
    char *a = i < keep->nreg ? ar_base + i * 4096 : keep->sec_page[i - keep->nreg];
    if (v) memcpy(a, v->data, 4096);
    else if (i < keep->nreg) memset(a, 0, 4096);
    restored++;
  }
  srv = keep; ar_committed = committed;   /* (c's copies: the same pointer; the region only grows) */
  sxfree(mark);
  written();   /* (the restore's own writes: not changes since c) */
  for (int k = c + 1; k < srv->nck; k++) drop_ckpt(&srv->ck[k]);
  srv->restored = restored;
  srv->nck = c + 1;
  ckpt *ck = &srv->ck[c];
  /* files: those open at c back where they were; others the state does not know close */
  unsigned char *at = sx(srv->nfiles + 1);
  memset(at, 0, srv->nfiles + 1);
  for (int i = 0; i < ck->nfiles; i++) {
    gfile *g = &srv->files[ck->files[i].file];
    long pos = ck->files[i].pos;
    at[ck->files[i].file] = 1;
    g->live = 1;
    if (g->write) { fflush(g->f); _chsize(_fileno(g->f), pos); }
    fseek(g->f, pos, SEEK_SET);
  }
  for (int i = 0; i < srv->nfiles; i++) {
    gfile *g = &srv->files[i];
    if (!g->f || at[i]) continue;
    if (g->live || !held(i)) { __real_fclose(g->f); drop_file(i); }
  }
  sxfree(at);
  for (int i = 0; i < srv->npaths; i++) { srv->paths[i].lineage = 0; srv->paths[i].maxpos = 0; }
  for (int i = 0; i < ck->nreads; i++) {
    gpath *p = &srv->paths[ck->reads[i].path];
    p->lineage = 1; p->maxpos = ck->reads[i].pos;
  }
  for (int i = 0; i < srv->npaths; i++)   /* (read but not checked: TeX's tree, its outputs) */
    if (!srv->paths[i].lineage) for (int j = 0; j < ck->nfiles; j++)
      if (srv->files[ck->files[j].file].path == i && !srv->files[ck->files[j].file].write) srv->paths[i].lineage = 1;
}
/* the first byte where a project file read so far differs from the text TeX read (LONG_MAX: none) */
static long changed_at(gpath *p) {
  if (!p->text) {
    long long size, mtime;
    stat_of(p->path, &size, &mtime);
    return size == p->size && mtime == p->mtime ? LONG_MAX : 0;
  }
  long len;
  char *now = NULL;
  /* (through a handle TeX still has on it, if any: opening a file just written can wait for a virus
   * scanner, ~20 ms; the FILE's position is set again by the restore) */
  int pi = (int)(p - srv->paths);
  for (int i = 0; i < srv->nfiles && !now; i++) {
    if (srv->files[i].f == NULL || srv->files[i].path != pi || srv->files[i].write) continue;
    HANDLE h = (HANDLE)_get_osfhandle(_fileno(srv->files[i].f));
    LARGE_INTEGER size;
    if (h == INVALID_HANDLE_VALUE || !GetFileSizeEx(h, &size) || size.QuadPart > 0x7fffffff) continue;
    char *d = sx((size_t)size.QuadPart + 1);
    OVERLAPPED at; memset(&at, 0, sizeof at);
    DWORD got = 0;
    if (ReadFile(h, d, (DWORD)size.QuadPart, &got, &at) && got == (DWORD)size.QuadPart) { now = d; len = (long)got; }
    else sxfree(d);
  }
  if (!now) now = slurp(p->path, &len);
  long d = LONG_MAX;
  if (!now) d = 0;
  else if (!p->content) d = 0;
  else {
    long m = len < p->len ? len : p->len, i = 0;
    while (i < m && now[i] == p->content[i]) i++;
    if (i < m || len != p->len) d = i;
  }
  sxfree(p->content); p->content = now; p->len = now ? len : 0;
  return d;
}
/* the latest checkpoint an edit leaves as it was (-1: none) */
static int choose(int full) {
  long *d = sx((srv->npaths + 1) * sizeof(long));
  for (int i = 0; i < srv->npaths; i++) d[i] = LONG_MAX;
  for (int i = 0; i < srv->npaths; i++) {
    gpath *p = &srv->paths[i];
    if (p->lineage && p->project && !p->written) d[i] = changed_at(p);
  }
  int best = -1;
  for (int c = full ? 0 : srv->nck - 1; c >= 0; c--) {
    ckpt *k = &srv->ck[c];
    int ok = 1;
    for (int i = 0; i < k->nreads && ok; i++) if (d[k->reads[i].path] < k->reads[i].pos) ok = 0;
    if (ok) { best = c; break; }
    if (full) break;
  }
  if (best < 0 && srv->nck) {   /* (why: the first checkpoint's first changed file) */
    ckpt *k = &srv->ck[0];
    for (int i = 0; i < k->nreads; i++)
      if (d[k->reads[i].path] < k->reads[i].pos) {
        snprintf(srv->why, sizeof srv->why, " %s %ld %ld", srv->paths[k->reads[i].path].path, d[k->reads[i].path], k->reads[i].pos);
        break;
      }
  }
  sxfree(d);
  return best;
}
/* Whether a file TeX writes and the state read before (.aux, .toc, .out, ...) is not what it read: the
 * pages typeset from that state can be out of date (a section's new title in the contents, a label's
 * number). LaTeX only says so for some of them, and a run from a checkpoint does not read them again:
 * the host then typesets all of it ("full"), as latexmk would run LaTeX again. */
static int outputs_changed(void) {
  for (int i = 0; i < srv->npaths; i++) {
    gpath *p = &srv->paths[i];
    if (!p->lineage || !p->project || !p->written || !p->text || !p->content) continue;
    long len;
    char *now = slurp(p->path, &len);
    int same = now && len == p->len && memcmp(now, p->content, (size_t)len) == 0;
    sxfree(now);
    if (!same) {
      if (srv->verbose) printf("\n@gtx changed %s\n", p->path);
      return 1;
    }
  }
  return 0;
}

/* ---------------------------------------------------------------- the main loop's hook ------ */
static int input_waiting(void) {
  DWORD avail = 0;
  return PeekNamedPipe(GetStdHandle(STD_INPUT_HANDLE), NULL, 0, NULL, &avail, NULL) && avail > 0;
}
FILE *gtx_input_named(const char *path);
/* A checkpoint before the line at hint_off of the input hint_path (the start of the paragraph being
 * edited, from the run command: the next keystroke there resumes from it, as the web's gtx_set_hint):
 * at the main loop's turn when TeX has used up a line of that input and the next one starts at or
 * past it (main_control calls here then while gtx_hint_armed), or at the periodic turn once TeX has
 * read past it */
static int hint_due(void) {
  if (srv->hint_off < 0 || !srv->in_run) return 0;
  FILE *hf = gtx_input_named(srv->hint_path);
  if (!hf) return 0;
  long pos = ftell(hf);
  int exact = curinput.statefield != 0 && curinput.locfield > curinput.limitfield && curinput.namefield > 17 &&
              inputfile[curinput.indexfield] == hf;
  if (pos < srv->hint_off || !(exact || gtx_bs_count <= 0)) return 0;
  srv->hint_off = -1; gtx_hint_armed = 0;
  return 1;
}
void gtx_big_switch(void) {
  if (!srv) { gtx_bs_count = 0x3fffffff; return; }
  if (gtx_hint_armed && hint_due() && srv->ck_pages < srv->max_pages) {
    if (srv->verbose) { printf("\n@gtx hint\n"); fflush(stdout); }
    if (gtx_bs_count <= 0) gtx_bs_count = 1024;
    checkpoint();
    srv->hint_ck = srv->nck - 1;
    return;
  }
  if (gtx_bs_count > 0) return;   /* (only the hint test was due) */
  gtx_bs_count = 1024;
  if (srv->ck_due) { srv->ck_due = 0; checkpoint(); }
  else if (srv->in_run) {
    if (input_waiting()) { srv->code = -1; srv->in_run = 0; __builtin_longjmp(srv->jb, 1); }
    /* also within a page, when TeX has worked as long without one: the first page's
     * \begin{document} (the .aux, fonts) and a slow page are not typeset again */
    if (srv->ck_pages < srv->max_pages && now_ms() - srv->last_ck >= CK_EVERY_MS) checkpoint();
  }
}
extern const char *gtx_dl_last(size_t *len);
void gtx_resident_shipped(const char *manifest_line) {
  if (!srv) return;
  double t = now_ms();
  /* (its manifest line and display list too, the bytes after the line: the host need not open the
   * files, ~10 ms each on Windows when new. Written past the C runtime: no \r added) */
  size_t len = 0;
  const char *dl = gtx_dl_last(&len);
  printf("\n@gtx page %d %.1f %zu %s\n", desktop_pages_count(), t - srv->run_start, dl ? len : 0, manifest_line);
  fflush(stdout);
  if (dl && len) {
    HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    for (size_t at = 0; at < len;) {
      DWORD put = 0;
      if (!WriteFile(out, dl + at, (DWORD)(len - at > (1u << 20) ? (1u << 20) : len - at), &put, NULL) || !put) break;
      at += put;
    }
    DWORD put = 0;
    WriteFile(out, "\n", 1, &put, NULL);
  }
  stop_if_asked();
  /* (past the memory allowed, no more: an edit after them goes back further) */
  if (t - srv->last_ck >= CK_EVERY_MS && srv->ck_pages < srv->max_pages) { srv->ck_due = 1; gtx_bs_count = 0; }
}

extern void __real_uexit(int);
void __wrap_uexit(int code) {
  if (srv && srv->in_run) { srv->code = code; srv->in_run = 0; __builtin_longjmp(srv->jb, 1); }
  __real_uexit(code);
}
void gtx_para_arm(long id, long off, const char *path);
double gtx_resident_ms(void) { return srv ? now_ms() - srv->run_start : -1; }
static int read_command(void) {
  HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
  srv->cmdlen = 0;
  for (;;) {
    char ch; DWORD got = 0;
    if (!ReadFile(in, &ch, 1, &got, NULL) || got == 0) return 0;
    if (ch == '\n') break;
    if (ch != '\r' && srv->cmdlen + 1 < (int)sizeof srv->cmd) srv->cmd[srv->cmdlen++] = ch;
  }
  srv->cmd[srv->cmdlen] = 0;
  return 1;
}
static void resume_run(void) {
  gtx_resuming = 1; gtx_bs_count = 1024;
  maincontrol();
  finalcleanup();
  closefilesandterminate();
  fflush(stdout);
  readyalready = 0;
  if (history != 0 && history != 1) uexit(1); else uexit(0);
}
extern void desktop_manifest_restored(void);
extern void __real_mainbody(void);
void __wrap_mainbody(void) {
  if (!ar_on()) { __real_mainbody(); return; }
  HANDLE heap = HeapCreate(0, 0, 0);
  srv = HeapAlloc(heap, HEAP_ZERO_MEMORY, sizeof *srv);
  srv->heap = heap; srv->hint_ck = -1; srv->hint_off = -1;
  { LARGE_INTEGER f; QueryPerformanceFrequency(&f); srv->freq = (double)f.QuadPart; }
  { char v[8]; srv->verbose = GetEnvironmentVariableA("GTX_RESIDENT", v, sizeof v) > 0 && v[0] >= '2' ? v[0] - '0' - 1 : 0; }
  { char cnf[MAX_PATH * 3]; DWORD n = GetEnvironmentVariableA("TEXMFCNF", cnf, sizeof cnf);
    if (n > 0 && n < sizeof cnf) { norm(cnf, srv->runtime, sizeof srv->runtime); size_t k = strlen(srv->runtime);
      if (k && srv->runtime[k - 1] != '/') { srv->runtime[k] = '/'; srv->runtime[k + 1] = 0; } } }
  sections_init();
  { char v[16]; DWORD n = GetEnvironmentVariableA("GTX_RESIDENT_MB", v, sizeof v);
    srv->max_pages = (size_t)(n > 0 && n < sizeof v && atoi(v) > 0 ? atoi(v) : 1536) * 256; }
  srv->ck_due = 1; gtx_bs_count = 1;   /* (the first checkpoint: at the main loop's first turn) */
  srv->in_run = 1; srv->run_start = now_ms();
  if (__builtin_setjmp(srv->jb) == 0) __real_mainbody();
  for (;;) {
    if (srv->verbose) printf("\n@gtx stats %.1f ms of checkpoints, %d kept\n", srv->ck_ms, srv->nck);
    { const int changed = srv->code >= 0 && outputs_changed();
      printf("\n@gtx done %d %d %.1f\n", srv->code, changed, now_ms() - srv->run_start); fflush(stdout); }
    for (;;) {
      if (!read_command() || strcmp(srv->cmd, "quit") == 0) { fflush(NULL); ExitProcess(0); }
      if (strncmp(srv->cmd, "run", 3) == 0 || strncmp(srv->cmd, "full", 4) == 0) break;
    }
    double t0 = now_ms();
    const int full = strncmp(srv->cmd, "full", 4) == 0;
    int c = srv->nck ? choose(full) : -1;
    double t1 = now_ms();
    if (c < 0) { printf("\n@gtx stale%s\n", srv->why); fflush(NULL); ExitProcess(3); }
    restore(c);
    desktop_manifest_restored();
    /* ("run <id> <offset> <path>": the edit, whose paragraph's lines go out as soon as TeX broke
     * them, desktop-para.h; armed after the restore, which brings back the hook's state as it was) */
    /* ("run <id> <offset> <hint> <path>": also a checkpoint before the line at <hint>, see hint_due) */
    { long id, off, hint; int n = 0; const char *a = srv->cmd + (full ? 4 : 3);
      srv->hint_off = -1;
      if (sscanf(a, " %ld %ld %ld %n", &id, &off, &hint, &n) == 3 && n > 0 && a[n]) {
        gtx_para_arm(id, off, a + n);
        /* (none when the run resumes from that checkpoint already: the same paragraph's next key) */
        if (!(c == srv->hint_ck && hint == srv->hint_ck_off && strcmp(srv->hint_path, a + n) == 0)) {
          snprintf(srv->hint_path, sizeof srv->hint_path, "%s", a + n);
          srv->hint_off = srv->hint_ck_off = hint; srv->hint_ck = -1;
        }
      } else gtx_para_arm(0, -1, NULL);
      gtx_hint_armed = srv->hint_off >= 0; }
    printf("\n@gtx from %d %d %.1f\n", c, srv->ck[c].pages, now_ms() - t0);
    if (srv->verbose) printf("\n@gtx restore %.1f ms to choose, %.1f in all, %zu pages\n", t1 - t0, now_ms() - t0, srv->restored);
    fflush(stdout);
    srv->in_run = 1; srv->ck_ms = 0; srv->run_start = srv->last_ck = now_ms();
    if (__builtin_setjmp(srv->jb) == 0) resume_run();
  }
}
#else
void gtx_resident_shipped(const char *manifest_line) { (void)manifest_line; }
#endif
