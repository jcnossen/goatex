/* gtxfontcache.c -- on-disk cache for pdfTeX's Type 1 font embedding (writet1).
 *
 * Embedding a font means reading, decrypting, subsetting and re-encrypting its .pfb: about
 * 60% of the time pdfTeX needs to finish a PDF. With GTX_FONTCACHE=<dir>, __wrap_writet1
 * keys a call on everything that determines its result (font file and its size/mtime, map
 * flags, slant/extend, encoding, the characters and glyphs marked as used) and, on a hit,
 * replays the recorded result instead of calling writet1:
 *   - the font program bytes writet1 leaves in the font buffer (fb_array),
 *   - t1_length1/2/3, and the fd_entry fields writet1 sets: ff_found, fontname, subset_tag,
 *     font_dim[], builtin_glyph_names, and the glyph names it adds to gl_tree.
 * The cache is shared by all processes of a preview server (written with tmp + rename).
 * Link with -Wl,--wrap=writet1.
 */
#include "ptexlib.h"
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#undef read   /* web2c macros */
#undef write

extern void __real_writet1(fd_entry *fd);
typedef char fb_entry;                 /* pdfTeX's font buffer (utils.c, define_array(fb)) */
extern fb_entry *fb_ptr;
extern size_t fb_limit;
extern size_t last_ptr_index;

#define MAGIC 0x31544347u /* "GCT1" */

static uint64_t h_bytes(uint64_t h, const void *p, size_t n) {
  const unsigned char *s = p;
  for (size_t i = 0; i < n; i++) { h ^= s[i]; h *= 0x100000001b3ull; }
  return h;
}
static uint64_t h_str(uint64_t h, const char *s) {
  if (!s) return h_bytes(h, "\1null", 5);
  return h_bytes(h, s, strlen(s) + 1);
}
static uint64_t h_int(uint64_t h, long v) { return h_bytes(h, &v, sizeof v); }

static uint64_t cache_key(fd_entry *fd) {
  uint64_t h = 0xcbf29ce484222325ull;
  fm_entry *fm = fd->fm;
  h = h_str(h, fm->ff_name);
  h = h_int(h, fm->type);
  h = h_int(h, fm->slant);
  h = h_int(h, fm->extend);
  h = h_str(h, fm->encname);
  h = h_str(h, fm->ps_name);
  h = h_int(h, fd->all_glyphs);
  h = h_str(h, fd->subset_tag);
  /* the font file itself */
  /* kpathsea lookups memoized per process */
  static struct { char *name, *path; } memo[512];
  static int nmemo;
  char *path = NULL;
  int hit = 0;
  for (int i = 0; i < nmemo && !hit; i++)
    if (strcmp(memo[i].name, fm->ff_name) == 0) {
      path = memo[i].path ? xstrdup(memo[i].path) : NULL;
      hit = 1;
    }
  if (!hit) {
    path = kpse_find_file(fm->ff_name, kpse_type1_format, true);
    if (nmemo < 512) {
      memo[nmemo].name = xstrdup(fm->ff_name);
      memo[nmemo].path = path ? xstrdup(path) : NULL;
      nmemo++;
    }
  }
  struct stat st;
  if (path && stat(path, &st) == 0) {
    h = h_str(h, path);
    h = h_int(h, st.st_size);
    h = h_int(h, st.st_mtime);
  } else h = h_str(h, "?");
  free(path);
  /* the characters (tx_tree) and glyph names (gl_tree) marked as used, and the encoding */
  struct avl_traverser t;
  if (fd->tx_tree) {
    for (int *p = avl_t_first(&t, fd->tx_tree); p; p = avl_t_next(&t)) h = h_int(h, *p);
  }
  h = h_str(h, "|gl");
  if (fd->gl_tree) {
    for (char *g = avl_t_first(&t, fd->gl_tree); g; g = avl_t_next(&t)) h = h_str(h, g);
  }
  h = h_str(h, "|fe");
  if (fd->fe && fd->fe->glyph_names) {
    for (int i = 0; i < 256; i++) h = h_str(h, fd->fe->glyph_names[i]);
  }
  return h;
}

/* --- tiny serializer --- */
typedef struct { unsigned char *p; size_t n, cap; } buf;
static void put(buf *b, const void *d, size_t n) {
  if (b->n + n > b->cap) { b->cap = (b->n + n) * 2 + 4096; b->p = xrealloc(b->p, b->cap); }
  memcpy(b->p + b->n, d, n); b->n += n;
}
static void put_i(buf *b, int32_t v) { put(b, &v, 4); }
static void put_s(buf *b, const char *s) {
  if (!s) { put_i(b, -1); return; }
  int32_t n = (int32_t)strlen(s); put_i(b, n); put(b, s, n);
}
typedef struct { const unsigned char *p, *end; } rd;
static int get(rd *r, void *d, size_t n) {
  if ((size_t)(r->end - r->p) < n) return 0;
  memcpy(d, r->p, n); r->p += n; return 1;
}
static int get_i(rd *r, int32_t *v) { return get(r, v, 4); }
static char *get_s(rd *r, int *ok) {
  int32_t n;
  if (!get_i(r, &n)) { *ok = 0; return NULL; }
  if (n < 0) return NULL;
  if (r->end - r->p < n) { *ok = 0; return NULL; }
  char *s = xmalloc(n + 1);
  memcpy(s, r->p, n); s[n] = 0; r->p += n;
  return s;
}

static void cache_path(char *out, size_t sz, const char *dir, uint64_t key) {
  snprintf(out, sz, "%s/%016llx.t1", dir, (unsigned long long)key);
}

static int replay(fd_entry *fd, const unsigned char *data, size_t len) {
  rd r = { data, data + len };
  int ok = 1;
  int32_t magic, l1, l2, l3, found, nfb, ng, nb;
  if (!get_i(&r, &magic) || magic != (int32_t)MAGIC) return 0;
  if (!get_i(&r, &l1) || !get_i(&r, &l2) || !get_i(&r, &l3) || !get_i(&r, &found)) return 0;
  char *fontname = get_s(&r, &ok), *tag = get_s(&r, &ok);
  intparm dims[FONT_KEYS_NUM];
  for (int k = 0; k < FONT_KEYS_NUM; k++) {
    int32_t v, s;
    if (!get_i(&r, &v) || !get_i(&r, &s)) return 0;
    dims[k].val = v; dims[k].set = s;
  }
  if (!get_i(&r, &nb)) return 0;
  char **names = NULL;
  if (nb > 0) {
    names = xtalloc(nb, char *);
    for (int i = 0; i < nb; i++) names[i] = get_s(&r, &ok);
  }
  if (!get_i(&r, &ng)) return 0;
  char **gl = xtalloc(ng > 0 ? ng : 1, char *);
  for (int i = 0; i < ng; i++) gl[i] = get_s(&r, &ok);
  if (!get_i(&r, &nfb) || r.end - r.p != nfb || !ok) return 0;
  /* all read: apply */
  t1_length1 = l1; t1_length2 = l2; t1_length3 = l3;
  fd->ff_found = found;
  if (fontname) { xfree(fd->fontname); fd->fontname = fontname; }
  if (tag) { xfree(fd->subset_tag); fd->subset_tag = tag; }
  memcpy(fd->font_dim, dims, sizeof dims);
  if (names) fd->builtin_glyph_names = names;
  for (int i = 0; i < ng; i++) {
    if (fd->gl_tree && gl[i] && !avl_find(fd->gl_tree, gl[i])) avl_probe(fd->gl_tree, gl[i]);
    else xfree(gl[i]);
  }
  xfree(gl);
  alloc_array(fb, nfb, SMALL_ARRAY_SIZE);  /* one bulk copy instead of fb_putchar per byte */
  memcpy(fb_ptr, r.p, nfb);
  fb_ptr += nfb;
  return 1;
}

static void record(fd_entry *fd, const char *path, int fb0) {
  buf b = { 0 };
  put_i(&b, MAGIC);
  put_i(&b, t1_length1); put_i(&b, t1_length2); put_i(&b, t1_length3);
  put_i(&b, fd->ff_found);
  put_s(&b, fd->fontname);
  put_s(&b, fd->subset_tag);
  for (int k = 0; k < FONT_KEYS_NUM; k++) { put_i(&b, fd->font_dim[k].val); put_i(&b, fd->font_dim[k].set); }
  if (fd->builtin_glyph_names) {
    put_i(&b, 256);
    for (int i = 0; i < 256; i++) put_s(&b, fd->builtin_glyph_names[i]);
  } else put_i(&b, 0);
  int ng = 0;
  struct avl_traverser t;
  if (fd->gl_tree) for (char *g = avl_t_first(&t, fd->gl_tree); g; g = avl_t_next(&t)) ng++;
  put_i(&b, ng);
  if (fd->gl_tree) for (char *g = avl_t_first(&t, fd->gl_tree); g; g = avl_t_next(&t)) put_s(&b, g);
  int nfb = fb_offset() - fb0;
  put_i(&b, nfb);
  put(&b, fb_array + fb0, nfb);
  char tmp[4200];
  snprintf(tmp, sizeof tmp, "%s.%d", path, (int)getpid());
  int fdo = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fdo >= 0) {
    if (write(fdo, b.p, b.n) == (ssize_t)b.n) { close(fdo); rename(tmp, path); }
    else { close(fdo); unlink(tmp); }
  }
  xfree(b.p);
}

void __wrap_writet1(fd_entry *fd) {
  const char *dir = getenv("GTX_FONTCACHE");
  if (!dir || !*dir || !fd || !fd->fm) { __real_writet1(fd); return; }
  uint64_t key = cache_key(fd);
  char path[4096];
  cache_path(path, sizeof path, dir, key);
  int fb0 = fb_offset();
  int in = open(path, O_RDONLY);
  if (in >= 0) {
    struct stat st;
    if (fstat(in, &st) == 0 && st.st_size > 0) {
      unsigned char *data = xmalloc(st.st_size);
      if (read(in, data, st.st_size) == st.st_size && fb0 == 0 && replay(fd, data, st.st_size)) {
        close(in); xfree(data); return;
      }
      xfree(data);
    }
    close(in);
  }
  __real_writet1(fd);
  if (fd->ff_found && fb0 == 0) record(fd, path, fb0);
}
