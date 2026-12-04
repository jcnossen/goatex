import os;
// GooseTeX runtime: what tex.p needs beyond plain Goose.
// memory_word, Pascal file semantics on top of a tiny C shim (gtio.c),
// and Pascal arithmetic helpers.

// TeX's memory_word / two_halves / four_quarters, as web2c lays them out:
// rh doubles as .int/.sc; b0/b1 are the halves of lh, b2/b3 of rh;
// .gr (glue ratio, a double) spans both words.
struct MW { rh: i32, lh: i32 }

inline fn set_b0(w: MW&, v: i32) { w.lh = (w.lh & -65536) | v; }
inline fn set_b1(w: MW&, v: i32) { w.lh = (w.lh & 65535) | (v << 16); }
inline fn set_b2(w: MW&, v: i32) { w.rh = (w.rh & -65536) | v; }
inline fn set_b3(w: MW&, v: i32) { w.rh = (w.rh & 65535) | (v << 16); }

extern fn gt_gr_get(rh: i32, lh: i32) -> f64;
extern fn gt_gr_rh(g: f64) -> i32;
extern fn gt_gr_lh(g: f64) -> i32;
inline fn gr_get(w: MW) -> f64 { gt_gr_get(w.rh, w.lh) }
inline fn set_gr(w: MW&, g: f64) { w.rh = gt_gr_rh(g); w.lh = gt_gr_lh(g); }

// ---- command line
// web2c-style arguments (-fmt=plain -interaction=nonstopmode doc) become the
// first terminal line of Knuth's TeX: "&plain \nonstopmode\input doc".
extern fn gt_set_cmdline(s: const u8[:]);

fn has_prefix(s: const u8[:], p: const u8[:]) -> bool {
    if s.len < p.len { return false; }
    for c, i in p { if s[i] != c { return false; } }
    return true;
}

fn gt_init_args() {
    let a = args();
    var line: u8[>..] = [];
    var inter: u8[>..] = [];
    var rest: u8[>..] = [];
    for i in 1..a.len {
        let s = a[i];
        if has_prefix(s, "-fmt=") {
            line.append("&"); line.append(s[5..]); line.append(" ");
        } else if has_prefix(s, "-interaction=") {
            inter.append("\\"); inter.append(s[13..]);
        } else {
            if rest.len > 0 { rest.append(" "); }
            rest.append(s);
        }
    }
    line.append(inter);
    if rest.len > 0 && rest[0] != 92 { line.append("\\input "); }
    line.append(rest);
    if a.len > 1 { gt_set_cmdline(line); }
}

// Pascal arithmetic
inline fn iabs(x: i32) -> i32 { if x < 0 { -x } else { x } }
inline fn fabs(x: f64) -> f64 { if x < 0.0 { -x } else { x } }
// Pascal/C `mod`: truncating remainder (Goose `%` is Euclidean)
inline fn pmod(a: i32, b: i32) -> i32 { a - (a / b) * b }
fn pas_round(r: f64) -> i32 {
    if r > 2147483647.0 { return 2147483647; }
    if r < -2147483647.0 { return -2147483647; }
    if r >= 0.0 { return (r + 0.5) as! i32; }
    return (r - 0.5) as! i32;
}

// ---- files
extern fn gt_open(name: const u8[:], mode: i32) -> i32;   // mode 0 read, 1 write; -1 on failure
extern fn gt_close(h: i32);
extern fn gt_getc(h: i32) -> i32;                         // text: CRLF -> LF; -1 at end of file
extern fn gt_getb(h: i32) -> i32;                         // binary byte; -1 at end of file
extern fn gt_get_i32(h: i32) -> i32;
extern fn gt_at_eof(h: i32) -> bool;
extern fn gt_putc(h: i32, c: i32);
extern fn gt_puti(h: i32, v: i32);
extern fn gt_put_i32(h: i32, v: i32);
extern fn gt_puts(h: i32, s: const u8[:]);
extern fn gt_flush(h: i32);
extern fn gt_exit();

struct PFile { h: i32, err: i32, eof: bool, buf: MW }

fn pas_exit() { gt_exit(); }

fn pas_open(f: PFile&, name: const u8[:], mode: i32) -> bool {
    let h = gt_open(name, mode);
    f.buf = MW { 0, 0 };
    if h < 0 { f.err = 1; f.eof = true; f.h = -1; return false; }
    f.h = h; f.err = 0; f.eof = false;
    return true;
}

// alpha (text) files: buf.rh is the current char; 10 marks end of line
fn pas_get_a(f: PFile&) {
    let c = gt_getc(f.h);
    if c < 0 { f.eof = true; f.buf.rh = 32; } else { f.buf.rh = c; }
}
inline fn pas_eoln(f: PFile&) -> bool { f.eof || f.buf.rh == 10 }
fn pas_readln(f: PFile&) {
    while !pas_eoln(f) { pas_get_a(f); }
    if !f.eof { pas_get_a(f); }
}
fn pas_reset_a(f: PFile&, name: const u8[:]) {
    if pas_open(f, name, 0) {
        // the terminal is opened interactively (Pascal-H "/I"): no look-ahead;
        // input_ln's bypass_eoln then reads the first char
        if f.h == 0 { f.buf.rh = 10; } else { pas_get_a(f); }
    }
}
fn pas_rewrite_a(f: PFile&, name: const u8[:]) { pas_open(f, name, 1); }

// byte files
fn pas_get_b(f: PFile&) {
    let c = gt_getb(f.h);
    if c < 0 { f.eof = true; f.buf.rh = 0; } else { f.buf.rh = c; }
}
fn pas_put_b(f: PFile&) { gt_putc(f.h, f.buf.rh); }
fn pas_reset_b(f: PFile&, name: const u8[:]) { if pas_open(f, name, 0) { pas_get_b(f); } }
fn pas_rewrite_b(f: PFile&, name: const u8[:]) { pas_open(f, name, 1); }

// word files (format files): 8 bytes per memory_word
fn pas_get_w(f: PFile&) {
    if gt_at_eof(f.h) { f.eof = true; return; }
    f.buf.rh = gt_get_i32(f.h);
    f.buf.lh = gt_get_i32(f.h);
}
fn pas_put_w(f: PFile&) { gt_put_i32(f.h, f.buf.rh); gt_put_i32(f.h, f.buf.lh); }
fn pas_reset_w(f: PFile&, name: const u8[:]) { if pas_open(f, name, 0) { pas_get_w(f); } }
fn pas_rewrite_w(f: PFile&, name: const u8[:]) { pas_open(f, name, 1); }

fn pas_close(f: PFile&) { if f.h >= 0 { gt_close(f.h); } f.h = -1; }

// Copy a string constant into a packed char array whose Pascal index
// starts at lo (the Goose array is indexed directly by the Pascal index).
fn pas_setstr(dst: u8[:], s: const u8[:], lo: i64) {
    for c, i in s { dst[lo + i] = c; }
}
