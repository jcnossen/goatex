// GOATeX: the document drawn in the browser from pdfTeX's display lists, and edited
// in place like a word processor.
//
// Every page is a display list (jit/gtxdl.c): glyphs (font, code, position in sp), rules,
// literals (colors) and images. Pages are content-addressed (hash), so after an edit only the
// pages whose hash changed are fetched (they come inline with the edit reply) and redrawn.
// Glyphs are drawn from the fonts' own outlines (/api/doc/font: Type 1 outlines as SVG paths,
// cached as Path2D). The same data gives exact word and character positions for the caret,
// the selection and the instant echo of typing (drawn in the real font at the caret, the rest
// of the line shifted, until the typeset page arrives).
//
// Editing: a hidden textarea follows the caret and takes the keyboard (IME, dead keys) and the
// clipboard. Every change goes into the source through the CodeMirror editor (undo, saving,
// live preview). Selection: drag, Shift+click, Shift+arrows, double-click (word), Ctrl+A.
// Copy/cut/paste work on the LaTeX source of the selection. Right-click: the editor's menu (contextMenu).
// Uses globals from index.html: S, api, esc, go, withFile, mode, GTX.

const PV = {tokLog: [], tokVer: 0, pages: 0, hashes: [], drawn: [], obs: null, caret: null, anchor: null, cd: null, pred: {}, predN: 0,
            echo: null, dragging: false, size: [612 * 65781, 792 * 65781]};
const DL = {};      // hash -> parsed page (or a Promise of it)
const RAW = {};     // hash -> display list text, parsed when the page is needed
const FONTS = {};   // "pfb|enc" -> {m, g: {code: [adv, path, text]}, p2: {}} (or a Promise)
const IMGS = {};    // url -> HTMLImageElement

// ---------- text normalization and source tokens ----------
// (a Latin letter without its accents, a dotless i or j the i or j: the page's \"u is a u under a
// separate accent glyph (OT1, wordsOf), T1's a ü; one letter for one, so a word's letters stay its
// glyphs)
const normW = (w) => w.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  .replace(/[À-ɏḀ-ỿ]/g, (c) => c.normalize('NFD')[0]).replace(/[ıȷ]/g, (c) => (c === 'ı' ? 'i' : 'j'));
// an accent's own glyph (set over or under a letter by \accent)
const ACC_GLYPH = /^[¨´¸¯ˆˇ˘˙˚˛˜˝ˋ`^~]$/;
// a source token's letters and offsets: offset (in the text) of its letter c, and back. (A token
// with a letter that is a command, \o{}stergaard, has its letters' offsets in m: no caret inside
// the command.)
const tokLen = (t) => (t.m ? t.m.length - 1 : t.e - t.s);
const tokAt = (t, c) => t.s + (t.m ? t.m[Math.max(0, Math.min(c, t.m.length - 1))] : Math.max(0, Math.min(c, t.e - t.s)));
function tokC(t, offset) {
  const d = offset - t.s;
  if (!t.m) return Math.max(0, Math.min(d, t.e - t.s));
  let c = 0; while (c + 1 < t.m.length && t.m[c + 1] <= d) c++;
  return c;
}
const isWordCh = (ch) => /[\p{L}\p{N}]/u.test(ch);

// arguments that never appear as text on the page (keys, labels, file names, environments)
// (the argument may hold braces, two deep: \hypersetup{pdftitle={...},...})
const HIDDEN_CMDS = 'cite[a-zA-Z]*|[cC]ref|[a-z]*ref|label|url|includegraphics|input|include|begin|end|usepackage|documentclass|bibliography|bibliographystyle|hypersetup|pdfinfo|graphicspath|newcommand|renewcommand|def|setlength|color|textcolor';
const HIDDEN_ARGS = new RegExp(String.raw`\\(?:author|affil)\*?\[[^\]]*\]|\\(?:` + HIDDEN_CMDS + String.raw`)\*?(?:\[[^\]]*\])*(?:\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\})?`, 'g');
// the same arguments, when they go on over lines (\hypersetup{ on a line of its own): their
// opening brace (lineTokens hides them on one line only)
const HIDDEN_OPEN = new RegExp(String.raw`\\(?:` + HIDDEN_CMDS + String.raw`)\*?(?:\[[^\]\n]*\])*\{`, 'g');

// tokens toks[a..b) inside such an argument over several lines (text[from, to) holding the
// commands looked at): marked hidden
function hideSpans(text, toks, a, b, from, to) {
  if (a >= b) return;
  HIDDEN_OPEN.lastIndex = from;
  let m, i = a;
  while ((m = HIDDEN_OPEN.exec(text)) && m.index < to) {
    if (inComment(text, m.index)) continue;
    // the argument's end: its braces balanced (\x escapes, % comments to the line end)
    let p = m.index + m[0].length, d = 1, nl = false;
    const lim = Math.min(text.length, p + 8000);
    for (; p < lim && d > 0; p++) {
      const c = text.charCodeAt(p);
      if (c === 92) p++;
      else if (c === 37) { while (p < lim && text.charCodeAt(p) !== 10) p++; nl = true; }
      else if (c === 10) nl = true;
      else if (c === 123) d++;
      else if (c === 125) d--;
    }
    if (d > 0 || !nl) continue;   // (unbalanced; or on one line: lineTokens' own)
    const s0 = m.index, e0 = p;
    while (i < b && toks[i].s < s0) i++;
    for (let k = i; k < b && toks[k].s < e0; k++) toks[k].hid = true;
  }
}
// is offset o after a % (not \%) on its line
function inComment(text, o) {
  const ls = text.lastIndexOf('\n', o - 1) + 1;
  for (let i = text.indexOf('%', ls); i >= 0 && i < o; i = text.indexOf('%', i + 1)) {
    let bs = 0; for (let k = i - 1; k >= ls && text[k] === '\\'; k--) bs++;
    if (bs % 2 === 0) return true;
  }
  return false;
}
// every token's hidden mark again (its line's own, then the arguments over lines): after an edit
// that may open or close such an argument elsewhere (a brace typed, an opener's name fixed)
// ([x0, x1): the text an edit may have changed that in -- an argument is looked at up to 8000 on
// from its opener, so only the tokens within 8000 of the edit, by openers within 16000 before)
function rehide(text, toks, x0 = 0, x1 = text.length) {
  const r0 = Math.max(0, x0 - 8000), r1 = x1 + 8000;
  let a = 0, hi = toks.length;
  while (a < hi) { const m = (a + hi) >> 1; if (toks[m].s < r0) a = m + 1; else hi = m; }
  let b = a; while (b < toks.length && toks[b].s < r1) b++;
  for (let k = a; k < b; k++) toks[k].hid = toks[k].lh;
  hideSpans(text, toks, a, b, Math.max(0, r0 - 8000), r1);
}
const countOpen = (s) => { HIDDEN_OPEN.lastIndex = 0; let n = 0; while (HIDDEN_OPEN.exec(s)) n++; return n; };

// the editor's text, made once per document version (the document is immutable; its toString
// costs 2-13 ms on a 100 kB document, and a keystroke asked for it many times). One string per
// version also makes the comparisons with PV.tokText and a view's text identity checks.
const DOCMEMO = {doc: null, text: ''};
function docText() {
  const d = S.view.state.doc;
  if (DOCMEMO.doc !== d) {
    // (while a keystroke's edit is dispatched, edit() knows the new text: S.editHint)
    const h = S.editHint;
    DOCMEMO.text = h && h.file === S.file && h.text.length === d.length &&
      d.sliceString(h.from, h.from + h.insert.length) === h.insert ? h.text : d.toString();
    DOCMEMO.doc = d;
  }
  return DOCMEMO.text;
}

// the words of the source (runs of letters/digits outside comments and command names), the
// same unit as a word on the page: {n: normalized, s, e: offsets, hid: never shown}
function srcTokens() {
  const text = docText();
  if (PV.tokText === text) return PV.toks;
  const toks = [];
  let pos = 0;
  for (const line of text.split('\n')) { lineTokens(line, pos, toks); pos += line.length + 1; }
  hideSpans(text, toks, 0, toks.length, 0, text.length);
  PV.tokText = text; PV.toks = toks;
  PV.tokSet = new Set(toks.map(t => t.n));
  PV.chg = null;
  PV.tokVer = (PV.tokVer || 0) + 1; PV.tokLog = [];   // no way to move older alignments along
  return toks;
}

// after replacing [from, to) of the tokenized text by ins: tokenize only the lines it touched,
// shift the tokens after them (and the words marked as changed since the last commit)
function tokensEdit(old, from, to, ins, preText) {
  if (PV.tokText !== old || !PV.toks) return;
  const text = preText !== undefined ? preText : old.slice(0, from) + ins + old.slice(to), delta = ins.length - (to - from);
  const ls = old.lastIndexOf('\n', from - 1) + 1;
  let le = old.indexOf('\n', to); if (le < 0) le = old.length;
  const toks = PV.toks;
  // binary search for first token with s >= ls
  let lo = 0, hi = toks.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (toks[m].s < ls) lo = m + 1; else hi = m; }
  const a = lo;
  let b = a; while (b < toks.length && toks[b].s <= le) b++;
  const mid = [];
  let pos = ls;
  for (const line of text.slice(ls, le + delta).split('\n')) { lineTokens(line, pos, mid); pos += line.length + 1; }
  // (inside an argument over lines that starts before the edit: looked for up to 8000 back)
  hideSpans(text, mid, 0, mid.length, Math.max(0, ls - 8000), le + delta + 1);
  // an edit that may open or close such an argument (a brace, a %, a backslash typed or deleted;
  // an opener's name made or unmade): the marks of all tokens again, after the splice below
  const reh = /[{}%\\]/.test(ins) || /[{}%\\]/.test(old.slice(from, to)) ||
    countOpen(old.slice(ls, le)) !== countOpen(text.slice(ls, le + delta));
  const dt = mid.length - (b - a);
  if (delta) for (let i = b; i < toks.length; i++) { toks[i].s += delta; toks[i].e += delta; }
  if (dt === 0) {
    for (let i = 0; i < mid.length; i++) toks[a + i] = mid[i];
  } else {
    toks.splice(a, b - a, ...mid);
  }
  if (reh) rehide(text, toks, ls, le + delta);
  PV.tokText = text;
  PV.tokVer = (PV.tokVer || 0) + 1;
  PV.tokLog = (PV.tokLog || []).concat([{ver: PV.tokVer, a, b, dt}]).slice(-200);
  for (const t of mid) PV.tokSet.add(t.n);
  // the change marks follow (recomputed exactly once typing pauses)
  if (PV.chg && PV.chg.for === old) {
    const map = new Map();
    for (const [i, h] of PV.chg.map) if (i < a) map.set(i, h); else if (i >= b) map.set(i + dt, h);
    for (let i = a; i < a + mid.length; i++) if (mid[i - a].s <= from + ins.length && mid[i - a].e >= from) map.set(i, -1);
    PV.chg = {for: text, hv: PV.chg.hv, map, hs: PV.chg.hs, later: PV.chg.later, rough: true};   // (hs: the hunks its values index)
  } else PV.chg = null;
  if (PV.chg) PV.chg.stale = true;   // recomputed exactly when typing pauses
  scheduleChanges();
}

// a letter that is a command: \o \ss \ae \aa \l \i (with its {}, or the space TeX drops before a
// letter); an accent on a letter: \"u \'{e} \v{C} \"\i (the letter itself, as the page has it: see
// wordsOf, normW)
const LC_LETTER = String.raw`\\(ss|ae|AE|oe|OE|aa|AA|o|O|l|L|i|j)(?![A-Za-z@])(?:\{\}|[ \t](?=\p{L}))?`;
// (not \= \. -- tabbing's, a code listing's --, nor \t: no part of a word; \r \k \d \b only with
// braces; a double accent, \'{\^e}, braced)
const LC_ACCENT = String.raw`\\(?:['"^${'`'}~]|[uvHc](?=[{ \t])|[rkdb](?=\{))[ \t]*(?:\{[ \t]*(?:\\['"^${'`'}~][ \t]*)?(?:([A-Za-z])|\\([ij])(?:\{\})?)[ \t]*\}|([A-Za-z])|\\([ij])(?![A-Za-z@])(?:\{\}|[ \t](?=\p{L}))?)`;
const LETTER_CMD = new RegExp(`${LC_LETTER}|${LC_ACCENT}`, 'uy');
const LETTER_OF = {ss: 'ß', ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', aa: 'å', AA: 'Å', o: 'ø', O: 'Ø', l: 'ł', L: 'Ł', i: 'ı', j: 'ȷ'};
const LETTER_IN = (lc) => (lc[1] ? LETTER_OF[lc[1]] : lc[2] || lc[4] || ((lc[3] || lc[5]) === 'i' ? 'ı' : 'ȷ'));
const WORD_RE = new RegExp(String.raw`((?:[\p{L}\p{N}]|${LC_LETTER.replace('(ss|', '(?:ss|')}|${LC_ACCENT.replace(/\((?!\?)/g, '(?:')})+)|\\[A-Za-z@]+\*?|\\[^A-Za-z@]`, 'gu');   // (a control symbol, \\ too: no word's start)
// A TeX letter can occupy several source characters and consume a following
// delimiter. The token map used for placement also defines its deletion span.
function encodedLetter(text, offset, dir) {
  const tokens=srcTokens(), ch=dir<0 ? offset-1 : offset;
  const t=tokens[tokIndexAt(tokens,ch+1)];
  if (!t?.m || t.hid || ch<t.s || ch>=t.e) return null;
  const i=tokC(t,ch), a=tokAt(t,i), b=tokAt(t,i+1);
  if (text[a]!=='\\' || b-a<2 || (dir<0 ? b : a)!==offset ||
      rangeAtOffset(formulaIndex(text).literals,a) || inMath(text,a)) return null;
  return {a,b};
}
function lineTokens(line, pos, toks) {
  {
    let cut = line.length;
    for (let i = line.indexOf('%'); i >= 0; i = line.indexOf('%', i + 1)) {
      let bs = 0; for (let k = i - 1; k >= 0 && line[k] === '\\'; k--) bs++;
      if (bs % 2 === 0) { cut = i; break; }
    }
    const part = line.slice(0, cut), hidden = [];
    for (const m of part.matchAll(HIDDEN_ARGS)) hidden.push([m.index, m.index + m[0].length]);
    // (a word: letters, and the commands that are letters, \o \ss \ae \aa \l \i, with their {} or
    // space; other commands are no part of it)
    const re = WORD_RE;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(part))) {
      if (!m[1]) continue;
      const hid = hidden.some(([a, b]) => m.index >= a && m.index < b);
      const t = {n: '', s: pos + m.index, e: pos + m.index + m[1].length, hid, lh: hid};
      if (m[1].indexOf('\\') < 0) t.n = normW(m[1]);
      else {
        // (each letter command one letter: the offsets of the word's letters, then its end)
        let w = '', j = 0;
        const map = [];
        while (j < m[1].length) {
          LETTER_CMD.lastIndex = j;
          const lc = m[1][j] === '\\' ? LETTER_CMD.exec(m[1]) : null;
          if (lc) { map.push(j); w += LETTER_IN(lc); j += lc[0].length; } else { map.push(j); w += m[1][j]; j++; }
        }
        map.push(m[1].length);
        t.n = normW(w); t.m = map;
      }
      toks.push(t);
    }
  }
}

// ---------- display lists (parseDL: texlayout.js) ----------
async function getFont(fd) {
  const k = fd.key;
  if (!FONTS[k]) {
    FONTS[k] = (async () => {
      let j = {m: 0.001, g: {}}, missing = false;
      if (fd.pfb !== '-') {
        try {
          const r = await fetch('/api/doc/font?' + new URLSearchParams({pfb: fd.pfb, enc: fd.enc}));
          if (r.ok) j = await r.json(); else missing = true;
        } catch (e) { missing = true; }   // (the server unreachable and the font not kept)
      }
      j.p2 = {};
      j.bb = {};
      FONTS[k] = missing ? undefined : j;   // (missing: asked again next time)
      return j;
    })();
  }
  return FONTS[k];
}

// TeX font metrics, for laying out predicted text (texlayout.js)
const TFMQ = {};
function getTfm(name) {
  if (TFM[name] || TFMQ[name]) return TFMQ[name];
  // (v: the JSON's version -- 3: with heights and depths --; the service worker keeps each URL forever)
  return TFMQ[name] = fetch('/api/doc/tfm?' + new URLSearchParams({name, v: 3}))
    .then(r => r.ok ? r.json() : null).then(j => { if (j) TFM[name] = j; }).catch(() => {});
}
// a virtual font's glyph map (which real glyphs make each character)
const VFQ = {};
function getVf(name) {
  if (VF[name] !== undefined || VFQ[name]) return VFQ[name];
  return VFQ[name] = fetch('/api/doc/vf?' + new URLSearchParams({name}))
    .then(r => r.ok ? r.json() : null).then(j => { VF[name] = j; }).catch(() => { VF[name] = null; });
}

// the parsed page with this hash, its fonts loaded (text: the display list, if at hand)
async function getPage(h, text) {
  if (!h) return null;
  if (DL[h] && !(DL[h] instanceof Promise)) return DL[h];
  if (!DL[h]) {
    DL[h] = (async () => {
      let t = text !== undefined ? text : RAW[h];
      delete RAW[h];
      if (t === undefined) {
        let r = null;
        try { r = await fetch('/api/doc/dl?' + new URLSearchParams({repo: S.repo, h})); } catch (e) { r = null; }
        if (!r || !r.ok) { delete DL[h]; return null; }
        t = await r.text();
      }
      const pg = parseDL(t, PV.size);
      await Promise.all(Object.values(pg.fonts).map(async fd => { fd.font = await getFont(fd); })
        .concat(tfmNames(pg).map(getTfm))
        .concat([...new Set(Object.values(pg.fonts).filter(fd => fd.pfb === '-').map(fd => fd.base))].map(getVf)));
      try { learnPage(pg); } catch (e) { console.warn('learnPage', e); }
      DL[h] = pg;
      return pg;
    })();
  }
  return DL[h];
}
function pageNow(h) { const pg = DL[h]; return pg && !(pg instanceof Promise) ? pg : null; }

function glyph(fd, c) { return fd.font && fd.font.g[c]; }
function path2d(fd, c) {
  const p2 = fd.font.p2;
  if (p2[c] === undefined) { const g = fd.font.g[c]; p2[c] = g ? new Path2D(g[1]) : null; }
  return p2[c];
}

// ---------- glyph bitmap sprite atlas ----------
// Rasterizing thousands of Type 1 Path2D cubic Beziers on every keystroke/redraw dominates drawPage.
// Each (font, size, expansion, slant, color, subpixel phase, glyph) is rasterized once onto a
// shelf-packed canvas atlas and blitted 1:1 with ctx.drawImage.
const SVG_TOK_RE = /[MmLlHhVvCcSsQqTtZzAa]|-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g;
const EMPTY_BB = [];
function svgPathBounds(d) {
  if (!d) return EMPTY_BB;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let cx = 0, cy = 0, sx = 0, sy = 0, px = 0, py = 0, cmd = '', prev = '';
  const add = (x, y) => { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; };
  const toks = d.match(SVG_TOK_RE);
  if (!toks) return EMPTY_BB;
  let i = 0;
  const num = () => +toks[i++];
  while (i < toks.length) {
    const t = toks[i];
    if ((t >= 'A' && t <= 'Z') || (t >= 'a' && t <= 'z')) { cmd = t; i++; }
    if (cmd === 'Z' || cmd === 'z') { cx = sx; cy = sy; prev = cmd; continue; }
    if (cmd === 'A' || cmd === 'a') return null;   // arcs: fall back to vector Path2D
    if (cmd === 'M') { cx = sx = num(); cy = sy = num(); add(cx, cy); prev = cmd; cmd = 'L'; }
    else if (cmd === 'm') { cx += num(); cy += num(); sx = cx; sy = cy; add(cx, cy); prev = cmd; cmd = 'l'; }
    else if (cmd === 'L') { cx = num(); cy = num(); add(cx, cy); prev = cmd; }
    else if (cmd === 'l') { cx += num(); cy += num(); add(cx, cy); prev = cmd; }
    else if (cmd === 'H') { cx = num(); add(cx, cy); prev = cmd; }
    else if (cmd === 'h') { cx += num(); add(cx, cy); prev = cmd; }
    else if (cmd === 'V') { cy = num(); add(cx, cy); prev = cmd; }
    else if (cmd === 'v') { cy += num(); add(cx, cy); prev = cmd; }
    else if (cmd === 'C') { add(num(), num()); px = num(); py = num(); add(px, py); cx = num(); cy = num(); add(cx, cy); prev = cmd; }
    else if (cmd === 'c') { add(cx + num(), cy + num()); px = cx + num(); py = cy + num(); add(px, py); cx += num(); cy += num(); add(cx, cy); prev = cmd; }
    else if (cmd === 'S') {
      if (prev === 'C' || prev === 'c' || prev === 'S' || prev === 's') add(2 * cx - px, 2 * cy - py);
      px = num(); py = num(); add(px, py); cx = num(); cy = num(); add(cx, cy); prev = cmd;
    } else if (cmd === 's') {
      if (prev === 'C' || prev === 'c' || prev === 'S' || prev === 's') add(2 * cx - px, 2 * cy - py);
      px = cx + num(); py = cy + num(); add(px, py); cx += num(); cy += num(); add(cx, cy); prev = cmd;
    } else if (cmd === 'Q') { px = num(); py = num(); add(px, py); cx = num(); cy = num(); add(cx, cy); prev = cmd; }
    else if (cmd === 'q') { px = cx + num(); py = cy + num(); add(px, py); cx += num(); cy += num(); add(cx, cy); prev = cmd; }
    else if (cmd === 'T') {
      if (prev === 'Q' || prev === 'q' || prev === 'T' || prev === 't') { px = 2 * cx - px; py = 2 * cy - py; } else { px = cx; py = cy; }
      add(px, py); cx = num(); cy = num(); add(cx, cy); prev = cmd;
    } else if (cmd === 't') {
      if (prev === 'Q' || prev === 'q' || prev === 'T' || prev === 't') { px = 2 * cx - px; py = 2 * cy - py; } else { px = cx; py = cy; }
      add(px, py); cx += num(); cy += num(); add(cx, cy); prev = cmd;
    } else return null;
  }
  return minX <= maxX ? [minX, minY, maxX, maxY] : EMPTY_BB;
}
function glyphBounds(fd, c) {
  const bb = fd.font.bb || (fd.font.bb = {});
  let b = bb[c];
  if (b === undefined) { const g = fd.font.g[c]; b = bb[c] = g ? svgPathBounds(g[1]) : EMPTY_BB; }
  return b;
}

const ATLAS_SZ = 1024, ATLAS_MAX = 8;
const GLYPH_ATLAS = {pages: [], buckets: new Map(), cur: null, x: 0, y: 0, rowH: 0, gen: 0};
function atlasReset() {
  GLYPH_ATLAS.pages.length = 0; GLYPH_ATLAS.buckets.clear();
  GLYPH_ATLAS.cur = null; GLYPH_ATLAS.x = 0; GLYPH_ATLAS.y = 0; GLYPH_ATLAS.rowH = 0;
  GLYPH_ATLAS.gen++;
}
function atlasNewPage() {
  if (GLYPH_ATLAS.pages.length >= ATLAS_MAX) atlasReset();
  const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(ATLAS_SZ, ATLAS_SZ) : document.createElement('canvas');
  cv.width = ATLAS_SZ; cv.height = ATLAS_SZ;
  const ctx = cv.getContext('2d');
  const pg = {cv, ctx};
  GLYPH_ATLAS.pages.push(pg);
  GLYPH_ATLAS.cur = pg; GLYPH_ATLAS.x = 0; GLYPH_ATLAS.y = 0; GLYPH_ATLAS.rowH = 0;
  return pg;
}
function atlasBucket(fd, sk, col, subN) {
  const key = `${fd.key}|${Math.round(sk * 10000)}|${Math.round(fd.xs * 10000)}|${Math.round(fd.slant * 10000)}|${col}|${subN}`;
  let b = GLYPH_ATLAS.buckets.get(key);
  if (!b) { b = new Array(512); GLYPH_ATLAS.buckets.set(key, b); }
  return b;
}
function glyphSprite(bucket, fd, c, sk, col, phase, subN) {
  const idx = subN === 2 ? ((c << 1) | phase) : c;
  let sp = bucket[idx];
  if (sp !== undefined) return sp;
  const b = glyphBounds(fd, c);
  if (b === EMPTY_BB) { bucket[idx] = false; return false; }   // empty glyph (space)
  if (!b) return null;   // unknown bounds: vector fallback
  const skx = sk * fd.xs, sks = sk * fd.slant, fx = phase / subN;
  const cs1 = sks * b[1], cs2 = sks * b[3];
  const ox = Math.floor(skx * b[0] + (cs1 < cs2 ? cs1 : cs2) + fx) - 1;
  const rx1 = Math.ceil(skx * b[2] + (cs1 > cs2 ? cs1 : cs2) + fx) + 1;
  const oy = Math.floor(-sk * b[3]) - 1;
  const ry1 = Math.ceil(-sk * b[1]) + 1;
  const sw = rx1 - ox, sh = ry1 - oy;
  if (sw <= 0 || sh <= 0) { bucket[idx] = false; return false; }
  if (sw > 256 || sh > 256) return null;   // giant glyph: vector fallback
  const path = path2d(fd, c);
  if (!path) { bucket[idx] = false; return false; }
  const gen = GLYPH_ATLAS.gen;
  let ap = GLYPH_ATLAS.cur || atlasNewPage();
  if (GLYPH_ATLAS.x + sw > ATLAS_SZ) { GLYPH_ATLAS.x = 0; GLYPH_ATLAS.y += GLYPH_ATLAS.rowH; GLYPH_ATLAS.rowH = 0; }
  if (GLYPH_ATLAS.y + sh > ATLAS_SZ) ap = atlasNewPage();
  if (GLYPH_ATLAS.gen !== gen) bucket = atlasBucket(fd, sk, col, subN);
  const sx = GLYPH_ATLAS.x, sy = GLYPH_ATLAS.y;
  GLYPH_ATLAS.x += sw + 1; if (sh + 1 > GLYPH_ATLAS.rowH) GLYPH_ATLAS.rowH = sh + 1;
  const actx = ap.ctx;
  actx.setTransform(skx, 0, sks, -sk, sx - ox + fx, sy - oy);
  actx.fillStyle = col;
  actx.fill(path);
  sp = {cv: ap.cv, sx, sy, sw, sh, ox, oy};
  bucket[idx] = sp;
  return sp;
}

// per font and code: the glyph's text, its characters (NFKC), which are word characters, advance
function glyphInfo(fd, c) {
  const cache = fd._gi || (fd._gi = {});
  let gi = cache[c];
  if (gi === undefined) {
    const g = glyph(fd, c), text = g ? g[2] : '';
    const chars = [...text.normalize('NFKC')];
    // l, r: the ink's left and right (from the glyph's origin; r < l: no ink)
    const bb = g && glyphBounds(fd, c), unit = fd?.font ? fd.font.m * fd.size : 0, k = unit * (fd?.xs || 1);
    const ink = bb && bb.length && Number.isFinite(bb[0]);
    gi = cache[c] = {text, chars, word: chars.map(isWordCh), space: /\s/.test(text), a: fd ? adv(fd, c) : 0,
      l: ink ? bb[0] * k + Math.min(bb[1] * fd.slant, bb[3] * fd.slant) * unit : 0,
      r: ink ? bb[2] * k + Math.max(bb[1] * fd.slant, bb[3] * fd.slant) * unit : -1,
      top: ink ? -bb[3] * unit : 0, bottom: ink ? -bb[1] * unit : 0};
  }
  return gi;
}
function adv(fd, c) { const g = glyph(fd, c); return g ? g[0] * fd.font.m * fd.size * fd.xs : 0; }

// ---------- words of a page (positions in sp) ----------
// A word is a run of letters/digits, exactly as in srcTokens (punctuation separates words on
// both sides, so "focu;;p[pkop" is three words on the page and in the source).
// word: {t: text, n: normalized, x0, x1, y0, y1, v (baseline), f (font), nx: x of every
//        character boundary (n.length + 1 entries), eol (last on its line), trail (the
//        character right after it, e.g. "-"), hy (hyphenated at the line end: joined with the
//        next word), n1 (characters before the hyphen), cont (the second half), m (transformed)}
function imageBounds(op) {
  const [a,b,c,d,tx,ty]=op.m||[1,0,0,1,0,0], xs=[],ys=[];
  for (const x of [op.h,op.h+op.w]) for (const y of [op.v-op.ht,op.v]) {
    xs.push(a*x+c*y+tx); ys.push(b*x+d*y+ty);
  }
  return {x0:Math.min(...xs),x1:Math.max(...xs),y0:Math.min(...ys),y1:Math.max(...ys)};
}
function pageWords(pg) {
  if (pg.words) return pg.words;   // a page's words do not change (only how they align does)
  if (S.view) srcTokens();
  if (pg.wbase) {   // a predicted page: its base's words, the paragraph's own words new
    const ws = derivedWords(pg);
    pg.wbase = null;
    return pg.words = ws;
  }
  pg.words = wordsOf(pg, (glyphAt) => {
    // the glyphs in reading order: by the page's characters, else as listed
    if (pg.chars && pg.chars.length) { for (const ch of pg.chars) for (let k = ch.o0; k < ch.o1; k++) glyphAt(pg.ops[k]); }
    else for (const op of pg.ops) glyphAt(op);
  });
  // A page consisting entirely of graphics still has selectable lines, even
  // with page numbers disabled and therefore no glyph records from TeX.
  if (!pg.words.length) for (const op of pg.ops) {
    if (op.t!=='i') continue;
    const r=imageBounds(op);
    pg.words.push({...r,t:'',n:'',v:r.y1,lv:r.y1,line:pg.words.length,eol:true,nx:[r.x0],ops:[]});
  }
  return pg.words;
}

// the words of a predicted page: those of the page it was predicted from, but the paragraph's
// (rebuilt from its new glyphs), and what follows it in its column moved by its change in lines
function derivedWords(pg) {
  const b = pg.wbase, pt = 65536;
  const bw = pageWords(b.base);
  const inCol = (w) => w.x0 >= b.L - 6 * pt && w.x1 <= b.R + 6 * pt;
  const inPara = (w) => inCol(w) && w.lv >= b.y0 - pt && w.lv <= b.y1 + pt;
  const pw = wordsOf(pg, (glyphAt) => { for (const ch of b.chars) for (let k = ch.o0; k < ch.o1; k++) glyphAt(pg.ops[k]); });
  if (!b.dv) {   // the same lines: the base's words, the paragraph's (one run of them) replaced
    let i0 = -1, i1 = -1;
    bw.forEach((w, k) => { if (inPara(w)) { if (i0 < 0) i0 = k; i1 = k; } });
    if (i0 >= 0) {
      let ok = true;
      for (let k = i0; k <= i1; k++) if (!inPara(bw[k])) { ok = false; break; }
      if (ok) {
        const base = bw[i0].line;
        for (const w of pw) w.line += base;   // its lines are the paragraph's lines
        pg.alignSeed = {base: b.base, i0, n: pw.length, skip: i1 - i0 + 1};   // and its alignment, mostly
        return bw.slice(0, i0).concat(pw, bw.slice(i1 + 1));
      }
    }
  }
  const out = [];
  let placed = false;
  for (const w of bw) {
    if (inPara(w)) { if (!placed) { out.push(...pw); placed = true; } continue; }
    if (b.dv && inCol(w) && w.lv > b.y1 + pt && w.lv <= b.bottom + pt) {
      if (w.lv + b.dv > b.bottom + pt) continue;   // pushed off the page
      const mv = (gs) => gs && gs.map(g => Object.assign({}, g, {v: g.v + b.dv, y0: g.y0 + b.dv, y1: g.y1 + b.dv}));
      out.push(Object.assign({}, w, {v: w.v + b.dv, lv: w.lv + b.dv, y0: w.y0 + b.dv, y1: w.y1 + b.dv, after: mv(w.after), lead: mv(w.lead)}));
    } else out.push(w);
  }
  if (!placed) out.push(...pw);
  // lines numbered again, in order; the last word of each ends its line
  let line = -1, lv = null;
  const mine = new Set(pw);
  for (let k = 0; k < out.length; k++) {
    const w = out[k] = mine.has(out[k]) ? out[k] : Object.assign({}, out[k]);
    if (lv === null || Math.abs(w.lv - lv) > 0.5 * pt) { line++; lv = w.lv; }
    w.line = line;
  }
  for (let k = 0; k < out.length; k++) out[k].eol = k === out.length - 1 || out[k + 1].line !== out[k].line;
  return out;
}

// the words of the glyphs feed(glyphAt) goes through, in reading order
function wordsOf(pg, feed) {
  const ws = [], lines = [];
  let cur = null, line = null, lastH = 0, lastV = 0, lastA = 0, any = false, lead = [];
  const flush = () => {
    if (!cur) return;
    // (the end: past the last letter's ink too -- an f's hook)
    if (cur.ink !== null && cur.ink > cur.x1) cur.nx[cur.nx.length - 1] = cur.ink;
    delete cur.ink;
    cur.line = lines.length - 1; ws.push(cur); cur = null;
  };
  // an accent glyph (OT1's \"u: ¨ set over the u, before it): held; the letter under its middle goes
  // on the word (the accent no part of it, as the source's \"u or ü is its letter); else as it was.
  // (An accent set after its letter, \c{S} \d{a}: over the word's last letter, dropped; a second
  // accent over the first, \'{\^e}: held with it.)
  const finishLine = () => {
    flush();
    if (lead.length) {
      // A line made entirely of symbols still has a baseline and source-backed caret stops.
      const first = lead[0], last = lead[lead.length - 1];
      ws.push({t: '', x0: first.x0, x1: last.x1, y0: first.y0, y1: first.y1,
        line: lines.length - 1, v: first.v, nx: [first.x0], ops: [], lead, f: first.op.f, m: !!first.op.m});
      lead = [];
    }
    if (ws.length) ws[ws.length - 1].eol = true;
  };
  let pend = null;
  const glyphAt = (op) => {
    if (op.t !== 'g') return;
    const fd = pg.fonts[op.f], gi = fd && glyphInfo(fd, op.c);
    // (\d{a}'s dot: a period set under the letter before it, its middle within that letter)
    if (gi && gi.text === '.' && cur && !pend && Math.abs(op.Y - lastV) < (fd ? fd.size : 655360) * op.sc) {
      const mid = op.X + gi.a * op.sc / 2;
      if (mid > lastH && mid < lastH + lastA) return;
    }
    if (gi && ACC_GLYPH.test(gi.text)) {
      const x0 = op.X, x1 = op.X + gi.a * op.sc, mid = (x0 + x1) / 2;
      if (pend && mid > pend.x0 && mid < pend.x1) return;
      if (pend) glyphIn(pend.op);
      pend = null;
      if (cur && Math.abs(op.Y - lastV) < (fd ? fd.size : 655360) * op.sc && mid > lastH && mid < lastH + lastA) return;
      pend = {op, x0, x1, mid};
      return;
    }
    if (pend) {
      const x1 = op.X + (gi ? gi.a : 0) * op.sc;
      if (!(gi && gi.word[0] && pend.mid > op.X && pend.mid < x1)) glyphIn(pend.op);
      pend = null;
    }
    glyphIn(op, fd, gi);
  };
  const glyphIn = (op, fd = pg.fonts[op.f], gi = fd && glyphInfo(fd, op.c)) => {
    const a = (gi ? gi.a : 0) * op.sc, size = (fd ? fd.size : 655360) * op.sc;
    const X = op.X, Y = op.Y;
    // a new line: well below/above the line's baseline (sub- and superscripts are within
    // ~0.5em of it, the next line ~1.2em away)
    if (!line || Math.abs(Y - line.v) > 0.8 * Math.max(size, line.size)) {
      finishLine();
      line = {v: Y, size}; lines.push(line); lead = [];
    } else {
      if (size > line.size * 1.05) { line.v = Y; line.size = size; }   // the line's main text
      const gap = any ? X - (lastH + lastA) : 0;
      if (gap > size * 0.12 || gap < -size * 0.5 || Math.abs(Y - lastV) > size * 0.05) flush();
    }
    lastH = X; lastV = Y; lastA = a; any = true;
    if (!gi || gi.space) { flush(); return; }
    if (!gi.text) {
      // Some TeX font slots have a visible outline but no Unicode mapping.
      flush();
      if (gi.r >= gi.l) {
        const g = {t: '', x0: X + gi.l * op.sc, x1: X + gi.r * op.sc, v: Y,
          y0: Y + gi.top * op.sc, y1: Y + gi.bottom * op.sc, op};
        const w = ws[ws.length - 1];
        if (w && w.line === lines.length - 1) (w.after || (w.after = [])).push(g);
        else lead.push(g);
      }
      return;
    }
    // the characters of this glyph (a ligature has several) share its advance
    const chars = gi.chars, nc = chars.length;
    const inkL = X + gi.l * op.sc, inkR = gi.r >= gi.l ? X + gi.r * op.sc : null;
    for (let k = 0; k < nc; k++) {
      const ch = chars[k];
      if (!gi.word[k]) {
        if (cur) { cur.trail = ch; flush(); }
        // (the glyphs after a word on its line, up to the next word: punctuation, a citation's
        // "[12]" -- caret stops between words, see pageStops)
        const lw = ws[ws.length - 1], g = {t: ch, x0: X + a * k / nc, x1: X + a * (k + 1) / nc, v: Y, y0: Y - size * 0.75, y1: Y + size * 0.25, op};
        if (lw && lw.line === lines.length - 1) (lw.after || (lw.after = [])).push(g);
        else lead.push(g);   // (before the line's first word: "(" or a quote that starts a line)
        continue;
      }
      const xa = X + a * k / nc, xb = X + a * (k + 1) / nc;
      // between two glyphs: halfway between their ink (else between the one's advance and the
      // next one's start -- a kern)
      if (cur && k === 0) {
        const e = cur.nx.length - 1;
        cur.nx[e] = cur.ink !== null && inkR !== null ? (cur.ink + inkL) / 2 : (cur.nx[e] + xa) / 2;
      }
      if (!cur) {
        cur = {t: '', n: '', x0: xa, x1: xa, y0: Y - size * 0.75, y1: Y + size * 0.25, v: Y, nx: [k === 0 && inkR !== null ? Math.min(xa, inkL) : xa], f: op.f, m: !!op.m, ink: null, ops: []};   // (an italic f's tail)
        if (lead.length) { cur.lead = lead; lead = []; }
      }
      cur.t += ch; cur.nx.push(xb); cur.x1 = xb; cur.ops.push(op);   // (a ligature's characters: its glyph's source)
      cur.ink = k === nc - 1 ? inkR : null;
      if (Y - size * 0.75 < cur.y0) cur.y0 = Y - size * 0.75;
      if (Y + size * 0.25 > cur.y1) cur.y1 = Y + size * 0.25;
    }
  };
  feed(glyphAt);
  if (pend) glyphIn(pend.op);
  finishLine();
  for (const w of ws) {
    const n = /^[A-Za-z0-9]*$/.test(w.t) ? w.t.toLowerCase() : normW(w.t);   // (ASCII: no Unicode work)
    // (the glyphs' own boundaries; spread evenly only where normalizing changed the length)
    if (w.nx.length !== n.length + 1)
      w.nx = Array.from({length: n.length + 1}, (_, i) => w.x0 + (w.x1 - w.x0) * i / Math.max(1, n.length));
    w.n = n;
  }
  // "hyphen-" + "ation" across a line break is one word if the source has it as one word
  const set = PV.tokSet;
  for (let k = 0; k + 1 < ws.length; k++) {
    const w = ws[k], nx = ws[k + 1];
    if (w.eol && w.trail === '-' && !nx.cont && (!set || set.has(w.n + nx.n))) {
      w.hy = true; w.n1 = w.n.length; w.n = w.n + nx.n; nx.cont = true;
    }
  }
  for (const w of ws) w.lv = lines[w.line].v;   // the baseline of the word's line
  return ws;
}

// ---------- where a page's glyphs come from ----------
// TeX's pages say for almost every glyph which bytes of which file made it (texlayout.js srcAt):
// a character its own byte, text a command made (\cite's "[12]", \ref's "3") the command's name. They
// are offsets in the text that TeX's run read (PV.srct[p]: the open file's text then, UTF-8); the
// editor's text may have changed since (typing goes on while TeX works): they hold where the two
// texts are still the same (their common start and end). Predicted pages: the glyphs of the TeX page
// they come from (texBase); the edited paragraph's own glyphs have none.
const U8 = new Map();   // text -> its non-ASCII characters' starts and ends, in bytes and UTF-16 units (null: ASCII)
function u8Table(t) {
  let tb = U8.get(t);
  if (tb !== undefined) return tb;
  tb = null;
  if (/[^\x00-\x7f]/.test(t)) {
    const B = [], U = [], B1 = [], U1 = [];
    let b = 0;
    for (let i = 0; i < t.length; i++) {
      const c = t.charCodeAt(i);
      if (c < 128) { b++; continue; }
      B.push(b); U.push(i);
      if (c < 0x800) b += 2;
      else if (c >= 0xd800 && c < 0xdc00 && i + 1 < t.length) { b += 4; i++; }
      else b += 3;
      B1.push(b); U1.push(i + 1);
    }
    tb = {B: Int32Array.from(B), U: Int32Array.from(U), B1: Int32Array.from(B1), U1: Int32Array.from(U1)};
  }
  if (U8.size > 6) U8.clear();
  U8.set(t, tb);
  return tb;
}
// byte offset b of a text -> its UTF-16 offset (inside a character: the character's start)
function u16At(tb, b) {
  if (!tb) return b;
  let lo = 0, hi = tb.B.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (tb.B[m] <= b) lo = m + 1; else hi = m; }
  if (!lo) return b;
  const i = lo - 1;
  return b < tb.B1[i] ? tb.U[i] : tb.U1[i] + (b - tb.B1[i]);
}
// text t0 against t: the same up to P, and from E on (in t0; shifted by d in t)
const SHIFTS = new Map();
function textShift(t0, t) {
  if (t0 === t) return null;
  let sh = SHIFTS.get(t0);
  if (sh && sh.t === t) return sh;
  const n0 = t0.length, n = t.length, m = Math.min(n0, n);
  let P = 0; while (P < m && t0.charCodeAt(P) === t.charCodeAt(P)) P++;
  let Q = 0; while (Q < m - P && t0.charCodeAt(n0 - 1 - Q) === t.charCodeAt(n - 1 - Q)) Q++;
  sh = {t, P, E: n0 - Q, d: n - n0};
  if (SHIFTS.size > 8) SHIFTS.clear();
  SHIFTS.set(t0, sh);
  return sh;
}
// TeX's page p (the one a prediction shown there was made from)
function pageOf(p) {
  const pg = pageNow(PV.hashes[p]);
  return pg && pg.pred ? pg.texBase || null : pg;
}
// page pg's source positions in the open file: {fi (its file id), base, tb, sh, n}, or null (none: a
// server's page, a run of another file's text, the open file not on the page)
function srcPg(pg) {
  if (pg.pred) {
    const base = pg.texBase && pg.texBase !== pg ? srcPg(pg.texBase) : null;
    if (!pg.tparaText || !S.view || typeof LT === 'undefined' || !LT.rel) return base;
    const text = docText(), c = pg._tp;
    if (c && c.text === text && c.file === S.file && c.base === base) return c.sp;
    const rel = LT.rel(S.file), want = rel ? rel.replace(/^\.\//, '') : '';
    const tpara = {want, tb: u8Table(pg.tparaTex && pg.tparaTex.length === pg.tparaText.length ? pg.tparaTex : pg.tparaText),
                   sh: textShift(pg.tparaText, text), n: text.length};
    const sp = base ? Object.assign({}, base, {tpara}) : {fi: -1, base: 0, tb: null, sh: null, n: text.length, tpara};
    pg._tp = {text, file: S.file, base, sp};
    return sp;
  }
  if (!pg.srcFiles || !PV.srct || !S.view || typeof LT === 'undefined' || !LT.rel) { pg._sp = null; return null; }
  const text = docText(), c = pg._sp;
  if (c && c.text === text && c.file === S.file && c.st && PV.srct[c.p] === c.st && pageOf(c.p) === pg) return c.sp;
  let p = 0;
  for (let q = 1; q <= PV.pages && !p; q++) if (pageOf(q) === pg) p = q;
  const st = p ? PV.srct[p] : null;
  let sp = null;
  if (st && st.b && LT.rel(S.file) === st.path) {
    const m = srcBases(st.b), want = st.path.replace(/^\.\//, '');
    for (const fi in pg.srcFiles) {
      const nm = pg.srcFiles[fi];
      if ((nm === want || nm === want + '.tex' || nm + '.tex' === want) && m && m[fi] !== undefined) {
        sp = {fi: +fi, base: m[fi], tb: u8Table(st.tex && st.tex.length === st.text.length ? st.tex : st.text), sh: textShift(st.text, text), n: text.length};
        break;
      }
    }
  }
  pg._sp = {text, file: S.file, p, st, sp};
  return sp;
}
// the text and bases page pg's positions were taken with (PV.srct[p]; undefined: a predicted page)
function srcSt(pg) {
  if (pg.pred) return undefined;
  if (!pg.srcFiles) {
    if (pg.ops.some(op=>op.t==='i')) {
      for (let p=1;p<=PV.pages;p++) if (pageOf(p)===pg) return PV.srct?.[p] || null;
    }
    return null;
  }
  srcPg(pg);
  return pg._sp ? pg._sp.st : null;
}
const sameSt = (a, b) => a === b || (!!a && !!b && a.b === b.b && a.path === b.path && a.text === b.text);
// the offset in the open file's text (as it is now) of the first source character of glyph op; -1:
// not known (no position, another file, in what changed since TeX's run)
function srcOff(sp, op) {
  if (!sp || !op) return -1;
  if (op.tf !== undefined && sp.tpara) {
    const tp = sp.tpara;
    if (op.tf !== tp.want && op.tf !== tp.want + '.tex' && op.tf + '.tex' !== tp.want) return -1;
    const u0 = u16At(tp.tb, op.to), sh = tp.sh;
    const o = !sh ? u0 : u16At(tp.tb, op.to + (op.tol || 0) + 1) <= sh.P ? u0 : u0 >= sh.E ? u0 + sh.d : -1;
    return o < tp.n ? o : -1;
  }
  if (op.fi !== sp.fi) return -1;
  const b0 = sp.base + op.o, u0 = u16At(sp.tb, b0), sh = sp.sh;
  const o = !sh ? u0 : u16At(sp.tb, b0 + op.ol + 1) <= sh.P ? u0 : u0 >= sh.E ? u0 + sh.d : -1;
  return o < sp.n ? o : -1;
}
// text a command made: a citation's "[12]" or "Maurer et al., 2020", a reference's "3" -- not the
// words of the bibliography or of a label --, a number, a class's own words. (Text kept by a macro
// from this file, \title{..}'s or a \newcommand's, says where it was written; an environment that keeps
// its body and typesets it later (\begin{ack}..) gives its words the \begin's place, \maketitle an
// amsart title's (made upper case): looked for near it.)
const GEN = -3;   // (a word's alignment: made by a command; never looked for in the text)
const CMD = -4;   // (srcWord: made by the command at srcWord.at, not a citation's or reference's)
const GEN_CMD = /^(?:[a-zA-Z]*cite[a-zA-Z]*|[a-zA-Z]*[rR]ef|[a-zA-Z]*[rR]efrange|url|nolinkurl)$/;
// siunitx can round, group and convert its input to unit symbols. The printed
// digits and units are one source field. Its argument count keeps a following
// ordinary group outside the editor (for example \qty{2}{\metre}{suffix}).
const QUANTITY_ARGS = new Map([
  ['num',1], ['ang',1], ['unit',1], ['si',1], ['numlist',1],
  ['numrange',2], ['qty',2], ['SI',2], ['qtylist',2], ['SIlist',2],
  ['qtyrange',3], ['SIrange',3],
]);
function quantityEnd(text, end, groups) {
  while (groups > 0) {
    while (/\s/.test(text[end] || '')) end++;
    if (text[end] === '[') {
      // An option value may contain a literal closing bracket inside braces.
      for (end++;end<text.length && text[end]!==']';end++) {
        if (text[end]==='\\') end++;
        else if (text[end]==='{') { end=closeOf(text,end); if (end<0) return -1; }
      }
      if (text[end]!==']') return -1;
      end++; continue;
    }
    if (text[end]!=='{') return -1;
    end=closeOf(text,end); if (end<0) return -1;
    end++; groups--;
  }
  return end;
}
const ACCENT = new Set(['u', 'v', 'H', 'c', 'd', 'b', 'r', 't', 'k', 'i', 'j', 'o', 'O', 'ae', 'AE', 'oe', 'OE', 'aa', 'AA', 'ss', 'l', 'L']);
const CMD_REACH = 6000;   // (how far from its command such a word is looked for)
// word w's place by where TeX says its first glyph comes from: a token index, GEN, CMD, or -1 (not known)
function srcWord(sp, w, text, toks) {
  const o = w.ops && w.ops.length ? srcOff(sp, w.ops[0]) : -1;
  if (o < 0) return -1;
  if (text.charCodeAt(o) === 92) {
    let e = o + 1; while (e < text.length && /[A-Za-z@]/.test(text[e])) e++;
    const name = text.slice(o + 1, e);
    if (generatedLabel(text,o) || (QUANTITY_ARGS.has(name) && quantityEnd(text,e,QUANTITY_ARGS.get(name))>=0) || (name !== 'href' && name !== 'hyperref' && GEN_CMD.test(name))) return GEN;
    if (name ? ACCENT.has(name) : /['`^"~=.]/.test(text[o + 1] || '')) return -1;   // (\'Ecole: its letters, by the text)
    srcWord.at = o;
    return CMD;
  }
  const i = tokIndexAt(toks, o + 1), t = toks[i];
  if (!t || t.s > o || o >= t.e) return -1;
  if (t.hid) return GEN;   // (a hidden argument shown: a \url's)
  return t.n === w.n ? i : -1;
}

// source token index of every word of page pg (-1: not from the open file / not found):
// walk the page in order, finding each word a little ahead of the previous match
// the words of pg.align marked -2 (newly added or in an edited token span) are looked for again;
// words already known unaligned (-1) outside the edit are skipped
function realign(pg, ws, toks) {
  const out = pg.align, sp = srcPg(pg), text = sp ? docText() : null;
  let j = -1, miss = 0;
  for (let k = 0; k < ws.length; k++) {
    const cur = out[k];
    if (cur >= 0) { j = cur; miss = 0; continue; }
    if (cur !== -2) continue;
    out[k] = -1;
    const w = ws[k];
    if (w.cont || !w.n) continue;
    let f = sp ? srcWord(sp, w, text, toks) : -1, at = -1;
    if (f === GEN) { out[k] = GEN; if (w.hy && k + 1 < ws.length) out[k + 1] = GEN; continue; }
    if (f >= 0) { out[k] = f; j = f; miss = 0; if (w.hy && k + 1 < ws.length) out[k + 1] = f; continue; }
    if (f === CMD) at = srcWord.at;
    f = -1;
    const reach = w.n.length <= 1 || /^\d+$/.test(w.n) ? 3 : 30;
    if (j >= 0) for (let i = j + 1; i < Math.min(toks.length, j + reach); i++) if (toks[i].n === w.n && !toks[i].hid) { f = i; break; }
    if (f < 0 && (j < 0 || miss >= 3)) { const loc = locateLocal(pg, k); if (loc) f = loc.i; }
    if (at >= 0 && f >= 0 && Math.abs(toks[f].s - at) > CMD_REACH) f = -1;
    if (f >= 0) { out[k] = f; j = f; miss = 0; if (w.hy && k + 1 < ws.length) out[k + 1] = f; }
    else { miss++; if (at >= 0) { out[k] = GEN; if (w.hy && k + 1 < ws.length) out[k + 1] = GEN; } }
  }
  pg.alignFor = PV.tokText; pg.alignVer = PV.tokVer;
  return out;
}

function alignPage(pg) {
  const toks = srcTokens(), ws = pageWords(pg);
  // (TeX's positions for the page changed -- a speculative run's page confirmed by the real one, of
  // other text --: aligned again)
  const st = srcSt(pg);
  if (pg.align && st !== undefined && !sameSt(pg.alignSt, st)) { pg.align = null; pg.alignSeed = null; }
  if (pg.align && pg.alignFor === PV.tokText) return pg.align;
  // an alignment made before the last edits: moved along with the tokens (an edit shifts the
  // tokens after it); only the words that were in (or adjacent to) an edited range are looked for again
  if (pg.align && pg.alignVer !== undefined && PV.tokLog.length && PV.tokLog[0].ver <= pg.alignVer + 1 &&
      PV.tokLog[PV.tokLog.length - 1].ver === PV.tokVer) {
    const out = pg.align.slice();
    for (const e of PV.tokLog) {
      if (e.ver <= pg.alignVer) continue;
      let prevOk = -1;
      for (let k = 0; k < out.length; k++) {
        const i = out[k];
        if (i < 0) continue;
        if (i >= e.a) {
          out[k] = i >= e.b ? i + e.dt : -2;
          if (prevOk < e.b && (i < e.b || prevOk < e.a)) {
            for (let q = k - 1; q >= 0 && out[q] < 0; q--) if (out[q] !== GEN) out[q] = -2;
          }
        }
        prevOk = i;
      }
      if (prevOk < e.b) for (let q = out.length - 1; q >= 0 && out[q] < 0; q--) if (out[q] !== GEN) out[q] = -2;
    }
    pg.align = out;
    return realign(pg, ws, toks);
  }
  if (!pg.align && pg.alignSeed) {   // a predicted page: its base page's alignment, the paragraph's words new
    const sd = pg.alignSeed; pg.alignSeed = null;
    const ba = alignPage(sd.base);
    pg.align = ba.slice(0, sd.i0).concat(new Array(sd.n).fill(-2), ba.slice(sd.i0 + sd.skip));
    if (pg.align.length === ws.length) {
      pg.alignVer = PV.tokVer - 1;   // brought up to date (the paragraph's -2 words looked for) below
      return realign(pg, ws, toks);
    }
    pg.align = null;
  }
  const out = new Array(ws.length).fill(-1);
  // (where TeX says the words come from, when it does: that token; text a \cite or \ref made: none)
  const sp = srcPg(pg), text = sp ? docText() : null;
  let j = -1, miss = 0;
  for (let k = 0; k < ws.length; k++) {
    const w = ws[k];
    if (w.cont || !w.n) continue;
    let f = sp ? srcWord(sp, w, text, toks) : -1, at = -1;
    if (f === GEN) { out[k] = GEN; if (w.hy && k + 1 < ws.length) out[k + 1] = GEN; continue; }
    if (f >= 0) { out[k] = f; j = f; miss = 0; if (w.hy && k + 1 < ws.length) out[k + 1] = f; continue; }
    if (f === CMD) at = srcWord.at;
    f = -1;
    // a lone digit or letter (a citation or footnote mark) only right after the previous word
    const reach = w.n.length <= 1 || /^\d+$/.test(w.n) ? 3 : 30;
    if (j >= 0) for (let i = j + 1; i < Math.min(toks.length, j + reach); i++) if (toks[i].n === w.n && !toks[i].hid) { f = i; break; }
    if (f < 0 && (j < 0 || miss >= 3)) { const loc = locateLocal(pg, k); if (loc) f = loc.i; }
    // (made by a command: only near it; else not this file's text -- no source, as a citation's)
    if (at >= 0 && f >= 0 && Math.abs(toks[f].s - at) > CMD_REACH) f = -1;
    if (f >= 0) { out[k] = f; j = f; miss = 0; if (w.hy && k + 1 < ws.length) out[k + 1] = f; }
    else { miss++; if (at >= 0) { out[k] = GEN; if (w.hy && k + 1 < ws.length) out[k + 1] = GEN; } }
  }
  pg.align = out; pg.alignFor = PV.tokText; pg.alignVer = PV.tokVer; pg.alignSt = st;
  return out;
}

// ---------- pages ----------
function pgEl(p) {
  const e = PV.pgEls && PV.pgEls[p];
  if (e && e.isConnected !== false) return e;
  const q = document.querySelector(`.pg[data-p="${p}"]`);
  if (q && PV.pgEls) PV.pgEls[p] = q;
  return q;
}
// (a page's width: the pages' box less its padding, and on a wide screen room for the page numbers
// beside the pages; on a phone they are on the pages)
function pvWidth() {
  const c = $('#pages'); if (!c) return 600;
  const cs = getComputedStyle(c), pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  return Math.max(200, Math.floor(c.clientWidth - pad - (NARROW.matches ? 0 : 4)));
}
const NARROW = window.matchMedia('(max-width: 700px)');
function pageSize(p) { const pg = pageNow(PV.hashes[p]); return pg ? [pg.w, pg.h] : PV.size; }

async function pvAttach(hashes) {
  PV.hashes = [null, ...hashes]; PV.pages = hashes.length; PV.pred = {}; PV.predAt = {}; PV.predOrig = {};
  PV.shownAt = {}; PV.shownVseq = {}; PV.viewSeq = (PV.viewSeq || 0) + 1; PV.final = false;   // (whether its run got to the end: not known)
  PV.srct = null; PV.srcb = null;   // (the source positions' texts and bases: the old document's)
  PV.of = S.repo + ':' + S.doc;   // (whose pages: agentview.js answers only for these)
  PV.caret = null; PV.anchor = null; PV.echo = null; PV.cd = null;
  if (hashes.length) { const pg = await getPage(hashes[0]); if (pg) PV.size = [pg.w, pg.h]; }
  pvBuild();
}

function pvBuild() {
  const box = $('#pages'); if (!box) return;
  const W = pvWidth(); PV.builtW = W;
  // (a formula's box goes with its page: the keys back to the page's field, the box again at the next paint)
  if (PV.fb) { const ed = PV.fb.editing; formulaHide(); if (ed) setTimeout(focusKb, 0); }
  if (PV.cb) { cmdClose(); setTimeout(focusKb, 0); }   // (a command's box: gone with the pages it was on)
  let html = '';
  for (let p = 1; p <= PV.pages; p++) {
    const [w, h] = pageSize(p);
    html += `<div class="pg" data-p="${p}" style="width:${W}px;height:${Math.round(W * h / w)}px"><canvas></canvas><div class="sel"></div><div class="caret"></div><span class="pnum">${p}</span></div>`;
  }
  // (the keyboard's field stays: rebuilt while it has the focus -- a phone's keyboard opening resizes
  // the window -- the keyboard would close)
  const kb = $('#pkb');
  if (kb && kb.parentNode === box) { for (const c of [...box.children]) if (c !== kb) c.remove(); box.insertAdjacentHTML('beforeend', html); }
  else { PV.composing = false; box.innerHTML = '<textarea id="pkb" class="kb" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" aria-label="Edit the document"></textarea>' + html; }   // (a new field: no composition in it)
  PV.drawn = []; PV.drawnPg = {}; PV.pgEls = []; PV.caretEl = null; PV.hasSel = false;
  if (PV.obs) PV.obs.disconnect();
  PV.obs = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) drawPage(+e.target.dataset.p); else dropZoomed(+e.target.dataset.p); },
                                    {root: box, rootMargin: '800px 0px'});
  for (const pg of box.querySelectorAll('.pg')) { PV.pgEls[+pg.dataset.p] = pg; PV.obs.observe(pg); }
  bindPages();
  paintCaret();
  drawSelection();
}

function pvResizePages(prevN, n) {
  const box = $('#pages');
  if (!box || !$('#pkb') || !PV.obs) { pvBuild(); return false; }
  if (!PV.pgEls) PV.pgEls = [];
  const W = pvWidth();
  if (n > prevN) {
    const frag = document.createDocumentFragment();
    const added = [];
    for (let p = prevN + 1; p <= n; p++) {
      const [w, h] = pageSize(p);
      const d = document.createElement('div');
      d.className = 'pg'; d.dataset.p = String(p);
      d.style.width = W + 'px'; d.style.height = Math.round(W * h / w) + 'px';
      d.innerHTML = `<canvas></canvas><div class="sel"></div><div class="caret"></div><span class="pnum">${p}</span>`;
      frag.appendChild(d);
      PV.pgEls[p] = d;
      added.push(d);
    }
    box.appendChild(frag);
    for (const d of added) PV.obs.observe(d);
  } else if (n < prevN) {
    for (let p = n + 1; p <= prevN; p++) {
      const el = pgEl(p);
      if (el) { PV.obs.unobserve(el); el.remove(); }
      delete PV.drawn[p];
      delete PV.pgEls[p];
    }
    PV.drawn.length = n + 1;
    PV.pgEls.length = n + 1;
  }
  return true;
}

function visible(p) {
  const box = $('#pages'), el = pgEl(p); if (!box || !el) return false;
  const a = el.getBoundingClientRect(), b = box.getBoundingClientRect();
  return a.bottom > b.top - 800 && a.top < b.bottom + 800;
}

// Only the preview palette changes. Leave TeX's display lists, exported PDFs
// and embedded images alone. These colours match Painter on the desktop.
function nightPaper() { return document.documentElement.hasAttribute('data-night'); }
function paperColor() { return nightPaper() ? '#20232a' : '#fff'; }
function nightInk(color) {
  if (!color || color === '#000') return '#e6e8ed';
  const rgb = color.slice(4, -1).split(',').map(Number);
  if (rgb.length !== 3 || !rgb.every(Number.isFinite)) return color;
  const lo = Math.min(...rgb), hi = Math.max(...rgb);
  const channel = (c, ink, paper) => Math.round((ink * (255-hi) + paper * lo) / 255 + .48 * (hi-lo) + .5 * (c-lo));
  return 'rgb(' + [channel(rgb[0],230,32), channel(rgb[1],232,35), channel(rgb[2],237,42)].join(',') + ')';
}
document.addEventListener('gtxpaperchange', () => {
  for (let p = 1; p <= PV.pages; p++) {
    const el = pgEl(p);
    if (!el || !PV.drawn[p]) continue;
    PV.drawn[p] = null;
    if (visible(p)) drawPage(p, true);
    else {
      el.querySelector('canvas').width = 0;
      el.querySelector('.gapcv')?.remove();
      if (PV.obs) { PV.obs.unobserve(el); PV.obs.observe(el); }
    }
  }
});

// draw page p from its display list
// band {y0, y1, x0?, x1?} (sp): only that part changed (a predicted paragraph), redraw just it
async function drawPage(p, force, band) {
  const el = pgEl(p), h = PV.hashes[p]; if (!el || !h) return;
  if (!force && PV.drawn[p] === h && el.querySelector('canvas').width === Math.round(el.clientWidth * pageDpr(el))) return;
  // (a page at hand is drawn now, before the caller goes on -- placing the caret on a predicted
  // page takes longer than drawing it; one still to be parsed after the wait)
  const pg = pageNow(h) || await getPage(h); if (!pg || PV.hashes[p] !== h || pgEl(p) !== el) return;
  const t0 = performance.now();
  const cssW = el.clientWidth, cssH = Math.round(cssW * pg.h / pg.w);
  if (el.clientHeight !== cssH) el.style.height = cssH + 'px';
  const dpr = pageDpr(el), cv = el.querySelector('canvas');
  const W = Math.round(cssW * dpr), H = Math.round(cssH * dpr);
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; band = null; }
  if (band && !PV.drawn[p]) band = null;
  // a predicted page: what differs from the page drawn now. Both descend from the same TeX page:
  // where either differs from it (their diff bands); else all of it.
  if (band && pg.pred) {
    const dr = PV.drawnPg && PV.drawnPg[p];
    const tb = (x) => x.texBase || x;
    band = dr && PV.drawn[p] && tb(dr) === tb(pg) && pg.diff ? bandUnion(pg.diff, dr.pred ? (dr.diff || {y0: 0, y1: dr.h}) : null) : null;
  }
  const ctx = cv.getContext('2d'), s = W / pg.w;
  const subN = dpr >= 1.5 ? 1 : 2;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.save();
  const hasX = !!(band && band.x0 !== undefined && band.x1 !== undefined);
  const night = nightPaper();
  ctx.fillStyle = paperColor();
  if (band) {
    const x0 = hasX ? Math.max(0, Math.floor(band.x0 * s)) : 0;
    const x1 = hasX ? Math.min(W, Math.ceil(band.x1 * s)) : W;
    const y0 = Math.max(0, Math.floor(band.y0 * s)), y1 = Math.min(H, Math.ceil(band.y1 * s));
    ctx.beginPath(); ctx.rect(x0, y0, x1 - x0, y1 - y0); ctx.clip();
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
  } else ctx.fillRect(0, 0, W, H);
  const lo = band ? band.y0 - 30 * 65536 : -Infinity, hi = band ? band.y1 + 30 * 65536 : Infinity;
  const xlo = hasX ? band.x0 - 30 * 65536 : -Infinity, xhi = hasX ? band.x1 + 30 * 65536 : Infinity;
  let col = null, isId = true;
  let lastF = -1, lastCol = null, lastInk, lastBucket = null, lastSk = 0, lastGen = -1;
  const base = (m) => { isId = false; m ? ctx.setTransform(s * m[0], s * m[1], s * m[2], s * m[3], s * m[4], s * m[5]) : ctx.setTransform(s, 0, 0, s, 0, 0); };
  for (const op of pg.ops) {
    if (op.t === 'x') continue;   // a glyph a predicted page replaced
    if (band && !op.m && (op.v < lo || op.v > hi)) continue;
    if (op.t === 'g') {
      if (hasX && !op.m && (op.h < xlo || op.h > xhi)) continue;
      const fd = pg.fonts[op.f]; if (!fd || !fd.font) continue;
      if (!op.m) {
        if (op.f !== lastF || op.col !== lastCol || lastGen !== GLYPH_ATLAS.gen) {
          lastF = op.f; lastCol = op.col; lastGen = GLYPH_ATLAS.gen;
          lastSk = s * fd.size * fd.font.m;
          lastInk = night ? nightInk(op.col) : op.col;
          lastBucket = atlasBucket(fd, lastSk, lastInk, subN);
        }
        const px = op.h * s;
        let phase = 0, dx0;
        if (subN === 2) { const q = Math.round(px * 2); phase = q & 1; dx0 = (q - phase) >> 1; }
        else dx0 = Math.round(px);
        const sp = glyphSprite(lastBucket, fd, op.c, lastSk, lastInk, phase, subN);
        if (sp) {
          if (!isId) { ctx.setTransform(1, 0, 0, 1, 0, 0); isId = true; }
          ctx.drawImage(sp.cv, sp.sx, sp.sy, sp.sw, sp.sh, dx0 + sp.ox, Math.round(op.v * s) + sp.oy, sp.sw, sp.sh);
          continue;
        }
        if (sp === false) continue;
      }
      if (op.col !== col) { col = op.col; ctx.fillStyle = night ? nightInk(col) : col; }
      const path = path2d(fd, op.c); if (!path) continue;
      const k = fd.size * fd.font.m;
      isId = false;
      if (op.m) { base(op.m); ctx.transform(k * fd.xs, 0, k * fd.slant, -k, op.h, op.v); }
      else ctx.setTransform(s * k * fd.xs, 0, s * k * fd.slant, -s * k, op.h * s, op.v * s);
      ctx.fill(path);
    } else if (op.t === 'r') {
      if (op.col !== col) { col = op.col; ctx.fillStyle = night ? nightInk(col) : col; }
      base(op.m);
      ctx.fillRect(op.h, op.v - op.ht, Math.max(op.w, 0.6 / s), Math.max(op.ht, 0.6 / s));
    } else if (op.t === 'i') {
      base(op.m);
      const img = image(op);
      if (img && img.complete && img.naturalWidth) ctx.drawImage(img, op.h, op.v - op.ht, op.w, op.ht);
      else { ctx.fillStyle = night ? '#292d36' : '#f2f2f2'; ctx.fillRect(op.h, op.v - op.ht, op.w, op.ht); col = null; }
    }
  }
  ctx.restore();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  PV.drawn[p] = h; (PV.drawnPg = PV.drawnPg || {})[p] = pg;
  drawMarks(p, pg);
  if (PV.gap && PV.gap.p === p) { PV.gapKey = null; paintGap(); }
  if (window.GTX) GTX.mark('draw', {p, h, ms: Math.round(performance.now() - t0)});
}

// pixels per CSS pixel for page el's canvas: the screen's; under a pinch zoom (a phone, a
// touchpad), for a page in view, the zoomed one (in steps) -- up to a canvas of CANVAS_MAX pixels
// (iOS draws no canvas over 16.7M, and has a budget for all of them)
const CANVAS_MAX = 12e6;
function pageDpr(el) {
  const d = window.devicePixelRatio || 1, vv = window.visualViewport;
  if (!vv || !(vv.scale > 1.05)) return d;
  const r = el.getBoundingClientRect();
  if (r.bottom < vv.offsetTop || r.top > vv.offsetTop + vv.height || r.right < vv.offsetLeft || r.left > vv.offsetLeft + vv.width) return d;
  const z = Math.pow(2, Math.ceil(Math.log2(vv.scale) * 2) / 2);   // (steps of the square root of 2)
  return Math.max(d, Math.min(d * z, Math.sqrt(CANVAS_MAX / Math.max(1, r.width * r.height))));
}
// a page drawn zoomed and no longer near the view: its canvas freed (drawn again when it comes back)
function dropZoomed(p) {
  const el = pgEl(p), cv = el && el.querySelector('canvas');
  if (!cv || cv.width <= Math.round(el.clientWidth * (window.devicePixelRatio || 1))) return;
  cv.width = 0; cv.height = 0; PV.drawn[p] = null;
  if (PV.obs) { PV.obs.unobserve(el); PV.obs.observe(el); }   // (drawn again if it is near the view after all)
}
// (the pinch zoom, for the caret's CSS: as thin on the screen at any zoom)
function setVz() { document.documentElement.style.setProperty('--vz', Math.max(1, visualViewport.scale).toFixed(3)); }
// the zoom or the view changed: the pages near the view at the resolution they want now
function rezoom() {
  clearTimeout(PV.zoomT);
  PV.zoomT = setTimeout(() => {
    for (let p = 1; p <= PV.pages; p++) if (visible(p)) drawPage(p); else dropZoomed(p);
  }, 150);
}

// what changed since the last commit: a blue line under it, in a layer over the page's canvas (so
// that marking anew -- when typing pauses -- draws no page again). The diff itself is computed when
// typing pauses, never while drawing.
function drawMarks(p, pg) {
  const el = pgEl(p); if (!el) return;
  pg = pg || pageNow(PV.hashes[p]);
  // (a file with conflict markers: each side's words tinted, a card at each conflict -- conflicts.js;
  // what is in a conflict is not underlined as changed)
  // (the formula box: around the formula as this page now shows it -- each key's page, TeX's or predicted)
  if (PV.fb && PV.fb.p === p && PV.fb.place) PV.fb.place(false);
  const cs = typeof cfNow === 'function' ? cfNow() : [];
  if (pg && (cs.length || el.querySelector('.cfl'))) cfDrawPage(p, pg, el, pageWords(pg), alignPage(pg), el.clientWidth / pg.w);
  if (pg && typeof Comments !== 'undefined') Comments.drawPage(p, pg, el, pageWords(pg), alignPage(pg), el.clientWidth / pg.w);
  const chg = PV.chg && PV.chg.for === PV.tokText ? PV.chg.map : (scheduleChanges(), null);
  let box = el.querySelector('.marks');
  if (!pg || !chg || !chg.size) { if (box && box.firstChild) box.textContent = ''; return; }
  const ws = pageWords(pg), al = alignPage(pg), s = el.clientWidth / pg.w;   // (CSS px per sp)
  // (words deleted -- a hunk that adds none --: a red bar where they were, once, instead of the
  // words on both sides underlined; what they were on hovering it)
  const hs = PV.chg.hs || [], dels = new Set();
  let html = '', prev = null;
  for (let k = 0; k < ws.length; k++) {
    const w = ws[k];
    if (al[k] < 0 || !chg.has(al[k])) { prev = null; continue; }
    if (cs.length) { const o = PV.toks[al[k]] && PV.toks[al[k]].s; if (cs.some((c) => o >= c.a && o < c.b)) { prev = null; continue; } }
    const size = (w.y1 - w.v) / 0.25, y = Math.max(w.v, w.lv) + size * 0.13, th = Math.max(size * 0.065 * s, 1.6);
    const D = hs[chg.get(al[k])], t = PV.toks[al[k]];
    if (D && !D.add && D.old.trim() && t) {
      if (!dels.has(D)) {
        dels.add(D);
        const x = t.e <= D.ns ? w.x1 + size * 0.06 : w.x0 - size * 0.06, bw = Math.max(size * 0.09 * s, 2);
        html += `<b style="left:${(x * s - bw / 2).toFixed(1)}px;top:${((w.v - size * 0.78) * s).toFixed(1)}px;width:${bw.toFixed(1)}px;height:${(size * 1.0 * s).toFixed(1)}px"></b>`;
      }
      prev = null; continue;
    }
    const x0 = prev && prev.line === w.line && w.x0 - prev.x1 < size * 0.7 ? prev.x1 : w.x0;
    html += `<i style="left:${(x0 * s).toFixed(1)}px;top:${(y * s).toFixed(1)}px;width:${((w.x1 - x0) * s).toFixed(1)}px;height:${th.toFixed(1)}px"></i>`;
    prev = w;
  }
  if (!box) {
    if (!html) return;
    box = document.createElement('div');
    box.className = 'marks';
    box.style.cssText = 'position:absolute;left:0;top:0;right:0;bottom:0;pointer-events:none';
    if (!document.getElementById('marks-css')) {
      const st = document.createElement('style'); st.id = 'marks-css';
      st.textContent = '.pg .marks i { position:absolute; background:#2f6feb; } .pg .marks b { position:absolute; background:#d93025; border-radius:1px; }';
      document.head.appendChild(st);
    }
    el.insertBefore(box, el.querySelector('canvas').nextSibling);
  }
  box.innerHTML = html;
}

function image(op) {
  const url = LP.is(S.repo) ? LP.imgUrl(op.path, op.page) : '/api/doc/img?' + new URLSearchParams({repo: S.repo, path: op.path, page: op.page});   // (a project kept in the browser: its own bytes)
  let img = IMGS[url];
  if (!img) {
    img = IMGS[url] = new Image();
    img.onload = () => {
      for (let q = 1; q <= PV.pages; q++) {
        const pg = pageNow(PV.hashes[q]);
        if (pg && pg.imgs.some(o => o.path === op.path)) drawPage(q, true);
      }
    };
    img.src = url;
  }
  return img;
}

// pages the browser has already (the server sends only the others)
function pvHave() { return {have: Object.keys(DL).filter(h => !h.startsWith('pred')).concat(Object.keys(RAW)).slice(-400)}; }

// a new view: {view, kind, pages, frm, hashes, dl: {hash: text}}
async function pvOnView(v) {
  if (!v.hashes) return;
  for (const h in (v.dl || {})) if (v.dl[h] && !DL[h]) RAW[h] = v.dl[h];   // parsed when needed
  const hs = v.hashes;
  const vseq = PV.viewSeq = (PV.viewSeq || 0) + 1;
  const attachOf = PV.of;
  // Never let an older view overwrite a newer TeX page or a newer fast-view (even when async
  // getPage fetches finish out of order). Refresh runs carry the same v.at and still apply.
  const skipPage = (p) => {
    if (v.at !== undefined) {
      if (PV.shownAt && PV.shownAt[p] !== undefined && v.at < PV.shownAt[p]) return true;
      if (PV.pred[p] && PV.predAt && PV.predAt[p] !== undefined && v.at < PV.predAt[p]) return true;
      return false;
    }
    if (PV.shownAt && PV.shownAt[p] > 0) return true;
    if (PV.shownVseq && PV.shownVseq[p] > vseq) return true;
    const outdated = v.text !== undefined && S.view && docText() !== v.text;
    return !!(outdated && PV.pred[p]);
  };
  // the pages to show now parsed first (never shown before they are at hand);
  // the others when they are scrolled to
  const need = (i) => (visible(i + 1) || (PV.cd && PV.cd.p === i + 1)) && !skipPage(i + 1);
  await Promise.all(hs.map((h, i) => (PV.hashes[i + 1] !== h && need(i) ? getPage(h) : null)));
  if (PV.of !== attachOf) return;
  // is it a view of the text as it is now? (decided after the wait: typing may have gone on)
  if (v.text !== undefined && S.view) v.stale = docText() !== v.text;
  // An unfinished command can stop TeX before it ships even one page. Keep the
  // previous pages past that point until a successful current run gives the final count.
  const newest = vseq === PV.viewSeq;
  const complete = v.kind === 'done' && !v.status && !v.stale && newest;
  const n = complete ? hs.length : Math.max(PV.pages, hs.length);
  const prevN = PV.pages, rebuild = n !== prevN;
  const changed = [], srcNew = [], prevPg = {};
  for (let p = 1; p <= hs.length; p++) prevPg[p] = pageNow(PV.hashes[p]);
  PV.shownAt = PV.shownAt || {}; PV.shownVseq = PV.shownVseq || {};
  for (let p = 1; p <= hs.length; p++) {
    if (skipPage(p)) continue;
    if (PV.pred[p]) {
      if (PV.pred[p] !== hs[p - 1]) delete DL[PV.pred[p]];
      delete PV.pred[p];
      if (PV.predAt) delete PV.predAt[p];
      if (PV.predOrig) delete PV.predOrig[p];
    }
    if (PV.hashes[p] !== hs[p - 1]) { PV.hashes[p] = hs[p - 1]; changed.push(p); }
    if (v.at !== undefined) PV.shownAt[p] = Math.max(PV.shownAt[p] || 0, v.at);
    PV.shownVseq[p] = Math.max(PV.shownVseq[p] || 0, vseq);
    if (v.srcb) (PV.srcb = PV.srcb || [])[p] = v.srcb[p - 1];   // (the pages' source bases: texlayout.js srcAt)
    // (and the open file's text that run read, which the positions are in: srcPg)
    // (tex: the text TeX read, when it was not the editor's -- conflict markers commented out, the
    // same length in UTF-16, not always in bytes: its own byte offsets)
    const was = (PV.srct = PV.srct || [])[p];
    PV.srct[p] = v.srcb && v.srcPath && v.text !== undefined ? {text: v.text, tex: v.tex, path: v.srcPath, b: v.srcb[p - 1]} : null;
    // (a page's source positions coming after the page itself -- TeX's page first, then the run's
    // text: the same hash --: its stops change, the caret on it is placed again; else a caret drawn
    // without them stays where the text before a new formula ended, $\alpha$ typed in a title)
    const now = PV.srct[p];
    const same = !was ? !now : !!now && was.b === now.b && was.text === now.text && was.path === now.path;
    if (!same && !v.stale && !changed.includes(p)) srcNew.push(p);
  }
  if (complete) {
    for (const p in PV.pred) if (PV.hashes[p] !== PV.pred[p]) delete DL[PV.pred[p]];
    PV.pred = {}; PV.predAt = {}; PV.predOrig = {};
  }
  PV.hashes.length = n + 1;
  PV.pages = n;
  // (all the document's pages: a run that got to its end -- not one under way, nor one that stopped at an
  // error, which may ship fewer --; then PV.pages is the last. texlayout.js's texParaPage takes the last page
  // so: lines taken from its last paragraph bring nothing back)
  if (newest && !v.stale) PV.final = complete;
  if (rebuild && !pvResizePages(prevN, n)) { /* pvBuild rebuilt all pages */ }
  else await Promise.all(changed.filter(visible).map(p => drawPage(p, false, sameOutside(prevPg[p], pageNow(PV.hashes[p])))));
  // the caret moves with the page it is on: one update per edit (never on a stale view while
  // newer edits are in flight, which would misplace the caret onto another occurrence of the word)
  if (!v.stale && PV.caret && (PV.caretStale || (PV.cd && (changed.includes(PV.cd.p) || srcNew.includes(PV.cd.p)))) && !S.pending && !S.sending) {
    PV.caretStale = false; drawCaret(false);
  }
  if (PV.anchor !== null && (changed.length || srcNew.length)) drawSelection();
}

// TeX's own lines of the edited paragraph, before its page is done (texworker 'para'): drawn
// in place of the paragraph's lines on TeX's page before the edit; TeX's page replaces it when it
// comes. Only for the text as it is now, and never behind a newer page or fast-view.
function pvTexPara(text, ofText, seq, tex) {
  if (!S.view || !PV.cd || docText() !== ofText) return;
  const p = PV.cd.p, cur = pageNow(PV.hashes[p]);
  if (!cur) return;
  if (seq !== undefined) {
    if (PV.shownAt && PV.shownAt[p] !== undefined && seq <= PV.shownAt[p]) return;
    if (PV.predAt && PV.predAt[p] !== undefined && seq < PV.predAt[p]) return;
  }
  // (one edit's run may send several paragraphs -- one in a box, then the next of the main text --:
  // each is put on the page the one before made; else on TeX's page)
  const base = seq !== undefined && cur.tparaSeq === seq ? cur : (cur.texBase || cur);
  const t0 = performance.now();
  // the caret's line on base (mapping coordinates back if cur shifted/grew lines on an earlier key)
  let cv = PV.cd.v;
  if (cur !== base && cur.tparaBand) {
    const b = cur.tparaBand, pt = 65536;
    if (PV.cd.x >= b.L - 12 * pt && PV.cd.x <= b.R + 12 * pt) {
      if (cv >= b.y0 - pt && cv <= b.y1 + pt) cv = b.baseY0;
      else if (b.dv && cv > b.y1 + pt) cv -= b.dv;
    }
  }
  const near = caretLine(base, cv, PV.cd.x);
  LEARN.why = null;
  // (and the page after: a paragraph going on there is drawn on both; and those after it, k pages on:
  // past a page of floats, the paragraph goes on on the one after)
  const after = (k) => {
    const c = p + k <= PV.pages ? pageNow(PV.hashes[p + k]) : null;
    return c ? (seq !== undefined && c.tparaSeq === seq ? c : (c.texBase || c)) : null;
  };
  const baseN = after(1);
  let pg = null;
  try { pg = texParaPage(base, text, near, baseN, after, PV.final === true && p === PV.pages); } catch (e) { LEARN.why = 'exception ' + e.message; }
  const ms = performance.now() - t0;
  PV.tparaMs = PV.tparaMs === undefined ? ms : 0.7 * PV.tparaMs + 0.3 * ms;
  if (window.GTX) GTX.mark(pg ? 'tpara' : 'notpara', {why: LEARN.why, ms: Math.round(ms)});
  const unchanged = !pg && LEARN.why === 'TeX lines: unchanged';
  // Only revert to the base page when the document text genuinely returned to that base page's exact
  // text (e.g. a typed letter was backspaced); an unrelated unchanged box/paragraph must never revert.
  if (unchanged && PV.pred[p] && PV.predAt && PV.predAt[p] !== seq && PV.predOrig && PV.predOrig[p] &&
      PV.srct && PV.srct[p] && PV.srct[p].text === ofText) {
    delete DL[PV.pred[p]]; delete PV.pred[p]; delete PV.predAt[p];
    PV.hashes[p] = PV.predOrig[p]; delete PV.predOrig[p];
    drawPage(p, true);
    if (PV.caret) { PV.caretStale = false; drawCaret(false); }
  }
  if (!pg) return;
  const put = (q, g) => {
    if (!PV.pred[q]) (PV.predOrig = PV.predOrig || {})[q] = PV.hashes[q];   // (the page it stands for)
    g.tparaSeq = seq;
    g.tparaText = ofText;
    g.tparaTex = tex;
    const key = 'pred' + (++PV.predN);
    DL[key] = g;
    if (PV.pred[q] && PV.pred[q] !== key) delete DL[PV.pred[q]];
    PV.pred[q] = key; PV.hashes[q] = key; (PV.predAt = PV.predAt || {})[q] = seq;
    drawPage(q, false, g.band);
  };
  const nx = pg.next;
  if (nx) delete pg.next;
  put(p, pg);
  if (nx) put(p + 1, nx);
  else if (PV.pred[p + 1] && PV.predAt[p + 1] !== seq && PV.predOrig && PV.predOrig[p + 1]) {
    // (an earlier key's lines went on there; this one's do not: the page after as it was)
    delete DL[PV.pred[p + 1]]; delete PV.pred[p + 1]; delete PV.predAt[p + 1];
    PV.hashes[p + 1] = PV.predOrig[p + 1]; delete PV.predOrig[p + 1];
    drawPage(p + 1, true);
  }
  if (PV.caret) { PV.caretStale = false; drawCaret(false); }
}

function pvRelayout() { pvBuild(); }

// TeX's page b replaces fast-view page a: if they hold the same glyphs and rules outside the
// band the fast-view redrew, only that band needs drawing again (returns it), else null
function sameOutside(a, b) {
  const bnd = a && (a.diff || a.band);
  if (!a || !b || !a.pred || !bnd) return null;
  const hasX = bnd.x0 !== undefined && bnd.x1 !== undefined;
  const band = hasX ? {y0: bnd.y0, y1: bnd.y1, x0: bnd.x0, x1: bnd.x1} : {y0: bnd.y0, y1: bnd.y1};
  const sig = (pg) => {
    let n = 0, s1 = 0, s2 = 0;
    for (const op of pg.ops) {
      if (op.t === 'x' || op.t === 'i') continue;
      if (!op.m && op.v >= band.y0 - 30 * 65536 && op.v <= band.y1 + 30 * 65536 &&
          (!hasX || (op.t === 'g' && op.h >= band.x0 && op.h <= band.x1))) continue;
      const k = (op.t === 'g' ? op.c * 131 + op.f : op.w) + Math.round(op.h / 6554) * 977 + Math.round(op.v / 6554) * 7919;
      n++; s1 = (s1 + k) % 2147483647; s2 = (s2 + (k % 65521) * (k % 65519)) % 2147483647;
    }
    return n + ':' + s1 + ':' + s2;
  };
  return sig(a) === sig(b) ? band : null;
}

// The view follows the caret (y on page p; none: the page's top). A caret just past an edge (arrow
// keys, a drag, typing at the bottom) moves the view at once, by as little as brings it back in; a
// caret at another place (Select all, a word in another file, a jump to a page) glides there in a
// short eased scroll, where it shows a third down the view. In view: no scroll.
function scrollToPage(p, y) {
  const el = pgEl(p), box = $('#pages'); if (!el || !box) return;
  const a = el.getBoundingClientRect(), b = box.getBoundingClientRect();
  const cur = PV.glide ? PV.glide.to : box.scrollTop;   // (where a glide on its way ends)
  const top = a.top + (y || 0) - (cur - box.scrollTop), bottom = top + 30, m = 30;
  if (top >= b.top + m && bottom <= b.bottom - m) return;
  if (top > b.top - b.height / 4 && bottom < b.bottom + b.height / 4) glideTo(box, cur + (top < b.top + m ? top - b.top - m : bottom - b.bottom + m));
  else glideTo(box, cur + top - b.top - b.height / 3);
}

// the pages' scroll position to `to`, as a spring that just does not bounce (critically damped): it
// speeds up, then slows down into place, in about a quarter second, near or far. A new place while on
// the way: it goes on there at the speed it has (a key held at the page's edge scrolls steadily, not
// in jerks). Scrolling by the user (wheel, touchpad, scrollbar) ends it: the browser's own scrolling
// is never taken over.
const GLIDE_W = 18;   // (1/s: settled in about 4.7/W s)
function glideTo(box, to) {
  to = Math.max(0, Math.min(box.scrollHeight - box.clientHeight, Math.round(to)));
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { PV.glide = null; box.scrollTop = to; return; }
  if (PV.glide) { PV.glide.to = to; return; }
  if (Math.abs(to - box.scrollTop) < 1) return;
  const g = PV.glide = {to, x: box.scrollTop, v: 0, at: box.scrollTop, t: performance.now()};
  const step = (t) => {
    if (PV.glide !== g) return;
    if (Math.abs(box.scrollTop - g.at) > 2) { PV.glide = null; return; }   // the user scrolled
    const dt = Math.min(0.05, Math.max(0, (t - g.t) / 1000)); g.t = t;
    for (let i = 0; i < 4; i++) {   // (small steps: steady at 20 fps too)
      const h = dt / 4;
      g.v += (GLIDE_W * GLIDE_W * (g.to - g.x) - 2 * GLIDE_W * g.v) * h;
      g.x += g.v * h;
    }
    if (Math.abs(g.to - g.x) < 0.5 && Math.abs(g.v) < 30) { box.scrollTop = g.to; PV.glide = null; return; }
    box.scrollTop = g.x; g.at = box.scrollTop;
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function pageScale(p) { const el = pgEl(p); const [w] = pageSize(p); return el ? el.clientWidth / w : 1; }

// ---------- source <-> page ----------
// source span of word k of page pg, in the open file (or null)
function locateLocal(pg, k) {
  const ws = pageWords(pg);
  if (ws[k] && ws[k].cont) k--;
  let loc = ws._loc;
  if (!loc) {
    const seq = [], kToPos = new Int32Array(ws.length);
    kToPos.fill(-1);
    for (let i = 0; i < ws.length; i++) {
      const w = ws[i];
      if (!w.cont && w.n) { kToPos[i] = seq.length; seq.push(w.n); }
    }
    loc = ws._loc = {seq, kToPos};
  }
  const pos = k >= 0 && k < ws.length ? loc.kToPos[k] : -1;
  if (pos < 0) return null;
  const seq = loc.seq, target = seq[pos];
  const bLen = Math.min(4, pos), aLen = Math.min(4, seq.length - 1 - pos);
  const toks = srcTokens();
  if (PV.tokIdxVer !== PV.tokVer) {   // where each word occurs in the source
    PV.tokIdx = new Map(); PV.tokIdxVer = PV.tokVer; PV.tokNs = toks.map(t => t.n);
    for (let i = 0; i < toks.length; i++) {
      const tn = toks[i].n, l = PV.tokIdx.get(tn);
      if (l) l.push(i); else PV.tokIdx.set(tn, [i]);
    }
  }
  const ns = PV.tokNs, nsLen = ns.length, cands = PV.tokIdx.get(target);
  if (!cands) return null;
  let bestScore = -1, bestI = -1, bestExt = -1;
  // (a tie -- the same words twice, a title and its shorter running head -- goes to the place whose
  // words go on longer as the page's do: up to 12 words after)
  const eLen = Math.min(12, seq.length - 1 - pos);
  const ext = (i) => {
    let e = 0;
    for (let d1 = aLen; d1 < eLen; d1++) {
      const w = seq[pos + 1 + d1];
      const lo = i + d1 + 1, hi = i + d1 + 4 > nsLen ? nsLen : i + d1 + 4;
      for (let q = lo; q < hi; q++) if (ns[q] === w) { e++; break; }
    }
    return e;
  };
  for (let ci = 0; ci < cands.length; ci++) {
    const i = cands[ci];
    if (toks[i].hid) continue;
    let score = 0;
    for (let d1 = 0; d1 < bLen; d1++) {
      const w = seq[pos - 1 - d1];
      const lo = i - d1 - 3 < 0 ? 0 : i - d1 - 3, hi = i - d1;
      for (let q = lo; q < hi; q++) if (ns[q] === w) { score++; break; }
    }
    for (let d1 = 0; d1 < aLen; d1++) {
      const w = seq[pos + 1 + d1];
      const lo = i + d1 + 1, hi = i + d1 + 4 > nsLen ? nsLen : i + d1 + 4;
      for (let q = lo; q < hi; q++) if (ns[q] === w) { score++; break; }
    }
    if (score > bestScore) { bestScore = score; bestI = i; bestExt = -1; }
    else if (score === bestScore && score > 0 && eLen > aLen) {
      if (bestExt < 0) bestExt = ext(bestI);
      const e = ext(i);
      if (e > bestExt) { bestI = i; bestExt = e; }
    }
  }
  // a lone digit or letter (a citation or footnote mark, a figure panel) needs strong context
  const need = target.length <= 1 || /^\d+$/.test(target) ? 3 : Math.min(2, bLen + aLen);
  if (bestI < 0 || bestScore < need) return null;
  return {start: toks[bestI].s, end: toks[bestI].e, k, i: bestI};
}

// source span of word k of page pg: by the page alignment, else by its neighbours
function wordSource(pg, k) {
  const al = alignPage(pg), toks = srcTokens();
  const i = al[k];
  if (i >= 0) return {start: toks[i].s, end: toks[i].e, k, i};
  return i === GEN ? null : locateLocal(pg, k);
}

// the words around word k, for the server to find it in another file
function context(pg, k) {
  const ws = pageWords(pg), kk = ws[k].cont && k > 0 ? k - 1 : k;
  const seq = ws.filter(x => !x.cont).map(x => x.n), pos = ws.slice(0, kk).filter(x => !x.cont).length;
  return {word: seq[pos], before: seq.slice(Math.max(0, pos - 4), pos), after: seq.slice(pos + 1, pos + 5)};
}

// the page word of token t; when the page has it more than once (a title repeated in a running
// head, a macro used twice): the one nearest the click (PV.nearHint) or else the caret
function pickK(pg, p, t) {
  const al = alignPage(pg);
  let k = al.indexOf(t);
  if (k < 0) return k;
  const ref = PV.nearHint && PV.nearHint.p === p ? PV.nearHint : PV.cd && PV.cd.p === p ? PV.cd : null;
  if (!ref) return k;
  // (a hyphenated word's second half has its token too, but is not another copy: the first half
  // stands for both)
  const ws = pageWords(pg);
  let j = k + 1;
  while ((j = al.indexOf(t, j)) >= 0 && ws[j].cont) j++;
  if (j < 0) return k;
  const dist = (w) => 4 * Math.abs(w.v - ref.v) + (ref.x < w.x0 ? w.x0 - ref.x : ref.x > w.x1 ? ref.x - w.x1 : 0);
  let bd = Infinity;
  for (let i = k; i < al.length; i++) {
    if (al[i] !== t || ws[i].cont) continue;
    const d = ws[i].hy && ws[i + 1] ? Math.min(dist(ws[i]), dist(ws[i + 1])) : dist(ws[i]);
    if (d < bd) { bd = d; k = i; }
  }
  return k;
}

function tokIndexAt(toks, offset) {
  let lo = 0, hi = toks.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (toks[m].e < offset) lo = m + 1; else hi = m; }
  return lo < toks.length ? lo : toks.length - 1;
}

// synchronous fast path for posOf when the expected page is already parsed
function posOfSync(offset, near) {
  const toks = srcTokens();
  const t = tokIndexAt(toks, offset);
  if (t < 0) return null;
  const tok = toks[t], p = near || 1;
  if (p >= 1 && p <= PV.pages) {
    const pg = pageNow(PV.hashes[p]);
    if (pg) {
      const k = pickK(pg, p, t);
      if (k >= 0) return {p, k, c: tokC(tok, offset), pg};
    }
  }
  return null;
}

// page position of a source offset: {p, k, c, pg}, searching the pages near `near`
async function posOf(offset, near) {
  const toks = srcTokens();
  const t = tokIndexAt(toks, offset);
  if (t < 0) return null;
  const tok = toks[t];
  const p0 = near || 1, order = [];
  for (let dp = 0; dp < PV.pages && order.length < 6; dp++)
    for (const p of [p0 + dp, p0 - dp]) if (p >= 1 && p <= PV.pages && !order.includes(p)) order.push(p);
  for (const p of order) {   // the page word aligned with this token
    const pg = pageNow(PV.hashes[p]) || await getPage(PV.hashes[p]); if (!pg) continue;
    const k = pickK(pg, p, t);
    if (k >= 0) return {p, k, c: tokC(tok, offset), pg};
  }
  for (let p = 1; p <= PV.pages; p++) {   // further away: pages at hand first
    if (order.includes(p)) continue;
    const pg = pageNow(PV.hashes[p]); if (!pg) continue;
    const k = pickK(pg, p, t);
    if (k >= 0) return {p, k, c: tokC(tok, offset), pg};
  }
  const before = toks.slice(Math.max(0, t - 4), t).map(x => x.n), after = toks.slice(t + 1, t + 5).map(x => x.n);
  for (const p of order) {
    const pg = pageNow(PV.hashes[p]) || await getPage(PV.hashes[p]); if (!pg) continue;
    const ws = pageWords(pg), al = alignPage(pg);
    let best = null;
    ws.forEach((w, k) => {
      if (w.cont || w.n !== tok.n || al[k] === GEN) return;
      const sb = [], sa = [];
      for (let j = k - 1; j >= 0 && sb.length < 7; j--) if (!ws[j].cont) sb.push(ws[j].n);
      for (let j = k + 1; j < ws.length && sa.length < 7; j++) if (!ws[j].cont) sa.push(ws[j].n);
      let score = 0;
      before.forEach(n => { if (sb.includes(n)) score++; });
      after.forEach(n => { if (sa.includes(n)) score++; });
      if (!best || score > best.score) best = {score, k};
    });
    if (best && best.score >= Math.min(2, before.length + after.length))
      return {p, k: best.k, c: tokC(tok, offset), pg};
  }
  return null;
}

// exact position of normalized character boundary c of word k: {x, y0, y1, v, f, w}
function xyOf(pg, k, c) {
  const ws = pageWords(pg);
  let w = ws[k];
  if (w.hy && c > w.n1 && ws[k + 1]) { c -= w.n1; w = ws[k + 1]; }
  const i = Math.max(0, Math.min(c, w.nx.length - 1));
  return {x: w.nx.length ? w.nx[i] : w.x0, y0: w.y0, y1: w.y1, v: w.v, line: w.line, f: w.f, w};
}

// ---------- caret stops ----------
// The places the caret can be on a page, by source offset: [{o, x, k (its word, for the line and
// height), gap (between words)}], sorted by o. A word's character boundaries; between two words,
// before and after each glyph the source shows as a character (punctuation, quotes, dashes), and
// after a command that printed glyphs (\cite{..} -> "[12]": one step). Markup the page does not
// show has none: an arrow key goes over it at once instead of seeming stuck.
const SHOWN_AS = [['---', '—'], ['--', '–'], ['``', '“'], ["''", '”'], ['`', '‘'], ["'", '’']];
// Match a printed word assembled from several source tokens (discretionary
// hyphenation), or from part of one token (stacked accents).
function wordFragments(w, sp, toks, text) {
  const chars=[...w.t], parts=[];
  if (!chars.length || w.ops.length!==chars.length || w.nx.length!==chars.length+1) return null;
  for (let i=0;i<chars.length;i++) {
    const so=srcOff(sp,w.ops[i]);
    if (so<0 || so<formulaIndex(text).bodyStart || mathSpan(text,so)) continue;
    const t=toks[tokIndexAt(toks,so+1)];
    if (!t || t.hid || so<t.s || so>=t.e) continue;
    const c=tokC(t,so);
    if (tokAt(t,c)!==so || t.n[c]!==normW(chars[i])) continue;
    parts[i]=[so,tokAt(t,c+1)];
    // Use this anchor for adjacent unlocated accents only when the spelling
    // and source token agree. A ligature repeats one glyph's source position.
    for (const dir of [-1,1]) {
      for (let j=i+dir,l=c+dir; j>=0 && j<chars.length && l>=0 && l<tokLen(t); j+=dir,l+=dir) {
        if ((w.ops[j]!==w.ops[i] && (w.ops[j].fi!=null || !t.m)) || normW(chars[j])!==t.n[l]) break;
        parts[j]=[tokAt(t,l),tokAt(t,l+1)];
      }
    }
    while (i+1<chars.length && w.ops[i+1]===w.ops[i] && parts[i+1]) i++;
  }
  for (let i=0;i<chars.length;i++) if (!parts[i] || (i && parts[i][0]<parts[i-1][1])) return null;
  return parts;
}
function pageStops(pg) {
  const text = docText();
  const st = srcSt(pg);
  if (pg.stops && pg.stops.text === text && (st === undefined || sameSt(pg.stops.st, st))) return pg.stops.list;
  const ws = pageWords(pg), al = alignPage(pg), toks = srcTokens(), list = [], sp = srcPg(pg);
  const ks = [], fragments=new Map();
  for (let k = 0; k < ws.length; k++) {
    const w=ws[k];
    if (al[k]>=0 && !w.cont) ks.push(k);
    if (!sp || al[k]>=0 || al[k]===GEN || !w.ops?.length) continue;
    const parts=wordFragments(w,sp,toks,text);
    if (!parts) continue;
    fragments.set(k,parts);
    for (let i=0;i<parts.length;i++) {
      const [a,b]=parts[i], s={k,v:w.v,y0:w.y0,y1:w.y1,gap:true};
      if (!i || a!==parts[i-1][1]) list.push({...s,o:a,x:w.nx[i]});
      list.push({...s,o:b,x:w.nx[i+1]});
    }
    for (const marks of [w.lead,w.after]) {
      if (!marks?.length) continue;
      const ink=marks.map(g=>({...g,k,so:srcOff(sp,g.op)})).filter(g=>g.so>=0);
      if (!ink.length) continue;
      const a=marks===w.lead ? ink[0].so : parts.at(-1)[1];
      const b=marks===w.lead ? parts[0][0] : ink.at(-1).so+Math.max(1,ink.at(-1).t.length);
      if (b>a && b-a<=300) gapStops(text.slice(a,b),a,ink,list);
    }
  }
  const nextTok = (ti, d) => { while (ti >= 0 && ti < toks.length && toks[ti].hid) ti += d; return ti >= 0 && ti < toks.length ? ti : -1; };
  if (ks.length && ws[ks[0]].lead) {
    // before the page's first word: a "(" or a quote that starts it (the source since the word before)
    const k0 = ks[0], t0 = toks[al[k0]], tp = nextTok(al[k0] - 1, -1), st = tp >= 0 ? toks[tp].e : 0;
    if (t0.s - st <= 300) gapStops(text.slice(st, t0.s), st, ws[k0].lead.map(g => Object.assign({k: k0, so: srcOff(sp, g.op)}, g)), list);
  }
  for (let q = 0; q < ks.length; q++) {
    const k = ks[q], w = ws[k], tok = toks[al[k]];
    for (let c = 0, n = tokLen(tok); c <= n; c++) { const g = xyOf(pg, k, c); list.push({o: tokAt(tok, c), x: g.x, v: g.v, y0: g.y0, y1: g.y1, k: c > (w.n1 || Infinity) ? k + 1 : k}); }
    // the source between this word and the page's next one, against the glyphs between them
    const k2 = q + 1 < ks.length ? ks[q + 1] : ws.length, t2 = k2 < ws.length ? toks[al[k2]] : null;
    // the glyphs in between: punctuation after words, and the characters of the words the
    // alignment did not place (a formula's letters, a citation's number)
    // (so: where TeX says a glyph comes from, in the text as it is now; -1: not known)
    const A = [], wl = w.hy ? k + 1 : k;
    const glyphs = (gs, u) => { for (const g of gs || []) A.push({t: g.t, x0: g.x0, x1: g.x1, v: g.v, y0: g.y0, y1: g.y1, k: u, so: srcOff(sp, g.op)}); };
    glyphs(ws[wl].after, wl);
    let G;
    if (t2 && t2.s > tok.e && t2.s - tok.e <= 2000) {
      for (let u = wl + 1; u < k2; u++) {
        const W = ws[u], cs = [...W.t];
        glyphs(W.lead, u);
        const ops = W.ops && W.ops.length === cs.length ? W.ops : null;
        if (!W.cont && W.nx.length === cs.length + 1) cs.forEach((ch, i) => A.push({t: ch, x0: W.nx[i], x1: W.nx[i + 1], v: W.v, y0: W.y0, y1: W.y1, k: u, so: ops ? srcOff(sp, ops[i]) : -1}));
        glyphs(W.after, u);
      }
      glyphs(ws[k2].lead, k2);
      // (more words in the source than the page shows here -- a page break, a running head placed
      // before the text: its letters are not these glyphs. Only the punctuation up to the next word)
      let nt = 0, nw = 0, first = -1;
      for (let ti = al[k] + 1; ti < al[k2]; ti++) if (!toks[ti].hid) { nt++; if (first < 0) first = ti; }
      for (let u = wl + 1; u < k2; u++) if (!ws[u].cont) nw++;
      G = text.slice(tok.e, nt > nw + 2 ? toks[first].s : t2.s);
    } else {
      // the page's last word, or the next one is earlier in the source (a float, a footnote): the
      // source after this word up to the next word, against its own punctuation
      const tn = nextTok(al[k] + 1, 1);
      let e = Math.min(text.length, tok.e + 300, tn >= 0 ? toks[tn].s : Infinity);
      const pb = text.indexOf('\n\n', tok.e); if (pb >= 0 && pb < e) e = pb;
      G = text.slice(tok.e, e);
    }
    if (A.length) gapStops(G, tok.e, A, list);
  }
  // an empty heading (\section{}): a stop in its braces, after its number -- its text is none and its
  // number TeX's own, so else the caret could not get into it (and none after its }: typing there
  // would not be in the heading)
  if (sp && /\{\s*\}/.test(text)) {
    const re = /\\(?:part|chapter|(?:sub)*section|(?:sub)?paragraph)\*?(?:\[[^\]\n]*\])?\{\s*\}/g;
    for (let m; (m = re.exec(text));) {
      const cs = m.index, z = cs + m[0].length - 1, q = text.lastIndexOf('{', z);
      let best = -1;
      for (let k = 0; k < ws.length; k++) {
        const w = ws[k]; if (al[k] >= 0 || !w.ops) continue;
        if (w.ops.some((op) => { const so = srcOff(sp, op); return so >= cs && so <= z + 1; })) best = k;
      }
      if (best < 0) continue;
      const w = ws[best], size = (w.y1 - w.v) / 0.25;
      // (the heading's line: no other stop in the command -- before \section, after its } -- the caret
      // there would type outside the heading)
      for (let i = list.length - 1; i >= 0; i--) if (list[i].o >= cs && list[i].o <= z + 1 && ws[list[i].k] && ws[list[i].k].line === w.line) list.splice(i, 1);
      list.push({o: q + 1, x: w.x1 + size, v: w.v, y0: w.y0, y1: w.y1, k: best, gap: true});   // (gap: a stop between tokens, gapStopAt)
    }
  }
  const elements = [], formulas = [], generated = [];
  if (sp) blockStops(pg, text, ws, al, sp, list, elements, formulas, generated);
  else if (pg.ops.some(op=>op.t==='i')) {
    const currentRoot=st && st.text===text && S.file===S.doc && st.path===LT.rel(S.file) &&
      !/\\(?:input|include|subfile|import|subimport)\s*\{/.test(text);
    addSourceObjects(pg,text,ws,null,[],list,elements,generated,currentRoot);
  }
  list.sort((a, b) => a.o - b.o);
  pg.stops = {text, list, st, elements, formulas, generated, fragments};
  return list;
}
// A class can print several words from the same command or repeat a heading in
// the contents. Only the glyphs mapped to that command are protected; the
// user's text inside its arguments and environment retains its ordinary stops.
const STRUCTURAL_LABEL = /\\(?:(begin|end)\s*\{([^}]+)\}|([A-Za-z]+))/y;
let theoremText, theoremNames;
function declaredTheorems(text) {
  if (theoremText === text) return theoremNames;
  theoremText = text; theoremNames = new Map();
  const pre = text.split('\\begin{document}',1)[0].replace(/(^|[^\\])%[^\n]*/g,'$1');
  for (const m of pre.matchAll(/\\newtheorem\*?\s*\{([^}]+)\}\s*(?:\[[^\]]*\]\s*)?\{([^{}]+)\}/g))
    theoremNames.set(m[1],m[2]);
  return theoremNames;
}
function generatedLabel(text, o) {
  if (text[o] !== '\\') return '';
  STRUCTURAL_LABEL.lastIndex = o;
  const m = STRUCTURAL_LABEL.exec(text); if (!m) return '';
  if (m[1] === 'begin') {
    if (m[2] === 'abstract') return 'abstract heading';
    if (m[2] === 'thebibliography') return 'bibliography heading';
    if (/^(?:theorem|lemma|proposition|corollary|definition|remark|proof)$/.test(m[2]) || declaredTheorems(text).has(m[2])) return 'theorem label';
  }
  if (m[1] === 'end' && MATH_ENVS.test(m[2])) return 'equation number';
  const name = m[3];
  if (name === 'tableofcontents') return 'table of contents';
  if (name === 'listoffigures' || name === 'listoftables') return 'list of captions';
  if (name === 'bibliography' || name === 'printbibliography') return 'bibliography';
  if (name === 'item') return 'list marker';
  if (name === 'bibitem') return 'bibliography label';
  if (name === 'footnote' || name === 'footnotemark' || name === 'footnotetext' || name === 'thanks') return 'footnote number';
  if (name === 'caption' || name === 'captionof') return 'caption label';
  if (name && SECT_CMD.test(name)) return 'section number';
  return '';
}
function generatedRegions(text, pg, ws, glyphs, stops, out) {
  const regions = new Map(), owners = new Map();
  for (const g of glyphs) {
    if (text[g.so] !== '\\') continue;
    if (!owners.has(g.so)) owners.set(g.so, generatedLabel(text,g.so));
    const label = owners.get(g.so);
    if (!label || rangeAtOffset(formulaIndex(text).literals,g.so)) continue;
    const key = g.k + ':' + g.so;
    const region = regions.get(key);
    if (region) {
      region.x0 = Math.min(region.x0,g.x0); region.x1 = Math.max(region.x1,g.x1);
      region.y0 = Math.min(region.y0,g.y0); region.y1 = Math.max(region.y1,g.y1);
    } else regions.set(key,{...g, o:g.so, label});
  }
  for (const region of regions.values()) {
    out.push(region);
    if (region.label !== 'theorem label') continue;
    // The title of a declared theorem sometimes has no source of its own.
    // Its declared words directly precede the number on the very same line.
    const env = /^\\begin\s*\{([^}]+)\}/.exec(text.slice(region.o,region.o+200))?.[1];
    const title = declaredTheorems(text).get(env);
    if (!title) continue;
    const words = title.trim().split(/\s+/), first = region.k-words.length;
    if (first < 0 || !words.every((t,i) => {
      const w=ws[first+i];
      return w.line===ws[region.k].line && w.t===t && w.ops.every(op=>op.fi==null);
    })) continue;
    for (let k=first;k<region.k;k++) out.push({...ws[k],k,o:region.o,label:region.label});
  }
  // Shipout can add a page numeral without reporting a source file at all.
  // Limit this fallback to the header/footer band, never a body or foreign-file glyph.
  ws.forEach((w,k) => {
    if ((w.line !== 0 && !w.eol) || (w.v > pg.h * .15 && w.v < pg.h * .80) ||
        !/^(?:\d+|[ivxlcdm]+)$/i.test(w.t) || !w.ops.length || w.ops.some(op => op.fi != null)) return;
    if (ws[k-1]?.line === w.line || ws[k+1]?.line === w.line) return;
    let offset = 0;
    if (stops.length) {
      offset = w.v < pg.h / 2 ? stops.reduce((m, s) => Math.min(m, s.o), Infinity) : stops.reduce((m, s) => Math.max(m, s.o), 0);
    }
    out.push({...w,k,o:offset,label:'page number'});
  });
}
function generatedAt(h) {
  pageStops(h.pg);
  return h.pg.stops.generated.find(r => h.x >= r.x0 && h.x <= r.x1 && h.y >= r.y0 && h.y <= r.y1);
}
// Stops a word processor has and the words do not give: after a displayed formula (after its last
// line's last glyph, its number: the caret after the display -- Enter there starts a new paragraph;
// disp: where a click puts it there, right of the formula), and in an empty list item (after its
// bullet or number, where its text would start)
const DISP_RE = /\\begin\{((?:equation|align|alignat|flalign|gather|multline|eqnarray|displaymath)\*?)\}|\\\[/g;
let objectIndex;
function sourceObjects(text) {
  if (objectIndex?.text===text) return objectIndex.items;
  const items=[], token=/\\string(?![A-Za-z@])\s*(\\(?:[A-Za-z@]+|[\s\S]))|\\includegraphics\*?(?![A-Za-z@])|\\[A-Za-z@]+|\\[\s\S]/g;
  for (let m; (m=token.exec(text));) {
    if (rangeAtOffset(formulaIndex(text).literals,m.index)) continue;
    if (m[1]) {
      const a=m.index, b=token.lastIndex;
      // Some text fonts attribute every printed glyph to the surrounding font command.
      const prefix=/\\(?:texttt|textrm|textsf|textnormal|emph|textbf|textit)\s*\{\s*$/.exec(text.slice(Math.max(0,a-100),a));
      const owner=prefix && /^\s*}/.test(text.slice(b)) ? a-prefix[0].length : a;
      items.push({a,b,owner,kind:'literal'});
    } else if (m[0]==='\\includegraphics' || m[0]==='\\includegraphics*') {
      const b=quantityEnd(text,token.lastIndex,1);
      if (b<0) continue;
      const path=text.slice(openOf(text,b-1)+1,b-1).trim().replace(/^\.\//,'');
      if (path && !/[\\{}]/.test(path)) items.push({a:m.index,b,path,kind:'image'});
      token.lastIndex=b;
    }
  }
  objectIndex={text,items};
  return items;
}
function addSourceObjects(pg,text,ws,sp,glyphs,list,elements,generated,currentRoot=false) {
  const objects=sourceObjects(text);
  if (!ws.length) return;
  const add=(o,r)=>{
    elements.push({...r,a:o.a,b:o.b});
    list.push({...r,o:o.a,x:r.x0,gap:true},{...r,o:o.b,x:r.x1,gap:true});
  };
  const owners=new Map();
  for (const o of objects) if (o.kind==='literal') {
    owners.set(o.owner,o); owners.set(o.a,o);
    owners.set(text.indexOf('\\',o.a+1),o);
  }
  const lines=new Map();
  for (const g of glyphs) {
    const o=owners.get(g.so);
    if (!o) continue;
    const key=o.a+':'+ws[g.k].line, record=lines.get(key);
    if (record) {
      const r=record.row;
      r.x0=Math.min(r.x0,g.x0); r.x1=Math.max(r.x1,g.x1);
      r.y0=Math.min(r.y0,g.y0); r.y1=Math.max(r.y1,g.y1);
    } else lines.set(key,{o,row:{...g}});
  }
  for (const {o,row} of lines.values()) add(o,row);
  const images=objects.filter(o=>o.kind==='image');
  const multipleFiles=Object.keys(pg.srcFiles || {}).length>1;
  for (let i=0;i<pg.ops.length;i++) {
    const op=pg.ops[i]; if (op.t!=='i') continue;
    const path=(op.path||'').replace(/^(?:\/doc\/|\.\/)/,'');
    let candidates=images.filter(o=>path===o.path || path.replace(/\.[^./]+$/,'')===o.path || path.endsWith('/'+o.path));
    // Image ops carry a filename but no source offset. The adjacent glyphs
    // disambiguate repeated filenames and copies typeset from included files.
    let anchor;
    if (!sp && !currentRoot) candidates=[];
    if (sp && (candidates.length>1 || multipleFiles)) {
      const neighbor=dir=>{
        for (let j=i+dir;j>=0 && j<pg.ops.length;j+=dir) {
          const g=pg.ops[j]; if (g.fi!=null) return g;
        }
      };
      const before=neighbor(-1),after=neighbor(1);
      const left=srcOff(sp,before), right=srcOff(sp,after);
      anchor=left>=0 ? left : right>=0 ? right : undefined;
      if ((before && before.fi!==sp.fi) || (after && after.fi!==sp.fi)) candidates=[];
      else candidates=candidates.filter(o=>(left<0 || o.a>left) && (right<0 || o.b<=right));
    }
    const {x0,x1,y0,y1}=imageBounds(op);
    const x=(x0+x1)/2,y=(y0+y1)/2, near=wordNear(pg,x,y);
    const k=near>=0 ? near : wordNearest(pg,x,y,()=>true);
    if (k<0) continue;
    const row={k,x0,x1,y0,y1,v:y1};
    if (candidates.length===1) add(candidates[0],row);
    else generated.push({...row,o:anchor ?? list.find(s=>s.k===k)?.o ?? 0,label:'image',image:true});
  }
}

function blockStops(pg, text, ws, al, sp, list, elements, formulas, generated) {
  const disp = /\\begin\{(?:equation|align|alignat|flalign|gather|multline|eqnarray|displaymath)|\\\[/.test(text);
  const item = /\\item(?:\[[^\]\n]*\])?[ \t]*\n[ \t]*(?:\\item|\\end|\n)/.test(text);
  // (the page's glyphs where TeX says they come from)
  const G = [], wordOfOp = new Map();
  ws.forEach((w, k) => {
    const add = (g) => { wordOfOp.set(g.op, k); const so = srcOff(sp, g.op); if (so >= 0) G.push({so, x0: g.x0, x1: g.x1, v: g.v, y0: g.y0, y1: g.y1, k}); };
    for (const g of w.lead || []) add(g);
    const cs = [...w.t];
    if (w.ops && w.ops.length === cs.length && w.nx && w.nx.length === cs.length + 1)
      w.ops.forEach((op, i) => { wordOfOp.set(op, k); const so = srcOff(sp, op); if (so >= 0) G.push({so, x0: w.nx[i], x1: w.nx[i + 1], v: w.v, y0: w.y0, y1: w.y1, k}); });
    for (const g of w.after || []) add(g);
  });
  addSourceObjects(pg,text,ws,sp,G,list,elements,generated);
  // A command may produce several glyphs (the brackets and digits of a citation).
  // Group their actual positions by command and rendered line.
  generatedRegions(text, pg, ws, G, list, generated);
  const byFormula = new Map();
  const addInk = (span, g, outline = false) => {
    const line = ws[g.k].line;
    let rows = byFormula.get(span);
    if (!rows) byFormula.set(span, rows = new Map());
    const row = rows.get(line);
    if (!row) {
      const first = {...g, span, x: g.x0, ink: []};
      rows.set(line, first); formulas.push(first);
    } else {
      row.x0 = Math.min(row.x0, g.x0); row.x1 = Math.max(row.x1, g.x1);
      row.y0 = Math.min(row.y0, g.y0); row.y1 = Math.max(row.y1, g.y1);
    }
    if (outline) rows.get(line).ink.push(g);
  };
  for (const g of G) {
    const span = mathSpan(text, g.so);
    if (span && g.so < span.e) addInk(span, g);
  }
  // TeX can emit a rule, accent or a whole math atom without source coordinates.
  // Assign an unmapped run only when its two source neighbours enclose exactly one formula.
  const spans = formulaIndex(text).spans;
  const between = (left, right) => {
    if (left < 0 || right <= left) return null;
    let lo = 0, hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid].b <= left) lo = mid + 1; else hi = mid;
    }
    const s = spans[lo];
    if (!s?.closed || s.a >= right || left >= s.e) return null;
    if (left < s.a && text.slice(left + 1, s.a).trim()) return null;
    if (right > s.b && text.slice(s.b, right).trim()) return null;
    return s;
  };
  // siunitx builds some unit glyphs without source coordinates at all. Assign
  // a run only if its immediate source neighbours delimit a single complete
  // quantity or belong to that same quantity's mapped numeric component.
  const quantityOwner = (left,right) => {
    if (right < left || right-left > 2000) return -1;
    let a=left;
    if (text[a] !== '\\') {
      a++;
      while (a<right && /[\s{}~]/.test(text[a])) a++;
    }
    const match = /^\\([A-Za-z]+)/.exec(text.slice(a,a+30));
    const args = match && QUANTITY_ARGS.get(match[1]);
    if (!args || rangeAtOffset(formulaIndex(text).literals,a)) return -1;
    const end=quantityEnd(text,a+match[0].length,args);
    if (end<0) return -1;
    return right===a || (right>=end && /^[\s{}~]*$/.test(text.slice(end,right))) ? a : -1;
  };
  const rawInk = (op, span, so) => {
    let v, x0, x1, y0, y1;
    if (op.t === 'r') {
      v = op.v; x0 = op.h; x1 = x0 + op.w; y1 = v; y0 = v - op.ht;
    } else {
      const fd = pg.fonts[op.f], gi = fd && glyphInfo(fd, op.c);
      if (!gi || gi.r < gi.l) return;
      v = op.Y; x0 = op.X + gi.l * op.sc; x1 = op.X + gi.r * op.sc;
      y0 = v + gi.top * op.sc; y1 = v + gi.bottom * op.sc;
    }
    const k = wordOfOp.get(op) ?? wordNear(pg, (x0 + x1) / 2, (y0 + y1) / 2);
    if (k < 0) return;
    const g = {k, v, x0, x1, y0, y1, so};
    if (span) { if (besideFormula(span, x0, x1)) addInk(span, g, true); }
    else G.push(g);
  };
  // (ink with no source of its own is the formula's only where it touches the formula's own glyphs
  // across: a radical sign, a fraction bar, a big delimiter do; lineno's line number in the margin --
  // TeX emits it between the line's text and the display that follows -- does not)
  const besideFormula = (span, x0, x1) => {
    const rows = byFormula.get(span);
    if (!rows || !rows.size) return true;
    let lo = Infinity, hi = -Infinity;
    for (const r of rows.values()) { lo = Math.min(lo, r.x0); hi = Math.max(hi, r.x1); }
    const pad = 6 * SP_PER_BP;
    return x1 >= lo - pad && x0 <= hi + pad;
  };
  {
    let left = -1;
    const pending = [];
    for (const op of pg.ops) {
      if (op.t !== 'g' && op.t !== 'r') continue;
      const so = srcOff(sp, op);
      if (so < 0) { if (left >= 0) pending.push(op); continue; }
      if (pending.length) {
        const span = between(left, so);
        const quantity = span ? -1 : quantityOwner(left,so);
        if (span) {
          for (const u of pending) rawInk(u, span, span.s);
        } else if (quantity>=0) {
          for (const u of pending) if (u.fi==null) rawInk(u,null,quantity);
        } else if (so > left && so - left <= 100) {
          // A few text commands (e.g. \aa{}) generate only unmapped outlines.
          const gap = text.slice(left + 1, so);
          const m = /^\s*\\([A-Za-z]+)(?:\{\})?\s*$/.exec(gap);
          const at = left + 1 + gap.indexOf('\\');
          if (m && CMDS.get(m[1])?.[1] === 't' && !rangeAtOffset(formulaIndex(text).literals, at))
            for (const u of pending) rawInk(u, null, at);
        }
        pending.length = 0;
      }
      const span = mathSpan(text, so);
      if (span && so < span.e) rawInk(op, span, so);
      else if (text[so] === '\\' && !wordOfOp.has(op)) rawInk(op, null, so);
      left = so;
    }
    for (const [span, rows] of byFormula) {
      const parts = [...rows.values()];
      const first = parts[0], last = parts[parts.length - 1];
      for (const [o,r,x] of [[span.a,first,first.x0], [span.s,first,first.x0],
                             [span.e,last,last.x1], [span.b,last,last.x1]]) {
        list.push({o, x, k:r.k, v:r.v, y0:r.y0, y1:r.y1, gap:true, formula:span});
      }
    }
  }
  const ranges = new Map(), command = /\\([A-Za-z@]+)\*?/y;
  for (const g of G) {
    if (text[g.so] !== '\\' || rangeAtOffset(formulaIndex(text).literals, g.so)) continue;
    let range = ranges.get(g.so);
    if (range === undefined) {
      command.lastIndex = g.so;
      const m = command.exec(text);
      range = null;
      if (m && QUANTITY_ARGS.has(m[1])) {
        const end=quantityEnd(text,command.lastIndex,QUANTITY_ARGS.get(m[1]));
        if (end>=0) range={a:g.so,b:end,rows:new Map()};
      } else if (m && (CMDS.has(m[1]) || (GEN_CMD.test(m[1]) && !/^(?:href|hyperref)$/.test(m[1])))) {
        let end = command.lastIndex;
        while (text[end] === '{' || text[end] === '[') {
          const close = text[end] === '{' ? closeOf(text, end) : text.indexOf(']', end + 1);
          if (close < 0) break;
          end = close + 1;
        }
        const letter=encodedLetter(text,g.so,1);
        range = {a: g.so, b: letter?.b ?? end, rows: new Map()};
      }
      ranges.set(g.so, range);
    }
    if (!range) continue;
    const line = ws[g.k].line, row = range.rows.get(line);
    if (row) {
      row.x0 = Math.min(row.x0, g.x0); row.x1 = Math.max(row.x1, g.x1);
      row.y0 = Math.min(row.y0, g.y0); row.y1 = Math.max(row.y1, g.y1);
    } else range.rows.set(line, {...g, a: range.a, b: range.b});
  }
  for (const range of ranges.values()) {
    if (!range) continue;
    const rows = [...range.rows.values()];
    elements.push(...rows);
    const first = rows[0], last = rows[rows.length - 1];
    const stop = (o, x, r) => list.push({o, x, k: r.k, v: r.v, y0: r.y0, y1: r.y1, gap: true});
    stop(range.a, first.x0, first); stop(range.b, last.x1, last);
  }
  if (!G.length || (!disp && !item)) return;
  // (by source offset: a display's or an item's glyphs found by bisection; only the source this
  // page shows is scanned -- a long document's other displays cost nothing)
  G.sort((u, w) => u.so - w.so);
  const minSo = G[0].so, maxSo = G[G.length - 1].so;
  const from = (o) => { let lo = 0, hi = G.length; while (lo < hi) { const m = (lo + hi) >> 1; if (G[m].so < o) lo = m + 1; else hi = m; } return lo; };
  const within = (a, b) => { const out = []; for (let i = from(a); i < G.length && G[i].so < b; i++) out.push(G[i]); return out; };
  if (disp) {
    DISP_RE.lastIndex = Math.max(0, minSo - 5000);
    for (let m; (m = DISP_RE.exec(text)) && m.index <= maxSo;) {
      if (escaped(text, m.index)) continue;
      const close = m[1] ? '\\end{' + m[1] + '}' : '\\]', ce = text.indexOf(close, m.index + m[0].length);
      if (ce < 0) continue;
      const be = ce + close.length;
      DISP_RE.lastIndex = be;
      if (be < minSo) continue;
      const gs = within(m.index, be);
      if (!gs.length) continue;
      // (its last row: the glyphs level with the one TeX made last -- the number, the closing comma)
      let last = gs[0]; for (const g of gs) if (g.so > last.so || (g.so === last.so && g.x1 > last.x1)) last = g;
      const row = gs.filter((g) => g.y1 >= last.y0 && g.y0 <= last.y1);
      let r = last; for (const g of row) if (g.x1 > r.x1) r = g;
      let xc = -Infinity, x0 = Infinity, y0 = Infinity, y1 = -Infinity;
      for (const g of gs) { if (g.so < ce) xc = Math.max(xc, g.x1); x0 = Math.min(x0, g.x0); y0 = Math.min(y0, g.y0); y1 = Math.max(y1, g.y1); }
      // (its column's right edge: the text lines just above and below it, in its column -- a click
      // in the next column is not after it)
      let xr = r.x1;
      const h = last.y1 - last.y0;
      for (const w of ws) if (w.x0 <= xc && w.x1 >= x0 && w.v > y0 - 3 * h && w.v < y1 + 3 * h) xr = Math.max(xr, w.x1);
      let ry0 = Infinity, ry1 = -Infinity; for (const g of row) { ry0 = Math.min(ry0, g.y0); ry1 = Math.max(ry1, g.y1); }
      list.push({o: be, x: r.x1, v: last.v, y0: ry0, y1: ry1, k: r.k, gap: true, disp: {y0, y1, xc, xr}});
    }
  }
  if (item) {
    const re = /\\item(?:\[[^\]\n]*\])?([ \t]*)(?=\n[ \t]*(?:\\item|\\end|\n))/g;
    re.lastIndex = Math.max(0, minSo - 200);
    const used = new Set();
    // (a line of the page with only generated words on it: a bullet with no text after it)
    const lone = (k) => {
      let j = k; while (j > 0 && ws[j - 1].line === ws[k].line) j--;
      for (; j < ws.length && ws[j].line === ws[k].line; j++) if (al[j] >= 0) return false;
      return true;
    };
    // (a bullet TeX does not say comes from the \item -- beamer's --: the first lone bullet below the
    // text before the item, above the text after it, at that text's left edge)
    const bulletOf = (m) => {
      const i0 = from(m.index), gP = i0 > 0 ? G[i0 - 1] : null; if (!gP) return null;
      const i1 = from(m.index + m[0].length), gN = i1 < G.length ? G[i1] : null;
      if (!gN && text.slice(gP.so, m.index).replace(/\\item(?:\[[^\]\n]*\])?|\s/g, '').length > 4) return null;
      // (the item text's left edge: on the line before -- after, when the list starts here)
      // (the list starts here: the next item's when that is in this list; else indented from the line before)
      const starts = /\\begin\{/.test(text.slice(gP.so, m.index));
      const ref = starts && gN && !/\\(?:begin|end)\{/.test(text.slice(m.index, gN.so)) ? gN : gP;
      const h = gP.y1 - gP.y0, ln = ws[ref.k].line, ind = starts && ref === gP ? 4 * h : 0;
      let j = ref.k; while (j > 0 && ws[j - 1].line === ln) j--;
      while (j < ws.length && ws[j].line === ln && al[j] < 0) j++;
      const tx = j < ws.length && ws[j].line === ln ? ws[j].x0 : ws[ref.k].x0;
      let best = -1;
      for (let k = 0; k < ws.length; k++) {
        const u = ws[k];
        if (al[k] >= 0 || used.has(k) || u.v <= gP.v + 0.5 * h || (gN ? u.v >= gN.v - 0.5 * h : u.v > gP.v + 8 * h)) continue;
        if (u.x1 > tx + ind + 0.5 * h || u.x0 < tx - 6 * h || !lone(k)) continue;
        if (best < 0 || u.v < ws[best].v) best = k;
      }
      if (best < 0) return null;
      used.add(best);
      const u = ws[best];
      return {x1: u.x1, v: u.v, y0: u.y0, y1: u.y1, k: best};
    };
    for (let m; (m = re.exec(text)) && m.index <= maxSo + 500;) {
      if (escaped(text, m.index) || inComment(text, m.index)) continue;
      const lab = within(m.index, m.index + m[0].length).filter((g) => al[g.k] < 0);   // (its bullet: made by \item)
      let b = lab.length ? lab[0] : bulletOf(m);
      if (!b) continue;
      for (const g of lab) if (g.x1 > b.x1) b = g;
      // (its text would start where another item's does: as far from its own label)
      let gap = (b.y1 - b.y0) * 0.5;
      for (let k = 0; k + 1 < ws.length; k++) if (al[k] < 0 && al[k + 1] >= 0 && ws[k].t === ws[b.k].t && ws[k + 1].line === ws[k].line && k !== b.k) { gap = ws[k + 1].x0 - ws[k].x1; break; }
      list.push({o: m.index + m[0].length, x: b.x1 + gap, v: b.v, y0: b.y0, y1: b.y1, k: b.k, gap: true});
    }
  }
}

// commands that print no glyph of their own (\left: its delimiter is the next source character)
const NO_GLYPH = new Set(['begin', 'end', 'centering', 'raggedright', 'raggedleft', 'bf', 'it', 'em', 'rm', 'sf', 'tt', 'sc', 'sl', 'up', 'md', 'normalfont',
  'tiny', 'scriptsize', 'footnotesize', 'small', 'normalsize', 'large', 'Large', 'LARGE', 'huge', 'Huge', 'par', 'newline', 'linebreak',
  'pagebreak', 'newpage', 'clearpage', 'vfill', 'hfill', 'smallskip', 'medskip', 'bigskip', 'label', 'index', 'nonumber', 'notag', 'protect', 'hspace', 'vspace', 'quad', 'qquad', 'noindent', 'left', 'right', 'middle', 'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr', 'biggl', 'biggr', 'displaystyle', 'textstyle', 'scriptstyle', 'limits', 'nolimits', 'phantom', 'hphantom', 'vphantom', 'nobreak', 'allowbreak', 'relax', 'ignorespaces', 'xspace']);
const SAME_GLYPH = {'-': '−', '*': '∗', "'": '′', '’': '′'};   // (in a formula: a minus, an asterisk, a prime)
// (A's glyphs may say where TeX took them from (so, an offset of the text; -1: not known): a command's
// glyphs are then the ones from it, a character's glyph the one from it, and a command whose glyphs
// come from its arguments (\frac{a}{b}, \textbf{x}) has stops inside them)
function gapStops(G, base, A, list) {
  const same = (t, g) => g === t || SAME_GLYPH[t] === g;
  const inG = (so) => so >= base && so < base + G.length;   // (from this gap: else not to go by)
  const lit = (i) => {   // the next source character that may show, from i: [index, its glyph text, length]
    for (; i < G.length; i++) {
      const ch = G[i];
      if (/\s/.test(ch) || ch === '~' || ch === '{' || ch === '}' || ch === '$' || ch === '^' || ch === '_' || ch === '&') continue;
      if (ch === '%') { while (i < G.length && G[i] !== '\n') i++; continue; }
      if (ch === '\\' && /[\s,;:!\/@]/.test(G[i + 1] || '')) { i++; continue; }   // (a space: \ , \, ...)
      if (ch === '\\') return '%&#$_{}'.includes(G[i + 1]) ? [i, G[i + 1], 2] : [i, null, 0];   // (\% shows a %)
      for (const [s, t] of SHOWN_AS) if (G.startsWith(s, i)) return [i, t, s.length];
      return [i, ch, 1];
    }
    return [G.length, null, 0];
  };
  // a stop before glyph a at source index i, unless one is there already (the end of what came before)
  const before = (i, a) => { if (!list.length || list[list.length - 1].o !== base + i) list.push(stopAt(base + i, A[a].x0, A[a])); };
  // (a stop has its glyph's own baseline and height: a "(" after a subscript is not one)
  const stopAt = (o, x, g) => ({o, x, v: g.v, y0: g.y0, y1: g.y1, k: g.k, gap: true});
  let si = 0, ai = 0, from = -1, miss = 0;   // from: where commands that left their glyphs to the next one start (\alpha\beta)
  while (si < G.length && ai < A.length) {
    const [i, t, n] = lit(si);
    if (i >= G.length) break;
    if (G[i] === '\\' && t === null) {
      // a command with its [..] and {..} arguments
      let e = i + 1;
      if (/[A-Za-z@]/.test(G[e] || '')) { while (e < G.length && /[A-Za-z@]/.test(G[e])) e++; if (G[e] === '*') e++; }
      else e++;
      const nameEnd = e;
      for (;;) {
        if (G[e] === '[') { const j = G.indexOf(']', e); e = j < 0 ? G.length : j + 1; }
        else if (G[e] === '{') {
          let d = 0, j = e;
          for (; j < G.length; j++) { if (G[j] === '\\') { j++; continue; } if (G[j] === '{') d++; else if (G[j] === '}' && --d === 0) break; }
          e = j >= G.length ? G.length : j + 1;
        } else break;
        if (e >= G.length) break;
      }
      if (e >= G.length) break;   // (its argument goes on into the next word: \textbf{...)
      // the glyphs it printed: up to the one that shows the next source character. Unsure (that
      // character not on the page; another command next, as \LaTeX\ or two Greek letters): none --
      // the next command takes them, or no stop (better none than one put elsewhere)
      const [i2, t2] = lit(e), name = G.slice(i + 1, e).match(/^[A-Za-z@]*/)[0];
      let j = ai;
      const open = A[ai] && (A[ai].t === '[' || A[ai].t === '('), close = open && (A[ai].t === '[' ? ']' : ')');
      if (NO_GLYPH.has(name) || !name) { si = e; continue; }
      const so = A[ai] ? A[ai].so : -1;
      if (so === base + i) {   // (its glyphs: the ones TeX says it made)
        j = ai; while (j < A.length && A[j].so === so) j++;
        // An atomic citation/reference command (e.g. \citep[see][p.~4]{k1,k2}) prints its
        // optional notes and bibliography text as one field; consume all its glyphs so
        // trailing punctuation after the command still gets its stop.
        if (FIELD_CMD.test(name) && !/^(?:url|href|footnotemark)$/.test(name)) {
          let d = open ? 0 : -1;
          for (let q = ai; q < A.length; q++) {
            const qso = A[q].so;
            if (inG(qso) && qso >= base + e) break;
            if (open) { if (A[q].t === A[ai].t) d++; else if (A[q].t === close && d > 0) d--; }
            j = q + 1;
            if (open && d === 0) {
              let more = false;
              for (let r = q + 1; r < A.length && r < q + 16; r++) {
                if (A[r].so >= base + i && A[r].so < base + e) { more = true; break; }
              }
              if (!more) break;
            }
          }
          before(i, ai);
          list.push(stopAt(base + e, A[j - 1].x1, A[j - 1]));
          from = -1; ai = j; si = e;
          continue;
        }
        // (its arguments show too -- "[" a "]" --: on into them, no stop between its name and them)
        let args = false;
        for (let q = j; q < A.length && q < j + 40 && !args; q++) args = A[q].so > so && A[q].so < base + e;
        before(i, ai);
        if (args) { ai = j; si = nameEnd; from = -1; continue; }
        list.push(stopAt(base + e, A[j - 1].x1, A[j - 1]));
        from = -1; ai = j; si = e;
        continue;
      }
      if (inG(so) && so > base + i) {   // (it made none: its arguments did, or what follows)
        si = so < base + e ? nameEnd : e;
        continue;
      }
      if (open && e > nameEnd && /cite|ref/i.test(name)) {   // (a citation's "[1, 2]": to its closing bracket)
        let d = 0, shut = false;
        for (j = ai; j < A.length && j < ai + 40; j++) { if (A[j].t === A[ai].t) d++; else if (A[j].t === close && --d === 0) { j++; shut = true; break; } }
        if (!shut) j = ai;
      } else if (t2 !== null) { while (j < A.length && j < ai + 12 && !same(t2, A[j].t)) j++; if (j >= A.length || !same(t2, A[j].t)) j = ai; }
      else j = i2 >= G.length ? A.length : ai;
      if (j > ai) {
        before(from >= 0 ? from : i, ai);
        list.push(stopAt(base + e, A[j - 1].x1, A[j - 1]));
        from = -1;
      } else if (from < 0 && t2 === null && i2 < G.length) from = i;
      ai = j; si = e;
      continue;
    }
    // a character: the glyph that shows it (a few on at most: a mark TeX added)
    // (TeX says which: that one; or that the next glyph comes from further on: this one shows none)
    let j = ai, hit = false;
    for (let q = ai; q < A.length && q < ai + 3 && !hit; q++) if (A[q].so === base + i) { j = q; hit = true; }
    if (!hit && inG(A[ai].so) && A[ai].so > base + i) { si = i + n; continue; }
    if (!hit) while (j < A.length && j < ai + 3 && !same(t, A[j].t)) j++;
    from = -1;
    if (j < A.length && (hit || same(t, A[j].t))) {
      before(i, j);
      list.push(stopAt(base + i + n, A[j].x1, A[j]));
      ai = j + 1; miss = 0;
    } else if (++miss > 4) break;   // (the source is not what these glyphs show)
    si = i + n;
  }
}

// a stop between words at offset o (as pageStops), near page `near`: {p, s, pg}. ti: the token at o
// if o is in or at the edge of one -- then only where that token is not placed on the page (a
// formula's letter). Several (a title in a running head too): the one nearest the click or caret.
function gapStopAt(o, near, ti = -1) {
  const ref = PV.nearHint || PV.cd;
  // o between tokens with no stop of its own (after the "}" of z_{i_1}, in \cite{..}'s markup):
  // the last stop before it since the previous token ended -- markup that shows nothing draws where
  // what came before it ends
  let low = -1;
  if (ti < 0) { const toks = srcTokens(), t = tokIndexAt(toks, o); low = t > 0 ? toks[t - 1].e : 0; }
  const dist = (s, p) => ref && ref.p === p ? 4 * Math.abs(s.v - ref.v) + Math.abs(s.x - ref.x) : 0;
  for (const p of [near, near - 1, near + 1]) {
    if (!p || p < 1 || p > PV.pages) continue;
    const pg = pageNow(PV.hashes[p]); if (!pg) continue;
    if (ti >= 0 && alignPage(pg).indexOf(ti) >= 0) return null;
    const L = pageStops(pg);
    if (!L.length) continue;
    let lo = 0, hi = L.length, best = null, bd = Infinity;
    while (lo < hi) { const m = (lo + hi) >> 1; if (L[m].o < o) lo = m + 1; else hi = m; }
    for (let i = lo; i < L.length && L[i].o === o; i++) {
      const s = L[i];
      if (!s.gap) continue;
      const d = dist(s, p);
      if (d < bd) { bd = d; best = s; }
    }
    if (best && (ti < 0 || alignPage(pg).indexOf(ti) < 0)) return {p, s: best, pg};
    if (!best && low >= 0 && lo > 0 && L[lo - 1].o >= low) {
      const o2 = L[lo - 1].o;
      for (let i = lo - 1; i >= 0 && L[i].o === o2; i--) { const d = dist(L[i], p); if (d < bd) { bd = d; best = L[i]; } }
      return {p, s: best, pg};
    }
    if (o >= L[0].o && o <= L[L.length - 1].o) return null;   // (in this page's text: not on the others)
  }
  return null;
}

// where offset o is drawn (as drawCaret does): {p, pg, k (its word), x, v, y0, y1}
async function placeOf(o, near) {
  const toks = srcTokens(), ti = tokIndexAt(toks, o), tk = toks[ti];
  const gs = gapStopAt(o, near || 1, tk && tk.s <= o && o <= tk.e ? ti : -1);
  if (gs) return {p: gs.p, pg: gs.pg, k: gs.s.k, x: gs.s.x, v: gs.s.v, y0: gs.s.y0, y1: gs.s.y1, gap: true};
  const pos = posOfSync(o, near) || await posOf(o, near);
  if (!pos) return null;
  const g = xyOf(pos.pg, pos.k, pos.c), ws = pageWords(pos.pg);
  return {p: pos.p, pg: pos.pg, k: g.w === ws[pos.k] ? pos.k : pos.k + 1, x: g.x, v: g.v, y0: g.y0, y1: g.y1, pos};
}

// During a repaint, the old page has no stops for a newly inserted reference
// or the text just typed beside it. Use the current source for those stops only.
function pendingReferenceStop(text, o, page, dir = 0) {
  const st = PV.srct?.[page];
  if (!st || typeof st.text !== 'string' || st.path !== LT.rel(S.file)) return null;
  const change = textShift(st.text, text);
  if (!change) return null;
  const start = o > 0 ? text.lastIndexOf('\n', o-1) + 1 : 0;
  const newline = text.indexOf('\n', o), end = newline < 0 ? text.length : newline;
  const changedEnd = change.E + change.d;
  if (end < change.P || start > changedEnd) return null;
  const refs = /\\(?:eqref|ref)\*?[ \t]*\{[^{}\\%\n]+\}/g;
  for (const m of text.slice(start,end).matchAll(refs)) {
    const a = start+m.index, b = a+m[0].length;
    if (escaped(text,a) || inComment(text,a) || rangeAtOffset(formulaIndex(text).literals,a)) continue;
    if (a <= changedEnd && b >= change.P) {
      if (!dir && (a === o || b === o)) return {a,s:a,e:b,b};
      if (dir > 0 && a === o) return b;
      if (dir < 0 && b === o) return a;
    }
    const ch = dir < 0 ? o-1 : o;
    if (!dir || ch < change.P || ch >= changedEnd) continue;
    const edge = ch < a ? a : b;
    if (ch >= a && ch < b) continue;
    const between = text.slice(Math.min(edge,ch),Math.max(edge,ch+1));
    if (/[\\{}$%&#^_~\n]/.test(between)) continue;
    const step = dir < 0 ? /[\uDC00-\uDFFF]/.test(text[ch]) : text.codePointAt(ch)>0xffff;
    return o + dir*(step ? 2 : 1);
  }
  return null;
}

// Left/Right: the next stop (dir 1) or the one before (-1) that shows somewhere else than the
// caret now -- on its page, else the pages after (before) it: the pages in between may show
// another file's text (\input{authors}); without stops, a character (as before)
async function arrowTarget(dir) {
  const o = PV.caret.offset, cd = PV.cd, pt = 65536, text = docText();
  const pending = pendingReferenceStop(text,o,PV.caret.p,dir);
  if (pending !== null) return pending;
  if (!cd) return o + dir;
  const m0 = inMath(text, o);
  // (empty paragraphs -- paraGap --: Right from the text before into the first, on to the next; Left
  // from the text after into the last, back to the one before -- past the edge ones: the next stop)
  const gp = paraGap(text, o);
  if (gp && gp.n) {
    if (dir > 0 && gp.i < gp.n) return slotOff(gp, gp.i + 1);
    if (dir < 0 && gp.i > 1) return slotOff(gp, gp.i - 1);
  }
  // (out of a formula: just past its edge -- \) or $ --, not on at the next stop beyond it, which
  // may be the next paragraph's first word)
  const sp = m0 ? mathSpan(text, o) : null;
  const out = (t) => sp && dir > 0 && t > sp.b ? sp.b : sp && dir < 0 && t < sp.a ? sp.a : t;
  const at = (s, q) => Math.abs(s.x - q.x) <= 0.3 * pt && Math.abs(s.v - q.v) <= 0.3 * pt;
  const next = async (p) => {   // page p's next stop (dir) shown elsewhere than the caret
    if (p < 1 || p > PV.pages) return null;
    const pg = pageNow(PV.hashes[p]) || await getPage(PV.hashes[p]); if (!pg) return null;
    // of an offset shown twice (a title in the running head, an equation set twice), the copy
    // nearest the caret: where it would be drawn
    const L = [], all = pageStops(pg);
    for (let i = 0; i < all.length;) {
      let b = all[i], bd = Infinity, j = i;
      for (; j < all.length && all[j].o === all[i].o; j++) {
        const d = p === cd.p ? 4 * Math.abs(all[j].v - cd.v) + Math.abs(all[j].x - cd.x) : j - i;
        if (d < bd) { bd = d; b = all[j]; }
      }
      L.push(b); i = j;
    }
    // (a stop where the caret is drawn counts when it is the other side of a formula's edge: the
    // end of $..x$ and just after it look the same, but only after it is typing text again)
    const elsewhere = (s) => p !== cd.p || !at(s, cd) || inMath(text, s.o) !== m0;
    if (dir > 0) { for (const s of L) if (s.o > o && elsewhere(s)) return s; return null; }
    for (let i = L.length - 1; i >= 0; i--) {
      if (!(L[i].o < o && elsewhere(L[i]))) continue;
      // (\emph{word}, : "word|" inside the \emph, as Right -- but not back over a formula's edge:
      // from "$x$, y" Left stops after the formula, as Right does)
      while (i > 0 && at(L[i - 1], L[i]) && inMath(text, L[i - 1].o) === inMath(text, L[i].o)) i--;
      return L[i];
    }
    return null;
  };
  // the nearest in the source on the caret's page and its neighbours: a running head or a float on
  // this page is further away than the text going on on the next page
  // Source can contain unprinted equations (e.g. conditional text), and an input
  // file can occupy several intervening pages. Select only math drawn on the target page.
  const destination = (stop, p) => {
    const target = out(stop.o), first = nextFormula(text, o, dir);
    if (!first || (dir > 0 ? target < first.a : target > first.b)) return target;
    let nearest;
    for (const {span} of pageNow(PV.hashes[p])?.stops?.formulas || []) {
      // Stepping over visible punctuation/delimiters to reach a formula's exterior
      // (e.g., Right across "(" in "($x$)" or Left across "." in "$x$.") stops at
      // that boundary first; whitespace/ties/braces enter the formula in one step.
      const crosses = dir > 0
        ? o < span.b && (span.a < target || (span.a === target && (o === span.a || /[\s~{}]/.test(text[span.a - 1] || ''))))
        : o > span.a && (span.b > target || (span.b === target && (o === span.b || /[\s~{}]/.test(text[span.b] || ''))));
      if (crosses && (!nearest || (dir > 0 ? span.a < nearest.a : span.b > nearest.b))) nearest = span;
    }
    return nearest ? {span: nearest, p} : target;
  };
  let best = null, page = cd.p;
  for (const p of [cd.p, cd.p + dir, cd.p - dir]) {
    const s = await next(p);
    if (s && (!best || (dir > 0 ? s.o < best.o : s.o > best.o))) { best = s; page = p; }
  }
  if (best) return destination(best, page);
  // the pages after those may show another file's text; none further on any
  // page: this file shows nothing more that way -- to its end (start) at once
  for (let p = cd.p + 2 * dir; p >= 1 && p <= PV.pages; p += dir) {
    const s = await next(p); if (s) return destination(s, p);
  }
  return out(o);
}

// ---------- what changed since the last commit ----------
// PV.head: {file, text (null: a new file), v}; changedToks(): the srcTokens indices changed
// relative to it (words inserted or replaced, and words next to a deletion), by a Myers diff
// over words and punctuation.
// (a diff -- S.base, a commit: what changed since that commit instead)
// (a range of commits -- S.base the one before the oldest, rev^, S.baseTo the newest --: what those
// commits changed that the text still has, PV.head.to the newest's text: the words changed since
// S.base, but not since S.baseTo)
async function pvLoadHead() {
  if (!S.repo || !S.file) return;
  const file = S.file, base = S.base || null, to = base && S.baseTo || null, repo = S.repo;
  const get = (rev) => api('/api/git/head?' + new URLSearchParams({repo, path: file, rev}));
  const [r, rt] = await Promise.all([get(base || 'HEAD'), to ? get(to) : null]);
  if (file !== S.file || repo !== S.repo || (S.base || null) !== base || ((base && S.baseTo) || null) !== to) return;
  if (rt && !rt.ok) {   // (no marks rather than another comparison's)
    if (PV.head) { PV.head = null; PV.chg = null; for (let p = 1; p <= PV.pages; p++) if (visible(p) && PV.drawn[p]) drawMarks(p); }
    if (typeof showBase === 'function') showBase(null, (rt.d && rt.d.error) || 'that commit cannot be read');
    return;
  }
  if (!r.ok) {
    // (no marks rather than ones since another commit than the bar says)
    if (PV.head && (base || PV.head.commit)) { PV.head = null; PV.chg = null; for (let p = 1; p <= PV.pages; p++) if (visible(p) && PV.drawn[p]) drawMarks(p); }
    if (base && typeof showBase === 'function') showBase(null, (r.d && r.d.error) || 'that commit cannot be read');
    return;
  }
  PV.headV = (PV.headV || 0) + 1;
  PV.head = {file, text: r.d.content, v: PV.headV, commit: base ? r.d.commit : null,
             to: rt ? {file, text: rt.d.content, v: PV.headV, commit: rt.d.commit} : null};
  if (typeof showBase === 'function') showBase(PV.head.commit);
  PV.chg = null;
  for (let p = 1; p <= PV.pages; p++) if (visible(p) && PV.drawn[p]) drawMarks(p);
}

function richTokens(text, off = 0) {
  const out = [];
  for (const m of text.matchAll(/[\p{L}\p{N}]+|\S/gu)) out.push({t: m[0], s: off + m.index, e: off + m.index + m[0].length});
  return out;
}

// Myers' diff of a and b (arrays of strings): the matched index pairs [[i, j], ...] in order;
// null if they differ in more than maxD tokens
function myers(a, b, maxD) {
  const N = a.length, M = b.length, off = N + M + 1;
  const v = new Int32Array(2 * off + 2);
  const trace = [];
  let found = -1;
  for (let d = 0; d <= maxD && found < 0; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < N && y < M && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= N && y >= M) { found = d; break; }
    }
  }
  if (found < 0) return null;
  const pairs = [];
  let x = N, y = M;
  for (let d = found; d > 0; d--) {
    const tv = trace[d], at = (k) => tv[k + d + 1];   // v before step d, window -d-1..d+1
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const pk = down ? k + 1 : k - 1, px = at(pk), py = px - pk;
    while (x > px && y > py) { x--; y--; pairs.push([x, y]); }
    x = px; y = py;
  }
  while (x > 0 && y > 0) { x--; y--; pairs.push([x, y]); }
  return pairs.reverse();
}

// the changes since the last commit: [{ns, ne: range in the current text, os, oe: range in
// the committed text, add: new words, del: removed words}], from the gaps between matched
// words and punctuation (whitespace between them included, so a revert is exact)
// (H: PV.head, or the text it is compared with -- PV.head.to, the newest commit of a range)
function hunks(H = PV.head) {
  if (!S.view || !H || H.file !== S.file || H.text === null) return null;
  srcTokens();
  if (H.hk && H.hk.for === PV.tokText) return H.hk.list;
  const old = H.text, cur = PV.tokText;
  if (old === cur) { H.hk = {for: cur, list: []}; return H.hk.list; }
  const A = H.toks || (H.toks = richTokens(old));
  // skip identical character prefix/suffix so only the changed middle of cur is regex-tokenized
  const minLen = Math.min(old.length, cur.length);
  let cp = 0;
  while (cp < minLen && old.charCodeAt(cp) === cur.charCodeAt(cp)) cp++;
  let cs = 0;
  while (cs < minLen - cp && old.charCodeAt(old.length - 1 - cs) === cur.charCodeAt(cur.length - 1 - cs)) cs++;
  let lo = 0, hi = A.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (A[m].e < cp) lo = m + 1; else hi = m; }
  let p0 = lo;
  const oldSuf = old.length - cs;
  lo = p0; hi = A.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (A[m].s <= oldSuf) lo = m + 1; else hi = m; }
  let a1 = lo;
  const shift = cur.length - old.length;
  const ns0 = p0 > 0 ? A[p0 - 1].e : 0;
  const ne0 = a1 < A.length ? A[a1].s + shift : cur.length;
  const Bmid = richTokens(cur.slice(ns0, ne0), ns0);
  let b0 = 0, b1 = Bmid.length;
  while (p0 < a1 && b0 < b1 && A[p0].t === Bmid[b0].t) { p0++; b0++; }
  while (a1 > p0 && b1 > b0 && A[a1 - 1].t === Bmid[b1 - 1].t) { a1--; b1--; }
  const mid = myers(A.slice(p0, a1).map(t => t.t), Bmid.slice(b0, b1).map(t => t.t), 3000);
  let list = [];
  if (mid) {
    const aEnd = (i) => i < 0 ? 0 : A[i].e;
    const aStart = (i) => i < A.length ? A[i].s : old.length;
    const bEnd = (j) => j >= 0 ? Bmid[j].e : (p0 > 0 ? A[p0 - 1].e : 0);
    const bStart = (j) => j < Bmid.length ? Bmid[j].s : (a1 < A.length ? A[a1].s + shift : cur.length);
    let pa = p0 - 1, pb = b0 - 1;
    const emit = (i, j) => {
      if (i > pa + 1 || j > pb + 1) {
        const ns = bEnd(pb), ne = bStart(j);
        const os = aEnd(pa), oe = aStart(i);
        list.push({ns, ne, os, oe, add: j - pb - 1, del: i - pa - 1, old: old.slice(os, oe)});
      }
      pa = i; pb = j;
    };
    for (let m = 0; m < mid.length; m++) emit(p0 + mid[m][0], b0 + mid[m][1]);
    emit(a1, b1);
  } else list = null;
  H.hk = {for: cur, list};
  return list;
}

// srcTokens index -> index into hunks() of every word that changed (new or replaced words;
// for a pure deletion the words on both sides)
function sameChgKeys(a, b) {
  if (!a || !b || a.size !== b.size) return false;
  for (const k of a.keys()) if (!b.has(k)) return false;
  return true;
}
function scheduleChanges() {
  if (PV.chgSched) return;
  PV.chgSched = setTimeout(() => {
    PV.chgSched = null;
    if (!S.view) return;
    const busy = PV.lastKey && performance.now() - PV.lastKey < 400;
    if (busy) { scheduleChanges(); return; }
    // (the diff -- 20-40 ms on a long document -- when the page's thread is idle: a key typed just
    // then does not wait for it)
    const work = () => {
      if (!S.view) return;
      if (PV.lastKey && performance.now() - PV.lastKey < 400) { scheduleChanges(); return; }
      const prev = PV.chg && PV.chg.for === PV.tokText && PV.head && PV.chg.hv === PV.head.v ? PV.chg.map : null;
      const next = changedToks();
      if (prev && next && sameChgKeys(prev, next)) return;
      for (let p = 1; p <= PV.pages; p++) if (visible(p) && PV.drawn[p]) drawMarks(p);
    };
    if (window.requestIdleCallback) requestIdleCallback(work, {timeout: 1500}); else work();
  }, 450);
}

function changedToks() {
  if (!S.view || !PV.head || PV.head.file !== S.file) return null;
  const toks = srcTokens();
  if (PV.chg && PV.chg.for === PV.tokText && PV.chg.hv === PV.head.v && !PV.chg.stale) return PV.chg.map;
  const map = tokHunks(toks, PV.head);
  // (a range of commits: not the words changed after its newest -- added or replaced since: those
  // are not the range's; a word beside a later deletion still is)
  let later = null;
  if (PV.head.to) { for (const i of tokHunks(toks, PV.head.to, true).keys()) map.delete(i); later = hunks(PV.head.to) || []; }
  PV.chg = {for: PV.tokText, hv: PV.head.v, map, hs: hunks() || [], later};
  return map;
}
// the words changed relative to H's text: srcTokens index -> hunks(H) index (-1: a new file, all)
// (added: only words added or replacing others, not those beside a deletion)
function tokHunks(toks, H, added) {
  const map = new Map();
  if (H.text === null) { toks.forEach((t, i) => map.set(i, -1)); return map; }
  const hs = hunks(H) || [];
  let j = 0;
  toks.forEach((t, i) => {
    while (j < hs.length && hs[j].ne < t.s) j++;
    for (let h = j; h < hs.length && hs[h].ns <= t.e; h++) {
      const D = hs[h];
      const inside = D.add > 0 && t.e > D.ns && t.s < D.ne;
      const beside = !added && D.add === 0 && (t.e === D.ns || t.s === D.ne || (t.s < D.ne && t.e > D.ns));
      if (inside || beside) { map.set(i, h); break; }
    }
  });
  return map;
}

// ---------- caret ----------
function caretEls() { return document.querySelectorAll('.pg .caret'); }

// put the caret where the source offset is on the pages
async function drawCaret(scroll) {
  if (!PV.caret || !S.view || PV.caret.file !== S.file) {
    if (PV.caretEl) { PV.caretEl.style.display = 'none'; PV.caretEl = null; }
    else for (const c of caretEls()) c.style.display = 'none';
    setGap(null);
    formulaPeek();
    return;
  }
  const want = PV.caret.offset, near = PV.caret.p || (PV.cd && PV.cd.p), text = docText();
  if (PV.caret.generated) {
    const pg = pageNow(PV.hashes[near]);
    if (pg) {
      pageStops(pg);
      const old = PV.caret.generated;
      const r = pg.stops.generated.find(row => row.k === old.k && row.o === want && row.label === old.label);
      if (r) {
        PV.caret.generated = r; setGap(null);
        showVirtual({p:near,x:r.x0,v:r.v,y0:r.y0,y1:r.y1,h:PV.hashes[near],f:pageWords(pg)[r.k].f},scroll);
        return;
      }
    }
    // The page can be pending during a redraw. If a new layout removed this
    // generated region, discard the caret instead of writing at its old owner.
    if (pg) { PV.caret = null; PV.anchor = null; }
    PV.cd = null; paintCaret(); return;
  }
  const item = emptyItem(text, want);
  // (empty paragraphs -- Enter's, not typed in yet --, the caret in one or at the text after them: a
  // line for each opened on the page, the text after them moved down, as a word processor shows them)
  const gp = !item && !selRange() ? caretGap(text, want) : null;
  const gg = gp && gp.i > 0 ? gapGeom(gp, near || 1) : null;
  if (!(PV.dragging && PV.gap && selRange())) setGap(gg);   // (a drag from there: the page stays as it is until it ends -- mouseUp)
  if (gg && gp.i <= gp.n) {
    // (the first empty line just below the text before it, when that is a paragraph's text in a's
    // column: not down at a past a heading's space, a display's -- where TeX sets what is typed
    // there; after a heading, a display, an environment's start: where a is, as TeX sets it)
    const a = gg.a, b = gg.b, wa = pageWords(pageNow(PV.hashes[gg.p]))[a.k];
    const bl = text.slice(text.lastIndexOf('\n', gp.s - 1) + 1, gp.s).trim();
    const plain = !!bl && !BLOCK_LINE.test(bl) && !/(?:\\end\{[^}]*\}|\\\])$/.test(bl);
    const base = b && plain && b.v < a.v && b.x >= gg.x0 && b.x <= gg.x1 ? Math.min(a.v, b.v + gg.skip) : a.v;
    const v = base + (gp.i - 1) * gg.skip;
    showVirtual({p: gg.p, x: gg.x, y0: v - (a.v - a.y0), y1: v + (a.y1 - a.v), v, f: wa.f, h: PV.hashes[gg.p], nx: null, m: wa.m, virt: true}, scroll);
    return;
  }
  // (on a line of the source with nothing on it -- a new paragraph Enter made, not typed in yet --:
  // a line of its own on the page, below what comes before it)
  // (several empty paragraphs with no line opened for them -- at the document's end --: a line down for each)
  if (!item && blankLine(text, want)) { const vp = virtualAt(want, near || 1, false, 0, blankDepth(text, want)); if (vp) { showVirtual(vp, scroll); return; } }
  // (after Enter's line break at a title's end: on the line it opens, a line below for each)
  const brk = item ? 0 : breakLines(text, want);
  if (brk) { const vp = virtualAt(want, near || 1, false, brk); if (vp) { showVirtual(vp, scroll); return; } }
  // (spaces typed at a line's end -- before a line end, markup, the paragraph's end --: the page has
  // no glyph for them, TeX drops them there; the caret goes on by a space for each, as a word
  // processor shows it: drawn at the text before them, moved on)
  let at = want, sp = 0;
  // (at a paragraph's start, before an emphasis -- Enter just before \texttt{.. --: drawn at its first
  // letter, not at the end of the paragraph before it)
  {
    const ls = text.lastIndexOf('\n', want - 1) + 1, m = /^(?:\\([A-Za-z]+)\{|\{)+/.exec(text.slice(want, want + 80));
    if (!item && m && (!m[1] || WRAP_CMD.test(m[1])) && !text.slice(ls, want).trim() && ls >= 2 && /\n[ \t]*\n$/.test(text.slice(Math.max(0, ls - 40), ls)) && !inMath(text, want))
      at = want + m[0].length;
  }
  if (at === want && !item && !/^[^\s\\{}$%]/.test(text.slice(want, want + 1))) {
    let a = want;
    while (a > 0 && (text[a - 1] === ' ' || text[a - 1] === '\t' || (text[a - 1] === '~' && !escaped(text, a - 1)))) a--;
    // (not where TeX sets them otherwise or not at all: a line's indent, after a command's name, in a
    // formula, verbatim, a URL; not where the page has a stop of their own: a space before a citation)
    const ls = text.lastIndexOf('\n', a - 1) + 1;
    const plain = a < want && text.slice(ls, a).trim() && !(/\\[A-Za-z@]+$/.test(text.slice(Math.max(ls, a - 40), a)) && text[a] !== '~')
      && !/\\(?:url|path|href|nolinkurl)\{[^}\n]*$/.test(text.slice(ls, a)) && !inMath(text, want) && !VERB_ENV.test(envAt(text, want));
    const g0 = plain ? gapStopAt(want, near || 1) : null;
    if (plain && !(g0 && g0.s.o === want)) { at = a; sp = (text.slice(a, want).match(/~|[ \t]+/g) || []).length; }
  }
  // synchronous fast path when the caret's page is already parsed (zero microtask delay on keystrokes)
  // between words (after a ";", after a citation): its stop there (pageStops)
  // (also in a word the page shows elsewhere than its alignment: a formula's letter)
  const toks = srcTokens(), ti = tokIndexAt(toks, at), tk = toks[ti];
  let gs = gapStopAt(at, near || 1, tk && tk.s <= at && at <= tk.e ? ti : -1);
  if (gs && item && gs.s.o !== want) gs = null;   // (an empty item: its own stop, after its bullet -- not the text before it)
  if (gs) {
    const w = pageWords(gs.pg)[gs.s.k];
    PV.nearHint = null; PV.caret.p = gs.p;
    PV.cd = {p: gs.p, x: gs.s.x + sp * spaceWidth(gs.pg, gs.s.k, gs.s), y0: gs.s.y0, y1: gs.s.y1, v: gs.s.v, f: w.f, h: PV.hashes[gs.p], nx: w.nx, m: w.m};
    paintCaret();
    if (scroll) scrollToPage(gs.p, gs.s.y0 * pageScale(gs.p));
    return;
  }
  // (an empty item the page has no stop for yet -- its bullet not typeset yet, or one TeX does not
  // say comes from \item --: where its text would start, on the line below the item before it)
  if (item) { const vp = virtualAt(want, near || 1, true); if (vp) { showVirtual(vp, scroll); return; } }
  const pos = posOfSync(at, near) || await posOf(at, near);
  if (!PV.caret || PV.caret.offset !== want || PV.caret.generated) return;   // moved meanwhile
  PV.nearHint = null;
  if (!pos) {   // not visible on the pages (math, a macro, ...): keep the last one if it is near
    if (PV.cd && PV.caret.p && PV.cd.p !== PV.caret.p) { PV.cd = null; paintCaret(); }
    return;
  }
  PV.caret.p = pos.p;
  const g = xyOf(pos.pg, pos.k, pos.c);
  PV.cd = {p: pos.p, x: g.x + (sp ? sp * spaceWidth(pos.pg, pos.k, g) : 0), y0: g.y0, y1: g.y1, v: g.v, f: g.f, h: PV.hashes[pos.p], nx: g.w.nx, m: g.w.m};
  paintCaret();
  if (scroll) scrollToPage(pos.p, g.y0 * pageScale(pos.p));
}
function showVirtual(vp, scroll) {
  PV.nearHint = null; PV.caret.p = vp.p; PV.cd = vp;
  paintCaret();
  if (scroll) scrollToPage(vp.p, vp.y0 * pageScale(vp.p));
}
// a space's width on the page at word k's line: the gap between its words (their median), or a third
// of the type's height
function spaceWidth(pg, k, s) {
  const ws = pageWords(pg), w = ws[k], h = (s.y1 - s.y0) || (w ? w.y1 - w.y0 : 0);
  if (!w) return 0.33 * h;
  const gaps = [];
  for (let j = Math.max(1, k - 30); j < Math.min(ws.length, k + 30); j++) {
    if (ws[j].line === w.line && ws[j - 1].line === w.line) { const d = ws[j].x0 - ws[j - 1].x1; if (d > 0.15 * h && d < h) gaps.push(d); }
  }
  gaps.sort((u, v) => u - v);
  return gaps.length ? gaps[gaps.length >> 1] : 0.33 * h;
}
// an item with nothing in it: "\item" (or "\item[..]") alone on its source line, the next line another
// item, the list's end or a blank line (not an item whose text starts on the next line) -- matched from
// the line end before it, its trailing blanks too
const emptyItemRe = (f = 'g') => new RegExp(String.raw`\n[ \t]*\\item(?:\[[^\]\n]*\])?[ \t]*(?=\n[ \t]*(?:\\item|\\end|\n|$)|$)`, f);
// is offset o in an item with nothing in it?
function emptyItem(text, o) {
  const ls = text.lastIndexOf('\n', o - 1); if (ls < 0) return false;
  const re = emptyItemRe('y'); re.lastIndex = ls;
  const m = re.exec(text);
  return !!m && o >= ls + m[0].replace(/[ \t]+$/, '').length && o <= ls + m[0].length;
}
// the empty items in text whose line starts at or after lo and that end before hi: [{s, e}] (e: after
// "\item " -- where the caret goes); only text a little past hi is scanned
function emptyItemsIn(text, lo, hi) {
  const re = emptyItemRe(), sl = text.slice(lo, Math.min(text.length, hi + 200)), out = [];
  for (let m; (m = re.exec(sl)) && lo + m.index + m[0].length < hi;) out.push({s: lo + m.index, e: lo + m.index + m[0].length});
  return out;
}

// is offset o on a line of text with nothing but spaces?
function blankLine(text, o) {
  const ls = text.lastIndexOf('\n', o - 1) + 1, le = text.indexOf('\n', o);
  return !text.slice(ls, le < 0 ? text.length : le).trim();
}
// where a caret at o shows when the page has nothing there yet (an empty paragraph): a line below the
// last stop before o, at the left edge of the lines around it -- {p, x, y0, y1, v, ...} as PV.cd, or null
// (item: o in an item with nothing in it -- at the left edge of the item text before it, a line below
// it for each empty item before o too)
// (brk: lines a title's line breaks open below it -- breakLines --: that many down, centred when the
// line before is)
// (down: the caret's line is that many below the last stop -- the empty paragraphs before it)
function virtualAt(o, near, item, brk, down) {
  let best = null;
  for (const p of [near, near - 1, near + 1]) {
    if (!p || p < 1 || p > PV.pages) continue;
    const pg = pageNow(PV.hashes[p]); if (!pg) continue;
    const L = pageStops(pg); if (!L.length) continue;
    let lo = 0, hi = L.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (L[m].o < o) lo = m + 1; else hi = m; }
    if (lo > 0 && (!best || L[lo - 1].o > best.b.o)) best = {p, pg, b: L[lo - 1], a: lo < L.length ? L[lo] : null};
  }
  if (!best) return null;
  const {p, pg, b, a} = best, ws = pageWords(pg);
  // (a line's left edge: its first word -- words of the same line, before it in reading order)
  const lineStart = (k) => { let j = k; while (j > 0 && ws[j - 1].line === ws[k].line) j--; return ws[j].x0; };
  const wb = ws[b.k]; if (!wb) return null;
  const h = b.y1 - b.y0;
  let x = lineStart(b.k);
  const text = docText();
  if (item) {
    // (the item text's edge: the first word of the source on the line of the item before -- of the
    // item after when the list starts here; past an empty item's bullet when that line has none)
    const al = alignPage(pg);
    const textStart = (k) => {
      const ln = ws[k].line; let j = k; while (j > 0 && ws[j - 1].line === ln) j--;
      while (j < ws.length && ws[j].line === ln && al[j] < 0) j++;
      return j < ws.length && ws[j].line === ln ? ws[j].x0 : null;
    };
    // (\item[Foo] whose label is the source's: on the label's line, after it)
    const ls = text.lastIndexOf('\n', o - 1);
    if (b.o > ls && /\\item\[/.test(text.slice(ls, o)))
      return {p, x: b.x + spaceWidth(pg, b.k, b), y0: b.y0, y1: b.y1, v: b.v, f: wb.f, h: PV.hashes[p], nx: null, m: wb.m, virt: true};
    // (its own bullet on the page -- the stop before it on its line --: on that line, where the
    // items' text starts, not a line below it)
    if (b.o > ls && /^[ \t]*\\item(?![A-Za-z@])/.test(text.slice(ls + 1, o))) {
      const xa = a && ws[a.k] && /\\item(?![A-Za-z@])/.test(text.slice(o, a.o)) && !/\\(?:begin|end)\{/.test(text.slice(o, a.o)) ? textStart(a.k) : null;
      return {p, x: xa !== null ? xa : wb.x1 + spaceWidth(pg, b.k, b), y0: b.y0, y1: b.y1, v: b.v, f: wb.f, h: PV.hashes[p], nx: null, m: wb.m, virt: true};
    }
    if (/\\begin\{/.test(text.slice(b.o, o))) {
      // (the list starts here: the next item's text if it is in this list, else indented from the text before)
      const xa = a && ws[a.k] && a.v > b.v && !/\\(?:begin|end)\{/.test(text.slice(o, a.o)) ? textStart(a.k) : null, xb = textStart(b.k);
      x = xa !== null ? xa : (xb !== null ? xb : x) + 2.5 * h;
    } else { const xb = textStart(b.k); x = xb !== null ? xb : b.x; }
  } else if (brk) {
    let j = b.k; while (j + 1 < ws.length && ws[j + 1].line === wb.line) j++;
    const x0 = lineStart(b.k), x1 = ws[j].x1, mid = (x0 + x1) / 2;
    x = Math.abs(mid - pg.w / 2) < 0.02 * pg.w ? mid : x0;
  } else if (a && ws[a.k] && a.v > b.v && a.v - b.v < 8 * h) x = Math.min(x, lineStart(a.k));
  // (the line after: the page's own distance between lines)
  const skip = lineSkip(pg, h);
  // (other empty items between: a line each)
  let n = 0;
  if (item) n = emptyItemsIn(text, b.o, text.lastIndexOf('\n', o - 1) + 1).length;
  else if (brk) n = brk - 1;
  else if (down > 1) n = down - 1;
  const v = b.v + skip * (1 + n);
  return {p, x, y0: v - (b.v - b.y0), y1: v + (b.y1 - b.v), v, f: wb.f, h: PV.hashes[p], nx: null, m: wb.m, virt: true};
}

function paintCaret() {
  if (!PV.cd || !PV.caret) setGap(null);   // (no caret: no empty paragraph's line open -- a document switched)
  if (!PV.cd) {
    if (PV.caretEl) { PV.caretEl.style.display = 'none'; PV.caretEl = null; }
    else for (const c of caretEls()) c.style.display = 'none';
    formulaPeek();
    return;
  }
  const el = pgEl(PV.cd.p); if (!el) return;
  const caret = el.querySelector('.caret');
  if (PV.caretEl && PV.caretEl !== caret) PV.caretEl.style.display = 'none';
  PV.caretEl = caret;
  // batch layout reads before style writes (no forced synchronous reflow)
  // (below the lines empty paragraphs open: drawn lower, as the text there -- paintGap)
  const dy = !PV.cd.virt && inGap(PV.cd.p, PV.cd.x, PV.cd.y0) ? PV.gap.dy : 0;
  const s = pageScale(PV.cd.p), x = PV.cd.x * s, y = (PV.cd.y0 + dy) * s, h = (PV.cd.y1 - PV.cd.y0) * s;
  const kb = $('#pkb'), offL = kb ? el.offsetLeft : 0, offT = kb ? el.offsetTop : 0;
  Object.assign(caret.style, {display: 'block', left: x + 'px', top: y + 'px', height: h + 'px'});   // (centred on x: its CSS margin)
  if (caret.getAnimations) {
    const anims = caret.getAnimations();
    for (let i = 0; i < anims.length; i++) anims[i].currentTime = 0;
  }
  if (kb) Object.assign(kb.style, {left: (offL + x) + 'px', top: (offT + y) + 'px'});
  formulaPeek();
  // (a formula's box open: the caret is the one in its LaTeX -- not a second one on the page)
  if (PV.fb && (PV.fb.editing || !PV.fb.field)) caret.style.display = 'none';
}

function dropEcho() { PV.caretStale = false; }

function setCaret(offset, p, keepAnchor, generated) {
  if (PV.fb?.hover) formulaHide();
  clearTimeout(PV.tipT); PV.tipSeq = (PV.tipSeq || 0) + 1;
  endComp();
  PV.caret = {offset, p, file: S.file, generated};
  PV.autoFmt = null;   // (the caret moved: Backspace no longer undoes an auto list -- autoList sets it after)
  if (!keepAnchor) PV.anchor = null;
  dropEcho();
  const a = PV.anchor ?? offset;
  S.view.dispatch({selection: {anchor: a, head: offset}});   // the editor follows, without scrolling
  drawCaret(true);
  drawSelection();
  focusKb();
}

// (not while a selection handle is dragged: a phone's keyboard would come up mid-drag)
function focusKb() { const kb = $('#pkb'); if (kb && !PV.hdrag && document.activeElement !== kb) kb.focus({preventScroll: true}); }

// ---------- selection ----------
function selRange() {
  if (!PV.caret || PV.anchor === null || PV.anchor === PV.caret.offset) return null;
  return [Math.min(PV.anchor, PV.caret.offset), Math.max(PV.anchor, PV.caret.offset)];
}

async function drawSelection() {
  const r = selRange();
  if (!r && !PV.hdrag) PV.touchSel = false;   // (the handles go with the selection, not while one is dragged)
  if (!r) {
    if (PV.hasSel) { for (const s of document.querySelectorAll('.pg .sel')) s.innerHTML = ''; PV.hasSel = false; }
    return;
  }
  // (each end where the caret would be drawn there: between words too, as after a ";")
  const a = await placeOf(r[0], PV.cd && PV.cd.p), b = await placeOf(r[1], PV.cd && PV.cd.p);
  if (PV.hasSel) for (const s of document.querySelectorAll('.pg .sel')) s.innerHTML = '';
  PV.hasSel = false;
  if (!a || !b) return;
  for (let p = a.p; p <= b.p; p++) {
    const pg = p === a.p ? a.pg : p === b.p ? b.pg : await getPage(PV.hashes[p]); if (!pg) continue;
    const el = pgEl(p); if (!el) continue;
    const ws = pageWords(pg), s = el.clientWidth / pg.w;
    // (a selection made by touch: a handle under each end, to drag -- touchSelect)
    let hs = '';
    if (PV.touchSel && p === a.p) hs += `<span class="selh selh-a" data-end="a" style="left:${a.x * s}px;top:${ws[a.k].y1 * s}px"></span>`;
    if (PV.touchSel && p === b.p) hs += `<span class="selh selh-b" data-end="b" style="left:${b.x * s}px;top:${ws[b.k].y1 * s}px"></span>`;
    const k0 = p === a.p ? a.k : 0, k1 = p === b.p ? b.k : ws.length - 1;
    const lines = new Map();
    for (let k = k0; k <= k1; k++) {
      const w = ws[k];
      let x0 = w.x0, x1 = w.x1;
      if (p === a.p && k === a.k) x0 = a.x;
      if (p === b.p && k === b.k) x1 = b.x;
      if (x1 < x0) x1 = x0;
      const L = lines.get(w.line);
      if (L) { L.x0 = Math.min(L.x0, x0); L.x1 = Math.max(L.x1, x1); L.y0 = Math.min(L.y0, w.y0); L.y1 = Math.max(L.y1, w.y1); }
      else lines.set(w.line, {x0, x1, y0: w.y0, y1: w.y1});
    }
    el.querySelector('.sel').innerHTML = [...lines.values()].map(L =>
      `<div style="left:${L.x0 * s}px;top:${L.y0 * s}px;width:${Math.max(2, (L.x1 - L.x0) * s)}px;height:${(L.y1 - L.y0) * s}px"></div>`).join('') + hs;
    PV.hasSel = true;
  }
}

// ---------- mouse ----------
async function hit(e) {
  const el = e.target.closest('.pg'); if (!el) return null;
  const p = +el.dataset.p, pg = await getPage(PV.hashes[p]); if (!pg) return null;
  const r = el.getBoundingClientRect(), s = el.clientWidth / pg.w;
  const x = (e.clientX - r.left) / s, y = (e.clientY - r.top) / s;
  // (below the lines empty paragraphs open -- paintGap --: where it is on the page TeX set; on those
  // lines: the paragraph's -- gap, its number from 1)
  if (inGap(p, x, y)) {
    const G = PV.gap;
    if (y >= G.y + G.dy) return {p, pg, x, y: y - G.dy};
    return {p, pg, x, y, gap: Math.max(1, Math.min(G.gp.n, Math.floor((y - G.y) / G.skip) + 1))};
  }
  return {p, pg, x, y};
}

// the word under (x, y), or the nearest one on that line
function wordNear(pg, x, y) {
  let best = -1, bd = 1e18;
  pageWords(pg).forEach((w, k) => {
    const dy = y < w.y0 ? w.y0 - y : y > w.y1 ? y - w.y1 : 0;
    const dx = x < w.x0 ? w.x0 - x : x > w.x1 ? x - w.x1 : 0;
    const dist = dy * 4 + dx;
    if (dist < bd) { bd = dist; best = k; }
  });
  return bd < 40 * SP_PER_BP ? best : -1;
}

// nearest character boundary of word w to x
function charAt(w, x) {
  let best = 0, bd = 1e18;
  w.nx.forEach((bx, i) => { const d = Math.abs(bx - x); if (d < bd) { bd = d; best = i; } });
  return best;
}

// A click away from any word (a margin, between paragraphs, right of a paragraph's last line), or
// on text LaTeX generates (a citation number, a running head): the caret goes where a word
// processor puts it -- in the click's column, on the line nearest it, before or after that line's
// word nearest it. Only words of the open file's source (ok(k)) are candidates.
// Lines: a page's words at one baseline (on a page in two columns, split at the gutter where no
// word crosses it). Candidates: the lines of the click's column, and those across both (a title, an
// abstract, a figure* caption).
function wordNearest(pg, x, y, ok) {
  const ws = pageWords(pg);
  if (!ws.length) return -1;
  const g = pageGutter(pg);
  const byV = new Map();
  ws.forEach((w, k) => { if (!ok(k)) return; let a = byV.get(w.v); if (!a) byV.set(w.v, a = []); a.push(k); });
  const lines = [];
  for (const ks of byV.values()) {
    ks.sort((a, b) => ws[a].x0 - ws[b].x0);
    let cur = null;
    for (const k of ks) {
      const w = ws[k];
      if (!cur || (g !== null && cur.x1 <= g && w.x0 >= g)) lines.push(cur = {ks: [], x0: w.x0, x1: w.x1, y0: w.y0, y1: w.y1});
      cur.ks.push(k); cur.x1 = Math.max(cur.x1, w.x1); cur.y0 = Math.min(cur.y0, w.y0); cur.y1 = Math.max(cur.y1, w.y1);
    }
  }
  if (!lines.length) return -1;
  let inCol = lines;
  if (g !== null) {
    const right = x >= g;
    inCol = lines.filter((l) => (right ? l.x1 > g : l.x0 < g));
    if (!inCol.length) inCol = lines;
  }
  let line = null, bd = Infinity;
  for (const l of inCol) {
    const dy = y < l.y0 ? l.y0 - y : y > l.y1 ? y - l.y1 : 0;
    const dx = x < l.x0 ? l.x0 - x : x > l.x1 ? x - l.x1 : 0;
    const d = dy * 1e3 + dx;   // (the line at the click's height first; across lines, the nearer)
    if (d < bd) { bd = d; line = l; }
  }
  let best = -1; bd = Infinity;
  for (const k of line.ks) {
    const w = ws[k], d = x < w.x0 ? w.x0 - x : x > w.x1 ? x - w.x1 : 0;
    if (d < bd) { bd = d; best = k; }
  }
  return best;
}

// The gutter of a page set in two columns (its middle, sp), else null: the widest strip, at least
// 6 bp wide in the middle half of the text, that the words of at most a sixth of the baselines cross,
// with text on each side at the height of a third of the baselines, near the middle of the page
// (within 8% of its width). (A full-width title or abstract crosses it; on a
// page in one column the lines of a paragraph cross every strip but a word space, and its
// paragraphs a table's empty cells.)
const GUTTER = new WeakMap();
function pageGutter(pg) {
  const ws = pageWords(pg);
  if (GUTTER.has(ws)) return GUTTER.get(ws);
  let out = null;
  const byV = new Map();
  let L = Infinity, R = -Infinity;
  for (const w of ws) {
    let a = byV.get(w.v); if (!a) byV.set(w.v, a = []); a.push(w);
    if (w.x0 < L) L = w.x0; if (w.x1 > R) R = w.x1;
  }
  const n = byV.size, nb = Math.ceil((R - L) / SP_PER_BP) + 1;
  if (n >= 6 && nb > 40) {
    // how many baselines cover each 1 bp of the text's width (a baseline's words as merged spans)
    const d = new Int32Array(nb + 1);
    for (const a of byV.values()) {
      a.sort((p, q) => p.x0 - q.x0);
      let s = -1, e = -1;
      const add = () => { if (s >= 0) { d[s]++; d[e + 1]--; } };
      for (const w of a) {
        const ws0 = Math.floor((w.x0 - L) / SP_PER_BP), we = Math.min(nb - 1, Math.floor((w.x1 - L) / SP_PER_BP));
        if (ws0 > e) { add(); s = ws0; e = we; } else if (we > e) e = we;
      }
      add();
    }
    const cov = new Int32Array(nb);
    for (let i = 0, c = 0; i < nb; i++) { c += d[i]; cov[i] = c; }
    const low = Math.floor(n / 6), lo = Math.floor(nb / 4), hi = Math.ceil(nb * 3 / 4);
    let best = null;
    for (let i = lo; i < hi;) {
      if (cov[i] > low) { i++; continue; }
      let j = i; while (j < hi && cov[j] <= low) j++;
      if (j - i >= 6 && (!best || j - i > best[1] - best[0])) best = [i, j];
      i = j;
    }
    if (best) {
      let l = 0, r = 0;
      for (let i = 0; i < best[0]; i++) l = Math.max(l, cov[i]);
      for (let i = best[1]; i < nb; i++) r = Math.max(r, cov[i]);
      const mid = L + (best[0] + best[1]) / 2 * SP_PER_BP;
      if (Math.min(l, r) >= Math.max(3, n / 3) && Math.abs(mid - pg.w / 2) < pg.w * 0.08) out = mid;
    }
  }
  GUTTER.set(ws, out);
  return out;
}

// the caret stop nearest x on the line of word w (text a \cite made): before or after the command
// (dir -1/1: the nearest one left/right of the word)
function citeStop(pg, w, x, dir) {
  let best = null, bd = Infinity;
  for (const s of pageStops(pg)) {
    if (Math.abs(s.v - w.v) > 0.5 * (w.y1 - w.y0) || (dir < 0 && s.x > w.x0) || (dir > 0 && s.x < w.x1)) continue;
    const d = Math.abs(s.x - x);
    if (d < bd) { bd = d; best = s; }
  }
  return best && bd < 60 * SP_PER_BP ? best : null;
}

// source offset at a mouse event, in the open file; {remote} for another file
// a click on a line with no text of the source, by text that has: an empty item there (Enter's, not
// typed in yet -- the caret drawn there by virtualAt) -- as offsetAt, or null
function emptyLineAt(h) {
  const ws = pageWords(h.pg), al = alignPage(h.pg);
  const k = wordNearest(h.pg, h.x, h.y, (j) => al[j] >= 0); if (k < 0) return null;
  const w = ws[k], lh = w.y1 - w.y0;
  if (h.y >= w.y0 - 0.3 * lh && h.y <= w.y1 + 0.3 * lh) return null;
  // (the source between the text above the click and the text below it)
  const L = pageStops(h.pg); let lo = -1, hi = Infinity;
  if (w.v < h.y) { for (const s of L) if (ws[s.k] && ws[s.k].line === w.line) lo = Math.max(lo, s.o); for (const s of L) if (s.o > lo) hi = Math.min(hi, s.o); }
  else { for (const s of L) if (ws[s.k] && ws[s.k].line === w.line) hi = Math.min(hi, s.o); for (const s of L) if (s.o < hi) lo = Math.max(lo, s.o); }
  const text = docText();
  if (lo < 0) return null;
  if (hi === Infinity) hi = Math.min(text.length, lo + 2000);
  // (only items: an empty paragraph -- blank lines -- TeX sets as nothing, a click under a paragraph is
  // at its end; and only the empty items right after the text above, nothing else between)
  const cands = [];
  for (const {e: o} of emptyItemsIn(text, lo, hi)) {
    if (text.slice(lo, o).replace(/\\item(?:\[[^\]\n]*\])?|\s|[.,;:!?)\]}'"]/g, '').length > 2) break;
    cands.push(o);
  }
  for (const o of cands) {
    const vp = virtualAt(o, h.p, true);
    if (vp && vp.p === h.p && h.y >= vp.y0 - 0.4 * lh && h.y <= vp.y1 + 0.4 * lh && h.x >= vp.x - 4 * lh)
      return {offset: o, p: h.p, near: {p: h.p, x: vp.x, v: vp.v}};
  }
  return null;
}
async function offsetAt(e, allowRemote) {
  const h = await hit(e); if (!h) return null;
  if (h.gap && PV.caret) {   // (on a line an empty paragraph opened: into that paragraph)
    const gp = paraGap(docText(), PV.caret.offset);
    if (gp && gp.n) { const o = slotOff(gp, Math.min(h.gap, gp.n)); return {offset: o, p: h.p, near: {p: h.p, x: h.x, v: h.y}}; }
  }
  const ws = pageWords(h.pg);
  const at = (k) => {
    const w = ws[k];
    let c = charAt(w, h.x);
    if (w.cont && k > 0) c += ws[k - 1].n1 || 0;
    const parts=h.pg.stops?.fragments.get(k);
    const loc = parts ? {start:parts[0][0],end:parts.at(-1)[1],k,i:-1} : wordSource(h.pg,k);
    if (!loc) return {c};
    let offset;
    if (parts) {
      // Two source spans can meet at the same printed boundary. Mouse events
      // truncate clientX; compare the pixel center to the next glyph's advance.
      const pixelCenter=h.x+.5/pageScale(h.p);
      offset=c===parts.length || (c>0 && pixelCenter<w.ops[c].X) ? parts[c-1][1] : parts[c][0];
    } else offset=loc.i>=0 ? tokAt(srcTokens()[loc.i],c) : loc.start+Math.min(c,loc.end-loc.start);
    let x = h.x;
    if (h.x > w.x1) {
      // The word map omits trailing punctuation. Both near and far clicks
      // resolve to the closest following punctuation stop on this line.
      const math = mathSpan(docText(), offset);
      const base = math && offset >= math.e ? math.b : offset;
      const end = pastPunct(h.pg, base, w.line);
      let distance = h.x - w.x1;
      for (const stop of pageStops(h.pg)) {
        if (stop.o <= offset || stop.o > end || ws[stop.k]?.line !== w.line) continue;
        const dx = Math.abs(stop.x - h.x);
        if (dx < distance || (dx <= distance && stop.o > offset)) { distance = dx; x = stop.x; offset = stop.o; }
      }
    }
    return {offset, p: h.p, loc, near: {p: h.p, x, v: w.v}, c};
  };
  // (else: the nearest word of the open file's source, in the click's column and line)
  const nearest = () => {
    const al = alignPage(h.pg);
    const k = wordNearest(h.pg, h.x, h.y, (j) => al[j] >= 0 || h.pg.stops?.fragments.has(j));
    const g = pageGutter(h.pg);
    const sameCol = (s) => g === null || (h.x >= g ? s.x >= g : s.x <= g);
    // A line may consist solely of atomic elements (e.g. a standalone reference or formula)
    // with no aligned plain words. Prefer a source stop directly on the clicked line height.
    const r = k >= 0 ? at(k) : null;
    const onWordLine = r?.loc && h.y >= ws[k].y0 && h.y <= ws[k].y1;
    if (!onWordLine) {
      let best = null, bd = Infinity;
      for (const s of pageStops(h.pg)) {
        if (!sameCol(s) || h.y < s.y0 || h.y > s.y1) continue;
        const dx = Math.abs(s.x - h.x);
        const tie = best && Math.abs(dx - bd) < 0.3 * SP_PER_BP && (h.x >= s.x ? s.o > best.o : s.o < best.o);
        if (dx < bd - 0.3 * SP_PER_BP || tie) { bd = dx; best = s; }
      }
      if (best) return {offset: best.o, p: h.p, near: {p: h.p, x: best.x, v: best.v}};
    }
    if (!r?.loc) return null;
    // A click in the margin past a line ending with math, a reference, citation, or image
    // must land on that line's outermost source stop (including trailing punctuation), not
    // jump back to the last plain word before the atomic element.
    const ln = ws[k].line;
    if (h.x > ws[k].x1 || h.x < ws[k].x0) {
      let best = null, bd = Math.abs((h.x > ws[k].x1 ? ws[k].x1 : ws[k].x0) - h.x);
      for (const s of pageStops(h.pg)) {
        if (ws[s.k]?.line !== ln || !sameCol(s)) continue;
        if (h.x > ws[k].x1 ? s.x < ws[k].x1 - 0.3 * SP_PER_BP : s.x > ws[k].x0 + 0.3 * SP_PER_BP) continue;
        const dx = Math.abs(s.x - h.x);
        const tie = best && Math.abs(dx - bd) < 0.3 * SP_PER_BP && (h.x > ws[k].x1 ? s.o > best.o : s.o < best.o);
        if (dx < bd - 0.3 * SP_PER_BP || tie || (!best && dx <= bd && (h.x > ws[k].x1 ? s.o > r.offset : s.o < r.offset))) {
          bd = dx; best = s;
        }
      }
      if (best) return {offset: best.o, p: h.p, near: {p: h.p, x: best.x, v: best.v}};
    }
    return r;
  };
  const protectedWord = generatedAt(h);
  if (protectedWord) return {offset:protectedWord.o, p:h.p, generated:protectedWord};
  // Blank space beside a display leads to the ordinary insertion point after it.
  for (const s of pageStops(h.pg)) {
    if (s.disp && h.y >= s.disp.y0 && h.y <= s.disp.y1 && h.x > s.disp.xc + SP_PER_BP && h.x <= s.disp.xr + 4 * SP_PER_BP) return {offset: s.o, p: h.p, near: {p: h.p, x: s.x, v: s.v}};
  }
  const element = elementAt(h, true);
  if (element) {
    const right = h.x > (element.x0 + element.x1) / 2;
    let offset = right ? element.b : element.a;
    if (!ws[element.k].t && (h.x < element.x0 || h.x > element.x1)) {
      const math = mathSpan(docText(), element.a);
      if (math && math.s === element.a && math.e === element.b) offset = right ? math.b : math.a;
    }
    const field = fieldSpan(docText(), element.a, element.b);
    return {offset: field ? field.b : offset, anchor: field?.a, p: h.p,
      near: {p: h.p, x: right || field ? element.x1 : element.x0, v: element.v}};
  }
  const formula = formulaRowAt(h);
  if (formula) {
    const st = formulaAt(h)?.st;
    const offset = st && st.o >= formula.span.s && st.o <= formula.span.e ? st.o : formula.so;
    return {offset, p: h.p, near: {p: h.p, x: h.x, v: formula.v}};
  }
  const el = emptyLineAt(h);
  if (el) return el;
  const k = wordNear(h.pg, h.x, h.y);
  if (k < 0 || ((h.y < ws[k].y0 || h.y > ws[k].y1) && ws.some(w => h.y >= w.y0 && h.y <= w.y1))) return nearest();
  if (alignPage(h.pg)[k] === GEN) {   // (text a command made, a citation's: the caret before or after the command)
    // (a reference's, a citation's: the command selected, whole -- its box shows its LaTeX)
    const fa = citeStop(h.pg, ws[k], ws[k].x0, -1), fb = citeStop(h.pg, ws[k], ws[k].x1, 1), fs = fa && fb && fa.o < fb.o ? fieldSpan(docText(), fa.o, fb.o) : null;
    if (fs) {
      // A click right of a reference or citation (on or past trailing punctuation)
      // places the caret after that punctuation instead of selecting the command.
      if (h.x > ws[k].x1) {
        const end = pastPunct(h.pg, fs.b, ws[k].line);
        let best = null, dist = h.x - ws[k].x1;
        for (const s of pageStops(h.pg)) {
          if (s.o <= fs.b || s.o > end || ws[s.k]?.line !== ws[k].line) continue;
          const dx = Math.abs(s.x - h.x);
          if (dx < dist || (best && Math.abs(dx - dist) < 0.3 * SP_PER_BP && s.o > best.o)) { dist = dx; best = s; }
        }
        if (best) return {offset: best.o, p: h.p, near: {p: h.p, x: best.x, v: best.v}};
      }
      return {offset: fs.b, anchor: fs.a, p: h.p, near: {p: h.p, x: fb.x, v: fb.v}};
    }
    const s = citeStop(h.pg, ws[k], h.x);
    return s ? {offset: s.o, p: h.p, near: {p: h.p, x: s.x, v: s.v}} : nearest();
  }
  const r = at(k);
  if (r.loc) return r;
  // (a glyph of a formula that is no word of the source -- a displayed equation's, mgv of
  // \frac{m g v}{\eta} --: the caret into the formula, at the stop clicked, so its box shows)
  // (only when that stop is on the clicked word itself: a word of another file, a section number
  // or a footnote mark next to a formula is not in it)
  const f = formulaAt(h), w = ws[k];
  if (f && f.st.o >= f.s && f.st.o <= f.e && f.st.x >= w.x0 - SP_PER_BP && f.st.x <= w.x1 + SP_PER_BP
      && f.st.y1 >= w.y0 && f.st.y0 <= w.y1) {
    // (an inline formula's first or last stop -- a click on its edge, the right half of a lone \sim
    // --: the caret before or after the formula, as by a character; into it only between its glyphs)
    const t = docText(), inl = (t[f.a] === '$' && t[f.a + 1] !== '$') || t.startsWith('\\(', f.a);
    const o = !inl || f.e <= f.s ? f.st.o : f.st.o === f.e ? f.b : f.st.o === f.s ? f.a : f.st.o;
    return {offset: o, p: h.p, near: {p: h.p, x: f.st.x, v: f.st.v}};
  }
  if (!allowRemote) return nearest();
  // a word not of the open file: another file of the document (the server finds it), else text
  // LaTeX made (a citation number, a reference): the caret by it, in the open file's text
  const q = await api('/api/doc/locate', {repo: S.repo, ...context(h.pg, k)});
  if (q.ok) return {remote: q.d, c: r.c, p: h.p};
  const n = nearest();
  if (!n) $('#pstat').innerHTML = `<span class="err">${esc((q.d && q.d.error) || 'not in the source')}</span>`;
  return n;
}

async function mouseDown(e) {
  if (e.button !== 0 || e.target.closest('.fbox')) return;
  // (the mouse events a browser makes of a touch: not after a long press -- its selection stays --
  // nor on a selection handle)
  if (e.target.closest('.selh') || (PV.longPress && performance.now() - PV.longPress < 900)) { e.preventDefault(); return; }
  e.preventDefault();
  focusKb();
  if (e.detail === 2) return;   // the dblclick handler selects the word
  PV.dragging = !e.shiftKey;     // (the button may come up before the word is found)
  const at = await offsetAt(e, !e.shiftKey);
  if (PV.fb && PV.fb.editing && PV.fb.box.isConnected) return;   // (the first click of a double-click that opened a formula's box)
  if (!at) {
    // text LaTeX generates (citation numbers, references, cross-references, ...): no caret, so
    // typing never goes on at some earlier place unseen
    if (!e.shiftKey) { endComp(); PV.caret = null; PV.anchor = null; PV.cd = null; paintCaret(); drawSelection(); }
    return;
  }
  if (at.remote) {   // a word in another file of the document: open it there
    const r = at.remote;
    withFile(r.path, () => setCaret(r.start + Math.min(at.c, r.end - r.start), at.p));
    return;
  }
  if (e.shiftKey && PV.caret) { if (PV.anchor === null) PV.anchor = PV.caret.offset; PV.nearHint = at.near; setCaret(at.offset, at.p, true, at.generated); return; }
  PV.anchor = at.anchor !== undefined ? at.anchor : at.offset;   // (a reference clicked: it selected)
  PV.nearHint = at.near;   // (the word clicked, should its text be on the page twice)
  setCaret(at.offset, at.p, true, at.generated);
}

// the change under the mouse: {h: hunk, p, word box} or null
async function changeAt(e) {
  const h = await hit(e); if (!h || h.gap) return null;
  const ws = pageWords(h.pg);
  const k = ws.findIndex(w => h.x >= w.x0 - SP_PER_BP && h.x <= w.x1 + SP_PER_BP && h.y >= w.y0 && h.y <= w.y1 + 2 * SP_PER_BP);
  if (k < 0) return null;
  const i = alignPage(h.pg)[k], chg = changedToks();
  if (i < 0 || !chg || !chg.has(i)) return null;
  const hs = (PV.chg && PV.chg.hs) || hunks();
  const hunk = hs && chg.get(i) >= 0 ? hs[chg.get(i)] || null : null;
  // (a range of commits: the hunk is since the commit before it -- what was there then -- and may
  // take in later edits too: then what it was is not what these commits replaced)
  const mixed = !!(hunk && PV.chg && PV.chg.later && PV.chg.later.some((L) => L.ns < hunk.ne && L.ne > hunk.ns));
  return {hunk, p: h.p, mixed, range: !!(PV.head && PV.head.to)};
}

function tip(html, e) {
  let t = $('#pvtip');
  if (!html) { if (t) t.style.display = 'none'; return; }
  if (!t) { t = document.createElement('div'); t.id = 'pvtip'; document.body.appendChild(t); }
  t.innerHTML = html;
  Object.assign(t.style, {display: 'block', left: Math.min(e.clientX + 14, innerWidth - 440) + 'px', top: (e.clientY + 18) + 'px'});
}

function showOld(H) {
  const since = PV.head && PV.head.to && PV.head.to.commit ? 'in these commits' : PV.head && PV.head.commit ? 'since ' + esc(PV.head.commit.short) : 'since the last commit';
  if (!H) return '<b>New</b> ' + since;
  const o = H.old.trim();
  if (!o) return H.add ? '<b>Added</b> ' + since : 'Changed spacing';
  const shown = o.length > 400 ? o.slice(0, 400) + '…' : o;
  return `<b>${H.add ? 'Was' : 'Deleted here'}:</b> <span class="old del">${esc(shown)}</span>`;
}

async function hoverChange(e) {
  if (PV.fb && PV.fb.editing) return;
  if (e.target.closest('.fbox')) { clearTimeout(PV.tipT); PV.tipSeq++; return; }
  if (PV.dragging || e.buttons) return;
  clearTimeout(PV.tipT);
  const seq = PV.tipSeq = (PV.tipSeq || 0) + 1;   // (a later move: this one's answers not shown)
  PV.tipT = setTimeout(async () => {
    const c = await changeAt(e);
    if (seq !== PV.tipSeq) return;
    if (c) { tip(c.range ? (c.mixed ? '<b>Changed in these commits</b>, and since' : showOld(c.hunk)) : showOld(c.hunk) + '<div class="hint">Right-click to undo this change</div>', e); return; }
    const h = await hit(e);
    if (seq !== PV.tipSeq || PV.dragging || PV.fb?.editing || PV.cb) return;
    if (h && !h.gap) {
      const row = elementAt(h), formula = formulaRowAt(h), text = docText();
      const f = formula?.span || (row && {a: row.a, s: row.a, e: row.b, b: row.b});
      const st = formula || (row && {...row, x: row.x0});
      if (f && st) {
        if (PV.fb?.a !== f.a || PV.fb.p !== h.p) {
          formulaHide();
          const box = PV.fb = formulaBox(h.p, f, st);
          if (box) {
            box.hover = true; box.field = f.s === f.a;
            formulaView(box, text, 0);
          }
        }
        tip(null); return;
      }
    }
    leaveElement();
    // (else, after a moment more: the LaTeX of a title, a formula, a citation...)
    PV.tipT = setTimeout(async () => {
      const src = PV.fb && PV.fb.box.isConnected ? null : await latexAt(e);
      if (seq !== PV.tipSeq) return;
      tip(src ? `<span class="old">${esc(src.length > 400 ? src.slice(0, 400) + '…' : src)}</span>` : null, e);
    }, 380);
  }, 120);
}

// ---------- the pages' context menu ----------
const MODK = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';

function closeMenu(refocus) {
  PV.menuSeq = (PV.menuSeq || 0) + 1;   // (a menu still being made is not shown)
  const m = $('#pvmenu'); if (!m) return;
  m.remove();
  if (refocus) focusKb();
}

// a short message by the mouse (or the caret), gone after a few seconds
function generatedFeedback() {
  const r = PV.caret?.generated; if (!r) return false;
  const rect = PV.caretEl?.getBoundingClientRect() || pgEl(PV.caret.p)?.getBoundingClientRect();
  const hint = {
    'abstract heading':'Change \\abstractname in Split view.',
    'bibliography heading':'Change the bibliography heading in the LaTeX preamble.',
    'bibliography':'Edit the source bibliography entry.',
    'bibliography label':'Edit the entry text beside the label.',
    'table of contents':'Edit the original section title.',
    'list of captions':'Edit the original figure or table caption.',
    'footnote number':'Edit the text of the footnote.',
    'page number':'Change the page numbering in Split view.',
    'caption label':'Edit the caption text beside the label.',
    'section number':'Edit the heading text beside the number.',
    'list marker':'Edit the item text beside the marker.',
    'equation number':'Edit the equation beside the number.',
    'theorem label':'Edit the theorem declaration in Split view.'
  };
  if (rect) note(r.image ? 'Open the source that includes this image to edit it.' : 'LaTeX generates this ' + r.label + '. ' + (hint[r.label] || 'Edit the surrounding text.'),
    {clientX:rect.left,clientY:rect.bottom}, true);
  return true;
}
function note(text, e, fade = false) {
  let n = $('#pvnote');
  if (!n) { n = document.createElement('div'); n.id = 'pvnote'; document.body.appendChild(n); }
  clearTimeout(PV.noteT);
  n.getAnimations().forEach(a => a.cancel());
  n.setAttribute('role','status');
  n.textContent = text;
  Object.assign(n.style, {display: 'block', left: Math.max(4, Math.min(e.clientX, innerWidth - 440)) + 'px', top: (e.clientY + 8) + 'px'});
  if (e.clientY+8+n.offsetHeight > innerHeight-4) n.style.top=Math.max(4,Math.min(e.clientY-n.offsetHeight-8,innerHeight-n.offsetHeight-4))+'px';
  if (fade) n.animate([{opacity:1},{opacity:0}],{delay:1600,duration:350,fill:'forwards'});
  PV.noteT = setTimeout(() => { n.style.display = 'none'; }, fade ? 1950 : 3500);
}

// Right-click on the pages: the editor's menu (Cut, Copy, Paste, selecting; over a change, undoing
// it) instead of the browser's (the pages are canvases: "Copy image"). A right-click in the selection
// keeps it; elsewhere it first puts the caret there, as word processors do. Shift+right-click: the
// browser's menu.
async function contextMenu(e) {
  // (a finger's long press: the browser's own contextmenu for it comes after, or just before, ours --
  // touchSelect does it: the word selected, then this menu)
  if (!e.touch && (PV.lp || (PV.longPress && performance.now() - PV.longPress < 1500))) {
    e.preventDefault();
    if (PV.lp) { const lp = PV.lp; clearTimeout(lp.t); PV.lp = null; touchSelect(lp.x, lp.y, lp.target, lp.id); }
    return;
  }
  closeMenu();
  if (e.shiftKey) return;
  e.preventDefault();
  tip(null);
  const seq = PV.menuSeq, r0 = selRange();
  const [c, at] = await Promise.all([changeAt(e), offsetAt(e, false)]);
  if (seq !== PV.menuSeq) return;
  if (at && !e.keepSel && !(r0 && at.offset >= r0[0] && at.offset <= r0[1])) { PV.nearHint = at.near; setCaret(at.offset, at.p, false, at.generated); }
  const r = selRange(), H = c && !c.range && c.hunk, on = !!(PV.caret && S.view && !PV.caret.generated);   // (a range of commits: no undo -- it would put back the text from before the range, later edits too)
  const item = (a, label, ok, key) => `<div class="it${ok ? '' : ' off'}" role="menuitem" data-a="${a}"${ok ? ' tabindex="-1"' : ' aria-disabled="true"'}>` +
                                      `${label}${key ? `<span class="k">${MODK}${key}</span>` : ''}</div>`;
  const m = document.createElement('div');
  m.id = 'pvmenu'; m.tabIndex = -1; m.setAttribute('role', 'menu');
  m.innerHTML = (H ? item('revert', 'Undo this change', true) + `<div class="sub">${showOld(H)}</div><div class="sep"></div>` : '') +
    item('cut', 'Cut', !!r, 'X') + item('copy', 'Copy', !!r, 'C') + item('paste', 'Paste', on, 'V') + '<div class="sep"></div>' +
    item('word', 'Select word', on && !!at) + item('para', 'Select paragraph', on) + item('all', 'Select all', on, 'A') +
    '<div class="sep"></div>' + insertItems(item, on) + commentItem(item, on) + styleItems(item, on) +
    // (Document view: the LaTeX of what was pressed, in the LaTeX view: a mouse's double-click, the way there by touch)
    (mode() === 'doc' && S.view ? '<div class="sep"></div>' + item('latex', 'Show LaTeX', true) : '');
  document.body.appendChild(m);
  const w = m.offsetWidth, h = m.offsetHeight, my = e.menuY != null ? e.menuY : e.clientY;   // (by touch: under the finger's word)
  Object.assign(m.style, {left: Math.max(4, Math.min(e.clientX, innerWidth - w - 4)) + 'px',
                          top: (my + h > innerHeight - 4 ? Math.max(4, (e.menuY != null ? e.clientY - 34 : my) - h) : my) + 'px'});
  if (!e.touch) m.focus({preventScroll: true});   // (by touch: the keyboard field keeps it -- typing replaces the selection)
  m.addEventListener('keydown', menuKey);
  m.addEventListener('contextmenu', (ev) => ev.preventDefault());
  // (the pointer over an item: it has the focus; over Insert, its submenu opens -- over another item, it closes)
  m.addEventListener('mousemove', (ev) => {
    const it = ev.target.closest('.it'); if (!it) return;
    if (!it.classList.contains('has') && !it.closest('.subm')) subClose(m);   // (a greyed-out one too)
    if (it.classList.contains('off')) return;
    if (document.activeElement !== it) it.focus({preventScroll: true});
    if (it.classList.contains('has')) subOpen(it, false);
  });
  m.addEventListener('click', (ev) => {
    const it = ev.target.closest('.it:not(.off)'); if (!it) return;
    if (it.classList.contains('has')) { subOpen(it, true); return; }   // (by touch, or a click: the submenu, its first item focused)
    menuDo(it.dataset.a, e, c, at);
  });
}

// the menu's Insert submenu: a reference, an equation, a list -- where the caret (the selection) can
// have them; Insert itself off when none can be
function insertItems(item, on) {
  const text = on && PV.caret.file === S.file ? docText() : null, r = text ? selRange() : null, o = PV.caret ? PV.caret.offset : 0;
  const ref = on && !!PV.cd;
  const eq = !!text && !!PV.cd && envOk(text, r ? r[0] : o) && !(r && !selOk(text, r[0], r[1]));
  const ls = !!text && !!listTarget(text, r ? r[0] : o, r ? r[1] : o);
  const any = ref || eq || ls;
  return `<div class="it has${any ? '' : ' off'}" role="menuitem" data-a="insert" aria-haspopup="menu" aria-expanded="false"${any ? ' tabindex="-1"' : ' aria-disabled="true"'}>` +
    `Insert<span class="arr">▸</span><div class="subm" role="menu">` +
    item('ref', 'Reference…', ref) + item('eq', 'Equation', eq) + item('ul', 'Bulleted list', ls) + item('ol', 'Numbered list', ls) + '</div></div>';
}
// the submenu beside its item: to the right, or to the left where the window has no room for it
function subOpen(it, focus) {
  const m = it.closest('#pvmenu'), s = it.querySelector('.subm');
  if (it.getAttribute('aria-expanded') !== 'true') {
    subClose(m);
    it.setAttribute('aria-expanded', 'true');
    s.style.display = 'block';
    const ir = it.getBoundingClientRect(), mr = m.getBoundingClientRect(), w = s.offsetWidth, h = s.offsetHeight;
    const left = mr.right + w + 2 <= innerWidth - 4 ? mr.width - 4 : -w + 4;
    s.style.left = left + 'px';
    s.style.top = Math.max(4 - mr.top, Math.min(ir.top - mr.top - 5, innerHeight - 4 - h - mr.top)) + 'px';
  }
  if (focus) { const f = s.querySelector('.it:not(.off)'); if (f) f.focus({preventScroll: true}); }
}
function subClose(m) {
  for (const it of m.querySelectorAll('.it.has[aria-expanded="true"]')) {
    it.setAttribute('aria-expanded', 'false');
    it.querySelector('.subm').style.display = 'none';
  }
}
// the menu's Add comment: only while the comments are shown (the Comments button on)
function commentItem(item, on) {
  if (typeof Comments === 'undefined' || !Comments.shown()) return '';
  return item('comment', 'Add comment', on && !!S.file, MODK === '⌘' ? '⌥M' : 'Alt+M');
}
function styleItems(item, on) {
  const t = on ? styleTarget(docText(), PV.caret.offset, selRange()) : null;
  if (!t) return '';
  if (t.kind === 'slide') return '<div class="sep"></div>' + item('style-slide', 'Slide title', true);
  const now = t.kind === 'head' ? HEAD_LEVEL.indexOf(t.name) : 0;
  const one = (lv, label) => item('style' + lv, (lv === now ? '✓ ' : '') + label, lv !== now && (lv > 0 || t.kind === 'head'));
  return '<div class="sep"></div>' + one(1, 'Section') + one(2, 'Subsection') + one(3, 'Subsubsection') + one(0, 'Normal text');
}

// the menu by keyboard: arrows (Home, End) choose, Enter or Space does it, Escape or Tab closes it; on
// Insert, Right (Enter, Space) opens its submenu, and there Left or Escape goes back to Insert
function menuKey(ev) {
  const m = $('#pvmenu'), a = document.activeElement, sub = a && a.closest ? a.closest('.subm') : null;
  const its = [...(sub || m).querySelectorAll(sub ? '.it:not(.off)' : ':scope > .it:not(.off)')], i = its.indexOf(a), n = its.length;
  if (sub && (ev.key === 'ArrowLeft' || ev.key === 'Escape')) {
    ev.preventDefault(); const it = sub.closest('.it'); subClose(m); it.focus({preventScroll: true}); return;
  }
  if (!sub && i >= 0 && its[i].classList.contains('has') && ['ArrowRight', 'Enter', ' '].includes(ev.key)) { ev.preventDefault(); subOpen(its[i], true); return; }
  if (ev.key === 'Escape' || ev.key === 'Tab') { ev.preventDefault(); closeMenu(true); }
  else if (!n) return;
  else if (ev.key === 'ArrowDown') { ev.preventDefault(); its[(i + 1) % n].focus(); }
  else if (ev.key === 'ArrowUp') { ev.preventDefault(); its[i < 0 ? n - 1 : (i + n - 1) % n].focus(); }
  else if (ev.key === 'Home' || ev.key === 'End') { ev.preventDefault(); its[ev.key === 'Home' ? 0 : n - 1].focus(); }
  else if ((ev.key === 'Enter' || ev.key === ' ') && i >= 0) { ev.preventDefault(); its[i].click(); }
}

async function menuDo(a, e, c, at) {
  closeMenu(true);
  if (a === 'revert') {
    const H = c.hunk;
    PV.caret = {offset: H.ns, p: c.p, file: S.file};
    PV.anchor = null;
    edit(H.ns, H.ne, H.old);   // back to the committed text (the underline goes with it)
  } else if (a === 'cut' || a === 'copy') {
    const r = selRange(); if (!r) return;
    try { const lc = latexCopy(docText(), r[0], r[1]); await navigator.clipboard.writeText(lc.text); if (a === 'cut') cutCopied(lc); }
    catch (err) { if (!document.execCommand(a)) note(`The browser did not let the page use the clipboard: press ${MODK}${a === 'cut' ? 'X' : 'C'}.`, e); }   // (the copy and cut events below)
  } else if (a === 'paste') {
    let t;
    try {
      if (navigator.clipboard.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const type = item.types.find(t => t.startsWith('image/'));
          if (type) { await FigurePaste.insert(item.getType(type),true).catch(FigurePaste.report); return; }
        }
        const item = items.find(i => i.types.includes('text/plain'));
        t = item ? await (await item.getType('text/plain')).text() : '';
      } else t = await navigator.clipboard.readText();
    }
    catch (err) { note(`The browser did not let the page read the clipboard: press ${MODK}V to paste.`, e); return; }
    pasteText(t);
  } else if (a === 'word') dblClick(e, false);
  else if (a === 'latex') {   // (the selection's source, else what was pressed: a word, formula, figure)
    const r = selRange();
    if (r && PV.caret && PV.caret.file === S.file) select(r[0], r[1]); else dblClick(e, true);
  }
  else if (a === 'para') {   // the source paragraph at the caret: between blank lines
    const t = docText(), o = PV.caret.offset, re = /\n[ \t]*\n/g;
    let s = 0, x;
    while ((x = re.exec(t)) && x.index < o) s = x.index + x[0].length;
    let end = x ? x.index : t.length;
    while (s < end && /\s/.test(t[s])) s++;
    while (end > s && /\s/.test(t[end - 1])) end--;
    PV.anchor = s; setCaret(end, PV.caret.p, true);
  } else if (a === 'ref') {   // (a label chosen in a box at the caret: utoref{..}, or as the document can have it)
    cmdBox('label', bestRef(docPackages(docText())));
  } else if (a === 'comment') { if (typeof Comments !== 'undefined') Comments.startNew(); }
  else if (a === 'eq') envStart('equation', 'f');   // (a selection: the equation's LaTeX)
  else if (a === 'ul' || a === 'ol') listMake(a === 'ul' ? 'itemize' : 'enumerate');
  else if (a.startsWith('style')) {
    applyStyle(a === 'style-slide' ? -1 : +a.slice(5));
  } else if (a === 'all') {   // (the view stays where it is)
    const n = S.view.state.doc.length;
    PV.anchor = 0; PV.caret = {offset: n, p: PV.caret.p, file: S.file};
    S.view.dispatch({selection: {anchor: 0, head: n}});
    drawCaret(false); drawSelection();
  }
}

// ---------- touch: a long press selects, handles extend ----------
// A finger held still on a word (PV.lp, 450 ms): the word selected (as a double-click), handles
// under its ends and the menu (Cut, Copy, ...) under it. A handle dragged moves that end of the
// selection -- where the finger is, a little above it, so the finger does not hide it --; let go,
// the menu again. A tap elsewhere: the caret there, the selection and its handles gone.
const LONG_MS = 450;
function touchDown(e) {
  if (e.pointerType !== 'touch' || !e.isPrimary || e.target.closest('.fbox, .selh, #pvmenu')) { if (PV.lp) { clearTimeout(PV.lp.t); PV.lp = null; } return; }
  if (PV.lp) clearTimeout(PV.lp.t);
  closeMenu();   // (a finger on the page, not on the menu: the menu goes, as a click elsewhere closes it)
  const lp = {x: e.clientX, y: e.clientY, target: e.target, id: e.pointerId};
  lp.t = setTimeout(() => { if (PV.lp === lp) { PV.lp = null; touchSelect(lp.x, lp.y, lp.target, lp.id); } }, LONG_MS);
  PV.lp = lp;
}
function touchMove(e) {
  const lp = PV.lp;
  if (lp && e.pointerId === lp.id && Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > 10) { clearTimeout(lp.t); PV.lp = null; }   // (a scroll)
}
function touchUp(e) {
  const lp = PV.lp; if (lp && e.pointerId === lp.id) { clearTimeout(lp.t); PV.lp = null; }
  // (the mouse events a browser makes of a long press come when the finger lifts: kept out from then)
  if (PV.lpFinger === e.pointerId) { PV.lpFinger = null; PV.longPress = performance.now(); }
}
async function touchSelect(x, y, target, id) {
  PV.longPress = performance.now(); PV.lpFinger = id;
  closeMenu();
  const ev = {target, clientX: x, clientY: y, preventDefault() {}, shiftKey: false};
  const file = S.file;
  await dblClick(ev);
  PV.longPress = performance.now();
  if (navigator.vibrate) try { navigator.vibrate(8); } catch (err) { /* */ }
  // (a formula: its box, no menu; a word of another file: that file opens, selected there)
  if ((PV.fb && !PV.fb.field && PV.fb.box && PV.fb.box.isConnected) || S.file !== file || S.afterLoad) return;
  if (selRange()) { PV.touchSel = true; drawSelection(); }
  contextMenu(Object.assign(ev, {touch: true, keepSel: !!selRange(), menuY: y + 34}));
}
function handleDown(e) {
  const h = e.target.closest('.selh'), r = selRange();
  if (!h || !r || !PV.caret || PV.hdrag) return;   // (one handle at a time: a second finger is ignored)
  e.preventDefault(); e.stopPropagation();
  closeMenu();
  const id = e.pointerId, end = h.dataset.end, me = {id};
  PV.hdrag = me;
  // (the handle is drawn anew at each move -- its element replaced --: the pointer kept by the pages,
  // which stay, so its moves and its lifting still come)
  const box = $('#pages'); try { box.setPointerCapture(id); } catch (err) { /* */ }
  PV.anchor = end === 'a' ? r[1] : r[0];   // (the other end stays)
  setCaret(end === 'a' ? r[0] : r[1], undefined, true);
  let last = null, busy = false;
  const mv = async (ev) => {
    if (ev.pointerId !== id) return;
    ev.preventDefault();
    last = ev;
    if (busy) return;
    busy = true;
    try {
      while (last && PV.hdrag === me) {
        const q = last; last = null;
        const x = q.clientX, y = q.clientY - 26, t = document.elementFromPoint(x, y);   // (above the finger: the handle hangs under the line)
        const at = t && t.closest('.pg') ? await offsetAt({target: t, clientX: x, clientY: y}, false) : null;
        if (PV.hdrag === me && at && !at.remote && PV.caret && at.offset !== PV.caret.offset) setCaret(at.offset, at.p, true, at.generated);
      }
    } finally { busy = false; }
  };
  const up = (ev) => {
    if (ev.pointerId !== id) return;
    removeEventListener('pointermove', mv); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
    try { box.releasePointerCapture(id); } catch (err) { /* */ }
    if (PV.hdrag === me) PV.hdrag = null;
    drawSelection();
    if (selRange()) contextMenu({target: ev.target, clientX: ev.clientX, clientY: ev.clientY - 26, menuY: ev.clientY + 20,
                                  preventDefault() {}, shiftKey: false, touch: true, keepSel: true});
  };
  addEventListener('pointermove', mv, {passive: false}); addEventListener('pointerup', up); addEventListener('pointercancel', up);
}

async function mouseMove(e) {
  hoverChange(e);
  if (!PV.dragging || !(e.buttons & 1) || PV.moveBusy) return;
  PV.moveBusy = true;
  try {
    const at = await offsetAt(e, false);
    if (at && !at.remote && PV.caret && at.offset !== PV.caret.offset) setCaret(at.offset, at.p, true, at.generated);
  } finally { PV.moveBusy = false; }
}

// the end of a drag: a drag that went nowhere is a plain click (no selection)
function mouseUp() {
  if (PV.dragging && PV.caret && PV.anchor === PV.caret.offset) PV.anchor = null;
  PV.dragging = false;
  if (PV.gap && selRange()) setGap(null);   // (a selection: the page as TeX set it, where the selection is drawn)
}

function normFigPath(p) {
  return String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\.(png|jpe?g|pdf|eps|svg|webp|gif)$/i, '').toLowerCase();
}

function imgOpBox(op) {
  const x0 = op.h, y0 = op.v - op.ht, x1 = op.h + op.w, y1 = op.v;
  if (!op.m) return {x0, y0, x1, y1};
  const m = op.m;
  const pts = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
  return {
    x0: Math.min(...pts.map(q => q[0])), y0: Math.min(...pts.map(q => q[1])),
    x1: Math.max(...pts.map(q => q[0])), y1: Math.max(...pts.map(q => q[1])),
  };
}

function figureAt(h) {
  const imgs = h && h.pg && (h.pg.imgs || h.pg.ops.filter(op => op.t === 'i'));
  if (!imgs || !imgs.length) return null;
  const pad = 6 * SP_PER_BP;
  for (let i = imgs.length - 1; i >= 0; i--) {
    const op = imgs[i], b = imgOpBox(op);
    if (h.x >= b.x0 - pad && h.x <= b.x1 + pad && h.y >= b.y0 - pad && h.y <= b.y1 + pad) return op;
  }
  return null;
}

function findFigureInText(text, wantPath, occIndex) {
  const normWant = normFigPath(wantPath);
  if (!normWant) return null;
  const literals = typeof formulaIndex === 'function' ? formulaIndex(text).literals : [];
  const figs = typeof figureFields === 'function' ? figureFields(text) : [];
  const re = /\\includegraphics\s*(?:\[[^\]]*\]\s*)?\{([^}\n]+)\}/g;
  const hits = [];
  for (let m; (m = re.exec(text));) {
    if (typeof rangeAtOffset === 'function' && rangeAtOffset(literals, m.index)) continue;
    const np = normFigPath(m[1]);
    if (np === normWant || np.endsWith('/' + normWant) || normWant.endsWith('/' + np)) {
      const fig = figs.find(f => m.index >= f.start && m.index <= f.end);
      if (fig) {
        const closeRe = new RegExp('\\\\end\\s*\\{' + fig.env.replace('*', '\\*') + '\\}');
        const cm = closeRe.exec(text.slice(fig.end));
        hits.push({start: fig.start, end: fig.end + (cm ? cm[0].length : 0)});
      } else {
        hits.push({start: m.index, end: m.index + m[0].length});
      }
    }
  }
  if (!hits.length) return null;
  return hits[Math.min(occIndex, hits.length - 1)];
}

async function findFigureSource(op, pageNum) {
  const want = normFigPath(op.path);
  let occ = 0;
  for (let p = 1; p <= pageNum; p++) {
    const pg = pageNow(PV.hashes[p]);
    if (!pg || !pg.imgs) continue;
    for (const im of pg.imgs) {
      if (p === pageNum && im === op) break;
      if (normFigPath(im.path) === want) occ++;
    }
  }
  if (S.view && S.file && /\.(tex|ltx)$/i.test(S.file)) {
    const hit = findFigureInText(docText(), op.path, occ);
    if (hit) return {file: S.file, ...hit};
  }
  const files = (S.info && S.info.files || []).filter(f => /\.(tex|ltx)$/i.test(f) && f !== S.file);
  for (const f of files) {
    const r = await api('/api/file?' + new URLSearchParams({repo: S.repo, path: f}));
    if (!r.ok || !r.d || typeof r.d.content !== 'string') continue;
    const hit = findFigureInText(r.d.content, op.path, occ);
    if (hit) return {file: f, ...hit};
  }
  return null;
}

// the last pointer pressed: a finger's double tap or long press selects, never switches views
let lastPointer = 'mouse';
document.addEventListener('pointerdown', (e) => { lastPointer = e.pointerType; }, true);
const byTouch = (e) => !!(e && e.touch) || lastPointer === 'touch';
async function dblClick(e, toSource) {
  if (e.target.closest('.fbox')) return;
  e.preventDefault();
  const h = await hit(e); if (!h || h.gap) return;
  // (Document view: a double-click switches to the LaTeX view, the source of what was clicked --
  // a word, citation, formula or figure -- selected; Split view: the caret here, the source beside
  // it scrolled there. By touch -- a long press, a double tap --: selected on the page, as in Split
  // view; the menu's Show LaTeX switches: toSource true. Its Select word: false, never)
  const jump = mode() === 'doc' && (toSource ?? !byTouch(e));
  const figOp = figureAt(h);
  if (figOp && (jump || mode() !== 'doc')) {
    const loc = await findFigureSource(figOp, h.p);
    if (loc) { withFile(loc.file, () => select(loc.start, loc.end)); return; }
  }
  const gr = generatedAt(h);
  if (gr) { setCaret(gr.o,h.p,false,gr); return; }
  const f = formulaAt(h);
  if (f && jump) { formulaHide(); select(f.s, f.e); return; }   // (Document view: the formula's LaTeX selected in the source)
  if (f) { openFormula(h.p, f); return; }   // (Split view: its LaTeX in a box)
  const k = wordNear(h.pg, h.x, h.y); if (k < 0) return;
  if (alignPage(h.pg)[k] === GEN) {   // (a citation's text: its command selected)
    const w = pageWords(h.pg)[k], a = citeStop(h.pg, w, w.x0, -1), b = citeStop(h.pg, w, w.x1, 1);
    if (a && b && a.o < b.o && jump) { select(a.o, b.o); return; }
    if (a && b && a.o < b.o) { PV.anchor = a.o; PV.nearHint = {p: h.p, x: b.x, v: b.v}; setCaret(b.o, h.p, true); }
    return;
  }
  const loc = wordSource(h.pg, k);
  if (!loc) {
    const r = await api('/api/doc/locate', {repo: S.repo, ...context(h.pg, k)});
    if (r.ok) withFile(r.d.path, () => { if (jump) { select(r.d.start, r.d.end); return; } PV.anchor = r.d.start; setCaret(r.d.end, h.p, true); revealInEditor(); });
    return;
  }
  if (jump) { select(loc.start, loc.end); return; }
  PV.anchor = loc.start;
  setCaret(loc.end, h.p, true);
  revealInEditor();
}

// ---------- a formula's LaTeX, in a box ----------
// The caret in a formula (a click, the arrow keys): a box under it shows the formula's LaTeX and the
// caret in it. Typing goes on at the caret as anywhere; the caret out of the formula closes the box.
// Enter, a click in the box or a double-click on the formula: the caret into the box, to edit the
// LaTeX there -- each key to the source at once, the page above showing the formula as it becomes.
// In the box, Enter: done, the caret after the formula; Esc: back to the page where the caret was
// in the box, the box closed (what was typed stays: Ctrl+Z undoes it). Esc on the page closes the
// box until the caret leaves the formula.

// the formula around offset o of text: {a, b: the whole (delimiters too), s, e: its LaTeX}, or null
// Closed and unfinished formulas, indexed once per document revision. Literal regions
// share the same scan so a printed command or dollar in verbatim cannot become an editor.
let mathIndex;
function formulaIndex(text) {
  if (mathIndex?.text === text) return mathIndex;
  const spans = [], literals = [];
  const tokens = /%[^\n]*|\\(?:begin|end)\s*\{[^{}\n]+\}|\\verb\*?(?![A-Za-z@])|\\[A-Za-z@]+|\\[\s\S]|[{}$]|\n[ \t]*\n/g;
  let active, bodyStart = -1, bodyEnd = -1;
  const finish = (e, b, closed) => {
    spans.push({a: active.a, s: active.s, e, b, closed});
    active = null;
  };
  for (let m; (m = tokens.exec(text));) {
    const token = m[0], a = m.index;
    if (token[0] === '%') { literals.push({s: a, e: tokens.lastIndex - 1}); continue; }
    if (/^\\verb\*?$/.test(token)) {
      const delim = text[tokens.lastIndex];
      if (!delim || /\s/.test(delim)) continue;
      const nl = text.indexOf('\n', tokens.lastIndex), z = text.indexOf(delim, tokens.lastIndex + 1);
      tokens.lastIndex = z >= 0 && (nl < 0 || z < nl) ? z + 1 : nl < 0 ? text.length : nl;
      literals.push({s: a, e: tokens.lastIndex - 1}); continue;
    }
    const env = /^\\(begin|end)\s*\{([^}]+)\}$/.exec(token);
    if (env && env[1] === 'begin' && env[2] === 'document' && bodyStart < 0) bodyStart = tokens.lastIndex;
    if (env?.[2] === 'document' && env[1] === 'end' && bodyStart >= 0 && bodyEnd < 0) bodyEnd = a;
    if (env && env[1] === 'begin' && (VERB_ENV.test(env[2]) || env[2] === 'comment')) {
      const close = '\\end{' + env[2] + '}', z = text.indexOf(close, tokens.lastIndex);
      tokens.lastIndex = z < 0 ? text.length : z + close.length;
      literals.push({s: a, e: tokens.lastIndex - 1}); continue;
    }
    if (token[0] === '\n') {
      if (active && !active.env) finish(a, a, false);
      continue;
    }
    if (active) {
      if (token === '{') { active.depth++; continue; }
      if (token === '}') { active.depth = Math.max(0, active.depth - 1); continue; }
      // An inline formula inside a text argument belongs to the enclosing equation's source.
      if (active.depth) continue;
      if (token === '$' && active.close === '$$' && text[tokens.lastIndex] === '$') {
        tokens.lastIndex++; finish(a, tokens.lastIndex, true);
      } else if (active.env ? env?.[1] === 'end' && env[2] === active.env : token === active.close) {
        finish(a, tokens.lastIndex, true);
      }
    } else {
      let close, name;
      if (env?.[1] === 'begin' && MATH_ENVS.test(env[2])) name = env[2];
      else if (token === '$') { close = '$'; if (text[tokens.lastIndex] === '$') { close = '$$'; tokens.lastIndex++; } }
      else if (token === '\\(') close = '\\)';
      else if (token === '\\[') close = '\\]';
      if (name || close) active = {a, s: tokens.lastIndex, env: name, close, depth: 0};
    }
  }
  if (active) finish(text.length, text.length, false);
  return mathIndex = {text, spans, literals, bodyStart, bodyEnd};
}

function rangeAtOffset(ranges, o) {
  let lo = 0, hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid].e < o) lo = mid + 1;
    else hi = mid;
  }
  const r = ranges[lo];
  return r && r.s <= o ? r : null;
}

function mathSpan(text, o) {
  const r = rangeAtOffset(formulaIndex(text).spans, o);
  return r?.closed ? r : null;
}

// a reference's or a citation's command, exactly text a..b (spaces around it aside): {a, s, e, b} as
// mathSpan's (its LaTeX the whole command), or null
function fieldSpan(text, a, b) {
  // (word~\cite{..}: the tie's not its)
  while (a < b && (/\s/.test(text[a]) || (text[a] === '~' && !escaped(text, a)))) a++;
  while (b > a && (/\s/.test(text[b - 1]) || (text[b - 1] === '~' && !escaped(text, b - 1)))) b--;
  if (sourceObjects(text).some(obj=>obj.a===a && obj.b===b)) return {a,s:a,e:b,b};
  const m = /^\\([A-Za-z]+)\*?(?:\[[^\]\n]*\])*\{[^{}\n]*\}$/.exec(text.slice(a, b));
  return m && FIELD_CMD.test(m[1]) && !/^(?:url|href|footnotemark)$/.test(m[1]) ? {a, s: a, e: b, b} : null;
}
// the formula under a mouse hit {p, pg, x, y}: its span (mathSpan) and the stop clicked, or null
function elementAt(h, includeMargins = false) {
  pageStops(h.pg);
  const rows = h.pg.stops.elements.filter(r => h.y >= r.y0 && h.y <= r.y1);
  const direct = rows.find(r => h.x >= r.x0 && h.x <= r.x1);
  if (direct || !includeMargins) return direct;
  const ws = pageWords(h.pg);
  let nearest, distance = Infinity;
  for (const r of rows) {
    const dx = Math.max(r.x0 - h.x, h.x - r.x1);
    if (!ws[r.k].t && dx < distance && dx <= r.y1 - r.y0) { nearest = r; distance = dx; }
  }
  return nearest;
}
function formulaRowAt(h) {
  // Pointer events can report integer CSS pixels even for subpixel accent strokes.
  const pad = 1 / pageScale(h.p);
  const hits = h.pg.stops.formulas.filter(r => h.x >= r.x0 - pad && h.x <= r.x1 + pad && h.y >= r.y0 - pad && h.y <= r.y1 + pad);
  if (hits.length <= 1) return hits[0];
  // Tall fractions on adjacent lines can have overlapping line boxes. Prefer the actual ink.
  let best, distance = Infinity, middle = Infinity;
  for (const row of hits) {
    for (const g of row.ink.length ? row.ink : [row]) {
      const dx = Math.max(0, g.x0 - h.x, h.x - g.x1), dy = Math.max(0, g.y0 - h.y, h.y - g.y1);
      const d = dx * dx + dy * dy;
      const center = Math.abs(h.x - (g.x0 + g.x1) / 2) + Math.abs(h.y - (g.y0 + g.y1) / 2);
      if (d < distance || (d === distance && center < middle)) { best = row; distance = d; middle = center; }
    }
  }
  return best;
}
function formulaAt(h) {
  let best = null, bd = 30 * SP_PER_BP;
  for (const st of pageStops(h.pg)) {
    const dy = h.y < st.y0 ? st.y0 - h.y : h.y > st.y1 ? h.y - st.y1 : 0;
    const d = Math.abs(st.x - h.x) + 4 * dy;
    if (d < bd) { bd = d; best = st; }
  }
  if (!best) return null;
  const sp = mathSpan(docText(), best.o);
  return sp && {...sp, st: best};
}

// the box for formula sp (mathSpan) on page p, under its stops near st ({x, y0, y1, v}): PV.fb
function formulaBox(p, sp, st) {
  const el = pgEl(p), pg = pageNow(PV.hashes[p]); if (!el || !pg) return null;
  const hl = document.createElement('div'), box = document.createElement('div');
  hl.className = 'fhl'; box.className = 'fbox';
  const f = {p, a: sp.a, s: sp.s, len: sp.e - sp.s, tail: sp.b - sp.e, box, hl, el, editing: false};
  // where it is on the page: its stops near st (again once the page shows it changed)
  // (a rectangle per line: inline math TeX broke across lines is two pieces, as a selection is, not
  // one box around both lines and the words beside it)
  f.more = [];
  f.place = (first) => {
    const pg2 = pageNow(PV.hashes[p]) || pg, k = pageScale(p), a = f.a, b = f.s + f.len + f.tail;
    const ws = pageWords(pg2), rows = new Map();   // line -> {x0, x1, y0, y1, v}
    const add = (line, gx0, gx1, gy0, gy1, v) => {
      const R = rows.get(line);
      if (!R) rows.set(line, {x0: gx0, x1: gx1, y0: gy0, y1: gy1, v});
      else { R.x0 = Math.min(R.x0, gx0); R.x1 = Math.max(R.x1, gx1); R.y0 = Math.min(R.y0, gy0); R.y1 = Math.max(R.y1, gy1); }
    };
    // (only inline math -- $...$, \(...\) -- is split by line: in a display, a fraction's numerator
    // and denominator are lines of their own to pageWords, not TeX's lines)
    const open = docText().slice(f.a, f.s), inline = open === '$' || open === '\\(';
    const lineOf = (w) => (inline && w && w.line !== undefined ? w.line : 'x');
    for (const t of pageStops(pg2)) {
      if (t.o < a || t.o > b || Math.abs(t.v - st.v) > 120 * SP_PER_BP) continue;
      // (a display's: not the stop after its \end -- by the equation's number --, the number not in it)
      if (!inline && (t.disp || t.o > f.s + f.len)) continue;
      const w = ws[t.k]; add(lineOf(w), t.x, t.x, t.y0, t.y1, w ? w.lv : t.v);
    }
    // (and the ink of every glyph and rule TeX says comes from the formula: the stops are where a
    // caret goes -- a fraction's numerator, a superscript, a radical or a fraction bar reach past them)
    // (only what its LaTeX makes: an equation's number comes from its \end{equation})
    const sp = srcPg(pg2), near = (v) => Math.abs(v - st.v) <= 120 * SP_PER_BP, ia = f.s, ib = f.s + f.len;
    if (sp) {
      for (const w of ws) {
        if (!w.ops || !near(w.v)) continue;
        const nx = w.nx && w.nx.length === w.ops.length + 1 ? w.nx : null;
        for (let i = 0; i < w.ops.length; i++) {
          const o = srcOff(sp, w.ops[i]);
          if (o >= ia && o < ib) add(lineOf(w), nx ? nx[i] : w.x0, nx ? nx[i + 1] : w.x1, w.y0, w.y1, w.lv);
        }
      }
      for (const op of pg2.ops) {
        if (op.t !== 'r' || !near(op.v)) continue;
        const o = srcOff(sp, op);
        if (o < ia || o >= ib) continue;
        // (a rule -- a fraction bar, a radical's -- on the line whose baseline is nearest)
        let line = 'x', dv = Infinity;
        for (const [l, R] of rows) if (R.v !== undefined && Math.abs(R.v - op.v) < dv) { dv = Math.abs(R.v - op.v); line = l; }
        add(line, op.h, op.h + op.w, op.v - op.ht, op.v, op.v);
      }
    }
    // For atomic commands use their ink. Neighbouring words can share a source boundary.
    const elementRows = pg2.stops.elements.filter(r => r.a === f.s && r.b === f.s + f.len && near(r.v));
    if (elementRows.length) {
      rows.clear();
      for (const r of elementRows) add(ws[r.k].line, r.x0, r.x1, r.y0, r.y1, r.v);
    }
    const formulaRows = pg2.stops.formulas.filter(r => r.span.a === a && near(r.v));
    if (formulaRows.length) {
      rows.clear();
      for (const row of formulaRows) add(lineOf(ws[row.k]), row.x0, row.x1, row.y0, row.y1, row.v);
    }
    const real = rows.size > 0;
    if (!real) {
      if (!first) return;
      rows.set('x', {x0: st.x, x1: st.x, y0: st.y0, y1: st.y1});
    }
    // (pieces that overlap in height are one: an inline \displaystyle fraction's parts)
    const list = [];
    for (const R of [...rows.values()].sort((u, w) => u.y0 - w.y0)) {
      const L = list[list.length - 1];
      if (L && R.y0 < L.y1) { L.x0 = Math.min(L.x0, R.x0); L.x1 = Math.max(L.x1, R.x1); L.y1 = Math.max(L.y1, R.y1); }
      else list.push(R);
    }
    while (f.more.length < list.length - 1) { const m = document.createElement('div'); m.className = 'fhl'; el.append(m); f.more.push(m); }
    while (f.more.length > list.length - 1) f.more.pop().remove();
    list.forEach((R, i) => Object.assign((i ? f.more[i - 1] : hl).style,
      {left: (R.x0 * k - 3) + 'px', top: (R.y0 * k - 3) + 'px', width: ((R.x1 - R.x0) * k + 6) + 'px', height: ((R.y1 - R.y0) * k + 6) + 'px'}));
    const last = list[list.length - 1];
    f.center = (last.x0 + last.x1) * k / 2;
    box.style.top = (last.y1 * k + 8) + 'px';
    f.keepIn();
  };
  // (its right edge on the page as it grows -- the LaTeX box widens with the formula --: else the
  // pages scroll sideways and its end is cut off)
  f.keepIn = () => {
    const w = box.offsetWidth;
    box.style.left = Math.max(4, Math.min(f.center - w / 2, el.clientWidth - w - 4)) + 'px';
  };
  // (the box in the view: a formula near the view's bottom (or top) has its box under it out of sight
  // -- the pages scroll, by as little as shows it (the formula itself kept in view) --; only for a
  // formula that is in view: one scrolled away from is left where it is)
  // (where it is once a glide on its way ends: the caret's own, to a formula just past the view's
  // edge; the view: the visual viewport's part of it -- a phone's keyboard covers the rest)
  f.reveal = () => {
    const pages = $('#pages'); if (!pages || !box.isConnected || PV.fb !== f) return;
    const b = pages.getBoundingClientRect(); if (!b.height) return;
    const vv = window.visualViewport, top0 = vv ? Math.max(b.top, vv.offsetTop) : b.top, bot0 = vv ? Math.min(b.bottom, vv.offsetTop + vv.height) : b.bottom;
    const lastHl = f.more.length ? f.more[f.more.length - 1] : hl;
    const r = box.getBoundingClientRect(), h = hl.getBoundingClientRect(), hz = lastHl.getBoundingClientRect();
    const cur = PV.glide ? PV.glide.to : pages.scrollTop, off = cur - pages.scrollTop;
    if (hz.bottom - off < top0 || h.top - off > bot0) return;
    const top = Math.min(r.top, h.top) - off, bottom = r.bottom - off;
    let d = bottom > bot0 - 12 ? bottom - (bot0 - 12) : 0;
    if (top - d < top0 + 30) d = top - (top0 + 30);   // (30: as the caret's own scroll keeps it)
    if (Math.abs(d) >= 1) glideTo(pages, cur + d);
  };
  f.replace = () => { clearTimeout(f.again); f.again = setTimeout(() => { if (PV.fb === f) f.place(false); }, 700); };
  el.append(hl, box);
  f.place(true);
  requestAnimationFrame(() => { if (!f.hover) f.reveal(); });   // (once its view or LaTeX box is in it)
  return f;
}

// the box showing the formula's LaTeX with the caret at c in it (not focused: the page has the keys)
function formulaView(f, text, c) {
  if (!f.view) {
    const v = f.view = document.createElement('div'), hint = document.createElement('div');
    v.className = 'fview'; hint.className = 'fhint';
    hint.textContent = 'Enter: edit the LaTeX · Esc: hide';
    f.box.append(v, hint);
    // (a click in it: the caret into the box there)
    v.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || PV.fb !== f) return;
      e.preventDefault(); e.stopPropagation();   // (the view is replaced: not the page's click)
      const at = viewOffset(v, e);
      formulaEdit(f, at === null ? f.c : at, at !== null);
    });
  }
  const src = text.slice(f.s, f.s + f.len);
  f.c = Math.max(0, Math.min(src.length, c));
  f.view.textContent = src;
  if (f.keepIn) f.keepIn();
}
// the character offset in v's text at a mouse event (null: not known)
function viewOffset(v, e) {
  let node = null, off = 0;
  if (document.caretPositionFromPoint) { const r = document.caretPositionFromPoint(e.clientX, e.clientY); if (r) { node = r.offsetNode; off = r.offset; } }
  else if (document.caretRangeFromPoint) { const r = document.caretRangeFromPoint(e.clientX, e.clientY); if (r) { node = r.startContainer; off = r.startOffset; } }
  if (!node || node.nodeType !== 3 || !v.contains(node)) return null;
  let n = 0;
  const w = document.createTreeWalker(v, NodeFilter.SHOW_TEXT);
  for (let t; (t = w.nextNode());) { if (t === node) return n + off; n += t.length; }
  return null;
}

// Both the command picker and a reopened citation complete the current comma-separated key.
function citationArgument(source) {
  return /^(\\[A-Za-z]*cite[A-Za-z]*\*?\s*(?:\[[^\]\n]*\]\s*)*\{)([^{}]*)(\})?$/i.exec(source);
}

function labelArgument(source) {
  return /^(\\(?:eqref|ref)\*?\s*\{)([^{}]*)(\})?$/.exec(source);
}

// The two pickers share their layout, filtering and keyboard navigation. A document
// reference replaces one label. A citation can complete one slot in a list of papers.
function referencePicker({box,input,isNew,accept,importPaper,close,reveal,labelCommand}) {
  const argument = labelCommand ? labelArgument : citationArgument;
  const panel=document.createElement('div'), filter=document.createElement('input');
  const results=document.createElement('div'), local=document.createElement('div'), online=document.createElement('div');
  const message=document.createElement('small');
  box.classList.add('citationbox');
  panel.className='citechoices'; results.className='citescroll'; local.className=online.className='citeresults';
  filter.type='search'; filter.placeholder=labelCommand ? 'Find a label by key, caption or equation' : 'Find a reference by title, author or key';
  filter.setAttribute('aria-label',labelCommand ? 'Find a document label' : 'Find a reference');
  local.setAttribute('aria-label',labelCommand ? 'Document labels' : 'Project references'); online.setAttribute('aria-label','Online papers');
  message.setAttribute('role','status');
  results.append(local,online,message); panel.append(filter,results); box.append(panel);
  const original=new Set(isNew ? [] : (argument(input.value)?.[2] || '').split(',').map(s=>s.trim()));
  const entries=new Map();
  let selected='', papers=[], status='', loadMessage='Loading project references…', fragment='', edited=false, applying=false;
  let disposed=false, frame;
  const add=items=>{for(const entry of items) {
    if (!entries.has(entry.key) || entry.what || entry.alias) entries.set(entry.key,{...entries.get(entry.key),...entry});
  }};
  const sourceLabels = labelCommand ? docLabels(docText(),'') : [];
  function updateAux(aux) {
    if (!labelCommand || disposed) return;
    entries.clear();
    const numbers = new Map(docLabels('',aux).map(l => [l.key,l]));
    for (const l of sourceLabels) {
      if (entries.has(l.key)) continue;
      entries.set(l.key,{...l,n:numbers.get(l.key)?.n || ''});
      numbers.delete(l.key);
    }
    for (const l of numbers.values()) entries.set(l.key,l);
    render();
  }
  if (!labelCommand) add(docCites(docText(),auxNow()));

  function layout() {
    cancelAnimationFrame(frame);
    frame=requestAnimationFrame(()=>{
      if (!box.isConnected || disposed) return;
      const pages=$('#pages'), pg=box.closest('.pg'), pane=pages.getBoundingClientRect(), page=pg.getBoundingClientRect();
      const vv=window.visualViewport;
      const left=Math.max(pane.left,page.left,vv?.offsetLeft || 0)+4;
      const right=Math.min(pane.right,page.right,vv ? vv.offsetLeft+vv.width : innerWidth)-4;
      const top=Math.max(pane.top,vv?.offsetTop || 0)+4, bottom=Math.min(pane.bottom,vv ? vv.offsetTop+vv.height : innerHeight)-4;
      box.style.setProperty('--cite-width',Math.max(1,right-left)+'px');
      box.style.setProperty('--cite-height',Math.max(1,bottom-top)+'px');
      const b=box.getBoundingClientRect();
      box.style.left=(Math.max(left,Math.min(right-b.width,b.left))-page.left)+'px';
      if (reveal) reveal();
      else if (b.top < bottom+32 && b.bottom > bottom) pages.scrollTop+=b.bottom-bottom;
      else if (b.top < top && b.bottom > top-32) pages.scrollTop+=b.top-top;
    });
  }
  const resize=new ResizeObserver(layout);
  resize.observe($('#pages'));
  window.visualViewport?.addEventListener('resize',layout);
  function activeSlot() {
    const m=argument(input.value);
    if (!m) return null;
    if (labelCommand) return {m,keys:m[2],token:m[2].trim(),replace:true};
    const keys=m[2], pos=Math.max(0,Math.min(keys.length,(input.selectionStart ?? input.value.length)-m[1].length));
    const a=keys.lastIndexOf(',',pos-1)+1, next=keys.indexOf(',',pos), b=next<0 ? keys.length : next;
    const token=keys.slice(a,b).trim();
    // Opening a finished citation offers another paper. Typing a key replaces just that slot.
    const replace=isNew || edited && (!token || !original.has(token));
    return {m,keys,a,b,token,replace};
  }
  function choosing(slot,key) {
    if (labelCommand) return slot.m[1]+key+'}';
    const {m,keys,a,b,replace}=slot;
    if (replace) {
      const current=keys.slice(a,b), leading=current.match(/^\s*/)[0];
      return m[1]+keys.slice(0,a)+leading+key+keys.slice(b)+'}';
    }
    const sep=keys.trim() && !/,\s*$/.test(keys) ? ',' : '';
    return m[1]+keys+sep+key+'}';
  }
  const buttons=()=>[...results.querySelectorAll('button')];
  function mark(id,scroll=false) {
    selected=id;
    for (const b of buttons()) {
      const on=b.dataset.id===id;
      b.classList.toggle('on',on);
      if (on) {
        b.setAttribute('aria-current','true');
        if (scroll) {
          const r=b.getBoundingClientRect(), v=results.getBoundingClientRect();
          if(r.top<v.top) results.scrollTop+=r.top-v.top;
          else if(r.bottom>v.bottom) results.scrollTop+=r.bottom-v.bottom;
        }
      } else b.removeAttribute('aria-current');
    }
  }
  function choose(key) {
    const slot=activeSlot(); if(!slot)return;
    const value=choosing(slot,key);
    selected=''; fragment=''; filter.value=''; edited=false; applying=true;
    original.add(key);
    try {accept(value);} finally {applying=false;}
    if (!disposed) { search.update(); render(); input.focus({preventScroll:true}); }
  }
  function render() {
    if (disposed) return;
    const slot=activeSlot();
    panel.hidden=!slot; if (!slot) return;
    const used=new Set(slot.keys.split(',').map(s=>s.trim()));
    if (slot.replace) used.delete(slot.token);
    const q=filter.value.trim(), matches=[];
    for (const entry of entries.values()) if (!used.has(entry.key) && References.matches(entry,q)) matches.push(entry);
    if (labelCommand) {
      const term=q.toLowerCase(), rank=l=>l.key.toLowerCase()===term ? 0 : l.key.toLowerCase().startsWith(term) ? 1 : 2;
      matches.sort((a,b)=>rank(a)-rank(b) || (labelCommand==='eqref' ? Number(b.kind==='Equation')-Number(a.kind==='Equation') : 0));
    }
    const selectedFocus=results.contains(document.activeElement);
    local.replaceChildren(...matches.map(entry=>{
      const b=document.createElement('button'); b.type='button'; b.dataset.id='local:'+entry.key;
      b.textContent=[entry.key, labelCommand && [entry.kind,entry.n].filter(Boolean).join(' '), entry.what].filter(Boolean).join(' · ');
      b.onclick=()=>choose(entry.key); return b;
    }));
    if(!matches.length) local.textContent=loadMessage || (labelCommand ? (q ? 'No matching labels.' : 'No labels in this document.') : q ? 'No matching project references.' : 'No more project references.');
    online.replaceChildren(...papers.map(p=>{
      const b=References.paperButton(p,()=>{
        const slot=activeSlot(); if(slot)importPaper(p,key=>choosing(slot,key));
      });
      b.dataset.id='online:'+p.id; return b;
    }));
    message.textContent=status;
    if (!buttons().some(b=>b.dataset.id===selected)) selected='';
    mark(selected);
    if (selectedFocus) {
      const active=buttons().find(b=>b.dataset.id===selected);
      (active||filter).focus({preventScroll:true});
    }
    layout();
  }
  const search=labelCommand ? {update:render,dispose(){}} : References.typeahead(filter,(items,msg)=>{papers=items;status=msg;render();});
  function sync() {
    if (applying || disposed) return;
    edited=true; selected='';
    const slot=activeSlot(), next=slot?.replace ? slot.token : '';
    fragment=next; filter.value=next; search.update();
  }
  input.addEventListener('input',sync);
  filter.addEventListener('input',()=>{selected='';render();});
  function keydown(e) {
    if(e.isComposing || e.ctrlKey || e.metaKey || e.altKey || !argument(input.value))return;
    const list=buttons(), active=list.findIndex(b=>b.dataset.id===selected);
    const inRow=results.contains(e.target);
    if(e.key==='Escape') {
      e.preventDefault(); e.stopPropagation(); close(); return;
    }
    if(['ArrowDown','ArrowUp','PageDown','PageUp'].includes(e.key)) {
      if(!list.length)return;
      const step=e.key.startsWith('Page') ? Math.max(1,Math.floor(results.clientHeight/(list[0].offsetHeight||24))) : 1;
      const down=e.key.endsWith('Down'), i=active<0 ? (down?0:list.length-1) :
        Math.max(0,Math.min(list.length-1,active+(down?step:-step)));
      e.preventDefault(); e.stopPropagation(); mark(list[i].dataset.id,true); list[i].focus({preventScroll:true}); return;
    }
    if ((e.key==='Enter'||e.key==='Tab'&&!e.shiftKey) && !e.shiftKey) {
      const pending=fragment || /,\s*\}?$/.test(input.value);
      const b=inRow ? e.target.closest('button') : list[active] || ((e.target===filter || isNew || pending) && list[0]);
      if (b) {e.preventDefault();e.stopPropagation();b.click();return;}
      if(e.target===filter && e.key==='Enter'){e.preventDefault();e.stopPropagation();return;}
      if(isNew && e.key==='Enter'){e.preventDefault();e.stopPropagation();finish();return;}
    }
    if(inRow && (e.key==='Home' || e.key==='End')){
      const b=e.key==='Home'?list[0]:list.at(-1);
      if(b){e.preventDefault();e.stopPropagation();mark(b.dataset.id,true);b.focus({preventScroll:true});}
    } else if (inRow && e.key.length===1 && !e.isComposing) {
      e.preventDefault(); e.stopPropagation(); filter.focus({preventScroll:true});
      filter.setRangeText(e.key,filter.selectionStart??filter.value.length,filter.selectionEnd??filter.value.length,'end');
      filter.dispatchEvent(new Event('input',{bubbles:true}));
    }
  }
  function finish() {
    const m=argument(input.value);
    if(m?.[2].trim()) accept(m[1]+m[2]+'}');
    else close();
  }
  box.addEventListener('keydown',keydown,true);
  results.addEventListener('focusin',e=>{if(e.target.dataset.id)mark(e.target.dataset.id,true);});
  if (labelCommand) {
    loadMessage='Looking for document labels…';
    updateAux(auxNow());
    includedLabels().then(items=>{
      if (disposed) return;
      sourceLabels.push(...items); loadMessage=''; updateAux(auxNow());
    }).catch(()=>{if (!disposed) { loadMessage='Some document labels could not be read.'; render(); }});
  } else {
    References.projectEntries().then(items=>{
      if(!disposed){add(items);loadMessage='';render();}
    }).catch(()=>{if(!disposed){loadMessage='A project bibliography could not be read.';render();}});
    docAux().then(aux=>{if(!disposed && aux){add(docCites(docText(),aux));render();}}).catch(()=>{});
  }
  if(isNew)sync();else render();
  return {finish,argument,updateAux,dispose(){
    disposed=true;search.dispose();resize.disconnect();cancelAnimationFrame(frame);
    window.visualViewport?.removeEventListener('resize',layout);
    input.removeEventListener('input',sync);box.removeEventListener('keydown',keydown,true);
  }};
}

function referenceChoices(f) {
  const label=labelArgument(f.ta.value);
  if (!label && !citationArgument(f.ta.value)) return;
  const picker=referencePicker({box:f.box,input:f.ta,isNew:false,reveal:f.reveal,labelCommand:label && /^\\(\w+)/.exec(label[1])[1],
    close:()=>closeFormula('page'),accept:value=>{
      f.ta.value=value; f.ta.setSelectionRange(value.length-1,value.length-1);
      f.ta.dispatchEvent(new Event('input',{bubbles:true}));
      if (label) closeFormula('after');
    },importPaper:(paper,withKey)=>{
      const from=f.s,to=from+f.len;
      closeFormula('after'); References.open({paper,citation:{from,to,withKey}});
    }});
  f.disposeChoices=picker.dispose;
  if (label) f.updateAux=picker.updateAux;
}

function newReferencePicker(cb,labelCommand) {
  const range=selRange() || [PV.caret.offset,PV.caret.offset];
  const tie=/[A-Za-z0-9.,;:)\]}]/.test(docText()[range[0]-1]||'') && !escaped(docText(),range[0]-1) ? '~' : '';
  cb.list.hidden=true;
  cb.hint.textContent='↓ or ↑ to choose · Enter to insert · Esc to cancel';
  cb.picker=referencePicker({box:cb.box,input:cb.input,isNew:true,labelCommand,close:()=>cmdClose(true),
    accept:value=>{
      if (labelCommand==='eqref' && docs().includes(S.file) && !docPackages(docText(),auxNow()).has('amsmath'))
        value=refLatex('eqref',{key:labelArgument(value)[2]},new Set());
      cmdClose(true);cmdPut(()=>({ins:tie+value}));
    },
    importPaper:(paper,make)=>{
      cmdClose(true);
      References.open({paper,citation:{from:range[0],to:range[1],withKey:key=>tie+make(key)}});
    }});
  if (labelCommand) cb.updateAux=cb.picker.updateAux;
}

// the caret into the box: its LaTeX edited there, the caret at c
function formulaEdit(f, c, sourceClick = false) {
  if (f.editing) return;
  f.editing = true; f.hover = false; f.box.classList.add('editing');
  const text = docText(), ta = document.createElement('textarea'), hint = document.createElement('div');
  f.box.textContent = ''; f.view = null;
  ta.value = text.slice(f.s, f.s + f.len); ta.spellcheck = false;
  ta.setAttribute('aria-label', 'LaTeX source');
  hint.className = 'fhint';
  hint.textContent = 'Enter: done · Esc: back to the page · Shift+Enter: new line';
  f.box.append(ta, hint);
  f.ta = ta;
  const fit = () => {
    ta.style.height = 'auto'; ta.style.height = Math.min(220, ta.scrollHeight + 2) + 'px';
    ta.style.width = Math.max(240, Math.min(f.el.clientWidth - 16, (Math.max(...ta.value.split('\n').map(l => l.length)) + 3) * 7.6)) + 'px';
    f.keepIn();
    requestAnimationFrame(() => f.reveal());   // (a line more: still in view)
  };
  f.put = (v) => {   // (the formula's LaTeX in the source: edit() needs a caret in this file)
    if (!PV.caret || PV.caret.file !== S.file) PV.caret = {offset: f.s, p: f.p, file: S.file};
    const n = f.len; f.len = v.length;
    edit(f.s, f.s + n, v);
  };
  // (a formula a $ began: $ again ends it, as in LaTeX -- the caret after it; $$ at once: a display.
  // Not \$ -- a dollar sign in it --, nor over a selection)
  const endsDollar = (i) => {
    const mode = f.fresh?.dollar, value = ta.value;
    if (!mode || ta.selectionStart !== ta.selectionEnd || escaped(value, i)) return false;
    if (mode === 'display' && (value[i - 1] !== '$' || escaped(value, i - 1))) return false;
    // A dollar in a text argument or comment is part of the formula being written.
    let depth = 0;
    for (let j = 0; j < i; j++) {
      const ch = value[j];
      if (ch === '\\') j++;
      else if (ch === '{') depth++;
      else if (ch === '}') depth = Math.max(0, depth - 1);
      else if (ch === '%') {
        const nl = value.indexOf('\n', j);
        if (nl < 0 || nl >= i) return false;
        j = nl;
      }
    }
    return depth === 0;
  };
  const dollar = () => {
    const u = f.fresh;
    if (u.dollar === 'display') {
      // The first closing dollar was ordinary textarea input until the second completed the pair.
      const i = ta.selectionStart - 1;
      ta.value = ta.value.slice(0, i) + ta.value.slice(i + 1);
      f.put(ta.value);
      closeFormula('after'); return;
    }
    if (ta.value.trim()) { closeFormula('after'); return; }
    if (docText().slice(f.a, f.s) === '\\(' && docText().slice(f.s + f.len, f.s + f.len + 2) === '\\)') {
      edit(f.a, f.s, '\\['); edit(f.s + f.len, f.s + f.len + 2, '\\]');
      u.ins = '\\[' + u.ins.slice(2, -2) + '\\]'; u.empty = '\\$\\$'; u.back = u.a + 4; u.dollar = 'display';
      const h = f.box.querySelector('.fhint'); if (h) h.textContent = 'a displayed formula · Enter or $$: done · Esc with nothing typed: $$';
    }
  };
  ta.addEventListener('input', (e) => {
    if (PV.fb !== f) return;
    // (a phone's keyboard: no keydown for the $ -- it is in the text, taken out again)
    const i = ta.selectionStart - 1;
    if (e.data === '$' && ta.value[i] === '$' && endsDollar(i)) { ta.value = ta.value.slice(0, i) + ta.value.slice(i + 1); ta.setSelectionRange(i, i); if (ta.value.length !== f.len) f.put(ta.value); dollar(); return; }
    f.put(ta.value); fit(); f.replace();
  });
  ta.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === '$' && !e.isComposing && endsDollar(ta.selectionStart)) { e.preventDefault(); dollar(); return; }
    if (e.key === 'Escape') { e.preventDefault(); closeFormula('page'); }
    else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); closeFormula('after'); }
  });
  if (f.field) {
    referenceChoices(f);
    if (f.disposeChoices && !sourceClick) c=ta.value.length-(ta.value.endsWith('}')?1:0);
  }
  f.box.addEventListener('focusout', () => setTimeout(() => {
    if (PV.fb === f && !f.box.contains(document.activeElement)) closeFormula('after');
  }, 0));
  fit();
  ta.focus({preventScroll: true});
  c = Math.max(0, Math.min(ta.value.length, c));
  const label = !sourceClick && f.field && labelArgument(ta.value);
  ta.setSelectionRange(label ? label[1].length : c, c);
  if (PV.caretEl) PV.caretEl.style.display = 'none';   // (the caret is the box's now -- not one on the page too)
}

// a double-click on a formula: straight into its box, the caret where it was clicked
function openFormula(p, sp) {
  const f0 = PV.fb;
  if (f0 && f0.editing) closeFormula('after');
  else if (f0) formulaHide();
  const f = PV.fb = formulaBox(p, sp, sp.st); if (!f) return;
  formulaEdit(f, sp.st.o - sp.s);
}

// the box away (the caret where it is -- shown on the page again: paintCaret hid it for the box's)
// (a new formula left empty, the box gone: none -- freshDrop)
function formulaHide() {
  const f = PV.fb; if (!f) return;
  PV.fb = null; clearTimeout(f.again); f.disposeChoices?.();
  f.box.remove(); f.hl.remove(); for (const m of f.more || []) m.remove();
  if (PV.caretEl && PV.cd) PV.caretEl.style.display = 'block';
  if (f.fresh && f.editing && !f.closing) freshDrop(f);
}
// a new formula (f.fresh) left empty: taken out, what was there before it back (a $ typed: that $,
// as text) -> the caret's offset then, or null (it has something in it, or the text around it changed)
function freshDrop(f) {
  const u = f.fresh, t = docText(), k = f.s - u.a, end = u.a + u.ins.length + f.len - u.len;
  if (t.slice(f.s, f.s + f.len).trim() || t.slice(u.a, f.s) !== u.ins.slice(0, k) || t.slice(f.s + f.len, end) !== u.ins.slice(k + u.len)) return null;
  f.fresh = null;
  if (PV.caret && PV.caret.file === S.file) edit(u.a, end, u.empty);
  else return null;
  if (PV.caret.offset >= u.a && PV.caret.offset <= end) { PV.anchor = null; setCaret(u.back, f.p, true); }
  return u.back;
}

// out of the box: 'after' the formula (done), or back on the 'page' where the caret was in the box
// A dismissed math preview stays closed inside its formula. For a reference, the
// two edges are distinct caret stops: crossing to the other edge permits reentry.
function closeFormula(to) {
  const f = PV.fb; if (!f) return;
  const c = f.ta ? f.ta.selectionStart : f.c;
  f.closing = true;
  formulaHide();
  focusKb();
  if (f.field) {
    const after = f.s + f.len + f.tail;
    PV.fOff = {start:f.a, offset:after};
    PV.anchor = null; setCaret(after, f.p); return;
  }
  // (a new formula left empty: none -- what was there before it back; a $ typed: that $, as text)
  if (f.fresh) { const back = freshDrop(f); if (back !== null) { PV.anchor = null; setCaret(back, f.p, true); return; } }
  if (to === 'page') { PV.fOff = {start:f.a}; setCaret(f.s + c, f.p); }
  else setCaret(f.s + f.len + f.tail, f.p, true);
}

// the caret painted: in a formula, its box shown (or brought up to date); else none
function leaveElement() {
  if (PV.fb?.hover) { formulaHide(); formulaPeek(); }
}
function formulaPeek() {
  if (PV.caret?.generated && !PV.fb?.editing && !PV.fb?.hover) { formulaHide(); return; }
  if (PV.fb?.hover && PV.fb.box.isConnected) return;
  if (PV.fb && PV.fb.editing) { if (PV.fb.box.isConnected) return; formulaHide(); }   // (the pages laid out again under it)
  if (PV.cb) { formulaHide(); return; }   // (a command's box open there: not this one too)
  // (a reference, a citation selected -- a click on it --: its LaTeX in the box, Enter to edit it)
  const r = PV.caret && PV.caret.file === S.file && PV.cd ? selRange() : null;
  const fs = r && (selectedFormula(docText(),r) || fieldSpan(docText(),r[0],r[1]));
  if (fs) {
    if (PV.fb && !(PV.fb.a === fs.a && PV.fb.p === PV.cd.p && PV.fb.len === fs.e - fs.s && PV.fb.el.isConnected)) formulaHide();
    if (!PV.fb) { const g = PV.fb = formulaBox(PV.cd.p, fs, PV.cd); if (!g) return; g.field = fs.s === fs.a; }
    formulaView(PV.fb, docText(), PV.caret.offset === fs.a ? 0 : fs.e - fs.s);
    return;
  }
  const f = PV.fb;
  const o = PV.caret && PV.caret.file === S.file && PV.cd && !selRange() ? PV.caret.offset : -1;
  const text = o >= 0 ? docText() : null;
  let sp = o >= 0 ? mathSpan(text, o) : null;
  if (!sp && o >= 0) {
    sp = pendingReferenceStop(text,o,PV.cd.p);
    const pg = pageNow(PV.hashes[PV.cd.p]);
    if (!sp && pg) {
      pageStops(pg);
      const r = pg.stops.elements.find(row => row.a === o) || pg.stops.elements.find(row => row.b === o);
      if (r) sp = {a: r.a, s: r.a, e: r.b, b: r.b};
    }
  }
  if (!sp || o < sp.s || o > sp.e) { PV.fOff = null; formulaHide(); return; }
  if (PV.fOff?.start === sp.a && (PV.fOff.offset === undefined || PV.fOff.offset === o)) { formulaHide(); return; }
  PV.fOff = null;
  if (f && (f.a !== sp.a || f.p !== PV.cd.p || !f.el.isConnected)) formulaHide();   // (another formula, page; the pages laid out again)
  let g = PV.fb;
  if (!g) { g = PV.fb = formulaBox(PV.cd.p, sp, {x: PV.cd.x, y0: PV.cd.y0, y1: PV.cd.y1, v: PV.cd.v}); if (!g) return; }
  else if (g.s !== sp.s || g.len !== sp.e - sp.s) { g.s = sp.s; g.len = sp.e - sp.s; g.tail = sp.b - sp.e; g.replace(); }
  g.field = sp.s === sp.a;
  formulaView(g, text, o - sp.s);
}

// in Split or LaTeX view, scroll the source editor to the selection
function revealInEditor() {
  if (mode() === 'doc' || !S.view) return;
  S.view.dispatch({effects: CM.EditorView.scrollIntoView(S.view.state.selection.main.head, {y: 'center'})});
}

// double-clicking on the LaTeX side: in Split view the Document view beside it scrolls to the matching
// position or figure and flashes it (the focus stays in the source); in LaTeX view it switches to the
// Document view there, the word selected. The place is found before the view switches (a page not
// loaded yet is fetched first), so the switch lands on the page drawn, not on a blank one.
async function revealFromEditor(e, view) {
  const m = mode();
  // (by touch, a double tap selects a word in the source: the LaTeX view stays)
  if (m === 'latex' && byTouch(e)) return;
  if (m === 'doc' || !PV.pages || !$('#pages') || !view || view !== S.view) return;
  const pos = view.posAtCoords({x: e.clientX, y: e.clientY});
  if (pos == null) return;
  const sel = view.state.selection.main;   // (the word CodeMirror selected)
  const text = view.state.doc.toString();
  let target = null;   // {p, b: the box to show (page units), at: a place in the text (placeOf)}
  // Check if double-click landed inside a figure environment or \includegraphics command
  const figs = typeof figureFields === 'function' ? figureFields(text) : [];
  const fig = figs.find(f => pos >= f.start && pos <= f.end + 16);
  const scanText = fig ? text.slice(fig.start, fig.end) : text.slice(Math.max(0, pos - 120), Math.min(text.length, pos + 120));
  const incM = /\\includegraphics\s*(?:\[[^\]]*\]\s*)?\{([^}\n]+)\}/.exec(scanText);
  if (incM && (fig || (pos >= Math.max(0, pos - 120) + incM.index && pos <= Math.max(0, pos - 120) + incM.index + incM[0].length))) {
    const want = normFigPath(incM[1]);
    for (let p = 1; p <= PV.pages && !target; p++) {
      const pg = pageNow(PV.hashes[p]) || await getPage(PV.hashes[p]);
      if (!pg || !pg.imgs) continue;
      const im = pg.imgs.find(o => {
        const np = normFigPath(o.path);
        return np === want || np.endsWith('/' + want) || want.endsWith('/' + np);
      });
      if (im) target = {p, b: imgOpBox(im)};
    }
  }
  if (!target) {
    const at = await placeOf(pos);
    if (!at) return;
    const w = (pageWords(at.pg) || [])[at.k];
    target = {p: at.p, at, b: w ? {x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1} : {x0: at.x - 1, y0: at.y0, x1: at.x + 1, y1: at.y1}};
  }
  if (mode() !== m || S.view !== view) return;   // (the view or the document changed meanwhile)
  const toDoc = m === 'latex';
  if (toDoc) setMode('doc');
  const box = $('#pages'), el = pgEl(target.p); if (!box || !el) return;
  // (the place a third down the pages' box: at once after a switch -- the pages in between are not
  // drawn on the way --, else gliding there)
  const to = box.scrollTop + el.getBoundingClientRect().top - box.getBoundingClientRect().top + target.b.y0 * pageScale(target.p) - box.clientHeight / 3;
  if (toDoc) { PV.glide = null; box.scrollTop = Math.max(0, Math.min(box.scrollHeight - box.clientHeight, Math.round(to))); drawPage(target.p); }
  else glideTo(box, to);
  if (toDoc && target.at) {   // (the word selected on the page, as it was in the source)
    const word = sel.from <= pos && pos <= sel.to && sel.from < sel.to;
    PV.anchor = word ? sel.from : null;
    setCaret(word ? sel.to : pos, target.p, word);
  } else flashOnPage(target.p, target.b);
}

// a box on page p (page units) highlighted a moment: where a double-click in the source is on the page
function flashOnPage(p, b) {
  const el = pgEl(p); if (!el) return;
  const k = pageScale(p), pad = 2;
  const d = document.createElement('div');
  d.className = 'pvflash';
  d.style.cssText = `position:absolute;z-index:4;pointer-events:none;border-radius:3px;background:rgba(255,190,0,.45);` +
    `box-shadow:0 0 0 2px rgba(255,170,0,.8);transition:opacity .5s ease-out;` +
    `left:${b.x0 * k - pad}px;top:${b.y0 * k - pad}px;width:${(b.x1 - b.x0) * k + 2 * pad}px;height:${(b.y1 - b.y0) * k + 2 * pad}px`;
  for (const o of el.querySelectorAll('.pvflash')) o.remove();
  el.appendChild(d);
  setTimeout(() => { d.style.opacity = '0'; setTimeout(() => d.remove(), 600); }, 1100);
}

// ---------- the LaTeX around a place: commands' groups, environments ----------
// (braces: \{ and \} are characters, not braces; the scans go no further than SCAN_REACH)
const SCAN_REACH = 20000;
const escaped = (text, i) => { let n = 0; while (i - n - 1 >= 0 && text[i - n - 1] === '\\') n++; return n % 2 === 1; };
// the { of the group that the } at z closes (-1: none near)
function openOf(text, z) {
  for (let i = z - 1, d = 0, lo = Math.max(0, z - SCAN_REACH); i >= lo; i--) {
    const c = text[i];
    if ((c !== '{' && c !== '}') || escaped(text, i)) continue;
    if (c === '}') d++; else if (d) d--; else return i;
  }
  return -1;
}
// the } that closes the group the { at q opens (-1: none near)
function closeOf(text, q) {
  for (let i = q + 1, d = 0, hi = Math.min(text.length, q + SCAN_REACH); i < hi; i++) {
    const c = text[i];
    if ((c !== '{' && c !== '}') || escaped(text, i)) continue;
    if (c === '{') d++; else if (d) d--; else return i;
  }
  return -1;
}
// the command whose argument the group at q is: {cs: where it starts, name}, or null (a bare group).
// Over its other arguments, [..] and {..}, and a star: \section*[short]{..}, \textcolor{red}{..}
function cmdOf(text, q) {
  let i = q - 1;
  for (let n = 0; n < 8 && i >= 0; n++) {
    if (text[i] === '}' && !escaped(text, i)) { const o = openOf(text, i); if (o < 0) return null; i = o - 1; continue; }
    if (text[i] === ']') { const o = text.lastIndexOf('[', i); if (o < 0 || i - o > 400) return null; i = o - 1; continue; }
    break;
  }
  if (text[i] === '*') i--;
  let e = i + 1;
  while (i >= 0 && /[A-Za-z@]/.test(text[i])) i--;
  if (i < 0 || text[i] !== '\\' || i + 1 === e || escaped(text, i)) return null;
  return {cs: i, name: text.slice(i + 1, e)};
}
// the { of the innermost group open at offset o (-1: none near)
function openBefore(text, o) {
  for (let j = o - 1, d = 0, lo = Math.max(0, o - SCAN_REACH); j >= lo; j--) {
    const c = text[j];
    if ((c !== '{' && c !== '}') || escaped(text, j)) continue;
    if (c === '}') d++; else if (d) d--; else return j;
  }
  return -1;
}
// the innermost command group around offset o: {cs, q, z (its }), name}, or null (plain text). Not
// the document's environments: only a command's braces
function groupAround(text, o) {
  for (let i = o, n = 0; n < 6; n++) {
    const q = openBefore(text, i);
    if (q < 0) return null;
    const c = cmdOf(text, q), z = closeOf(text, q);
    if (z < 0) return null;
    if (c && c.name !== 'begin' && c.name !== 'end') return {cs: c.cs, q, z, name: c.name};
    i = q;   // (a bare group, an environment's name: the one around it)
  }
  return null;
}

// What a copy of [a, b) puts on the clipboard: the LaTeX of the selection, so that pasted it is the
// same text, formatted the same. A command's or environment's whole text selected (a title, an
// author, an emphasis, a list): with its command (\section{..}, \begin{itemize}..\end{itemize}).
// Cut in part: an emphasis, a list, a formula keeps its command around the part (\textbf{..},
// \begin{itemize}..\end{itemize}, $..$); a heading's or a title's part is its text. {text, a, b: the
// source it stands for, whole: text is that source}
const SECT_CMD = /^(?:part|chapter|(?:sub)*section|(?:sub)?paragraph)$/;
const BLOCK_CMD = /^(?:part|chapter|(?:sub)*section|(?:sub)?paragraph|title|author|date|caption|thanks|footnote|footnotetext|address|affil|affiliation|email|institute|keywords)$/;
const WRAP_ENV = /^(?:itemize|enumerate|description|equation|align|alignat|flalign|gather|multline|eqnarray|math|displaymath|quote|quotation|center|flushleft|flushright|verse)\*?$/;
const LIST_ENV = /^(?:itemize|enumerate|description)$/;
// Adjacent printed letters in a discretionary word can be separated in
// source by a brace, an unused alternative, or the command itself.
function discretionaryWords(text) {
  const pg=PV.cd && pageNow(PV.hashes[PV.cd.p]);
  if (!pg || pg.stops?.text!==text || !pg.stops.fragments.size) return [];
  const stops=pg.stops;
  if (stops.discretionaries) return stops.discretionaries;
  const groups=[];
  const branchBetween=(lo,hi)=>{
    if (hi<=lo || !/[{}\\]/.test(text.slice(lo,hi))) return null;
    const a=text.lastIndexOf('\\discretionary',lo);
    if (a<0 || escaped(text,a)) return null;
    const b=quantityEnd(text,a+'\\discretionary'.length,3);
    return b>=hi ? {a,b} : null;
  };
  let previous;
  for (const [k,parts] of stops.fragments) {
    const join=previous && previous.k+1===k && branchBetween(previous.letters.at(-1)[1],parts[0][0]);
    const g=join ? previous : {letters:[],commands:[]};
    if (!join) groups.push(g);
    if (join) g.commands.push(join);
    for (let i=1;i<parts.length;i++) {
      const cmd=branchBetween(parts[i-1][1],parts[i][0]);
      if (cmd) g.commands.push(cmd);
    }
    g.letters.push(...parts); g.k=k;
    previous=g;
  }
  return stops.discretionaries=groups.filter(g=>g.commands.length);
}
function adjacentDiscretionaryLetter(text,o,dir) {
  for (const {letters} of discretionaryWords(text)) {
    for (let i=0;i<letters.length;i++) {
      const [a,b]=letters[i];
      if (o!==a && o!==b) continue;
      const j=i+(o===b?1:0)+(dir<0?-1:0), pair=letters[j];
      if (pair) return {a:pair[0],b:pair[1]};
    }
  }
  return null;
}
function discretionarySelection(text,from,to) {
  for (const {letters,commands} of discretionaryWords(text)) {
    if (from<letters[0][0] || to>letters.at(-1)[1] ||
        !commands.some(c=>from<c.b && to>c.a)) continue;
    const selected=letters.filter(([a,b])=>a>=from && b<=to);
    if (!selected.length) continue;
    const a=selected[0][0],b=selected.at(-1)[1], keep=[];
    let copied='';
    for (let i=0;i<selected.length;i++) {
      const [s,e]=selected[i];
      if (i && selected[i-1][1]<s) keep.push([selected[i-1][1],s]);
      copied+=text.slice(s,e);
    }
    return {text:copied,a,b,keep,whole:!keep.length,discretionary:true};
  }
  return null;
}
function latexCopy(text, a, b) {
  const fragment=discretionarySelection(text,a,b);
  if (fragment) return fragment;
  const ENV = /\\(begin|end)\{([^}]*)\}/g;
  // (after a command's argument at i: its further arguments, \frac{1}{2}'s {2} -- a cut takes only
  // what was selected then: args)
  let args = false;
  const moreArgs = (i) => { const i0 = i; while (text[i] === '{') { const e = closeOf(text, i); if (e < 0) break; i = e + 1; } if (i > i0) args = true; return i; };
  const envHead = (i) => { const m = /^\\begin\{[^}]*\}(?:\s*\[[^\]]*\])?(?:\{[^}]*\})*/.exec(text.slice(i, i + 400)); return i + (m ? m[0].length : 0); };
  // the groups and environments [a, b) cuts: {cl: closed in it, opened before; op: opened in it, closed after}
  const cuts = () => {
    const cl = [], op = [], env = [];
    for (let i = a; i < b; i++) {
      const c = text[i];
      if ((c !== '{' && c !== '}') || escaped(text, i)) continue;
      if (c === '{') op.push({i}); else if (op.length) op.pop(); else cl.push({i});
    }
    ENV.lastIndex = a;
    for (let m; (m = ENV.exec(text)) && m.index < b;) {
      if (m.index + m[0].length > b) break;
      if (m[1] === 'begin') env.push({i: m.index, name: m[2], end: m.index + m[0].length});
      else if (env.length && env[env.length - 1].name === m[2] && !env[env.length - 1].cl) env.pop();
      else env.push({i: m.index, name: m[2], end: m.index + m[0].length, cl: true});
    }
    // (the braces of \begin{..} and \end{..} are their own: balanced)
    return {cl, op, ecl: env.filter((x) => x.cl), eop: env.filter((x) => !x.cl)};
  };
  // a selection that starts where a group's text starts, or ends where it ends: the whole of it
  for (let n = 0; n < 12; n++) {
    const {cl, op, ecl, eop} = cuts();
    let moved = false;
    for (const x of cl) {
      const q = openOf(text, x.i); if (q < 0) continue;
      if (!text.slice(q + 1, a).trim()) { const c = cmdOf(text, q); a = c ? c.cs : q; moved = true; break; }
    }
    if (!moved) for (const x of op) {
      const z = closeOf(text, x.i); if (z < 0) continue;
      if (!text.slice(b, z).trim()) { b = cmdOf(text, x.i) ? moreArgs(z + 1) : z + 1; moved = true; break; }
    }
    if (!moved) for (const x of ecl) {
      const bi = text.lastIndexOf('\\begin{' + x.name + '}', a); if (bi < 0) continue;
      if (!text.slice(envHead(bi), a).trim()) { a = bi; moved = true; break; }
    }
    if (!moved) for (const x of eop) {
      const ei = text.indexOf('\\end{' + x.name + '}', b); if (ei < 0) continue;
      if (!text.slice(b, ei).trim()) { b = ei + ('\\end{' + x.name + '}').length; moved = true; break; }
    }
    // all of a group's text selected (a title, an author, a bold phrase): with its command
    if (!moved && !cl.length && !op.length) {
      const q = openBefore(text, a), z = q >= 0 ? closeOf(text, q) : -1, c = q >= 0 ? cmdOf(text, q) : null;
      if (z >= b && !text.slice(q + 1, a).trim() && !text.slice(b, z).trim() && !(c && (c.name === 'begin' || c.name === 'end'))) {
        a = c ? c.cs : q; b = c ? moreArgs(z + 1) : z + 1; moved = true;
      }
    }
    // all of a list's (a quote's, a display's) text: with its \begin and \end
    if (!moved && !ecl.length && !eop.length) {
      const st = [];
      ENV.lastIndex = Math.max(0, a - SCAN_REACH);
      for (let m; (m = ENV.exec(text)) && m.index < a;) {
        if (m[1] === 'begin') st.push({i: m.index, name: m[2]});
        else { const k = st.map((x) => x.name).lastIndexOf(m[2]); if (k >= 0) st.length = k; }
      }
      const top = st[st.length - 1], end = top ? '\\end{' + top.name + '}' : '', ei = top ? text.indexOf(end, b) : -1;
      const lead = top ? text.slice(envHead(top.i), a).replace(/^\s*\\item\b(?:\[[^\]]*\])?/, '') : '';   // (a list's text: after its first \item)
      if (top && WRAP_ENV.test(top.name) && ei >= 0 && !lead.trim() && !text.slice(b, ei).trim()) {
        a = top.i; b = ei + end.length; moved = true;
      }
    }
    if (!moved) break;
  }
  // a formula cut: the whole of it when the cut is only its delimiters' side, else $..$ around the part
  let mpre = '', mpost = '';
  // ($..$, \(..\), \[..\]: a math environment is an environment above)
  const inline = (sp) => sp && (text[sp.a] === '$' || /^\\[([]/.test(text.slice(sp.a, sp.a + 2)));
  const ms = mathSpan(text, a), me = mathSpan(text, b);
  const sameM = ms && me && ms.a === me.a;
  if (inline(ms) && a === ms.e && b > a) a = Math.min(ms.b, b);   // (from the formula's end: after it)
  else if (inline(ms) && a >= ms.s && a < ms.e) {
    if (!text.slice(ms.s, a).trim() && !(sameM && text.slice(b, me.e).trim())) a = ms.a;
    else mpre = text.slice(ms.a, ms.s);
  }
  if (inline(me) && b === me.s && b > a) b = Math.max(a, me.a);   // (to just inside a formula: before it)
  else if (inline(me) && b > me.s && b <= me.e) {
    if (!text.slice(b, me.e).trim() && !mpre) b = me.b;
    else mpost = text.slice(me.e, me.b);
  }
  // what is still cut: kept around the part, or left out (and kept by a cut: keep)
  const {cl, op, ecl, eop} = cuts(), drop = [], keep = [];
  // A delimiter whose mate is outside the selection stays in the source.
  // Remove it from the clipboard fragment as well, so both pieces remain valid math.
  const left = [], unmatched = [];
  for (const m of text.slice(a,b).matchAll(/\\(left|middle|right)(?![A-Za-z@])\s*(?:\\(?:[A-Za-z@]+|[^\s])|[^\s\\])/g)) {
    const pos = a + m.index, span = [pos,pos+m[0].length];
    if (escaped(text,pos) || !inMath(text,pos)) continue;
    if (m[1] === 'left') left.push([span]);
    else if (m[1] === 'middle' && left.length) left[left.length-1].push(span);
    else if (m[1] === 'right' && left.length) left.pop();
    else unmatched.push(span);
  }
  for (const span of unmatched.concat(...left)) { keep.push(span); drop.push(span); }
  if (mpre && !sameM && ms.e >= a && ms.b <= b) keep.push([ms.e, ms.b]);
  if (mpost && !sameM && me.a >= a && me.s <= b) keep.push([me.a, me.s]);
  let pre = '', post = '';
  // (a heading is carried too: part of a section's title copied with what follows it pastes as a
  // section of its own, not as half of one -- pasteFit puts it on lines of its own)
  const carry = (c) => c && (!BLOCK_CMD.test(c.name) || SECT_CMD.test(c.name)) && c.name !== 'begin' && c.name !== 'end';
  for (const x of cl) {
    const q = openOf(text, x.i), c = q >= 0 ? cmdOf(text, q) : null;
    if (carry(c)) pre = text.slice(c.cs, q + 1) + pre;
    else drop.push([x.i, x.i + 1]);
    keep.push([x.i, x.i + 1]);
  }
  for (const x of op) {
    const c = cmdOf(text, x.i);
    if (carry(c)) post += '}';
    else drop.push([c && c.cs >= a ? c.cs : x.i, x.i + 1]);
    keep.push([c && c.cs >= a ? c.cs : x.i, x.i + 1]);
  }
  for (const x of ecl) {
    if (WRAP_ENV.test(x.name)) pre = '\\begin{' + x.name + '}\n' + (LIST_ENV.test(x.name) && !/^\s*\\item\b/.test(text.slice(a, b)) ? '\\item ' : '') + pre;
    else drop.push([x.i, x.end]);
    keep.push([x.i, x.end]);
  }
  for (const x of eop.slice().reverse()) {   // (the innermost ended first)
    const h = Math.min(envHead(x.i), b);
    if (WRAP_ENV.test(x.name)) post += '\n\\end{' + x.name + '}';
    else drop.push([x.i, h]);
    // (a cut into a list: its first item's \item stays)
    keep.push([x.i, h, LIST_ENV.test(x.name) && /\\item\b/.test(text.slice(h, b)) ? '\n\\item ' : '']);
  }
  drop.sort((u, v) => u[0] - v[0]);
  let body = '', at = a;
  for (const [u, v] of drop) { if (u < at) continue; body += text.slice(at, u); at = v; }
  body += text.slice(at, b);
  const out = mpre + pre + body + post + mpost;
  keep.sort((u, v) => u[0] - v[0]);
  return {text: out, a, b, whole: out === text.slice(a, b), keep, args};
}

// a paste at offset o: a formula pasted in a formula without its delimiters; a heading or an
// environment on lines of its own
const HEAD_RE = /^\s*\\(?:begin\{|(?:part|chapter|(?:sub)*section|(?:sub)?paragraph)\*?[\[{])/;
function pasteFit(text, o, t) {
  if (inMath(text, o)) {
    const m = /^\s*(\$\$?|\\\(|\\\[)([\s\S]*?)(\$\$?|\\\)|\\\])\s*$/.exec(t);
    if (m && !/\$|\\\(|\\\[/.test(m[2])) return m[2];
    return t;
  }
  if (HEAD_RE.test(t) && !groupAround(text, o)) {   // (not in a command's braces)
    const ls = text.lastIndexOf('\n', o - 1) + 1, le = text.indexOf('\n', o);
    if (text.slice(ls, o).trim()) t = '\n\n' + t.replace(/^\s+/, '');
    if (text.slice(o, le < 0 ? text.length : le).trim() && /(\}|\\end\{[^}]*\})\s*$/.test(t)) t = t.replace(/\s+$/, '') + '\n\n';
  }
  return t;
}

// the LaTeX the page shows at a hover that is not a paragraph's plain text: a command's group (a
// title, an author, a caption, \textbf{..}), a formula, a citation's or reference's command; else null
async function latexAt(e) {
  const h = await hit(e); if (!h || h.gap) return null;
  const text = docText();
  const f = formulaAt(h);   // (a formula: the mouse on it)
  if (f && Math.abs(f.st.x - h.x) < 8 * SP_PER_BP && h.y >= f.st.y0 - 2 * SP_PER_BP && h.y <= f.st.y1 + 2 * SP_PER_BP) return text.slice(f.a, f.b);
  const k = wordNear(h.pg, h.x, h.y); if (k < 0) return null;
  const w = pageWords(h.pg)[k];
  if (h.x < w.x0 - 3 * SP_PER_BP || h.x > w.x1 + 3 * SP_PER_BP || h.y < w.y0 - 2 * SP_PER_BP || h.y > w.y1 + 2 * SP_PER_BP) return null;
  const al = alignPage(h.pg);
  if (al[k] === GEN) {   // (a citation's text: its command, whole -- where TeX says its glyphs come from)
    const sp = srcPg(h.pg), o = sp && w.ops && w.ops.length ? srcOff(sp, w.ops[0]) : -1;
    if (o >= 0 && text[o] === '\\') {
      const m = /^\\[A-Za-z]+\*?(?:\[[^\]]*\])*\{/.exec(text.slice(o, o + 300)), z = m ? closeOf(text, o + m[0].length - 1) : -1;
      if (z > 0) return text.slice(o, z + 1);
    }
    const a = citeStop(h.pg, w, w.x0, -1), b = citeStop(h.pg, w, w.x1, 1);
    const src = a && b && a.o < b.o ? text.slice(a.o, b.o).trim() : '';
    return /^\\[A-Za-z]+\*?(?:\[[^\]]*\])*\{[^{}]*\}$/.test(src) ? src : null;
  }
  if (al[k] < 0) return null;
  const t = srcTokens()[al[k]], g = groupAround(text, t.s);
  return g ? text.slice(g.cs, g.z + 1) : null;
}

// ---------- a LaTeX command typed on the pages: \ opens a box ----------
// A \ typed on the pages opens a small box at the caret: the command's name typed there, the commands
// that start so listed under it (a symbol with what it shows: \sim ∼, \alpha α; \ldots, \S; the
// references \autoref, \eqref, \ref, \cref; \cite). Enter, Tab or a click takes the one marked; a
// space, a comma or another character that ends a name takes the name typed (if it is one listed,
// that one) and goes on with the character. What goes into the text is what shows at once: a math
// symbol in text as a formula ($\sim$; just after or before a $..$: into it), in a formula as itself;
// a text symbol with {} (\ldots{}: the space after it kept). A reference's command then lists the
// document's labels (their number from the last run's .aux, what they are, a piece of their text) to
// choose from -- also the menu's Insert reference. Esc, or the name rubbed out: nothing.
// CMDS: name -> [what it shows, kind] (m: math, t: text, r: a reference, c: a citation)
const CMDS = (() => {
  const out = new Map();
  const add = (kind, list) => { for (const it of list.trim().split(/\s+/)) { const i = it.indexOf('='); out.set(it.slice(0, i), [it.slice(i + 1), kind]); } };
  add('m', `alpha=α beta=β gamma=γ delta=δ epsilon=ϵ varepsilon=ε zeta=ζ eta=η theta=θ vartheta=ϑ iota=ι kappa=κ
    lambda=λ mu=μ nu=ν xi=ξ pi=π varpi=ϖ rho=ρ varrho=ϱ sigma=σ varsigma=ς tau=τ upsilon=υ phi=ϕ varphi=φ chi=χ
    psi=ψ omega=ω Gamma=Γ Delta=Δ Theta=Θ Lambda=Λ Xi=Ξ Pi=Π Sigma=Σ Upsilon=Υ Phi=Φ Psi=Ψ Omega=Ω
    sim=∼ simeq=≃ approx=≈ cong=≅ equiv=≡ neq=≠ ne=≠ leq=≤ le=≤ geq=≥ ge=≥ ll=≪ gg=≫ propto=∝ subset=⊂
    subseteq=⊆ supset=⊃ supseteq=⊇ in=∈ notin=∉ ni=∋ perp=⊥ parallel=∥ mid=∣ prec=≺ succ=≻ preceq=⪯ succeq=⪰
    to=→ rightarrow=→ leftarrow=← gets=← leftrightarrow=↔ Rightarrow=⇒ Leftarrow=⇐ Leftrightarrow=⇔ implies=⟹
    iff=⟺ mapsto=↦ uparrow=↑ downarrow=↓ longrightarrow=⟶ longleftarrow=⟵ hookrightarrow=↪
    pm=± mp=∓ times=× div=÷ cdot=⋅ circ=∘ bullet=∙ ast=∗ star=⋆ oplus=⊕ ominus=⊖ otimes=⊗ odot=⊙ cup=∪ cap=∩
    wedge=∧ vee=∨ setminus=∖ sum=∑ prod=∏ coprod=∐ int=∫ iint=∬ oint=∮ partial=∂ nabla=∇ infty=∞ emptyset=∅
    varnothing=∅ forall=∀ exists=∃ nexists=∄ neg=¬ angle=∠ triangle=△ hbar=ℏ ell=ℓ Re=ℜ Im=ℑ aleph=ℵ wp=℘
    prime=′ cdots=⋯ vdots=⋮ ddots=⋱ langle=⟨ rangle=⟩ lfloor=⌊ rfloor=⌋ lceil=⌈ rceil=⌉ dagger=† top=⊤ bot=⊥
    vdash=⊢ models=⊨ square=□ Box=□ diamond=⋄ clubsuit=♣ heartsuit=♡ spadesuit=♠ flat=♭ sharp=♯ natural=♮`);
  add('t', `ldots=… dots=… S=§ P=¶ dag=† ddag=‡ copyright=© textregistered=® texttrademark=™ pounds=£
    textdegree=° textbullet=• textemdash=— textendash=– textasciitilde=~ textbackslash=\\ textbar=| textless=<
    textgreater=> ss=ß ae=æ AE=Æ oe=œ OE=Œ o=ø O=Ø aa=å AA=Å l=ł L=Ł i=ı LaTeX=LaTeX TeX=TeX today=date
    textperthousand=‰ textmu=µ checkmark=✓`);
  add('r', `autoref=Equation·1 eqref=(1) ref=1 cref=eq.·(1) Cref=Equation·(1) pageref=page nameref=title`);
  add('c', `cite=[1] citep=(A,·2020) citet=A·(2020)`);
  return out;
})();
// (the packages a reference's command needs -- a document without them: written the way it shows)
const CMD_PKG = {autoref: 'hyperref', nameref: 'hyperref', cref: 'cleveref', Cref: 'cleveref', eqref: 'amsmath', citep: 'natbib', citet: 'natbib'};
// the packages the document loads: its preamble's (the open file's), and what the last run's .aux shows
// (a chapter file has no preamble: hyperref, cleveref, natbib leave their marks there)
function docPackages(text, aux) {
  const out = new Set(), bd = text.indexOf('\\begin{document}'), pre = bd > 0 ? text.slice(0, bd) : '';
  for (const m of pre.matchAll(/^[^%\n]*\\(?:usepackage|RequirePackage)(?:\[[^\]]*\])?\{([^}]*)\}/gm)) for (const p of m[1].split(',')) out.add(p.trim());
  if (/\\documentclass(?:\[[^\]]*\])?\{beamer\}/.test(pre)) { out.add('hyperref'); out.add('amsmath'); }
  if (out.has('mathtools')) out.add('amsmath');
  if (aux) {
    if (/HyperFirstAtBeginDocument|\\hyper@newdestlabel/.test(aux)) out.add('hyperref');
    if (/\\newlabel\{[^{}]*@cref\}/.test(aux)) out.add('cleveref');
    if (/\\bibcite\{[^{}]*\}\{\{/.test(aux)) out.add('natbib');
  }
  return out;
}
const cmdOk = (name, pk) => !CMD_PKG[name] || pk.has(CMD_PKG[name]);

// the labels of the document: [{key, kind (Equation, Figure, Section, ...; '' not known), what (a
// piece of its text), n (its number, from the .aux), at (its offset in the open file, or -1)}] --
// one pass over the text (the environments open at each label)
const LABEL_KIND = {equation: 'Equation', figure: 'Figure', table: 'Table', wrapfigure: 'Figure', wraptable: 'Table', subfigure: 'Figure',
                    part: 'Part', chapter: 'Chapter', section: 'Section', subsection: 'Section', subsubsection: 'Section', paragraph: 'Section'};
function docLabels(text, aux) {
  const nums = new Map();
  for (const m of (aux || '').matchAll(/\\newlabel\{([^{}]+)\}\{\{([^{}]*)\}/g)) if (!/@cref$/.test(m[1])) nums.set(m[1], m[2]);
  const out = [], seen = new Set(), st = [], literals = formulaIndex(text).literals;
  const R = /\\(begin|end)\{([^}]*)\}|\\label\{([^{}]+)\}/g;
  for (let m; (m = R.exec(text));) {
    const literal = rangeAtOffset(literals, m.index);
    if (literal) { R.lastIndex = literal.e + 1; continue; }
    if (escaped(text, m.index)) continue;
    if (m[1] === 'begin') { st.push({name: m[2], s: m.index + m[0].length}); continue; }
    if (m[1] === 'end') { const k = st.map((x) => x.name).lastIndexOf(m[2]); if (k >= 0) st.length = k; continue; }
    const i = m.index, key = m[3];
    if (seen.has(key)) continue;
    seen.add(key);
    const top = [...st].reverse().find(x=>LABEL_KIND[x.name.replace(/\*$/, '')] || MATH_ENVS.test(x.name) || LIST_ENV.test(x.name)) || st[st.length-1];
    const env = top ? top.name.replace(/\*$/, '') : '';
    let kind = '', what = '';
    // (a heading's: on the label's line, or the line before it with nothing else on the label's)
    const ls = text.lastIndexOf('\n', i - 1) + 1, pl = ls > 0 ? text.lastIndexOf('\n', ls - 2) + 1 : 0;
    const look = text.slice(ls, i).trim() ? text.slice(ls, i) : text.slice(pl, i);
    const hm = /\\(part|chapter|section|subsection|subsubsection|paragraph)\*?(?:\[[^\]\n]*\])?\{/.exec(look);
    if (hm) {
      kind = LABEL_KIND[hm[1]];
      const q = i - look.length + hm.index + hm[0].length - 1, z = closeOf(text, q);
      if (z > q) what = text.slice(q + 1, z);
    } else if (MATH_ENVS.test(env) || /^(?:aligned|gathered|split)$/.test(env)) {
      kind = 'Equation';
      const e = text.indexOf('\\end{' + (top ? top.name : env) + '}', i);
      what = text.slice(top ? top.s : i, e > 0 ? e : i);
    } else if (/^(?:figure|table|wrapfigure|wraptable|subfigure)$/.test(env)) {
      kind = LABEL_KIND[env];
      // (its own caption: the nearest before the label in its environment, else the first after it)
      const e0 = text.indexOf('\\end{' + top.name + '}', i), e = e0 < 0 ? i + 2000 : e0, body = text.slice(top.s, e);
      const caps = [...body.matchAll(/\\caption(?:\[[^\]]*\])?\{/g)].map((c) => top.s + c.index + c[0].length - 1);
      const q = caps.filter((c) => c < i).pop() || caps.find((c) => c > i);
      if (q) { const z = closeOf(text, q); if (z > q) what = text.slice(q + 1, z); }
    } else if (LIST_ENV.test(env)) kind = 'Item';
    else if (/^(?:theorem|lemma|proposition|corollary|definition|remark|example)$/.test(env)) kind = env[0].toUpperCase() + env.slice(1);
    what = what.replace(/\\label\{[^}]*\}/g, '').replace(/\s+/g, ' ').trim();
    out.push({key, kind, what, n: nums.get(key) || '', at: i});
  }
  for (const [key, n] of nums) if (!seen.has(key)) out.push({key, kind: /^eq/.test(key) ? 'Equation' : /^fig/.test(key) ? 'Figure' : /^tab/.test(key) ? 'Table' : /^(?:sec|ch)/.test(key) ? 'Section' : '', what: '', n, at: -1});
  return out;
}
// Read the other sources linked by this document once per picker. Typing then
// filters its in-memory labels, including matches near the end of long captions.
async function includedLabels(visitSource) {
  const repo=S.repo, activeFile=S.file, main=S.doc || activeFile, activeText=docText();
  const known=new Set(S.info.files), visited=new Set(), labels=[];
  function resolve(base,name) {
    if (name.startsWith('/') || /[\\{}]/.test(name)) return null;
    const parts=base.split('/').slice(0,-1);
    for (const part of name.split('/')) {
      if (part==='..') { if (!parts.length) return null; parts.pop(); }
      else if (part && part!=='.') parts.push(part);
    }
    const path=parts.join('/');
    return known.has(path) ? path : known.has(path+'.tex') ? path+'.tex' : null;
  }
  async function visit(file) {
    if (!file || visited.has(file)) return;
    visited.add(file);
    let source=activeText;
    if (file!==activeFile) {
      const r=await api('/api/file?'+new URLSearchParams({repo,path:file}));
      if (!r.ok) {
        if (visitSource) throw Error('Could not read the linked source ' + file + '.');
        return;
      }
      source=r.d.content;
      if (visitSource) visitSource(file, source, r.d.hash);
      else labels.push(...docLabels(source,''));
    }
    const children=[], literals=formulaIndex(source).literals;
    for (const m of source.matchAll(/\\[%\\]|%[^\n]*|\\(?:input|include|subfile)\s*(?:\{([^{}]+)\}|([^\s%{}\\]+))/g)) {
      if (!(m[1] || m[2]) || escaped(source,m.index) || rangeAtOffset(literals,m.index)) continue;
      const name=(m[1] || m[2]).trim();
      children.push(resolve(main,name) || resolve(file,name));
    }
    await Promise.all(children.map(visit));
  }
  await Promise.all([visit(main),visit(activeFile)]);
  return labels;
}
// CodeMirror uses the same label and caption data in the Split source pane.
async function completeDocumentLabel(context) {
  const {state,pos}=context, line=state.doc.lineAt(pos);
  const before=line.text.slice(0,pos-line.from);
  const m=/\\(eqref|ref)\*?\s*\{([^{}\n]*)$/.exec(before);
  if (!m || escaped(before,m.index) || /(^|[^\\])(?:\\\\)*%/.test(before.slice(0,m.index))) return null;
  const from=pos-m[2].length, entries=new Map();
  for (const label of docLabels(state.doc.toString(),auxNow())) entries.set(label.key,label);
  for (const label of await includedLabels()) {
    const current=entries.get(label.key);
    if (!current || current.at<0) entries.set(label.key,{...label,n:current?.n || ''});
  }
  if (context.aborted) return null;
  const options=[...entries.values()].map(l=>({
    label:[l.key,l.what].filter(Boolean).join(' · '),
    detail:[l.kind,l.n].filter(Boolean).join(' '),
    boost:m[1]==='eqref' && l.kind==='Equation' ? 5 : 0,
    apply(view,option,start,end) {
      // Consume the remainder of an existing key and its closing brace when editing it.
      const tail=view.state.doc.lineAt(end).text.slice(end-view.state.doc.lineAt(end).from);
      const closing=/^[^\s{}\\%]*\}/.exec(tail);
      const insert=l.key+'}';
      view.dispatch({changes:{from:start,to:end+(closing?.[0].length || 0),insert},
        selection:{anchor:start+insert.length},userEvent:'input.complete'});
    }
  }));
  return {from,options,validFor:/^[^{}\n\\]*$/};
}
// the citation keys: \bibitem's of the open file; the .aux's \bibcite (BibTeX, natbib), biblatex's
// and the keys cited (\citation)
function docCites(text, aux) {
  const out = new Map(), add = (key, n) => { const o = out.get(key); if (!o) out.set(key, {key, n: n || '', what: ''}); else if (n && !o.n) o.n = n; };
  for (const m of (aux || '').matchAll(/\\bibcite\{([^{}]+)\}\{\{?([^{}]*)/g)) add(m[1], m[2]);
  for (const m of (aux || '').matchAll(/\\(?:abx@aux@cite\{[^{}]*\}|citation)\{([^{}]+)\}/g)) for (const k of m[1].split(',')) if (k.trim() && k !== '*') add(k.trim());
  for (const m of text.matchAll(/\\bibitem(?:\[[^\]]*\])?\{([^{}]+)\}\s*([^\n]*)/g)) {
    add(m[1]); out.get(m[1]).what = m[2].replace(/\\[A-Za-z]+\*?|[{}]/g, '').trim().slice(0, 48);
  }
  return [...out.values()];
}
// the .aux of the last run (TeX in the browser), or '' (none, or not in time) -- kept for the
// document it is of (PV.aux: {of, text})
async function docAux() {
  try { return typeof LT !== 'undefined' && LT.aux ? await LT.aux() : ''; } catch (err) { return ''; }
}
const auxNow = () => (PV.aux && PV.aux.of === S.repo + '\n' + S.doc ? PV.aux.text : '');

// a reference to label L with command `name`, as the document can have it: the command, or the
// words it would show (no hyperref: "Equation~\eqref{..}"; a label of a kind not known: \ref)
function refLatex(name, L, pk) {
  if (cmdOk(name, pk)) return `\\${name}{${L.key}}`;
  if (name === 'eqref') return `(\\ref{${L.key}})`;
  if (name === 'nameref' || !L.kind || L.kind === 'Item') return `\\ref{${L.key}}`;
  if (L.kind === 'Equation') return pk.has('amsmath') ? `Equation~\\eqref{${L.key}}` : `Equation~(\\ref{${L.key}})`;
  return `${L.kind}~\\ref{${L.key}}`;
}
// the reference command the menu's Insert reference writes: \autoref, else \cref, else words + \ref
const bestRef = (pk) => pk.has('hyperref') ? 'autoref' : pk.has('cleveref') ? 'cref' : 'autoref';

// command `name` (CMDS, or not) typed at offset o of text, `then` the character after it:
// {a, b, ins, caret} -- a math symbol in text a formula ($\alpha$; into the $..$ just before or after
// it; \alpha_ or \alpha^: its script in the formula, the caret in it); a text symbol \name{}; in a
// formula, or a command not listed, itself (a space after it before a letter)
function cmdEdit(text, o, name, then) {
  const c = CMDS.get(name), math = inMath(text, o), cmd = '\\' + name;
  const put = (a, ins, caret) => ({a, b: a, ins, caret: caret === undefined ? a + ins.length : caret});
  if (c && c[1] === 'm' && !math) {
    const scr = then === '^' || then === '_' ? then + '{}' : '';
    // (a $ just before or after: \(..\) -- $\alpha$$\beta$ would be $$, a display)
    const dollar = (i) => text[i] === '$' && !escaped(text, i);
    const [l, r] = dollar(o - 1) || dollar(o) ? ['\\(', '\\)'] : ['$', '$'];
    const ins = l + cmd + scr + r;
    return put(o, ins, scr ? o + ins.length - r.length - 1 : o + ins.length);   // (after it; a script's: in its {})
  }
  if (c && c[1] === 't' && !math) return put(o, cmd + '{}');
  return put(o, cmd + (/[A-Za-z@]/.test(text[o] || '') || (then && /[A-Za-z@]/.test(then)) ? ' ' : ''));
}
// may the box open at offset o (a \ typed there is LaTeX's)? Not in verbatim, a comment, a URL
function cmdHere(text, o) {
  if (VERB_ENV.test(envAt(text, o)) || inComment(text, o)) return false;
  const ls = text.lastIndexOf('\n', o - 1) + 1, line = text.slice(ls, o);
  return !/\\(?:url|path|nolinkurl|href)\{[^}]*$|\\verb\*?([^A-Za-z\s])(?:(?!\1).)*$/.test(line);
}

// the box: PV.cb = {box, input, list, items, i (marked; -1 none), stage: 'name' | 'label', cmd, el}
// -> false when it could not open
function cmdBox(stage, cmd) {
  cmdClose();
  if (!PV.caret || !PV.cd || PV.caret.file !== S.file) return false;
  const el = pgEl(PV.cd.p); if (!el) return false;
  if (PV.fb && !PV.fb.editing) formulaHide();   // (a reference's box: this one instead)
  const box = document.createElement('div'), input = document.createElement('input'), list = document.createElement('div'), hint = document.createElement('div');
  box.className = 'fbox cbox'; list.className = 'clist'; hint.className = 'fhint';
  input.spellcheck = false; input.autocomplete = 'off';
  input.setAttribute('autocapitalize', 'off'); input.setAttribute('autocorrect', 'off'); input.setAttribute('aria-label', 'A LaTeX command');
  box.append(input, list, hint);
  const k = pageScale(PV.cd.p), dy = PV.gap && !PV.cd.virt && inGap(PV.cd.p, PV.cd.x, PV.cd.y0) ? PV.gap.dy : 0;
  Object.assign(box.style, {left: Math.max(4, Math.min(el.clientWidth - 300, PV.cd.x * k - 8)) + 'px', top: ((PV.cd.y1 + dy) * k + 6) + 'px',
                            maxWidth: Math.max(240, el.clientWidth - 8) + 'px'});
  el.append(box);
  const cb = PV.cb = {box, input, list, hint, el, items: [], i: -1, stage, cmd, labels: null};
  input.addEventListener('input', (e) => { if (!e.isComposing) cmdFill(cb); });
  input.addEventListener('compositionend', () => cmdFill(cb));
  input.addEventListener('keydown', (e) => cmdKey(cb, e));
  box.addEventListener('focusout', () => setTimeout(() => {
    if (PV.cb !== cb || cb.box.contains(document.activeElement)) return;
    const a = document.activeElement;
    cmdClose(!a || a === document.body);   // (the focus gone elsewhere -- the source editor --: left there)
  }, 0));
  list.addEventListener('mousedown', (e) => {   // (a click on one: it; the input keeps the focus)
    e.preventDefault(); e.stopPropagation();
    const it = e.target.closest('.ci'); if (it) { cb.i = +it.dataset.i; cmdTake(cb); }
  });
  box.addEventListener('mousedown', (e) => e.stopPropagation());
  if (stage === 'label') { input.value = `\\${cmd}{`; cmdLabels(cb); }
  else input.value = '\\';
  input.focus({preventScroll: true});
  input.setSelectionRange(input.value.length, input.value.length);
  cmdFill(cb);
  return true;
}
// the environments the box may make where it is (none in a formula, the preamble)
function cmdEnvs(cb) {
  if (!cb.envs) { const text = docText(); cb.envs = PV.caret && envOk(text, PV.caret.offset) ? docEnvs(text, docPackages(text, auxNow())) : []; }
  return cb.envs;
}
function cmdClose(refocus) {
  const cb = PV.cb; if (!cb) return;
  PV.cb = null; cb.picker?.dispose(); cb.box.remove();
  if (refocus) focusKb();
}
// the labels (or citation keys) for the box, the .aux's numbers once they come
function cmdLabels(cb) {
  if (/^(eqref|ref)$/.test(cb.cmd)) { newReferencePicker(cb,cb.cmd); return; }
  if (CMDS.get(cb.cmd)?.[1]==='c') { newReferencePicker(cb); return; }
  const of=S.repo+'\n'+S.doc;
  const make=aux=>docLabels(docText(),aux).map(L=>({...L,n:L.n ? (L.kind==='Equation'?'('+L.n+')':L.n) : ''}));
  cb.updateAux=aux=>{cb.labels=make(aux);cmdFill(cb);};
  cb.labels=make(auxNow());
  if (PV.aux?.of===of) return;
  docAux().then(aux=>{
    if(!aux || of!==S.repo+'\n'+S.doc || PV.aux?.of===of)return;
    PV.aux={of,text:aux};
    if(PV.cb===cb){cb.labels=make(aux);cmdFill(cb);}
  });
}
// the list for what is typed now; a character that ends a name (typed, pasted, a phone's keyboard):
// the name taken, the rest typed after it
function cmdFill(cb) {
  if (PV.cb !== cb) return;
  if (cb.picker) {
    const v=cb.input.value, end=v.indexOf('}',v.indexOf('{')+1);
    if(end>=0 && cb.picker.argument(v.slice(0,end+1))) {
      cb.input.value=v.slice(0,end+1); cb.picker.finish();
      if(end+1<v.length)cmdType(v.slice(end+1));
    } else if (!cb.picker.argument(v)) cmdClose(true);
    return;
  }
  const v = cb.input.value, pk = docPackages(docText(), auxNow());
  let items = [];
  if (cb.stage === 'name') {
    if (!v.startsWith('\\')) { cmdClose(true); return; }   // (its \ rubbed out: nothing)
    const m = /^\\([A-Za-z@]*)([\s\S]*)$/.exec(v), q = m[1];
    const envs = cmdEnvs(cb);
    if (m[2]) {
      if (!q) { cmdClose(true); cmdPut(() => ({ins: '\\' + m[2]})); return; }   // (\% \& \{ \\ ...: as typed)
      if (q === 'begin' && m[2][0] === '{' && envs.length) { cb.stage = 'env'; cb.i = 0; cmdFill(cb); return; }   // (\begin{: an environment's name next)
      if (m[2][0] === '*' && envs.some((e) => e.name === q + '*')) { cmdTake(cb, true, m[2].slice(1), q + '*'); return; }   // (\equation*)
      cmdTake(cb, true, m[2]); return;
    }
    const all = [...CMDS.keys()].filter((n) => cmdOk(n, pk) || n === q);
    const starts = all.filter((n) => n.startsWith(q)), lower = all.filter((n) => !n.startsWith(q) && n.toLowerCase().startsWith(q.toLowerCase()));
    const cmds = (q ? [...starts.filter((n) => n === q), ...starts.filter((n) => n !== q), ...lower] : all.filter((n) => /^(?:autoref|eqref|ref|cite|sim|approx|alpha|beta|pm|times|leq|infty)$/.test(n)))
      .map((n) => ({name: n, show: CMDS.get(n)[0].replace(/·/g, ' '), kind: CMDS.get(n)[1]}));
    // (environments: by their name -- \equ, \itemize --, all of them for \begin; a new \item first in a list)
    const ev = envs.filter((e) => (q.length >= 3 && 'begin'.startsWith(q)) || (q ? e.name.startsWith(q) && !e.name.endsWith('*') : /^(?:equation|itemize)$/.test(e.name)))
      .map((e) => ({name: e.name, show: e.show, kind: 'e', ek: e.ek}));
    const it = q.length >= 3 && 'item'.startsWith(q) && !CMDS.has(q) && listAt(docText(), PV.caret.offset) ? [{name: 'item', show: 'new item', kind: 'x'}] : [];
    items = [...it, ...ev.filter((e) => e.name === q), ...cmds.slice(0, 8), ...ev.filter((e) => e.name !== q)].slice(0, q ? 10 : 14);
    if (!q) cb.i = -1; else if (cb.i < 0) cb.i = 0;   // (nothing typed yet: none marked -- Enter takes none)
    cb.hint.textContent = !q ? 'a command\'s name · ↓ to choose · Esc: none' : items.length ? 'Enter: this one · Esc: none' : 'Enter: \\' + q + ' as it is · Esc: none';
  } else if (cb.stage === 'env') {
    const m = /^\\begin\{([^{}\s]*)([\s\S]*)$/.exec(v);
    if (!m) { if (/^\\[A-Za-z@]*$/.test(v)) { cb.stage = 'name'; cmdFill(cb); } else cmdClose(true); return; }   // (its { rubbed out: a command's name again)
    if (m[2]) { cmdTake(cb, true, m[2][0] === '}' ? m[2].slice(1) : m[2]); return; }   // (its } typed -- a space --: the name as typed)
    const q = m[1].toLowerCase(), envs = cmdEnvs(cb);
    items = [...envs.filter((e) => e.name.toLowerCase().startsWith(q)), ...envs.filter((e) => !e.name.toLowerCase().startsWith(q) && e.name.toLowerCase().includes(q))]
      .slice(0, 12).map((e) => ({name: e.name, show: e.show, kind: 'e', ek: e.ek}));
    if (cb.i < 0) cb.i = 0;
    cb.hint.textContent = items.length ? 'Enter: this one, with its \\end · Esc: none' : q ? `Enter: \\begin{${m[1]}} … \\end{${m[1]}} · Esc: none` : 'an environment\'s name · Esc: none';
  } else {
    const m = /^\\([A-Za-z]+)\{([^{}]*)(\}[\s\S]*)?$/.exec(v);
    if (!m) { cmdClose(true); return; }
    if (m[3]) { cmdTake(cb, true, m[3].slice(1)); return; }   // (its } typed: the key as typed)
    const q = m[2].toLowerCase(), all = cb.labels || [];
    const hit = all.filter((L) => !q || L.key.toLowerCase().includes(q) || (L.what || '').toLowerCase().includes(q));
    items = [...hit.filter((L) => L.key.toLowerCase() === q), ...hit.filter((L) => L.key.toLowerCase().startsWith(q) && L.key.toLowerCase() !== q),
             ...hit.filter((L) => !L.key.toLowerCase().startsWith(q))].slice(0, 10);
    if (cb.i < 0) cb.i = 0;
    const cite = CMDS.get(cb.cmd) && CMDS.get(cb.cmd)[1] === 'c';
    cb.hint.textContent = all.length ? 'Enter: this one · Esc: none' : cite ? 'no references found yet (a bibliography, once TeX ran)' : 'no labels in the document yet (\\label{..})';
  }
  cb.items = items; cb.i = Math.min(cb.i, items.length - 1);
  cb.list.innerHTML = items.map((it, i) => `<div class="ci${i === cb.i ? ' on' : ''}" data-i="${i}">` + (cb.stage !== 'label'
    ? `<span class="cg">${esc(it.show)}</span><span class="cn">${it.kind === 'e' ? `\\begin{${esc(it.name)}}` : '\\' + esc(it.name)}</span>`
    : `<span class="cg">${esc(it.n || '')}</span><span class="cn">${esc(it.key)}</span><span class="cw">${esc([it.kind, it.what].filter(Boolean).join(' · '))}</span>`) + '</div>').join('');
  // (on the page: its right edge in, as it widens)
  const w = cb.box.offsetWidth, l = parseFloat(cb.box.style.left) || 0;
  if (l + w > cb.el.clientWidth - 4) cb.box.style.left = Math.max(4, cb.el.clientWidth - 4 - w) + 'px';
}
function cmdKey(cb, e) {
  e.stopPropagation();
  if (cb.picker) return;
  if (e.isComposing || e.keyCode === 229) return;
  const n = cb.items.length;
  if (e.key === 'Escape') { e.preventDefault(); cmdClose(true); }
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (n) { cb.i = cb.i < 0 ? (e.key === 'ArrowDown' ? 0 : n - 1) : (cb.i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n; cmdFill(cb); } }
  else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); cmdTake(cb); }
  else if (e.key === 'Backspace' && cb.input.selectionStart === cb.input.value.length && cb.input.value === (cb.stage === 'name' ? '\\' : `\\${cb.cmd}{`)) { e.preventDefault(); cmdClose(true); }
}
// the one marked (exact: the name or key as typed) into the text; `then`: what was typed after it
function cmdTake(cb, exact, then, envName) {
  if (PV.cb !== cb) return;
  if (cb.stage === 'env') {   // (an environment: its \begin and \end, whole -- one not known: as typed)
    const q = (/^\\begin\{([^{}\s]*)/.exec(cb.input.value) || ['', ''])[1], it = exact || cb.i < 0 ? null : cb.items[cb.i];
    const name = it ? it.name : q, e = cmdEnvs(cb).find((x) => x.name === name), kind = e ? e.ek : envKind(name);
    cmdClose(true);
    if (!name) { cmdType(then || ''); return; }
    // (its arguments, pasted whole after it -- \begin{tabular}{cc} --: on its \begin's line; what is
    // left typed in it, as typed)
    let rest = then || '', args = '';
    for (let m; (m = /^(?:\[[^\]\n]*\]|\{[^{}\n]*\})/.exec(rest));) { args += m[0]; rest = rest.slice(m[0].length); }
    envStart(name, kind, args);
    if (kind !== 'f' && rest.trim() && !PV.fb) cmdType(rest.replace(/^\s+/, ''));
    return;
  }
  if (cb.stage === 'name') {
    const q = (/^\\([A-Za-z@]*)/.exec(cb.input.value) || ['', ''])[1], it = exact || cb.i < 0 ? null : cb.items[cb.i];
    const name = envName || (it ? it.name : q);
    if (!name) { cmdClose(true); return; }
    // (an environment chosen -- or its name typed, \itemize --: made whole; what was typed after a
    // display's name not kept -- its box has the keys)
    if (it && it.kind === 'x') { cmdClose(true); pageEnterKey(false); return; }   // (\item in a list: a new item, as Enter makes it)
    const env = (!it || it.kind === 'e') && !CMDS.has(name) ? cmdEnvs(cb).find((x) => x.name === name) : null;
    if (env) {
      cmdClose(true);
      envStart(env.name, env.ek);
      if (env.ek !== 'f' && then && then.trim()) cmdType(then.replace(/^\s+/, ''));
      return;
    }
    const c = CMDS.get(name);
    if (c && (c[1] === 'r' || c[1] === 'c')) {   // (a reference: its label next, in the box -- what was typed after \ref{ kept)
      cb.stage = 'label'; cb.cmd = name; cb.i = 0;
      cb.input.value = `\\${name}{` + (then && then[0] === '{' ? then.slice(1) : '');
      cmdLabels(cb); cmdFill(cb);
      return;
    }
    cmdClose(true);
    const first = then ? then[0] : '';
    cmdPut((text, o) => cmdEdit(text, o, name, first));
    let rest = then || '';
    if (first === '^' || first === '_') rest = rest.slice(1);   // (the script's ^ or _ is in the formula already)
    cmdType(rest);
    return;
  }
  const m = /^\\([A-Za-z]+)\{([^{}]*)/.exec(cb.input.value), name = m ? m[1] : cb.cmd, typed = m ? m[2].trim() : '';
  const L = exact ? (cb.labels || []).find((x) => x.key === typed) : cb.items[cb.i];
  const key = L ? L.key : typed;
  cmdClose(true);
  if (!key) return;
  const pk = docPackages(docText(), auxNow()), kind = CMDS.get(name);
  // (right after a word: a ~ before it -- "metre~\cite{..}", not "metre\cite{..}" run together)
  const tie = (text, o) => /[A-Za-z0-9.,;:)\]}]/.test(text[o - 1] || '') && !escaped(text, o - 1) ? '~' : '';
  cmdPut((text, o) => ({ins: tie(text, o) + (kind && kind[1] === 'c' ? `\\${name}{${key}}` : refLatex(name, L || {key, kind: ''}, pk))}));
  cmdType(then || '');
}
// what was typed after a command, as typing it on the page: a \ opens the box again
function cmdType(s) {
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\') {
      if (cmdHere(docText(), PV.caret.offset) && cmdBox('name')) { PV.cb.input.value = '\\' + s.slice(i + 1); cmdFill(PV.cb); return; }
      replaceSel('\\'); continue;
    }
    if (s[i] === ' ' && extraSpace(docText(), PV.caret.offset)) replaceSel('~');
    else { let j = i; while (j + 1 < s.length && s[j + 1] !== '\\' && s[j + 1] !== ' ') j++; replaceSel(s.slice(i, j + 1)); i = j; }
  }
}
// an edit at the caret -- over the selection --: f(text, o) -> {a?, b?, ins, caret?}
function cmdPut(f) {
  if (!PV.caret) return;
  const range=selRange(), atom=exactAtom(range);
  if (range && !atom) deleteSel();
  const original=docText(), o=atom ? range[0] : PV.caret.offset;
  const text=atom ? original.slice(0,o)+original.slice(range[1]) : original, r=f(text,o);
  const a = r.a === undefined ? o : r.a, b = r.b === undefined ? a : r.b;
  const d = sepName(text, {a, b, ins: r.ins, caret: r.caret === undefined ? a + r.ins.length : r.caret});
  if (atom) {
    const left=Math.min(o,d.a), right=Math.max(o,d.b);
    const insert=text.slice(left,d.a)+d.ins+text.slice(d.b,right);
    edit(left,right+range[1]-o,insert);
    if (d.caret!==left+insert.length) setCaret(d.caret,PV.caret.p,true);
    return;
  }
  edit(d.a, d.b, d.ins);
  if (d.caret !== d.a + d.ins.length || d.a !== o) { PV.anchor = null; setCaret(d.caret, PV.caret.p, true); }
}

// ---------- a display, a list, a block: its \begin and \end made together ----------
// (nothing half typed in the source: the box -- \equation, \itemize, \begin{..} --, the menu, $ or
// "- " typed write the whole thing; a formula's box opens in a new formula, a list's caret is in its
// first item)
// name, what the box shows, kind ('f' a displayed formula, 'l' a list, 'b' a block of text), the
// package it needs
const ENVS = [['equation', 'numbered equation', 'f'], ['equation*', 'equation, no number', 'f', 'amsmath'],
  ['align', 'aligned equations', 'f', 'amsmath'], ['align*', 'aligned, no numbers', 'f', 'amsmath'],
  ['gather', 'centred equations', 'f', 'amsmath'], ['itemize', '• bulleted list', 'l'],
  ['enumerate', '1. numbered list', 'l'], ['description', 'description list', 'l'],
  ['quote', 'quotation', 'b'], ['center', 'centred lines', 'b']];
const envKind = (name) => (MATH_ENVS.test(name) && !/^math$/.test(name) ? 'f' : LIST_ENV.test(name) ? 'l' : 'b');
// the environments the box offers: [{name, show, ek}] -- the document's own theorems and
// \newenvironment's too
function docEnvs(text, pk) {
  const out = ENVS.filter((e) => !e[3] || pk.has(e[3])).map(([name, show, ek]) => ({name, show, ek}));
  const seen = new Set(out.map((e) => e.name)), bd = text.indexOf('\\begin{document}'), pre = bd > 0 ? text.slice(0, bd) : '';
  for (const m of pre.matchAll(/^[^%\n]*\\(newtheorem\*?|newenvironment|NewDocumentEnvironment)\{([A-Za-z*]+)\}(\[[^\]\n]*\])?(?:\{([^{}\n]*)\})?/gm)) {
    if (seen.has(m[2])) continue;
    // (one that takes arguments: not offered -- its \begin would want them)
    if ((m[1] === 'newenvironment' && /^\[\s*[1-9]/.test(m[3] || '')) || m[1] === 'NewDocumentEnvironment') continue;
    seen.add(m[2]);
    out.push({name: m[2], show: m[1].startsWith('newtheorem') && m[4] ? m[4] : m[2], ek: envKind(m[2])});
  }
  if (pk.has('amsthm') && !seen.has('proof')) out.push({name: 'proof', show: 'proof', ek: 'b'});
  return out;
}
// may an environment be made at offset o (the document's text, not a formula, a comment, verbatim)?
function envHere(text, o) {
  const {bodyStart, literals} = formulaIndex(text);
  if (bodyStart >= 0) {
    if (o < bodyStart) return false;
  } else {
    // A linked chapter has no document wrapper of its own. Only accept a file that
    // contributed ink to the current TeX page, at an editable caret in that file.
    if (!S.doc || S.file === S.doc || !/\.(?:tex|ltx)$/i.test(S.file) ||
        PV.caret?.file !== S.file || PV.caret.generated || !PV.cd) return false;
    const pg = pageOf(PV.cd.p), path = LT.rel(S.file);
    if (!pg || !Object.values(pg.srcFiles || {}).some(name => name.replace(/^\.\//, '') === path)) return false;
    // The title page may carry provenance for arguments defined in an included preamble.
    if (groupsAround(text, o).some(g => g.c && /^(?:title|author|date|thanks|affil|affiliation|address|institute|newcommand|renewcommand|providecommand|DeclareRobustCommand)$/.test(g.c.name))) return false;
  }
  return !inMath(text, o) && cmdHere(text, o) && !rangeAtOffset(literals, o);
}
// may a display, a list, a block be made there: as envHere, and not in a command's argument (a
// heading's title, a caption, \textbf{..}), a table's cell, a float
function envOk(text, o) {
  const env = envAt(text, o);
  return envHere(text, o) && !TABLE_ENV.test(env) && !/^(?:figure|table|wrapfigure|tikzpicture|picture)\*?$/.test(env) && !groupsAround(text, o).length;
}
// the edit that makes environment name at o (over o..o2, its body then): on lines of its own -- the
// text before the caret on its line stays before it (a sentence going on into a display), what is
// after it goes on a line after \end --: {a, b, ins, caret, fa (its \begin), s (its body), tail}
function envEdit(text, o, name, kind, o2 = o, body = '', args = '') {
  let a = o, b = o2;
  while (a > 0 && (text[a - 1] === ' ' || text[a - 1] === '\t')) a--;
  while (b < text.length && (text[b] === ' ' || text[b] === '\t')) b++;
  const ls = text.lastIndexOf('\n', a - 1) + 1, ind = /^[ \t]*/.exec(text.slice(ls))[0];
  const pre = a > ls ? '\n' + ind : ind, post = b < text.length && text[b] !== '\n' ? '\n' + ind : '';
  const head = `\\begin{${name}}${args}\n` + ind + '  ' + (kind === 'l' ? '\\item ' : ''), tail = '\n' + ind + `\\end{${name}}`;
  const ins = pre + head + body + tail + post, s = a + pre.length + head.length;
  return {a, b, ins, caret: s + body.length, fa: a + pre.length, s, tail: tail.length};
}
// environment name made at the caret (the selection its body); a formula's: its box open in it
function envStart(name, kind, args = '') {
  if (!PV.caret || PV.caret.file !== S.file) return;
  const text = docText(), r = selRange(), o = r ? r[0] : PV.caret.offset, o2 = r ? r[1] : o;
  if (!envOk(text, o) || (r && kind !== 'l' && !selOk(text, o, o2))) return;
  const body = r && kind !== 'l' ? text.slice(o, o2).trim() : '', cd = PV.cd ? Object.assign({}, PV.cd) : null;
  const d = envEdit(text, o, name, kind, r && kind !== 'l' ? o2 : o, body, args);
  edit(d.a, d.b, d.ins);
  PV.anchor = null; setCaret(d.caret, PV.caret.p, true);
  if (kind === 'f' && cd) newFormulaBox(cd, {a: d.fa, s: d.s, e: d.s + body.length, b: d.s + body.length + d.tail},
                                        {a: d.a, ins: d.ins, len: body.length, empty: text.slice(d.a, d.b), back: o});
}
// a new formula's box, open in it at once (cd: where the caret was -- the page has no formula there
// yet --; fresh: {a, ins, len} what was put in, and what goes back if it is left empty: {empty, back})
function newFormulaBox(cd, sp, fresh) {
  const f0 = PV.fb;
  if (f0 && f0.editing) closeFormula('after'); else if (f0) formulaHide();
  const f = PV.fb = formulaBox(cd.p, sp, {x: cd.x, y0: cd.y0, y1: cd.y1, v: cd.v}); if (!f) return;
  f.fresh = fresh;
  formulaEdit(f, sp.e - sp.s);
  if (fresh.dollar) { const h = f.box.querySelector('.fhint'); if (h) h.textContent = 'Enter or $: done · $$: a display · Esc with nothing typed: a $ sign'; }
}
// a new inline formula at the caret, its box open (dollar: a $ typed -- left empty, it is that $)
function newInline(dollar) {
  const o = PV.caret.offset, cd = Object.assign({}, PV.cd), ins = '\\(\\)';
  edit(o, o, ins);
  PV.anchor = null; setCaret(o + 2, cd.p, true);
  newFormulaBox(cd, {a: o, s: o + 2, e: o + 2, b: o + 4}, {a: o, ins, len: 0, empty: dollar ? '\\$' : '', back: o + (dollar ? 2 : 0), dollar});
}
// a $ typed on the page: a new formula (a selection: into one), where the text is LaTeX's
function typedDollar() {
  const text = docText(), r = selRange(), o = r ? r[0] : PV.caret.offset;
  if (!PV.cd || !envHere(text, o) || escaped(text, o) || /^comment$/.test(envAt(text, o))) return false;
  // (not in an argument that is no text: a label, a reference's key, a file's name, \begin's)
  if (groupsAround(text, o).some((g) => g.c && NONTEXT_ARG.test(g.c.name))) return false;
  if (r) { if (!selOk(text, r[0], r[1])) return false; wrapSel('\\(', '\\)'); return true; }
  newInline(true);
  return true;
}
const NONTEXT_ARG = /^(?:begin|end|label|[a-zA-Z]*ref|cite[a-zA-Z]*|[a-z]*cite|includegraphics|input|include|usepackage|documentclass|url|path|bibliography|bibliographystyle|newenvironment|lstinline|mintinline|verb|hypersetup|setlength|addtolength|color|definecolor)$/;
// may a selection go into a formula, an environment's body: whole LaTeX (braces, $ balanced, no
// \begin or \end), one paragraph, not ending in a formula, in one environment
function selOk(text, a, b) {
  return wholeSpan(text, a, b) && !/\n[ \t]*\n/.test(text.slice(a, b)) && !inMath(text, a) && !inMath(text, b) && envAt(text, a) === envAt(text, b);
}

// a list made of the paragraphs at the caret (a..b: the selection's) -- as a word processor's list
// button --: {s, e} their lines; {empty: true} on an empty line (a new list there); null where no
// list can be (a formula, a heading's line, a table, a list's item, the preamble)
const LIST_OK_ENV = /^(?:document|quote|quotation|center|flushleft|flushright|abstract|minipage|frame|column|block|alertblock|exampleblock)$/;
const STOP_LINE = /^[ \t]*(?:%|\\(?:begin|end|item|part|chapter|(?:sub)*section|(?:sub)?paragraph|frametitle|framesubtitle|label|maketitle|tableofcontents|caption|includegraphics|centering|par|bibliography|printbibliography|newpage|clearpage)(?![A-Za-z@])|\\\[|\\\]|\$\$)/;
function listTarget(text, a, b) {
  const bd = text.indexOf('\\begin{document}'), env = envAt(text, a);
  if (bd < 0 || a <= bd + 16 || inMath(text, a) || inMath(text, b) || inComment(text, a) || !LIST_OK_ENV.test(env) || envAt(text, b) !== env) return null;
  if (groupsAround(text, a).length || groupsAround(text, b).length) return null;   // (in a footnote, a heading's title: no list)
  if (b > a && text[b - 1] === '\n') b--;   // (a selection to a line's start: not that line's paragraph too)
  const lineAt = (o) => { const s = text.lastIndexOf('\n', o - 1) + 1; let e = text.indexOf('\n', o); if (e < 0) e = text.length; return [s, e]; };
  const blank = (s, e) => !text.slice(s, e).trim(), stop = (s, e) => STOP_LINE.test(text.slice(s, e));
  let [s, e] = lineAt(a);
  const [s2, e2] = lineAt(b);
  if (a === b && blank(s, e)) return {empty: true};
  for (let i = s; i <= s2;) { const [ls, le] = lineAt(i); if (stop(ls, le)) return null; i = le + 1; }
  e = e2;
  while (s > 0) { const [ps, pe] = lineAt(s - 1); if (blank(ps, pe) || stop(ps, pe)) break; s = ps; }
  while (e < text.length) { const [ns, ne] = lineAt(e + 1); if (blank(ns, ne) || stop(ns, ne)) break; e = ne; }
  // (its braces balanced: a group opened in it closes in it)
  let d = 0;
  for (let i = s; i < e; i++) { const c = text[i]; if ((c === '{' || c === '}') && !escaped(text, i)) { d += c === '{' ? 1 : -1; if (d < 0) return null; } }
  return d ? null : {s, e};
}
// the edit making list name of t's paragraphs (listTarget), an item each (cut: characters dropped
// from the first -- "- " typed --): {a, b, ins, caret} (the caret where it was in the text, or in
// the first item)
function listEdit(text, t, name, o, cut = 0) {
  const ind = /^[ \t]*/.exec(text.slice(t.s))[0], paras = [];
  let cur = null;
  for (let i = t.s; i <= t.e;) {
    let le = text.indexOf('\n', i); if (le < 0 || le > t.e) le = t.e;
    const L = text.slice(i, le);
    if (L.trim()) { const fs = i + /^[ \t]*/.exec(L)[0].length, fe = i + L.trimEnd().length; if (cur) cur.e = fe; else paras.push(cur = {s: fs, e: fe}); }
    else cur = null;
    i = le + 1;
  }
  if (!paras.length) return null;
  paras[0].s = Math.min(paras[0].e, paras[0].s + cut);
  while (paras[0].s < paras[0].e && /[ \t]/.test(text[paras[0].s])) paras[0].s++;
  let ins = ind + `\\begin{${name}}`, caret = null;
  for (const p of paras) {
    ins += '\n' + ind + '  \\item ';
    if (caret === null && o >= p.s && o <= p.e) caret = t.s + ins.length + (o - p.s);
    ins += text.slice(p.s, p.e);
  }
  ins += '\n' + ind + `\\end{${name}}`;
  if (caret === null) caret = t.s + ind.length + `\\begin{${name}}`.length + 1 + ind.length + 8;   // (the first item's text)
  return {a: t.s, b: t.e, ins, caret};
}
// the menu's list: the paragraphs at the caret (the selection's) its items -- an empty one on an empty line
function listMake(name) {
  if (!PV.caret || PV.caret.file !== S.file) return;
  const text = docText(), r = selRange(), a = r ? r[0] : PV.caret.offset, t = listTarget(text, a, r ? r[1] : a);
  if (!t) return;
  if (t.empty) { envStart(name, 'l'); return; }
  const d = listEdit(text, t, name, PV.caret.offset);
  if (!d) return;
  edit(d.a, d.b, d.ins);
  PV.anchor = null; setCaret(d.caret, PV.caret.p, true);
}
// "- ", "* ", "1. " typed at a paragraph's start: that paragraph a list's item (Backspace at once: the
// "- " again, as typed -- PV.autoFmt)
function autoList() {
  const text = docText(), o = PV.caret.offset, ls = text.lastIndexOf('\n', o - 1) + 1, m = /^[ \t]*([-*]|1[.)])$/.exec(text.slice(ls, o));
  if (!m) return false;
  const t = listTarget(text, o, o);
  if (!t || t.empty || t.s !== ls) return false;   // (only at the paragraph's first line)
  const d = listEdit(text, t, m[1] === '-' || m[1] === '*' ? 'itemize' : 'enumerate', o, m[1].length);
  if (!d) return false;
  edit(d.a, d.b, d.ins);
  PV.anchor = null; setCaret(d.caret, PV.caret.p, true);
  PV.autoFmt = {a: d.a, ins: d.ins, caret: d.caret, orig: text.slice(d.a, o) + ' ' + text.slice(o, d.b), back: o + 1};
  return true;
}
function autoUndo() {
  const u = PV.autoFmt; PV.autoFmt = null;
  if (!u || !PV.caret || PV.caret.offset !== u.caret || docText().slice(u.a, u.a + u.ins.length) !== u.ins) return false;
  edit(u.a, u.a + u.ins.length, u.orig);
  PV.anchor = null; setCaret(u.back, PV.caret.p, true);
  return true;
}

// ---------- keyboard and clipboard ----------
function replaceSel(text) {
  const r = selRange();
  // (a selection over markup -- part of a heading and the text before it --: deleted as Backspace
  // deletes it, the commands whole, then the text typed where that leaves the caret)
  if (r && r[1] > r[0] && !plainSpan(r[0], r[1])) { deleteSel(text); return; }
  // (a letter typed just after a command's name -- in an empty \item -- : a space between, so the
  // name stays the command's)
  const a = r ? r[0] : PV.caret.offset, d = sepName(docText(), {a, b: r ? r[1] : a, ins: text, caret: a + text.length});
  edit(d.a, d.b, d.ins);
}
// a cut: what was copied gone -- the whole command when the copy was it (a title cut: no empty
// \section{} left), else the selection
function cutCopied(lc) {
  if (!PV.caret) return;
  // (the copy's part of a command, a list, a formula: their braces, \begin, \end, delimiters stay)
  if (lc.discretionary) { deleteSel(); return; }
  const r = selRange(), gc = r && groupCut(docText(), r[0], r[1]);
  if (gc) { PV.anchor = null; edit(gc.a, gc.b, gc.ins); setCaret(gc.a, PV.caret.p, true); tidyAt(gc.a); drawSelection(); return; }   // (\frac{1[}{2]}: \frac{1}{})
  if (lc.args) { if (r) edit(r[0], r[1], ''); return; }   // (a \frac's numerator cut: the denominator stays)
  let kept = '', at = lc.a;
  for (const [u, v, x] of lc.whole ? [] : lc.keep) { if (u < at) continue; kept += docText().slice(u, v) + (x || ''); at = v; }
  PV.anchor = null; edit(lc.a, lc.b, kept);
  const o = PV.caret.offset, d = sepName(docText(), {a: o, b: o, ins: '', caret: o});   // (\alpha[+x]b: not \alphab)
  if (d.ins) edit(o, o, d.ins);
  drawSelection();
}

// a paste (Ctrl+V, the menu) replaces the selection -- unless it is the selection's own text, as
// after a copy with the selection still there: replacing it would change nothing, so the second copy
// goes after it (Copy + Paste: the text twice)
function pasteText(t) {
  if (!t || !PV.caret || generatedFeedback()) return;
  t = t.replace(/\r\n?/g, '\n');
  const r = selRange(), text = docText();
  // (the selection's own copy -- with its command, \section{..}: pasted after what it stands for)
  const lc = r ? latexCopy(text, r[0], r[1]) : null;
  if (lc && (lc.text === t || text.slice(r[0], r[1]) === t)) { const at = lc.text === t ? lc.b : r[1]; edit(at, at, pasteFit(text, at, t)); return; }
  t = pasteFit(text, r ? r[0] : PV.caret.offset, t);
  if (r && S.view.state.sliceDoc(r[0], r[1]) === t) edit(r[1], r[1], t);
  else replaceSel(t);
}

function edit(from, to, text) {
  // A formula opened under the pointer owns its source independently of the
  // page caret, which may have been parked on a generated heading elsewhere.
  if (PV.caret?.generated && PV.fb?.editing) {
    PV.caret = {offset:from,p:PV.fb.p,file:S.file}; PV.anchor = null; PV.cd = null;
  }
  if (generatedFeedback()) return;
  if (window.GTX) GTX.mark('key', {text});
  PV.lastKey = performance.now();
  const old = docText();
  const newText = old.slice(0, from) + text + old.slice(to);
  // userEvent: the editor's history groups a burst of typing (or deleting) into one undo step
  S.editHint = {file: S.file, text: newText, from, to, insert: text};
  try {
    S.view.dispatch({changes: {from, to, insert: text}, selection: {anchor: from + text.length},
                     userEvent: text ? 'input.type' : 'delete'});
  } finally { S.editHint = null; }
  { const d = S.view.state.doc;   // (the new text is known: no toString of it)
    if (DOCMEMO.doc !== d && d.length === newText.length && d.sliceString(from, from + text.length) === text) { DOCMEMO.doc = d; DOCMEMO.text = newText; } }
  tokensEdit(old, from, to, text, newText);
  PV.anchor = null;
  PV.caret.offset = from + text.length;
  PV.caretStale = true;
  drawSelection();
}

// the character line of the caret (baseline v, x): the nearest by baseline among those it is
// beside (on a page of two columns, the lines of both are at the same heights); none if it is
// beside none (text the layout does not see, e.g. in a box: not a line of the other column).
// Without x: the nearest by baseline.
function caretLine(pg, v, x) {
  const lines = charLines(pg), pt = 65536, hasX = Number.isFinite(x);
  let li = -1, best = Infinity, lx = -1, bestX = Infinity;
  for (let k = 0; k < lines.length; k++) {
    const L = lines[k], d = Math.abs(L.v - v);
    if (d >= L.size) continue;
    if (d < best) { best = d; li = k; }
    if (hasX && x >= L.x0 - 12 * pt && x <= L.x1 + 12 * pt && d < bestX) { bestX = d; lx = k; }
  }
  return hasX ? lx : li;
}

// Keep page reading order separate from source order: TOC copies, floats,
// footnotes and page numerals need a distinct focus even at the same offset.
function visualStops(pg) {
  const ordinary = pageStops(pg), cache = pg.stops;
  if (cache.visual) return cache.visual;
  const ws = pageWords(pg), regions = cache.generated;
  const byWord = new Map();
  for (const r of regions) {
    if (!byWord.has(r.k)) byWord.set(r.k,[]);
    byWord.get(r.k).push(r);
  }
  const visible = ordinary.filter(s => !byWord.get(s.k)?.some(r => s.x >= r.x0 && s.x <= r.x1));
  for (const r of regions) visible.push({...r,x:(r.x0+r.x1)/2,generated:r});
  cache.visual = visible.sort((a,b) => ws[a.k].line - ws[b.k].line || a.x-b.x || a.o-b.o);
  return cache.visual;
}
let arrowEpoch = 0;
function currentNavigation() {
  const epoch=arrowEpoch, view=S.view, caret=PV.caret, offset=caret.offset;
  return () => epoch===arrowEpoch && S.view===view && PV.caret===caret && caret.offset===offset;
}
function landOnStop(s, page, extend = false) {
  if (extend && PV.anchor === null) PV.anchor = PV.caret.offset;
  PV.nearHint = {p:page,x:s.x,v:s.v};
  setCaret(s.o,page,extend,s.generated);
}

// Outward Up/Down from within the first/last row lands on that row's
// exterior. A page shipped by TeX can have no navigable content at all.
async function moveToDocumentEdge(dir, extend = false) {
  const current = currentNavigation();
  for (let p = dir < 0 ? 1 : PV.pages; p >= 1 && p <= PV.pages; p -= dir) {
    const pg = pageNow(PV.hashes[p]) || await getPage(PV.hashes[p]);
    if (!current()) return;
    const stops = pg && visualStops(pg);
    if (stops?.length) {
      landOnStop(dir < 0 ? stops[0] : stops[stops.length-1],p,extend);
      return;
    }
  }
}

async function moveLine(key, extend) {
  const current=currentNavigation(), dir=key==='ArrowUp' ? -1 : key==='ArrowDown' ? 1 : 0;
  const target=await lineTarget(dir,key==='Home' ? -1 : key==='End' ? 1 : 0);
  if (!current()) return;
  if (typeof target==='number') moveTo(target,extend);
  else if (target) landOnFormula(target,dir,extend);
  else if (dir) await moveToDocumentEdge(dir,extend);
}
function generatedMove(e) {
  const keys = ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End','Escape'];
  if (!keys.includes(e.key) || !PV.cd || e.altKey || e.ctrlKey || e.metaKey) return false;
  const cd = PV.cd, old = PV.caret.generated, pg=pageNow(PV.hashes[cd.p]);
  if (!pg || (!old && e.key === 'Escape')) return false;
  pageStops(pg);
  const nav = visualStops(pg), ws = pageWords(pg), dir = ['ArrowLeft','ArrowUp','Home'].includes(e.key) ? -1 : 1;
  let idx = -1, distance = Infinity;
  for (let i=0;i<nav.length;i++) {
    const s=nav[i];
    if (old ? s.generated !== old : s.generated || s.o !== PV.caret.offset) continue;
    const d = 4*Math.abs(s.v-cd.v)+Math.abs(s.x-cd.x);
    if (d<distance) { idx=i; distance=d; }
  }
  if (idx<0) return false;
  let target, p=cd.p;
  const line = ws[nav[idx].k].line;
  if (e.key === 'Escape') {
    target = nav.slice(idx+1).find(s=>!s.generated) || nav.slice(0,idx).reverse().find(s=>!s.generated);
  } else if (e.key === 'Home' || e.key === 'End') {
    if (!old) return false;
    const onLine=nav.filter(s=>ws[s.k].line===line);
    target=dir<0 ? onLine[0] : onLine[onLine.length-1];
  } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    let nextLine;
    for (let i=idx+dir;i>=0 && i<nav.length;i+=dir) {
      const row = ws[nav[i].k].line;
      if (row === line) continue;
      if (nextLine === undefined) nextLine=row;
      if (nextLine !== row) break;
      if (!target || Math.abs(nav[i].x-cd.x)<Math.abs(target.x-cd.x)) target=nav[i];
    }
  } else {
    let j=idx+dir;
    while (j>=0 && j<nav.length && !nav[j].generated && !old &&
        Math.abs(nav[j].x-nav[idx].x)<.3*SP_PER_BP && ws[nav[j].k].line===line) j+=dir;
    target=nav[j];
  }
  if (!target && e.key.startsWith('Arrow')) {
    const current = currentNavigation();
    e.preventDefault();
    const cross = async () => {
      for (let q=p+dir; q>=1 && q<=PV.pages; q+=dir) {
        const hash=PV.hashes[q], next=pageNow(hash) || await getPage(hash);
        if (!current()) return;
        const stops=next && visualStops(next);
        if (stops?.length) {
          const edge=dir<0 ? stops[stops.length-1] : stops[0];
          if (!old && !edge.generated && (e.key==='ArrowUp' || e.key==='ArrowDown')) return moveLine(e.key,false);
          landOnStop(edge,q);
          return;
        }
      }
      landOnStop(dir<0 ? nav[0] : nav[nav.length-1],p);
    };
    return cross();
  }
  if (!target || (!old && !target.generated)) return false;
  e.preventDefault();
  landOnStop(target,p);
  return true;
}

// The nearest source formula ahead (or behind). A page arrow can focus its entire
// rendered object. Character-level navigation remains available in the LaTeX editor.
function nextFormula(text, offset, dir) {
  const spans = formulaIndex(text).spans;
  let lo=0, hi=spans.length;
  while (lo<hi) {
    const mid=(lo+hi)>>1;
    if (dir>0 ? spans[mid].b<=offset : spans[mid].a<offset) lo=mid+1; else hi=mid;
  }
  const span=spans[dir>0 ? lo : lo-1];
  return span?.closed ? span : null;
}
function selectedFormula(text, range) {
  if (!range) return null;
  const span=nextFormula(text,range[0],1);
  return span && span.a===range[0] && span.b===range[1] ? span : null;
}
function landOnFormula(span, dir, extend) {
  if (!extend) PV.anchor = dir>0 ? span.a : span.b;
  moveTo(dir>0 ? span.b : span.a, true);
}
async function moveHorizontal(dir, extend) {
  const range=selRange();
  if (range && !extend) { moveTo(dir<0 ? range[0] : range[1], false); return; }
  const text=docText(), origin=PV.caret.offset, span=nextFormula(text, origin, dir);
  // A click or a source-editor selection can leave the caret inside an equation.
  if (span && origin>span.a && origin<span.b) { moveTo(dir>0 ? span.b : span.a, extend); return; }
  const current=currentNavigation(), target=await arrowTarget(dir);
  if (!current()) return;
  if (target?.span) {
    PV.caret.p=target.p;
    landOnFormula(target.span,dir,extend);
  } else moveTo(target,extend);
}
function moveTo(offset, shift) {
  if (shift) { if (PV.anchor === null) PV.anchor = PV.caret.offset; }
  else PV.anchor = null;
  setCaret(Math.max(0, Math.min(S.view.state.doc.length, offset)), PV.caret.p, true);
}

// the line above/below (dir), or the start/end (edge) of the caret's line
const COLUMN_MARGINS=new WeakMap();
function columnMargins(pg) {
  const words=pageWords(pg);
  if (COLUMN_MARGINS.has(words)) return COLUMN_MARGINS.get(words);
  const rows=[];
  for (const w of words) {
    const row=rows.at(-1);
    if (!row || row.line!==w.line) rows.push({line:w.line,x0:w.x0,x1:w.x1,v:w.lv});
    else { row.x0=Math.min(row.x0,w.x0); row.x1=Math.max(row.x1,w.x1); }
  }
  let gutter=pageGutter(pg);
  // A sparse page may have too few occupied baselines to measure a gutter.
  // TeX ships the next column after the preceding one, returning to its top.
  if (gutter===null) for (let i=1;i<rows.length;i++) {
    const a=rows[i-1], b=rows[i];
    if (b.v<=a.v && b.x0-a.x0>pg.w*.2 && b.x0>a.x1+4*SP_PER_BP) { gutter=(a.x1+b.x0)/2; break; }
  }
  let left=Infinity, right=Infinity;
  for (const row of rows) {
    if (gutter===null || row.x1<=gutter) left=Math.min(left,row.x0);
    else if (row.x0>=gutter) right=Math.min(right,row.x0);
  }
  const margins={gutter,left:Number.isFinite(left)?left:0,right:Number.isFinite(right)?right:0};
  COLUMN_MARGINS.set(words,margins);
  return margins;
}
async function lineTarget(dir, edge) {
  // (a caret on a line of its own the page does not have yet -- virtualAt --: up to what is before
  // it, down to what is after it)
  if (PV.cd && PV.cd.virt) {
    if (edge) return null;
    const pg = pageNow(PV.hashes[PV.cd.p]), L = pg ? pageStops(pg) : [], o = PV.caret.offset;
    // (one of several empty paragraphs: the one above, below)
    const gp = paraGap(docText(), o);
    if (gp && gp.i >= 1 && gp.i <= gp.n && gp.i + dir >= 1 && gp.i + dir <= gp.n) return slotOff(gp, gp.i + dir);
    const s = dir < 0 ? L.filter((x) => x.o < o).pop() : L.find((x) => x.o > o);
    if (!s) return null;
    // (on that line: the stop nearest the caret's x -- not the next item's bullet)
    const ws = pageWords(pg), ln = ws[s.k] ? ws[s.k].line : -1;
    let best = s;
    for (const t of L) if (ws[t.k] && ws[t.k].line === ln && (dir < 0 ? t.o < o : t.o > o) && Math.abs(t.x - PV.cd.x) < Math.abs(best.x - PV.cd.x)) best = t;
    // (another empty item between: to it first)
    const ei = emptyItemIn(docText(), Math.min(o, best.o), Math.max(o, best.o), dir);
    return ei >= 0 ? ei : best.o;
  }
  if (edge) {
    const place = await placeOf(PV.caret.offset, PV.cd && PV.cd.p);
    if (place && !pageWords(place.pg)[place.k]?.t) {
      const stops = pageStops(place.pg).filter(s => s.k === place.k);
      if (stops.length) return (edge < 0 ? stops[0] : stops[stops.length - 1]).o;
    }
    const pos = place || await posOf(PV.caret.offset, PV.cd && PV.cd.p); if (!pos) return null;
    const pg = pos.pg, ws = pageWords(pg), line = ws[pos.k]?.line;
    if (line === undefined) return null;
    const stops = pageStops(pg);
    // (End on a displayed formula's line: after the display -- blockStops)
    if (edge > 0) { const d = stops.find((s) => s.disp && ws[s.k] && ws[s.k].line === line); if (d) return d.o; }
    // Use the line's outermost source stops so Home/End land outside leading or
    // trailing math delimiters, references, citations, images and punctuation.
    let best = null;
    for (const s of stops) {
      if (ws[s.k]?.line !== line) continue;
      if (!best) { best = s; continue; }
      const dx = s.x - best.x;
      if (edge < 0 ? (dx < -0.3 * SP_PER_BP || (Math.abs(dx) <= 0.3 * SP_PER_BP && s.o < best.o))
                   : (dx > 0.3 * SP_PER_BP || (Math.abs(dx) <= 0.3 * SP_PER_BP && s.o > best.o))) best = s;
    }
    if (best) return best.o;
    const ks = ws.map((u, k) => k).filter(k => ws[k].line === line);
    const al = alignPage(pg);
    for (const k of edge < 0 ? ks : ks.slice().reverse()) {
      if (al[k] === GEN) continue;
      const loc = locateLocal(pg, k);
      if (!loc) continue;
      if (edge < 0) return loc.start;
      return pastPunct(pg, loc.end, line);
    }
    return null;
  }
  // the line above/below (by line, not by baseline: a superscript is not a line): its caret stop
  // nearest the caret's x (the x kept over several presses, as in a word processor), preferring the
  // line's main text; on this page or the next/previous ones. A line with no stop is not this file's
  // text (a running head, a page number) and is passed over.
  const current=currentNavigation();
  const at = await placeOf(PV.caret.offset, PV.cd && PV.cd.p); if (!current() || !at) return null;
  const text = docText(), w0 = pageWords(at.pg)[at.k], line0 = w0 ? w0.line : -1;
  const currentFormula = selectedFormula(text,selRange()) || mathSpan(text,PV.caret.offset);
  const gx = PV.vgoal && PV.vgoal.o === PV.caret.offset && PV.vgoal.text === text ? PV.vgoal.x : (PV.cd ? PV.cd.x : at.x);
  const sourceMargins=columnMargins(at.pg);
  const margin=(m,w)=>m.gutter!==null && w.x0>=m.gutter ? m.right : m.left;
  const columnX=gx-margin(sourceMargins,w0);
  const best = (pg2, ok) => {
    const ws2 = pageWords(pg2), byLine = new Map(), destMargins=columnMargins(pg2);
    for (const st of pageStops(pg2)) {
      const u = ws2[st.k]; if (!u || !ok(u.line)) continue;
      if (currentFormula && st.o>=currentFormula.a && st.o<=currentFormula.b) continue;
      const goalX=sourceMargins.gutter===null && destMargins.gutter===null ? gx : columnX+margin(destMargins,u);
      const d = Math.abs(st.x - goalX) + (u.v !== u.lv ? 3 * SP_PER_BP : 0);
      const c = byLine.get(u.line); if (!c || d < c.d) byLine.set(u.line, {st, d, goalX});
    }
    if (!byLine.size) return null;
    const lns = [...byLine.keys()].sort((x, y) => dir > 0 ? x - y : y - x);
    return byLine.get(lns[0]);
  };
  let p2 = at.p, match = best(at.pg, ln => dir > 0 ? ln > line0 : ln < line0);
  while (!match) {   // Skip all intervening pages without a navigable source row.
    p2 += dir; if (p2 < 1 || p2 > PV.pages) break;
    const pg2 = await getPage(PV.hashes[p2]); if (pg2) match = best(pg2, () => true);
  }
  if (!current() || !match) return null;
  const r=match.st;
  // (an empty paragraph between here and there -- Enter's, not typed in yet --: to it first)
  const lo = Math.min(PV.caret.offset, r.o), hi = Math.max(PV.caret.offset, r.o);
  const ep = emptyPara(text, lo, hi, dir);
  if (ep >= 0) return ep;
  // (an item with nothing in it: to it, after its \item)
  const ei = emptyItemIn(text, lo, hi, dir);
  if (ei >= 0) return ei;
  const formula = r.formula || mathSpan(text,r.o);
  PV.caret.p = p2;
  PV.nearHint = {p:p2,x:r.x,v:r.v};
  PV.vgoal = {o: formula ? (dir>0 ? formula.b : formula.a) : r.o, x:match.goalX, text};
  return formula || r.o;
}
// o, a word's end on the page's line `line`: on past the punctuation after it there ("power|." -> "power.|")
function pastPunct(pg, o, line) {
  const text = docText(), ws = pageWords(pg);
  let best = o;
  for (const s of pageStops(pg)) {
    if (s.o > best && s.o - o < 12 && ws[s.k] && ws[s.k].line === line && /^[.,;:!?)\]'"’”}]*$/.test(text.slice(o, s.o))) best = s.o;
  }
  return best;
}
// an empty paragraph in text between lo and hi -- two blank lines or more in a row: the second's
// start when there are three (Enter in a paragraph's text: between a blank line before and after),
// else the first's -- its offset, or -1
function emptyPara(text, lo, hi, dir) {
  const m = /\n((?:[ \t]*\n){2,})/.exec(text.slice(lo, hi));
  if (!m) return -1;
  const gp = paraGap(text, lo + m.index + 1);
  if (gp && gp.n) return slotOff(gp, dir < 0 ? gp.n : 1);
  const runs = m[1].split('\n').length - 1, first = lo + m.index + 1;
  return runs >= 3 ? text.indexOf('\n', first) + 1 : first;
}
// ---------- empty paragraphs (Enter's): a line of their own on the page while the caret is at them ----------
// TeX sets an empty paragraph as nothing; a word processor shows it, an empty line the text after it
// moves down for. The run of blank lines around offset o -- two or more in a row (emptyPara), in the
// document's text, not a formula's or verbatim --: {s, e, nls, n, i} (s..e: the run's whitespace;
// nls: its line ends; n: the empty paragraphs in it -- the first two blank lines one, each two more
// another --; i: where o is: 0 on the text before's line, 1..n on a blank line, its paragraph --
// counted from the end: Enter puts two line ends before the caret --, n+1 on the text after's line),
// or null
function paraGap(text, o) {
  // (at a line's text's start behind markup -- \section{|Title, \emph{|Word --: as at the line's start)
  const ls = text.lastIndexOf('\n', o - 1) + 1;
  if (ls > 0 && o > ls && PARA_PREFIX.test(text.slice(ls, o))) o = ls;
  let s = o, e = o;
  while (s > 0 && /[ \t\n]/.test(text[s - 1])) s--;
  while (e < text.length && /[ \t\n]/.test(text[e])) e++;
  if (e - s > 4000) return null;
  const nls = [];
  for (let j = text.indexOf('\n', s); j >= 0 && j < e; j = text.indexOf('\n', j + 1)) nls.push(j);
  if (nls.length < 4) return null;
  const bd = text.indexOf('\\begin{document}');
  if (bd < 0 || s < bd + 16 || /^\\end\{document\}/.test(text.slice(e, e + 14))) return null;
  if (escaped(text, s) || inMath(text, o) || VERB_ENV.test(envAt(text, o))) return null;
  // (a comment's line end is the comment's: a run after one is no paragraph break of its own)
  if (/(^|[^\\])%/.test(text.slice(text.lastIndexOf('\n', s - 1) + 1, s))) return null;
  const n = (nls.length - 2) >> 1;
  let i;
  if (o <= nls[0]) i = 0;
  else if (o > nls[nls.length - 1]) i = n + 1;
  else { let k = 0; for (const j of nls) if (j < o) k++; i = Math.max(1, Math.min(n, Math.ceil(k / 2))); }
  return {s, e, nls, n, i};
}
// line breaks \\ at the end of a group's text -- a title's, an author's: Enter's there, not typed
// after yet --, or paragraph breaks, the caret after them: the lines they open (TeX shows nothing
// of them), or 0
// (after them only what shows nothing there: spaces, a comment, \thanks{..}, then the group's end)
function breakLines(text, o) {
  let a = o; while (a > 0 && /[ \t]/.test(text[a - 1])) a--;
  let n = 0;
  while (a >= 2 && text.slice(a - 2, a) === '\\\\' && !escaped(text, a - 2)) { n++; a -= 2; while (a > 0 && /[ \t]/.test(text[a - 1])) a--; }
  // (or paragraph breaks -- a footnote's, a \thanks' last paragraph, not typed in yet --: a line for each)
  if (!n) { let b = o; while (b > 0 && /[ \t\n]/.test(text[b - 1])) b--; n = (text.slice(b, o).match(/\n/g) || []).length >> 1; }
  if (!n || inMath(text, o)) return 0;
  let e = o;
  for (let guard = 0; guard < 20; guard++) {
    const m = /^(?:[ \t\n]+|%[^\n]*\n?)/.exec(text.slice(e, e + 400));
    if (m && m[0]) { e += m[0].length; continue; }
    const c = /^\\(?:thanks|label)\{/.exec(text.slice(e, e + 10));
    if (c) { const z = closeOf(text, e + c[0].length - 1); if (z < 0) return 0; e = z + 1; continue; }
    break;
  }
  // (or another line break: the caret on the empty line between -- an address's lines, \\ \\)
  return text[e] === '}' || (text.startsWith('\\\\', e) && !escaped(text, e)) ? n : 0;
}
// a caret on a line of its own that is a paragraph's start when typed in (Enter's new paragraph,
// not typed in yet: a blank line after it, or markup -- \end{abstract} --; or after a display, a
// heading): one line opened on the page, as paraGap's -- {s, e, nls, n: 1, i: 1} --, or null
// (the caret's line joins the text before or after it: no line of its own)
function lineGap(text, o) {
  if (!blankLine(text, o)) return null;
  let s = o, e = o;
  while (s > 0 && /[ \t\n]/.test(text[s - 1])) s--;
  while (e < text.length && /[ \t\n]/.test(text[e])) e++;
  const nls = [];
  for (let j = text.indexOf('\n', s); j >= 0 && j < e; j = text.indexOf('\n', j + 1)) nls.push(j);
  if (nls.length !== 3) return null;
  const bd = text.indexOf('\\begin{document}');
  if (bd < 0 || s < bd + 16 || /^\\end\{document\}/.test(text.slice(e, e + 14))) return null;
  if (escaped(text, s) || inMath(text, o) || VERB_ENV.test(envAt(text, o))) return null;
  const prevLine = text.slice(text.lastIndexOf('\n', s - 1) + 1, s), le = text.indexOf('\n', e), next = text.slice(e, le < 0 ? text.length : le);
  if (/(^|[^\\])%/.test(prevLine)) return null;
  const k = nls.filter((j) => j < o).length;   // (1: the line after the text before; 2: the one before the text after)
  const blockBefore = /(?:\\end\{[^}]*\}|\\\])\s*$/.test(prevLine) || BLOCK_LINE.test(prevLine.trim());
  const blockAfter = /^\\(?:begin|end)\{/.test(next) || BLOCK_LINE.test(next.trim()) || /^\\(?:part|chapter|(?:sub)*section|(?:sub)?paragraph)\*?[[{]/.test(next);
  if (k === 1 ? !blockBefore : k === 2 ? !blockAfter : true) return null;
  return {s, e, nls, n: 1, i: 1};
}
// a displayed formula starting at e (\begin{equation}, \[)
const displayAt = (text, e) => { const m = /^\\(?:begin\{([^}]*)\}|\[)/.exec(text.slice(e, e + 40)); return !!m && (!m[1] || (MATH_ENVS.test(m[1]) && m[1] !== 'math')); };
// the caret before a display, a blank line before it (Enter there: a paragraph before it, not typed
// in yet): a line of its own, opened above the display -- as lineGap's --, or null
function dispGap(text, o) {
  const ls = text.lastIndexOf('\n', o - 1) + 1;
  if (text.slice(ls, o).trim() || !displayAt(text, o)) return null;
  let s = o; while (s > 0 && /[ \t\n]/.test(text[s - 1])) s--;
  const nls = [];
  for (let j = text.indexOf('\n', s); j >= 0 && j < o; j = text.indexOf('\n', j + 1)) nls.push(j);
  if (nls.length !== 2) return null;
  const bd = text.indexOf('\\begin{document}');
  if (bd < 0 || s < bd + 16 || escaped(text, s) || inMath(text, s)) return null;
  return {s, e: o, nls, n: 1, i: 1};
}
// the line a caret on a blank line is on, counted from the text before (1: the one below it), as
// paraGap counts its empty paragraphs -- also where paraGap opens none (the document's end)
function blankDepth(text, o) {
  let s = o, e = o;
  while (s > 0 && /[ \t\n]/.test(text[s - 1])) s--;
  while (e < text.length && /[ \t\n]/.test(text[e])) e++;
  let all = 0, k = 0;
  for (let j = text.indexOf('\n', s); j >= 0 && j < e; j = text.indexOf('\n', j + 1)) { all++; if (j < o) k++; }
  return Math.max(1, Math.min(Math.max(1, (all - 2) >> 1), Math.ceil(k / 2)));
}
// the empty paragraphs the caret is at (paraGap), or the line of its own it is on (lineGap, dispGap)
// (before a display: the caret's own a line more -- what is typed there is a paragraph before it)
function caretGap(text, o) {
  const gp = paraGap(text, o) || lineGap(text, o) || dispGap(text, o);
  if (gp && gp.i === gp.n + 1 && displayAt(text, gp.e)) return Object.assign({}, gp, {n: gp.n + 1, i: gp.n + 1});
  return gp;
}
// the offset of empty paragraph j (1..n) of a run: its blank line's start (a blank line before and after it)
function slotOff(gp, j) { return gp.nls[2 * j - 1] + 1; }
// the page's distance between lines: the median of those near h (a line's height)
function lineSkip(pg, h) {
  const ws = pageWords(pg);
  const vs = [...new Set(ws.map((w) => Math.round(w.v)))].sort((u, w) => u - w), ds = [];
  for (let i = 1; i < vs.length; i++) { const d = vs[i] - vs[i - 1]; if (d > 0.8 * h && d < 2.5 * h) ds.push(d); }
  ds.sort((u, w) => u - w);
  return ds.length ? ds[ds.length >> 1] : 1.2 * h;
}
// where a run of empty paragraphs (paraGap) opens the page: the text after it -- its first stop a, on
// the page near `near` --, and what follows it in a's column (x0..x1), down by a line (skip) for each
// paragraph, from y (between the line before and a's); x: the empty lines' left edge.
// {p, y, dy, x0, x1, skip, x, a, gp}, or null (no text after it close by on the page)
function gapGeom(gp, near) {
  let best = null;
  for (const p of [near, near + 1, near - 1]) {
    if (!p || p < 1 || p > PV.pages) continue;
    const pg = pageNow(PV.hashes[p]); if (!pg) continue;
    const L = pageStops(pg);
    let lo = 0, hi = L.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (L[m].o < gp.e) lo = m + 1; else hi = m; }
    if (lo < L.length && (!best || L[lo].o < best.a.o)) best = {p, pg, a: L[lo], b: lo > 0 && L[lo - 1].o <= gp.s ? L[lo - 1] : null, first: lo === 0};
  }
  if (!best) return null;
  // (the text after it the first on its page, the text before on the page before: what is typed
  // there goes at that page's end -- no line opened on the next)
  // (the caret with that text -- Enter at its start --: the lines opened above it, on its page)
  if (best.first && best.p > 1 && gp.i <= gp.n) {
    const pp = pageNow(PV.hashes[best.p - 1]), L2 = pp ? pageStops(pp) : [];
    if (L2.length && L2[L2.length - 1].o <= gp.s) return null;
  }
  const {p, pg, a, b} = best, text = docText();
  // (not past a blank line to other text -- but past an environment's end and the next one's start:
  // the abstract's end, the keywords' text --; nor past a heading's command, a line of a command
  // alone -- \bibliography{refs} --: they show nothing before a)
  const mid = text.slice(gp.e, a.o);
  const bare = mid.replace(/\\(?:begin|end)\{[^}\n]*\}/g, '').replace(/^[ \t]*\\[A-Za-z@]+\*?(?:\[[^\]\n]*\]|\{[^{}\n]*\})*[ \t]*$/gm, '')
    .replace(/\\(?:part|chapter|(?:sub)*section|(?:sub)?paragraph)\*?(?:\[[^\]\n]*\])?\{$/, '');
  if (a.o - gp.e > 150 || (/\n[ \t]*\n/.test(mid) && /\S/.test(bare))) return null;
  const ws = pageWords(pg), wa = ws[a.k]; if (!wa) return null;
  const h = (a.y1 - a.y0) || (wa.y1 - wa.y0);
  // (a line's piece a word is in: the words on its baseline with no wide space between -- the line of
  // one column, not the other's beside it)
  const rows = new Map();
  for (const w of ws) { let r = rows.get(w.v); if (!r) rows.set(w.v, r = []); r.push(w); }
  const segsOf = (row) => {   // (a baseline's pieces)
    if (row.segs) return row.segs;
    row.sort((u, w) => u.x0 - w.x0);
    const out = [];
    for (const w of row) {
      const L = out[out.length - 1];
      if (L && w.x0 - L.x1 < 1.5 * h) { L.x1 = Math.max(L.x1, w.x1); L.y0 = Math.min(L.y0, w.y0); L.y1 = Math.max(L.y1, w.y1); L.ws.push(w); }
      else out.push({x0: w.x0, x1: w.x1, y0: w.y0, y1: w.y1, ws: [w]});
    }
    return (row.segs = out);
  };
  const segOf = (w0) => segsOf(rows.get(w0.v)).find((s) => s.ws.includes(w0));
  const sa = segOf(wa), aTop = sa.y0, x = sa.x0;
  let y = aTop - 0.25 * h;
  const wb = b && ws[b.k];
  if (wb && wb.v < wa.v) {
    const sb = segOf(wb);
    if (sb.y1 < aTop && aTop - sb.y1 < 6 * h && sb.x0 < sa.x1 && sb.x1 > sa.x0) y = Math.max((sb.y1 + aTop) / 2, aTop - 0.3 * h);
  }
  // The overlay moves the underlying canvas. Only split it at a clear column
  // gutter: a short text line can precede a full-width equation, rule or image.
  const g = pageGutter(pg), skip = lineSkip(pg,h), dy = gp.n * skip;
  let x0 = 0, x1 = pg.w, bottom = pg.h;
  if (g !== null) {
    // A centered page number belongs to both columns and stays on the base
    // canvas when there is enough room for the shifted body above it.
    const footer = pg.stops.generated.find(r => r.label === 'page number' && r.y0 > pg.h / 2);
    if (footer && ws.every((w,k) => k === footer.k || w.y1 + dy < footer.y0) &&
        pg.ops.every(op => (op.t !== 'r' && op.t !== 'i') || (!op.m && op.v + dy < footer.y0))) bottom = footer.y0;
    const crosses = ws.some(w => w.y1 >= y && w.y0 < bottom && w.x0 < g && w.x1 > g) ||
      pg.ops.some(op => (op.t === 'r' || op.t === 'i') && (op.m || (op.v >= y && op.h < g && op.h + op.w > g)));
    if (!crosses) {
      if (wa.x0 < g) x1 = g;
      else x0 = g;
    }
  }
  // The next source word may be inside a frame. Open the blank line above
  // its border or image so the whole object moves with that word.
  const shapes = pg.ops.filter(op => (op.t === 'r' || op.t === 'i') && !op.m &&
    op.h < x1 && op.h + op.w > x0 && op.ht > 0);
  let edge;
  do {
    edge = y;
    for (const op of shapes) {
      if (op.v >= y && op.v - op.ht < y) y = op.v - op.ht - SP_PER_BP / 4;
    }
  } while (y < edge);
  return {p, y, dy, x0, x1, bottom, skip, x, a, b, gp};
}
// the open page: PV.gap's lines shown -- over the page's canvas, a copy of it with what is below y in
// the column moved down (the page itself stays as TeX set it)
function setGap(gg) {
  const was = PV.gap;
  PV.gap = gg;
  if (!gg && !was) return;
  if (gg && was && gg.p === was.p && gg.y === was.y && gg.dy === was.dy && gg.x0 === was.x0 && gg.x1 === was.x1 && gg.bottom === was.bottom) return;
  PV.gapKey = null;
  paintGap();
}
function paintGap() {
  // (the text changed since it was found -- an edit, the page drawn before the caret is --: gone until drawCaret finds it again)
  if (PV.gap) { const g2 = PV.caret ? caretGap(docText(), PV.caret.offset) : null; if (!g2 || g2.s !== PV.gap.gp.s || g2.n !== PV.gap.gp.n) PV.gap = null; }
  const G = PV.gap, el = G ? pgEl(G.p) : null;
  for (const c of document.querySelectorAll('.pg .gapcv')) if (c.parentNode !== el) c.remove();
  if (!G || !el) { PV.gapKey = null; return; }
  const cv = el.querySelector('canvas'), pg = pageNow(PV.hashes[G.p]); if (!cv || !pg) return;
  let ov = el.querySelector('.gapcv');
  const key = [G.p, PV.drawn[G.p], cv.width, cv.height].join();
  if (ov && PV.gapKey === key) return;
  if (!ov) {
    ov = document.createElement('canvas'); ov.className = 'gapcv';
    ov.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none';
    // (over the canvas and what is drawn on it -- change marks: TeX's places, hidden below the line --,
    // under the selection and the caret)
    const sel = el.querySelector('.sel');
    if (sel) el.insertBefore(ov, sel); else cv.after(ov);
  }
  if (ov.width !== cv.width || ov.height !== cv.height) { ov.width = cv.width; ov.height = cv.height; }
  const s = cv.width / pg.w, ctx = ov.getContext('2d');
  const X0 = Math.max(0, Math.floor(G.x0 * s)), X1 = Math.min(cv.width, Math.ceil(G.x1 * s));
  const Y = Math.max(0, Math.round(G.y * s)), DY = Math.round(G.dy * s);
  ctx.clearRect(0, 0, ov.width, ov.height);
  const bottom = Math.min(cv.height, Math.floor(G.bottom * s));
  if (X1 > X0 && Y < bottom) {
    ctx.fillStyle = paperColor(); ctx.fillRect(X0, Y, X1 - X0, bottom - Y);
    const hh = bottom - Y - DY;
    if (hh > 0) ctx.drawImage(cv, X0, Y, X1 - X0, hh, X0, Y + DY, X1 - X0, hh);
  }
  PV.gapKey = key;
}
// is page point (x, y) of page p below PV.gap's top, in its column? (what is there is drawn dy lower)
function inGap(p, x, y) {
  const G = PV.gap;
  return !!G && !!PV.caret && G.p === p && x >= G.x0 && x <= G.x1 && y >= G.y && y < G.bottom;
}
// an item with nothing in it on a line of its own in text between lo and hi (not the line lo is on):
// the offset after its "\item " (the one nearest the caret: going down, the first), or -1
function emptyItemIn(text, lo, hi, dir) {
  const L = emptyItemsIn(text, lo, hi);
  return L.length ? (dir > 0 ? L[0] : L[L.length - 1]).e : -1;
}

// word boundaries for Ctrl+arrows: starts of the words that show on the page
// Word navigation follows words in the typeset document and the exterior
// edges of source-backed objects. Keys and filenames never become word stops.
function pageWordEdges(pg) {
  pageStops(pg);
  const st=pg.stops;
  if (st.wordEdges) return st.wordEdges;
  const atoms=[...st.formulas.map(row=>row.span),...st.elements].sort((a,b)=>a.a-b.a || b.b-a.b);
  const outer=[];
  for (const atom of atoms) if (!outer.length || atom.a>=outer[outer.length-1].b) outer.push(atom);
  const words=new Set(), toks=srcTokens(), al=alignPage(pg), generated=new Set(st.generated.filter(r=>!r.image).map(r=>r.k));
  let end=-1;
  for (const parts of st.fragments.values()) { words.add(parts[0][0]); end=Math.max(end,parts.at(-1)[1]); }
  for (const atom of outer) { words.add(atom.a); words.add(atom.b); end=Math.max(end,atom.b); }
  for (let k=0;k<al.length;k++) {
    if (al[k]<0 || generated.has(k)) continue;
    const t=toks[al[k]]; if (!t || t.hid) continue;
    let lo=0, hi=outer.length;
    while (lo<hi) {
      const mid=(lo+hi)>>1;
      if (outer[mid].b<=t.s) lo=mid+1; else hi=mid;
    }
    if (lo<outer.length && outer[lo].a<=t.s) continue;
    words.add(t.s); end=Math.max(end,t.e);
  }
  if (end>=0) words.add(end);
  return st.wordEdges={outer,words:[...words].sort((a,b)=>a-b)};
}
function edgeAtom(offset,dir) {
  const pg=pageNow(PV.hashes[PV.caret.p]);
  return pg && pageWordEdges(pg).outer.find(r=>(dir>0 ? r.a : r.b)===offset);
}
function exactAtom(range) {
  if (!range) return false;
  const a=edgeAtom(range[0],1);
  return a?.b===range[1] || !!selectedFormula(docText(),range) || !!fieldSpan(docText(),range[0],range[1]);
}
// Word stops on either side of a paragraph break can be on different pages.
async function moveParagraph(dir, extend) {
  const current=currentNavigation(), origin=PV.caret, text=docText(), offset=origin.offset, boundaries=[0];
  for (const m of text.matchAll(/\n[ \t]*\n(?:[ \t]*\n)*|\\par(?![A-Za-z@])/g)) boundaries.push(m.index+m[0].length);
  let group=0;
  while (group+1<boundaries.length && boundaries[group+1]<=offset) group++;
  const limit=dir>0 ? boundaries[group+1] : offset;
  let target=null, targetGroup=-1;
  for (let p=origin.p; limit!==undefined && p>=1 && p<=PV.pages; p+=dir) {
    const pg=pageNow(PV.hashes[p]) || await getPage(PV.hashes[p]);
    if (!current()) return;
    if (!pg) continue;
    const words=pageWordEdges(pg).words;
    if (dir>0) {
      const o=words.find(value=>value>=limit);
      if (o!==undefined) { target={o,p}; break; }
    } else {
      for (let i=words.length-1;i>=0;i--) {
        const o=words[i];
        if (o>=limit) continue;
        while (group>0 && boundaries[group]>o) group--;
        if (group<targetGroup) break;
        if (!target || o<target.o) { target={o,p}; targetGroup=group; }
      }
      if (target && words[0]<boundaries[targetGroup]) break;
    }
  }
  if (target) { PV.caret.p=target.p; moveTo(target.o,extend); }
  else await moveToDocumentEdge(dir,extend);
}
async function wordTarget(offset,dir) {
  for (let p=PV.caret.p;PV.hashes[p];p+=dir) {
    const pg=pageNow(PV.hashes[p]) || await getPage(PV.hashes[p]); if (!pg) break;
    const words=pageWordEdges(pg).words;
    let lo=0, hi=words.length;
    while (lo<hi) {
      const mid=(lo+hi)>>1;
      if (dir>0 ? words[mid]<=offset : words[mid]<offset) lo=mid+1; else hi=mid;
    }
    const next=words[dir>0 ? lo : lo-1];
    if (next!==undefined) return {offset:next,p};
  }
  return {offset,p:PV.caret.p};
}
// delete [a, b) unless that would delete LaTeX markup the page doesn't show
function plainSpan(a, b) { return !/[\\{}$%&#^_~]/.test(S.view.state.sliceDoc(a, b)); }

// ---------- deleting on the page: what it shows, never half of the LaTeX ----------
// Backspace (dir -1) or Delete (+1) at offset o with the caret on the pages, as in a word processor:
// a character of what the page shows. The markup around it -- a command's braces, $, \( \) -- is
// gone over, never deleted by itself: a command stays whole, or goes whole (a symbol, \alpha; a
// citation or a reference, shown as one thing; a command whose text is gone, \emph{}, $$, x^{}).
// What shows nothing (\label{..}) is passed over, and so is what ends a command's name (the space
// in "\item a"). At a section heading (\section{..}): an empty one goes; Backspace at its title's
// start joins it to the paragraph or heading before (its command gone), Backspace just after it
// goes into its title; Delete at its title's end joins the heading after; at a paragraph's end
// the heading after joins the paragraph. \begin, \end, a table's & and \\, a footnote, a caption's
// or a title's edges and a comment's line end stay.
// -> {a, b, ins, caret}: the edit; {move}: the caret only; null: nothing.
const FIELD_CMD = /^(?:cite[a-zA-Z]*|[cC]?ref|eqref|autoref|pageref|nameref|url|href|footnotemark)$/;
const SILENT_CMD = /^(?:label|index|glossary|nocite|phantomsection|hypertarget|noindent|par|vspace|hspace|smallskip|medskip|bigskip|centering|raggedright|raggedleft|protect)$/;
const NOTE_CMD = /^(?:footnote|footnotetext|thanks)$/;   // (their text is elsewhere on the page: never into, never unwrapped)
const TABLE_ENV = /^(?:tabular[x*]?|array|longtable|align|alignat|flalign|eqnarray|gather|multline|split|aligned|gathered|[pbBvV]?matrix|smallmatrix|cases|dcases)\*?$/;
// (commands whose arguments all show, one after another: Backspace and Delete go from one into the next)
const FRAC_CMD = /^(?:[dtc]?frac|[dt]?binom|genfrac|sfrac|nicefrac|stackrel|overset|underset)$/;
// (commands whose arguments do not show -- a file, a package, a definition: never into them)
const HIDDEN_CMD = /^(?:input|include|includeonly|includegraphics|includepdf|lstinputlisting|bibliography|bibliographystyle|addbibresource|usepackage|RequirePackage|documentclass|graphicspath|newcommand|renewcommand|providecommand|newenvironment|renewenvironment|def|let|setlength|addtolength|newlength|setcounter|addtocounter|pagestyle|thispagestyle|pagenumbering|newtheorem|theoremstyle|DeclareMathOperator|color|rule|definecolor|colorlet|selectlanguage|hypersetup|geometry|captionsetup|setlist|linespread|fontsize|usetikzlibrary|tikzset|pgfplotsset|sisetup|numberwithin|counterwithin|bibitem|raisebox|resizebox|scalebox|parbox|makebox|framebox)\*?$/;
// (a delimiter command: \left( .. \right) go together, its delimiter with it -- never by itself)
const DELIM_CMD = /^(?:left|right|middle|[bB]igg?[lrm]?)$/;
const afterDelim = (text, i) => /\\(?:left|right|middle|[bB]igg?[lrm]?)\s*$/.test(text.slice(Math.max(0, i - 12), i));
// a table's & and row ends \\ in s (not \&)
const tabMarks = (s) => (s.match(/\\\\\s*|\\[\s\S]|&/g) || []).filter((t) => t === '&' || t.startsWith('\\\\'));
// is the [ at i an optional argument's (\item[..], \begin{x}[..]), its ] not deletable by itself?
function optOpen(text, i) {
  if (text[i] !== '[' || escaped(text, i)) return false;
  const pre = text.slice(Math.max(0, i - 60), i);
  return (/\\[A-Za-z@]+\*?\s*$/.test(pre) && !afterDelim(text, i)) || /\\(?:begin|end)\{[^}]*\}$/.test(pre);
}
function optClose(text, i) {
  if (text[i] !== ']') return false;
  const j = text.lastIndexOf('[', i);
  return j >= 0 && i - j < 300 && text.indexOf(']', j) === i && optOpen(text, j);
}
// does [a, b) take a \left without its \right (or the other way), or a delimiter without its command?
function lrCut(text, a, b) {
  const s = text.slice(a, b), n = (re) => (s.match(re) || []).length;
  return n(/\\left(?![A-Za-z])/g) !== n(/\\right(?![A-Za-z])/g) || afterDelim(text, a) || afterDelim(text, b);
}
// an edit that would join a command's name to a letter after it (\alpha+b -> \alphab): a space
// between them
function sepName(text, r) {
  const next = r.ins ? r.ins[0] : text[r.b];
  if (!/[A-Za-z@]/.test(next || '')) return r;
  const m = /\\[A-Za-z@]+$/.exec(text.slice(Math.max(0, r.a - 40), r.a));
  if (!m || escaped(text, r.a - m[0].length)) return r;
  return {a: r.a, b: r.b, ins: ' ' + r.ins, caret: r.caret >= r.a ? r.caret + 1 : r.caret};
}
// a selection from inside a command's argument (or a bare group, x^{..}) out of it: the group's }
// stays, and a fraction's further arguments keep their braces -- \frac{1[}{2]} -> \frac{1}{},
// \frac{1}{[2}+x] -> \frac{1}{}, \emph{wo[rd} x] -> \emph{wo}. -> {a, b, ins}, or null (not such a
// selection, or all of the command's text: the cut takes the command)
function groupCut(text, a, b) {
  const q1 = openBefore(text, a); if (q1 < 0) return null;
  const z1 = closeOf(text, q1); if (z1 < a || z1 >= b) return null;
  const c = cmdOf(text, q1);
  if (c && (BLOCK_CMD.test(c.name) || HIDDEN_CMD.test(c.name) || c.name === 'begin' || c.name === 'end')) return null;
  if (!wholeSpan(text, a, z1)) return null;
  let ins = '}', i = z1 + 1;
  while (c && FRAC_CMD.test(c.name) && text[i] === '{') {   // (the fraction's further arguments)
    const z = closeOf(text, i); if (z < 0) return null;
    if (z >= b) {   // (the selection ends in it)
      if (!wholeSpan(text, i + 1, b)) return null;
      if (!text.slice(q1 + 1, a).trim() && !text.slice(b, z).trim() && text[z + 1] !== '{') return null;   // (all of it)
      return {a, b, ins: ins + '{'};
    }
    ins += '{}'; i = z + 1;
  }
  return wholeSpan(text, i, b) ? {a, b, ins} : null;
}
// after a deletion at o: a group left empty goes with its command (\emph{}, x^{}, $$)
function tidyAt(o) {
  const d = tidyDel(docText(), {a: o, b: o, ins: '', caret: o});
  if (d.a !== o || d.b !== o) { edit(d.a, d.b, ''); PV.anchor = null; setCaret(d.caret, PV.caret.p, true); }
}
// the environment the offset o is in ('' none near)
function envAt(text, o) {
  const st = [], R = /\\(begin|end)\{([^}]*)\}/g;
  R.lastIndex = Math.max(0, o - SCAN_REACH);
  for (let m; (m = R.exec(text)) && m.index < o;) {
    if (m[1] === 'begin') st.push(m[2]);
    else { const k = st.lastIndexOf(m[2]); if (k >= 0) st.length = k; }
  }
  return st.length ? st[st.length - 1] : '';
}
// is o inside a command's name (\sect|ion)?
function inCmdName(text, o) {
  if (!/[A-Za-z@]/.test(text[o] || '') || !/[A-Za-z@]/.test(text[o - 1] || '')) return false;
  let i = o - 1; while (i > 0 && /[A-Za-z@]/.test(text[i - 1])) i--;
  return i > 0 && text[i - 1] === '\\' && !escaped(text, i - 1);
}
// does [a, b) take nothing half: its braces and $ balanced, no \begin or \end, no command's name
// cut, no table's & or \\ -- deleting it leaves the LaTeX whole
function wholeSpan(text, a, b) {
  const s = text.slice(a, b);
  let d = 0, dollars = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') { i++; continue; }
    if (c === '{') d++;
    else if (c === '}' && --d < 0) return false;
    else if (c === '$') dollars++;
    else if (c === '%') return false;
  }
  if (d || dollars % 2 || /\\(?:begin|end)\b/.test(s)) return false;
  if (inMath(text, a) !== inMath(text, b)) return false;
  if (inCmdName(text, a) || inCmdName(text, b) || (/[A-Za-z@]/.test(s[0] || '') && inCmdName(text, a + 1) && text[a - 1] === '\\')) return false;
  if (/[A-Za-z@]/.test(text[b] || '') && /^\\[A-Za-z@]*$/.test(s.slice(s.lastIndexOf('\\')))) return false;
  if (lrCut(text, a, b)) return false;
  if (tabMarks(s).length && TABLE_ENV.test(envAt(text, a))) return false;
  return true;
}
// a deletion r ({a, b, ins: '', caret}) that empties a group: its command too -- \emph{}, $$, x^{},
// x^ -- unless it is a heading, which stays, empty, as a word processor's empty heading does
function tidyDel(text, r) {
  const l = text[r.a - 1], n = text[r.b];
  if ((l === '^' || l === '_') && !escaped(text, r.a - 1) && inMath(text, r.a)) return {a: r.a - 1, b: r.b, ins: '', caret: r.a - 1};   // (x^2: the 2 gone, the ^ too)
  if (l === '$' && n === '$' && !escaped(text, r.a - 1) && inMath(text, r.a) && text[r.a - 2] !== '$' && text[r.b + 1] !== '$') return {a: r.a - 1, b: r.b + 1, ins: '', caret: r.a - 1};
  if (l === '{' && n === '}' && !escaped(text, r.a - 1)) {
    if ((text[r.a - 2] === '^' || text[r.a - 2] === '_') && !escaped(text, r.a - 2)) return {a: r.a - 2, b: r.b + 1, ins: '', caret: r.a - 2};
    // Single-symbol TeX accents (\'{e}, \"{a}, \^{o}, \`{e}, \~{n}, \={a}, \.{z})
    if (r.a >= 3 && text[r.a - 3] === '\\' && /^['"^`~=.]/.test(text[r.a - 2]) && !escaped(text, r.a - 3))
      return {a: r.a - 3, b: r.b + 1, ins: '', caret: r.a - 3};
    const c = cmdOf(text, r.a - 1);
    if (c && !BLOCK_CMD.test(c.name) && c.name !== 'begin' && c.name !== 'end' && text[r.a - 2] !== '}' && text[r.b + 1] !== '{' && text[r.a - 2] !== ']')
      return {a: c.cs, b: r.b + 1, ins: '', caret: c.cs};
  }
  return r;
}
function pageDelete(text, o, dir) {
  // (empty paragraphs -- paraGap --: Backspace in one or at the text after them, Delete in one or at
  // the text before them: one paragraph gone -- the run of line ends two per paragraph left)
  const gp = paraGap(text, o);
  if (gp && gp.n && (dir < 0 ? gp.i >= 1 : gp.i <= gp.n)) {
    const rm = gp.nls.length - 2 * gp.n, L = gp.nls.filter((j) => dir < 0 ? j < o : j >= o), k = Math.min(rm, L.length);
    if (k) {
      const a = dir < 0 ? L[L.length - k] : L[0], b = (dir < 0 ? L[L.length - 1] : L[k - 1]) + 1;
      return {a, b, ins: '', caret: dir < 0 ? o - (b - a) : Math.min(o, a)};
    }
  }
  if (inCmdName(text, o)) return null;
  // (a section heading: \section{..}, \chapter{..} -- not a caption, a title, a footnote)
  const heading = (q) => {
    const c = q >= 0 ? cmdOf(text, q) : null, z = c ? closeOf(text, q) : -1;
    return c && z >= 0 && SECT_CMD.test(c.name) ? {cs: c.cs, q, z, name: c.name} : null;
  };
  const empty = (h) => !text.slice(h.q + 1, h.z).trim();
  const removeHead = (h) => {   // (with its line, when the line is its own)
    let a = h.cs, b = h.z + 1;
    const ls = text.lastIndexOf('\n', a - 1) + 1, le0 = text.indexOf('\n', b), le = le0 < 0 ? text.length : le0;
    if (!text.slice(ls, a).trim() && !text.slice(b, le).trim()) { a = ls; b = le0 < 0 ? text.length : le + 1; }
    return {a, b, ins: '', caret: a};
  };
  const contentEnd = (i) => { while (i > 0 && /\s/.test(text[i - 1])) i--; return i; };
  const headBefore = (i) => {   // (over what shows nothing between: \section{..}\label{..})
    for (let n = 0; n < 4; n++) {
      const j = contentEnd(i);
      if (j < 1 || text[j - 1] !== '}' || escaped(text, j - 1)) return null;
      const q = openOf(text, j - 1), c = q >= 0 ? cmdOf(text, q) : null;
      if (c && SILENT_CMD.test(c.name)) { i = c.cs; continue; }
      const h = heading(q);
      return h && h.z === j - 1 ? h : null;
    }
    return null;
  };
  const headAfter = (i) => {
    while (i < text.length && /\s/.test(text[i])) i++;
    const m = /^\\([A-Za-z]+)\*?(?:\[[^\]\n]*\])?\{/.exec(text.slice(i, i + 300));
    if (!m || !SECT_CMD.test(m[1])) return null;
    const q = i + m[0].length - 1, z = closeOf(text, q);
    return z >= 0 ? {cs: i, q, z, name: m[1]} : null;
  };
  // (a paragraph's line ends at j: text in the document's body -- not a line of commands, a
  // comment, the preamble, a formula)
  const paraLine = (j) => {
    if (j < 1) return false;
    const line = text.slice(text.lastIndexOf('\n', j - 1) + 1, j), t = line.trim();
    if (!t || /(^|[^\\])%/.test(line) || inMath(text, j)) return false;
    const bd = text.indexOf('\\begin{document}');
    if (bd >= 0 && bd > j) return false;
    if (/^(?:\\[A-Za-z@]+\*?(?:\[[^\]]*\])?(?:\{[^{}]*\})*\s*)+$/.test(t)) return false;   // (\usepackage{..}, \appendix, \includegraphics{..})
    if (/\\[A-Za-z@]+$/.test(t)) return false;   // (it ends in a command's name: \centering)
    if (/^\\(?:item|\[|\])/.test(t) || /\\\]$/.test(t) || envAt(text, j) && !/^(?:document|abstract|quote|quotation|center|flushleft|flushright|minipage)$/.test(envAt(text, j))) return false;
    return true;
  };
  // (the heading's title joined to the paragraph at pe: its command gone; what followed it stays a
  // paragraph of its own)
  const joinPara = (pe, h) => {
    const after = h.z + 1, brk = text[after] === '\n' && text[after + 1] !== '\n' && text.slice(after).trim() ? '\n' : '';
    return {a: pe, b: after, ins: text.slice(h.q + 1, h.z) + brk, caret: pe};
  };
  const one = (a, b) => tidyDel(text, {a, b, ins: '', caret: a});
  // (whitespace at a that ends a command's name -- "\item a", "\LaTeX for" --: not deleted, the
  // name would take what follows)
  const endsName = (a) => /\\[A-Za-z@]+$/.test(text.slice(Math.max(0, a - 40), a)) && !escaped(text, text.slice(0, a).search(/\\[A-Za-z@]+$/));
  const table = (i) => TABLE_ENV.test(envAt(text, i));
  if (dir < 0) {
    // at a heading's title's start
    const g = groupAround(text, o), h = g && g.q + 1 === o ? heading(g.q) : null;
    if (h) {
      if (empty(h)) return removeHead(h);
      const hb = headBefore(h.cs);
      if (hb && empty(hb)) return removeHead(hb);
      if (hb) {   // (into the heading before: one title; a \label between them after it)
        const between = text.slice(hb.z + 1, h.cs).trim();
        return {a: hb.z, b: h.z + 1, ins: text.slice(h.q + 1, h.z) + '}' + between, caret: hb.z};
      }
      const pe = contentEnd(h.cs);
      return paraLine(pe) ? joinPara(pe, h) : null;
    }
    // just after a heading: into its title (an empty one goes)
    const hb = headBefore(o);
    if (hb) return empty(hb) ? removeHead(hb) : {move: hb.z};
    let q = o;
    for (let n = 0; n < 60 && q > 0; n++) {
      const c = text[q - 1];
      if (c === '}' && !escaped(text, q - 1)) {
        const gq = openOf(text, q - 1), c2 = gq >= 0 ? cmdOf(text, gq) : null;
        if (!c2) { q--; continue; }   // (a bare group, x^{2}'s: into it)
        if (SECT_CMD.test(c2.name)) { const h2 = heading(gq); return h2 && empty(h2) ? removeHead(h2) : {move: q - 1}; }
        if (NOTE_CMD.test(c2.name) || HIDDEN_CMD.test(c2.name) || c2.name === 'begin' || c2.name === 'end') return null;
        if (SILENT_CMD.test(c2.name)) { q = c2.cs; continue; }
        if (FIELD_CMD.test(c2.name) || !text.slice(gq + 1, q - 1).trim()) return one(c2.cs, q);
        q--; continue;   // (into \emph{..}, a caption)
      }
      if (c === '{' && !escaped(text, q - 1)) {
        const c2 = cmdOf(text, q - 1);
        if (c2 && SECT_CMD.test(c2.name)) return q === o ? null : pageDelete(text, q, -1);   // (out of a group at a title's start)
        if (c2 && (BLOCK_CMD.test(c2.name) || c2.name === 'begin' || c2.name === 'end')) return null;
        if (text[q - 2] === '}' && !escaped(text, q - 2) && c2 && FRAC_CMD.test(c2.name)) return {move: q - 2};   // (a fraction's denominator's start: into the numerator)
        if (!c2 && (text[q - 2] === '^' || text[q - 2] === '_') && !escaped(text, q - 2)) { q -= 2; continue; }   // (out of x^{..}: before its ^)
        q = c2 ? c2.cs : q - 1; continue;   // (out of \emph{..}: before it)
      }
      if (c === '$' && !escaped(text, q - 1)) { q--; continue; }
      if (/[()[\]]/.test(c) && text[q - 2] === '\\' && !escaped(text, q - 2)) { q -= 2; continue; }   // (\( \) \[ \])
      if (/[A-Za-z@]/.test(c)) {   // (a command's name: the command, as one)
        let i = q - 1; while (i > 0 && /[A-Za-z@]/.test(text[i - 1])) i--;
        if (i > 0 && text[i - 1] === '\\' && !escaped(text, i - 1)) {
          const name = text.slice(i, q);
          if (SILENT_CMD.test(name)) { q = i - 1; continue; }
          if (name === 'begin' || name === 'end' || name === 'item' || BLOCK_CMD.test(name) || DELIM_CMD.test(name)) return null;
          return one(i - 1, q);
        }
      }
      if (/\s/.test(c) && inMath(text, q - 1) && inMath(text, q)) { q--; continue; }   // (a formula's spaces show nothing)
      if (/\s/.test(c) && endsName(q - 1)) return null;
      if (c === '[' && optOpen(text, q - 1)) return null;   // (\item[|Label])
      if (c === ']' && optClose(text, q - 1)) return {move: q - 1};
      if (c === '\n') { const ls = text.lastIndexOf('\n', q - 2) + 1; if (/(^|[^\\])%/.test(text.slice(ls, q - 1))) return null; }
      if (c === '&' && !escaped(text, q - 1) && table(q)) return null;
      let a = q - 1;
      if (a > 0 && text[a - 1] === '\\' && !escaped(text, a - 1)) {   // (\%, \&, \\: as one)
        if (c === '\\' && table(q)) return null;   // (a table's row end)
        a--;
      } else if (/[\uDC00-\uDFFF]/.test(c) && a > 0) a--;
      if (afterDelim(text, a)) return null;   // (\right)'s delimiter)
      return one(a, q);
    }
    return null;
  }
  // Delete: at a heading's title's end
  const g = groupAround(text, o), h = g && g.z === o ? heading(g.q) : null;
  if (h) {
    if (empty(h)) return removeHead(h);
    const ha = headAfter(h.z + 1);
    if (ha && empty(ha)) return removeHead(ha);
    return ha ? {a: h.z, b: ha.q + 1, ins: '', caret: h.z} : null;
  }
  // at a paragraph's end before a heading: the heading's title joins it
  const ha = headAfter(o);
  if (ha) return empty(ha) ? removeHead(ha) : paraLine(contentEnd(o)) && contentEnd(o) === o ? joinPara(o, ha) : null;
  let q = o;
  for (let n = 0; n < 60 && q < text.length; n++) {
    const c = text[q];
    if (c === '\\' && !escaped(text, q)) {
      const m = /^\\([A-Za-z@]+)\*?/.exec(text.slice(q, q + 60));
      if (!m) {
        if (/[()[\]]/.test(text[q + 1] || '')) { q += 2; continue; }
        if (text[q + 1] === '\\' && table(q)) return null;   // (a table's row end)
        if (afterDelim(text, q)) return null;   // (\left\{)
        return one(q, q + 2);   // (\%, \&, \\: as one)
      }
      const name = m[1];
      if (name === 'begin' || name === 'end' || name === 'item' || NOTE_CMD.test(name) || HIDDEN_CMD.test(name) || DELIM_CMD.test(name)) return null;
      if (SECT_CMD.test(name)) { const h2 = headAfter(q); return h2 && empty(h2) ? removeHead(h2) : h2 ? {move: h2.q + 1} : null; }
      let e = q + m[0].length;
      const args = [];
      for (;;) {
        if (text[e] === '[') { const z = text.indexOf(']', e); if (z < 0 || z - e > 300) break; e = z + 1; continue; }
        if (text[e] !== '{') break;
        const z = closeOf(text, e); if (z < 0) break;
        args.push([e, z]); e = z + 1;
      }
      if (SILENT_CMD.test(name)) { q = e; continue; }
      if (BLOCK_CMD.test(name)) return args.length ? {move: args[0][0] + 1} : null;   // (a caption: into its text)
      if (FIELD_CMD.test(name) || args.every(([u, v]) => !text.slice(u + 1, v).trim())) return one(q, e);
      q = (FRAC_CMD.test(name) ? args[0] : args[args.length - 1])[0] + 1; continue;   // (into \emph{..}; into \textcolor{red}{..}'s text)
    }
    if (c === '{' && !escaped(text, q)) { q++; continue; }
    if (c === '}' && !escaped(text, q)) {
      const gq = openOf(text, q), c2 = gq >= 0 ? cmdOf(text, gq) : null;
      if (c2 && SECT_CMD.test(c2.name)) return q === o ? null : pageDelete(text, q, 1);   // (out of a group at a title's end)
      if (c2 && (BLOCK_CMD.test(c2.name) || c2.name === 'begin' || c2.name === 'end')) return null;
      if (text[q + 1] === '{' && c2 && FRAC_CMD.test(c2.name)) return {move: q + 2};   // (a numerator's end: into the denominator)
      while (c2 && text[q + 1] === '{') { const z = closeOf(text, q + 1); if (z < 0) break; q = z; }   // (a command's further arguments: over them)
      q++; continue;
    }
    if (c === '$' && !escaped(text, q)) { q++; continue; }
    if ((c === '^' || c === '_') && !escaped(text, q) && inMath(text, q)) { q++; continue; }   // (into x^2's script: the ^ goes with it)
    if (c === '%' && !escaped(text, q)) return null;
    if (c === '&' && table(q)) return null;
    if (/\s/.test(c) && inMath(text, q) && inMath(text, q + 1)) { q++; continue; }
    if (c === '[' && optOpen(text, q)) { q++; continue; }   // (into \item[..]'s label)
    if (c === ']' && optClose(text, q)) return null;
    if (/\s/.test(c) && endsName(q)) return null;
    if (c === '\n') { const ls = text.lastIndexOf('\n', q - 1) + 1; if (/(^|[^\\])%/.test(text.slice(ls, q))) return null; }
    if (afterDelim(text, q)) return null;
    return one(q, q + (/[\uD800-\uDBFF]/.test(c) ? 2 : 1));
  }
  return null;
}
// a Backspace or Delete on the pages: pageDelete's edit, the caret where it says
function pageDeleteKey(dir) {
  const text = docText();
  const atom=edgeAtom(PV.caret.offset,dir);
  const whole=encodedLetter(text,PV.caret.offset,dir) || atom || adjacentDiscretionaryLetter(text,PV.caret.offset,dir);
  let r = whole ? {a:whole.a,b:whole.b,ins:'',caret:whole.a} : pageDelete(text, PV.caret.offset, dir);
  if (!r) return;
  if (r.move !== undefined) { moveTo(r.move, false); return; }
  r = sepName(text, r);
  edit(r.a, r.b, r.ins);
  if (r.caret !== r.a + r.ins.length) { PV.anchor = null; setCaret(r.caret, PV.caret.p, true); }
}
// the selection deleted on the pages (and typed over: ins): a selection that takes nothing half --
// balanced braces and $, no \begin or \end -- goes as it is (typing over a whole title keeps the
// heading, over a formula's whole text keeps the formula); else as a cut deletes it, a command's
// braces kept around what is left of it, the whole command when all of its text went; in a table,
// its & and \\ stay
function deleteSel(ins = '') {
  const r = selRange(); if (!r) return;
  const text = docText();
  const s = text.slice(r[0], r[1]);
  const put = (d) => {   // (the edit; the caret after what was typed)
    d = sepName(text, d);
    edit(d.a, d.b, d.ins);
    if (d.caret !== d.a + d.ins.length) { PV.anchor = null; setCaret(d.caret, PV.caret.p, true); }
  };
  const fragment=discretionarySelection(text,r[0],r[1]);
  if (fragment) {
    const kept=fragment.keep.map(([a,b])=>text.slice(a,b)).join('');
    put({a:fragment.a,b:fragment.b,ins:ins+kept,caret:fragment.a+ins.length}); return;
  }
  if (exactAtom(r)) { put({a:r[0], b:r[1], ins, caret:r[0]+ins.length}); return; }
  // (an optional argument's [ or ] in it, the other one not: that one stays -- \item[La[bel te]xt -> \item[La]xt)
  const z0 = text.indexOf(']', r[0]);
  const pre = optOpen(text, r[0]) && z0 >= r[1] ? '[' : '';
  const post = z0 >= r[0] && z0 < r[1] && text.lastIndexOf('[', z0) < r[0] && optClose(text, z0) ? ']' : '';
  // (one opened in it, with its command, closed after it: that ] goes too -- no stray ] on the page)
  let stray = -1;
  for (let j = text.indexOf('[', r[0] + 1); j >= 0 && j < r[1]; j = text.indexOf('[', j + 1)) {
    const z = text.indexOf(']', j);
    if (z >= r[1] && optOpen(text, j)) { stray = z; break; }
  }
  if (lrCut(text, r[0], r[1])) return;   // (half of \left( .. \right): nothing)
  if (wholeSpan(text, r[0], r[1])) {
    let d = ins || pre || post ? {a: r[0], b: r[1], ins: pre + ins + post, caret: r[0] + pre.length + ins.length} : tidyDel(text, {a: r[0], b: r[1], ins: '', caret: r[0]});
    if (stray >= d.b && !/[{}$\\]/.test(text.slice(d.b, stray))) d = {a: d.a, b: stray + 1, ins: d.ins + text.slice(d.b, stray), caret: d.caret};
    put(d);
    return;
  }
  // (in a table: its & and \\ stay)
  const tm = tabMarks(s);
  const balanced = () => { let d = 0, m = 0; for (let i = 0; i < s.length; i++) { const c = s[i]; if (c === '\\') { i++; continue; } if (c === '{') d++; else if (c === '}' && --d < 0) return false; else if (c === '$') m++; } return !d && !(m % 2); };
  if (tm.length && TABLE_ENV.test(envAt(text, r[0])) && !/\\(?:begin|end)\b/.test(s) && balanced()) {
    put({a: r[0], b: r[1], ins: ins + tm.join(' '), caret: r[0] + ins.length});
    return;
  }
  if (tm.length && TABLE_ENV.test(envAt(text, r[0]))) return;   // (a row's & or \\ with half a group: nothing)
  const gc = groupCut(text, r[0], r[1]);
  if (gc) {
    put({a: gc.a, b: gc.b, ins: ins + gc.ins, caret: gc.a + ins.length});
    if (!ins) tidyAt(gc.a);
    return;
  }
  cutCopied(latexCopy(text, r[0], r[1]));
  if (ins) { const o = PV.caret.offset, d = sepName(docText(), {a: o, b: o, ins, caret: o + ins.length}); edit(d.a, d.b, d.ins); }
}

// ---------- Enter on the pages: what a word processor makes of it ----------
// Enter at offset o with the caret on the pages: in a paragraph a new paragraph (what is after the
// caret with it; in \emph{..} the emphasis on both sides); in a list item a new item (in an empty last
// one: out of the list, a paragraph after it -- an empty only one: no list); in a section's title at
// its end a new paragraph after the heading, at its start one before it, in its middle the heading in
// two; in a slide's or a block's title a paragraph after it; just after a displayed formula, a list
// or an environment a new paragraph after it; in an aligned display (align, gather) a new row; in a
// title, an author, an address a new line (\\). Shift+Enter: a line break (\\). A new paragraph is a
// line of its own in the source, empty -- the caret shows on a line of its own on the page
// (virtualAt) until something is typed. -> {a, b, ins, caret}, or null (in a formula: its box; a
// table, a caption, the preamble: nothing)
const ROWS_ENV = /^(?:align|alignat|flalign|gather|multline|eqnarray)\*?$/;
const LINE_CMD = /^(?:title|subtitle|author|date|address|signature|institute|location|telephone|name)$/;
const WRAP_CMD = /^(?:emph|textbf|textit|textsl|textsc|texttt|textsf|textrm|textup|textmd|textnormal|underline|uline|textcolor|colorbox|hl)$/;
const VERB_ENV = /^(?:verbatim|lstlisting|minted|Verbatim|alltt)\*?$/;
const HEAD_CMD = /^(?:frametitle|framesubtitle|opening)$/;   // (a title of its own, not a section's: a paragraph after it)
const TITLE_ENV = /^(?:frame|block|alertblock|exampleblock|letter)$/;   // (\begin{frame}{Title}: its {..} shown as a title)
// (a source line after which the next line's text starts a paragraph: a heading, \begin{..}, \maketitle
// -- the whole line the command, its arguments and labels --; not a run-in \paragraph, not \end{..}:
// the text after a display or a list goes on with its paragraph)
const BLOCK_LINE = /^\\(?:part|chapter|(?:sub)*section|frametitle|framesubtitle|opening|maketitle|tableofcontents|begin|label|par|medskip|bigskip|smallskip|newpage|clearpage)\*?(?![A-Za-z@])(?:\[[^\]\n]*\]|\{[^{}\n]*\})*(?:\\label\{[^}\n]*\})*\s*(?:%.*)?$/;
// (a line's start up to o that is markup only: \emph{|word, \section{|Title, {|x)
const PARA_PREFIX = /^[ \t]*(?:\\[A-Za-z@]+\*?(?:\[[^\]\n]*\])?\{|\{)+$/;
// the list (itemize, ...) offset o is directly in: {name, bs: its \begin, es: its \end, ee: after it,
// items: its \item's offsets}, or null
function listAt(text, o) {
  const st = [], R = /\\(begin|end)\{([^}]*)\}/g;
  R.lastIndex = Math.max(0, o - SCAN_REACH);
  for (let m; (m = R.exec(text)) && m.index < o;) {
    if (m[1] === 'begin') st.push({name: m[2], i: m.index, s: m.index + m[0].length});
    else { const k = st.map((x) => x.name).lastIndexOf(m[2]); if (k >= 0) st.length = k; }
  }
  const top = st[st.length - 1];
  if (!top || !LIST_ENV.test(top.name)) return null;
  const items = [], R2 = /\\(begin|end)\{([^}]*)\}|\\item(?![A-Za-z@])/g;
  let d = 0;
  R2.lastIndex = top.s;
  for (let m; (m = R2.exec(text));) {
    if (escaped(text, m.index)) continue;
    if (m[1] === 'begin') d++;
    else if (m[1] === 'end') { if (!d) return {name: top.name, bs: top.i, es: m.index, ee: m.index + m[0].length, items}; d--; }
    else if (!d) items.push(m.index);
  }
  return null;
}
// the groups around o, innermost first: [{q, z, c}] (c: cmdOf, null for a bare group)
function groupsAround(text, o) {
  const out = [];
  for (let i = o, n = 0; n < 12; n++) {
    const q = openBefore(text, i); if (q < 0) break;
    const z = closeOf(text, q); if (z < 0 || z < o) break;
    out.push({q, z, c: cmdOf(text, q)});
    i = q;
  }
  return out;
}
function pageEnter(text, o, shift) {
  if (inCmdName(text, o)) return null;
  const bd = text.indexOf('\\begin{document}');
  if (bd < 0 || o <= bd + 16) return null;   // (the preamble)
  const env = envAt(text, o);
  if (VERB_ENV.test(env)) return {a: o, b: o, ins: '\n', caret: o + 1};
  // (a new paragraph after offset E -- a heading's end, a display's, a list's --: a line of its own,
  // empty, and what followed E a paragraph of its own after it)
  // (blank: after a heading, a title -- where a paragraph starts anyway --: a blank line before it too,
  // as an empty paragraph is made -- paraGap shows it, a line opened on the page)
  const paraAfter = (E, blank) => {
    for (let m; (m = /^[ \t]*\\label\{[^}\n]*\}/.exec(text.slice(E)));) E += m[0].length;
    let e = E; while (text[e] === ' ' || text[e] === '\t') e++;
    if (blank) { while (/[ \t\n]/.test(text[e] || '')) e++; return {a: E, b: e, ins: '\n\n\n\n', caret: E + 2}; }
    return {a: E, b: e, ins: '\n\n' + (e >= text.length || text[e] === '\n' ? '' : '\n'), caret: E + 1};
  };
  // (the innermost environment's text starts at envS: a group opened before it is not split here)
  let envS = 0;
  {
    const st = [], R = /\\(begin|end)\{([^}]*)\}/g;
    R.lastIndex = Math.max(0, o - SCAN_REACH);
    for (let m; (m = R.exec(text)) && m.index < o;) {
      if (m[1] === 'begin') st.push(m.index + m[0].length);
      else st.pop();
    }
    if (st.length) envS = st[st.length - 1];
  }
  if (inMath(text, o)) {
    // (at a display's end -- nothing but spaces or its closing comma after the caret --: a paragraph after it)
    const de = /^[\s.,;]*(\\end\{([^}]*)\}|\\\])/.exec(text.slice(o, o + 200));
    if (de && !shift && !ROWS_ENV.test(env) && (!de[2] || MATH_ENVS.test(de[2])) && !/^math$/.test(de[2] || '')) return paraAfter(o + de[0].length);
    // (in align, gather: a new row -- not inside a group or \left( .. \right): its box then)
    if (ROWS_ENV.test(env) && !groupsAround(text, o).some((g) => g.q >= envS) && !lrCut(text, envS, o)) return {a: o, b: o, ins: ' \\\\\n', caret: o + 4};
    return null;
  }
  // just after a display, a list, an environment: a paragraph after it
  const em = /\\end\{([^}]*)\}[ \t]*$|\\\][ \t]*$/.exec(text.slice(Math.max(0, o - 60), o));
  if (em) {
    if (em[1] && /^(?:document|frame|letter|columns?|column)$/.test(em[1])) return null;
    return shift ? null : paraAfter(o - (em[0].length - em[0].trimEnd().length));
  }
  // in a group: a heading's title, a title's, an emphasis (groups opened in this environment)
  const gs = groupsAround(text, o).filter((g) => g.q >= envS);
  const wraps = [];
  let note = false;
  for (const g of gs) {
    const c = g.c;
    if (!c && !inMath(text, g.q)) { wraps.push(g); continue; }   // ({\bf ..})
    if (c && WRAP_CMD.test(c.name)) { wraps.push(g); continue; }
    let kind = null;
    if (c && (SECT_CMD.test(c.name) || HEAD_CMD.test(c.name))) kind = 'head';
    else if (c && c.name === 'begin') {
      const m = /^\\begin\{([^}]*)\}/.exec(text.slice(c.cs));
      if (m && c.cs + m[0].length <= g.q && TITLE_ENV.test(m[1])) kind = m[1] === 'letter' ? 'line' : 'title';
    } else if (c && LINE_CMD.test(c.name)) kind = 'line';
    else if (c && NOTE_CMD.test(c.name)) { if (c.name === 'thanks') return null; note = true; break; }   // (a footnote: paragraphs in it, as in the text; not a \thanks: a class sets its text as one)
    if (!kind) return null;   // (a caption, a box, a table's cell: no new paragraph in it)
    // (not after a line break with nothing typed after it: TeX sets a second one there as nothing)
    if (kind === 'line' || shift) return text.slice(g.q + 1, o).trim() && !/\\\\\s*$/.test(text.slice(g.q + 1, o)) ? {a: o, b: o, ins: '\\\\ ', caret: o + 3} : null;
    const before = text.slice(g.q + 1, o).trim(), after = text.slice(o, g.z).trim();
    if (!after) {   // (at its end: a paragraph after it, and after its further arguments -- \begin{frame}{T}{S})
      let E = g.z + 1;
      while (text[E] === '{') { const z2 = closeOf(text, E); if (z2 < 0) break; E = z2 + 1; }
      return paraAfter(E, true);
    }
    if (!before) {   // (at its start: an empty paragraph before it -- not before a slide, a block: outside it)
      if (kind === 'title') return null;
      const ls = text.lastIndexOf('\n', c.cs - 1) + 1;
      return text.slice(ls, c.cs).trim() ? null : {a: ls, b: ls, ins: '\n\n', caret: o + 2};   // (the caret with the title, as a word processor keeps it)
    }
    if (SECT_CMD.test(c.name) && !wraps.length) {   // (in its middle: two headings)
      const head = text.slice(c.cs, g.q + 1).replace(/\[[^\]]*\]/, '');
      let a = o, b = o; while (a > g.q + 1 && /[ \t]/.test(text[a - 1])) a--; while (b < g.z && /[ \t]/.test(text[b])) b++;
      return {a, b, ins: '}\n\n' + head, caret: a + 3 + head.length};
    }
    return null;
  }
  // (an emphasis split in two: closed before the break, opened again after it -- a bare group with
  // the declarations it starts with, {\color{red} ..}, {\large\bfseries ..})
  let close = '', open = '';
  for (const g of wraps) {
    close += '}';
    let o2 = '';
    if (g.c) o2 = text.slice(g.c.cs, g.q + 1);
    else {
      const d = (/^(?:\s*\\[A-Za-z@]+\*?(?:\[[^\]\n]*\]|\{[^{}\n]*\})*)*/.exec(text.slice(g.q + 1)) || [''])[0].replace(/\s+/g, ' ').trim();
      o2 = '{' + d + (/\\[A-Za-z@]+\*?$/.test(d) ? ' ' : '');
    }
    open = o2 + open;
  }
  if (TABLE_ENV.test(env) && !note) return null;   // (a table's cell: nothing -- Shift+Enter neither, it would end the row)
  // (at a line's end before its line break -- lines kept apart with \\ --: a line break more, an empty line between)
  if (!shift && /^[ \t]*\\\\(?![A-Za-z@])/.test(text.slice(o, o + 40)) && text.slice(text.lastIndexOf('\n', o - 1) + 1, o).trim())
    return {a: o, b: o, ins: '\\\\ ', caret: o + 3};
  let a = o, b = o; while (a > 0 && /[ \t]/.test(text[a - 1])) a--; while (b < text.length && /[ \t]/.test(text[b])) b++;
  if (shift) {   // (a line break: not where no line has begun -- a paragraph's start, an item's, after a heading)
    const pre = text.slice(Math.max(0, o - 600), o).trimEnd();
    if (!pre || /\n[ \t]*\n[ \t]*$/.test(text.slice(Math.max(0, o - 600), o)) || blankLine(text, o) ||/(?:\n[ \t]*\n|\\item(?:\[[^\]\n]*\])?|\\begin\{[^}]*\}(?:\[[^\]\n]*\])?(?:\{[^{}\n]*\})*|\\end\{[^}]*\}|\\maketitle|\\\\|\\par|\\(?:part|chapter|(?:sub)*section|(?:sub)?paragraph|frametitle|framesubtitle|opening)\*?(?:\[[^\]\n]*\])?\{[^{}\n]*\}(?:\\label\{[^}\n]*\})*)$/.test(pre)) return null;
    return {a: o, b: o, ins: '\\\\\n', caret: o + 3};
  }
  // in a list: a new item (not in a footnote of an item: a paragraph there)
  const L = LIST_ENV.test(env) && !note ? listAt(text, o) : null;
  if (L) {
    // (at an item's bullet -- before its \item --: an empty item on a line of its own before it, the
    // caret with the item's text, as at that text's start)
    const lsI = text.lastIndexOf('\n', o - 1) + 1, mi = /^\\item(?![A-Za-z@])(?:\[[^\]\n]*\])?[ \t]*/.exec(text.slice(o));
    if (mi && !text.slice(lsI, o).trim() && !wraps.length) {
      const ins = text.slice(lsI, o) + '\\item\n';
      return {a: lsI, b: lsI, ins, caret: o + ins.length + mi[0].length};
    }
    let j = -1; for (let i = 0; i < L.items.length; i++) if (L.items[i] < o) j = i;
    if (j < 0) return null;
    const it = L.items[j], cs = it + /^\\item(?:\[[^\]]*\])?[ \t]*/.exec(text.slice(it))[0].length;
    if (o < cs - (/[ \t]$/.test(text.slice(it, cs)) ? 1 : 0)) return null;   // (in a description's label)
    const end = j + 1 < L.items.length ? L.items[j + 1] : L.es, ls = text.lastIndexOf('\n', it - 1) + 1;
    const indent = /^[ \t]*/.exec(text.slice(ls))[0];
    if (!text.slice(cs, end).trim() && j === L.items.length - 1 && !wraps.length) {   // (an empty last item: out of the list)
      const lb = text.lastIndexOf('\n', L.bs - 1) + 1;
      if (L.items.length === 1) {   // (the only one: no list, an empty paragraph where it was -- what is before it on its line stays)
        let e = L.ee; while (text[e] === ' ' || text[e] === '\t') e++;
        const a1 = text.slice(lb, L.bs).trim() ? L.bs : lb;
        return {a: a1, b: e, ins: '', caret: a1};
      }
      const a0 = text.slice(ls, it).trim() ? it : ls, lsEnd = text.lastIndexOf('\n', L.es - 1) + 1;
      const kept = text.slice(Math.max(lsEnd, a0), L.ee), P = paraAfter(L.ee);
      return {a: a0, b: P.b, ins: kept + P.ins, caret: a0 + kept.length + 1};
    }
    const ins = close + '\n' + indent + '\\item ' + open;
    return {a, b, ins, caret: a + ins.length};
  }
  // a paragraph: a new one after the caret (at a line's end or start in the source: that line end
  // the break's -- "abc|¶def" -> "abc¶¶|def" --, unless an empty paragraph is wanted: after the
  // paragraph's last line; at a paragraph's start -- after a heading, a blank line, \begin{..} -- or in
  // an empty one: an empty paragraph before the caret, the caret with the text -- paraGap shows it)
  const ls0 = text.lastIndexOf('\n', o - 1) + 1, pl0 = ls0 > 0 ? text.lastIndexOf('\n', ls0 - 2) + 1 : 0;
  const prev = ls0 > 0 ? text.slice(pl0, ls0 - 1).trim() : '', pre0 = text.slice(ls0, o);
  if ((!pre0.trim() || PARA_PREFIX.test(pre0)) && (blankLine(text, o) || !prev || BLOCK_LINE.test(prev))) {
    // (an empty paragraph is a blank line between blank lines: the run of line ends made even, two more)
    const at = pre0.trim() ? ls0 : a, bb = pre0.trim() ? ls0 : b;
    let s = at, e = bb;
    while (s > 0 && /[ \t\n]/.test(text[s - 1])) s--;
    while (e < text.length && /[ \t\n]/.test(text[e])) e++;
    const nl = (text.slice(s, at).match(/\n/g) || []).length + (text.slice(bb, e).match(/\n/g) || []).length;
    // (a caret already on a line of its own -- lineGap's, three line ends --: one more line, an empty
    // paragraph and the caret's -- six --, not four: they show as one line, as before the Enter)
    const add = (nl === 3 && blankLine(text, o) ? 6 : Math.max(4, nl % 2 ? nl + 1 : nl + 2)) - nl, ins = '\n'.repeat(add);
    return {a: at, b: bb, ins, caret: pre0.trim() ? o + add : at + add};
  }
  if (text[a - 1] === '\n' && text[a - 2] !== '\n' && a - 1 > envS) a--;
  else if (text[b] === '\n' && text[b + 1] !== '\n' && /^[ \t]*[^\s\\%]/.test(text.slice(b + 1, b + 40))) b++;
  const ins = close + '\n\n' + open;
  return {a, b, ins, caret: a + ins.length};
}
// Enter on the pages (pageEnter's edit), the caret where it says
function pageEnterKey(shift) {
  if (selRange()) deleteSel();   // (a selection: gone first, as typing over it)
  const text = docText(), r = pageEnter(text, PV.caret.offset, shift);
  if (!r) return false;
  edit(r.a, r.b, r.ins);
  if (r.caret !== r.a + r.ins.length) { PV.anchor = null; setCaret(r.caret, PV.caret.p, true); }
  return true;
}

// ---------- a paragraph's style from the menu: a heading, or text again ----------
// What the menu's Section / Subsection / Subsubsection / Normal text would change at the caret (or
// the selection): {kind: 'head', ...} in a heading (its level changed, or it unwrapped into a
// paragraph); {kind: 'para', a, b} a paragraph's text (or the part selected) to become a heading;
// {kind: 'slide', ...} in a slide's text (beamer): a slide title; null: nothing (a list, a formula,
// a table, the preamble)
function styleTarget(text, o, r) {
  const bd = text.indexOf('\\begin{document}');
  if (bd < 0 || o <= bd + 16 || inMath(text, o)) return null;
  const g = groupAround(text, o), h = g && SECT_CMD.test(g.name) && closeOf(text, g.q) >= o ? g : null;
  if (h) return {kind: 'head', cs: h.cs, q: h.q, z: h.z, name: h.name};
  if (g) return null;   // (in a command's text: an emphasis, a caption)
  const env = envAt(text, o);
  if (env && !/^(?:document|frame)$/.test(env)) return null;
  // the paragraph: its lines of text around o (a line of a command, a blank line ends it)
  const textLine = (ls, le) => { const t = text.slice(ls, le).trim(); return t && !/^\\(?:begin|end|item|part|chapter|(?:sub)*section|(?:sub)?paragraph|frametitle|label|maketitle|\[|\])/.test(t) && !inMath(text, ls); };
  let ls = text.lastIndexOf('\n', o - 1) + 1, le = text.indexOf('\n', o); if (le < 0) le = text.length;
  if (!textLine(ls, le)) return null;
  for (;;) { const p = text.lastIndexOf('\n', ls - 2) + 1; if (ls === 0 || !textLine(p, ls - 1)) break; ls = p; }
  for (;;) { if (le >= text.length) break; let n = text.indexOf('\n', le + 1); if (n < 0) n = text.length; if (!textLine(le + 1, n)) break; le = n; }
  let a = ls, b = le;
  if (r) { if (r[0] < ls || r[1] > le) return null; a = r[0]; b = r[1]; }
  while (a < b && /\s/.test(text[a])) a++;
  while (b > a && /\s/.test(text[b - 1])) b--;
  if (a >= b || !wholeSpan(text, a, b) || groupAround(text, a) || groupAround(text, b)) return null;
  return {kind: env === 'frame' && /\\documentclass(?:\[[^\]]*\])?\{beamer\}/.test(text) ? 'slide' : 'para', a, b};
}
const HEAD_LEVEL = ['', 'section', 'subsection', 'subsubsection'];
// the style of level (1-3 a heading, 0 text) given to styleTarget's t: the edit, {a, b, ins, caret}
function styleEdit(text, t, level) {
  if (t.kind === 'head') {
    const title = text.slice(t.q + 1, t.z);
    if (level) { const head = '\\' + HEAD_LEVEL[level] + text.slice(t.cs + 1 + t.name.length, t.q + 1); return {a: t.cs, b: t.q + 1, ins: head, caret: t.cs + head.length + title.length}; }
    // (text again: a paragraph of its own -- a blank line before and after it; its labels kept)
    let e = t.z + 1;
    for (let m; (m = /^[ \t]*\\label\{[^}\n]*\}/.exec(text.slice(e)));) e += m[0].length;
    const labels = text.slice(t.z + 1, e).trim(), ls = text.lastIndexOf('\n', t.cs - 1) + 1;
    let b = e; while (text[b] === ' ' || text[b] === '\t') b++;
    const sameBefore = !!text.slice(ls, t.cs).trim(), prevLine = ls > 1 ? text.slice(text.lastIndexOf('\n', ls - 2) + 1, ls - 1).trim() : '';
    const prevText = !!prevLine && !/^\\(?:begin|end|item|part|chapter|(?:sub)*section|(?:sub)?paragraph|label|maketitle|\])/.test(prevLine) && !/^%/.test(prevLine);
    const pre = sameBefore ? '\n\n' : prevText ? '\n' : '';
    const post = b < text.length && text[b] !== '\n' ? '\n\n' : (text[b] === '\n' && text[b + 1] !== '\n' && /\S/.test(text.slice(b + 1, text.indexOf('\n', b + 1) < 0 ? text.length : text.indexOf('\n', b + 1))) ? '\n' : '');
    const body = title.trim() + labels;
    return {a: t.cs, b, ins: pre + body + post, caret: t.cs + pre.length + title.trim().length};
  }
  if (t.kind !== 'para' || !level) return null;
  const title = text.slice(t.a, t.b).replace(/\s*\n\s*/g, ' ');
  const ls = text.lastIndexOf('\n', t.a - 1) + 1, le0 = text.indexOf('\n', t.b), le = le0 < 0 ? text.length : le0;
  const pre = text.slice(ls, t.a).trim() ? '\n\n' : '', post = text.slice(t.b, le).trim() ? '\n' : '';
  let b = t.b; if (post) while (text[b] === ' ' || text[b] === '\t') b++;
  let a = t.a; if (pre) while (a > ls && /[ \t]/.test(text[a - 1])) a--;
  const head = '\\' + HEAD_LEVEL[level] + '{' + title + '}';
  return {a, b, ins: pre + head + post, caret: a + pre.length + head.length - 1};
}
// a slide's text made its title (beamer): the paragraph out, its text the frame's \frametitle --
// [the paragraph's edit, the title's edit] (the later one first)
function slideTitleEdits(text, t) {
  const title = text.slice(t.a, t.b).replace(/\s*\n\s*/g, ' ');
  const fb = text.lastIndexOf('\\begin{frame}', t.a); if (fb < 0) return null;
  let e = fb + '\\begin{frame}'.length;
  // (its options <..> [..]: after them)
  for (let m; (m = /^(?:<[^>\n]*>|\[[^\]\n]*\])/.exec(text.slice(e)));) e += m[0].length;
  const ft = /\\frametitle\{/.exec(text.slice(fb, t.a));
  // (the paragraph: with its line when the line is its own)
  let a = t.a, b = t.b;
  const ls = text.lastIndexOf('\n', a - 1) + 1, le0 = text.indexOf('\n', b), le = le0 < 0 ? text.length : le0;
  if (!text.slice(ls, a).trim() && !text.slice(b, le).trim()) { a = ls; b = le0 < 0 ? le : le + 1; }
  const out = {a, b, ins: '', caret: a};
  if (ft) { const q = fb + ft.index + ft[0].length - 1, z = closeOf(text, q); return z < 0 ? null : [out, {a: q + 1, b: z, ins: title, caret: q + 1 + title.length}]; }
  if (text[e] === '{') { const z = closeOf(text, e); return z < 0 ? null : [out, {a: e + 1, b: z, ins: title, caret: e + 1 + title.length}]; }
  return [out, {a: e, b: e, ins: '{' + title + '}', caret: e + 1 + title.length}];
}
function applyStyle(level) {
  const text = docText(), t = styleTarget(text, PV.caret.offset, selRange());
  if (!t) return;
  const run = (d) => { PV.anchor = null; edit(d.a, d.b, d.ins); if (d.caret !== d.a + d.ins.length) setCaret(d.caret, PV.caret.p, true); };
  if (t.kind === 'slide') { const E = slideTitleEdits(text, t); if (E) { edit(E[0].a, E[0].b, E[0].ins); run(E[1]); } return; }
  const d = styleEdit(text, t, level);
  if (d) run(d);
}

async function keyDown(e) {
  if ($('#pvmenu') && !/^(Shift|Control|Alt|Meta)$/.test(e.key)) closeMenu();   // (typing: the menu goes -- one shown by touch keeps no focus)
  if (e.isComposing || e.keyCode === 229) return;   // (a key of a composition: the keyboard's own)
  if (!PV.caret || !S.view || PV.caret.file !== S.file) return;
  const o = PV.caret.offset, mod = e.ctrlKey || e.metaKey, n = S.view.state.doc.length;
  if (PV.caret.generated && (['Enter','Backspace','Delete'].includes(e.key) ||
      (!mod && e.key.length === 1) || (mod && ['x','_','=','+','$','4'].includes(e.key.toLowerCase())))) {
    e.preventDefault(); generatedFeedback(); return;
  }
  if (!selRange() && !e.shiftKey) {
    const handled=generatedMove(e);
    if (handled) return handled;
  }
  // a new formula: Alt+= (as in Word), or Ctrl+4 / Ctrl+$ (as $ in LaTeX)
  if ((e.altKey && !mod && e.key === '=') || (mod && !e.altKey && (e.code === 'Digit4' || e.key === '$'))) {
    e.preventDefault();
    newFormula();
    return;
  }
  if (mod) {
    const k = e.key.toLowerCase();
    if (k === 'z' || k === 'y') {
      e.preventDefault();
      (k === 'y' || e.shiftKey ? CM.redo : CM.undo)(S.view);
      PV.anchor = null; PV.caret.offset = S.view.state.selection.main.head;
      dropEcho(); drawSelection(); drawCaret(false);
    } else if (k === 'a') {
      e.preventDefault();
      // Select only the typeset document body, never the preamble or \begin/\end{document} wrapper.
      const text = docText(), {bodyStart, bodyEnd} = formulaIndex(text);
      let a = Math.max(0, bodyStart), b = bodyEnd < 0 ? n : bodyEnd;
      if (bodyStart >= 0) {
        if (text[a] === '\r') a++;
        if (text[a] === '\n') a++;
      }
      if (bodyEnd >= 0) {
        while (b > a && (text[b - 1] === '\n' || text[b - 1] === '\r')) b--;
      }
      PV.anchor = a; setCaret(b, PV.caret.p, true);
    } else if (e.key === '_' || e.key === '=' || e.key === '+') {
      // (in a formula, a subscript or superscript -- in text, \textsubscript, \textsuperscript)
      e.preventDefault();
      const math = inMath(docText(), selRange() ? selRange()[0] : o);
      if (e.key === '+') wrapSel(math ? '^{' : '\\textsuperscript{', '}');
      else wrapSel(math ? '_{' : '\\textsubscript{', '}');
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      await moveParagraph(e.key==='ArrowUp' ? -1 : 1,e.shiftKey);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const dir=e.key==='ArrowLeft' ? -1 : 1, range=selRange();
      const current=currentNavigation();
      const target=!e.shiftKey && exactAtom(range) ? {offset:range[dir<0 ? 0 : 1],p:PV.caret.p} : await wordTarget(o,dir);
      if (!current()) return;
      if (target.offset!==o || range) { PV.caret.p=target.p; moveTo(target.offset,e.shiftKey); }
      else await moveToDocumentEdge(dir,e.shiftKey);
    } else if (e.key === 'Backspace' || e.key === 'Delete') {
      e.preventDefault();
      if (selRange()) { deleteSel(); return; }
      const dir=e.key==='Backspace' ? -1 : 1;
      if (edgeAtom(o,dir)) { pageDeleteKey(dir); return; }
      const target=(await wordTarget(o,dir)).offset, a=Math.min(o,target), b=Math.max(o,target);
      if (b > a && plainSpan(a, b)) edit(a, b, '');
      else pageDeleteKey(e.key === 'Backspace' ? -1 : 1);   // (markup in the word's way: a character, as without Ctrl)
    }
    return;   // c/x/v: the clipboard events below
  }
  if (e.altKey) return;
  switch (e.key) {
    // (to the next place that shows elsewhere: markup the page does not show is gone over at once)
    case 'ArrowLeft': e.preventDefault(); return moveHorizontal(-1,e.shiftKey);
    case 'ArrowRight': e.preventDefault(); return moveHorizontal(1,e.shiftKey);
    case 'ArrowUp': case 'ArrowDown': case 'Home': case 'End': {
      e.preventDefault();
      return moveLine(e.key,e.shiftKey);
    }
    // (what the page shows, never half of a command: pageDelete)
    case 'Backspace': e.preventDefault(); if (selRange()) deleteSel(); else if (!autoUndo()) pageDeleteKey(-1); return;
    case 'Delete': e.preventDefault(); if (selRange()) deleteSel(); else pageDeleteKey(1); return;
    case 'Enter':
      e.preventDefault();
      if (PV.fb && !PV.fb.editing && !e.shiftKey) { formulaEdit(PV.fb, PV.fb.c); return; }   // (a reference selected: its LaTeX edited in its box)
      if (pageEnterKey(e.shiftKey)) return;   // (a new paragraph, item, row: as a word processor)
      if (!selRange() && !e.shiftKey) formulaPeek();   // (the box for the formula the caret is in now)
      if (PV.fb && !PV.fb.editing && !selRange() && !e.shiftKey) {   // (into the formula's box: the formula as the text is now)
        const f = PV.fb, sp = mathSpan(docText(), o);
        if (sp && sp.a === f.a && o >= sp.s && o <= sp.e) { f.s = sp.s; f.len = sp.e - sp.s; f.tail = sp.b - sp.e; formulaEdit(f, o - sp.s); return; }
      }
      return;   // (a table's cell, a caption: nothing)
    case 'Escape':
      e.preventDefault();
      if (PV.fb && !PV.fb.editing) { PV.fOff = {start:PV.fb.a, offset:PV.fb.field ? o : undefined}; formulaHide(); }   // (the formula's box closed)
      PV.anchor = null; drawSelection(); return;
    case 'Tab': e.preventDefault(); return;
  }
}

// A composition (a phone's keyboard composes every word; dead keys, IMEs) is shown in the document
// as it is composed: the field's text, each change to it an edit of the part that changed
// (PV.comp: where it is in the document, at, and its text there, t; pre: the field's text before
// it that is in the document elsewhere -- the document changed under the composition). The field
// is emptied a moment after the composition ends (Safari inserts the committed text after
// compositionend), or when the caret moves (endComp).
const commonLen = (a, b) => { let k = 0; while (k < a.length && k < b.length && a[k] === b[k]) k++; return k; };
function compShow(t) {
  PV.autoFmt = null;
  if (!PV.caret || PV.caret.file !== S.file) return;
  const c = PV.comp, o = PV.caret.offset;
  if (c && t.startsWith(c.pre) && S.view.state.sliceDoc(c.at, c.at + c.t.length) === c.t && o === c.at + c.t.length) {
    const u = t.slice(c.pre.length), k = commonLen(u, c.t);
    if (k < u.length || k < c.t.length) edit(c.at + k, c.at + c.t.length, u.slice(k));
    c.t = u;
    return;
  }
  // a new composition -- or one the document changed under: only what it adds from now on, at the caret
  const k = c ? commonLen(t, c.pre + c.t) : 0, u = t.slice(k);
  if (u && selRange()) replaceSel('');
  const at = PV.caret.offset;
  PV.comp = {at, t: u, pre: t.slice(0, k)};
  if (u) edit(at, at, u);
}
function compDone(kb) {
  clearTimeout(PV.compT); PV.compT = null;
  if (PV.comp) compShow(kb.value);
  kb.value = ''; PV.comp = null;
}
function endComp() {
  const kb = $('#pkb');
  clearTimeout(PV.compT); PV.compT = null; PV.comp = null;
  // (the keyboard's composition ends with it -- some browsers commit it then, in a compositionend
  // that is not to be inserted again)
  PV.compEnding = true;
  try { if (kb && kb.value) kb.value = ''; } finally { PV.compEnding = false; }
  PV.composing = false;
}
function onInput(e) {
  const kb = e.target;
  if ($('#pvmenu')) closeMenu();
  if (PV.compEnding) return;
  if (PV.caret?.generated) { kb.value = ''; endComp(); generatedFeedback(); return; }
  if (e.type === 'compositionend') {
    PV.composing = false;
    compShow(kb.value);
    clearTimeout(PV.compT); PV.compT = setTimeout(() => { if (!PV.composing) compDone(kb); }, 0);
    return;
  }
  if (e.isComposing || PV.composing) { compShow(kb.value); return; }
  // (after compositionend: the committed text, a key typed. Safari takes the composition out before
  // it puts the committed text in: one diff, at the second)
  if (PV.comp) { if (e.inputType !== 'deleteCompositionText') compDone(kb); return; }
  const t = kb.value; kb.value = '';
  PV.autoFmt = null;
  if (!t || !PV.caret) return;
  if (t === '\\' && PV.cd) {
    const range=selRange();
    if ((!range || exactAtom(range)) && cmdHere(docText(),range ? range[0] : PV.caret.offset) && cmdBox('name')) return;
  }   // (a LaTeX command: its name in a box -- cmdBox)
  if (t === '$' && typedDollar()) return;   // (a formula: its box open in a new one -- typedDollar)
  if (t === ' ' && !selRange() && autoList()) return;   // ("- " at a paragraph's start: a list -- autoList)
  // LaTeX collapses spaces: a space next to a space would change nothing on the page. As in a word
  // processor it is shown: typed as ~ (a space TeX keeps; one character, one Backspace). When a
  // non-space character is then typed after a ~ placed right before an existing space ("word| next"
  // -> "word~| next" -> "word a| next"), turn that temporary ~ back into a normal breakable space so
  // inserted words still wrap naturally in TeX.
  const o0 = PV.caret.offset, curText = docText();
  if (t === ' ' && !selRange() && extraSpace(curText, o0)) {
    const beforeSp = !/\s/.test(curText.slice(o0 - 1, o0)) && /[ \t]/.test(curText.slice(o0, o0 + 1));
    replaceSel('~');
    PV.autoTie = beforeSp ? o0 : null;
    return;
  }
  const tie = PV.autoTie;
  PV.autoTie = null;
  if (tie !== null && tie !== undefined && !selRange() && t && !/^\s/.test(t) && o0 === tie + 1 &&
      curText[tie] === '~' && !/\s/.test(curText.slice(tie - 1, tie))) {
    edit(tie, o0, ' ' + t);
    return;
  }
  replaceSel(t);
}

// a space typed at offset o would be one TeX drops: next to another (before it: any, a line's end
// too; after it: on the same line -- typing at a line's end is ordinary typing)
function extraSpace(text, o) { return /\s/.test(text.slice(o - 1, o)) || /[ \t]/.test(text.slice(o, o + 1)); }

// math at offset o of text? (TeX's modes, roughly: $ toggles and \( \[ open, \) \] close in the
// paragraph before it, outside comments; or inside a math environment)
const MATH_ENVS = /^(equation|align|alignat|flalign|gather|multline|eqnarray|math|displaymath)\*?$/;
function inMath(text, o) {
  return !!rangeAtOffset(formulaIndex(text).spans, o);
}

// a formula at the caret: the selection made one (\(..\)); nothing selected, \(x\) with the x
// selected -- the page shows something at once, and typing replaces it. In a formula already: nothing.
function newFormula() {
  const r = selRange(), a = r ? r[0] : PV.caret.offset, text = docText();
  if (inMath(text, a) || (r && inMath(text, r[1]))) return;
  if (/(^|[^\\])%/.test(text.slice(text.lastIndexOf('\n', a - 1) + 1, a))) return;   // (in a comment)
  if (r) { wrapSel('\\(', '\\)'); return; }
  if (!PV.cd || !envHere(text, a)) { edit(a, a, '\\(x\\)'); moveTo(a + 2); moveTo(a + 3, true); return; }
  // (its box open in it; on a line of its own -- an empty paragraph --: a displayed equation, as Word makes one there)
  if (blankLine(text, a) && envOk(text, a)) envStart('equation', 'f');
  else newInline(false);
}

function wrapSel(pre, post) {
  const r = selRange(), a = r ? r[0] : PV.caret.offset, b = r ? r[1] : PV.caret.offset;
  const mid = S.view.state.sliceDoc(a, b);
  edit(a, b, pre + mid + post);
  moveTo(a + pre.length + mid.length);
}

function bindPages() {
  const box = $('#pages'); if (!box) return;
  const kb = $('#pkb');
  if (!kb.dataset.bound) {
  kb.dataset.bound = '1';
  // A pointer preview can be opened before the page has a text caret.
  document.addEventListener('keydown', (e) => {
    const f = PV.fb;
    if (!f?.hover || !f.box.isConnected || (e.target !== document.body && e.target !== kb)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !e.isComposing) {
      e.preventDefault(); e.stopPropagation(); formulaEdit(f, f.c);
    } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); leaveElement(); }
    else leaveElement();
  }, true);
  // Page lookups can outlast the keyboard repeat interval. Run each arrow
  // after its predecessor lands, while a click or edit starts a new gesture.
  let pendingArrow=null;
  const cancelArrows=()=>{ arrowEpoch++; pendingArrow=null; };
  kb.addEventListener('blur',cancelArrows);
  kb.addEventListener('beforeinput',cancelArrows);
  document.addEventListener('pointerdown',cancelArrows,true);
  kb.addEventListener('keydown',e=>{
    if (!e.key.startsWith('Arrow') || e.altKey || e.isComposing || e.keyCode===229) {
      if (!['Control','Meta','Shift','Alt'].includes(e.key)) cancelArrows();
      return keyDown(e);
    }
    e.preventDefault();
    const epoch=arrowEpoch;
    const run=()=>{ if (epoch===arrowEpoch) return keyDown(e); };
    const next=pendingArrow ? pendingArrow.then(run) : Promise.resolve(run());
    pendingArrow=next;
    const done=()=>{ if (pendingArrow===next) pendingArrow=null; };
    next.then(done,done);
  });
  kb.addEventListener('input', onInput);
  kb.addEventListener('compositionstart', () => { PV.composing = true; clearTimeout(PV.compT); PV.compT = null; });
  kb.addEventListener('compositionend', onInput);
  // (a phone's keyboard: Backspace with nothing in the field may come as an input event alone)
  kb.addEventListener('beforeinput', (e) => {
    if (PV.caret?.generated) { e.preventDefault(); generatedFeedback(); return; }
    if (e.inputType === 'deleteContentBackward' && !kb.value && !e.isComposing) { e.preventDefault(); keyDown({key: 'Backspace', preventDefault() {}}); }
  });
  kb.addEventListener('copy', (e) => { const r = selRange(); if (!r) return; e.preventDefault(); e.clipboardData.setData('text/plain', latexCopy(docText(), r[0], r[1]).text); });
  kb.addEventListener('cut', (e) => { const r = selRange(); if (!r) return; e.preventDefault(); const lc = latexCopy(docText(), r[0], r[1]); e.clipboardData.setData('text/plain', lc.text); cutCopied(lc); });
  kb.addEventListener('paste', (e) => {
    if (FigurePaste.handle(e,true)) return;
    e.preventDefault();
    const d = e.clipboardData, h = d.getData('text/plain') ? '' : d.getData('text/html');   // (a copy with HTML only: its text)
    pasteText(h ? new DOMParser().parseFromString(h, 'text/html').body.textContent : d.getData('text/plain'));
  });
  }
  if (box.dataset.bound) return;
  box.dataset.bound = '1';
  box.addEventListener('mousedown', mouseDown);
  box.addEventListener('mousemove', mouseMove);
  window.addEventListener('mouseup', mouseUp);
  box.addEventListener('dblclick', dblClick);
  box.addEventListener('contextmenu', contextMenu);
  box.addEventListener('pointerdown', (e) => { if (e.target.closest('.selh')) handleDown(e); else touchDown(e); });
  box.addEventListener('pointermove', touchMove, {passive: true});
  box.addEventListener('pointerup', touchUp); box.addEventListener('pointercancel', touchUp);
  box.addEventListener('scroll', () => { if (PV.lp) { clearTimeout(PV.lp.t); PV.lp = null; } }, {passive: true});
  box.addEventListener('mouseleave', () => { clearTimeout(PV.tipT); PV.tipSeq++; leaveElement(); tip(null); });
  box.addEventListener('scroll', () => { tip(null); if (window.visualViewport && visualViewport.scale > 1.05) rezoom(); });
  if (window.visualViewport) {
    visualViewport.addEventListener('resize', rezoom); visualViewport.addEventListener('scroll', rezoom);
    visualViewport.addEventListener('resize', setVz); setVz();
    visualViewport.addEventListener('resize', () => { if (PV.fb) PV.fb.reveal(); });   // (a phone's keyboard up after the box came)
  }
  // (the user's scrolling ends a glide, and closes the menu: a right-click near the edge may scroll)
  box.addEventListener('wheel', () => { PV.glide = null; closeMenu(); }, {passive: true});
  document.addEventListener('mousedown', (e) => { if (!e.target.closest('#pvmenu') && !(PV.longPress && performance.now() - PV.longPress < 900)) closeMenu(); });
  window.addEventListener('blur', () => closeMenu());
  // (laid out again only when the pages' width changed: a phone's keyboard makes the window shorter)
  window.addEventListener('resize', () => { clearTimeout(PV.rsT); PV.rsT = setTimeout(() => { if (pvWidth() !== PV.builtW) pvBuild(); else rezoom(); }, 200); });
}
