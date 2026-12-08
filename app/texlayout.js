// texlayout.js -- TeX's paragraph layout, recomputed in the browser from a typeset page.
//
// A page is a pdfTeX display list (jit/gtxdl.c). Besides the glyphs it is drawn from, it lists
// every character as TeX set it (font, code, position), so the page can be read back as TeX's own
// material: boxes (runs of characters), interword glue (from the font's parameters and the space
// factor), discretionary breaks. With the fonts' metrics (TFM: widths, kerns, ligatures) and
// LaTeX's hyphenation patterns, a paragraph can be laid out again after an edit the way TeX
// would: Knuth-Plass line breaking (two passes: without, then with hyphenation), pdfTeX's font
// expansion (fonts stretch first, up to the limit, the glue takes the rest) and character
// protrusion (learned from the page: how far each character hangs into the margin).
// The prediction is drawn at once; TeX's real page replaces it when it arrives.
//
// Plain functions, no DOM: preview.js uses them in the browser, a Node harness to compare the
// model with TeX's real pages. Globals: TFM (base name -> metrics), HYPH (patterns), LEARN.

const SP_PER_BP = 65781.76;
const TFM = {};          // tfm base name -> {ds, w: {code: width/size}, lk: {code: [[next, op, val]]}, p: [...]}
const VF = {};           // virtual font base name -> {fonts, chars: {code: [[real font, code, dh/size, dv/size]]}} (null: none)
let HYPH = null;         // {pat: {letters: digits}, exc: {word: positions}}
const LEARN = {           // what the pages taught (shared by all pages of the session)
  vf: {},                 // "vfbase|code" -> [[rawbase, rawcode, dh/size, dv/size], ...]
  text: {},               // "base|code" -> unicode text of the character
  code: {},               // "base|text" -> code
  pr: {},                 // "base|code" -> [right protrusion / width, count]
  pl: {},                 // "base|code" -> [left protrusion / width, count]
  exp: {},                // base -> max |expansion| seen (font expansion limit)
  sp: {},                 // "base|size" -> [space, stretch, shrink] (sp): ontdimen2-4 a class set anew (learnSpace)
  spFam: {},              // "family|ratios" of a family whose fonts a class sets so (learnSpace)
};
const LB = {pretolerance: 100, tolerance: 200, linepenalty: 10, hyphenpenalty: 50, exhyphenpenalty: 50,
            adjdemerits: 10000, doublehyphendemerits: 10000, finalhyphendemerits: 5000,
            lefthyphenmin: 2, righthyphenmin: 3, expand: 20};

// ---------- display lists ----------
// affine maps in TeX page coordinates (sp, y down): [a, b, c, d, e, f]: X = a x + c y + e, Y = b x + d y + f
const ID = [1, 0, 0, 1, 0, 0];
function mul(m, n) {   // m after n
  return [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
          m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
}
function apply(m, x, y) { return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]; }

// {w, h, fonts: {id: fd}, ops: [glyph/rule/image ops], imgs, chars: [TeX characters], srcFiles}
// fd: {size, tfm, base, e (expansion), pfb, enc, key, xs, slant}; a char: {f, c, h, v, o0, o1, m}
// (o0..o1: its glyph ops; for a virtual font the glyphs it expands to)
// Where a glyph comes from in the input (engine/c/gtxsrcpos.h, jit/gtxdl.c), when the engine knows:
// a glyph op and its char get fi (file id: pg.srcFiles[fi] is its name, e.g. 'main.tex'), o (the
// byte offset of its first source byte, relative to the page's base for that file) and ol (how many
// bytes more it covers: a ligature, a control sequence like \alpha, a command that made it). The
// bases are not part of the page (an edit above it moves them, the page stays the same): the worker
// sends them with the pages' hashes ('srcb', PV.srcb[p] in preview.js); srcAt() adds them.
function parseDL(text, size) {
  const pg = {w: size[0], h: size[1], fonts: {}, ops: [], imgs: [], chars: [], srcFiles: null};
  let f = null, color = '#000', ctm = null, vc = null;   // ctm: null = identity (\pdfsetmatrix, graphicx scaling)
  let sf = 0, sLast = null;   // (source positions: the current file, each file's last offset)
  const stack = [];
  // glyph and character lines (almost all of a page) are read in place, without splitting
  const n = text.length, ops = pg.ops, chars = pg.chars;
  let i = 0;
  while (i < n) {
    const c0 = text.charCodeAt(i);
    if (c0 === 99 || c0 === 67) {   // 'c', 'C'
      i += 2;
      let ch = text.charCodeAt(i);
      while (ch === 32) ch = text.charCodeAt(++i);
      let c = 0;
      if (ch === 45) {
        ch = text.charCodeAt(++i);
        while (ch >= 48 && ch <= 57) { c = c * 10 + ch - 48; ch = text.charCodeAt(++i); }
        c = -c;
      } else {
        while (ch >= 48 && ch <= 57) { c = c * 10 + ch - 48; ch = text.charCodeAt(++i); }
      }
      while (ch === 32) ch = text.charCodeAt(++i);
      let neg = false, h = 0;
      if (ch === 45) { neg = true; ch = text.charCodeAt(++i); }
      while (ch >= 48 && ch <= 57) { h = h * 10 + ch - 48; ch = text.charCodeAt(++i); }
      if (neg) h = -h;
      while (ch === 32) ch = text.charCodeAt(++i);
      neg = false; let v = 0;
      if (ch === 45) { neg = true; ch = text.charCodeAt(++i); }
      while (ch >= 48 && ch <= 57) { v = v * 10 + ch - 48; ch = text.charCodeAt(++i); }
      if (neg) v = -v;
      // (the source position: " <d>" or " <d>:<l>", d from the file's previous glyph)
      let so = -1, sl = 0;
      if (ch === 32 && c0 === 99) {
        ch = text.charCodeAt(++i);
        neg = false; let d = 0;
        if (ch === 45) { neg = true; ch = text.charCodeAt(++i); }
        while (ch >= 48 && ch <= 57) { d = d * 10 + ch - 48; ch = text.charCodeAt(++i); }
        if (ch === 58) { ch = text.charCodeAt(++i); while (ch >= 48 && ch <= 57) { sl = sl * 10 + ch - 48; ch = text.charCodeAt(++i); } }
        if (sLast) so = sLast[sf] = (sLast[sf] === undefined ? 0 : sLast[sf]) + (neg ? -d : d);
      }
      if (ch === 10) i++; else { const e = text.indexOf('\n', i); i = e < 0 ? n : e + 1; }
      let X = h, Y = v, sc = 1;
      if (ctm) { X = ctm[0] * h + ctm[2] * v + ctm[4]; Y = ctm[1] * h + ctm[3] * v + ctm[5]; sc = Math.hypot(ctm[0], ctm[1]); }
      const k = ops.length;
      const op = {t: 'g', f, c, h, v, col: color, m: ctm, X, Y, sc};
      ops.push(op);
      if (c0 === 99) {
        const ch1 = {f, c, h, v, o0: k, o1: k + 1, m: ctm};
        if (so >= 0) { op.fi = ch1.fi = sf; op.o = ch1.o = so; op.ol = ch1.ol = sl; }
        chars.push(ch1); vc = null;
      } else if (vc) { vc.o1 = k + 1; if (vc.fi !== undefined) { op.fi = vc.fi; op.o = vc.o; op.ol = vc.ol; } }
      continue;
    }
    if (c0 === 115 && text.charCodeAt(i + 1) === 32) {   // 's <fid>': the source file of the glyphs that follow
      let e = text.indexOf('\n', i); if (e < 0) e = n;
      sf = +text.slice(i + 2, e);
      if (!sLast) sLast = {};
      i = e + 1;
      continue;
    }
    if (c0 === 102) {   // 'f'
      i += 2;
      let ch = text.charCodeAt(i);
      while (ch === 32) ch = text.charCodeAt(++i);
      let neg = false, fv = 0;
      if (ch === 45) { neg = true; ch = text.charCodeAt(++i); }
      while (ch >= 48 && ch <= 57) { fv = fv * 10 + ch - 48; ch = text.charCodeAt(++i); }
      f = neg ? -fv : fv;
      if (ch === 10) i++; else { const e = text.indexOf('\n', i); i = e < 0 ? n : e + 1; }
      continue;
    }
    if (c0 === 116) {   // 't'
      i++;
      const num = () => {
        while (text.charCodeAt(i) === 32) i++;
        let neg = false, v = 0;
        if (text.charCodeAt(i) === 45) { neg = true; i++; }
        for (let ch = text.charCodeAt(i); ch >= 48 && ch <= 57; ch = text.charCodeAt(++i)) v = v * 10 + ch - 48;
        return neg ? -v : v;
      };
      const tf = num(), tc = num(), th = num(), tv = num();
      vc = {f: tf, c: tc, h: th, v: tv, o0: ops.length, o1: ops.length, m: ctm, vf: true};
      if (text.charCodeAt(i) === 32 && sLast) {   // (its source position, as on c lines)
        const d = num();
        let sl = 0;
        if (text.charCodeAt(i) === 58) { i++; sl = num(); }
        vc.fi = sf; vc.o = sLast[sf] = (sLast[sf] === undefined ? 0 : sLast[sf]) + d; vc.ol = sl;
      }
      chars.push(vc);
      if (text.charCodeAt(i) === 10) i++; else { const e = text.indexOf('\n', i); i = e < 0 ? n : e + 1; }
      continue;
    }
    let e = text.indexOf('\n', i); if (e < 0) e = n;
    const line = text.slice(i, e);
    i = e + 1;
    const t = line[0];
    if (t === 'R') {
      const a = line.split(' ');
      pg.ops.push({t: 'r', h: +a[1], v: +a[2], w: +a[3], ht: +a[4], col: color, m: ctm});
      vc = null;
    } else if (t === 'L') {
      // graphics state from literals: colors rg/g/k (fill), q/Q, cm (in "set origin" mode: about
      // the current point); other operators (paths) are not drawn yet
      const m = line.match(/^L (\d+) (-?\d+) (-?\d+) ?(.*)$/);
      if (!m) continue;
      const mode = +m[1], h0 = +m[2], v0 = +m[3];
      const nums = [];
      for (const tok of m[4].split(/\s+/)) {
        if (/^-?[\d.]+$/.test(tok)) { nums.push(+tok); continue; }
        if (tok === 'rg' && nums.length >= 3) { const [r, g, b] = nums.slice(-3); color = `rgb(${r * 255},${g * 255},${b * 255})`; }
        else if (tok === 'g' && nums.length >= 1) { const g = nums[nums.length - 1] * 255; color = `rgb(${g},${g},${g})`; }
        else if (tok === 'k' && nums.length >= 4) {
          const [c, mm, y, k] = nums.slice(-4);
          color = `rgb(${255 * (1 - c) * (1 - k)},${255 * (1 - mm) * (1 - k)},${255 * (1 - y) * (1 - k)})`;
        } else if (tok === 'q') stack.push([color, ctm]);
        else if (tok === 'Q') { const st = stack.pop(); if (st) [color, ctm] = st; }
        else if (tok === 'cm' && nums.length >= 6 && mode === 0) {
          const [A, B, C, D, E, F] = nums.slice(-6);
          // PDF (y up, bp) about (h0, v0) -> TeX coordinates (y down, sp)
          const T = mul([1, 0, 0, 1, h0, v0], mul([A, -B, -C, D, E * SP_PER_BP, -F * SP_PER_BP], [1, 0, 0, 1, -h0, -v0]));
          ctm = mul(ctm || ID, T);
        }
        nums.length = 0;
      }
    } else if (t === 'I') {
      const a = line.split(' ');
      const op = {t: 'i', h: +a[1], v: +a[2], w: +a[3], ht: +a[4], type: +a[5], page: +a[6], path: a.slice(7).join(' '), m: ctm};
      pg.ops.push(op); pg.imgs.push(op);
    } else if (t === 'F') {
      const a = line.split(' ');
      // F <id> <size> <tfm> <ps name> <font file> <encoding> <slant> <extend>
      const tfm = a[3], ex = tfm.match(/[+-]\d+$/), extend = +a[8];
      const e = ex ? +ex[0] : 0;
      pg.fonts[+a[1]] = {size: +a[2], tfm, base: ex ? tfm.slice(0, -ex[0].length) : tfm, e, pfb: a[5], enc: a[6],
                         key: a[5] + '|' + a[6], xs: (1 + e / 1000) * (extend ? extend / 1000 : 1),
                         slant: (+a[7] || 0) / 1000, extend: extend || 0};
    } else if (t === 'X' || t === 'G' || t === 'S') {   // parameter set <k>
      const a = line.split(' '), k = +a[1];
      const ps = (pg.pars = pg.pars || []);
      const set = ps[k] = ps[k] || {par: {}, glue: {}, sf: {}};
      if (t === 'X') for (const kv of a.slice(2)) { const q = kv.indexOf('='); if (q > 0) set.par[kv.slice(0, q)] = +kv.slice(q + 1); }
      else if (t === 'G') set.glue[a[2]] = {w: +a[3], y: +a[4], z: +a[5], yo: +a[6], zo: +a[7]};
      else for (const kv of a.slice(2)) if (kv) { const [c, v] = kv.split(':'); set.sf[+c] = +v; }
    } else if (t === 'M') {
      const a = line.split(' ');
      const m = (pg.mt = pg.mt || {})[a[1] + '|' + a[2]] = pg.mt[a[1] + '|' + a[2]] || {codes: {}};
      Object.assign(m, {quad: +a[3], step: +a[4], st: +a[5], sh: +a[6], hy: +a[7]});
    } else if (t === 'K') {
      const a = line.split(' ');
      const m = (pg.mt = pg.mt || {})[a[1] + '|' + a[2]] = pg.mt[a[1] + '|' + a[2]] || {codes: {}};
      for (const kv of a.slice(3)) { const [c, v] = kv.split(':'); m.codes[+c] = v.split(',').map(Number); }
    } else if (t === 'P') {
      const a = line.split(' ');
      pg.w = +a[1]; pg.h = +a[2];
    } else if (t === 'N') {   // N <fid> <name>: a source file of the page's glyphs
      const q = line.indexOf(' ', 2);
      (pg.srcFiles = pg.srcFiles || {})[+line.slice(2, q)] = line.slice(q + 1);
    }
  }
  // each font's microtype data (by base font and size)
  if (pg.mt) for (const fd of Object.values(pg.fonts)) fd.mt = pg.mt[fd.base + '|' + fd.size] || null;
  return pg;
}

// a page's source bases (the worker's 'srcb' for it: "<fid>:<offset> ...") as {fid: offset}
const SRCB = new Map();
function srcBases(b) {
  if (!b) return null;
  let m = SRCB.get(b);
  if (!m) {
    m = {};
    for (const t of b.split(' ')) { const q = t.indexOf(':'); if (q > 0) m[+t.slice(0, q)] = +t.slice(q + 1); }
    if (SRCB.size > 256) SRCB.clear();
    SRCB.set(b, m);
  }
  return m;
}
// where a glyph op (or a char) of pg comes from: {file, off, len} (bytes off..off+len of file), with
// the page's bases b (PV.srcb[p]); null when the engine did not say (page headers, a hyphen, a rule)
// or the bases are not known
function srcAt(pg, op, b) {
  if (!op || op.fi === undefined || !pg.srcFiles) return null;
  const m = srcBases(b);
  if (!m || m[op.fi] === undefined) return null;
  return {file: pg.srcFiles[op.fi], off: m[op.fi] + op.o, len: op.ol};
}

// base names of the TeX fonts a page uses (whose metrics the layout needs)
function tfmNames(pg) { return [...new Set(Object.values(pg.fonts).map(fd => fd.base))]; }

// ---------- characters, as TeX sees them ----------
// TeX's store_scaled: a TFM fix_word at size z, in sp, exactly as TeX computes it
function scaledFix(raw, z) {
  let alpha = 16;
  while (z >= 0x800000) { z = Math.floor(z / 2); alpha += alpha; }
  const beta = 256 / alpha; alpha *= z;
  const u = raw >>> 0, a = u >>> 24, bb = (u >>> 16) & 255, c = (u >>> 8) & 255, d = u & 255;
  const sw = Math.floor((Math.floor((Math.floor((d * z) / 256) + c * z) / 256) + bb * z) / beta);
  return a === 0 ? sw : a === 255 ? sw - alpha : 0;
}
// a character's width in sp, unexpanded (exact when the metrics carry raw fix_words)
function tfmW(fd, c) {
  const t = TFM[fd.base]; if (!t) return 0;
  if (t.W) {
    let cache = fd._w;
    if (!cache) cache = fd._w = new Array(256);
    let v = cache[c];
    if (v === undefined) cache[c] = v = t.W[c] === undefined ? 0 : scaledFix(t.W[c], fd.size);
    return v;
  }
  const w = t.w[c]; return w ? w * fd.size : 0;
}
// a character's height and depth in sp ([h, d]), or null: metrics without them (before v3)
function tfmHD(fd, c) {
  const t = fd && TFM[fd.base]; if (!t || !t.h) return null;
  return [(t.h[c] || 0) * fd.size, (t.d[c] || 0) * fd.size];
}
// font parameter k (2 space, 3 stretch, 4 shrink, 7 extra space) in sp -- the interword glue as the page
// showed a class had set it (learnSpace), else the font's metrics
const fontParam = (fd, k) => {
  if (k >= 2 && k <= 4) { const o = spaceOf(fd); if (o) return o[k - 2]; }
  const t = TFM[fd.base]; return t.P ? scaledFix(t.P[k - 1], fd.size) : t.p[k - 1] * fd.size;
};
// the TFM kern between characters a and b of font fd (sp; null: none)
function tfmKern(fd, a, b) {
  const t = TFM[fd.base]; if (!t) return null;
  const list = t.lk[a];
  if (!list) return null;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (e[0] === b) return e[1] === 0 ? (e[3] !== undefined ? scaledFix(e[3], fd.size) : e[2] * fd.size) : null;
  }
  return null;
}
// pdfTeX's width of a character in the font expanded by e thousandths
const expandedW = (w, e) => Math.round(w * (1000 + e) / 1000);
const cwidth = (fd, c) => (fd.e ? expandedW(tfmW(fd, c), fd.e) : tfmW(fd, c));

// unicode text of a character (its glyphs' names), and learn the virtual font's glyphs
function charText(pg, ch) {
  const fd = pg.fonts[ch.f]; if (!fd) return '';
  if (!ch.vf && ch.o1 === ch.o0 + 1) {
    const op = pg.ops[ch.o0];
    if (op.f === ch.f && op.c === ch.c) {
      const ct = fd._ct || (fd._ct = new Array(256));
      let t = ct[ch.c];
      if (t !== undefined) return t;
      const g = fd.font && fd.font.g[op.c];
      t = g ? g[2] : '';
      const key = fd.base + '|' + ch.c;
      if (t) { LEARN.text[key] = t; if (!LEARN.code[fd.base + '|' + t]) LEARN.code[fd.base + '|' + t] = ch.c; }
      else t = LEARN.text[key] || (ch.c >= 33 && ch.c < 127 ? String.fromCharCode(ch.c) : '');
      ct[ch.c] = t;
      return t;
    }
  }
  // (a virtual font's character: the same glyphs every time; its text kept once they are all known)
  const vt = ch.vf ? (fd._vt || (fd._vt = new Map())) : null;
  if (vt) { const t0 = vt.get(ch.c); if (t0 !== undefined) return t0; }
  const key = fd.base + '|' + ch.c;
  let t = '', known = true;
  for (let k = ch.o0; k < ch.o1; k++) {
    const op = pg.ops[k], rf = pg.fonts[op.f], g = rf && rf.font && rf.font.g[op.c];
    if (g) t += g[2];
    else if (!(rf && rf.font)) known = false;
  }
  if (t) { LEARN.text[key] = t; if (!LEARN.code[fd.base + '|' + t]) LEARN.code[fd.base + '|' + t] = ch.c; }
  else t = LEARN.text[key] || (ch.c >= 33 && ch.c < 127 ? String.fromCharCode(ch.c) : '');
  if (ch.vf && ch.o1 > ch.o0 && !LEARN.vf[key]) {
    LEARN.vf[key] = [];
    for (let k = ch.o0; k < ch.o1; k++) {
      const op = pg.ops[k], rf = pg.fonts[op.f];
      if (rf) LEARN.vf[key].push([rf.base, op.c, (op.h - ch.h) / fd.size, (op.v - ch.v) / fd.size]);
    }
  }
  if (vt && known && ch.o1 > ch.o0) vt.set(ch.c, t);
  return t;
}

// lines of TeX characters (main text: not transformed), in output order
function charLines(pg) {
  if (pg.clines) return pg.clines;
  const lines = [], chars = pg.chars, fonts = pg.fonts;
  let line = null, prev = null;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch.m) continue;
    const fd = fonts[ch.f]; if (!fd || !TFM[fd.base]) continue;
    ch.i = i; ch.w = cwidth(fd, ch.c); ch.t = charText(pg, ch);
    const size = fd.size;
    ch.sz = size;
    // (also a new line: a character back to the left and well below, as a display's big operator
    // just under a paragraph's last line; accents go back but above, subscripts lower but on)
    if (!line || Math.abs(ch.v - line.v) > 0.8 * (size > line.size ? size : line.size) ||
        (prev && ch.h < prev.h - 65536 && ch.v - line.v > 0.4 * line.size)) {
      line = {v: ch.v, size, cs: []}; lines.push(line);
    } else if (size > line.size * 1.05) { line.v = ch.v; line.size = size; }
    line.cs.push(ch);
    prev = ch;
  }
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i], cs = L.cs, last = cs[cs.length - 1];
    L.x0 = cs[0].h; L.x1 = last.h + last.w;
    L.boxes = boxesOf(pg, L);
  }
  pg.clines = lineNumbers(pg, lines);
  return pg.clines;
}
// (lineno's numbers: its output routine sets each line's number in a box beside the line (\makeLineNumber) --
// \hss\LineNumber\hskip\linenumbersep left of the column, right-aligned; \hskip\linenumbersep\LineNumber\hss
// right of it, left-aligned --, no item of TeX's line. A run of digits only, in a smaller font than the line's
// characters (\linenumberfont: \tiny), on the line's baseline -- in its run of characters, or a line of its own
// (where the page's characters come in another order: a page drawn here) --, all of it left of the line's other
// characters or right of them, set apart by 0.4 of their size at least, in no line of text (a margin, the gutter:
// not a mark set apart at the start of a footnote's line); and three or more such runs of the page ending (left)
// or starting (right) at one place, to 0.05 pt: taken out of their lines, which are then TeX's lines' own
// characters -- their edges the column's, their text TeX's --, and put after all the page's lines, each a line of
// its own (num), in the order of their baselines: the page's numbers, as they are on it, the same whatever the
// order of its characters. paraPage keeps them, and refuses a change of the line count, which numbers the lines
// anew)
function lineNumbers(pg, lines) {
  const pt = 65536, cand = [];
  const digits = (cs) => cs.length > 0 && cs.every(c => /^[0-9]$/.test(c.t));
  const sizeOf = (cs) => Math.max(...cs.map(c => pg.fonts[c.f].size));
  const side = (b, rest) => {
    const sz = sizeOf(rest), lo = Math.min(...rest.map(c => c.h)), hi = Math.max(...rest.map(c => c.h + c.w));
    if (sizeOf(b.cs) > 0.8 * sz) return null;
    return b.x1 <= lo - 0.4 * sz ? {side: 0, x: b.x1} : b.x0 >= hi + 0.4 * sz ? {side: 1, x: b.x0} : null;
  };
  for (const L of lines) {
    if (L.boxes.length === 1 && digits(L.cs)) {
      // (a line of its own: the line on its baseline holding other characters nearest to it -- another column's
      // may share the baseline)
      const gap = (M) => Math.max(M.x0 - L.x1, L.x0 - Math.max(...M.cs.map(c => c.h + c.w)));
      const Hs = lines.filter(M => M !== L && Math.abs(M.v - L.v) < 0.05 * pt && !(M.boxes.length === 1 && digits(M.cs))).sort((a, b) => gap(a) - gap(b));
      const sd = Hs.length && side(L.boxes[0], Hs[0].cs);
      if (sd) cand.push(Object.assign({L, own: true, cs: L.cs}, sd));
      continue;
    }
    if (L.boxes.length < 2) continue;
    for (const b of [L.boxes[0], L.boxes[L.boxes.length - 1]]) {
      if (!digits(b.cs)) continue;
      const rest = L.cs.filter(c => !b.cs.includes(c)), sd = side(b, rest);
      if (sd) { cand.push(Object.assign({L, own: false, cs: b.cs, rest}, sd)); break; }
    }
  }
  // (and outside every line of text of the page -- in a margin or the gutter, as lineno sets them --: a mark
  // set apart at the start of a footnote's first line, inside its column, is no line's number)
  const ext = [];
  for (const L of lines) {
    const c = cand.find(d => d.L === L), cs = c ? (c.own ? [] : c.rest) : L.cs;
    if (cs.length >= 12) ext.push([Math.min(...cs.map(ch => ch.h)), Math.max(...cs.map(ch => ch.h + ch.w))]);
  }
  const outside = (d) => { const a = d.cs[0].h, b = Math.max(...d.cs.map(ch => ch.h + ch.w)); return !ext.some(([x0, x1]) => a < x1 + 0.5 * pt && b > x0 - 0.5 * pt); };
  const take = new Set();
  for (const c of cand) {
    if (take.has(c) || !outside(c)) continue;
    const at = cand.filter(d => d.side === c.side && Math.abs(d.x - c.x) < 0.05 * pt && outside(d));
    if (at.length >= 3) for (const d of at) take.add(d);
  }
  if (!take.size) return lines;
  const nums = [];
  for (const d of take) {
    const L = d.L;
    nums.push({v: L.v, size: sizeOf(d.cs), cs: d.cs});
    if (d.own) { L.gone = true; continue; }
    L.cs = d.rest; L.x0 = d.rest[0].h; const last = d.rest[d.rest.length - 1]; L.x1 = last.h + last.w;
    L.boxes = boxesOf(pg, L);
  }
  const out = lines.filter(L => !L.gone);
  nums.sort((a, b) => a.v - b.v || a.cs[0].h - b.cs[0].h);
  for (const N of nums) { N.x0 = N.cs[0].h; const last = N.cs[N.cs.length - 1]; N.x1 = last.h + last.w; N.boxes = boxesOf(pg, N); N.num = true; out.push(N); }
  out.nums = nums.length;
  return out;
}

// a font of formulas: no interword space (math italic, symbols), or a math roman family
// (Latin Modern's rm-lmr, mathptmx/mathpazo's zptmcm/zpplcm/zpzccm: \mathrm, operator names)
const MATH_FONT_RE = /^(rm-l|zptmcm|zpplcm|zpzccm|zptmcmr|zpplcmr)/;
const isMathFont = (fd) => {
  const t = TFM[fd.base];
  if (!t) return true;
  if (fd._math === undefined) fd._math = !(t.p[1] > 0) || MATH_FONT_RE.test(fd.base);
  return fd._math;
};

// boxes of a line: runs of characters without interword glue between them
function boxesOf(pg, L) {
  const boxes = [], cs = L.cs, fonts = pg.fonts, limHi = 0.12 * L.size, limLo = -0.5 * L.size;
  let b = null, prev = null;
  for (let k = 0; k < cs.length; k++) {
    const ch = cs[k];
    const gap = prev ? ch.h - (prev.h + prev.w) : 0;
    if (!b || gap > limHi || gap < limLo) {
      b = {cs: [], gap: prev ? gap : 0}; boxes.push(b);
    }
    b.cs.push(ch);
    prev = ch;
  }
  for (let i = 0; i < boxes.length; i++) {
    const bx = boxes[i], bcs = bx.cs, n = bcs.length, l = bcs[n - 1];
    bx.x0 = bcs[0].h; bx.x1 = l.h + l.w;
    let text = '', math = true;
    for (let k = 0; k < n; k++) {
      const c = bcs[k];
      text += c.t;
      if (math && !isMathFont(fonts[c.f])) math = false;
    }
    bx.text = text;
    bx.math = math;
  }
  return boxes;
}

// (IEEEtran's interword spacing: its \@IEEEtunefonts sets ontdimen2-4 of each roman font -- medium and bold,
// upright and italic, at every size -- from the size, not the font's metrics: space 0.35 of it, stretched up to
// 0.50, shrunk down to 0.23 (bold 0.375, 0.55, 0.23; compsoc journals 0.28, 0.47, 0.21, bold 0.305, 0.52, 0.21).
// The page shows the space -- a line not stretched, a paragraph's last, a centered title: its words' gaps --, and
// the class's numbers give stretch and shrink, which the page does not show. Worked out as TeX does: \setlength
// {A}{0.35\B} is B times 0.35 read to 1/65536 (round_decimals), truncated (xn_over_d))
const IEEE_SP = [[0.35, 0.50, 0.23], [0.375, 0.55, 0.23], [0.28, 0.47, 0.21], [0.305, 0.52, 0.21]];
function texDecimal(x) {   // TeX's scan of the decimal fraction digits of x: units of 2^-16
  const ds = String(x).split('.')[1] || '';
  let a = 0;
  for (let k = ds.length - 1; k >= 0; k--) a = Math.floor((a + (+ds[k]) * 131072) / 10);
  return Math.floor((a + 1) / 2);
}
const texTimes = (b, x) => Math.floor(b * texDecimal(x) / 65536);
function ieeeSpace(size, r) {
  const a = texTimes(size, r[0]);
  return [a, texTimes(size, r[1]) - a, a - texTimes(size, r[2])];
}
// a font's family, weight and shape by Berry's names (ptmr7t: Times, medium, upright; ptmbi7t: bold italic),
// for the fonts IEEEtran sets: medium or bold, upright or italic (not small caps, not slanted)
function berry(base) {
  const m = /^([a-z0-9]{3})([rb])(i?)(7t|8t|8r|t1|ot1)?$/.exec(base);
  return m ? {fam: m[1], bold: m[2] === 'b'} : null;
}
function spaceOf(fd) {
  const k = fd.base + '|' + fd.size;
  if (LEARN.sp[k] !== undefined) return LEARN.sp[k];
  // (a font of a family seen so set, not yet on a page that showed its space: set as its family's)
  const b = berry(fd.base);
  if (!b) return null;
  for (const r of IEEE_SP) if (LEARN.spFam[b.fam + '|' + r.join(',')] && (r[0] === 0.375 || r[0] === 0.305) === b.bold) return ieeeSpace(fd.size, r);
  return null;
}
function learnSpace(pg, lines) {
  const pt = 65536, gaps = new Map();
  for (const L of lines) {
    if (L.justified || L.num || L.boxes.length < 3) continue;
    for (let i = 1; i < L.boxes.length; i++) {
      const a = L.boxes[i - 1].cs, c0 = a[a.length - 1], c1 = L.boxes[i].cs[0];
      // (after a lowercase letter: space factor 1000, no extra space; the next word in the same font)
      if (c0.f !== c1.f || !/^[a-z]$/.test(c0.t || '')) continue;
      const fd = pg.fonts[c0.f]; if (!fd || isMathFont(fd)) continue;
      const k = fd.base + '|' + fd.size;
      if (!gaps.has(k)) gaps.set(k, {fd, g: []});
      gaps.get(k).g.push(L.boxes[i].gap);
    }
  }
  for (const [k, {fd, g}] of gaps) {
    if (LEARN.sp[k] !== undefined || g.length < 2) continue;
    const tfm = TFM[fd.base]; if (!tfm) continue;
    const own = tfm.P ? scaledFix(tfm.P[1], fd.size) : tfm.p[1] * fd.size;
    if (g.every(x => Math.abs(x - own) < 0.02 * pt)) continue;   // (the font's own)
    const b = berry(fd.base);
    for (const r of IEEE_SP) {
      const s = ieeeSpace(fd.size, r);
      if (!g.every(x => Math.abs(x - s[0]) < 0.02 * pt)) continue;
      LEARN.sp[k] = s;
      if (b) LEARN.spFam[b.fam + '|' + r.join(',')] = true;
      break;
    }
  }
}

// learn from a page: protrusion of the characters that end/start lines, expansion limits, interword
// spaces a class set anew
function learnPage(pg) {
  for (const fd of Object.values(pg.fonts)) if (fd.e) LEARN.exp[fd.base] = Math.max(LEARN.exp[fd.base] || 0, Math.abs(fd.e));
  { const ls = charLines(pg); if (geometry(pg, ls)) learnSpace(pg, ls); }
  if (pg.mt) return;   // pdfTeX's own protrusion codes are in the display list: nothing to learn
  const lines = charLines(pg);
  const geo = geometry(pg, lines);
  if (!geo) return;
  for (const L of lines) {
    if (!L.justified) continue;
    const last = L.cs[L.cs.length - 1], first = L.cs[0];
    const fdl = pg.fonts[last.f], fdf = pg.fonts[first.f];
    const add = (tab, fd, ch, amt) => {
      const w = cwidth(fd, ch.c); if (!w) return;
      const k = fd.base + '|' + ch.c, r = tab[k] || [0, 0];
      tab[k] = [(r[0] * r[1] + amt / w) / (r[1] + 1), r[1] + 1];
    };
    const c = geo.cols[L.col];
    add(LEARN.pr, fdl, last, L.x1 - c.R);
    if (!L.indented) add(LEARN.pl, fdf, first, c.L - L.x0);
  }
}

// the text columns of a page (one, or two for twocolumn, plus full-width blocks such as an
// abstract): {L, R, indent} each, found from the lines' edges; every line gets .col (index),
// .justified (reaches the column's right edge, give or take protrusion) and .indented
function geometry(pg, lines) {
  if (pg.geo !== undefined) return pg.geo;
  const bin = (x) => Math.round(x / 6554);   // 0.1pt
  const modes = (xs) => {   // [[x, count]] by count
    const m = new Map();
    for (const x of xs) { const k = bin(x); const e = m.get(k); if (e) e[1]++; else m.set(k, [x, 1]); }
    return [...m.values()].sort((a, b) => b[1] - a[1]);
  };
  const body = lines.filter(L => L.cs.length >= 12);
  if (body.length < 3) { pg.geo = null; return null; }
  const pt = 65536, size = body[0].size;
  // right edges shared by several lines, then the left edges of the lines ending there
  const cols = [];
  for (const [R, n] of modes(body.map(l => l.x1))) {
    if (n < Math.max(3, 0.12 * body.length) && cols.length) break;
    if (n < 2) break;
    if (cols.some(c => Math.abs(c.R - R) < 1 * pt)) continue;
    const ends = body.filter(l => Math.abs(l.x1 - R) < 0.4 * l.size);
    // (with character protrusion a line starts where its first character protrudes to: the margin
    // is where the starts less their protrusion agree, if more agree so than as they are)
    const lp = (l) => { const c = l.cs[0], fd = pg.fonts[c.f], k = fd && fd.mt && codesOf(fd, c.c); return k && k[0] ? Math.round(fd.mt.quad * k[0] / 1000) : 0; };
    const raw = modes(ends.map(l => l.x0)), adj = modes(ends.map(l => l.x0 + lp(l)));
    for (const [L0, m] of (adj.length && raw.length && adj[0][1] > raw[0][1] ? adj : raw)) {
      if (m < 2 || L0 > R - 60 * pt) continue;
      if (cols.some(c => Math.abs(c.R - R) < 1 * pt && Math.abs(c.L - L0) < 30 * pt)) continue;   // an indented line of a column found already
      cols.push({L: L0, R});
    }
  }
  if (!cols.length) {
    // (a page of displays: few lines of text reach the margins, each with its own protrusion -- or
    // expansion --: none share an edge to 0.1 pt. Their right edges less what protrudes, within 1 pt;
    // their left edges so, within 0.3 pt; the margin where lines start that do not protrude)
    const pf = (c, i) => { const fd = pg.fonts[c.f], k = fd && fd.mt && codesOf(fd, c.c); return k && k[i] ? Math.round(fd.mt.quad * k[i] / 1000) : 0; };
    const txt = body.filter(l => l.x1 > l.x0 + 100 * pt);
    const re = (l) => l.x1 - pf(l.cs[l.cs.length - 1], 1), le = (l) => l.x0 + pf(l.cs[0], 0);
    let bR = null;
    for (const l of txt) { const near = txt.filter(m => Math.abs(re(m) - re(l)) < pt); if (near.length >= 3 && (!bR || near.length > bR.length)) bR = near; }
    if (bR) {
      let bL = null;
      for (const l of bR) { const near = bR.filter(m => Math.abs(le(m) - le(l)) < 0.3 * pt); if (near.length >= 2 && (!bL || near.length > bL.length)) bL = near; }
      // (the margin also where lines start that do not end there: not a list's or a quote's)
      const flat = bL && modes(body.filter(l => !pf(l.cs[0], 0) && !bR.includes(l) && Math.abs(l.x0 - le(bL[0])) < 0.5 * pt).map(l => l.x0));
      if (flat && flat.length && flat[0][1] >= 2) {
        const rs = bR.map(re).sort((a, b) => a - b);
        cols.push({L: flat[0][0], R: rs[rs.length >> 1]});
      }
    }
  }
  if (!cols.length) { pg.geo = null; return null; }
  for (const c of cols) {
    const ind = modes(body.filter(l => Math.abs(l.x1 - c.R) < 3 * pt).map(l => l.x0 - c.L).filter(d => d > 3 * pt && d < 40 * pt));
    c.indent = ind.length ? ind[0][0] : 0;
    // (an indent seen on one line only -- a display's formula set in by \mathindent (fleqn), not a paragraph's
    // first line --: no evidence against the margin found below, where three lines or more start -- unless that
    // is another column's margin found: a quotation's lines set in within the column, its own edge found, the
    // column's lines start left of it (its paragraphs' indents, a few pt apart by protrusion, read as one each))
    const one = !!c.indent && ind[0][1] === 1;
    if (c.indent && !one) continue;
    // (no indent found: on a page of short paragraphs between displays the full lines are mostly
    // their indented first lines, taken for the margin; their last lines start at the margin, further
    // left -- three or more alike there: that is the margin, the edge found the indent)
    // (among the column's own lines: between its first and last full line -- not those of a wider
    // column below or above, e.g. the text under an abstract set in from both sides)
    const vs = body.filter(l => Math.abs(l.x1 - c.R) < 3 * pt).map(l => l.v), v0 = Math.min(...vs), v1 = Math.max(...vs);
    // (with the indent seen once: only paragraphs' last lines -- at the size of the column's full lines, short
    // of its right edge -- are evidence. A smaller or larger line set out left is no margin: footnotes' marks
    // hung out by \makebox[0pt][r], a heading's number in titlesec's hang)
    const fz = one ? modes(body.filter(l => Math.abs(l.x1 - c.R) < 3 * pt).map(l => l.size))[0][0] : 0;
    const left = modes(body.filter(l => l.v >= v0 && l.v <= v1 && l.x1 < c.R + 3 * pt && l.x0 < c.L - 3 * pt && l.x0 > c.L - 40 * pt &&
      (!one || (Math.abs(l.size - fz) < 0.05 * fz && l.x1 < c.R - 3 * pt && !l.num))).map(l => l.x0));
    if (left.length && left[0][1] >= 3 && !cols.some(o => o !== c && Math.abs(o.R - left[0][0]) < 40 * pt) &&
        !(one && cols.some(o => o !== c && Math.abs(o.L - left[0][0]) < pt))) { c.indent = c.L - left[0][0]; c.L = left[0][0]; }
  }
  const dv = [];
  for (let k = 1; k < lines.length; k++) dv.push(lines[k].v - lines[k - 1].v);
  const bsm = modes(dv.filter(d => d > 0.5 * size && d < 3 * size));
  const bs = bsm.length ? bsm[0][0] : 1.2 * size;
  // a line's column: the one whose edges it fits (right edge for full lines), else the previous line's
  const fits = (l, c) => l.x0 > c.L - 3 * pt && l.x0 < c.L + c.indent + 3 * pt && l.x1 < c.R + 0.5 * l.size;
  let prev = null;
  for (const l of lines) {
    let ci = cols.findIndex(c => Math.abs(l.x1 - c.R) < 0.4 * l.size && fits(l, c));
    if (ci < 0 && prev && prev.col >= 0 && fits(l, cols[prev.col]) && Math.abs(l.v - prev.v - bs) < 0.2 * bs) ci = prev.col;
    if (ci < 0) ci = cols.findIndex(c => fits(l, c));
    if (ci < 0) {   // centered in a column (titles, headings, captions): the one it is best centered in
      let best = 3 * pt;
      cols.forEach((c, k) => {
        if (l.x0 < c.L - 3 * pt || l.x1 > c.R + 3 * pt) return;
        const off = Math.abs((l.x0 - c.L) - (c.R - l.x1));
        if (off < best) { best = off; ci = k; }
      });
    }
    l.col = ci;
    const c = cols[ci];
    l.justified = !!c && Math.abs(l.x1 - c.R) < 0.4 * l.size;
    l.indented = !!c && c.indent > 0 && Math.abs(l.x0 - c.L - c.indent) < 0.3 * l.size;
    if (c) {
      const left = l.x0 - c.L, right = c.R - l.x1;
      l.centered = left > 0.5 * pt && Math.abs(left - right) < Math.max(2 * pt, 0.25 * l.size) && !l.indented;
      if (l.centered) l.justified = false;
      l.align = l.justified ? 'j' : l.centered ? 'c' : 'r';
    }
    prev = l;
  }
  // the baseline distance of each text size (captions and footnotes are set smaller)
  const bsBy = {};
  const per = {};
  for (let k = 1; k < lines.length; k++) {
    const a = lines[k - 1], b = lines[k];
    if (Math.abs(a.size - b.size) > 0.02 * a.size || a.col !== b.col) continue;
    const d = b.v - a.v;
    if (d > 0.9 * a.size && d < 1.8 * a.size) (per[a.size] = per[a.size] || []).push(d);
  }
  for (const sz in per) { const m = modes(per[sz]); if (m.length) bsBy[sz] = m[0][0]; }
  const main = cols[0];
  pg.geo = {cols, L: main.L, R: main.R, indent: main.indent, bs, bsBy};
  return pg.geo;
}

// ---------- the page's TeX parameters (display list X, G, S, M, K lines) ----------
// set by usePage(pg) before laying out text of pg; without them (older display lists) the
// defaults of LaTeX with microtype (expansion, protrusion learned from the page)
const ZG = {w: 0, y: 0, z: 0, yo: 0, zo: 0};
let PAGE = {glue: {}, sf: null, exact: false, bg: {w: 0, y: 0, z: 0, inf: false}, bgLast: {w: 0, y: 0, z: 0, inf: true}};
// the parameter set of the paragraph P (lines from para_around) on pg: the most used one whose
// \hsize is the paragraph's width and, for justified lines, without infinite \leftskip/\rightskip
function parSets(pg, P) {
  const ps = (pg.pars || []).filter(Boolean);
  if (!ps.length) return [null];
  if (!P) return [ps[0]];
  const wid = P.R - P.L, align = P.align || (P.lines.some(l => l.justified) ? 'j' : 'r');
  const inf = (g) => !!(g && g.yo > 0 && g.y);
  const kind = (x) => inf(x.glue.leftskip) ? (inf(x.glue.rightskip) ? 'c' : 'l') : inf(x.glue.rightskip) ? 'r' : 'j';
  const skipW = (g) => (g && !(g.yo > 0 && g.y) ? g.w : 0);
  const fits = (x) => x.par.hsize === undefined || Math.abs(x.par.hsize - wid - skipW(x.glue.leftskip) - skipW(x.glue.rightskip)) < 2 * 65536;
  const out = ps.filter(x => fits(x) && kind(x) === align);
  for (const x of ps) if (kind(x) === align && !out.includes(x)) out.push(x);
  // none used on this page fits: LaTeX's \centering or \raggedright on the most used set
  const base = ps.find(fits) || ps[0], fil = {w: 0, y: 65536, z: 0, yo: 1, zo: 0};
  if (align === 'j') { if (!out.includes(base)) out.push(base); }
  else out.push({par: base.par, glue: Object.assign({}, base.glue, align === 'c'
    ? {leftskip: fil, rightskip: fil, parfillskip: ZG} : {leftskip: ZG, rightskip: fil, parfillskip: fil}), sf: base.sf});
  return out.slice(0, 5);
}
function parSet(pg, P) { return parSets(pg, P)[0]; }

function usePage(pg, P, chosen) {
  const set = chosen !== undefined ? chosen : parSet(pg, P);
  const p = set ? set.par : {}, has = !!set;
  const num = (k, d) => (p[k] === undefined ? d : p[k]);
  Object.assign(LB, {
    pretolerance: num('pretolerance', 100), tolerance: num('tolerance', 200), linepenalty: num('linepenalty', 10),
    hyphenpenalty: num('hyphenpenalty', 50), exhyphenpenalty: num('exhyphenpenalty', 50),
    adjdemerits: num('adjdemerits', 10000), doublehyphendemerits: num('doublehyphendemerits', 10000),
    finalhyphendemerits: num('finalhyphendemerits', 5000), lefthyphenmin: num('lefthyphenmin', 2),
    righthyphenmin: num('righthyphenmin', 3), uchyph: num('uchyph', 1),
    adjustspacing: num('adjustspacing', has ? 0 : 2), protrudechars: num('protrudechars', has ? 0 : 2),
    interwordglue: num('adjustinterwordglue', 0), prependkern: num('prependkern', 0),
    appendkern: num('appendkern', 0), emergencystretch: num('emergencystretch', 0)});
  PAGE = {glue: set ? set.glue : {}, sf: set ? set.sf : null, exact: has};
  const bg = (gs) => {
    const o = {w: 0, y: 0, z: 0, inf: false};
    for (const g of gs) { o.w += g.w; if (g.yo > 0 && g.y) o.inf = true; else o.y += g.y; if (!(g.zo > 0)) o.z += g.z; }
    return o;
  };
  PAGE.bg = bg([glueP('leftskip'), glueP('rightskip')]);
  PAGE.bgLast = bg([glueP('leftskip'), glueP('rightskip'), glueP('parfillskip')]);
}
const glueP = (name) => PAGE.glue[name] || ZG;
const nonzero = (g) => !!(g.w || g.y || g.z);
const codesOf = (fd, c) => (fd && fd.mt && fd.mt.codes[c]) || null;
const efOf = (c) => { const k = codesOf(c.fd, c.c); return k ? k[2] : 1000; };
function limits(fd) {
  if (fd.mt) return {st: fd.mt.st, sh: fd.mt.sh, step: fd.mt.step || 1};
  const e = LEARN.exp[fd.base] || 0;
  return {st: e, sh: e, step: 1};
}
const expandable = (fd) => { const l = limits(fd); return l.st > 0 || l.sh > 0; };
const fixStep = (e, step) => { const s = Math.max(1, step); return Math.round(e / s) * s; };

// ---------- items: TeX's material for a paragraph ----------
// box: {t: 'box', cs: [{fd, c, f, w0 (unexpanded width), k0 (unexpanded kern after), dv, t, src}],
//       w (natural width), fst/fsh (how much its fonts can stretch/shrink)}
// glue: {t: 'glue', w, y, z, brk}, penalty: {t: 'pen', p, w (width if broken), flag, hy (hyphen char)}

const SCRIPTSPACE = 32768;   // LaTeX's \scriptspace: 0.5pt after a sub- or superscript
const SF = {'.': 3000, '?': 3000, '!': 3000, ':': 2000, ';': 1500, ',': 1250, ')': 0, ']': 0, "'": 0, '’': 0, '”': 0};
// the space factor after a box (TeX: from the \sfcode of each character typed; closing quotes
// and brackets leave it alone)
function spaceFactor(box) {
  let sf = 1000;
  for (const c of box.cs) {
    let s;
    if (/^[’”'\)\]]+$/.test(c.t || '')) s = 0;
    else if (PAGE.sf) s = PAGE.sf[c.c] === undefined ? 1000 : PAGE.sf[c.c];
    else { const ch = [...(c.t || ' ')].pop(); s = SF[ch]; if (s === undefined) s = /\p{Lu}/u.test(ch) ? 999 : 1000; }
    if (s === 0) continue;
    sf = s > 1000 && sf < 1000 ? 1000 : s;
  }
  return sf;
}

// the interword glue after a box, as TeX makes it for a space typed there
// (textCh: a character of the text around, for a box that is all math: TeX's space after a
// formula is the text font's)
function glueAfter(pg, box, textCh, fd) {
  const last = box.cs[box.cs.length - 1];
  // (a box with a formula in it: its text font's -- a character in the font of the text around, else that text's.
  // Not a script's or a math roman digit's: $x_6$ in a Times paper sets its 6 in cmr7, its space is Times's)
  const inF = box.cs.some(c => isMathFont(c.fd));
  const ch0 = (inF && textCh ? [...box.cs].reverse().find(c => c.fd.base === textCh.fd.base && !c.sub) || textCh : null) ||
    [...box.cs].reverse().find(c => !isMathFont(c.fd)) || textCh || last;
  const ch = fd ? {fd} : ch0;   // fd: the font the space was set in, when not the word's before it
  const t = TFM[ch.fd.base], size = ch.fd.size;
  const ss = glueP('spaceskip');
  let g = nonzero(ss) ? {w: ss.w, y: ss.y, z: ss.z} : {w: fontParam(ch.fd, 2), y: fontParam(ch.fd, 3), z: fontParam(ch.fd, 4)};
  if (LB.interwordglue > 0) {
    // pdfTeX \pdfadjustinterwordglue: a normal space (no space factor), adjusted by the
    // \knbscode/\stbscode/\shbscode of the character before it
    const k = codesOf(last.fd, last.c);
    if (k) { const q = last.fd.mt.quad; g.w += Math.round(q * k[3] / 1000); g.y += Math.round(q * k[4] / 1000); g.z += Math.round(q * k[5] / 1000); }
  } else if (!box.math && !(inF && (isMathFont(last.fd) || last.sub))) {   // (after a formula: 1000)
    const sf = spaceFactor(box);
    if (sf !== 1000) {
      const xs = glueP('xspaceskip');
      if (sf >= 2000 && nonzero(xs)) g = {w: xs.w, y: xs.y, z: xs.z};
      else {
        if (sf >= 2000) g.w += fontParam(ch.fd, 7) || 0;
        g.y = Math.floor(g.y * sf / 1000); g.z = Math.floor(g.z * 1000 / sf);
      }
    }
  }
  return {t: 'glue', w: g.w, y: g.y, z: g.z, brk: true};
}

function boxMetrics(b) {
  let w = 0, fst = 0, fsh = 0;
  b.cs.forEach((c, k) => {
    const kern = k < b.cs.length - 1 ? c.k0 : 0;
    w += c.w0 + kern;
    if (!c.noexp && expandable(c.fd)) {   // pdfTeX's char_stretch/char_shrink and kern_stretch/kern_shrink
      const l = limits(c.fd), ef = efOf(c);
      fst += Math.round((expandedW(c.w0, l.st) - c.w0) * ef / 1000);
      fsh += Math.round((c.w0 - expandedW(c.w0, -l.sh)) * ef / 1000);
      if (kern) { fst += expandedW(kern, l.st) - kern; fsh += kern - expandedW(kern, -l.sh); }
    }
  });
  b.w = w + (b.tail || 0); b.fst = fst; b.fsh = fsh;
  return b;
}

// a page box as item: characters with their unexpanded widths and kerns
function boxItem(pg, box, lineV, lineE) {
  const cs = box.cs.map((ch, k) => {
    const fd = pg.fonts[ch.f];
    const next = box.cs[k + 1];
    const e = 1 + fd.e / 1000;
    let k0 = next ? (next.h - (ch.h + ch.w)) / e : 0;
    if (next && next.f === ch.f) {   // the font's own kern, exactly, where the page agrees
      const tk = tfmKern(fd, ch.c, next.c);
      if (tk !== null && Math.abs(tk - k0) < 0.05 * 65536) k0 = tk;
      else if (tk === null && Math.abs(k0) < 0.02 * 65536) k0 = 0;
    } else if (next && Math.abs(k0) < 0.02 * 65536) k0 = 0;
    const sub = Math.abs(ch.v - lineV) > 0.1 * fd.size;
    // not expanded with the line: a character in a box of its own (a \textsuperscript mark);
    // the page shows which: an expanded line's characters carry its expanded font
    const noexp = lineE ? (fd.e !== lineE && expandable(fd) && !fd.e) || !expandable(fd) : sub;
    return {f: ch.f, fd, c: ch.c, w0: tfmW(fd, ch.c), k0, dv: ch.v - lineV, t: ch.t, src: ch, sub, noexp};
  });
  return boxMetrics({t: 'box', cs, math: box.math, text: box.text});
}

const hyphenCode = (fd) => (fd.mt ? fd.mt.hy : 45);

// how much a line's interword glue is stretched (> 0) or shrunk (< 0), as a ratio of its
// stretchability/shrinkability, measured from its text spaces (0 if none)
function lineRatio(pg, L) {
  const rs = [];
  for (let k = 1; k < L.boxes.length; k++) {
    const a = L.boxes[k - 1], b = L.boxes[k];
    if (a.math || b.math) continue;
    const ch = a.cs[a.cs.length - 1], fd = pg.fonts[ch.f];
    if (!fd || isMathFont(fd)) continue;
    const it = boxItem(pg, a, L.v), g = glueAfter(pg, it);
    const d = b.gap - g.w;
    const r = d >= 0 ? (g.y > 0 ? d / g.y : 0) : (g.z > 0 ? d / g.z : 0);
    rs.push(r);
  }
  // the median: a gap TeX did not make with this glue (a label's skip, another space factor)
  // must not pull the others off
  if (!rs.length) return 0;
  rs.sort((a, b) => a - b);
  const m = rs.length >> 1;
  return rs.length % 2 ? rs[m] : (rs[m - 1] + rs[m]) / 2;
}

// The glue of a gap of TeX's page: the model's (g), if it gives the gap at the line's glue ratio;
// else the glue that does: the space with another space factor (a period TeX did not take as a
// sentence end, or did), or a fixed skip of the gap's width (a label's \enskip, \newblock's skip)
function fitGlue(g, gap, r, ch) {
  const pt = 65536, at = (x) => x.w + (r > 0 ? r * x.y : r * x.z);
  // (small differences are the page's own noise -- expansion, kerns --, not another glue: kept)
  if (gap === undefined || gap === null || Math.abs(at(g) - gap) <= 0.5 * pt) return g;
  if (ch && ch.fd && !glueP('spaceskip').w) {
    const w = fontParam(ch.fd, 2), y = fontParam(ch.fd, 3), z = fontParam(ch.fd, 4), x7 = fontParam(ch.fd, 7) || 0;
    for (const sf of [1000, 1250, 1500, 2000, 3000]) {
      const v = {w: w + (sf >= 2000 ? x7 : 0), y: Math.floor(y * sf / 1000), z: Math.floor(z * 1000 / sf)};
      if (Math.abs(at(v) - gap) <= 0.2 * pt) return {t: 'glue', w: v.w, y: v.y, z: v.z, brk: true, fit: sf};
    }
  }
  // within a point: this space, its natural width set so it makes the gap at the line's ratio
  // (its stretch a guess: 'adj', checked when the line's ratio changes)
  if (Math.abs(at(g) - gap) <= 1.0 * pt) return {t: 'glue', w: gap - (r > 0 ? r * g.y : r * g.z), y: g.y, z: g.z, brk: true, fit: 'adj'};
  // else a skip of its own (a label's \enskip; \newblock's): fixed, its width the gap's
  return {t: 'glue', w: gap, y: 0, z: 0, brk: true, fit: 'rigid'};
}

// TeX's spacing between the atoms of a formula, from what the page shows: thin (3mu), medium
// (4mu plus 2mu minus 4mu) or thick (5mu plus 5mu), at the line's glue ratio; mu = 1/18 em of
// the formula's size. A gap that is none of them (a kern) stays as it is.
function mathGlue(gap, L, box) {
  const mu = (box.cs[0] ? box.cs[0].fd.size : L.size) / 18, r = L.ratio || 0, pt = 65536;
  // a gap is one of the spaces plus, possibly, a kern (an italic correction): the space with
  // the smallest kern that fits, else (no space fits) a kern
  let best = null;
  for (const [w, y, z] of [[3, 0, 0], [4, 2, 4], [5, 5, 0]]) {
    const nat = gap - (r > 0 ? r * y * mu : r * z * mu), kern = nat - w * mu;
    if (kern < -0.25 * pt || kern > 1.5 * pt) continue;
    if (!best || Math.abs(kern) < Math.abs(best.kern)) best = {kern, w: w * mu, y: y * mu, z: z * mu};
  }
  if (best) return {t: 'glue', w: best.w + best.kern, y: best.y, z: best.z, brk: false};
  return {t: 'glue', w: gap, y: 0, z: 0, brk: false};
}
// a paragraph's items from its page lines, as TeX had them before breaking: words that TeX
// hyphenated at a line end are whole again (their hyphen gone); a word continuing after an
// explicit hyphen is marked (TeX does not hyphenate it). tex: where TeX broke the lines, as
// character counts (charBreaks)
function paraItems(pg, lines, tokSet) {
  const items = [], tex = [], joined = new Set();
  let textCh = null;
  for (const L of lines) { if (textCh) break; for (const b of L.boxes) { const c = !b.math && b.cs.find(x => !isMathFont(pg.fonts[x.f])); if (c) { textCh = {fd: pg.fonts[c.f], c: c.c, t: c.t}; break; } } }
  const lineBoxItems = new Array(lines.length);
  for (let li = 0; li < lines.length; li++) {
    const L = lines[li];
    const n = new Map();
    for (const c of L.cs) { const e = pg.fonts[c.f].e; if (e) n.set(e, (n.get(e) || 0) + 1); }
    L.e = 0; let best = 0;
    for (const [e, k] of n) if (k > best) { best = k; L.e = e; }
    // build each boxItem once and reuse for both lineRatio and item assembly
    const bIts = new Array(L.boxes.length);
    for (let bi = 0; bi < L.boxes.length; bi++) bIts[bi] = boxItem(pg, L.boxes[bi], L.v, L.e);
    lineBoxItems[li] = bIts;
    const rs = [];
    for (let k = 1; k < L.boxes.length; k++) {
      const a = L.boxes[k - 1], b = L.boxes[k];
      if (a.math || b.math) continue;
      const ch = a.cs[a.cs.length - 1], fd = pg.fonts[ch.f];
      if (!fd || isMathFont(fd)) continue;
      const g = glueAfter(pg, bIts[k - 1]);
      const d = b.gap - g.w;
      rs.push(d >= 0 ? (g.y > 0 ? d / g.y : 0) : (g.z > 0 ? d / g.z : 0));
    }
    if (!rs.length) L.ratio = 0;
    else { rs.sort((a, b) => a - b); const m = rs.length >> 1; L.ratio = rs.length % 2 ? rs[m] : (rs[m - 1] + rs[m]) / 2; }
  }
  let nch = 0, nBoxes = 0;
  const count = (b) => { nch += b.cs.length; nBoxes++; };
  for (let li = 0; li < lines.length; li++) {
    const L = lines[li], bIts = lineBoxItems[li];
    for (let bi = 0; bi < L.boxes.length; bi++) {
      if (bi === 0 && joined.has(li)) continue;   // the second half of a word broken at the line end
      const b = L.boxes[bi], it = bIts[bi];
      if (items.length && bi > 0) {
        const prev = items[items.length - 1];
        if (prev.math && it.math) items.push(mathGlue(b.gap, L, it));   // inside a formula
        else {
          let last = textCh;
          for (let q = prev.cs.length - 1; q >= 0; q--) if (!isMathFont(prev.cs[q].fd)) { last = prev.cs[q]; break; }
          // (a formula ending in a sub- or superscript -- $x_6$; its digit in a text font, cmr7 --: TeX's
          // \scriptspace (0.5pt) after the script, part of the formula's width, not the space's: taken so where the
          // gap less it is nearer the space at the line's ratio -- a fraction's raised and lowered characters
          // have none)
          const base = glueAfter(pg, prev, textCh), r = L.ratio, at = (x) => x.w + (r > 0 ? r * x.y : r * x.z);
          let gap = b.gap;
          if (!prev.tail && prev.cs.length && prev.cs[prev.cs.length - 1].sub && prev.cs.some(c => isMathFont(c.fd)) &&
              Math.abs(at(base) - (gap - SCRIPTSPACE)) < Math.abs(at(base) - gap)) { gap -= SCRIPTSPACE; prev.tail = SCRIPTSPACE; boxMetrics(prev); }
          let g = fitGlue(base, gap, r, last);
          // a space after a group in another font (\texttt{...} and): TeX set it in the font
          // around the group, the next word's
          let nc = null;
          if (!it.math) for (let q = 0; q < it.cs.length; q++) if (!isMathFont(it.cs[q].fd)) { nc = it.cs[q]; break; }
          if (g.fit === 'rigid' && nc && last && last.fd && nc.fd.base !== last.fd.base) {
            const g2 = fitGlue(glueAfter(pg, prev, textCh, nc.fd), gap, L.ratio, {fd: nc.fd});
            if (g2.fit !== 'rigid') g = g2;
          }
          // (a guess right only at this line's ratio: a gap next to a formula (an accent's kern, a
          // math space), or near a paragraph's start a space of another space factor than TeX gives
          // after that character (a run-in head's skip: theorem, \paragraph))
          if ((g.fit === 'rigid' && (prev.math || it.math)) || g.fit === 'adj' || (typeof g.fit === 'number' && nBoxes <= 4 && !prev.math && g.fit !== spaceFactor(prev))) g.r0 = L.ratio;
          items.push(g);
        }
      }
      items.push(it); count(it);
      // (the text's font: from the box's text before any formula in it -- a formula's script or digit is in
      // a text font, cmr7, not the text's)
      if (!it.math) for (let q = 0; q < it.cs.length; q++) { if (isMathFont(it.cs[q].fd)) break; textCh = it.cs[q]; break; }
    }
    if (li === lines.length - 1) break;
    // the line break: a hyphenated word, an explicit hyphen, or interword glue
    const last = items[items.length - 1], lc = last.cs[last.cs.length - 1];
    const nb = lines[li + 1].boxes[0];
    if (lc && (lc.c === hyphenCode(lc.fd) || lc.c === 45 || lc.c === 127) && nb && !nb.math) {
      const pre = last.text.replace(/[-\u00ad\u2010]$/, ''), word = (pre.split(/[^\p{L}\p{N}]/u).pop() + (nb.text.match(/^[\p{L}\p{N}]+/u) || [''])[0]).toLowerCase();
      const hyphenated = !tokSet || tokSet.has(word.normalize('NFKC'));
      const next = lineBoxItems[li + 1][0];
      if (hyphenated) {   // one word again: TeX's hyphen only existed at the break
        last.cs.pop(); nch--;
        last.cs[last.cs.length - 1].k0 = 0;
        tex.push(nch);
        last.cs.push(...next.cs); last.text = pre + nb.text; boxMetrics(last);
        nch += next.cs.length;
      } else {   // an explicit hyphen: TeX may break after it; the rest is not hyphenated
        tex.push(nch);
        items.push({t: 'pen', p: LB.exhyphenpenalty, w: 0, flag: true});
        next.cont = true;
        items.push(next); count(next);
      }
      joined.add(li + 1);
    } else {
      tex.push(nch);
      items.push(glueAfter(pg, last, textCh));
    }
  }
  tex.push(nch);
  return {items, tex};
}

// where breaks (item indices) end the lines, in characters from the start of the paragraph
function charBreaks(items, breaks) {
  const out = [];
  let n = 0, k = 0;
  for (const b of breaks) {
    for (; k < b && k < items.length; k++) if (items[k].t === 'box') n += items[k].cs.length;
    out.push(n);
  }
  return out;
}
// the item index of a break at character count n (glue or penalty there), or -1
function breakAt(items, n) {
  let c = 0;
  for (let k = 0; k < items.length; k++) {
    if (items[k].t === 'box') c += items[k].cs.length;
    else if (c === n && (items[k].t === 'pen' || (items[k].t === 'glue' && items[k].brk))) return k;
    if (c > n) return -1;
  }
  return -1;
}

// ---------- hyphenation (Liang) ----------
const HYCACHE = new Map();
let HYFOR = null, HYMAX = 10, HYVER = 0;
function hyphenate(word) {
  if (!HYPH) return [];
  if (HYFOR !== HYPH) {
    HYCACHE.clear(); HYFOR = HYPH; HYVER++;
    let mx = 1;
    for (const k in HYPH.pat) if (k.length > mx) mx = k.length;
    HYMAX = Math.min(10, mx);
  }   // another document's patterns
  const key = word + '|' + LB.lefthyphenmin + '|' + LB.righthyphenmin;
  let r = HYCACHE.get(key);
  if (!r) { r = hyphenate1(word); HYCACHE.set(key, r); }
  return r;
}
function hyphenate1(word) {
  const w = word.toLowerCase();
  if (HYPH.exc[w]) return HYPH.exc[w];
  const s = '.' + w + '.', n = s.length, v = new Int8Array(n + 1), pat = HYPH.pat;
  for (let i = 0; i < n; i++) {
    const end = n < i + HYMAX ? n : i + HYMAX;
    for (let j = i + 1; j <= end; j++) {
      const p = pat[s.slice(i, j)];
      if (p) for (let k = 0; k < p.length; k++) if (p[k] > v[i + k]) v[i + k] = p[k];
    }
  }
  const out = [];
  for (let k = LB.lefthyphenmin; k <= w.length - LB.righthyphenmin; k++) if (v[k + 1] & 1) out.push(k);
  return out;
}

// split word boxes at their hyphenation points (TeX's second pass)
// TeX's breaks after explicit hyphens: after a font's \hyphenchar in a word (control-well) TeX puts
// an empty discretionary (\exhyphenpenalty, a hyphen break): the box is split there; the part after
// it is not hyphenated (TeX's hyphenation starts at a word after glue)
function explicitHyphens(items) {
  let any = false;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.t === 'box' && !it.math && it.cs.length > 2) {
      const cs = it.cs;
      for (let k = 1; k < cs.length - 1; k++) if (cs[k].c === hyphenCode(cs[k].fd)) { any = true; break; }
      if (any) break;
    }
  }
  if (!any) return items;
  const out = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.t !== 'box' || it.math) { out.push(it); continue; }
    let start = 0, cont = !!it.cont;
    for (let k = 1; k < it.cs.length - 1; k++) {
      if (it.cs[k].c !== hyphenCode(it.cs[k].fd)) continue;
      out.push(boxMetrics({t: 'box', cs: it.cs.slice(start, k + 1), text: '', math: false, cont}));
      out.push({t: 'pen', p: LB.exhyphenpenalty, w: 0, flag: true});
      start = k + 1; cont = true;
    }
    if (start === 0) { out.push(it); continue; }
    out.push(boxMetrics({t: 'box', cs: it.cs.slice(start), text: '', math: false, cont: true, tail: it.tail}));
  }
  return out;
}

const HYBOX = new WeakMap();   // box -> {sig, parts: [box, ...], hy} (penalties created fresh: nearTie mutates .p)
const WORD_HY_RE = /^([^\p{L}]*)(\p{L}+)([^\p{L}]*)$/u;
const UPPER_RE = /^\p{Lu}/u;
function withHyphens(items) {
  items = explicitHyphens(items);
  const out = [];
  if (HYPH && HYFOR !== HYPH) hyphenate('');   // keep HYVER fresh
  const sig = `${HYVER}|${LB.lefthyphenmin}|${LB.righthyphenmin}|${LB.uchyph > 0 ? 1 : 0}`;
  const hp = LB.hyphenpenalty, minLen = LB.lefthyphenmin + LB.righthyphenmin;
  for (let ii = 0; ii < items.length; ii++) {
    const it = items[ii];
    if (it.t !== 'box' || it.math || it.cont) { out.push(it); continue; }
    let cached = HYBOX.get(it);
    if (!cached || cached.sig !== sig) {
      let parts = null, hy = null;
      const cs = it.cs, ncs = cs.length;
      if (ncs >= minLen) {
        let text = '';
        for (let k = 0; k < ncs; k++) text += cs[k].t;
        const m = text.match(WORD_HY_RE);
        const hc = hyphenCode(cs[0].fd);
        if (m && m[2].length >= minLen && hc >= 0 && hc <= 255 && (LB.uchyph > 0 || !UPPER_RE.test(m[2]))) {
          const pos = hyphenate(m[2]);
          if (pos.length) {
            const cuts = [], lead = m[1].length;
            let n = 0;
            for (let k = 0; k < ncs; k++) {
              const before = n, t = cs[k].t || '';
              n += t.length <= 1 ? t.length : [...t].length;
              if (before < n) for (let pi = 0; pi < pos.length; pi++) if (pos[pi] + lead === n) cuts.push(k);
            }
            if (cuts.length) {
              hy = hyphenChar(cs[0], hc);
              parts = [];
              let start = 0;
              for (let ci = 0; ci < cuts.length; ci++) {
                const k = cuts[ci];
                parts.push(boxMetrics({t: 'box', cs: cs.slice(start, k + 1), text: '', math: false}));
                start = k + 1;
              }
              parts.push(boxMetrics({t: 'box', cs: cs.slice(start), text: '', math: false, tail: it.tail}));
            }
          }
        }
      }
      cached = {sig, parts, hy};
      HYBOX.set(it, cached);
    }
    if (!cached.parts) { out.push(it); continue; }
    const parts = cached.parts, hy = cached.hy, hyW = hy ? hy.w0 : 0;
    for (let pi = 0; pi < parts.length; pi++) {
      if (pi > 0) out.push({t: 'pen', p: hp, w: hyW, flag: true, hy, auto: true});
      out.push(parts[pi]);
    }
  }
  return out;
}
function hyphenChar(c, code) {
  if (code === undefined) code = hyphenCode(c.fd);
  if (!tfmW(c.fd, code)) return null;
  return {f: c.f, fd: c.fd, c: code, w0: tfmW(c.fd, code), k0: 0, dv: 0, t: '-'};
}

// ---------- Knuth-Plass ----------
function badness(t, s) {
  if (t === 0) return 0;
  if (s <= 0) return 10000;
  let r;
  if (t <= 7230584) r = Math.floor((t * 297) / s);
  else if (s >= 1663497) r = Math.floor(t / Math.floor(s / 297));
  else r = t;
  if (r > 1290) return 10000;
  return Math.floor((r * r * r + 0x20000) / 0x40000);
}
// character protrusion into the margins (\lpcode/\rpcode x quad; or as learned from the page)
function protrusion(c, right) {
  if (!c || LB.protrudechars <= 0) return 0;
  if (PAGE.exact || c.fd.mt) {
    const k = codesOf(c.fd, c.c);
    return k && k[right ? 1 : 0] ? Math.round(c.fd.mt.quad * k[right ? 1 : 0] / 1000) : 0;
  }
  const r = (right ? LEARN.pr : LEARN.pl)[c.fd.base + '|' + c.c];
  return r && r[0] > 0 ? r[0] * c.w0 : 0;
}
const protR = (c) => protrusion(c, true), protL = (c) => protrusion(c, false);

// prefix sums over items (width, stretch, shrink, font stretch, font shrink), cached per items array
const SUMS_CACHE = new WeakMap();
function sums(items) {
  const n = items.length;
  const cached = SUMS_CACHE.get(items);
  if (cached && cached.n === n) return cached;
  const W = new Float64Array(n + 1), Y = new Float64Array(n + 1), Z = new Float64Array(n + 1);
  const FST = new Float64Array(n + 1), FSH = new Float64Array(n + 1);
  let w = 0, y = 0, z = 0, fst = 0, fsh = 0;
  for (let i = 0; i < n; i++) {
    const it = items[i], t = it.t;
    if (t === 'box') { w += it.w; fst += it.fst; fsh += it.fsh; }
    else if (t === 'glue') { w += it.w; y += it.y; z += it.z; }
    W[i + 1] = w; Y[i + 1] = y; Z[i + 1] = z; FST[i + 1] = fst; FSH[i + 1] = fsh;
  }
  const out = {W, Y, Z, FST, FSH, n};
  SUMS_CACHE.set(items, out);
  return out;
}
// after a break at b, the line starts at the first box (glue and penalties are discarded)
function startAfter(items, b) { let k = b + 1; while (k < items.length && items[k].t !== 'box') k++; return k; }

// the material of the line from the break after item a to the break at item b
// (b = items.length: the end of the paragraph): widths, stretch, protrusion
function lineMaterial(items, S, a, b, width, lineNo, open, extra) {
  const n = items.length, last = b === n && !open, it = items[b];
  const s = startAfter(items, a);
  let w = S.W[b] - S.W[s], y = S.Y[b] - S.Y[s] + (extra || 0), z = S.Z[b] - S.Z[s];
  let fst = S.FST[b] - S.FST[s], fsh = S.FSH[b] - S.FSH[s];
  let lastC = null;
  if (b < n && it.t === 'pen') {
    w += it.w; lastC = it.hy || null;
    if (it.hy && expandable(it.hy.fd)) { const l = limits(it.hy.fd); fst += it.hy.w0 * l.st / 1000; fsh += it.hy.w0 * l.sh / 1000; }
  }
  if (!lastC) for (let k = b - 1; k >= s; k--) if (items[k].t === 'box') { const cs = items[k].cs; lastC = cs[cs.length - 1]; break; }
  // an indented first line starts with the (empty) indent box: nothing protrudes on the left
  const firstC = lineNo === 0 && width.indented ? null : items[s] && items[s].t === 'box' ? items[s].cs[0] : null;
  // \leftskip, \rightskip, and \parfillskip on the last line
  const bg = last ? PAGE.bgLast : PAGE.bg;
  return {w: w + bg.w, y: y + bg.y, z: z + bg.z, fst, fsh, firstC, lastC, inf: bg.inf, last, s};
}

// badness and fitness class of a line, as pdfTeX's try_break computes them
function lineBadness(items, S, a, b, width, lineNo, open, extra) {
  const M = lineMaterial(items, S, a, b, width, lineNo, open, extra);
  let L = width(lineNo);
  if (LB.protrudechars > 1) L += protL(M.firstC) + (M.last ? 0 : protR(M.lastC));
  let d = Math.round(L - M.w);
  // pdfTeX (\pdfadjustspacing=2): the fonts take the shortfall first; if they can take all of
  // it, what is left is half an expansion step's worth
  if (LB.adjustspacing > 1 && d !== 0) {
    const fst = Math.round(M.fst), fsh = Math.round(M.fsh);
    if (d > 0 && fst > 0) d = fst > d ? Math.floor(Math.floor(fst / Math.max(1, Math.floor(LB.st / LB.step))) / 2) : d - fst;
    else if (d < 0 && fsh > 0) d = fsh > -d ? -Math.floor(Math.floor(fsh / Math.max(1, Math.floor(LB.sh / LB.step))) / 2) : d + fsh;
  }
  if (d > 0) {
    if (M.inf) return {bad: 0, fit: 2};
    const bad = badness(d, M.y); return {bad, fit: bad > 99 ? 0 : bad > 12 ? 1 : 2};
  }
  const bad = -d > M.z ? 10001 : badness(-d, M.z);
  return {bad, fit: bad > 12 ? 3 : 2};
}

function demerits(items, b, bad, fit, prev) {
  const last = b === items.length, it = items[b];
  const pi = last ? -10000 : it.t === 'pen' ? it.p : 0;
  const flag = !last && it.t === 'pen' && !!it.flag;
  const lb = LB.linepenalty + Math.min(bad, 10000);
  let dem = Math.abs(lb) >= 10000 ? 100000000 : lb * lb;
  if (pi > 0) dem += pi * pi; else if (pi > -10000) dem -= pi * pi;
  if (flag && prev.flag) dem += LB.doublehyphendemerits;
  if (last && prev.flag) dem += LB.finalhyphendemerits;
  if (Math.abs(fit - prev.fit) > 1) dem += LB.adjdemerits;
  return {dem, flag, pi};
}

// total demerits of given breaks
function scoreBreaks(items, breaks, width, threshold) {
  setLimits(items);
  const S = sums(items);
  let prev = {b: -1, fit: 2, flag: false}, total = 0;
  const lines = [];
  breaks.forEach((b, li) => {
    const {bad, fit} = lineBadness(items, S, prev.b, b, width, li);
    const {dem, flag} = demerits(items, b, bad, fit, prev);
    lines.push({bad, fit, dem});
    total += dem;
    prev = {b, fit, flag};
  });
  return {total, lines, ok: lines.every(l => l.bad <= threshold)};
}

// break items into lines of widths width(line) (the last line ends the paragraph).
// Returns the break indices (item index; the last one is items.length) or null.
function knuthPlass(items, width, threshold, final, open, extra, track, starts, first) {
  const n = items.length, S = sums(items);
  const SW = S.W, SY = S.Y, SZ = S.Z, SFST = S.FST, SFSH = S.FSH;
  const ex = extra || 0;
  const doProt = LB.protrudechars > 1, doAdj = LB.adjustspacing > 1;
  const stSteps = doAdj ? Math.max(1, Math.floor(LB.st / LB.step)) : 1;
  const shSteps = doAdj ? Math.max(1, Math.floor(LB.sh / LB.step)) : 1;
  const linePen = LB.linepenalty, dblHy = LB.doublehyphendemerits, finHy = LB.finalhyphendemerits, adjDem = LB.adjdemerits;
  const indented = !!width.indented;

  // precompute nextBox[k + 1] = startAfter(items, k) and prevBox[k] = last box index < k
  const nextBox = new Int32Array(n + 2);
  let nb = n;
  nextBox[n + 1] = n;
  for (let k = n - 1; k >= 0; k--) { if (items[k].t === 'box') nb = k; nextBox[k + 1] = nb; }
  nextBox[0] = nb;

  const prevBox = new Int32Array(n + 1);
  let pb = -1;
  for (let k = 0; k <= n; k++) { prevBox[k] = pb; if (k < n && items[k].t === 'box') pb = k; }

  const makeNode = (b, line, fit, dem, prev, flag) => {
    const s = nextBox[b + 1];
    let lw = width(line);
    if (doProt && !(line === 0 && indented) && s < n && items[s].t === 'box') lw += protL(items[s].cs[0]);
    return {b, line, fit, dem, prev, flag, s, sw: SW[s], sy: SY[s], sz: SZ[s], sfst: SFST[s], sfsh: SFSH[s], lw};
  };

  // (starts: the paragraph may begin after any of these breaks, the best of them wins)
  let active = [];
  const initStarts = starts || [-1];
  for (let i = 0; i < initStarts.length; i++) active.push(makeNode(initStarts[i], 0, 2, 0, null, false));
  let nextActive = [];

  const legal = [];
  for (let k = 0; k < n; k++) {
    const it = items[k];
    if (it.t === 'glue' && it.brk && k > 0 && items[k - 1].t === 'box') legal.push(k);
    else if (it.t === 'pen' && it.p < 10000) legal.push(k);
  }
  legal.push(n);   // the end of the paragraph (forced)

  for (let li = 0; li < legal.length; li++) {
    const b = legal[li];
    const isEnd = b === n, last = isEnd && !open, it = isEnd ? null : items[b];
    const isPen = !isEnd && it.t === 'pen';
    const pi = isEnd ? -10000 : isPen ? it.p : 0;
    const flag = isPen && !!it.flag;
    const piDem = pi > 0 ? pi * pi : pi > -10000 ? -(pi * pi) : 0;
    const bg = last ? PAGE.bgLast : PAGE.bg;
    let penW = bg.w, penFst = 0, penFsh = 0, hasHy = false, prVal = 0;
    if (isPen) {
      penW += it.w;
      const hy = it.hy;
      if (hy) {
        hasHy = true;
        if (doProt && !last) prVal = protR(hy);
        if (expandable(hy.fd)) { const l = limits(hy.fd); penFst = hy.w0 * l.st / 1000; penFsh = hy.w0 * l.sh / 1000; }
      }
    }
    const pbi = prevBox[b];
    if (!hasHy && doProt && !last && pbi >= 0) {
      const pcs = items[pbi].cs;
      prVal = protR(pcs[pcs.length - 1]);
    }
    const bw = SW[b] + penW, by = SY[b] + ex + bg.y, bz = SZ[b] + bg.z;
    const bfst = SFST[b] + penFst, bfsh = SFSH[b] + penFsh, bgInf = bg.inf;

    let best0 = null, best1 = null, best2 = null, best3 = null;
    nextActive.length = 0;
    const alen = active.length;
    for (let ai = 0; ai < alen; ai++) {
      const a = active[ai];
      const s = a.s;
      if (s > b) { nextActive.push(a); continue; }
      let L = a.lw;
      if (doProt && !last && (hasHy || pbi >= s)) L += prVal;
      let d = Math.round(L - (bw - a.sw));
      if (doAdj && d !== 0) {
        if (d > 0) {
          const fst = Math.round(bfst - a.sfst);
          if (fst > 0) d = fst > d ? Math.floor(Math.floor(fst / stSteps) / 2) : d - fst;
        } else {
          const fsh = Math.round(bfsh - a.sfsh);
          if (fsh > 0) d = fsh > -d ? -Math.floor(Math.floor(fsh / shSteps) / 2) : d + fsh;
        }
      }
      let bad, fit;
      if (d > 0) {
        if (bgInf) { bad = 0; fit = 2; }
        else { bad = badness(d, by - a.sy); fit = bad > 99 ? 0 : bad > 12 ? 1 : 2; }
      } else {
        const mz = bz - a.sz;
        bad = -d > mz ? 10001 : badness(-d, mz);
        fit = bad > 12 ? 3 : 2;
      }
      if (!(bad > 10000 || pi === -10000)) nextActive.push(a);   // else: deactivate (overfull, or past a forced break)
      if (bad <= threshold || (final && bad > 10000 && alen === 1)) {
        if (first && a.line === 0 && !first.has(b)) continue;
        const lb = linePen + (bad < 10000 ? bad : 10000);
        let dem = (lb >= 10000 || lb <= -10000 ? 100000000 : lb * lb) + piDem;
        if (flag && a.flag) dem += dblHy;
        if (isEnd && a.flag) dem += finHy;
        const df = fit - a.fit;
        if (df > 1 || df < -1) dem += adjDem;
        const tot = dem + a.dem;
        // TeX: d <= minimal_demerits (a later active node wins a tie); new nodes go at the end
        if (fit === 0) { if (!best0 || tot <= best0.dem) best0 = {dem: tot, a}; }
        else if (fit === 1) { if (!best1 || tot <= best1.dem) best1 = {dem: tot, a}; }
        else if (fit === 2) { if (!best2 || tot <= best2.dem) best2 = {dem: tot, a}; }
        else { if (!best3 || tot <= best3.dem) best3 = {dem: tot, a}; }
        // (track: the best demerits of track.m lines ending at each break, for openEnds)
        if (track && a.line + 1 === track.m && !(tot >= track.ends.get(b))) track.ends.set(b, tot);
      }
    }
    if (best0) nextActive.push(makeNode(b, best0.a.line + 1, 0, best0.dem, best0.a, flag));
    if (best1) nextActive.push(makeNode(b, best1.a.line + 1, 1, best1.dem, best1.a, flag));
    if (best2) nextActive.push(makeNode(b, best2.a.line + 1, 2, best2.dem, best2.a, flag));
    if (best3) nextActive.push(makeNode(b, best3.a.line + 1, 3, best3.dem, best3.a, flag));
    const tmp = active; active = nextActive; nextActive = tmp;
    if (!active.length) return null;
  }
  let best = null;
  for (let i = 0; i < active.length; i++) {
    const a = active[i];
    if (a.b === n && (!best || a.dem < best.dem)) best = a;
  }
  if (!best) return null;
  const out = [];
  for (let a = best; a && a.b >= 0; a = a.prev) out.push(a.b);
  return out.reverse();
}

// the expansion limits line_break works with (max_stretch_ratio, cur_font_step): the
// paragraph's first expandable font's
function setLimits(items) {
  LB.st = LB.sh = LB.expand; LB.step = 1;
  for (const it of items) if (it.t === 'box') for (const c of it.cs) if (!c.noexp && expandable(c.fd)) {
    const l = limits(c.fd); LB.st = l.st; LB.sh = l.sh; LB.step = l.step; return;
  }
}

// TeX's line breaking: \pretolerance pass without hyphenation, \tolerance pass with, then
// (\emergencystretch > 0) a final pass with that much more stretch on every line
// is there a layout without break k of result r (from breakParagraph) nearly as good as r's?
const BEFORE = (typeof process !== 'undefined' && process.env && process.env.GTX_BEFORE !== undefined) ? +process.env.GTX_BEFORE : 1;
const TIE = (typeof process !== 'undefined' && process.env && process.env.GTX_TIE !== undefined) ? +process.env.GTX_TIE : 0;
function nearTie(r, k, width, open) {
  // when r came from knuthPlass (pass > 0) and TIE === 0, forbidding a break cannot produce a
  // strictly lower demerit layout (same objective, strict subset of feasible paths)
  if (r.pass > 0 && TIE <= 0 && !open && !r.extra && (r.pass !== 2 || LB.emergencystretch <= 0)) return false;
  const its = r.items, b = r.breaks[k], it = its[b];
  if (!it || (it.t !== 'glue' && it.t !== 'pen')) return false;
  const tol = r.pass === 1 ? LB.pretolerance : Math.min(LB.tolerance, 10000);
  const save = it.t === 'glue' ? it.brk : it.p;
  if (it.t === 'glue') it.brk = false; else it.p = 10000;
  let alt = null;
  try { alt = knuthPlass(its, width, tol, r.pass !== 1, open, r.extra); } finally { if (it.t === 'glue') it.brk = save; else it.p = save; }
  if (!alt) return false;
  const a = scoreBreaks(its, r.breaks, width, 10000).total, c = scoreBreaks(its, alt, width, 10000).total;
  // (TeX's breaks kept -- the model does not find them itself --: only when the model knows of no
  // better layout either; else TeX very likely breaks anew)
  return c - a < (r.pass === 0 ? 0 : TIE);
}

// a paragraph that goes on past the page: m lines may also end before the page's last word (the
// rest goes over to the next page). For each such end (as a character count), how much better
// (demerits) its lines are than the layout ending where the page ends now
function openEnds(items, width, m, r) {
  const tol = r.pass === 1 ? LB.pretolerance : r.pass === 4 ? 10000 : Math.min(LB.tolerance, 10000);
  setLimits(items);
  const track = {m, ends: new Map()};
  knuthPlass(items, width, tol, r.pass !== 1 && r.pass !== 2, true, r.extra, track);
  const atN = track.ends.get(items.length), out = new Map();
  if (atN === undefined) return out;
  const cb = charBreaks(items, [...track.ends.keys()]);
  [...track.ends.entries()].forEach(([b, d], k) => { if (b < items.length) out.set(cb[k], atN - d); });
  return out;
}

// a paragraph that began before this page (or column): TeX may also start this page's part later
// (its first words go back to the column before) or earlier (the last words there come over).
// items: this page's part, after the last line before (pre items, ending with the glue its break
// discarded: base) when known. How much better (demerits) the best m lines from another start are
// than those from base (-Infinity: no other start). One run for base, one for all the others
const CONT_SLACK = typeof process !== 'undefined' && process.env && process.env.GTX_SLACK !== undefined ? +process.env.GTX_SLACK : 0;
const CONT_STARTS = 6, CONT_LINES = 30, CONT_OLD = new WeakMap();
const count0 = (its, b) => { let n = 0; for (let k = 0; k < b; k++) if (its[k].t === 'box') n += its[k].cs.length; return n; };
function contGain(items, width, m, r, open, base, first) {
  const tol = r.pass === 1 ? LB.pretolerance : r.pass === 4 ? 10000 : Math.min(LB.tolerance, 10000);
  const final = r.pass !== 1 && r.pass !== 2;
  setLimits(items);
  const legal = (k) => { const it = items[k]; return (it.t === 'glue' && it.brk && k > 0 && items[k - 1].t === 'box') || (it.t === 'pen' && it.p < 10000); };
  const alts = [];
  for (let k = base - 1, n = 0; k >= 0 && n < CONT_STARTS; k--) if (legal(k)) { alts.push(k); n++; }   // earlier
  for (let k = base + 1, n = 0; k < first && n < CONT_STARTS; k++) if (legal(k)) { alts.push(k); n++; }   // later
  if (!alts.length) return -Infinity;
  // with the line before (base >= 0): whole layouts from its start, its end at base or at another
  // start (the lines before it stay as they are: the totals compare as TeX's do)
  if (base >= 0) {
    const best = (fs) => { const t = {m: m + 1, ends: new Map()}; knuthPlass(items, width, tol, final, open, r.extra, t, null, new Set(fs)); return t.ends.get(items.length); };
    const at0 = best([base]), alt = best(alts);
    return at0 === undefined ? Infinity : alt === undefined ? -Infinity : at0 - alt;
  }
  const best = (st) => { const t = {m, ends: new Map()}; knuthPlass(items, width, tol, final, open, r.extra, t, st); return t.ends.get(items.length); };
  const at0 = best([base]), alt = best(alts.sort((x, y) => x - y));
  return at0 === undefined || alt === undefined ? -Infinity : at0 - alt;
}

// the column before (dir -1) or after (+1) P's in reading order, of the same width: on this page
// (two columns) or the page before or after (P.prevPg / P.nextPg, when the caller has them)
function sideCol(pg, P, dir) {
  const lines = charLines(pg), geo = geometry(pg, lines);
  if (!geo) return null;
  const ci = lines[P.l0].col, me = geo.cols[ci];
  if (!me) return null;
  const same = (c) => Math.abs((c.R - c.L) - (me.R - me.L)) < 65536;
  const order = (g) => g.cols.map((c, i) => i).filter((i) => same(g.cols[i])).sort((x, y) => g.cols[x].L - g.cols[y].L);
  const o = order(geo), k = o.indexOf(ci);
  if (k >= 0 && k + dir >= 0 && k + dir < o.length) return {src: pg, lines, col: o[k + dir]};
  const other = dir < 0 ? P.prevPg : P.nextPg;
  if (!other) return null;
  const L2 = charLines(other), G2 = geometry(other, L2);
  if (!G2) return null;
  const o2 = order(G2);
  return o2.length ? {src: other, lines: L2, col: dir < 0 ? o2[o2.length - 1] : o2[0]} : null;
}
// a paragraph's part in another column: its items and TeX's breaks there (page state kept)
function partItems(src, Q, P) {
  const saveLB = Object.assign({}, LB), savePAGE = PAGE;
  try { usePage(src, Q); const r = paraItems(src, Q.lines, P.tokSet); r.joint = null; const lb = [...r.items].reverse().find((it) => it.t === 'box'); if (lb) r.joint = glueAfter(src, lb, null); return r; }
  finally { Object.assign(LB, saveLB); PAGE = savePAGE; }
}
const endsWord = (b) => { const c = b && b.t === 'box' && !b.math && b.cs[b.cs.length - 1]; return !!c && c.c !== hyphenCode(c.fd) && c.c !== 45; };
// the part of P's paragraph in the column before (P begins at a column's top)
function prevPart(pg, P) {
  if (P.prevDone) return P.prev;
  P.prevDone = true; P.prev = null;
  const sc = sideCol(pg, P, -1);
  if (!sc) return null;
  const size = P.lines[0].size;
  let k = -1;   // (its last line of text: not a page number or running foot)
  for (let i = 0; i < sc.lines.length; i++) if (sc.lines[i].col === sc.col && Math.abs(sc.lines[i].size - size) < 0.05 * size && sc.lines[i].cs.length >= 12) k = i;
  if (k < 0) return null;
  const Q = paraAround(sc.src, k);
  if (!Q || !Q.open || Q.align !== 'j' || Q.l1 !== k) return null;
  const r = partItems(sc.src, Q, P), lb = [...r.items].reverse().find((it) => it.t === 'box');
  if (!endsWord(lb) || !r.joint) return null;   // (a word going on over the break)
  P.prev = {items: r.items, tex: r.tex, indent: Q.indent, joint: r.joint};
  return P.prev;
}
// the part of P's paragraph in the column after (P goes on past its column)
function nextPart(pg, P) {
  if (P.nextDone) return P.next;
  P.nextDone = true; P.next = null;
  const sc = sideCol(pg, P, 1);
  if (!sc) return null;
  const size = P.lines[0].size;
  const k = sc.lines.findIndex((l) => l.col === sc.col && Math.abs(l.size - size) < 0.05 * size);
  if (k < 0) return null;
  const Q = paraAround(sc.src, k);
  if (!Q || Q.l0 !== k || Q.align !== 'j' || Q.indent > 0 || sc.lines[k].indented) return null;
  const r = partItems(sc.src, Q, P);
  P.next = {items: r.items, tex: r.tex, open: Q.open};
  return P.next;
}
// A paragraph broken over columns or pages: all of it broken as TeX does (the lines in each column
// stay as many). true: the model breaks it as TeX did before the edit, and after it keeps the lines
// in the other columns and breaks this part as r; false (LEARN.why): not; null: no other part at
// hand, or the model does not break all of it as TeX did
const WHOLE_OLD = new WeakMap();
function wholeCheck(pg, P, items, oldItems, oldTex, r, width) {
  const W = wholeParts(pg, P, oldItems, oldTex, width);
  if (!W) return null;
  if (W.nx && !endsWord(W.lastBox(items))) return null;
  if (!W.ok0) return null;   // (the model does not break all of it as TeX did: the checks of this part only)
  if (W.brk(items) !== W.want(items, charBreaks(r.items, r.breaks))) { LEARN.why = 'breaks change across the column break'; return false; }
  return true;
}
// wholeCheck's parts that do not depend on the edit: the paragraph's parts in the other columns,
// and whether the model breaks all of it as TeX did before the edit (cached by oldItems); null if
// no other part is at hand. Also worked out ahead of a keystroke (prepWhole).
function wholeParts(pg, P, oldItems, oldTex, width) {
  const pv = P.top ? prevPart(pg, P) : null, nx = P.open ? nextPart(pg, P) : null;
  if (!pv && !nx) return null;
  const lastBox = (its) => { for (let k = its.length - 1; k >= 0; k--) if (its[k].t === 'box') return its[k]; return null; };
  const qc = pv ? count0(pv.items, pv.items.length) : 0;
  const join = (its) => (pv ? pv.items.concat([pv.joint]) : []).concat(its, nx ? [glueAfter(pg, lastBox(its), null)].concat(nx.items) : []);
  const want = (its, tex) => JSON.stringify((pv ? pv.tex : []).concat(tex.map((t) => t + qc), nx ? nx.tex.map((t) => t + qc + count0(its, its.length)) : []));
  let w = width;
  if (pv) { w = (li) => width(1) - (li === 0 ? pv.indent : 0); w.indented = pv.indent > 0; }
  const open = nx ? nx.open : P.open;
  const brk = (its) => { const b = breakParagraph(join(its), w, open); return b ? JSON.stringify(charBreaks(b.items, b.breaks)) : null; };
  let ok0 = WHOLE_OLD.get(oldItems);
  if (ok0 === undefined) { ok0 = brk(oldItems) === want(oldItems, oldTex); WHOLE_OLD.set(oldItems, ok0); }
  return {pv, nx, lastBox, want, brk, ok0};
}

function breakParagraph(items, width, open) {
  items = explicitHyphens(items);
  setLimits(items);
  let br = LB.pretolerance >= 0 ? knuthPlass(items, width, LB.pretolerance, false, open) : null;
  if (br) return {items, breaks: br, pass: 1};
  const hy = withHyphens(items);
  const tol = Math.min(LB.tolerance, 10000);
  br = knuthPlass(hy, width, tol, LB.emergencystretch <= 0, open);
  if (br) return {items: hy, breaks: br, pass: 2};
  if (LB.emergencystretch > 0) {
    br = knuthPlass(hy, width, tol, true, open, LB.emergencystretch);
    if (br) return {items: hy, breaks: br, pass: 3, extra: LB.emergencystretch};
  }
  br = knuthPlass(hy, width, 10000, true, open);
  return br ? {items: hy, breaks: br, pass: 4} : null;
}

// ---------- setting the lines ----------
// lines: [{cs: [{src (item char), x, dv, e (expansion; null: not expanded)}], e}] from the chosen
// breaks, justified to width(line) like pdfTeX's hpack: fonts stretch first (up to their limit,
// in whole steps), the glue takes the rest
function setLines(items, breaks, width, open) {
  setLimits(items);
  const out = [], S = sums(items);
  let prevB = -1;
  breaks.forEach((b, li) => {
    const M = lineMaterial(items, S, prevB, b, width, li, open);
    const parts = items.slice(M.s, b);
    const tail = b < items.length && items[b].t === 'pen' && items[b].hy ? items[b].hy : null;
    let L = width(li);
    const pl = LB.protrudechars > 0 ? protL(M.firstC) : 0, pr = LB.protrudechars > 0 && !M.last ? protR(M.lastC) : 0;
    L += pl + pr;
    let d = L - M.w, ratio = 0;
    if (LB.adjustspacing > 0) {
      if (d > 0 && M.fst > 0 && !M.inf) ratio = Math.min(1, d / M.fst);
      else if (d < 0 && M.fsh > 0) ratio = Math.max(-1, d / M.fsh);
    }
    // each character's expansion (per font limit, \efcode), and what it adds
    const ex = (c) => {
      if (!ratio || c.noexp || !expandable(c.fd)) return null;
      const l = limits(c.fd), lim = ratio > 0 ? l.st : l.sh;
      return fixStep(Math.round(ratio * lim * efOf(c) / 1000), l.step);
    };
    let grown = 0;
    for (const it of parts) if (it.t === 'box') it.cs.forEach((c, k) => {
      const e = ex(c), kern = k < it.cs.length - 1 ? c.k0 : 0;
      if (e) grown += expandedW(c.w0, e) - c.w0 + (kern ? expandedW(kern, e) - kern : 0);
    });
    if (tail) { const e = ex(tail); if (e) grown += expandedW(tail.w0, e) - tail.w0; }
    d -= grown;
    // the glue: finite stretch/shrink at ratio r; infinite stretch (\parfillskip, ragged
    // \rightskip) takes a positive rest
    const ls = glueP('leftskip'), rs = glueP('rightskip'), pf = M.last ? glueP('parfillskip') : ZG;
    let r = 0, infRest = 0;
    if (d > 0) { if (M.inf) infRest = d; else r = M.y > 0 ? d / M.y : 0; }
    else if (d < 0) r = M.z > 0 ? d / M.z : 0;
    const set = (g, inf) => g.w + (inf ? 0 : (r > 0 ? r * g.y : r * g.z));
    const infTotal = (ls.yo > 0 ? ls.y : 0) + (rs.yo > 0 ? rs.y : 0) + (pf.yo > 0 ? pf.y : 0);
    let x = -pl + set(ls, ls.yo > 0) + (ls.yo > 0 && infTotal ? infRest * ls.y / infTotal : 0);
    const cs = [];
    const place = (c, kern) => {
      const e = ex(c);
      cs.push({src: c, x, dv: c.dv, e: !c.noexp && expandable(c.fd) ? (e || 0) : null});
      x += e ? expandedW(c.w0, e) + (kern ? expandedW(kern, e) : 0) : c.w0 + kern;
    };
    for (const it of parts) {
      if (it.t === 'box') { it.cs.forEach((c, k) => place(c, k < it.cs.length - 1 ? c.k0 : 0)); if (it.tail) x += it.tail; }   // (tail: a formula's \scriptspace)
      else if (it.t === 'glue') x += it.w + (r > 0 ? r * it.y : r * it.z);
    }
    if (tail) { place(tail, 0); cs[cs.length - 1].hyph = true; }
    // (guess: the ratios of the lines where spaces of this line were guessed, see fitGlue)
    const guess = parts.filter(it => it.t === 'glue' && it.r0 !== undefined);
    out.push({cs, e: ratio, w: x, r, guess: guess.length ? guess : null});
    prevB = b;
  });
  return out;
}

// ---------- predicting a paragraph after an edit ----------
// the paragraph around char line li: lines l0..l1 (contiguous, same size, from an indented or
// first line to one that does not reach the right margin); open: it goes on past the page
function paraAround(pg, li) {
  const lines = charLines(pg), geo = geometry(pg, lines);
  if (!geo || !lines[li] || lines[li].col < 0) return null;
  const col = geo.cols[lines[li].col], X = lines[li];
  const sameFont = (a, b) => lines[a].col === lines[b].col && Math.abs(lines[a].size - lines[b].size) < 0.05 * lines[a].size;
  const step = (a, b) => lines[b].v - lines[a].v;
  let l0 = li, l1 = li, bs = geo.bs;
  if (X.align === 'c') {
    // centered lines (\centering: a title, a heading, a caption) one baselineskip apart
    const ok = (a, b) => sameFont(a, b) && lines[a].align === 'c' && lines[b].align === 'c' && step(a, b) > 0.9 * X.size && step(a, b) < 1.8 * X.size;
    while (l0 > 0 && ok(l0 - 1, l0)) l0--;
    while (l1 + 1 < lines.length && ok(l1, l1 + 1)) l1++;
    if (l1 > l0) bs = step(l0, l0 + 1); else bs = Math.max(geo.bs * X.size / lines[li].size, 1.2 * X.size);
  } else if (listItem(lines, li, col, (geo.bsBy && geo.bsBy[X.size]) || geo.bs, pg)) {
    return listItem(lines, li, col, (geo.bsBy && geo.bsBy[X.size]) || geo.bs, pg);
  } else if (ragged(lines, li, col, (geo.bsBy && geo.bsBy[X.size]) || geo.bs)) {
    // ragged right (\raggedright captions, table cells): the run of lines at the left edge
    bs = (geo.bsBy && geo.bsBy[X.size]) || geo.bs;
    [l0, l1] = ragged(lines, li, col, bs);
    const ps = lines.slice(l0, l1 + 1);
    return {l0, l1, lines: ps, open: false, L: col.L, R: col.R, indent: 0, bs, col, align: 'r'};
  } else {
    bs = (geo.bsBy && geo.bsBy[X.size]) || geo.bs;   // this text size's baseline distance
    const same = (a, b) => sameFont(a, b) && Math.abs(step(a, b) - bs) < 0.15 * bs;
    while (l0 > 0 && !lines[l0].indented && lines[l0 - 1].justified && same(l0 - 1, l0)) l0--;
    while (lines[l1].justified && l1 + 1 < lines.length && same(l1, l1 + 1) && !lines[l1 + 1].indented) l1++;

  }
  const ps = lines.slice(l0, l1 + 1);
  const align = X.align === 'c' ? 'c' : ps.some(l => l.justified) ? 'j' : 'r';
  const indent = lines[l0].indented && align === 'j' ? col.indent : 0;
  // a full last line: the paragraph goes on (past the page or column; a footnote or float may
  // follow it here) - a paragraph's own last line is short (\parfillskip)
  // contd: it began before (on the page or column before): a body-text paragraph, not indented, that
  // does not start with a capital (mid-sentence), with no line of its size above it in its column
  const sizes = new Map(); for (const l of lines) if (!l.num) sizes.set(Math.round(l.size * 10), (sizes.get(Math.round(l.size * 10)) || 0) + 1);
  const body = [...sizes.entries()].reduce((a, b) => (b[1] > a[1] ? b : a))[0];
  const t0 = (lines[l0].cs.find(c => /\S/.test(c.t)) || {t: ''}).t;
  // (top: the same, also starting with a capital -- a sentence may begin at the column's top --: its
  // part in the column before is looked for, see wholeCheck)
  const top = align === 'j' && !lines[l0].indented && Math.round(lines[l0].size * 10) === body &&
    !lines.slice(0, l0).some(l => l.col === lines[l0].col && Math.abs(l.size - lines[l0].size) < 0.05 * l.size);
  const contd = top && !/^\p{Lu}/u.test(t0);
  return {l0, l1, lines: ps, open: align === 'j' && setJustified(pg, lines[l1]), contd, top, L: col.L, R: col.R, indent, bs, col, align};
}

// a line that reaches the margin because it was justified (its fonts expanded or its spaces
// stretched/shrunk), not a paragraph's last line that happens to be about full (\parfillskip
// sets that at its natural width)
function setJustified(pg, L) {
  if (!L.justified) return false;
  if (pg) { const fonts = pg.fonts; if (L.cs.some(c => fonts[c.f] && fonts[c.f].e)) return true; return Math.abs(lineRatio(pg, L)) > 0.02; }
  return true;
}

// a list item (enumerate, itemize, description): lines hanging at one edge Lh right of the
// column's, the first of them after a label (its text starts at Lh, the label to the left).
// The paragraph is the item's text: the label stays where TeX put it.
function listItem(lines, li, col, bs, pg, labelled) {
  const pt = 65536;
  const same = (a, b) => lines[a].col === lines[b].col && Math.abs(lines[a].size - lines[b].size) < 0.02 * lines[a].size &&
                         Math.abs(lines[b].v - lines[a].v - bs) < 0.15 * bs;
  // where the text of a labelled line starts: its first box that begins right of the label
  const textStart = (k) => { const bx = lines[k].boxes; return bx.length > 1 ? bx[1].x0 : null; };
  const at = (k, x) => Math.abs(lines[k].x0 - x) < 0.6 * pt;
  let Lh = null, first = -1;
  const X = lines[li];
  // (labelled: also a labelled first line set in from the margin -- an item of a list set in, its label right of
  // the margin --: its text's start is where the line below starts, a baseline down, the line full)
  const lab = li + 1 < lines.length && same(li, li + 1) && lines[li].justified && textStart(li) !== null && at(li + 1, textStart(li));
  if (labelled && X.x0 > col.L + 2 * pt && lab && textStart(li) > X.x0 + 2 * pt) { Lh = textStart(li); first = li; }
  else if (X.x0 > col.L + 2 * pt) Lh = X.x0;   // a hanging line
  // (a labelled first line with a line below it is full: a paragraph's short last line whose second word starts
  // where the next paragraph's indented first line does -- 'the ground.' over an indent -- is no list item)
  else if (li + 1 < lines.length && same(li, li + 1) && lines[li].justified && textStart(li) !== null && at(li + 1, textStart(li))) { Lh = textStart(li); first = li; }
  if (Lh === null || Lh > col.R - 60 * pt) return null;
  let l0 = li;
  if (first < 0) {
    while (l0 > 0 && same(l0 - 1, l0) && at(l0 - 1, Lh) && lines[l0 - 1].justified) l0--;
    // the labelled first line above
    if (l0 > 0 && same(l0 - 1, l0) && lines[l0 - 1].justified && textStart(l0 - 1) !== null &&
        Math.abs(textStart(l0 - 1) - Lh) < 0.6 * pt && lines[l0 - 1].x0 < Lh - 2 * pt) first = l0 - 1;
    else return null;   // a hanging block without a label: not a list item we know
  }
  let l1 = Math.max(li, first + 1);
  while (lines[l1].justified && l1 + 1 < lines.length && same(l1, l1 + 1) && at(l1 + 1, Lh)) l1++;
  if (!(at(first + 1, Lh)) || l1 < first + 1) return null;
  Lh = textStart(first);   // exactly (a hanging line's first character may protrude)
  // the first line without its label
  const F = lines[first], tb = F.boxes.filter(b => b.x0 >= Lh - 0.6 * pt);
  if (!tb.length) return null;
  const cs = tb.flatMap(b => b.cs);
  const head = {v: F.v, size: F.size, cs, boxes: tb, x0: tb[0].x0, x1: F.x1, justified: F.justified, col: F.col, indented: false, align: 'j'};
  const ps = [head].concat(lines.slice(first + 1, l1 + 1));
  return {l0: first, l1, lines: ps, open: setJustified(pg, lines[l1]), L: Lh, R: col.R, indent: 0, hang: true, bs, col, align: 'j'};
}
// The list item around line li (listItem) where the page's geometry left its hanging lines out of their
// column: a line set in by \leftmargin past the column's indent gets no column of its own (col -1), and
// a block of such lines may be taken for a column of its own with the same edges (another index). Here
// the column is the one li lies in (its line within its edges -- one such, or several with the same edges),
// and every line within those edges -- of no column, or of one with the same edges -- is taken as its
// (justified when TeX set it full, below): the item's lines are found as listItem finds them, a label's
// line and lines hanging at its text's start, a baseline apart. Or null. (Only to find TeX's lines' item:
// texParaLines; their every check is made on it as on any other)
function hangItem(pg, li) {
  const lines = charLines(pg), geo = geometry(pg, lines), pt = 65536, X = lines[li];
  if (!geo || !X) return null;
  const inside = (l, c) => l.x0 > c.L - 3 * pt && l.x1 < c.R + 0.5 * l.size;
  const sameEdges = (a, b) => Math.abs(a.L - b.L) < pt && Math.abs(a.R - b.R) < pt;
  const cs = X.col >= 0 ? [geo.cols[X.col]] : geo.cols.filter(c => inside(X, c));
  if (!cs.length || !cs.every(c => sameEdges(c, cs[0]))) return null;
  const c0 = cs[0], ci = geo.cols.indexOf(c0);
  // (justified: reaching the right edge and set so by TeX -- its glue stretched or shrunk, or its fonts
  // expanded (setJustified) --: a paragraph's last line at about its natural width, near the edge, ends the
  // chain of the item's lines -- the item's next paragraph (no \listparindent, no \parskip) or a nested
  // list's label line after it is no line of this one)
  const tj = (l) => Math.abs(l.x1 - c0.R) < 0.4 * l.size && setJustified(pg, Object.assign({}, l, {justified: true}));
  const norm = lines.map(l => {
    if (l.col !== ci && (l.col >= 0 ? !sameEdges(geo.cols[l.col], c0) : !inside(l, c0))) return l;
    return Object.assign({}, l, {col: ci, justified: tj(l)});
  });
  return listItem(norm, li, c0, (geo.bsBy && geo.bsBy[X.size]) || geo.bs, pg, true);
}

// [l0, l1] if line li is in a ragged-right block: consecutive lines of one size and spacing at
// the column's left edge, at least two of them (not the last) ending short of the margin
function ragged(lines, li, col, bs) {
  const pt = 65536, X = lines[li];
  const left = (k) => Math.abs(lines[k].x0 - col.L) < 0.4 * lines[k].size;
  const same = (a, b) => lines[a].col === lines[b].col && Math.abs(lines[a].size - lines[b].size) < 0.02 * lines[a].size &&
                         Math.abs(lines[b].v - lines[a].v - bs) < 0.15 * bs;
  if (!left(li) || X.align === 'c') return null;
  let l0 = li, l1 = li;
  while (l0 > 0 && same(l0 - 1, l0) && left(l0 - 1)) l0--;
  while (l1 + 1 < lines.length && same(l1, l1 + 1) && left(l1 + 1)) l1++;
  let short = 0;
  for (let k = l0; k < l1; k++) if (!lines[k].justified && lines[k].x1 < col.R - 2 * pt) short++;
  void pt;
  return l1 > l0 && short >= 2 ? [l0, l1] : null;
}

// the characters TeX makes of `word` in font fd (ligatures, kerns from the TFM); null if a
// character has no code in the font
function wordChars(f, fd, word) {
  const t = TFM[fd.base]; if (!t) return null;
  const codes = [];
  for (const ch of word) {
    let c = LEARN.code[fd.base + '|' + ch];
    if (c === undefined) { const a = ch.codePointAt(0); if (a >= 33 && a < 127) c = a; }
    if (c === undefined || !t.w[c]) return null;
    codes.push(c);
  }
  // TeX's ligature/kern program (ops other than =: are treated like it)
  const out = [];
  let k = 0, cur = codes[0];
  while (cur !== undefined) {
    const next = codes[k + 1];
    let kern = 0, lig = null;
    if (next !== undefined) for (const [nx, op, val] of (t.lk[cur] || [])) {
      if (nx !== next) continue;
      if (op === 0) kern = tfmKern(fd, cur, next) || 0; else lig = val;
      break;
    }
    if (lig !== null) { cur = lig; k++; continue; }   // the ligature takes the next character's place
    out.push({f, fd, c: cur, w0: tfmW(fd, cur), k0: kern, dv: 0, t: LEARN.text[fd.base + '|' + cur] || String.fromCharCode(cur), src: null});
    k++; cur = codes[k];
  }
  return out;
}

// a page font for (base, size, expansion e) like template fd, made if the page has none
function fontVariant(fonts, fd, e) {
  const tfm = e ? fd.base + (e > 0 ? '+' : '') + e : fd.base;
  let idx = fonts[IDX];
  if (!idx) {
    idx = new Map(); let max = 0;
    for (const id in fonts) { const x = fonts[id]; idx.set(x.tfm + '|' + x.size + '|' + x.key, +id); max = Math.max(max, +id); }
    Object.defineProperty(fonts, IDX, {value: idx, enumerable: false});
    Object.defineProperty(fonts, MAXID, {value: max, writable: true, enumerable: false});
  }
  const k = tfm + '|' + fd.size + '|' + fd.key;
  let id = idx.get(k);
  if (id === undefined) {
    id = ++fonts[MAXID];
    fonts[id] = Object.assign({}, fd, {tfm, e, xs: (1 + e / 1000) * (fd.extend ? fd.extend / 1000 : 1), _w: undefined});
    idx.set(k, id);
  }
  return id;
}
const IDX = Symbol('fontIndex'), MAXID = Symbol('maxFontId');
const DEAD = {t: 'x'};   // a glyph of a page that a predicted page no longer has

// the model sets TeX's own lines of the paragraph where TeX set them (within 1.5 pt)
function checkLines(P, items, tex, width, x00) {
  const hy = withHyphens(items), br = tex.map(n => breakAt(hy, n)).slice(0, -1).concat([hy.length]);
  if (!br.every(b => b >= 0)) return false;
  return lineErrors(P, setLines(hy, br, width, P.open), x00);
}

// how far (sp) the model sets each of TeX's lines from where TeX did; false if over 1.5 pt
function lineErrors(P, set, x00) {
  const err = [];
  for (let li = 0; li < set.length; li++) {
    const x0 = x00 + (li === 0 ? P.indent : 0);
    let worst = 0;
    for (const pc of set[li].cs) { const src = pc.src.src; if (src) worst = Math.max(worst, Math.abs(x0 + pc.x - src.h)); }
    if (worst > 1.5 * 65536) return false;
    err.push(worst);
  }
  return err;
}

// TeX's breaks of the paragraph kept (those after the edit moved by its length), for a
// paragraph whose breaks the model does not find itself: only if no line then gets worse
// than the worst TeX had (or 50) and none becomes overfull, so TeX very likely keeps them too
function keptBreaks(P, items, oldItems, oldTex, editAt, width) {
  const count = (its, a, b) => { let n = 0; for (let k = a; k < b; k++) if (its[k].t === 'box') n += its[k].cs.length; return n; };
  const c0 = count(oldItems, 0, editAt.i0), c1 = c0 + count(oldItems, editAt.i0, editAt.i1 + 1);
  const delta = count(items, 0, items.length) - count(oldItems, 0, oldItems.length);
  const want = [];
  for (let k = 0; k < oldTex.length - 1; k++) {
    const t = oldTex[k];
    if (t > c0 && t < c1) { LEARN.why = 'edit across a line end'; return null; }
    want.push(t <= c0 ? t : t + delta);
  }
  const hy = withHyphens(items), br = want.map(n => breakAt(hy, n));
  if (!br.every(b => b >= 0)) { LEARN.why = 'line end not found'; return null; }
  br.push(hy.length);
  const oh = withHyphens(oldItems), ob = oldTex.slice(0, -1).map(n => breakAt(oh, n)).concat([oh.length]);
  let worst = 50;
  if (ob.every(b => b >= 0)) for (const l of scoreBreaks(oh, ob, width, 10000).lines) worst = Math.max(worst, l.bad);
  for (const l of scoreBreaks(hy, br, width, 10000).lines) if (l.bad > worst || l.bad > 10000) { LEARN.why = 'a line would get worse'; return null; }
  return {items: hy, breaks: br, pass: 0};
}

// does the model set the paragraph as TeX did? (breaks, and positions within half a point)
function checkModel(P, items, tex, width, x00) {
  const old = breakParagraph(items, width, P.open);
  if (!old || JSON.stringify(charBreaks(old.items, old.breaks)) !== JSON.stringify(tex)) return false;
  return lineErrors(P, setLines(old.items, old.breaks, width, P.open), x00);
}
// a font of the page with glyph outlines for TeX font base (a virtual font's glyphs)
function rawFont(pg, base) {
  const m = pg._raw || (pg._raw = new Map());
  if (!m.has(base)) m.set(base, Object.values(pg.fonts).find(x => x.base === base && x.pfb !== '-') || null);
  return m.get(base);
}

// The page with the paragraph P laid out again from items (TeX's line breaking and
// justification); what follows on the page moves by the change in lines. Returns a new page.
// the lines' boxes: \hsize wide, starting \leftskip before the text (a paragraph set with
// inset margins, e.g. an abstract)
const finW = (g) => (g.yo > 0 && g.y ? 0 : g.w);
function lineWidth(P) {
  const ls = glueP('leftskip'), rs = glueP('rightskip');
  const width = (li) => P.R - P.L + finW(ls) + finW(rs) - (li === 0 ? P.indent : 0);
  width.indented = P.indent > 0 || !!P.hang;   // the first line starts with a box (indent, label): nothing protrudes
  return width;
}
const lineOrigin = (P) => P.L - finW(glueP('leftskip'));

const OPEN_OLD = new WeakMap();
function relayout(pg, P, items, oldItems, oldTex, editAt) {
  const width = lineWidth(P), x00 = lineOrigin(P);
  // the model must reproduce the paragraph as TeX set it (same breaks, every character within
  // half a point), else no prediction: better none than a wrong one. A predicted page carries
  // the verdict for its paragraph (typing goes on there).
  const pkey = Math.round(P.lines[0].v);
  const r = P.keep ? keptBreaks(P, items, oldItems, oldTex, editAt, width) : breakParagraph(items, width, P.open);
  if (!r) { LEARN.why = LEARN.why || 'no layout'; return null; }
  // changes the model cannot see the effect of: lines added to or taken from a paragraph that
  // goes on past the page (TeX re-breaks all of it), or a centered/ragged one (a title: what
  // follows is set differently); an overfull line
  const nl = r.breaks.length;
  if (nl !== P.lines.length && (P.open || P.align !== 'j')) { LEARN.why = 'line count changes here'; return null; }
  // a paragraph over columns or pages, with its other parts at hand: all of it checked (and the
  // checks of this part's ends below)
  const whole = (P.top || P.open) && oldTex && editAt ? wholeCheck(pg, P, items, oldItems, oldTex, r, width) : null;
  if (whole === false) return null;
  const nowCB = oldTex && editAt ? charBreaks(r.items, r.breaks) : null;
  if (P.open && oldTex) {
    // a paragraph going on past the page: TeX breaks all of it, also what this page does not
    // show; predict only if its breaks stay where they were (moved by the edit's length)
    const count = (its, a, b) => { let n = 0; for (let k = a; k < b; k++) if (its[k].t === 'box') n += its[k].cs.length; return n; };
    const c0 = count(oldItems, 0, editAt.i0), c1 = c0 + count(oldItems, editAt.i0, editAt.i1 + 1);
    const delta = count(items, 0, items.length) - count(oldItems, 0, oldItems.length);
    const now = nowCB;
    for (let k = 0; k < oldTex.length - 1; k++) {
      const t = oldTex[k], want = t <= c0 ? t : t >= c1 ? t + delta : null;
      if (want === null || now[k] !== want) { LEARN.why = 'breaks change in a paragraph that goes on'; return null; }
    }
    // TeX weighs the whole paragraph, also its lines on the next page, which the model does not
    // see: it may end this page's part earlier (a word goes over) when that makes these lines
    // better. TeX did not before the edit, so the lines over there make up for at least the gain
    // it had then; predicted only if no such ending gains more now than it did before the edit
    const mk = (its) => r.pass === 1 ? explicitHyphens(its) : withHyphens(its);
    const g1 = openEnds(r.items, width, r.breaks.length, r);
    const okey = r.pass + ':' + (r.extra || 0) + ':' + oldTex.length;
    let ocache = OPEN_OLD.get(oldItems), g0 = ocache && ocache[okey];
    if (!g0) {
      g0 = openEnds(mk(oldItems), width, oldTex.length, r);
      if (!ocache) OPEN_OLD.set(oldItems, ocache = {});
      ocache[okey] = g0;
    }
    for (const [c, d1] of g1) {
      const co = c <= c0 ? c : c >= c1 + delta ? c - delta : null, d0 = co === null ? undefined : g0.get(co);
      if (d1 > 0 && (d0 === undefined || d1 > d0 + CONT_SLACK)) { LEARN.why = 'breaks change in a paragraph that goes on'; return null; }
    }
  }
  if (P.contd && oldTex && editAt && nowCB.findIndex(t => t > count0(oldItems, editAt.i0)) < CONT_LINES) {
    // the same at the start, when it began in the column before: TeX did not start this page's
    // part elsewhere before the edit; predicted only if no other start gains more now than then
    const count = (its, a, b) => { let n = 0; for (let k = a; k < b; k++) if (its[k].t === 'box') n += its[k].cs.length; return n; };
    const c0 = count(oldItems, 0, editAt.i0);
    const mk = (its) => r.pass === 1 ? explicitHyphens(its) : withHyphens(its);
    // (the lines from the top to 3 past the edited one)
    const nowB = nowCB;
    let el = nowB.findIndex(t => t > c0); if (el < 0) el = nowB.length - 1;
    const W = Math.min(r.breaks.length, el + 4);
    const win = (its, br) => W < br.length ? its.slice(0, br[W - 1]) : its;
    const g1 = contGain(win(r.items, r.breaks), width, W, r, W < r.breaks.length || P.open, -1, r.breaks[0]);
    // (before the edit: the same for every keystroke until TeX's page comes)
    const key = r.pass + ':' + W;
    let g0 = (CONT_OLD.get(oldItems) || {})[key];
    if (g0 === undefined) {
      const o = mk(oldItems), ob = (breakParagraph(oldItems, width, P.open) || {}).breaks;
      g0 = ob && ob.length >= W ? contGain(win(o, ob), width, W, {pass: r.pass, extra: r.extra}, W < ob.length || P.open, -1, ob[0]) : -Infinity;
      CONT_OLD.set(oldItems, Object.assign(CONT_OLD.get(oldItems) || {}, {[key]: g0}));
    }
    if (g1 > 0 && g1 > g0) { LEARN.why = 'breaks change in a paragraph that began before'; return null; }
  }
  // Only local re-breaking is predicted: the breaks before the edit stay, and after it the lines are
  // back in step with the old ones (moved by the edit's length) within two lines. A change that
  // ripples through the paragraph rests on near-ties between whole layouts, where TeX's exact sums
  // decide (the model's would be a guess)
  if (oldTex && editAt && !P.keep && !(typeof process !== 'undefined' && process.env.NOLOCAL)) {
    const count = (its, a, b) => { let n = 0; for (let k = a; k < b; k++) if (its[k].t === 'box') n += its[k].cs.length; return n; };
    const c0 = count(oldItems, 0, editAt.i0);
    const delta = count(items, 0, items.length) - count(oldItems, 0, oldItems.length);
    const now = nowCB;
    let k = 0;
    // (the line just before the edited one may change: a word can come back from it)
    let kb = 0; while (kb < oldTex.length - 1 && oldTex[kb] <= c0) kb++;
    while (k < oldTex.length - 1 && oldTex[k] <= c0) { if (now[k] !== oldTex[k] && k < kb - BEFORE) { LEARN.why = 'the change would ripple through the paragraph'; return null; } k++; }
    const d = now.length - oldTex.length;
    let sync = -1;
    for (let j = k; j < now.length - 1 && j <= k + 2; j++) { const o = j - d; if (o >= k && o < oldTex.length && now[j] === oldTex[o] + delta) { sync = j; break; } }
    if (now.length - 1 > k + 2 && sync < 0) { LEARN.why = 'the change would ripple through the paragraph'; return null; }
    if (sync >= 0) for (let j = sync; j < now.length; j++) { const o = j - d; if (o < 0 || o >= oldTex.length || now[j] !== oldTex[o] + delta) { LEARN.why = 'the change would ripple through the paragraph'; return null; } }
  }
  // a near tie: without one of the breaks around the edit, the best layout is about as good. TeX's
  // exact sums (font expansion, spacing adjustments) then decide between them: not predicted
  if (oldTex && editAt) {
    const count = (its, a, b) => { let n = 0; for (let k = a; k < b; k++) if (its[k].t === 'box') n += its[k].cs.length; return n; };
    const c0 = count(oldItems, 0, editAt.i0);
    const now = nowCB;
    let el = now.findIndex(t => t > c0); if (el < 0) el = now.length - 1;
    for (const k of [el, el + 1]) if (k < r.breaks.length - 1 && nearTie(r, k, width, P.open)) { LEARN.why = 'a near tie between layouts'; return null; }
  }
  const S0 = sums(r.items);
  let pb = -1;
  for (let li = 0; li < nl; li++) {
    if (lineBadness(r.items, S0, pb, r.breaks[li], width, li, P.open).bad > 10000) { LEARN.why = 'overfull'; return null; }
    pb = r.breaks[li];
  }
  const set = setLines(r.items, r.breaks, width, P.open);
  // a one-line paragraph that has to shrink its font (wider than the line now): seen where TeX
  // shrank only the spaces (amsart, a line after a display), not understood: not predicted.
  // (The last line of a longer paragraph shrinks its font as modelled.)
  const LLs = set[set.length - 1];
  if (!P.open && P.align === 'j' && set.length === 1 && LLs.e < 0) { LEARN.why = 'a one-line paragraph that has to shrink'; return null; }
  // a space whose glue was guessed from one gap (a theorem head's skip taken for a space): right only
  // at the ratio it was seen at
  // (its error: the change in ratio times its stretch or shrink, which is about as unsure as it is big)
  const unsure = (L, g) => Math.abs(L.r - g.r0) * Math.max(L.r > 0 ? g.y : g.z, 65536) > 0.3 * 65536;
  if (set.some(L => L.guess && L.guess.some(g => unsure(L, g)))) {
    LEARN.why = 'a space of unknown stretch on a changed line';
    return null;
  }
  return paraPage(pg, P, set, {x00, pkey, items, tex: nowCB || charBreaks(r.items, r.breaks)});
}

// The page with paragraph P's lines replaced by set (lines of {cs: [{src: item character, x, e}]}):
// TeX's glyphs re-placed, what follows in the column moved. o: x00 (where lines start), pkey,
// vOf(li) (a line's baseline), dv (how far what follows moves; default: by lines), exact (set is
// TeX's own: no check of the model, no indent added), items/tex (the plan for the next keystroke),
// fonts (more page fonts by id)
function paraPage(pg, P, set, o) {
  const x00 = o.x00, pkey = o.pkey, vLast0 = P.lines[P.lines.length - 1].v;
  const vOf = o.vOf || ((li) => li < P.lines.length ? P.lines[li].v : vLast0 + (li - P.lines.length + 1) * P.bs);
  const out = {w: pg.w, h: pg.h, fonts: Object.assign({}, pg.fonts, o.fonts || {}), ops: [], imgs: pg.imgs, chars: [], pred: true,
               texBase: pg.texBase || pg, sameOld: Object.assign({}, pg.sameOld, {[pkey]: {i: P.setIndex || 0, keep: !!P.keep, err: P.lineErr}}), par: pg.par, pars: pg.pars, mt: pg.mt};
  const lines = charLines(pg.texBase || pg);   // the text block: as on the TeX page this one descends from (cached)
  const vLast = P.lines[P.lines.length - 1].v;
  const dLines = set.length - P.lines.length, dv = o.dv !== undefined ? o.dv : dLines * P.bs;
  // (a page with lineno's numbers (lineNumbers): a line added or taken away numbers the lines after it anew,
  // and TeX's line past the old ones gets a number the page has not)
  if (dLines && (lines.nums || charLines(pg).nums)) { LEARN.why = 'TeX lines: a line more or less where lines are numbered'; return null; }
  // the bottom of the text block: lines below it (footer, page number) stay
  const inRange = (l) => l.x0 >= P.L - 6 * 65536 && l.x1 <= P.R + 6 * 65536 || (l.x0 < P.R && l.x1 > P.L && P.R - P.L > l.x1 - l.x0);
  let bottom = -Infinity;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.justified && l.col >= 0 && inRange(l) && l.v > bottom) bottom = l.v;
  }
  bottom = bottom > -Infinity ? Math.max(vLast, bottom) : pg.h;
  // (TeX's lines (exact): what the page has in the margin beside them is not TeX's paragraph's -- lineno's
  // line numbers, a margin note's line on a baseline of it --; TeX puts it there after the paragraph is
  // broken (the output routine, by the lines' count). A line set anew with characters in the margin, set
  // apart from its text (more than half its size from the run of its characters in the column, 3 pt of
  // room: protrusion, an overfull line's text runs on) and not where TeX has one of its characters: they
  // would be erased with the line; and lines added or taken away -- what follows in the column moves --
  // with characters in the margin beside that (outside the text block): they stay, TeX's move or are
  // numbered anew. Refused)
  if (o.exact) {
    const pt = 65536, geo = geometry(pg, charLines(pg)), cs0 = geo ? geo.cols : [];
    for (let li = 0; li < P.lines.length; li++) {
      const sl = set[li];
      if (sl && sl.same) continue;
      const own = P.lines[li].cs.filter(c => !c.m).sort((a, b) => a.h - b.h), size = P.lines[li].size || 10 * pt;
      let a = own.findIndex(c => c.h + (c.w || 0) > P.L - 3 * pt && c.h < P.R + 3 * pt), b = a;
      for (let i = a; i >= 0 && i < own.length; i++) if (own[i].h < P.R + 3 * pt) b = i;
      const gap = Math.min(0.5 * size, 3 * pt);   // (a number set 5 pt from its line: \linenumbersep)
      while (a > 0 && own[a].h - (own[a - 1].h + (own[a - 1].w || 0)) <= gap) a--;
      while (b >= 0 && b + 1 < own.length && own[b + 1].h - (own[b].h + (own[b].w || 0)) <= gap) b++;
      const margin = a < 0 ? own : own.filter((c, i) => i < a || i > b);
      if (margin.some(c => !(sl && sl.cs.some(pc => pc.src.c === c.c && Math.abs(x00 + pc.x - c.h) < 0.1 * pt)))) { LEARN.why = 'TeX lines: characters in the margin beside a line'; return null; }
    }
    // (the margins beside the paragraph's column, up to the next column: the gutter of a page of two
    // with its numbers; the column's own edges, not the paragraph's -- a list item's hanging lines)
    const col0 = cs0.find(c => P.L >= c.L - 6 * pt && P.L <= c.R + 6 * pt), CL = Math.min(P.L, col0 ? col0.L : P.L), CR = Math.max(P.R, col0 ? col0.R : P.R);
    const lb = Math.max(-Infinity, ...cs0.filter(c => c.R < CL - 6 * pt).map(c => c.R)), rb = Math.min(Infinity, ...cs0.filter(c => c.L > CR + 6 * pt).map(c => c.L));
    if (dv && pg.chars.some(ch => !ch.m && ch.v > vLast + P.bs * 0.3 && ch.v <= bottom + 1 && ((ch.h + (ch.w || 0) < CL - 3 * pt && ch.h > lb + 3 * pt) || (ch.h > CR + 3 * pt && ch.h + (ch.w || 0) < rb - 3 * pt)))) { LEARN.why = 'TeX lines: characters in the margin beside what moves'; return null; }
  }
  // what follows in the paragraph's column moves (a full-width column: everything below)
  const inCol = (x) => x >= P.L - 6 * 65536 && x <= P.R + 6 * 65536;
  const shift = (y, x) => (dv && y > vLast + P.bs * 0.3 && y <= bottom + 1 && (x === undefined || inCol(x))) ? dv : 0;
  // lines added or taken away on a full page: what follows flows over to (or back from) the
  // next page, where TeX's page breaking decides (widows, floats): not predicted
  if (dv) {
    let lowest = -Infinity;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.col >= 0 && inRange(l) && l.v > vLast + P.bs * 0.3 && l.v > lowest) lowest = l.v;
    }
    if (lowest > -Infinity && (dv > 0 ? lowest + dv > bottom + 1 : lowest > bottom - 3 * P.bs)) {
      LEARN.why = 'the page would reflow'; return null;
    }
    // (TeX's lines (exact), fewer, of the last paragraph of its column -- no line of the column below it --:
    // the column ended where TeX's page builder broke it. With the room now free it may break later -- what
    // began the next column or page comes back: a line, a heading with its lines, a box that did not fit --,
    // or, \flushbottom (twocolumn, twoside), the column's glue is set anew to fill it: every line above
    // moves down; or the page's columns are balanced anew (multicols, flushend). Only on the document's last
    // page -- the caller knows it so (o.last: the run that made it got to \end{document}; a page after it
    // not loaded is no sign) -- does nothing come back (\end{document}'s \clearpage: \vfil), and only for
    // the main text: a footnote's or a bottom float's paragraph (in a box) is set below that \vfil, at the
    // page's foot -- what is left of it moves down. And only with the page all one column: every line of it
    // over the paragraph's measure -- none beside it, as a second column's, however short (too few lines
    // for geometry to know it a column) --, and none below it -- a list's hanging lines, the text after a
    // list's last item, starting left of it --, which TeX moves up with it and the shift above does not
    // (only to the last line of a column); nor a rule or a picture beside or below it. But the page's number
    // at its foot (\ps@plain: a few digits, the page's last line). Else refused)
    if (o.exact && dv < 0 && lowest === -Infinity) {
      const pt = 65536, over = (x0, x1) => x1 > P.L - 6 * pt && x0 < P.R + 6 * pt;
      const last = lines.reduce((a, l) => (!a || l.v > a.v ? l : a), null);
      const foot = (l) => l === last && l.cs.length >= 1 && l.cs.length <= 4 && l.cs.every(c => /^[0-9]$/.test(c.t));
      const stray = lines.some(l => !foot(l) && (!over(l.x0, l.x1) || l.v > vLast + P.bs * 0.3)) ||
        pg.ops.some(op => (op.t === 'r' || op.t === 'i') && (!over(op.h, op.h + (op.w || 0)) || op.v - (op.ht || 0) > vLast));
      if (o.last !== true || o.nextPg || o.nested || stray) { LEARN.why = 'TeX lines: lines taken from the last paragraph of its column'; return null; }
    }
  }
  // the paragraph's characters and glyphs
  const paraChars = [], lineChars = [];
  let dropped = false, missing = false;
  let col = '#000';
  findCol: for (let i = 0; i < P.lines.length; i++) {
    const cs = P.lines[i].cs;
    for (let j = 0; j < cs.length; j++) if (cs[j].o1 > cs[j].o0) { col = pg.ops[cs[j].o0].col; break findCol; }
  }
  // a line with exactly the characters of one of TeX's lines keeps TeX's positions
  const oldLine = new Map();
  for (let k = 0; k < P.lines.length; k++) if (P.lines[k].cs.length) oldLine.set(P.lines[k].cs[0], k);
  const sameAs = (sl) => {
    const first = sl.cs[0] && sl.cs[0].src.src, k = first ? oldLine.get(first) : undefined;
    if (k === undefined) return -1;
    const own = P.lines[k].cs, slcs = sl.cs;
    if (own.length !== slcs.length) return -1;
    for (let i = 0; i < own.length; i++) if (own[i] !== slcs[i].src.src) return -1;
    return k;
  };
  const errAt = (li) => (P.lineErr ? P.lineErr[Math.min(li, P.lineErr.length - 1)] || 0 : 0);
  let inexact = false;
  let cv0 = Infinity, cv1 = -Infinity;   // (the baselines of the lines set anew: the others are pg's own)
  for (let li = 0; li < set.length; li++) {
    const sl = set[li], v = vOf(li);
    // (TeX's positions known (exact) and not the old line's -- an alignment's row moved by a wider one below:
    // its characters, each the page's first of its kind, are the old line's own -- not kept where they were)
    let k = li < P.lines.length && !(o.exact && sl.same === false) ? sameAs(sl) : -1;
    // (nor one whose characters TeX puts elsewhere: each where TeX has it, from its baseline and x00, to 0.05 pt --
    // else the glue above it changed (\lineskip under a deeper line, a taller one's height) or its origin did:
    // set anew where TeX has it. By the characters, not the line's v: that is its first character's, an accent's)
    if (k === li && o.exact) {
      const own = P.lines[k].cs, hx = Number.isFinite(o.x00);
      if (own.some((ch, i) => Math.abs(ch.v - (v + sl.cs[i].src.dv)) >= 0.05 * 65536 || (hx && Math.abs(ch.h - (o.x00 + sl.cs[i].x)) >= 0.05 * 65536))) k = -1;
    }
    if (!o.exact && k !== li && Math.max(errAt(li), errAt(li - 1 < 0 ? 0 : li - 1), errAt(li + 1)) > 0.5 * 65536) inexact = true;
    const lcs = lineChars[li] = [];
    if (k === li) {   // unchanged: TeX's own glyphs, where TeX put them
      const own = P.lines[k].cs;
      for (let i = 0; i < own.length; i++) {
        const ch = own[i], o0 = out.ops.length;
        for (let q = ch.o0; q < ch.o1; q++) out.ops.push(pg.ops[q]);
        const nc = Object.assign({}, ch, {o0, o1: out.ops.length});
        paraChars.push(nc); lcs.push(nc);
        sl.cs[i].src.src = nc;   // the item's character is now this page's
      }
      continue;
    }
    if (v < cv0) cv0 = v;
    if (v > cv1) cv1 = v;
    if (v > bottom + 1) { dropped = true; continue; }   // the paragraph now runs over the page (TeX moves it on)
    const x0 = x00 + (li === 0 && !o.exact ? P.indent : 0);
    for (let pi = 0; pi < sl.cs.length; pi++) {
      const pc = sl.cs[pi], c = pc.src, e = pc.e === null ? c.fd.e : pc.e;
      const h = x0 + pc.x, vv = v + c.dv;
      const f = pc.e === null ? c.f : fontVariant(out.fonts, c.fd, e);
      const o0 = out.ops.length;
      const scale = (1 + e / 1000);
      if (c.src && c.src.o1 > c.src.o0) {   // a character of the page: its glyphs, re-expanded
        const s0 = c.src, e0 = 1 + (pg.fonts[s0.f].e || 0) / 1000;
        for (let q = s0.o0; q < s0.o1; q++) {
          const op = pg.ops[q], rf = pg.fonts[op.f];
          const rid = pc.e === null ? op.f : fontVariant(out.fonts, rf, e);
          const nh = h + (op.h - s0.h) * scale / e0, nv = vv + (op.v - s0.v);
          out.ops.push({t: 'g', f: rid, c: op.c, h: nh, v: nv, X: nh, Y: nv, sc: 1, col: op.col, m: null});
        }
      } else {   // a new character: the glyphs its virtual font is made of (as learned)
        const vf = VF[c.fd.base];
        const gl = LEARN.vf[c.fd.base + '|' + c.c] || (vf && vf.chars[c.c] ? vf.chars[c.c].map(([rn, rc, dh, dvv]) => [rn.replace(/[+-]\d+$/, ''), rc, dh, dvv]) : null) ||
                   (c.fd.pfb !== '-' ? [[c.fd.base, c.c, 0, 0]] : null);
        if (!gl || !gl.length) missing = true;
        else for (let gi = 0; gi < gl.length; gi++) {
          const [rb, rc, dh, dvv] = gl[gi];
          const tmpl = rawFont(pg, rb);
          if (!tmpl) { missing = true; continue; }
          const rid = fontVariant(out.fonts, Object.assign({}, tmpl, {size: c.fd.size, e: 0, tfm: rb, xs: tmpl.extend ? tmpl.extend / 1000 : 1}), e);
          const nh = h + dh * c.fd.size * scale, nv = vv + dvv * c.fd.size;
          out.ops.push({t: 'g', f: rid, c: rc, h: nh, v: nv, X: nh, Y: nv, sc: 1, col, m: null});
        }
      }
      const nc = {f, c: c.c, h, v: vv, o0, o1: out.ops.length, m: null, vf: c.fd.pfb === '-', t: c.t};
      paraChars.push(nc); lcs.push(nc);
      if (!pc.hyph) c.src = nc;   // the item's character is now this page's (not a line-end hyphen)
    }
  }
  // a character whose glyphs are not known (no page showed it, no virtual font map): better
  // no prediction than a gap
  if (missing) { LEARN.why = 'unknown glyph'; return null; }
  // (TeX's lines past the page's last one, of a paragraph that ended here -- not one going on in the next
  // column or page, its part there as it was --: whether the page has room for them -- the last paragraph of
  // a page not full -- or TeX moves them (and maybe one before, a widow) on is not known: refused)
  if (dropped && o.exact && !P.open) { LEARN.why = 'TeX lines: past the page\'s last line'; return null; }
  // a line set again where the model was not within half a point of TeX: it would wiggle
  if (inexact) { LEARN.why = 'model not exact on this line'; return null; }
  // the new page: the old glyph list (the paragraph's old glyphs marked dead, what moved
  // replaced), the paragraph's new glyphs appended; characters in reading order, the
  // paragraph's where its old ones were
  const ops = pg.ops.slice();
  const moveOp = (op, d) => (d ? Object.assign({}, op, {v: op.v + d, Y: op.Y !== undefined ? op.Y + d : undefined}) : op);
  const paraSet = new Set();
  for (let i = 0; i < P.lines.length; i++) {
    const cs = P.lines[i].cs;
    for (let j = 0; j < cs.length; j++) {
      const ch = cs[j];
      paraSet.add(ch);
      for (let k = ch.o0; k < ch.o1; k++) ops[k] = DEAD;
    }
  }
  if (dv) {
    const owned = new Uint8Array(pg.ops.length);
    for (let i = 0; i < pg.chars.length; i++) { const ch = pg.chars[i]; for (let k = ch.o0; k < ch.o1; k++) owned[k] = 1; }
    for (let k = 0; k < pg.ops.length; k++) {   // what follows moves (glyphs of characters: below)
      if (owned[k]) continue;
      const op = pg.ops[k];
      const Y = op.t === 'g' ? op.Y : op.v, d = op.m ? 0 : shift(Y, op.t === 'g' ? op.X : op.h);
      if (d) ops[k] = Y + d > bottom + 1 ? DEAD : moveOp(op, d);
    }
  }
  const chars = [];
  let inserted = false;
  const putPara = () => {
    for (let i = 0; i < paraChars.length; i++) {
      const ch = paraChars[i], o0 = ops.length;
      for (let k = ch.o0; k < ch.o1; k++) ops.push(out.ops[k]);
      ch.o0 = o0; ch.o1 = ops.length;
      chars.push(ch);
    }
  };
  for (let i = 0; i < pg.chars.length; i++) {
    const ch = pg.chars[i];
    if (paraSet.has(ch)) { if (!inserted) { putPara(); inserted = true; } continue; }
    const d = ch.m || !dv ? 0 : shift(ch.v, ch.h);
    if (!d) { chars.push(ch); continue; }
    if (ch.v + d > bottom + 1) { for (let k = ch.o0; k < ch.o1; k++) ops[k] = DEAD; continue; }   // pushed off the page
    for (let k = ch.o0; k < ch.o1; k++) ops[k] = moveOp(pg.ops[k], d);
    chars.push(Object.assign({}, ch, {v: ch.v + d}));
  }
  if (!inserted) putPara();
  // the rules of TeX's lines (o.rules, per line [{h, dv: its bottom below the baseline, w, ht}]: a
  // fraction's bar, an underline): the paragraph's old rules go, all of these come (o.rules is given
  // also when TeX's lines have none: an underline deleted goes)
  let ruled = false;
  // (where the old ones may be: o.ruleZone, when it is known better -- a table's rules above its first row)
  const rTop = o.ruleZone ? o.ruleZone.y0 : P.lines[0].v - 1.2 * P.lines[0].size, rBot = o.ruleZone ? o.ruleZone.y1 : vLast + 0.6 * P.lines[0].size;
  if (o.rules) {
    const pt = 65536, inX = (op) => op.h >= P.L - 6 * pt && op.h <= P.R + 6 * pt;
    const come = [];   // (TeX's, where they are drawn)
    for (let li = 0; li < set.length; li++) {
      const rs = o.rules[li], v = vOf(li);
      if (!rs || !rs.length || v > bottom + 1) continue;
      const x0 = x00 + (li === 0 && !o.exact ? P.indent : 0);
      for (const r of rs) come.push({h: x0 + r.h, v: v + r.dv, w: r.w, ht: r.ht});
    }
    // (one of TeX's past the column's margin -- a framed box overfull into it, its right side --: the old
    // ones there are not looked at, one left would be drawn twice: refused)
    if (come.some(c => !inX(c))) { LEARN.why = 'TeX lines: a rule past the column'; return null; }
    // (the old ones: in o.ruleZone, if given; else those within an old line's own band, an underline or a
    // fraction's bar. A rule near the paragraph outside every band -- the underline of the paragraph before,
    // a frame -- may be another's or the paragraph's own, which the edit may have taken away: refused. So is
    // one in the first line's band above all its characters, or in the last line's below them -- an \hrule
    // just above or below the paragraph, a neighbour's underline --, unless TeX's lines have one just there
    // (it is drawn again))
    const bw = o.bg ? Math.max(0, ...o.bg.tl.map(l => l.w || 0)) : 0;
    // (LaTeX's \footnoterule -- \kern-3pt \hrule width .4\columnwidth \kern2.6pt, which the output routine
    // (\@makecol) sets after the column's text and \skip\footins, above \footins's material --: no item of any
    // paragraph's lines. Under the column's last paragraph, or over its first footnote's (in a box, o.bg): a thin
    // rule from the column's left edge (the box's), .4 of its width, and the nearest ink under it 2.6 pt below
    // it -- the first footnote line's box as tall as its ink, \footnotesep's strut shorter --, nothing else
    // (no rule, no picture) between them. It stays where it is as long as what is around it does: the
    // footnote's first line's ink (hd4), the last line's depth above it (texParaLines) -- left as it is,
    // neither gone nor drawn)
    const fnRule = (op) => {
      if (op.ht > pt || !(op.w > 0)) return false;
      const cw = o.bg ? bw : P.col ? P.col.R - P.col.L : P.R - P.L, cl = o.bg ? o.x00 : P.col ? P.col.L : P.L;
      if (Math.abs(op.h - cl) >= 0.05 * pt || Math.abs(op.w - 0.4 * cw) >= 0.05 * pt) return false;
      let top = Infinity;
      for (const ch of pg.chars) {
        if (ch.m || ch.h >= op.h + op.w || ch.h + (ch.w || 0) <= op.h || ch.v <= op.v - op.ht) continue;
        const e = pg.fonts[ch.f] && tfmHD(pg.fonts[ch.f], ch.c);
        if (!e) return false;
        top = Math.min(top, ch.v - e[0]);
      }
      return top < Infinity && Math.abs(top - op.v - 2.6 * pt) < 0.02 * pt &&
        !pg.ops.some(q => q !== op && (q.t === 'r' || q.t === 'i') && !q.m && q.v > op.v - op.ht && q.v - q.ht < top && q.h < op.h + op.w && q.h + q.w > op.h);
    };
    let gone;
    // (the footnotes' rule in a display's zone too: a display ending just above a small \skip\footins)
    if (o.ruleZone) gone = (op) => op.v >= rTop && op.v - op.ht <= rBot && !fnRule(op);
    else {
      const L0 = P.lines[0], Ln = P.lines[P.lines.length - 1];
      const band = (op, l) => { const s = l.size || L0.size; return op.v - op.ht >= l.v - 0.9 * s && op.v <= l.v + 0.45 * s; };
      const ink = (l) => {
        let t = Infinity, b = -Infinity;
        for (const ch of l.cs) { if (ch.m) continue; const e = tfmHD(pg.fonts[ch.f], ch.c); if (!e) return null; t = Math.min(t, ch.v - e[0]); b = Math.max(b, ch.v + e[1]); }
        return t < Infinity ? {t, b} : null;
      };
      const i0 = ink(L0), iN = ink(Ln), left = come.slice();
      const drawn = (op) => { const k = left.findIndex(c => Math.abs(c.h - op.h) < 2 && Math.abs(c.v - op.v) < 2 && Math.abs(c.w - op.w) < 2 && Math.abs(c.ht - op.ht) < 2); return k >= 0 && !!left.splice(k, 1); };
      // (a paragraph in a box (o.bg): only rules across the box's own width -- one in a minipage beside it on
      // a line's band (its footnotes' rule) is that box's: left, and refused as next to the paragraph)
      const inBox = (op) => !o.bg || (op.h < o.x00 + bw + pt && op.h + op.w > o.x00 - pt);
      gone = (op) => inBox(op) && P.lines.some(l => band(op, l));
      // (a background -- a \colorbox's, a framed box's fill --: one rule behind every line, from above the
      // first's band to below the last's, across all of them. It is the box's, not a neighbour's; with the
      // lines where they were, as many, the box keeps its size and it stays as it is)
      const s0 = L0.size, sn = Ln.size || s0, xl = Math.min(...P.lines.map(l => l.x0)), xr = Math.max(...P.lines.map(l => l.x1));
      const same = set.length === P.lines.length && P.lines.every((l, i) => Math.abs(vOf(i) - lineBase(l)) < 0.1 * pt);
      // (only for a paragraph nested in a box (o.bg: TeX's lines of it), and only where the box provably keeps
      // its size: TeX's first line as tall and its last as deep as the old ink, the old fill as far above the
      // ink as below it (no strut the edit may have taken away), the lines from the same left to the same
      // right (a box of its content's width), and no rule of TeX's own on it (the paragraph's own \colorbox))
      const bgOK = (() => {
        const b = o.bg;
        if (!b || !same || !i0 || !iN || !b.tl.length) return false;
        const t0 = b.tl[0], tn = b.tl[b.tl.length - 1];
        if (!Number.isFinite(t0.ht) || !Number.isFinite(tn.dp)) return false;
        if (Math.abs(t0.ht - (L0.v - i0.t)) > 0.05 * pt || Math.abs(tn.dp - (iN.b - Ln.v)) > 0.05 * pt) return false;
        let nl = Infinity, nr = -Infinity;
        for (const l of b.tl) for (const c of l.cs) { nl = Math.min(nl, o.x00 + c.h); nr = Math.max(nr, o.x00 + c.h + cwidth(b.fdOf(c.f), c.c)); }
        return Math.abs(nl - xl) <= 0.1 * pt && Math.abs(nr - xr) <= 0.1 * pt;
      })();
      const behind = (op) => bgOK && op.v - op.ht <= L0.v - 0.9 * s0 && op.v >= Ln.v + 0.45 * sn && op.h <= xl && op.h + op.w >= xr &&
        Math.abs((i0.t - (op.v - op.ht)) - (op.v - iN.b)) <= 0.05 * pt &&
        !come.some(c => c.h < op.h + op.w && c.h + c.w > op.h && c.v - c.ht < op.v && c.v > op.v - op.ht);
      // (and so not taken away with the old lines either: a small \skip\footins puts it in the last line's band)
      const inBand = gone;
      gone = (op) => inBand(op) && !fnRule(op);
      for (const op of pg.ops) {
        if (op.t !== 'r' || op.m || !inX(op) || op.v < rTop || op.v - op.ht > rBot || behind(op)) continue;
        if (fnRule(op)) continue;
        const edge = !gone(op) || (band(op, L0) && (!i0 || op.v <= i0.t + 2)) || (band(op, Ln) && (!iN || op.v - op.ht >= iN.b - 2));
        if (edge && !(gone(op) && drawn(op))) { LEARN.why = 'TeX lines: a rule next to the paragraph'; return null; }
      }
    }
    // (TeX's rules come in one colour: the old rules' (a table's black rules among coloured text), or with
    // none the old glyphs'; in more than one -- a \textcolor{red}{\uline{...}} in black text with another
    // underline, or one in coloured text --: which one is a rule's is not known, refused)
    const rc = new Set(), gc = new Set(), black = (c) => c === 'rgb(0,0,0)' ? '#000' : c;
    for (const l of P.lines) for (const ch of l.cs) for (let q = ch.o0; q < ch.o1; q++) gc.add(black(pg.ops[q].col));
    for (let k = 0; k < pg.ops.length; k++) {
      const op = pg.ops[k];
      if (op.t === 'r' && !op.m && inX(op) && gone(op)) { ops[k] = DEAD; ruled = true; rc.add(black(op.col)); }
    }
    const cols = rc.size ? rc : gc;
    if (come.length && cols.size > 1) { LEARN.why = 'TeX lines: rules in a paragraph of more than one colour'; return null; }
    const rcol = cols.size ? [...cols][0] : col;
    for (const c of come) { ops.push({t: 'r', h: c.h, v: c.v, w: c.w, ht: c.ht, col: rcol, m: null}); ruled = true; }
  }
  out.ops = ops; out.chars = chars;
  // for its words: the page it came from, the paragraph's place and its new characters
  out.wbase = {base: pg, y0: P.lines[0].v, y1: vLast, L: P.L, R: P.R, dv, bottom, chars: paraChars};
  // the next keystroke in this paragraph starts from here: its items (their characters now on
  // this page), its lines, and where the model broke them
  if (!dropped) {
    const lines = set.map((sl, li) => {
      const cs = lineChars[li] || [];
      const v = vOf(li);
      return {v, size: P.lines[0].size, cs, x0: cs.length ? cs[0].h : P.L, x1: cs.length ? cs[cs.length - 1].h : P.L};
    });
    if (o.items) out.plan = {P: Object.assign({}, P, {lines, l0: null, l1: null, fromPlan: true, lineErr: P.lineErr}), items: o.items, tex: o.tex};
  }
  // what changed: the lines set anew, from the baseline above the first of them to below the last
  // (to the page's foot if lines moved; down to the old last line if lines went away); the lines
  // kept are pg's own glyphs. On a multi-column page, restricted horizontally to this column
  // (midpoints to adjacent columns).
  const sz = P.lines[0].size, bs = Math.max(P.bs || 0, 1.2 * sz);
  let y0 = cv0 < Infinity ? cv0 - bs : vLast, y1;
  if (dv) y1 = pg.h;
  else {
    y1 = cv1 > -Infinity ? cv1 + 0.75 * bs : y0;
    if (set.length < P.lines.length) { y0 = Math.min(y0, P.lines[set.length].v - bs); y1 = Math.max(y1, vLast + 0.75 * bs); }
  }
  if (ruled) { y0 = Math.min(y0, rTop - 0.2 * P.lines[0].size); y1 = Math.max(y1, rBot + 0.2 * P.lines[0].size); }   // (a rule may change on a line whose characters did not)
  const band = {y0, y1};
  const geo = (pg.texBase || pg).geo;
  if (geo && geo.cols && geo.cols.length > 1) {
    let x0 = 0, x1 = pg.w;
    for (let i = 0; i < geo.cols.length; i++) {
      const c = geo.cols[i];
      if (c.R <= P.L - 2 * 65536) x0 = Math.max(x0, (c.R + P.L) * 0.5);
      if (c.L >= P.R + 2 * 65536) x1 = Math.min(x1, (P.R + c.L) * 0.5);
    }
    if (x0 > 0 || x1 < pg.w) { band.x0 = x0; band.x1 = x1; }
  }
  out.band = band;
  // where this page differs from the TeX page it descends from: this band and pg's own (a
  // predicted page drawn over another of the same TeX page redraws both: drawPage)
  out.diff = bandUnion(pg.pred ? (pg.diff || {y0: 0, y1: pg.h}) : null, band);
  return out;
}
// the smallest band (y0, y1; x0, x1 if both have them) holding bands a and b (either may be null)
function bandUnion(a, b) {
  if (!a) return b; if (!b) return a;
  const o = {y0: Math.min(a.y0, b.y0), y1: Math.max(a.y1, b.y1)};
  if (a.x0 !== undefined && b.x0 !== undefined) { o.x0 = Math.min(a.x0, b.x0); o.x1 = Math.max(a.x1, b.x1); }
  return o;
}

// TeX's own lines of the edited paragraph, sent before its page is done (gtxwasm.c gtx_para_done:
// F font lines, then per line "l <dv> <width>" and its characters "t <font> <char> <h> <dv>").
// The page pg with them in place of the paragraph's old lines, or null (LEARN.why). near: a
// character line of pg in the paragraph (the caret's), if known. The paragraph is found by a line
// of TeX's that begins as one of pg's (also when it began on the page before); lines start where
// that line's first character is on pg.
// A paragraph inside a box ("n <depth>" first: a caption, minipage, \parbox) may also be a package's
// trial at another width: taken only with as many lines as on the page, and where a full line of the
// page's paragraph ends at the right edge of TeX's line box (within 1 pt).
// TeX's lines as sent (gtxwasm.c para_send): {tl: lines [{dv, w, cs, rs}], nested, display, above,
// skips (a display's parameter glue, 'g': [{p, dv, w}]), fdOf, extra (fonts pg lacks)}, or null (LEARN.why)
function texLines(pg, text) {
  const fl = [], tl = [];
  let L = null, nested = 0, display = false, hbox = false, above, skips = null, extent = null, sfile = null;
  // (read by hand: a message can have thousands of characters; split() made arrays per line)
  const n = text.length;
  let q = 0;
  const rd = () => {
    while (text.charCodeAt(q) === 32) q++;
    let neg = false, v = 0, c;
    if (text.charCodeAt(q) === 45) { neg = true; q++; }
    while ((c = text.charCodeAt(q)) >= 48 && c <= 57) { v = v * 10 + c - 48; q++; }
    return neg ? -v : v;
  };
  for (let p = 0; p < n;) {
    let e = text.indexOf('\n', p);
    if (e < 0) e = n;
    const k = text[p], one = p + 1 === e || text.charCodeAt(p + 1) === 32;
    q = p + 1;
    if (!one) { /* (a record not of one letter: none such) */ }
    else if (k === 't') {
      if (L) {
        const c = {f: rd(), c: rd(), h: rd(), dv: rd()};
        // (where it comes from: " <o>[:<l>]" in the file of the last s line; absolute here)
        if (text.charCodeAt(q) === 32 && sfile) { c.file = sfile; c.o = rd(); c.ol = text.charCodeAt(q) === 58 ? (q++, rd()) : 0; }
        L.cs.push(c);
      }
    }
    else if (k === 's') { q++; rd(); sfile = text.slice(q + 1, e); }
    else if (k === 'F') fl.push(text.slice(p, e));
    else if (k === 'n') nested = rd();
    else if (k === 'd') display = true;
    else if (k === 'h') hbox = true;
    else if (k === 'a') above = rd();
    // (a display's parameter glue: 3 \abovedisplayskip, 5 \abovedisplayshortskip, ...: TeX's choice)
    else if (k === 'g') (skips = skips || []).push({p: rd(), dv: rd(), w: rd()});
    else if (k === 'z') extent = {top: rd(), bottom: rd()};   // (a display's rows: their box, from the first baseline)
    else if (k === 'l') {   // (and the line box's height and depth, where the engine sends them: 'l dv w ht dp')
      L = {dv: rd(), w: rd(), cs: [], rs: []};
      if (text.charCodeAt(q) === 32) { L.ht = rd(); L.dp = rd(); }
      tl.push(L);
    }
    else if (k === 'r' && L) L.rs.push({h: rd(), dv: rd(), w: rd(), ht: rd()});
    // (a rule of the vertical list between rows -- a table's \hline --: its bottom below the first
    // row's baseline; kept with the first row)
    else if (k === 'R' && tl.length) { const h = rd(), dv = rd() - tl[0].dv; tl[0].rs.push({h, dv, w: rd(), ht: rd()}); }
    else if (k === 'r' || k === 'x') { LEARN.why = 'TeX lines: rules or boxes in them'; return null; }
    p = e + 1;
  }
  if (!tl.length) { LEARN.why = 'TeX lines: none'; return null; }
  // (TeX's font numbers: the page's font of a number may be another one -- fonts made as TeX goes,
  // e.g. expanded ones (microtype), are numbered in the order a run needs them --: such a font of
  // the message gets a number of its own)
  const nf0 = parseDL(fl.join('\n') + '\n', [0, 0]).fonts, nf = {}, remap = new Map();
  let fresh = Math.max(0, ...Object.keys(pg.fonts).map(Number), ...Object.keys(nf0).map(Number)) + 1;
  for (const id in nf0) {
    const p = pg.fonts[id], m = nf0[id];
    if (p && (p.tfm !== m.tfm || Math.abs(p.size - m.size) > 1)) { remap.set(+id, fresh); nf[fresh++] = m; } else nf[id] = m;
  }
  if (remap.size) for (const l of tl) for (const c of l.cs) if (remap.has(c.f)) c.f = remap.get(c.f);
  const fdOf = (f) => pg.fonts[f] || nf[f];
  if (tl.some(l => l.cs.some(c => !fdOf(c.f)))) { LEARN.why = 'TeX lines: unknown font'; return null; }
  const extra = {};
  for (const id in nf) if (!pg.fonts[id]) extra[id] = nf[id];
  return {tl, nested, display, hbox, above, skips, extent, fdOf, extra, page: pg};
}
// TeX's lines tl as lines for paraPage; old[i]: the page's line in their place (kept as it is where
// its characters are TeX's, where TeX put them)
function texLineSet(pg, tl, old, x00, fdOf) {
  const key = (fd, c) => fd.base + ':' + c;
  let byKey = pg._byKey;   // (characters of the page by font and code: their glyphs)
  if (!byKey) {
    byKey = pg._byKey = new Map();
    for (const ch of pg.chars) if (!ch.m && pg.fonts[ch.f]) { const k2 = ch.f + ':' + ch.c; if (!byKey.has(k2)) byKey.set(k2, ch); const k3 = key(pg.fonts[ch.f], ch.c); if (!byKey.has(k3)) byKey.set(k3, ch); }
  }
  return tl.map((l, i) => {
    const o = old[i] && old[i].cs.filter(c => !c.m);
    const same = o && o.length === l.cs.length && l.cs.every((c, k) => o[k].f === c.f && o[k].c === c.c && Math.abs(o[k].h - (x00 + c.h)) < 2 && Math.abs(o[k].v - old[i].v - c.dv) < 2);
    return {cs: l.cs.map((c, k) => {
      const fd = fdOf(c.f);
      const src = same ? o[k] : (byKey.get(c.f + ':' + c.c) || byKey.get(key(fd, c.c)) || null);
      const t = LEARN.text[fd.base + '|' + c.c] || (c.c >= 33 && c.c < 127 ? String.fromCharCode(c.c) : '');
      return {src: {f: c.f, fd, c: c.c, w0: 0, k0: 0, dv: c.dv, t, src}, x: c.h, e: null};
    }), same: !!same};
  });
}

function texParaPage(pg, text, near, nextPg, pageAt, last) {
  const X = texLines(pg, text);
  if (!X) return null;
  X.nextPg = nextPg || null;   // (the page after, as shown: a paragraph going on there -- its part there is out.next)
  X.pageAt = pageAt || null;   // (k => the page k on, as shown (1: nextPg): past a page of floats, nextPage)
  X.last = last === true;      // (the page is the document's last: the caller knows it so -- the run that made it got to the end --; a next page not shown yet is no sign)
  if (X.display || X.hbox) return texDisplayPage(pg, X, near);   // (rows of a display or of single boxes)
  // (a box wider than its line, centred in it -- a float's tables in \makebox[\textwidth][c] --: placed by
  // the old box's centre; else as any other line)
  const wide = X.nested && X.tl.length === 1 ? wideBox(X) : null;
  if (wide) { const out = texDisplayPage(pg, Object.assign({}, X, {colLine: true, wide}), near); if (out) return out; }
  // (a paragraph in a box that is one line as wide as a column: a table in its centered paragraph, a
  // caption on one line -- placed as such a row, its left edge the column's margin)
  if (X.nested && X.tl.length === 1) {
    const geo = geometry(pg, charLines(pg));
    if (geo && geo.cols.some(c => Math.abs((c.R - c.L) - X.tl[0].w) < 65536)) return texDisplayPage(pg, Object.assign({}, X, {colLine: true}), near);
  }
  const out = texParaLines(pg, X, near);
  if (out || !X.nested) return out;
  // (a paragraph in a narrow box -- a table's p{} cell --: its lines share their baselines with the
  // row's other cells on the page, no paragraph of the page is it; placed as a box's rows, in its box)
  const why = LEARN.why, geo = geometry(pg, charLines(pg));
  if (!geo || !geo.cols.some(c => X.tl[0].w < 0.8 * (c.R - c.L))) return null;
  return texDisplayPage(pg, Object.assign({}, X, {hbox: true, cellBox: true}), near) || (LEARN.why = LEARN.why || why, null);
}
// TeX's lines' text against the page's lines' (X: TeX's lines): font and code of each character, a line's last
// one left out if a hyphen (breaks may move); run(page keys): the run of the page's text that differs from
// TeX's, [a, length - b), small if at most 8 characters on either side. anyHy: hyphens left out also inside a
// line (an explicit one, "few-shot", at a line end on one side but not on the other)
function textRun(pg, X, anyHy) {
  const {tl, fdOf} = X;
  const keys = (ls, fd, hy) => { const o = []; for (const l of ls) l.cs.forEach((c, i) => { if ((i < l.cs.length - 1 && !anyHy) || !hy(c)) o.push(fd(c).base + ':' + c.c); }); return o; };
  const hyP = c => c.t === '-' || c.c === 45 || c.c === hyphenCode(pg.fonts[c.f]), pKeys = (ls) => keys(ls, c => pg.fonts[c.f], hyP);
  const hyT = c => c.c === 45 || c.c === hyphenCode(fdOf(c.f)), TK = keys(tl, c => fdOf(c.f), hyT);
  const run = (PK) => {
    const m = Math.min(PK.length, TK.length);
    let a = 0; while (a < m && PK[a] === TK[a]) a++;
    let b = 0; while (b < m - a && PK[PK.length - 1 - b] === TK[TK.length - 1 - b]) b++;
    return {a, b, small: PK.length - a - b <= 8 && TK.length - a - b <= 8, dp: PK.length - a - b, dt: TK.length - a - b, nt: TK.length};
  };
  return {keys, pKeys, hyT, run};
}
// a font's f-ligatures (ff, fi, fl, ffi, ffl) by code, from its TFM's ligature program: code => letters
const LIGS = {};
function ligLetters(base) {
  if (LIGS[base]) return LIGS[base];
  const t = TFM[base], m = {};
  if (t && t.lk) {
    const lig = (a, b) => { for (const [nx, op, val] of (t.lk[a] || [])) if (nx === b) return op ? val : null; return null; };
    const f = 102, i = 105, l = 108, ff = lig(f, f), fi = lig(f, i), fl = lig(f, l);
    if (fi !== null) m[fi] = 'fi';
    if (fl !== null) m[fl] = 'fl';
    if (ff !== null) { m[ff] = 'ff'; const ffi = lig(ff, i), ffl = lig(ff, l); if (ffi !== null) m[ffi] = 'ffi'; if (ffl !== null) m[ffl] = 'ffl'; }
  }
  return (LIGS[base] = m);
}
// lines' text as keys (font : code), without hyphens (breaks move) and with f-ligatures as their letters
// (a word broken elsewhere loses or gains one: "ef-fect", "effect")
function textKeys(ls, fdOf, page) {
  const o = [];
  for (const l of ls) for (const c of l.cs) {
    const fd = fdOf(c);
    if (!fd || c.c === 45 || c.c === hyphenCode(fd) || (page && c.t === '-')) continue;
    const lg = ligLetters(fd.base)[c.c];
    if (lg) for (const ch of lg) o.push(fd.base + ':' + ch.charCodeAt(0)); else o.push(fd.base + ':' + c.c);
  }
  return o;
}
// the page's text PK as TeX's TK but for one run, the edit's: what the page has there (dp) and what TeX
// has (dt), one of them 8 at most and the other 64; not both near the start (16) -- a list item's number
// or label, "Course 1" for "Course 2", not an edit --; and the text alike elsewhere at least 20 characters
// or 2/3 of TeX's. A paragraph going on past the page (open): its characters after the run TeX's after
// it, TeX's going on. Nor the page's run a whole line of it (ends: where each line's keys end), nor more
// than 8 of it over a line's end -- a list item alike after the one TeX's lines are, both read as one
// paragraph --. {ok, d: characters in the run, on both sides (Infinity: not ok), past: the page's text all
// TeX's first, going on: the run past it}
function textMatch(PK, TK, open, ends) {
  const m = Math.min(PK.length, TK.length);
  let a = 0; while (a < m && PK[a] === TK[a]) a++;
  let b = 0; while (b < m - a && PK[PK.length - 1 - b] === TK[TK.length - 1 - b]) b++;
  const whole = (dp) => !!ends && ends.some((e, k) => { const s = k ? ends[k - 1] : 0; return (e > s && s >= a && e <= a + dp) || (dp > 8 && e > a && e < a + dp); });
  // (after: characters alike past the run -- a long one, more than 16, inside the text, 4 of them: an
  // item that merely begins as TeX's, "lit at eight." and "lit at eight by the caretaker.", is not)
  const fits = (dp, dt, after) => ((dp <= 8 && dt <= 64) || (dt <= 8 && dp <= 64)) && !(dp > 0 && dt > 0 && a < 16) && !whole(dp) &&
    (Math.max(dp, dt) <= 16 || after >= 4);
  const dp0 = PK.length - a - b, dt0 = TK.length - a - b;
  if (fits(dp0, dt0, b) && a + b >= Math.min(20, 2 / 3 * TK.length)) return {ok: true, d: dp0 + dt0};
  if (open) {
    for (let dp = 0; dp <= 64; dp++) for (let dt = 0; dt <= 64; dt++) {
      if (!fits(dp, dt, PK.length - a - dp)) continue;
      if (PK.length - dp + dt > TK.length) break;
      let i = a + dp; while (i < PK.length && PK[i] === TK[i - dp + dt]) i++;
      if (i === PK.length && PK.length - dp >= Math.min(20, 2 / 3 * PK.length)) return {ok: true, d: dp + dt, past: a >= PK.length, rest: TK.length - (PK.length - dp + dt)};
    }
  }
  return {ok: false, d: Infinity};
}
// TeX's lines of a paragraph in a box (X), as the page's lines from li when the page does not show them as one
// paragraph: a caption whose \rightskip stretches (lines inside it end short, as a last line does), or one
// on a page where no column is found (a page of floats). The lines there are this paragraph before the edit
// when they hold its text but for one short run (the edit; without the hyphens at line ends: breaks move):
// as many lines from li, at TeX's distances, none more at that distance before or after, all within the
// box, and a line but the last ending at TeX's right edge of the box (the page's box as wide as TeX's
// lines: no trial at another width). Or null. {l0, l1, lines, bs, x00, w}
function boxText(pg, X, lines, li, startsLike) {
  const {tl, fdOf} = X, pt = 65536, n = tl.length, L = lines.slice(li, li + n);
  if (n < 2 || L.length !== n || !L.every(l => l.cs.length && l.cs.every(c => pg.fonts[c.f])) || !tl.every(l => l.cs.length)) return null;
  if (!tl.every(m => Math.abs(m.w - tl[0].w) < 2)) return null;
  const size = lines[li].size, w = tl[0].w, x00 = L[0].cs[0].h - tl[0].cs[0].h, bsT = tl[1].dv - tl[0].dv;
  const like = (l) => l && (l.col === lines[li].col || l.col < 0) && Math.abs(l.size - size) < 0.05 * size;
  if (!L.every((l, i) => like(l) && Math.abs((l.v - L[0].v) - (tl[i].dv - tl[0].dv)) < 0.1 * pt)) return null;
  if (![lines[li - 1], lines[li + n]].every((l) => !like(l) || Math.abs(Math.abs(l.v - L[l === lines[li - 1] ? 0 : n - 1].v) - bsT) > 0.3 * size)) return null;
  if (!L.every((l) => l.x0 >= x00 - pt && l.x1 <= x00 + w + 2 * pt)) return null;
  if (!L.slice(0, -1).some((l) => { const e = l.x1 - (x00 + w), c = l.cs[l.cs.length - 1]; return e >= -pt && e <= (/[-.,;:!?'’”)\]]/.test(c.t) ? Math.max(pt, 0.6 * c.w) : pt); })) return null;
  const {keys, pKeys, hyT, run} = textRun(pg, X);
  const {a, b, small} = run(pKeys(L));
  // (and the page's last line all after the edit, as TeX's text ends: not the line of what follows the
  // paragraph -- a short one at the same distance, when the paragraph gains a line --)
  const lastP = pKeys([L[n - 1]]).length;
  if (!small || b < lastP) return null;
  // (the lines before the edit as TeX has them: broken at the same places, ending where TeX's end -- a
  // trial typesetting at another width breaks elsewhere)
  for (let i = 0, k = 0; i < n; i++) {
    const kp = pKeys([L[i]]).length, kt = keys([tl[i]], c => fdOf(c.f), hyT).length;
    if (k + Math.max(kp, kt) > a) break;
    const lp = L[i].cs[L[i].cs.length - 1], lt = tl[i].cs[tl[i].cs.length - 1];
    if (kp !== kt || Math.abs(lp.h - (x00 + lt.h)) > 0.05 * pt) return null;
    k += kp;
  }
  // (no other lines of the page hold this text too -- a second caption of the same edit's run, a sibling
  // subfigure's "(b) ..." with nearly the same words --: which one is TeX's would not be known)
  if (startsLike) for (let lj = 0; lj + n <= lines.length; lj++) {
    if (lj === li || !startsLike(lines[lj]) || Math.abs(lines[lj].size - size) >= 0.05 * size) continue;
    if (run(pKeys(lines.slice(lj, lj + n))).small) return null;
  }
  return {l0: li, l1: li + n - 1, lines: L, bs: bsT, x00, w};
}
// (a page line's baseline: the v most of its own characters of the line's size share -- charLines takes its first
// character's, and an accent set over its letter (OT1's \'E, \accent: raised) is not on it; a sub- or
// superscript, a footnote's mark are smaller. As many at two: the lower -- a lone \'E is its accent and its letter,
// the accent above. Kept with the line, for its characters as they are)
function lineBase(L) {
  if (L._bcs === L.cs) return L._base;
  const m = new Map();
  for (const c of L.cs) {
    if (c.m || (c.sz !== undefined && c.sz < 0.95 * L.size)) continue;
    const k = Math.round(c.v / 655), e = m.get(k);
    if (e) e.n++; else m.set(k, {n: 1, v: c.v});
  }
  let best = null;
  for (const e of m.values()) if (!best || e.n > best.n || (e.n === best.n && e.v > best.v)) best = e;
  L._bcs = L.cs; L._base = best ? best.v : L.v;
  return L._base;
}
// (a rule's or picture's box on the page: through its transformation (\resizebox, \rotatebox) when it has one;
// a character's place: a transformed one's first glyph's)
function opBox(op) {
  if (!op.m) return {x0: op.h, x1: op.h + op.w, y0: op.v - op.ht, y1: op.v};
  const m = op.m, X = [], Y = [];
  for (const h of [op.h, op.h + op.w]) for (const v of [op.v - op.ht, op.v]) { X.push(m[0] * h + m[2] * v + m[4]); Y.push(m[1] * h + m[3] * v + m[5]); }
  return {x0: Math.min(...X), x1: Math.max(...X), y0: Math.min(...Y), y1: Math.max(...Y)};
}
function charAt(pg, ch) {
  if (!ch.m) return {h: ch.h, v: ch.v};
  const g = ch.o1 > ch.o0 ? pg.ops[ch.o0] : null;
  return g && Number.isFinite(g.X) ? {h: g.X, v: g.Y} : {h: ch.h, v: ch.v};
}
// (the characters raised off their line's baseline by more than 0.2 of size, and smaller than size -- a
// footnote's mark (LaTeX's \@makefnmark: a superscript in \sf@size), a superscript; not a \raisebox of the
// text --, as font:code keys, sorted: of page lines ls of pg (raised), of TeX's lines tls (raisedT).
// A \footnote typed in or taken out sends its insert to the foot of the page, which TeX's lines do not tell
// (para_send sends no inserts): the page builder may set the foot, and break the page, otherwise. Its mark
// is what shows of it in the lines: the same raised characters before and after, or the lines are refused.
// Not seen: an insert with no raised mark in the lines -- \footnotetext, \marginpar (a float), a class whose
// marks are not raised ([1]) --, whose material moves the page as well)
function raised(pg, ls, size) {
  const a = [];
  for (const l of ls) for (const c of l.cs) if (!c.m && c.v - lineBase(l) < -0.2 * size && !(pg.fonts[c.f] && pg.fonts[c.f].size >= 0.9 * size)) a.push(pg.fonts[c.f] ? pg.fonts[c.f].base + ':' + c.c : '?');
  return a.sort().join(' ');
}
function raisedT(tls, fdOf, size) {
  const a = [];
  for (const l of tls) for (const c of l.cs) if (c.dv < -0.2 * size && !(fdOf(c.f) && fdOf(c.f).size >= 0.9 * size)) { const fd = fdOf(c.f); a.push(fd ? fd.base + ':' + c.c : '?'); }
  return a.sort().join(' ');
}

// (TeX's lines k, k-1, ... the last lines of the column before P's -- the other column on this page, or the page
// before's last as the caller shows it (pageAt(-1)) --, as they are: in their fonts at TeX's places from one origin,
// TeX's distances apart, no rules of their own, up to TeX's first line or that column's top (at least line k).
// Then TeX's line k+1 begins P's column: what is above it there -- a float set on top, a figure* across both
// columns -- is not of the column's text, and the line is at the column's top)
function prevColAsIs(pg, P, X, k) {
  const {tl, fdOf} = X, pt = 65536, key = (fd, c) => fd.base + ':' + c;
  let prev = null;
  try { prev = X.pageAt ? X.pageAt(-1) : null; } catch (e) { prev = null; }
  const sc = sideCol(pg, Object.assign({}, P, {prevPg: prev || null}), -1);
  if (!sc) return false;
  const pgB = sc.src, ls = sc.lines.filter(l => l.col === sc.col && !l.num);
  let x0 = null, b0 = null;
  for (let q = k, i = ls.length - 1; q >= 0; q--, i--) {
    if (i < 0) return q < k;
    const o = ls[i].cs.filter(c => !c.m), t = tl[q];
    if (!t.cs.length || t.rs.length || o.length !== t.cs.length) return false;
    if (x0 === null) { x0 = o[0].h - t.cs[0].h; b0 = o[0].v - t.cs[0].dv - t.dv; }
    const bl = b0 + t.dv;
    if (!t.cs.every((c, m) => pgB.fonts[o[m].f] && fdOf(c.f) && key(pgB.fonts[o[m].f], o[m].c) === key(fdOf(c.f), c.c) &&
        Math.abs(o[m].h - (x0 + c.h)) < 0.05 * pt && Math.abs(o[m].v - (bl + c.dv)) < 0.05 * pt)) return false;
  }
  return true;
}

function texParaLines(pg, X, near) {
  const {tl, nested, fdOf, extra} = X;
  const key = (fd, c) => fd.base + ':' + c, K = 6;
  const sigT = (l) => l.cs.slice(0, K).map(c => key(fdOf(c.f), c.c)).join(' ');
  const sigP = (l) => l.cs.filter(c => !c.m).slice(0, K).map(c => key(pg.fonts[c.f], c.c)).join(' ');
  // (a line whose characters are mostly off its baseline -- a lowered or raised box in it -- or spread
  // over rows -- a box of lines (a framed abstract) as one line --: the page's lines are its characters'
  // baselines, not TeX's lines' -- not placed)
  for (const l of tl) {
    if (!l.cs.length) continue;
    const size = Math.max(...l.cs.map(c => fdOf(c.f) ? fdOf(c.f).size : 0));
    const dvs = l.cs.map(c => c.dv), on = dvs.filter(d => Math.abs(d) < 655).length;
    if (on < 0.5 * dvs.length || Math.max(...dvs) - Math.min(...dvs) > 1.5 * size) { LEARN.why = 'TeX lines: a line holding a box off its baseline or rows'; return null; }
  }
  const lines = charLines(pg);
  // (both ways below need a page line that begins as one of TeX's lines: none, nothing to look for --
  // a package's trial paragraph, the edited one elsewhere: refused before any paragraph is made)
  let sigs = pg._sigs;
  if (!sigs || sigs.lines !== lines) { sigs = pg._sigs = new Set(lines.map(sigP)); sigs.lines = lines; }
  if (!tl.some(l => sigs.has(sigT(l)))) { LEARN.why = 'TeX lines: paragraph not found'; return null; }
  // the paragraph: around the caret's line, else the first whose first line TeX's lines begin with
  let P = null, j = -1;
  // (a paragraph whose first line is overfull -- TeX found no breaks within its tolerance; the line runs
  // past the column's right edge --: the page's geometry leaves that line out of the column, and the
  // paragraph found starts below it. The line li is TeX's first when the paragraph below begins with TeX's
  // second line, li's characters begin as TeX's first's, from the same left edge to TeX's sp as the line
  // below, at TeX's distance above it, and li is past the column's right edge: that paragraph with li)
  const overTop = (li) => {
    const l = lines[li], b = lines[li + 1], pt = 65536;
    if (!l || !b || l.col >= 0 || tl.length < 2 || !tl[0].cs.length || !tl[1].cs.length) return null;
    if (sigP(l) !== sigT(tl[0]) || tl[1].cs.length < Math.min(K, b.cs.length) || sigP(b) !== sigT(tl[1]) || Math.abs(l.size - b.size) > 0.05 * l.size) return null;
    const Q = paraAround(pg, li + 1);
    if (!Q || Q.l0 !== li + 1 || Q.align !== 'j' || Q.hang || b.indented) return null;
    const x0 = b.cs.filter(c => !c.m)[0].h - tl[1].cs[0].h;
    if (Math.abs(l.cs.filter(c => !c.m)[0].h - (x0 + tl[0].cs[0].h)) > 0.1 * pt || Math.abs((b.v - l.v) - (tl[1].dv - tl[0].dv)) > 0.1 * pt) return null;
    if (l.x1 <= Q.R || l.x0 < Q.L - pt) return null;
    // (one run of text: an overfull line's spaces at their shrunk minimum -- not a margin note on its
    // baseline joined to it, which is what runs past the column then)
    const lc = l.cs.filter(c => !c.m);
    if (lc.some((c, i) => i > 0 && c.h - (lc[i - 1].h + lc[i - 1].w) > 0.5 * l.size)) return null;
    const indent =Q.col.indent && Math.abs(l.x0 - Q.L - Q.col.indent) < 0.3 * l.size ? Q.col.indent : 0;
    return Object.assign({}, Q, {l0: li, lines: [l].concat(Q.lines), indent, top: false, contd: false});
  };
  const tryAt = (li) => {
    let Q = paraAround(pg, li);
    // (a list item whose hanging lines the page's geometry left out of its column: the item as hangItem
    // finds it, where it holds the paragraph found and more of its lines)
    const H = hangItem(pg, li);
    if (H && (!Q || (H.l0 <= Q.l0 && H.l1 >= Q.l1 && H.l1 - H.l0 > Q.l1 - Q.l0))) Q = Object.assign(H, {viaHang: true});
    if (!Q && lines[li] && lines[li].col < 0) { Q = overTop(li); if (!Q) return false; P = Q; j = 0; return true; }
    if (!Q) return false;
    const s0 = sigP(lines[Q.l0]); let jj = tl.findIndex(l => l.cs.length >= Math.min(K, lines[Q.l0].cs.length) && sigT(l) === s0);
    if (jj < 0) return false;
    if (jj === 1 && Q.l0 > 0 && lines[Q.l0 - 1].col < 0) { const R = overTop(Q.l0 - 1); if (R) { Q = R; jj = 0; } }
    P = Q; j = jj; return true;
  };
  // (without the caret's line: only a page line with all of TeX's first line's characters -- six alike
  // may begin another paragraph, e.g. 'Proof.')
  const full = (cs, key) => cs.map(key).join(' ');
  const fullT = full(tl[0].cs, c => key(fdOf(c.f), c.c));
  const byCaret = near >= 0 && tryAt(near);
  if (!byCaret) {
    for (let li = 0; li < lines.length && !P; li++) {
      if (sigP(lines[li]) !== sigT(tl[0]) || full(lines[li].cs.filter(c => !c.m), c => key(pg.fonts[c.f], c.c)) !== fullT) continue;
      if (tryAt(li) && j !== 0) { P = null; j = -1; }
    }
  }
  // (a paragraph in a box on a page where no paragraph is found around its lines -- no column found, a
  // page of floats --: the page's lines that hold its text, at the caret's line, and only there)
  if (!P && nested && near >= 0) {
    const found = [];
    for (let li = Math.max(0, near - tl.length + 1); li <= near; li++) {
      if (sigP(lines[li]) !== sigT(tl[0])) continue;
      const B = boxText(pg, X, lines, li, (l) => sigP(l) === sigT(tl[0]));
      if (B) found.push(B);
    }
    if (found.length === 1) {
      const B = found[0], geo = geometry(pg, lines), c = geo && lines[B.l0].col >= 0 ? geo.cols[lines[B.l0].col] : null;
      // (its own box as the column: no column of the page is its width)
      const col = c && Math.abs(c.L - B.x00) < 65536 && Math.abs(c.R - (B.x00 + B.w)) < 65536 ? c : {L: B.x00, R: B.x00 + B.w, indent: 0};
      P = {l0: B.l0, l1: B.l1, lines: B.lines, open: false, contd: false, top: false, L: col.L, R: col.R, indent: 0, bs: B.bs, col, align: 'j', byText: true};
      j = 0;
    }
  }
  if (!P) { LEARN.why = 'TeX lines: paragraph not found'; return null; }
  // (an item found by hangItem, ending here: its last line ends as TeX's last does, its last six characters
  // TeX's -- else the lines taken for it may run on into what follows it (a paragraph of the item set full,
  // \parfillskip 0, then its next one at the same edge), which TeX's lines would be drawn over)
  if (P.viaHang && !P.open) {
    const pc = P.lines[P.lines.length - 1].cs.filter(c => !c.m), tc = tl[tl.length - 1].cs, n = Math.min(6, pc.length, tc.length);
    if (!n || pc.slice(-n).some((c, i) => !pg.fonts[c.f] || key(pg.fonts[c.f], c.c) !== key(fdOf(tc[tc.length - n + i].f), tc[tc.length - n + i].c)) ||
        (n < 6 && pc.length !== tc.length)) { LEARN.why = 'TeX lines: an item ending otherwise'; return null; }
  }
  // (a list item's paragraph is the page's first line without its label, the label left where TeX put it. But
  // TeX's first line holds the label too (\everypar's box): drawn, the old one stayed under it. So the page's
  // whole line is the paragraph's, its label characters TeX's first ones, where TeX put them; else refused)
  if (P.hang && j === 0) {
    const L0 = lines[P.l0], whole = L0.cs.filter(c => !c.m), lab = whole.filter(c => !P.lines[0].cs.includes(c));
    // (a label all of transformed characters -- \scalebox --: not compared, its old glyphs not known as the
    // label's -- refused)
    if (!lab.length && L0.cs.some(c => c.m && c.h < P.L - 0.6 * 65536)) { LEARN.why = 'TeX lines: a list item\'s label of transformed characters'; return null; }
    if (lab.length) {
      // (and the item's text starts where TeX has its first character after the label, from the label's
      // first: a right-aligned label grown by a character -- moved left -- matches TeX's in its old characters)
      const t0 = tl[0].cs, dx = whole[0].h - (t0[0] ? t0[0].h : 0), k = lab.length, h0 = P.lines[0].cs.filter(c => !c.m)[0];
      if (lab.some((c, i) => c !== whole[i] || !t0[i] || key(pg.fonts[c.f], c.c) !== key(fdOf(t0[i].f), t0[i].c) || Math.abs(c.h - (dx + t0[i].h)) > 0.05 * 65536) ||
          !h0 || !t0[k] || key(pg.fonts[h0.f], h0.c) !== key(fdOf(t0[k].f), t0[k].c) || Math.abs(h0.h - (dx + t0[k].h)) > 0.05 * 65536) {
        LEARN.why = 'TeX lines: a list item\'s label not TeX\'s'; return null;
      }
      P = Object.assign({}, P, {lines: [Object.assign({}, P.lines[0], {cs: L0.cs, boxes: L0.boxes, x0: L0.x0})].concat(P.lines.slice(1))});
    }
  }
  usePage(pg, P);
  const first = lines[P.l0].cs.filter(c => !c.m)[0];
  let x00 = first.h - tl[j].cs[0].h;
  // (a paragraph broken by \\ (\newline): its lines end short inside it, and to the page's eye it is several
  // paragraphs -- the one found is a part of TeX's; its lines after the part would be taken for lines added,
  // the page for reflowing. The page's lines just before the part that are TeX's lines before it as they
  // are -- each at TeX's distance from the part's first, its characters TeX's in their fonts at TeX's places
  // from x00 (and its baseline), to 0.05 pt --, up to TeX's first, are the paragraph's own lines, unchanged;
  // so are those just after it up to TeX's last: taken into it, the paragraph is TeX's whole one (begun and
  // ended there: not going on, nor from the column before). Only the whole way: else the part as it was)
  // (L: TeX's line t as it is -- in P's column, at TeX's distance from P's first line, its characters TeX's in
  // their fonts at TeX's places from x00 and its baseline, to 0.05 pt)
  // (P's first line's baseline: its first character's v less TeX's dv of it -- the line's v is that character's,
  // which an accent (OT1's \'E) has above the baseline)
  // (NaN without one: no line is then TeX's)
  const anchor = () => { const c = P.lines[0].cs.find(c => !c.m), t = tl[j] && tl[j].cs[0]; return c && t ? c.v - t.dv : NaN; };
  // (and only where it is the line's own baseline, lineBase, to 0.05 pt: TeX's first character raised otherwise than
  // the page's -- $^{1}$H made $_{1}$H, a numerator -- with its key the same would put the paragraph off)
  const anchorOk = () => { const c = P.lines[0].cs.find(c => !c.m), t = tl[j] && tl[j].cs[0];
    return !!c && !!t && !!pg.fonts[c.f] && !!fdOf(t.f) && key(pg.fonts[c.f], c.c) === key(fdOf(t.f), t.c) && Math.abs(anchor() - lineBase(P.lines[0])) < 0.05 * 65536; };
  const at = (L, t) => {
    const o = L && L.cs.filter(c => !c.m), pt = 65536, b0 = anchor() + t.dv - tl[j].dv;
    return !!o && L.col === lines[P.l0].col && t.cs.length > 0 && o.length === t.cs.length &&
      t.cs.every((c, k) => pg.fonts[o[k].f] && key(pg.fonts[o[k].f], o[k].c) === key(fdOf(c.f), c.c) && Math.abs(o[k].h - (x00 + c.h)) < 0.05 * pt && Math.abs(o[k].v - (b0 + c.dv)) < 0.05 * pt);
  };
  if (!nested && !P.hang && !P.byText && P.lines.every((l, i) => l === lines[P.l0 + i])) {
    let a = P.l0, ja = j;
    while (ja > 0 && a > 0 && at(lines[a - 1], tl[ja - 1])) { a--; ja--; }
    let b = P.l1, jb = j + P.lines.length - 1;
    while (jb + 1 < tl.length && b + 1 < lines.length && at(lines[b + 1], tl[jb + 1])) { b++; jb++; }
    const up = ja === 0 && a < P.l0, down = jb === tl.length - 1 && b > P.l1;
    if (up || down) {
      const l0 = up ? a : P.l0, l1 = down ? b : P.l1, ps = lines.slice(l0, l1 + 1);
      P = Object.assign({}, P, {l0, l1, lines: ps, align: ps.some(l => l.justified) ? 'j' : P.align},
        up ? {top: false, contd: false, indent: lines[l0].indented && P.col && P.col.indent ? P.col.indent : 0} : {}, down ? {open: false} : {});
      if (up) j = 0;
      usePage(pg, P);
    }
  }
  // (a paragraph whose last line here reaches the margin, taken to go on (paraAround), that ends with it or a few
  // lines below: TeX may shrink a paragraph's last line to the measure -- \parfillskip stretches, the line's spaces
  // shrink -- and then it looks as a line that goes on; and a line of a larger size, or taller than \baselineskip
  // allows (a fraction: \lineskip), is no line of the paragraph to paraAround, which ends the paragraph above it.
  // TeX's lines are the whole paragraph: the page's lines from TeX's line j -- these, and the lines after them in
  // the column, each less than 2.5 baselines below the one before, nothing drawn between them -- hold all of its
  // text but for the edit's one run (textMatch, not going on), and that run is before the page's last line of them
  // -- the line's every character, but a hyphen, TeX's text's last ones --, the line not ending with a hyphen: then
  // nothing of the old paragraph came after that line (TeX's text, the old one with the edit, would end with what
  // came after, not with the line's). Those lines, closed: as any paragraph ending here)
  if (!nested && P.open && P.lines.length) {
    const pt = 65536, keysP = (ls) => textKeys(ls, c => pg.fonts[c.f], true), TK = textKeys(tl.slice(j), c => fdOf(c.f), false);
    const own = (l) => ({cs: l.cs.filter(c => !c.m && pg.fonts[c.f])});
    const more = Math.max(0, tl.length - j - P.lines.length) + 2, ci = lines[P.l1].col;
    for (let k = 0; k <= more; k++) {
      if (k > 0) {
        const L = lines[P.l1 + k], U = lines[P.l1 + k - 1];
        if (!L || L.num || L.col !== ci || ci < 0 || L.v - U.v < 0.5 * U.size || L.v - U.v > 2.5 * Math.max(U.size, L.size) ||
            pg.ops.some(op => (op.t === 'i' || (op.t === 'r' && !op.m)) && op.v > U.v + 0.1 * pt && op.v - op.ht < L.v - 0.1 * pt && op.h < P.R && op.h + op.w > P.L)) break;
      }
      const ls = P.lines.concat(lines.slice(P.l1 + 1, P.l1 + 1 + k)), pc = ls.map(own), lz = pc[pc.length - 1].cs;
      const PK = keysP(pc), nz = keysP([pc[pc.length - 1]]).length;
      const ends = []; for (const l of pc) ends.push((ends.length ? ends[ends.length - 1] : 0) + keysP([l]).length);
      let b = 0; while (b < Math.min(PK.length, TK.length) && PK[PK.length - 1 - b] === TK[TK.length - 1 - b]) b++;
      if (!lz.length || lz[lz.length - 1].t === '-' || !(nz > 0) || b < nz || b >= PK.length || !textMatch(PK, TK, false, ends).ok) continue;
      P = Object.assign({}, P, {l1: P.l1 + k, lines: ls, open: false});
      if (k) usePage(pg, P);
      break;
    }
  }
  if (nested) {
    let boxed = !!P.byText;   // (lines found by their text: boxText checked the box)
    if (j === 0 && tl.length > P.lines.length) {
      // (lines of a box set in from the column -- a subcaption --: not one paragraph to the page's eye. TeX's
      // line count and baselines: the lines there, as many, as far apart, none more at that distance
      // before or after; the box's right edge where a line but the last ends)
      const pt = 65536, n = tl.length, li = P.l0, L = lines.slice(li, li + n), size = lines[li].size;
      const like = (l) => l && (l.col === lines[li].col || l.col < 0) && Math.abs(l.size - size) < 0.05 * size;
      const bsT = n > 1 ? tl[1].dv - tl[0].dv : 0;
      const ok = L.length === n && L.every((l, i) => like(l) && Math.abs((l.v - L[0].v) - (tl[i].dv - tl[0].dv)) < 0.1 * pt) &&
        [lines[li - 1], lines[li + n]].every((l) => !like(l) || Math.abs(Math.abs(l.v - L[l === lines[li - 1] ? 0 : n - 1].v) - bsT) > 0.3 * size) &&
        L.slice(0, -1).every((l, i) => { const e = l.x1 - (x00 + tl[i].w), c = l.cs[l.cs.length - 1]; return e >= -pt && e <= (/[-.,;:!?'’”)\]]/.test(c.t) ? Math.max(pt, 0.6 * c.w) : pt); }) &&
        L.every((l) => l.x0 >= x00 - pt && l.x1 <= x00 + tl[0].w + 2 * pt) && tl.every(m => Math.abs(m.w - tl[0].w) < 2);
      if (ok) { P = Object.assign({}, P, {l1: li + n - 1, lines: L, open: false, contd: false, top: false, indent: 0, bs: bsT, align: 'j'}); boxed = true; usePage(pg, P); }
      // (or the lines there hold its text: a caption whose \rightskip stretches -- a line inside it ends short)
      const B = !ok && boxText(pg, X, lines, li, (l) => sigP(l) === sigT(tl[0]));
      if (B && Math.abs(B.x00 - x00) < 2) { P = Object.assign({}, P, {l1: B.l1, lines: B.lines, open: false, contd: false, top: false, indent: 0, bs: B.bs, align: 'j'}); boxed = true; usePage(pg, P); }
    }
    if (j !== 0 || tl.length !== P.lines.length) { LEARN.why = 'TeX lines: a paragraph in a box with other lines'; return null; }
    // (TeX's lines of another box sent by the same run -- a caption after it, unchanged -- begin with the same
    // six characters ('Figure') as the caret's paragraph: found there, they would be drawn over it. So the lines
    // found from the caret's hold TeX's text but for one short run (the edit), and no other lines of the page
    // that begin alike hold it so (which one is TeX's would not be known))
    const {pKeys, run} = textRun(pg, X, true), n = tl.length, size = P.lines[0].size;
    // (the edit's run one-sided -- 8 characters at most on one side, 64 on the other: a word or a few pasted or
    // deleted --, as textMatch takes a paragraph of the page for TeX's: not both near the start, more than 16 only
    // with 4 alike after it, and 20 alike around it or 2/3 of TeX's. Another box's lines, beginning alike, that
    // differ so from the caret's are found where they are by the strict look below: that box is on the page)
    const mine = (r) => r.small || (((r.dp <= 8 && r.dt <= 64) || (r.dt <= 8 && r.dp <= 64)) && !(r.dp > 0 && r.dt > 0 && r.a < 16) &&
      (Math.max(r.dp, r.dt) <= 16 || r.b >= 4) && r.a + r.b >= Math.min(20, 2 / 3 * r.nt));
    if (byCaret && !mine(run(pKeys(P.lines)))) { LEARN.why = 'TeX lines: a paragraph in a box with other text'; return null; }
    for (let lj = 0; lj + n <= lines.length; lj++) {
      if ((lj <= P.l1 && lj + n - 1 >= P.l0) || sigP(lines[lj]) !== sigT(tl[0]) || Math.abs(lines[lj].size - size) >= 0.05 * size) continue;
      if (run(pKeys(lines.slice(lj, lj + n))).small) { LEARN.why = 'TeX lines: like text elsewhere on the page'; return null; }
    }
    // (nor the characters beside these lines on their baselines -- a twin caption side by side, its lines no
    // lines of their own to the scan above --: taken baseline by baseline, left to right, they must not hold
    // TeX's text so either)
    {
      const pt = 65536, pc = P.lines.flatMap(l => l.cs.filter(c => !c.m)), xl = Math.min(...pc.map(c => c.h)), xr = Math.max(...pc.map(c => c.h + (c.w || 0)));
      const beside = P.lines.map(l => ({cs: pg.chars.filter(ch => !ch.m && pg.fonts[ch.f] && Math.abs(ch.v - l.v) < 0.1 * pt &&
        (ch.h + (ch.w || 0) < xl - pt || ch.h > xr + pt)).sort((a, b) => a.h - b.h)}));
      const nb = beside.reduce((s, l) => s + l.cs.length, 0);
      if (nb >= 6 && run(pKeys(beside)).small) { LEARN.why = 'TeX lines: like text elsewhere on the page'; return null; }
    }
    let fits = boxed, full = boxed;
    for (let i = 0; i + 1 < P.lines.length; i++) {
      if (!P.lines[i].justified) continue;
      full = true;
      if (Math.abs(x00 + tl[i].w - P.lines[i].x1) <= 65536) { fits = true; break; }
    }
    // (no full line: a centered one -- a one-line (sub)caption --. Each of TeX's lines centered in the
    // box (room on both sides), and each of the page's about one center: the box is about it, as wide
    // as TeX's lines)
    if (!fits && !full && tl.length === 1) {
      const pt = 65536, mids = [];
      const ok = tl.every((l) => {
        const cs = l.cs; if (!cs.length) return false;
        const a = cs[0].h, e = cs[cs.length - 1].h + tfmW(fdOf(cs[cs.length - 1].f), cs[cs.length - 1].c);
        return a > 2 * pt && Math.abs(a + e - l.w) < pt && tl.every(m => Math.abs(m.w - l.w) < 2);
      }) && P.lines.every((l) => { if (!l.cs.some(c => !c.m)) return false; mids.push((l.x0 + l.x1) / 2); return true; });
      // (and the page's line no wider than the box: not two boxes' lines side by side, read as one)
      if (ok && Math.max(...mids) - Math.min(...mids) < pt && P.lines.every(l => l.x1 - l.x0 <= tl[0].w + 2 * pt)) {
        x00 = (Math.max(...mids) + Math.min(...mids)) / 2 - tl[0].w / 2;
        fits = true;
      }
    }
    // (no full line, several: a ragged-right caption (\raggedright: its lines end short, a line full only
    // by chance). Each line starting at the box's left edge -- TeX's at one h, the page's at one h --
    // (the first line's start then the box's: not moved by the edit, as a centered line's would be),
    // and the lines there TeX's box as boxText checks it, from the paragraph's first line to its last:
    // the box is there -- those before the edit broken where TeX's are --, as wide: its widest line
    // ending at TeX's right edge, to 0.1 pt (a box as wide as its widest line, varwidth, or one whose
    // width an edit nearby changed: centered anew, it would have moved)
    if (!fits && !full && j === 0 && tl.length > 1 && tl.length === P.lines.length) {
      const pt = 65536, h0 = (l) => (l.cs.find(c => !c.m) || {h: NaN}).h;
      const B = tl.every(l => l.cs.length && Math.abs(l.cs[0].h - tl[0].cs[0].h) < 2) && P.lines.every(l => Math.abs(h0(l) - h0(P.lines[0])) < 0.1 * pt) &&
        boxText(pg, X, lines, P.l0, (l) => sigP(l) === sigT(tl[0]));
      // (TeX's widest line at its box's edge too: a varwidth box's w may be its trial width, and an edit that
      // shortens the widest line shrinks the real box -- centred, it moves)
      const tW = Math.max(...tl.map(l => { const c = l.cs[l.cs.length - 1]; return c.h + cwidth(fdOf(c.f), c.c); }));
      if (B && B.l1 === P.l1 && Math.abs(B.x00 - x00) < 2 && Math.abs(Math.max(...P.lines.map(l => l.x1)) - (x00 + tl[0].w)) < 0.1 * pt &&
          Math.abs(tW - tl[0].w) < 0.1 * pt) fits = true;
    }
    if (!fits) { LEARN.why = full ? 'TeX lines: a paragraph in a box of another width' : 'TeX lines: a paragraph in a box without a full line'; return null; }
    // (the box as high and deep as it was -- its first line's height, its last line's depth: else what is
    // around it moves (a float's place, the text after it) --, by the characters' ink)
    const hdT = (l, k) => Math.max(0, ...l.cs.map(c => { const e = tfmHD(fdOf(c.f), c.c); return e ? (k ? e[1] + c.dv : e[0] - c.dv) : Infinity; }));
    const hdP = (L, k) => Math.max(0, ...L.cs.filter(c => !c.m).map(c => { const e = pg.fonts[c.f] && tfmHD(pg.fonts[c.f], c.c); return e ? (k ? e[1] + c.v - L.v : e[0] - (c.v - L.v)) : Infinity; }));
    const nL = P.lines.length - 1;
    const hd4 = [hdT(tl[0], 0), hdP(P.lines[0], 0), hdT(tl[nL], 1), hdP(P.lines[nL], 1)];
    if (!hd4.every(Number.isFinite)) { LEARN.why = 'TeX lines: no heights'; return null; }
    if (Math.abs(hd4[0] - hd4[1]) > 0.05 * 65536 || Math.abs(hd4[2] - hd4[3]) > 0.05 * 65536) {
      LEARN.why = 'TeX lines: a paragraph in a box: its height or depth changes'; return null;
    }
  }
  const set = texLineSet(pg, tl.slice(j), P.lines, x00, fdOf);
  // (x00, the lines' origin, is the page's first character less TeX's: right while the line's left edge is
  // rigid. A centred or right-aligned line (\centering, flushright: a \leftskip that stretches) starts where
  // its width puts it -- its old start says nothing of the new one. So a line of TeX's with the page's line's
  // characters, in its fonts, but not where the page has them (the origin is not this one): refused)
  if (!nested) {
    const pt = 65536, sl = tl.slice(j);
    for (let i = 0; i < set.length; i++) {
      const t = sl[i], o = P.lines[i] && P.lines[i].cs.filter(c => !c.m);
      if (set[i].same || !o || o.length !== t.cs.length || !t.cs.length || !t.cs.every((c, k) => o[k].f === c.f && o[k].c === c.c)) continue;
      if (t.cs.some((c, k) => Math.abs(o[k].h - (x00 + c.h)) > 0.05 * pt)) { LEARN.why = 'TeX lines: a line as the page\'s but elsewhere'; return null; }
    }
    // (a line but the one x00 is taken from starting with the page's line's first character, in its font, but
    // not at x00 + TeX's start: the same. At it: it confirms x00 -- a centred line starts where it did only
    // if its width did not change, and then x00 is right --, as a line of TeX's where the page has it does)
    let confirmed = set.some(s => s.same);
    for (let i = 1; i < Math.min(set.length, P.lines.length); i++) {
      const t = sl[i], o = P.lines[i].cs.find(c => !c.m);
      if (!t.cs.length || !o || o.f !== t.cs[0].f || o.c !== t.cs[0].c) continue;
      if (Math.abs(o.h - (x00 + t.cs[0].h)) > 0.05 * pt) { LEARN.why = 'TeX lines: a line as the page\'s but elsewhere'; return null; }
      confirmed = true;
    }
    // (nothing confirms x00: the page's lines but the paragraph's first starting at more than one place (its
    // left edge not rigid); or, with fewer than two of them to tell, a centred line, or a lone line reaching
    // the right edge from right of the margin (flush right) -- not a list item's: its labelled first line full,
    // the rest hanging at one edge --: refused)
    if (!confirmed) {
      // (and TeX's lines but the first starting, by x00, where the page's lines do, letters or digits at
      // both, 1.5 pt for their protrusion: else x00 is not right -- a first character protruding, an
      // indent added or removed --)
      const plain = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
      for (let i = 1; i < Math.min(set.length, P.lines.length); i++) {
        const t = sl[i], o = P.lines[i].cs.find(c => !c.m);
        if (t.cs.length && o && plain(t.cs[0].c) && plain(o.c) && Math.abs(o.h - (x00 + t.cs[0].h)) > 1.5 * pt) { LEARN.why = 'TeX lines: a line\'s start not known (its left edge may stretch)'; return null; }
      }
      const xs =P.lines.slice(j === 0 ? 1 : 0).map(l => l.cs.find(c => !c.m)).filter(Boolean).map(c => c.h);
      const L1 = P.lines[0], lone = P.lines.length === 1 && L1.justified && !P.open && L1.x0 > P.L + (P.indent || 0) + pt;
      if ((xs.length && Math.max(...xs) - Math.min(...xs) > pt) || (xs.length < 2 && !P.hang && (P.align === 'c' || P.lines.some(l => l.centered) || lone))) {
        LEARN.why = 'TeX lines: a line\'s start not known (its left edge may stretch)'; return null;
      }
    }
    // (a part of TeX's paragraph from its line j: its lines are placed from the first's old baseline, which is
    // TeX's only if the glue above it is as it was -- \baselineskip or \lineskip from TeX's line j-1, which hangs
    // on the depth of that line and the height of this one (a taller line moves down, and all below it), and so
    // on up. So TeX's lines above it on the page as they are, up to TeX's first line or to the top of the column
    // (the rest in the column before); P's first line the column's own first: as a paragraph's first line there)
    let topJ = false;
    // (TeX's line k as it is: by its characters, not the page's lines -- a fraction's numerator and denominator
    // are lines of their own to charLines --: in the band of the column from halfway to TeX's line before to
    // halfway to the next, the page's characters are TeX's line's, each in its font at TeX's place from x00 and
    // P's first baseline, to 0.05 pt, and no others)
    if (j > 0 && !anchorOk()) { LEARN.why = 'TeX lines: the first line\'s first character not TeX\'s on its baseline'; return null; }
    if (j > 0) {
      const A0 = anchor(), base = (k) => A0 + tl[k].dv - tl[j].dv;
      // (the bands: halfway between TeX's baselines, but each line's own characters within its own -- a box of
      // rows in a line (a \parbox[b]) reaches past halfway; TeX's lines' boxes do not overlap. The first's from
      // half the distance to the next above it)
      const lo = (k) => Math.min(...tl[k].cs.map(c => base(k) + c.dv)), hi = (k) => Math.max(...tl[k].cs.map(c => base(k) + c.dv));
      const cut = (k) => Math.min(Math.max((base(k) + base(k + 1)) / 2, hi(k) + 0.05 * pt), lo(k + 1) - 0.05 * pt);
      const topOf = (k) => k > 0 ? cut(k - 1) : Math.min(lo(0) - 0.05 * pt, base(0) - (base(1) - base(0)) / 2);
      const asIs = (k) => {
        const t = tl[k];
        // (a line of rules only: not known by its characters)
        if (!t.cs.length) return false;
        // (across the column; past its edges as far as the line's own characters go -- a line set past the edge,
        // overfull or protruding --, there only on its baseline or where TeX has a character: another column's
        // text reached there is on baselines of its own)
        const top = topOf(k), bot = cut(k), hs = t.cs.map(c => x00 + c.h), v0 = base(k), e = 0.05 * pt;
        const hL = Math.min(...hs) - e, hR = Math.max(...hs) + e;
        const counts = (ch) => (ch.h > P.L - 3 * pt && ch.h < P.R + 3 * pt) || (ch.h >= hL && ch.h <= hR &&
          (Math.abs(ch.v - v0) < e || t.cs.some(c => Math.abs(ch.h - (x00 + c.h)) < e && Math.abs(ch.v - (v0 + c.dv)) < e)));
        const here = pg.chars.filter(ch => { const a = charAt(pg, ch); return a.v > top && a.v <= bot && counts(ch.m ? Object.assign({}, ch, a) : ch); });
        // (the rules and pictures of the page in its band, as drawn -- transformed ones, in a \resizebox, through their
        // transformation --: TeX's line's own rules (a fraction's bar, an underline), each where TeX has it, as long and
        // as thick, to 0.05 pt, as many; no picture, nothing transformed)
        const inBand = pg.ops.filter(op => (op.t === 'r' || op.t === 'i') && (b => b.y1 > top && b.y0 <= bot && b.x0 < P.R + 3 * pt && b.x1 > P.L - 3 * pt)(opBox(op)));
        if (inBand.length !== t.rs.length || inBand.some(op => op.t !== 'r' || op.m)) return false;
        const rl = new Set(inBand);
        if (!t.rs.every(r => { for (const op of rl) if (Math.abs(op.h - (x00 + r.h)) < e && Math.abs(op.v - (v0 + r.dv)) < e && Math.abs(op.w - r.w) < e && Math.abs(op.ht - r.ht) < e) { rl.delete(op); return true; } return false; })) return false;
        if (here.length !== t.cs.length || here.some(ch => ch.m || !pg.fonts[ch.f])) return false;
        const left = new Set(here), v = base(k);
        return t.cs.every(c => {
          const kc = key(fdOf(c.f), c.c);
          for (const ch of left) if (Math.abs(ch.h - (x00 + c.h)) < 0.05 * pt && Math.abs(ch.v - (v + c.dv)) < 0.05 * pt && key(pg.fonts[ch.f], ch.c) === kc) { left.delete(ch); return true; }
          return false;
        });
      };
      let k = j - 1;
      while (k >= 0 && asIs(k)) k--;
      // (not all of them: the rest in the column before only -- no character of the page over the column where TeX's
      // line k would be, from two sizes above its baseline down to line k+1's band: the column's top. By characters:
      // charLines may give a line there another column)
      const sz = P.lines[0].size;
      // (nor a rule or a picture there: a line of TeX's with a rule only (cs empty) shows no characters)
      if (k >= 0 && (pg.chars.some(ch => { const a = charAt(pg, ch); return a.v > base(k) - 2 * sz && a.v <= topOf(k + 1) && a.h > P.L - 3 * pt && a.h < P.R + 3 * pt; }) ||
          pg.ops.some(op => (op.t === 'r' || op.t === 'i') && (b => b.y1 > base(k) - 2 * sz && b.y0 <= topOf(k + 1) && b.x0 < P.R + 3 * pt && b.x1 > P.L - 3 * pt)(opBox(op)))) &&
          !prevColAsIs(pg, P, X, k)) {
        LEARN.why = 'TeX lines: the line above not TeX\'s as it was'; return null;
      }
      // (TeX's line k+1 at the column's top: the page builder broke the page or column before it, with TeX's
      // penalty there -- \widowpenalty if k+1 is the paragraph's last line. That line the last now and not before, or
      // before and not now, the penalty changed and the break may move: refused. Before: P's one line, ending it)
      if (k >= 0 && (k + 1 === tl.length - 1) !== (k + 1 === j && P.lines.length === 1 && !P.open)) {
        LEARN.why = 'TeX lines: the column\'s first line its paragraph\'s last now or before (\\widowpenalty)'; return null;
      }
      topJ = k === j - 1;
    }
    // (its first line as tall and its last as deep as they were, by their ink: else what is next to it may
    // move -- \lineskip between it and a display or a tall line --. A change is absorbed where the line next
    // to it, of text, is a \baselineskip away (that one's depth or height and this one's within it, 0.5 pt of
    // room); with nothing above in its column, a first line no taller than 0.8 of its size (\topskip))
    // (heights and depths from the line's baseline, lineBase: not its first character's v, an accent's above it)
    const inkP = (L, k) => Math.max(0, ...L.cs.filter(c => !c.m).map(c => { const e = pg.fonts[c.f] && tfmHD(pg.fonts[c.f], c.c); return e ? (k ? e[1] + c.v - lineBase(L) : e[0] - (c.v - lineBase(L))) : Infinity; }));
    const inkT = (l, k) => Math.max(0, ...l.cs.map(c => { const e = tfmHD(fdOf(c.f), c.c); return e ? (k ? e[1] + c.dv : e[0] - c.dv) : Infinity; }));
    // (a size with no baseline distance found on the page -- a heading --: 1.15 of it, less than LaTeX's)
    const geo = geometry(pg, lines), bsOf = (L) => (geo && geo.bsBy && geo.bsBy[L.size]) || 1.15 * L.size;
    const xl = Math.min(P.col ? P.col.L : P.L, ...P.lines.map(l => l.x0)), xr = Math.max(P.col ? P.col.R : P.R, ...P.lines.map(l => l.x1));   // (its column)
    const mathy = (L) => L.cs.filter(c => pg.fonts[c.f] && isMathFont(pg.fonts[c.f])).length > 0.5 * L.cs.length;
    const nextTo = (ref, dir) => { let b = null; for (const L of lines) if (L !== ref && dir * (L.v - ref.v) > 0.1 * pt && L.x1 > xl && L.x0 < xr && (!b || dir * (L.v - b.v) < 0)) b = L; return b; };
    // (the line next to it the next box in TeX's list only if it is a line of a paragraph of that list, not of a
    // box: a box's height or depth is not its line's -- a minipage's centred on its rows, a [t] one as deep as all
    // of them --, and with \lineskip between them what follows moves with the change. Nothing of the page between
    // them (a picture, a rule -- a table's, the footnotes' --), its size, not centred, not math, a baseline away
    // (below: up to two, glue between them -- \parskip, \medskip --: TeX's \baselineskip glue less the depth above
    // and the height below absorbs the change the same; no other box of the list between them, even one with
    // nothing drawn: its baseline would be a \baselineskip from each, or with \lineskip more than the room left
    // from them -- two baselines at least))
    const ind = (P.col && P.col.indent) || P.indent || 0, offM = (L) => Math.abs(L.x0 - xl) >= pt && Math.abs(L.x0 - xl - ind) >= pt;
    const atM = (L) => Math.abs(L.x0 - xl) < pt, atI = (L) => ind > 0 && L.indented && Math.abs(L.x0 - xl - ind) < pt;
    const clear = (ref, N) => { const a = Math.min(ref.v, N.v), b = Math.max(ref.v, N.v);
      return !pg.ops.some(op => (op.t === 'i' && op.v > a - ref.size && op.v - op.ht < b + ref.size) ||
        (op.t === 'r' && (op.m || (op.v > a && op.v - op.ht < b && op.h < xr && op.h + op.w > xl)))); };
    const like = (A, B) => A.col === B.col && A.col >= 0 && !mathy(B) && !B.centered && Math.abs(A.size - B.size) < 0.05 * A.size && clear(A, B);
    // (a paragraph's line of the list: its paragraph begun with \parindent -- LaTeX's boxes (minipage, \parbox,
    // a p-cell) set it to 0 --, the line and its paragraph's lines a \baselineskip apart, each but the last set to
    // the measure (stretched or shrunk: no paragraph's last line, so the next line is its paragraph's next).
    // opens: N the first line of such a paragraph, the next one at the margin a baseline below -- a box set in by
    // the indent has its lines at its own edge --. closes: N the last line of one, at the margin, from an indented
    // first line above)
    const opens = (N, bs) => {
      if (!atI(N) || !setJustified(pg, N)) return false;
      const M = nextTo(N, 1);
      return !!M && like(N, M) && atM(M) && Math.abs(M.v - N.v - bs) < 0.1 * pt;
    };
    const closes = (N, bs) => {
      if (!atM(N)) return false;
      for (let K = N, k = 0; k < 500; k++) {
        const U = nextTo(K, -1);
        if (!U || !like(K, U) || Math.abs(K.v - U.v - bs) >= 0.1 * pt || !setJustified(pg, U)) return false;
        if (atI(U)) return true;
        if (!atM(U)) return false;
        K = U;
      }
      return false;
    };
    // (within a \baselineskip and a little: further down, a box whose own lines are indented again
    // (\setlength\parindent in a minipage) after a \medskip reads as a paragraph, and the box, set by
    // \lineskip, moves with the depth above it)
    const textNb = (ref, N) => {
      const d = Math.abs(N.v - ref.v), bs = bsOf(ref);
      if (!like(ref, N) || d < bs - 0.1 * pt) return false;
      return d <= bs + 0.2 * ref.size && (N.v > ref.v ? opens(N, bs) : closes(N, bs));
    };
    // (TeX's line's or the page's with a rule in it (\fbox, \underline, a strut's): its ink is not its height)
    // (only one reaching past its ink on that side matters: a box's height is the most of its items', a rule
    // within the ink -- an underline, a \qed box below the baseline for the height, a strike-out -- adds
    // nothing. k: 0 above the baseline, 1 below; ink: the line's ink there. A rule with its kern: \underline's
    // box is a rule's thickness deeper than the rule, \overline's as much higher)
    const ruled = (L, k, ink) => pg.ops.some(op => op.t === 'r' && !op.m && op.v > lineBase(L) - 1.2 * L.size && op.v - op.ht < lineBase(L) + 0.6 * L.size && op.h < xr && op.h + op.w > xl &&
      (k ? op.v + op.ht > lineBase(L) + ink + 0.01 * pt : op.v - 2 * op.ht < lineBase(L) - ink - 0.01 * pt));
    const ruledT = (l, k, ink) => l.rs.some(r => k ? r.dv + r.ht > ink + 0.01 * pt : r.dv - 2 * r.ht < -ink - 0.01 * pt);
    // (how far the rules within its band reach above (k 0) or below (k 1) its baseline: the line box is at least
    // that tall or deep, which the room next to it must take)
    const ruleX = (L, k) => Math.max(0, ...pg.ops.filter(op => op.t === 'r' && !op.m && op.v - op.ht >= lineBase(L) - 1.2 * L.size && op.v <= lineBase(L) + 0.6 * L.size &&
      op.h < xr && op.h + op.w > xl).map(op => k ? op.v - lineBase(L) : lineBase(L) - (op.v - op.ht)));
    const ruleXT = (l, k) => Math.max(0, ...l.rs.map(r => k ? r.dv : r.ht - r.dv));
    // (but TeX's line's rules each where the page's line has one -- as far from its baseline, as high, to
    // 0.01 pt; and where TeX has it from x00, as long, or anywhere within the old line's characters' extent
    // (the line's own: moved along it by the edit) -- and no other rule of the page there (a proof's \qed
    // box, an \fbox, a fraction's bar the edit did not raise): the line box's height and depth are the most
    // of its items' (TeX's hpack), its characters' and these rules', before as after -- with them in, the
    // ink compared as below. {h, d}: their height and depth, or null)
    const keptRules = (L, t) => {
      const ops = pg.ops.filter(op => op.t === 'r' && !op.m && op.v > lineBase(L) - 1.2 * L.size && op.v - op.ht < lineBase(L) + 0.6 * L.size && op.h < xr && op.h + op.w > xl);
      if (!t.rs.length || ops.length !== t.rs.length) return null;
      const left = ops.slice(), e = 0.01 * pt;
      for (const r of t.rs) {
        const k = left.findIndex(op => Math.abs(op.v - lineBase(L) - r.dv) < e && Math.abs(op.ht - r.ht) < e &&
          ((Math.abs(op.h - (x00 + r.h)) < e && Math.abs(op.w - r.w) < e) || (op.h >= L.x0 - pt && op.h + op.w <= L.x1 + pt)));
        if (k < 0) return null;
        left.splice(k, 1);
      }
      return {h: Math.max(0, ...t.rs.map(r => r.ht - r.dv)), d: Math.max(0, ...t.rs.map(r => r.dv))};
    };
    const La = P.lines[0], Lz = P.lines[P.lines.length - 1];
    if ((j === 0 || topJ) && sl.length && sl[0].cs.length) {
      const hO = inkP(La, 0), hN = inkT(sl[0], 0), kr = keptRules(La, sl[0]);
      const keep = kr && Math.abs(Math.max(hO, kr.h) - Math.max(hN, kr.h)) <= 0.05 * pt && !(sl[0].ht > Math.max(hN, kr.h) + 0.05 * pt);
      // (TeX's line taller than its ink: a strut, a phantom -- no ink, no rule)
      const rO = ruled(La, 0, hO), rN = ruledT(sl[0], 0, hN);
      if (!keep && (!(Math.abs(hO - hN) <= 0.05 * pt) || rN || rO || sl[0].ht > hN + 0.05 * pt)) {
        const Lp = nextTo(La, -1), h = Math.max(hO, hN, sl[0].ht || 0, ruleX(La, 0), ruleXT(sl[0], 0));
        // (no line above: nothing of the page above it either -- under a rule or a picture no \topskip)
        const bare = () => !pg.ops.some(op => op.v < La.v && (op.t === 'i' || (op.t === 'r' && (op.m || (op.h < xr && op.h + op.w > xl)))));
        if (!(Lp ? textNb(La, Lp) && inkP(Lp, 1) + h <= bsOf(La) - 0.5 * pt : h <= 0.8 * La.size && bare())) { LEARN.why = 'TeX lines: the first line\'s height changes'; return null; }
      }
    }
    if (!P.open && sl.length && sl[sl.length - 1].cs.length) {
      const tz = sl[sl.length - 1], dO = inkP(Lz, 1), dN = inkT(tz, 1), kr = keptRules(Lz, tz);
      const keep = kr && Math.abs(Math.max(dO, kr.d) - Math.max(dN, kr.d)) <= 0.05 * pt && !(tz.dp > Math.max(dN, kr.d) + 0.05 * pt);
      const rO = ruled(Lz, 1, dO), rN = ruledT(tz, 1, dN);
      if (!keep && (!(Math.abs(dO - dN) <= 0.05 * pt) || rN || rO || tz.dp > dN + 0.05 * pt)) {
        const Ln = nextTo(Lz, 1), dz = Math.max(dO, dN, tz.dp || 0, ruleX(Lz, 1), ruleXT(tz, 1));
        // (below it only the page's number -- the last line of the page, a few digits, nothing drawn between --:
        // the foot is set by the output routine from the text block's bottom, which LaTeX's \@makecol keeps
        // whatever the last line's depth (\vskip -\dp), so long as \maxdepth (half \topskip) is not passed; and
        // as a line of text there it would be a \baselineskip with room from it, as below. As with nothing below.
        // The number as \ps@plain sets it: the text's size (a footnote's digits, a \huge line deeper than
        // \maxdepth are not), centred under the column, a \footskip down -- not a number set in the text)
        const foot = !!Ln && !rO && !rN && dz <= 0.4 * Lz.size && dz + inkP(Ln, 0) <= bsOf(Lz) - 0.5 * pt && clear(Lz, Ln) &&
          Ln.cs.length >= 1 && Ln.cs.length <= 4 && Ln.cs.every(c => !c.m && /^[0-9]$/.test(c.t)) && !lines.some(L => L.v > Ln.v + 0.1 * pt) &&
          Math.abs(Ln.size - Lz.size) < 0.05 * Lz.size && Ln.v - Lz.v >= 2 * bsOf(Lz) - 0.5 * pt && Math.abs((Ln.x0 + Ln.x1) / 2 - (xl + xr) / 2) < pt;
        if (Ln && !foot && !(textNb(Lz, Ln) && dz + inkP(Ln, 0) <= bsOf(Ln) - 0.5 * pt)) { LEARN.why = 'TeX lines: the last line\'s depth changes'; return null; }
      }
      // (a display after it -- a line below not at the margin or the indent (a formula, a numbered one reaching
      // the right margin, one of text alone), within 4 baselines --: TeX takes the short
      // skips above it if it starts right of the last line's end and 2 em (\predisplaysize). The last line's
      // end moved: the same choice for the old end and the new -- the display's left edge, its leftmost
      // character, on the same side of both, 2 pt away --, else refused)
      const Ln = nextTo(Lz, 1), t = sl[sl.length - 1], c = t.cs[t.cs.length - 1];
      const endO = Lz.x1, endN = x00 + c.h + cwidth(fdOf(c.f), c.c);
      if (Ln && offM(Ln) && Ln.v - Lz.v < 4 * bsOf(Lz) && Math.abs(endO - endN) > 0.05 * pt) {
        // (the display's own rows: from that line down, not at the margin or the indent, 2.5 sizes apart at
        // most (\\[1ex]) -- not the text after it ("where $x$ is"), at the margin: its left edge would pass
        // any end)
        const rows = [Ln];
        for (const L of lines.filter(L => L.v > Ln.v + 0.1 * pt && L.x1 > xl && L.x0 < xr).sort((a, b) => a.v - b.v)) {
          const q = rows[rows.length - 1]; if (L.v - q.v > 2.5 * q.size || !offM(L)) break; rows.push(L);
        }
        const left = Math.min(...rows.map(L => L.x0)), pO = endO + 2 * Lz.size, pN = endN + 2 * Lz.size;
        if (!(Math.abs(left - pO) >= 2 * pt && Math.abs(left - pN) >= 2 * pt && (left > pO) === (left > pN))) { LEARN.why = 'TeX lines: the skip above the display after it may change'; return null; }
      }
    }
  }
  // (the page's paragraph holds TeX's text but for the edit's run (textMatch): else TeX's lines are
  // another paragraph's -- list items beginning alike ("Course 1.", "Course 2."), the engine sending
  // the item before the caret's --, found by their first characters; from TeX's line j: lines of a
  // paragraph whose edges stretch (\rightskip) read as paragraphs of a line each, a line of it found)
  // (and no other paragraph of the page beginning alike holds TeX's text better -- a shorter run: the
  // engine's own mistake, "Course 1: 3 ECTS." sent for an edit of "Course 2: 3 ECTS." --, nor the one
  // before it or anywhere as well with no edit to be seen in TeX's text (the same paragraph twice: which
  // one was sent is not known). With the edit in it, an unedited one holding it as well is not TeX's: the caret's is)
  if (!nested && byCaret) {
    const TK = textKeys(tl.slice(j), c => fdOf(c.f), false);
    const keysP = (ls) => textKeys(ls.map(l => ({cs: l.cs.filter(c => !c.m && pg.fonts[c.f])})), c => pg.fonts[c.f], true);
    const ends = []; for (const l of P.lines) ends.push((ends.length ? ends[ends.length - 1] : 0) + keysP([l]).length);
    // (a paragraph closed here but the last of its column -- no line of its size or larger (a heading)
    // within 2.5 baselines below it --: TeX's lines may run over the page, as one going on; but TeX's
    // text past the page's counts in the run, at most 64 characters of it: a paragraph that merely
    // begins as TeX's, before a gap or a figure, is not TeX's)
    const Lz = P.lines[P.lines.length - 1], sz = Lz.size, bsz = P.bs || 1.2 * sz;
    const atFoot = !lines.some(l => l.v > Lz.v + 6554 && l.v < Lz.v + 2.5 * bsz && l.size > 0.95 * sz && l.x1 > P.L && l.x0 < P.R);
    const PK = keysP(P.lines), mine = textMatch(PK, TK, P.open || atFoot, ends);
    if (mine.ok && !P.open && mine.rest) { if (mine.rest > 64) mine.ok = false; else mine.d += mine.rest; }
    const unseen = mine.d === 0;
    if (!mine.ok) { LEARN.why = 'TeX lines: another paragraph\'s text'; return null; }
    // (a line of it but the first beginning as TeX's first: two list items alike taken for one paragraph)
    for (let li = P.l0 + 1; li <= P.l1; li++) if (sigP(lines[li]) === sigT(tl[j])) { LEARN.why = 'TeX lines: another paragraph\'s text'; return null; }
    const rivals = j > 0 ? [] : P.l0 > 0 ? [P.l0 - 1] : [];
    if (j === 0) for (let li = 0; li < lines.length; li++) if ((li < P.l0 || li > P.l1) && sigP(lines[li]) === sigT(tl[0])) rivals.push(li);
    for (const li of rivals) {
      const Q = paraAround(pg, li);
      // (its whole lines: a list item's label with them; the run in them -- one going on past the page
      // with all its text here TeX's first is no better: the edit is not in it)
      const QK = Q && Q.l0 !== P.l0 ? keysP(lines.slice(Q.l0, Q.l1 + 1)) : null, rQ = QK && textMatch(QK, TK, Q.open);
      const dQ = rQ && !rQ.past ? rQ.d : Infinity;
      if (dQ < mine.d || (dQ === mine.d && unseen)) { LEARN.why = 'TeX lines: another paragraph\'s text'; return null; }
    }
  }
  // the paragraph as the page shows it already (TeX's lines of a paragraph the edit did not change):
  // nothing to do
  if (j === 0 && set.length === P.lines.length && set.every(sl => sl.same) && tl.every(l => !l.rs.length)) { LEARN.why = 'TeX lines: unchanged'; return null; }
  // (the paragraph's text whole in a line of the page's running head or foot: a heading's title -- \pagestyle
  // {headings}' \markright, \MakeUppercase'd; fancyhdr's \leftmark, \rightmark, beside a journal's name or
  // the other mark --, which TeX sets anew with the edit (the page's marks), the view would not. Head and
  // foot: the lines above the text block's first line, or below its last, by more than a baseline and a half
  // (headsep, footskip): a run of at most three baselines at the page's top or bottom, set off from the
  // rest -- two-line heads, a foot's mark and page number on baselines of their own. Compared by letters,
  // case folded (as \MakeUppercase: ß is SS), without f, i and l -- a ligature's characters, as the page knows
  // them or not -- nor s: an ß the page may not know (OT1's, code 25: no text), its SS in the head it does.
  // A short title -- under four letters so: "Aim", "Files", or one being typed -- is a word or words of the
  // line, the same letters, not part of another. Refused)
  {
    const fold = (s, fil) => s.normalize('NFKC').toUpperCase().toLowerCase().replace(fil ? /[^\p{L}]|[fils]/gu : /[^\p{L}]/gu, '');
    const text = (cs) => cs.map(c => c.t || '').join('');
    const own = new Set(P.lines), all = text(P.lines.flatMap(l => l.cs)), mine = fold(all, true), mine0 = fold(all, false);
    // (the page's baselines, top down, and their usual distance. A head or foot: up to 3 baselines cut off from
    // the text by more than that and 2 pt -- \headsep, \footskip, small under \doublespacing --; one found where
    // there is none only refuses)
    const vs = [...new Set(lines.map(l => l.v))].sort((a, b) => a - b), gaps = new Map();
    for (let k = 1; k < vs.length; k++) { const d = vs[k] - vs[k - 1], b = Math.round(d / 6554); if (d > 4 * 65536) gaps.set(b, [d, ((gaps.get(b) || [0, 0])[1]) + 1]); }
    const bs = [...gaps.values()].sort((a, b) => b[1] - a[1]).map(g => g[0])[0] || P.bs;
    const run = (list) => { let k = 1; while (k < list.length && Math.abs(list[k] - list[k - 1]) <= bs + 2 * 65536) k++; return k < list.length && k <= 3 ? list.slice(0, k) : []; };
    const edgeV = new Set([...run(vs), ...run(vs.slice().reverse())]);
    const words = (l) => { const ws = []; let w = [], prev = null; for (const c of l.cs) { if (prev && c.h > prev.h + prev.w + 0.15 * l.size) { ws.push(w); w = []; } w.push(c); prev = c; } ws.push(w); return ws; };
    const short = (l) => { const ws = words(l); for (let a = 0; a < ws.length; a++) for (let b = a; b < ws.length; b++) { const t = text(ws.slice(a, b + 1).flat()); if (mine ? fold(t, true) === mine : fold(t, false) === mine0) return true; } return false; };
    const copy = (l, li) => edgeV.has(l.v) && (li < P.l0 || li > P.l1) && !own.has(l) && (mine.length >= 4 ? fold(text(l.cs), true).includes(mine) : short(l));
    if ((mine || mine0) && lines.some(copy)) { LEARN.why = 'TeX lines: the paragraph\'s text in another line of the page'; return null; }
  }
  // (from TeX's first character's baseline, see anchor: P's first line's own first character, TeX's)
  if (!anchorOk()) { LEARN.why = 'TeX lines: the first line\'s first character not TeX\'s on its baseline'; return null; }
  const v0 = anchor(), vOf = (li) => v0 + tl[j + li].dv - tl[j].dv;
  const dv = P.open ? 0 : vOf(set.length - 1) - lineBase(P.lines[P.lines.length - 1]);
  // (TeX's last line with no characters -- the paragraph ended by \linebreak or \\, a lone \rule too wide
  // for a line --: a line of the paragraph no text shows; with it the line count says nothing of where its
  // text ends (a line of text less, an empty line kept: as many lines). Not placed)
  if (!tl[tl.length - 1].cs.length) { LEARN.why = 'TeX lines: a last line with no characters'; return null; }
  // (a footnote's mark come or gone, see raised: the part here; the next column's part in nextColumn, and
  // all of TeX's lines drawn here below)
  const sizeP = P.lines[0].size;
  if (P.open && raised(pg, P.lines, sizeP) !== raisedT(tl.slice(j, j + P.lines.length), fdOf, sizeP)) { LEARN.why = 'TeX lines: a footnote mark or a superscript come or gone'; return null; }
  // (where lines are numbered (lineno): the numbers stay where they are, beside the old baselines -- each of
  // TeX's lines on its old one, to 0.05 pt, as many --, and no character of TeX's out in the margins, where
  // the numbers are (a listing's numbers=left, verse numbers \rlap'ed into the margin))
  if (lines.nums) {
    const pt = 65536, nd = P.open ? Math.min(set.length, P.lines.length) : set.length;
    // (the column's margins: a list item's label is out of its text, not of the column)
    const cl = Math.min(P.L, P.col ? P.col.L : P.L), cr = Math.max(P.R, P.col ? P.col.R : P.R);
    // (only the margin the numbers are in: an overfull line out in the other one is TeX's as it is)
    const ns = lines.filter(l => l.num), numL = ns.some(n => n.x1 <= cl), numR = ns.some(n => n.x0 >= cr);
    if (nd !== P.lines.length || P.lines.some((l, li) => Math.abs(vOf(li) - lineBase(l)) >= 0.05 * pt) ||
        tl.slice(j, j + nd).some(l => l.cs.some(c => (numL && x00 + c.h < cl - 3 * pt) || (numR && x00 + c.h + (cwidth(fdOf(c.f), c.c) || 0) > cr + 3 * pt)))) {
      LEARN.why = 'TeX lines: lines moved where lines are numbered'; return null;
    }
  }
  // a line of TeX's past the paragraph's lines here, where the page has another line beside it (in
  // its column): the paragraph is not what the page's lines were taken for (e.g. it was thought to
  // go on past the page): its lines would be drawn over that line
  // a paragraph going on in the next column or page: its part there stays as it is, so only if this
  // part still ends where it did (its last line ends with the same characters)
  // (or TeX's next line, the next column's first, begins as a line of the page outside the paragraph)
  let only = false;   // (only the lines here drawn: TeX's others are on the next page, as before)
  if (P.open) {
    const k = P.lines.length - 1, old = P.lines[k].cs.filter(c => !c.m), now = set[k] ? set[k].cs : [];
    // (the whole line alike: its last characters alike may end a line broken elsewhere)
    const tail = (cs, code) => cs.map(code).join(',');
    const next = tl[j + k + 1];
    const goesOn = next && next.cs.length >= K && lines.some((l, i) => (i < P.l0 || i > P.l1) && l.cs.length >= K && sigP(l) === sigT(next));
    if (!goesOn && (!now.length || tail(old, c => c.f + ':' + c.c) !== tail(now, pc => pc.src.f + ':' + pc.src.c))) {
      const two = nextColumn(pg, X, P, j, set, x00, vOf, lines);
      if (two) return two;
      if (!nextPage(pg, X, P, j, set, vOf, lines)) { LEARN.why = 'TeX lines: the paragraph goes on differently in the next column'; return null; }
      only = true;
    }
  }
  if (P.open && !only && set.length > P.lines.length) {
    const x0 = x00, x1 = x00 + Math.max(...tl.map(l => l.w || 0));
    // (unless TeX's lines after these are the next page's first paragraph as it is, line by line, and each
    // line here is at its old baseline, ending as it did: nextPage. Then the paragraph does go on there --
    // the line of the page met is no line of it: the foot of a full page, its running foot or number --,
    // its break is where it was, and only the lines here are drawn)
    // (a rule of the page between its last line and TeX's next -- the footnotes' --, or a line less than
    // 0.9 of a baseline from it: the foot of the text, or what follows a paragraph thought to go on (a
    // one-line paragraph, full, before a list), met as a line of the page is)
    // (a rule just under the last line -- an underline -- is not one)
    const vz = lineBase(P.lines[P.lines.length - 1]), size = P.lines[0].size, vLast = vOf(set.length - 1), near9 = Math.max(0.6 * size, 0.9 * (P.bs || 1.2 * size));
    const ruleIn = pg.ops.some(op => op.t === 'r' && !op.m && op.v - op.ht > vz + 0.3 * size && op.v < vLast + 0.6 * size && op.h < x1 && op.h + op.w > x0);
    hit: for (let li = P.lines.length; li < set.length; li++) {
      const v = vOf(li);
      for (let k = ruleIn ? -1 : 0; k < lines.length; k++) {
        if (k >= P.l0 && k <= P.l1) continue;
        const l = lines[k];
        if (k < 0 || (Math.abs(l.v - v) < Math.max(0.6 * l.size, near9) && l.x1 > x0 && l.x0 < x1)) {
          if (nextPage(pg, X, P, j, set, vOf, lines)) { only = true; break hit; }
          LEARN.why = 'TeX lines: more lines than the page shows of the paragraph'; return null;
        }
      }
    }
  }
  const rules = tl.slice(j).map(l => l.rs);   // (also none: the old ones go)
  const n = P.lines.length;
  if (raised(pg, P.lines, sizeP) !== raisedT(tl.slice(j, j + (only ? n : set.length)), fdOf, sizeP)) { LEARN.why = 'TeX lines: a footnote mark or a superscript come or gone'; return null; }
  return paraPage(pg, P, only ? set.slice(0, n) : set, {x00, pkey: Math.round(v0), vOf, dv, exact: true, fonts: extra, nextPg: X.nextPg, last: X.last === true, nested: !!nested, rules: only ? rules.slice(0, n) : rules,
    bg: nested ? {tl: tl.slice(j, j + (only ? n : set.length)), fdOf} : null});
}

// TeX's lines of a paragraph that goes on in the next column of the same page (P: its part here,
// from TeX's line j; set: TeX's lines from j as texLineSet made them for P): both parts, where each
// keeps its number of lines -- the column break stays where it was then: the page builder sees the
// same heights and penalties (club, widow; the broken penalty: the line before the break ends with a
// hyphen now only if it did) -- and the part there is the next column's first paragraph,
// ending there. Or null.
function nextColumn(pg, X, P, j, set, x00, vOf, lines) {
  const {tl, fdOf, extra} = X, pt = 65536, n1 = P.lines.length, rest = tl.slice(j + n1);
  if (!rest.length) return null;
  if (X.nextPg && !P.nextPg) P.nextPg = X.nextPg;
  const sc = sideCol(pg, P, 1);
  if (!sc || (sc.src !== pg && sc.src !== X.nextPg)) return null;
  const pgB = sc.src, other = pgB !== pg, linesB = other ? sc.lines : lines;
  const size = P.lines[0].size;
  // (the part there: the column's first paragraph of TeX's characters -- floats may come first --: its
  // text ends as TeX's does, only the words at its start may have moved over the break)
  const keyT = (c) => fdOf(c.f).base + ':' + c.c, keyB = (ch) => pgB.fonts[ch.f].base + ':' + ch.c;
  // (without the hyphens at line ends: the breaks there may move)
  const want = [];
  for (const l of rest) l.cs.forEach((c, i) => { if (i < l.cs.length - 1 || !(c.c === 45 || c.c === hyphenCode(fdOf(c.f)))) want.push(keyT(c)); });
  let k = -1, Q = null;
  for (let i = 0; i < linesB.length && !Q; i++) {
    const l = linesB[i];
    if (l.col !== sc.col || Math.abs(l.size - size) > 0.05 * size || l.indented) continue;
    const R = paraAround(pgB, i);
    if (!R || R.l0 !== i) continue;
    const have = [];
    for (const L of R.lines) { const cs = L.cs.filter(ch => !ch.m && pgB.fonts[ch.f]); cs.forEach((ch, i2) => { if (i2 < cs.length - 1 || ch.t !== '-') have.push(keyB(ch)); }); }
    let same = 0;
    while (same < have.length && same < want.length && have[have.length - 1 - same] === want[want.length - 1 - same]) same++;
    if (same >= 0.8 * Math.min(have.length, want.length) - 3) { k = i; Q = R; }
  }
  if (!Q || Q.open || Q.align !== 'j' || Q.indent > 0 || Q.lines.length !== rest.length) return null;
  // (a footnote's mark come or gone there, see raised)
  if (raised(pgB, Q.lines, size) !== raisedT(rest, fdOf, size)) return null;
  // (TeX's font numbers were matched to this page's: on the page after, each one there must be the same font)
  if (other) for (const l of rest) for (const c of l.cs) {
    const a = fdOf(c.f), b = pgB.fonts[c.f];
    if (b && (b.tfm !== a.tfm || Math.abs(b.size - a.size) > 1)) return null;
  }
  // (each part's lines where they were: line heights and the glue between them as before -- the page
  // builder saw the same heights --; the part there starts at \topskip, its first line not taller
  // than that; the last line here not deeper than \maxdepth, before or after)
  // (where lines are numbered, to 0.05 pt: the numbers stay beside the old baselines)
  const nums = !!(lines.nums || linesB.nums), tolV = (nums ? 0.05 : 0.1) * pt;
  for (let i = 0; i < n1; i++) if (Math.abs(vOf(i) - lineBase(P.lines[i])) > tolV) return null;
  for (let i = 0; i < rest.length; i++) if (Math.abs((rest[i].dv - rest[0].dv) - (lineBase(Q.lines[i]) - lineBase(Q.lines[0]))) > tolV) return null;
  const ext = (cs, fd, k) => Math.max(0, ...cs.map(c => { const e = tfmHD(fd(c), c.c); return e ? e[k] : Infinity; }));
  if (ext(rest[0].cs, c => fdOf(c.f), 0) > 0.9 * size || ext(Q.lines[0].cs.filter(c => !c.m), c => pgB.fonts[c.f], 0) > 0.9 * size) return null;
  // (no footnotes in either column: a mark in a line that goes over the break takes its note along)
  if (notes(pg, lines, lines[P.l0].col, size) || notes(pgB, linesB, linesB[k].col, size)) return null;
  if (ext(tl[j + n1 - 1].cs, c => fdOf(c.f), 1) > 0.45 * size || ext(P.lines[n1 - 1].cs.filter(c => !c.m), c => pg.fonts[c.f], 1) > 0.45 * size) return null;
  const lastOld = P.lines[n1 - 1].cs.filter(c => !c.m), lastNew = tl[j + n1 - 1].cs;
  // (a hyphen there gone: the break TeX chose only got cheaper, the others cost what they did; a new one
  // may move it)
  if (!lastOld.length || !lastNew.length) return null;
  const ln = lastNew[lastNew.length - 1];
  if ((ln.c === hyphenCode(fdOf(ln.f)) || ln.c === 45) && lastOld[lastOld.length - 1].t !== '-') return null;
  const rules = tl.slice(j).map(l => l.rs);   // (also none: the old ones go)
  const pg1 = paraPage(pg, P, set.slice(0, n1), {x00, pkey: Math.round(P.lines[0].v), vOf, dv: 0, exact: true, fonts: extra, rules: rules.slice(0, n1)});
  if (!pg1) return null;
  // (the next column's part on that page: where it was; or on the page after)
  const geo = geometry(pg, lines), geoB = geometry(pgB, linesB);
  let x00Q = x00 + geoB.cols[linesB[k].col].L - geo.cols[lines[P.l0].col].L;
  // (a line there with TeX's characters (its last, mostly): where it begins gives the column's x -- the
  // margins of facing pages differ, and the column edge is a guess --; on the page after, one is needed)
  let xm = null;
  for (let i = rest.length - 1; i >= 0 && xm === null; i--) {
    const o = Q.lines[i].cs.filter(c => !c.m), t = rest[i].cs;
    if (o.length && o.length === t.length && t.every((c, i2) => keyT(c) === keyB(o[i2]))) xm = o[0].h - t[0].h;
  }
  if (xm === null ? other : Math.abs(xm - x00Q) > pt) return null;
  if (xm !== null) x00Q = xm;
  // (and no character of TeX's there out of its column, where the numbers are)
  if (nums) {
    const cB = geoB.cols[linesB[k].col], cl = Math.min(Q.L, cB.L), cr = Math.max(Q.R, cB.R);
    if (rest.some(l => l.cs.some(c => x00Q + c.h < cl - 3 * pt || x00Q + c.h + (cwidth(fdOf(c.f), c.c) || 0) > cr + 3 * pt))) return null;
  }
  let base2 = pgB, Q1 = Q;
  if (!other) {
    const L1 = charLines(pg1);
    if (!geometry(pg1, L1)) return null;   // (it gives the lines their columns)
    const k1 = L1.findIndex(l => l.col === lines[k].col && Math.abs(l.v - lines[k].v) < 0.1 * pt);
    Q1 = k1 >= 0 ? paraAround(pg1, k1) : null;
    if (!Q1 || Q1.l0 !== k1 || Q1.lines.length !== rest.length) return null;
    base2 = pg1;
  }
  usePage(base2, Q1);
  // (its first baseline: the line's own (lineBase) -- not the line's v, an accent's above it. Where its first
  // character is TeX's (words may have moved over the break: else not), that one's v less TeX's dv of it agrees with
  // it, to 0.05 pt, as in texParaLines)
  const q0 = Q1.lines[0].cs.find(c => !c.m), r0 = rest[0].cs[0], vq = lineBase(Q1.lines[0]);
  if (!q0 || !r0 || !base2.fonts[q0.f] || !fdOf(r0.f)) return null;
  if (base2.fonts[q0.f].base + ':' + q0.c === fdOf(r0.f).base + ':' + r0.c && Math.abs(q0.v - r0.dv - vq) >= 0.05 * pt) return null;
  const set2 = texLineSet(base2, rest, Q1.lines, x00Q, fdOf);
  const out = paraPage(base2, Q1, set2, {x00: x00Q, pkey: Math.round(vq), vOf: (li) => vq + rest[li].dv - rest[0].dv, dv: 0, exact: true, fonts: extraFor(base2, X), rules: rules.slice(n1)});
  usePage(pg, P);
  if (!out) return null;
  if (other) { pg1.next = out; return pg1; }   // (this page, and the page after as out.next)
  out.band = bandUnion(pg1.band, out.band);   // (both parts are drawn again)
  return out;
}

// TeX's lines of a paragraph that goes on on the next page (P: its part here, from TeX's line j; set:
// TeX's lines from j), whose last line here holds the same characters as before, set otherwise --
// another expansion of its fonts: microtype stretched it anew --: the break stays where it was when each
// line here is where it was (the page builder sees the same heights; expansion keeps a character's
// height and depth), the last line the same (its hyphen, its depth), and the part there was the next
// page's (past pages of floats) first paragraph, beginning as TeX's next line, with as many lines as TeX's now (the widow
// penalty at the break as before). Then only the lines here are drawn (true): the page's lines after
// them (a footnote, the foot) are not the paragraph's, and TeX's lines there may be set otherwise now.
function nextPage(pg, X, P, j, set, vOf, lines) {
  const {tl, fdOf} = X, pt = 65536, K = 6, n1 = P.lines.length, rest = tl.slice(j + n1);
  const old = P.lines[n1 - 1].cs.filter(c => !c.m), now = set[n1 - 1] ? set[n1 - 1].cs : [];
  if (!rest.length || !rest[0].cs.length || !X.nextPg || !now.length || old.length !== now.length) return false;
  if (!old.every((c, i) => pg.fonts[c.f] && pg.fonts[c.f].base === now[i].src.fd.base && c.c === now[i].src.c)) return false;
  if (!P.lines.every((l, i) => Math.abs(vOf(i) - lineBase(l)) < 0.1 * pt)) return false;
  // (no earlier break here cheaper than it was: no line that ended with a hyphen ends without one now --
  // \brokenpenalty gone there, the page might break there instead)
  const hyO = (l) => { const cs = l.cs.filter(c => !c.m); return !!cs.length && cs[cs.length - 1].t === '-'; };
  const hyT = (l) => { const c = l.cs[l.cs.length - 1]; return !!c && (c.c === 45 || c.c === hyphenCode(fdOf(c.f))); };
  if (P.lines.some((l, i) => i < n1 - 1 && hyO(l) && !hyT(tl[j + i]))) return false;
  // (the part there on the next page: no text right of this column -- another column of this page --)
  if (lines.some(l => l.x0 > P.R)) return false;
  if (!P.nextPg) P.nextPg = X.nextPg;
  const size = P.lines[0].size;
  // (or on the page after one of floats -- or a few --: LaTeX ships out a page of floats deferred until
  // then when this one is shipped out, before the text goes on. Such a page: no line of this paragraph's
  // size in the text block -- from this column's first line of that size to its last line here --, and
  // those of that size outside it where this page has its own (a running head, the page number); a
  // float in the block (a picture, or lines of another size). Left as it was: this page's break is where
  // it was (as below), what comes before it the same but for the edit's lines here, so the floats
  // deferred at the break are those of before, and the page made of them; the paragraph's next lines,
  // and the floats anchored in them, come after it)
  const ci = lines[P.l0].col, top = Math.min(...lines.filter(l => l.col === ci && l.justified && Math.abs(l.size - size) < 0.05 * size).map(l => l.v), P.lines[0].v);
  const out = (v) => v < top - 0.5 * size || v > P.lines[n1 - 1].v + 0.5 * size;
  const floats = (q) => {
    if (!q || q === pg) return false;
    const L = charLines(q);
    return L.every(l => Math.abs(l.size - size) >= 0.05 * size || out(l.v) && lines.some(m => Math.abs(m.v - l.v) < 0.1 * pt && Math.abs(m.size - l.size) < 0.05 * size)) &&
      (L.some(l => !out(l.v)) || q.ops.some(o => o.t === 'i' && (!out(o.v) || !out(o.v - o.ht))));
  };
  let pgN = X.nextPg;
  for (let k = 2; floats(pgN); k++) { if (k > 4 || !X.pageAt) return false; pgN = X.pageAt(k); }
  if (!pgN) return false;
  const sc = sideCol(pg, pgN === X.nextPg ? P : Object.assign({}, P, {nextPg: pgN}), 1);
  if (!sc || sc.src !== pgN) return false;
  const pgB = sc.src, LB = sc.lines;
  const i = LB.findIndex(l => l.col === sc.col && Math.abs(l.size - size) < 0.05 * size);
  if (i < 0) return false;
  const key = (fd, c) => (fd ? fd.base : '?') + ':' + c;
  const sigB = LB[i].cs.filter(c => !c.m).slice(0, K).map(c => key(pgB.fonts[c.f], c.c)).join(' ');
  if (rest[0].cs.length < Math.min(K, LB[i].cs.length) || sigB !== rest[0].cs.slice(0, K).map(c => key(fdOf(c.f), c.c)).join(' ')) return false;
  const R = paraAround(pgB, i);
  // (and a continuation there, not a paragraph of its own -- a paragraph break deleted: indented, it stays)
  if (!R || R.l0 !== i || R.open || R.indent > 0 || LB[i].indented || R.lines.length !== rest.length) return false;
  // (TeX's rest is the next page's part as it is -- each line's characters, fonts (their expansion too),
  // places and baselines --: left as it was, that page is right. A last line here in another fitness class
  // may move the rest's breaks, and their expansions with them)
  for (let r = 0; r < rest.length; r++) {
    const o = R.lines[r].cs.filter(c => !c.m), t = rest[r].cs;
    if (o.length !== t.length) return false;
    for (let q = 0; q < t.length; q++) {
      const a = fdOf(t[q].f), b = pgB.fonts[o[q].f];
      if (!b || b.tfm !== a.tfm || Math.abs(b.size - a.size) > 1 || o[q].c !== t[q].c ||
          Math.abs((o[q].h - o[0].h) - (t[q].h - t[0].h)) > 2 || Math.abs((o[q].v - R.lines[r].v) - t[q].dv) > 2) return false;
    }
    if (Math.abs((R.lines[r].v - R.lines[0].v) - (rest[r].dv - rest[0].dv)) > 2) return false;
  }
  // (what the page builder sees here as before: no footnote mark come or gone -- its insert would move the
  // page break; a mark gone over the break is ruled out by the rest's lines above --, the first line no
  // taller than \topskip allows. Not notes(): a running foot under the column is no footnote)
  const off = (cs, dv) => cs.filter(c => Math.abs(dv(c)) > 0.2 * size).length;
  let offO = 0, offT = 0;
  for (let q = 0; q < n1; q++) {
    offO += off(P.lines[q].cs.filter(c => !c.m), c => c.v - P.lines[q].v);
    offT += off(tl[j + q].cs, c => c.dv);
  }
  if (offO !== offT) return false;
  const ext = (cs, fd, k) => Math.max(0, ...cs.map(c => { const e = tfmHD(fd(c), c.c); return e ? e[k] : Infinity; }));
  return ext(tl[j].cs, c => fdOf(c.f), 0) <= 0.9 * size;
}

// the fonts of TeX's lines that page pg lacks (texLines' extra is for the page it was given)
function extraFor(pg, X) {
  if (pg === X.page) return X.extra;
  const out = {};
  for (const l of X.tl) for (const c of l.cs) if (!pg.fonts[c.f]) out[c.f] = X.fdOf(c.f);
  return out;
}
// footnotes (or other smaller text, not centered) at the foot of column ci of pg, under its last line
// of text of the given size
function notes(pg, lines, ci, size) {
  let last = -1;
  for (let i = 0; i < lines.length; i++) if (lines[i].col === ci && Math.abs(lines[i].size - size) < 0.05 * size && !lines[i].centered) last = i;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.col === ci && last >= 0 && l.v > lines[last].v && l.size < 0.95 * size && !l.centered) return true;
  }
  return false;
}

// One line of TeX's (X) holding a box wider than itself, centred in it (\makebox[\textwidth][c]{...}, a
// float's tables in one box): rules from the box's left edge to its right (a table's \toprule as wide as the
// box), as far past the line on the left as on the right (to 2 sp), every character and rule of the line
// between them (0.05 pt: TeX's edges are the box's, and its centre the line's). {a, b} (the box's edges from
// the line's left edge), or null.
function wideBox(X) {
  const l = X.tl[0], pt = 65536;
  if (l.rs.length < 2 || !l.cs.length) return null;
  const a = Math.min(...l.rs.map(r => r.h)), b = Math.max(...l.rs.map(r => r.h + r.w));
  if (a > -pt || Math.abs(a + b - l.w) > 2 || !l.rs.some(r => r.h === a && r.h + r.w === b)) return null;
  if (l.cs.some(c => { const fd = X.fdOf(c.f); return !fd || c.h < a - 0.05 * pt || c.h + cwidth(fd, c.c) > b + 0.05 * pt; })) return null;
  return {a, b};
}

// A box's place by its rules (texDisplayPage): TeX's rules across the whole box (h 0, its width) and
// the page's, {x00, top, col, n} where they all are on the page, the same at no other place, and the
// box's left edge stays there; else null. tcs: TeX's characters (h, dv below the first row's baseline).
function ruleHeld(pg, tl, tcs, geo, extent, caretIn) {
  const pt = 65536, W = Math.max(...tl.map(r => r.w));
  const full = tl.flatMap((r, i) => r.rs.filter(x => x.h === 0 && Math.abs(x.w - W) < 2).map(x => ({rel: r.dv - tl[0].dv + x.dv, ht: x.ht})));
  if (full.length < 2) return null;
  full.sort((a, b) => a.rel - b.rel);
  // (all of TeX's characters between its first and last rule: nothing of the box past them, whose height
  // the rules do not show)
  if (tcs.some(t => t.dv < full[0].rel || t.dv > full[full.length - 1].rel - full[full.length - 1].ht)) return null;
  // (nor the box itself: its extent, when TeX says, within them)
  if (extent && (extent.top < full[0].rel - full[0].ht - 6554 || extent.bottom > full[full.length - 1].rel + 6554)) return null;
  const prs = pg.ops.filter(op => op.t === 'r' && !op.m);
  const at = (x0, w0, v, ht) => prs.find(op => Math.abs(op.h - x0) < 2 && Math.abs(op.w - w0) < 2 && Math.abs(op.v - v) < 2 && Math.abs(op.ht - ht) < 2);
  let held = null;
  for (const c of prs) {
    if (Math.abs(c.ht - full[0].ht) >= 2) continue;
    const top = c.v - full[0].rel;
    if (!full.every(f => at(c.h, c.w, top + f.rel, f.ht))) continue;
    if (held) return null;   // (two places: which one not known)
    held = {x00: c.h, top, w0: c.w};
  }
  if (!held) return null;
  const y0 = held.top + full[0].rel - full[0].ht, y1 = held.top + full[full.length - 1].rel;
  // (the old box had more of these rules just past TeX's -- a last row deleted with its \hline, a row
  // added after \bottomrule --: its height changed, what is below moves)
  if (prs.some(op => Math.abs(op.h - held.x00) < 2 && Math.abs(op.w - held.w0) < 2 &&
      ((op.v < y0 - 2 && op.v > y0 - 40 * pt) || (op.v - op.ht > y1 + 2 && op.v - op.ht < y1 + 40 * pt)))) return null;
  const hLo = Math.min(...tcs.map(t => t.h)), hHi = Math.max(...tcs.map(t => t.h));
  // (its width changed: the left edge stays only where another rule outside the box, from the same left
  // edge, is wider than both -- the list's widest box (strictly: one as wide may be another box centred
  // on its own) --; and only when the edit is in this box: an edit elsewhere (\tabcolsep, a macro all the
  // tables use) may have changed that widest one too)
  if (Math.abs(W - held.w0) >= 2 && (!caretIn(held.top, held.x00 + hLo, held.x00 + hHi) ||
      !prs.some(op => (op.v < y0 - 2 || op.v - op.ht > y1 + 2) && Math.abs(op.h - held.x00) < 2 && op.w > Math.max(W, held.w0) + 2))) return null;
  const col = geo.cols.find(c => held.x00 + hLo > c.L - 6 * pt && held.x00 + hLo < c.R + 6 * pt);
  return col ? {x00: held.x00, top: held.top, col, n: tcs.length, held: true} : null;
}

// TeX's rows of an edited display ("d" lines: equation, align): the page with them in place of the
// display there, or null (LEARN.why). The page's display is found by its characters: each of TeX's
// votes for the place (left edge, first row's baseline) that puts it on a character of the page with
// the same font and code. Characters that stay where they were (an equation number, a display not
// centered) vote for its true left edge, a column's left margin (TeX's rows start at 0 there); a
// centered display's others moved with its new width. Then the line of text before it must be as far
// above its first row as TeX has it now ("a": else the skips above it changed -- e.g. the short ones
// -- and what follows moves), and the display's characters and rules on the page (below that line,
// down to its lowest character, in its column) are replaced by TeX's rows.
function texDisplayPage(pg, X, near) {
  const {tl, fdOf, extra} = X, pt = 65536;
  const keyT = (c) => fdOf(c.f).base + ':' + c.c;
  let idx = pg._charIdx;   // (the page's characters by font and code)
  if (!idx) {
    idx = pg._charIdx = new Map();
    for (const ch of pg.chars) { if (ch.m || !pg.fonts[ch.f]) continue; const k = pg.fonts[ch.f].base + ':' + ch.c; (idx.get(k) || idx.set(k, []).get(k)).push(ch); }
  }
  const tcs = [];   // TeX's characters: h from the rows' left edge, dv below the first row's baseline
  for (const r of tl) for (const c of r.cs) tcs.push({c, h: c.h, dv: r.dv - tl[0].dv + c.dv});
  if (tcs.length < 3) { LEARN.why = 'TeX lines: display too small to find'; return null; }
  // (a single box whose characters run past its width: a package's trial (a caption set on one line
  // to see if it fits), not what the page shows)
  // (its last character may hang past the edge: protrusion)
  const past = (r) => { const o = r.cs.filter(c => c.h + cwidth(fdOf(c.f), c.c) > r.w + 65536); return o.length > 1 || (o.length === 1 && (o[0].h > r.w || r.cs.some(c => c.h > o[0].h))); };
  if ((X.hbox || X.colLine) && !X.wide && tl.some(past)) { LEARN.why = 'TeX lines: a box wider than its line'; return null; }
  const lines = charLines(pg), geo = geometry(pg, lines);
  if (!geo) { LEARN.why = 'TeX lines: display not found'; return null; }
  const votes = new Map();
  for (const t of tcs.slice(0, 80)) {
    for (const ch of idx.get(keyT(t.c)) || []) {
      const x00 = ch.h - t.h, top = ch.v - t.dv, k = (Math.round(x00 / 66) + 2097152) * 4194304 + Math.round(top / 66) + 2097152;   // (a number: faster than a string)
      const e = votes.get(k) || votes.set(k, {x00, top, n: 0}).get(k); e.n++;
    }
  }
  let best = null;
  const nt = Math.min(80, tcs.length);
  for (const e of votes.values()) {
    const col = geo.cols.find(c => Math.abs(c.L - e.x00) < 0.5 * pt);
    if (col && e.n >= 2 && (!best || e.n > best.n)) best = Object.assign({col}, e);
  }
  const dvLo = Math.min(...tcs.map(t => t.dv)), dvHi = Math.max(...tcs.map(t => t.dv));
  const hLo = Math.min(...tcs.map(t => t.h)), hHi = Math.max(...tcs.map(t => t.h));
  const caretIn = (top, xl, xr) => near >= 0 && !!lines[near] && lines[near].v > top + dvLo - 2 * pt && lines[near].v < top + dvHi + 2 * pt && lines[near].cs.some(c => c.h > xl - pt && c.h < xr + pt);
  const rivals = (b, pool, far) => pool.some(e => e.n >= 3 && e.n >= 0.8 * b.n && far(e) && !(caretIn(b.top, b.xl, b.xr) && !caretIn(e.top, e.xl, e.xr)));
  const atX = (e) => Object.assign({xl: e.x00 + hLo, xr: e.x00 + hHi}, e);
  const farV = (b) => (e) => Math.abs(e.top - b.top) > pt || Math.abs(e.x00 - b.x00) > pt;
  // (one row as wide as a column -- a caption on one line, a table in its paragraph's line --: its left
  // edge is the column's margin, TeX's characters are where it set them in it; were they placed by votes,
  // a centered one's, all moved together, would agree on a wrong place)
  const colRow = !!X.wide || ((X.hbox || X.colLine) && tl.length === 1 && geo.cols.some(c => Math.abs((c.R - c.L) - tl[0].w) < 65536));
  if (colRow) best = null;
  // (one row with room on both sides of its characters, centered in it -- \@makecaption's
  // \hb@xt@\hsize{\hfil..\hfil} on a page whose columns were not found as wide (a narrower abstract
  // filling it) --: its characters before the edit move by half its width, those after by the other half;
  // votes would agree on a place half the edit's width off: refused)
  if (!colRow && X.hbox && tl.length === 1 && tl[0].cs.length) {
    const r = tl[0], a = r.cs[0].h, last = r.cs[r.cs.length - 1], b = r.w - (last.h + cwidth(fdOf(last.f), last.c));
    if (a > pt && b > pt && Math.abs(a - b) < pt) { LEARN.why = 'TeX lines: a centered box\'s place not known'; return null; }
  }
  if (X.wide) {
    // (a box wider than its line, centred in it (X.wide: its edges a, b from the line's left): the page's old
    // one where most of TeX's characters vote for one place, all moved alike -- the box centred anew, by half
    // its change of width --, as many votes at no other place. There TeX's rules from the box's left edge each
    // where the page has one from one left edge (as high, as far down; a width the edit changed aside), no
    // other rule of the page from that edge just past them (a row with its rule gone or come), and the page's
    // widest of them, Wo, holding all the old box's characters and rules between that edge and Wo: the old box
    // was that wide, centred on the line, whose left edge is its centre less half the line.)
    let e = null;
    for (const x of votes.values()) if (!e || x.n > e.n) e = x;
    if (!e || e.n < Math.max(3, 0.6 * nt)) { LEARN.why = 'TeX lines: box not found'; return null; }
    if ([...votes.values()].some(x => x !== e && x.n >= 0.8 * e.n && (Math.abs(x.top - e.top) > pt || Math.abs(x.x00 - e.x00) > pt))) { LEARN.why = 'TeX lines: like text elsewhere on the page'; return null; }
    const {a, b} = X.wide, L0 = e.x00 + a, top = e.top, size0 = Math.max(...tcs.map(t => fdOf(t.c.f).size));
    const prs = pg.ops.filter(op => op.t === 'r' && !op.m);
    const lefts = tl[0].rs.filter(r => r.h === a);
    const mine = lefts.map(r => prs.filter(op => Math.abs(op.h - L0) < 2 && Math.abs(op.v - (top + r.dv)) < 2 && Math.abs(op.ht - r.ht) < 2));
    if (lefts.length < 2 || mine.some(m => m.length !== 1)) { LEARN.why = 'TeX lines: box not found'; return null; }
    const y0 = top + Math.min(...tl[0].rs.map(r => r.dv - r.ht), dvLo - size0), y1 = top + Math.max(...tl[0].rs.map(r => r.dv), dvHi + size0);
    if (prs.some(op => Math.abs(op.h - L0) < 2 && !mine.some(m => m[0] === op) && op.v > y0 - 40 * pt && op.v - op.ht < y1 + 40 * pt)) { LEARN.why = 'TeX lines: box rows move'; return null; }
    const Wo = Math.max(...mine.map(m => m[0].w)), R0 = L0 + Wo, eps = 0.05 * pt;
    const inBox = (x0, x1) => x0 >= L0 - eps && x1 <= R0 + eps;
    if (pg.chars.some(ch => !ch.m && ch.v > y0 && ch.v < y1 && !inBox(ch.h, ch.h + (pg.fonts[ch.f] ? cwidth(pg.fonts[ch.f], ch.c) : Infinity))) ||
        prs.some(op => op.v > y0 && op.v - op.ht < y1 && !inBox(op.h, op.h + op.w))) { LEARN.why = 'TeX lines: the old box not found'; return null; }
    // (that the old box was Wo wide is not known by itself -- a rule as wide as the box --: the line it was
    // centred in starts, to 0.05 pt, at a column's left margin or where it is centred in a column, else
    // refused; placed there)
    const x00w = L0 + Wo / 2 - tl[0].w / 2;
    let x0c = null;
    for (const c of geo.cols) for (const x of [c.L, c.L + (c.R - c.L - tl[0].w) / 2]) if (x0c === null && Math.abs(x - x00w) <= 0.05 * pt) x0c = x;
    if (x0c === null) { LEARN.why = 'TeX lines: the old box not found'; return null; }
    best = {x00: x0c, top, col: {L: Math.min(L0, x0c + a), R: Math.max(R0, x0c + b), indent: 0}, n: e.n, wide: true};
  }
  // (a table's rules -- \toprule, \hline: across the whole box from its left edge, h 0, the left of the
  // vertical list it is on -- each where the page has one: as high, as far from its rows, all from one
  // left edge and of one width, the old box's; at no other place of the page: the box is there, its
  // rows did not move. Its left edge stays where the list keeps its width: the box as wide as it was,
  // or a rule of the page from the same left edge, to the sp, at least as wide as both -- the list's
  // widest box (a float of tables), or boxes at one margin. Then a grown column moves only what is in
  // the box, as TeX has it; votes would take the cells before or after it for the box's place)
  const held = X.hbox && !X.cellBox && !colRow ? ruleHeld(pg, tl, tcs, geo, X.extent, caretIn) : null;
  if (held) best = held;
  if (!best && X.hbox && !colRow) {
    // (a single box -- a table's row, a caption on one line --: anywhere; most of its characters where
    // they were, the edit's own aside)
    let e = null;
    for (const x of votes.values()) if (!e || x.n > e.n) e = x;
    const col = e && e.n >= Math.max(3, 0.6 * nt) ? geo.cols.find(c => e.x00 + tcs[0].h > c.L - 6 * pt && e.x00 + tcs[0].h < c.R + 6 * pt) : null;
    if (col) best = Object.assign({col}, e);
  }
  // (as many votes elsewhere: like text twice on the page -- two captions alike but a word --: which
  // one is not known)
  // (the caret's line in the one chosen and not in the other: the edit's own -- that one)
  // (a cell's line the edit split: its characters before the edit where they were, those after it moved
  // by the edit's width -- votes on its baseline a little aside, the same line, not text elsewhere --,
  // where the cell's line starts as it did: other rows have a character at the place's very left edge, to
  // the sp, beginning a cell (nothing just before it) -- the column's left edge, the cell's: its line's
  // start did not move, as in a left-aligned cell, and its place is that of the characters before the edit)
  const rowStart = (x) => { const vs = new Set(); for (const ch of pg.chars) { if (ch.m || Math.abs(ch.h - x) >= 2 || Math.abs(ch.v - best.top) < 0.5 * pt) continue;
    if (!pg.chars.some(o => !o.m && o !== ch && Math.abs(o.v - ch.v) < 0.5 * pt && o.h < ch.h && o.h + (o.w || 0) > ch.h - 2 * pt)) vs.add(Math.round(ch.v / 6554)); } return vs.size; };
  const split = X.cellBox && best && tl.length === 1 && rowStart(best.x00) >= 2;
  const farC = (b) => (e) => Math.abs(e.top - b.top) > 0.1 * pt || Math.abs(e.x00 - b.x00) > 0.25 * tl[0].w;
  if (best && (X.hbox || X.colLine) && !held && !best.wide && rivals(atX(best), [...votes.values()].map(atX), split ? farC(best) : farV(best))) { LEARN.why = 'TeX lines: like text elsewhere on the page'; return null; }
  // (a cell's line the edit split, its characters after the edit the more: their place taken. A left-aligned
  // cell starts where those before it are -- unless right-aligned --: with votes on the same baseline at
  // another place within the line's width, the place taken is known only where other rows' cells begin)
  // (nor any place: an edit in a cell's first characters leaves too few where they were to vote, one at
  // the end of a centred or right-aligned cell moves them all -- one place, by the edit's width or half of
  // it. So only where other rows' cells begin)
  if (best && X.cellBox && !held && rowStart(best.x00) < 2) { LEARN.why = 'TeX lines: a cell\'s line split by the edit'; return null; }
  if (!best && X.hbox && !colRow) { LEARN.why = 'TeX lines: box contents move'; return null; }
  if (!best) {
    // (a centered display without an equation number: all its characters moved sideways with its new
    // width, none stayed; its place down the page is still theirs (most vote for one baseline) and its
    // left edge the margin of the column they are in: TeX's rows start there)
    const tops = new Map();
    // (only votes for a left edge near a column's margin: the row moved sideways by half its change at most --
    // common letters elsewhere on the page agree on other lines' baselines)
    const nearMargin = (e) => geo.cols.some(c => Math.abs(e.x00 - c.L) < 20 * pt && (!colRow || Math.abs((c.R - c.L) - tl[0].w) < 65536));
    for (const e of votes.values()) { if (!nearMargin(e)) continue; const k = Math.round(e.top / 66); const x = tops.get(k) || tops.set(k, {top: e.top, n: 0, xs: []}).get(k); x.n += e.n; x.xs.push(e.x00); }
    let t = null;
    for (const x of tops.values()) if (!t || x.n > t.n) t = x;
    const hs = tcs.slice(0, nt).map(c => c.h).sort((a, b) => a - b), hm = hs[hs.length >> 1];
    const col = t && t.n >= Math.max(3, 0.6 * nt) ? geo.cols.find(c => (!colRow || Math.abs((c.R - c.L) - tl[0].w) < 65536) && t.xs.some(x => x + hm > c.L && x + hm < c.R)) : null;
    if (!col) { LEARN.why = 'TeX lines: display not found'; return null; }
    // (full lines of text in no column, two or more starting at one place left of its margin -- a page of
    // short paragraphs whose full lines are mostly indented ones, an equation number's row taken for the
    // indent --: the margin found is not the column's, nor is TeX's left edge there. Not a listing's or
    // a heading's numbers hanging left: their lines are no full lines starting together)
    const outL = lines.filter(l => l.col < 0 && l.cs.length >= 12 && l.x0 < col.L - 3 * pt && l.x0 > col.L - 40 * pt && Math.abs(l.x1 - col.R) < pt);
    if (outL.some(l => outL.filter(m => Math.abs(m.x0 - l.x0) < 0.5 * pt).length >= 2)) {
      LEARN.why = 'TeX lines: the column\'s margin not known (lines start left of it)'; return null;
    }
    // (another baseline with as many: which one not known)
    const inC = (x) => Object.assign({xl: col.L, xr: col.R}, x);
    if (rivals(inC(t), [...tops.values()].map(inC), (e) => Math.abs(e.top - t.top) > pt)) { LEARN.why = 'TeX lines: like text elsewhere on the page'; return null; }
    // (most of TeX's characters where they are at one place outside that column -- two captions side by side
    // alike but a word, the other's box taken for the column: no baseline of its own, no margin --: which
    // one is not known)
    if ([...votes.values()].some(e => e.n >= Math.max(3, 0.8 * nt) && (e.x00 + hm < col.L || e.x00 + hm > col.R))) { LEARN.why = 'TeX lines: like text elsewhere on the page'; return null; }
    // (one row as wide as the column: the votes on a baseline are all its letters' anywhere on it -- another
    // caption beginning alike there, this box's own on another page, gets as many. The page's characters in its
    // rows there hold TeX's text but for one short run (the edit), else refused)
    // (in each column of that width the votes reach: only col's may hold it -- two captions side by side alike
    // but a word, the votes split: which one not known)
    if (colRow) {
      const {pKeys, run} = textRun(pg, X, true);
      const holds = (c) => run(pKeys([{cs: pg.chars.filter(ch => !ch.m && pg.fonts[ch.f] && ch.h > c.L - pt && ch.h < c.R + pt && ch.v > t.top + dvLo - pt && ch.v < t.top + dvHi + pt)}])).small;
      // (every column of that width at this height, not only those the votes reach: a twin caption but a word
      // may get none of them)
      const ok = geo.cols.filter(c => Math.abs((c.R - c.L) - tl[0].w) < 65536 && holds(c));
      // (columns with the same edges -- the page's geometry may list one twice, e.g. a footnote area's -- are one)
      const sameCol = (c) => Math.abs(c.L - col.L) < pt && Math.abs(c.R - col.R) < pt;
      if (!ok.length || !ok.every(sameCol)) { LEARN.why = 'TeX lines: a box with other text'; return null; }
      // (nor the page's text outside it -- a twin caption in a column the page's geometry did not find, beside
      // col or on another baseline --: a line's run there holding TeX's text but for one short run too, which
      // one is TeX's is not known -- unless the caret is in col's row and not there)
      const row = (v) => v > t.top + dvLo - pt && v < t.top + dvHi + pt;
      for (const l of lines) {
        const segs = [l.cs.filter(c => c.h < col.L - pt), row(l.v) ? [] : l.cs.filter(c => c.h >= col.L - pt && c.h <= col.R + pt), l.cs.filter(c => c.h > col.R + pt)];
        for (const s of segs) {
          if (s.length < 6) continue;
          const cs = s.slice().sort((a, b) => a.h - b.h), r = run(pKeys([{cs}]));
          if (r.small && r.a + r.b >= Math.max(6, 0.5 * cs.length) &&
              !(caretIn(t.top, col.L, col.R) && !caretIn(l.v, cs[0].h, cs[cs.length - 1].h))) { LEARN.why = 'TeX lines: like text elsewhere on the page'; return null; }
        }
      }
    }
    best = {x00: col.L, top: t.top, col, n: t.n, allMoved: true};
  }
  const {x00, top, col} = best;
  // (every one of TeX's characters where it is on the page, at another place than the one taken (which
  // matches no more of them) -- a box as wide as a column but not in it --: it is there. Most of them is
  // not enough: a caption's or table's place found by its column is right with a few characters elsewhere)
  { let pk = null; for (const e of votes.values()) if (!pk || e.n > pk.n) pk = e;
    if (pk && !best.wide && pk.n >= Math.max(3, nt) && best.n <= pk.n &&
        (Math.abs(pk.x00 - x00) > 0.5 * pt || Math.abs(pk.top - top) > 0.5 * pt)) { LEARN.why = 'TeX lines: the box is elsewhere on the page'; return null; } }
  if (X.hbox && !best.allMoved && !held) {
    // (a table's rows: an edit moves the rest of its own cell; anything else moved -- a column grown,
    // the table centered anew -- is a layout the page does not show)
    const lands = (r, c) => (idx.get(keyT(c)) || []).some(ch => Math.abs(ch.h - (x00 + c.h)) < 3 && Math.abs(ch.v - (top + r.dv - tl[0].dv + c.dv)) < 3);
    let moved = 0;
    for (const r of tl) {
      const ok = r.cs.map(c => lands(r, c));
      if (ok.every(Boolean)) continue;
      if (++moved > 1) break;
      const a = ok.indexOf(false), b = ok.lastIndexOf(false);
      if (ok.slice(a, b + 1).some(Boolean)) { moved = 2; break; }
    }
    if (moved > 1) { LEARN.why = 'TeX lines: box contents move'; return null; }
  }
  // (a cell: only within its own box -- the row's other cells share its baselines)
  const xa = X.cellBox ? x00 - pt : col.L - 6 * pt, xb = X.cellBox ? x00 + Math.max(...tl.map(r => r.w)) + pt : col.R + 6 * pt;
  const inCol = (x) => x > xa && x < xb;
  if (X.cellBox && tl.some(r => r.rs.length)) { LEARN.why = 'TeX lines: a cell with rules'; return null; }
  if (X.cellBox) {
    // (a cell is set apart from what is beside it -- \tabcolsep each side --, a word in a line by one
    // space: most of a cell's letters can be in a word of the text -- "Population", "population")
    for (const r of tl) {
      if (!r.cs.length) continue;
      const v = top + r.dv - tl[0].dv;
      const a = x00 + Math.min(...r.cs.map(c => c.h)), b = x00 + Math.max(...r.cs.map(c => c.h + cwidth(fdOf(c.f), c.c)));
      const near = pg.chars.some(ch => !ch.m && Math.abs(ch.v - v) < 0.5 * pt && ch.h + (ch.w || 0) > a - 4 * pt && ch.h < b + 4 * pt &&
        (ch.h + (ch.w || 0) <= a + 0.1 * pt || ch.h >= b - 0.1 * pt));
      if (near) { LEARN.why = 'TeX lines: box contents move'; return null; }
    }
  }
  const size = Math.max(...tl.flatMap(r => r.cs.map(c => fdOf(c.f).size)));
  const lowest = top + Math.max(...tcs.map(t => t.dv)), highest = top + Math.min(...tcs.map(t => t.dv));
  let upper, prev = null, aboveSame = false, skipL = null;
  if (X.display && X.above === undefined) {
    // (no line before it -- a display right after another, an empty paragraph's line between them --:
    // its rows where most of its characters are (votes); as high as it was (else it moves, below); TeX's
    // short skip above, and the old display as far right of the empty line's indent and 2 em -- TeX's
    // pre_display_size --: the same skip before)
    let L0 = null;
    for (const L of lines) if (L.v < highest - 0.6 * size && L.cs.some(c => inCol(c.h)) && (!L0 || L.v > L0.v)) L0 = L;
    const L0cs = new Set(L0 ? L0.cs : []);
    const oldChars = pg.chars.filter(ch => !ch.m && ch.v > (L0 ? L0.v + 0.5 * pt : -Infinity) && ch.v < lowest + 0.6 * size && inCol(ch.h) && !L0cs.has(ch));
    const sizes = new Map(); for (const l of lines) if (!l.num) sizes.set(l.size, (sizes.get(l.size) || 0) + 1);
    const body = [...sizes.entries()].reduce((a, b) => (b[1] > a[1] ? b : a))[0];
    const pds = (col.indent || 0) + 2 * body + pt;
    const short = X.skips && X.skips.some(g => g.p === 5) && !X.skips.some(g => g.p === 3);
    // (the line above: a row of the display before (mostly math -- a line of text with no "a" may end in
    // a footnote's mark, its own end then decides the skip), above where TeX has what comes before the
    // display end (its skips' start) -- not a row of this display's old self (a limit the edit took away);
    // the caret in this display's rows: not a like one before it)
    const gEnd = X.skips && X.skips.length ? top + Math.min(...X.skips.map(g => g.dv)) : null;
    const mathy = (L) => L.cs.filter(c => pg.fonts[c.f] && isMathFont(pg.fonts[c.f])).length > 0.5 * L.cs.length;
    const caret = near >= 0 && lines[near];
    if (gEnd === null || (L0 && (L0.v > gEnd - 0.5 * pt || !mathy(L0))) || !caret || caret.v < highest - size || caret.v > lowest + size) {
      LEARN.why = 'TeX lines: display not after a line'; return null;
    }
    if (!short || !oldChars.length || Math.min(...oldChars.map(ch => ch.h)) - col.L <= pds || x00 + Math.min(...tcs.map(t => t.h)) - col.L <= pds) {
      LEARN.why = 'TeX lines: display not after a line'; return null;
    }
    skipL = L0;
  }
  if (X.display && skipL !== null) upper = skipL.v + 0.5 * pt;
  else if (X.display && X.above === undefined) upper = -Infinity;
  else if (X.display) {
    // the line of text before it, as far above as TeX has it now
    prev = lines.find(L => Math.abs(L.v - (top - X.above)) < 0.1 * pt && L.cs.some(c => inCol(c.h)));
    aboveSame = !!prev;
    if (!prev) {
      // (not there: the page's glue is stretched, \flushbottom -- its places are those of the same
      // natural heights then, unless TeX chose other skips above and below it: the short ones go with a
      // display that starts right of the line before's end (plus 2 em, TeX's pre_display_size). The
      // choice is the same before and after the edit if the old display's and TeX's new left edges
      // are on the same side of it, and not near it.)
      // (above the display's highest character, or above TeX's place for it -- the glue between them
      // only stretched --: a tall first row reaches up beside the line before's descenders)
      let L0 = null;
      const bnd = Math.max(highest - 0.6 * size, top - X.above + 0.5 * pt);
      for (const L of lines) if (L.v < bnd && L.cs.some(c => inCol(c.h)) && (!L0 || L.v > L0.v)) L0 = L;
      // (a line of text: not a row of the old display, mostly math)
      if (L0 && L0.cs.filter(c => pg.fonts[c.f] && isMathFont(pg.fonts[c.f])).length > 0.5 * L0.cs.length) L0 = null;
      const L0cs = new Set(L0 ? L0.cs : []);
      const oldChars = pg.chars.filter(ch => !ch.m && ch.v > (L0 ? L0.v + 0.5 * pt : -Infinity) && ch.v < lowest + 0.6 * size && inCol(ch.h) && !L0cs.has(ch));
      if (!L0 || !oldChars.length) { LEARN.why = 'TeX lines: the skip above the display changes'; return null; }
      const pds = L0.x1 - col.L + 2 * L0.size, oldLeft = Math.min(...oldChars.map(ch => ch.h)) - col.L, newLeft = x00 + Math.min(...tcs.map(t => t.h)) - col.L;
      // (TeX's choice now, if it says: the short skip, 5, or the other, 3)
      const said = X.skips && X.skips.some(g => g.p === 3 || g.p === 5), short = said ? X.skips.some(g => g.p === 5) : newLeft > pds;
      // (a display alignment -- align, gather, eqnarray: \halign in $$, its rows boxes of one width, the
      // alignment's; a formula's display has one box, and an equation number on a line of its own is
      // narrower --: TeX takes \abovedisplayskip for it wherever it starts (fin_align), so the old one,
      // the same alignment, had it too -- if the page shows it: an edit may have made a formula's display,
      // which took the short skip here, an alignment (aligned in \[ \] to align*): the old display then sits
      // about the normal skip's width closer to the line before; the normal skip shrinks by at most about
      // 0.58 of it in the standard classes, the short one comes that close only stretched 1.4 times)
      const g3 = X.skips && X.skips.find(g => g.p === 3);
      const halign = tl.length > 1 && tl.every(r => r.w === tl[0].w && r.cs.length) && said && !short &&
        g3 && g3.w >= 4 * pt && top - L0.v >= X.above - 0.5 * g3.w;
      if (!halign && ((oldLeft > pds) !== short || Math.abs(oldLeft - pds) < pt || (!said && Math.abs(newLeft - pds) < pt))) { LEARN.why = 'TeX lines: the skip above the display changes'; return null; }
      prev = L0;
    }
    upper = prev.v + 0.5 * pt;
  } else upper = highest - 0.4 * size;   // (a box: from its highest character, a little room for the old one's)
  // the page's display (or box): its characters between that line and TeX's lowest (with some room for
  // the old one's), in the column
  const room = (X.display ? 0.6 : 0.4) * size;
  const prevCs = new Set(prev ? prev.cs : skipL ? skipL.cs : []);   // (the line before keeps its sub- and superscripts)
  const olds = pg.chars.filter(ch => !ch.m && !prevCs.has(ch) && ch.v > upper && ch.v < lowest + room && inCol(ch.h));
  const rowV = tl.map(r => top + r.dv - tl[0].dv);   // (TeX's rows' baselines on the page)
  if (best.held) {
    // (placed by its rules: and the page's characters there are the box's, TeX's but the edit's)
    const have = new Map();
    for (const ch of olds) { const fd = pg.fonts[ch.f]; if (fd) { const k = fd.base + ':' + ch.c; have.set(k, (have.get(k) || 0) + 1); } }
    let shared = 0;
    for (const t of tcs) { const k = keyT(t.c), n = have.get(k); if (n) { shared++; have.set(k, n - 1); } }
    if (shared < 0.8 * Math.max(tcs.length, olds.length) - 3) { LEARN.why = 'TeX lines: box not found'; return null; }
  }
  // (a row as wide as its column with rows of its own in it: a table set in a line of its paragraph)
  const inner = (X.hbox || X.colLine) && new Set(tcs.map(t => Math.round(t.dv / 6554))).size > 1;
  // (one main row, the other levels a few characters each -- a footnote's raised mark, a sub- or superscript
  // --: no rows of its own, one line of text like any other; its levels each where the page has one. Under
  // it, an old character not on one of TeX's levels is still refused -- a denominator, an \underset, a lowered
  // box the edit took away: the old one's place is erased only a little below TeX's lowest character --, but
  // for one of a page line of its own: 0.8 of the size or more below (charLines sets such a one apart) and a
  // baseline away (0.9 of its size's \baselineskip), its characters not all TeX's (a piece of TeX's own text
  // lowered by a box the edit raised is TeX's; the next note's line is not): the next line, whether the old
  // box had it as a line more told by its text, as for a row of one level below)
  let oneRow = false;
  if (inner) {
    // (its rows -- a caption's lines, a table's -- each where the page has one: a row more or less moves
    // what follows; and no old one just under its last, inside it, left over)
    const bl = [...new Set(tcs.map(t => Math.round((top + t.dv) / 6554)))].map(b => b * 6554).sort((a, b) => a - b);
    const xl = x00 + Math.min(...tcs.map(t => t.h)) - pt, xr = x00 + Math.max(...tcs.map(t => t.h)) + pt;
    const at = (v) => pg.chars.some(ch => !ch.m && ch.h > xl && ch.h < xr && Math.abs(ch.v - v) < 0.15 * pt);
    // (its main rows: levels with many characters -- not a sub- or superscript's)
    const cnt = new Map();
    for (const t of tcs) { const b = Math.round((top + t.dv) / 6554) * 6554; cnt.set(b, (cnt.get(b) || 0) + 1); }
    const most = Math.max(...cnt.values()), ml = bl.filter(b => cnt.get(b) >= Math.max(2, 0.3 * most));
    const step = Math.max(size, ml.length > 1 ? Math.min(...ml.slice(1).map((b, i) => b - ml[i])) : 1.2 * size);   // (a script's level with a few characters: not a row's step)
    const last = ml.length ? ml[ml.length - 1] : bl[bl.length - 1];
    oneRow = tl.length === 1 && ml.length === 1 && bl.every(b => b === ml[0] || cnt.get(b) <= 3);
    if (bl.some(b => !at(b))) { LEARN.why = 'TeX lines: box rows move'; return null; }
    const apart = new Set();
    if (oneRow) {
      const have = new Map();
      for (const t of tcs) { const k = keyT(t.c); have.set(k, (have.get(k) || 0) + 1); }
      const allTeX = (L) => { const h = new Map(have); return L.cs.every(ch => { const fd = pg.fonts[ch.f], k = fd && fd.base + ':' + ch.c, n = k ? h.get(k) : 0; if (!n) return false; h.set(k, n - 1); return true; }); };
      for (const L of lines) {
        const bsL = (geo.bsBy && geo.bsBy[L.size]) || geo.bs;
        if (L.v - last >= 0.8 * size && L.v - last >= 0.9 * bsL && !allTeX(L)) for (const ch of L.cs) apart.add(ch);
      }
    }
    if (pg.chars.some(ch => !ch.m && ch.h > xl && ch.h < xr && ch.v > last + 0.5 * pt && ch.v < last + 1.2 * step && !apart.has(ch) && !tcs.some(t => Math.abs(top + t.dv - ch.v) < 0.15 * pt))) {
      LEARN.why = 'TeX lines: box rows move'; return null;
    }
  }
  // (one row of TeX's where the old box had a line more under it -- a caption of two lines made one by the
  // edit, a short word at its end deleted: the old row's characters hold TeX's text but for that word, few
  // enough to pass as the edit's run. The page's next line under the row, a baseline or so down, within
  // the row's width (2.5 sizes down at most: a wider \linespread): if the old row's characters and that
  // line's hold TeX's text but for one short run, the line was the box's own -- the box loses it, and what
  // is under it moves up: refused. Looked for within TeX's characters' extent, and within the box's whole
  // width from its left edge: an old last line of a few characters may lie left of TeX's first one -- a
  // footnote's, under its indented mark)
  if ((X.hbox || X.colLine) && tl.length === 1 && (!inner || oneRow)) {
    for (const [xl, xr] of [[x00 + hLo - pt, x00 + hHi + pt], [x00 + Math.min(hLo, 0) - pt, x00 + Math.max(hHi, tl[0].w) + pt]]) {
      const inX = (ch) => !ch.m && pg.fonts[ch.f] && ch.h > xl && ch.h < xr;
      let below = null;
      for (const L of lines) if (L.v > lowest + 0.5 * pt && L.v < top + 2.5 * size && L.cs.some(inX) && (!below || L.v < below.v)) below = L;
      if (below) {
        const {pKeys, run} = textRun(pg, X, true), byH = (a, b) => a.h - b.h;
        const row = pg.chars.filter(ch => inX(ch) && ch.v > highest - 0.4 * size && ch.v < lowest + 0.4 * size).sort(byH);
        if (row.length && run(pKeys([{cs: row}, {cs: below.cs.filter(inX).sort(byH)}])).small) { LEARN.why = 'TeX lines: the box had a line more'; return null; }
      }
    }
  }
  if (X.display || colRow) {
    // (and it is this display: a few votes -- an equation number's parentheses -- and the usual distance
    // from the line above can put it on another one; a row placed by the column's margin, another box's
    // caption on another one's place. The old one's characters are TeX's but the edit's.)
    const have = new Map();
    for (const ch of olds) { const fd = pg.fonts[ch.f]; if (fd) { const k = fd.base + ':' + ch.c; have.set(k, (have.get(k) || 0) + 1); } }
    let shared = 0;
    for (const t of tcs) { const k = keyT(t.c), n = have.get(k); if (n) { shared++; have.set(k, n - 1); } }
    if (shared < 0.8 * Math.max(tcs.length, olds.length) - 3) { LEARN.why = 'TeX lines: ' + (X.display ? 'display' : 'box') + ' not found'; return null; }
    // (as high and deep as it was, by its characters: else what is below it -- where the skip under it
    // is lineskip -- or above it moves; also a table in a line)
    let oT = Infinity, oB = -Infinity, nT = Infinity, nB = -Infinity;
    if (X.display || colRow) for (const ch of olds) { const e = tfmHD(pg.fonts[ch.f], ch.c); if (!e) { LEARN.why = 'TeX lines: no heights'; return null; } oT = Math.min(oT, ch.v - e[0]); oB = Math.max(oB, ch.v + e[1]); }
    if (X.display || colRow) for (const t of tcs) { const e = tfmHD(fdOf(t.c.f), t.c.c); if (!e) { LEARN.why = 'TeX lines: no heights'; return null; } nT = Math.min(nT, top + t.dv - e[0]); nB = Math.max(nB, top + t.dv + e[1]); }
    // (rules too: fraction bars, frames; old ones on the page there (a display's: a box's place may have
    // the rules of what is around it), TeX's in its rows)
    if (X.display) for (const op of pg.ops) if (op.t === 'r' && !op.m && op.v > upper && op.v - op.ht < lowest + room && inCol(op.h)) { oT = Math.min(oT, op.v - op.ht); oB = Math.max(oB, op.v); }
    if (X.display) tl.forEach((r, i) => { for (const x of r.rs) { nT = Math.min(nT, rowV[i] + x.dv - x.ht); nB = Math.max(nB, rowV[i] + x.dv); } });
    // (TeX's box of the rows ("z") beyond their ink: struts, phantoms -- not on the page: taken as they
    // were, if the ink there is as it was; else not known)
    if (X.extent) {
      const zT = top + X.extent.top, zB = top + X.extent.bottom;
      if (zB > nB + 0.05 * pt) { if (Math.abs(oB - nB) > 0.05 * pt) { LEARN.why = 'TeX lines: display depth changes'; return null; } oB = nB = zB; }
      if (zT < nT - 0.05 * pt) { if (Math.abs(oT - nT) > 0.05 * pt) { LEARN.why = 'TeX lines: display height changes'; return null; } oT = nT = zT; }
    }
    // A change is absorbed where the glue between it and the line next to it is \baselineskip before
    // and after (TeX: depth above + height below <= \baselineskip; else \lineskip, and things move).
    // Above, with the line before at TeX's distance ("a"), its first row did not move. (0.5 pt of room:
    // ink is not quite a box)
    const hd = (L, k) => Math.max(0, ...L.cs.map(ch => { const e = tfmHD(pg.fonts[ch.f], ch.c); return e ? e[k] : Infinity; }));
    const bsOf = (L) => (geo.bsBy && geo.bsBy[L.size]) || geo.bs;
    const r0 = rowV[0], r1 = rowV[rowV.length - 1];
    if ((X.display || colRow) && Math.abs(oT - nT) > 0.05 * pt && !(X.display && aboveSame)) {
      const ok = prev && hd(prev, 1) + Math.max(r0 - oT, r0 - nT) <= bsOf(prev) - 0.5 * pt;
      if (!ok) { LEARN.why = 'TeX lines: display height changes'; return null; }
    }
    if ((X.display || colRow) && Math.abs(oB - nB) > 0.05 * pt) {
      let next = null;
      for (const L of lines) if (L.v > Math.max(oB, nB) && L.cs.some(c => inCol(c.h)) && (!next || L.v < next.v)) next = L;
      const ok = next && next.v - Math.max(oB, nB) < 3 * bsOf(next) && Math.max(oB - r1, nB - r1) + hd(next, 0) <= bsOf(next) - 0.5 * pt;
      if (!ok) { LEARN.why = 'TeX lines: display depth changes'; return null; }
    }
  }
  // (no line of text in there: the display's place on the page holds only its rows)
  // (or at a baseline of TeX's characters: a row holding a table -- one line of its paragraph, the table's
  // rows in it)
  // (a display's row as the page's line of characters: that line's baseline may be its first
  // character's -- a fraction's denominator --, the row's characters on it: one at a row's baseline,
  // most of them where TeX has characters)
  const lv = X.display && tcs.map(t => top + t.dv);
  const rowLine = (L) => L.cs.some(c => rowV.some(v => Math.abs(c.v - v) < 0.2 * pt)) &&
    2 * L.cs.filter(c => lv.some(v => Math.abs(c.v - v) < 0.2 * pt)).length >= L.cs.length;
  const atRow = (L) => rowV.some(v => Math.abs(L.v - v) < 0.2 * pt) || (inner && colRow && tcs.some(t => Math.abs(L.v - (top + t.dv)) < 0.2 * pt)) || (X.display && rowLine(L));
  if (!X.cellBox && lines.some(L => L !== prev && L.v > upper && L.v < lowest + room && L.justified && L.cs.some(c => inCol(c.h)) && !atRow(L))) { LEARN.why = 'TeX lines: display rows change'; return null; }
  // its old characters by the row nearest to each (TeX's rows: kept as they are where unchanged)
  const old = rowV.map(v => ({v, size: lines[0].size, cs: []}));
  for (const ch of olds) { let k = 0; for (let i = 1; i < rowV.length; i++) if (Math.abs(ch.v - rowV[i]) < Math.abs(ch.v - rowV[k])) k = i; old[k].cs.push(ch); }
  // (a paragraph's box placed as a cell -- a minipage, a \parbox, a p{} cell --: as high (its first row)
  // and deep (its last) as it was, by the ink of the old rows and TeX's. Else the box's height or depth
  // changes and what is around it moves: a [t] minipage's depth is the line it sits in's, the glue under
  // that line \lineskip (a deep box), the page's or the next line's place moved -- a descender added to its
  // last row. A strut covers it -- a p{} cell's, \@finalstrut: TeX's row's box (ht, dp, where the engine
  // sends them) beyond both inks --; not known, refused. TeX's row's box less than its ink: a \smash,
  // the box not the ink's, refused)
  if (X.cellBox) {
    const n = rowV.length - 1, inkO = (cs, v, k) => Math.max(0, ...cs.map(ch => { const e = pg.fonts[ch.f] && tfmHD(pg.fonts[ch.f], ch.c); return e ? (k ? e[1] + ch.v - v : e[0] - (ch.v - v)) : Infinity; }));
    const inkN = (r, k) => Math.max(0, ...r.cs.map(c => { const e = tfmHD(fdOf(c.f), c.c); return e ? (k ? e[1] + c.dv : e[0] - c.dv) : Infinity; }));
    const same = (o, nw, box) => Number.isFinite(o) && Number.isFinite(nw) && !(box !== undefined && box < nw - 0.05 * pt) && (Math.abs(o - nw) <= 0.05 * pt || (box !== undefined && box > nw + 0.05 * pt && o <= box + 0.05 * pt));
    if (!same(inkO(old[0].cs, rowV[0], 0), inkN(tl[0], 0), tl[0].ht) || !same(inkO(old[n].cs, rowV[n], 1), inkN(tl[n], 1), tl[n].dp)) {
      LEARN.why = 'TeX lines: a box\'s height or depth changes'; return null;
    }
  }
  // (a display's rows where they were: a row moved -- a taller one above it, \lineskip -- moves what
  // follows, which stays here)
  if (X.display && rowV.length > 1 && old.some((o, i) => !o.cs.some(ch => Math.abs(ch.v - rowV[i]) < 0.1 * pt))) { LEARN.why = 'TeX lines: display rows move'; return null; }
  const set = texLineSet(pg, tl, old, x00, fdOf);
  const PL = X.cellBox ? xa + pt : col.L, PR = X.cellBox ? xb - pt : col.R;
  // (the old rules: from TeX's highest rule or character to its lowest, a little room around)
  const rs = tl.flatMap((r, i) => r.rs.map(x => ({y0: rowV[i] + x.dv - x.ht, y1: rowV[i] + x.dv})));
  const ruleZone = {y0: Math.min(highest - room, ...rs.map(x => x.y0)) - pt, y1: Math.max(lowest + room, ...rs.map(x => x.y1)) + pt};
  const rules = X.cellBox || !(X.display || tl.some(l => l.rs.length)) ? null : tl.map(l => l.rs);
  // (TeX's rules as the page has them too -- paraPage takes the old ones in the zone away and draws
  // TeX's: each of TeX's where one of them is, and no other there --: nothing on the page changes. A
  // box the edit did not change, placed again where it was: wrong if what holds it moved -- another
  // box in its float grown wider, the float centered anew)
  const rulesSame = () => {
    if (!rules) return false;
    const gone = pg.ops.filter(op => op.t === 'r' && !op.m && op.v >= ruleZone.y0 && op.v - op.ht <= ruleZone.y1 && op.h >= PL - 6 * pt && op.h <= PR + 6 * pt);
    const come = tl.flatMap((r, i) => r.rs.map(x => ({h: x00 + x.h, v: rowV[i] + x.dv, w: x.w, ht: x.ht})));
    if (gone.length !== come.length) return false;
    const left = gone.slice();
    return come.every(c => { const k = left.findIndex(op => Math.abs(op.h - c.h) < 2 && Math.abs(op.v - c.v) < 2 && Math.abs(op.w - c.w) < 2 && Math.abs(op.ht - c.ht) < 2); return k >= 0 && left.splice(k, 1); });
  };
  if (set.every(sl => sl.same) && (tl.every(l => !l.rs.length) || rulesSame())) { LEARN.why = 'TeX lines: unchanged'; return null; }
  // (no rules of TeX's to draw -- a box without them, a cell --: the old box's would stay. A rule of the
  // page where it was -- in the zone; a cell's: from its left to its right there --, which the edit may
  // have taken away: refused)
  if (!rules) {
    const own = (op) => op.v >= ruleZone.y0 && op.v - op.ht <= ruleZone.y1 &&
      (X.cellBox ? op.h >= xa && op.h + op.w <= xb : op.h >= PL - 6 * pt && op.h <= PR + 6 * pt);
    if (pg.ops.some(op => op.t === 'r' && !op.m && own(op))) { LEARN.why = 'TeX lines: a rule where the box was'; return null; }
  }
  const P = {lines: old.map(o => Object.assign(o, {x0: PL, x1: PR})), l0: -1, l1: -1, open: false, L: PL, R: PR,
             indent: 0, bs: geo.bs, align: 'c'};
  const vOf = (li) => rowV[li];
  return paraPage(pg, P, set, {x00, pkey: Math.round(top), vOf, dv: 0, exact: true, fonts: extra, rules, ruleZone});
}

// The parameter set TeX broke paragraph P with: the first with which the model breaks its lines
// as TeX did, else the first with which it sets TeX's lines where TeX did (keep: TeX's breaks are
// kept). {i, keep, err, items, tex} or false. items/tex: P's items for the first set, if at hand.
function modelVerdict(pg, P, items, tex) {
  const sets = parSets(pg, P);
  const perSet = new Array(sets.length);
  for (let i = 0; i < sets.length; i++) {   // the model breaks the lines as TeX did
    usePage(pg, P, sets[i]);
    const r = perSet[i] = (i === 0 && items && tex) ? {items, tex} : paraItems(pg, P.lines, P.tokSet);
    const e = checkModel(P, r.items, r.tex, lineWidth(P), lineOrigin(P));
    if (e) return {i, keep: false, err: e, items: r.items, tex: r.tex};
  }
  for (let i = 0; i < sets.length; i++) {   // else: it sets TeX's lines as TeX did
    usePage(pg, P, sets[i]);
    const r = perSet[i] || paraItems(pg, P.lines, P.tokSet);
    const e = checkLines(P, r.items, r.tex, lineWidth(P), lineOrigin(P));
    if (e) return {i, keep: true, err: e, items: r.items, tex: r.tex};
  }
  return false;
}

// the verdict for paragraph P of page pg worked out ahead of a keystroke (in idle time) and kept
// with the page, as a predicted page keeps it for its paragraph (predictPage then skips the check)
function prepModel(pg, P, items, tex) {
  const pkey = Math.round(P.lines[0].v);
  if (pg.sameOld && pg.sameOld[pkey] !== undefined) return;
  const v = modelVerdict(pg, P, items, tex);
  pg.sameOld = Object.assign({}, pg.sameOld, {[pkey]: v ? {i: v.i, keep: v.keep, err: v.err} : false});
}

// a paragraph over columns or pages: wholeCheck's parts that do not depend on the edit worked out
// ahead (its other parts, kept on P; the model's check of all of it before the edit, kept by items),
// with the parameter set its verdict found. Only for set 0: at a keystroke predictPage makes the
// items of another set anew (other objects).
function prepWhole(pg, P, items, tex) {
  if (!(P.top || P.open) || !items || !tex) return;
  const v = pg.sameOld && pg.sameOld[Math.round(P.lines[0].v)];
  if (!v || v.i !== 0) return;
  usePage(pg, P, parSets(pg, P)[0]);
  wholeParts(pg, P, items, tex, lineWidth(P));
}

// Predict the page after an edit of paragraph text. at: {line (char line index), i0, i1 (the
// paragraph items the edit replaces), words (their new text, split at spaces), font}.
function predictPage(pg, P, items, tex, at) {
  // code (a listing, verbatim, typewriter text): spaces there are characters of fixed width, not
  // interword glue; a monospaced font has no interword stretch
  const efd = pg.fonts[at.f], et = efd && TFM[efd.base];
  if (efd && isMathFont(efd)) { LEARN.why = 'in a formula'; return null; }
  // a last line reaching the margin over a gap of more than two em: a fill in it (\hfill: a
  // proof's end mark), which the model does not see (it would take the gap for a fixed space)
  const LL = P.lines[P.lines.length - 1];
  if (P.align === 'j' && !P.open && LL.justified && LL.boxes.some((b, i) => i > 0 && b.gap > 2 * LL.size)) { LEARN.why = 'a fill on the last line'; return null; }
  if (!et || !(et.p[2] > 0)) { LEARN.why = 'code (fixed-width spaces)'; return null; }
  // the parameter set TeX broke this paragraph with: the first that reproduces its lines
  // (remembered for the paragraph on the predicted page)
  const pkey = Math.round(P.lines[0].v);
  const sets = parSets(pg, P);
  let k = pg.sameOld ? pg.sameOld[pkey] : undefined, keep = false, builtForK = false;
  if (k === undefined) {
    const v = modelVerdict(pg, P, items, tex);
    if (!v) { LEARN.why = 'model differs from TeX here'; return null; }
    k = v.i; keep = v.keep; items = v.items; tex = v.tex; P.lineErr = v.err; builtForK = true;
  } else if (typeof k === 'object') { keep = k.keep; P.lineErr = P.lineErr || k.err; k = k.i; }
  // a paragraph going on past the page: TeX breaks all of it, also the part this page does not
  // show, and may move words across the page break: not predicted
  // (a paragraph going on past the page: relayout predicts it only if all its breaks stay where
  // they were, moved by the edit: nothing then moves across the page break)
  if (k === false || k === true) {
    if (k === false) { LEARN.why = 'model differs from TeX here'; return null; }
    k = 0;
  }
  P.keep = keep;
  usePage(pg, P, sets[k] || sets[0]);
  if (!builtForK && (k !== 0 || !items) && !P.fromPlan) ({items, tex} = paraItems(pg, P.lines, P.tokSet));
  P.setIndex = k;
  const fd = pg.fonts[at.f]; if (!fd) return null;
  const base = Object.assign({}, fd, {e: 0, tfm: fd.base, xs: fd.extend ? fd.extend / 1000 : 1});
  const fid = fd.e ? fontVariant(pg.fonts, base, 0) : at.f;
  const nb = [];
  for (const w of at.words) {
    const cs = wordChars(fid, pg.fonts[fid], w); if (!cs) return null;
    if (!cs.length) continue;
    if (nb.length) nb.push(glueAfter(pg, nb[nb.length - 1]));
    nb.push(boxMetrics({t: 'box', cs, math: false, text: w}));
  }
  let i0 = at.i0, i1 = at.i1;
  const neu = items.slice(0, i0).concat(nb, items.slice(i1 + 1));
  // glue where the edit removed or added a word boundary
  const fix = [];
  for (let k = 0; k < neu.length; k++) {
    const it = neu[k];
    if (it.t === 'glue' && (k === 0 || neu[k - 1].t === 'glue')) continue;   // doubled or leading glue
    fix.push(it);
  }
  return relayout(pg, P, fix, items, tex, {i0, i1});
}

if (typeof module !== 'undefined') module.exports = {srcAt, srcBases, texParaPage, paraPage, modelVerdict, prepModel, prepWhole, wholeCheck, checkLines, keptBreaks, parSets, lineWidth, lineOrigin, VF, checkModel, charBreaks, breakAt, lineMaterial, lineBadness, sums, setLimits, usePage, paraAround, predictPage, wordChars, relayout, scoreBreaks, parseDL, charLines, geometry, learnPage, paraItems, breakParagraph, knuthPlass, setLines, hyphenate, withHyphens, TFM, LEARN, LB, setHyph: (h) => { HYPH = h; }};
