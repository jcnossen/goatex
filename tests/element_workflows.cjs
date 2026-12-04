// Test the typeset page with mouse and keyboard events in a throwaway browser project.
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const source = String.raw`\documentclass{article}
\usepackage{natbib}
\begin{document}
Before.

$\sim$

After. See \cite{ref} and \LaTeX. Also $x^2+y$.

$\alpha$ $\beta$

A note \citep[see][p.~4]{ref,other}.

\begin{thebibliography}{9}
\bibitem[Smith(2020)]{ref} Example work.
\bibitem[Jones(2022)]{other} Further work.
\end{thebibliography}
\end{document}`;
async function point(page, token) {
  return page.evaluate(token => {
    const pg = pageNow(PV.hashes[1]), sp = srcPg(pg);
    const start = docText().indexOf(token);
    const op = pg.ops.find(op => op.t === 'g' && srcOff(sp, op) === start);
    if (!op) throw Error('Missing TeX glyph for ' + token);
    const k = pageScale(1), r = pgEl(1).getBoundingClientRect();
    const fd = pg.fonts[op.f], gi = glyphInfo(fd, op.c);
    return {x:r.left + (op.X + gi.a * op.sc / 2) * k,
      y:r.top + (op.Y + (gi.top + gi.bottom) * op.sc / 2) * k};
  }, token);
}
async function boxGeometry(page, editing) {
  const values = await page.evaluate(() => {
    const box = document.querySelector('.pg .fbox'), highlight = document.querySelector('.pg .fhl');
    const b = box.getBoundingClientRect(), h = highlight.getBoundingClientRect();
    return {distance: Math.abs(h.x + h.width / 2 - b.x - b.width / 2),
      gap:b.y - h.bottom, border:getComputedStyle(box).borderTopWidth};
  });
  assert(values.distance < 2 && values.gap >= 0, JSON.stringify(values));
  assert.equal(values.border !== '0px', editing);
}
async function main() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1040,height:850}});
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(process.env.GOATEX_URL || 'http://localhost:8000');
    await page.evaluate(async content => {
      const file = {path:'main.tex', data:new TextEncoder().encode(content)};
      const project = await LP.create('Element audit', [file]);
      go('local:' + project, file.path);
    }, source);
    await page.waitForFunction(() => LT.ready && PV.hashes[1] && pageNow(PV.hashes[1]), null, {timeout:120000});
    const sim = source.indexOf('\\sim'), simPoint = await point(page,'\\sim');
    const keyAt = async key => {
      const previous = await page.evaluate(() => PV.caret.offset);
      await page.keyboard.press(key);
      await page.waitForFunction(o => PV.caret.offset !== o, previous);
      return page.evaluate(() => PV.caret.offset);
    };
    for (const token of ['\\sim','\\cite{ref}','\\LaTeX','\\alpha','\\beta','\\citep[see][p.~4]{ref,other}']) {
      const {x,y} = await point(page,token);
      await page.mouse.move(x,y);
      await page.waitForFunction(t => PV.fb?.view?.textContent === t,token);
      await boxGeometry(page,false);
      await page.mouse.click(x,y);
      if (token.startsWith('\\cite')) {
        await page.waitForFunction(t => {
          const r = selRange();
          return r && docText().slice(...r) === t;
        },token);
      }
      await page.keyboard.press('Enter');
      const editor = page.locator('.fbox.editing textarea');
      await editor.waitFor();
      assert.equal(await editor.inputValue(),token);
      await boxGeometry(page,true);
      await editor.press('Escape');
      await page.mouse.move(10,10);
      console.log('PASS rendered preview, centered editor, Escape:',token);
    }

    await page.evaluate(o => setCaret(o,1),source.indexOf('Before.')+7);
    const right = [], left = [];
    for (let i=0; i<6; i++) right.push(await keyAt('ArrowRight'));
    for (let i=0; i<6; i++) left.push(await keyAt('ArrowLeft'));
    assert.deepEqual(right.slice(0,4),[sim-1,sim,sim+4,sim+5]);
    assert.deepEqual(left.slice(1,5),[sim+5,sim+4,sim,sim-1]);
    await page.evaluate(o => setCaret(o,1),source.indexOf('Before.'));
    assert.equal(await keyAt('ArrowDown'),sim-1);
    assert(await keyAt('ArrowDown') > sim+5);
    assert.equal(await keyAt('ArrowUp'),sim-1);
    await page.mouse.click(simPoint.x,simPoint.y);
    await page.waitForFunction(() => PV.fb?.view?.textContent === '\\sim');
    await page.keyboard.press('Enter');
    const editor = page.locator('.fbox.editing textarea');
    await editor.fill('\\approx');
    await editor.press('Enter');
    assert.equal(await page.evaluate(() => docText()),source.replace('\\sim','\\approx'));
    console.log('PASS independent paragraph caret stops and edit');

    const citation = '\\citep[see][p.~4]{ref,other}', replacement = '\\citep[p.~9]{other}';
    const citePoint = await point(page,citation);
    await page.mouse.move(citePoint.x,citePoint.y);
    await page.waitForFunction(t => PV.fb?.view?.textContent === t,citation);
    await page.keyboard.press('Enter');
    await editor.fill(replacement);
    await editor.press('Enter');
    assert.equal(await page.evaluate(() => docText()),source.replace('\\sim','\\approx').replace(citation,replacement));
    console.log('PASS editing a citation directly from pointer preview');

    const beforeInsert = await page.evaluate(() => docText());
    const insertAt = beforeInsert.indexOf('Before.') + 'Before'.length;
    await page.evaluate(o => setCaret(o,1), insertAt);
    await page.keyboard.press('Alt+=');
    await editor.fill('\\frac{a}{b}');
    await editor.press('Enter');
    assert.equal(await page.evaluate(() => docText()),
      beforeInsert.slice(0,insertAt) + '\\(\\frac{a}{b}\\)' + beforeInsert.slice(insertAt));
    console.log('PASS inserting a fresh inline fraction from the page');

    const examples = [
      ['\\verb|$x$|','x',null],['\\begin{verbatim}$sample$\\end{verbatim}','sample',null],
      ['Cash \\$ today','today',null],['$a % $ a comment\n+b$','b$','a % $ a comment\n+b'],
      ['$f(x) = 1 \\text{ if $x > 0$}$','f(x)','f(x) = 1 \\text{ if $x > 0$}'],
      ['\\begin{equation}\\begin{pmatrix}a&b\\end{pmatrix}\\end{equation}','a&','\\begin{pmatrix}a&b\\end{pmatrix}'],
    ];
    for (const [tex,needle,expected] of examples) {
      const actual = await page.evaluate(([s,at])=>{
        const span=mathSpan(s,s.indexOf(at));
        return span && s.slice(span.s,span.e);
      },[tex,needle]);
      assert.equal(actual,expected,tex);
    }
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
