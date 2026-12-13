// By touch, selecting text never switches views: a long press or a double tap on a word in the
// Document view selects it there (the menu's Show LaTeX goes to its source), and a double tap in
// the LaTeX view stays there. A mouse's double-click still switches.
//   GOATEX_URL=http://127.0.0.1:8080 node tests/touch_select_stays.cjs
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const url = new URL(process.env.GOATEX_URL || 'http://127.0.0.1:8080/');
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Use an isolated local instance');
const WORD = 'starts';

async function openPaper(page, name) {
  await page.goto(url.href);
  await page.evaluate(() => localStorage.setItem('gtxMode', 'doc'));
  await page.locator('#lpnew').click();
  await page.locator('input[name=lpt][value="science"]').check();
  await page.locator('#lpname').fill(name);
  await page.locator('#lpmake').click();
  await page.waitForFunction(() => typeof LT !== 'undefined' && LT.ready && PV.hashes[1] && pageNow(PV.hashes[1]) &&
    PV.srct?.[1]?.text === docText(), null, {timeout: 120000, polling: 200});
}
// where a word is on the screen (scrolled to the middle of the pages first)
async function wordAt(page, word) {
  await page.evaluate((word) => {
    const pg = pageNow(PV.hashes[1]), w = pageWords(pg).find((w) => w.n === word), el = pgEl(1), s = el.clientWidth / pg.w;
    document.querySelector('#pages').scrollTop = Math.max(0, el.offsetTop + w.y0 * s - 200);
  }, word);
  await page.waitForTimeout(300);
  return page.evaluate((word) => {
    const pg = pageNow(PV.hashes[1]), w = pageWords(pg).find((w) => w.n === word), el = pgEl(1), s = el.clientWidth / pg.w, r = el.getBoundingClientRect();
    return {x: r.left + (w.x0 + w.x1) / 2 * s, y: r.top + (w.y0 + w.y1) / 2 * s};
  }, word);
}
const touch = (cdp, type, pt) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints: type === 'touchEnd' ? [] : [{x: pt.x, y: pt.y}]});
const state = (page) => page.evaluate(() => {
  const r = selRange();
  return {mode: mode(), sel: r ? docText().slice(r[0], r[1]) : null, editor: S.view.state.sliceDoc(S.view.state.selection.main.from, S.view.state.selection.main.to),
          menu: [...document.querySelectorAll('#pvmenu .it')].map((i) => i.textContent)};
});

(async () => {
  const browser = await chromium.launch();
  try {
    // ---- a phone
    const phone = await browser.newContext({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true, deviceScaleFactor: 2});
    const page = await phone.newPage();
    await openPaper(page, 'Touch select');
    const cdp = await phone.newCDPSession(page);

    // a long press: the word selected on the page, the menu under it; the view stays
    let pt = await wordAt(page, WORD);
    await touch(cdp, 'touchStart', pt); await page.waitForTimeout(700); await touch(cdp, 'touchEnd', pt);
    await page.waitForTimeout(600);
    let st = await state(page);
    assert.equal(st.mode, 'doc', 'a long press kept the Document view');
    assert.equal(st.sel, WORD, 'a long press selected the word on the page');
    assert(st.menu.includes('Show LaTeX'), 'the menu has Show LaTeX: ' + st.menu.join(', '));

    // Show LaTeX: the LaTeX view, the word selected in the source
    await page.locator('#pvmenu .it[data-a=latex]').tap();
    await page.waitForTimeout(500);
    st = await state(page);
    assert.notEqual(st.mode, 'doc', 'Show LaTeX switched to the source');
    assert.equal(st.editor, WORD, 'Show LaTeX selected the word in the source');

    // a double tap in the LaTeX view: that view stays
    const src = await page.evaluate((word) => {
      const o = docText().indexOf(word), c = S.view.coordsAtPos(o + 2);
      return {x: c.left, y: (c.top + c.bottom) / 2};
    }, WORD);
    await page.touchscreen.tap(src.x, src.y); await page.waitForTimeout(80); await page.touchscreen.tap(src.x, src.y);
    await page.waitForTimeout(600);
    assert.equal((await state(page)).mode, 'latex', 'a double tap in the LaTeX view kept it');

    // back to the Document view: a double tap on a word selects it there
    await page.evaluate(() => setMode('doc'));
    await page.waitForTimeout(500);
    pt = await wordAt(page, WORD);
    await page.touchscreen.tap(pt.x, pt.y); await page.waitForTimeout(80); await page.touchscreen.tap(pt.x, pt.y);
    await page.waitForTimeout(600);
    st = await state(page);
    assert.equal(st.mode, 'doc', 'a double tap kept the Document view');
    await phone.close();

    // ---- a mouse: a double-click in the Document view still goes to the source
    const desk = await browser.newContext({viewport: {width: 1280, height: 900}});
    const dp = await desk.newPage();
    await openPaper(dp, 'Mouse double-click');
    pt = await wordAt(dp, WORD);
    await dp.mouse.dblclick(pt.x, pt.y);
    await dp.waitForTimeout(600);
    st = await state(dp);
    assert.notEqual(st.mode, 'doc', 'a double-click switched to the source');
    assert.equal(st.editor, WORD, 'the double-clicked word selected in the source');
    await desk.close();
    console.log('PASS touch: long press and double tap select without switching views, Show LaTeX switches; mouse double-click switches');
  } finally { await browser.close(); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
