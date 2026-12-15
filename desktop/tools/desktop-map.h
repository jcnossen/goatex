/* Native counterpart to the web worker's page callbacks. The original GOATeX
   writer owns the page contents and source bases. Publish one manifest per run. */
static int desktop_pages;
static FILE *desktop_manifest;
#include "desktop-resident.h"
int desktop_pages_count(void) { return desktop_pages; }
/* (the resident engine went back to a checkpoint: before its first page, the manifest it kept is
 * cut back to nothing; after, the FILE is back at its end then) */
void desktop_manifest_restored(void) {
  if (desktop_manifest) return;
  char path[4096];
  snprintf(path, sizeof path, "%s/pages", getenv("GTX_SERVE"));
  FILE *f = fopen(path, "wb");
  if (f) fclose(f);
}

void gtx_before_shipout(halfword box) {
  (void)box;
  if (!gtx_dl_enabled()) return;
  if (desktop_pages == 0) {
    char path[4096];
    snprintf(path, sizeof path, "%s/pages", getenv("GTX_SERVE"));
    desktop_manifest = fopen(path, "wb");
    if (!desktop_manifest) { perror(path); exit(EXIT_FAILURE); }
  }
  gtx_dl_begin_page();
}

void gtx_after_shipout(void) {
  if (!desktop_manifest) return;
  gtx_dl_end_page(++desktop_pages);
  char line[8192];
  snprintf(line, sizeof line, "%s %s", gtx_dl_hash(desktop_pages), gtx_dl_srcbase(desktop_pages));
  fprintf(desktop_manifest, "%s\n", line);
  fflush(desktop_manifest);
  gtx_resident_shipped(line);
}

void gtx_os_begin(void) {}
void gtx_os_end(void) {}
