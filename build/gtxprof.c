/* gtxprof.c -- TeX-level profiler for web2c pdfTeX (GooseTeX JIT study).
 *
 * Linked into pdftex, with one hook added at the top of macrocall() in pdftex0.c:
 *     gtx_macro(curcs, curchr);
 * Enabled when GTX_PROF=<output file> is set. Collects:
 *   - calls[cs]: macro_call count per control sequence;
 *   - redefs[cs]: how often the body (ref-count node) seen at a call differs from the
 *     previous call's, i.e. redefinitions that a compiled version would have to survive;
 *   - GTX_START=<macro name> (e.g. document): count and sample only from the first call
 *     of that macro on (\begin{document} calls \document), i.e. the document body;
 *   - the interrupted instruction pointer of every sample, written to <output>.ips
 *     (uint64 each; the TSV header gives gtx_macro's run-time address to undo PIE);
 *   - SIGPROF samples (GTX_HZ, default 4000/s of CPU time): "self" goes to the innermost
 *     macro whose token list is being read, "incl" to every distinct macro on the input
 *     stack; samples with no macro on the stack go to the <file> / <none> buckets.
 * At exit it writes one TSV line per macro with any calls or samples:
 *     name calls redefs self incl ntok nexp nunexp nchar nparam unexpandable-primitives
 * where the body classification uses the macro's meaning at exit.
 */
#define _GNU_SOURCE
#define EXTERN extern
#include "pdftexd.h"
#include <ucontext.h>
#include <stdint.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>

/* pdfTeX constants (checked against the generated pdftex0.c) */
#define CS_TOKEN_FLAG 4095
#define MAX_COMMAND 103
#define CMD_CALL 114
#define CMD_END_TEMPLATE 118
#define HASH_BASE 514
#define SINGLE_BASE 257
#define ACTIVE_BASE 1
#define TOKEN_LIST 0
#define MACRO_TOKEN_TYPE 5
#define END_MATCH_TOKEN (14 * 256)
#define NULLPTR (-0xFFFFFFF)  /* web2c: null = min_halfword */

#define MAXCS (1 << 22)
static unsigned long long *calls, *redefs, *self, *incl;
static int *lastbody;
static signed char *pure;  /* 1 pure, 0 impure, for lastbody */
static unsigned long long ncalls_pure, ncalls_impure;
static int body_is_pure(halfword body);
static unsigned long long nsamples, nfile, nnone, ndepth[64], ntoptype[16], ntopfile;
static FILE *out;
static int active;
static int started = 1;            /* 0 until the GTX_START macro is first called */
static const char *start_name;     /* e.g. "document": profile the body only */
#define MAXIPS (1 << 24)
static uint64_t *ips;
static unsigned long long nips;
static void reset_counters(void);
static int cs_name_is(halfword cs, const char *name);
static timer_t gtx_timer;

void gtx_macro(halfword cs, halfword body) {
  if (!active || cs < 0 || cs >= MAXCS) return;
  if (!started) {
    if (calls[cs] == 0 && cs_name_is(cs, start_name)) { reset_counters(); started = 1; }
  }
  calls[cs]++;
  if (lastbody[cs] != body) {
    if (lastbody[cs]) redefs[cs]++;
    lastbody[cs] = body;
    pure[cs] = (signed char)body_is_pure(body);
  }
  if (pure[cs]) ncalls_pure++; else ncalls_impure++;
}

static void on_prof(int sig, siginfo_t *si, void *uc) {
  (void)sig; (void)si;
  if (!started) return;
  nsamples++;
  if (nips < MAXIPS) ips[nips++] = (uint64_t)((ucontext_t *)uc)->uc_mcontext.gregs[REG_RIP];
  if (curinput.statefield != TOKEN_LIST) ntopfile++;
  else if (curinput.indexfield < 16) ntoptype[curinput.indexfield]++;
  int top = -1, depth = 0;
  halfword seen[64];
  int nseen = 0;
  for (int i = inputptr; i >= 0; i--) {
    instaterecord r = (i == inputptr) ? curinput : inputstack[i];
    if (r.statefield != TOKEN_LIST) continue;
    if (r.indexfield != MACRO_TOKEN_TYPE) continue;
    halfword cs = r.namefield;
    if (cs <= 0 || cs >= MAXCS) continue;
    depth++;
    if (top < 0) { top = cs; self[cs]++; }
    int dup = 0;
    for (int k = 0; k < nseen; k++) if (seen[k] == cs) { dup = 1; break; }
    if (!dup) {
      incl[cs]++;
      if (nseen < 64) seen[nseen++] = cs;
    }
  }
  ndepth[depth < 63 ? depth : 63]++;
  if (top < 0) {
    if (curinput.statefield != TOKEN_LIST) nfile++; else nnone++;
  }
}

static void put_str(FILE *f, int s) {
  if (s < 0 || s >= strptr) { fputs("?", f); return; }
  for (poolpointer k = strstart[s]; k < strstart[s + 1]; k++) {
    int c = strpool[k];
    if (c == '\t' || c == '\n' || c < 32) fprintf(f, "^^%02x", c); else fputc(c, f);
  }
}

static void put_cs(FILE *f, halfword cs) {
  if (cs >= HASH_BASE) { fputc('\\', f); put_str(f, hash[cs].v.RH); }
  else if (cs >= SINGLE_BASE) { fprintf(f, "\\"); int c = cs - SINGLE_BASE; if (c < 32) fprintf(f, "^^%02x", c); else fputc(c, f); }
  else if (cs >= ACTIVE_BASE) { int c = cs - ACTIVE_BASE; fprintf(f, "<active:"); if (c < 32) fprintf(f, "^^%02x", c); else fputc(c, f); fputc('>', f); }
  else fputs("<null>", f);
}

/* A body is "pure" if every control sequence in it currently means something expandable
   (a macro or an expandable primitive): then its expansion is a function of its arguments
   and of the meanings/registers it reads, with no assignments or typesetting of its own. */
static int body_is_pure(halfword body) {
  halfword p = zmem[body].hh.v.RH;
  while (p != NULLPTR && zmem[p].hh.v.LH != END_MATCH_TOKEN) p = zmem[p].hh.v.RH;
  if (p != NULLPTR) p = zmem[p].hh.v.RH;
  for (int guard = 0; p != NULLPTR && guard < 100000; guard++, p = zmem[p].hh.v.RH) {
    halfword t = zmem[p].hh.v.LH;
    if (t >= CS_TOKEN_FLAG) {
      halfword c = t - CS_TOKEN_FLAG;
      if (c < 0 || c >= MAXCS || zeqtb[c].hh.b0 <= MAX_COMMAND) return 0;
    }
  }
  return 1;
}

/* classify the current body of macro cs */
static void classify(FILE *f, halfword cs) {
  int ntok = 0, nexp = 0, nunexp = 0, nchar = 0, nparam = 0;
  halfword uq[8]; int nu = 0;
  int type = zeqtb[cs].hh.b0;
  if (type < CMD_CALL || type >= CMD_END_TEMPLATE) {
    fprintf(f, "\t-\t-\t-\t-\t-\t(not a macro at exit)\n");
    return;
  }
  halfword p = zmem[zeqtb[cs].hh.v.RH].hh.v.RH;  /* skip ref count */
  while (p != NULLPTR && zmem[p].hh.v.LH != END_MATCH_TOKEN) p = zmem[p].hh.v.RH;  /* parameter text */
  if (p != NULLPTR) p = zmem[p].hh.v.RH;
  for (int guard = 0; p != NULLPTR && guard < 100000; guard++, p = zmem[p].hh.v.RH) {
    halfword t = zmem[p].hh.v.LH;
    ntok++;
    if (t >= CS_TOKEN_FLAG) {
      halfword c = t - CS_TOKEN_FLAG;
      int cmd = (c >= 0 && c < MAXCS) ? zeqtb[c].hh.b0 : 0;
      if (cmd > MAX_COMMAND) nexp++;
      else {
        nunexp++;
        int dup = 0;
        for (int k = 0; k < nu; k++) if (uq[k] == c) dup = 1;
        if (!dup && nu < 8) uq[nu++] = c;
      }
    } else if (t / 256 == 5) nparam++;
    else nchar++;
  }
  fprintf(f, "\t%d\t%d\t%d\t%d\t%d\t", ntok, nexp, nunexp, nchar, nparam);
  for (int k = 0; k < nu; k++) { if (k) fputc(' ', f); put_cs(f, uq[k]); }
  fputc('\n', f);
}

static int cs_name_is(halfword cs, const char *name) {
  if (!name || cs < HASH_BASE) return 0;
  int sn = hash[cs].v.RH;
  if (sn < 0 || sn >= strptr) return 0;
  size_t len = strlen(name);
  if ((size_t)(strstart[sn + 1] - strstart[sn]) != len) return 0;
  return memcmp(&strpool[strstart[sn]], name, len) == 0;
}

static void reset_counters(void) {
  /* called once, at the first call of the GTX_START macro: drop everything before it */
  memset(calls, 0, MAXCS * sizeof *calls);
  memset(redefs, 0, MAXCS * sizeof *redefs);
  memset(self, 0, MAXCS * sizeof *self);
  memset(incl, 0, MAXCS * sizeof *incl);
  ncalls_pure = ncalls_impure = 0;
  nsamples = nfile = nnone = ntopfile = 0;
  memset(ndepth, 0, sizeof ndepth);
  memset(ntoptype, 0, sizeof ntoptype);
  nips = 0;
}

static void gtx_report(void) {
  if (!active) return;
  active = 0;
  timer_delete(gtx_timer);
  fprintf(out, "#gtx_macro_addr\t%p\n", (void *)gtx_macro);
  fprintf(out, "#samples\t%llu\tfile\t%llu\tnone\t%llu\n", nsamples, nfile, nnone);
  fprintf(out, "#innermost\tfile:%llu", ntopfile);
  { static const char *tn[16] = {"parameter","u_template","v_template","backed_up","inserted","macro",
      "output_text","every_par","every_math","every_display","every_hbox","every_vbox","every_job",
      "every_cr","mark","other15"};
    for (int k = 0; k < 16; k++) if (ntoptype[k]) fprintf(out, "\t%s:%llu", tn[k], ntoptype[k]); }
  fputc('\n', out);
  fprintf(out, "#calls_by_class\tpure:%llu\timpure:%llu\n", ncalls_pure, ncalls_impure);
  fprintf(out, "#depth");
  for (int d = 0; d < 64; d++) if (ndepth[d]) fprintf(out, "\t%d:%llu", d, ndepth[d]);
  fputc('\n', out);
  fprintf(out, "name\tcalls\tredefs\tself\tincl\tntok\tnexp\tnunexp\tnchar\tnparam\tunexpandable\n");
  for (int cs = 0; cs < MAXCS; cs++) {
    if (!calls[cs] && !self[cs] && !incl[cs]) continue;
    put_cs(out, cs);
    fprintf(out, "\t%llu\t%llu\t%llu\t%llu", calls[cs], redefs[cs], self[cs], incl[cs]);
    classify(out, cs);
  }
  fclose(out);
  const char *fn = getenv("GTX_PROF");
  char ipfn[4096];
  snprintf(ipfn, sizeof ipfn, "%s.ips", fn);
  FILE *f = fopen(ipfn, "wb");
  if (f) { fwrite(ips, sizeof *ips, nips, f); fclose(f); }
}

__attribute__((constructor)) static void gtx_init(void) {
  const char *fn = getenv("GTX_PROF");
  if (!fn || !*fn) return;
  out = fopen(fn, "w");
  if (!out) return;
  calls = calloc(MAXCS, sizeof *calls);
  redefs = calloc(MAXCS, sizeof *redefs);
  self = calloc(MAXCS, sizeof *self);
  incl = calloc(MAXCS, sizeof *incl);
  lastbody = calloc(MAXCS, sizeof *lastbody);
  pure = calloc(MAXCS, sizeof *pure);
  ips = malloc(MAXIPS * sizeof *ips);
  start_name = getenv("GTX_START");
  if (start_name && *start_name) started = 0;
  active = 1;
  atexit(gtx_report);
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_sigaction = on_prof;
  sa.sa_flags = SA_RESTART | SA_SIGINFO;
  sigaction(SIGPROF, &sa, NULL);
  int hz = getenv("GTX_HZ") ? atoi(getenv("GTX_HZ")) : 4000;
  /* CLOCK_MONOTONIC hrtimer: ITIMER_PROF only fires at the kernel tick (250 Hz here).
     Runs are pinned and CPU-bound, so wall time ~ CPU time. */
  struct sigevent sev;
  memset(&sev, 0, sizeof sev);
  sev.sigev_notify = SIGEV_SIGNAL;
  sev.sigev_signo = SIGPROF;
  if (timer_create(CLOCK_MONOTONIC, &sev, &gtx_timer) == 0) {
    struct itimerspec its;
    its.it_interval.tv_sec = 0;
    its.it_interval.tv_nsec = 1000000000L / hz;
    its.it_value = its.it_interval;
    timer_settime(gtx_timer, 0, &its, NULL);
  }
}
