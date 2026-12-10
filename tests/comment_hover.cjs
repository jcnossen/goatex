// Comments shown by hovering: the mouse over a comment's marker or its highlighted text shows its
// thread at once (no click); it folds again a moment after the mouse leaves, unless the mouse went
// into the card, the marker was clicked, or something is being typed in the card. On the pages and,
// in Split mode, over the source. Nothing while the comments are hidden.
// Run against a local GOATeX instance with Playwright and its Chromium browser installed.
// Usage: GOATEX_URL=http://127.0.0.1:8080 node tests/comment_hover.cjs
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = new URL(process.env.GOATEX_URL || 'http://127.0.0.1:8080/');
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Use an isolated local instance');

const SOURCE = [
  '\\documentclass{article}',
  '\\begin{document}',
  'Introductory paragraph before anything else, long enough to fill a line of running text on the page.',
  '',
  'Second paragraph contains target phrase alpha beta gamma for review.',
  '',
  'Third paragraph wraps up the section cleanly.',
  '\\end{document}',
].join('\n');

(async () => {
  const browser = await chromium.launch();
  const page = await (await browser.newContext({viewport: {width: 1400, height: 900}})).newPage();
  const errs = []; page.on('pageerror', e => errs.push(e.message));
  const cards = (sel = '.cmtcard') => page.locator(sel).count();
  const settle = (ms) => page.waitForTimeout(ms);
  try {
    await page.goto(url.href);
    await page.evaluate(async (src) => {
      localStorage.setItem('gtxMode', 'doc');
      localStorage.removeItem('gtxCmtHide');
      localStorage.setItem('gtxCommentUser', 'Alice');
      const id = await LP.create('Hover test', [{path: 'main.tex', data: new TextEncoder().encode(src)}]);
      go('local:' + id, 'main.tex');
    }, SOURCE);
    await page.waitForFunction(() => LT.ready && PV.hashes[1] && pageNow(PV.hashes[1]) && pageWords(pageNow(PV.hashes[1])).length > 10, null, {timeout: 180000});

    // a comment on "target phrase"
    await page.evaluate(() => {
      const from = S.view.state.doc.toString().indexOf('target phrase');
      PV.anchor = from; setCaret(from + 'target phrase'.length, 1, true);
      Comments.startNew();
    });
    await page.locator('.pg .cmtcard.new textarea').fill('Tighten this wording.');
    await page.locator('.pg .cmtcard.new button[type="submit"]').click();
    await page.waitForFunction(() => !document.querySelector('.cmtcard') && document.querySelector('.pg .cmtpin') && document.querySelector('.pg .cmthl[data-cid]'));

    const box = async (sel) => { const r = await page.locator(sel).first().boundingBox(); return {x: r.x + r.width / 2, y: r.y + r.height / 2}; };
    // somewhere plain on page 1: a word of the first paragraph
    const plain = await page.evaluate(() => {
      const pg = pageNow(PV.hashes[1]), el = pgEl(1), k = el.clientWidth / pg.w, r = el.getBoundingClientRect();
      const w = pageWords(pg).find(w => w.t === 'Introductory');
      return {x: r.left + (w.x0 + w.x1) * k / 2, y: r.top + (w.y0 + w.y1) * k / 2};
    });
    await page.mouse.move(plain.x, plain.y);
    await settle(200);
    assert.equal(await cards(), 0, 'no card over plain text');

    // 1. over the highlighted text: its card at once, nothing focused in it
    const hl = await box('.pg .cmthl[data-cid]');
    await page.mouse.move(hl.x, hl.y, {steps: 4});
    await page.waitForSelector('.pg .cmtcard', {timeout: 1000});
    assert.equal(await page.locator('.pg .cmtcard .cmttext').innerText(), 'Tighten this wording.');
    assert.equal(await page.evaluate(() => !!document.activeElement.closest('.cmtcard')), false, 'hover does not take the focus');
    assert.equal(await page.locator('.pg .cmthl.active').count() >= 1, true, 'its highlight marked');
    // ... and away: folded again
    await page.mouse.move(plain.x, plain.y, {steps: 4});
    await page.waitForFunction(() => !document.querySelector('.cmtcard'), null, {timeout: 2000});
    console.log('highlight hover: shown, then folded on leaving');

    // 2. over the marker, then into the card: it stays
    const pin = await box('.pg .cmtpin');
    await page.mouse.move(pin.x, pin.y, {steps: 4});
    await page.waitForSelector('.pg .cmtcard', {timeout: 1000});
    const card = await box('.pg .cmtcard .cmttext');
    await page.mouse.move(card.x, card.y, {steps: 6});
    await settle(900);
    assert.equal(await cards(), 1, 'the card stays while the mouse is in it');
    await page.mouse.move(plain.x, plain.y, {steps: 4});
    await page.waitForFunction(() => !document.querySelector('.cmtcard'), null, {timeout: 2000});
    console.log('marker hover: shown, kept while in the card, folded after');

    // 3. hovered, then the marker clicked: kept open after the mouse leaves
    await page.mouse.move(pin.x, pin.y, {steps: 4});
    await page.waitForSelector('.pg .cmtcard', {timeout: 1000});
    await page.mouse.click(pin.x, pin.y);
    await page.mouse.move(plain.x + 40, plain.y + 300, {steps: 4});
    await settle(900);
    assert.equal(await cards(), 1, 'a clicked marker keeps its card');
    // a click elsewhere on the page folds it, as before
    await page.mouse.click(plain.x, plain.y);
    await page.waitForFunction(() => !document.querySelector('.cmtcard'), null, {timeout: 2000});
    console.log('clicked marker: kept open; click elsewhere folds');

    // 4. something typed in a hovered card: it stays
    await page.mouse.move(hl.x, hl.y, {steps: 4});
    await page.waitForSelector('.pg .cmtcard', {timeout: 1000});
    const reply = await box('.pg .cmtcard .cmtreplyform textarea');
    await page.mouse.move(reply.x, reply.y, {steps: 6});
    await page.mouse.click(reply.x, reply.y);
    await page.keyboard.type('Half a reply');
    await page.mouse.move(plain.x + 40, plain.y + 300, {steps: 4});
    await settle(900);
    assert.equal(await cards(), 1, 'a card being typed in stays');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.cmtcard'), null, {timeout: 2000});

    // 5. comments hidden: hovering shows nothing
    await page.evaluate(() => Comments.toggle(false));
    await page.mouse.move(plain.x, plain.y);
    await page.mouse.move(hl.x, hl.y, {steps: 4});
    await settle(400);
    assert.equal(await cards(), 0, 'no cards while the comments are hidden');
    await page.evaluate(() => Comments.toggle(true));
    await page.mouse.move(plain.x, plain.y);

    // 6. Split mode: hovering the highlighted source shows the card over the source
    await page.locator('#vsplit').click();
    await page.waitForSelector('#cm .cm-content', {state: 'visible'});
    await page.waitForFunction(() => document.querySelector('.cmtsrc .cmthl[data-cid]'));
    const shl = await box('.cmtsrc .cmthl[data-cid]');
    await page.mouse.move(shl.x, shl.y, {steps: 4});
    await page.waitForSelector('.cmtsrc .cmtcard', {timeout: 1000});
    const line = await page.evaluate(() => { const r = S.view.coordsAtPos(S.view.state.doc.toString().indexOf('Third paragraph') + 3); return {x: r.left, y: (r.top + r.bottom) / 2}; });
    await page.mouse.move(line.x, line.y, {steps: 4});
    await page.waitForFunction(() => !document.querySelector('.cmtcard'), null, {timeout: 2000});
    console.log('source hover: shown, then folded');

    assert.deepEqual(errs, [], 'no page errors');
    console.log('comment_hover: OK');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exit(1); });
