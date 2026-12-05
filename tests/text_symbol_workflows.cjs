// Check the command picker's text-mode symbols where a writer actually sees them.
const assert = require('node:assert/strict');
const {waitForBrowserCheck} = require('./browser_check.cjs');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = process.env.GOATEX_URL || 'http://localhost:8080';
const timeout = Number(process.env.GOATEX_TEST_TIMEOUT || 12000);

async function fixture(page) {
  return page.evaluate(async () => {
    const names = [...CMDS].filter(([, entry]) => entry[1] === 't').map(([name]) => name);
    const header = '\\documentclass{article}\n\\usepackage{amsmath,amssymb,textcomp}\n\\begin{document}\n';
    const cases = names.map((name, i) => ({label: 'Probe ' + i + ': ', command: '\\' + name + '{}'}));
    const source = header + cases.map(c => c.label + c.command + ' here.').join('\n\n') + '\n\\end{document}';
    const id = await LP.create('Text symbol workflows', [{path:'main.tex', data:new TextEncoder().encode(source)}]);
    go('local:' + id, 'main.tex');
    return {cases, source, id};
  });
}

async function coordinates(page, from, to) {
  return page.evaluate(async ({from, to}) => {
    for (let p = 1; p <= PV.pages; p++) {
      const pg = await getPage(PV.hashes[p]);
      if (!pg || pg.pred) continue;
      const sp = srcPg(pg), glyphs = pg.ops.filter(g => g.t === 'g');
      const info = g => glyphInfo(pg.fonts[g.f], g.c);
      let symbol = glyphs.find(g => srcOff(sp, g) === from && info(g)?.a > 0);
      if (!symbol) {
        // Some font encodings assign no source offset to accents. Locate their actual
        // ink between the fixture's colon and following word, independently of pageStops.
        const colon = glyphs.find(g => srcOff(sp, g) === from - 2);
        const here = glyphs.find(g => srcOff(sp, g) === to + 1);
        if (!colon || !here) continue;
        symbol = glyphs.find(g => g.X > colon.X && g.X < here.X && !info(g)?.space &&
          info(g)?.a > 0 && Math.abs(g.Y - colon.Y) < .75 * pg.fonts[colon.f].size);
      }
      if (!symbol) continue;
      const el = pgEl(p), pages = document.querySelector('#pages'), k = pageScale(p);
      const fd = pg.fonts[symbol.f], bounds = fd.font && glyphBounds(fd, symbol.c);
      const ink = bounds && bounds.length === 4;
      const unit = fd.size * symbol.sc * (fd.font?.m || 0);
      const x = (symbol.X + (ink ? ((bounds[0]+bounds[2])*fd.xs + (bounds[1]+bounds[3])*fd.slant)*unit/2 : info(symbol).a*symbol.sc/2)) * k;
      const y = (symbol.Y - (ink ? (bounds[1]+bounds[3])*unit/2 : .25*fd.size*symbol.sc)) * k;
      pages.scrollTop += el.getBoundingClientRect().top + y - pages.getBoundingClientRect().top - pages.clientHeight / 2;
      const rect = el.getBoundingClientRect();
      return {x:rect.left+x, y:rect.top+y};
    }
    throw Error('Cannot locate rendered symbol');
  }, {from, to});
}

async function verify(page, c, id) {
  const before = await page.evaluate(() => docText());
  const label = before.indexOf(c.label);
  assert.notEqual(label, -1);
  const from = label + c.label.length, to = from + c.command.length;
  assert.equal(before.slice(from,to), c.command);
  const point = await coordinates(page, from, to);
  await page.mouse.move(1,1);
  await page.mouse.move(point.x,point.y);
  await page.waitForFunction(command => document.querySelector('.fview')?.textContent === command, c.command, {timeout});
  await page.keyboard.press('Enter');
  const input = page.locator('.fbox.editing textarea');
  assert.equal(await input.inputValue({timeout}), c.command);
  await input.press('End');
  await page.keyboard.insertText('Q');
  await input.press('Enter');
  const expected = before.slice(0,to) + 'Q' + before.slice(to);
  assert.equal(await page.evaluate(() => docText()), expected);
  await waitForBrowserCheck(page, async ({id,expected,to}) => {
    const bytes = await LP.readFile(id, 'main.tex');
    if (!bytes || new TextDecoder().decode(bytes) !== expected) return false;
    for (let p = 1; p <= PV.pages; p++) {
      const pg = pageNow(PV.hashes[p]);
      if (!pg || pg.pred || PV.srct[p]?.text !== expected) continue;
      const sp = srcPg(pg);
      if (pg.ops.some(op => op.t === 'g' && srcOff(sp, op) === to &&
        glyphInfo(pg.fonts[op.f],op.c)?.text === 'Q')) return true;
    }
    return false;
  }, {id,expected,to}, {timeout});
}

(async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1140,height:840}});
    await page.goto(url);
    const {cases,id} = await fixture(page);
    await page.waitForFunction(id => S.repo === 'local:' + id && LT.ready && LT.coldDone &&
      PV.hashes[1] && pageNow(PV.hashes[1]), id, {timeout:120000});
    const failures = [];
    const selected = cases.filter(c => !process.env.TEXT_FILTER || new RegExp(process.env.TEXT_FILTER).test(c.command));
    assert(selected.length, 'TEXT_FILTER selected no commands');
    for (const c of selected) {
      try { await verify(page, c, id); console.log('PASS', c.command); }
      catch (error) {
        failures.push(c.command);
        console.error('FAIL', c.command, error.message);
        if (await page.locator('.fbox.editing textarea').count()) await page.keyboard.press('Escape');
      }
    }
    console.log((selected.length-failures.length)+'/'+selected.length+' text symbol workflows passed');
    assert.deepEqual(failures, []);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
