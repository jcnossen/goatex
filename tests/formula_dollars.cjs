// Browser regression for creating math from a page caret and finishing with the matching dollars.
// GOATEX_URL=http://localhost:8000 PLAYWRIGHT_MODULE=playwright node tests/formula_dollars.cjs
const assert = require('node:assert/strict');
const {waitForBrowserCheck} = require('./browser_check.cjs');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

// Click the last glyph of the word instead of assigning PV.caret directly: setCaret
// can return while its page and font geometry is still loading on a cold public site.
async function clickAfterWord(page, marker, offset) {
  await page.waitForFunction(marker => {
    const pg = pageNow(PV.hashes[1]);
    return pg && !pg.pred && pgEl(1) && pageWords(pg).some(w => w.t === marker);
  }, marker);
  const point = await page.evaluate(marker => {
    const pg = pageNow(PV.hashes[1]), w = pageWords(pg).find(w => w.t === marker);
    const r = pgEl(1).getBoundingClientRect(), k = pageScale(1), n = w.nx.length - 1;
    return {x:r.left + (w.nx[n - 1] + .85 * (w.nx[n] - w.nx[n - 1])) * k,
      y:r.top + (w.y0 + w.y1) * k / 2};
  }, marker);
  await page.mouse.click(point.x,point.y);
  await page.waitForFunction(o => PV.caret?.offset === o && PV.cd && document.activeElement?.id === 'pkb',offset);
}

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
      await clickAfterWord(page,marker,offset);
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

    // A linked chapter edits its own source even though its document wrapper is in main.tex.
    const main = '\\documentclass{article}\n% \\begin{document} is an example\n\\input{preamble}\n\\begin{document}\n\\maketitle\n\\input{chapters/one}\n\\end{document}\n';
    const preamble = '\\title{Titleword}\n\\author{A. Writer}\n';
    const chapter = 'Chapterword finishes here.\n\\verb|$literal$| % comment: \\begin{document}\n\\verb|\\begin{document}|\n';
    const childPath = 'chapters/one.tex';
    const childProject = await page.evaluate(async ({main,preamble,chapter,childPath}) => {
      const enc = new TextEncoder();
      const id = await LP.create('Linked chapter', Object.entries({'main.tex':main,'preamble.tex':preamble,[childPath]:chapter})
        .map(([path,text])=>({path,data:enc.encode(text)})));
      go('local:' + id,'main.tex'); return id;
    }, {main,preamble,chapter,childPath});
    await page.waitForFunction(doc => S.file === 'main.tex' && LT.ready && LT.coldDone && PV.srct[1]?.text === doc,main);
    assert.equal(await page.evaluate(() => envHere(docText(),docText().indexOf('preamble'))),false);
    await page.locator('.side [data-f="preamble.tex"]').click();
    await page.waitForFunction(([file, source]) => S.file === file && S.view && docText() === source, ['preamble.tex', preamble]);
    await clickAfterWord(page,'Titleword',preamble.indexOf('Titleword') + 9);
    assert.equal(await page.evaluate(() => envHere(docText(),PV.caret.offset)),false,'Preamble title metadata');
    await page.locator('.side [data-f="chapters/one.tex"]').click();
    await page.waitForFunction(([file, source]) => S.file === file && S.view && docText() === source, [childPath, chapter]);
    const marker = 'Chapterword', at = chapter.indexOf(marker) + marker.length;
    await clickAfterWord(page,marker,at);
    assert.equal(await page.evaluate(() => envHere(docText(),docText().indexOf('literal'))),false,'Verbatim');
    assert.equal(await page.evaluate(() => envHere(docText(),docText().indexOf('comment'))),false,'Comment');
    await page.keyboard.type('$'); await input.waitFor();
    await input.press('7'); await page.keyboard.type('$Next');
    const changed = chapter.slice(0,at) + '\\(7\\)Next' + chapter.slice(at);
    assert.equal(await page.evaluate(() => docText()),changed);
    await page.waitForFunction(({changed,digit}) => {
      const pg=pageNow(PV.hashes[1]);
      return !LT.diagnostic && pg && !pg.pred && PV.srct[1]?.text === changed &&
        pg.ops.some(op => op.t === 'g' && srcOff(srcPg(pg),op) === digit && glyphInfo(pg.fonts[op.f],op.c)?.text === '7');
    }, {changed,digit:at + 2}, {timeout:30000});
    await waitForBrowserCheck(page,async ({childProject,childPath,changed,main}) => {
      const decoder=new TextDecoder();
      return decoder.decode(await LP.readFile(childProject,childPath)) === changed &&
        decoder.decode(await LP.readFile(childProject,'main.tex')) === main;
    }, {childProject,childPath,changed,main}, {timeout:15000});
    console.log('PASS linked chapter dollar edit, preamble and literal exclusions');

    // Reload with the child selected and click its very first visible typeset text.
    // Wait only for rendered ink: the source map must already belong to this paint.
    await page.locator('#vsplit').click();
    await page.reload({waitUntil:'domcontentloaded'});
    const nextWord = 'finishes', nextOffset = changed.indexOf(nextWord) + nextWord.length;
    await clickAfterWord(page,nextWord,nextOffset);
    assert.deepEqual(await page.evaluate(() => [mode(), S.file, S.doc]),['split',childPath,'main.tex']);
    assert.deepEqual(await page.evaluate(() => [LT.paths[0], LT.texts[0]]),[childPath,changed],
      'The first TeX run describes the selected chapter even when cached files make a subsequent run fast');
    await page.keyboard.type('$$'); await input.waitFor();
    await input.press('9'); await page.keyboard.type('$$Next');
    const again = changed.slice(0,nextOffset) + '\\[9\\]Next' + changed.slice(nextOffset);
    assert.equal(await page.evaluate(() => docText()),again);
    await page.waitForFunction(({again,digit}) => {
      const pg=pageNow(PV.hashes[1]);
      return !LT.diagnostic && pg && !pg.pred && PV.srct?.[1]?.text === again &&
        pg.ops.some(op => op.t === 'g' && srcOff(srcPg(pg),op) === digit && glyphInfo(pg.fonts[op.f],op.c)?.text === '9');
    }, {again,digit:nextOffset + 2}, {timeout:30000});
    await waitForBrowserCheck(page,async ({childProject,childPath,again}) =>
      new TextDecoder().decode(await LP.readFile(childProject,childPath)) === again,
      {childProject,childPath,again}, {timeout:15000});
    console.log('PASS first visible chapter paint after a Split reload');
  } finally { await b.close(); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
