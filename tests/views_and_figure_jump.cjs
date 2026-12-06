// Playwright E2E test for:
// - Ribbon LaTeX / Document / Split view modes (exact order, visibility, persistence)
// - Add reference hyperlink/chain-link SVG icon
// - Double-clicking a rendered figure in Split view -> selects figure definition in LaTeX pane
// - Double-clicking a rendered figure in Document view -> switches to LaTeX view & selects figure definition
// - Double-clicking inside LaTeX figure definition in Split view -> scrolls Document pane to the figure
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = process.env.GOATEX_URL || 'http://127.0.0.1:18975';

const FILLER = Array.from({length: 14}, (_, i) => `Filler paragraph ${i + 1} with enough text to push the figure lower down the page and source file.`).join('\n\n');
const SOURCE = [
  '\\documentclass{article}',
  '\\usepackage{graphicx}',
  '\\begin{document}',
  FILLER,
  '\\newpage',
  'Second page lead-in paragraph.',
  '',
  '\\begin{figure}[h]',
  '\\centering',
  '\\includegraphics[width=2.2in]{figures/target.png}',
  '\\caption{Target experimental measurement.}',
  '\\label{fig:target}',
  '\\end{figure}',
  '',
  'Final concluding paragraph after the figure.',
  '\\end{document}',
].join('\n');

async function figureCenter(page) {
  return page.evaluate(async () => {
    for (let n = 1; n <= PV.pages; n++) {
      const pg = await getPage(PV.hashes[n]);
      const op = pg?.imgs?.find((im) => String(im.path || '').includes('target'));
      if (!op) continue;
      const k = pageScale(n), g = pgEl(n), pane = document.querySelector('#pages');
      const coords = () => {
        const r = g.getBoundingClientRect();
        return {x: r.left + (op.h + op.w / 2) * k, y: r.top + (op.v - op.ht / 2) * k};
      };
      const pr = pane.getBoundingClientRect();
      pane.scrollTop += coords().y - pr.top - pr.height / 2;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return coords();
    }
    throw new Error('Target figure image not rendered');
  });
}

async function run() {
  const browser = await chromium.launch({headless: true});
  try {
    const context = await browser.newContext({viewport: {width: 1360, height: 860}});
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await page.goto(url);
    await page.evaluate(async (src) => {
      localStorage.setItem('gtxMode', 'doc');
      const cv = document.createElement('canvas');
      cv.width = 160; cv.height = 80;
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#cc5522'; ctx.fillRect(0, 0, 160, 80);
      const blob = await new Promise((r) => cv.toBlob(r, 'image/png'));
      const pngBytes = new Uint8Array(await blob.arrayBuffer());
      const id = await LP.create('View & Figure Jump', [
        {path: 'main.tex', data: new TextEncoder().encode(src)},
        {path: 'figures/target.png', data: pngBytes},
      ]);
      go('local:' + id, 'main.tex');
    }, SOURCE);

    await page.waitForFunction(() => LT.ready && LT.coldDone && PV.hashes.slice(1).some((h) => pageNow(h)?.imgs?.length), null, {timeout: 120000});

    // 1. Verify ribbon order: LaTeX / Document / Split
    const viewButtons = await page.locator('#vlatex, #vdoc, #vsplit').evaluateAll((els) => els.map((el) => ({id: el.id, text: el.textContent.trim()})));
    assert.deepEqual(viewButtons, [
      {id: 'vlatex', text: 'LaTeX'},
      {id: 'vdoc', text: 'Document'},
      {id: 'vsplit', text: 'Split'},
    ]);

    // Verify Add reference button uses the chain-link SVG icon (2 interlocking <path> links)
    const refSvgPaths = await page.locator('#addref svg path').count();
    assert.equal(refSvgPaths, 2, 'Add reference icon should have 2 chain-link paths');

    // 2. Test switching across LaTeX / Document / Split modes
    await page.locator('#vlatex').click();
    assert.equal(await page.evaluate(() => mode()), 'latex');
    assert.equal(await page.locator('.ed').isVisible(), true);
    assert.equal(await page.locator('.pv').isVisible(), false);

    await page.locator('#vsplit').click();
    assert.equal(await page.evaluate(() => mode()), 'split');
    assert.equal(await page.locator('.ed').isVisible(), true);
    assert.equal(await page.locator('.pv').isVisible(), true);

    // 3. Double-click figure in Split view -> stays in Split view & selects figure LaTeX definition
    const ptSplit = await figureCenter(page);
    await page.mouse.dblclick(ptSplit.x, ptSplit.y);
    await page.waitForFunction(() => {
      const s = S.view.state.selection.main;
      return S.view.state.doc.sliceString(s.from, s.to).includes('\\label{fig:target}');
    }, null, {timeout: 10000});
    assert.equal(await page.evaluate(() => mode()), 'split', 'Split mode stays in Split on figure dblclick');
    const selectedSplit = await page.evaluate(() => {
      const s = S.view.state.selection.main;
      return S.view.state.doc.sliceString(s.from, s.to);
    });
    assert(selectedSplit.startsWith('\\begin{figure}') && selectedSplit.endsWith('\\end{figure}'), 'should select full figure block');

    // 4. Double-click on LaTeX figure line in Split view after scrolling preview to top -> scrolls preview back down to figure
    await page.evaluate(() => { document.querySelector('#pages').scrollTop = 0; });
    const figLine = page.locator('.cm-content .cm-line').filter({hasText: '\\includegraphics'}).first();
    await figLine.scrollIntoViewIfNeeded();
    await figLine.dblclick();
    await page.waitForFunction(() => document.querySelector('#pages').scrollTop > 50, null, {timeout: 10000});

    // 5. Switch to full Document view & double-click figure -> jumps to LaTeX view with figure selected!
    await page.locator('#vdoc').click();
    assert.equal(await page.evaluate(() => mode()), 'doc');
    assert.equal(await page.locator('.ed').isVisible(), false);

    const ptDoc = await figureCenter(page);
    await page.mouse.dblclick(ptDoc.x, ptDoc.y);
    await page.waitForFunction(() => mode() === 'latex', null, {timeout: 10000});
    assert.equal(await page.locator('.ed').isVisible(), true);
    assert.equal(await page.locator('.pv').isVisible(), false);
    const selectedDoc = await page.evaluate(() => {
      const s = S.view.state.selection.main;
      return S.view.state.doc.sliceString(s.from, s.to);
    });
    assert(selectedDoc.startsWith('\\begin{figure}') && selectedDoc.includes('fig:target') && selectedDoc.endsWith('\\end{figure}'));

    assert.deepEqual(errors, [], 'no uncaught page errors: ' + errors.join('; '));
    console.log('PASS views_and_figure_jump.cjs (LaTeX/Document/Split, chain-link icon, figure dblclick in Split & Document, LaTeX dblclick sync)');
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
