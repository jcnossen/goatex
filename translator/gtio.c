/* GooseTeX I/O shim: the few file primitives tex.p needs, by integer handle.
   Handle 0 is the terminal input, 1 the terminal output.

   File names arrive as Knuth's padded name_of_file ("TeXfonts:cmr10.tfm   ").
   The area prefixes TeXinputs:, TeXfonts:, TeXformats: are stripped and the
   name is searched in the directories of $GT_PATH (colon-separated, default
   "."), as given and then lowercased. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ctype.h>
#include <stdint.h>

/* Goose's sl_u8, which it declares under #pragma pack(1): on wasm32 that is
   12 bytes (pointer + int64, no padding), not the 16 of a plain struct. */
#pragma pack(push, 1)
typedef struct { const uint8_t *data; int64_t len; } gt_slice;
#pragma pack(pop)

#define MAXF 64
static FILE *files[MAXF];

static void init_std(void) {
    if (!files[0]) { files[0] = stdin; files[1] = stdout; }
}

static int alloc_handle(FILE *f) {
    for (int i = 2; i < MAXF; i++)
        if (!files[i]) { files[i] = f; return i; }
    fclose(f);
    return -1;
}

static FILE *try_open(const char *dir, const char *name, const char *mode) {
    char path[4096];
    if (dir && *dir) snprintf(path, sizeof path, "%s/%s", dir, name);
    else snprintf(path, sizeof path, "%s", name);
    return fopen(path, mode);
}

int32_t gt_open(gt_slice name, int32_t mode) {
    init_std();
    char buf[1024];
    int64_t n = name.len;
    if (n > (int64_t)sizeof buf - 1) n = sizeof buf - 1;
    memcpy(buf, name.data, (size_t)n);
    while (n > 0 && buf[n - 1] == ' ') n--;
    buf[n] = 0;
    if (strcmp(buf, "TTY:") == 0) return mode ? 1 : 0;
    const char *nm = buf;
    const char *areas[] = {"TeXinputs:", "TeXfonts:", "TeXformats:"};
    for (int i = 0; i < 3; i++) {
        size_t l = strlen(areas[i]);
        if (strncmp(nm, areas[i], l) == 0) { nm += l; break; }
    }
    if (mode) {
        FILE *f = fopen(nm, "wb");
        return f ? alloc_handle(f) : -1;
    }
    char lower[1024];
    size_t k;
    for (k = 0; nm[k] && k < sizeof lower - 1; k++) lower[k] = (char)tolower((unsigned char)nm[k]);
    lower[k] = 0;
    const char *gp = getenv("GT_PATH");
    if (!gp || !*gp) gp = ".";
    char dirs[4096];
    snprintf(dirs, sizeof dirs, "%s", gp);
    for (char *d = strtok(dirs, ":"); d; d = strtok(NULL, ":")) {
        FILE *f = try_open(d, nm, "rb");
        if (!f) f = try_open(d, lower, "rb");
        if (f) return alloc_handle(f);
    }
    return -1;
}

void gt_close(int32_t h) {
    if (h >= 2 && h < MAXF && files[h]) { fclose(files[h]); files[h] = NULL; }
}

static char *cmdline; static size_t cmdpos, cmdlen;
void gt_set_cmdline(gt_slice s) {
    cmdline = malloc((size_t)s.len + 1);
    memcpy(cmdline, s.data, (size_t)s.len);
    cmdline[s.len] = 10;
    cmdlen = (size_t)s.len + 1;
    cmdpos = 0;
}

int32_t gt_getc(int32_t h) {
    init_std();
    if (h == 0 && cmdpos < cmdlen) return (unsigned char)cmdline[cmdpos++];
    FILE *f = files[h];
    int c = getc(f);
    if (c == '\r') {
        int d = getc(f);
        if (d != '\n' && d != EOF) ungetc(d, f);
        c = '\n';
    }
    return c == EOF ? -1 : c;
}

int32_t gt_getb(int32_t h) {
    int c = getc(files[h]);
    return c == EOF ? -1 : c;
}

int32_t gt_get_i32(int32_t h) {
    int32_t v = 0;
    if (fread(&v, 4, 1, files[h]) != 1) return 0;
    return v;
}

uint8_t gt_at_eof(int32_t h) {
    FILE *f = files[h];
    int c = getc(f);
    if (c == EOF) return 1;
    ungetc(c, f);
    return 0;
}

void gt_putc(int32_t h, int32_t c) { init_std(); putc(c, files[h]); }
void gt_puti(int32_t h, int32_t v) { init_std(); fprintf(files[h], "%d", v); }
void gt_put_i32(int32_t h, int32_t v) { fwrite(&v, 4, 1, files[h]); }
void gt_puts(int32_t h, gt_slice s) { init_std(); fwrite(s.data, 1, (size_t)s.len, files[h]); }
void gt_flush(int32_t h) { init_std(); fflush(files[h]); }
void gt_exit(void) { fflush(NULL); exit(0); }

double gt_gr_get(int32_t rh, int32_t lh) {
    uint64_t u = (uint64_t)(uint32_t)rh | ((uint64_t)(uint32_t)lh << 32);
    double g;
    memcpy(&g, &u, 8);
    return g;
}
static uint64_t gbits(double g) { uint64_t u; memcpy(&u, &g, 8); return u; }
int32_t gt_gr_rh(double g) { return (int32_t)(uint32_t)gbits(g); }
int32_t gt_gr_lh(double g) { return (int32_t)(uint32_t)(gbits(g) >> 32); }
