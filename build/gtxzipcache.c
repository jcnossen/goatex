/* gtxzipcache.c -- content-addressed cache for pdfTeX's stream compression (writezip).
 *
 * pdfTeX re-deflates every PNG it cannot copy verbatim (alpha, 16 bit, interlaced, ...) on
 * every run, at \pdfcompresslevel (9 in TeX Live): seconds for photo-sized figures. With
 * GTX_ZIPCACHE=<dir>, __wrap_writezip collects a stream's uncompressed bytes; streams of at
 * least 8 KB (images, font programs) are looked up by a hash of their content and the level, and on a hit the stored
 * compressed bytes are written instead of deflating again. On a miss the stream is deflated
 * here with exactly pdfTeX's settings (deflateInit(level): same output as writezip, which
 * also uses Z_NO_FLUSH chunks and one Z_FINISH) and stored. Smaller streams go through
 * pdfTeX's own writezip in one call. Link with -Wl,--wrap=writezip.
 *
 * Whole PNG images: __wrap_write_png keys an image on its file (path, size, mtime) and pdfTeX's
 * image settings. The first time, every stream it writes (image data, SMask, palette) is
 * stored under that key as stream 0, 1, ...; later, if all are there, libpng's row reads are
 * skipped (__wrap_png_read_row/_image do nothing, so nothing is decoded) and each stream's
 * stored bytes are written in place of the (now meaningless) data. Dictionaries and object
 * numbers are still produced by pdfTeX itself; png_get_rowbytes returns 0 on a replay so
 * pdfTeX's per-pixel loops do nothing. Object-stream flushes inside write_png are excluded
 * (gtx_os_begin/end, called by pdftex0.c). Link with --wrap=write_png,--wrap=png_read_row,
 * --wrap=png_read_image,--wrap=png_get_rowbytes.
 */
#include "ptexlib.h"
#include "zlib.h"
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#undef read   /* web2c macros */
#undef write

#include <png.h>
#include "image.h"

extern void __real_writezip(boolean finish);
extern void __real_write_png(integer img);
extern void __real_png_read_row(png_structp p, png_bytep row, png_bytep dsp);
extern void __real_png_read_image(png_structp p, png_bytepp rows);
extern png_size_t __real_png_get_rowbytes(png_const_structrp p, png_const_inforp i);

static uint64_t img_key;
static int img_mode;     /* 0: not in write_png, 1: record streams, 2: replay streams */
static int img_stream;   /* index of the next stream of the current image */
static int saved_img_mode;

/* pdfoswriteobjstream() may flush the object stream (via writezip) in the middle of write_png:
   that stream is not part of the image. pdftex0.c calls these around it. */
void gtx_os_begin(void) { saved_img_mode = img_mode; img_mode = 0; }
void gtx_os_end(void) { img_mode = saved_img_mode; }

#define MIN_CACHED (8 * 1024)  /* font programs (~10-60 KB) included: they barely compress, deflating them is pure cost */
static unsigned char *acc;
static size_t accn, acccap;

static uint64_t hash64(const unsigned char *p, size_t n, uint64_t seed) {
  uint64_t h = seed ^ (n * 0x9e3779b97f4a7c15ull);
  size_t i = 0;
  for (; i + 8 <= n; i += 8) {
    uint64_t w;
    memcpy(&w, p + i, 8);
    h ^= w * 0x9e3779b97f4a7c15ull;
    h = (h << 27 | h >> 37) * 0xc2b2ae3d27d4eb4full;
  }
  for (; i < n; i++) { h ^= p[i]; h *= 0x100000001b3ull; }
  h ^= h >> 33; h *= 0xff51afd7ed558ccdull; h ^= h >> 33;
  return h;
}

static void emit(const unsigned char *z, size_t n) {
  if (n) {
    xfwrite((void *)z, 1, n, pdffile);
    pdflastbyte = z[n - 1];
  }
  xfflush(pdffile);
  pdfgone += n;
  pdfstreamlength = n;
}

static int read_file(const char *path, unsigned char **data, size_t *n) {
  int in = open(path, O_RDONLY);
  if (in < 0) return 0;
  struct stat st;
  int ok = 0;
  if (fstat(in, &st) == 0) {
    *data = xmalloc(st.st_size + 1);
    ok = read(in, *data, st.st_size) == st.st_size;
    *n = st.st_size;
    if (!ok) xfree(*data);
  }
  if (ok) futimens(in, NULL);  /* mark as recently used: the coordinator evicts by mtime */
  close(in);
  return ok;
}

static void write_file(const char *path, const unsigned char *z, size_t zn) {
  char tmp[4300];
  snprintf(tmp, sizeof tmp, "%s.%d", path, (int)getpid());
  int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd >= 0) {
    if (write(fd, z, zn) == (ssize_t)zn) { close(fd); rename(tmp, path); }
    else { close(fd); unlink(tmp); }
  }
}

static unsigned char *deflate_all(const unsigned char *in, size_t n, int level, size_t *zn) {
  z_stream s;
  memset(&s, 0, sizeof s);
  if (deflateInit(&s, level) != Z_OK) pdftex_fail("zlib: deflateInit() failed");
  uLong cap = deflateBound(&s, n);
  unsigned char *z = xmalloc(cap);
  s.next_in = (Bytef *)in; s.avail_in = n;
  s.next_out = z; s.avail_out = cap;
  if (deflate(&s, Z_FINISH) != Z_STREAM_END) pdftex_fail("zlib: deflate() failed");
  *zn = s.total_out;
  deflateEnd(&s);
  return z;
}

static void img_stream_path(char *p, size_t sz, const char *dir, int i) {
  snprintf(p, sz, "%s/img-%016llx-%d.z", dir, (unsigned long long)img_key, i);
}

void __wrap_writezip(boolean finish) {
  const char *dir = getenv("GTX_ZIPCACHE");
  if (!dir || !*dir) { __real_writezip(finish); return; }
  if (img_mode == 2) {  /* replaying a cached image: its data is not needed */
    if (!finish) return;
    accn = 0;
    char path[4200];
    img_stream_path(path, sizeof path, dir, img_stream++);
    unsigned char *z; size_t zn;
    if (!read_file(path, &z, &zn)) pdftex_fail("gtx image cache: lost %s", path);
    emit(z, zn);
    xfree(z);
    return;
  }
  if (accn + pdfptr > acccap) {
    acccap = (accn + pdfptr) * 2 + 65536;
    acc = xrealloc(acc, acccap);
  }
  memcpy(acc + accn, pdfbuf, pdfptr);
  accn += pdfptr;
  if (!finish) return;
  size_t n = accn;
  accn = 0;
  int level = getpdfcompresslevel();
  if (img_mode == 1) {  /* recording an image: store this stream under the image key */
    size_t zn;
    unsigned char *z = deflate_all(acc, n, level, &zn);
    emit(z, zn);
    char path[4200];
    img_stream_path(path, sizeof path, dir, img_stream++);
    write_file(path, z, zn);
    xfree(z);
    return;
  }
  if (n < MIN_CACHED) {  /* pdfTeX's writezip, fed the whole stream at once */
    eightbits *sb = pdfbuf; integer sp = pdfptr;
    pdfbuf = acc; pdfptr = (integer)n;
    __real_writezip(true);
    pdfbuf = sb; pdfptr = sp;
    return;
  }
  char path[4200];
  snprintf(path, sizeof path, "%s/%016llx-%zu-%d.z", dir,
           (unsigned long long)hash64(acc, n, 0x5eed), n, level);
  unsigned char *hit; size_t hn;
  if (read_file(path, &hit, &hn)) {
    emit(hit, hn);
    xfree(hit);
    return;
  }
  size_t zn;
  unsigned char *z = deflate_all(acc, n, level, &zn);
  emit(z, zn);
  write_file(path, z, zn);
  xfree(z);
}

void __wrap_png_read_row(png_structp p, png_bytep row, png_bytep dsp) {
  if (img_mode == 2) return;  /* replay: the stream bytes come from the cache */
  __real_png_read_row(p, row, dsp);
}

void __wrap_png_read_image(png_structp p, png_bytepp rows) {
  if (img_mode == 2) return;
  __real_png_read_image(p, rows);
}

/* replay: rows have no bytes, so pdfTeX's per-pixel loops and SMask fill do nothing */
png_size_t __wrap_png_get_rowbytes(png_const_structrp p, png_const_inforp i) {
  if (img_mode == 2) return 0;
  return __real_png_get_rowbytes(p, i);
}

void __wrap_write_png(integer img) {
  const char *dir = getenv("GTX_ZIPCACHE");
  struct stat st;
  /* level 0 writes streams raw, not through writezip: a replay could not substitute them.
     Key on the file libpng reads (opened at \includegraphics; the name may point elsewhere
     by now): size, mtime/ctime in ns, inode. */
  FILE *pf = png_ptr(img) ? (FILE *)png_get_io_ptr(png_ptr(img)) : NULL;
  if (!dir || !*dir || getpdfcompresslevel() <= 0 || !img_name(img) || !pf ||
      fstat(fileno(pf), &st) != 0) {
    __real_write_png(img);
    return;
  }
  uint64_t h = hash64((const unsigned char *)img_name(img), strlen(img_name(img)), 0x1a6e);
  long params[] = { st.st_size, st.st_mtim.tv_sec, st.st_mtim.tv_nsec, st.st_ctim.tv_sec,
                    st.st_ctim.tv_nsec, (long)st.st_ino, (long)st.st_dev, fixedimagehicolor,
                    fixedimageapplygamma, fixedgamma, fixedimagegamma, fixedpdfmajorversion,
                    fixedpdfminorversion, getpdfcompresslevel() };
  img_key = hash64((const unsigned char *)params, sizeof params, h);
  char man[4200];
  snprintf(man, sizeof man, "%s/img-%016llx.n", dir, (unsigned long long)img_key);
  unsigned char *d; size_t dn;
  int count = -1;
  if (read_file(man, &d, &dn)) { d[dn] = 0; count = atoi((char *)d); xfree(d); }
  img_mode = 1;
  if (count >= 0) {  /* replay only if every stream is still there */
    img_mode = 2;
    for (int i = 0; i < count; i++) {
      char p[4200];
      img_stream_path(p, sizeof p, dir, i);
      if (access(p, R_OK) != 0) img_mode = 1;
    }
  }
  img_stream = 0;
  int replay = img_mode == 2;
  __real_write_png(img);
  if (!replay) {
    char buf[32];
    int n = snprintf(buf, sizeof buf, "%d\n", img_stream);
    write_file(man, (unsigned char *)buf, n);
  }
  img_mode = 0;
}
