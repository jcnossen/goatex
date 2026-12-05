// Browser regression for creating math from a page caret and finishing with the matching dollars.
// GOATEX_URL=http://localhost:8000 PLAYWRIGHT_MODULE=playwright node tests/formula_dollars.cjs
const assert = require('node:assert/strict');
const {waitForBrowserCheck} = require('./browser_check.cjs');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function main() {
  const b = await chromium.launch();
  try {
    const page = await b.newPage({viewport:{width:1100,height:860}});
    await page.goto(process.env.GOATEX_URL || 'http://localhost:8000');
    let source = '\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\n' +
      'Start here. Continue here. Type here. Comment here.\n\\end{document}\n';
    const project = await page.evaluate(async source => {
      const id = await LP.create('Dollar editing test', [{path:'main.tex', data:new TextEncoder().encode(source)}]);
      go('local:' + id, 'main.tex'); return id;
    }, source);
    await page.waitForFunction(source => LT.ready && LT.coldDone && PV.srct[1]?.text === source, source, {timeout:120000});
    const input = page.locator('.fbox.editing textarea');
    const examples = [
      {marker:'Start', delimiter:'$', body:'7+\\text{if $t>0$}', mobile:false},
      {marker:'Continue', delimiter:'$$', body:'7+\\text{cost \\$5 and $t>0$}', mobile:false},
      {marker:'Type', delimiter:'$$', body:'7+\\{x\\}', mobile:true},
      {marker:'Comment', delimiter:'$', body:'7 % $ inside comment\n+1', mobile:true}
    ];
    for (const {marker, delimiter, body, mobile} of examples) {
      // The starting caret is the only setup. Delimiters, formula source, line breaks and
      // following prose all use browser input; insertText exercises the no-keydown route.
      const offset = source.indexOf(marker) + marker.length;
      await page.evaluate(o => setCaret(o,1),offset);
      await page.keyboard.type(delimiter);
      await input.waitFor();
      for (const ch of body) {
        if (ch === '\n') await input.press('Shift+Enter');
        else if (mobile) await page.keyboard.insertText(ch);
        else await page.keyboard.type(ch);
      }
      assert.equal(await input.inputValue(),body,'Inner dollars stay in the formula');
      for (const ch of delimiter) {
        if (mobile) await page.keyboard.insertText(ch);
        else await page.keyboard.type(ch);
      }
      assert.equal(await input.count(),0,'The matching outer delimiter finishes editing');
      await page.keyboard.type('Next');
      const display = delimiter === '$$';
      const inserted = (display ? '\\[' : '\\(') + body + (display ? '\\]' : '\\)') + 'Next';
      source = source.slice(0,offset) + inserted + source.slice(offset);
      assert.equal(await page.evaluate(() => docText()),source,'Subsequent typing returns to prose');
      await page.waitForFunction(({source, digit}) => {
        // A newly fetched font can trigger a fresh worker and another compilation from scratch.
        const done = LT.seq === 0 ? LT.ready && LT.coldDone : document.querySelector('#pstat').textContent.startsWith('complete');
        const pg = pageNow(PV.hashes[1]);
        if (!done || LT.diagnostic || !pg || pg.pred || PV.srct[1]?.text !== source) return false;
        const sp = srcPg(pg);
        return pg.ops.some(op => op.t === 'g' && srcOff(sp,op) === digit && glyphInfo(pg.fonts[op.f],op.c)?.text === '7');
      }, {source,digit:offset + 2}, {timeout:30000});
      await waitForBrowserCheck(page, async ({project, expected}) => {
        const bytes = await LP.readFile(project, 'main.tex');
        return bytes != null && new TextDecoder().decode(bytes) === expected;
      }, {project, expected: source}, {timeout: 15000});
      console.log('PASS',marker,delimiter,mobile?'input':'keydown');
    }
  } finally { await b.close(); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
