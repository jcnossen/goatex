// The pages' right-click menu: its Insert submenu (by mouse, by keyboard, to the left at the window's
// right edge) and Add comment, there only while the comments are shown.
// Run against a local GOATeX instance with Playwright and its Chromium browser installed.
// Usage: GOATEX_URL=http://127.0.0.1:8080 node tests/page_menu.cjs
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = new URL(process.env.GOATEX_URL || 'http://127.0.0.1:8080/');
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Use an isolated local instance');
(async () => {
  const browser = await chromium.launch();
  const page = await (await browser.newContext({viewport: {width: 1280, height: 840}})).newPage();
  const errs = []; page.on('pageerror', e => errs.push(e.message));
  try {
    await page.goto(url.href);
    await page.locator('#lpnew').click();
    await page.locator('input[name=lpt][value="article"]').check();
    await page.locator('#lpname').fill('Menu test');
    await page.locator('#lpmake').click();
    await page.waitForFunction(() => LT.ready && PV.hashes[1] && pageNow(PV.hashes[1]) && pageWords(pageNow(PV.hashes[1])).some(w => w.n.length > 4), null, {timeout: 180000});
    // a word in running text on page 1
    const where = await page.evaluate(() => {
      const pg = pageNow(PV.hashes[1]), ws = pageWords(pg).filter(w => w.t && w.t.length > 5 && /^[a-z]+$/.test(w.t));
      const w = ws[Math.floor(ws.length / 2)];
      const el = pgEl(1), sc = document.querySelector('#pages'), k = el.clientWidth / pg.w;
      const middle = el.getBoundingClientRect().top + (w.y0 + w.y1) * k / 2;
      sc.scrollTop += middle - (sc.getBoundingClientRect().top + sc.clientHeight / 2);
      const r = el.getBoundingClientRect();
      return {x: r.left + (w.x0 + w.x1) * k / 2, y: r.top + (w.y0 + w.y1) * k / 2, t: w.t};
    });
    assert(where, 'word position');
    const open = async () => { await page.mouse.click(where.x, where.y, {button: 'right'}); await page.locator('#pvmenu').waitFor(); };
    const labels = () => page.$$eval('#pvmenu > .it', els => els.map(e => e.firstChild.textContent.trim()));
    // comments shown (default): Add comment present
    await page.evaluate(() => Comments.toggle(true));
    await open();
    let ls = await labels();
    console.log('top items (comments on):', ls.join(' | '));
    assert(ls.includes('Insert') && ls.includes('Add comment'));
    assert(!ls.includes('Insert reference…') && !ls.includes('Numbered list'));
    await page.locator('#pvmenu [data-a="insert"]').hover();
    await page.locator('#pvmenu .subm').waitFor({state: 'visible'});
    const sub = await page.$$eval('#pvmenu .subm .it', els => els.map(e => e.textContent.trim() + (e.classList.contains('off') ? ' (off)' : '')));
    console.log('submenu:', sub.join(' | '));
    // hover another item: submenu closes
    await page.locator('#pvmenu [data-a="copy"]').hover();
    assert.equal(await page.locator('#pvmenu .subm').isVisible(), false, 'submenu closes over another item');
    // keyboard: focus Insert, Right opens with first item focused, Left back
    await page.locator('#pvmenu [data-a="insert"]').focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate(() => document.activeElement.closest('.subm') !== null), true, 'Right: focus in submenu');
    await page.keyboard.press('ArrowDown');
    console.log('ArrowDown in submenu ->', await page.evaluate(() => document.activeElement.dataset.a));
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.a), 'insert', 'Left: back to Insert');
    assert.equal(await page.locator('#pvmenu .subm').isVisible(), false);
    // Add comment: the composer card
    await page.locator('#pvmenu [data-a="comment"]').click();
    await page.locator('.cmtcard textarea').waitFor({timeout: 5000});
    console.log('Add comment: card shown, textarea focused =', await page.evaluate(() => document.activeElement && document.activeElement.matches('.cmtcard textarea')));
    await page.keyboard.press('Escape');
    // comments hidden: no Add comment
    await page.evaluate(() => Comments.toggle(false));
    await open();
    ls = await labels();
    console.log('top items (comments off):', ls.join(' | '));
    assert(!ls.includes('Add comment'));
    await page.keyboard.press('Escape');
    // near the right edge: submenu to the left
    await page.evaluate(() => Comments.toggle(true));
    await page.mouse.click(where.x, where.y, {button: 'right'});
    await page.evaluate(() => { const m = document.querySelector('#pvmenu'); m.style.left = (innerWidth - m.offsetWidth - 4) + 'px'; });
    await page.locator('#pvmenu [data-a="insert"]').hover();
    const flip = await page.evaluate(() => { const m = document.querySelector('#pvmenu').getBoundingClientRect(), s = document.querySelector('#pvmenu .subm').getBoundingClientRect(); return {sub: [s.left, s.right], menu: [m.left, m.right], w: innerWidth}; });
    console.log('right edge:', JSON.stringify(flip));
    assert(flip.sub[1] <= flip.w && flip.sub[0] < flip.menu[0]);
    // Insert > Numbered list does it
    await page.locator('#pvmenu [data-a="ol"]').click();
    await page.waitForFunction(() => docText().includes('\\begin{enumerate}'), null, {timeout: 5000});
    console.log('Numbered list: inserted');
    assert.deepEqual(errs, []);
    console.log('PASS');
  } catch (e) { console.error('FAIL', e.message, errs); process.exitCode = 1; }
  finally { await browser.close(); }
})();
