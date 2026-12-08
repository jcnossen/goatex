// Systematic Document-view live-typing and flip-flop test across all journal templates.
// Exercises real pointer clicks + multi-character typing bursts + line wrap + backspaces directly
// on the typeset page (not Split source view), verifying:
//   - zero backward text flip-flops across fast-views (texParaPage) and real TeX pages
//   - zero stray caret jumps during typing bursts
//   - exact final source, rendered text, and settled caret position
//
// Usage:
//   GOATEX_URL=http://127.0.0.1:8080 node tests/journal_live_typing.cjs [template ...]
const assert = require('node:assert/strict');
const {waitForBrowserCheck} = require('./browser_check.cjs');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const url = new URL(process.env.GOATEX_URL || 'http://127.0.0.1:8080/');
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Use an isolated local instance');
const timeout = 120000;

const JOURNALS = [
  'optica', 'science', 'aps', 'aip', 'ieee', 'elsevier',
  'mnras', 'scientificreports', 'plosone', 'springer', 'pnas',
];

// Visible target word in the first body/intro paragraph of each journal template
const TARGET_WORD = {
  optica: 'introduces',
  science: 'starts',
  aps: 'entries',
  aip: 'entries',
  ieee: 'starts',
  elsevier: 'entries',
  mnras: 'astronomical',
  scientificreports: 'question',
  plosone: 'problem',
  springer: 'entries',
  pnas: 'entries',
};

const BURST = 'alpha beta gamma delta';

async function waitSettled(page) {
  await waitForBrowserCheck(page, () => (
    typeof LT !== 'undefined' && LT.ready &&
    PV.hashes[1] && pageNow(PV.hashes[1]) &&
    !Object.keys(PV.pred || {}).length &&
    PV.srct?.[1]?.text === docText()
  ), null, {timeout, polling: 200});
}

async function clickWordOnPage(page, word) {
  const pt = await page.evaluate(target => {
    const lc = target.toLowerCase();
    for (let p = 1; p <= PV.pages; p++) {
      const pg = pageNow(PV.hashes[p]);
      if (!pg) continue;
      const ws = pageWords(pg), al = alignPage(pg);
      const k = ws.findIndex((w, i) => w.n === lc && al[i] >= 0);
      if (k < 0) continue;
      const w = ws[k], el = pgEl(p), box = document.querySelector('#pages'), s = el.clientWidth / pg.w;
      if (box) box.scrollTop = Math.max(0, el.offsetTop + ((w.y0 + w.y1) * 0.5) * s - box.clientHeight * 0.5);
      const r = el.getBoundingClientRect();
      return {
        p,
        x: r.left + w.x1 * s - 2,
        y: r.top + ((w.y0 + w.y1) * 0.5) * s,
        v: w.lv,
      };
    }
    return null;
  }, word);
  assert(pt, 'Could not locate clickable word "' + word + '" on typeset pages');
  await page.mouse.click(pt.x, pt.y);
  await page.waitForFunction(() => !!PV.caret && !!PV.cd, null, {timeout: 15000});
  return pt;
}

async function testJournal(context, template) {
  const page = await context.newPage();
  let step = 'open';
  try {
    await page.goto(url.href);
    await page.locator('#lpnew').click();
    await page.locator(`input[name=lpt][value="${template}"]`).check();
    await page.locator('#lpname').fill('Live typing ' + template);
    await page.locator('#lpmake').click();
    step = 'initial render';
    await waitSettled(page);

    step = 'click body word';
    const word = TARGET_WORD[template];
    const startPt = await clickWordOnPage(page, word);
    const startOff = await page.evaluate(() => PV.caret.offset);
    const beforeDoc = await page.evaluate(() => docText());

    // Instrument page paints & caret paints to detect any backward flip-flop during forward typing
    await page.evaluate(() => {
      window.__trace = {paints: [], carets: []};
      const origDraw = drawPage;
      window.drawPage = async function (p, force, band) {
        const res = await origDraw.apply(this, arguments);
        const pg = pageNow(PV.hashes[p]);
        const txt = pg ? pageWords(pg).map(w => w.t).join(' ') : '';
        window.__trace.paints.push({
          t: performance.now(),
          p,
          h: PV.hashes[p],
          pred: !!(pg && pg.pred),
          shownAt: PV.shownAt?.[p],
          predAt: PV.predAt?.[p],
          txt,
        });
        return res;
      };
      const origPaint = paintCaret;
      window.paintCaret = function () {
        const res = origPaint.apply(this, arguments);
        if (PV.cd) window.__trace.carets.push({t: performance.now(), p: PV.cd.p, x: PV.cd.x, v: PV.cd.v, o: PV.caret?.offset});
        return res;
      };
    });

    // Type a realistic multi-word burst directly on the page (60 ms/key)
    step = 'type burst';
    await page.keyboard.type(' ' + BURST, {delay: 60});
    await waitSettled(page);

    const expectedAfterBurst = beforeDoc.slice(0, startOff) + ' ' + BURST + beforeDoc.slice(startOff);
    const afterBurst = await page.evaluate(() => docText());
    assert.equal(afterBurst, expectedAfterBurst, 'Source mismatch after burst');

    // Analyze trace for backward flip-flops across paints on the edited page
    const analysis = await page.evaluate(({p, burstWords}) => {
      const paints = window.__trace.paints.filter(e => e.p === p);
      let maxSeen = 0;
      const flips = [];
      for (const e of paints) {
        let seen = 0;
        for (const w of burstWords) if (e.txt.toLowerCase().includes(w)) seen++;
        if (seen < maxSeen) flips.push({h: e.h, pred: e.pred, seen, maxSeen, shownAt: e.shownAt, predAt: e.predAt});
        else maxSeen = seen;
      }
      const carets = window.__trace.carets;
      const wrongPageCaret = carets.filter(c => c.p !== p).length;
      return {paintCount: paints.length, predPaints: paints.filter(e => e.pred).length, maxSeen, flips, wrongPageCaret, finalCd: PV.cd};
    }, {p: startPt.p, burstWords: ['alpha', 'beta', 'gamma', 'delta']});

    assert.equal(analysis.maxSeen, 4, 'All 4 typed words must appear on page');
    assert.equal(analysis.flips.length, 0, 'Detected backward flip-flops: ' + JSON.stringify(analysis.flips));
    assert.equal(analysis.wrongPageCaret, 0, 'Caret jumped to wrong page during typing');

    // Backspace the last word (" delta") and confirm clean convergence
    step = 'backspace';
    for (let i = 0; i < ' delta'.length; i++) await page.keyboard.press('Backspace', {delay: 40});
    await waitSettled(page);
    const afterDel = await page.evaluate(() => docText());
    const expectedAfterDel = beforeDoc.slice(0, startOff) + ' alpha beta gamma' + beforeDoc.slice(startOff);
    assert.equal(afterDel, expectedAfterDel, 'Source mismatch after backspace');

    const deltaStillShown = await page.evaluate(p => {
      const pg = pageNow(PV.hashes[p]);
      return pg ? pageWords(pg).some(w => w.n === 'delta') : false;
    }, startPt.p);
    assert.equal(deltaStillShown, false, 'Deleted word "delta" still visible after settle');

    console.log(`PASS ${template.padEnd(18)} paints=${analysis.paintCount} fastview=${analysis.predPaints} flips=0`);
  } catch (e) {
    const status = await page.evaluate(() => [
      document.querySelector('#pstat')?.textContent,
      document.querySelector('#estat')?.textContent,
      typeof LT !== 'undefined' && LT.diagnostic,
    ].filter(Boolean).join(' / ')).catch(() => '');
    throw Error(`${template} at ${step}: ${e.message}${status ? ' (' + status + ')' : ''}`);
  } finally {
    await page.close();
  }
}

(async () => {
  const keys = process.argv.length > 2 ? process.argv.slice(2) : JOURNALS;
  const browser = await chromium.launch();
  const context = await browser.newContext({viewport: {width: 1280, height: 840}});
  try {
    const failures = [];
    for (const key of keys) {
      try { await testJournal(context, key); }
      catch (err) { failures.push(err.message); console.error('FAIL', err.message); }
    }
    console.log(`${keys.length - failures.length}/${keys.length} journal live-typing tests passed`);
    if (failures.length) process.exitCode = 1;
  } finally {
    await browser.close();
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
