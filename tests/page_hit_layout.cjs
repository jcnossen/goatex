// Real page clicks on trailing punctuation and the Springer example's framed figure.
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = process.env.GOATEX_URL || 'http://localhost:8080';
const timeout = 90000;

async function start(page, mode, columns = false) {
  await page.goto(url);
  const source = await page.evaluate(async ({mode,columns}) => {
    const sample = LP_TEMPLATES.springer.files['main.tex'];
    const results = sample.slice(sample.indexOf('\\section{Results}'), sample.indexOf('Figure~\\ref{fig:first} shows the result.') + 'Figure~\\ref{fig:first} shows the result.'.length);
    if (!results.startsWith('\\section{Results}')) throw Error('Missing Springer Results fixture');
    const column = name => Array.from({length: 12}, (_, i) => name + ' paragraph ' + i + ' with several words filling each column to its margin.').join('\n\n');
    const text = columns ? '\\documentclass[twocolumn]{article}\n\\begin{document}\n' + column('Left') + '\n\\newpage\n' + column('Right') + '\n\\end{document}' : '\\documentclass{article}\n\\usepackage{amsmath,graphicx}\n\\begin{document}\n' +
      'A short sentence.\n\nCompare this;\n\nHere is a colon:\n\nFinal \\textbf{word}.\n\n' +
      results + '\n\\end{document}';
    localStorage.setItem('gtxMode', mode);
    const id = await LP.create('Punctuation and figures', [{path:'main.tex',data:new TextEncoder().encode(text)}]);
    go('local:' + id,'main.tex');
    return text;
  }, {mode,columns});
  await page.waitForFunction(text => LT.coldDone && !LT.diagnostic && PV.srct[1]?.text === text && pageNow(PV.hashes[1]),source,{timeout});
  return source;
}

async function endPoint(page, offset, extra) {
  return page.evaluate(async ({offset,extra}) => {
    for (let p = 1; p <= PV.pages; p++) {
      const pg = await getPage(PV.hashes[p]), sp = srcPg(pg);
      const op = pg.ops.find(op => op.t === 'g' && srcOff(sp,op) === offset);
      if (!op) continue;
      const word = pageWords(pg).find(w => w.v === op.Y && w.x0 <= op.X && w.x1 + 16 * 65536 >= op.X);
      if (!word) throw Error('Missing preceding word at ' + offset);
      const el = pgEl(p), pane = document.querySelector('#pages'), k = pageScale(p);
      const rect = pane.getBoundingClientRect();
      pane.scrollTop += el.getBoundingClientRect().top + op.Y*k - rect.top - rect.height/2;
      const origin = el.getBoundingClientRect(), glyph = glyphInfo(pg.fonts[op.f],op.c);
      return {x:Math.min(origin.left + (op.X+glyph.a*op.sc)*k + extra, rect.right-8), y:origin.top + (word.y0+word.y1)*k/2};
    }
    throw Error('Missing punctuation glyph at offset ' + offset);
  }, {offset,extra});
}

async function run(browser, mode) {
  const page = await browser.newPage({viewport:{width:1360,height:900}});
  try {
    const source = await start(page,mode);
    const failures = [];
    for (const phrase of ['sentence.','this;','colon:','word}.','like this.','shows the result.']) {
      const end = source.indexOf(phrase)+phrase.length;
      for (const distance of [2,35,90]) {
        const {x,y} = await endPoint(page,end-1,distance);
        await page.mouse.click(x,y);
        const actual = await page.evaluate(()=>PV.caret?.offset);
        if (actual !== end) { failures.push({phrase,distance,expected:end,actual}); continue; }
        await page.keyboard.type('Q');
        assert.equal(await page.evaluate(()=>docText()),source.slice(0,end)+'Q'+source.slice(end));
        await page.keyboard.press('Control+z');
        assert.equal(await page.evaluate(()=>docText()),source);
      }
    }
    // Open a visual blank paragraph above the framed placeholder, using the normal Enter gesture.
    const end = source.indexOf('like this.')+'like this.'.length;
    const pos = await endPoint(page,end-1,2);
    await page.mouse.click(pos.x,pos.y);
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>PV.gap && document.querySelector('.gapcv'),null,{timeout:5000});
    const slice = await page.evaluate(() => {
      const g = PV.gap, pg = pageNow(PV.hashes[g.p]);
      const rules = pg.ops.filter(op => op.t==='r' && op.v>=g.y && op.w>50*65536);
      return {count:rules.length,split:rules.filter(op => [g.x0,g.x1].some(x => op.h < x && x < op.h+op.w))
        .map(op=>({x:op.h,w:op.w,clip:[g.x0,g.x1]}))};
    });
    assert.ok(slice.count >= 2, 'The fixture must render the top and bottom figure rules below the gap');
    assert.deepEqual(slice.split,[], 'Opening an empty paragraph must move each horizontal figure rule intact');
    assert.deepEqual(failures,[], 'Clicks past the ink must land after the punctuation on the clicked line');
    console.log('PASS',mode,'18 trailing-punctuation clicks and intact figure layout');
  } finally { await page.close(); }
}

async function columnGap(browser,mode) {
  const page = await browser.newPage({viewport:{width:1360,height:900}});
  try {
    const source = await start(page,mode,true);
    const end = source.indexOf('margin.') + 'margin.'.length;
    const pos = await endPoint(page,end-1,2);
    await page.mouse.click(pos.x,pos.y);
    assert.equal(await page.evaluate(()=>PV.caret?.offset),end);
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>PV.gap && document.querySelector('.gapcv'),null,{timeout:5000});
    const result = await page.evaluate(()=>{
      const g = PV.gap, pg = pageNow(PV.hashes[g.p]), gutter = pageGutter(pg);
      const word = pageWords(pg).find(w=>w.t==='Right' && w.v>g.y);
      const footer = pg.stops.generated.find(r=>r.label==='page number' && r.v>pg.h/2);
      return {gutter,edge:g.x1,rightMoved:word ? inGap(g.p,word.x0,word.v) : null,
        footerMoved:footer ? inGap(g.p,footer.x0,footer.v) : null};
    });
    assert.ok(result.gutter > 0,'Two-column fixture must have a detected gutter');
    assert.equal(result.edge,result.gutter);
    assert.equal(result.footerMoved,false,'The centered page number must remain intact');
    assert.equal(result.rightMoved,false,'Opening a paragraph in the left column must keep the right column stationary');
    console.log('PASS',mode,'independent movement in a two-column paper');
  } finally { await page.close(); }
}

async function atomicPunctuation(browser, mode) {
  const page = await browser.newPage({viewport:{width:1360,height:900}});
  try {
    const text = [
      '\\documentclass{article}',
      '\\usepackage{amsmath,natbib}',
      '\\begin{document}',
      '\\section{Sec}\\label{sec:s}',
      '\\begin{equation}y=2\\label{eq:y}\\end{equation}',
      'After math $x=1$.',
      '',
      'After eqref \\eqref{eq:y}.',
      '',
      'After ref \\ref{sec:s}.',
      '',
      'After cite \\cite{k1}.',
      '',
      'After citep \\citep[see][p.~4]{k1,k2}.',
      '',
      'After citet \\citet{k1}.',
      '',
      'After cmd \\LaTeX{}.',
      '',
      '\\begin{thebibliography}{9}',
      '\\bibitem[North(2020)]{k1} First.',
      '\\bibitem[South(2022)]{k2} Second.',
      '\\end{thebibliography}',
      '\\end{document}',
    ].join('\n');
    await page.goto(url);
    await page.evaluate(async ({mode, text}) => {
      localStorage.setItem('gtxMode', mode);
      const id = await LP.create('Atomic punctuation clicks', [{path:'main.tex',data:new TextEncoder().encode(text)}]);
      go('local:' + id, 'main.tex');
    }, {mode, text});
    await page.waitForFunction(t => LT.coldDone && !LT.diagnostic && PV.srct[1]?.text === t && pageNow(PV.hashes[1]), text, {timeout});
    const phrases = [
      'math $x=1$.', 'eqref \\eqref{eq:y}.', 'ref \\ref{sec:s}.', 'cite \\cite{k1}.',
      'citep \\citep[see][p.~4]{k1,k2}.', 'citet \\citet{k1}.', 'cmd \\LaTeX{}.',
    ];
    for (const phrase of phrases) {
      const end = text.indexOf(phrase) + phrase.length;
      for (const distance of [2, 35, 90]) {
        if (await page.evaluate(() => !!PV.fb || !!PV.cb)) await page.keyboard.press('Escape');
        const pos = await page.evaluate(async ({offset, extra}) => {
          const pg = pageNow(PV.hashes[1]), sp = srcPg(pg);
          const ops = pg.ops.filter(op => op.t === 'g' && srcOff(sp, op) === offset);
          const op = ops[ops.length - 1];
          if (!op) throw Error('Missing period glyph at ' + offset);
          const el = pgEl(1), pane = document.querySelector('#pages'), k = pageScale(1);
          const rect = pane.getBoundingClientRect();
          pane.scrollTop += el.getBoundingClientRect().top + op.Y * k - rect.top - rect.height / 2;
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const origin = el.getBoundingClientRect(), glyph = glyphInfo(pg.fonts[op.f], op.c);
          const right = origin.left + (op.X + glyph.a * op.sc) * k;
          return {x: Math.min(right + extra, rect.right - 8), y: origin.top + (op.Y + (glyph.top + glyph.bottom) * op.sc / 2) * k, right};
        }, {offset: end - 1, extra: distance});
        await page.mouse.click(pos.x, pos.y);
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
        const state = await page.evaluate(() => {
          const cd = PV.cd, el = cd && pgEl(cd.p), r = el?.getBoundingClientRect(), k = el && pageScale(cd.p);
          return {o: PV.caret?.offset, sel: selRange(), cx: r && cd ? r.left + cd.x * k : null};
        });
        assert.equal(state.o, end, `${mode} ${phrase} +${distance}px offset`);
        assert.equal(state.sel, null, `${mode} ${phrase} +${distance}px should not select preceding command`);
        assert.ok(state.cx !== null && state.cx >= pos.right - 2, `${mode} ${phrase} +${distance}px visible caret after period`);
        await page.keyboard.type('Q');
        assert.equal(await page.evaluate(() => docText()), text.slice(0, end) + 'Q' + text.slice(end), `${mode} ${phrase} +${distance}px type`);
        await page.keyboard.press('Control+z');
        assert.equal(await page.evaluate(() => docText()), text, `${mode} ${phrase} +${distance}px undo`);
      }
    }
    console.log('PASS', mode, '21 trailing-punctuation clicks after math, references, citations and commands');
  } finally { await page.close(); }
}

(async()=>{
  const browser=await chromium.launch();
  try { for (const mode of ['doc','split']) { await run(browser,mode); await columnGap(browser,mode); await atomicPunctuation(browser,mode); } }
  finally { await browser.close(); }
})().catch(err=>{console.error(err);process.exitCode=1;});
