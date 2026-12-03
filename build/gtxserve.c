/* gtxserve.c -- checkpointing preview server for web2c pdfTeX (GooseTeX live-preview study).
 *
 * Enabled by GTX_SERVE=<state dir>. A run then:
 *   - writes every output file (log, pdf, aux, \openout streams) to a private, write-once file
 *     <dir>/r<run>-<n>-<name>; at exit these are hard-linked to their real names (the PDF only if
 *     the run did not stop with a fatal error). No file is ever rewritten, so a checkpoint's view
 *     of the outputs stays valid;
 *   - tracks every TeX text input (real path, read position);
 *   - checkpoints after every shipped page, and when TeX \openin's "gtx-ckpt" (the driver's
 *     begindocument/end hook) or "gtx-ckpt-pre" (begindocument/before: the state before the .aux
 *     is read, from which a refresh run re-reads changed .aux/.toc files): it forks a copy of
 *     itself that parks on <dir>/ck-<pid>.fifo, holding TeX's whole state.
 * Commands on a checkpoint's FIFO:
 *   go <run> <edited path|-> <offset> <previews> [<hint path> <hint offset>]
 *        fork a new run <run> from this state: inputs get fresh FILEs on the (edited) files at the
 *        saved positions, outputs get private copies of their prefixes, TeX continues. With
 *        <previews> > 0 it forks a preview process (close_files_and_terminate, linked to
 *        <dir>/preview-<run>-<i>.pdf) right after the page that holds the edited paragraph ships
 *        (found through SyncTeX-style tag/line fields in the page's nodes), and one best-effort
 *        preview if that page has not shipped 3 pages after the edit; the run goes on. With a hint,
 *        the run also checkpoints just before reading the line at <hint offset> (the start of the
 *        paragraph being edited), so the next edit there restarts from that paragraph.
 *   quit
 * Events go to the FIFO <dir>/events, one line each, prefixed "@<ms>" (CLOCK_MONOTONIC):
 *   ckpt <run> <pid> <pages> <kind>        (inputs in <dir>/ck-<pid>.info: "r <path> <pos>")
 *   resumed <run> <pid>   page <run> <n>   finishing <run> <i>   preview <run> <i> <path> <pages>
 *   done <run> <history>   prepared <run> (a "prepare" run: stopped at its hint, publishes nothing)
 * GTX_PRELOAD_MAP=1 reads the font map file before the begindoc checkpoint, so that snapshot
 * already holds it (otherwise the first shipout of every run resumed from it reads it); 2: before
 * the first GTX_HINTS ("pre") checkpoint already.
 * Previews skip libpdffinish (memory cleanup only); once the first preview is forked the run
 * lowers its priority (nice 10) so previews get the CPU; resumed runs reset it.
 * Link with -Wl,--wrap=open_input,--wrap=open_output,--wrap=close_file,--wrap=input_line,
 * --wrap=removepdffile,--wrap=libpdffinish; pdftex0.c calls gtx_after_shipout() at the end of
 * ship_out. Font embedding cache: gtxfontcache.c (GTX_FONTCACHE).
 * Display lists (GTX_DL=1, gtxdl.c): each preview and finished run also writes the list of its
 * pages' display lists, <dir>/dl-<run>-<idx>.txt (idx 0: the finished run), and sends
 *   dl <run> <idx> <manifest> <pages>
 * a preview before it starts finishing its PDF.
 */
#define _GNU_SOURCE
#define EXTERN extern
#include "pdftexd.h"
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdio_ext.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/resource.h>
#include <sys/types.h>
#include <dirent.h>
#include <time.h>
#include <unistd.h>
#undef link  /* cpascal.h maps it to link_var */

extern boolean __real_open_input(FILE **f_ptr, int filefmt, const_string fopen_mode);
extern boolean __real_open_output(FILE **f_ptr, const_string fopen_mode);
extern void __real_close_file(FILE *f);
extern boolean __real_input_line(FILE *f);
extern void __real_removepdffile(void);
extern void __real_libpdffinish(void);
extern void __real_synctexstartinput(void);
extern void fm_read_info(void);
extern void gtx_dl_begin_page(void), gtx_dl_end_page(int);
extern int gtx_dl_manifest(const char *, int), gtx_dl_enabled(void);
static void dl_publish(int idx);

#define MAXF 4096
typedef struct {
  FILE *f;
  char path[PATH_MAX];    /* real path (reads: realpath; writes: physical cwd + name) */
  char priv[PATH_MAX];    /* writes: the private file this run writes */
  int write, open;
  long pos;               /* reads: position at close / at the last fork; writes: size */
  dev_t dev; ino_t ino;   /* reads: the inode read (an edit replaces the file: new inode) */
  off_t size; long long mtime_ns;  /* reads: and its size/mtime when opened (in-place rewrites) */
} tfile;

static tfile tf[MAXF];
static int ntf;
static int serving;
static char dir[PATH_MAX];
static int run_id;
static int nout;              /* private output files made by this run */
static int pages;             /* pages shipped (whole document) */
static char edit_path[PATH_MAX];
static long edit_off = -1;
static int npreviews, after_edit, previews_made;
static int is_preview, preview_idx;
static int pdf_removed;
static long edit_line = -1;   /* 1-based lines of the edited paragraph in the edited file */
static long edit_end_line = -1;
#define MAXTAG 65536
static int tag_entry[MAXTAG];  /* SyncTeX tag -> 1 + tfile index (when SyncTeX itself is on) */
static int exact_done, fallback_done;
static int page_has_edit;     /* set before a shipout: 2 = the page holds the edited line and
                                 later text (the edit is on it), 1 = the edited line but nothing
                                 later (the line may continue on the next page) */
static int preview_next;      /* make the next page's preview the exact one */
static char hint_path[PATH_MAX];
static long hint_off = -1;
static int prepare_only;  /* "go ... -1 <hint>": run up to the hint checkpoint, then stop */
/* GTX_HINTS="<path> <off> <off> ..." (the cold run only): also checkpoint ("pre") before the lines
   at these offsets, e.g. in the preamble, where \title and the abstract live in many papers:
   without them an edit there could only restart from scratch */
#define MAXHINTS 64
static long hint_list[MAXHINTS];
static int nhint_list, ihint_list;
static int hint_from_list;
/* every read-only regular file descriptor and its offset at the last fork point: image and
   font files pdfTeX keeps open (e.g. a PNG between \includegraphics and its shipout) */
#define MAXFD 1024
static struct { int fd; off_t off; } fds[MAXFD];
static int nfds;

static double now_ms(void) {  /* CLOCK_MONOTONIC, the clock of Python's time.monotonic() */
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

static void event(const char *fmt, ...) {
  if (!serving) return;
  char p[PATH_MAX + 16], line[PATH_MAX + 96];
  snprintf(p, sizeof p, "%s/events", dir);
  va_list ap;
  va_start(ap, fmt);
  int n = snprintf(line, sizeof line, "@%.3f ", now_ms());
  n += vsnprintf(line + n, sizeof line - 1 - n, fmt, ap);
  va_end(ap);
  line[n++] = '\n';
  int fd = open(p, O_WRONLY | O_NONBLOCK);
  if (fd >= 0) { if (write(fd, line, n) < 0) {} close(fd); }
}

static void fatal(const char *what) {
  char p[PATH_MAX + 16];
  snprintf(p, sizeof p, "%s/errors", dir);
  FILE *e = fopen(p, "a");
  if (e) { fprintf(e, "run %d pid %d: %s (%s)\n", run_id, (int)getpid(), what, strerror(errno)); fclose(e); }
  event("done %d 3", run_id);
  _exit(5);
}

static void abspath(const char *name, char *out) {
  if (name[0] == '/') { snprintf(out, PATH_MAX, "%s", name); return; }
  char cwd[PATH_MAX];
  if (!getcwd(cwd, sizeof cwd)) cwd[0] = 0;  /* physical path, like realpath() */
  while (name[0] == '.' && name[1] == '/') name += 2;
  snprintf(out, PATH_MAX, "%s/%s", cwd, name);
}

static tfile *find_write(const char *path) {  /* latest write entry for path */
  for (int i = ntf - 1; i >= 0; i--)
    if (tf[i].write && strcmp(tf[i].path, path) == 0) return &tf[i];
  return NULL;
}

static tfile *new_entry(void) {
  if (ntf >= MAXF) fatal("too many files");
  tfile *t = &tf[ntf++];
  memset(t, 0, sizeof *t);
  return t;
}

static const char *base_of(const char *p) {
  const char *b = strrchr(p, '/');
  return b ? b + 1 : p;
}

static void checkpoint(const char *kind);
static int edit_passed(void);

boolean __wrap_open_input(FILE **f_ptr, int filefmt, const_string fopen_mode) {
  if (serving && strncmp(base_of((char *)nameoffile + 1), "gtx-ckpt", 8) == 0) {
    /* the driver's \openin of gtx-ckpt (begindocument/end) or gtx-ckpt-pre
       (begindocument/before, i.e. before the .aux is read): checkpoint, "no such file" */
    *f_ptr = NULL;
    if (strstr(base_of((char *)nameoffile + 1), "-pre")) {
      checkpoint("prebegin");
      return 0;
    }
    /* the edit was in the preamble (\title, the abstract, a macro): no page holds its lines,
       so preview the first page that ships */
    if (edit_off >= 0 && edit_passed()) edit_line = -1;
    if (getenv("GTX_PRELOAD_MAP") && atoi(getenv("GTX_PRELOAD_MAP"))) fm_read_info();
    checkpoint("begindoc");
    return 0;
  }
  char path[PATH_MAX];
  boolean ok = 0;
  if (serving && filefmt == kpse_tex_format) {
    /* written earlier in this run (e.g. \jobname.aux read back at \end{document}): read this
       run's private version, even if no such file exists on disk yet (a fresh checkout) */
    abspath((char *)nameoffile + 1, path);
    tfile *w = find_write(path);
    if (w && (*f_ptr = fopen(w->priv, fopen_mode)) != NULL) ok = 1;
  }
  if (!ok) ok = __real_open_input(f_ptr, filefmt, fopen_mode);
  if (!serving || !ok || filefmt != kpse_tex_format) return ok;
  if (!realpath((char *)nameoffile + 1, path)) abspath((char *)nameoffile + 1, path);
  tfile *w = find_write(path);
  if (w && strcmp(w->priv, path) != 0) {  /* found on disk, but this run wrote it: read ours */
    FILE *g = fopen(w->priv, fopen_mode);
    if (g) { fclose(*f_ptr); *f_ptr = g; }
  }
  tfile *t = new_entry();
  t->f = *f_ptr; t->open = 1; t->write = 0;
  snprintf(t->path, PATH_MAX, "%s", path);
  struct stat st;
  if (fstat(fileno(*f_ptr), &st) == 0) {
    t->dev = st.st_dev; t->ino = st.st_ino; t->size = st.st_size;
    t->mtime_ns = st.st_mtim.tv_sec * 1000000000LL + st.st_mtim.tv_nsec;
  }
  return ok;
}

boolean __wrap_open_output(FILE **f_ptr, const_string fopen_mode) {
  if (!serving) return __real_open_output(f_ptr, fopen_mode);
  const char *name = (char *)nameoffile + 1;
  tfile *t = new_entry();
  abspath(name, t->path);
  snprintf(t->priv, PATH_MAX, "%s/r%d-%d-%s", dir, run_id, nout++, base_of(name));
  *f_ptr = fopen(t->priv, fopen_mode);
  if (!*f_ptr) { ntf--; return 0; }
  t->f = *f_ptr; t->open = 1; t->write = 1;
  return 1;
}

void __wrap_close_file(FILE *f) {
  if (serving && f) {
    for (int i = ntf - 1; i >= 0; i--)
      if (tf[i].open && tf[i].f == f) {
        if (!tf[i].write) tf[i].pos = ftell(f);
        tf[i].open = 0;
        break;
      }
  }
  __real_close_file(f);
}

/* pdfTeX deletes the PDF after a fatal error: here that would delete the previous run's
   published PDF. Just remember it; publish() then leaves the old PDF in place. */
void __wrap_removepdffile(void) {
  if (serving) { pdf_removed = 1; return; }
  __real_removepdffile();
}

/* With SyncTeX off, pdfTeX still stores the current input's tag and line in every node of 4+
   words, but the tag stays 0. Give each input level a tag of our own: 1 + its tfile index. */
void __wrap_synctexstartinput(void) {
  __real_synctexstartinput();
  if (!serving) return;
  for (int i = ntf - 1; i >= 0; i--)
    if (!tf[i].write && tf[i].open && inputfile[curinput.indexfield] == tf[i].f) {
      int tag = curinput.synctextagfield;
      if (tag == 0) curinput.synctextagfield = -(i + 1);  /* SyncTeX off: our own tag */
      else if (tag > 0 && tag < MAXTAG) tag_entry[tag] = i + 1;  /* SyncTeX on: keep its tag */
      break;
    }
}

static int entry_of_tag(int tag) {  /* 1 + tfile index, or 0 */
  if (tag < 0 && -tag <= ntf) return -tag;
  if (tag > 0 && tag < MAXTAG) return tag_entry[tag];
  return 0;
}

/* Does the box tree hold a node made while reading the edited source line? Glue, kern, math
   and penalty nodes carry the line they were read on (interword glue: the exact source line);
   box nodes only the line where their paragraph ended, so they are only descended into. */
static void scan_page(halfword p, int depth, int *on_line, int *later) {
  for (; p != -0xFFFFFFF && depth < 200; p = zmem[p].hh.v.RH) {
    if (p >= himemmin) continue;  /* character node: no tag */
    int type = zmem[p].hh.b0;
    if (type == 0 || type == 1) {  /* hlist, vlist */
      scan_page(zmem[p + 5].hh.v.RH, depth + 1, on_line, later);
    } else if (type >= 9 && type <= 12) {  /* math, glue, kern, penalty: 4-word nodes */
      int e = entry_of_tag(zmem[p + 2].cint), line = zmem[p + 3].cint;
      if (e && strcmp(tf[e - 1].path, edit_path) == 0) {
        if (line == edit_line) *on_line = 1;
        else if (line > edit_line && *on_line) *later = 1;  /* later text after it on the page */
      }
    }
  }
}

void gtx_before_shipout(halfword p) {
  gtx_dl_begin_page();
  page_has_edit = 0;
  if (!serving || is_preview || edit_line < 0 || exact_done || npreviews <= 0) return;
  int on_line = 0, later = 0;
  scan_page(p, 0, &on_line, &later);
  page_has_edit = on_line ? (later ? 2 : 1) : 0;
}

/* close_files_and_terminate ends with libpdffinish(), which only frees memory (the font map
   tree alone costs ~30% of a preview's finishing time): a preview exits right after. */
void __wrap_libpdffinish(void) {
  if (serving && is_preview) return;
  __real_libpdffinish();
}

/* TeX reads every input line through here: take the cursor checkpoint before the line that
   starts at or after hint_off in hint_path. */
boolean __wrap_input_line(FILE *f) {
  if (serving && hint_off >= 0 && !is_preview) {
    for (int i = ntf - 1; i >= 0; i--) {
      if (tf[i].f != f || !tf[i].open || tf[i].write) continue;
      long pos = ftell(f);
      if (strcmp(tf[i].path, hint_path) == 0 && pos >= hint_off) {
        int listed = hint_from_list;
        hint_off = -1;
        hint_from_list = 0;
        while (listed && ihint_list < nhint_list) {  /* the next listed offset past this line */
          long o = hint_list[ihint_list++];
          if (o > pos) { hint_off = o; hint_from_list = 1; break; }
        }
        /* GTX_PRELOAD_MAP=2: read the font map before the preamble checkpoints, not at
           \begin{document} (~200 ms less for every edit that resumes from one). Only an
           unprefixed \pdfmapfile/\pdfmapline after this point would see a difference. */
        if (listed && getenv("GTX_PRELOAD_MAP") && atoi(getenv("GTX_PRELOAD_MAP")) >= 2) fm_read_info();
        checkpoint(listed ? "pre" : "hint");
        if (prepare_only) { event("prepared %d", run_id); _exit(0); }  /* only had to get here */
        f = tf[i].f;  /* a run resumed from here has a fresh FILE for this input */
      }
      break;
    }
  }
  return __real_input_line(f);
}

/* The coordinator writes the newest run id to <dir>/latest before resuming it: an older run
   that is still finishing must not publish over a newer one. */
/* display-list mode: previews are page lists only, unless GTX_PREVIEW_PDF=1 */
static int more_pages;   /* pages after the edited one still to publish */
static int preview_pdfs(void) {
  const char *e = getenv("GTX_PREVIEW_PDF");
  return e && *e == '1';
}

static int superseded(void) {
  char p[PATH_MAX + 16];
  snprintf(p, sizeof p, "%s/latest", dir);
  FILE *f = fopen(p, "r");
  int latest = -1;
  if (f) { if (fscanf(f, "%d", &latest) != 1) latest = -1; fclose(f); }
  return latest > run_id;
}

static int is_pdf(const char *p) {
  size_t n = strlen(p);
  return n > 4 && strcmp(p + n - 4, ".pdf") == 0;
}

/* Link this run's outputs to their real names (not a PDF from a fatal-error run). */
static void publish(void) {
  if (superseded()) return;
  int bad_pdf = pdf_removed || history == 3;  /* 3 = fatal_error_stop */
  for (int i = 0; i < ntf; i++) {
    if (!tf[i].write) continue;
    if (tf[i].open && tf[i].f) fflush(tf[i].f);
    if (find_write(tf[i].path) != &tf[i]) continue;  /* superseded by a later open */
    if (bad_pdf && is_pdf(tf[i].path)) continue;
    char tmp[PATH_MAX + 16];
    snprintf(tmp, sizeof tmp, "%s.gtxtmp", tf[i].path);
    unlink(tmp);
    if (link(tf[i].priv, tmp) == 0) rename(tmp, tf[i].path);  /* atomic replace */
  }
}

static void at_exit(void) {
  if (!serving) return;
  if (is_preview) {
    for (int i = 0; i < ntf; i++) {
      if (!tf[i].write || !is_pdf(tf[i].path) || find_write(tf[i].path) != &tf[i]) continue;
      if (tf[i].open && tf[i].f) fflush(tf[i].f);
      char p[PATH_MAX + 48];
      snprintf(p, sizeof p, "%s/preview-%d-%d.pdf", dir, run_id, preview_idx);
      unlink(p);
      if (link(tf[i].priv, p) != 0) {}
      if (history != 3 && !pdf_removed && !superseded())
        event("preview %d %d %s %d", run_id, preview_idx, p, pages);
    }
    return;
  }
  if (prepare_only) { event("prepared %d", run_id); return; }  /* never publishes */
  if (history != 3 && !superseded()) dl_publish(0);
  publish();
  event("done %d %d", run_id, (int)history);
}

/* Before a fork: flush outputs, record every open file's position, and the kernel offset of
   every read-only regular file descriptor (the running process will move those offsets). */
static void save_positions(void) {
  for (int i = 0; i < ntf; i++) {
    if (!tf[i].open || !tf[i].f) continue;
    if (tf[i].write) fflush(tf[i].f);
    tf[i].pos = ftell(tf[i].f);
  }
  fflush(stdout);
  nfds = 0;
  DIR *d = opendir("/proc/self/fd");
  if (!d) return;
  struct dirent *e;
  while ((e = readdir(d))) {
    if (nfds >= MAXFD) fatal("too many open files to snapshot");
    int fd = atoi(e->d_name);
    if (e->d_name[0] < '0' || e->d_name[0] > '9' || fd == dirfd(d)) continue;
    struct stat st;
    int fl = fcntl(fd, F_GETFL);
    if (fl < 0 || (fl & O_ACCMODE) != O_RDONLY || fstat(fd, &st) || !S_ISREG(st.st_mode)) continue;
    fds[nfds].fd = fd;
    fds[nfds].off = lseek(fd, 0, SEEK_CUR);
    nfds++;
  }
  closedir(d);
}

/* In a forked child: give every read-only file descriptor its own open file description at
   the saved offset, so reads here don't move the offsets of the process we came from. Any
   stdio buffer on top stays valid: these files (images, fonts) do not change. */
static void privatize_fds(void) {
  for (int i = 0; i < nfds; i++) {
    char link[64];
    snprintf(link, sizeof link, "/proc/self/fd/%d", fds[i].fd);
    int nfd = open(link, O_RDONLY);  /* a new description of the same inode */
    if (nfd < 0) fatal("cannot reopen a read-only file");
    dup2(nfd, fds[i].fd);
    close(nfd);
    lseek(fds[i].fd, fds[i].off, SEEK_SET);
  }
}

/* In a forked child: give every open output file a private copy of its prefix, so the child
   and the process it was forked from never write the same file. */
static void privatize_outputs(const char *tag) {
  nout = 0;
  for (int i = 0; i < ntf; i++) {
    tfile *t = &tf[i];
    if (!t->open || !t->f || !t->write) continue;
    char priv[PATH_MAX];
    snprintf(priv, sizeof priv, "%s/%s%d-%d-%s", dir, tag, run_id, nout++, base_of(t->path));
    int fd = open(priv, O_RDWR | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) fatal("cannot create private output");
    /* the parent's private file is write-once and never renamed: copy its prefix */
    int in = open(t->priv, O_RDONLY);
    loff_t in_off = 0, out_off = 0;
    long left = t->pos;
    while (in >= 0 && left > 0) {
      ssize_t c = copy_file_range(in, &in_off, fd, &out_off, left, 0);
      if (c <= 0) break;
      left -= c;
    }
    if (in >= 0) close(in);
    if (left > 0) fatal("short copy of an output prefix");
    dup2(fd, fileno(t->f));
    close(fd);
    lseek(fileno(t->f), t->pos, SEEK_SET);
    snprintf(t->priv, PATH_MAX, "%s", priv);
  }
}

/* Continue as run <r> in this freshly forked process. Every open input gets a fresh FILE on
   the current file at the saved position (reusing the old FILE is unsafe: glibc may serve
   stale buffered bytes after a seek), and TeX's file tables are repointed to it. */
static void resume(int r) {
  run_id = r;
  setpriority(PRIO_PROCESS, 0, 0);  /* the run we were forked from may have lowered it */
  privatize_fds();
  for (int i = 0; i < ntf; i++) {
    tfile *t = &tf[i];
    if (!t->open || !t->f || t->write) continue;
    FILE *nf = fopen(t->path, FOPEN_RBIN_MODE);
    if (!nf) fatal("cannot reopen an input");
    struct stat st;
    if (fstat(fileno(nf), &st) == 0) {
      t->dev = st.st_dev; t->ino = st.st_ino; t->size = st.st_size;
      t->mtime_ns = st.st_mtim.tv_sec * 1000000000LL + st.st_mtim.tv_nsec;
    }
    if (fseek(nf, t->pos, SEEK_SET) != 0) fatal("cannot seek an input");
    for (int k = 0; k < maxinopen; k++)
      if (inputfile[k] == t->f) inputfile[k] = nf;
    for (int k = 0; k < 16; k++)
      if (readfile[k] == t->f) readfile[k] = nf;
    /* retire the old FILE without touching the file description it shares: put /dev/null
       under it first (an fclose on the real file would lseek it), then close it */
    int nul = open("/dev/null", O_RDONLY);
    if (nul >= 0) { dup2(nul, fileno(t->f)); close(nul); fclose(t->f); }
    t->f = nf;
  }
  privatize_outputs("r");
}

/* Park this process as a checkpoint; returns only in a resumed run. */
static void park(const char *kind) {
  char fifo[PATH_MAX + 32], info[PATH_MAX + 32], tmp[PATH_MAX + 40];
  pid_t me = getpid();
  snprintf(fifo, sizeof fifo, "%s/ck-%d.fifo", dir, me);
  snprintf(info, sizeof info, "%s/ck-%d.info", dir, me);
  snprintf(tmp, sizeof tmp, "%s.tmp", info);
  mkfifo(fifo, 0600);
  FILE *f = fopen(tmp, "w");
  if (f) {
    fprintf(f, "run %d\npages %d\nkind %s\n", run_id, pages, kind);
    for (int i = 0; i < ntf; i++)
      if (!tf[i].write)
        fprintf(f, "r %s %ld %lu %lu %lld %lld\n", tf[i].path, tf[i].pos, (unsigned long)tf[i].dev,
                (unsigned long)tf[i].ino, (long long)tf[i].size, tf[i].mtime_ns);
    fclose(f);
    rename(tmp, info);
  }
  event("ckpt %d %d %d %s", run_id, (int)me, pages, kind);
  for (;;) {
    FILE *c = fopen(fifo, "r");
    if (!c) _exit(1);
    char line[2 * PATH_MAX + 64];
    while (fgets(line, sizeof line, c)) {
      int r, np = 0; long off = -1, hoff = -1;
      char path[PATH_MAX], hpath[PATH_MAX] = "-";
      if (strncmp(line, "quit", 4) == 0) { unlink(fifo); unlink(info); _exit(0); }
      if (sscanf(line, "go %d %s %ld %d %s %ld", &r, path, &off, &np, hpath, &hoff) >= 4) {
        pid_t k = fork();
        if (k == 0) {
          fclose(c);
          if (strcmp(path, "-") == 0) { edit_path[0] = 0; edit_off = -1; }
          else { snprintf(edit_path, sizeof edit_path, "%s", path); edit_off = off; }
          edit_line = edit_end_line = -1;
          exact_done = fallback_done = 0; preview_next = 0; more_pages = 0;
          if (edit_off >= 0) {  /* lines of the edited paragraph in the new text */
            FILE *ef = fopen(edit_path, "rb");
            if (ef) {
              long ln = 1, k = 0; int ch, blank = 0;
              for (; k < edit_off && (ch = getc(ef)) != EOF; k++) if (ch == '\n') ln++;
              edit_line = ln;
              while ((ch = getc(ef)) != EOF) {  /* up to the next blank line */
                if (ch == '\n') { ln++; if (blank) break; blank = 1; }
                else if (ch != ' ' && ch != '\t' && ch != '\r') blank = 0;
              }
              edit_end_line = ln;
              fclose(ef);
            }
          }
          prepare_only = np < 0;
          nhint_list = ihint_list = 0; hint_from_list = 0;
          npreviews = np > 0 ? np : 0; after_edit = 0; previews_made = 0;
          hint_off = -1;
          if (strcmp(hpath, "-") != 0 && hoff >= 0) {
            snprintf(hint_path, sizeof hint_path, "%s", hpath); hint_off = hoff;
            for (int i = 0; i < ntf; i++)  /* already there (resumed from that checkpoint) */
              if (!tf[i].write && tf[i].open && strcmp(tf[i].path, hpath) == 0 && tf[i].pos >= hoff)
                hint_off = -1;
          }
          resume(r);
          event("resumed %d %d", r, (int)getpid());
          return;  /* back into TeX */
        }
      }
    }
    fclose(c);
  }
}

static void checkpoint(const char *kind) {
  if (!serving || is_preview) return;
  save_positions();
  pid_t k = fork();
  if (k == 0) park(kind);   /* returns only as a resumed run */
}

static int edit_passed(void) {
  if (edit_off < 0) return 1;
  for (int i = ntf - 1; i >= 0; i--) {
    tfile *t = &tf[i];
    if (t->write || strcmp(t->path, edit_path) != 0) continue;
    long p = t->open ? ftell(t->f) : t->pos;
    if (p > edit_off) return 1;
  }
  return 0;
}

/* the display list of this lineage's pages 1..pages: <dir>/dl-<run>-<idx>.txt, event "dl" */
static void dl_publish(int idx) {
  if (!gtx_dl_enabled()) return;
  char p[PATH_MAX + 48];
  snprintf(p, sizeof p, "%s/dl-%d-%d.txt", dir, run_id, idx);
  if (gtx_dl_manifest(p, pages) == 0) event("dl %d %d %s %d", run_id, idx, p, pages);
}

void gtx_after_shipout(void) {
  if (!serving || is_preview) return;
  gtx_dl_end_page(pages + 1);
  pages++;
  event("page %d %d", run_id, pages);
  if (npreviews > 0 && !exact_done) {
    if (!after_edit && edit_passed()) after_edit = 1;
    else if (after_edit) after_edit++;
    /* preview the page that holds the edited paragraph as soon as it ships; if that has not
       happened 3 pages after the edit was read (the edit moved into a float, or vanished),
       make one best-effort preview and keep looking */
    int exact = after_edit && (page_has_edit == 2 || preview_next);
    int fallback = after_edit && !exact && !fallback_done && (page_has_edit == 1 || after_edit >= 3);
    if (page_has_edit == 1 && !exact) preview_next = 1;  /* the line may go on overleaf */
    if (edit_line < 0 && after_edit) exact = 1;
    if (exact || fallback) {
      if (exact) exact_done = 1; else fallback_done = 1;
      int idx = ++previews_made;
      if (gtx_dl_enabled() && !preview_pdfs()) {
        /* the editor draws the display lists: publish the page list, no PDF to finish (no
           fork, no copies of the outputs); the next pages follow, as text may flow onto them */
        if (!superseded()) dl_publish(idx);
        if (exact) more_pages = 3;
        checkpoint("page");
        return;
      }
      save_positions();
      pid_t k = fork();
      if (k == 0) {
        /* the preview keeps the run's output files (no copy on the critical path); the run,
           now background work, moves to private copies of their prefixes instead */
        is_preview = 1;
        preview_idx = idx;
        privatize_fds();
#ifdef GTX_COMPRESS_EQTB
        /* the preview needn't be small: fastest deflate (GTX_PREVIEW_LEVEL overrides) */
        zeqtb[GTX_COMPRESS_EQTB].cint = getenv("GTX_PREVIEW_LEVEL") ? atoi(getenv("GTX_PREVIEW_LEVEL")) : 1;
#endif
        if (!superseded()) dl_publish(idx);  /* the browser draws these: no PDF needed */
        event("finishing %d %d %d", run_id, idx, (int)getpid());
        closefilesandterminate();
        event("closed %d %d", run_id, idx);
        /* not exit(): glibc's fclose of input streams would lseek file descriptions this
           process shares with the run it was forked from */
        at_exit();
        _exit(0);
      }
      /* the rest of the document is background work: let the previews have the CPU */
      if (idx == 1) setpriority(PRIO_PROCESS, 0, 10);
      char tag[16];
      snprintf(tag, sizeof tag, "q%d.", idx);
      privatize_fds();
      privatize_outputs(tag);
    }
  }
  else if (more_pages > 0 && gtx_dl_enabled()) {   /* a page after the edited one */
    more_pages--;
    if (!superseded()) dl_publish(++previews_made);
  }
  checkpoint("page");
}

__attribute__((constructor)) static void gtx_serve_init(void) {
  const char *d = getenv("GTX_SERVE");
  if (!d || !*d) return;
  snprintf(dir, sizeof dir, "%s", d);
  serving = 1;
  run_id = getenv("GTX_RUN") ? atoi(getenv("GTX_RUN")) : 0;
  const char *h = getenv("GTX_HINTS");
  if (h && *h) {
    char *end;
    int k = 0;
    while (*h == ' ') h++;
    while (h[k] && h[k] != ' ') k++;
    if (k > 0 && k < PATH_MAX) {
      memcpy(hint_path, h, k); hint_path[k] = 0;
      for (h += k; nhint_list < MAXHINTS; h = end) {
        long o = strtol(h, &end, 10);
        if (end == h) break;
        hint_list[nhint_list++] = o;
      }
      if (nhint_list) { hint_off = hint_list[0]; ihint_list = 1; hint_from_list = 1; }
    }
  }
  signal(SIGCHLD, SIG_IGN);
  atexit(at_exit);
}
