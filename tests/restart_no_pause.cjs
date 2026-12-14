// A new paper whose first run fetched TeX Live files: TeX starts again from scratch (localtex.js
// refetch). Typing goes on meanwhile: every letter typed while TeX restarts shows on the page as
// quickly as before and after it (the TeX that was running typesets until the new one has caught
// up), and no paint shows a reference as ?? again.
//   GOATEX_URL=http://127.0.0.1:8080 node tests/restart_no_pause.cjs
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const url = new URL(process.env.GOATEX_URL || 'http://127.0.0.1:8080/');
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Use an isolated local instance');
const MAX_LAG = 500;   // ms from a key to the first paint that shows it

(async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport: {width: 1280, height: 900}});
    await page.goto(url.href);
    await page.locator('#lpnew').click();
    await page.locator('input[name=lpt][value="science"]').check();
    await page.locator('#lpname').fill('Restart no pause');
    await page.evaluate(() => {
      window.__paints = [];
      const orig = drawPage;
      window.drawPage = async function (p) {
        const res = await orig.apply(this, arguments);
        const pg = pageNow(PV.hashes[p]);
        if (pg && p === 1) {
          const ws = pageWords(pg).map((w) => w.t);
          const i = ws.indexOf('Equation');
          window.__paints.push({t: performance.now(), q: ws.filter((w) => w === 'q').length, pred: !!pg.pred,
                                resolved: i < 0 || ws[i + 1] === '1'});
        }
        return res;
      };
    });
    await page.locator('#lpmake').click();
    // as soon as the first run's page is there: the cursor after "starts", before TeX restarts
    await page.waitForFunction(() => typeof LT !== 'undefined' && LT.ready && LT.coldDone && PV.hashes[1] && pageNow(PV.hashes[1]), null, {timeout: 120000});
    const pt = await page.evaluate(() => {
      const pg = pageNow(PV.hashes[1]), ws = pageWords(pg), al = alignPage(pg);
      const k = ws.findIndex((w, i) => w.n === 'starts' && al[i] >= 0);
      if (k < 0) return null;
      const w = ws[k], el = pgEl(1), box = document.querySelector('#pages'), s = el.clientWidth / pg.w;
      if (box) box.scrollTop = Math.max(0, el.offsetTop + ((w.y0 + w.y1) * 0.5) * s - box.clientHeight * 0.5);
      const r = el.getBoundingClientRect();
      return {x: r.left + w.x1 * s - 2, y: r.top + ((w.y0 + w.y1) * 0.5) * s};
    });
    assert(pt, 'no "starts" on page 1');
    await page.mouse.click(pt.x, pt.y);
    await page.waitForFunction(() => !!PV.caret && !!PV.cd, null, {timeout: 15000});
    // (the caret at the end of the word: a typed " q" is a word of its own)
    await page.evaluate(() => { const o = PV.caret.offset, t = docText(); let e = o; while (/[a-z]/.test(t[e])) e++; if (e !== o) S.view.dispatch({selection: {anchor: e}}); });
    const starts0 = await page.evaluate(() => GTX.trace.filter((e) => e.kind === 'local-start').length);
    assert.equal(starts0, 1, 'TeX restarted before typing began: the test cannot see the restart');
    // " q" every 200 ms (a key every 100 ms) until 3 s after TeX started again
    const keys = [];
    let restartAt = null;
    for (let n = 1; n <= 150; n++) {
      await page.keyboard.type(' ');
      await page.waitForTimeout(100);
      keys.push({n, t: await page.evaluate(() => performance.now())});
      await page.keyboard.type('q');
      await page.waitForTimeout(100);
      if (restartAt === null) restartAt = await page.evaluate(() => {
        const e = GTX.trace.filter((x) => x.kind === 'local-start')[1];
        return e ? performance.now() : null;
      });
      else if (keys[keys.length - 1].t - restartAt > 3000) break;
    }
    assert(restartAt !== null, 'TeX did not start again while typing');
    await page.waitForTimeout(2000);
    const paints = await page.evaluate(() => window.__paints);
    // (the time of the q key: just before the entry was made; its paint: the first with n q's)
    const lag = keys.map((k) => {
      const kt = k.t - 100;
      const p = paints.find((e) => e.t >= kt && e.q >= k.n);
      return {n: k.n, at: Math.round(kt - restartAt), lag: p ? Math.round(p.t - kt) : Infinity};
    });
    const worst = lag.reduce((a, b) => (b.lag > a.lag ? b : a));
    const slow = lag.filter((l) => l.lag > MAX_LAG);
    const back = paints.slice(paints.findIndex((e) => e.resolved)).filter((e) => !e.resolved);
    if (process.env.DEBUG) {
      const tr = await page.evaluate(() => GTX.trace.filter((e) => /local|swap|reply|para/.test(e.kind)).map((e) => e.kind + (e.run !== undefined ? ':' + e.run : '') + '@' + Math.round(e.t)));
      console.log('BACK', JSON.stringify(back), 'TRACE', tr.join(' '));
    }
    console.log(`${keys.length} letters, restart at key ${lag.findIndex((l) => l.at >= 0) + 1}; worst ${worst.lag} ms (key ${worst.n}, ${worst.at} ms from the restart)`);
    assert.equal(slow.length, 0, `letters shown more than ${MAX_LAG} ms late: ${JSON.stringify(slow)}`);
    assert.equal(back.length, 0, `${back.length} page 1 paints showed a reference as ?? again`);
    // (the restarted TeX took over, the edits since its start typeset by it)
    const swap = await page.evaluate(() => GTX.trace.find((e) => e.kind === 'local-swap'));
    if (swap) console.log('restarted TeX took over:', JSON.stringify(swap));
    if (process.env.DEBUG) console.log(await page.evaluate(() => JSON.stringify({sh: LT.sh && {ready: !!LT.sh.ready, cold: LT.sh.cold, top: LT.sh.top, first: LT.sh.first, sent: LT.sh.sent,
      msgs: LT.sh.msgs.map((m) => m.type + (m.run !== undefined ? ':' + m.run : '')).join(' ')}, shown: LT.lastPageRun, seq: LT.seq,
      marks: GTX.trace.filter((e) => /local/.test(e.kind)).map((e) => e.kind + '@' + Math.round(e.t))})));
    const final = await page.evaluate(() => docText());
    assert.equal((final.match(/ q/g) || []).length, keys.length, 'the source has all the typed letters');
    console.log('PASS typing goes on while TeX restarts');
  } finally { await browser.close(); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
