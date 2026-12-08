// Unit tests for TeX-only fast-view (texlayout.js) and race/flip-flop guards (preview.js).
// Runs offline in Node (no browser or TeX server required):
//   node tests/fastview_and_races.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const TL = require(path.join(ROOT, 'app/texlayout.js'));

const PT = 65536;

// Register a minimal synthetic TFM (10pt / 11pt / 12pt monospace-like roman font with heights/depths)
function registerFont(base, charW = 0.5, ht = 0.68, dp = 0.2) {
  const w = {}, h = {}, d = {};
  for (let c = 32; c < 127; c++) {
    w[c] = charW;
    h[c] = /[A-Z0-9bdfhklt]/.test(String.fromCharCode(c)) ? ht : 0.45;
    d[c] = /[gjpqy]/.test(String.fromCharCode(c)) ? dp : 0;
  }
  // p: [slant, space, stretch, shrink, xheight, quad, extraspace]
  TL.TFM[base] = {ds: 10, w, h, d, lk: {}, p: [0, 0.333, 0.167, 0.111, 0.43, 1.0, 0.111]};
}

registerFont('cmr10');
registerFont('cmr11');
registerFont('cmr12');
registerFont('cmbx12', 0.54, 0.7, 0.2);
registerFont('cmr8', 0.52, 0.68, 0.2);
registerFont('cmr6', 0.55, 0.68, 0.2);

// Build a synthetic display list (.gdl text) from lines [{vPt, xPt, sizePt, fontId, text, srcOff?, dv?}]
function makeDL({wPt = 612, hPt = 792, fonts, pars = [], lines = [], srcFiles = {1: 'main.tex'}}) {
  const out = [`P ${Math.round(wPt * PT)} ${Math.round(hPt * PT)}`];
  for (const [id, base, sizePt] of fonts) {
    out.push(`F ${id} ${Math.round(sizePt * PT)} ${base} ${base} ${base}.pfb - 0 0`);
  }
  for (const [k, hsizePt] of pars) {
    out.push(`X ${k} hsize=${Math.round(hsizePt * PT)} pretolerance=100 tolerance=200`);
    out.push(`G ${k} leftskip 0 0 0 0 0`);
    out.push(`G ${k} rightskip 0 0 0 0 0`);
    out.push(`G ${k} parfillskip 0 65536 0 1 0`);
  }
  for (const [fid, name] of Object.entries(srcFiles)) out.push(`N ${fid} ${name}`);
  out.push('s 1');
  let lastO = 0, curF = -1;
  for (const L of lines) {
    const f = L.fontId || 1;
    const fInfo = fonts.find(([id]) => id === f);
    const size = Math.round(fInfo[2] * PT);
    const tfm = TL.TFM[fInfo[1]];
    let x = Math.round(L.xPt * PT);
    const vBase = Math.round(L.vPt * PT);
    const spW = Math.round((L.spacePt !== undefined ? L.spacePt : tfm.p[1] * fInfo[2]) * PT);
    for (let i = 0; i < L.text.length; i++) {
      const ch = L.text[i];
      if (ch === ' ') { x += spW; continue; }
      const c = ch.charCodeAt(0);
      const cf = (L.charFont && L.charFont[i]) || f;
      const cdv = (L.charDv && L.charDv[i]) ? Math.round(L.charDv[i] * PT) : 0;
      const cfInfo = fonts.find(([id]) => id === cf);
      const cSize = Math.round(cfInfo[2] * PT);
      const cw = Math.round(TL.TFM[cfInfo[1]].w[c] * cSize);
      if (cf !== curF) { out.push(`f ${cf}`); curF = cf; }
      let srcSuffix = '';
      if (L.srcOff !== undefined) {
        const o = L.srcOff + i;
        const d = o - lastO;
        lastO = o;
        srcSuffix = ` ${d}`;
      }
      out.push(`c ${c} ${x} ${vBase + cdv}${srcSuffix}`);
      x += cw;
    }
  }
  return out.join('\n') + '\n';
}

// Build a synthetic TeX para_send message for texParaPage
function makePara({fonts, widthPt, lines, nested = 0}) {
  const out = [];
  if (nested) out.push(`n ${nested}`);
  for (const [id, base, sizePt] of fonts) {
    out.push(`F ${id} ${Math.round(sizePt * PT)} ${base} ${base} ${base}.pfb - 0 0`);
  }
  out.push('s 1 main.tex');
  for (const L of lines) {
    const f = L.fontId || 1;
    const fInfo = fonts.find(([id]) => id === f);
    const size = Math.round(fInfo[2] * PT);
    const tfm = TL.TFM[fInfo[1]];
    const spW = Math.round((L.spacePt !== undefined ? L.spacePt : tfm.p[1] * fInfo[2]) * PT);
    out.push(`l ${Math.round(L.dvPt * PT)} ${Math.round(widthPt * PT)} ${Math.round(0.68 * size)} ${Math.round(0.2 * size)}`);
    let h = Math.round((L.indentPt || 0) * PT);
    for (let i = 0; i < L.text.length; i++) {
      const ch = L.text[i];
      if (ch === ' ') { h += spW; continue; }
      const c = ch.charCodeAt(0);
      const cf = (L.charFont && L.charFont[i]) || f;
      const cdv = (L.charDv && L.charDv[i]) ? Math.round(L.charDv[i] * PT) : 0;
      const cfInfo = fonts.find(([id]) => id === cf);
      const cSize = Math.round(cfInfo[2] * PT);
      const cw = Math.round(TL.TFM[cfInfo[1]].w[c] * cSize);
      const src = L.srcOff !== undefined ? ` ${L.srcOff + i}` : '';
      out.push(`t ${cf} ${c} ${h} ${cdv}${src}`);
      h += cw;
    }
  }
  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// 1. Scientific Reports starter (0 full lines, 1-line sections + page number)
// ---------------------------------------------------------------------------
{
  const fonts = [[1, 'cmr11', 11], [2, 'cmr8', 8]];
  const dl = makeDL({
    fonts,
    pars: [[0, 400]],
    lines: [
      {vPt: 140, xPt: 100, text: 'Explain the question and its context. An example citation follows1.', srcOff: 100,
       charFont: {65: 2}, charDv: {65: -4}},
      {vPt: 180, xPt: 100, text: 'Present the findings here.', srcOff: 200},
      {vPt: 220, xPt: 100, text: 'Explain the implications and limitations.', srcOff: 260},
      {vPt: 260, xPt: 100, text: 'Describe how the work can be reproduced.', srcOff: 320},
      {vPt: 740, xPt: 298, text: '1'},
    ],
  });
  const pg = TL.parseDL(dl, [612 * PT, 792 * PT]);
  TL.learnPage(pg);
  const ls = TL.charLines(pg);
  const geo = TL.geometry(pg, ls);
  assert(geo, 'Scientific Reports sparse starter must detect column via pg.pars');
  assert.equal(geo.cols.length, 1);
  assert(Math.abs(geo.cols[0].L - 100 * PT) < PT);
  assert(Math.abs(geo.cols[0].R - 500 * PT) < PT);

  // Same-line edit succeeds and preserves tf/to/tol source positions!
  const paraSame = makePara({
    fonts,
    widthPt: 400,
    lines: [{
      dvPt: 0,
      text: 'Explain the question and its context. An example citationX follows1.',
      srcOff: 100,
      charFont: {66: 2}, charDv: {66: -4},
    }],
  });
  TL.LEARN.why = null;
  const outSame = TL.texParaPage(pg, paraSame, 0, null, null, true);
  assert(outSame, 'Same-line edit on sparse Scientific Reports starter should splice: ' + TL.LEARN.why);
  const splicedText = TL.charLines(outSame)[0].cs.map(c => c.t).join('');
  assert(splicedText.includes('citationX'), 'Spliced line must show new text');
  const firstSplicedOp = outSame.ops[outSame.chars[0].o0];
  assert.equal(firstSplicedOp.tf, 'main.tex', 'Spliced glyph must preserve source file');
  assert.equal(firstSplicedOp.to, 100, 'Spliced glyph must preserve exact source byte offset');
  assert(outSame.tparaBand, 'Spliced page must record tparaBand for caret coordinate mapping');

  // Line-wrapping edit on sparse starter (no justified bottom) must refuse rather than shifting page number "1"!
  const paraWrap = makePara({
    fonts,
    widthPt: 400,
    lines: [
      {dvPt: 0, text: 'Explain the question and its context. An example citation follows1.', srcOff: 100,
       charFont: {65: 2}, charDv: {65: -4}},
      {dvPt: 13.6, text: 'Extra words wrapped onto line two.', srcOff: 170},
    ],
  });
  TL.LEARN.why = null;
  const outWrap = TL.texParaPage(pg, paraWrap, 0, null, null, true);
  assert.equal(outWrap, null, 'Line-wrapping edit on sparse page with unknown text bottom must defer to TeX');
  assert.equal(TL.LEARN.why, 'TeX lines: no text bottom known');
  console.log('PASS 1: Scientific Reports sparse starter + source positions + footer safety');
}

// ---------------------------------------------------------------------------
// 2. Science starter (narrow inset abstract + sparse body + \onehalfspacing)
// ---------------------------------------------------------------------------
{
  const fonts = [[1, 'cmr12', 12], [2, 'cmr10', 10]];
  // Abstract has 2 full lines at [130, 482] (width 352), body has 1.5-spaced lines at [72, 540] (width 468)
  const dl = makeDL({
    fonts,
    pars: [[0, 468], [1, 352]],
    lines: [
      {vPt: 120, xPt: 130, fontId: 2, text: 'The abstract is a short summary of the entire research paper here done', spacePt: 5.4},
      {vPt: 134, xPt: 130, fontId: 2, text: 'and it spans a full second line across the narrower abstract margin.', spacePt: 5.4},
      {vPt: 170, xPt: 72, fontId: 1, text: 'One-sentence summary: The result in one sentence.', srcOff: 300},
      {vPt: 206, xPt: 72, fontId: 1, text: 'The main text starts without a heading. Ruby gave the first laser (1);', srcOff: 360},
      {vPt: 224, xPt: 72, fontId: 1, text: 'the theory of light it builds on is in (2).', srcOff: 432},
      {vPt: 260, xPt: 72, fontId: 1, text: 'Equation (1) is referenced like this.', srcOff: 500},
    ],
  });
  const pg = TL.parseDL(dl, [612 * PT, 792 * PT]);
  TL.learnPage(pg);
  const ls = TL.charLines(pg);
  const geo = TL.geometry(pg, ls);
  assert(geo, 'Science starter must detect geometry');
  assert(geo.cols.some(c => Math.abs(c.L - 72 * PT) < PT && Math.abs(c.R - 540 * PT) < PT),
    'Science starter must detect body column [72, 540] alongside inset abstract');
  assert(Math.abs(geo.bsBy[12 * PT] - 18 * PT) < PT, 'Science \\onehalfspacing bsBy[12pt] must be 18pt');

  const bodyIdx = ls.findIndex(l => l.cs.map(c => c.t).join('').startsWith('Equation'));
  assert(ls[bodyIdx].col >= 0, 'Body line on Science starter must belong to a column');
  const paraEdit = makePara({
    fonts,
    widthPt: 468,
    lines: [{dvPt: 0, text: 'Equation (1) is referenced nicely like this.', srcOff: 500}],
  });
  const out = TL.texParaPage(pg, paraEdit, bodyIdx, null, null, true);
  assert(out, 'Science body edit must splice cleanly: ' + TL.LEARN.why);
  assert(TL.charLines(out)[bodyIdx].cs.map(c => c.t).join('').includes('nicely'));
  console.log('PASS 2: Science starter (inset abstract + body column + \\onehalfspacing)');
}

// ---------------------------------------------------------------------------
// 3. PLOS ONE (\doublespacing = 24pt at 12pt + \linenumbers in left margin)
// ---------------------------------------------------------------------------
{
  const fonts = [[1, 'cmr12', 12], [2, 'cmr6', 6]];
  const dl = makeDL({
    fonts,
    pars: [[0, 420]],
    lines: [
      {vPt: 120, xPt: 50, fontId: 2, text: '1'},
      {vPt: 120, xPt: 90, fontId: 1, text: 'Describe the problem and earlier work across this full double spaced line', spacePt: 4.5},
      {vPt: 144, xPt: 50, fontId: 2, text: '2'},
      {vPt: 144, xPt: 90, fontId: 1, text: 'continuing onto the second line at twenty four points below the first one', spacePt: 4.5},
      {vPt: 168, xPt: 50, fontId: 2, text: '3'},
      {vPt: 168, xPt: 90, fontId: 1, text: 'and ending here.'},
    ],
  });
  const pg = TL.parseDL(dl, [612 * PT, 792 * PT]);
  TL.learnPage(pg);
  const ls = TL.charLines(pg);
  assert.equal(ls.nums, 3, 'lineno margin numbers must be separated');
  const geo = TL.geometry(pg, ls);
  assert(geo, 'PLOS ONE geometry must be detected');
  assert(geo.bsBy[12 * PT] && Math.abs(geo.bsBy[12 * PT] - 24 * PT) < PT,
    'PLOS ONE \\doublespacing bsBy[12pt] must be 24pt (got ' + (geo.bsBy[12 * PT] / PT) + 'pt)');
  const P = TL.paraAround(pg, 0);
  assert(P && P.lines.length === 3, 'paraAround must group all 3 double-spaced lines (got ' + (P && P.lines.length) + ')');
  console.log('PASS 3: PLOS ONE \\doublespacing (24pt bsBy) + lineno margin numbers');
}

// ---------------------------------------------------------------------------
// 4. Indented 1-line paragraph preserves P.indent
// ---------------------------------------------------------------------------
{
  const fonts = [[1, 'cmr10', 10]];
  // Build a column [100, 450] with 20pt indent: two full justified lines (one indented) + an indented 1-line para
  const dl = makeDL({
    fonts,
    pars: [[0, 350]],
    lines: [
      {vPt: 100, xPt: 120, text: 'First indented full line reaching the exact right margin of column', spacePt: 5.0},
      {vPt: 112, xPt: 100, text: 'Second unindented full line reaching exact right margin of the colxxxx', spacePt: 5.0},
      {vPt: 124, xPt: 100, text: 'Third unindented full line reaching exact right margin of the colxxxxx', spacePt: 5.0},
      {vPt: 136, xPt: 100, text: 'Short last line.'},
      {vPt: 148, xPt: 120, text: 'Indented second paragraph still one line.'},
    ],
  });
  const pg = TL.parseDL(dl, [612 * PT, 792 * PT]);
  TL.learnPage(pg);
  const ls = TL.charLines(pg);
  const geo = TL.geometry(pg, ls);
  assert(geo && Math.abs(geo.cols[0].indent - 20 * PT) < 2 * PT, 'Column indent should be 20pt');
  assert(ls[4].indented, 'Line 4 must be marked indented');
  const P = TL.paraAround(pg, 4);
  assert(P && Math.abs(P.indent - 20 * PT) < 2 * PT, 'Indented 1-line paragraph must preserve P.indent');
  console.log('PASS 4: Indented 1-line paragraph preserves P.indent');
}

// ---------------------------------------------------------------------------
// 5. Sparse 2-column starter (MNRAS / Optica / APS / AIP)
// ---------------------------------------------------------------------------
{
  const fonts = [[1, 'cmr10', 10]];
  const dl = makeDL({
    fonts,
    pars: [[0, 220]],
    lines: [
      {vPt: 150, xPt: 54, text: 'Introduce the question.'},
      {vPt: 180, xPt: 54, text: 'Describe the sample.'},
      {vPt: 150, xPt: 294, text: 'Present the results.'},
      {vPt: 180, xPt: 294, text: 'Explain the meaning.'},
    ],
  });
  const pg = TL.parseDL(dl, [612 * PT, 792 * PT]);
  TL.learnPage(pg);
  const geo = TL.geometry(pg, TL.charLines(pg));
  assert(geo && geo.cols.length === 2, 'Sparse 2-column starter must detect both columns (got ' + (geo && geo.cols.length) + ')');
  console.log('PASS 5: Sparse 2-column starter detects both columns');
}

// ---------------------------------------------------------------------------
// 6. preview.js flip-flop race guards (pvOnView async ordering, pvTexPara
//    monotonicity, unchanged non-revert, stale caret skip, srcOff tpara)
// ---------------------------------------------------------------------------
{
  // Load preview.js in a minimal VM sandbox with controlled stubs to test pvOnView, pvTexPara, srcPg, srcOff
  const tlSrc = fs.readFileSync(path.join(ROOT, 'app/texlayout.js'), 'utf8');
  const pvSrc = fs.readFileSync(path.join(ROOT, 'app/preview.js'), 'utf8');
  const drawnEvents = [];
  let caretCalls = 0;
  let currentDocText = 'Hello world.';
  const pendingPages = new Map();
  const noop = () => {};
  const ctx = {
    console, Map, Set, WeakMap, WeakSet, Uint8Array, Uint16Array, Uint32Array, Int8Array, Int32Array, Float64Array,
    Math, Number, String, Array, Object, Promise, Date, RegExp, Error, JSON, URLSearchParams, Symbol,
    performance: {now: () => 0},
    setTimeout, clearTimeout,
    window: {matchMedia: () => ({matches: false, addEventListener: noop}), devicePixelRatio: 1, addEventListener: noop},
    document: {querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, documentElement: {style: {setProperty: noop}}, addEventListener: noop},
    navigator: {},
    IntersectionObserver: function () { this.observe = noop; this.unobserve = noop; this.disconnect = noop; },
    $: () => null,
    S: {repo: 'local:1', doc: 'main.tex', file: 'main.tex', pending: false, sending: false, editSeq: 0,
        view: {state: {doc: {toString: () => currentDocText, length: currentDocText.length}}}},
    LT: {rel: (f) => f},
    LP: {is: () => true},
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(tlSrc + '\nglobalThis.LEARN = LEARN; globalThis.TFM = TFM;', ctx);
  vm.runInContext(pvSrc + '\nglobalThis.PV = PV; globalThis.DL = DL;', ctx);

  // Override page fetching / drawing / caret hooks for deterministic async race testing
  ctx.docText = () => currentDocText;
  ctx.visible = () => true;
  ctx.pvResizePages = () => true;
  ctx.drawSelection = noop;
  ctx.drawCaret = () => { caretCalls++; };
  ctx.drawPage = async (p) => { drawnEvents.push({p, h: ctx.PV.hashes[p]}); };
  ctx.getPage = (h) => {
    if (ctx.DL[h] && !(ctx.DL[h] instanceof Promise)) return Promise.resolve(ctx.DL[h]);
    if (pendingPages.has(h)) return pendingPages.get(h).promise;
    return Promise.resolve(null);
  };

  const mkPg = (label) => ({w: 612 * PT, h: 792 * PT, fonts: {}, ops: [], imgs: [], chars: [], label, srcFiles: {1: 'main.tex'}});
  const deferPage = (h, pg) => {
    let resolve;
    const promise = new Promise(r => { resolve = () => { ctx.DL[h] = pg; r(pg); }; });
    pendingPages.set(h, {promise, resolve});
    return resolve;
  };

  (async () => {
    // Initialize PV state
    ctx.PV.of = 'local:1:main.tex';
    ctx.PV.hashes = [null, 'H0'];
    ctx.PV.pages = 1;
    ctx.PV.pred = {};
    ctx.PV.predAt = {};
    ctx.PV.predOrig = {};
    ctx.PV.shownAt = {};
    ctx.PV.shownVseq = {};
    ctx.PV.viewSeq = 0;
    ctx.PV.caret = {offset: 5, p: 1, file: 'main.tex'};
    ctx.PV.cd = {p: 1, x: 100 * PT, v: 140 * PT};
    ctx.PV.srct = [null, {text: 'Hello world.', path: 'main.tex', b: '1:0'}];
    ctx.DL['H0'] = mkPg('H0');

    // Race A: pvOnView(v1, at=1) awaits slow H1; pvOnView(v2, at=2) arrives fast with H2; then H1 resolves!
    currentDocText = 'HelloAB world.';
    const resolveH1 = deferPage('H1', mkPg('H1'));
    ctx.DL['H2'] = mkPg('H2');
    const p1 = ctx.pvOnView({kind: 'preview', hashes: ['H1'], srcb: ['1:0'], srcPath: 'main.tex', text: 'HelloA world.', at: 1});
    const p2 = ctx.pvOnView({kind: 'done', hashes: ['H2'], srcb: ['1:0'], srcPath: 'main.tex', text: 'HelloAB world.', at: 2});
    await p2;
    assert.equal(ctx.PV.hashes[1], 'H2', 'Newer view v2 must display H2');
    assert.equal(ctx.PV.final, true, 'v2 is complete & newest -> PV.final must be true');
    const caretAfterV2 = caretCalls;
    resolveH1();
    await p1;
    assert.equal(ctx.PV.hashes[1], 'H2', 'Stale async v1 resolving later MUST NOT overwrite H2 back to H1');
    assert.equal(ctx.PV.final, true, 'Stale async v1 MUST NOT reset PV.final');
    assert.equal(caretCalls, caretAfterV2, 'Stale v1 MUST NOT call drawCaret');

    // Race B: Stale pvOnView (at=2) MUST NOT overwrite newer fast-view (predAt=3)
    currentDocText = 'HelloABC world.';
    ctx.DL['pred1'] = Object.assign(mkPg('pred1'), {pred: true, texBase: ctx.DL['H2']});
    ctx.PV.pred[1] = 'pred1';
    ctx.PV.predAt[1] = 3;
    ctx.PV.hashes[1] = 'pred1';
    ctx.DL['H2b'] = mkPg('H2b');
    await ctx.pvOnView({kind: 'done', hashes: ['H2b'], srcb: ['1:0'], srcPath: 'main.tex', text: 'HelloAB world.', at: 2});
    assert.equal(ctx.PV.hashes[1], 'pred1', 'Older run (at=2) must not overwrite newer fast-view (predAt=3)');

    // Race C: Stale pvTexPara (seq=2) when shownAt=2 already displayed must be ignored
    const beforeDraws = drawnEvents.length;
    ctx.PV.shownAt[1] = 4;
    ctx.pvTexPara('F 1 786432 cmr12 cmr12 cmr12.pfb - 0 0\nl 0 26214400\n', currentDocText, 4);
    assert.equal(drawnEvents.length, beforeDraws, 'pvTexPara for seq <= shownAt must be ignored');

    // Race D: Unrelated "unchanged" para during seq=5 MUST NOT revert pred (predAt=4) to predOrig!
    ctx.PV.shownAt[1] = 2;
    ctx.PV.pred[1] = 'pred1';
    ctx.PV.predAt[1] = 4;
    ctx.PV.predOrig[1] = 'H2';
    ctx.PV.hashes[1] = 'pred1';
    ctx.PV.srct[1] = {text: 'HelloAB world.', path: 'main.tex', b: '1:0'};
    ctx.texParaPage = () => { ctx.LEARN.why = 'TeX lines: unchanged'; return null; };
    ctx.pvTexPara('dummy', currentDocText, 5);
    assert.equal(ctx.PV.hashes[1], 'pred1', 'Unchanged para while text differs from base MUST NOT revert fast-view');

    // Race E: True revert (user backspaced back to exact base text) DOES revert cleanly and updates caret
    currentDocText = 'HelloAB world.';
    const cBefore = caretCalls;
    ctx.pvTexPara('dummy', currentDocText, 6);
    assert.equal(ctx.PV.hashes[1], 'H2', 'When docText returns to base text, unchanged para should revert to H2');
    assert.equal(caretCalls, cBefore + 1, 'Reverting to base page must update caret');

    // Race F: srcPg + srcOff resolves tf/to/tol on fast-view glyphs identically to real page!
    currentDocText = 'Hello \\cite{k} world.';
    const basePg = mkPg('base');
    const predPg = Object.assign(mkPg('tpara'), {pred: true, texBase: basePg, tparaText: currentDocText});
    ctx.PV.hashes[1] = 'tpTest';
    ctx.DL['tpTest'] = predPg;
    ctx.PV.srct[1] = {text: 'Hello \\cite{k} world.', path: 'main.tex', b: '1:0'};
    const sp = ctx.srcPg(predPg);
    assert(sp && sp.tpara, 'srcPg must expose tpara source map on fast-view page');
    assert.equal(ctx.srcOff(sp, {tf: 'main.tex', to: 6, tol: 8}), 6, 'srcOff must map tf/to/tol to exact offset of \\cite{k}');
    assert.equal(ctx.srcOff(sp, {tf: 'other.tex', to: 6, tol: 8}), -1, 'srcOff must reject glyphs from a different file');

    // Race G: texlayout.js + preview.js global scope must not collide on charAt / texCharAt
    assert.equal(typeof ctx.charAt, 'function', 'preview.js charAt exists');
    assert.equal(typeof ctx.texCharAt, 'function', 'texlayout.js texCharAt exists');
    assert.notEqual(ctx.charAt, ctx.texCharAt, 'texCharAt must not be shadowed by preview.js charAt');
    const tc = ctx.texCharAt(basePg, {h: 100, v: 200});
    assert.equal(tc.h, 100, 'texCharAt returns h');
    assert.equal(tc.v, 200, 'texCharAt returns v');

    // Race H: autoTie promotes temporary ~ before an existing space back to normal space when typing a word
    const fakeKb = {value: ''};
    const typeChar = (ch) => { fakeKb.value = ch; ctx.onInput({type: 'input', isComposing: false, target: fakeKb}); };
    currentDocText = 'word next';
    ctx.PV.caret = {offset: 4, p: 1, file: 'main.tex'};
    ctx.PV.anchor = null;
    ctx.PV.autoTie = null;
    ctx.edit = (a, b, ins) => {
      currentDocText = currentDocText.slice(0, a) + ins + currentDocText.slice(b);
      ctx.PV.caret.offset = a + ins.length;
    };
    ctx.replaceSel = (ins) => ctx.edit(ctx.PV.caret.offset, ctx.PV.caret.offset, ins);
    ctx.autoList = () => false;
    typeChar(' ');
    assert.equal(currentDocText, 'word~ next', 'space before space inserts temporary ~');
    typeChar('a');
    assert.equal(currentDocText, 'word a next', 'next non-space promotes temporary ~ back to breakable space');
    // Double space after a space stays ~ (intentional extra space)
    currentDocText = 'word next';
    ctx.PV.caret.offset = 5;
    typeChar(' ');
    assert.equal(currentDocText, 'word ~next', 'space after space inserts ~');
    typeChar('b');
    assert.equal(currentDocText, 'word ~bnext', 'space after space is not promoted by autoTie');

    console.log('PASS 6: preview.js async pvOnView race, pvTexPara monotonicity, non-revert, tpara srcOff, texCharAt isolation, and autoTie');
  })().catch(err => { console.error(err); process.exit(1); });
}
