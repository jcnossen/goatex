// End-to-end Playwright test for comments shown over the document (no side panel):
// - Creating comments on selected text in a card at the selection (.goatex/comments.json, page
//   highlight, folded margin marker)
// - Unfolding a thread from its marker and replying via parent_id
// - Live re-anchoring when editing text above/around comments AND reverting on Ctrl+Z Undo
// - Resolving/reopening, the source overlay in Split mode, persistence across reload, jumpTo
// - Cropped browser figure capture via GTXAgent.answerFigure
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = process.env.GOATEX_URL || 'http://127.0.0.1:18975';

const SOURCE = [
  '\\documentclass{article}',
  '\\usepackage{graphicx}',
  '\\begin{document}',
  'Introductory paragraph before anything else.',
  '',
  'Second paragraph contains target phrase alpha beta gamma for review.',
  '',
  '\\begin{figure}[h]',
  '\\centering',
  '\\includegraphics[width=2in]{figures/demo.png}',
  '\\caption{Demo blue rectangle.}',
  '\\label{fig:demo}',
  '\\end{figure}',
  '',
  'Third paragraph wraps up the section cleanly.',
  '\\end{document}',
].join('\n');

async function readCommentsJson(page, id) {
  return page.evaluate(async (id) => {
    const raw = await LP.readFile(id, '.goatex/comments.json');
    return raw ? JSON.parse(new TextDecoder().decode(raw)) : null;
  }, id);
}

async function run() {
  const browser = await chromium.launch({headless: true});
  try {
    const context = await browser.newContext({viewport: {width: 1400, height: 900}});
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await page.goto(url);
    const id = await page.evaluate(async (src) => {
      localStorage.setItem('gtxMode', 'doc');
      localStorage.removeItem('gtxCmtHide');
      localStorage.setItem('gtxCommentUser', 'Alice');
      const cv = document.createElement('canvas');
      cv.width = 120; cv.height = 60;
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#2266aa'; ctx.fillRect(0, 0, 120, 60);
      const blob = await new Promise((r) => cv.toBlob(r, 'image/png'));
      const pngBytes = new Uint8Array(await blob.arrayBuffer());
      const id = await LP.create('Comments E2E', [
        {path: 'main.tex', data: new TextEncoder().encode(src)},
        {path: 'figures/demo.png', data: pngBytes},
      ]);
      go('local:' + id, 'main.tex');
      return id;
    }, SOURCE);

    await page.waitForFunction(() => LT.ready && LT.coldDone && PV.hashes[1] && pageNow(PV.hashes[1]), null, {timeout: 120000});

    // Ensure .goatex/comments.json is hidden from sidebar file tree
    assert.equal(await page.locator('.side .f', {hasText: 'comments.json'}).count(), 0);

    // 1. In Document mode, select "target phrase" and add a comment via the ribbon Comment button
    await page.evaluate(() => {
      const txt = S.view.state.doc.toString();
      const from = txt.indexOf('target phrase');
      const to = from + 'target phrase'.length;
      PV.anchor = from;
      setCaret(to, 1, true);
    });
    await page.locator('#addcmt').click();
    // (no side panel: the new comment's card opens over the page, at the selection)
    assert.equal(await page.locator('#cmtpanel').count(), 0);
    const newText = page.locator('.pg .cmtcard.new textarea');
    await newText.waitFor({state: 'visible'});
    assert.equal(await page.locator('.pg .cmtcard.new .cmtuser').inputValue(), 'Alice');
    await newText.fill('Tighten this wording before submission.');
    await page.locator('.pg .cmtcard.new button[type="submit"]').click();

    // posted: folded to its marker
    await page.waitForFunction(() => document.querySelectorAll('.cmtcard').length === 0 && document.querySelectorAll('.pg .cmtpin').length === 1);
    await page.evaluate(() => Comments.flush());

    let data = await readCommentsJson(page, id);
    assert(data && Array.isArray(data.comments) && data.comments.length === 1, 'comments.json should hold 1 comment');
    const root = data.comments[0];
    assert.equal(root.parent_id, null);
    assert.equal(root.user, 'Alice');
    assert.equal(root.text, 'Tighten this wording before submission.');
    assert.equal(root.status, 'open');
    assert.equal(root.file, 'main.tex');
    assert.equal(root.start_line, 6);
    assert.equal(root.end_line, 6);
    assert.equal(root.quote, 'target phrase');
    assert.equal(SOURCE.slice(root.from, root.to), 'target phrase');

    // Page highlight and margin pin should be rendered on page 1
    await page.waitForFunction(() => document.querySelectorAll('.pg .cmthl').length >= 1 && document.querySelectorAll('.pg .cmtpin').length === 1);
    assert.equal(await page.locator('#cmtbadge').innerText(), '1');

    // 2. Unfold the thread from its marker, add a reply linked via parent_id
    await page.locator(`.pg .cmtpin[data-cid="${root.id}"]`).click();
    const replyBox = page.locator(`.pg .cmtcard .cmtreplyform[data-parent="${root.id}"] textarea`);
    await replyBox.fill('Good catch, will revise.');
    await replyBox.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('.cmtcard .cmtmsg.rep').length === 1);
    await page.evaluate(() => Comments.flush());

    data = await readCommentsJson(page, id);
    assert.equal(data.comments.length, 2);
    const reply = data.comments.find((c) => c.parent_id === root.id);
    assert(reply, 'reply should reference root id via parent_id');
    assert.equal(reply.user, 'Alice');
    assert.equal(reply.text, 'Good catch, will revise.');

    // 3. Switch to Split mode and insert 3 lines ABOVE line 5 -> live line-number update!
    await page.locator('#vsplit').click();
    await page.waitForSelector('#cm .cm-content', {state: 'visible'});
    await page.evaluate(() => {
      const doc = S.view.state.doc.toString();
      const pos = doc.indexOf('Introductory paragraph');
      S.view.dispatch({changes: {from: pos, to: pos, insert: '% inserted 1\n% inserted 2\n% inserted 3\n'}});
    });
    await page.evaluate(() => Comments.flush());

    data = await readCommentsJson(page, id);
    let updatedRoot = data.comments.find((c) => c.id === root.id);
    assert.equal(updatedRoot.start_line, 9, 'comment start_line must shift from 6 to 9 live on edit');
    assert.equal(updatedRoot.end_line, 9);
    const curText = await page.evaluate(() => S.view.state.doc.toString());
    assert.equal(curText.slice(updatedRoot.from, updatedRoot.to), 'target phrase');
    // (Split: the comment over the source too -- its highlight and marker)
    await page.waitForFunction(() => document.querySelectorAll('.cmtsrc .cmthl').length >= 1 && document.querySelectorAll('.cmtsrc .cmtpin').length === 1);

    // 4. Undo (Ctrl+Z) -> comment line must revert cleanly back to line 6!
    await page.evaluate(() => CM.undo(S.view));
    await page.evaluate(() => Comments.flush());
    data = await readCommentsJson(page, id);
    updatedRoot = data.comments.find((c) => c.id === root.id);
    assert.equal(updatedRoot.start_line, 6, 'comment start_line must revert to 6 on undo');
    assert.equal(updatedRoot.quote, 'target phrase');

    // 5. Resolve & reopen workflow (a resolved comment: a faint marker, no highlight)
    await page.waitForFunction(() => document.querySelectorAll('.pg .cmtpin').length === 1);
    if (!(await page.locator('.pg .cmtcard').count())) await page.locator(`.pg .cmtpin[data-cid="${root.id}"]`).click();
    await page.locator('.pg .cmtcard [data-act="resolve"]').click();
    await page.waitForFunction(() => document.querySelectorAll('.cmtcard').length === 0);
    await page.evaluate(() => Comments.flush());
    data = await readCommentsJson(page, id);
    assert.equal(data.comments.find((c) => c.id === root.id).status, 'resolved');
    assert.equal(await page.locator('.pg .cmthl').count(), 0, 'resolved comment highlight should clear');
    assert.equal(await page.locator('.pg .cmtpin.resolved').count(), 1, 'resolved comment keeps a faint marker');

    await page.locator(`.pg .cmtpin[data-cid="${root.id}"]`).click();
    await page.locator('.pg .cmtcard [data-act="reopen"]').click();
    await page.waitForFunction(() => document.querySelectorAll('.pg .cmthl').length >= 1);
    await page.evaluate(() => Comments.flush());

    // 6. Reload page and verify comments + replies persist from .goatex/comments.json
    await page.reload();
    await page.waitForFunction(() => LT.ready && LT.coldDone && PV.hashes[1] && Comments.getState().loaded, null, {timeout: 120000});
    await page.waitForFunction(() => document.querySelectorAll('.cmtpin').length >= 1);
    data = await readCommentsJson(page, id);
    assert.equal(data.comments.length, 2);
    assert.equal(data.comments.find((c) => c.id === root.id).start_line, 6);

    // 7. jumpTo: the thread unfolded at its text
    await page.evaluate((cid) => Comments.jumpTo(cid), root.id);
    await page.waitForFunction(() => document.querySelectorAll('.cmtcard .cmtmsg').length === 2);
    assert.match(await page.locator('.cmtcard').innerText(), /Tighten this wording/);

    // 8. Verify browser-side cropped figure capture (GTXAgent.answerFigure) with the rendered figure
    await page.waitForFunction(() => PV.hashes.slice(1).some((h) => {
      const pg = pageNow(h);
      return pg && pg.imgs && pg.imgs.some((im) => String(im.path || '').includes('demo'));
    }), null, {timeout: 30000});

    const cropped = await page.evaluate(async () => {
      return await window.GTXAgent.answerFigure({
        kind: 'figure',
        width: 600,
        figure: {label: 'fig:demo', path: 'figures/demo.png', image_paths: ['figures/demo.png'], caption: 'Demo blue rectangle.'},
      });
    });
    assert(!cropped.error, 'answerFigure failed: ' + cropped.error);
    assert.equal(cropped.page, 1);
    assert(cropped.png && cropped.png.length > 100, 'answerFigure must return base64 PNG');
    assert(cropped.bbox && cropped.bbox.x1 > cropped.bbox.x0 && cropped.bbox.y1 > cropped.bbox.y0, 'answerFigure must return valid bbox');

    assert.deepEqual(errors, [], 'no uncaught page errors: ' + errors.join('; '));
    console.log('PASS comments_workflow.cjs (overlay cards and markers, Document + Split, live re-anchor, undo, replies, resolve, reload, figure crop)');
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
