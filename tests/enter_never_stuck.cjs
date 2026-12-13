// Enter on the pages never leaves the caret stuck. In a new paper of each template, at the start and
// the end of every line on the pages: Enter must move the caret (a line opened, the next line), a
// letter typed then lands on the caret's line, and two more Enters each move it again. (Enter where
// it does nothing -- a caption, a table's cell -- is fine; Enter at a wrapped line's start may keep
// the caret there, that line already starts there.) The letter after one Enter only: empty
// paragraphs vanish once typed past, as TeX sets none.
//   GOATEX_URL=http://127.0.0.1:8080 node tests/enter_never_stuck.cjs [template ...]
//   (env PAR: templates at once, default 3; MAXPOS: positions per template)
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = new URL(process.env.GOATEX_URL || 'http://127.0.0.1:8080/');
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Use an isolated local instance');
const ALL = ['article', 'twocolumn', 'preprint', 'beamer', 'letter', 'optica', 'science', 'aps', 'aip', 'ieee',
  'elsevier', 'mnras', 'scientificreports', 'plosone', 'springer', 'pnas'];
const tpls = process.argv.slice(2).length ? process.argv.slice(2) : ALL;
const MAXPOS = +process.env.MAXPOS || 400, PAR = +process.env.PAR || 3;

async function settled(page) {
  await page.waitForFunction(() => typeof LT !== 'undefined' && LT.ready && PV.hashes[1] && pageNow(PV.hashes[1]) &&
    !Object.keys(PV.pred || {}).length && (() => { const t = docText(); let any = false; for (let p = 1; p <= PV.pages; p++) { if (!PV.hashes[p] || (p === 1 && !pageNow(PV.hashes[p])) || (PV.srct?.[p] && PV.srct[p].text !== t)) return false; if (PV.srct?.[p]) any = true; } return any; })(), null, {timeout: 60000, polling: 100});
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}
const state = (page) => page.evaluate(() => {
  const t = docText(), o = PV.caret?.offset, cd = PV.cd;
  // (where the caret is drawn: its element, in the page's units -- an opened empty line moves it)
  let vy = null;
  if (cd && PV.caretEl && PV.caretEl.style.display !== 'none') {
    const el = pgEl(cd.p), r = PV.caretEl.getBoundingClientRect(), R = el.getBoundingClientRect(), pg = pageNow(PV.hashes[cd.p]);
    vy = (r.top + r.height / 2 - R.top) * pg.w / el.clientWidth;
  }
  return {o, len: t.length, cd: cd && {p: cd.p, x: cd.x, v: vy ?? cd.v, y0: cd.y0, y1: cd.y1, virt: !!cd.virt, raw: cd.v},
    gap: PV.gap ? PV.gap.dy : 0, gi: (() => { const g = o == null ? null : (typeof caretGap === 'function' ? caretGap : paraGap)(t, o); return g ? {i: g.i, n: g.n} : null; })(), ctx: o == null ? null : t.slice(Math.max(0, o - 30), o) + '|' + t.slice(o, o + 30)};
});

async function sweep(browser, tpl) {
  const page = await (await browser.newContext({viewport: {width: 1400, height: 1000}})).newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.goto(url.href);
  await page.locator('#lpnew').click();
  await page.locator(`input[name=lpt][value="${tpl}"]`).check();
  await page.locator('#lpname').fill('Sweep ' + tpl);
  await page.locator('#lpmake').click();
  await settled(page); await page.waitForTimeout(3500); await settled(page);
  const orig = await page.evaluate(() => docText());
  // the lines: per page, per line of words, its first word's start and last word's end (page units)
  const lines = await page.evaluate(() => {
    const out = [];
    for (let p = 1; p <= PV.pages; p++) {
      const pg = pageNow(PV.hashes[p]); if (!pg) continue;
      const ws = pageWords(pg), al = alignPage(pg), by = new Map();
      ws.forEach((w, k) => { if (al[k] < 0) return; let L = by.get(w.line); if (!L) by.set(w.line, L = []); L.push(w); });
      for (const [ln, L] of by) {
        const a = L[0], b = L[L.length - 1];
        out.push({p, ln, side: 'end', x: b.x1, y: (b.y0 + b.y1) / 2, w: L.map((w) => w.t).join(' ').slice(0, 40)});
        out.push({p, ln, side: 'start', x: a.x0, y: (a.y0 + a.y1) / 2, w: L.map((w) => w.t).join(' ').slice(0, 40)});
      }
    }
    return out;
  });
  const bad = [];
  let n = 0;
  for (const L of lines.slice(0, MAXPOS)) {
    n++;
    if (await page.evaluate(() => docText()) !== orig) {
      await page.evaluate((t) => { S.view.dispatch({changes: {from: 0, to: S.view.state.doc.length, insert: t}}); }, orig);
      await settled(page).catch(() => {});
    }
    const pt = await page.evaluate((L) => {
      const pg = pageNow(PV.hashes[L.p]); if (!pg) return null;
      const el = pgEl(L.p), s = el.clientWidth / pg.w, box = document.querySelector('#pages');
      box.scrollTop = Math.max(0, el.offsetTop + L.y * s - 400);
      const r = el.getBoundingClientRect();
      return {x: r.left + L.x * s + (L.side === 'end' ? -1 : 1), y: r.top + L.y * s};
    }, L);
    if (!pt) continue;
    await page.mouse.click(pt.x, pt.y);
    await page.waitForTimeout(60);
    await page.keyboard.press(L.side === 'end' ? 'End' : 'Home');
    await page.waitForTimeout(60);
    const s0 = await state(page);
    if (!s0.cd) continue;
    const where = `${tpl} p${L.p} ${L.side} of "${L.w}"`;
    const enter = async (prev, step, mayStay) => {
      await page.keyboard.press('Enter');
      await settled(page).catch(() => {});
      await page.waitForTimeout(80);
      const s = await state(page);
      if (s.len === prev.len) return {s, refused: true};
      if (!s.cd) { bad.push({where, step, why: 'no caret', ctx: s.ctx}); return null; }
      const lh = prev.cd.y1 - prev.cd.y0, moved = s.cd.p !== prev.cd.p || Math.abs(s.cd.v - prev.cd.v) > 0.3 * lh || Math.abs(s.cd.x - prev.cd.x) > lh;
      if (!moved && !mayStay) { bad.push({where, step, why: 'stuck', before: prev.ctx, ctx: s.ctx, v0: prev.cd.v, v: s.cd.v}); return null; }
      return {s, moved};
    };
    // (Enter at a wrapped line's start: that line already starts there -- the next Enter must move)
    const r1 = await enter(s0, 'Enter1', L.side === 'start');
    if (!r1 || r1.refused) continue;
    const s1 = r1.s;
    // (where the text before the caret is: when it moves too, TeX set the page anew -- a column
    // stretched, a float moved --, nothing to check the letter against)
    const anchor = () => page.evaluate((o) => {
      let best = null;
      for (let p = 1; p <= PV.pages; p++) {
        const pg = pageNow(PV.hashes[p]); if (!pg) continue;
        for (const st of pageStops(pg)) if (st.o < o && (!best || st.o > best.o)) best = {o: st.o, p, v: st.v};
      }
      return best;
    }, s1.o - 1);
    const an0 = await anchor();
    // a letter typed: where the caret was
    await page.keyboard.type('Q');
    await settled(page).catch(() => {});
    await page.waitForTimeout(80);
    const s3 = await state(page);
    const hasQ = await page.evaluate((o) => docText()[o] === 'Q', s1.o);
    if (!hasQ) { bad.push({where, step: 'type', why: 'Q not typed at the caret', ctx: s1.ctx}); continue; }
    // (the caret with the text after empty paragraphs: typed into that text, they are gone -- TeX sets none)
    const an1 = await anchor();
    if (s1.gi && s1.gi.i > s1.gi.n) {}
    else if (an0 && an1 && (an0.p !== an1.p || Math.abs(an0.v - an1.v) > 0.3 * (s1.cd.y1 - s1.cd.y0))) {}
    else if (!s3.cd) bad.push({where, step: 'type', why: 'no caret after typing', ctx: s3.ctx});
    else if (s3.cd.p !== s1.cd.p || Math.abs(s3.cd.v - s1.cd.v) > 1.2 * (s1.cd.y1 - s1.cd.y0))
      bad.push({where, step: 'type', why: 'typed letter not on the caret line', caretV: s1.cd.v, afterV: s3.cd.v, p0: s1.cd.p, p1: s3.cd.p, ctx: s1.ctx});
    await page.keyboard.press('Backspace');
    await settled(page).catch(() => {});
    await page.waitForTimeout(80);
    let prev = await state(page);
    if (prev.o !== s1.o) { bad.push({where, step: 'Backspace', why: 'caret not back', ctx: prev.ctx, was: s1.ctx}); continue; }
    for (const step of ['Enter2', 'Enter3']) {
      const r = await enter(prev, step, false);
      if (!r || r.refused) break;
      prev = r.s;
    }
  }
  await page.context().close();
  return {tpl, n, bad, errs};
}

(async () => {
  const browser = await chromium.launch();
  const queue = tpls.slice(), results = [];
  await Promise.all(Array.from({length: PAR}, async () => {
    for (let t; (t = queue.shift());) {
      try { const r = await sweep(browser, t); results.push(r); console.log(`${t}: ${r.n} positions, ${r.bad.length} bad${r.errs.length ? ', errors ' + r.errs.length : ''}`); for (const b of r.bad) console.log('  ' + JSON.stringify(b)); for (const e of r.errs.slice(0, 3)) console.log('  pageerror ' + e); }
      catch (e) { console.log(`${t}: FAILED ${e.message.split('\n')[0]}`); }
    }
  }));
  await browser.close();
  const nBad = results.reduce((n, r) => n + r.bad.length + r.errs.length, 0), failed = tpls.length - results.length;
  console.log(nBad || failed ? 'FAIL ' + nBad + ' stuck or misplaced, ' + failed + ' templates not run' : 'PASS Enter moves the caret everywhere in ' + results.length + ' templates');
  process.exit(nBad || failed ? 1 : 0);
})();
